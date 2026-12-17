const { createAppProcesses, settleCleanup } = require("./app-processes");
const updateFailure = process.env.YAAM_UPDATE_FAILURE;
delete process.env.YAAM_UPDATE_FAILURE;
// Set ownership before any service captures the environment or launches work.
const appProcesses = createAppProcesses({ preservePids: () => app.getAppMetrics().map(entry => entry.pid) });
const providerCatalog = require("../shared/provider-catalog");
const { applicationVersion, versionLabel } = require("../shared/app-version");
const { identifierLabels, foldIdentifierLabel } = require("./chat-identifier");
const { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, nativeImage, nativeTheme, Notification, protocol, screen, shell, systemPreferences, webContents } = require("electron");
const { SCHEME: HTML_PREVIEW_SCHEME, PRIVILEGES: HTML_PREVIEW_PRIVILEGES, createHtmlPreviewProtocol } = require('./html-preview-protocol');
protocol.registerSchemesAsPrivileged([{scheme:HTML_PREVIEW_SCHEME, privileges:HTML_PREVIEW_PRIVILEGES}]);
const fs = require("fs/promises");
const fsSync = require("fs");
const os = require("os");
const path = require("path");
const { PRELOAD, ROOT, rendererFile } = require("./paths");
const { appIconFile, notificationIconFile } = require("./app-icon");
const { installLinuxSourceEntry, windowsAppId, windowsTaskbarDetails } = require("./desktop-identity");
const { createAppMenu, popupWindowMenu } = require("./menu");
const { runEngine, abortEngine, configurePrint, configureCompute, configureEvaluate, configureIf, configureFilePath, configureShell, configureRole, configureAgent, outputOptions, configureTemplateRefs, insertionOptions, slashCommands, transcribeAudio, stopTranscribeWorker, parseTranscript } = require("./engine");
const { mcpFolder } = require("../shared/kb");
const { ensureKbRoot } = require("./kb-tree");
const { importKbFiles, chooseKbImportFiles } = require("./kb-import");
const { currentUserHome, findSkillFiles } = require("./skill-search");
const engineService = require("./engine-service");
const { chatsDir: projectChatsDir, chatFile, attachmentsDir, mediaDir, isChatArchiveId } = require("../shared/project-layout");
const { acquireProjectLock } = require("./project-lock");
const { registerWorkflowProjectIpc } = require("./workflow-project-ipc");
const {
  isValidNotificationMode,
  isValidUiScale,
  loadGeneralSettings,
  saveGeneralSettings,
  settingsPaths,
  findProjectInSettings,
} = require("../shared/general-settings");
const {
  checkCliInstallation,
  clearProviderUsage,
  connectClaude,
  connectGrok,
  connectOpenAI,
  connectQwen,
  connectAntigravity,
  connectorFailureNotice,
  listProviderModels: queryProviderModels,
  listProviderUsage,
  recheckConnectedProviders,
} = require("../shared/connectors");
const chatRunner = require("./chat-run");
const { stopChat } = chatRunner;
const { registerTypingHintsIpc } = require("./typing-hints");
const { checkTypingHintsSelection } = require("../shared/typing-hints-settings");
const { registerChatRunIpc } = require("./chat-run-ipc");
const { createChatCodeRunner } = require("./chat-code-runner");
const { registerChatCodeIpc } = require("./chat-code-ipc");
const { registerCodebaseIpc } = require("./codebase-ipc");
const { createNotebookKernels, registerNotebookIpc } = require("./notebook-kernels");
const { createTerminals } = require("./terminals");
const { registerTerminalIpc } = require("./terminal-ipc");
const { createGit } = require("./git");
const { registerGitIpc } = require("./git-ipc");
const { createChatNotifier } = require("./chat-notifications");
const { appBundlePath, createMacNotifierClient, helperBundle, helperSocketPath } = require("./macos-notifier");
const { createChatMedia } = require("./chat-media");
const { createChatImagePreviews } = require("./chat-image-preview");
const { createChatPastedImages, registerChatPastedImageIpc } = require("./chat-pasted-image");
const { createStudyDocsBridge } = require("./study-docs-bridge");
const { createOutputLinks } = require("./output-links");
const { createOutputFiles } = require("./output-files");
const { openHtmlInBrowser } = require("./open-html-in-browser");
const { createOutputPreviews, guardOutputPreviewNavigation } = require("./output-preview");
const { createPreviewFileWatches } = require("./preview-file-watch");
const { localSource: previewLocalSource } = require("./output-files");
const { renderContent, authorizePreview, stopContentRenderer, configureRenderCache } = require("./content-renderer");
const { createChatStorage, CHAT_ID, chatTitle, chatHasError, chatFileVersion, chatLastMessageAt, compareChatActivity, normalizeComposerStateAsync, composerAttachments, mapConcurrent, SCAN_CONCURRENCY } = require("./chat-storage");
const { createChatFolderStore } = require("./chat-folders");
const { createChatMailbox } = require("./chat-mailbox");
const chatStorageWorker = require("./chat-storage-worker");
const { normalizeAvatarEmoji } = require("../shared/chat-avatar");
const { registerChatMailboxIpc } = require("./chat-mailbox-ipc");
const { loadLanguages, bootstrapTranslations, translateMessage } = require("../shared/i18n");
const { loadChatWordlists, getBundledEnglishWords, getBundledIdentifierLists, formatChatIdentifier } = require("../shared/chat-wordlists");

app.setName("YAAM");
// Windows shows toast notifications only for an application with an
// AppUserModelID: the executable when started as "electron .", a stable
// identifier for a packaged build (the installer must register the same one).
const notificationAppId = process.defaultApp ? process.execPath : windowsAppId;
if (process.platform === "win32") {
  app.setAppUserModelId(notificationAppId);
  // Give Explorer a YAAM group and a pinnable command even under electron.exe.
  app.on("browser-window-created", (_event, win) => {
    win.setAppDetails(windowsTaskbarDetails(process.execPath, process.defaultApp ? ROOT : null));
  });
}

let projectRoot = null;
let internet;
let projectLock = null;
let projectChange = null;
const notebooks = createNotebookKernels({ getProjectRoot: () => projectRoot });
let chatTransitions = 0;
const chatCodeRunner = createChatCodeRunner({ getProjectRoot: () => projectRoot });
const terminals = createTerminals({ getProjectRoot: () => projectRoot, locale: () => app.getLocale() });
const codebaseGit = createGit({ getProjectRoot: () => projectRoot });
let projectDirty = false;
let codeDirty = false;
let kbWatcher = null;
let kbWatchTimer = null;

function stopKbWatch() {
  if (kbWatcher) {
    kbWatcher.close();
    kbWatcher = null;
  }
  if (kbWatchTimer) {
    clearTimeout(kbWatchTimer);
    kbWatchTimer = null;
  }
}

function notifyKbChanged() {
  if (kbWatchTimer) clearTimeout(kbWatchTimer);
  kbWatchTimer = setTimeout(() => {
    kbWatchTimer = null;
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send("kb:changed");
    }
  }, 120);
}

function startKbWatch() {
  stopKbWatch();
  if (!projectRoot) return;
  const kbDir = path.join(projectRoot, "kb");
  ensureKbRoot(kbDir)
    .then(() => {
      try {
        kbWatcher = fsSync.watch(kbDir, { recursive: true }, (_event, filename) => {
          if (!filename || path.basename(filename) !== ".DS_Store") notifyKbChanged();
        });
        kbWatcher.on("error", () => stopKbWatch());
      } catch {
        /* ignore */
      }
    })
    .catch(() => {});
}

async function listKbResources(context) {
  try {
    return { ok: true, resources: await engineService.call("kb.tree", {
      root: projectRoot, includeCode: context === "workflow", chatPicker: context === "chat",
    }) };
  } catch {
    return { ok: true, resources: [mcpFolder()] };
  }
}
let quitting = false;
let quitInProgress = false;
let generalSettings = null;
let languages = [];
let translations = {};
let chatWordlists = null;

function t(key, vars = {}) {
  return translateMessage(key, translations, vars);
}

function i18nPayload() {
  return {
    language: generalSettings?.language || languages[0]?.id || "",
    languages: languages.map((lang) => ({
      id: lang.id,
      lang_name: lang.lang_name,
    })),
    translations,
    chatIdentifierLists: chatWordlists?.lists || getBundledIdentifierLists(),
  };
}

function applyLanguage(id) {
  const pack = languages.find((lang) => lang.id === id);
  if (!pack) return false;
  translations = pack.translations;
  return true;
}

const MIN_WINDOW_WIDTH = 1000;
const MIN_WINDOW_HEIGHT = 600;

function applyUiScaleToWindow(win) {
  const scale = generalSettings?.uiScale ?? 1;
  win.webContents.setZoomFactor(scale);
  if (!win.isResizable()) return;

  // Keep the usable layout size consistent with UI zoom, within the current display.
  const bounds = win.getBounds();
  const content = win.getContentBounds();
  const { workArea } = screen.getDisplayMatching(bounds);
  const minWidth = Math.min(workArea.width, Math.ceil(MIN_WINDOW_WIDTH * scale) + bounds.width - content.width);
  const minHeight = Math.min(workArea.height, Math.ceil(MIN_WINDOW_HEIGHT * scale) + bounds.height - content.height);
  win.setMinimumSize(minWidth, minHeight);
  if (bounds.width < minWidth || bounds.height < minHeight) {
    win.setSize(Math.max(bounds.width, minWidth), Math.max(bounds.height, minHeight));
  }
}

function applyUiScaleToAllWindows() {
  for (const win of BrowserWindow.getAllWindows()) {
    applyUiScaleToWindow(win);
  }
}

function creditsText() {
  return [
    t("developed by JuliusNixi, thanks to"),
    "",
    `${t("Framework")}: ${t("Electron")}`,
    `${t("UI")}: ${t("TailwindCSS, daisyUI")}`,
    `${t("Icons")}: ${t("Icons8; Google Antigravity; Qwen")}`,
  ].join("\n");
}

function applyAboutPanel() {
  app.setAboutPanelOptions({
    applicationName: "YAAM",
    applicationVersion: versionLabel(),
    version: applicationVersion(),
    credits: creditsText(),
  });
}

function refreshMenu() {
  createAppMenu({
    t,
    projectRoot,
    closeProject,
    requestQuit,
  });
  if (process.platform === "win32") {
    mainWindow()?.setMenuBarVisibility(false);
    creditsWindow?.setMenu(null);
  }
}

function windowBackground(theme) {
  return theme === "light" ? "#ffffff" : "#1d232a";
}

function titleBarOverlay(theme) {
  return { color: windowBackground(theme), symbolColor: theme === "light" ? "#202020" : "#eeeeee", height: 32 };
}

function windowFrame(theme) {
  return process.platform === "win32" ? { titleBarStyle: "hidden", titleBarOverlay: titleBarOverlay(theme) } : {};
}

const appIcons = new Map();
function appIcon(theme) {
  const file = appIconFile(theme);
  if (!appIcons.has(file)) appIcons.set(file, nativeImage.createFromPath(file));
  return appIcons.get(file);
}

// YAAM's icon in the variant of the theme instead of Electron's: in the Dock
// on macOS (also the application switcher, the About panel and message
// boxes), on the windows and in the taskbar on Windows and Linux.
function applyAppIcon(theme) {
  const icon = appIcon(theme);
  if (icon.isEmpty()) return;
  if (process.platform === "darwin") {
    app.dock?.setIcon(icon);
    return;
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.setIcon(icon);
  }
}

function windowIcon(theme) {
  return process.platform === "darwin" ? {} : { icon: appIcon(theme) };
}

function applyWindowBackground(theme) {
  const color = windowBackground(theme);
  if (process.platform === "win32") nativeTheme.themeSource = theme;
  for (const win of BrowserWindow.getAllWindows()) {
    win.setBackgroundColor(color);
    if (process.platform === "win32") {
      win.setTitleBarOverlay(titleBarOverlay(theme));
      win.webContents.send("window:theme", theme);
    }
  }
}

function attachWindowGuards(win) {
  const codeOwner = win.webContents.id;
  const stopCode = () => { void chatCodeRunner.closeOwner(codeOwner).catch(() => {}); };
  guardOutputPreviewNavigation(win.webContents, url => htmlPreviews.valid(win.webContents, url));
  win.webContents.on("did-start-navigation", (_event, _url, inPlace, isMainFrame) => {
    if (isMainFrame && !inPlace) {
      outputFiles.closePreview(win);
      stopCode();
    }
  });
  win.webContents.on("destroyed", stopCode);
  win.webContents.on("render-process-gone", stopCode);
  win.on("closed", () => outputFiles.closePreview(win));
  win.webContents.setVisualZoomLevelLimits(1, 1);
  win.webContents.on("did-finish-load", () => {
    applyUiScaleToWindow(win);
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    if (url.startsWith("file:")) return;
    event.preventDefault();
  });
  const session = win.webContents.session;
  session.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(permission === "media" || permission === "audioCapture" || permission === "microphone");
  });
  session.setPermissionCheckHandler((_contents, permission) => (
    permission === "media" || permission === "audioCapture" || permission === "microphone"
  ));
}

let creditsWindow = null;

