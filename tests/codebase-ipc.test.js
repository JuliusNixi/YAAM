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
const { registerCodebaseIpc } = require("../src/main/codebase-ipc");
const preloadSource = fs.readFileSync(paths.PRELOAD, "utf8");
const mainSource = fs.readFileSync(path.join(paths.MAIN_DIR, "main.js"), "utf8");

// The real preload talks to the real handlers through an in-memory IPC pair.
async function bridge(t, { open = true } = {}) {
  const project = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "YAAM-codebase-ipc-")));
  t.after(() => fsp.rm(project, { recursive: true, force: true }));
  await fsp.mkdir(path.join(project, "codebase", "src"), { recursive: true });
  await fsp.mkdir(path.join(project, "YAAM-data", "editor"), { recursive: true });
  await fsp.writeFile(path.join(project, "codebase", "src", "main.py"), "print('ciao')\n");
  const handlers = new Map(), trashed = [], revealed = [], clipboard = [], sent = [], watchers = [];
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) });
  const fileSystem = { watch(dir, options, listener) {
    const watcher = Object.assign(new EventEmitter(), { dir, options, listener, closed: false, close() { this.closed = true; } });
    watchers.push(watcher);
    return watcher;
  } };
  let projectRoot = open ? project : null;
  const registered = registerCodebaseIpc({ ipcMain, getProjectRoot: () => projectRoot, projectPage: paths.rendererFile("project.html"),
    trashItem: async (file) => { trashed.push(file); await fsp.rm(file, { recursive: true }); },
    showItemInFolder: (file) => revealed.push(file), writeClipboardText: (text) => clipboard.push(text), fileSystem, debounceMs: 5 });
  const sender = Object.assign(new EventEmitter(), { id: 7, isDestroyed: () => false, send: (channel, ...args) => sent.push([channel, ...args]) });
  sender.mainFrame = { url: pathToFileURL(paths.rendererFile("project.html")).href };
  const event = { sender, senderFrame: sender.mainFrame };
  function expose(from) {
    let api;
    const ipcRenderer = new EventEmitter();
    ipcRenderer.invoke = (channel, ...args) => Promise.resolve(handlers.get(channel)(from, ...structuredClone(args))).then((value) => structuredClone(value));
    ipcRenderer.send = (channel, ...args) => ipcMain.emit(channel, from, ...structuredClone(args));
    vm.runInNewContext(preloadSource, { process: { platform: process.platform }, require: () => ({ ipcRenderer, webUtils: {}, contextBridge: { exposeInMainWorld(_name, exposed) { api = exposed; } } }) });
    return { api, ipcRenderer };
  }
  return { project, handlers, trashed, revealed, clipboard, sent, watchers, sender, event, registered, expose, ...expose(event),
    setProject: (value) => { projectRoot = value; }, at: (...parts) => path.join(project, "codebase", ...parts) };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the preload API drives every file operation inside the project's codebase folder", async (t) => {
  const f = await bridge(t);
  const { api } = f;
  assert.deepEqual((await api.listCodebase("")).entries, [{ kind: "folder", name: "src", path: "src" }]);
  assert.deepEqual(await api.createCodebaseFolder("", "docs"), { ok: true, kind: "folder", name: "docs", path: "docs" });
  assert.deepEqual(await api.createCodebaseFile("docs", "notes.md"), { ok: true, kind: "file", name: "notes.md", path: "docs/notes.md" });
  assert.deepEqual(await api.renameCodebaseEntry("docs/notes.md", "guide.md"), { ok: true, kind: "file", name: "guide.md", path: "docs/guide.md" });
  assert.deepEqual(await api.copyCodebaseEntry("docs/guide.md", "src"), { ok: true, kind: "file", name: "guide.md", path: "src/guide.md" });
  assert.deepEqual(await api.moveCodebaseEntry("src/guide.md", ""), { ok: true, kind: "file", name: "guide.md", path: "guide.md" });
  const read = await api.readCodebaseFile("src/main.py");
  assert.deepEqual([read.ok, read.content, read.encoding], [true, "print('ciao')\n", "utf8"]);
  const written = await api.writeCodebaseFile("src/main.py", "print('salve')\n", { encoding: read.encoding, expectedVersion: read.version });
  assert.equal(written.ok, true);
  assert.equal(await fsp.readFile(f.at("src", "main.py"), "utf8"), "print('salve')\n");
  const stale = await api.writeCodebaseFile("src/main.py", "print('vecchio')\n", { encoding: "utf8", expectedVersion: read.version });
  assert.deepEqual(stale, { ok: false, errorKey: "The file has changed on disk.", conflict: true });
  assert.equal((await api.writeCodebaseFile("src/main.py", "print('forzato')\n", { expectedVersion: read.version, overwrite: true })).ok, true);
  assert.deepEqual([(await api.statCodebaseEntry("src/main.py")).kind, (await api.statCodebaseEntry("nope")).missing], ["file", true]);
  assert.deepEqual(await api.deleteCodebaseEntry("guide.md"), { ok: true, trashed: true });
  assert.deepEqual(f.trashed, [f.at("guide.md")]);
  assert.deepEqual(await api.deleteCodebaseEntry("docs", true), { ok: true, trashed: false });
  assert.deepEqual((await api.listCodebase("")).entries.map((entry) => entry.path), ["src"]);
  const external = path.join(f.project, "drop.txt");
  await fsp.writeFile(external, "dropped");
  assert.deepEqual(await api.importCodebaseFiles([external], "src"), { ok: true, skipped: 0, imported: [{ kind: "file", name: "drop.txt", path: "src/drop.txt" }] });
  assert.deepEqual(await api.revealCodebaseEntry("src/main.py"), { ok: true });
  assert.deepEqual(f.revealed, [f.at("src", "main.py")]);
  assert.deepEqual([await api.copyCodebasePath("src/main.py"), await api.copyCodebasePath("src/main.py", true), await api.copyCodebasePath("", true)], [{ ok: true }, { ok: true }, { ok: true }]);
  assert.deepEqual(f.clipboard, [f.at("src", "main.py"), "codebase/src/main.py", "codebase"]);
  assert.deepEqual(await api.copyCodebasePath("ghost.txt"), { ok: false, errorKey: "Could not copy the path." });
  assert.deepEqual(await api.revealCodebaseEntry("../outside"), { ok: false, errorKey: "Could not show the file." });
});

