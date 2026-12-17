const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { listShells } = require("../src/shared/shells");
const { createChatCodeRunner, MAX_CODE_BYTES } = require("../src/main/chat-code-runner");

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const fakeCatalog = (ids = ["bash", "sh", "zsh"], preferred = "bash") => ({ ok: true, default: preferred,
  shells: ids.map(id => ({ id, name: id, path: `/fake/${id}` })) });
const payload = (requestId = "run-1", code = "printf hello", language = "bash") => ({ requestId, code, language });

function fakeChild() {
  const child = new EventEmitter();
  Object.assign(child, { pid: 424242, exitCode: null, signalCode: null, stdout: new PassThrough(), stderr: new PassThrough() });
  child.finish = (code = 0, signal = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code; child.signalCode = signal;
    child.emit("exit", code, signal);
    child.stdout.end(); child.stderr.end();
    child.emit("close", code, signal);
  };
  return child;
}

async function fixture(t, extra = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-code-tests-"));
  const project = path.join(root, "project"); await fs.mkdir(project);
  const tempRoot = path.join(root, "scripts"); await fs.mkdir(tempRoot);
  const children = [], launches = [];
  const runner = createChatCodeRunner({ getProjectRoot: () => project, tempRoot, platform: "darwin", listShells: () => fakeCatalog(),
    spawn: (binary, args, options) => { const child = fakeChild(); children.push(child); launches.push({ binary, args, options }); return child; },
    terminateTree: async child => child.finish(null, "SIGTERM"), ...extra });
  t.after(async () => { await runner.closeAll(); await fs.rm(root, { recursive: true, force: true }); });
  return { runner, root, project, tempRoot, children, launches };
}

async function launched(children, count = 1) { while (children.length < count) await tick(); }

test("capabilities expose only available and platform-compatible shell aliases", async () => {
  const unix = createChatCodeRunner({ platform: "linux", listShells: () => fakeCatalog(["sh"], "sh") });
  assert.deepEqual((await unix.capabilities()).languages, ["sh", "shell", "shellscript"]);
  const windows = createChatCodeRunner({ platform: "win32", listShells: () => fakeCatalog(["cmd", "pwsh"], "cmd") });
  const available = await windows.capabilities();
  assert.deepEqual(available.languages, ["cmd", "dos", "bat", "batch", "powershell", "ps1", "pwsh"]);
  assert.equal(available.shells.find(item => item.id === "pwsh").languages.includes("ps1"), true);
  assert.equal(available.languages.includes("shell"), false);
  assert.deepEqual((await createChatCodeRunner({ listShells: () => ({ shells: [] }) }).capabilities()).languages, []);
});

test("invalid code, owner, request IDs and oversized UTF-8 are rejected before shell lookup", async t => {
  const { runner } = await fixture(t, { listShells: () => assert.fail("Invalid input must not resolve a shell") });
  for (const code of [undefined, null, 1, "", " \n ", "echo\0hidden", "x".repeat(MAX_CODE_BYTES + 1), "☕".repeat(MAX_CODE_BYTES / 2)]) {
    assert.equal((await runner.run(1, { ...payload("invalid"), code })).errorKey, "Invalid code block.");
  }
  for (const id of [undefined, "", "../outside", "x".repeat(129), {}]) {
    assert.equal((await runner.run(1, { ...payload(), requestId: id })).errorKey, "Invalid code block.");
  }
  assert.equal((await runner.run(null, payload())).errorKey, "Invalid code block.");
  assert.equal((await runner.run({ isDestroyed: () => true }, payload())).errorKey, "Invalid code block.");
});

test("a project and exact requested shell are required; Bash never silently falls back to sh", async t => {
  assert.equal((await createChatCodeRunner().run(1, payload())).errorKey, "No project is open.");
  const { runner, children, tempRoot } = await fixture(t, { listShells: () => fakeCatalog(["sh"], "sh") });
  assert.equal((await runner.run(1, payload())).errorKey, "The requested shell is not available.");
  assert.equal(children.length, 0);
  assert.deepEqual(await fs.readdir(tempRoot), []);
});

