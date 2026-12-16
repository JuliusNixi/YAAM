const fsSync = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

// Only the app's project page may read or change the repository. Queries
// (status, log...) and actions (commit, push...) travel on two channels; the
// page learns of changes inside .git through a watcher, as it does for files.
const QUERIES = ["repository", "status", "log", "branches", "commitFiles", "showFile"];
const ACTIONS = ["init", "stage", "stageAll", "unstage", "discard", "discardAll", "commit", "push", "pull", "fetch", "merge", "abortMerge",
  "checkout", "createBranch", "deleteBranch", "stash", "stashPop"];

function registerGitIpc({ ipcMain, git, getProjectRoot, projectPage, fileSystem = fsSync, debounceMs = 300 }) {
  const trusted = (event) => {
    try {
      return event.senderFrame === event.sender.mainFrame &&
        path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(projectPage);
    } catch { return false; }
  };
  const call = (names) => async (event, name, payload) => {
    if (!trusted(event) || !getProjectRoot()) return { ok: false, errorKey: git.ERRORS.repository };
    if (!names.includes(name)) return { ok: false, errorKey: git.ERRORS.failed };
    return git[name](payload && typeof payload === "object" ? payload : {});
  };
  ipcMain.handle("git:query", call(QUERIES));
  ipcMain.handle("git:action", call(ACTIONS));

  // One watch of .git per project page: commits, branches and the index
  // change there while the codebase watcher only sees the working files.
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
    const root = git.root();
    if (!root || sender.isDestroyed?.()) return;
    const dir = path.join(root, ".git");
    const state = { watcher: null, timer: null };
    const changed = (_type, filename) => {
      // Lock files come and go with every command; only real changes count.
      if (filename && /\.lock$/.test(String(filename))) return;
      if (state.timer) return;
      state.timer = setTimeout(() => {
        state.timer = null;
        if (watches.get(sender) !== state) return;
        try { if (!sender.isDestroyed?.()) sender.send("git:changed"); }
        catch { /* the page closed between the event and its delivery */ }
      }, debounceMs);
      state.timer.unref?.();
    };
    try {
      state.watcher = fileSystem.watch(dir, { recursive: true, persistent: false }, changed);
      state.watcher.on("error", () => unwatch(sender));
    } catch {
      return; // No repository yet, or watchers exhausted: the panel still refreshes on demand.
    }
    watches.set(sender, state);
    if (observed.has(sender)) return;
    observed.add(sender);
    sender.once?.("destroyed", () => unwatch(sender));
    sender.on?.("did-start-navigation", (_event, _url, inPlace, isMainFrame) => { if (isMainFrame && !inPlace) unwatch(sender); });
  }
  ipcMain.on("git:watch", (event) => { if (trusted(event)) watch(event.sender); });
  ipcMain.on("git:unwatch", (event) => unwatch(event.sender));

  return { close() { for (const sender of [...watches.keys()]) unwatch(sender); } };
}

module.exports = { registerGitIpc, QUERIES, ACTIONS };
