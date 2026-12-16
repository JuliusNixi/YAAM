const fsSync = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const codebase = require("./codebase");
const { loadCodeEditorState, saveCodeEditorState, defaultState } = require("./code-editor-state");

// Only the app's project page may browse or change the codebase. Preview
// frames and other documents never gain file access through these channels.
function registerCodebaseIpc({ ipcMain, getProjectRoot, projectPage, trashItem, showItemInFolder,
  writeClipboardText, fileSystem = fsSync, debounceMs = 200 }) {
  const trusted = (event) => {
    try {
      return event.senderFrame === event.sender.mainFrame &&
        path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(projectPage);
    } catch { return false; }
  };
  const codebaseRoot = () => {
    const project = getProjectRoot();
    return project ? path.join(project, codebase.CODEBASE_FOLDER) : null;
  };
  const text = (value) => (typeof value === "string" ? value : "");
  // Every file operation shares the same gate: trusted page and open project.
  const handle = (channel, errorKey, run) => ipcMain.handle(channel, async (event, payload) => {
    const root = trusted(event) ? codebaseRoot() : null;
    if (!root) return { ok: false, errorKey };
    try { return await run(root, payload, event); }
    catch { return { ok: false, errorKey }; }
  });

  handle("codebase:list", "Could not load the codebase.", (root, rel) => codebase.listDir(root, text(rel)));
  handle("codebase:create-file", "Could not create the file.", (root, payload) =>
    codebase.createFile(root, text(payload?.dir), payload?.name));
  handle("codebase:create-folder", "Could not create the folder.", (root, payload) =>
    codebase.createFolder(root, text(payload?.dir), payload?.name));
  handle("codebase:rename", "Could not rename the file.", (root, payload) =>
    codebase.renameEntry(root, text(payload?.from), payload?.to));
  handle("codebase:move", "Could not move the file.", (root, payload) =>
    codebase.moveEntry(root, text(payload?.from), text(payload?.toDir)));
  handle("codebase:copy", "Could not copy the file.", (root, payload) =>
    codebase.copyEntry(root, text(payload?.from), text(payload?.toDir)));
  handle("codebase:import", "Could not import the files.", (root, payload) =>
    codebase.importEntries(root, payload?.paths, text(payload?.toDir)));
  handle("codebase:delete", "Could not delete the file.", (root, payload) =>
    codebase.deleteEntry(root, text(payload?.path), { trash: trashItem, permanent: payload?.permanent === true }));
  handle("codebase:stat", "Could not open the file.", (root, rel) => codebase.statEntry(root, text(rel)));
  handle("codebase:read-file", "Could not open the file.", (root, rel) => codebase.readFile(root, text(rel)));
  handle("codebase:write-file", "Could not write the file.", (root, payload) =>
    codebase.writeFile(root, text(payload?.path), payload?.content, {
      encoding: text(payload?.encoding) || "utf8",
      expectedVersion: text(payload?.expectedVersion),
      overwrite: payload?.overwrite === true,
    }));
  handle("codebase:reveal", "Could not show the file.", async (root, rel) => {
    const target = await codebase.absolutePath(root, text(rel));
    if (!target) return { ok: false, errorKey: "Could not show the file." };
    showItemInFolder(target);
    return { ok: true };
  });
  handle("codebase:copy-path", "Could not copy the path.", async (root, payload) => {
    const rel = codebase.normalizeRel(text(payload?.path));
    const target = rel == null ? null : await codebase.absolutePath(root, rel);
    if (!target) return { ok: false, errorKey: "Could not copy the path." };
    // The relative form starts at the project root, as chats and agents expect.
    writeClipboardText(payload?.relative === true ? [codebase.CODEBASE_FOLDER, rel].filter(Boolean).join("/") : target);
    return { ok: true };
  });

  ipcMain.handle("codebase:load-state", async (event) => {
    const project = trusted(event) ? getProjectRoot() : null;
    return { ok: Boolean(project), state: project ? await loadCodeEditorState(project) : defaultState() };
  });
  ipcMain.handle("codebase:save-state", async (event, state) => {
    const project = trusted(event) ? getProjectRoot() : null;
    return project ? saveCodeEditorState(project, state) : { ok: false };
  });

  // One recursive watch per project page, released when it leaves the project.
  const watches = new Map();
  const observed = new WeakSet();
  function unwatch(sender) {
    const watch = watches.get(sender);
    if (!watch) return;
    watches.delete(sender);
    clearTimeout(watch.timer);
    try { watch.watcher.close(); } catch { /* already closed */ }
  }
  function watch(sender) {
    unwatch(sender);
    const root = codebaseRoot();
    if (!root || sender.isDestroyed?.()) return;
    const state = { watcher: null, timer: null };
    const changed = (_type, filename) => {
      if (filename && codebase.isHiddenRel(String(filename))) return;
      if (state.timer) return;
      state.timer = setTimeout(() => {
        state.timer = null;
        if (watches.get(sender) !== state) return;
        try { if (!sender.isDestroyed?.()) sender.send("codebase:changed"); }
        catch { /* the page closed between the event and its delivery */ }
      }, debounceMs);
      state.timer.unref?.();
    };
    try {
      state.watcher = fileSystem.watch(root, { recursive: true, persistent: false }, changed);
      state.watcher.on("error", () => unwatch(sender));
    } catch {
      return; // Unsupported or exhausted watchers: the explorer still refreshes on demand.
    }
    watches.set(sender, state);
    if (observed.has(sender)) return;
    observed.add(sender);
    sender.once?.("destroyed", () => unwatch(sender));
    sender.on?.("did-start-navigation", (_event, _url, inPlace, isMainFrame) => {
      if (isMainFrame && !inPlace) unwatch(sender);
    });
  }
  ipcMain.on("codebase:watch", (event) => { if (trusted(event)) watch(event.sender); });
  ipcMain.on("codebase:unwatch", (event) => unwatch(event.sender));

  return { close() { for (const sender of [...watches.keys()]) unwatch(sender); } };
}

module.exports = { registerCodebaseIpc };