test("script launches use a captured cwd, exact source file and ordered incremental UTF-8 output", async t => {
  const gate = deferred(); let selectedProject;
  const { runner, project, root, children, launches, tempRoot } = await fixture(t, {
    getProjectRoot: () => selectedProject,
    listShells: () => gate.promise,
  });
  selectedProject = project;
  const source = "printf '%s\\n' 'literal $(ignored) `untouched`'\nprintf 'caffè ☕'";
  const events = [];
  const pending = runner.run(1, payload("unicode", source), event => events.push(event));
  selectedProject = root;
  gate.resolve(fakeCatalog()); await launched(children);
  const launch = launches[0], filename = launch.args.at(-1);
  assert.equal(launch.options.cwd, project);
  assert.equal(launch.options.shell, false);
  assert.equal(launch.options.detached, true);
  assert.deepEqual(launch.options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(await fs.readFile(filename, "utf8"), source + "\n");
  assert.deepEqual(launch.args.slice(0, -1), ["--noprofile", "--norc"]);
  const coffee = Buffer.from("caffè ☕");
  children[0].stdout.write(coffee.subarray(0, 5));
  children[0].stderr.write("warning\n");
  children[0].stdout.write(coffee.subarray(5));
  children[0].finish(23);
  const result = await pending;
  assert.equal(result.exitCode, 23); assert.equal(result.ok, false);
  assert.equal(result.stdout, "caffè ☕"); assert.equal(result.stderr, "warning\n");
  assert.deepEqual(events.map(event => event.sequence), [1, 2, 3]);
  assert.ok(events.every(event => event.requestId === "unicode"));
  assert.equal(events.filter(event => event.stream === "stdout").map(event => event.text).join(""), result.stdout);
  assert.deepEqual(await fs.readdir(tempRoot), []);
});

test("Windows CMD and PowerShell use safe argv and the appropriate script encoding", async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-cmd & %PATH%! (è)-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  for (const language of ["cmd", "dos", "bat", "batch", "powershell", "pwsh", "ps1"]) {
    const children = []; let launch;
    const { runner } = await fixture(t, { platform: "win32", tempRoot: base,
      listShells: () => fakeCatalog(["cmd", "powershell", "pwsh"], "cmd"),
      spawn: (binary, args, options) => { const child = fakeChild(); children.push(child); launch = { binary, args, options }; return child; },
    });
    const source = ["powershell", "pwsh", "ps1"].includes(language) ? 'param()\r\nWrite-Output "caffè ☕"\r\nexit 23' : 'echo caffè\nexit /b 23';
    const pending = runner.run(1, payload(language, source, language));
    await launched(children);
    const cmd = launch.binary.endsWith("/cmd");
    const filename = launch.options.env.YAAM_CHAT_CODE_FILE;
    const bytes = await fs.readFile(filename);
    assert.equal(launch.options.shell, false); assert.equal(launch.options.windowsHide, true); assert.equal(launch.options.detached, false);
    assert.equal(filename.includes("%PATH%!"), true);
    if (cmd) {
      assert.deepEqual(launch.args, ["/d", "/q", "/v:off", "/s", "/c", '""%YAAM_CHAT_CODE_FILE%""']);
      assert.equal(launch.options.windowsVerbatimArguments, true);
      assert.equal(bytes.toString(), "@chcp 65001 >nul\r\n@echo off\r\necho caffè\r\nexit /b 23\r\n");
      assert.equal(bytes.includes(Buffer.from([239, 187, 191])), false);
    } else {
      const bootstrap = path.join(path.dirname(filename), "launch.ps1");
      assert.deepEqual(launch.args, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", bootstrap]);
      assert.equal(launch.options.windowsVerbatimArguments, undefined);
      assert.equal(bytes.subarray(0, 3).toString("hex"), "efbbbf");
      assert.equal(bytes.subarray(3).toString(), source.replace(/\r\n/g, "\n") + "\n");
      const setup = await fs.readFile(bootstrap, "utf8");
      assert.ok(setup.startsWith("\uFEFF$OutputEncoding = [Console]::OutputEncoding"));
      assert.ok(setup.includes("  & $env:YAAM_CHAT_CODE_FILE\r\n  $YAAMCodeSucceeded = $?"));
      assert.ok(setup.includes("if (-not $YAAMCodeSucceeded) {\r\n  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }"));
      assert.equal(setup.includes(source), false);
      assert.equal(launch.args.includes("-ExecutionPolicy"), false);
    }
    children[0].finish(23);
    assert.equal((await pending).exitCode, 23);
    assert.deepEqual(await fs.readdir(base), []);
  }
});

test("one execution per owner, foreign/stale Stop does not affect it, and windows remain independent", async t => {
  const { runner, children } = await fixture(t);
  const first = runner.run(1, payload("first")); await launched(children);
  assert.equal((await runner.run(1, payload("duplicate"))).errorKey, "A code block is already running.");
  assert.deepEqual(await runner.stop(2, "first"), { ok: true, requestId: "first", stopped: false });
  assert.deepEqual(await runner.stop(1, "old"), { ok: true, requestId: "old", stopped: false });
  const second = runner.run(2, payload("second")); await launched(children, 2);
  children[1].finish(0); assert.equal((await second).ok, true);
  assert.equal(children[0].exitCode, null);
  assert.equal((await runner.stop(1, "first")).ok, true);
  assert.equal((await first).cancelled, true);
});

test("Stop during shell discovery cancels without creating a file or launching later", async t => {
  const gate = deferred(); const { runner, children, tempRoot } = await fixture(t, { listShells: () => gate.promise });
  const pending = runner.run(1, payload());
  assert.equal((await runner.stop(1, "run-1")).stopped, true);
  assert.equal((await pending).cancelled, true);
  gate.resolve(fakeCatalog()); await tick();
  assert.equal(children.length, 0); assert.deepEqual(await fs.readdir(tempRoot), []);
});

test("Stop waits for actual termination and cleanup, including a zero exit after cancellation", async t => {
  const gate = deferred(); let terminated = false;
  const { runner, children, tempRoot } = await fixture(t, { terminateTree: async child => { await gate.promise; child.finish(0); terminated = true; } });
  const pending = runner.run(1, payload()); await launched(children);
  let resolved = false; const stopping = runner.stop(1, "run-1").then(result => { resolved = true; return result; });
  await tick(); assert.equal(resolved, false);
  gate.resolve(); assert.equal((await stopping).ok, true); assert.equal(terminated, true);
  const result = await pending;
  assert.equal(result.cancelled, true); assert.equal(result.ok, false); assert.equal(result.exitCode, 0);
  assert.equal(result.errorKey, undefined); assert.deepEqual(await fs.readdir(tempRoot), []);
});

test("failed termination settles boundedly, blocks a new run and supports a successful retry", async t => {
  let denied = true;
  const { runner, children, tempRoot } = await fixture(t, { terminateTree: async child => {
    if (denied) throw Error("PID 424242 (EPERM)"); child.finish(null, "SIGKILL");
  } });
  const events = [], pending = runner.run(1, payload(), event => events.push(event)); await launched(children);
  assert.equal((await runner.stop(1, "run-1")).ok, false);
  assert.match((await pending).stopError, /EPERM/);
  children[0].stdout.write("late output"); assert.equal(events.length, 0);
  assert.equal((await runner.run(1, payload("blocked"))).errorKey, "A code block is already running.");
  assert.equal((await fs.readdir(tempRoot)).length, 1);
  denied = false;
  assert.equal((await runner.stop(1, "run-1")).ok, true);
  assert.deepEqual(await fs.readdir(tempRoot), []);
  const next = runner.run(1, payload("retry")); await launched(children, 2); children[1].finish(0);
  assert.equal((await next).ok, true);
});

test("timeout and combined output limits terminate the process and preserve bounded results", async t => {
  const timed = await fixture(t, { timeoutMs: 30 });
  const pending = timed.runner.run(1, payload()); await launched(timed.children);
  const expired = await pending;
  assert.equal(expired.timedOut, true); assert.equal(expired.cancelled, false); assert.equal(expired.errorKey, "Code execution timed out.");
  for (const bytes of [Buffer.from("x".repeat(100)), Buffer.alloc(100, 255)]) {
    const limited = await fixture(t, { maxOutputBytes: 32 });
    const events = [], execution = limited.runner.run(1, payload(), event => events.push(event)); await launched(limited.children);
    limited.children[0].stderr.write("err:"); limited.children[0].stdout.write(bytes);
    const result = await execution;
    assert.equal(result.truncated, true); assert.equal(result.errorKey, "Code output exceeded the limit.");
    assert.ok(Buffer.byteLength(result.stdout + result.stderr) <= 32);
    assert.equal(events.filter(item => item.stream === "stdout").map(item => item.text).join(""), result.stdout);
  }
});

test("owner navigation/destruction and closeAll stop only their executions and leave the runner reusable", async t => {
  const { runner, children } = await fixture(t); const owner = new EventEmitter();
  const pending = runner.run(owner, payload()); await launched(children);
  owner.emit("did-start-navigation", {}, "file:///frame.html", false, false);
  owner.emit("did-start-navigation", {}, "file:///project.html#chat", true, true);
  await tick(); assert.equal(children[0].signalCode, null);
  owner.emit("did-start-navigation", {}, "file:///home.html", false, true);
  assert.equal((await pending).cancelled, true);
  const next = runner.run(owner, payload("second")); await launched(children, 2);
  owner.emit("destroyed"); assert.equal((await next).cancelled, true);
  const one = runner.run(1, payload("one")), two = runner.run(2, payload("two")); await launched(children, 4);
  assert.equal((await runner.closeAll()).ok, true);
  assert.ok((await Promise.all([one, two])).every(result => result.cancelled));
  const after = runner.run(3, payload("after-close")); await launched(children, 5); children[4].finish(0);
  assert.equal((await after).ok, true);
});

test("spawn and write failures clean temporary files and release the owner", async t => {
  for (const stage of ["spawn", "write"]) {
    let failed = true;
    const options = stage === "spawn" ? { spawn: () => { throw Error("Missing binary"); } }
      : { fileSystem: { ...fs, writeFile: async (...args) => { if (failed) throw Error("Disk error"); return fs.writeFile(...args); } } };
    const { runner, tempRoot } = await fixture(t, options);
    assert.equal((await runner.run(1, payload())).errorKey, "Could not run the code.");
    assert.deepEqual(await fs.readdir(tempRoot), []);
    failed = false;
    assert.equal((await runner.closeOwner(1)).stopped, false);
  }
});

test("a cleanup failure remains retryable after the shell has already exited", async t => {
  let fail = true;
  const { runner, children, tempRoot } = await fixture(t, { fileSystem: { ...fs, rm: async (...args) => { if (fail) throw Error("Cleanup denied"); return fs.rm(...args); } } });
  const pending = runner.run(1, payload()); await launched(children); children[0].finish(0);
  assert.equal((await pending).stopError, "Cleanup denied");
  fail = false; assert.equal((await runner.stop(1, "run-1")).ok, true);
  assert.deepEqual(await fs.readdir(tempRoot), []);
});

test("available real shells execute only harmless temporary snippets with cwd, stdout/stderr and exit codes", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-real-code-"));
  const runner = createChatCodeRunner({ getProjectRoot: () => root, tempRoot: root });
  t.after(async () => { await runner.closeAll(); await fs.rm(root, { recursive: true, force: true }); });
  for (const shell of listShells().shells) {
    const code = shell.id === "cmd" ? "echo hello\necho warning 1>&2\ncd\nexit /b 23"
      : ["powershell", "pwsh"].includes(shell.id) ? 'Write-Output "hello"\n[Console]::Error.WriteLine("warning")\n(Get-Location).Path\nexit 23'
        : "printf '%s\\n' 'caffè ☕'\nprintf '%s\\n' \"$PWD\"\nprintf warning >&2\nexit 23";
    const result = await runner.run(1, payload(`native-${shell.id}`, code, shell.id));
    assert.equal(result.exitCode, 23, result.detail || result.stderr);
    assert.equal(result.cancelled, false);
    assert.match(result.stderr, /warning/);
    assert.ok(result.stdout.includes(root) || result.stdout.includes(fsSync.realpathSync(root)));
    assert.deepEqual(await fs.readdir(root), []);
  }
});

test("real POSIX Stop terminates the shell process group and its background child", { skip: process.platform === "win32" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-code-stop-"));
  const runner = createChatCodeRunner({ getProjectRoot: () => root, tempRoot: root });
  t.after(async () => { await runner.closeAll(); await fs.rm(root, { recursive: true, force: true }); });
  const ready = deferred(); let childPid;
  const pending = runner.run(1, payload("tree", "sleep 30 &\necho $!\nwait", "sh"), event => { if (event.stream === "stdout") { childPid = Number(event.text.trim()); ready.resolve(); } });
  await ready.promise;
  assert.ok(childPid > 1);
  assert.equal((await runner.stop(1, "tree")).ok, true);
  assert.equal((await pending).cancelled, true);
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
});

test("natural shell exit also cleans a background process holding stdout open", { skip: process.platform === "win32" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-code-background-"));
  const runner = createChatCodeRunner({ getProjectRoot: () => root, tempRoot: root });
  t.after(async () => { await runner.closeAll(); await fs.rm(root, { recursive: true, force: true }); });
  const result = await runner.run(1, payload("background", "sleep 30 &\necho $!", "sh"));
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.cancelled, false);
  const childPid = Number(result.stdout.trim()); assert.ok(childPid > 1);
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
});
