const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { createHash } = require("node:crypto");
const { createChatRunner } = require("./chat-run");
const service = require("./engine-service");
const { DEFAULT_TIMEOUT_MINUTES } = require("../shared/typing-hints-settings");

const unavailable = () => ({ ok: false, sessionEnded: true });
const signature = settings => JSON.stringify(settings?.typingHints || null);
const safeId = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(value);
// Only the changed flag and draft cross the transport for a prediction.
const contextSignature = (payload, defaults) => createHash("sha256").update(JSON.stringify(
  Object.entries(defaults).map(([key, fallback]) => payload[key] ?? fallback)
)).digest("hex");

// Hint runners never enter the ordinary chat pool, publish events, or save a
// conversation. Their lifetime belongs to the renderer that opened the pane.
function registerTypingHintsIpc({ ipcMain, projectPage, getProjectRoot, getSettings,
  listProviderModels, canStart = () => true, createRunner = () => createChatRunner(),
  setupTimeoutMs = 120000, hintTimeoutMs = 45000 }) {
  const sessions = new Map();
  const owners = new Map();
  const barriers = new Set();
  const matches = (entry, filter) => (filter.senderId == null || entry.sender.id === filter.senderId) &&
    (filter.conversationId == null || entry.conversationId === filter.conversationId);
  const trusted = event => {
    try { return event.senderFrame === event.sender.mainFrame &&
      path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(projectPage); }
    catch { return false; }
  };
  const valid = entry => !entry.stopped && !entry.sender.isDestroyed() && canStart() &&
    getProjectRoot() === entry.root && signature(getSettings()) === entry.signature &&
    getSettings()?.typingHints?.enabled === true &&
    getSettings()?.connectors?.[entry.config.provider] === "connected";

  async function stop(entry) {
    if (!entry) return { ok: true, stopped: false };
    entry.stopped = true;
    clearTimeout(entry.idleTimer);
    if (entry.stopping) return entry.stopping;
    entry.stopping = (async () => {
      const result = await entry.runner?.stopChat() || { ok: true, stopped: false };
      if (result.ok !== false && sessions.get(entry.id) === entry) sessions.delete(entry.id);
      return result;
    })().catch(error => ({ ok: false, detail: error.message })).finally(() => { entry.stopping = null; });
    return entry.stopping;
  }
  // Only a real composer edit refreshes this deadline. Model responses,
  // focus, scrolling and context updates never prolong an idle process.
  function armIdle(entry, activity = true) {
    clearTimeout(entry.idleTimer);
    if (activity) entry.lastTypedAt = Date.now();
    const remaining = entry.timeoutMs - (Date.now() - entry.lastTypedAt);
    if (remaining <= 0) {
      if (!entry.sender.isDestroyed()) entry.sender.send("typing-hints:update", { sessionId: entry.id, sessionEnded: true });
      void stop(entry);
      return;
    }
    entry.idleTimer = setTimeout(() => armIdle(entry, false), Math.min(remaining, 2147483647));
    entry.idleTimer.unref?.();
  }
  async function stopAll(filter = {}) {
    const barrier = { ...filter };
    barriers.add(barrier);
    try {
      const results = await Promise.all([...sessions.values()].filter(entry => matches(entry, filter)).map(stop));
      return results.find(result => result?.ok === false) || { ok: true, stopped: results.some(result => result.stopped) };
    } finally { barriers.delete(barrier); }
  }
  function watch(sender) {
    if (owners.has(sender.id)) return;
    const close = () => { void stopAll({ senderId: sender.id }); };
    const navigate = (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) close(); };
    sender.on("did-start-navigation", navigate);
    sender.on("render-process-gone", close);
    sender.once("destroyed", () => {
      close(); owners.delete(sender.id);
      sender.removeListener("did-start-navigation", navigate);
      sender.removeListener("render-process-gone", close);
    });
    owners.set(sender.id, true);
  }
  async function execute(entry, payload, timeoutMs) {
    let timer;
    try {
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => { void stop(entry); resolve(unavailable()); }, timeoutMs);
        timer.unref?.();
      });
      const result = await Promise.race([entry.runner.runChat(payload, event => {
        if (event.stream === "typing-hint" && payload.requireExistingSession && valid(entry) &&
          event.requestId === payload.requestId && typeof event.text === "string" && event.text.length <= 8192) {
          entry.sender.send("typing-hints:update", { sessionId: entry.id, draft: payload.draftText,
            predictionId: payload.predictionId, text: event.text });
        }
        if (event.stream === "interaction" && event.interaction?.status === "pending") {
          void entry.runner.respondChatInteraction({ requestId: event.requestId,
            interactionId: event.interaction.id, decision: "deny", answers: {} });
        }
      }), timeout]);
      if (!valid(entry) || !result?.ok || result.deliveryUncertain) {
        await stop(entry);
        return unavailable();
      }
      return result;
    } catch {
      await stop(entry);
      return unavailable();
    } finally { clearTimeout(timer); }
  }

  ipcMain.handle("typing-hints:start", async (event, payload) => {
    if (!trusted(event) || !getProjectRoot() || !canStart() ||
      [...barriers].some(filter => matches({ sender: event.sender, conversationId: payload?.conversationId }, filter)) ||
      !safeId(payload?.sessionId) || !safeId(payload?.conversationId) ||
      typeof payload.prompt !== "string" || !payload.prompt.trim()) return unavailable();
    const settings = getSettings();
    const config = settings?.typingHints;
    if (!config?.enabled || settings?.connectors?.[config.provider] !== "connected") return unavailable();
    if (sessions.has(payload.sessionId)) return unavailable();
    watch(event.sender);
    const entry = { id: payload.sessionId, sender: event.sender, root: getProjectRoot(),
      conversationId: payload.conversationId, signature: signature(settings), config: { ...config }, stopped: false, busy: true };
    entry.timeoutMs = (config.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60000;
    if (!Number.isFinite(entry.timeoutMs)) entry.timeoutMs = Number.MAX_VALUE;
    sessions.set(entry.id, entry);
    armIdle(entry);
    try {
      const previous = [...sessions.values()].filter(other => other !== entry && other.sender.id === entry.sender.id &&
        other.root === entry.root && other.conversationId === entry.conversationId);
      const results = await Promise.all(previous.map(stop));
      if (results.some(result => result.ok === false) || !valid(entry)) { await stop(entry); return unavailable(); }
      const catalog = await listProviderModels(config.provider, { silent: true });
      const prepared = await service.call("hints.prepare", {config, connectors: getSettings()?.connectors,
        catalog, root: entry.root, draft: payload.draft, historyVersion: payload.historyVersion});
      if (!prepared.ok || !valid(entry)) { await stop(entry); return unavailable(); }
      entry.runner = createRunner();
      entry.payload = {...payload, ...prepared.fields};
      for (const key of prepared.omit) delete entry.payload[key];
      entry.contextFields = prepared.contextFields;
      entry.contextDefaults = prepared.contextDefaults;
      const result = await execute(entry, entry.payload, setupTimeoutMs);
      entry.contextSignature = contextSignature(entry.payload, entry.contextDefaults);
      entry.predictions = entry.draftChars = 0;
      entry.busy = false;
      return result.ok ? { ok: true, sessionId: entry.id, reuseContext: true } : unavailable();
    } catch { await stop(entry); return unavailable(); }
  });

  ipcMain.handle("typing-hints:request", async (event, payload) => {
    if (!trusted(event)) return unavailable();
    const entry = sessions.get(payload?.sessionId);
    if (!entry || entry.sender !== event.sender) return unavailable();
    if (!valid(entry)) { await stop(entry); return unavailable(); }
    if (entry.busy) return { ok: false, busy: true };
    if (typeof payload.draft !== "string" || !payload.draft.trim()) return { ok: true, text: "" };
    entry.busy = true;
    try {
      const reuse = payload.reuseContext === true && !entry.contextFields.some(key => payload[key] !== undefined);
      const current = { ...entry.payload, draft: payload.draft, draftText: payload.draft };
      // Use the same current snapshot as an ordinary send, including subagent
      // results and compaction. Provider/settings/identity remain host-owned.
      for (const key of entry.contextFields) {
        if (payload[key] !== undefined) current[key] = payload[key];
      }
      const nextSignature = reuse ? entry.contextSignature : contextSignature(current, entry.contextDefaults);
      const plan = await service.call("hints.predict", {changed: nextSignature !== entry.contextSignature,
        count: entry.predictions, used: entry.draftChars, draft: payload.draft, predictionId: payload.predictionId});
      if (!valid(entry)) return unavailable();
      if (plan.rebuild) {
        // A fresh native context removes superseded conversation data and old
        // model guesses. Keep the renderer session stable across this refresh.
        const stopped = await entry.runner.stopChat();
        if (stopped?.ok === false || !valid(entry)) { await stop(entry); return unavailable(); }
        const setup = { ...current, requestId: plan.setupId };
        delete setup.requireExistingSession;
        delete setup.predictionId;
        const prepared = await execute(entry, setup, setupTimeoutMs);
        if (!prepared.ok) return unavailable();
        entry.contextSignature = nextSignature;
        entry.predictions = entry.draftChars = 0;
      }
      entry.payload = current;
      const request = { ...current, ...plan.fields };
      if (Number.isSafeInteger(payload.caret) && payload.caret >= 0 && payload.caret < payload.draft.length)
        request.typingCaret = payload.caret;
      if (reuse) {
        // The freshly set up process also owns a complete snapshot after a
        // periodic rebuild. Keep only the identity and the new draft on stdin.
        for (const key of entry.contextFields) {
          if (key !== "historyVersion" && key !== "messageDeletionVersion") delete request[key];
        }
        delete request.draft;
        request.typingReuseContext = true;
        request.prompt = request.followupPrompt = "[YAAM typing hints]";
      }
      entry.predictions = plan.count;
      entry.draftChars = plan.used;
      const result = await execute(entry, request, hintTimeoutMs);
      return result.ok ? { ok: true, text: typeof result.output === "string" ? result.output : "" } : unavailable();
    } catch {
      await stop(entry);
      return unavailable();
    } finally { entry.busy = false; }
  });
  ipcMain.handle("typing-hints:activity", async (event, payload) => {
    if (!trusted(event)) return unavailable();
    const entry = sessions.get(payload?.sessionId);
    if (!entry || entry.sender !== event.sender) return unavailable();
    if (!valid(entry)) { await stop(entry); return unavailable(); }
    armIdle(entry);
    return { ok: true };
  });
  ipcMain.handle("typing-hints:stop", async (event, payload) => {
    if (!trusted(event)) return unavailable();
    const entry = sessions.get(payload?.sessionId);
    return entry?.sender === event.sender ? stop(entry) : { ok: true, stopped: false };
  });
  const continuationSessions = root => [...sessions.values()]
    .filter(entry => entry.root === root && entry.conversationId?.startsWith("subchat-"))
    .map(entry => entry.conversationId);
  return { stopAll, continuationSessions };
}

module.exports = { registerTypingHintsIpc };
