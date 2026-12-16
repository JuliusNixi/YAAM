const fs = require("node:fs/promises");
const records = require("./chat-records");
const { AsyncLocalStorage } = require("node:async_hooks");
const path = require("node:path");
const { chatFile, chatOutputDir, chatTmpDir, chatMetadataDir, isChatArchiveId, projectRootFromChats } = require("../shared/project-layout");
const { randomUUID, createHash } = require("node:crypto");
const { normalizeComposerState, normalizeComposerStateAsync, snapshotComposer, composerAttachments } = require("./chat-composer-state");
const { normalizeIdentifier, allocateIdentifierAsync, conflictsWithAny, identifierFailure } = require("./chat-identifier");
const { normalizeIdentifierColor, randomIdentifierColor } = require("../shared/chat-identifier-colors");
const permissions = require("../shared/chat-permissions");
const subagents = require("../renderer/js/chat-subagents");
const messageIndex = require("./chat-message-index");
const subagentDeletion = require("./chat-subagent-delete");
const identifierAllocations = new Map();
const getBundledIdentifierWords = () => require("../shared/chat-wordlists").getBundledEnglishWords();
const getBundledIdentifierLists = () => require("../shared/chat-wordlists").getBundledIdentifierLists();
const systemNow = () => new Date().toISOString();

async function finishNativeCheckpoint(checkpoint, committed) {
  if (!checkpoint?.release) return null;
  try {
    const result = await checkpoint.release(committed);
    if (committed && result?.ok !== true) return result?.detail || result?.errorKey ||
      "The context was saved, but the native session did not confirm release. Messages may remain paused; stop the parent session before resuming.";
  } catch (error) { return error.message || "The native context transaction could not be finalized."; }
  return null;
}

const CHAT_ID = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_TITLE_LENGTH = 120;
const MAX_IDENTIFIER_RECORD_CACHE = 16384;
const invalidTitle = { ok: false, errorKey: "Enter a chat title.", errorField: "title" };
const invalidIdentifier = { ok: false, errorKey: "Use 1–50 letters (A–Z) or numbers for the chat identifier.", errorField: "identifier" };
const duplicateIdentifier = { ok: false, errorKey: "This chat identifier is already in use.", errorField: "identifier" };
const invalidIdentifierColor = { ok: false, errorKey: "Choose a valid identifier color.", errorField: "identifierColor" };

function normalizeSubagentOrigin(raw, id) {
  if (!raw || !CHAT_ID.test(raw.chatId || "") || typeof raw.id !== "string" || !raw.id || raw.id.length > 200) return null;
  const expected = `subchat-${createHash("sha256").update(JSON.stringify([raw.chatId, raw.id])).digest("hex").slice(0, 40)}`;
  if (expected !== id || raw.chatId === id) return null;
  const normalized = require("../renderer/js/chat-subagents").normalize(raw);
  if (!normalized) return null;
  const { input, output, answerText, continuationId, messages, context, ...metadata } = normalized;
  return { ...metadata, chatId: raw.chatId };
}

function chatTitle(chat, emptyTitle = "New chat") {
  const first = (Array.isArray(chat?.messages) ? chat.messages : []).find(item => item?.role === "user");
  const clean = value => String(value || "").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/g, " ").trim();
  const text = clean(first?.content);
  if (!text && (first?.attachments?.length || first?.kb?.length)) return normalizedTitle(emptyTitle) || "New chat";
  if (!text) return "Chat";
  return text.length > 60 ? `${text.slice(0, 57).replace(/[\uD800-\uDBFF]$/u, "")}…` : text;
}

function chatHasError(chat) {
  const messages = Array.isArray(chat?.messages) ? chat.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") return messages[i].status === "error";
  }
  return false;
}

function messageTimestamp(value) {
  if (typeof value !== "string" || !value || value.length > 64) return "";
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : "";
}

function chatLastMessageAt(chat) {
  const explicit = messageTimestamp(chat?.lastMessageAt);
  if (explicit) return explicit;
  // Older transcripts did not timestamp individual messages. Keep their last
  // known activity; an unsent draft is ordered by its original creation date.
  const hasMessages = Array.isArray(chat?.messages) && chat.messages.some(message =>
    message?.role === "user" || message?.role === "assistant");
  return (hasMessages ? messageTimestamp(chat?.updatedAt) : "") || messageTimestamp(chat?.createdAt);
}

function chatLastReplyAt(chat) {
  let latest = messageTimestamp(chat?.lastReplyAt);
  let legacy = false;
  for (const message of Array.isArray(chat?.messages) ? chat.messages : []) {
    if (message?.role !== "assistant" || message.status === "running" || message.status === "streaming" ||
        !(message.content || message.answerText || message.generatedFiles?.length)) continue;
    const date = messageTimestamp(message.sentAt || message.completedAt);
    if (!date) legacy = true;
    if (date > latest) latest = date;
  }
  return latest || (legacy ? chatLastMessageAt(chat) : messageTimestamp(chat?.createdAt));
}

function compareChatActivity(a, b) {
  return Number(b?.pinned === true) - Number(a?.pinned === true)
    || chatLastMessageAt(b).localeCompare(chatLastMessageAt(a))
    || String(a?.id || "").localeCompare(String(b?.id || ""));
}

function normalizedTitle(value) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value)) return null;
  const title = value.trim();
  return title && title.length <= MAX_TITLE_LENGTH ? title : null;
}

// updatedAt intentionally excludes draft, reading-position and rename writes.
// Filesystem identity also detects imported replacements and in-place edits.
function chatFileVersion(stat) {
  if (!stat?.isFile?.()) return null;
  const fields = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
  if (fields.some(value => typeof value !== "bigint" && !Number.isFinite(value))) return null;
  return fields.map(String).join(":");
}

function normalizeReadingPosition(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || value.version !== 1 || typeof value.atBottom !== "boolean"
      || !Number.isFinite(value.scrollTop) || value.scrollTop < 0 || value.scrollTop > Number.MAX_SAFE_INTEGER) return null;
  const position = { version: 1, scrollTop: value.scrollTop, atBottom: value.atBottom };
  if (value.anchor !== undefined) {
    const anchor = value.anchor;
    if (!anchor || typeof anchor !== "object" || Array.isArray(anchor)
        || !Number.isSafeInteger(anchor.index) || anchor.index < 0
        || typeof anchor.key !== "string" || anchor.key.length > 128
        || !Number.isFinite(anchor.offset) || Math.abs(anchor.offset) > Number.MAX_SAFE_INTEGER) return null;
    position.anchor = { index: anchor.index, key: anchor.key, offset: anchor.offset };
  }
  return position;
}

function dismissedSubagentIds(...values) {
  return [...new Set(values.flatMap(value => Array.isArray(value) ? value : [])
    .filter(id => typeof id === "string" && id.trim() && id.length <= 200).map(id => id.trim()))];
}