function showCredits() {
  if (process.platform === "darwin") {
    applyAboutPanel();
    app.showAboutPanel();
    return;
  }
  if (creditsWindow && !creditsWindow.isDestroyed()) {
    creditsWindow.focus();
    return;
  }
  const parent =
    BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  creditsWindow = new BrowserWindow({
    title: t("Credits"),
    width: 380,
    height: 260,
    resizable: false,
    minimizable: false,
    maximizable: false,
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    backgroundColor: windowBackground(generalSettings?.theme),
    ...windowFrame(generalSettings?.theme),
    ...windowIcon(generalSettings?.theme),
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  creditsWindow.setMenu(null);
  attachWindowGuards(creditsWindow);
  creditsWindow.loadFile(rendererFile("credits.html"));
  creditsWindow.on("closed", () => {
    creditsWindow = null;
  });
}

function createWindow() {
  const win = new BrowserWindow({
    title: "YAAM",
    acceptFirstMouse: true,
    width: 1100,
    height: 720,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    backgroundColor: windowBackground(generalSettings?.theme),
    ...windowFrame(generalSettings?.theme),
    ...windowIcon(generalSettings?.theme),
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (process.platform === "win32") win.setMenuBarVisibility(false);
  attachWindowGuards(win);
  win.on("close", (event) => {
    event.preventDefault();
    requestQuit();
  });
  win.loadFile(rendererFile("index.html"));
}

async function flushChatPendingState({ closing = false } = {}) {
  // Freeze queues before stopping providers: completing the active turn must
  // not consume another queued prompt while the application is leaving.
  const script = `window.YAAMChat?.flushPendingState ? window.YAAMChat.flushPendingState({closing:${closing === true}}) : window.YAAMChat?.flushReadingPositions?.()`;
  const failures = await Promise.all(BrowserWindow.getAllWindows().map(async (win) => {
    if (win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed?.()) return null;
    try {
      await win.webContents.executeJavaScript(script);
      return null;
    } catch (error) {
      if (win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed?.()) return null;
      return { win, error };
    }
  }));
  await chatStorage.drain();
  await chatMailbox.drain();
  const failure = failures.find(Boolean);
  if (!failure) return true;
  const options = { type: "error", title: t("Chat"), message: t("Could not save the chat."), detail: t(failure.error?.message || "") };
  if (!failure.win.isDestroyed()) await dialog.showMessageBox(failure.win, options);
  else await dialog.showMessageBox(options);
  return false;
}

async function cancelChatPendingClose() {
  await Promise.all(BrowserWindow.getAllWindows().map(async (win) => {
    if (win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed?.()) return;
    try { await win.webContents.executeJavaScript("window.YAAMChat?.cancelPendingClose?.()"); }
    catch { /* A closed renderer has no composer to unfreeze. */ }
  }));
}

// Quit waits for the current change, including the final flush and lock handoff.
async function changeProject(action, busyResult) {
  if (projectChange || quitInProgress || quitting) return busyResult;
  projectChange = action();
  try {
    return await projectChange;
  } finally {
    projectChange = null;
  }
}

// Close the open project and return to the home page, from the File menu or
// from the sidebar button of the project page (`target` is that window).
// Unsaved workflow changes and code files are offered for saving first.
async function closeProject(target) {
  const win = target && !target.isDestroyed() ? target
    : BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  if (!projectRoot || !win || win.isDestroyed()) return false;
  return changeProject(() => closeProjectNow(win), false);
}

async function closeProjectNow(win) {
  if (projectDirty) {
    const { response } = await dialog.showMessageBox(win, {
      type: "question",
      buttons: [t("No"), t("Yes")],
      defaultId: 1,
      cancelId: 0,
      title: t("Close project"),
      message: t("The project has unsaved changes. Save before closing?"),
    });
    if (response === 1) {
      const saved = await win.webContents.executeJavaScript(
        "window.saveWorkflowProject ? window.saveWorkflowProject() : false"
      );
      if (!saved) return false;
    }
  }
  if (!await saveCodeFilesBeforeLeaving(win, t("Close project"))) return false;

  chatTransitions += 1;
  let closed = false;
  try {
    if (!await flushChatPendingState({ closing: true })) return false;
    if (!await stopChatProcesses(win)) return false;
    if (!await stopChatCodeProcesses(win)) return false;
    if (!await flushChatPendingState()) return false;
    if (!await closeRemoteDesktops(win)) return false;
    await leaveCodeWorkspace(win);
    outputFiles.closePreviews();
    chatRunOwnership.clearPreviewScopes();
    projectRoot = null;
    configureRenderCache(null);
    closed = true;
    projectDirty = false;
    codeDirty = false;
    stopKbWatch();
    refreshMenu();
    await win.loadFile(rendererFile("index.html"));
    return true;
  } finally {
    chatTransitions -= 1;
    if (closed) {
      await projectLock.release();
      projectLock = null;
    } else {
      await cancelChatPendingClose();
    }
  }
}

async function requestQuit({ beforeExit } = {}) {
  if (quitting || quitInProgress || exitPromise) return;
  quitInProgress = true;
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  let stoppingChats = false;

  try {
    if (!beforeExit) await appUpdates.stop();
    await projectChange;
    if (projectRoot && projectDirty && win && !win.isDestroyed()) {
      const { response } = await dialog.showMessageBox(win, {
        type: "question",
        buttons: [t("No"), t("Yes")],
        defaultId: 1,
        cancelId: 0,
        title: t("Quit"),
        message: t("The project has unsaved changes. Save before quitting?"),
      });
      if (response === 1) {
        const saved = await win.webContents.executeJavaScript(
          "window.saveWorkflowProject ? window.saveWorkflowProject() : false"
        );
        if (!saved) {
          return;
        }
      }
    }
    if (projectRoot && !await saveCodeFilesBeforeLeaving(win, t("Quit"))) return;
    chatTransitions += 1;
    stoppingChats = true;
    if (!await flushChatPendingState({ closing: true })) return;
    return await exitApplication(0, { saveChatState: true, beforeExit });
  } finally {
    if (stoppingChats) chatTransitions -= 1;
    if (!quitting) {
      if (stoppingChats) await cancelChatPendingClose();
      quitInProgress = false;
    }
  }
}

let exitPromise = null;
function exitApplication(code, { saveChatState = false, beforeExit } = {}) {
  if (exitPromise) return exitPromise;
  exitPromise = (async () => {
    // Capture ancestry before graceful stop can orphan detached MCPs/providers.
    await appProcesses.capture();
    const stopped = await settleCleanup([
      () => stopChat(),
      () => typingHintsIpc.stopAll(),
      () => chatCodeRunner.closeAll(),
    ]);
    const stoppedCleanly = stopped && stopped.every(result => result.status === "fulfilled" && result.value?.ok !== false);
    // A hung Stop must not leave the final renderer flush waiting forever for
    // an idle event. Reap first, then persist its frozen pending state.
    if (!stoppedCleanly) await appProcesses.stop();
    if (saveChatState && !await flushChatPendingState({ closing: !stoppedCleanly })) return false;
    quitting = true;
    startupStats.cancel();
    internet?.stop();
    // Let a pending opt-out reach disk before closing the preferences engine.
    // A worker can take eight seconds to finish its current frame/input RPC.
    await settleCleanup([() => rdp.close(), () => chatTerminals.close(), () => savingStartupStats], 15000);
    await settleCleanup([
      () => leaveCodeWorkspace(mainWindow()),
      () => stopTranscribeWorker(),
      () => engineService.close(),
      () => abortEngine(),
      () => stopContentRenderer(),
      () => previewFileWatches.close(),
      () => htmlPreviews.clear(),
      () => closeHistorySearch(),
      () => closeArchiveSearch(),
      () => studyDocsBridge?.close?.(),
      () => stopKbWatch(),
      () => macNotifier?.close(),
    ]);
    // Includes workflows, terminals, Python workers and provider/MCP children.
    // Electron owns its native helpers: app.exit closes them atomically. Killing
    // its GPU/network helpers earlier would make Chromium respawn them.
    await appProcesses.stop();
    if (beforeExit) await beforeExit();
    app.exit(code);
    return true;
  })().catch(async error => {
    quitting = false;
    await dialog.showMessageBox({ type: "error", title: t("Quit"),
      message: t("Execution failed."), detail: t(error.message) });
    return false;
  }).finally(() => { exitPromise = null; });
  return exitPromise;
}

// The Code section remembers its panels and terminal sessions before the
// project page goes away; the shells are then stopped.
async function leaveCodeWorkspace(win) {
  await chatTerminals.close(projectRoot);
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    try { await win.webContents.executeJavaScript("window.YAAMCode?.flush ? window.YAAMCode.flush() : null"); }
    catch { /* no project page */ }
  }
  terminals.closeAll();
  await notebooks.closeAll();
}

async function closeRemoteDesktops(win) {
  if (await rdp.close(projectRoot)) return true;
  await dialog.showMessageBox(win, { type: "error", message: t("Could not disconnect the remote desktop.") });
  return false;
}

// Unsaved editor buffers live in the renderer: offer to save them before the
// project page goes away. Cancel keeps the project open.
async function saveCodeFilesBeforeLeaving(win, title) {
  if (!codeDirty || !win || win.isDestroyed()) return true;
  const { response } = await dialog.showMessageBox(win, {
    type: "question",
    buttons: [t("Cancel"), t("No"), t("Yes")],
    defaultId: 2,
    cancelId: 0,
    title,
    message: t("Some code files have unsaved changes. Save them before closing?"),
  });
  if (response === 0) return false;
  if (response === 1) return true;
  return Boolean(await win.webContents.executeJavaScript(
    "window.YAAMCode?.saveAll ? window.YAAMCode.saveAll() : true"
  ));
}

async function stopChatProcesses(win) {
  let result;
  try {
    const results = await Promise.all([stopChat(), typingHintsIpc.stopAll()]);
    result = results.find(item => item?.ok === false) || { ok: true };
  }
  catch (error) { result = { ok: false, detail: error?.message || "" }; }
  if (result?.ok !== false) return true;
  const options = { type: "error", title: t("Chat"), message: t("Execution failed."), detail: t(result.detail || "") };
  if (win && !win.isDestroyed()) await dialog.showMessageBox(win, options);
  else await dialog.showMessageBox(options);
  return false;
}

async function stopChatCodeProcesses(win) {
  const result = await chatCodeRunner.closeAll();
  if (result?.ok !== false) return true;
  const options = { type: "error", title: t("Stop code"),
    message: t("Could not stop the code."), detail: t(result.detail || "") };
  if (win && !win.isDestroyed()) await dialog.showMessageBox(win, options);
  else await dialog.showMessageBox(options);
  return false;
}

async function createProject(event) {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showSaveDialog(win, {
    title: t("New Project"),
    buttonLabel: t("Create"),
    nameFieldLabel: t("Folder name:"),
    defaultPath: path.join(app.getPath("documents"), t("New Project")),
    properties: ["createDirectory", "showOverwriteConfirmation"],
  });

  if (result.canceled || !result.filePath) {
    return null;
  }

  return openProjectAt(win, result.filePath, { create: true });
}

async function rememberRecentProject(folder) {
  if (!generalSettings) return;
  const resolved = path.resolve(folder);
  const name = path.basename(resolved);
  const list = (generalSettings.recentProjects || []).filter(
    (item) => path.resolve(item.path) !== resolved
  );
  list.unshift({ name, path: resolved });
  generalSettings.recentProjects = list.slice(0, 3);
  await saveGeneralSettings(generalSettings);
}

async function openProjectAt(win, folder, { create = false } = {}) {
  // The home screen can accept a click while closeProjectNow is finishing
  // its navigation and releasing the previous lock. Wait only for that
  // handoff. Concurrent open requests still use changeProject's busy guard.
  if (!projectRoot && projectLock && projectChange) await projectChange;
  return changeProject(() => prepareProject(win, folder, create), null);
}

async function prepareProject(win, folder, create) {
  const title = create ? t("New Project") : t("Open Project");
  let candidate;
  try {
    if (create) {
      try {
        await fs.mkdir(folder, { recursive: true });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        await dialog.showMessageBox(win, { type: "error", title, message: t("A file with this name already exists.") });
        return null;
      }
    }
    candidate = await acquireProjectLock(folder, projectLock);
    if (!candidate) {
      await dialog.showMessageBox(win, {
        type: "error", title, message: t("This project is already open in another YAAM instance."), detail: folder,
      });
      return null;
    }
    const params = { root: folder, version: generalSettings?.version };
    if (create) {
      await engineService.call("project.create", params);
    } else {
      const result = await engineService.call("project.open", params);
      if (!result.ok) {
        await dialog.showMessageBox(win, {
          type: "error", title, message: t("This folder is not a valid YAAM project."),
          detail: result.errors.map(item => t(item.key, item.vars)).join("\n"),
        });
        return null;
      }
    }
    return await activateProject(win, folder, candidate);
  } catch (error) {
    await dialog.showMessageBox(win, {
      type: "error", title,
      message: create ? t("Could not create the project folder.") : t("Could not open the project folder."),
      detail: t(error.message),
    });
    return null;
  } finally {
    if (candidate && candidate !== projectLock) await candidate.release();
  }
}

async function activateProject(win, folder, candidate) {
  const previous = projectLock;
  chatTransitions += 1;
  let transitioned = false;
  try {
    if (!await flushChatPendingState({ closing: true })) return null;
    if (!await stopChatProcesses(win)) return null;
    if (!await stopChatCodeProcesses(win)) return null;
    if (!await flushChatPendingState()) return null;
    if (!await closeRemoteDesktops(win)) return null;
    await leaveCodeWorkspace(win);
    await rememberRecentProject(folder);
    outputFiles.closePreviews();
    chatRunOwnership.clearPreviewScopes();
    projectRoot = folder;
    projectLock = candidate;
    transitioned = true;
    // A LAN connection can be up even when the router has no route out.
    // Start the shared check without delaying the project window.
    if (providerCatalog.connected(generalSettings?.connectors).length) void internet?.check();
    configureRenderCache(folder);
    projectDirty = false;
    codeDirty = false;
    startKbWatch();
    refreshMenu();
    return projectRoot;
  } finally {
    chatTransitions -= 1;
    if (!transitioned) await cancelChatPendingClose();
    else if (previous && previous !== candidate) await previous.release();
  }
}

async function removeRecentProject(folder) {
  const resolved = path.resolve(folder);
  if (!generalSettings) {
    return [];
  }
  generalSettings.recentProjects = (generalSettings.recentProjects || []).filter(
    (item) => path.resolve(item.path) !== resolved
  );
  await saveGeneralSettings(generalSettings);
  return generalSettings.recentProjects;
}

async function openRecentProject(event, folderPath) {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (typeof folderPath !== "string" || folderPath.trim() === "") {
    return { ok: false, removed: false };
  }

  const folder = path.resolve(folderPath);
  let missing = false;
  try {
    const stat = await fs.stat(folder);
    missing = !stat.isDirectory();
  } catch (error) {
    if (error.code !== "ENOENT") {
      await dialog.showMessageBox(win, {
        type: "error",
        title: t("Open Project"),
        message: t("Could not open the project folder."),
        detail: t(error.message),
      });
      return { ok: false, removed: false };
    }
    missing = true;
  }

  if (missing) {
    await dialog.showMessageBox(win, {
      type: "error",
      title: t("Open Project"),
      message: t("This project no longer exists."),
    });
    const recentProjects = await removeRecentProject(folder);
    return { ok: false, removed: true, recentProjects };
  }

  const root = await openProjectAt(win, folder);
  return root ? { ok: true, root } : { ok: false, removed: false };
}

async function openProject(event) {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    title: t("Open Project"),
    buttonLabel: t("Open"),
    defaultPath: app.getPath("documents"),
    properties: ["openDirectory"],
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  return openProjectAt(win, result.filePaths[0]);
}

ipcMain.on("project:dirty", (_event, dirty) => {
  projectDirty = Boolean(dirty);
});
// The sidebar button of the project page: only that page, in its own window,
// may close the project it shows.
ipcMain.handle("project:close", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  let fromProjectPage = false;
  try {
    const { fileURLToPath } = require("node:url");
    fromProjectPage = event.senderFrame === event.sender.mainFrame &&
      path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(rendererFile("project.html"));
  } catch { fromProjectPage = false; }
  if (!fromProjectPage || !projectRoot || !win || win.isDestroyed()) return { ok: false, closed: false };
  const closed = await closeProject(win);
  return { ok: true, closed: closed === true };
});
ipcMain.on("codebase:dirty", (_event, dirty) => {
  codeDirty = Boolean(dirty);
});
ipcMain.handle("dialog:error", async (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  await dialog.showMessageBox(win, {
    type: "error",
    title: payload?.title ? t(payload.title) : "YAAM",
    message: payload?.message ? t(payload.message, payload.vars || {}) : "",
  });
});
ipcMain.handle("dialog:choose-save-path", async (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const suggested =
    typeof payload?.defaultPath === "string" ? payload.defaultPath.trim() : "";
  const result = await dialog.showSaveDialog(win, {
    title: t("Choose path"),
    defaultPath: suggested || undefined,
  });
  if (result.canceled || !result.filePath) return null;
  return result.filePath;
});
ipcMain.handle("dialog:choose-open-path", async (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const suggested =
    typeof payload?.defaultPath === "string" ? payload.defaultPath.trim() : "";
  const result = await dialog.showOpenDialog(win, {
    title: t("Choose path"),
    defaultPath: suggested || undefined,
    properties: ["openFile"],
  });
  if (result.canceled || !result.filePaths || !result.filePaths[0]) return null;
  return result.filePaths[0];
});
ipcMain.handle("dialog:warning", async (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  await dialog.showMessageBox(win, {
    type: "warning",
    title: payload?.title ? t(payload.title) : "YAAM",
    message: payload?.message
      ? t(payload.message, payload.vars || {})
      : "",
  });
});
ipcMain.handle("dialog:confirm", async (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { response } = await dialog.showMessageBox(win, {
    type: "question",
    buttons: [t("No"), t("Yes")],
    defaultId: payload?.preferYes ? 1 : 0,
    cancelId: 0,
    title: payload?.title ? t(payload.title) : t("Delete"),
    message: payload?.message ? t(payload.message) : t("Delete this agent?"),
  });
  return response === 1;
});
ipcMain.handle("project:create", createProject);
ipcMain.handle("project:open", openProject);
ipcMain.handle("project:open-recent", openRecentProject);
ipcMain.handle("project:remove-recent", async (_event, folderPath) => {
  if (typeof folderPath !== "string" || folderPath.trim() === "") {
    return { ok: false, recentProjects: generalSettings?.recentProjects || [] };
  }
  const recentProjects = await removeRecentProject(folderPath.trim());
  return { ok: true, recentProjects };
});
registerWorkflowProjectIpc({ ipcMain, BrowserWindow, dialog, clipboard, t, engineService, getProjectRoot: () => projectRoot });
ipcMain.on("app:exit", () => {
  void requestQuit();
});
ipcMain.on("settings:get-sync", (event) => {
  event.returnValue = generalSettings;
});
ipcMain.on("internet:link", (event, online) => {
  if (typeof online !== "boolean" || event.senderFrame !== event.sender.mainFrame ||
      !event.senderFrame?.url.startsWith("file:")) return;
  internet?.linkChanged(online);
});
ipcMain.handle("internet:status", () => internet?.canRequest() === false);
ipcMain.on("i18n:get-sync", (event) => {
  event.returnValue = i18nPayload();
});
ipcMain.handle("settings:get", async (_event, options) => {
  if (options?.checkInstallations === true) await reportConnectorCheck(checkInstalledConnectors());
  return generalSettings;
});
ipcMain.handle("window:popup-menu", (event, id, x, y) => {
  const win = mainWindow();
  if (process.platform === "win32" && win && event.sender === win.webContents && event.senderFrame === event.sender.mainFrame) {
    return popupWindowMenu(win, id, x, y);
  }
});
ipcMain.handle("settings:set-theme", async (_event, theme) => {
  if (theme !== "light" && theme !== "dark") {
    throw new Error(t("Invalid theme."));
  }
  generalSettings.theme = theme;
  applyWindowBackground(theme);
  applyAppIcon(theme);
  await saveGeneralSettings(generalSettings);
  return generalSettings;
});
function notifyI18nChanged() {
  for (const open of BrowserWindow.getAllWindows()) {
    if (!open.isDestroyed() && !open.webContents.isDestroyed()) open.webContents.send("i18n:changed");
  }
}
ipcMain.handle("settings:set-language", async (_event, language) => {
  if (!applyLanguage(language)) {
    throw new Error(t("Invalid language."));
  }
  generalSettings.language = language;
  await saveGeneralSettings(generalSettings);
  refreshMenu();
  applyAboutPanel();
  notifyI18nChanged();
  return i18nPayload();
});
ipcMain.handle("settings:set-ui-scale", async (_event, uiScale) => {
  if (!isValidUiScale(uiScale)) {
    throw new Error(t("Invalid UI scale."));
  }
  generalSettings.uiScale = uiScale;
  await saveGeneralSettings(generalSettings);
  applyUiScaleToAllWindows();
  return generalSettings;
});
ipcMain.handle("settings:set-notifications", async (_event, mode) => {
  if (!isValidNotificationMode(mode)) {
    throw new Error(t("Invalid notification setting."));
  }
  generalSettings.notifications = mode;
  await saveGeneralSettings(generalSettings);
  return generalSettings;
});
// The operating system's notifications of the chats (chat-notifications.js):
// the renderer reports a finished response or a request that waits for the
// person; the preference and the state of the window decide here.
const liveWindow = win => Boolean(win && !win.isDestroyed() && !win.webContents.isDestroyed());
// The window that shows the project and its chats.
function mainWindow() {
  return BrowserWindow.getAllWindows().find(win => win !== creditsWindow && liveWindow(win)) || null;
}
// Tells the notifications of one project from another's.
function projectKey(root = projectRoot) {
  return root ? require("node:crypto").createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16) : "";
}
// YAAM is in the foreground only while its window has the focus, is shown,
// is not minimized and is on the virtual desktop being shown. macOS leaves
// the key window to an application whose Space the person switched away
// from: the helper asks the window server whether the window is on screen.
async function windowInForeground(win) {
  if (!liveWindow(win) || !win.isFocused() || !win.isVisible() || win.isMinimized()) return false;
  if (win.webContents.mainFrame?.visibilityState === "hidden") return false;
  if (macNotifier) {
    const windowId = /^window:(\d+):/.exec(win.getMediaSourceId())?.[1];
    const state = windowId ? await macNotifier.windowState(windowId) : null;
    if (state && !state.onScreen) return false;
  }
  return true;
}
// A click on a notification brings the window back: restored when
// minimized and in front of the other applications; activating it makes the
// system switch to the virtual desktop that shows it.
function bringWindowBack(win) {
  const target = liveWindow(win) ? win : mainWindow();
  if (!target) return;
  if (target.isMinimized()) target.restore();
  if (process.platform === "darwin") app.focus({ steal: true });
  target.show();
  target.focus();
  if (process.platform === "win32" && !target.isFocused()) {
    // Windows can refuse the foreground to a process in the background: raise the window anyway.
    target.setAlwaysOnTop(true);
    target.focus();
    target.setAlwaysOnTop(false);
  }
  if (macNotifier) void keepWindowInView(target);
}
// macOS switches to the Space of the window of the application it
// activates, unless the person turned that off in Mission Control. A window
// still off screen after the switch would have happened comes to the Space
// being shown instead, so the click always shows YAAM.
async function keepWindowInView(win) {
  await new Promise(resolve => setTimeout(resolve, 2000));
  if (!liveWindow(win) || win.isMinimized() || !win.isVisible() || win.isFullScreen()) return;
  const windowId = /^window:(\d+):/.exec(win.getMediaSourceId())?.[1];
  const state = windowId ? await macNotifier.windowState(windowId) : null;
  if (!state || state.onScreen || !liveWindow(win)) return;
  win.setVisibleOnAllWorkspaces(true);
  win.show();
  win.focus();
  setTimeout(() => { if (liveWindow(win)) win.setVisibleOnAllWorkspaces(false); }, 300);
}
function openChatFromNotification(win, conversationId, { kind } = {}) {
  const target = liveWindow(win) ? win : mainWindow();
  if (target) target.webContents.send("chat:open", { conversationId, ...(kind === "interaction" ? { reveal: "requests" } : {}) });
}
// macOS: YAAM started from source notifies through its helper (macos-notifier.js).
const macNotifier = process.platform === "darwin" && process.env?.YAAM_NOTIFICATIONS_HELPER !== "off" ? createMacNotifierClient({
  bundle: helperBundle(),
  socketPath: helperSocketPath(),
  clientId: require("node:crypto").randomUUID(),
  appBundle: appBundlePath(),
  getProject: () => projectKey(),
  onClick: message => chatNotifier.helperClick(message),
  onStatus: status => {
    for (const win of BrowserWindow.getAllWindows()) if (liveWindow(win)) win.webContents.send("notifications:status", status);
  },
}) : null;
const chatNotifier = createChatNotifier({
  Notification,
  t,
  getMode: () => generalSettings?.notifications || "always",
  isForeground: () => windowInForeground(mainWindow()),
  focusWindow: () => bringWindowBack(null),
  openChat: (conversationId, options) => openChatFromNotification(null, conversationId, options),
  projectKey: () => projectKey(),
  macHelper: macNotifier,
  windowsAppId: notificationAppId,
  iconFile: () => notificationIconFile(generalSettings?.theme),
});
function notifyChat(event, payload, kind) {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) return { shown: false, reason: "denied" };
  const win = BrowserWindow.fromWebContents(event.sender);
  return chatNotifier.notify({ ...(payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {}), kind }, {
    isForeground: () => windowInForeground(win),
    focusWindow: () => bringWindowBack(win),
    openChat: (conversationId, options) => openChatFromNotification(win, conversationId, options),
  });
}
ipcMain.handle("chat:notify-response", (event, payload) => notifyChat(event, payload, "response"));
ipcMain.handle("chat:notify-interaction", (event, payload) => notifyChat(event, payload, "interaction"));
ipcMain.handle("chat:clear-notifications", (event, conversationId) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) return { ok: false, reason: "denied" };
  return chatNotifier.clearChat(conversationId);
});
ipcMain.handle("notifications:test", event => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) return { shown: false, reason: "denied" };
  const win = BrowserWindow.fromWebContents(event.sender);
  return chatNotifier.notifyTest({ focusWindow: () => bringWindowBack(win) });
});
// Whether the system lets YAAM notify ("denied" when turned off in System Settings).
ipcMain.handle("notifications:status", async () => macNotifier?.available() ? macNotifier.requestStatus() : "");
ipcMain.handle("notifications:open-system-settings", async () => {
  if (process.platform !== "darwin" || !macNotifier?.available()) return false;
  const status = await macNotifier.requestStatus();
  if (status !== "denied" && status !== "notDetermined") return false;
  const url = "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.YAAM.notifications";
  try { await shell.openExternal(url); return true; } catch { return false; }
});
function notifyTypingHintsSettings() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send("typing-hints:settings-changed");
  }
}
async function updateTypingHintsSettings(value) {
  let catalog = null;
  if (value?.enabled && generalSettings?.connectors?.[value.provider] === "connected") {
    try { catalog = await listProviderModels(value.provider); }
    catch { return { ok: false, errorKey: "Could not load models." }; }
  }
  const checked = await checkTypingHintsSelection(value, generalSettings?.connectors, catalog);
  if (!checked.ok) return checked;
  const stopped = await typingHintsIpc.stopAll();
  if (stopped.ok === false) return { ok: false, errorKey: "Could not save typing hints settings." };
  const previous = generalSettings.typingHints;
  generalSettings.typingHints = checked.config;
  try { await saveGeneralSettings(generalSettings); }
  catch { generalSettings.typingHints = previous; return { ok: false, errorKey: "Could not save typing hints settings." }; }
  notifyTypingHintsSettings();
  return { ok: true, config: checked.config };
}
let typingHintsSettingsUpdates = Promise.resolve();
ipcMain.handle("settings:set-typing-hints", (_event, value) => {
  const update = typingHintsSettingsUpdates.then(() => updateTypingHintsSettings(value));
  typingHintsSettingsUpdates = update.catch(() => {});
  return update;
});
const CONNECTORS = {
  qwen: { title: "Qwen", command: "qwen", connect: connectQwen },
  antigravity: { title: "Google Antigravity", command: "agy", connect: connectAntigravity },
  grok: { title: "Grok", command: "grok", connect: connectGrok },
  claude: { title: "Claude", command: "claude", connect: connectClaude },
  openai: { title: "OpenAI", command: "codex", connect: connectOpenAI },
};

