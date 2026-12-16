const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { loadTerminalState, saveTerminalState, defaultState } = require("./terminal-state");
const pythonSettings = require("./code-python-settings");
const cSettings = require("./code-c-settings");
const nodeSettings = require("./toolchain")("node");

// Only the app's project page may start shells or read their memory. Preview
// frames and other documents never gain this capability. Each session belongs
// to the page that created it and dies with that page.
function registerTerminalIpc({ ipcMain, terminals, getProjectRoot, projectPage }) {
  const trusted = (event) => {
    try {
      return event.senderFrame === event.sender.mainFrame &&
        path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(projectPage);
    } catch { return false; }
  };
  const observed = new WeakSet();
  function observe(sender) {
    if (observed.has(sender)) return;
    observed.add(sender);
    sender.once?.("destroyed", () => terminals.closeAll(sender.id));
    sender.on?.("did-start-navigation", (_event, _url, inPlace, isMainFrame) => {
      if (isMainFrame && !inPlace) terminals.closeAll(sender.id);
    });
  }
  const sinkFor = (sender) => ({
    data: (id, text) => { try { if (!sender.isDestroyed?.()) sender.send("terminal:data", { id, text }); } catch { /* page gone */ } },
    exit: (id, info) => { try { if (!sender.isDestroyed?.()) sender.send("terminal:exit", { id, ...info }); } catch { /* page gone */ } },
  });

  ipcMain.handle("terminal:shells", (event) => (trusted(event) ? terminals.shells() : { ok: false, shells: [], default: "" }));
  function registerSettings(channel, settings, errorKey) {
    ipcMain.handle(channel, async (event, config) => {
      const project = trusted(event) ? getProjectRoot() : null;
      if (!project) return { ok: false, errorKey };
      try { return config === undefined ? { ok: true, config: await settings.load(project) } : await settings.save(project, config); }
      catch (error) { return { ok: false, errorKey: error.message }; }
    });
  }
  registerSettings("code:python-settings", pythonSettings, "Could not save Python interpreter settings.");
  registerSettings("code:c-settings", cSettings, "Could not save C compiler settings.");
  registerSettings("code:node-settings", nodeSettings, "Could not save Node.js interpreter settings.");
  ipcMain.handle("terminal:create", async (event, options) => {
    if (!trusted(event) || !getProjectRoot()) return { ok: false, errorKey: terminals.ERRORS.start };
    observe(event.sender);
    return terminals.create(event.sender.id, options && typeof options === "object" ? options : {}, sinkFor(event.sender));
  });
  ipcMain.on("terminal:write", (event, payload) => { if (trusted(event)) terminals.write(event.sender.id, payload?.id, payload?.data); });
  ipcMain.on("terminal:resize", (event, payload) => { if (trusted(event)) terminals.resize(event.sender.id, payload?.id, payload?.cols, payload?.rows); });
  ipcMain.on("terminal:ack", (event, payload) => { if (trusted(event)) terminals.ack(event.sender.id, payload?.id, payload?.count); });
  ipcMain.handle("terminal:kill", (event, id) => (trusted(event) ? terminals.kill(event.sender.id, id) : { ok: false }));

  ipcMain.handle("terminal:load-sessions", async (event) => {
    const project = trusted(event) ? getProjectRoot() : null;
    return { ok: Boolean(project), state: project ? await loadTerminalState(project) : defaultState() };
  });
  // The page describes its sessions; the folder each live shell is in right
  // now is added here, where the processes are known.
  ipcMain.handle("terminal:save-sessions", async (event, state) => {
    const project = trusted(event) ? getProjectRoot() : null;
    if (!project) return { ok: false };
    const directories = {};
    await Promise.all(terminals.list(event.sender.id).map(async ({id}) => {
      const cwd = await terminals.currentCwd(event.sender.id, id);
      if (cwd) directories[id] = terminals.describeFolder(project, cwd);
    }));
    return saveTerminalState(project, state, directories);
  });

  return { close: () => terminals.closeAll() };
}

module.exports = { registerTerminalIpc };
