// CPU-heavy JSON parsing/serialization belongs off Electron's main loop.
const { isMainThread, parentPort, Worker, workerData } = require("node:worker_threads");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chatFile, isChatArchiveId, projectRootFromChats } = require("../shared/project-layout");

if (isMainThread) {
  // idleMs: end the thread once it has had no work for that long; the next
  // request starts a new one.
  function createThread(options, { idleMs = 0 } = {}) {
    let worker;
    let sequence = 0;
    let idle = null;
    const pending = new Map();
    return function request(operation, payload) {
      clearTimeout(idle);
      if (!worker) {
        worker = new Worker(__filename, options);
        const current = worker;
        current.on("message", message => {
          if (message.engineRequest) {
            void require("./engine-service").relay(current, message);
            return;
          }
          const {id, value, error} = message;
          const job = pending.get(id);
          if (!job) return;
          pending.delete(id);
          if (!pending.size) {
            current.unref();
            if (idleMs) {
              idle = setTimeout(() => {
                if (worker !== current || pending.size) return;
                worker = null;
                void current.terminate();
              }, idleMs);
              idle.unref?.();
            }
          }
          if (error) job.reject(Object.assign(error.name === "SyntaxError" ? new SyntaxError(error.message) : new Error(error.message), { code: error.code }));
          else job.resolve(value);
        });
        const failed = error => {
          if (worker !== current) return;
          worker = null;
          for (const job of pending.values()) job.reject(error);
          pending.clear();
        };
        current.on("error", failed);
        current.on("exit", code => failed(new Error(`Chat storage worker exited (${code}).`)));
        current.unref();
      }
      worker.ref();
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, { resolve, reject });
        try { worker.postMessage({ id, operation, payload }); }
        catch (error) { pending.delete(id); if (!pending.size) worker.unref(); reject(error); }
      });
    };
  }
  const primary = createThread();
  // Opening a project parses every saved chat for the history and for the
  // identifier check. Those read-only scans run on a few extra threads in
  // parallel; the primary thread keeps writes, loads and prefetches. A file
  // always goes to the same scan thread, whose summary cache then serves both
  // scans of one version with a single parse. The scan threads end after a
  // minute without work: later listings reread only changed chats, which the
  // main process recognizes by their file version.
  const SCANS = new Set(["metadata", "identifier"]);
  const SCAN_IDLE_MS = 60 * 1000;
  const os = require("node:os");
  const cores = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  const scanThreads = Math.max(0, Math.min(4, cores - 1));
  const scanners = [];
  function scannerFor(filename) {
    let hash = 2166136261;
    for (let index = 0; index < filename.length; index++) hash = Math.imul(hash ^ filename.charCodeAt(index), 16777619);
    const slot = (hash >>> 0) % scanThreads;
    return scanners[slot] ||= createThread({ workerData: { scanner: true } }, { idleMs: SCAN_IDLE_MS });
  }
  function request(operation, payload) {
    if (scanThreads > 0 && !payload?.warmRead && SCANS.has(operation) && typeof payload?.filename === "string") {
      return scannerFor(payload.filename)(operation, payload);
    }
    return primary(operation, payload);
  }
  module.exports = { request, scanThreads };
} else {
  require("./engine-service").attachWorker(parentPort);
  const storageModule = require("./chat-storage");
  const records = require("./chat-records");
  const { normalizeComposerStateAsync } = require("./chat-composer-state");
  const { normalizeAvatarEmoji } = require("../shared/chat-avatar");
  const { summarize } = require("../shared/chat-state-summary");
  const chatTasks = require("../renderer/js/chat-tasks");
  const subagents = require("../renderer/js/chat-subagents");
  const scanner = workerData?.scanner === true;
  // A scan thread reads every chat once per version; retaining full
  // transcripts there would only duplicate the primary thread's cache.
  const { createChatReadCache, fileVersion } = require("./chat-storage-cache");
  const readCache = createChatReadCache(scanner ? { maxEntries: 0 } : {});
  const storage = storageModule.createChatStorage({ useWorker: false });
  // Small per-version descriptions: never transcript, draft or task text.
  const descriptions = new Map();
  const MAX_DESCRIPTIONS = 4096;

  async function describe(filename, data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return { identifier: null, metadata: null };
    const child = storageModule.normalizeSubagentOrigin(data.subagentOrigin, data.id);
    const identifier = { identifier: data.identifier };
    // Continuations belong to the parent's subagent archive, not the main
    // chat history or the cross-chat contact selector.
    if (child) return { identifier, metadata: null };
    const composerState = await normalizeComposerStateAsync(data.composerState);
    const selection = composerState?.draft || data;
    const metadata = {
      id: String(data.id || path.basename(filename, ".json")),
      title: typeof data.title === "string" && data.title ? data.title : storageModule.chatTitle(data),
      provider: typeof selection.provider === "string" ? selection.provider : "",
      model: typeof selection.model === "string" ? selection.model : "",
      effort: typeof selection.effort === "string" ? selection.effort : "",
      createdAt: data.createdAt || "", updatedAt: data.updatedAt || data.createdAt || "",
      lastReplyAt: storageModule.chatLastReplyAt(data), lastMessageAt: storageModule.chatLastMessageAt(data), pinned: data.pinned === true,
      ...(typeof data.unread === "boolean" ? { unread: data.unread } : {}),
      ...(data.identifier ? { identifier: data.identifier } : {}),
      ...(data.identifierColor ? { identifierColor: data.identifierColor } : {}),
      avatarEmoji: normalizeAvatarEmoji(data.avatarEmoji) || "",
      ...(storageModule.chatHasError(data) ? { error: true } : {}),
      state: summarize({ composerState, kb: data.kb, tasks: chatTasks.normalize(data.tasks),
        subagents: subagents.archiveForChat(data) }),
    };
    return { identifier, metadata };
  }

  async function description(filename) {
    // The identifier scan and the history scan of an unchanged file share
    // one parse: its identity is checked before the file is read again.
    const cached = descriptions.get(filename);
    if (cached) {
      let current;
      try { current = fileVersion(await fs.stat(filename)); }
      catch (error) { if (descriptions.get(filename) === cached) descriptions.delete(filename); throw error; }
      if (cached.version === current) {
        if (descriptions.get(filename) === cached) { descriptions.delete(filename); descriptions.set(filename, cached); }
        return cached;
      }
    }
    const { chat, version } = await readCache.readVersion(filename);
    const value = { version, ...await describe(filename, chat) };
    descriptions.delete(filename);
    if (version) {
      descriptions.set(filename, value);
      if (descriptions.size > MAX_DESCRIPTIONS) descriptions.delete(descriptions.keys().next().value);
    }
    return value;
  }

  const operations = {
    async saveRecord(params) {
      const result = await require("./engine-service").call("records.save", params);
      if (result.ok) readCache.invalidate(chatFile(params.directory, params.id));
      return result;
    },
    snapshotFields: params => require("./engine-service").call("records.snapshotFields", params),
    fingerprints: ({rows}) => require("./chat-message-index").fingerprints(rows),
    async historySearchSource({ folder, parentId, target }) {
      return require("./chat-history-search-source").loadHistorySearchSource(folder, parentId, target);
    },
    async read({ filename }) {
      let saved = await readCache.read(filename);
      if (saved?.rewindCleanupPending) {
        const result = await require("./engine-service").call("records.finishRewind", {
          directory: path.dirname(path.dirname(filename)), id: saved.id
        });
        if (!result.ok) throw new Error("Could not finish the pending rewind.");
        readCache.invalidate(filename);
        saved = await readCache.read(filename);
      }
      const chat = await require('./subagent-task-state').withNativeTasks(filename, saved, fs);
      return require("./chat-subagent-recovery").withRecoveredSubagents(filename, chat);
    },
    async metadata({ filename }) {
      return (await description(filename)).metadata;
    },
    async identifier({ filename }) {
      return (await description(filename)).identifier;
    },
    async window(payload) {
      const data = await operations.read(payload);
      if (!data || typeof data !== "object" || Array.isArray(data)) return data;
      const messages = Array.isArray(data.messages) ? data.messages : [];
      const anchor = data.readingPosition?.atBottom === false ? data.readingPosition.anchor?.index : null;
      const start = messages.length <= 48 ? 0 : Number.isSafeInteger(anchor) ? Math.max(0, Math.min(messages.length - 1, anchor) - 12) : Math.max(0, messages.length - 24);
      const end = messages.length <= 48 ? messages.length : Math.min(messages.length, start + 24);
      // Prefetch only the reading window; opening still requests an authoritative
      // full transcript before edit/send, so no save can drop unloaded messages.
      const chat = { ...data, messages: messages.slice(start, end) };
      delete chat.correspondence;
      return { chat, partial: start !== 0 || end !== messages.length, messageWindow: { start, total: messages.length },
        cacheBytes: Buffer.byteLength(JSON.stringify(chat), "utf8") };
    },
    async composer({folder, directory = folder, ...fields}) {
      const params = {directory, ...fields};
      const result = await require("./engine-service").call("records.compose", params);
      readCache.invalidate(chatFile(params.directory, params.id));
      return result;
    },
    async reading({ folder, id, position }) {
      const result = await storage.saveReadingPosition(folder, id, position);
      readCache.invalidate(chatFile(folder, id));
      return result;
    },
    async write({ filename, chat, expectedRevision, identifierPolicy }) {
      const folder = path.dirname(path.dirname(filename));
      if (projectRootFromChats(folder) && !isChatArchiveId(folder, path.basename(path.dirname(filename))))
        throw new Error("Could not save the chat.");
      if (expectedRevision === undefined && records.recordLocation(filename)) expectedRevision = await records.revision(filename);
      chat = await require('./subagent-task-state').withNativeTasks(filename, chat, fs);
      if (!projectRootFromChats(folder)) await fs.mkdir(path.dirname(filename), { recursive: true });
      const revision = await records.write(filename, chat, expectedRevision, fs, identifierPolicy);
      readCache.invalidate(filename);
      return revision;
    },
  };
  parentPort.on("message", async ({ id, operation, payload, engineReply }) => {
    if (engineReply) return;
    try {
      if (!Object.hasOwn(operations, operation)) throw new Error("Unknown chat storage operation.");
      parentPort.postMessage({ id, value: await operations[operation](payload) });
    } catch (error) { parentPort.postMessage({ id, error: { message: error.message, code: error.code, name: error.name } }); }
  });
}