require("./chat-clock").registerClock({app, ipcMain, projectPage: () => rendererFile("project.html")});

ipcMain.on("chat:queue-command", async (event, operation, params) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:") ||
      !["transition", "followup", "clock"].includes(operation)) { event.returnValue = {error: "Unknown engine method."}; return; }
  try { event.returnValue = {value: await require("./engine-service").call("queue." + operation, params)}; }
  catch (error) { event.returnValue = {error: error.message}; }
});

ipcMain.on("engine:parse-transcript-sync", async (event, text) => {
  try {
    if (typeof text === "string" && text.startsWith("\u001eYAAM_RENDER:")) {
      if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
        event.returnValue = {ok:false}; return;
      }
      event.returnValue = await renderContent(JSON.parse(text.slice(13)));
      return;
    }
    event.returnValue = parseTranscript(text);
  } catch {
    event.returnValue = { ok: false, chunks: [], answer: "" };
  }
});

ipcMain.handle("engine:render-content", async (event, payload) => {
  try {
    const { fileURLToPath } = require("node:url");
    if (event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) return { ok: false };
    return await renderContent(payload);
  } catch { return { ok: false }; }
});


ipcMain.handle("engine:configure-print", async (event, workflow, source, asyncPrint, nodeName, context) => {
  const failure = () => ({ ok: false, options: [], errors: [{ key: "Could not configure Print.", vars: {} }] });
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) return failure();
    return await configurePrint(workflow, source, asyncPrint, nodeName, context);
  } catch { return failure(); }
});

