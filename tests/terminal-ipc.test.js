const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { pathToFileURL } = require("node:url");
const paths = require("../src/main/paths");
const { registerTerminalIpc } = require("../src/main/terminal-ipc");
const { createTerminals, ERRORS } = require("../src/main/terminals");
const preloadSource = fs.readFileSync(paths.PRELOAD, "utf8");

class FakePty extends EventEmitter {
  constructor(file, args, options) { super(); Object.assign(this, { file, args, options, pid: 5000 + FakePty.count++, written: [], signals: [] }); }
  onData(listener) { this.on("data", listener); }
  onExit(listener) { this.on("exit", listener); }
  write(data) { this.written.push(data); }
  resize() {}
  pause() {}
  resume() {}
  kill(signal) { this.signals.push(signal || "SIGHUP"); setTimeout(() => this.emit("exit", { exitCode: 0, signal: 1 }), 0); }
}
FakePty.count = 0;

// The real preload talks to the real handlers through an in-memory IPC pair.
async function bridge(t, { open = true } = {}) {
  const project = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "YAAM-terminal-ipc-")));
  t.after(() => fsp.rm(project, { recursive: true, force: true }));
  await fsp.mkdir(path.join(project, "codebase", "src"), { recursive: true });
  await fsp.mkdir(path.join(project, "YAAM-data", "editor"), { recursive: true });
  const handlers = new Map(), spawned = [];
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) });
  let projectRoot = open ? project : null;
  const terminals = createTerminals({ getProjectRoot: () => projectRoot, platform: "linux", env: { PATH: "/bin" }, homeDir: os.homedir(),
    loadPty: () => ({ spawn: (file, args, options) => { const child = new FakePty(file, args, options); spawned.push(child); return child; } }),
    findShells: () => ({ ok: true, default: "bash", shells: [{ id: "bash", name: "bash", path: "/bin/bash", default: true }, { id: "sh", name: "sh", path: "/bin/sh", default: false }] }),
    resolve: () => null,
    fileSystem: { ...fs, promises: { ...fsp, readlink: async (file) => { const child = spawned.find((item) => `/proc/${item.pid}/cwd` === file); if (!child) throw new Error("ENOENT"); return child.currentCwd || child.options.cwd; } } } });
  registerTerminalIpc({ ipcMain, terminals, getProjectRoot: () => projectRoot, projectPage: paths.rendererFile("project.html") });
  function makeSender(id, url) {
    const sender = Object.assign(new EventEmitter(), { id, sent: [], isDestroyed: () => false, send(channel, payload) { this.sent.push([channel, payload]); } });
    sender.mainFrame = { url };
    return sender;
  }
  const sender = makeSender(7, pathToFileURL(paths.rendererFile("project.html")).href);
  const event = { sender, senderFrame: sender.mainFrame };
  function expose(from) {
    let api;
    const ipcRenderer = new EventEmitter();
    ipcRenderer.invoke = (channel, ...args) => Promise.resolve(handlers.get(channel)(from, ...structuredClone(args))).then((value) => structuredClone(value));
    ipcRenderer.send = (channel, ...args) => ipcMain.emit(channel, from, ...structuredClone(args));
    vm.runInNewContext(preloadSource, { process: { platform: process.platform }, require: () => ({ ipcRenderer, webUtils: {}, contextBridge: { exposeInMainWorld(_name, exposed) { api = exposed; } } }) });
    return { api, ipcRenderer };
  }
  return { project, terminals, spawned, sender, event, makeSender, expose, ...expose(event), setProject: (value) => { projectRoot = value; } };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("the preload API starts shells, types into them, resizes them and receives their output and exit", async (t) => {
  const f = await bridge(t);
  const { api, spawned, sender } = f;
  assert.deepEqual(await api.listTerminalShells(), { ok: true, default: "bash", shells: [{ id: "bash", name: "bash", path: "/bin/bash", default: true }, { id: "sh", name: "sh", path: "/bin/sh", default: false }] });
  const created = await api.createTerminal({ shell: "sh", cols: 90, rows: 20 });
  assert.deepEqual(created, { ok: true, id: created.id, pid: 5000, shell: { id: "sh", name: "sh" }, cwd: path.join(f.project, "codebase"), cols: 90, rows: 20 });
  api.writeTerminal(created.id, "ls\r");
  api.resizeTerminal(created.id, 100, 25);
  assert.deepEqual(spawned[0].written, ["ls\r"]);
  spawned[0].emit("data", "main.c\r\n");
  await settle();
  const received = [];
  const stop = api.onTerminalData((chunk) => received.push(chunk));
  f.ipcRenderer.emit("terminal:data", {}, sender.sent[0][1]);
  assert.deepEqual(received, [{ id: created.id, text: "main.c\r\n" }]);
  stop();
  api.ackTerminal(created.id, 8);
  assert.deepEqual(await api.killTerminal(created.id), { ok: true });
  await settle();
  assert.deepEqual(sender.sent.at(-1), ["terminal:exit", { id: created.id, exitCode: 0, signal: 1 }]);
  const exits = [];
  api.onTerminalExit((info) => exits.push(info));
  f.ipcRenderer.emit("terminal:exit", {}, sender.sent.at(-1)[1]);
  assert.deepEqual(exits, [{ id: created.id, exitCode: 0, signal: 1 }]);
  assert.deepEqual(await api.killTerminal(created.id), { ok: false });
});

