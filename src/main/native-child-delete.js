const fs = require("node:fs");
const path = require("node:path");
const service = require("./engine-service");
const { ENGINE_CWD } = require("./paths");

async function withNativeDeletion(folder, parentId, deletedIds, children, operation) {
  const canonical = path.resolve(folder);
  // Legacy UI fixtures contain no native engine data. Native host journals
  // exist only in the canonical project layout used by the Python engine.
  if (path.basename(path.dirname(canonical)) !== "YAAM-data") {
    if (fs.existsSync(path.join(canonical, parentId, "native-child-generations.json"))) throw new Error("Migrate the native archive before deleting it.");
    return operation(async () => {});
  }
  const root = path.dirname(path.dirname(canonical));
  const launch = await service.streamLauncher("archive", ["-m", "engine.native_child_delete"], require("./engine").resolvePythonAsync);
  if (!launch) throw new Error("Python is unavailable for native archive deletion.");
  const child = launch({cwd: ENGINE_CWD, stdio: ["pipe", "pipe", "pipe"]});
  let buffer = "", detail = "", waiting, terminal;
  const replies = [];
  const closed = new Promise(resolve => child.once("close", (code, signal) => {
    terminal = { code, signal }; waiting?.reject(new Error(detail || "The native archive lease closed.")); waiting = null; resolve(terminal);
  }));
  child.once("error", error => { detail = error.message; });
  child.stdin.on("error", () => {});
  child.stderr.on("data", data => { detail = (detail + data).slice(-4000); });
  child.stdout.on("data", data => {
    buffer += data.toString();
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      let value;
      try { value = JSON.parse(line); } catch { value = { ok: false, detail: "Invalid archive lease receipt." }; }
      if (waiting) { const waiter = waiting; waiting = null; waiter.resolve(value); } else replies.push(value);
    }
  });
  const next = async () => {
    const value = replies.length ? replies.shift() : terminal ? { ok: false, detail: detail || "The native archive lease closed." }
      : await new Promise((resolve, reject) => { waiting = { resolve, reject }; });
    if (!value?.ok) throw Object.assign(new Error(value?.detail || "The native archive lease failed."),
      { nativeCleanupPending: value?.nativeCleanupPending === true });
    return value;
  };
  const timer = setTimeout(() => child.kill(), 15000);
  try {
    child.stdin.write(JSON.stringify({ root, parentId, deletedIds, children }) + "\n");
    if (!(await next()).ready) throw new Error("The native archive lease was not acquired.");
    clearTimeout(timer);
    return await operation(async () => {
      if (terminal) throw new Error("The native archive lease closed before deletion.");
      child.stdin.write(JSON.stringify({ operation: "prune" }) + "\n");
      if (!(await next()).pruned) throw new Error("The native archive journal was not pruned.");
    });
  } finally {
    clearTimeout(timer); child.stdin.end();
    await closed;
  }
}

module.exports = { withNativeDeletion };