ipcMain.handle("engine:configure-shell", async (event, workflow, shell, nodeName) => {
  const failure = () => ({ ok: false, options: [], errors: [{ key: "Could not configure Shell.", vars: {} }] });
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) return failure();
    return await configureShell(workflow, shell, nodeName);
  } catch { return failure(); }
});

ipcMain.handle("engine:configure-evaluate", async (event, workflow, config, nodeName) => {
  const failure = () => ({ ok: false, types: [], options: [], operators: [], errors: [{ key: "Could not configure Evaluate expression.", vars: {} }] });
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) return failure();
    return await configureEvaluate(workflow, config, nodeName);
  } catch { return failure(); }
});

ipcMain.handle("engine:configure-if", async (event, workflow, config, nodeName) => {
  const failure = () => ({ ok: false, options: [], errors: [{ key: "Could not configure If.", vars: {} }] });
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) return failure();
    return await configureIf(workflow, config, nodeName);
  } catch { return failure(); }
});

ipcMain.handle("engine:configure-file-path", async (event, workflow, config, nodeName) => {
  const failure = () => ({ ok: false, options: [], errors: [{ key: "Could not configure file path.", vars: {} }] });
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) return failure();
    return await configureFilePath(workflow, config, nodeName);
  } catch { return failure(); }
});

ipcMain.handle("engine:configure-compute", async (event, workflow, config, nodeName, context) => {
  const failure = () => ({ ok: false, options: [], operators: [], errors: [{ key: "Could not configure Compute expression.", vars: {} }] });
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) return failure();
    return await configureCompute(workflow, config, nodeName, context);
  } catch { return failure(); }
});

ipcMain.handle("engine:configure-role", async (event, workflow, config, nodeName) => {
  const failure = () => ({ ok: false, options: [], textOptions: [], colorOptions: [], booleanOptions: [], timeoutOptions: [], errors: [{ key: "Could not configure agent role.", vars: {} }] });
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) return failure();
    return await configureRole(workflow, config, nodeName);
  } catch { return failure(); }
});

ipcMain.handle("engine:slash-commands", async (event, provider, cwd, query, probe) => {
  const failure = () => ({ ok: false, commands: [], errors: [{ key: "Could not load commands.", vars: {} }] });
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) return failure();
    return await slashCommands(provider, cwd === undefined ? projectRoot : cwd, query, probe);
  } catch { return failure(); }
});

ipcMain.handle("chat-access:list", async (event, chatId, removal) => {
  const failure = () => ({ ok: false, entries: [], errorKey: "Could not update the chat's access." });
  try {
    const { fileURLToPath } = require("node:url");
    const { CHAT_ID } = require("./chat-storage");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html")) ||
        typeof chatId !== "string" || !CHAT_ID.test(chatId)) return failure();
    const { chatAccess } = require("./engine");
    if (removal === undefined) return await chatAccess({ action: "list", root: projectRoot, chatId });
    const entry = removal && typeof removal === "object" && !Array.isArray(removal) ? removal : {};
    const text = value => typeof value === "string" && value.length > 0 && value.length <= 4096 ? value : undefined;
    const request = { action: "revoke", root: projectRoot, chatId,
      ...(text(entry.grant) ? { grant: entry.grant } : text(entry.chat) ? { chat: entry.chat } : text(entry.path) ? { path: entry.path } : {}) };
    if (!request.grant && !request.chat && !request.path) return failure();
    return await chatAccess(request);
  } catch { return failure(); }
});

ipcMain.handle("engine:transcribe", async (event, payload) => {
  const failure = () => ({ ok: false, text: "", errors: [{ key: "Could not transcribe the audio.", vars: {} }] });
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) return failure();
    return await transcribeAudio(payload);
  } catch { return failure(); }
});

ipcMain.handle("media:request-microphone", async (event) => {
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) {
      return { ok: false };
    }
    const { microphoneAccess } = require("./microphone-access");
    return { ok: await microphoneAccess(process.platform, systemPreferences) };
  } catch { return { ok: false }; }
});

for (const [channel, configure, errorKey] of [
  ["engine:output-options", outputOptions, "Could not load output references."],
  ["engine:template-refs-config", configureTemplateRefs, "Could not validate output references."],
  ["engine:insertion-options", insertionOptions, "Could not load insertion points."],
]) {
  ipcMain.handle(channel, async (event, ...args) => {
    const failure = () => ({ ok: false, options: [], errors: [{ key: errorKey, vars: {} }] });
    try {
      const { fileURLToPath } = require("node:url");
      const root = projectRoot;
      const trusted = () => root && root === projectRoot && !event.sender.isDestroyed() &&
        event.senderFrame === event.sender.mainFrame &&
        path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(rendererFile("project.html"));
      if (!trusted()) return failure();
      const result = await configure(...args);
      return trusted() ? result : failure();
    } catch { return failure(); }
  });
}

// Validate against a fresh CLI catalog, never one supplied by the form.
const agentCreationProviders = () => providerCatalog.ids.filter(
  provider => generalSettings?.connectors?.[provider] === "connected"
);
ipcMain.handle("engine:copy-workflow", (_event, params) => engineService.call("workflow.copy", params));
ipcMain.handle("engine:paste-workflow", (_event, params) => engineService.call("workflow.paste", params));

ipcMain.handle("engine:configure-agent", async (event, workflow, config) => {
  const failure = () => ({ ok: false, options: [], errors: [{ key: "Could not configure agent.", vars: {} }] });
  try {
    const { fileURLToPath } = require("node:url");
    const root = projectRoot;
    const trusted = () => root && projectRoot === root && !event.sender.isDestroyed() &&
      event.senderFrame === event.sender.mainFrame &&
      path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(rendererFile("project.html"));
    if (!trusted()) return failure();
    const provider = typeof config?.provider === "string" ? config.provider.trim() : config?.provider;
    let catalog = null;
    if (agentCreationProviders().includes(provider)) {
      catalog = await listProviderModels(provider);
    }
    if (!trusted()) return failure();
    // A connector can be disconnected while the Python validation is pending.
    for (let attempt = 0; attempt < 3; attempt++) {
      const providers = agentCreationProviders();
      const result = await configureAgent(workflow, config, catalog, providers);
      if (!trusted()) return failure();
      if (JSON.stringify(providers) === JSON.stringify(agentCreationProviders())) return result;
    }
    return failure();
  } catch { return failure(); }
});

ipcMain.handle("engine:run-node", async (event, payload) => {
  if (!projectRoot) {
    return { ok: false, errorKey: "Could not start the execution engine." };
  }
  const nodeName =
    typeof payload === "string" ? payload : payload?.name;
  if (typeof nodeName !== "string" || nodeName.trim() === "") {
    return { ok: false, errorKey: "Could not start the execution engine." };
  }
  const args = ["run", "--project", projectRoot, "--node", nodeName.trim()];
  const timeoutMs =
    typeof payload === "object" && payload ? Number(payload.timeoutMs) : NaN;
  if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
    args.push("--timeout-ms", String(Math.floor(timeoutMs)));
  }
  const sender = event.sender;
  return runEngine(args, (chunk) => {
    if (sender.isDestroyed()) return;
    sender.send("engine:chunk", chunk);
  });
});

ipcMain.handle("engine:abort", () => {
  abortEngine();
});

ipcMain.handle("engine:run-workflow", (_event, payload) => {
  if (!projectRoot) {
    return { ok: false, errorKey: "Could not start the execution engine." };
  }
  const runId = typeof payload === "string" ? payload : payload?.id;
  const color = typeof payload === "object" ? payload?.color : undefined;
  const startAt = typeof payload === "object" ? payload?.startAt : undefined;
  if (typeof runId !== "string" || runId.trim() === "") {
    return { ok: false, errorKey: "Could not start the execution engine." };
  }
  return engineService.call("runs.start", {root: projectRoot, id: runId.trim(), color, startAt});
});

ipcMain.handle("engine:list-runs", async () => {
  // Workflow polling outlives the Python worker during Quit. A new call
  // would restart the worker while the process sweep is stopping it.
  if (projectRoot && !quitInProgress && !quitting) {
    try {
      return await engineService.call("runs.list", {root: projectRoot});
    } catch (error) {
      // The worker may have closed with this poll already in flight.
      if (!quitInProgress && !quitting) throw error;
    }
  }
  return { ok: false, runs: [] };
});

ipcMain.handle("engine:list-kb", async (_event, context) => {
  if (!projectRoot) {
    return { ok: false, resources: [] };
  }
  return listKbResources(context);
});

for (const action of ["create-file", "create-folder", "rename-file", "rename-folder", "delete-file",
  "delete-folder", "read-file", "write-file", "move-file", "move-folder"]) {
  ipcMain.handle("kb:" + action, (_event, payload) =>
    engineService.call("kb." + action, {root: projectRoot, payload}));
}

ipcMain.handle("kb:import-files", async (event) => {
  if (!projectRoot) {
    return { ok: false, errorKey: "Could not import the files." };
  }
  const win = BrowserWindow.fromWebContents(event.sender);
  let sources;
  try {
    sources = await chooseKbImportFiles({ dialog, window: win, translate: t });
  } catch {
    return { ok: false, errorKey: "Could not import the files." };
  }
  if (!sources.length) return { ok: true, canceled: true, imported: [], rejected: [] };
  try {
    const result = await importKbFiles(path.join(projectRoot, "kb"), sources);
    return { ok: true, ...result };
  } catch {
    return { ok: false, errorKey: "Could not import the files." };
  }
});

ipcMain.handle("kb:open-file", async (_event, name) => {
  // PDF and audio files have no editor in YAAM: the system application opens them.
  if (!projectRoot) {
    return { ok: false, errorKey: "Could not open the file." };
  }
  try {
    const location = await engineService.call("kb.locate-file", {root: projectRoot, payload: name});
    if (!location.ok) return location;
    const failure = await shell.openPath(location.path);
    if (failure) return { ok: false, errorKey: "Could not open the file." };
    return { ok: true };
  } catch {
    return { ok: false, errorKey: "Could not open the file." };
  }
});

ipcMain.handle("kb:find-skills", async () => {
  if (!projectRoot) {
    return { ok: false, paths: [], errorKey: "Could not search for SKILL.md files." };
  }
  try {
    const { username, home } = currentUserHome();
    if (!home) {
      return { ok: false, username, home: "", paths: [], errorKey: "Could not search for SKILL.md files." };
    }
    const paths = await findSkillFiles(home);
    return { ok: true, username, home, paths };
  } catch {
    return { ok: false, paths: [], errorKey: "Could not search for SKILL.md files." };
  }
});

ipcMain.handle("kb:show-skill-file", async (_event, filePath) => {
  if (!projectRoot) {
    return { ok: false, errorKey: "Could not show the file." };
  }
  const { home } = currentUserHome();
  try {
    const target = await engineService.call("skills.file", {home, value: filePath});
    if (!target) return { ok: false, errorKey: "Could not show the file." };
    shell.showItemInFolder(target);
    return { ok: true };
  } catch {
    return { ok: false, errorKey: "Could not show the file." };
  }
});

ipcMain.handle("engine:list-shells", () => engineService.call("shells.list"));

ipcMain.handle("engine:stop-run", (_event, runId) => {
  if (!projectRoot) return { ok: false };
  if (typeof runId !== "string" || runId.trim() === "") return { ok: false };
  return engineService.call("runs.stop", {root: projectRoot, id: runId.trim()});
});

ipcMain.handle("engine:clear-runs", () => {
  if (!projectRoot) return { ok: false };
  return engineService.call("runs.clear", {root: projectRoot});
});

ipcMain.handle("engine:run-status", (_event, runId) => {
  if (!projectRoot) {
    return { ok: false, status: "unknown" };
  }
  if (typeof runId !== "string" || runId.trim() === "") {
    return { ok: false, status: "unknown" };
  }
  return engineService.call("runs.status", {root: projectRoot, id: runId.trim()});
});

