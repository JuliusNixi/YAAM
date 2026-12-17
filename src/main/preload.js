const { contextBridge, ipcRenderer, webUtils } = require("electron");
const previewWatchListeners = new Map();
// Keep one subscription per window, including while its chat panes are parked.
const internetListeners = new Set();
let offline = typeof navigator !== "undefined" && navigator.onLine === false;
let internetRevision = 0;
function setOffline(value) {
  internetRevision++;
  if (offline === value) return;
  offline = value;
  for (const listener of internetListeners) {
    try { listener(offline); }
    catch (error) { console.error(error); }
  }
}
if (typeof window !== "undefined" && window === window.top) {
  ipcRenderer.on("internet:changed", (_event, value) => setOffline(value));
  window.addEventListener("offline", () => {
    ipcRenderer.send("internet:link", false);
    setOffline(true);
  });
  window.addEventListener("online", () => {
    // A link may come up well before DNS and the route are usable.
    ipcRenderer.send("internet:link", true);
  });
  ipcRenderer.invoke("internet:status").then(value => {
    if (!internetRevision) setOffline(value);
  }).catch(() => {
    // A page reloaded under an older main process still gets browser events.
    window.addEventListener("online", () => setOffline(false));
  });
}
// Translation lookup used to cross to the main process on every call. Typing
// does that several times per frame, so a busy main process made characters
// appear in bursts. The payload changes only when the language changes.
let i18nSnapshot;
// Each getI18nSync() still copies every translation across the context
// bridge, so pages keep their copy until this revision changes.
let i18nRevision = 0;
ipcRenderer.on("i18n:changed", () => { i18nSnapshot = undefined; i18nRevision += 1; });
function dispatchPreviewMissing(_event, event) {
  for (const callback of [...(previewWatchListeners.get(event?.id) || [])]) callback(event);
}

