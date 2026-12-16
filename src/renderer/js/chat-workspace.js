/* Recent parked panes share a bounded cache; panes with ongoing work remain
 * live. This workspace owns history, layout, focus and the IPC subscription. */
(() => {
  const view = document.getElementById("chat-view");
  const layout = document.getElementById("chat-layout");
  const initialRoot = layout?.querySelector(".chat-pane");
  if (!initialRoot || !window.YAAMChatPane || !window.YAAMPaneLayout) return;
  const template = initialRoot.cloneNode(true);
  const history = document.getElementById("chat-history");
  const historyList = document.getElementById("chat-history-list");
  const historyEmpty = document.getElementById("chat-history-empty");
  const historyRunningCount = document.getElementById("chat-history-running-count");
  const historyTotalCount = document.getElementById("chat-history-total-count");
  const historyExpand = document.getElementById("chat-history-expand");
  const newButton = document.getElementById("chat-new");
  const newFolderButton = document.getElementById("chat-new-folder");
  const selectButton = document.getElementById("chat-history-select");
  const deleteSelectedButton = document.getElementById("chat-history-delete-selected");
  const records = new Map();
  const nativeTaskUpdates = new Map();
  // Keep more recently viewed chats mounted so returning to them is instant
  // instead of rebuilding their DOM. Heavy transcripts are what the user feels,
  // so the byte budget is generous; pinned chats are retained first.
  const MAX_PARKED_PANES = 8;
  const MAX_PARKED_BYTES = 256 * 1024 * 1024;
  let pruneTimer = 0;
  let pruneRequested = false;
  let recordClock = 0;
  let historyAppearance = "";
  let historyHighlightPending = false;
  const historyHighlightStates = new WeakMap();
  let historyRowContents = new WeakMap();
  const identifierColors = window.YAAMChatIdentifierColors;
  const summaries = window.YAAMChatStateSummary;
  const loading = new Map();
  const openingSubagents = new Map();
  const openingSubagentParents = new Map();
  const subagentPreloads = new Map();
  const MAX_SUBAGENT_PRELOADS = 6;
  const MAX_SUBAGENT_PRELOAD_BYTES = 8 * 1024 * 1024;
  const SUBAGENT_PRELOAD_TTL = 30000;
  let subagentPreloadTimer = 0;
  let subagentPreloadIdle = 0;
  let subagentPreloadGeneration = 0;
  const historyCache = window.YAAMChatHistoryCache.create({ load: (id, options) => window.YAAM?.loadChat?.(id, options) });
  let preloadGeneration = 0;
  let preloadTimer = 0;
  const preloadIdleIds = new Set();
  const removed = new Set();
  const deleting = new Set();
  const deletingArchives = new Set();
  const pinning = new Set();
  const pinningFolders = new Set();
  const folderExpansionEdits = new Map();
  let deletingSelected = false;
  let active = null;
  let unusedRoot = initialRoot;
  let historyToken = 0;
  let openToken = 0;
  let openingChatId = "";
  let currentHistoryRow = null;
  let historyItems = [];
  let historyReady = false;
  let historyExistingIds = null;
  let historyExistence = "";
  let folders = [];
  let placements = {};
  const historySearch = window.YAAMChatHistorySearch?.create({
    input: document.getElementById("chat-history-search-input"),
    clear: document.getElementById("chat-history-search-clear"),
    caseToggle: document.getElementById("chat-history-search-ignore-case"),
    status: document.getElementById("chat-history-search-status"),
    spinner: document.getElementById("chat-history-search-spinner"),
    statusText: document.getElementById("chat-history-search-status-text"),
    translate: t,
    runningChats: () => [...records.values()].filter(record => record.api?.isRunning).map(record => ({
      id: record.api.chat?.subagentOrigin?.chatId || record.id, message: record.api.liveSearchMessage, target: searchTargetFor(record),
    })),
    onUpdate: reorder => { if (reorder) renderHistory(); else { applyHistoryFilter(); highlightHistory(); } },
    onQuery: () => {
      selectedFolders.clear(); selectedIds.clear(); updateSelectButton(); refreshBroadcastUi();
      if (historySearch?.active) for (const record of records.values()) record.api?.checkpointSearchChildren?.();
    },
  });
  let folderLoadError = "";
  let selecting = false;
  const selectedIds = new Set();
  const selectedFolders = new Set();
  let draggedId = "";
  let draggedFolderId = "";
  // DataTransfer reports formats in lowercase: keep these lowercase so types.includes() matches.
  const dragType = "application/x-yaam-chat";
  const folderDragType = "application/x-yaam-chat-folder";
  // The split-panel tree and its drop preview are shared with the Code workspace.
  const panes = window.YAAMPaneLayout.create({ view, layout, onRender: renderedLayout });
  const { leaves, leafFor } = panes;
  const field = (record, key) => record?.fields.get(key);
  const forElement = element => {
    const pane = element?.closest?.(".chat-pane");
    if (pane && (!pane.isConnected || !view.contains(pane))) return null;
    const id = pane?.dataset.chatPaneId || element?.closest?.("[data-chat-popup-owner]")?.dataset.chatPopupOwner;
    return id ? records.get(id) : null;
  };

  function label(button, text) {
    if (button.title !== text) button.title = text;
    if (button.getAttribute("aria-label") !== text) button.setAttribute("aria-label", text);
  }
  function historyActivity(item) {
    const saved = Date.parse(item.lastReplyAt ?? (item.lastMessageAt || item.updatedAt || item.createdAt)) || 0;
    const live = Date.parse(records.get(item.id)?.api?.chat?.lastReplyAt) || 0;
    return Math.max(saved, live);
  }
  function compareHistory(a, b) {
    return Number(b.pinned === true) - Number(a.pinned === true)
      || historyActivity(b) - historyActivity(a) || a.id.localeCompare(b.id);
  }

  function schedulePrune() {
    pruneRequested = true;
    if (pruneTimer) return;
    // A continuous stream must not postpone the next eviction. Keep a single
    // pass in flight, including while a parked pane is saving its state.
    pruneTimer = setTimeout(async () => {
      pruneRequested = false;
      try { await pruneParked(); }
      finally {
        pruneTimer = 0;
        if (pruneRequested) schedulePrune();
      }
    }, 500);
  }

  async function pruneParked() {
    const candidates = [...records.values()].filter(record => !leafFor(record) && record.api.canUnload)
      .sort((a, b) => Number(b.api.chat?.pinned === true) - Number(a.api.chat?.pinned === true) || b.lastUsed - a.lastUsed);
    let retained = 0, bytes = 0;
    for (const record of candidates) {
      const size = window.YAAMChatThreadWindow.retainedBytes(record.api.chat, MAX_PARKED_BYTES);
      if (retained < MAX_PARKED_PANES && bytes + size <= MAX_PARKED_BYTES) {
        retained++; bytes += size; continue;
      }
      const stamp = record.lastUsed;
      try { await record.api.flushPendingState(); }
      catch { continue; } // Unsaved state remains resident and recoverable.
      if (records.get(record.id) !== record || leafFor(record) || !record.api.canUnload || stamp !== record.lastUsed) continue;
      record.api.destroy();
      record.root.remove();
      records.delete(record.id);
      historyCache.invalidate(record.id);
    }
  }

  function cancelPreload() {
    ++preloadGeneration;
    clearTimeout(preloadTimer);
    for (const id of preloadIdleIds) cancelIdleCallback(id);
    preloadIdleIds.clear();
    preloadTimer = 0;
  }

  function preloadHistory() {
    cancelPreload();
    const generation = preloadGeneration;
    // Only raw JSON is warmed. Creating a pane would parse the transcript,
    // restore queues and potentially receive mail before the user opens it.
    const limit = window.YAAMChatHistoryCache?.DEFAULT_MAX_ENTRIES || 12;
    const candidates = historyItems.slice(0, limit)
      .filter(item => typeof item.cacheVersion === "string" && item.cacheVersion)
      .map(item => item.id)
      .filter(id => !records.has(id) && !loading.has(id) && !removed.has(id) && !deleting.has(id));
    let index = 0;
    const next = () => {
      if (generation !== preloadGeneration || index >= candidates.length) return;
      const id = candidates[index++];
      const idle = requestIdleCallback(async () => {
        preloadIdleIds.delete(idle);
        if (generation !== preloadGeneration) return;
        if (!records.has(id) && !loading.has(id) && !removed.has(id) && !deleting.has(id)) {
          // Raw JSON first, then the rendering of the window shown on opening
          // (asynchronous: opening the chat later needs no engine round trip).
          if (await historyCache.prefetch(id) && generation === preloadGeneration) {
            const cached = historyCache.peek?.(id);
            const messages = cached?.partial ? cached.chat?.messages : window.YAAMChatRenderPrefetch?.initialWindow(cached?.chat);
            if (messages?.length) await window.YAAMChatRenderPrefetch?.prepare(messages);
          }
        }
        next();
      }, { timeout: 280 });
      preloadIdleIds.add(idle);
    };
    // Paint the selected conversation first, then warm several neighbors.
    preloadTimer = setTimeout(() => {
      next();
      next();
    }, 50);
  }

  // A message scheduled in a chat that is not open must still leave on time,
  // also after a restart or a crash: that chat is loaded in the background,
  // which arms its schedule (its pane is not pruned while a message waits).
  // These chats load one at a time when the window is idle; one that fails to
  // load is tried again only once its file changes.
  const scheduleLoads = new Map();
  let scheduleLoading = Promise.resolve();
  function armScheduledChats() {
    for (const item of historyItems) {
      const id = item.id, version = item.cacheVersion || "";
      if (!summaries?.sanitize(item.state).scheduled || records.has(id) || loading.has(id)
        || removed.has(id) || deleting.has(id) || scheduleLoads.get(id) === version) continue;
      scheduleLoads.set(id, version);
      scheduleLoading = scheduleLoading
        .then(() => new Promise(resolve => requestIdleCallback(resolve, { timeout: 1000 })))
        .then(() => records.has(id) || removed.has(id) || deleting.has(id) ? null : getRecord(id))
        .catch(() => {});
    }
  }

  function clearSubagentPreloads(parentId) {
    for (const [id, entry] of subagentPreloads) if (!parentId || entry.parentId === parentId) subagentPreloads.delete(id);
  }

  function preloadSubagents(record, items) {
    record.preloadSubagents = items.slice(-MAX_SUBAGENT_PRELOADS).reverse();
    if (!leafFor(record)) return;
    clearTimeout(subagentPreloadTimer);
    if (subagentPreloadIdle) cancelIdleCallback(subagentPreloadIdle);
    const generation = ++subagentPreloadGeneration;
    subagentPreloadTimer = setTimeout(() => {
      const candidates = leaves().flatMap(({ record: parent }) =>
        parent.root.querySelector(".chat-composer.is-composer-collapsed") ? []
          : (parent.preloadSubagents || []).map(item => ({ parent, item }))).slice(0, MAX_SUBAGENT_PRELOADS);
      let index = 0;
      const next = () => {
        if (generation !== subagentPreloadGeneration || index >= candidates.length) return;
        subagentPreloadIdle = requestIdleCallback(async () => {
          subagentPreloadIdle = 0;
          const { parent, item } = candidates[index++];
          if (generation !== subagentPreloadGeneration) return;
          if (leafFor(parent) && !deleting.has(parent.id) && !deletingArchives.has(parent.id) && !removed.has(parent.id)) {
            try {
              const id = await window.YAAMSubagentConversation.identityFor(parent.api.chat, item);
              if (generation === subagentPreloadGeneration && !records.has(id) && !openingSubagents.has(id)) await warmSubagent(parent, item, id);
            } catch { /* Speculation cannot surface errors or block opening. */ }
          }
          next();
        }, { timeout: 500 });
      };
      next();
    }, 100);
  }

  function warmSubagent(parent, item, id) {
    const found = subagentPreloads.get(id);
    if (found && found.expires > Date.now()) return found.promise;
    if (found) subagentPreloads.delete(id);
    // Raw continuations only: no pane, composer timers, queue, save, or model.
    // Missing continuations are remembered briefly to avoid repeated disk reads.
    while (subagentPreloads.size >= MAX_SUBAGENT_PRELOADS) subagentPreloads.delete(subagentPreloads.keys().next().value);
    const entry = { parentId: parent.id, expires: Date.now() + SUBAGENT_PRELOAD_TTL, bytes: 0 };
    entry.promise = Promise.resolve().then(() => window.YAAM.loadChat(id, { prefetch: true })).then(result => {
      if (!result?.ok && !result?.missing) { if (subagentPreloads.get(id) === entry) subagentPreloads.delete(id); return result; }
      // A windowed preload cannot become an editable conversation.
      if (result?.partial) { if (subagentPreloads.get(id) === entry) subagentPreloads.delete(id); return null; }
      entry.bytes = window.YAAMChatThreadWindow.retainedBytes(result, MAX_SUBAGENT_PRELOAD_BYTES);
      if (entry.bytes > MAX_SUBAGENT_PRELOAD_BYTES) { if (subagentPreloads.get(id) === entry) subagentPreloads.delete(id); return null; }
      let total = [...subagentPreloads.values()].reduce((sum, value) => sum + value.bytes, 0);
      for (const [oldId, old] of subagentPreloads) {
        if (total <= MAX_SUBAGENT_PRELOAD_BYTES) break;
        if (oldId === id) continue;
        total -= old.bytes; subagentPreloads.delete(oldId);
      }
      return result;
    }).catch(() => { if (subagentPreloads.get(id) === entry) subagentPreloads.delete(id); return null; });
    subagentPreloads.set(id, entry);
    return entry.promise;
  }

  function syncTitle(record) {
    const name = record.api.chat?.title || t("New chat");
    const composerTitle = field(record, "chat-composer-title");
    if (composerTitle.textContent === name) return;
    composerTitle.textContent = name;
    composerTitle.title = name;
    record.root.querySelector(".chat-pane-title").textContent = name;
    record.root.setAttribute("aria-label", name);
    if (record === active) window.dispatchEvent(new Event("YAAM:active-chat-changed"));
  }

  function searchTargetFor(record) {
    const origin = record.api?.chat?.subagentOrigin;
    return origin ? {chatId: record.id, agentId: origin.id} : null;
  }

  function changed(record) {
    if (!record.api) return;
    syncTitle(record);
    const reply = record.api.chat?.lastReplyAt;
    if (record.historyReply !== reply) {
      record.historyReply = reply;
      historyItems.sort(compareHistory);
      renderHistory();
    } else highlightHistory();
    // Streaming updates do not change the budget for parked, unloadable panes.
    if (!leafFor(record) && record.api.canUnload) schedulePrune();
  }

  function alias(record, canonical) {
    const ids = new Map();
    for (const [key, element] of record.fields) {
      const id = canonical ? key : `${record.id}-${key}`;
      ids.set(key, id);
      element.id = id;
    }
    for (const { element, name, tokens } of record.references) {
      element.setAttribute(name, tokens.map(token => ids.get(token) || token).join(" "));
    }
  }

  const unreadByChat = new Map();
  const pendingReceipts = new Map();
  let unreadPrefix = "";
  function isUnread(id) {
    return unreadByChat.get(id) === true;
  }
  function storeUnread(id, unread) {
    const change = { unread };
    pendingReceipts.set(id, change);
    if (!window.YAAM?.setChatUnread) return;
    void window.YAAM.setChatUnread(id, unread).then(result => {
      if (pendingReceipts.get(id) !== change) return;
      if (!result?.ok) { change.failed = true; return; }
      pendingReceipts.delete(id);
      // A catalog read started before this commit may still be in flight.
      void refreshHistory();
      try { localStorage.removeItem(unreadPrefix + id); } catch { /* legacy receipt */ }
    }).catch(() => { change.failed = true; });
  }
  function setUnread(id, unread) {
    if (isUnread(id) === unread) return;
    unreadByChat.set(id, unread);
    if (historyReady || unread) storeUnread(id, unread);
    highlightHistory();
  }
  function readingPane(record) {
    return !notificationOpens && !document.hidden && document.hasFocus() &&
      !view.classList.contains("hidden") && Boolean(leafFor(record));
  }
  function acknowledgeVisibleReplies() {
    for (const { record } of leaves()) if (readingPane(record)) setUnread(record.id, false);
  }
  function receivedReply(record) {
    if (!record.api?.chat?.subagentOrigin && !removed.has(record.id) && !isUnread(record.id) && !readingPane(record)) setUnread(record.id, true);
  }

  let notificationOpens = 0;
  function clearShownNotifications(record) {
    if (record && readingPane(record)) setUnread(record.id, false);
    if (notificationOpens || !record?.id || !document.getElementById("nav-chat")?.classList.contains("menu-active")) return;
    void Promise.resolve(window.YAAM?.clearChatNotifications?.(record.id)).catch(() => {});
  }

  function activate(record, { focus = false } = {}) {
    if (!record || !leafFor(record)) return;
    const switched = active !== record;
    if (switched) {
      const previous = active;
      active?.api.dismiss();
      if (active) alias(active, false);
      active = record;
      openingChatId = "";
      syncCurrentHistoryRow();
      previous?.api.refreshTypingHints?.();
      alias(record, true);
      for (const item of records.values()) item.root.classList.toggle("is-active", item === record);
      highlightHistory();
      window.dispatchEvent(new Event("YAAM:active-chat-changed"));
    }
    if (focus) field(record, "chat-input")?.focus({ preventScroll: true });
    if (switched) {
      record.api.refreshBroadcast?.();
      record.api.refreshTypingHints?.();
      clearShownNotifications(record);
    }
  }

  function createRecord(id = `chat-${crypto.randomUUID()}`, chat) {
    const root = unusedRoot || template.cloneNode(true);
    unusedRoot = null;
    root.dataset.chatPaneId = id;
    root.setAttribute("role", "region");
    for (const element of root.querySelectorAll("[data-i18n]")) element.textContent = t(element.dataset.i18n);
    for (const element of root.querySelectorAll("[data-i18n-aria]")) {
      const label = t(element.dataset.i18nAria);
      element.setAttribute("aria-label", label);
      if (element.hasAttribute("title") && !element.hasAttribute("data-i18n-title")) element.title = label;
    }
    const fields = new Map();
    for (const element of root.querySelectorAll("[id]")) {
      element.dataset.chatField = element.id;
      fields.set(element.id, element);
    }
    const references = [];
    for (const element of root.querySelectorAll("[for], [aria-controls], [aria-labelledby], [aria-describedby]")) {
      for (const name of ["for", "aria-controls", "aria-labelledby", "aria-describedby"]) {
        if (element.hasAttribute(name)) references.push({ element, name, tokens: element.getAttribute(name).split(/\s+/) });
      }
    }
    const record = { id, root, fields, references, api: null, lastUsed: ++recordClock };
    alias(record, false);
    records.set(id, record);
    const menu = field(record, "chat-mention-menu");
    if (menu) menu.dataset.chatPopupOwner = id;
    const slash = field(record, "chat-slash-menu");
    if (slash) slash.dataset.chatPopupOwner = id;
    const mic = field(record, "chat-mic-menu");
    if (mic) mic.dataset.chatPopupOwner = id;
    const schedule = field(record, "chat-schedule-menu");
    if (schedule) schedule.dataset.chatPopupOwner = id;
    const scheduledList = field(record, "chat-scheduled-list");
    if (scheduledList) scheduledList.dataset.chatPopupOwner = id;
    record.api = window.YAAMChatPane.create({ root, id, host: {
      active: () => active?.api,
      catalog: active?.api.catalogSnapshot,
      changed: () => changed(record),
      stateChanged: () => highlightHistory(),
      receivedReply: () => receivedReply(record),
      searchActive: () => historySearch?.active,
      searchReplaced: message => historySearch?.replace(record.api.chat?.subagentOrigin?.chatId || record.id, message, searchTargetFor(record)),
      searchChunk: (message, value, answer) => historySearch?.append(record.api.chat?.subagentOrigin?.chatId || record.id, message, value, answer, searchTargetFor(record)),
      searchSaved: () => historySearch?.saved(record.api.chat?.subagentOrigin?.chatId || record.id, record.api.isRunning, record.id),
      refreshHistory,
      reconcileRewind: () => {
        const chat = record.api.chat;
        const ids = new Set(chat.deletedSubagentContinuations || []);
        for (const child of records.values()) {
          const origin = child.api?.chat?.subagentOrigin;
          if (origin?.chatId === chat.id && window.YAAMChatSubagents.deleted(origin, chat.deletedSubagents)) ids.add(child.id);
        }
        forgetSubagentPanes(record, ids);
      },
      refreshCorrespondence,
      receiveChatMessage,
      chatContacts: () => historyItems,
      chatContactsReady: () => historyReady,
      chatContactExists: id => historyExistingIds?.has(id),
      selectedChats: () => selecting && !deletingSelected ? [...selectedIds] : [],
      broadcastPrompt,
      // /rename clears the field before the person confirms the new title.
      canDiscardDraft: () => renameState?.id !== record.id && !pinning.has(record.id) &&
        !deleting.has(record.id) && !parentOfChat(record.id),
      draftDiscarded() {
        historyCache.invalidate(record.id);
        unreadByChat.delete(record.id);
        pendingReceipts.delete(record.id);
      },
      discardSentDraft: targets => discardSentDraft(record, targets),
      openChat,
      openSubagentConversation: item => openSubagentConversation(record, item),
      preloadSubagentConversations: items => preloadSubagents(record, items),
      deleteCompletedSubagents: () => deleteCompletedSubagents(record),
      receiveSubagentMessage: async message => {
        if (message?.sender !== "parent" || typeof message.content !== "string") return;
        const item = window.YAAMChatSubagents.archiveForChat(record.api.chat).find(item =>
          window.YAAMChatSubagents.idsOf(item).has(message.agentId));
        if (!item || item.hidden) return;
        const id = await window.YAAMSubagentConversation.identityFor(record.api.chat, item);
        const child = await getRecord(id);
        child.api.receiveParentInput?.(message);
      },
      refreshSubagentConversations: items => {
        if (!record.api?.chat) return;
        for (const child of records.values()) {
          if (child.api?.chat?.subagentOrigin?.chatId !== record.id) continue;
          const item = items.find(item => window.YAAMChatSubagents.same(child.api.chat.subagentOrigin, item));
          if (item && child.subagentSource !== item) {
            child.api.refreshSubagentOrigin(record.api.chat, item);
            child.subagentSource = item;
          }
        }
      },
      receiveSubagentTasks: event => {
        if (event?.parentConversationId !== record.id || !/^subchat-[a-f0-9]{40}$/.test(event.conversationId || '')
            || !Number.isSafeInteger(event.tasksRevision) || event.tasksRevision < 1 || !Array.isArray(event.tasks)) return;
        historyCache.invalidate(event.conversationId);
        historySearch?.saved(record.id, true, event.conversationId);
        const child = records.get(event.conversationId);
        if (child?.api?.chat?.subagentOrigin?.chatId === record.id && child.api.chat.subagentArchived !== true) {
          child.api.receiveNativeTasks?.(event);
        } else if (!child && event.tasksRevision > (nativeTaskUpdates.get(event.conversationId)?.tasksRevision || 0)) {
          // Preserve an event racing a preload/open, before its pane exists.
          nativeTaskUpdates.set(event.conversationId, structuredClone(event));
          if (nativeTaskUpdates.size > 256) nativeTaskUpdates.delete(nativeTaskUpdates.keys().next().value);
        }
      },
      newChat,
      renameCurrent: title => {
        openRenameChat(record.id, title || record.api.chat.title || "", field(record, "chat-input"));
        if (title && renameState?.id === record.id) renameForm.requestSubmit();
      },
      browseHistory: () => {
        history.classList.remove("is-collapsed");
        historyList.querySelector(".chat-history-open")?.focus();
      },
    } });
    if (chat) record.api.load(chat, { persisted: true });
    else if (active?.api.selection) {
      const now = new Date().toISOString();
      record.api.load({ id, title: "", createdAt: now, updatedAt: now, ...active.api.selection, kb: [], messages: [] });
    } else record.api.newChat();
    if (nativeTaskUpdates.has(id)) {
      record.api.receiveNativeTasks?.(nativeTaskUpdates.get(id));
      nativeTaskUpdates.delete(id);
    }
    label(root.querySelector(".chat-pane-close"), t("Close panel"));
    root.querySelector(".chat-pane-close").addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      closePane(record);
    });
    changed(record);
    return record;
  }

  // A chat read from disk has no live run in this window: whatever it was
  // doing when YAAM last quit or crashed has been interrupted.
  function normalizeLoadedChat(chat) {
      const detached = { subagents: chat.subagents };
      const history = chat.subagents?.length ? [detached, ...(chat.messages || [])] : chat.messages || [];
      for (const message of history) {
        if (message.status === "running") {
          message.status = "cancelled";
          if (Array.isArray(message.context?.compactions)) {
            message.context.compactions = message.context.compactions.map(event =>
              event?.status === "started" ? { ...event, status: "cancelled" } : event);
          }
          if (message.inReplyToTransferId || message.inReplyToTransferIds?.length) message.interruptedOnLoad = true;
        }
        // A background subagent outlives its parent's turn, so a completed
        // message can hold one that was still running. Its process is gone;
        // mark it interrupted for the user and for the parent's next turn.
        if (Array.isArray(message.subagents) && message.subagents.some(item => item?.status === "running")) {
          const reason = window.YAAMChatContext?.SUBAGENT_FAILURE_INTERRUPTED;
          message.subagents = message.subagents.map((item) => (
            item && item.status === "running" ? { ...item, status: "failed", nativeStatus: "failed",
              ...(!item.failureReason && reason ? { failureReason: reason } : {}) } : item
          ));
        }
      }
      if (detached.subagents) chat.subagents = detached.subagents;
  }

  async function getRecord(id, stillNeeded) {
    if (removed.has(id) || deleting.has(id)) throw new Error(t("Could not load chats."));
    if (records.has(id)) {
      const record = records.get(id);
      record.lastUsed = ++recordClock;
      return record;
    }
    let prepared = loading.get(id);
    if (!prepared) {
      prepared = prepareChat(id);
      loading.set(id, prepared);
    }
    try {
      const chat = await prepared;
      // Rapid clicks can share a read with another opener or a background
      // action. Only a caller that still needs the controller builds its DOM.
      if (stillNeeded && !stillNeeded()) return null;
      if (removed.has(id) || deleting.has(id)) throw new Error(t("Could not load chats."));
      return records.get(id) || createRecord(id, chat);
    } finally {
      if (loading.get(id) === prepared) loading.delete(id);
    }
  }

  async function prepareChat(id) {
    const result = await historyCache.get(id);
    if (removed.has(id) || deleting.has(id) || !result?.ok || !result.chat || result.chat.id !== id) throw new Error(t(result?.errorKey || "Could not load chats."));
    normalizeLoadedChat(result.chat);
    // Warm the opening window asynchronously before constructing the pane.
    if (!records.has(id)) await window.YAAMChatRenderPrefetch?.prepare(window.YAAMChatRenderPrefetch.initialWindow(result.chat), { timeout: 400 });
    return result.chat;
  }

  function renderedLayout({ multiple }) {
    for (const leaf of leaves()) {
      const button = leaf.record.root.querySelector(".chat-pane-close");
      button.disabled = !multiple;
      changed(leaf.record);
      // Moving a pane can retarget DOM Range endpoints even when its nodes and
      // embedded previews are retained. Rebind search without moving focus.
      leaf.record.api.refreshSearch?.();
    }
    highlightHistory();
  }

  function mount(record, target = leafFor(active), { focus = true } = {}) {
    record.lastUsed = ++recordClock;
    schedulePrune();
    window.YAAMDocumentPreview?.close?.();
    window.YAAMChatAttachmentPreview?.close?.();
    const existing = leafFor(record);
    if (existing) {
      activate(record);
      record.api.show({ focus, resetDisclosures: true });
      clearShownNotifications(record);
      return;
    }
    void Promise.resolve(target?.record.api.hide?.()).catch(() => {});
    panes.show(record, target);
    if (focus || !active || !leafFor(active)) activate(record);
    record.api.show({ focus, resetDisclosures: true });
    clearShownNotifications(record);
  }

  function newChat() {
    beginOpen();
    mount(createRecord());
  }

  async function openChat(id, { searchQuery = "", searchTarget = null, ignoreCase = false } = {}) {
    const token = beginOpen(id);
    const target = leafFor(active);
    const stillNeeded = () => token === openToken && (!target || leaves().includes(target));
    try {
      const record = await getRecord(id, stillNeeded);
      if (!record || !stillNeeded()) return;
      mount(record, target, { focus: active === target?.record });
      if (searchQuery) {
        if (searchTarget?.agentId && searchTarget.chatId !== id) {
          let item = window.YAAMChatSubagents.archiveForChat(record.api.chat)
            .find(item => window.YAAMChatSubagents.idsOf(item).has(searchTarget.agentId));
          const source = await window.YAAM.loadHistorySearchSource?.(id, searchTarget);
          if (token !== openToken) return;
          if (source?.ok === false) throw new Error(t(source.errorKey || "Could not load chats."));
          if (source?.item) item = { ...item, ...source.item, hidden: Boolean(item?.hidden || source.item.hidden) };
          if (item) { await openSubagentConversation(record, item, { searchQuery, ignoreCase, fullSource: source?.item }); return; }
          // A saved continuation can outlive its compact parent snapshot.
          await openChat(searchTarget.chatId, { searchQuery, ignoreCase }); return;
        }
        record.api.openSearch({ query: searchQuery, history: true, ignoreCase });
      }
    } catch (error) { if (token === openToken) active?.api.showError(error.message); }
    finally {
      if (token === openToken && openingChatId) {
        openingChatId = "";
        syncCurrentHistoryRow();
      }
    }
  }

  async function openSubagentConversation(parent, item, { searchQuery = "", fullSource = null, ignoreCase = false } = {}) {
    if (deleting.has(parent.id) || removed.has(parent.id) || deletingArchives.has(parent.id)) return;
    if (window.YAAMChatSubagents.deleted(item, parent.api.chat.deletedSubagents)) return;
    const token = beginOpen();
    const target = leafFor(parent);
    const helper = window.YAAMSubagentConversation;
    const id = await helper.identityFor(parent.api.chat, item);
    const retired = () => removed.has(id) || removed.has(parent.id) || deleting.has(parent.id)
      || window.YAAMChatSubagents.deleted(item, parent.api.chat.deletedSubagents);
    if (retired() || deletingArchives.has(parent.id)) return;
    openingSubagentParents.set(id, parent.id);
    if (!openingSubagents.has(id)) openingSubagents.set(id, (async () => {
      let record = records.get(id);
      if (!record) {
        const warmed = subagentPreloads.get(id);
        const cached = warmed && warmed.expires > Date.now() ? await warmed.promise : null;
        subagentPreloads.delete(id);
        // A speculative miss is not authoritative: another open may have
        // created the continuation since then. Never overwrite its follow-ups.
        const checked = await window.YAAM.loadChat(id, cached?.ok && cached.cacheVersion
          ? { ifVersion: cached.cacheVersion } : undefined);
        const saved = checked?.ok && checked.unchanged && checked.cacheVersion === cached?.cacheVersion ? cached : checked;
        if (retired()) return null;
        if (saved?.ok && saved.chat?.id === id) {
          normalizeLoadedChat(saved.chat);
          record = createRecord(id, saved.chat);
        } else if (saved?.missing === true) {
          // A new continuation needs the origin on disk for scope validation.
          // Existing and retained continuations do not rewrite a large parent.
          if (!parent.api.isSubagentPersisted?.(item)) await parent.api.save();
          if (retired() || deletingArchives.has(parent.id)) return null;
          const chat = helper.seed(parent.api.chat, item, id, window.YAAMLlmOutput.answerText);
          const result = await window.YAAM.saveChat(chat);
          if (!result?.ok) throw new Error(t(result?.errorKey || "Could not save the chat."));
          if (removed.has(id) || window.YAAMChatSubagents.deleted(item, parent.api.chat.deletedSubagents)) return null;
          if (deleting.has(parent.id) || removed.has(parent.id)) {
            await window.YAAM.deleteChat(id);
            return null;
          }
          record = createRecord(id, { ...chat, title: chat.title,
            ...(result.identifier ? { identifier: result.identifier } : {}),
            ...(result.identifierColor ? { identifierColor: result.identifierColor } : {}) });
        } else throw new Error(t(saved?.errorKey || "Could not load chats."));
      }
      // The subagent may have changed status while its continuation was opening.
      const parentItem = parent.api.latestSubagent?.(item) || item;
      let latest = fullSource ? { ...parentItem, ...fullSource, hidden: Boolean(parentItem.hidden || item.hidden) } : parentItem;
      // A never-opened continuation can still have only its spawn-time seed.
      // Read the archived native transcript using its verified continuation identity.
      const detached = parent.api.chat.subagents?.some(row => window.YAAMChatSubagents.same(row, latest));
      if ((latest.hidden || detached) && !fullSource && window.YAAM.loadHistorySearchSource) {
        for (const agentId of window.YAAMChatSubagents.idsOf(latest)) {
          if (await helper.identity(parent.id, agentId) !== id) continue;
          const source = await window.YAAM.loadHistorySearchSource(parent.id, { agentId, chatId: id });
          if (source?.ok && source.item) {
            latest = { ...source.item, ...latest, input: source.item.input ?? latest.input,
              output: source.item.output ?? latest.output, messages: source.item.messages ?? latest.messages };
          }
          break;
        }
      }
      if (retired()) return null;
      if (record.subagentSource !== latest) {
        record.api.refreshSubagentOrigin(parent.api.chat, latest, { openingArchive: Boolean(latest.hidden) });
        record.subagentSource = latest;
      }
      if (fullSource) record.api.revealHistorySearchSource(fullSource);
      // Do not wait for linking metadata to finish before showing the child.
      // The ordinary save queue still owns its snapshot, flush and deletion.
      if (!latest.hidden && !deleting.has(parent.id) && !removed.has(parent.id) && item.continuationId !== id) {
        void parent.api.linkSubagentConversation(item, id).catch(error => parent.api.showError(error.message));
      }
      return record;
    })().finally(() => { openingSubagents.delete(id); openingSubagentParents.delete(id); }));
    const record = await openingSubagents.get(id);
    if (!record || token !== openToken || !target || !leaves().includes(target) || retired() || deletingArchives.has(parent.id)) return;
    mount(record, target, { focus: true });
    if (searchQuery) record.api.openSearch({ query: searchQuery, history: true, ignoreCase });
  }

  async function deleteCompletedSubagents(parent) {
    if (deletingArchives.has(parent.id) || deleting.has(parent.id) || removed.has(parent.id)) return;
    const agents = window.YAAMChatSubagents;
    if (!await window.YAAM?.confirm?.("Empty subagent archive", "Permanently delete all archived subagents and all their conversations and files? This cannot be undone.")) return;
    deletingArchives.add(parent.id);
    clearSubagentPreloads(parent.id);
    const frozen = [];
    try {
      // An already-opening continuation belongs to this transaction too.
      await Promise.allSettled([...openingSubagents].filter(([id]) => openingSubagentParents.get(id) === parent.id).map(([, pending]) => pending));
      const requested = agents.archiveForChat(parent.api.chat).filter(agents.archivedCompleted);
      if (!requested.length) return;
      // A grandchild may still be active after its intermediate pane was
      // evicted. Protect every busy loaded conversation; storage intersects
      // these identities with the selected, owned continuation tree.
      const protectedIds = [...records.values()].filter(record => !record.api.canDeleteArchivedContinuation).map(record => record.id);
      const belongs = record => {
        let origin = record.api.chat?.subagentOrigin;
        const seen = new Set();
        while (origin && !seen.has(origin.chatId)) {
          if (origin.chatId === parent.id) return requested.some(item => agents.same(item, origin));
          seen.add(origin.chatId);
          origin = records.get(origin.chatId)?.api.chat?.subagentOrigin;
        }
        return false;
      };
      for (const record of records.values()) if (belongs(record)) {
        if (!record.api.canDeleteArchivedContinuation) continue;
        frozen.push(record);
        deleting.add(record.id);
        record.api.freezeArchivedContinuation(true);
        await record.api.flushPendingState();
      }
      await parent.api.save();
      const result = await window.YAAM.deleteCompletedSubagents(parent.id,
        [...new Set(requested.flatMap(item => [...agents.idsOf(item)]))], protectedIds);
      if (!result?.ok) throw new Error([t(result?.errorKey || "Could not delete completed subagents."),
        result?.nativeCleanupPending && result?.detail ? t(result.detail) : ""].filter(Boolean).join(" "));
      parent.api.applySubagentDeletion(result);
      forgetSubagentPanes(parent, result.continuationIds || []);
      await refreshHistory();
    } finally {
      for (const record of frozen) {
        deleting.delete(record.id);
        if (records.has(record.id)) record.api.freezeArchivedContinuation(false);
      }
      deletingArchives.delete(parent.id);
    }
  }

  function forgetSubagentPanes(parent, ids) {
    clearSubagentPreloads(parent.id);
    historyCache.invalidate(parent.id);
    for (const id of ids) {
      historyCache.invalidate(id);
      clearSubagentPreloads(id);
      subagentPreloads.delete(id);
      nativeTaskUpdates.delete(id);
      removed.add(id);
      selectedIds.delete(id);
      const record = records.get(id);
      if (!record) continue;
      const target = leafFor(record);
      if (target && leaves().length > 1) closePane(record);
      else if (target) mount(parent, target, { focus: true });
      record.api.destroy({ retired: true });
      records.delete(id); record.root.remove();
    }
  }

  function closePane(record) {
    const target = leafFor(record);
    if (!target || leaves().length < 2) return;
    beginOpen();
    record.api.hide();
    panes.close(target);
    schedulePrune();
    if (active === record) activate(leaves()[0].record, { focus: true });
  }

  function refreshBroadcastUi() {
    for (const record of records.values()) record.api.refreshBroadcast?.();
  }

  function updateSelectButton() {
    if (deleteSelectedButton) {
      deleteSelectedButton.hidden = !selecting;
      deleteSelectedButton.disabled = deletingSelected || (!selectedIds.size && !selectedFolders.size);
      label(deleteSelectedButton, t(selectedFolders.size ? "Delete selected items" : "Delete selected chats"));
    }
    if (newButton) label(newButton, t("New chat"));
    if (newFolderButton) label(newFolderButton, t("New folder"));
    if (!selectButton) return;
    selectButton.disabled = deletingSelected || (!selecting && !historyItems.length && !folders.length);
    selectButton.setAttribute("aria-pressed", String(selecting));
    const key = selecting ? "Done selecting chats" : "Select chats";
    label(selectButton, t(key));
  }

  function setSelecting(on) {
    selecting = Boolean(on);
    if (!selecting) { selectedIds.clear(); selectedFolders.clear(); }
    history?.classList.toggle("is-selecting", selecting);
    updateSelectButton();
    highlightHistory();
    refreshBroadcastUi();
  }

  function toggleSelected(id) {
    if (!selecting || !id || deletingSelected || deleting.has(id)) return;
    if (selectedIds.has(id)) { selectedIds.delete(id); deselectAncestors(parentOfChat(id)); }
    else selectedIds.add(id);
    highlightHistory();
    refreshBroadcastUi();
  }

  function pruneSelection() {
    const known = new Set(historyItems.map(item => item.id));
    let changedSelection = false;
    for (const id of [...selectedIds]) {
      if (!known.has(id)) {
        selectedIds.delete(id);
        changedSelection = true;
      }
    }
    if (changedSelection) refreshBroadcastUi();
  }

  async function broadcastPrompt(payload, { sendAt } = {}) {
    if (deletingSelected) return { ok: false, failures: [] };
    const ids = [...selectedIds];
    if (!ids.length) return { ok: false, failures: [] };
    // The selection only chooses the destinations of this send: leave it at
    // once, not after every destination has loaded (a long chat takes time).
    setSelecting(false);
    const results = await Promise.allSettled(ids.map(async (id) => {
      try {
        const record = await getRecord(id);
        const result = sendAt
          ? record.api.scheduleBroadcast(payload, sendAt)
          : record.api.enqueueBroadcast(payload);
        if (!result?.ok) {
          const error = new Error(result?.errorKey || "Could not send the chat message.");
          error.id = id;
          error.errorKey = result?.errorKey || "Could not send the chat message.";
          throw error;
        }
        return id;
      } catch (error) {
        const failure = error && typeof error === "object" ? error : new Error(String(error || "Could not load chats."));
        failure.id = id;
        failure.errorKey = failure.errorKey || failure.message || "Could not load chats.";
        throw failure;
      }
    }));
    const failures = results.filter((item) => item.status === "rejected").map((item) => ({
      id: item.reason?.id,
      errorKey: item.reason?.errorKey || item.reason?.message || "Could not send the chat message.",
    }));
    // The chats that refused the message are selected again: the draft stays
    // in the composer to send it to them once more.
    const retry = failures.map(item => item.id).filter(id => id && !removed.has(id) && !deleting.has(id));
    if (retry.length && !deletingSelected) {
      for (const id of retry) selectedIds.add(id);
      setSelecting(true);
    }
    highlightHistory();
    void refreshHistory();
    return { ok: failures.length < ids.length, failures };
  }

  // After a broadcast that every selected chat accepted, the chat whose draft
  // it was is not kept in the history when it held nothing else: its pane
  // shows a new chat instead. A draft not sent (a crash, a refusal) remains.
  async function discardSentDraft(record, targets) {
    try {
      if (records.get(record.id) !== record || targets.includes(record.id)) return;
      // The first save of the draft may still be creating the chat on disk.
      await record.api.settleComposerState();
      if (records.get(record.id) !== record || removed.has(record.id) || deleting.has(record.id) ||
          parentOfChat(record.id) || !record.api.isDiscardableDraft) return;
      if (await removeChat(record.id, { discardDraft: true })) await refreshHistory();
    } catch (error) { active?.api.showError("Could not delete the chat.", error.message); }
  }

  function renderHistorySelection(row, selection) {
    const detail = row.querySelector(".chat-history-selection");
    if (!detail) return;
    const names = window.YAAMProviders.labels;
    const provider = typeof selection.provider === "string" ? selection.provider : "";
    const values = [Object.hasOwn(names, provider) ? t(names[provider]) : provider,
      typeof selection.model === "string" ? selection.model : "",
      typeof selection.effort === "string" ? selection.effort : ""].map(value => value || "—");
    const text = values.join(" · ");
    if (detail.textContent !== text) detail.textContent = text;
    detail.title = ["Provider", "Model", "Effort"].map((key, index) => `${t(key)}: ${values[index]}`).join("\n");
  }

  function beginOpen(id = "") {
    openingChatId = id === active?.id ? "" : id;
    syncCurrentHistoryRow();
    return ++openToken;
  }

  // Give the click immediate feedback independently of disk I/O, transcript
  // rendering and the batched update of history metadata.
  function syncCurrentHistoryRow() {
    const id = openingChatId || active?.id;
    const row = id ? historyList?.querySelector(`.chat-history-item[data-chat-id="${CSS.escape(id)}"]`) : null;
    if (currentHistoryRow && currentHistoryRow !== row) {
      currentHistoryRow.classList.remove("is-current");
      currentHistoryRow.removeAttribute("aria-busy");
    }
    currentHistoryRow = row;
    if (!row) return;
    row.classList.toggle("is-current", !openingChatId);
    if (openingChatId) row.setAttribute("aria-busy", "true");
    else row.removeAttribute("aria-busy");
  }

  function highlightHistory() {
    // A mount touches layout, focus and selection in the same task. Paint
    // their final state once, rather than walking the whole sidebar each time.
    if (historyHighlightPending) return;
    historyHighlightPending = true;
    queueMicrotask(() => { historyHighlightPending = false; paintHistoryHighlights(); });
  }

  function paintHistoryHighlights() {
    updateSelectButton();
    const visible = new Set(leaves().map(leaf => leaf.record.id));
    const items = new Map(historyItems.map(item => [item.id, item]));
    const folderCounts = new Map(folders.map(folder => [folder.id, { running: 0, total: 0, selectable: 0, selected: 0, unread: false }]));
    let runningCount = 0;
    const language = currentI18n()?.language;
    for (const row of historyList?.querySelectorAll(".chat-history-item") || []) {
      const selected = selecting && selectedIds.has(row.dataset.chatId);
      const api = records.get(row.dataset.chatId)?.api;
      const item = items.get(row.dataset.chatId);
      const running = Boolean(api?.isRunning);
      const unread = isUnread(row.dataset.chatId);
      if (running) runningCount++;
      const counts = folderCounts.get(row.dataset.parentFolder);
      if (counts) {
        counts.total++;
        if (running) counts.running++;
        if (unread) counts.unread = true;
        if (!row.hidden && !deleting.has(row.dataset.chatId)) {
          counts.selectable++;
          if (selected) counts.selected++;
        }
      }
      const failed = !running && Boolean(api ? api.isError : item?.error);
      const selection = api?.selection || item;
      const summary = historySummary(api, item);
      const state = [visible.has(row.dataset.chatId), selected,
        deletingSelected || deleting.has(row.dataset.chatId), running, failed, unread, selection?.provider,
        selection?.model, selection?.effort, language, summaryKey(summary)];
      const previous = historyHighlightStates.get(row);
      if (previous && state.every((value, index) => value === previous[index])) continue;
      historyHighlightStates.set(row, state);
      row.classList.toggle("is-open", visible.has(row.dataset.chatId));
      row.classList.toggle("is-selected", selected);
      const check = row.querySelector(".chat-history-check");
      if (check) {
        check.checked = selected;
        check.disabled = deletingSelected || deleting.has(row.dataset.chatId);
      }
      row.classList.toggle("is-running", running);
      row.classList.toggle("is-error", failed);
      row.classList.toggle("is-unread", unread);
      if (selection) renderHistorySelection(row, selection);
      const name = row.querySelector(".chat-history-title").textContent;
      const identity = row.querySelector(".chat-history-identity")?.textContent?.replace(/\s+/g, " ").trim();
      const identifier = row.querySelector(".chat-history-identifier")?.textContent;
      const selectionLabel = row.querySelector(".chat-history-selection")?.textContent;
      const stateLabel = renderHistoryState(row, summary);
      const description = [name, unread ? t("Unread reply") : "", item?.pinned ? t("Pinned chat") : "", identity || identifier, selectionLabel, stateLabel].filter(Boolean).join(" · ");
      const status = running ? t("Thinking...") : failed ? t("Execution failed.") : "";
      label(row.querySelector(".chat-history-open"), status ? `${description} · ${status}` : description);
    }
    if (historyRunningCount && historyRunningCount.value !== String(runningCount)) {
      historyRunningCount.value = String(runningCount);
      historyRunningCount.classList.toggle("is-running", runningCount > 0);
    }
    paintFolderHighlights(folderCounts, language);
  }

  // The work waiting in each chat, from its live pane or, for a chat not
  // opened in this window, from the counts listed with the history: an
  // unsent draft, queued and scheduled messages, open tasks and subagents.
  // Rows repaint on every streamed frame, so both are memoized by identity.
  const settledSummaries = new WeakMap();
  const summaryKeys = new WeakMap();
  function historySummary(api, item) {
    if (api) return api.stateSummary || {};
    if (!item) return {};
    // A chat without a pane in this window cannot be running anything.
    if (!settledSummaries.has(item)) settledSummaries.set(item, summaries?.settled(item.state) || {});
    return settledSummaries.get(item);
  }
  function summaryKey(summary) {
    if (!summaryKeys.has(summary)) summaryKeys.set(summary, summaries ? summaries.signature(summary) : "");
    return summaryKeys.get(summary);
  }
  function renderHistoryState(row, summary) {
    const box = row.querySelector(".chat-history-state");
    if (!box) return "";
    const parts = [];
    if (summary.draft) parts.push({ kind: "draft", label: t("Unsent draft") });
    if (summary.attachments) parts.push({ kind: "attachments", text: String(summary.attachments),
      label: t("Attachments: {count}", {count: summary.attachments}) });
    if (summary.kb) parts.push({ kind: "kb", text: String(summary.kb),
      label: t("Knowledge base items: {count}", {count: summary.kb}) });
    if (summary.queued) parts.push({ kind: "queue", text: String(summary.queued),
      label: t(summary.paused ? "Queued messages: {count} (paused)" : "Queued messages: {count}", { count: summary.queued }) });
    if (summary.scheduled) parts.push({ kind: "scheduled", text: String(summary.scheduled),
      label: t("Scheduled messages: {count}", { count: summary.scheduled }) });
    if (summary.tasks) parts.push({ kind: "tasks",
      text: `${summary.tasks.done}/${summary.tasks.total}`,
      label: t("Tasks completed: {done} of {total}", { done: summary.tasks.done, total: summary.tasks.total }) });
    const agents = summary.subagents;
    if (agents) parts.push({ kind: agents.running ? "subagents-running" : agents.failed ? "subagents-failed" : "subagents",
      text: `${agents.completed}/${agents.total}`,
      label: [t("Subagents completed successfully: {completed} of {total}", agents),
        agents.running ? t("Subagents running: {running} of {total}", agents) : "",
        agents.waiting ? t("Subagents waiting: {count}", { count: agents.waiting }) : "",
        agents.failed ? t("Subagents interrupted or failed: {count}", { count: agents.failed }) : ""].filter(Boolean).join(" · ") });
    box.replaceChildren(...parts.map(part => {
      const entry = document.createElement("span");
      entry.className = "chat-history-state-item";
      entry.dataset.kind = part.kind;
      entry.title = part.label;
      const icon = document.createElement("span");
      icon.className = "chat-history-state-icon";
      icon.setAttribute("aria-hidden", "true");
      entry.append(icon);
      if (part.text) {
        const count = document.createElement("span");
        count.className = "chat-history-state-count";
        count.textContent = part.text;
        entry.append(count);
      }
      return entry;
    }));
    box.hidden = parts.length === 0;
    return parts.map(part => part.label).join(" · ");
  }

  function folderChatIds(id) {
    return window.YAAMChatFolders?.descendantChatIds(folders, placements, id,
      historyItems.filter(item => !historySearch || historySearch.includes(item.id)).map(item => item.id)) || [];
  }

  function paintFolderHighlights(folderCounts, language) {
    // Children precede their parents in reverse DOM order, including collapsed branches.
    const rows = historyList?.querySelectorAll(".chat-history-folder-row") || [];
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index];
      const counts = folderCounts.get(row.dataset.folderId);
      if (!counts) continue;
      const parent = folderCounts.get(row.dataset.parentFolder);
      if (parent) {
        parent.total += counts.total;
        parent.running += counts.running;
        parent.selectable += counts.selectable;
        parent.selected += counts.selected;
        parent.unread ||= counts.unread;
      }
      const all = selecting && selectedFolders.has(row.dataset.folderId);
      const partial = !all && Boolean(counts.selected || counts.folderSelected);
      if (parent && (all || partial)) parent.folderSelected = true;
      const state = [all, partial, deletingSelected, counts.selectable, language, counts.running, counts.total, counts.unread];
      const previous = historyHighlightStates.get(row);
      if (previous && state.every((value, index) => value === previous[index])) continue;
      historyHighlightStates.set(row, state);
      row.classList.toggle("is-selected", all);
      row.classList.toggle("is-running", counts.running > 0);
      row.classList.toggle("is-unread", counts.unread);
      const badge = row.querySelector(".chat-history-running-count");
      badge.classList.toggle("is-running", counts.running > 0);
      badge.textContent = String(counts.running);
      row.querySelector(".chat-history-folder-total").textContent = String(counts.total);
      const name = row.querySelector(".chat-history-folder-name").textContent;
      const title = counts.unread ? `${name} · ${t("Unread reply")}` : name;
      label(row.querySelector(".chat-history-folder-open"),
        `${title} · ${t("Chats responding")}: ${counts.running} · ${t("Total chats")}: ${counts.total}`);
      const check = row.querySelector(".chat-history-check");
      if (check) {
        check.checked = all;
        check.indeterminate = partial;
        check.disabled = deletingSelected;
      }
    }
  }

  function deselectAncestors(id) {
    while (id) {
      selectedFolders.delete(id);
      id = folders.find(folder => folder.id === id)?.parentId;
    }
  }

  function toggleFolderSelection(id) {
    if (!selecting || deletingSelected) return;
    const ids = folderChatIds(id).filter(chatId => !deleting.has(chatId));
    const clear = selectedFolders.has(id);
    const tree = window.YAAMChatFolders.descendantIds({ folders }, id);
    tree.add(id);
    for (const folderId of tree) {
      if (clear) selectedFolders.delete(folderId);
      else selectedFolders.add(folderId);
    }
    if (clear) deselectAncestors(id);
    for (const chatId of ids) {
      if (clear) selectedIds.delete(chatId);
      else selectedIds.add(chatId);
    }
    highlightHistory();
    refreshBroadcastUi();
  }

  function historySnapshot() {
    return JSON.stringify({
      items: historyItems.map(({ cacheVersion, cacheBytes, ...item }) => item),
      folders,
      placements,
    });
  }

  function parentOfChat(id) {
    const parent = placements[id] || "";
    return parent && folders.some(folder => folder.id === parent) ? parent : "";
  }

  function sortHistoryFolders() {
    if (!folders.length) return;
    const activity = window.YAAMChatFolders.activityByFolder(folders, placements, historyItems, historyActivity);
    folders.sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true)
      || activity.get(b.id) - activity.get(a.id)
      || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  function historyTree() {
    const levels = new Map([["", { chats: [], folders: [] }]]);
    for (const folder of folders) levels.set(folder.id, { chats: [], folders: [] });
    for (const folder of folders) (levels.get(folder.parentId) || levels.get("")).folders.push(folder);
    for (const chat of historyItems) (levels.get(placements[chat.id]) || levels.get("")).chats.push(chat);
    return levels;
  }

  function rowContentChanged(row, state) {
    const previous = historyRowContents.get(row);
    if (previous && state.every((value, i) => previous[i] === value)) return false;
    historyRowContents.set(row, state);
    historyHighlightStates.delete(row);
    return true;
  }

  function renderFolder(folder, block, levels) {
    const id = folder.id;
    if (!block) {
      block = document.createElement("div");
      block.className = "chat-history-folder";
      block.dataset.folderId = id;
      block.innerHTML = `
        <div class="chat-history-folder-row">
          <input type="checkbox" class="checkbox checkbox-xs chat-history-check">
          <button type="button" class="chat-history-folder-toggle hover-relief"><span class="chat-history-folder-chevron" aria-hidden="true"></span></button>
          <button type="button" class="chat-history-avatar hover-relief"></button>
          <button type="button" class="chat-history-folder-open" draggable="true">
            <span class="chat-history-folder-name"></span>
            <span class="ml-auto inline-flex shrink-0 items-center gap-1 text-xs font-semibold tabular-nums" aria-hidden="true">
              <span class="chat-history-running-count">0</span> / <span class="chat-history-folder-total">0</span>
            </span>
          </button>
          <button type="button" class="chat-history-pin hover-relief"><span class="chat-history-pin-icon" aria-hidden="true"></span></button>
          <button type="button" class="chat-history-rename hover-relief"><span class="chat-history-rename-icon" aria-hidden="true"></span></button>
          <button type="button" class="chat-history-delete hover-relief"><span class="chat-history-delete-icon" aria-hidden="true"></span></button>
        </div>
        <div class="chat-history-folder-children"></div>`;
      const row = block.firstElementChild;
      row.dataset.folderId = id;
      row.dataset.parentFolder = folder.parentId || "";
      row.querySelector(".chat-history-check").addEventListener("change", () => toggleFolderSelection(id));
      row.querySelector(".chat-history-folder-toggle").addEventListener("click", () => toggleFolderExpanded(id));
      const avatar = row.querySelector(".chat-history-avatar");
      avatar.addEventListener("click", () => folderAvatarPicker.open(id, avatar.textContent, avatar));
      row.querySelector(".chat-history-folder-open").addEventListener("click", () => {
        if (selecting) toggleFolderSelection(id);
        else toggleFolderExpanded(id);
      });
      row.querySelector(".chat-history-pin").addEventListener("click", () => toggleFolderPinned(id));
      const rename = row.querySelector(".chat-history-rename");
      rename.addEventListener("click", () => openFolderDialog({ mode: "rename", id,
        name: row.querySelector(".chat-history-folder-name").textContent, opener: rename }));
      row.querySelector(".chat-history-delete").addEventListener("click", () => deleteFolder(id));
    }
    const row = block.firstElementChild;
    const pinDisabled = pinningFolders.has(id) || deletingSelected;
    if (rowContentChanged(row, [folder.name, folder.avatarEmoji, folder.pinned, pinDisabled, deletingSelected])) {
      const text = folder.name || t("Folder");
      row.classList.toggle("is-pinned", folder.pinned === true);
      label(row.querySelector(".chat-history-check"), text);
      const avatar = row.querySelector(".chat-history-avatar");
      avatar.textContent = window.YAAMChatAvatar.normalizeAvatarEmoji(folder.avatarEmoji) || "";
      avatar.disabled = deletingSelected;
      label(avatar, `${t("Change folder avatar")}: ${text}`);
      row.querySelector(".chat-history-folder-name").textContent = text;
      const pin = row.querySelector(".chat-history-pin");
      pin.setAttribute("aria-pressed", String(folder.pinned === true));
      pin.disabled = pinDisabled;
      label(pin, t(folder.pinned ? "Unpin folder" : "Pin folder"));
      for (const [selector, key] of [[".chat-history-rename", "Rename folder"], [".chat-history-delete", "Delete"]]) {
        const button = row.querySelector(selector);
        button.disabled = deletingSelected;
        label(button, t(key));
      }
    }
    renderHistoryLevel(block.lastElementChild, id, levels);
    return block;
  }

  let primaryFolders;
  function renderHistoryLevel(container, parentId, levels) {
    if (!container) return;
    const existing = new Map();
    for (const child of container.children) {
      const key = child.dataset.chatId ? "chat:" + child.dataset.chatId : "folder:" + child.dataset.folderId;
      existing.set(key, child);
    }
    const ordered = [];
    const {chats, folders: nested} = levels.get(parentId);
    for (const pinned of [true, false]) {
      for (const item of chats) {
        if ((item.pinned === true) !== pinned) continue;
        const key = "chat:" + item.id;
        ordered.push(renderChatItem(item, parentId, existing.get(key)));
        existing.delete(key);
      }
      for (const folder of nested) {
        if ((folder.pinned === true) !== pinned) continue;
        const key = "folder:" + folder.id;
        ordered.push(renderFolder(folder, existing.get(key), levels));
        existing.delete(key);
      }
    }
    if (primaryFolders) {
      const primary = node => node.dataset.chatId ? historySearch.primary(node.dataset.chatId) : primaryFolders.get(node.dataset.folderId);
      ordered.sort((a, b) => Number(primary(b)) - Number(primary(a)));
    }
    // A stationary pointer and an in-flight click both belong to a DOM node.
    // Leave siblings in place, even when the catalog refreshes between input events.
    for (const obsolete of existing.values()) obsolete.remove();
    let next = container.firstElementChild;
    for (const node of ordered) {
      if (node === next) next = next.nextElementSibling;
      else if (node.parentNode === container) container.moveBefore(node, next);
      else container.insertBefore(node, next);
    }
  }

  function applyHistoryFilter() {
    const searching = historySearch?.active;
    let visible = 0;
    const visibleFolders = new Set(), folderIndex = new Map(folders.map(f => [f.id, f]));
    for (const row of historyList?.querySelectorAll(".chat-history-item") || []) {
      row.hidden = searching && !historySearch.includes(row.dataset.chatId);
      if (!row.hidden) { visible++; visibleFolders.add(row.dataset.parentFolder); }
    }
    for (const block of [...(historyList?.querySelectorAll(".chat-history-folder") || [])].reverse()) {
      const folder = folderIndex.get(block.dataset.folderId);
      block.hidden = Boolean(searching && !visibleFolders.has(block.dataset.folderId));
      if (!block.hidden) visibleFolders.add(folder?.parentId);
      const collapsed = !searching && folder?.expanded === false;
      block.classList.toggle("is-collapsed", collapsed);
      const toggle = block.querySelector(".chat-history-folder-toggle");
      toggle?.setAttribute("aria-expanded", String(!collapsed));
      if (toggle) { toggle.disabled = Boolean(searching); label(toggle, t(collapsed ? "Expand folder" : "Collapse folder")); }
    }
    historyList?.setAttribute("aria-busy", String(Boolean(searching && historySearch.busy)));
    historyEmpty?.classList.toggle("hidden", searching ? visible > 0 || historySearch.busy : historyItems.length > 0 || folders.length > 0);
    if (historyEmpty) {
      const key = searching ? "No matching chats." : "No chats yet.";
      historyEmpty.dataset.i18n = key; historyEmpty.textContent = t(key);
    }
    // A result disappearing must not remain a hidden broadcast/delete target.
    let selectionChanged = false;
    if (searching) for (const id of selectedIds) if (!historySearch.includes(id)) { selectedIds.delete(id); selectionChanged = true; }
    if (selectionChanged) refreshBroadcastUi();
    updateSelectButton();
  }

  function renderHistory() {
    // Replacing the source node cancels a native drag. Apply catalog changes
    // after endDrag, including changes arriving while a folder is being dragged.
    if (draggedId || draggedFolderId) { highlightHistory(); return; }
    sortHistoryFolders();
    historyEmpty?.classList.toggle("hidden", historyItems.length > 0 || folders.length > 0);
    history?.classList.toggle("is-selecting", selecting);
    updateSelectButton();
    primaryFolders = historySearch?.active ? window.YAAMChatFolders.activityByFolder(folders, placements, historyItems,
      item => Number(historySearch.primary(item.id))) : null;
    renderHistoryLevel(historyList, "", historyTree());
    syncCurrentHistoryRow();
    applyHistoryFilter();
    highlightHistory();
  }

  function renderChatItem(item, parentId, row) {
    const id = item.id;
    if (!row) {
      row = document.createElement("div");
      row.className = "chat-history-item";
      row.dataset.chatId = id;
      row.dataset.parentFolder = parentId || "";
      row.innerHTML = `
        <input type="checkbox" class="checkbox checkbox-xs chat-history-check">
        <button type="button" class="chat-history-avatar hover-relief"></button>
        <button type="button" class="chat-history-open" draggable="true">
          <span class="chat-history-body">
            <span class="chat-history-title-line"><span class="chat-history-running" aria-hidden="true"></span><span class="chat-history-title"></span></span>
            <span class="chat-history-selection"></span>
            <span class="chat-history-state" hidden></span>
          </span>
        </button>
        <button type="button" class="chat-history-pin hover-relief"><span class="chat-history-pin-icon" aria-hidden="true"></span></button>
        <button type="button" class="chat-history-rename hover-relief"><span class="chat-history-rename-icon" aria-hidden="true"></span></button>
        <button type="button" class="chat-history-delete hover-relief"><span class="chat-history-delete-icon" aria-hidden="true"></span></button>`;
      row.querySelector(".chat-history-check").addEventListener("change", () => toggleSelected(id));
      const avatar = row.querySelector(".chat-history-avatar");
      avatar.addEventListener("click", () => avatarPicker.open(id, avatar.textContent, avatar));
      row.addEventListener("click", event => {
        if (event.target !== row && !event.target.closest(".chat-history-open")) return;
        if (selecting) toggleSelected(id);
        else openChat(id, { searchQuery: historySearch?.query, searchTarget: historySearch?.target(id), ignoreCase: historySearch?.ignoreCase });
      });
      row.querySelector(".chat-history-pin").addEventListener("click", () => togglePinned(id));
      const rename = row.querySelector(".chat-history-rename");
      rename.addEventListener("click", () => openRenameChat(id, row.querySelector(".chat-history-title").textContent, rename));
      row.querySelector(".chat-history-delete").addEventListener("click", () => deleteChat(id));
    }
    const avatarDisabled = deleting.has(id) || deletingSelected;
    const pinDisabled = pinning.has(id) || deleting.has(id);
    if (!rowContentChanged(row, [item.title, item.avatarEmoji, item.identifierLabel, item.identifierColor,
      item.pinned, avatarDisabled, pinDisabled])) return row;
    const text = item.title || t("Chat");
    row.classList.toggle("is-pinned", item.pinned === true);
    const heading = row.querySelector(".chat-history-title");
    if (heading.textContent !== text) heading.textContent = text;
    label(row.querySelector(".chat-history-check"), text);
    const avatar = row.querySelector(".chat-history-avatar");
    avatar.textContent = window.YAAMChatAvatar.normalizeAvatarEmoji(item.avatarEmoji) || "";
    avatar.disabled = avatarDisabled;
    label(avatar, `${t("Change chat avatar")}: ${text}`);
    let indicator = row.querySelector(".chat-history-pinned-icon");
    if (item.pinned) {
      if (!indicator) {
        indicator = document.createElement("span");
        indicator.className = "chat-history-pinned-icon";
        indicator.setAttribute("aria-hidden", "true");
        heading.after(indicator);
      }
      indicator.title = t("Pinned chat");
    } else indicator?.remove();
    let identity = row.querySelector(".chat-history-identity");
    if (item.identifierLabel) {
      if (!identity) {
        identity = document.createElement("span");
        identity.className = "chat-history-identity";
        identity.innerHTML = '<span class="chat-history-id-label"></span><span class="chat-history-identifier"></span>';
        row.querySelector(".chat-history-selection").before(identity);
      }
      identity.firstElementChild.textContent = t("Chat ID:");
      const identifier = identity.lastElementChild;
      identifier.textContent = item.identifierLabel;
      identifier.title = item.identifierLabel;
      identifier.style.color = identifierColors.normalizeIdentifierColor(item.identifierColor) || "";
      identity.title = `${t("Chat ID:")} @${item.identifierLabel}`;
    } else identity?.remove();
    const pin = row.querySelector(".chat-history-pin");
    pin.setAttribute("aria-pressed", String(item.pinned === true));
    pin.disabled = pinDisabled;
    label(pin, t(item.pinned ? "Unpin chat" : "Pin chat"));
    label(row.querySelector(".chat-history-rename"), t("Rename chat"));
    label(row.querySelector(".chat-history-delete"), t("Delete"));
    return row;
  }

  let identifierWarning = "";
  async function refreshHistory() {
    const token = ++historyToken;
    const folderPromise = window.YAAM?.listChatFolders
      ? Promise.resolve().then(() => window.YAAM.listChatFolders()).catch(() => ({ ok: false, errorKey: "Could not load chats." }))
      : Promise.resolve({ ok: true, folders: [], placements: {} });
    const [result, folderResult] = await Promise.all([window.YAAM?.listChats?.(), folderPromise]);
    if (token !== historyToken) return;
    if (result?.warningKey && result.warningKey !== identifierWarning) active?.api.showError(result.warningKey);
    identifierWarning = result?.warningKey || "";
    const wasReady = historyReady;
    historyExistingIds = result?.ok === true
      ? Array.isArray(result.existingIds) ? new Set(result.existingIds)
        : result.complete !== false ? new Set((result.chats || []).map(item => item.id)) : null
      : null;
    historyReady = historyExistingIds !== null;
    const existence = historyExistingIds ? JSON.stringify([...historyExistingIds].sort()) : "";
    // A failed catalog request is not evidence that every chat was deleted.
    if (result?.ok) {
      if (result.projectKey) unreadPrefix = `YAAM.unread.${result.projectKey}.`;
      historyItems = [...(result.chats || [])].filter(item => !item.subagentOrigin).sort(compareHistory);
      for (const item of historyItems) {
        const {id} = item;
        const pending = pendingReceipts.get(id);
        if (pending) {
          if (pending.failed) storeUnread(id, pending.unread);
          continue;
        }
        let unread = item.unread;
        if (typeof unread !== "boolean") {
          try { unread = localStorage.getItem(unreadPrefix + id) === "1"; } catch { unread = false; }
          if (unread) storeUnread(id, !records.has(id) || !readingPane(records.get(id)));
        }
        unreadByChat.set(id, pendingReceipts.get(id)?.unread ?? unread);
      }
      const total = String(historyItems.length);
      if (historyTotalCount.value !== total) historyTotalCount.value = total;
    }
    if (folderResult?.ok) {
      // The folder read can finish before the chat list. Keep clicks made
      // since that read until a refresh started after their save completed.
      for (const [id, edit] of folderExpansionEdits) {
        if (token > edit.ignoreReadsThrough) folderExpansionEdits.delete(id);
      }
      folders = (Array.isArray(folderResult.folders) ? folderResult.folders : []).map(folder => {
        const edit = folderExpansionEdits.get(folder.id);
        return edit ? { ...folder, expanded: edit.expanded } : folder;
      });
      placements = folderResult.placements && typeof folderResult.placements === "object" && !Array.isArray(folderResult.placements)
        ? folderResult.placements : {};
      folderLoadError = "";
    } else if (window.YAAM?.listChatFolders) {
      const key = folderResult?.errorKey || "Could not load chats.";
      if (key !== folderLoadError) {
        folderLoadError = key;
        active?.api.showError(key);
      }
    }
    sortHistoryFolders();
    historyCache.setCatalog(historyItems);
    historySearch?.setCatalog(historyItems);
    for (const id of selectedFolders) if (!folders.some(folder => folder.id === id)) selectedFolders.delete(id);
    pruneSelection();
    if (selecting && !historyItems.length && !folders.length) setSelecting(false);
    const appearance = historySnapshot();
    if (appearance !== historyAppearance || wasReady !== historyReady || existence !== historyExistence) {
      historyAppearance = appearance;
      historyExistence = existence;
      if (!draggedId && !draggedFolderId) renderHistory();
      for (const record of records.values()) record.api.refreshContacts();
    } else highlightHistory();
    preloadHistory();
    armScheduledChats();
  }

  let mailRefresh = Promise.resolve();
  async function refreshCorrespondence() {
    if (!window.YAAM?.listChatMessages) return;
    mailRefresh = mailRefresh.catch(() => {}).then(async () => {
      const result = await window.YAAM.listChatMessages();
      if (!result?.ok) { active?.api.showError(result?.errorKey || "Could not load chat messages."); return; }
      for (const record of records.values()) record.api.receiveCorrespondence(result.transfers || []);
    });
    return mailRefresh;
  }

  async function receiveChatMessage(transfer) {
    if (!transfer?.id || removed.has(transfer.targetId) || deleting.has(transfer.targetId)) return;
    historySearch?.refresh(transfer.sourceId);
    historySearch?.refresh(transfer.targetId);
    const target = records.get(transfer.targetId);
    if (!target || !readingPane(target)) setUnread(transfer.targetId, true);
    historyCache.invalidate(transfer.sourceId);
    historyCache.invalidate(transfer.targetId);
    try {
      // Capture the sender's live transcript position before loading a closed recipient.
      records.get(transfer.sourceId)?.api.receiveCorrespondence([transfer], { liveId: transfer.id });
      const recipient = target || await getRecord(transfer.targetId);
      recipient.api.receiveCorrespondence([transfer], { liveId: transfer.id, resumeNew: !target });
      await refreshHistory();
    } catch (error) {
      (records.get(transfer.sourceId) || active)?.api.showError("Could not receive the chat message.", error.message);
    }
  }

  const renameDialog = document.getElementById("chat-rename-dialog");
  const avatarPicker = window.YAAMChatAvatarPicker.create({
    async save(id, avatarEmoji) {
      if (removed.has(id) || deleting.has(id)) return { ok: false };
      const result = await window.YAAM?.setChatAvatar?.(id, avatarEmoji);
      if (!result?.ok) return result;
      historyCache.invalidate(id);
      const chat = records.get(id)?.api.chat;
      if (chat) chat.avatarEmoji = result.avatarEmoji;
      await refreshHistory();
      return result;
    },
    onClose({ id, opener }) {
      const row = [...historyList.querySelectorAll(".chat-history-item")].find(item => item.dataset.chatId === id);
      (opener?.isConnected ? opener : row?.querySelector(".chat-history-avatar"))?.focus({ preventScroll: true });
    },
  });
  const folderAvatarPicker = window.YAAMChatAvatarPicker.create({
    copy: { title: "Folder avatar", error: "Could not save the folder avatar." },
    async save(id, avatarEmoji) {
      const result = await window.YAAM?.setChatFolderAvatar?.(id, avatarEmoji);
      if (!result?.ok) return result || { ok: false, errorKey: "Could not save the folder avatar." };
      await refreshHistory();
      return result;
    },
    onClose({ id, opener }) {
      const row = historyList?.querySelector(`.chat-history-folder-row[data-folder-id="${CSS.escape(id)}"]`);
      (opener?.isConnected ? opener : row?.querySelector(".chat-history-avatar"))?.focus({ preventScroll: true });
    },
  });
  const folderDialog = document.getElementById("chat-folder-dialog");
  const folderForm = document.getElementById("chat-folder-form");
  const folderNameInput = document.getElementById("chat-folder-name");
  const folderNameError = document.getElementById("chat-folder-error");
  const folderNameConfirm = document.getElementById("chat-folder-confirm");
  const folderNameCancel = document.getElementById("chat-folder-cancel");
  const folderDialogTitle = document.getElementById("chat-folder-dialog-title");
  const historyMenu = document.getElementById("chat-history-menu");
  let folderDialogState = null;
  let historyMenuTarget = "";
  function folderDialogError(key = "") {
    if (!folderNameError) return;
    folderNameError.textContent = key ? t(key) : "";
    folderNameError.hidden = !key;
    folderNameInput?.setAttribute("aria-invalid", String(Boolean(key)));
  }
  function folderDialogBusy(busy) {
    for (const control of [folderNameInput, folderNameConfirm, folderNameCancel]) if (control) control.disabled = busy;
    folderForm?.setAttribute("aria-busy", String(busy));
  }
  function openFolderDialog({ mode, parentId = "", id = "", name = "", opener = null }) {
    if (!folderDialog || folderDialogState?.pending) return;
    folderDialogState = { mode, parentId, id, name, opener, pending: false };
    if (folderDialogTitle) folderDialogTitle.textContent = t(mode === "rename" ? "Rename folder" : "New folder");
    if (folderNameConfirm) folderNameConfirm.textContent = t(mode === "rename" ? "Save" : "Create");
    if (folderNameInput) folderNameInput.value = name;
    folderDialogError();
    folderDialogBusy(false);
    folderDialog.showModal();
    folderNameInput?.focus();
    folderNameInput?.select();
  }
  folderNameInput?.addEventListener("input", () => folderDialogError());
  folderNameCancel?.addEventListener("click", () => { if (!folderDialogState?.pending) folderDialog.close(); });
  folderDialog?.addEventListener("cancel", event => { if (folderDialogState?.pending) event.preventDefault(); });
  folderDialog?.querySelector(".modal-backdrop")?.addEventListener("submit", event => { if (folderDialogState?.pending) event.preventDefault(); });
  folderDialog?.addEventListener("close", () => {
    if (folderDialog.open) return;
    const state = folderDialogState;
    folderDialogState = null;
    if (!state) return;
    const row = state.id ? historyList?.querySelector(`.chat-history-folder-row[data-folder-id="${CSS.escape(state.id)}"]`) : null;
    const opener = state.opener?.isConnected ? state.opener : row?.querySelector(".chat-history-folder-open") || newFolderButton;
    (history.classList.contains("is-collapsed") ? historyExpand : opener)?.focus({ preventScroll: true });
  });
  folderForm?.addEventListener("submit", async event => {
    event.preventDefault();
    const state = folderDialogState;
    if (!state || state.pending) return;
    const name = window.YAAMChatFolders?.normalizeName(folderNameInput.value);
    if (!name) { folderDialogError("Enter a folder name."); folderNameInput.focus(); return; }
    state.pending = true;
    folderDialogBusy(true);
    folderDialogError();
    const failure = state.mode === "rename" ? "Could not rename the folder." : "Could not create the folder.";
    try {
      const result = state.mode === "rename"
        ? await window.YAAM?.renameChatFolder?.(state.id, name)
        : await window.YAAM?.createChatFolder?.(name, state.parentId);
      if (!result?.ok) { folderDialogError(result?.errorKey || failure); return; }
      await refreshHistory();
      if (folderDialogState === state) folderDialog.close();
    } catch { if (folderDialogState === state) folderDialogError(failure); }
    finally {
      state.pending = false;
      if (folderDialogState === state) { folderDialogBusy(false); if (folderDialog.open) folderNameInput.focus(); }
    }
  });
  function hideHistoryMenu() {
    historyMenu?.classList.add("hidden");
    historyMenuTarget = "";
  }
  document.getElementById("chat-history-content")?.addEventListener("contextmenu", event => {
    if (!historyMenu || event.target.closest(".chat-history-head")) return;
    event.preventDefault();
    event.stopPropagation();
    document.querySelectorAll(".workflow-menu").forEach(item => item.classList.add("hidden"));
    const chat = event.target.closest(".chat-history-item");
    const folder = event.target.closest(".chat-history-folder");
    const row = chat || folder?.firstElementChild;
    historyMenuTarget = chat ? `.chat-history-item[data-chat-id="${CSS.escape(chat.dataset.chatId)}"]`
      : folder ? `.chat-history-folder-row[data-folder-id="${CSS.escape(folder.dataset.folderId)}"]` : "";
    const busy = row?.querySelector(".chat-history-check").disabled;
    for (const button of historyMenu.querySelectorAll("[data-history-action]")) {
      const action = button.dataset.historyAction;
      button.classList.toggle("hidden", action === "create" ? Boolean(row) : !row);
      if (!row || action === "create") continue;
      const control = row.querySelector(`.chat-history-${action}`);
      button.disabled = busy || control.disabled;
      if (action === "pin") {
        const label = button.querySelector("[data-i18n]");
        label.dataset.i18n = control.getAttribute("aria-pressed") === "true" ? "Unpin" : "Pin";
        label.textContent = t(label.dataset.i18n);
      }
    }
    historyMenu.classList.remove("hidden");
    const rect = historyMenu.getBoundingClientRect();
    historyMenu.style.left = `${Math.max(8, Math.min(event.clientX, innerWidth - rect.width - 8))}px`;
    historyMenu.style.top = `${Math.max(8, Math.min(event.clientY, innerHeight - rect.height - 8))}px`;
  });
  historyMenu?.addEventListener("click", event => {
    const button = event.target.closest("[data-history-action]");
    if (!button || button.disabled) return;
    const action = button.dataset.historyAction;
    const target = historyMenuTarget;
    hideHistoryMenu();
    if (action === "create" && !target) openFolderDialog({ mode: "create", opener: newFolderButton });
    else if (target) historyList?.querySelector(target)?.querySelector(`.chat-history-${action}`)?.click();
  });
  historyList?.addEventListener("scroll", hideHistoryMenu, { passive: true });
  async function toggleFolderPinned(id) {
    if (pinningFolders.has(id) || deletingSelected) return;
    const folder = folders.find(item => item.id === id);
    if (!folder) return;
    const restoreFocus = document.activeElement?.classList.contains("chat-history-pin")
      && document.activeElement.closest(".chat-history-folder-row")?.dataset.folderId === id;
    pinningFolders.add(id);
    renderHistory();
    try {
      const result = await window.YAAM?.setChatFolderPinned?.(id, folder.pinned !== true);
      if (!result?.ok) {
        active?.api.showError(result?.errorKey || "Could not save the folder.");
        return;
      }
      await refreshHistory();
    } catch (error) { active?.api.showError("Could not save the folder.", error.message); }
    finally {
      pinningFolders.delete(id);
      renderHistory();
      if (restoreFocus && document.activeElement === document.body) {
        historyList?.querySelector(`.chat-history-folder-row[data-folder-id="${CSS.escape(id)}"] .chat-history-pin`)
          ?.focus({ preventScroll: true });
      }
    }
  }
  async function toggleFolderExpanded(id) {
    if (historySearch?.active) return;
    const folder = folders.find(item => item.id === id);
    if (!folder) return;
    const expanded = folder.expanded === false;
    const edit = { expanded, ignoreReadsThrough: Infinity };
    folderExpansionEdits.set(id, edit);
    folder.expanded = expanded;
    historyAppearance = historySnapshot();
    renderHistory();
    const opener = historyList?.querySelector(`.chat-history-folder-row[data-folder-id="${CSS.escape(id)}"] .chat-history-folder-toggle`);
    opener?.focus({ preventScroll: true });
    let result;
    try {
      result = await window.YAAM?.setChatFolderExpanded?.(id, expanded);
    } catch (error) {
      result = { ok: false, detail: error.message };
    }
    if (folderExpansionEdits.get(id) !== edit) return;
    if (!result?.ok) {
      folderExpansionEdits.delete(id);
      active?.api.showError(result?.errorKey || "Could not save the folder.", result?.detail);
      await refreshHistory();
      return;
    }
    edit.ignoreReadsThrough = historyToken;
  }
  async function deleteFolder(id) {
    if (deletingSelected) return;
    const tree = window.YAAMChatFolders.descendantIds({ folders }, id);
    tree.add(id);
    await deleteHistoryItems([], tree);
  }

  async function deleteHistoryItems(chatIds, folderIds) {
    const ids = new Set(chatIds);
    for (const [chatId, folderId] of Object.entries(placements)) {
      if (folderIds.has(folderId)) ids.add(chatId);
    }
    const message = folderIds.size ? "Delete the selected folders and all their contents, including chats?"
      : "Delete the selected chats?";
    deletingSelected = true;
    highlightHistory();
    refreshBroadcastUi();
    try {
      if (!await window.YAAM?.confirm?.("Delete", message)) return;
      let complete = true;
      for (const id of ids) if (!await removeChat(id)) complete = false;
      if (complete) {
        const depths = new Map(folders.map(folder => [folder.id, folder.parentId]));
        const depth = id => { let n = 0; while ((id = depths.get(id))) n++; return n; };
        for (const id of [...folderIds].sort((a, b) => depth(b) - depth(a))) {
          const result = await window.YAAM.deleteChatFolder(id);
          if (!result?.ok) { active?.api.showError(result?.errorKey || "Could not delete the folder."); complete = false; break; }
          selectedFolders.delete(id);
        }
      }
      await refreshHistory();
      if (complete) setSelecting(false);
    } catch (error) { active?.api.showError("Could not delete the chat.", error.message); }
    finally { deletingSelected = false; highlightHistory(); refreshBroadcastUi(); }
  }
  async function moveHistoryItem(kind, id, parentId) {
    const parent = parentId || "";
    if (kind === "chat") {
      if (!id || deleting.has(id) || removed.has(id) || parentOfChat(id) === parent) return;
    } else {
      const folder = folders.find(item => item.id === id);
      if (!folder || (folder.parentId || "") === parent) return;
      if (!window.YAAMChatFolders?.canMoveFolder(folders, id, parent)) {
        active?.api.showError(parent && window.YAAMChatFolders.descendantIds({ folders, placements }, id).has(parent) || parent === id
          ? "A folder cannot contain itself." : "This folder is nested too deeply.");
        return;
      }
    }
    const failure = kind === "folder" ? "Could not move the folder." : "Could not move the chat.";
    try {
      const result = await window.YAAM?.moveChatFolderItem?.(kind, id, parent);
      if (!result?.ok) active?.api.showError(result?.errorKey || failure);
    } catch (error) { active?.api.showError(failure, error.message); }
    await refreshHistory();
  }
  const renameForm = document.getElementById("chat-rename-form");
  const renameInput = document.getElementById("chat-rename-input");
  const renameIdentifier = document.getElementById("chat-rename-identifier");
  const renameColor = document.getElementById("chat-rename-color");
  const renamePreview = document.getElementById("chat-rename-identifier-preview");
  const renameMessage = document.getElementById("chat-rename-error");
  const renameConfirm = document.getElementById("chat-rename-confirm");
  const renameCancel = document.getElementById("chat-rename-cancel");
  let renameState = null;
  const renameControl = name => name === "identifier" ? renameIdentifier : name === "identifierColor" ? renameColor : renameInput;
  function renameError(key = "", fieldName = "title") {
    renameMessage.textContent = key ? t(key) : "";
    renameMessage.hidden = !key;
    for (const control of [renameInput, renameIdentifier, renameColor]) {
      control.setAttribute("aria-invalid", String(Boolean(key) && control === renameControl(fieldName)));
    }
    if (renameState) renameState.errorField = fieldName;
  }
  function renderIdentifierPreview() {
    const text = renameIdentifier.value || t("Assigned at first message");
    renamePreview.textContent = text;
    renamePreview.title = text;
    renamePreview.setAttribute("aria-label", `${t("Identifier preview")}: ${text}`);
    renamePreview.style.color = identifierColors.normalizeIdentifierColor(renameColor.value) || "";
  }
  function renameBusy(busy) {
    renameInput.disabled = renameIdentifier.disabled = renameColor.disabled = renameConfirm.disabled = renameCancel.disabled = busy;
    renameForm.setAttribute("aria-busy", String(busy));
  }
  function openRenameChat(id, name, opener) {
    if (!renameDialog || renameState?.pending) return;
    const item = historyItems.find(item => item.id === id);
    const identifier = item?.identifierLabel || item?.identifier?.custom || "";
    const color = identifierColors.normalizeIdentifierColor(item?.identifierColor) || identifierColors.IDENTIFIER_COLORS[0];
    renameState = { id, opener, pending: false, identifier, color };
    renameInput.value = name;
    renameIdentifier.value = identifier;
    renameColor.value = color;
    renderIdentifierPreview();
    renameError(); renameBusy(false);
    renameDialog.showModal(); renameInput.focus(); renameInput.select();
  }
  renameInput?.addEventListener("input", () => renameError());
  renameIdentifier?.addEventListener("input", () => { renameError(); renderIdentifierPreview(); });
  renameColor?.addEventListener("input", () => { renameError(); renderIdentifierPreview(); });
  renameColor?.addEventListener("change", () => { renameError(); renderIdentifierPreview(); });
  renameCancel?.addEventListener("click", () => { if (!renameState?.pending) renameDialog.close(); });
  renameDialog?.addEventListener("cancel", event => { if (renameState?.pending) event.preventDefault(); });
  renameDialog?.querySelector(".modal-backdrop")?.addEventListener("submit", event => { if (renameState?.pending) event.preventDefault(); });
  renameDialog?.addEventListener("close", () => {
    if (renameDialog.open) return;
    const state = renameState; renameState = null;
    if (!state) return;
    const row = [...historyList.querySelectorAll(".chat-history-item")].find(item => item.dataset.chatId === state.id);
    const opener = state.opener?.isConnected ? state.opener : row?.querySelector(".chat-history-rename");
    (history.classList.contains("is-collapsed") ? historyExpand : opener || field(active, "chat-input"))?.focus({ preventScroll: true });
  });
  renameForm?.addEventListener("submit", async event => {
    event.preventDefault();
    const state = renameState;
    if (!state || state.pending) return;
    const rawTitle = renameInput.value, name = rawTitle.trim();
    if (!window.YAAMChatFolders.normalizeName(rawTitle)) {
      renameError("Enter a chat title."); renameInput.focus(); return;
    }
    const changes = {};
    if (!renameIdentifier.value || renameIdentifier.value !== state.identifier) {
      if (!/^[A-Za-z0-9]{1,50}$/.test(renameIdentifier.value)) {
        renameError("Use 1–50 letters (A–Z) or numbers for the chat identifier.", "identifier"); renameIdentifier.focus(); return;
      }
      changes.identifier = renameIdentifier.value;
    }
    const color = identifierColors.normalizeIdentifierColor(renameColor.value);
    if (!color) { renameError("Choose a valid identifier color.", "identifierColor"); renameColor.focus(); return; }
    if (color !== state.color) changes.identifierColor = color;
    state.pending = true; renameBusy(true); renameError();
    try {
      const result = Object.keys(changes).length
        ? await window.YAAM?.renameChat?.(state.id, name, changes)
        : await window.YAAM?.renameChat?.(state.id, name);
      if (!result?.ok) { renameError(result?.errorKey || "Could not rename the chat.", result?.errorField); return; }
      historyCache.invalidate(state.id);
      records.get(state.id)?.api.rename(result.title || name, result);
      await refreshHistory();
      if (renameState === state) renameDialog.close();
    } catch { if (renameState === state) renameError("Could not rename the chat."); }
    finally { state.pending = false; if (renameState === state) { renameBusy(false); if (renameDialog.open) renameControl(state.errorField).focus(); } }
  });

  async function togglePinned(id) {
    if (pinning.has(id) || deleting.has(id) || removed.has(id) || deletingSelected) return;
    const item = historyItems.find(item => item.id === id);
    if (!item) return;
    const restoreFocus = document.activeElement?.classList.contains("chat-history-pin")
      && document.activeElement.closest(".chat-history-item")?.dataset.chatId === id;
    pinning.add(id);
    renderHistory();
    try {
      const result = await window.YAAM?.setChatPinned?.(id, !item.pinned);
      if (!result?.ok) {
        active?.api.showError(result?.errorKey || "Could not save the chat.", result?.detail || "");
        return;
      }
      historyCache.invalidate(id);
      const chat = records.get(id)?.api.chat;
      if (chat) chat.pinned = result.pinned;
      await refreshHistory();
    } catch (error) { active?.api.showError("Could not save the chat.", error.message); }
    finally {
      pinning.delete(id);
      renderHistory();
      if (restoreFocus && document.activeElement === document.body) {
        [...historyList.querySelectorAll(".chat-history-item")].find(row => row.dataset.chatId === id)
          ?.querySelector(".chat-history-pin")?.focus({ preventScroll: true });
      }
    }
  }

  // A discarded draft (discardSentDraft) keeps its pane, with a new chat.
  async function removeChat(id, { discardDraft = false } = {}) {
    if (removed.has(id)) return true;
    if (deleting.has(id)) return false;
    if (openingChatId === id) beginOpen();
    deleting.add(id);
    historyCache.invalidate(id);
    const record = records.get(id);
    try {
      await Promise.allSettled([...openingSubagents].filter(([childId]) => openingSubagentParents.get(childId) === id).map(([, work]) => work));
      // A child uses an ordinary queue and CLI. Stop its work through the
      // same deletion handshake before removing the parent and its archive.
      for (const child of [...records.values()].filter(child => child.api?.chat?.subagentOrigin?.chatId === id)) {
        if (!await removeChat(child.id)) return false;
      }
      const result = record ? await record.api.deleteConversation({ saveDraft: !discardDraft }) : await window.YAAM?.deleteChat?.(id);
      if (!result?.ok) { (record && leafFor(record) ? record : active)?.api.showError(result?.errorKey || "Could not delete the chat.", result?.detail || ""); return false; }
      unreadByChat.delete(id);
      pendingReceipts.delete(id);
      selectedIds.delete(id);
      removed.add(id);
      if (record) {
        const target = leafFor(record);
        if (target && discardDraft) mount(createRecord(), target, { focus: active === record });
        else if (target && leaves().length > 1) closePane(record);
        else if (target) newChat();
        record.api.destroy();
        records.delete(id);
        record.root.remove();
      }
      return true;
    } catch (error) { active?.api.showError("Could not delete the chat.", error.message); return false; }
    finally { deleting.delete(id); }
  }

  async function deleteChat(id) {
    if (deletingSelected || deleting.has(id) || removed.has(id)) return;
    if (!await window.YAAM?.confirm?.("Delete", "Delete this chat?")) return;
    await removeChat(id);
    await refreshHistory();
  }

  async function deleteSelectedChats() {
    if (deletingSelected || !selecting || (!selectedIds.size && !selectedFolders.size)) return;
    await deleteHistoryItems(selectedIds, new Set(selectedFolders));
  }

  const clearPreview = panes.clearPreview;
  let historyDropHighlight = null;
  let historyDropElement = null;
  let historyDragPoint = null;
  let historyScrollFrame = 0;
  let historyScrollTime = 0;
  function clearDropHighlight() {
    if (historyDropHighlight === null) return;
    historyDropElement?.classList.remove(historyDropHighlight === "" ? "is-drop-root" : "is-drop-target");
    historyDropHighlight = null;
    historyDropElement = null;
  }
  function stopHistoryScroll() {
    cancelAnimationFrame(historyScrollFrame);
    historyScrollFrame = 0;
    historyScrollTime = 0;
    historyDragPoint = null;
  }
  function historyScrollSpeed() {
    if (!historyDragPoint || !historyList || (!draggedId && !draggedFolderId)) return 0;
    const rect = historyList.getBoundingClientRect();
    const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
    const { x, y } = historyDragPoint;
    // Include a little of the sidebar padding, so aiming at the edge is easy.
    if (!rect.width || bottom <= top || x < rect.left || x > rect.right || y < top - 24 || y > bottom + 24) return 0;
    const edge = Math.min(80, (bottom - top) / 3);
    const distance = y < top + edge ? y - top : y > bottom - edge ? bottom - y : edge;
    if (distance >= edge) return 0;
    const strength = Math.min(1, 1 - distance / edge);
    // Pixels/second, independent of display refresh rate and native dragover frequency.
    return (y < top + edge ? -1 : 1) * (80 + 820 * strength * strength);
  }
  function scrollHistoryDuringDrag(time) {
    historyScrollFrame = 0;
    const speed = historyScrollSpeed();
    if (!speed) { stopHistoryScroll(); return; }
    const before = historyList.scrollTop;
    const max = historyList.scrollHeight - historyList.clientHeight;
    if ((speed < 0 && before <= 0) || (speed > 0 && before >= max)) { stopHistoryScroll(); return; }
    const elapsed = Math.min(50, Math.max(0, time - historyScrollTime));
    historyScrollTime = time;
    historyList.scrollTop = Math.max(0, Math.min(max, before + speed * elapsed / 1000));
    // Rows move under a stationary pointer without another dragover event.
    const parent = historyDropParent(document.elementFromPoint(historyDragPoint.x, historyDragPoint.y));
    if (parent !== null && (!draggedFolderId || window.YAAMChatFolders?.canMoveFolder(folders, draggedFolderId, parent))) showDropHighlight(parent);
    else clearDropHighlight();
    historyScrollFrame = requestAnimationFrame(scrollHistoryDuringDrag);
  }
  function endDrag() {
    stopHistoryScroll();
    if (!draggedId && !draggedFolderId && !panes.previewPane) return;
    draggedId = "";
    draggedFolderId = "";
    clearDropHighlight();
    clearPreview();
    historyList?.classList.remove("is-dragging");
    view.classList.remove("is-dragging-chat");
    renderHistory();
  }
  function historyDropParent(target) {
    if (!target || !historyList || (target !== historyList && !historyList.contains(target))) return null;
    const row = target.closest(".chat-history-folder-row");
    if (row) return row.dataset.folderId || "";
    const chat = target.closest(".chat-history-item");
    if (chat) return chat.dataset.parentFolder || "";
    const block = target.closest(".chat-history-folder");
    if (block) return block.dataset.folderId || "";
    return "";
  }
  function showDropHighlight(parent) {
    if (historyDropHighlight === parent) return;
    clearDropHighlight();
    historyDropHighlight = parent;
    historyDropElement = parent
      ? historyList?.querySelector(`.chat-history-folder-row[data-folder-id="${CSS.escape(parent)}"]`)
      : historyList;
    historyDropElement?.classList.add(parent ? "is-drop-target" : "is-drop-root");
  }
  // Capture also covers non-droppable folders and the sidebar padding. Scroll
  // on animation frames, not the sparse events emitted by native HTML dragging.
  document.addEventListener("dragover", event => {
    if (!draggedId && !draggedFolderId) return;
    historyDragPoint = { x: event.clientX, y: event.clientY };
    if (!historyScrollSpeed()) { stopHistoryScroll(); return; }
    if (!historyScrollFrame) {
      historyScrollTime = performance.now();
      historyScrollFrame = requestAnimationFrame(scrollHistoryDuringDrag);
    }
  }, true);
  document.addEventListener("dragleave", event => {
    // Ignore transitions between rows (which also occur as the list scrolls).
    if (!event.relatedTarget && (event.target === document.documentElement ||
        event.clientX <= 0 || event.clientX >= innerWidth || event.clientY <= 0 || event.clientY >= innerHeight)) stopHistoryScroll();
  }, true);
  document.addEventListener("drop", stopHistoryScroll, true);
  document.addEventListener("drop", endDrag);
  document.addEventListener("visibilitychange", () => { if (document.hidden) endDrag(); });
  historyList?.addEventListener("dragstart", event => {
    const folderOpener = event.target.closest(".chat-history-folder-open");
    const opener = folderOpener ? null : event.target.closest(".chat-history-open");
    if (!folderOpener && !opener) return;
    if (!event.dataTransfer || selecting) {
      if (selecting) event.preventDefault();
      return;
    }
    // Like knowledge-base drags, this intentional drag must not reach the
    // global handler that cancels accidental dragging of the app's content.
    event.stopPropagation();
    if (folderOpener) {
      draggedId = "";
      draggedFolderId = folderOpener.closest(".chat-history-folder")?.dataset.folderId || "";
      if (!draggedFolderId) return;
      event.dataTransfer.setData(folderDragType, draggedFolderId);
      event.dataTransfer.effectAllowed = "move";
    } else {
      draggedFolderId = "";
      draggedId = opener.closest(".chat-history-item").dataset.chatId;
      event.dataTransfer.setData(dragType, draggedId);
      event.dataTransfer.effectAllowed = "copyMove";
      view.classList.add("is-dragging-chat");
    }
    historyList.classList.add("is-dragging");
  });
  historyList?.addEventListener("dragover", event => {
    const kind = draggedFolderId ? "folder" : draggedId ? "chat" : "";
    if (!kind) return;
    clearPreview();
    const parent = historyDropParent(event.target);
    const id = draggedFolderId || draggedId;
    if (parent === null || (kind === "folder" && !window.YAAMChatFolders?.canMoveFolder(folders, id, parent))) {
      clearDropHighlight();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    showDropHighlight(parent);
  });
  historyList?.addEventListener("dragleave", event => {
    if (!historyList.contains(event.relatedTarget)) clearDropHighlight();
  });
  historyList?.addEventListener("drop", async event => {
    const kind = draggedFolderId ? "folder" : draggedId ? "chat" : "";
    const id = draggedFolderId || draggedId;
    const parent = historyDropParent(event.target);
    if (!kind || !id || parent === null) return;
    if (kind === "folder" && !window.YAAMChatFolders?.canMoveFolder(folders, id, parent)) return;
    event.preventDefault();
    event.stopPropagation();
    endDrag();
    await moveHistoryItem(kind, id, parent);
  });
  view.addEventListener("dragover", event => {
    const record = forElement(event.target);
    if (!draggedId || !record || !event.dataTransfer?.types.includes(dragType)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    panes.showPreview(record, panes.edgeAt(record.root, event),
      t(leafFor(records.get(draggedId)) ? "Show open chat" : "Open chat here"));
  });
  view.addEventListener("dragleave", event => {
    if (!view.contains(event.relatedTarget)) clearPreview();
  });
  view.addEventListener("drop", async event => {
    const record = forElement(event.target);
    const id = draggedId;
    if (!id || !record || event.dataTransfer?.getData(dragType) !== id) { clearPreview(); return; }
    event.preventDefault(); event.stopPropagation();
    const edge = panes.edgeAt(record.root, event);
    const target = leafFor(record);
    endDrag();
    try {
      const incoming = await getRecord(id);
      if (!leaves().includes(target)) return;
      if (leafFor(incoming)) { activate(incoming, { focus: true }); return; }
      panes.split(target, incoming, edge);
      activate(incoming, { focus: true });
      incoming.api.show({ focus: true, resetDisclosures: true });
    } catch (error) { record.api.showError("Could not load chats.", error.message); }
  });
  document.addEventListener("dragend", endDrag);
  document.addEventListener("keydown", event => {
    if (!window.YAAMProjectSections.ownsKeys("chat")) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !event.isComposing &&
        event.key.toLowerCase() === "f" && !view.classList.contains("hidden") && view.getClientRects().length &&
        !document.querySelector("dialog[open]")) {
      event.preventDefault();
      active?.api.openSearch();
      return;
    }
    if (event.key === "Escape" && historyMenu && !historyMenu.classList.contains("hidden") && !event.defaultPrevented) {
      hideHistoryMenu();
      event.preventDefault();
    }
    if (event.key === "Escape" && (draggedId || draggedFolderId)) endDrag();
    for (const leaf of leaves()) leaf.record.api.onKeyDown(event);
    if (event.key === "Escape" && selecting && !deletingSelected && !draggedId && !draggedFolderId && !event.defaultPrevented &&
        !document.querySelector("dialog[open]")) {
      setSelecting(false);
    }
  });
  document.addEventListener("pointerdown", event => {
    if (historyMenu && !historyMenu.classList.contains("hidden") && !historyMenu.contains(event.target)) hideHistoryMenu();
    activate(forElement(event.target));
    for (const leaf of leaves()) leaf.record.api.onPointerDown(event);
  }, true);
  document.addEventListener("focusin", event => activate(forElement(event.target)));
  window.addEventListener("blur", () => { if (draggedId || draggedFolderId) endDrag(); });
  window.addEventListener("focus", acknowledgeVisibleReplies);
  document.addEventListener("visibilitychange", acknowledgeVisibleReplies);
  window.addEventListener("YAAM:language-changed", () => {
    historyAppearance = "";
    historyRowContents = new WeakMap();
    for (const record of records.values()) {
      syncTitle(record);
      record.api.refreshLanguage();
    }
    void refreshHistory();
  });
  historyExpand?.addEventListener("click", () => { history.classList.remove("is-collapsed"); newButton?.focus(); });
  selectButton?.addEventListener("click", () => {
    if (selectButton.disabled) return;
    setSelecting(!selecting);
  });
  deleteSelectedButton?.addEventListener("click", deleteSelectedChats);
  newButton?.addEventListener("click", newChat);
  newFolderButton?.addEventListener("click", () => openFolderDialog({ mode: "create", parentId: "", opener: newFolderButton }));
  window.YAAM?.onChatChunk?.(chunk => {
    if (chunk?.stream === "chat-message") { void receiveChatMessage(chunk.transfer); return; }
    for (const record of records.values()) record.api.onChunk(chunk);
  });
  window.YAAM?.onTypingHintsSettingsChanged?.(() => {
    for (const record of records.values()) record.api.refreshTypingHints?.();
  });

  const origin = element => forElement(element)?.api || active?.api;
  window.YAAMChat = {
    active: () => active?.api,
    forElement: element => forElement(element)?.api || null,
    forConversation: owner => records.get(typeof owner === "string" ? owner : owner?.id)?.api || null,
    conversationTitle(id) {
      const chat = records.get(id)?.api.chat || historyItems.find(item => item.id === id);
      return chat ? chat.title || chat.identifierLabel || t("New chat") : id;
    },
    activate: element => activate(forElement(element), { focus: false }),
    showError: (key, detail, element) => origin(element)?.showError(key, detail),
    codeTarget: element => origin(element)?.codeTarget(element),
    canDeleteMessage: element => origin(element)?.canDeleteMessage(element),
    deleteMessage: element => origin(element)?.deleteMessage(element),
    composeQuote: (text, element, options) => origin(element)?.composeQuote(text, element, options),
    composeFollowup: (text, element) => origin(element)?.composeFollowup(text),
    flushReadingPositions: () => Promise.all([...records.values()].map(record => record.api.flushReadingPosition())),
    flushPendingState({ closing = false } = {}) {
      if (closing) for (const record of records.values()) record.api.freezePending();
      return Promise.all([...records.values()].map(record => record.api.flushPendingState({ waitForTurn: !closing })));
    },
    cancelPendingClose() { for (const record of records.values()) record.api.cancelPendingClose(); },
    openChat: id => openChat(id),
    hide() { for (const leaf of leaves()) leaf.record.api.hide(); },
    show() {
      if (panes.isEmpty) { const record = createRecord(); panes.show(record); activate(record); }
      for (const leaf of leaves()) leaf.record.api.show({ focus: leaf.record === active, resetDisclosures: false });
      for (const leaf of leaves()) clearShownNotifications(leaf.record);
      refreshHistory();
      void refreshCorrespondence();
      for (const leaf of leaves()) label(leaf.record.root.querySelector(".chat-pane-close"), t("Close panel"));
      label(historyExpand, `${t("Open")}: ${t("History")}`);
      updateSelectButton();
    },
  };
  async function applyManagedChange(change) {
    if (!change || typeof change !== "object") return;
    const record = typeof change.id === "string" ? records.get(change.id) : null;
    if (change.action === "deleted" && change.kind === "chat" && change.id) {
      if (openingChatId === change.id) beginOpen();
      selectedIds.delete(change.id);
      removed.add(change.id);
      unreadByChat.delete(change.id);
      pendingReceipts.delete(change.id);
      const existing = records.get(change.id);
      if (existing) {
        const target = leafFor(existing);
        if (target && leaves().length > 1) closePane(existing);
        else if (target) newChat();
        existing.api.destroy();
        records.delete(change.id);
        existing.root.remove();
      }
    } else if (record && change.action === "title-summary") {
      if (!record.api.chat?.titleEdited) record.api.rename(change.title, { titleEdited: true });
    } else if (record && change.action === "appearance") {
      record.api.rename(change.title, { titleEdited: true });
      if (Object.hasOwn(change, "avatar")) record.api.setAvatarEmoji(change.avatar);
    } else if (record && change.action === "settings") {
      record.api.applySelection(change);
    } else if (record && change.action === "pinned") {
      const chat = record.api.chat;
      if (chat) chat.pinned = change.pinned === true;
    }
    if (typeof change.id === "string") historyCache.invalidate(change.id);
    await refreshHistory();
  }
  window.YAAM?.onChatManaged?.(async payload => {
    let result = { ok: true };
    try {
      if (payload?.type === "rdp-open") {
        result = window.YAAMChatRdp?.openActive(payload.chatId, true) || { ok: false, state: "page_unavailable" };
      } else if (payload?.type === "flush") {
        const record = records.get(payload.chatId);
        if (record?.api?.flushPendingState) await record.api.flushPendingState();
      } else if (payload?.type === "delete") {
        const ok = await removeChat(payload.chatId);
        if (!ok) result = { ok: false, error: "Could not delete the chat." };
        await refreshHistory();
      } else if (payload?.type === "apply") {
        await applyManagedChange(payload.change);
      }
    } catch {
      result = { ok: false, error: "Could not update the chat." };
    }
    window.YAAM.ackChatManaged?.(payload?.id, result);
  });
  // A click on the system notification of a chat (a finished response or a
  // request awaiting the person) brings that chat back; for a request, its
  // pending requests are scrolled into view.
  window.YAAM?.onOpenChat?.(async payload => {
    const id = payload && typeof payload.conversationId === "string" ? payload.conversationId : "";
    if (!id) return;
    // Switching sections briefly shows the old chat. A notification click
    // must dismiss only its target, never that intermediate conversation.
    notificationOpens += 1;
    try {
      document.getElementById("nav-chat")?.click();
      await window.YAAMChat.openChat(id);
    } finally { notificationOpens -= 1; }
    clearShownNotifications(records.get(id));
    if (payload.reveal === "requests") records.get(id)?.api.revealRequests?.();
  });
  // The study window's laser trace asks the chat that opened the document to
  // explain the traced part: bring that chat up and send the request there.
  window.YAAM?.onStudyExplain?.(async payload => {
    const id = payload && typeof payload.conversationId === "string" ? payload.conversationId : "";
    if (!id) return;
    document.getElementById("nav-chat")?.click();
    await openChat(id);
    const record = records.get(id);
    const result = record?.api.acceptStudyExplain?.(payload);
    if (result && !result.ok) record?.api.showError?.(t(result.errorKey || "Could not send the chat message."));
  });
  window.addEventListener("beforeunload", () => {
    historySearch?.destroy();
    pruneRequested = false;
    clearTimeout(pruneTimer);
    cancelPreload();
    historyCache.clear();
    nativeTaskUpdates.clear();
    clearTimeout(subagentPreloadTimer);
    if (subagentPreloadIdle) cancelIdleCallback(subagentPreloadIdle);
    ++subagentPreloadGeneration;
    clearSubagentPreloads();
    void window.YAAMChat.flushPendingState({ closing: true }).catch(() => {});
  });
  // Create the first controller before context-menu/code modules initialise.
  const first = createRecord();
  panes.show(first);
  activate(first);
  // The section layout is ready before the first chat controller exists.
  if (view.classList.contains("hidden")) void refreshHistory().catch(() => {});
  else window.YAAMChat.show();
})();