ipcMain.handle("connectors:usage", async (_event, options) => {
  // Without options (an older page) every connected CLI reports, as before.
  const request = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const query = request.snapshot === true ? { snapshot: true }
    : typeof request.provider === "string" && CONNECTORS[request.provider]
      ? { provider: request.provider, force: request.force === true }
      : undefined;
  const connectors = generalSettings?.connectors || {};
  if (!query?.snapshot && internet?.canRequest() === false) {
    const snapshot = await listProviderUsage(connectors, { snapshot: true });
    const providers = snapshot.providers.filter(item => !query?.provider || query.provider === item.id)
      .map(item => item.ok ? item : { id: item.id, ...offlineResult() });
    return { ok: true, providers };
  }
  const report = await listProviderUsage(connectors, query);
  if (!query?.snapshot) {
    for (const item of report.providers) {
      if (item.ok === false && !item.unavailable) void checkFailedRun(item.id);
    }
  }
  return report;
});

ipcMain.handle("connectors:list-models", async (_event, provider) => {
  if (!Object.hasOwn(CONNECTORS, provider)) {
    return { ok: false, errorKey: "Could not load models." };
  }
  return listProviderModels(provider);
});

const chatStorage = createChatStorage({ getIdentifierWords: () => chatWordlists?.words || getBundledEnglishWords(),
  getIdentifierLists: () => chatWordlists?.lists || getBundledIdentifierLists(),
  replaceNativeContext: async (folder, chat, reason, preparedContext) => {
    const route = { conversationId: chat.subagentOrigin?.chatId || chat.id,
      ...(chat.subagentOrigin ? { agentId: chat.subagentOrigin.id } : {}) };
    const scope = { projectRoot: require("../shared/project-layout").projectRootFromChats(folder) };
    const result = await chatRunner.replaceContext({ ...route, reason, holdUntilCommit: true,
      checkpointChat: chat, context: preparedContext ?? await require("./chat-native-context").checkpointAsync(chat) }, scope);
    return { ...result, ...(result.contextToken ? { release: (committed = true) => chatRunner.replaceContext({ ...route,
      operation: committed ? "release" : "abort", contextToken: result.contextToken }, scope) } : {}) };
  } });
const chatFolders = createChatFolderStore();
const chatMailbox = createChatMailbox({
  beforeAccess: () => chatStorage.drain(),
  labels: () => {
    const lists = chatWordlists?.lists;
    const local = lists?.[generalSettings?.language];
    return local && lists.en && local !== lists.en
      ? Object.fromEntries(lists.en.map((word, index) => [word, local[index]])) : {};
  },
});
const mailboxRecovery = new Map();
function readyChatMailbox(folder) {
  if (!mailboxRecovery.has(folder)) {
    const ready = chatMailbox.recover(folder);
    mailboxRecovery.set(folder, ready);
    ready.then(result => { if (!result.ok) mailboxRecovery.delete(folder); });
  }
  return mailboxRecovery.get(folder);
}
const chatImagePreviews = createChatImagePreviews({
  authorizeFile: async (owner, source, options) => {
    const root = projectRoot, conversationId = options?.conversationId;
    if (!root || !CHAT_ID.test(conversationId || "") || owner.isDestroyed?.()) return { ok: false };
    const current = () => projectRoot === root && !owner.isDestroyed?.();
    await chatStorage.pendingChatWrite(chatsDir(), conversationId);
    if (!current()) return { ok: false };
    const result = await authorizePreview({ root, source, conversationId,
      scopeRequest: chatRunOwnership.getPreviewScope({ project: root, conversationId, ownerId: owner.id }) });
    return current() ? { ...result, current } : { ok: false };
  },
  trustedRoots: () => {
    const home = os.homedir();
    return [
      projectRoot,
      path.join(home, ".grok", "sessions"),
      path.join(home, ".codex", "generated_images"),
      path.join(home, ".codex", "sessions"),
    ].filter(Boolean);
  },
});
function previewScopeRequest(context) {
  const live = chatRunOwnership.getPreviewScope(context);
  if (context.attachment !== true || !Number.isInteger(context.ownerId) || !CHAT_ID.test(context.conversationId || "")) return live;
  const owner = webContents.fromId(context.ownerId);
  const picked = chatImagePreviews.pickedFile(owner, context.source);
  if (!picked) return live;
  // A draft can render before it is sent or saved. Only a file selected
  // through the host can extend its preview scope.
  return { sourceText: "", ...live, attachments: [...(live?.attachments || []), picked] };
}
const loadOutputPreview = createOutputPreviews({ getProjectRoot: () => projectRoot,
  getScopeRequest: previewScopeRequest });
const htmlPreviews = createHtmlPreviewProtocol({getProjectRoot:() => projectRoot,
  authorizeFile: async (owner, source, options) => {
    const root = projectRoot;
    const result = await authorizePreview({root, source, conversationId:options.conversationId,
      scopeRequest:previewScopeRequest({project:root, conversationId:options.conversationId, ownerId:owner.id, source, attachment:options.attachment})});
    return root === projectRoot && !owner.isDestroyed() ? result : {ok:false};
  }});
const previewFileWatches = createPreviewFileWatches();
async function watchedPreview(event, source, request, options) {
  const root = projectRoot;
  let result = await request;
  if (quitting || !result?.ok || result.kind === 'reference' || options?.page || options?.offset != null || !root || root !== projectRoot || event.sender.isDestroyed()) return result;
  result = await htmlPreviews.decorate(event.sender, result, options, source);
  try {
    const previewWatchId = await previewFileWatches.track(event.sender, previewLocalSource(source, root), result.path);
    if (root !== projectRoot || event.sender.isDestroyed()) { previewFileWatches.release(event.sender, previewWatchId); return {ok:false, errorKey:'Could not load the preview.'}; }
    return previewWatchId ? {...result, previewWatchId} : result;
  } catch { return result; }
}
ipcMain.on('preview:watch', (event, id) => {
  if (event.senderFrame === event.sender.mainFrame && event.senderFrame?.url.startsWith('file:')) previewFileWatches.activate(event.sender, id);
});
ipcMain.on('preview:unwatch', (event, id) => previewFileWatches.release(event.sender, id));
ipcMain.handle('output:mount-html-preview', (event, id, document) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith('file:')) return {ok:false};
  return htmlPreviews.mount(event.sender, id, document);
});
ipcMain.on('output:release-html-preview', (event, id) => {
  if (event.senderFrame === event.sender.mainFrame) htmlPreviews.release(event.sender, id);
});

async function previewScopeCurrent(event, options) {
  // A mounted row can queue more previews each time a worker stops.
  // Once Quit is committed, no new requests may start Python again.
  if (quitting) return false;
  // The grant for a just-sent attachment may still be queued for storage.
  // Wait for this conversation's current write, even if other chats keep saving.
  const root = projectRoot;
  await chatStorage.pendingChatWrite(chatsDir(), options?.conversationId);
  return !quitting && root === projectRoot && !event.sender.isDestroyed() && event.senderFrame === event.sender.mainFrame;
}

ipcMain.handle("output:preview", async (event, source, options) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not load the preview." };
  }
  if (!await previewScopeCurrent(event, options)) return { ok: false, errorKey: "Could not load the preview." };
  return watchedPreview(event, source, loadOutputPreview(source, options, event.sender.id), options);
});

function chatsDir() {
  return projectRoot ? projectChatsDir(projectRoot) : null;
}

const closeHistorySearch = require("./chat-history-search").registerHistorySearchIpc({
  ipcMain, getFolder: chatsDir, getLanguage: () => generalSettings?.language || "en",
});

const chatListMeta = new Map();
let chatListMetaDir = "";

function chatListRow(meta, cacheVersion, cacheBytes) {
  return {
    id: meta.id,
    title: meta.title,
    provider: meta.provider,
    model: meta.model,
    effort: meta.effort,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    lastMessageAt: meta.lastMessageAt,
    lastReplyAt: meta.lastReplyAt,
    pinned: meta.pinned,
    ...(typeof meta.unread === "boolean" ? { unread: meta.unread } : {}),
    avatarEmoji: meta.avatarEmoji || "",
    // Counts of the chat's saved work (draft, queue, tasks, subagents), never its text.
    ...(meta.state && typeof meta.state === "object" ? { state: meta.state } : {}),
    ...(cacheVersion ? { cacheVersion, cacheBytes } : {}),
    ...(meta.identifier ? { identifier: meta.identifier,
      identifierLabels: identifierLabels(meta.identifier, chatWordlists?.lists || getBundledIdentifierLists()),
      identifierLabel: formatChatIdentifier(meta.identifier, generalSettings?.language || "en", chatWordlists?.lists) } : {}),
    ...(meta.identifierColor ? { identifierColor: meta.identifierColor } : {}),
    ...(meta.error ? { error: true } : {}),
  };
}

ipcMain.handle("chat:list", async () => {
  const folder = chatsDir();
  if (!folder) return { ok: false, chats: [] };
  try {
    await fs.mkdir(folder, { recursive: true });
    if (chatListMetaDir !== folder) { chatListMeta.clear(); chatListMetaDir = folder; }
    const names = (await fs.readdir(folder, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && isChatArchiveId(folder, entry.name)).map(entry => entry.name);
    const seen = new Set(names.map(name => chatFile(folder, name)));
    // Existence is independent of display metadata: hidden subagents and
    // unreadable transcripts must not block unrelated historical references.
    const existingIds = new Set(names);
    // Every saved chat is described in parallel, with a bounded number of
    // reads in flight; a malformed or vanished file is skipped on its own.
    const rows = await mapConcurrent(names, SCAN_CONCURRENCY, async name => {
      try {
        const filename = chatFile(folder, name);
        const beforeStat = await fs.stat(filename);
        const before = chatFileVersion(beforeStat);
        const cached = before && chatListMeta.get(filename);
        if (cached && cached.version === before) return chatListRow(cached.meta, cached.version, beforeStat.size);
        // The primary worker can retain a large chat it already had to parse
        // for this small history. Its first open then reuses that snapshot.
        const warmRead = names.length <= 4 && beforeStat.size >= 1024 * 1024;
        const meta = await chatStorageWorker.request("metadata", { filename, warmRead });
        const after = chatFileVersion(await fs.stat(filename));
        const cacheVersion = before && before === after ? before : null;
        if (!meta) return null;
        if (cacheVersion) chatListMeta.set(filename, { version: cacheVersion, meta });
        else chatListMeta.delete(filename);
        return chatListRow(meta, cacheVersion, beforeStat.size);
      } catch (error) {
        // Residual output/tmp folders are not conversations. Other failures
        // remain inconclusive, so retain their identity conservatively.
        if (error.code === "ENOENT") existingIds.delete(name);
        return null;
      }
    });
    const chats = rows.filter(Boolean);
    const byLabel = new Map(), repair = new Set();
    for (const chat of chats) {
      const key = foldIdentifierLabel(chat.identifierLabel || "");
      if (!key || key.length > 50 || !chat.identifierColor) repair.add(chat.id);
      if (key && byLabel.has(key)) { repair.add(chat.id); repair.add(byLabel.get(key)); }
      if (key) byLabel.set(key, chat.id);
    }
    if (repair.size) {
      const lists = chatWordlists?.lists || getBundledIdentifierLists();
      const language = generalSettings?.language || "en";
      const result = await engineService.call("records.repairIdentities", {directory: folder, ids: [...repair], lists, language});
      for (const chat of chats) {
        const updated = result.identities?.[chat.id];
        if (!updated) continue;
        Object.assign(chat, updated, {identifierLabel: formatChatIdentifier(updated.identifier, language, lists),
          identifierLabels: identifierLabels(updated.identifier, lists)});
        delete chat.cacheVersion;
        chatListMeta.delete(chatFile(folder, chat.id));
      }
    }
    for (const filename of [...chatListMeta.keys()]) if (!seen.has(filename)) chatListMeta.delete(filename);
    const mailActivity = await chatMailbox.activity(folder);
    const mailDates = new Map((mailActivity?.chats || []).map(item => [item.id, item.lastMessageAt]));
    for (const chat of chats) {
      const timestamp = mailDates.get(chat.id);
      if (timestamp && timestamp > chat.lastMessageAt) chat.lastMessageAt = timestamp;
    }
    chats.sort(compareChatActivity);
    // An unreadable/skipped row is not proof that a referenced chat was deleted.
    return { ok: true, chats, projectKey: folder, complete: rows.every(Boolean), existingIds: [...existingIds] };
  } catch {
    return { ok: false, errorKey: "Could not load chats.", chats: [] };
  }
});

ipcMain.handle("chat:load", async (event, id, options) => {
  const folder = chatsDir();
  if (!folder || !CHAT_ID.test(String(id || ""))) {
    return { ok: false, errorKey: "Could not load chats." };
  }
  try {
    const filename = chatFile(folder, id);
    const version = async () => require('./subagent-task-state').taskAwareVersion(filename, chatFileVersion(await fs.stat(filename)), fs);
    if (typeof options?.ifVersion === "string" && options.ifVersion) {
      const currentVersion = await version();
      // A recently preloaded child can be reused without cloning its transcript
      // through IPC. The filesystem identity still guards external edits,
      // imports and stale saves before the renderer displays the cached copy.
      if (currentVersion && currentVersion === options.ifVersion) return { ok: true, unchanged: true, cacheVersion: currentVersion };
    }
    await chatStorage.pendingChatWrite(folder, id);
    const before = await version();
    const warmed = options?.prefetch === true ? await chatStorageWorker.request("window", { filename }) : null;
    const data = warmed ? warmed.chat : await chatStorageWorker.request("read", { filename });
    const after = await version();
    const cacheVersion = before && before === after ? before : null;
    if (!data || typeof data !== "object") {
      return { ok: false, errorKey: "Could not load chats." };
    }
    if (warmed?.partial) return { ok: true, ...warmed, ...(cacheVersion ? { cacheVersion } : {}) };
    data.lastMessageAt = chatLastMessageAt(data);
    data.pinned = data.pinned === true;
    const recovered = await readyChatMailbox(folder);
    if (!recovered.ok) return recovered;
    const mail = await chatMailbox.list(folder, id);
    if (!mail.ok) return mail;
    data.correspondence = mail.transfers;
    const composerState = await normalizeComposerStateAsync(data.composerState);
    if (composerState) {
      data.composerState = composerState;
      chatImagePreviews.allowFiles(event.sender, composerAttachments(composerState), { picked: true });
    } else delete data.composerState;
    for (const message of Array.isArray(data.messages) ? data.messages : []) {
      chatImagePreviews.allowFiles(event.sender, message?.attachments);
    }
    return { ok: true, chat: data, ...(cacheVersion ? { cacheVersion } : {}) };
  } catch (error) {
    return { ok: false, errorKey: "Could not load chats.", ...(error?.code === "ENOENT" ? { missing: true } : {}) };
  }
});

ipcMain.handle("chat:save", async (event, payload) => {
  const folder = chatsDir();
  if (!payload?.messageEdit?.rewind) return chatStorage.save(folder, payload);
  const project = projectRoot, id = payload.id;
  if (!project || !isChatArchiveId(folder, id) || event.senderFrame !== event.sender.mainFrame ||
      !projectPageContents().includes(event.sender)) return {ok:false, errorKey:"Could not save the chat."};
  const scope = { projectRoot: project, conversationId: id };
  try {
    const candidates = [...new Set([...chatRunner.continuationSessions(project), ...typingHintsIpc.continuationSessions(project), ...chatTerminals.conversations()])];
    const related = candidates.length ? await engineService.call("records.relatedSessions", {directory:folder, id, candidates}) : [];
    return await chatRunner.withArchiveDeletion(scope, async () => {
      const stopped = await Promise.all([id, ...related].flatMap(conversationId =>
        [chatRunner.stopChat(undefined, {projectRoot: project, conversationId}), typingHintsIpc.stopAll({conversationId})]));
      const failure = stopped.find(item => item?.ok === false);
      if (failure) return {ok:false, detail:failure.detail || failure.errorKey};
      await chatTerminals.close(project, [id, ...related]);
      const result = await chatStorage.save(folder, payload);
      if (!result.ok || !result.rewindState) return result;
      const ids = result.rewindState.deletedSubagentContinuations || [];
      chatRunOwnership.clearPreviewScopes(project, new Set([id, ...ids]));
      for (const child of ids) chatListMeta.delete(chatFile(folder, child));
      const mail = await chatMailbox.list(folder, id);
      if (!mail.ok) return {...result, ok:false, saved:true, detail:mail.detail || mail.errorKey};
      result.rewindState.correspondence = mail.transfers;
      return result;
    }, related);
  } catch (error) { return {ok:false, errorKey:"Could not save the chat.", detail:error.message}; }
});
require('./chat-quote-preview').registerChatQuotePreview({ ipcMain, getFolder: chatsDir });

ipcMain.handle("chat:set-pinned", (event, id, pinned) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not save the chat." };
  }
  return chatStorage.setPinned(chatsDir(), id, pinned);
});