// Unsubscribe functions return nothing: removeListener returns ipcRenderer
// itself, which must never reach the page (nor can it be cloned over IPC).
const deadlines = new Map();
ipcRenderer.on("chat:clock-due", (_event, token) => {
  const callback = deadlines.get(token);
  deadlines.delete(token);
  callback?.();
});
contextBridge.exposeInMainWorld("YAAM", {
  scheduleDeadline: (at, callback) => {
    const token = globalThis.crypto.randomUUID();
    deadlines.set(token, callback);
    ipcRenderer.send("chat:clock", token, at);
    return () => { if (deadlines.delete(token)) ipcRenderer.send("chat:clock", token, null); };
  },
  platform: process.platform,
  popupWindowMenu: (id, x, y) => ipcRenderer.invoke("window:popup-menu", id, x, y),
  onWindowTheme: callback => {
    const listener = (_event, theme) => callback(theme);
    ipcRenderer.on("window:theme", listener);
    return () => { ipcRenderer.removeListener("window:theme", listener); };
  },
  createProject: () => ipcRenderer.invoke("project:create"),
  openProject: () => ipcRenderer.invoke("project:open"),
  openRecentProject: (folder) => ipcRenderer.invoke("project:open-recent", folder),
  closeProject: () => ipcRenderer.invoke("project:close"),
  removeRecentProject: (folder) => ipcRenderer.invoke("project:remove-recent", folder),
  getProject: () => ipcRenderer.invoke("project:get"),
  saveProject: (workflow, snapshot) => ipcRenderer.invoke("project:save", workflow, snapshot),
  setProjectDirty: (dirty) => ipcRenderer.send("project:dirty", dirty),
  exit: () => ipcRenderer.send("app:exit"),
  getSettingsSync: () => ipcRenderer.sendSync("settings:get-sync"),
  getSettings: options => ipcRenderer.invoke("settings:get", options),
  getStartupStatsInfo: () => ipcRenderer.invoke("settings:startup-stats-info"),
  setStartupStats: enabled => ipcRenderer.invoke("settings:set-startup-stats", enabled),
  getUpdateInfo: () => ipcRenderer.invoke("settings:update-info"),
  checkForUpdates: () => ipcRenderer.invoke("settings:check-updates"),
  cancelUpdate: () => ipcRenderer.send("settings:cancel-update"),
  onUpdateProgress: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("settings:update-progress", listener);
    return () => { ipcRenderer.removeListener("settings:update-progress", listener); };
  },
  setTheme: (theme) => ipcRenderer.invoke("settings:set-theme", theme),
  getI18nSync: () => i18nSnapshot ?? (i18nSnapshot = ipcRenderer.sendSync("i18n:get-sync")),
  onLanguageChanged: callback => {
    const listener = () => callback();
    ipcRenderer.on("i18n:changed", listener);
    return () => { ipcRenderer.removeListener("i18n:changed", listener); };
  },
  getI18nRevision: () => i18nRevision,
  setLanguage: async (language) => {
    const payload = await ipcRenderer.invoke("settings:set-language", language);
    i18nSnapshot = payload;
    i18nRevision += 1;
    return payload;
  },
  setUiScale: (uiScale) => ipcRenderer.invoke("settings:set-ui-scale", uiScale),
  setTypingHints: (config) => ipcRenderer.invoke("settings:set-typing-hints", config),
  setNotifications: (mode) => ipcRenderer.invoke("settings:set-notifications", mode),
  getNotificationStatus: () => ipcRenderer.invoke("notifications:status"),
  openNotificationSettings: () => ipcRenderer.invoke("notifications:open-system-settings"),
  sendTestNotification: () => ipcRenderer.invoke("notifications:test"),
  onNotificationStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("notifications:status", listener);
    return () => { ipcRenderer.removeListener("notifications:status", listener); };
  },
  startTypingHints: (payload) => ipcRenderer.invoke("typing-hints:start", payload),
  requestTypingHint: (payload) => ipcRenderer.invoke("typing-hints:request", payload),
  stopTypingHints: (payload) => ipcRenderer.invoke("typing-hints:stop", payload),
  touchTypingHints: (payload) => ipcRenderer.invoke("typing-hints:activity", payload),
  onTypingHint: (callback) => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on("typing-hints:update", listener);
    return () => { ipcRenderer.removeListener("typing-hints:update", listener); };
  },
  onTypingHintsSettingsChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("typing-hints:settings-changed", listener);
    return () => { ipcRenderer.removeListener("typing-hints:settings-changed", listener); };
  },
  connectProvider: (provider) =>
    ipcRenderer.invoke("connectors:connect", provider),
  isOffline: () => offline,
  onInternetChanged: callback => {
    internetListeners.add(callback);
    return () => { internetListeners.delete(callback); };
  },
  onConnectorsChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("connectors:changed", listener);
    return () => { ipcRenderer.removeListener("connectors:changed", listener); };
  },
  listProviderModels: (provider) =>
    ipcRenderer.invoke("connectors:list-models", provider),
  // { snapshot: true } or { provider, force }; an older main process ignores
  // the options and answers with every provider, which the page also accepts.
  getUsage: (options) => ipcRenderer.invoke("connectors:usage", options),
  parseTranscriptSync: (text) => ipcRenderer.sendSync("engine:parse-transcript-sync", text),
  // Reuse the established channel so a renderer reload during a source update
  // cannot deadlock against an older main process without the new IPC listener.
  queueCommand: (operation, params) => ipcRenderer.sendSync("chat:queue-command", operation, params),
  renderContentSync: (payload) => ipcRenderer.sendSync("engine:parse-transcript-sync", "\u001eYAAM_RENDER:" + JSON.stringify(payload)),
  renderContent: (payload) => ipcRenderer.invoke("engine:render-content", payload),
  resetSettings: () => ipcRenderer.invoke("settings:reset"),
  openGeneralSettingsFolder: () => ipcRenderer.invoke("settings:open-data-folder"),
  showCredits: () => ipcRenderer.invoke("app:credits"),
  confirm: (title, message, preferYes = false) =>
    ipcRenderer.invoke("dialog:confirm", { title, message, preferYes }),
  showError: (title, message, vars) =>
    ipcRenderer.invoke("dialog:error", { title, message, vars }),
  showWarning: (title, message, vars) =>
    ipcRenderer.invoke("dialog:warning", { title, message, vars }),
  chooseSavePath: (defaultPath) =>
    ipcRenderer.invoke("dialog:choose-save-path", { defaultPath }),
  chooseOpenPath: (defaultPath) =>
    ipcRenderer.invoke("dialog:choose-open-path", { defaultPath }),
  runNode: (name, timeoutMs) =>
    ipcRenderer.invoke("engine:run-node", { name, timeoutMs }),
  configurePrint: (workflow, source, asyncPrint, nodeName, context) => context !== undefined
    ? ipcRenderer.invoke("engine:configure-print", workflow, source, asyncPrint, nodeName, context)
    : nodeName !== undefined
    ? ipcRenderer.invoke("engine:configure-print", workflow, source, asyncPrint, nodeName)
    : asyncPrint !== undefined
    ? ipcRenderer.invoke("engine:configure-print", workflow, source, asyncPrint)
    : source === undefined
      ? ipcRenderer.invoke("engine:configure-print", workflow)
      : ipcRenderer.invoke("engine:configure-print", workflow, source),
  configureShell: (workflow, shell, nodeName) => nodeName !== undefined
    ? ipcRenderer.invoke("engine:configure-shell", workflow, shell, nodeName)
    : shell !== undefined
      ? ipcRenderer.invoke("engine:configure-shell", workflow, shell)
      : ipcRenderer.invoke("engine:configure-shell", workflow),
  configureEvaluate: (workflow, config, nodeName) => nodeName !== undefined
    ? ipcRenderer.invoke("engine:configure-evaluate", workflow, config, nodeName)
    : config !== undefined
      ? ipcRenderer.invoke("engine:configure-evaluate", workflow, config)
      : ipcRenderer.invoke("engine:configure-evaluate", workflow),
  configureIf: (workflow, config, nodeName) => nodeName !== undefined
    ? ipcRenderer.invoke("engine:configure-if", workflow, config, nodeName)
    : config !== undefined
      ? ipcRenderer.invoke("engine:configure-if", workflow, config)
      : ipcRenderer.invoke("engine:configure-if", workflow),
  configureFilePath: (workflow, config, nodeName) => nodeName !== undefined
    ? ipcRenderer.invoke("engine:configure-file-path", workflow, config, nodeName)
    : config !== undefined
      ? ipcRenderer.invoke("engine:configure-file-path", workflow, config)
      : ipcRenderer.invoke("engine:configure-file-path", workflow),
  configureCompute: (workflow, config, nodeName, context) => context !== undefined
    ? ipcRenderer.invoke("engine:configure-compute", workflow, config, nodeName, context)
    : nodeName !== undefined
    ? ipcRenderer.invoke("engine:configure-compute", workflow, config, nodeName)
    : config !== undefined
      ? ipcRenderer.invoke("engine:configure-compute", workflow, config)
      : ipcRenderer.invoke("engine:configure-compute", workflow),
  configureRole: (workflow, config, nodeName) => nodeName !== undefined
    ? ipcRenderer.invoke("engine:configure-role", workflow, config, nodeName)
    : config !== undefined
      ? ipcRenderer.invoke("engine:configure-role", workflow, config)
      : ipcRenderer.invoke("engine:configure-role", workflow),
  copyWorkflow: params => ipcRenderer.invoke("engine:copy-workflow", params),
  pasteWorkflow: params => ipcRenderer.invoke("engine:paste-workflow", params),
  configureAgent: (workflow, config) => ipcRenderer.invoke("engine:configure-agent", workflow, config),
  outputOptions: (workflow, nodeName) => ipcRenderer.invoke("engine:output-options", workflow, nodeName),
  configureTemplateRefs: (workflow, nodeName, fields) => ipcRenderer.invoke("engine:template-refs-config", workflow, nodeName, fields),
  insertionOptions: (workflow, kind, name) => ipcRenderer.invoke("engine:insertion-options", workflow, kind, name),
  abortRun: () => ipcRenderer.invoke("engine:abort"),
  runWorkflow: (runId, color, startAt) =>
    ipcRenderer.invoke("engine:run-workflow", { id: runId, color, startAt }),
  runStatus: (runId) => ipcRenderer.invoke("engine:run-status", runId),
  listRuns: () => ipcRenderer.invoke("engine:list-runs"),
  listKnowledgeBase: context => ipcRenderer.invoke("engine:list-kb", context),
  createKbFolder: (name) => ipcRenderer.invoke("kb:create-folder", name),
  createKbFile: (name, docType) =>
    ipcRenderer.invoke("kb:create-file", { name, docType }),
  deleteKbFolder: (name) => ipcRenderer.invoke("kb:delete-folder", name),
  renameKbFolder: (from, to) => ipcRenderer.invoke("kb:rename-folder", { from, to }),
  renameKbFile: (from, to) => ipcRenderer.invoke("kb:rename-file", { from, to }),
  deleteKbFile: (name) => ipcRenderer.invoke("kb:delete-file", name),
  readKbFile: (name) => ipcRenderer.invoke("kb:read-file", name),
  writeKbFile: (rel, content) =>
    ipcRenderer.invoke("kb:write-file", { path: rel, content }),
  moveKbFile: (from, toDir) => ipcRenderer.invoke("kb:move-file", { from, toDir }),
  moveKbFolder: (from, toDir) =>
    ipcRenderer.invoke("kb:move-folder", { from, toDir }),
  importKbFiles: () => ipcRenderer.invoke("kb:import-files"),
  openKbFile: (name) => ipcRenderer.invoke("kb:open-file", name),
  findSkillFiles: () => ipcRenderer.invoke("kb:find-skills"),
  showSkillFile: (filePath) => ipcRenderer.invoke("kb:show-skill-file", filePath),
  onKbChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("kb:changed", listener);
    return () => { ipcRenderer.removeListener("kb:changed", listener); };
  },
  listCodebase: (rel) => ipcRenderer.invoke("codebase:list", rel),
  listNotebookKernels: (path, config) => ipcRenderer.invoke("notebook:kernels", path, config),
  notebookSettings: (path, config) => ipcRenderer.invoke("notebook:settings", path, config),
  pickNotebookFile: kind => ipcRenderer.invoke("notebook:pick", kind),
  readNotebookImage: (path, source) => ipcRenderer.invoke("notebook:image", path, source),
  startNotebookKernel: options => ipcRenderer.invoke("notebook:start", options),
  notebookCommand: payload => ipcRenderer.invoke("notebook:command", payload),
  stopNotebookKernel: id => ipcRenderer.invoke("notebook:stop", id),
  onNotebookEvent: callback => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on("notebook:event", listener);
    return () => ipcRenderer.removeListener("notebook:event", listener);
  },
  createCodebaseFile: (dir, name) => ipcRenderer.invoke("codebase:create-file", { dir, name }),
  createCodebaseFolder: (dir, name) => ipcRenderer.invoke("codebase:create-folder", { dir, name }),
  renameCodebaseEntry: (from, to) => ipcRenderer.invoke("codebase:rename", { from, to }),
  moveCodebaseEntry: (from, toDir) => ipcRenderer.invoke("codebase:move", { from, toDir }),
  copyCodebaseEntry: (from, toDir) => ipcRenderer.invoke("codebase:copy", { from, toDir }),
  importCodebaseFiles: (paths, toDir) => ipcRenderer.invoke("codebase:import", { paths, toDir }),
  deleteCodebaseEntry: (rel, permanent) =>
    ipcRenderer.invoke("codebase:delete", { path: rel, permanent: permanent === true }),
  statCodebaseEntry: (rel) => ipcRenderer.invoke("codebase:stat", rel),
  readCodebaseFile: (rel) => ipcRenderer.invoke("codebase:read-file", rel),
  writeCodebaseFile: (rel, content, options) =>
    ipcRenderer.invoke("codebase:write-file", { ...options, path: rel, content }),
  revealCodebaseEntry: (rel) => ipcRenderer.invoke("codebase:reveal", rel),
  copyCodebasePath: (rel, relative) =>
    ipcRenderer.invoke("codebase:copy-path", { path: rel, relative: relative === true }),
  loadCodeEditorState: () => ipcRenderer.invoke("codebase:load-state"),
  saveCodeEditorState: (state) => ipcRenderer.invoke("codebase:save-state", state),
  setCodeDirty: (dirty) => ipcRenderer.send("codebase:dirty", dirty),
  onCodebaseChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("codebase:changed", listener);
    ipcRenderer.send("codebase:watch");
    return () => {
      ipcRenderer.removeListener("codebase:changed", listener);
      ipcRenderer.send("codebase:unwatch");
    };
  },
  listShells: () => ipcRenderer.invoke("engine:list-shells"),
  listTerminalShells: () => ipcRenderer.invoke("terminal:shells"),
  chatTerminal: (chatId, op, fields) => ipcRenderer.invoke("chat:terminal", chatId, op, fields),
  onChatTerminalChanged: callback => {
    const listener = (_event, event) => callback(event);
    ipcRenderer.on("chat:terminal-changed", listener);
    return () => { ipcRenderer.removeListener("chat:terminal-changed", listener); };
  },
  pythonSettings: (config) => ipcRenderer.invoke("code:python-settings", config),
  cSettings: (config) => ipcRenderer.invoke("code:c-settings", config),
  nodeSettings: (config) => ipcRenderer.invoke("code:node-settings", config),
  createTerminal: (options) => ipcRenderer.invoke("terminal:create", options),
  writeTerminal: (id, data) => ipcRenderer.send("terminal:write", { id, data }),
  resizeTerminal: (id, cols, rows) => ipcRenderer.send("terminal:resize", { id, cols, rows }),
  ackTerminal: (id, count) => ipcRenderer.send("terminal:ack", { id, count }),
  killTerminal: (id) => ipcRenderer.invoke("terminal:kill", id),
  loadTerminalSessions: () => ipcRenderer.invoke("terminal:load-sessions"),
  saveTerminalSessions: (state) => ipcRenderer.invoke("terminal:save-sessions", state),
  onTerminalData: (callback) => {
    const listener = (_event, chunk) => callback(chunk);
    ipcRenderer.on("terminal:data", listener);
    return () => { ipcRenderer.removeListener("terminal:data", listener); };
  },
  onTerminalExit: (callback) => {
    const listener = (_event, info) => callback(info);
    ipcRenderer.on("terminal:exit", listener);
    return () => { ipcRenderer.removeListener("terminal:exit", listener); };
  },
  gitQuery: (name, payload) => ipcRenderer.invoke("git:query", name, payload),
  gitAction: (name, payload) => ipcRenderer.invoke("git:action", name, payload),
  onGitChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("git:changed", listener);
    ipcRenderer.send("git:watch");
    return () => {
      ipcRenderer.removeListener("git:changed", listener);
      ipcRenderer.send("git:unwatch");
    };
  },
  stopRun: (runId) => ipcRenderer.invoke("engine:stop-run", runId),
  clearRuns: () => ipcRenderer.invoke("engine:clear-runs"),
  onEngineChunk: (callback) => {
    const listener = (_event, chunk) => callback(chunk);
    ipcRenderer.on("engine:chunk", listener);
    return () => { ipcRenderer.removeListener("engine:chunk", listener); };
  },
  listChats: () => ipcRenderer.invoke("chat:list"),
  rdpRequest: (chatId, fields) => ipcRenderer.invoke("chat:rdp", chatId, fields),
  listRdpConnections: () => ipcRenderer.invoke("chat:rdp-list"),
  setRdpFocus: (chatId, focused) => ipcRenderer.send("chat:rdp-focus", chatId, focused),
  onRdpActivity: callback => {
    const listener = (_event, activity) => callback(activity);
    ipcRenderer.on("chat:rdp-activity", listener);
    return () => { ipcRenderer.removeListener("chat:rdp-activity", listener); };
  },
  searchChatHistory: payload => ipcRenderer.invoke("chat:search-history", payload),
  cancelChatHistorySearch: () => ipcRenderer.send("chat:cancel-history-search"),
  onChatHistorySearchProgress: callback => {
    const listener = (_event, result) => callback(result);
    ipcRenderer.on("chat:history-search-progress", listener);
    return () => ipcRenderer.removeListener("chat:history-search-progress", listener);
  },
  loadChat: (id, options) => ipcRenderer.invoke("chat:load", id, options),
  readChatQuote: ref => ipcRenderer.invoke("chat:quote-preview", ref),
  saveChat: (chat) => ipcRenderer.invoke("chat:save", chat),
  setChatPinned: (id, pinned) => ipcRenderer.invoke("chat:set-pinned", id, pinned),
  setChatAvatar: (id, avatarEmoji) => ipcRenderer.invoke("chat:set-avatar", id, avatarEmoji),
  listChatFolders: () => ipcRenderer.invoke("chat-folders:list"),
  createChatFolder: (name, parentId) => ipcRenderer.invoke("chat-folders:create", { name, parentId }),
  renameChatFolder: (id, name) => ipcRenderer.invoke("chat-folders:rename", { id, name }),
  deleteChatFolder: (id) => ipcRenderer.invoke("chat-folders:delete", id),
  setChatFolderAvatar: (id, avatarEmoji) => ipcRenderer.invoke("chat-folders:set-avatar", id, avatarEmoji),
  setChatFolderPinned: (id, pinned) => ipcRenderer.invoke("chat-folders:set-pinned", id, pinned),
  setChatFolderExpanded: (id, expanded) => ipcRenderer.invoke("chat-folders:set-expanded", id, expanded),
  moveChatFolderItem: (kind, id, parentId) => ipcRenderer.invoke("chat-folders:move", { kind, id, parentId }),
  listChatMessages: (id) => ipcRenderer.invoke("chat:messages", id),
  claimChatMessage: (id, targetId, requestId) => ipcRenderer.invoke("chat:claim-message", id, targetId, requestId),
  settleChatMessage: (id, targetId, requestId, status, replyContent) => ipcRenderer.invoke("chat:settle-message", id, targetId, requestId, status, replyContent),
  saveChatComposerState: (id, state, seed) => ipcRenderer.invoke("chat:save-composer-state", id, state, seed),
  setChatUnread: (id, value) => ipcRenderer.invoke("chat:set-unread", id, value),
  saveChatReadingPosition: (id, position) => ipcRenderer.invoke("chat:save-reading-position", id, position),
  renameChat: (id, title, changes) => changes === undefined
    ? ipcRenderer.invoke("chat:rename", id, title)
    : ipcRenderer.invoke("chat:rename", id, title, changes),
  deleteChat: (id) => ipcRenderer.invoke("chat:delete", id),
  deleteCompletedSubagents: (id, agentIds, protectedIds) => ipcRenderer.invoke("chat:delete-completed-subagents", id, agentIds, protectedIds),
  archiveSubagent: (id, agentId) => ipcRenderer.invoke("chat:archive-subagent", id, agentId),
  searchSubagentArchive: (id, query, requestId) => ipcRenderer.invoke("chat:search-subagent-archive", id, query, requestId),
  cancelSubagentArchiveSearch: () => ipcRenderer.send("chat:cancel-subagent-archive-search"),
  onSubagentArchiveSearchProgress: callback => {
    const listener = (_event, result) => callback(result);
    ipcRenderer.on("chat:subagent-archive-search-progress", listener);
    return () => { ipcRenderer.removeListener("chat:subagent-archive-search-progress", listener); };
  },
  controlSubagent: payload => ipcRenderer.invoke("chat:subagent-control", payload),
  loadHistorySearchSource: (parentId, target) => ipcRenderer.invoke("chat:history-search-source", parentId, target),
  chooseChatFiles: options => ipcRenderer.invoke("chat:files", options),
  droppedChatFilePath: (file) => {
    try {
      if (file && webUtils?.getPathForFile) return webUtils.getPathForFile(file) || "";
    } catch { /* renderer File.path is unavailable under isolation */ }
    return typeof file?.path === "string" ? file.path : "";
  },
  importChatFiles: (paths, options) => ipcRenderer.invoke("chat:import-files", paths, options),
  storeChatPastedImage: (payload) => ipcRenderer.invoke("chat:paste-image", payload),
  previewChatImage: (source, options) => ipcRenderer.invoke("chat:preview-image", source, options),
  previewChatDocument: (source, options) => ipcRenderer.invoke("chat:preview-document", source, options),
  saveChatImage: (image) => ipcRenderer.invoke("chat:save-image", image),
  copyChatImage: (image) => ipcRenderer.invoke("chat:copy-image", image),
  showChatImage: (image) => ipcRenderer.invoke("chat:show-image", image),
  copyChatLatex: (source) => ipcRenderer.invoke("chat:copy-latex", source),
  pasteChatText: () => ipcRenderer.send("chat:paste-text"),
  copyOutputCode: (source) => ipcRenderer.invoke("output:copy-code", source),
  codeCapabilities: () => ipcRenderer.invoke("chat:code-capabilities"),
  runChatCode: (payload) => ipcRenderer.invoke("chat:code-run", payload),
  stopChatCode: (requestId) => ipcRenderer.invoke("chat:code-stop", requestId),
  onChatCodeChunk: (callback) => {
    const listener = (_event, chunk) => callback(chunk);
    ipcRenderer.on("chat:code-chunk", listener);
    return () => { ipcRenderer.removeListener("chat:code-chunk", listener); };
  },
  openOutputLink: (source) => ipcRenderer.invoke("output:open-link", source),
  openOutputFile: (source, options) => ipcRenderer.invoke("output:open-file", source, options),
  saveOutputFile: (source, options) => ipcRenderer.invoke("output:save-file", source, options),
  canPreviewOutputFiles: true,
  loadDocumentPreview: (source, options) => ipcRenderer.invoke("output:preview-file", source, options),
  cancelDocumentPreview: () => ipcRenderer.invoke("output:cancel-preview-file"),
  loadOutputPreview: (source, options) => ipcRenderer.invoke("output:preview", source, options),
  mountHtmlPreview: (id, document) => ipcRenderer.invoke('output:mount-html-preview', id, document),
  releaseHtmlPreview: id => ipcRenderer.send('output:release-html-preview', id),
  watchPreviewFile: (id, callback) => {
    if (!previewWatchListeners.size) ipcRenderer.on('preview:file-missing', dispatchPreviewMissing);
    if (!previewWatchListeners.has(id)) previewWatchListeners.set(id, new Set());
    const listeners = previewWatchListeners.get(id); listeners.add(callback);
    ipcRenderer.send('preview:watch', id);
    return () => {
      listeners.delete(callback);
      if (!listeners.size) { previewWatchListeners.delete(id); ipcRenderer.send('preview:unwatch', id); }
      if (!previewWatchListeners.size) ipcRenderer.removeListener('preview:file-missing', dispatchPreviewMissing);
    };
  },
  releasePreviewFile: id => { if (!previewWatchListeners.has(id)) ipcRenderer.send('preview:unwatch', id); },
  slashCommands: (provider, cwd, query, probe) => probe !== undefined
    ? ipcRenderer.invoke("engine:slash-commands", provider, cwd, query, probe)
    : query !== undefined
      ? ipcRenderer.invoke("engine:slash-commands", provider, cwd, query)
      : cwd !== undefined
        ? ipcRenderer.invoke("engine:slash-commands", provider, cwd)
        : ipcRenderer.invoke("engine:slash-commands", provider),
  transcribeAudio: (payload) => ipcRenderer.invoke("engine:transcribe", payload),
  chatAccess: (chatId) => ipcRenderer.invoke("chat-access:list", chatId),
  removeChatAccess: (chatId, entry) => ipcRenderer.invoke("chat-access:list", chatId, entry),
  requestMicrophoneAccess: () => ipcRenderer.invoke("media:request-microphone"),
  runChat: (payload) => ipcRenderer.invoke("chat:run", payload),
  followupChat: (payload) => ipcRenderer.invoke("chat:followup", payload),
  closeChatSession: (conversationId) => ipcRenderer.invoke("chat:close-session", conversationId),
  holdChatSession: (conversationId, held) => ipcRenderer.invoke("chat:hold-session", conversationId, held === true),
  clearCompletedChatTasks: (conversationId, taskIds) => ipcRenderer.invoke("chat:clear-completed-tasks", conversationId,
    Array.isArray(taskIds) ? taskIds.filter(id => typeof id === "string") : []),
  abortChat: (requestId) => ipcRenderer.invoke("chat:abort", requestId),
  respondChatInteraction: (payload) => ipcRenderer.invoke("chat:interaction-response", payload),
  onChatChunk: (callback) => {
    const listener = (_event, chunk) => callback(chunk);
    ipcRenderer.on("chat:chunk", listener);
    return () => { ipcRenderer.removeListener("chat:chunk", listener); };
  },
  notifyResponse: (payload) => ipcRenderer.invoke("chat:notify-response", payload),
  notifyInteraction: (payload) => ipcRenderer.invoke("chat:notify-interaction", payload),
  clearChatNotifications: (conversationId) => ipcRenderer.invoke("chat:clear-notifications", conversationId),
  onOpenChat: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("chat:open", listener);
    return () => { ipcRenderer.removeListener("chat:open", listener); };
  },
  onChatManaged: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("chat:managed", listener);
    return () => { ipcRenderer.removeListener("chat:managed", listener); };
  },
  ackChatManaged: (id, result) => ipcRenderer.send("chat:managed-ack", { id, result }),
  // The study window's laser trace asks a chat to explain what was traced.
  onStudyExplain: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("study:explain", listener);
    return () => { ipcRenderer.removeListener("study:explain", listener); };
  },
});