test("a missing codebase folder is recreated for the explorer and editor state round-trips", async (t) => {
  const f = await bridge(t);
  await fsp.rm(f.at(), { recursive: true });
  assert.deepEqual(await f.api.listCodebase(""), { ok: true, path: "", entries: [] });
  assert.equal((await fsp.stat(f.at())).isDirectory(), true);
  assert.deepEqual(await f.api.loadCodeEditorState(), { ok: true, state: { version: 1, expanded: [], layout: null, active: "", activeTerminal: "", terminalShell: "", views: {}, git: { open: true, height: 0, collapsed: [] } } });
  assert.deepEqual(await f.api.saveCodeEditorState({ expanded: ["src"], layout: { file: "src/main.py" }, active: "src/main.py" }), { ok: true });
  assert.deepEqual((await f.api.loadCodeEditorState()).state, { version: 1, expanded: ["src"], layout: { file: "src/main.py" }, active: "src/main.py", activeTerminal: "", terminalShell: "", views: {}, git: { open: true, height: 0, collapsed: [] } });
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(f.project, "YAAM-data", "editor", "code-editor.json"), "utf8")).expanded, ["src"]);
});

test("without an open project, from another page or from a sub-frame nothing is reachable", async (t) => {
  const closed = await bridge(t, { open: false });
  assert.deepEqual(await closed.api.listCodebase(""), { ok: false, errorKey: "Could not load the codebase." });
  assert.deepEqual(await closed.api.readCodebaseFile("src/main.py"), { ok: false, errorKey: "Could not open the file." });
  assert.deepEqual(await closed.api.saveCodeEditorState({ expanded: ["x"] }), { ok: false });
  assert.equal((await closed.api.loadCodeEditorState()).ok, false);

  const f = await bridge(t);
  const foreign = { sender: f.sender, senderFrame: { url: pathToFileURL(paths.rendererFile("settings.html")).href } };
  const frame = { sender: f.sender, senderFrame: { url: f.sender.mainFrame.url } };
  const remote = { sender: f.sender, senderFrame: { url: "https://example.invalid/project.html" } };
  for (const untrusted of [foreign, frame, remote]) {
    const { api, ipcRenderer } = f.expose(untrusted);
    assert.deepEqual(await api.listCodebase(""), { ok: false, errorKey: "Could not load the codebase." });
    assert.deepEqual(await api.writeCodebaseFile("src/main.py", "hacked"), { ok: false, errorKey: "Could not write the file." });
    assert.deepEqual(await api.deleteCodebaseEntry("src", true), { ok: false, errorKey: "Could not delete the file." });
    assert.deepEqual(await api.importCodebaseFiles([f.at("src", "main.py")], ""), { ok: false, errorKey: "Could not import the files." });
    assert.deepEqual(await api.saveCodeEditorState({ expanded: ["x"] }), { ok: false });
    api.onCodebaseChanged(() => {});
    assert.equal(ipcRenderer.listenerCount("codebase:changed"), 1);
  }
  assert.equal(f.watchers.length, 0);
  assert.equal(await fsp.readFile(f.at("src", "main.py"), "utf8"), "print('ciao')\n");
});