ipcMain.handle("chat:set-avatar", (event, id, avatarEmoji) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not save the chat avatar." };
  }
  return chatStorage.setAvatar(chatsDir(), id, avatarEmoji);
});

function chatFolderIpc(event, errorKey, run) {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) return { ok: false, errorKey };
  const folder = chatsDir();
  return folder ? run(folder) : { ok: false, errorKey };
}

ipcMain.handle("chat-folders:list", event => chatFolderIpc(event, "Could not load chats.", folder => chatFolders.list(folder).then(result => (
  result?.ok ? result : { ok: false, errorKey: result?.errorKey || "Could not load chats.", folders: [], placements: {} }
))));
ipcMain.handle("chat-folders:create", (event, payload) => chatFolderIpc(event, "Could not create the folder.",
  folder => chatFolders.create(folder, payload?.name, payload?.parentId)));
ipcMain.handle("chat-folders:rename", (event, payload) => chatFolderIpc(event, "Could not rename the folder.",
  folder => chatFolders.rename(folder, payload?.id, payload?.name)));
ipcMain.handle("chat-folders:delete", (event, id) => chatFolderIpc(event, "Could not delete the folder.",
  folder => chatFolders.remove(folder, id, state =>
    state.folders.some(child => child.parentId === id) || Object.values(state.placements).includes(id)
      ? {ok: false, errorKey: "Could not delete the folder."} : null)));
ipcMain.handle("chat-folders:set-avatar", (event, id, avatarEmoji) => chatFolderIpc(event, "Could not save the folder avatar.",
  folder => chatFolders.setAvatar(folder, id, avatarEmoji)));
ipcMain.handle("chat-folders:set-pinned", (event, id, pinned) => chatFolderIpc(event, "Could not save the folder.",
  folder => chatFolders.setPinned(folder, id, pinned)));
ipcMain.handle("chat-folders:set-expanded", (event, id, expanded) => chatFolderIpc(event, "Could not save the folder.",
  folder => chatFolders.setExpanded(folder, id, expanded)));
ipcMain.handle("chat-folders:move", (event, payload) => chatFolderIpc(event, payload?.kind === "folder" ? "Could not move the folder." : "Could not move the chat.",
  folder => chatFolders.move(folder, payload?.kind, payload?.id, payload?.parentId)));

ipcMain.handle("chat:save-composer-state", (event, id, state, seed) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not save the chat." };
  }
  return chatStorage.saveComposerState(chatsDir(), id, state, seed);
});

ipcMain.handle("chat:set-unread", (event, id, value) => chatFolderIpc(event, "Could not save the chat.",
  folder => chatStorage.setUnread(folder, id, value)));

ipcMain.handle("chat:save-reading-position", (event, id, position) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not save the chat." };
  }
  return chatStorage.saveReadingPosition(chatsDir(), id, position);
});

ipcMain.handle("chat:rename", (event, id, title, changes) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not rename the chat." };
  }
  return chatStorage.rename(chatsDir(), id, title, changes);
});

ipcMain.handle("chat:delete", async (_event, id) => {
  const project = projectRoot, folder = chatsDir();
  if (!project || !folder || typeof id !== "string" || !CHAT_ID.test(id)) return {ok:false, errorKey:"Could not delete the chat."};
  try {
    const candidates = [...new Set([...chatRunner.continuationSessions(project), ...typingHintsIpc.continuationSessions(project), ...chatTerminals.conversations()])];
    const related = candidates.length ? await engineService.call("records.relatedSessions", {directory:folder, id, candidates}) : [];
    return await chatRunner.withArchiveDeletion({projectRoot:project, conversationId:id}, async () => {
      const stopped = await Promise.all([id, ...related].flatMap(conversationId =>
        [chatRunner.stopChat(undefined, {projectRoot:project, conversationId}), typingHintsIpc.stopAll({conversationId})]));
      const failure = stopped.find(item => item?.ok === false);
      if (failure) return {ok:false, errorKey:"Could not delete the chat.", detail:failure.detail || failure.errorKey};
      await chatTerminals.close(project, [id, ...related]);
      const result = await chatStorage.remove(folder, id);
      if (result.ok) chatRunOwnership.clearPreviewScopes(project, new Set([id, ...related]));
      return result;
    }, related);
  } catch (error) { return {ok:false, errorKey:"Could not delete the chat.", detail:error.message}; }
});

ipcMain.handle("chat:delete-completed-subagents", async (event, id, agentIds, protectedIds) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:") || !projectRoot) {
    return { ok: false, errorKey: "Could not delete completed subagents." };
  }
  const project = projectRoot;
  if (chatRunner.hasConversationRun({ projectRoot: project, conversationId: id }, "provider_compact")) {
    return { ok: false, errorKey: "A subagent conversation is still running." };
  }
  const protectedConversations = new Set(Array.isArray(protectedIds) ? protectedIds : []);
  const result = await chatRunner.withArchiveDeletion({ projectRoot: project, conversationId: id }, () => chatStorage.deleteCompletedSubagents(chatsDir(), id, agentIds, {
    isBusy: conversationId => protectedConversations.has(conversationId) || chatRunner.hasConversationRun({ projectRoot: project, conversationId }),
    beforeDelete: async childIds => {
      if (chatRunner.hasConversationRun({ projectRoot: project, conversationId: id }, "provider_compact")) throw new Error(t("Provider compaction is still running."));
      await chatTerminals.close(project, childIds);
      for (const conversationId of childIds) {
        const hints = await typingHintsIpc.stopAll({ conversationId });
        const session = await chatRunner.stopChat(undefined, { projectRoot: project, conversationId });
        if (hints.ok === false || session.ok === false) throw new Error(t("Could not stop the subagent session."));
      }
    },
  })).catch(error => ({ ok: false, errorKey: "Could not delete completed subagents.", detail: error.message }));
  for (const childId of result.continuationIds || []) {
    chatListMeta.delete(chatFile(projectChatsDir(project), childId));
  }
  if (result?.ok) await chatFolders.forgetChats?.(projectChatsDir(project), result.continuationIds || []);
  return result;
});

ipcMain.handle("chat:archive-subagent", (event, id, agentId) => chatFolderIpc(event,
  "Could not archive the subagent.", async folder => {
    const root = projectRoot;
    const result = await chatStorage.archiveSubagent(folder, id, agentId);
    if (result.ok && result.continuationIds?.length) await chatTerminals.close(root, result.continuationIds);
    return result;
  }));
const closeArchiveSearch = require("./chat-subagent-search").registerArchiveSearchIpc({ ipcMain, getFolder: chatsDir });

ipcMain.handle("chat:files", async (event, options) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const files = await chooseChatFiles({ dialog, window: win, translate: t, directoryOnly: options?.directoryOnly === true });
  chatImagePreviews.allowFiles(event.sender, files, { picked: true });
  return files;
});

ipcMain.handle("chat:preview-image", (event, source, options) => {
  if (quitting || event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not preview the image." };
  }
  return watchedPreview(event, source, chatImagePreviews.preview(event.sender, source, options), options);
});
ipcMain.handle("chat:preview-document", (event, source, options) => {
  if (quitting || event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not preview the file." };
  }
  return watchedPreview(event, source, chatImagePreviews.previewDocument(event.sender, source, options), options);
});
const { importDroppedChatFiles, chooseChatFiles } = require("./chat-import-files");
ipcMain.handle("chat:import-files", async (event, paths, options) => {
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) {
      return [];
    }
    const directoryOnly = options?.directoryOnly === true;
    const resolved = directoryOnly && Array.isArray(paths)
      ? paths.filter(item => typeof item === "string" && item.trim()).map(item =>
        path.resolve(projectRoot, item === "~" ? app.getPath("home") :
          item.startsWith("~/") ? path.join(app.getPath("home"), item.slice(2)) : item))
      : paths;
    const imported = await importDroppedChatFiles(resolved);
    const files = directoryOnly ? imported.filter(item => item.kind === "folder") : imported;
    if (files.length) chatImagePreviews.allowFiles(event.sender, files, { picked: true });
    return files;
  } catch {
    return [];
  }
});

const chatPastedImages = createChatPastedImages({
  getDirectory: id => {
    if (!projectRoot) return null;
    if (id === undefined) return attachmentsDir(projectChatsDir(projectRoot));
    return typeof id === "string" && isChatArchiveId(projectChatsDir(projectRoot), id) ? mediaDir(projectRoot, id) : null;
  },
  translate: key => t(key),
});
registerChatPastedImageIpc({ ipcMain, images: chatPastedImages, previews: chatImagePreviews,
  projectPage: rendererFile("project.html"), canStore: () => Boolean(projectRoot) });

// The study window's laser trace: a private loopback capability with one token
// per chat, so the detached pywebview process can ask the chat that opened it
// to explain what the human traced. The picture of the page becomes an
// ordinary chat attachment; the renderer sends the request as a user message.
let studyDocsBridge = null;
const projectPageContents = () => BrowserWindow.getAllWindows()
  .filter(win => !win.isDestroyed() && !win.webContents.isDestroyed())
  .map(win => win.webContents)
  .filter(contents => {
    try { return path.resolve(require("node:url").fileURLToPath(contents.getURL())) === path.resolve(rendererFile("project.html")); }
    catch { return false; }
  });
// Deferred so a test that stubs this module can still load main.js.
void Promise.resolve().then(() => createStudyDocsBridge({
  onExplain: async request => {
    const root = projectRoot;
    if (!root) return { ok: false, error: "No project is open in YAAM." };
    try { await require("node:fs/promises").access(chatFile(projectChatsDir(root), request.chatId)); }
    catch { return { ok: false, error: "This chat no longer exists." }; }
    const targets = projectPageContents();
    if (!targets.length) return { ok: false, error: "The project window is not open." };
    const stored = await chatPastedImages.store({ bytes: request.image, name: `trace-page-${request.page}` });
    if (!stored?.ok || projectRoot !== root) return { ok: false, error: "Could not keep the picture of the trace." };
    const payload = { conversationId: request.chatId, attachment: stored.file, page: request.page, pages: request.pages,
      name: request.name, path: request.path };
    for (const contents of targets) {
      if (contents.isDestroyed()) continue;
      chatImagePreviews.allowFiles(contents, [stored.file], { picked: true });
      contents.send("study:explain", payload);
    }
    return { ok: true };
  },
})).then(bridge => { studyDocsBridge = bridge && typeof bridge.envFor === "function" ? bridge : null; return studyDocsBridge; }, error => {
  console.error(`The study window bridge is unavailable: ${error?.message || error}`);
  return null;
});

const typingHintsIpc = registerTypingHintsIpc({ ipcMain, projectPage: rendererFile("project.html"),
  getProjectRoot: () => projectRoot, getSettings: () => generalSettings, listProviderModels,
  canStart: () => chatTransitions === 0 && !quitting && internet?.canRequest() !== false });