// Chat folders are scanned with a bounded number of reads in flight. Results
// keep the input order; the first failure rejects and starts no further work.
const SCAN_CONCURRENCY = 16;
async function mapConcurrent(items, limit, run) {
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  const lane = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try { results[index] = await run(items[index], index); }
      catch (error) { failed = true; throw error; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  return results;
}

const SNAPSHOT_FIELDS = ["createdAt", "updatedAt", "lastMessageAt", "lastReplyAt", "title", "titleEdited", "titleSummaryEntryId", "draftOnly", "pinned",
  "avatarEmoji", "unread", "provider", "model", "effort", "permissionMode", "kb", "subagentScope", "nativeContextRecovery",
  "messageDeletionVersion", "messageRewound", "rewindState", "subagentDeletionVersion", "deletedSubagents", "deletedSubagentContinuations", "identifier", "identifierColor", "readingPosition", "dismissedSubagents", "providerSession",
  "YAAMCompactions", "chatEvents", "correspondence", "tasks", "subagents", "contextInvalidated", "compaction"];
function snapshotMetadata(row) {
  if (!row) return null;
  const meta = Object.fromEntries(SNAPSHOT_FIELDS.filter(k => Object.hasOwn(row, k)).map(k => [k, row[k]]));
  if (row.composerState) meta.composerState = snapshotComposer(row.composerState);
  return meta;
}

function createChatStorage({ fileSystem = fs, now = systemNow,
  getIdentifierWords = getBundledIdentifierWords, getIdentifierLists = getBundledIdentifierLists, randomInt, useWorker = true,
  replaceNativeContext } = {}) {
  const worker = useWorker && fileSystem === fs && now === systemNow ? require("./chat-storage-worker") : null;
  const pending = new Map();
  const revisions = new AsyncLocalStorage();
  const allocating = new AsyncLocalStorage();
  const deleted = new Set();
  // Cache only identifier metadata, never large transcript/composer bodies.
  // Every lookup still stats the file: a directory timestamp alone misses
  // imported edits written in place, and updatedAt omits several mutations.
  const identifierRecordCache = new Map();

  // Queue before the first await so mutations retain their IPC arrival order.
  // The key includes the captured project folder, not the currently open project.
  function serialize(filename, operation) {
    const previous = pending.get(filename) || Promise.resolve();
    const result = previous.then(() => revisions.getStore() ? operation() : revisions.run(new Map(), operation));
    const settled = result.then(() => {}, () => {});
    pending.set(filename, settled);
    settled.then(() => { if (pending.get(filename) === settled) pending.delete(filename); });
    return result;
  }

  function serializeSnapshot(filename, operation) {
    return serialize(filename, async () => {
      for (let attempt = 0; ; attempt++) {
        try { return await operation(); }
        catch (error) {
          if (error.code !== "CHAT_REVISION_CONFLICT" || attempt >= 3) throw error;
          // Re-read and merge metadata committed by an independent chat service.
        }
      }
    });
  }

  async function serializeFiles(filenames, operation) {
    // Reserve each candidate's queue before taking the directory allocation
    // lock. Waiting here cannot block a save that already owns a file and is
    // itself waiting for allocation; that save completes before this barrier.
    let release;
    const released = new Promise(resolve => { release = resolve; });
    const held = [];
    const ready = filenames.map(filename => new Promise(resolve => {
      held.push(serialize(filename, async () => { resolve(); await released; }));
    }));
    try {
      await Promise.all(ready);
      return await (revisions.getStore() ? operation() : revisions.run(new Map(), operation));
    } finally {
      release();
      await Promise.all(held);
    }
  }

  async function read(filename) {
    try {
      const versions = revisions.getStore();
      if (versions && fileSystem === fs && records.recordLocation(filename)) versions.set(filename, await records.revision(filename));
      const data = worker ? await worker.request("read", { filename }) : JSON.parse(await fileSystem.readFile(filename, "utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid chat");
      return require('./subagent-task-state').withNativeTasks(filename, data, fileSystem);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  async function write(filename, chat) {
    chat = await require('./subagent-task-state').withNativeTasks(filename, chat, fileSystem);
    const versions = revisions.getStore();
    const expectedRevision = fileSystem === fs ? versions?.get(filename) ?? "" : undefined;
    const identifierPolicy = fileSystem === fs && allocating.getStore() && chat.identifier
      ? {identifier: chat.identifier, lists: await getIdentifierLists()} : undefined;
    const next = worker ? await worker.request("write", {filename, chat, expectedRevision, identifierPolicy})
      : await records.write(filename, chat, expectedRevision, fileSystem, identifierPolicy);
    if (versions && next) versions.set(filename, next);
    identifierRecordCache.delete(filename);
  }

  function location(folder, id, creating = false) {
    return typeof folder === "string" && folder && typeof id === "string" && CHAT_ID.test(id) && (!creating || isChatArchiveId(folder, id))
      ? path.resolve(chatFile(folder, id)) : null;
  }

  async function identifierRecords(folder) {
    let names;
    try { names = await fileSystem.readdir(folder, { withFileTypes: true }); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      names = [];
    }
    const directory = path.resolve(folder);
    const filenames = names.filter(entry => entry.isDirectory() && isChatArchiveId(folder, entry.name)).map(entry => entry.name)
      .sort().map(name => path.resolve(directory, name, `${name}.json`));
    const present = new Set(filenames);
    for (const filename of identifierRecordCache.keys()) {
      if (path.dirname(path.dirname(filename)) === directory && !present.has(filename)) identifierRecordCache.delete(filename);
    }
    const scanned = await mapConcurrent(filenames, SCAN_CONCURRENCY, async filename => {
      try {
        const version = chatFileVersion(await fileSystem.stat(filename));
        if (!version) { identifierRecordCache.delete(filename); return null; }
        const cached = identifierRecordCache.get(filename);
        if (cached?.version === version) {
          // Refresh the bounded LRU even when an invalid individual JSON was
          // previously skipped. Its next filesystem change retries parsing.
          identifierRecordCache.delete(filename);
          identifierRecordCache.set(filename, cached);
          return cached.record;
        }
        identifierRecordCache.delete(filename);
        let record = null;
        try {
          const chat = worker ? await worker.request("identifier", { filename }) : await read(filename);
          if (chat) record = { filename, identifier: normalizeIdentifier(chat.identifier) };
        } catch (error) {
          if (!(error instanceof SyntaxError) && error.message !== "Invalid chat" && error.code !== "EISDIR") throw error;
        }
        // Never associate old bytes with the new identity of a concurrent
        // atomic replacement. The next scan will inspect that version afresh.
        if (chatFileVersion(await fileSystem.stat(filename)) === version) {
          identifierRecordCache.set(filename, { version, record });
          if (identifierRecordCache.size > MAX_IDENTIFIER_RECORD_CACHE) identifierRecordCache.delete(identifierRecordCache.keys().next().value);
        }
        return record;
      } catch (error) {
        identifierRecordCache.delete(filename);
        if (error.code === "ENOENT") return null;
        // Match history listing: a malformed individual chat is left untouched.
        // Real filesystem failures still abort allocation safely.
        if (!(error instanceof SyntaxError) && error.message !== "Invalid chat" && error.code !== "EISDIR") throw error;
        return null;
      }
    });
    return scanned.filter(Boolean);
  }

  async function allocateAndCommit(folder, operation) {
    // Always enter from a per-file queue. No allocation lock is held while
    // waiting for a file queue, so saves/renames
    // cannot deadlock. The lock spans both directory observation and commit.
    const key = await fileSystem.realpath(folder);
    const previous = identifierAllocations.get(key) || Promise.resolve();
    const result = previous.then(() => allocating.run(true, async () => {
      for (let attempt = 0; ; attempt++) {
        try { return await operation(); }
        catch (error) {
          if (error.code !== "IDENTIFIER_CONFLICT" || attempt >= 3) throw error;
        }
      }
    }));
    const settled = result.then(() => {}, () => {});
    identifierAllocations.set(key, settled);
    settled.then(() => { if (identifierAllocations.get(key) === settled) identifierAllocations.delete(key); });
    return result;
  }

  const hasUserMessage = chat => Array.isArray(chat?.messages) && chat.messages.some(message => message?.role === "user");
  function clearChildTasks(folder, id, taskIds) {
    const filename = location(folder, id);
    const root = projectRootFromChats(folder);
    if (!root || !filename || !/^subchat-[a-f0-9]{40}$/.test(id)) return Promise.resolve({ ok: false });
    return serialize(filename, async () => {
      const result = await require("./subagent-task-state").clearNativeTasks(root, id, taskIds);
      if (!result.ok) return result;
      // Even a retry after a failed transcript write must materialize the
      // authoritative sidecar. The normal file queue preserves unrelated edits.
      const current = await read(filename);
      if (!current) return { ok: false, error: "Could not save the chat." };
      await write(filename, current);
      return result;
    }).catch(error => ({ ok: false, error: error.message }));
  }

  function save(folder, payload) {
    const failure = { ok: false, errorKey: "Could not save the chat." };
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return Promise.resolve(failure);
    const permissionMode = payload.permissionMode ?? "ask";
    if (!permissions.isValid(payload.provider, permissionMode)) return Promise.resolve({ ok: false, errorKey: "Unknown permission mode." });
    const id = String(payload.id || "").trim() || `chat-${randomUUID().replaceAll("-", "")}`;
    const filename = location(folder, id, true);
    if (!filename) return Promise.resolve(failure);
    return serializeSnapshot(filename, async () => {
      if (deleted.has(filename)) return { ok: true, id, deleted: true };
      if (fileSystem === fs && ((now === systemNow && !randomInt) || payload.messageEdit)) {
        const saveRecord = params => worker ? worker.request("saveRecord", params) : require("./engine-service").call("records.save", params);
        const params = {directory: folder, id, clientVocabulary: true, nativeHost: !payload.messageEdit || Boolean(replaceNativeContext),
          payload: {...snapshotMetadata(payload), preDispatchEntry: payload.preDispatchEntry, ...(payload.messageEdit ? {messageEdit: payload.messageEdit} : {}), subagentOrigin: normalizeSubagentOrigin(payload.subagentOrigin, id), messages: Array.isArray(payload.messages) ? payload.messages : []}};
        let result = await saveRecord(params);
        if (result.needsVocabulary) {
          params.words = await getIdentifierWords();
          params.lists = await getIdentifierLists();
          result = await saveRecord(params);
        }
        let native;
        if (["compaction", "messageDeletion"].includes(result.hostOperation)) {
          native = replaceNativeContext ? await replaceNativeContext(folder, result.chat, result.hostOperation, result.context) : {ok:true};
          if (!native?.ok) return {...failure, detail: native?.detail || native?.errorKey || "Native context replacement failed.",
            ...(native?.contextChanged ? {contextChanged:true} : {})};
          if (result.hostOperation === "messageDeletion" && (!native.contextToken || typeof native.release !== "function" ||
              !(native.contextReplaced || native.nativePending))) return failure;
          params.expectedRevision = result.revision;
          params.acknowledged = result.acknowledgement;
          try { result = await saveRecord(params); }
          catch (error) { result = {...failure, detail:error.message}; }
          const committed = result.ok && !result.archived && !result.deleted;
          const releaseError = await finishNativeCheckpoint(native, committed);
          if (releaseError) return {...failure, saved:committed, id, title:result.title, detail:releaseError};
          if (!committed && (native.contextToken || native.nativePending)) return {...failure, detail: native.nativePending
            ? `${result.detail || result.errorKey || failure.errorKey} The offline checkpoint remains blocked; retry this save before resuming the parent. No native context has been changed.`
            : `${result.detail || result.errorKey || failure.errorKey} The native context has changed and remains paused; retry the save or stop the parent session.`};
        }
        if (result.ok && !result.deleted && !result.archived) identifierRecordCache.delete(filename);
        const {revision, ...receipt} = result;
        return native?.nativePending ? {...receipt, nativePending:true} : receipt;
      }
      await fileSystem.mkdir(path.dirname(filename), { recursive: true });
      await fileSystem.mkdir(chatOutputDir(folder, id), { recursive: true });
      await fileSystem.mkdir(chatTmpDir(folder, id), { recursive: true });
      const current = await read(filename);
      if (current?.nativeContextRecovery && payload.nativeContextRecovery?.token !== current.nativeContextRecovery.token) {
        // A renderer snapshot queued before recovery must not restore the old
        // summary after the host has committed the replacement checkpoint.
        payload = { ...payload, compaction: current.compaction, nativeContextRecovery: current.nativeContextRecovery };
      }
      const subagentOrigin = normalizeSubagentOrigin(payload.subagentOrigin, id) || normalizeSubagentOrigin(current?.subagentOrigin, id);
      if (subagentOrigin) {
        const parent = await read(location(folder, subagentOrigin.chatId));
        if (subagents.deleted(subagentOrigin, parent?.deletedSubagents)) return { ok: true, id, deleted: true };
        if (current && (current.subagentArchived === true || subagents.archiveForChat(parent)
          .some(item => item.hidden && subagents.same(item, subagentOrigin)))) {
          return { ok: true, id, archived: true };
        }
      }
      const timestamp = now();
      const incoming = (Array.isArray(payload.messages) ? payload.messages : []).map(message =>
        message && typeof message === "object" ? {...message} : message);
      const merged = await messageIndex.reconcile(current, incoming, payload.contextInvalidated, worker);
      const {messages, ...history} = merged;
      const hasUser = hasUserMessage({ messages });
      const identifier = normalizeIdentifier(current?.identifier);
      const references = payload.compaction?.references === undefined && current?.compaction
        && payload.compaction?.summary === current.compaction.summary
        && payload.compaction?.through === current.compaction.through ? current.compaction.references : payload.compaction?.references;
      let nativeCursor, cursorSource;
      if (subagentOrigin && payload.compaction && typeof payload.compaction.summary === "string"
        && Number.isSafeInteger(payload.compaction.through) && payload.compaction.through > 0
        && payload.compaction.through <= messages.length) {
        const sameCheckpoint = current?.compaction?.summary === payload.compaction.summary
          && current?.compaction?.through === payload.compaction.through;
        // Only the host can attest which native data was present when the
        // checkpoint was saved. Later renderer snapshots cannot advance it.
        if (sameCheckpoint) nativeCursor = current.compaction.nativeCursor;
        else cursorSource = { directory: folder, covered: messages.slice(0, payload.compaction.through) };
      }
      let removedTitleSource = false;
      if (history.historyChanged) {
        const first = current.messages.findIndex(row => row?.role === "user");
        if (history.removed.includes(first)) removedTitleSource = current.titleSummaryEntryId
          ? current.titleSummaryEntryId === current.messages[first].queueEntryId : !current.titleEdited && current.title === chatTitle(current);
      }
      const facts = {
        history, hasUser, previousReplyAt: messageTimestamp(current?.lastReplyAt) || chatLastReplyAt(current), removedTitleSource, fallbackTitle: (!normalizedTitle(current?.title) || removedTitleSource || (current.draftOnly && !current.titleEdited && hasUser))
          ? chatTitle({messages}, current?.draftOnly && !current.composerState?.draft?.text?.trim() ? current.title : undefined) : current.title, messageCount: messages.length, incomingCount: incoming.length,
        previousHasMessages: current?.messages?.some(m => m?.role === "user" || m?.role === "assistant") === true,
        consumed: [...new Set(messages.map(m => m?.queueEntryId).filter(v => typeof v === "string" && v))],
      };
      const params = {id, current: snapshotMetadata(current), payload: snapshotMetadata(payload), facts,
        now: timestamp, origin: subagentOrigin, references, nativeCursor, cursorSource};
      const chat = worker ? await worker.request("snapshotFields", params)
        : await require("./engine-service").call("records.snapshotFields", params);
      chat.messages = messages;
      if (chat.deletedSubagents?.length) subagents.purge(chat, chat.deletedSubagents);
      let nativeCheckpoint;
      const newCheckpoint = chat.compaction && (chat.compaction.summary !== current?.compaction?.summary ||
          chat.compaction.through !== current?.compaction?.through);
      if (newCheckpoint && replaceNativeContext) {
        const applied = await replaceNativeContext(folder, chat, "compaction");
        if (!applied?.ok) return { ...failure, detail: applied?.detail || applied?.errorKey || "Native context replacement failed.",
          ...(applied?.contextChanged ? { contextChanged: true } : {}) };
        nativeCheckpoint = applied;
      }
      try {
        if (history.historyChanged) await subagentDeletion.invalidateProviderSnapshots(fileSystem, folder, id, chat.messageDeletionVersion);
        if (newCheckpoint) {
          delete chat.providerSession;
          chat.contextInvalidated = true;
          await subagentDeletion.invalidateProviderSnapshots(fileSystem, folder, id, randomUUID());
        }
        if (!identifier && !subagentOrigin) {
          await allocateAndCommit(folder, async () => {
            const records = await identifierRecords(folder);
            chat.identifier = await allocateIdentifierAsync(await getIdentifierWords(), records.map(record => record.identifier), randomInt, await getIdentifierLists());
            chat.identifierColor ||= randomIdentifierColor(randomInt);
            await write(filename, chat);
          });
        } else {
          await write(filename, chat);
        }
      } catch (error) {
        await finishNativeCheckpoint(nativeCheckpoint, false);
        if (error.code === "CHAT_REVISION_CONFLICT" && !newCheckpoint && !history.historyChanged) throw error;
        if (error.code === "CHAT_DELETED") return {ok: true, id, deleted: true};
        const capacity = identifierFailure(error, null);
        if (capacity) return capacity;
        return { ...failure, detail: nativeCheckpoint?.nativePending
          ? `${error.message}. The offline checkpoint remains blocked; retry this save before resuming the parent. No native context has been changed.` : nativeCheckpoint?.contextToken
          ? `${error.message}. The native context has changed and remains paused; retry the save or stop the parent session.` : error.message };
      }
      const releaseError = await finishNativeCheckpoint(nativeCheckpoint, true);
      if (releaseError) return { ...failure, saved: true, id, title: chat.title, detail: releaseError };
      return { ok: true, id, title: chat.title, ...(chat.identifier ? { identifier: chat.identifier } : {}),
        ...(current?.titleSummaryEntryId && !chat.titleEdited ? {titleEdited: false} : {}),
        ...(history.historyChanged && payload.messageDeletionVersion === (current?.messageDeletionVersion || "")
          ? {messageDeletionVersion: chat.messageDeletionVersion} : {}),
        ...(nativeCheckpoint?.nativePending ? { nativePending: true } : {}),
        ...(chat.identifierColor ? { identifierColor: chat.identifierColor } : {}) };
    }).catch(error => payload.messageEdit?.rewind ? { ...failure, detail: error.message } : failure);
  }

  // Injected filesystems cannot use the engine's locked filesystem checks.
  async function canRemoveDraft(folder, filename, id) {
    const layout = require("../shared/project-layout");
    const allowed = new Set([path.basename(filename), ".DS_Store", layout.CHAT_OUTPUT_DIR_NAME,
      layout.CHAT_TMP_DIR_NAME, layout.CHAT_MEDIA_DIR_NAME]);
    if (!(await fileSystem.readdir(path.dirname(filename))).every(name => allowed.has(name))) return false;
    try {
      const index = path.join(chatMetadataDir(folder), require("../shared/chat-folders").FILE_NAME);
      const { placements } = JSON.parse(await fileSystem.readFile(index, "utf8"));
      return placements && typeof placements === "object" && !Array.isArray(placements) && !Object.hasOwn(placements, id);
    } catch (error) { return error.code === "ENOENT"; }
  }

  function saveComposerState(folder, id, value, seed) {
    const failure = {ok: false, errorKey: "Could not save the chat."};
    const state = snapshotComposer(value), filename = location(folder, id, true);
    if (!state || !filename) return Promise.resolve(failure);
    const safeSeed = seed ? {
      ...(typeof seed.createdAt === "string" ? { createdAt: seed.createdAt } : {}),
      ...(seed.discardIfEmpty === true ? { discardIfEmpty: true } : {}),
      ...(typeof seed.messageDeletionVersion === "string" ? { messageDeletionVersion: seed.messageDeletionVersion } : {}),
    } : null;
    return serializeSnapshot(filename, async () => {
      if (deleted.has(filename)) return {ok: true, id, deleted: true};
      if (fileSystem === fs && (safeSeed?.discardIfEmpty || (now === systemNow && !randomInt))) {
        const params = {directory: folder, id, state, seed: safeSeed, clientVocabulary: true};
        const compose = () => worker ? worker.request("composer", params)
          : require("./engine-service").call("records.compose", params);
        let result = await compose();
        if (result.needsVocabulary) {
          params.words = await getIdentifierWords();
          params.lists = await getIdentifierLists();
          result = await compose();
        }
        if (result.ok && !result.missing) identifierRecordCache.delete(filename);
        return result;
      }
      const current = await read(filename);
      const origin = normalizeSubagentOrigin(current?.subagentOrigin, id);
      if (origin) {
        const parent = await read(location(folder, origin.chatId));
        if (current.subagentArchived || subagents.archiveForChat(parent)
          .some(item => item.hidden && subagents.same(item, origin))) return {ok: true, id, archived: true};
      }
      const metadata = current && Object.fromEntries(["id", "title", "titleEdited", "draftOnly", "subagentOrigin", "subagentArchived",
        "provider", "model", "effort", "permissionMode", "messageRewound", "messageDeletionVersion", "rewindCleanupPending"].filter(key => Object.hasOwn(current, key)).map(key => [key, current[key]]));
      // Only a possible discard needs to check the rest of the draft record.
      const checkDraft = safeSeed?.discardIfEmpty && current?.draftOnly === true && !current.messages?.length
        && await canRemoveDraft(folder, filename, id);
      const params = {id, state, current: checkDraft ? current : metadata, seed: safeSeed};
      let update = await require("./engine-service").call("records.composeFields", params);
      if (update.result?.created && now !== systemNow) {
        update = await require("./engine-service").call("records.composeFields", {...params, now: now()});
      }
      if (!update.ok) return update;
      if (update.result.discarded) {
        await fileSystem.unlink(filename);
        identifierRecordCache.delete(filename);
        await fileSystem.rmdir?.(path.dirname(filename)).catch(() => {});
        return update.result;
      }
      if (Object.entries(update.patch).some(([key, val]) => JSON.stringify(current?.[key]) !== JSON.stringify(val))) {
        if (!current) await fileSystem.mkdir(path.dirname(filename), {recursive: true});
        const chat = {...current, ...update.patch};
        if (chat.draftOnly && !chat.identifier && !origin) {
          await allocateAndCommit(folder, async () => {
            const used = (await identifierRecords(folder)).map(row => row.identifier);
            chat.identifier = await allocateIdentifierAsync(await getIdentifierWords(), used, randomInt, await getIdentifierLists());
            chat.identifierColor = randomIdentifierColor(randomInt);
            await write(filename, chat);
          });
        } else await write(filename, chat);
      }
      return update.result;
    }).catch(error => identifierFailure(error, failure));
  }

  function changeRecord(folder, id, action, value, errorKey) {
    const filename = location(folder, id);
    const failure = {ok: false, errorKey};
    if (!filename) return Promise.resolve(failure);
    try { value = structuredClone(value); } catch { return Promise.resolve(failure); }
    return serialize(filename, async () => {
      if (deleted.has(filename) && action !== "reading") return failure;
      if (fileSystem === fs) {
        const result = await records.change(folder, id, action, value);
        if (result.ok) identifierRecordCache.delete(filename);
        return result;
      }
      // Embedded callers may provide a storage adapter. Python still supplies
      // the validation, result and field patch for the same command.
      const chat = await read(filename);
      const metadata = chat && {title: chat.title, avatarEmoji: chat.avatarEmoji, provider: chat.provider,
        model: chat.model, permissionMode: chat.permissionMode, subagentOrigin: chat.subagentOrigin,
        composerState: chat.composerState};
      const update = await records.fields(id, action, value, metadata);
      if (!update.ok) return update;
      if (!chat) return action === "reading" ? {ok: true, id, missing: true} :
        action === "selection" ? {ok: false, errorKey: "Could not find that chat."} : failure;
      const changed = Object.entries(update.patch).some(([key, val]) => JSON.stringify(chat[key]) !== JSON.stringify(val))
        || update.remove.some(key => Object.hasOwn(chat, key));
      if (changed) {
        const updated = {...chat, ...update.patch};
        for (const key of update.remove) delete updated[key];
        await write(filename, updated);
      }
      return update.result;
    }).catch(() => failure);
  }

  const saveReadingPosition = (folder, id, value) => changeRecord(folder, id, "reading", value, "Could not save the chat.");
  const setUnread = (folder, id, value) => changeRecord(folder, id, "unread", value, "Could not save the chat.");
  const setPinned = (folder, id, value) => changeRecord(folder, id, "pin", value, "Could not save the chat.");

  function pendingChatWrite(folder, id) {
    return pending.get(location(folder, id));
  }

  async function drain() {
    // Mutations appended while a previous write settles also belong to the
    // shutdown flush, so one snapshot of the pending map is not sufficient.
    while (pending.size) await Promise.all(pending.values());
  }

  const setAvatar = (folder, id, value) => changeRecord(folder, id, "avatar", value, "Could not save the chat avatar.");

  function rename(folder, id, value, changes) {
    const failure = { ok: false, errorKey: "Could not rename the chat." };
    if (fileSystem === fs && !randomInt) {
      const filename = location(folder, id);
      if (!filename) return Promise.resolve(failure);
      return serialize(filename, async () => require("./engine-service").call("records.rename", {
        directory: folder, id, title: value, changes, explicit: changes === undefined,
        lists: changes && Object.hasOwn(changes, "identifier") ? await getIdentifierLists() : undefined,
      })).catch(() => failure);
    }
    const title = normalizedTitle(value);
    if (title === null) return Promise.resolve({ ...invalidTitle });
    if (changes !== undefined && (!changes || typeof changes !== "object" || Array.isArray(changes))) return Promise.resolve(failure);
    const changesIdentifier = Boolean(changes && Object.hasOwn(changes, "identifier"));
    const changesColor = Boolean(changes && Object.hasOwn(changes, "identifierColor"));
    const identifier = changesIdentifier ? normalizeIdentifier({ custom: changes.identifier }) : null;
    const identifierColor = changesColor ? normalizeIdentifierColor(changes.identifierColor) : null;
    if (changesIdentifier && !identifier) return Promise.resolve({ ...invalidIdentifier });
    if (changesColor && !identifierColor) return Promise.resolve({ ...invalidIdentifierColor });
    const filename = location(folder, id);
    if (!filename) return Promise.resolve(failure);
    return serialize(filename, async () => {
      const chat = await read(filename);
      if (!chat) return failure;
      const commit = async () => {
        if (changesIdentifier) {
          const records = await identifierRecords(folder);
          const lists = await getIdentifierLists();
          if (await conflictsWithAny(identifier, records.filter(record => record.filename !== filename).map(record => record.identifier), lists)) {
            return { ...duplicateIdentifier };
          }
        }
        // Validate title, identifier and color before the single atomic write.
        // Unknown metadata, transcript, dates and provider state are preserved.
        // An identifier/color edit must not freeze a draft's automatic title.
        // Keep the legacy title-only call's explicit rename semantics intact.
        const updated = { ...chat, title,
          ...(changes === undefined || title !== chat.title ? { titleEdited: true } : {}),
          ...(changesIdentifier ? { identifier } : {}), ...(changesColor ? { identifierColor } : {}) };
        if (changes === undefined || title !== chat.title) delete updated.titleSummaryEntryId;
        if (changesIdentifier && !normalizeIdentifierColor(updated.identifierColor)) {
          updated.identifierColor = randomIdentifierColor(randomInt);
        }
        await write(filename, updated);
        return { ok: true, id, title, ...(changes !== undefined ? { titleEdited: updated.titleEdited === true } : {}),
          ...(normalizeIdentifier(updated.identifier) ? { identifier: normalizeIdentifier(updated.identifier) } : {}),
          ...(normalizeIdentifierColor(updated.identifierColor) ? { identifierColor: normalizeIdentifierColor(updated.identifierColor) } : {}) };
      };
      return changesIdentifier ? allocateAndCommit(folder, commit) : commit();
    }).catch(() => failure);
  }

  async function discardChatTree(folder, id, filename) {
    const directory = path.dirname(filename);
    const stat = await fileSystem.lstat(directory).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (stat && !stat.isSymbolicLink() && stat.isDirectory() && path.basename(directory) === id
      && path.resolve(path.dirname(directory)) === path.resolve(folder)) {
      await fileSystem.rm(directory, { recursive: true, force: true });
    } else {
      try { await fileSystem.unlink(filename); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }

  function remove(folder, id) {
    const failure = { ok: false, errorKey: "Could not delete the chat." };
    const filename = location(folder, id);
    if (!filename) return Promise.resolve(failure);
    return serialize(filename, async () => {
      if (fileSystem === fs) {
        const result = await require("./engine-service").call("records.remove", {directory: folder, id});
        if (!result.ok) return failure;
        for (const removed of result.removedIds) {
          const target = location(folder, removed);
          identifierRecordCache.delete(target);
          deleted.add(target);
        }
        return {ok: true};
      }
      // Child continuations are private parts of this chat's archive. Remove
      // their saved conversations too, including children parked on disk.
      for (const name of await fileSystem.readdir(folder).catch(error => { if (error.code === "ENOENT") return []; throw error; })) {
        if (!/^subchat-[a-f0-9]{40}$/.test(name)) continue;
        const child = await read(location(folder, name)).catch(() => null);
        if (normalizeSubagentOrigin(child?.subagentOrigin, name)?.chatId !== id) continue;
        const result = await remove(folder, name);
        if (!result.ok) return failure;
      }
      await discardChatTree(folder, id, filename);
      identifierRecordCache.delete(filename);
      deleted.add(filename);
      return { ok: true };
    }).catch(() => failure);
  }

  function deleteCompletedSubagents(folder, id, requestedIds, { isBusy = () => false, beforeDelete = async () => {} } = {}) {
    const failure = { ok: false, errorKey: "Could not delete completed subagents." };
    const filename = location(folder, id);
    if (!filename || !Array.isArray(requestedIds)) return Promise.resolve(failure);
    if (fileSystem === fs) return serialize(filename, async () => {
      const engine = require("./engine-service");
      const params = {directory: folder, id, requestedIds};
      let plan = await engine.call("records.removeChildren", {...params, preview: true});
      if (!plan.ok) return plan;
      const busy = plan.continuationIds.filter(isBusy);
      if (busy.length) plan = await engine.call("records.removeChildren", {...params, busy, preview: true});
      if (!plan.ok || !plan.deletedIds.length) {
        if (plan.ok) return {ok: true, deletedIds: [], continuationIds: []};
        return plan;
      }
      return serializeFiles(plan.continuationIds.map(child => location(folder, child)), async () => {
        if (plan.continuationIds.some(isBusy)) return {ok: false, errorKey: "A subagent conversation is still running."};
        await beforeDelete(plan.continuationIds);
        const result = await engine.call("records.removeChildren", {...params, busy, expected: plan.revision});
        if (result.ok) for (const child of result.continuationIds) {
          const childFile = location(folder, child);
          deleted.add(childFile);
          identifierRecordCache.delete(childFile);
        }
        return result;
      });
    }).catch(error => ({...failure, detail: error.message}));
    return serialize(filename, async () => {
      const parent = await read(filename);
      if (!parent || deleted.has(filename)) return failure;
      const metadata = chatMetadataDir(folder);
      const metaStat = await fileSystem.lstat(metadata).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (metaStat && !metaStat.isDirectory()) return failure;
      const journalFile = path.join(metadata, `.subagent-delete-${id}.json`);
      const journalStat = await fileSystem.lstat(journalFile).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (journalStat && (journalStat.isSymbolicLink() || !journalStat.isFile())) return failure;
      const journal = await read(journalFile);
      if (journal && (journal.parentId !== id || !Array.isArray(journal.children) || !Array.isArray(journal.deletedIds)
        || typeof journal.deletionVersion !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(journal.deletionVersion)
        || journal.deletedIds.some(key => typeof key !== "string" || !key || key.length > 200)
        || journal.children.some(child => !CHAT_ID.test(child.parentId || "") || typeof child.agentId !== "string" ||
          child.id !== subagentDeletion.continuationId(child.parentId, child.agentId)))) return failure;
      if (journal) {
        const origins = new Map(journal.children.map(child => [child.id, child]));
        for (const child of journal.children) {
          const seen = new Set(); let ancestor = child;
          while (ancestor.parentId !== id) {
            if (seen.has(ancestor.id)) return failure;
            seen.add(ancestor.id); ancestor = origins.get(ancestor.parentId);
            if (!ancestor) return failure;
          }
          if (!journal.deletedIds.includes(ancestor.agentId)) return failure;
        }
      }
      const requested = new Set(requestedIds.filter(value => typeof value === "string"));
      const candidates = subagents.archiveForChat(parent).filter(item => subagents.archivedCompleted(item)
        && subagentDeletion.stableIds(item).some(key => requested.has(key)));
      const removedIds = [...(journal?.deletedIds || [])], childIds = [], childFiles = [], directories = [];
      const childOrigins = [...(journal?.children || [])];
      const snapshots = new Map();
      const currentArchive = subagents.archiveForChat(parent);
      if (currentArchive.some(item => subagents.deleted(item, removedIds) && !subagents.archivedCompleted(item))) return failure;
      async function descendants(owner, item, seen = new Set()) {
        const children = [];
        for (const childId of subagentDeletion.continuationIds(owner.id, item)) {
          if (seen.has(childId)) continue;
          seen.add(childId);
          const childFile = location(folder, childId);
          // A JSON symlink is not an owned continuation.
          const stat = await fileSystem.lstat(childFile).catch(error => { if (error.code === "ENOENT") return null; throw error; });
          if (!stat) {
            const agentId = [...subagents.idsOf(item)].find(key => subagentDeletion.continuationId(owner.id, key) === childId);
            const sharedAlias = subagents.archiveForChat(owner).some(other => !subagents.same(other, item) && subagents.idsOf(other).has(agentId));
            if (!sharedAlias) {
              if (isBusy(childId)) return null;
              children.push({ id: childId, filename: childFile, parentId: owner.id, agentId, snapshot: null });
            }
            continue;
          }
          if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Unsafe subagent conversation file.");
          const child = await read(childFile);
          const origin = normalizeSubagentOrigin(child?.subagentOrigin, childId);
          if (origin?.chatId !== owner.id || !subagents.same(origin, item, true)) continue;
          if (isBusy(childId)) return null;
          const nested = subagents.archiveForChat(child);
          // An unresolved descendant retains its archive and continuation.
          if (nested.some(agent => agent.status !== "completed")) return null;
          children.push({ id: childId, filename: childFile, parentId: origin.chatId, agentId: origin.id, snapshot: JSON.stringify(child) });
          for (const agent of nested) {
            const below = await descendants(child, agent, seen);
            if (!below) return null;
            children.push(...below);
          }
        }
        return children;
      }
      for (const item of candidates) {
        const children = await descendants(parent, item);
        if (!children) continue;
        const ids = children.map(child => child.id);
        directories.push(...await subagentDeletion.ownedDirectories(fileSystem, folder, ids));
        removedIds.push(...subagents.idsOf(item));
        childIds.push(...ids); childFiles.push(...children.map(child => child.filename));
        for (const child of children) {
          snapshots.set(child.filename, child.snapshot);
          childOrigins.push({ id: child.id, parentId: child.parentId, agentId: child.agentId });
        }
      }
      for (const child of journal?.children || []) {
        if (isBusy(child.id)) return failure;
        const childFile = location(folder, child.id);
        const stat = await fileSystem.lstat(childFile).catch(error => { if (error.code === "ENOENT") return null; throw error; });
        if (stat && (stat.isSymbolicLink() || !stat.isFile())) return failure;
        const snapshot = await read(childFile);
        if (snapshot) {
          const origin = normalizeSubagentOrigin(snapshot.subagentOrigin, child.id);
          if (origin?.chatId !== child.parentId || origin.id !== child.agentId) return failure;
        }
        if (snapshot && subagents.archiveForChat(snapshot).some(item => item.status !== "completed")) return failure;
        snapshots.set(childFile, snapshot ? JSON.stringify(snapshot) : null);
        childIds.push(child.id); childFiles.push(childFile);
      }
      directories.push(...await subagentDeletion.ownedDirectories(fileSystem, folder, journal?.children?.map(child => child.id) || []));
      if (!removedIds.length) return { ok: true, deletedIds: [], continuationIds: [] };
      return serializeFiles([...new Set(childFiles)], async () => {
        if (childIds.some(isBusy)) return { ok: false, errorKey: "A subagent conversation is still running." };
        for (const [childFile, snapshot] of snapshots) {
          const latest = await read(childFile);
          if ((latest ? JSON.stringify(latest) : null) !== snapshot) return { ok: false, errorKey: "The subagent archive changed. Please try again." };
        }
        await beforeDelete([...new Set(childIds)]);
        return require("./native-child-delete").withNativeDeletion(folder, id, [...new Set(removedIds)], [...new Set(childIds)], async pruneNative => {
          const deletionVersion = journal?.deletionVersion || randomUUID();
          // Keep only identities while cleanup is pending. If any filesystem
          // operation fails, a retry can still remove orphan directories after
          // their conversation JSON has already disappeared.
          await fileSystem.mkdir(metadata, { recursive: true });
          await write(journalFile, { parentId: id, deletionVersion, deletedIds: [...new Set(removedIds)],
            children: [...new Map(childOrigins.map(child => [child.id, child])).values()] });
          await subagentDeletion.invalidateProviderSnapshots(fileSystem, folder, id, deletionVersion);
          await pruneNative();
          for (const directory of [...new Set(directories)]) await fileSystem.rm(directory, { recursive: true, force: true });
          for (const childFile of [...new Set(childFiles)]) {
            await fileSystem.unlink(childFile).catch(error => { if (error.code !== "ENOENT") throw error; });
            deleted.add(childFile); identifierRecordCache.delete(childFile);
          }
          subagents.purge(parent, removedIds);
          parent.deletedSubagentContinuations = [...new Set([...(parent.deletedSubagentContinuations || []), ...childIds])];
          parent.subagentDeletionVersion = deletionVersion;
          // A checkpoint can contain deleted summaries; rebuild it from the
          // remaining messages instead of retaining an unredactable old copy.
          delete parent.compaction; delete parent.providerSession;
          parent.contextInvalidated = true;
          await write(filename, parent);
          await fileSystem.unlink(journalFile);
          return { ok: true, deletedIds: [...new Set(removedIds)], continuationIds: [...new Set(childIds)],
            deletionVersion: parent.subagentDeletionVersion };
        });
      });
    }).catch(error => ({ ...failure, detail: error.message, ...(error.nativeCleanupPending ? { nativeCleanupPending: true } : {}) }));
  }

  function createEmpty(folder, spec) {
    const failure = { ok: false, errorKey: "Could not create the chat." };
    const service = require("./engine-service");
    // Normal clients allocate and commit inside one engine transaction. Test
    // or embedded adapters can inject their clock, random source or disk.
    if (fileSystem === fs && !randomInt && now === systemNow) {
      return Promise.all([getIdentifierWords(), getIdentifierLists()]).then(([words, lists]) =>
        service.call("records.create", {directory: folder, spec, words, lists})).catch(() => failure);
    }
    const id = `chat-${randomUUID()}`;
    const filename = location(folder, id, true);
    if (!filename) return Promise.resolve(failure);
    return serialize(filename, async () => {
      const newChat = await service.call("records.createFields", {id, spec, stamp: now()});
      if (!newChat.ok) return newChat;
      const chat = newChat.chat;
      await fileSystem.mkdir(folder, {recursive: true});
      await allocateAndCommit(folder, async () => {
        const records = await identifierRecords(folder);
        chat.identifier = await allocateIdentifierAsync(await getIdentifierWords(), records.map(record => record.identifier), randomInt, await getIdentifierLists());
        chat.identifierColor = randomIdentifierColor(randomInt);
        await fileSystem.mkdir(chatOutputDir(folder, id), {recursive: true});
        await fileSystem.mkdir(chatTmpDir(folder, id), {recursive: true});
        await write(filename, chat);
      });
      return {...newChat.result, identifier: chat.identifier};
    }).catch(error => identifierFailure(error, failure));
  }

  const updateAppearance = (folder, id, spec) => changeRecord(folder, id, "appearance", spec, "Could not rename the chat.");
  const setSelection = (folder, id, spec) => changeRecord(folder, id, "selection", spec, "Could not save the chat.");

  function archiveSubagent(folder, id, agentId) {
    const filename = location(folder, id);
    if (!filename || typeof agentId !== "string") return Promise.resolve({ ok: false });
    if (fileSystem === fs) return serialize(filename, async () => {
      const engine = require("./engine-service");
      const fail = {ok: false, errorKey: "Could not archive the subagent."};
      const params = {directory: folder, id, agentId, nativeHost: Boolean(replaceNativeContext)};
      try {
        const proposal = await engine.call("records.archiveChild", {...params, preview: true});
        if (!proposal.ok) return proposal;
        return await serializeFiles(proposal.continuationIds.map(child => location(folder, child)), async () => {
          let checkpoint, result;
          try {
            if (proposal.hostOperation) {
              if (!replaceNativeContext) return fail;
              checkpoint = await replaceNativeContext(folder, proposal.chat, "archive", proposal.context);
              if (!checkpoint?.ok) return {...fail, detail: checkpoint?.detail || checkpoint?.errorKey};
            }
            result = await engine.call("records.archiveChild", {...params, expectedRevision: proposal.revision,
              acknowledged: checkpoint ? proposal.generation : undefined});
          } finally {
            const error = await finishNativeCheckpoint(checkpoint, Boolean(result?.ok || result?.saved));
            if (error && result) result = {...result, ok: false, saved: Boolean(result.ok || result.saved), detail: error};
          }
          return result;
        });
      } catch (error) { return {...fail, detail: error.message}; }
    });
    return serialize(filename, async () => {
      const parent = await read(filename);
      if (!parent || parent.subagentOrigin) return { ok: false, errorKey: "Could not archive the subagent." };
      const item = subagents.archiveForChat(parent).find(item => subagents.idsOf(item).has(agentId));
      if (!item || item.status !== "completed" || !item.resolution) return { ok: false, errorKey: "Only completed subagents can be archived." };
      const continuationIds = subagentDeletion.continuationIds(id, item);
      // Finish earlier child saves before freezing their latest history, and
      // reserve the same queues against later saves through the parent commit.
      // Acquire these before native context controls: an earlier child save
      // can itself be waiting for its native checkpoint to finish.
      return serializeFiles(continuationIds.map(childId => location(folder, childId)), async () => {
      parent.dismissedSubagents = subagents.dismiss(parent.dismissedSubagents, item);
      delete parent.compaction;
      delete parent.providerSession;
      parent.contextInvalidated = true;
      const generation = randomUUID();
      parent.subagentDeletionVersion = generation;
      let nativeCheckpoint;
      if (replaceNativeContext) {
        const applied = await replaceNativeContext(folder, parent, "archive");
        if (!applied?.ok) return { ok: false, errorKey: "Could not archive the subagent.",
          detail: applied?.detail || applied?.errorKey || "Native context replacement failed." };
        nativeCheckpoint = applied;
      }
      let archiveCommitted = false;
      try {
        await subagentDeletion.invalidateProviderSnapshots(fileSystem, folder, id, generation);
        // The parent dismissal is authoritative for every child save. Commit
        // it first so a failed parent write cannot freeze only the children.
        await write(filename, parent);
        archiveCommitted = true;
        for (const childId of continuationIds) {
          const childFile = location(folder, childId), child = await read(childFile);
          if (normalizeSubagentOrigin(child?.subagentOrigin, childId)?.chatId !== id) continue;
          child.subagentArchived = true;
          child.subagentOrigin.archived = true;
          await write(childFile, child);
        }
      } catch (error) {
        const releaseError = await finishNativeCheckpoint(nativeCheckpoint, archiveCommitted);
        return { ok: false, errorKey: "Could not archive the subagent.",
          ...(archiveCommitted ? { saved: true, dismissedSubagents: parent.dismissedSubagents, continuationIds, generation } : {}),
          detail: [error.message, releaseError].filter(Boolean).join("\n") };
      }
      const releaseError = await finishNativeCheckpoint(nativeCheckpoint, true);
      if (releaseError) return { ok: false, saved: true, dismissedSubagents: parent.dismissedSubagents,
        continuationIds, generation, detail: releaseError };
      return { ok: true, dismissedSubagents: parent.dismissedSubagents, continuationIds, generation };
      });
    });
  }
  function recoverNativeCheckpoint(folder, id, proposal) {
    const filename = location(folder, id);
    if (!filename) return Promise.resolve({ ok: false, detail: "Invalid parent recovery target." });
    return serialize(filename, async () => {
      if (deleted.has(filename)) throw new Error("The parent was deleted during recovery.");
      const journal = require('./native-child-offline').readPrivate(path.join(path.dirname(filename), 'native-child-generations.json'));
      const saved = journal?.parentReset;
      if (journal.parentChatId !== id || saved?.phase !== 'prepared' || saved.token !== proposal?.journalToken ||
          saved.newParentId !== proposal.threadId || saved.checkpoint !== proposal.checkpoint ||
          JSON.stringify(saved.checkpointChat) !== JSON.stringify(proposal.checkpointChat) || saved.checkpointChat?.id !== id)
        throw new Error("The durable parent checkpoint does not match the native recovery receipt.");
      const current = await read(filename);
      if (!current || current.subagentOrigin) throw new Error("The parent conversation is unavailable for recovery.");
      const checkpoint = saved.checkpointChat;
      for (const key of ['provider', 'model', 'effort']) if (String(current[key] || '') !== String(checkpoint[key] || ''))
        throw new Error("The parent configuration changed during recovery.");
      // New unsent messages may already have been saved by the renderer. Keep
      // that tail, but never silently apply a checkpoint over edited history.
      for (const [index, message] of (checkpoint.messages || []).entries()) {
        const existing = current.messages?.[index];
        if (!existing || existing.role !== message.role || existing.content !== message.content || existing.id !== message.id)
          throw new Error("The parent history changed after the interrupted checkpoint; recovery remains paused.");
      }
      const next = { ...current, dismissedSubagents: dismissedSubagentIds(current.dismissedSubagents, checkpoint.dismissedSubagents),
        contextInvalidated: true, nativeContextRecovery: { token: saved.token }, updatedAt: now() };
      if (checkpoint.compaction) next.compaction = structuredClone(checkpoint.compaction); else delete next.compaction;
      if (checkpoint.subagentDeletionVersion) next.subagentDeletionVersion = checkpoint.subagentDeletionVersion;
      delete next.providerSession;
      await subagentDeletion.invalidateProviderSnapshots(fileSystem, folder, id, randomUUID());
      await write(filename, next);
      return { ok: true, checkpoint: { compaction: next.compaction || null, dismissedSubagents: next.dismissedSubagents,
        nativeContextRecovery: next.nativeContextRecovery, subagentDeletionVersion: next.subagentDeletionVersion } };
    }).catch(error => ({ ok: false, detail: error.message }));
  }
  return { recoverNativeCheckpoint, save, clearChildTasks, saveComposerState, saveReadingPosition, setUnread, setPinned, setAvatar, rename, remove, deleteCompletedSubagents, archiveSubagent, pendingChatWrite, drain, createEmpty, updateAppearance, setSelection };
}

module.exports = { createChatStorage, CHAT_ID, chatTitle, chatHasError, chatFileVersion, chatLastMessageAt, chatLastReplyAt, compareChatActivity, MAX_TITLE_LENGTH, normalizeReadingPosition, normalizeComposerState, normalizeComposerStateAsync, composerAttachments, normalizeIdentifier, normalizeSubagentOrigin, mapConcurrent, SCAN_CONCURRENCY };
