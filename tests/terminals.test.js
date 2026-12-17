const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createTerminals, extraShells, shellArguments, ERRORS, HIGH_WATER, LOW_WATER } = require("../src/main/terminals");

// A pseudo-terminal that records what the manager asks of it.
class FakePty extends EventEmitter {
  constructor(file, args, options) {
    super();
    Object.assign(this, { file, args, options, pid: FakePty.nextPid++, written: [], sizes: [], signals: [], paused: 0, resumed: 0 });
  }
  onData(listener) { this.on("data", listener); return { dispose: () => this.off("data", listener) }; }
  onExit(listener) { this.on("exit", listener); return { dispose: () => this.off("exit", listener) }; }
  write(data) { this.written.push(data); }
  resize(cols, rows) { this.sizes.push([cols, rows]); }
  pause() { this.paused += 1; }
  resume() { this.resumed += 1; }
  kill(signal) { this.signals.push(signal || "SIGHUP"); if (!signal) setTimeout(() => this.emit("exit", { exitCode: 0, signal: 1 }), 0); }
}
FakePty.nextPid = 4000;

const catalog = () => ({ ok: true, default: "zsh", shells: [
  { id: "zsh", name: "zsh", path: "/bin/zsh", default: true }, { id: "bash", name: "bash", path: "/bin/bash", default: false }, { id: "sh", name: "sh", path: "/bin/sh", default: false }] });

async function setup(t, overrides = {}) {
  const project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-terminals-")));
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  await fs.mkdir(path.join(project, "codebase", "src"), { recursive: true });
  const spawned = [];
  const timers = [];
  const setTimer = (fn, ms) => { const timer = { fn, ms, cleared: false, unref() {} }; timers.push(timer); return timer; };
  const clearTimer = (timer) => { if (timer) timer.cleared = true; };
  const fire = (predicate = () => true) => { for (const timer of timers.splice(0)) if (!timer.cleared && predicate(timer)) timer.fn(); };
  const terminals = createTerminals({
    getProjectRoot: () => project,
    loadPty: () => ({ spawn: (file, args, options) => { const child = new FakePty(file, args, options); spawned.push(child); return child; } }),
    platform: "darwin", env: { PATH: "/usr/bin:/bin", HOME: "/Users/tester", SHELL: "/bin/zsh", ELECTRON_RUN_AS_NODE: "1" }, homeDir: "/Users/tester",
    findShells: catalog, resolve: () => null, locale: () => "it-IT",
    fileSystem: { ...require("node:fs"), statSync: (file) => { if (file.startsWith("/usr/share/locale/")) { if (file.endsWith("it_IT.UTF-8")) return { isDirectory: () => true }; throw new Error("ENOENT"); } return require("node:fs").statSync(file); } },
    run: (cmd, args, options, callback) => callback(null, `p${args[2]}\nfcwd\nn${path.join(project, "codebase", "src")}\n`),
    setTimer, clearTimer, ...overrides,
  });
  const events = [];
  const sink = { data: (id, text) => events.push(["data", id, text]), exit: (id, info) => events.push(["exit", id, info]) };
  return { project, terminals, spawned, timers, fire, events, sink };
}

test("shells offered to the terminal are the workflow ones plus the extras found on the computer", () => {
  const found = new Set(["/opt/homebrew/bin/fish", "C:\\Program Files\\Git\\bin\\bash.exe"]);
  const resolve = (candidate) => (found.has(candidate) ? candidate : null);
  const mac = createTerminals({ getProjectRoot: () => "/p", findShells: catalog, resolve, platform: "darwin", env: { SHELL: "/opt/homebrew/bin/fish" } });
  assert.deepEqual(mac.shells(), { ok: true, default: "fish", shells: [
    { id: "zsh", name: "zsh", path: "/bin/zsh", default: false }, { id: "bash", name: "bash", path: "/bin/bash", default: false },
    { id: "sh", name: "sh", path: "/bin/sh", default: false }, { id: "fish", name: "fish", path: "/opt/homebrew/bin/fish", default: true }] });
  const windows = createTerminals({ getProjectRoot: () => "C:\\p", platform: "win32", resolve,
    env: { ProgramFiles: "C:\\Program Files", SystemRoot: "C:\\Windows" },
    findShells: () => ({ ok: true, default: "cmd", shells: [{ id: "cmd", name: "cmd", path: "C:\\Windows\\System32\\cmd.exe", default: true }, { id: "powershell", name: "PowerShell", path: "C:\\ps.exe", default: false }] }) });
  assert.deepEqual(windows.shells().shells.map((shell) => [shell.id, shell.name, shell.default]), [["cmd", "cmd", true], ["powershell", "PowerShell", false], ["gitbash", "Git Bash", false]]);
  assert.deepEqual(extraShells("linux", {}).map(([id]) => id), ["fish"]);
  assert.deepEqual(extraShells("win32", { ProgramFiles: "C:\\PF" }).map(([id]) => id), ["gitbash", "wsl"]);
  const none = createTerminals({ getProjectRoot: () => "/p", findShells: () => ({ ok: false, shells: [] }), resolve: () => null, platform: "linux", env: {} });
  assert.deepEqual(none.shells(), { ok: false, shells: [], default: "" });
  assert.deepEqual([shellArguments("zsh", "darwin"), shellArguments("zsh", "linux"), shellArguments("pwsh", "win32"), shellArguments("gitbash", "win32"), shellArguments("cmd", "win32")],
    [["-l"], [], ["-NoLogo"], ["--login", "-i"], []]);
});