const { setManageChatHandler } = require("./chat-manage-dispatch");
const { executeChatAction } = require("./chat-manage");
const chatTerminals = require("./chat-terminals").registerChatTerminals({
  ipcMain, projectPage: rendererFile("project.html"), pages: projectPageContents,
  getRoot: () => chatTransitions || quitting ? null : projectRoot, locale: () => app.getLocale(), translate: t,
});
const rdp = require("./chat-rdp").registerChatRdp({
  ipcMain, engine: engineService, projectPage: rendererFile("project.html"),
  profiles: require("./rdp-profile").rdpProfiles(path.join(app.getPath("userData"), "rdp-profiles"), require("electron").safeStorage),
  getProjectOwner: () => projectPageContents()[0],
  openPanel: chatId => requestManagedRenderer({ type: "rdp-open", chatId }),
  getRoot: () => chatTransitions || quitting ? null : projectRoot, validChat: id => CHAT_ID.test(id),
});

function requestManagedRenderer(payload, timeoutMs = 8000) {
  const contents = projectPageContents().find(item => !item.isDestroyed());
  if (!contents) return Promise.resolve({ ok: true, skipped: true });
  const id = require("node:crypto").randomUUID();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      ipcMain.removeListener("chat:managed-ack", onAck);
      resolve({ ok: false, timedOut: true, error: "The chat window did not confirm the update." });
    }, timeoutMs);
    function onAck(event, message) {
      if (event.sender !== contents || message?.id !== id) return;
      clearTimeout(timer);
      ipcMain.removeListener("chat:managed-ack", onAck);
      resolve(message?.result && typeof message.result === "object" ? message.result : { ok: true });
    }
    ipcMain.on("chat:managed-ack", onAck);
    contents.send("chat:managed", { id, ...payload });
  });
}

setManageChatHandler(async (action, fields, runnerRoot) => {
  if (action === "__chat_terminal") return chatTerminals.managed(fields, runnerRoot);
  if (action === "__rdp_client") return rdp.managed(fields, runnerRoot);
  const dir = chatsDir();
  if (!dir) return { ok: false, error: "Open a project before managing chats." };
  const actorChatId = typeof fields?.actor_chat_id === "string" ? fields.actor_chat_id : "";
  if (!fields?.actor_project_root || path.resolve(fields.actor_project_root) !== path.resolve(projectRoot))
    return { ok: false, error: 'The chat management project is no longer active.' };
  if (action === "__summarize_title") {
    if (!CHAT_ID.test(actorChatId) || !runnerRoot || path.resolve(runnerRoot) !== path.resolve(projectRoot))
      return { ok: false, error: "The chat management project is no longer active." };
    const result = await engineService.call("records.change", { directory: dir, id: actorChatId,
      action: "title_summary", value: { entry: fields.entry, title: fields.title } });
    if (!result.ok) return { ok: false, error: result.errorKey };
    if (result.applied && dir === chatsDir()) {
      await requestManagedRenderer({ type: "apply", change: { action: "title-summary", id: actorChatId, title: result.title } });
    }
    return result;
  }
  if (action === "__notify_chat") {
    if (!CHAT_ID.test(actorChatId) || typeof fields.body !== "string" || !fields.body.trim() || fields.body.length > 2000)
      return { ok: false, shown: false, reason: "invalid-request" };
    const metadata = await chatStorageWorker.request("metadata", { filename: chatFile(dir, actorChatId) });
    if (!metadata) return { ok: false, shown: false, reason: "missing-chat" };
    if (!projectRoot || path.resolve(fields.actor_project_root) !== path.resolve(projectRoot))
      return { ok: false, shown: false, reason: "project-changed" };
    return chatNotifier.notify({ conversationId: actorChatId, title: metadata.title || t("New chat"), body: fields.body, kind: "response" });
  }
  const outcome = await executeChatAction({
    dir,
    storage: chatStorage,
    folders: chatFolders,
    engineStorage: true,
    language: generalSettings?.language || "en", lists: chatWordlists?.lists,
    isConnected: provider => generalSettings?.connectors?.[provider] === "connected",
    listModels: provider => listProviderModels(provider),
    hasSession: conversationId => chatRunner.hasConversationSession({ projectRoot, conversationId }),
    flushChat: id => requestManagedRenderer({ type: "flush", chatId: id }, 8000),
    applyChange: change => requestManagedRenderer({ type: "apply", change }, 8000),
    deleteChat: async id => {
      if (!projectPageContents().some(item => !item.isDestroyed())) return { ok: true, handled: false };
      const ui = await requestManagedRenderer({ type: "delete", chatId: id }, 20000);
      if (!ui?.ok) return { ok: false, error: ui?.error || "Could not delete the chat." };
      return { ok: true, handled: true };
    },
    stopConversation: async id => {
      const hints = await typingHintsIpc.stopAll({ conversationId: id });
      if (hints?.ok === false) return { ok: false, error: "Could not delete the chat." };
      const project = projectRoot;
      if (!project) return { ok: true };
      const stopped = await chatRunner.stopChat(undefined, { projectRoot: project, conversationId: id });
      if (stopped?.ok !== false) await chatTerminals.close(project, [id]);
      return stopped?.ok === false ? { ok: false, error: "Could not delete the chat." } : { ok: true };
    },
  }, action, fields || {}, actorChatId, fields?._authorization || {});
  if (!outcome?.ok) return { ok: false, error: outcome?.error || "Could not update the chat." };
  return outcome.result;
});

const chatRunOwnership = registerChatRunIpc({ ipcMain, runner: chatRunner,
  getProjectRoot: () => projectRoot, projectPage: rendererFile("project.html"),
  sendError: provider => internet?.canRequest() === false ? "No Internet connection."
    : provider && generalSettings?.connectors?.[provider] !== "connected" ? "That provider is not connected." : "",
  onProviderFailure: checkFailedRun,
  commitRecoveredCheckpoint: (root, id, proposal) => chatStorage.recoverNativeCheckpoint(projectChatsDir(root), id, proposal),
  cancelFollowupCheckpoint: (root, id, entry, checkpoint) =>
    engineService.call("records.cancelBoundary", {directory: projectChatsDir(root), id, entry, checkpoint}),
  checkpointFollowup: async (root, id, payload) => {
    try {
      return await engineService.call("records.liveBoundary", {directory: projectChatsDir(root), id,
        entry: payload.sourceQueueEntryId, generation: payload.messageDeletionVersion || "",
        tasks: payload.tasks, activeEntry: payload.activeEntry});
    } catch (error) { return {ok:false, detail:error.message}; }
  },
  clearChildTasks: (root, id, ids) => chatStorage.clearChildTasks(projectChatsDir(root), id, ids),
  studyDocsEnv: chatId => studyDocsBridge?.envFor(chatId) || {},
  onOwnerStopped: ({ senderId, projects, stopped }) => {
    // When app.exit destroys the last window the worker is already closed.
    // The next open recovers interrupted deliveries in readyChatMailbox.
    if (quitting) return;
    for (const root of projects) {
      const folder = projectChatsDir(root);
      const previous = mailboxRecovery.get(folder) || Promise.resolve();
      mailboxRecovery.set(folder, Promise.all([previous, stopped]).then(([, result]) => result?.ok
        ? chatMailbox.recover(folder, { ownerId: senderId })
        : { ok: false, errorKey: "Could not recover chat messages." }, () => ({ ok: false, errorKey: "Could not recover chat messages." })));
    }
  },
  sendMessage: async ({ projectRoot: capturedRoot, ...message }) => {
    const folder = projectChatsDir(capturedRoot);
    const recovered = await readyChatMailbox(folder);
    return recovered.ok ? chatMailbox.send(folder, message) : recovered;
  },
  canStart: () => chatTransitions === 0 && !quitting });

registerChatMailboxIpc({ ipcMain, mailbox: chatMailbox, ready: readyChatMailbox, getFolder: chatsDir,
  projectPage: rendererFile("project.html"), canStart: () => chatTransitions === 0 && !quitting,
  watchOwner: sender => chatRunOwnership.watchOwner(sender) });

registerChatCodeIpc({ ipcMain, runner: chatCodeRunner, projectPage: rendererFile("project.html") });

registerCodebaseIpc({ ipcMain, getProjectRoot: () => projectRoot, projectPage: rendererFile("project.html"),
  trashItem: (filename) => shell.trashItem(filename),
  showItemInFolder: (filename) => shell.showItemInFolder(filename),
  writeClipboardText: (text) => clipboard.writeText(text) });

registerTerminalIpc({ ipcMain, terminals, getProjectRoot: () => projectRoot, projectPage: rendererFile("project.html") });
registerNotebookIpc({ ipcMain, notebooks, dialog, getProjectRoot: () => projectRoot, projectPage: rendererFile("project.html") });
registerGitIpc({ ipcMain, git: codebaseGit, getProjectRoot: () => projectRoot, projectPage: rendererFile("project.html") });

const chatMedia = createChatMedia({ dialog, clipboard, ClipboardItem, nativeImage,
  translate: (key) => t(key), defaultDirectory: () => app.getPath("pictures"),
  showItemInFolder: (filename) => shell.showItemInFolder(filename),
  projectRoot: () => projectRoot, homeDirectory: () => app.getPath("home") });
ipcMain.handle("chat:save-image", (event, payload) => chatMedia.saveImage(BrowserWindow.fromWebContents(event.sender), payload));
ipcMain.handle("chat:copy-image", (_event, payload) => chatMedia.copyImage(payload));
ipcMain.handle("chat:show-image", async (event, payload) => {
  try {
    const { fileURLToPath } = require("node:url");
    if (!projectRoot || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
        path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(rendererFile("project.html"))) {
      return { ok: false, errorKey: "Could not show the image." };
    }
    return await chatMedia.showImage(payload);
  } catch {
    return { ok: false, errorKey: "Could not show the image." };
  }
});
ipcMain.handle("chat:copy-latex", (_event, source) => chatMedia.copyLatex(source));
ipcMain.on("chat:paste-text", (event) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) return;
  event.sender.paste();
});
ipcMain.handle("output:copy-code", (_event, source) => chatMedia.copyCode(source));
const openOutputLink = createOutputLinks({
  getProjectRoot: () => projectRoot,
  openExternal: (url) => shell.openExternal(url),
  openPath: (filename) => shell.openPath(filename),
  showItemInFolder: (filename) => shell.showItemInFolder(filename),
});
ipcMain.handle("output:open-link", (event, source) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not open the link." };
  }
  return openOutputLink(source);
});
const outputFiles = createOutputFiles({
  openHtmlInBrowser,
  getProjectRoot: () => projectRoot,
  getScopeRequest: previewScopeRequest,
  openPath: (filename) => shell.openPath(filename),
  dialog, translate: (key) => t(key), defaultDirectory: () => app.getPath("downloads"),
});
ipcMain.handle("output:open-file", async (event, source, options) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not open the file." };
  }
  if (!await previewScopeCurrent(event, options)) return { ok: false, errorKey: "Could not open the file." };
  return outputFiles.openFile(source, options, event.sender.id);
});
ipcMain.handle("output:save-file", async (event, source, options) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not save the file." };
  }
  if (!await previewScopeCurrent(event, options)) return { ok: false, errorKey: "Could not save the file." };
  return outputFiles.saveFile(BrowserWindow.fromWebContents(event.sender), source, options);
});
ipcMain.handle("output:preview-file", async (event, source, options) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) {
    return { ok: false, errorKey: "Could not preview the file." };
  }
  if (!await previewScopeCurrent(event, options)) return { ok: false, errorKey: "Could not preview the file." };
  return watchedPreview(event, source, outputFiles.previewFile(BrowserWindow.fromWebContents(event.sender), source, options), options);
});
ipcMain.handle("output:cancel-preview-file", (event) => {
  if (event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith("file:")) return { ok: false };
  outputFiles.closePreview(BrowserWindow.fromWebContents(event.sender));
  return { ok: true };
});

let connectorGate = Promise.resolve();
function withConnectorGate(task) {
  const run = connectorGate.then(task, task);
  connectorGate = run.then(() => {}, () => {});
  return run;
}

function broadcastConnectorStatus() {
  notifyTypingHintsSettings();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send("connectors:changed");
    }
  }
}

async function probeConnector(provider) {
  const connector = CONNECTORS[provider];
  if (!connector) return { provider, ok: false, error: "Unknown connector." };
  try {
    return { provider, ...(await connector.connect()) };
  } catch (error) {
    return { provider, ok: false, error: error?.message || String(error) };
  }
}

async function showConnectorNotice(notice) {
  if (!notice || quitting) return;
  const parent = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed());
  const options = {
    type: "warning",
    title: t("LLM Connectors"),
    message: t(notice.messageKey, notice.vars),
    detail: t(notice.detail || ""),
    buttons: [t("OK")],
  };
  if (parent) await dialog.showMessageBox(parent, options);
  else await dialog.showMessageBox(options);
}

const connectorVersions = new Map();
function invalidateConnector(provider) {
  connectorVersions.set(provider, (connectorVersions.get(provider) || 0) + 1);
  require("./engine").invalidateProviderCatalog(provider);
  clearProviderUsage(provider);
}

function internetChanged(offline) {
  for (const provider of providerCatalog.ids) require("./engine").invalidateProviderCatalog(provider);
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send("internet:changed", offline);
  }
  // Complete startup checks skipped or interrupted by an outage. A normal
  // Wi-Fi change needs no new CLI processes for already verified accounts.
  if (!offline && !quitting && !startupLoginsChecked) void reportConnectorCheck(checkStartupLogins());
}

// Only commit a failure observed and verified on the same connection. In
// particular, agy models can ask the user to sign in when Wi-Fi drops.
async function stillOnline(revision) {
  return !quitting && !internet.offline && revision === internet.revision &&
    await internet.check() && revision === internet.revision;
}

