/* Boots the real YAAM main process for end-to-end tests of the Code section.
 * Nothing of the user is touched: HOME, Electron data and the project live in
 * a scratch folder, the window stays hidden, and native side effects (message
 * boxes, trash, file manager, clipboard) are recorded instead of performed.
 */
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { applicationVersion } = require("../src/shared/app-version");

// reuse: the scratch folder of an earlier launch. A later process (after a
// crash, for example) reopens the same HOME, Electron data and project as they
// were left, instead of a fresh copy.
// liveNotifications: the operating system's own notifications (and, on macOS,
// the real notification helper) with a visible window in the Dock, for
// scripts/notifications-live-check.cjs. Tests keep the recorder and the
// hidden window.
function launch({ files = {}, language = "en", theme = "light", width = 1280, height = 800, connectors = {}, beforeMain, reuse, liveNotifications = false } = {}) {
  const electron = require("electron");
  const { app } = electron;
  const tmpRoot = process.env.YAAM_CODE_TMPDIR || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  const scratch = fs.realpathSync(reuse || fs.mkdtempSync(path.join(tmpRoot, "YAAM-code-e2e-")));
  const home = path.join(scratch, "home"), project = path.join(scratch, "project");
  const codebase = path.join(project, "codebase"), trash = path.join(scratch, "trash");
  for (const dir of [path.join(home, ".YAAM", "lang"), trash]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const initial = (file, content) => { if (!reuse || !fs.existsSync(file)) fs.writeFileSync(file, content); };
  // Empty packs are completed from the bundled defaults at startup.
  initial(path.join(home, ".YAAM", "lang", "en.json"), JSON.stringify({ lang_name: "English", translations: {} }));
  initial(path.join(home, ".YAAM", "lang", "it.json"), JSON.stringify({ lang_name: "Italiano", translations: {} }));
  initial(path.join(home, ".YAAM", "YAAM-general-settings.json"), JSON.stringify({ version: applicationVersion(), theme, uiScale: 1, language,
    connectors: { openai: "unknown", claude: "unknown", grok: "unknown", antigravity: "unknown", qwen: "unknown", ...connectors }, recentProjects: [], typingHints: { enabled: false, provider: "", model: "", effort: "" } }));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  if (!reuse) require("../src/main/engine-service").callSync("project.create", { root: project });
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(codebase, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (content === null) fs.mkdirSync(file, { recursive: true });
    else fs.writeFileSync(file, content);
  }
  // Never the real notification helper of macOS: the recorder below stands in for every notification.
  if (!process.env.YAAM_NOTIFICATIONS_HELPER && !liveNotifications) process.env.YAAM_NOTIFICATIONS_HELPER = "off";
  app.setPath("userData", path.join(scratch, "user-data"));
  app.setPath("sessionData", path.join(scratch, "session-data"));
  app.commandLine.appendSwitch("disable-background-networking");
  app.commandLine.appendSwitch("disable-component-update");
  if (app.dock && !liveNotifications) app.dock.hide();

  const native = { dialogs: [], dialogResponses: [], openDialogs: [], openResponses: [], opened: [], trashed: [], revealed: [], clipboard: [], notifications: [], failTrash: false };
  // System notifications are recorded, never shown: a hidden test must not reach the desktop.
  const FakeNotification = class Notification {
    constructor(options) { this.options = options; this.handlers = new Map(); }
    static isSupported() { return !native.notificationsUnsupported; }
    on(event, handler) { this.handlers.set(event, handler); }
    show() { native.notifications.push(this); this.handlers.get("show")?.(); }
    click() { this.handlers.get("click")?.(); }
    close() { this.closed = true; this.handlers.get("close")?.({ reason: "applicationHidden" }); }
  };
  // Electron lists windows by constructor name, so the subclass keeps it.
  const HiddenWindow = class BrowserWindow extends electron.BrowserWindow {
    constructor(options) { super({ ...options, show: liveNotifications, width, height, webPreferences: { ...options.webPreferences, backgroundThrottling: liveNotifications } }); }
  };
  const dialog = Object.create(electron.dialog, { showMessageBox: { value: async (...args) => {
    const options = args.at(-1);
    native.dialogs.push(options);
    const wanted = native.dialogResponses.shift();
    const response = typeof wanted === "string" ? options.buttons.indexOf(wanted) : wanted;
    return { response: response ?? options.cancelId ?? 0 };
  } }, showOpenDialog: { value: async (...args) => {
    // File pickers are recorded; a queued array of paths is the user's choice, nothing else cancels.
    const options = args.at(-1);
    native.openDialogs.push(options);
    const wanted = native.openResponses.shift();
    return Array.isArray(wanted) ? { canceled: false, filePaths: wanted } : { canceled: true, filePaths: [] };
  } } });
  const shell = Object.create(electron.shell, {
    trashItem: { value: async file => {
      if (native.failTrash) throw new Error("No trash available");
      native.trashed.push(file);
      fs.renameSync(file, path.join(trash, `${native.trashed.length}-${path.basename(file)}`));
    } },
    showItemInFolder: { value: file => { native.revealed.push(file); } },
    openPath: { value: async file => { native.opened.push(file); return ""; } },
  });
  const clipboard = Object.create(electron.clipboard, { writeText: { value: text => { native.clipboard.push(text); } } });
  const patched = Object.create(electron, { BrowserWindow: { value: HiddenWindow, enumerable: true }, dialog: { value: dialog, enumerable: true },
    shell: { value: shell, enumerable: true }, clipboard: { value: clipboard, enumerable: true }, Notification: { value: liveNotifications ? electron.Notification : FakeNotification, enumerable: true } });
  const load = Module._load;
  const sources = path.resolve(__dirname, "..", "src") + path.sep;
  Module._load = function (request, parent, ...rest) {
    if (request === "electron" && parent?.filename?.startsWith(sources)) return patched;
    return load.call(this, request, parent, ...rest);
  };
  // A provider declared connected passes the startup login check without running
  // its CLI: a test never depends on, or reads, the user's real logins.
  const connectorChecks = require("../src/shared/connectors");
  connectorChecks.checkCliInstallation = async () => ({ ok: true });
  const checks = { openai: "connectOpenAI", claude: "connectClaude", grok: "connectGrok", qwen: "connectQwen", antigravity: "connectAntigravity" };
  for (const [provider, status] of Object.entries(connectors)) {
    if (status === "connected" && checks[provider]) connectorChecks[checks[provider]] = async () => ({ ok: true });
  }
  beforeMain?.({ scratch, home, project });
  require("../src/main/main.js");

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, label = "condition", timeout = 20000) {
    const started = Date.now();
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
      await wait(40);
    }
  }
  let win = null;
  const page = script => win.webContents.executeJavaScript(script, true);
  async function start() {
    await app.whenReady();
    win = await until(() => electron.BrowserWindow.getAllWindows()[0], "the main window");
    await until(() => !win.webContents.isLoading() && win.webContents.getURL().endsWith("index.html"), "the home page");
    const opened = await page(`window.YAAM.openRecentProject(${JSON.stringify(project)})`);
    if (!opened?.ok) throw new Error(`The test project did not open: ${JSON.stringify(opened)} ${JSON.stringify(native.dialogs)}`);
    await Promise.all([new Promise(resolve => win.webContents.once("did-finish-load", resolve)), page('location.href = "project.html"; 0')]);
    await until(() => page("Boolean(window.YAAMCode && window.saveWorkflowProject)"), "the project page");
    win.webContents.on("console-message", (...args) => {
      const details = args[0]?.message !== undefined ? args[0] : { level: args[1], message: args[2] };
      if (details.level === "error" || details.level === 3) native.consoleErrors.push(details.message);
    });
    return win;
  }
  native.consoleErrors = [];
  return { app, scratch, home, project, codebase, kb: path.join(project, "kb"), trash, native, start, page, until, wait, get win() { return win; },
    at: rel => path.join(codebase, ...rel.split("/")),
    read: rel => fs.readFileSync(path.join(codebase, ...rel.split("/")), "utf8"),
    exists: rel => fs.existsSync(path.join(codebase, ...rel.split("/"))),
    async screenshot(file) { fs.writeFileSync(file, (await win.webContents.capturePage()).toPNG()); },
    cleanup() { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* left for the OS */ } } };
}

module.exports = { launch };