test("a session starts the chosen shell in the codebase with a terminal environment and relays its output", async (t) => {
  const { project, terminals, spawned, fire, events, sink } = await setup(t);
  const created = await terminals.create(7, { shell: "bash", cols: 100, rows: 30 }, sink);
  assert.deepEqual(created, { ok: true, id: created.id, pid: 4000, shell: { id: "bash", name: "bash" }, cwd: path.join(project, "codebase"), cols: 100, rows: 30 });
  assert.match(created.id, /^t[a-z0-9]{6,40}$/);
  const [child] = spawned;
  assert.deepEqual([child.file, child.args], ["/bin/bash", ["-l"]]);
  assert.deepEqual([child.options.name, child.options.cols, child.options.rows, child.options.cwd], ["xterm-256color", 100, 30, path.join(project, "codebase")]);
  assert.deepEqual(child.options.env, { PATH: "/usr/bin:/bin", HOME: "/Users/tester", SHELL: "/bin/zsh", TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "YAAM", LANG: "it_IT.UTF-8" });
  child.emit("data", "$ ");
  child.emit("data", "ls\r\n");
  assert.deepEqual(events, [], "bursts travel together");
  fire();
  assert.deepEqual(events, [["data", created.id, "$ ls\r\n"]]);
  assert.equal(terminals.write(7, created.id, "echo hi\r"), true);
  assert.equal(terminals.write(8, created.id, "stolen"), false, "another page cannot type into the session");
  assert.equal(terminals.write(7, created.id, 42), false);
  assert.deepEqual(child.written, ["echo hi\r"]);
  assert.equal(terminals.resize(7, created.id, 120, 40), true);
  assert.equal(terminals.resize(7, created.id, 120, 40), true, "same size is not repeated");
  assert.equal(terminals.resize(7, created.id, 0, 99999), true, "out-of-range sizes keep the current ones");
  assert.deepEqual(child.sizes, [[120, 40]]);
  assert.deepEqual(terminals.list(7), [{ id: created.id, pid: 4000, shell: "bash", cwd: path.join(project, "codebase"), cols: 120, rows: 40 }]);
  child.emit("data", "bye");
  child.emit("exit", { exitCode: 3, signal: 0 });
  assert.deepEqual(events.slice(1), [["data", created.id, "bye"], ["exit", created.id, { exitCode: 3, signal: 0 }]], "pending output arrives before the exit");
  assert.deepEqual(terminals.list(), []);
  assert.equal(terminals.write(7, created.id, "late"), false);
});

test("the default shell, a remembered id and a remembered folder are honoured; missing folders fall back", async (t) => {
  const { project, terminals, spawned, sink } = await setup(t);
  const one = await terminals.create(7, { id: "tremembered1", cwd: "codebase/src" }, sink);
  assert.deepEqual([one.id, one.shell.id, one.cwd, one.cols, one.rows], ["tremembered1", "zsh", path.join(project, "codebase", "src"), 80, 24]);
  const two = await terminals.create(7, { id: "tremembered1", shell: "nope", cwd: "codebase/gone" }, sink);
  assert.notEqual(two.id, "tremembered1", "an id in use gets a fresh one");
  assert.deepEqual([two.shell.id, two.cwd], ["zsh", path.join(project, "codebase")]);
  const three = await terminals.create(7, { id: "bad id", cwd: "../../outside" }, sink);
  assert.match(three.id, /^t[a-z0-9]{6,40}$/);
  assert.equal(three.cwd, path.join(project, "codebase"), "a relative folder never leaves the project");
  const four = await terminals.create(7, { cwd: os.tmpdir() }, sink);
  assert.equal(four.cwd, await fs.realpath(os.tmpdir()) === os.tmpdir() ? os.tmpdir() : path.normalize(os.tmpdir()));
  assert.equal(spawned.length, 4);
  assert.deepEqual([terminals.describeFolder(project, path.join(project, "codebase", "src")), terminals.describeFolder(project, project), terminals.describeFolder(project, "/tmp"), terminals.describeFolder(project, "")],
    ["codebase/src", ".", "/tmp", ""]);
});