async function applyConnectorResults(results) {
  const applied = recheckConnectedProviders(generalSettings?.connectors, results);
  if (!applied.changed) return [];
  generalSettings.connectors = applied.connectors;
  for (const failure of applied.failures) invalidateConnector(failure.provider);
  try {
    await saveGeneralSettings(generalSettings);
  } catch (error) {
    const last = applied.failures.at(-1);
    last.detail = [last.detail, error.message].filter(Boolean).join("\n\n");
  }
  broadcastConnectorStatus();
  return applied.failures;
}

function checkConnectedProviders(probe, { local = false, only } = {}) {
  return withConnectorGate(async () => {
    if (quitting || (!local && internet.offline)) return [];
    const revision = internet.revision;
    const providers = providerCatalog.connected(generalSettings?.connectors).filter(id => !only || id === only);
    const results = await Promise.all(providers.map(probe));
    if (!results.some(result => result.ok !== true)) return [];
    if (!local && !await stillOnline(revision)) return [];
    return applyConnectorResults(results);
  });
}

let startupLoginsChecked = false;
async function checkStartupLogins() {
  const revision = internet.revision;
  const failures = await checkConnectedProviders(probeConnector);
  if (!internet.offline && revision === internet.revision) startupLoginsChecked = true;
  return failures;
}

// Reopening the selector usually costs only a file access per connected CLI.
// Resolve PATH again if a cached executable was moved or removed.
const installedBinaries = new Map();
let installationCheck;
function checkInstalledConnectors() {
  // The first caller owns the warning. Other windows await the same update.
  if (installationCheck) return installationCheck.then(() => []);
  installationCheck = checkConnectedProviders(async provider => {
    const { command, title } = CONNECTORS[provider];
    const bin = installedBinaries.get(provider);
    if (bin) {
      try {
        await fs.access(bin, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
        if ((await fs.stat(bin)).isFile()) return { provider, ok: true };
      } catch { /* Re-resolve the command below. */ }
      installedBinaries.delete(provider);
    }
    const result = await checkCliInstallation(command, title);
    if (result.ok && result.bin) installedBinaries.set(provider, result.bin);
    return { provider, ...result };
  }, { local: true }).finally(() => { installationCheck = null; });
  return installationCheck;
}

function offlineResult() {
  return { ok: false, offline: true, errorKey: "No Internet connection." };
}

async function listProviderModels(provider, { silent = false } = {}) {
  if (internet?.canRequest() === false) return offlineResult();
  if (generalSettings?.connectors?.[provider] !== "connected") {
    return { ok: false, errorKey: "That provider is not connected." };
  }
  const version = connectorVersions.get(provider);
  const revision = internet?.revision;
  let result;
  try { result = await queryProviderModels(provider); }
  catch { result = { ok: false, errorKey: "Could not load models." }; }
  if (revision !== internet?.revision || internet?.offline) return offlineResult();
  if (version !== connectorVersions.get(provider)) return { ok: false, stale: true };
  if (result?.ok === true && Array.isArray(result.models) && result.models.length &&
      result.models.every(model => typeof model?.id === "string" && model.id.trim())) return result;
  // Catalog errors belong to the connector, never to the model popover or
  // a conversation. Do not copy raw CLI output (it may identify an account).
  const failure = { provider, ok: false, errorKey: result?.errorKey || "Could not load models.", vars: result?.vars };
  // A background writing assistant must not disconnect the ordinary chat
  // or raise a connector notice when its own warm-up fails.
  if (silent || !internet) return failure;
  if (!await stillOnline(revision)) return offlineResult();
  const failures = await withConnectorGate(async () => {
    if (version !== connectorVersions.get(provider) || revision !== internet.revision || quitting) return [];
    return applyConnectorResults([failure]);
  });
  if (!failures.length) return { ok: false, stale: true };
  void reportConnectorCheck(failures);
  return { ...failure, disconnected: true };
}

// A rejected command, exhausted quota or failed tool is not a logout. Ask
// the same native login probe used at startup before changing the connector.
const runChecks = new Map();
async function checkFailedRun(provider) {
  if (!internet || !providerCatalog.has(provider) || quitting) return;
  // Some login commands only read local credentials and succeed without a
  // route. Detect that case before handing the queue its next turn.
  const revision = internet.revision;
  if (!await stillOnline(revision)) return offlineResult();
  if (!runChecks.has(provider)) {
    const check = checkConnectedProviders(probeConnector, { only: provider })
      .finally(() => runChecks.delete(provider));
    runChecks.set(provider, check);
    void reportConnectorCheck(check);
  }
  await runChecks.get(provider);
  if (internet.offline || revision !== internet.revision) return offlineResult();
}

async function reportConnectorCheck(check, earlierFailures = []) {
  let notice;
  try {
    const failures = earlierFailures.concat(await check);
    if (!failures.length) return;
    notice = connectorFailureNotice(failures, id => CONNECTORS[id].title, t);
  } catch (error) {
    notice = {
      messageKey: "Could not check the connected providers.",
      vars: {},
      detail: error?.message || String(error),
    };
  }
  await showConnectorNotice(notice);
}

ipcMain.handle("connectors:connect", (event, provider) => withConnectorGate(async () => {
  if (!Object.hasOwn(CONNECTORS, provider)) {
    throw new Error(t("Unknown connector."));
  }

  const connector = CONNECTORS[provider];
  const win = BrowserWindow.fromWebContents(event.sender);
  const revision = internet.revision;
  const result = internet.canRequest() ? await probeConnector(provider) : offlineResult();
  if (internet.offline || revision !== internet.revision || (result.ok !== true && !await stillOnline(revision))) {
    if (internet.offline) await dialog.showMessageBox(win, {
      type: "error", title: connector.title, message: t("No Internet connection."), buttons: [t("OK")],
    });
    return { ...offlineResult(), status: generalSettings.connectors[provider] };
  }
  // Connecting again may sign in another account: drop the previous report.
  invalidateConnector(provider);
  generalSettings.connectors[provider] = result.ok === true ? "connected" : "not connected";
  try {
    await saveGeneralSettings(generalSettings);
  } catch (error) {
    generalSettings.connectors[provider] = "not connected";
    result.ok = false;
    result.detail = [result.detail, error?.message || String(error)].filter(Boolean).join("\n\n");
  }
  broadcastConnectorStatus();
  if (result.ok !== true) {
    await dialog.showMessageBox(win, {
      type: "error",
      title: connector.title,
      message: t("Could not connect to {name}.", { name: connector.title }),
      detail: [
        result.errorKey ? t(result.errorKey, result.vars) : t(result.error || ""),
        t(result.detail || ""),
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
    return {
      ok: false,
      status: generalSettings.connectors[provider],
    };
  }

  await dialog.showMessageBox(win, {
    type: "info",
    title: connector.title,
    message: t("Connected to {name}.", { name: connector.title }),
    detail: t("{name} is installed and you are logged in.", {
      name: connector.title,
    }),
    buttons: [t("OK")],
  });

  return {
    ok: true,
    status: generalSettings.connectors[provider],
  };
}));
ipcMain.handle("app:credits", () => {
  showCredits();
});

const { registerAppUpdates, isSettingsPage } = require("./app-update");
const appUpdates = registerAppUpdates({
  app, ipcMain, mainWindow, requestQuit,
  canUpdate: () => !projectRoot && !projectChange && !quitInProgress && !quitting,
});

const startupStats = require("./startup-stats").createStartupStats({ dir: settingsPaths().dir });
ipcMain.handle("settings:startup-stats-info", event =>
  isSettingsPage(event, mainWindow()) ? startupStats.details() : null);
let savingStartupStats = null;
ipcMain.handle("settings:set-startup-stats", async (event, enabled) => {
  if (!isSettingsPage(event, mainWindow()) || typeof enabled !== "boolean" ||
      !generalSettings || savingStartupStats || quitting || quitInProgress) return false;
  const previous = generalSettings.startupStats;
  if (!enabled) startupStats.cancel();
  generalSettings.startupStats = enabled;
  try {
    savingStartupStats = saveGeneralSettings(generalSettings);
    await savingStartupStats;
    return true;
  } catch {
    generalSettings.startupStats = previous;
    return false;
  } finally {
    savingStartupStats = null;
  }
});

ipcMain.handle("settings:open-data-folder", async (event) => {
  const { dir } = settingsPaths();
  try {
    await fs.mkdir(dir, { recursive: true });
    const error = await shell.openPath(dir);
    if (error) throw new Error(error);
    return { ok: true };
  } catch (error) {
    const win = BrowserWindow.fromWebContents(event.sender);
    await dialog.showMessageBox(win, {
      type: "error",
      title: t("Settings"),
      message: t("Could not open the folder."),
      detail: t(error.message),
    });
    return { ok: false };
  }
});

ipcMain.handle("settings:reset", async (event) => {
  if (appUpdates.busy) return { reset: false };
  const win = BrowserWindow.fromWebContents(event.sender);
  const { response } = await dialog.showMessageBox(win, {
    type: "warning",
    buttons: [t("No"), t("Yes")],
    defaultId: 0,
    cancelId: 0,
    title: t("Reset settings"),
    message: t("Reset all YAAM settings?"),
    detail: t("This deletes the YAAM settings folder and closes the app. Your project data is kept."),
  });
  if (response !== 1 || appUpdates.busy) {
    return { reset: false };
  }

  async function checkSettingsFolder() {
    const project = await findProjectInSettings();
    if (project) throw new Error(t("The settings folder contains project data for {path}.", { path: project }));
  }
  try {
    await checkSettingsFolder();
    const reset = await requestQuit({ beforeExit: async () => {
      // Workers can write preferences and caches while they are shutting down.
      await checkSettingsFolder();
      await fs.rm(settingsPaths().dir, { recursive: true, force: true });
    } });
    return { reset: reset === true };
  } catch (error) {
    await dialog.showMessageBox(win, {
      type: "error",
      title: t("Reset settings"),
      message: t("Could not reset the YAAM settings folder."),
      detail: t(error.message),
    });
    return { reset: false };
  }
});

app.whenReady().then(async () => {
  if (process.platform === "linux" && process.defaultApp && app.getAppPath() === ROOT) {
    try {
      installLinuxSourceEntry(process.execPath, ROOT);
    } catch (error) {
      console.warn("YAAM could not register its desktop entry:", error.message);
    }
  }
  translations = await bootstrapTranslations(undefined, app.getLocale());
  const langLoaded = await loadLanguages(undefined, t);
  if (!langLoaded.ok) {
    await dialog.showMessageBox({
      type: "error",
      title: "YAAM",
      message: t("The language files are invalid."),
      detail: [
        t("Fix or delete this file, then start YAAM again:"),
        langLoaded.file,
        "",
        langLoaded.reason,
      ].join("\n"),
    });
    await exitApplication(1);
    return;
  }
  languages = langLoaded.languages;
  const wordsLoaded = await loadChatWordlists(undefined, t);
  if (!wordsLoaded.ok) {
    await dialog.showMessageBox({
      type: "error", title: "YAAM", message: t("The language files are invalid."),
      detail: [t("Fix this wordlist, then start YAAM again:"), wordsLoaded.file, "", wordsLoaded.reason].join("\n"),
    });
    await exitApplication(1);
    return;
  }
  chatWordlists = wordsLoaded;

  const loaded = await loadGeneralSettings(
    undefined,
    new Set(languages.map((lang) => lang.id)), undefined, t
  );
  if (!loaded.ok) {
    await dialog.showMessageBox({
      type: "error",
      title: "YAAM",
      message: t("The settings file is invalid."),
      detail: [
        t("Fix or delete this file, then start YAAM again:"),
        loaded.file,
        "",
        loaded.reason,
      ].join("\n"),
    });
    await exitApplication(1);
    return;
  }
  generalSettings = loaded.data;
  if (!applyLanguage(generalSettings.language)) {
    await dialog.showMessageBox({
      type: "error",
      title: "YAAM",
      message: t("The settings file is invalid."),
      detail: [
        t("Fix or delete this file, then start YAAM again:"),
        loaded.file,
        "",
        t("The selected language is not available."),
      ].join("\n"),
    });
    await exitApplication(1);
    return;
  }

  if (process.platform === "win32") nativeTheme.themeSource = generalSettings.theme;
  applyAppIcon(generalSettings.theme);
  applyAboutPanel();
  refreshMenu();
  internet = require("./internet").createInternetMonitor({
    net: require("electron").net, changed: internetChanged,
    active: () => Boolean(projectRoot && BrowserWindow.getFocusedWindow() && providerCatalog.connected(generalSettings?.connectors).length),
  });
  // Discard saved connections to missing CLIs before any window can use them.
  const missing = await checkInstalledConnectors();
  createWindow();
  // Never send from offline QA runs or retry when another window opens.
  void startupStats.start(generalSettings.startupStats === true &&
    !app.commandLine.hasSwitch("disable-background-networking") && process.env.YAAM_DISABLE_STARTUP_STATS !== "1");
  if (app.isPackaged && updateFailure) {
    const message = updateFailure === "cancelled" ? t("Update cancelled.") :
      updateFailure === "busy" ? t("Close other copies of YAAM and try again.") :
      t("Could not install the update. Please try again.");
    void dialog.showMessageBox(mainWindow(), { type: "warning", title: t("Software updates"), message });
  }
  void reportConnectorCheck(checkStartupLogins(), missing);
  // Toasts clicked in the Action Center after their object was released, or
  // after YAAM restarted, arrive here with their launch arguments.
  if (process.platform === "win32" && typeof Notification.handleActivation === "function") {
    Notification.handleActivation(details => chatNotifier.handleActivation(details));
  }
  // A running notification helper may hold the click of an earlier session's
  // notification: join it now and whenever YAAM becomes active.
  if (macNotifier) {
    void macNotifier.reconnect();
    app.on("did-become-active", () => { void macNotifier.reconnect(); });
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", (event) => {
  // app.exit is the only final exit. A second native Quit while asynchronous
  // cleanup is running must not bypass the remaining process sweep.
  event.preventDefault();
  requestQuit();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    requestQuit();
  }
});
