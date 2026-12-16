const { spawn } = require("node:child_process");

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
// npm's Windows shims need cmd.exe. Usage reports pass only fixed tokens, so
// refuse anything cmd.exe could reinterpret instead of trying to quote it.
const SHIM_ARGUMENT = /^[A-Za-z0-9_./:=@-]+$/;

function spawnCli(binary, args, { env, cwd }) {
  const options = {
    env, cwd, windowsHide: true, detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  };
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(binary)) {
    if (!args.every(arg => SHIM_ARGUMENT.test(arg))) throw new Error("Unsupported argument for a command shim.");
    return spawn(env.ComSpec || env.COMSPEC || "cmd.exe", ["/d", "/q", "/v:off", "/s", "/c",
      `""%YAAM_CLI_BINARY%" ${args.join(" ")}"`], {
      ...options, env: { ...env, YAAM_CLI_BINARY: binary }, windowsVerbatimArguments: true,
    });
  }
  return spawn(binary, args, options);
}

function stopTree(child) {
  // Lazy: chat-process-tree is main-process code and only needed past a deadline.
  try {
    require("../main/chat-process-tree").terminateTree(child, 500).catch(() => {});
  } catch {
    try { child.kill("SIGKILL"); } catch { /* already exited */ }
  }
}

/**
 * Runs a CLI report with stdin closed. It settles shortly after the process
 * exits, never waiting for descendants that inherited its pipes (an updater or
 * a server can keep them open for minutes), and stops the whole process tree
 * when the deadline passes.
 */
function captureCli(binary, args, {
  env = process.env, cwd, timeoutMs = 30000, drainMs = 300, maxBytes = MAX_OUTPUT_BYTES,
} = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnCli(binary, args, { env, cwd }); }
    catch (error) { reject(error); return; }
    let stdout = "", stderr = "", bytes = 0, settled = false, exit = null, drain, deadline;
    const settle = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(drain);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (error) reject(error);
      else resolve(result);
    };
    const abandon = error => {
      stopTree(child);
      settle(error);
    };
    const finish = () => settle(null, { code: exit.code, signal: exit.signal, stdout, stderr });
    const append = (target, text) => {
      if (settled) return;
      bytes += Buffer.byteLength(text, "utf8");
      if (bytes > maxBytes) { abandon(new Error("The CLI output is too large.")); return; }
      if (target === "stdout") stdout += text;
      else stderr += text;
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", text => append("stdout", text));
    child.stderr.on("data", text => append("stderr", text));
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.once("error", error => settle(error));
    child.once("exit", (code, signal) => {
      exit = { code, signal };
      // Whatever the CLI wrote before exiting is already in the pipes.
      drain = setTimeout(finish, drainMs);
    });
    child.once("close", () => { if (exit) finish(); });
    deadline = setTimeout(() => abandon(Object.assign(
      new Error("The CLI did not answer in time."), { code: "ETIMEDOUT" })), timeoutMs);
  });
}

// First lines of a failed run, without control characters, for the Usage page.
function cliDiagnostic(run, limit = 400) {
  const text = `${run?.stderr || ""}\n${run?.stdout || ""}`
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ")
    .split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 4).join("\n");
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function lastJsonObject(text) {
  const source = String(text || "").trim();
  if (!source) return null;
  try {
    const value = JSON.parse(source);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
    if (Array.isArray(value)) return value.findLast?.(item => item && typeof item === "object" && !Array.isArray(item)) || null;
  } catch { /* look for one JSON line among other output */ }
  const lines = source.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index].trim();
    if (!line.startsWith("{")) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch { /* not this line */ }
  }
  return null;
}

module.exports = { captureCli, cliDiagnostic, lastJsonObject };