test("changes on disk reach the page once per burst, ignoring version-control internals", async (t) => {
  const f = await bridge(t);
  let calls = 0;
  const stop = f.api.onCodebaseChanged(() => { calls += 1; });
  f.ipcRenderer.on("codebase:changed", () => {});
  assert.equal(f.watchers.length, 1);
  const watcher = f.watchers[0];
  assert.deepEqual([watcher.dir, watcher.options], [f.at(), { recursive: true, persistent: false }]);
  for (const name of [".git/index", ".git\\objects\\ab", "src/.DS_Store"]) watcher.listener("change", name);
  await wait(25);
  assert.deepEqual(f.sent, []);
  for (let index = 0; index < 50; index += 1) watcher.listener("change", `src/file${index}.js`);
  watcher.listener("rename", null);
  await wait(25);
  assert.deepEqual(f.sent, [["codebase:changed"]]);
  // Subscribing again replaces the watch; leaving the project page releases it.
  f.api.onCodebaseChanged(() => {});
  assert.deepEqual([f.watchers.length, watcher.closed, f.watchers[1].closed], [2, true, false]);
  f.watchers[1].listener("change", "late.txt");
  f.sender.emit("did-start-navigation", {}, "file:///index.html", false, true);
  assert.equal(f.watchers[1].closed, true);
  await wait(25);
  assert.deepEqual(f.sent, [["codebase:changed"]]);
  stop();
  assert.equal(calls, 0, "the fixture sender records deliveries instead of dispatching them");
  // In-page navigation and sub-frames keep the watch; errors and destruction drop it.
  f.api.onCodebaseChanged(() => {});
  f.sender.emit("did-start-navigation", {}, "file:///project.html#x", true, true);
  f.sender.emit("did-start-navigation", {}, "https://frame.invalid", false, false);
  assert.equal(f.watchers[2].closed, false);
  f.watchers[2].emit("error", new Error("EMFILE"));
  assert.equal(f.watchers[2].closed, true);
  f.api.onCodebaseChanged(() => {});
  f.sender.emit("destroyed");
  assert.equal(f.watchers[3].closed, true);
  f.api.onCodebaseChanged(() => {});
  f.registered.close();
  assert.equal(f.watchers[4].closed, true);
});

test("main.js registers the codebase bridge and asks before discarding unsaved code", async () => {
  const handlers = new Map(), dialogs = [], scripts = [];
  let response = 0, saved = true;
  const win = { isDestroyed: () => false, webContents: { executeJavaScript: async (script) => { scripts.push(script); return saved; } } };
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) });
  const app = Object.assign(new EventEmitter(), { setName() {}, whenReady: () => new Promise(() => {}), getPath: () => os.tmpdir(), exit() {} });
  const dialog = { showMessageBox: async (_win, options) => { dialogs.push(options); return { response }; } };
  const unused = new Proxy({}, { get: () => () => ({}) });
  const context = vm.createContext({ process, setTimeout, clearTimeout, require(name) {
    if (name === "electron") return { protocol: { registerSchemesAsPrivileged() {} }, app, ipcMain, dialog, shell: {}, clipboard: {}, BrowserWindow: { getAllWindows: () => [win], getFocusedWindow: () => win, fromWebContents: () => win } };
    if (["path", "fs", "fs/promises", "os", "node:url"].includes(name)) return require(name);
    if (name === "./paths") return paths;
    if (name === "./codebase-ipc") return require("../src/main/codebase-ipc");
    if (name === "../shared/i18n") return { ...unused, translateMessage: text => text, interpolate: (value) => value };
    return unused;
  } });
  vm.runInContext(mainSource, context, { filename: "main.js" });
  for (const channel of ["codebase:list", "codebase:create-file", "codebase:create-folder", "codebase:rename", "codebase:move", "codebase:copy",
    "codebase:import", "codebase:delete", "codebase:stat", "codebase:read-file", "codebase:write-file", "codebase:reveal", "codebase:copy-path",
    "codebase:load-state", "codebase:save-state"]) assert.equal(typeof handlers.get(channel), "function", channel);
  assert.equal(ipcMain.listenerCount("codebase:watch") + ipcMain.listenerCount("codebase:unwatch"), 2);
  // Every codebase channel used by the preload has a main-process counterpart.
  const used = new Set([...preloadSource.matchAll(/"(codebase:[a-z-]+)"/g)].map((match) => match[1]));
  for (const channel of used) assert.ok(handlers.has(channel) || ipcMain.listenerCount(channel) > 0 || channel === "codebase:changed", channel);

  context.fixtureWin = win;
  const leave = () => vm.runInContext('saveCodeFilesBeforeLeaving(fixtureWin, "Quit")', context);
  assert.equal(await leave(), true);
  assert.equal(dialogs.length, 0, "clean editors never prompt");
  ipcMain.emit("codebase:dirty", {}, true);
  assert.equal(await leave(), false, "Cancel keeps the project open");
  // The options object belongs to the vm realm: compare plain copies.
  assert.deepEqual([[...dialogs[0].buttons], dialogs[0].cancelId, dialogs[0].defaultId, dialogs[0].message],
    [["Cancel", "No", "Yes"], 0, 2, "Some code files have unsaved changes. Save them before closing?"]);
  response = 1;
  assert.equal(await leave(), true, "No discards the edits");
  assert.equal(scripts.length, 0);
  response = 2;
  assert.equal(await leave(), true, "Yes saves first");
  assert.deepEqual(scripts, ["window.YAAMCode?.saveAll ? window.YAAMCode.saveAll() : true"]);
  saved = false;
  assert.equal(await leave(), false, "a failed save keeps the project open");
  ipcMain.emit("codebase:dirty", {}, false);
  assert.equal(await leave(), true);
  assert.equal(dialogs.length, 4);
});