test("sessions are remembered in YAAM-data/editor with the folder each live shell is in, and restored from there", async (t) => {
  const f = await bridge(t);
  const { api, spawned } = f;
  assert.deepEqual(await api.loadTerminalSessions(), { ok: true, state: { version: 1, sessions: [] } });
  const one = await api.createTerminal({ shell: "bash", cwd: "codebase/src" });
  const two = await api.createTerminal({ shell: "sh" });
  spawned[1].currentCwd = "/srv/elsewhere";
  const saved = await api.saveTerminalSessions({ sessions: [
    { id: one.id, shell: "bash", name: "bash", cols: 80, rows: 24, history: "$ pwd\r\n" },
    { id: two.id, shell: "sh", name: "sh 2", cols: 80, rows: 24, history: "" },
    { id: "tgone000", shell: "sh", name: "closed earlier", cwd: "codebase", history: "" },
  ] });
  assert.deepEqual(saved, { ok: true });
  const file = JSON.parse(await fsp.readFile(path.join(f.project, "YAAM-data", "editor", "terminal-sessions.json"), "utf8"));
  assert.deepEqual(file.sessions.map((session) => [session.id, session.cwd, session.history]),
    [[one.id, "codebase/src", "$ pwd\r\n"], [two.id, "/srv/elsewhere", ""], ["tgone000", "codebase", ""]]);
  assert.deepEqual(await api.loadTerminalSessions(), { ok: true, state: file });
  // Restoring reuses the remembered id and folder.
  const restored = await api.createTerminal({ id: one.id, shell: "bash", cwd: "codebase/src" });
  assert.notEqual(restored.id, one.id, "the id is still in use by the live session");
  await api.killTerminal(one.id);
  await settle();
  const again = await api.createTerminal({ id: one.id, shell: "bash", cwd: "codebase/src" });
  assert.deepEqual([again.id, again.cwd], [one.id, path.join(f.project, "codebase", "src")]);
});

test("only the project page may use the terminal channels, and its sessions die when it leaves", async (t) => {
  const f = await bridge(t);
  const { api, spawned, sender } = f;
  const created = await api.createTerminal({});
  assert.equal(created.ok, true);
  const preview = f.makeSender(8, pathToFileURL(paths.rendererFile("preview.html")).href);
  const previewEvent = { sender: preview, senderFrame: preview.mainFrame };
  const other = f.expose(previewEvent).api;
  assert.deepEqual(await other.listTerminalShells(), { ok: false, shells: [], default: "" });
  assert.deepEqual(await other.createTerminal({}), { ok: false, errorKey: ERRORS.start });
  assert.equal((await other.createTerminal({ pythonFile: "src/main.py" })).ok, false);
  assert.equal((await other.pythonSettings()).ok, false);
  assert.equal((await other.pythonSettings({ executable: "/usr/bin/python3" })).ok, false);
  assert.equal((await other.nodeSettings({ executable: process.execPath })).ok, false);
  other.writeTerminal(created.id, "stolen");
  assert.deepEqual(await other.killTerminal(created.id), { ok: false });
  assert.deepEqual(await other.loadTerminalSessions(), { ok: false, state: { version: 1, sessions: [] } });
  assert.deepEqual(await other.saveTerminalSessions({ sessions: [] }), { ok: false });
  assert.deepEqual(spawned[0].written, []);
  const subframe = { sender, senderFrame: { url: sender.mainFrame.url } };
  assert.equal((await f.expose(subframe).api.pythonSettings()).ok, false);
  assert.deepEqual(await f.expose(subframe).api.createTerminal({}), { ok: false, errorKey: ERRORS.start }, "frames of the page are not the page");
  sender.emit("did-start-navigation", {}, "file:///index.html", false, true);
  await settle();
  assert.deepEqual(spawned[0].signals, ["SIGHUP"]);
  assert.deepEqual(f.terminals.list(), []);
  const again = await api.createTerminal({});
  sender.emit("destroyed");
  await settle();
  assert.deepEqual(spawned[1].signals, ["SIGHUP"]);
  void again;
  f.setProject(null);
  assert.deepEqual(await api.createTerminal({}), { ok: false, errorKey: ERRORS.start }, "no project, no shells");
  assert.deepEqual(await api.loadTerminalSessions(), { ok: false, state: { version: 1, sessions: [] } });
});

test("Node launches only one supported project script using the selected executable", async t => {
  const { api, project, spawned } = await bridge(t);
  assert.deepEqual(await api.nodeSettings(), { ok: true, config: { executable: "" } });
  await api.nodeSettings({ executable: process.execPath });
  const script = "src/a file.cjs";
  const source = path.join(project, "codebase", script);
  await fsp.writeFile(source, "console.log(42)");
  for (const options of [{ nodeFile: "../outside.js" }, { nodeFile: "missing.js" }, { nodeFile: "file.py" },
    { nodeFile: script, pythonFile: "file.py" }, { nodeFile: script, cFile: "file.c" }]) {
    assert.equal((await api.createTerminal(options)).ok, false);
  }
  assert.equal(spawned.length, 0);
  const run = await api.createTerminal({ nodeFile: script });
  assert.equal(run.persistent, false);
  assert.deepEqual(run.shell, { id: "node", name: "Node.js" });
  assert.deepEqual([spawned[0].file, spawned[0].args, spawned[0].options.cwd],
    [process.execPath, ["--", source], path.dirname(source)]);
  assert.deepEqual((await api.pythonSettings()).config, { executable: "" });
  await api.killTerminal(run.id);
});