test("output is paused when the page falls behind and resumed once it caught up", async (t) => {
  const { terminals, spawned, fire, events, sink } = await setup(t);
  const { id } = await terminals.create(7, {}, sink);
  const [child] = spawned;
  child.emit("data", "x".repeat(HIGH_WATER));
  fire();
  assert.equal(child.paused, 0);
  child.emit("data", "y");
  fire();
  assert.equal(child.paused, 1, "more than the high-water mark is waiting");
  terminals.ack(7, id, HIGH_WATER + 1 - LOW_WATER - 1);
  assert.equal(child.resumed, 0, "still above the low-water mark");
  terminals.ack(8, id, 100000);
  assert.equal(child.resumed, 0, "acknowledgements of another page are ignored");
  terminals.ack(7, id, 1);
  assert.equal(child.resumed, 1);
  terminals.ack(7, id, 1e9);
  assert.equal(child.resumed, 1, "not resumed twice");
  assert.equal(events.length, 2);
});

test("killing hangs up first, kills a shell that survives, and every session dies with its page", async (t) => {
  const { terminals, spawned, fire, events, sink } = await setup(t);
  const a = await terminals.create(7, {}, sink), b = await terminals.create(7, {}, sink), c = await terminals.create(9, {}, sink);
  assert.deepEqual(terminals.kill(9, a.id), { ok: false }, "another page cannot close the session");
  assert.deepEqual(terminals.kill(7, a.id), { ok: true });
  assert.deepEqual(spawned[0].signals, ["SIGHUP"]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(events.at(-1), ["exit", a.id, { exitCode: 0, signal: 1 }]);
  fire();
  assert.deepEqual(spawned[0].signals, ["SIGHUP"], "an exited shell is not killed again");
  spawned[1].kill = function (signal) { this.signals.push(signal || "SIGHUP"); }; // ignores the hang-up
  assert.equal(terminals.closeAll(7), 1);
  assert.deepEqual(spawned[1].signals, ["SIGHUP"]);
  fire();
  assert.deepEqual(spawned[1].signals, ["SIGHUP", "SIGKILL"]);
  assert.deepEqual(spawned[2].signals, [], "sessions of other pages are untouched");
  assert.equal(terminals.closeAll(), 2, "sessions still recorded are hung up when the app leaves");
  assert.deepEqual(spawned[2].signals, ["SIGHUP"]);
  assert.deepEqual(terminals.kill(7, "tunknown1"), { ok: false });
  void b;
});

test("the folder a shell is working in is asked from the system, one question at a time", async (t) => {
  let probes = 0;
  const { project, terminals, sink } = await setup(t, { run: (cmd, args, options, callback) => { probes += 1; setTimeout(() => callback(null, `p${args[2]}\nfcwd\nn${path.join(project, "codebase", "src")}\n`), 5); } });
  const { id } = await terminals.create(7, {}, sink);
  assert.deepEqual(await Promise.all([terminals.currentCwd(7, id), terminals.currentCwd(7, id)]), [path.join(project, "codebase", "src"), path.join(project, "codebase", "src")]);
  assert.equal(probes, 1, "simultaneous questions share one answer");
  assert.equal(await terminals.currentCwd(7, id), path.join(project, "codebase", "src"));
  assert.equal(probes, 2, "later questions ask again");
  assert.equal(await terminals.currentCwd(8, id), null);
  assert.equal(await terminals.currentCwd(7, "tunknown1"), null);
  const failing = await setup(t, { run: (cmd, args, options, callback) => callback(new Error("lsof missing"), "") });
  const other = await failing.terminals.create(7, {}, failing.sink);
  assert.equal(await failing.terminals.currentCwd(7, other.id), path.join(failing.project, "codebase"), "falls back to the last known folder");
  const linux = await setup(t, { platform: "linux", env: { PATH: "/bin" }, fileSystem: { ...require("node:fs"), promises: { ...fs, readlink: async (file) => (/^\/proc\/\d+\/cwd$/.test(file) ? "/srv/work" : Promise.reject(new Error("ENOENT"))) } } });
  const third = await linux.terminals.create(7, {}, linux.sink);
  assert.ok(third.pid > 0);
  assert.equal(await linux.terminals.currentCwd(7, third.id), "/srv/work");
  assert.equal(linux.spawned[0].options.env.LANG, "C.UTF-8");
  assert.deepEqual(linux.spawned[0].args, []);
});

test("failures are reported with translatable keys instead of exceptions", async (t) => {
  const { terminals, sink } = await setup(t, { loadPty: () => { throw new Error("no native module"); } });
  assert.deepEqual(await terminals.create(7, {}, sink), { ok: false, errorKey: ERRORS.unavailable, detail: "no native module" });
  const broken = await setup(t, { loadPty: () => ({ spawn: () => { throw new Error("posix_spawnp failed"); } }) });
  assert.deepEqual(await broken.terminals.create(7, {}, broken.sink), { ok: false, errorKey: ERRORS.start, detail: "posix_spawnp failed" });
  const noShell = await setup(t, { findShells: () => ({ ok: false, shells: [] }) });
  assert.deepEqual(await noShell.terminals.create(7, {}, noShell.sink), { ok: false, errorKey: ERRORS.shell });
  const closed = createTerminals({ getProjectRoot: () => null, loadPty: () => ({ spawn() {} }) });
  assert.deepEqual(await closed.create(7, {}, sink), { ok: false, errorKey: ERRORS.start });
});
