const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { captureCli, cliDiagnostic, lastJsonObject } = require("../src/shared/cli-capture");

// Real subprocesses (node scripts). No provider CLI, account or network.
async function script(source) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-cli-capture-"));
  const file = path.join(folder, "fixture.cjs");
  await fs.writeFile(file, source);
  return { folder, file, cleanup: () => fs.rm(folder, { recursive: true, force: true }) };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function stopped(pid) {
  for (let i = 0; i < 200 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 10));
  return !alive(pid);
}

test("the report settles when the CLI exits, even if a descendant keeps its pipes open", { skip: process.platform === "win32" }, async () => {
  const fixture = await script(`
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: ["ignore", "inherit", "inherit"] });
    require("node:fs").writeFileSync(process.argv[2], String(child.pid));
    process.stdout.write(JSON.stringify({ type: "result", ok: true }) + "\\n");
    process.exit(0);
  `);
  const pidFile = path.join(fixture.folder, "descendant.pid");
  try {
    const started = Date.now();
    const run = await captureCli(process.execPath, [fixture.file, pidFile], { timeoutMs: 10000 });
    assert.ok(Date.now() - started < 5000, "must not wait for the descendant");
    assert.equal(run.code, 0);
    assert.deepEqual(lastJsonObject(run.stdout), { type: "result", ok: true });
  } finally {
    const pid = Number(await fs.readFile(pidFile, "utf8").catch(() => "0"));
    if (pid > 1) try { process.kill(pid, "SIGKILL"); } catch { /* exited */ }
    await fixture.cleanup();
  }
});

test("a CLI that never answers is stopped with its whole process tree at the deadline", async () => {
  const fixture = await script(`
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    require("node:fs").writeFileSync(process.argv[2], String(process.pid) + " " + String(child.pid));
    setInterval(() => {}, 1000);
  `);
  const pidFile = path.join(fixture.folder, "pids");
  try {
    const started = Date.now();
    await assert.rejects(captureCli(process.execPath, [fixture.file, pidFile], { timeoutMs: 1500 }),
      error => error.code === "ETIMEDOUT" && error.message === "The CLI did not answer in time.");
    assert.ok(Date.now() - started < 4000);
    const pids = (await fs.readFile(pidFile, "utf8")).split(" ").map(Number);
    for (const pid of pids) assert.ok(await stopped(pid), `process ${pid} must be stopped`);
  } finally {
    await fixture.cleanup();
  }
});

test("stdin is closed, so a CLI waiting for piped input starts at once", async () => {
  const fixture = await script(`
    let data = "";
    process.stdin.on("data", chunk => { data += chunk; });
    process.stdin.on("end", () => { process.stdout.write(JSON.stringify({ stdin: data })); });
  `);
  try {
    const run = await captureCli(process.execPath, [fixture.file], { timeoutMs: 5000 });
    assert.deepEqual(JSON.parse(run.stdout), { stdin: "" });
  } finally {
    await fixture.cleanup();
  }
});

test("oversized output and missing executables fail instead of hanging", async () => {
  const fixture = await script(`process.stdout.write("x".repeat(64 * 1024)); setInterval(() => {}, 1000);`);
  try {
    await assert.rejects(captureCli(process.execPath, [fixture.file], { timeoutMs: 5000, maxBytes: 1024 }), /too large/);
    await assert.rejects(captureCli(path.join(fixture.folder, "missing-cli"), [], { timeoutMs: 5000 }));
  } finally {
    await fixture.cleanup();
  }
});

test("diagnostics keep the first readable lines and JSON is found among other output", () => {
  assert.equal(cliDiagnostic({ stderr: "\u001b[31mError:\u001b[0m not logged in\n\n  run login  \n", stdout: "" }), "Error: not logged in\nrun login");
  assert.equal(cliDiagnostic({ stderr: "x".repeat(1000) }).length, 400);
  assert.deepEqual(lastJsonObject('warning\n{"a":1}\n{"type":"result"}\n'), { type: "result" });
  assert.deepEqual(lastJsonObject('[{"type":"system"},{"type":"result"}]'), { type: "result" });
  assert.equal(lastJsonObject("not json"), null);
});
