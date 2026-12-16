(function () {
  // Language and translations without copying them across the context bridge
  // for every label: i18n-ui.js keeps the copy when the preload allows it.
  const i18nState = () => typeof currentI18n === "function" ? currentI18n() : window.YAAM?.getI18nSync?.();
  const inspirationKeys = [
    "Start with a question worth exploring.",
    "Give that unfinished idea a little room.",
    "Try the simplest version first.",
    "Look at the problem from the other side.",
    "Which detail makes you curious?",
    "Two distant ideas can meet here.",
    "Turn a hunch into a small experiment.",
    "What would you love to understand better?",
  ];
  // Each controller owns one conversation for its entire lifetime. The workspace
  // can detach and reattach its root without moving drafts, queues or live runs
  // into another conversation.
  function create({ root, id, host = {} }) {
    const field = name => root.querySelector(`[data-chat-field="${name}"]`);
    const chatView = root;
    const paneId = id || `chat-${crypto.randomUUID()}`;
    const inspirationKey = inspirationKeys[Math.floor(Math.random() * inspirationKeys.length)];
    // The animated empty state (chat-inspiration.js) while the chat has no message.
    let inspiration = null;
    let api;
    let destroyed = false;
    let visibilityVersion = 0;
    let hintsVisible = false;
    let hasSavedChat = false;
    let restoringComposer = false;
    let closing = false;
    let deletingConversation = false;
    // The chats a broadcast from this composer is being delivered to. Until
    // every one has answered, the draft stays locked and cannot be sent twice.
    let broadcastSending = null;
    let finishingBroadcast = false;
    let recoveredQueuePaused = false;
    let recoveredPending = false;
    const isActive = () => !destroyed && root.isConnected && (!host.active || host.active() === api);
    const focusInput = ({ reveal = true } = {}) => {
      if (!isActive()) return;
      if (reveal) composerCollapse?.set(false);
      if (composerCollapse) composerCollapse.focus();
      else chatInput.focus({ preventScroll: true });
    };
    const changed = () => { if (api && !destroyed) host.changed?.(api); };
    const refreshHistory = () => host.refreshHistory?.() || Promise.resolve();
    const chatThread = field("chat-thread");
    const chatJumpLatest = field("chat-jump-latest");
    const chatMinimap = field("chat-minimap");
    const chatMinimapList = field("chat-minimap-list");
    const chatMinimapCount = field("chat-minimap-count");
    const chatMinimapToggle = field("chat-minimap-toggle");
    const chatInput = field("chat-input");
    const chatOffline = field("chat-offline");
    let offline = window.YAAM?.isOffline?.() ?? (window.navigator.onLine === false);
    if (chatOffline) chatOffline.hidden = !offline;
    const chatQuotes = field("chat-quotes");
    const chatSubagents = field("chat-subagents");
    const chatTasks = field("chat-tasks");
    const chatTasksClear = field("chat-tasks-clear");
    const chatSend = field("chat-send");
    const chatBroadcastCount = field("chat-broadcast-count");
    const chatScheduleButton = field("chat-schedule-button");
    const chatScheduleMenu = field("chat-schedule-menu");
    const chatScheduleClose = field("chat-schedule-close");
    const chatScheduleWhen = field("chat-schedule-when");
    const chatScheduleCancel = field("chat-schedule-cancel");
    const chatScheduleConfirm = field("chat-schedule-confirm");
    const chatScheduledBadge = field("chat-scheduled-badge");
    const chatScheduledCount = field("chat-scheduled-count");
    const chatScheduledList = field("chat-scheduled-list");
    const chatAttach = field("chat-attach");
    const chatAttachments = field("chat-attachments");
    const chatComposerBox = root.querySelector(".chat-composer-box");
    const chatFileDrop = root.querySelector(".chat-file-drop");
    const chatProviderButton = field("chat-provider-button");
    const chatProviderLabel = field("chat-provider-label");
    const chatProviderSymbol = field("chat-provider-symbol");
    const chatProviderMenu = field("chat-provider-menu");
    const chatProviderClose = field("chat-provider-close");
    const chatProviderList = field("chat-provider-list");
    const chatProviderEmpty = field("chat-provider-empty");
    const chatLlmOptions = field("chat-llm-options");
    const chatModel = field("chat-model");
    const chatPermissionMode = field("chat-permission-mode");
    const chatPermissionButton = field("chat-permission-button");
    const chatPermissionLabel = field("chat-permission-label");
    const chatPermissionMenu = field("chat-permission-menu");
    const chatPermissionClose = field("chat-permission-close");
    const chatPermissionExecution = field("chat-permission-execution");
    const chatPermissionSandbox = field("chat-permission-sandbox");
    const chatPermissionReviewer = field("chat-permission-reviewer");
    const chatAccessList = field("chat-access-list");
    const chatAccessEmpty = field("chat-access-empty");
    const chatAccessError = field("chat-access-error");
    // The access list last shown, repainted when the language changes while the menu is open.
    let accessPainted = null;
    const chatMic = field("chat-mic");
    const chatMicMenu = field("chat-mic-menu");
    const chatMicClose = field("chat-mic-close");
    const chatMicDevice = field("chat-mic-device");
    const chatMicLanguage = field("chat-mic-language");
    const chatDictationStatus = field("chat-dictation-status");
    const chatMicLevel = field("chat-mic-level");
    const chatMicLevelFill = field("chat-mic-level-fill");
    const chatMicEmpty = field("chat-mic-empty");
    const chatMicCancel = field("chat-mic-cancel");
    const chatMicConfirm = field("chat-mic-confirm");
    const permissions = window.ChatPermissions;
    const chatEffortWrap = field("chat-effort-wrap");
    const chatEffort = field("chat-effort");
    const chatEffortValue = field("chat-effort-value");
    const chatKbAdd = field("chat-kb-add");
    const chatKbContext = field("chat-kb-context");
    const chatKbCount = field("chat-kb-count");
    const chatKbList = field("chat-kb-list");
    const chatContextUsage = field("chat-context-usage");
    const chatYAAMCompact = field("chat-YAAM-compact");
    const chatContextCount = field("chat-context-count");
    const chatContextStatus = field("chat-context-status");
    if (!chatView || !chatThread || !chatInput || !chatSend) return null;

    // A newly opened pane can use an already loaded provider catalog immediately.
    // This retains New chat's ready-to-send behavior without sharing selections
    // or mutable loading state between controllers.
    const catalogSeed = host.catalog?.provider && Array.isArray(host.catalog?.catalog?.models) &&
      host.catalog.catalog.models.length ? host.catalog : null;
    let current = null;
    let attachments = [];
    let quotes = [];
    let chatKb = [];
    let provider = catalogSeed?.provider || "";
    let model = "";
    let effort = "";
    let permissionMode = "ask";
    let historySelection = "";
    let catalog = catalogSeed?.catalog || { models: [], efforts: [], defaultModel: "" };
    let catalogToken = 0;
    let catalogLoading = false;
    let catalogReady = Boolean(catalogSeed);
    let unavailableSelection = null;
    let connectedIds = [];
    let modelMenuEvents = null;
    const modelMenuResize = new ResizeObserver(positionProviderMenu);
    let permissionMenuEvents = null;
    const permissionMenuResize = new ResizeObserver(positionPermissionMenu);
    let micMenuEvents = null;
    const micMenuResize = new ResizeObserver(positionMicMenu);
    let scheduleMenuEvents = null;
    const scheduleMenuResize = new ResizeObserver(positionScheduleMenu);
    let scheduledListEvents = null;
    const scheduledListResize = new ResizeObserver(positionScheduledList);
    const queuePanel = field("chat-queue");
    const queueList = field("chat-queue-list");
    const queueLabel = field("chat-queue-label");
    const queuePause = field("chat-queue-pause");
    const queueEdit = field("chat-queue-edit");
    const queueEditLabel = field("chat-queue-edit-label");
    const queueEditCancel = field("chat-queue-edit-cancel");
    const chatEnqueue = field("chat-enqueue");
    const submitHint = field("chat-submit-hint");
    const drafts = new WeakMap();
    const promptHistories = new WeakMap();
    let promptComposing = false;
    let composerFrame = 0;
    const edits = new WeakMap();
    const scheduledEdits = new WeakMap();
    let messageEdit = null;
    let rewindPending = false;
    let rewindWork = null;
    let scheduled = [];
    const scheduledDispatches = new Map();
    const scheduleClock = window.YAAMChatSchedule.createClock();
    const deleted = new WeakSet();
    const saves = new WeakMap();
    const persistedSubagentOrigins = new WeakMap();
    // The parent's list numbering of a continuation's subagent (display only, never saved).
    const subagentDisplay = new WeakMap();
    function rememberPersistedSubagents(owner, snapshot = owner) {
      const origins = [];
      const history = snapshot.subagents?.length ? [snapshot, ...(snapshot.messages || [])] : snapshot.messages || [];
      for (const message of history) for (const item of message.subagents || []) {
        if (typeof item?.id === "string") origins.push({ id: item.id,
          ...(Array.isArray(item.aliases) ? { aliases: [...item.aliases] } : {}) });
      }
      persistedSubagentOrigins.set(owner, origins);
    }
    const contextNotices = new WeakMap();
    const compactionFeedback = new WeakMap();
    const timeline = window.YAAMChatTimeline;
    // Refreshing a subagent may replace the message object. Timeline fragments
    // of one answer share its ID but have independent disclosures.
    const messageFoldKey = message => message?.id ? `message:${message.id}:${timeline.range(message)?.start || 0}` : message;
    const parseTranscript = (text, options) => window.YAAMLlmOutput.parseTranscript(text, options);
    function timelineEvent(message, event, final = false) {
      return timeline.add(message, event, parseTranscript, { final });
    }
    const terminals = window.YAAMChatTerminals?.create({
      root, thread: chatThread, readOnly: () => archivedSubagent() || closing || deletingConversation || rewindPending,
      async ensureSaved(owner) {
        // A terminal can be the first item in a new conversation. Only the
        // explicit choice of a shell should put the conversation in history.
        await composer.settle();
        if (owner !== current || destroyed || deleted.has(owner)) return false;
        if (!hasSavedChat) await persist(owner, null, { forTerminal: true });
        return hasSavedChat && owner === current && !destroyed && !deleted.has(owner);
      },
      refresh: () => { if (!destroyed && current && !viewingSubagent) renderThread(); },
      error: key => showChatError(key),
      inserted(terminal) {
        const owner = current;
        if (!owner || destroyed || deleted.has(owner)) return;
        const message = owner.messages.findLast(row => row.role === "assistant" && row.status === "running"
          && (!terminal.entry || row.queueEntryId === terminal.entry));
        if (message) {
          timelineEvent(message, { kind: "terminal", id: terminal.id, at: terminal.createdAt });
          void persist(owner, null, { quiet: true }).catch(error => showChatError(error.message, "", owner));
        }
        if (!viewingSubagent) renderThread();
      },
    });
    const pendingCompactions = new WeakMap();
    const pendingYAAMFeedback = new WeakMap();
    let threadLanguage = "";
    const language = () => i18nState()?.language || "";
    const queues = new WeakMap();
    const idleWaiters = new Set();
    const runs = new Map();
    const recentRuns = new Map();
    const backgroundStops = new WeakSet();
    const sessionRuns = new WeakMap();
    function settingsLocked() {
      return Boolean(current?.subagentOrigin || closing || deletingConversation || rewindPending ||
        queueState().active || (current && sessionRuns.has(current)));
    }
    function permissionsLocked() {
      return settingsLocked() || backgroundRuns().length > 0;
    }
    function updateSettingsLock() {
      const locked = settingsLocked();
      // The menu remains available to inspect the current, locked selection.
      if (chatProviderButton) chatProviderButton.disabled = false;
      if (chatModel) chatModel.disabled = locked || catalogLoading || !provider || !catalog.models.length;
      if (chatEffort) chatEffort.disabled = locked || catalogLoading || !provider;
      if (chatPermissionButton) chatPermissionButton.disabled = !permissions.catalog(provider);
      const readOnly = permissionsLocked();
      if (chatPermissionMenu && chatPermissionMenu.dataset.readOnly !== String(readOnly)) {
        chatPermissionMenu.dataset.readOnly = String(readOnly);
        for (const select of [chatPermissionMode, chatPermissionExecution, chatPermissionSandbox, chatPermissionReviewer]) {
          const details = select.nextElementSibling;
          const moveFocus = select === document.activeElement || details.contains(document.activeElement);
          select.hidden = select.disabled = readOnly;
          details.hidden = !readOnly;
          details.open = false;
          if (moveFocus) (readOnly ? details.firstElementChild : select).focus({ preventScroll: true });
        }
        for (const remove of chatAccessList?.querySelectorAll(".chat-access-remove") || []) {
          remove.disabled = readOnly || remove.dataset.pending === "true";
        }
      }
      if (chatPermissionReviewer) chatPermissionReviewer.disabled = readOnly || !provider || permissions.decode(provider, permissionMode).mode === "never";
      for (const button of chatProviderList?.querySelectorAll("button") || []) button.disabled = locked;
    }
    function backgroundRuns(owner = current) {
      return [...new Set([...runs.values(), ...recentRuns.values()])]
        .filter(run => run.background && run.entry.conversation === owner);
    }
    function pruneRecentRuns() {
      const now = Date.now();
      const retained = run => run.background || sessionRuns.get(run.entry.conversation) === run;
      for (const [id, run] of recentRuns) if (!retained(run) && run.retainUntil <= now) recentRuns.delete(id);
      // A completed parent turn can still own a native child. Keep its routing
      // until the host confirms the background session has finished; unrelated
      // follow-ups must not evict the eventual child result.
      const inactive = [...recentRuns].filter(([, run]) => !retained(run));
      for (const [id] of inactive.slice(0, -4)) recentRuns.delete(id);
    }
    const messageElements = new WeakMap();
    const renderedBubbles = new WeakMap();
    const selectedVersions = new Map();
    const versionDraftTimes = new WeakMap();
    const messageFolds = window.YAAMChatMessageFold.create(t, () => reading.navigate());
    const pastedImages = new Set();
    let imageImportTail = Promise.resolve();
    const maxPastedImageBytes = 32 * 1024 * 1024;
    let minimapEntries = [];
    let minimapCollapsed = false;
    let minimapRevealOnExpand = false;
    let minimapFrame = 0;
    let minimapGeneration = 0;
    let minimapHighlight = null;
    let minimapHighlightTimer = 0;
    const minimapResize = new ResizeObserver(scheduleMinimapPosition);
    const historyVersions = new WeakMap();
    let liveFrame = 0;
    let liveChangedAt = 0, liveChangedTimer = 0;
    const providerIcons = window.YAAMProviders.icons;
    const mentionMatching = window.YAAMChatMentionMatching;
    const messaging = window.YAAMChatMessaging;
    // These popups move out of the pane into <body> when their editor mounts.
    const inputCompletionMenus = [field("chat-mention-menu"), field("chat-slash-menu")];
    const mentionEditor = window.YAAMChatMentions.create({
      input: chatInput,
      highlights: field("chat-input-highlights"),
      menu: field("chat-mention-menu"),
      getItems: mentionItems,
      translate: (key) => t(key),
    });
    let slashCatalog = [];
    let slashRequest = 0;
    let slashLoading = false;
    let slashFailure = false;
    let slashExpires = 0;
    const slashEditor = window.YAAMChatSlash?.create({
      input: chatInput,
      menu: field("chat-slash-menu"),
      getCommands: () => {
        if (provider && !slashLoading && Date.now() >= slashExpires) void refreshSlashCommands();
        return slashCatalog;
      },
      emptyMessage: () => slashLoading ? "Loading..." : slashFailure ? "Could not load commands." : "No matching commands",
      translate: (key) => t(key),
      onOpen: () => mentionEditor.close(),
    });
    async function refreshSlashCommands() {
      const request = ++slashRequest;
      slashLoading = true;
      try {
        const result = await window.YAAM.slashCommands(provider);
        if (request !== slashRequest) return;
        slashFailure = !result?.ok;
        slashCatalog = Array.isArray(result?.commands) ? result.commands : [];
      } catch {
        if (request !== slashRequest) return;
        slashFailure = true;
        slashCatalog = [];
      }
      slashLoading = false;
      slashExpires = Date.now() + (slashFailure ? 5000 : 60000);
      slashEditor?.update?.();
    }
    const dictation = window.YAAMChatDictation?.create({
      input: chatInput,
      transcribe: payload => window.YAAM?.transcribeAudio?.(payload),
      requestAccess: () => window.YAAM?.requestMicrophoneAccess?.() || Promise.resolve({ ok: true }),
      translate: key => t(key),
      language: () => (i18nState()?.language || "").slice(0, 2),
      onError: key => showChatError(key),
      onPreviewLevel: level => paintMicLevel(level),
      onState: state => {
        if (state === "recording") {
          const tool = { kind: "mcp", server: "YAAM", name: "YAAM_audio_to_text" };
          if (!chatKb.some(item => kbItemId(item) === kbItemId(tool))) {
            chatKb = [...chatKb, tool];
            renderChatKbList();
          }
        }
        const busy = state === "starting" || state === "transcribing";
        const label = state === "recording" ? "Stop recording" : state === "transcribing" ? "Transcribing audio…" : "Microphone";
        chatMic?.classList.toggle("is-recording", state === "recording");
        if (chatMic) chatMic.disabled = busy || (offline && state !== "recording");
        chatMic?.setAttribute("aria-busy", String(busy));
        chatMic?.setAttribute("aria-label", t(label));
        chatMic?.setAttribute("data-tip", t(label));
        chatMic?.setAttribute("data-i18n-aria", label);
        chatMic?.setAttribute("data-i18n-tip", label);
        if (chatDictationStatus) {
          const status = state === "recording" ? "Recording… Click the microphone to stop."
            : state === "transcribing" ? "Transcribing audio…" : state === "starting" ? "Opening microphone…" : "";
          chatDictationStatus.textContent = t(status);
          chatDictationStatus.setAttribute("data-i18n", status);
          chatDictationStatus.classList.toggle("hidden", !status);
        }
      },
    });
    const search = window.YAAMChatSearch?.create({
      root, thread: chatThread, field, translate: key => t(key), onClose: focusInput,
      onNavigate: () => reading.navigate(),
      prepareHistory: hydrateHistoryHits, deferredContent: searchDeferredContent, hydrate: hydrateElement,
      prepareMatch: async wrap => { await window.YAAMChatRenderPrefetch?.prepare([messageElements.get(wrap)?.view]); },
      historyMetadata: () => {
        const contact = host.chatContacts?.().find(item => item.id === current?.id);
        // These searchable values may have no text node in the normal view
        // (provider icons, attachment paths, the draft's textarea).
        return [current?.id, current?.identifier?.custom, contact?.identifierLabel && "@" + contact.identifierLabel,
          current?.provider, window.YAAMProviders?.labels?.[current?.provider], current?.model, current?.effort,
          contact?.provider, window.YAAMProviders?.labels?.[contact?.provider], contact?.model, contact?.effort,
          chatInput.value,
          ...(current?.messages || []).flatMap(message => message.attachments?.length && !window.YAAMHistorySearchText.isActivity(message)
            ? message.attachments.map(item => item.path) : []),
          ...attachments.map(item => item.path),
          ...[...chatKb, ...(current?.kb || []), ...(current?.messages || []).flatMap(m => [...(m.kb || []), ...(m.generatedFiles || [])])]
            .flatMap(item => typeof item === "string" ? [item] : [item?.name, item?.path, item?.server]),
        ].filter(Boolean);
      },
    });
    const reading = window.YAAMChatReadingPosition.create({
      root, thread: chatThread, jumpButton: chatJumpLatest, getChat: () => current, getBinding: element => messageElements.get(element),
      canSave: () => Boolean(current && !deleted.has(current)),
      onError: key => showChatError(key),
    });
    // Both manual clearing and a successful broadcast can empty a saved
    // draft. The first send also clears the field, before its checkpoint.
    function canDiscardDraft() {
      if (!hasSavedChat || current?.draftOnly !== true || terminals?.opening || terminals?.size ||
          current.messages.length || current.subagentOrigin ||
          current.titleEdited || current.pinned || current.avatarEmoji || current.identifier?.custom ||
          deletingConversation || broadcastSending || chatInput.value.trim() || quotes.length || attachments.length ||
          pastedImages.size || dictation?.busy) return false;
      const queue = queueState();
      return !queue.active && !queue.pending.length && !queue.delivering && !scheduled.length &&
        !edits.has(current) && !scheduledEdits.has(current) && !backgroundRuns().length;
    }

    const composer = window.YAAMChatComposerPersistence.create({
      getChat: () => current,
      getSnapshot: composerSnapshot,
      getSeed: () => hasSavedChat || current.messages.length ? undefined : {
        title: current.title, createdAt: current.createdAt, updatedAt: current.updatedAt,
        provider, model, effort, permissionMode,
      },
      deferCapture: () => finishingBroadcast,
      canDiscardDraft: () => !finishingBroadcast && !chatKb.length && canDiscardDraft() && host.canDiscardDraft?.() !== false,
      canSave: () => Boolean(current && !restoringComposer && !rewindPending && !deleted.has(current)),
      onError: key => showChatError(key),
      onSaved: async result => {
        if (result.missing || result.deleted) return;
        if (result.discarded) {
          // Keep the textarea (including native undo) and the model selection.
          // A first turn may already be saving while this receipt comes back.
          if (!current.messages.length) {
            hasSavedChat = false;
            current.title = "";
            delete current.draftOnly;
            delete current.identifier;
            delete current.identifierColor;
            host.draftDiscarded?.();
            changed();
          }
          await refreshHistory();
          return;
        }
        const firstSave = !hasSavedChat;
        hasSavedChat = true;
        if (result.created && !current.messages.length) current.draftOnly = true;
        const retitled = !current.messages.length && !current.titleEdited && result.title && result.title !== current.title;
        if (retitled) current.title = result.title;
        if (firstSave || retitled) { changed(); await refreshHistory(); }
      },
    });
    const composerCollapse = window.YAAMChatComposerCollapse?.create({
      root, input: chatInput, field, translate: key => t(key),
      beforeChange() { reading.beforeRender(); dismiss(); },
      afterChange(collapsed) {
        if (collapsed) typingHints?.clear();
        else {
          resizeInput();
          host.preloadSubagentConversations?.(conversationSubagents());
        }
        reading.afterRender();
      },
      onChange() { composer.changed(); updateComposer(); },
    });
    const typingContextRevision = window.YAAMChatTypingHints?.contextRevision();
    let typingContextCache = null;
    const typingHints = window.YAAMChatTypingHints?.create({
      input: chatInput,
      layer: field("chat-typing-hints"),
      start: payload => window.YAAM.startTypingHints?.(payload),
      request: payload => window.YAAM.requestTypingHint?.(payload),
      stop: payload => window.YAAM.stopTypingHints?.(payload),
      activity: payload => window.YAAM.touchTypingHints?.(payload),
      subscribe: callback => window.YAAM.onTypingHint?.(callback),
      setup: () => typingHintsRunPayload(),
      followup: () => typingHintsRunPayload(),
      contextKey: () => typingHintsContext().revision,
      usable: () => !offline && hintsVisible && isActive() && !messageEdit && !rewindPending && !closing && !deletingConversation && !restoringComposer &&
        !viewingSubagent && !composerCollapse?.collapsed && !promptComposing && !dictation?.busy &&
        inputCompletionMenus.every(menu => !menu || menu.classList.contains("hidden")),
    });
    function typingHintsPayload() {
      return composePromptPayload() || { text: "", attachments: cloneItems(attachments), kb: cloneItems(chatKb) };
    }
    function typingHintsContext() {
      const payload = typingHintsPayload();
      const entry = { ...payload, text: quotedPrompt("") };
      // Both fields retain the literal draft for editing. The resolved
      // attachments, quotes and chat targets already describe its context.
      delete entry.promptText;
      delete entry.composerMessage;
      const contacts = contactSnapshots(messaging.contacts(current, host.chatContacts?.(), payload.chatTargets));
      const revision = typingContextRevision({ conversation: current, entry, contacts,
        historyVersion: historyVersions.get(current) || 0 });
      return { revision, payload, entry, contacts };
    }
    async function typingHintsRunPayload() {
      if (!current) return {};
      const owner = current, snapshot = typingHintsContext();
      if (typingContextCache?.revision !== snapshot.revision) {
        // Legacy answers and subagent diagnostics use the canonical parser in
        // a background engine process. Never issue synchronous render IPC from
        // an input listener, a resize callback, or the setup of a hint session.
        const pending = window.YAAM.renderContent?.({ op: "chat_context", typingHints: true, messages: modelMessages(owner),
          entry: snapshot.entry, compaction: owner.compaction, correspondence: messaging.context(owner) });
        const cache = { revision: snapshot.revision };
        cache.promise = Promise.resolve(pending).then(result => {
          if (!result?.ok || !result.value) throw new Error("Typing context unavailable");
          return result.value;
        }).catch(error => {
          if (typingContextCache === cache) typingContextCache = null;
          throw error;
        });
        typingContextCache = cache;
      }
      const context = await typingContextCache.promise;
      if (owner !== current) return {};
      const latest = typingHintsContext();
      // The controller will discard an outdated preparation. Do not loop here
      // when a running answer changes continuously: preserve input priority.
      if (latest.revision !== snapshot.revision) return {};
      const entry = latest.payload;
      return { requestId: "", conversationId: owner.id, provider, model, effort, permissionMode,
        historyVersion: historyVersions.get(owner) || 0,
        messageDeletionVersion: owner.messageDeletionVersion || "",
        subagentDeletionVersion: owner.subagentDeletionVersion || "",
        prompt: window.YAAMChatContext.withCurrentMessage(context.prompt, entry, owner.messages),
        typingContextPrompt: context.typingContextPrompt,
        typingConversation: context.typingConversation,
        tasks: window.YAAMChatTasks ? window.YAAMChatTasks.normalize(owner.tasks) : [],
        followupPrompt: window.YAAMChatContext.buildFollowupPrompt(entry, owner.messages),
        kb: cloneItems(entry.kb), subagentSummaries: context.subagentSummaries,
        chatTargets: latest.contacts, chatMentionTargets: (entry.chatTargets || []).map(item => item.id),
        input: entry.text, sourceText: entry.promptText ?? entry.text, attachments: cloneItems(entry.attachments) };
    }
    function refreshTypingHints() {
      typingHints?.update(!offline && hintsVisible && root.isConnected && Boolean(current) && !deleted.has(current) && !closing && !deletingConversation,
        window.YAAM?.getSettingsSync?.());
    }

    function mentionItems() {
      const { pending, active } = queueState();
      const waiting = [...pending, ...(active ? [active.entry] : [])].filter(entry => entry.conversation === current);
      const history = host.chatContacts?.() || [];
      const original = messageEdit?.original;
      const contacts = original ? messaging.messageContacts(history, {
        chatTargets: original.chatTargets, chatMentionRefs: [...(original.composerMessage?.chatMentionRefs || []), ...(original.chatMentionRefs || [])],
      }, [], i18nState())
        : history.map(messaging.contact).filter(Boolean);
      const messages = messageEdit ? current.messages.slice(0, messageEdit.index) : current?.messages || [];
      return [...attachments, ...(messageEdit?.original.attachments || []), ...messages.flatMap(message => message.attachments || []),
        ...waiting.flatMap(entry => entry.attachments || []),
        ...scheduled.flatMap(entry => entry.attachments || []),
        ...contacts.filter(item => item.id !== current?.id)];
    }

    const contactSnapshots = items => (items || []).map(item => ({ id: item.id || item.chatId,
      identifierLabel: item.identifierLabel || item.name, title: String(item.title || item.name || "").slice(0, 120), color: item.color || item.identifierColor || "" }));
    const mentionTargets = items => (items || []).map(messaging.contact).filter(Boolean);
    let mentionOwner = null, mentionCount = -1;
    const mentionAncestors = new WeakMap(), mentionContainers = new WeakMap();
    const mentionSaves = new WeakSet();
    function saveMentionState(owner) {
      if (!owner || mentionSaves.has(owner)) return;
      mentionSaves.add(owner);
      queueMicrotask(() => {
        mentionSaves.delete(owner);
        void persist(owner, null, { quiet: true }).catch(error => showChatError(error.message, "", owner));
      });
    }
    function prepareMentionContexts() {
      if (mentionOwner === current && mentionCount === current?.messages?.length) return;
      mentionOwner = current; mentionCount = current?.messages?.length;
      // Share the chronological chain instead of copying every preceding
      // contact list for every message in a large transcript.
      let previous = null;
      for (const message of current?.messages || []) {
        mentionAncestors.set(message, previous);
        previous = { message, previous };
      }
    }
    function* inheritedMentions(message) {
      for (let node = mentionAncestors.get(message); node; node = node.previous) {
        yield* node.message.chatMentionRefs || [];
        yield* node.message.chatTargets || [];
      }
    }
    const mentionExists = item => host.chatContactExists?.(item.id || item.chatId) ?? item.available;
    function highlightChatMentions(container, message, remember = true) {
      if (container === chatThread) {
        mentionCount = -1;
        prepareMentionContexts();
        // Seal saved targets too, including messages currently outside the
        // virtualized viewport. Never interpret an unavailable catalog as deletion.
        if (host.chatContactsReady?.()) {
          const history = host.chatContacts?.() || [];
          for (const source of current?.messages || []) {
            const saved = [...(source.chatMentionRefs || []), ...(source.chatTargets || [])];
            if (saved.length && messaging.rememberMentions(source, messaging.displayContacts(history, saved, i18nState())
              .filter(item => saved.some(ref => (ref.id || ref.chatId) === item.id)), true, mentionExists)) saveMentionState(current);
          }
        }
        for (const wrap of chatThread.children) {
          const target = messageElements.get(wrap);
          highlightChatMentions(wrap, target?.message);
        }
        return;
      }
      message = timeline.source(message || mentionContainers.get(container));
      if (message) mentionContainers.set(container, message);
      if (!container.textContent.includes("@")) return;
      prepareMentionContexts();
      const inherited = message ? inheritedMentions(message)
        : (current?.messages || []).flatMap(item => [...(item.chatMentionRefs || []), ...(item.chatTargets || [])]);
      const ready = host.chatContactsReady?.() === true;
      const contacts = messaging.messageContacts(host.chatContacts?.() || [], message, inherited, i18nState())
        .map(item => ready && !mentionExists(item) ? { ...item, deleted: true } : item);
      if (messageDrag && container.contains(messageDrag.bubble)) {
        messageDrag.thread = true;
        return;
      }
      const restoreSelection = captureMessageSelection(container);
      const used = window.YAAMChatMentions.highlight(container, contacts);
      restoreSelection?.();
      if (remember && message && messaging.rememberMentions(message, used, ready, mentionExists)) saveMentionState(current);
    }
    function openChatMention(event) {
      if (destroyed || event.defaultPrevented) return;
      if (event.type === "keydown" ? event.key !== "Enter" || event.repeat
        : event.button !== 0 || (!event.metaKey && !event.ctrlKey)) return;
      const tag = event.target.closest?.(".chat-mention--chat[data-chat-id]");
      if (!tag || tag.dataset.chatMentionDeleted === "true" || !root.contains(tag) || tag.closest("a, button, code, pre, textarea, .chat-input-highlights, [data-output-link]")) return;
      // The UUID is authoritative: deleted tags must never open a new owner
      // of the same word, nor acquire any model-side chat permissions.
      if (!(host.chatContacts?.() || []).some(item => item.id === tag.dataset.chatId)) return;
      event.preventDefault(); event.stopPropagation();
      void host.openChat?.(tag.dataset.chatId);
    }
    root.addEventListener("click", openChatMention);
    root.addEventListener("keydown", openChatMention);
    // Retain the CLI while messages wait, including during edits and response
    // persistence, as well as while explicitly paused. A slow composer/save
    // must not let the idle deadline expire before the next follow-up.
    const sessionHolds = new WeakMap();
    function syncSessionHold(owner, held) {
      if (owner?.subagentOrigin) return;
      if ((sessionHolds.get(owner) ?? false) === held || typeof window.YAAM?.holdChatSession !== "function") return;
      sessionHolds.set(owner, held);
      Promise.resolve(window.YAAM.holdChatSession(owner.id, held)).catch(() => {});
    }

    function queueFor(owner = current) {
      if (!owner) return null;
      if (!queues.has(owner)) queues.set(owner, window.YAAMChatQueue.createQueue({
        run: runEntry,
        followup: followupEntry,
        canDispatch,
        externallyRunning: () => rewindPending || owner.subagentOrigin?.status === "running" || owner.subagentArchived || owner.subagentOrigin?.archived,
        allowActiveInput: () => !rewindPending,
        isLinkedReply: (entry, task) => {
          const reply = entry.transfer;
          const run = runs.get(task.requestId);
          if (!reply?.replyTo || !run || run.finished || run.interactions?.size || owner.subagentOrigin || task.entry.kind) return false;
          const original = owner.correspondence?.find(item => item.id === reply.replyTo);
          return original?.sourceId === owner.id && original.targetId === reply.sourceId && reply.targetId === owner.id &&
            (original.sourceRequestId === task.requestId || original.sourceQueueEntryId === task.entry.id ||
             run.followupUsers?.some(user => user.queueEntryId === original.sourceQueueEntryId));
        },
        abort: async (requestId) => {
          const native = runs.get(requestId);
          if (native?.initialSave) return;
          if (native?.finishNative && owner.subagentOrigin) {
            const result = await window.YAAM.controlSubagent({ conversationId: owner.subagentOrigin.chatId,
              agentId: owner.subagentOrigin.id, action: "stop" });
            if (!result?.ok) throw new Error(t(result?.errorKey || result?.detail || "Could not control the subagent."));
            owner.subagentOrigin.status = "waiting";
            native.finishNative?.({ ok: false, cancelled: true });
            return;
          }
          const result = await window.YAAM.abortChat(requestId);
          // A cancelled turn already carries stopError on the assistant message.
          // Throwing here would also report a queue error, duplicating the box.
          if (result?.stopped) return;
          if (!result?.ok) throw new Error(result?.detail || t("Execution failed."));
        },
        complete: finishEntry,
        change: state => {
          syncSessionHold(owner, state.held === true || Boolean(state.active) || state.pending.length > 0);
          renderQueue(); updateComposer(); renderInteractions(); mentionEditor.update(); changed();
          if (owner === current && (state.active?.entry.kind === "compact" || state.pending.some(entry => entry.kind === "compact") ||
            chatThread.querySelector('.chat-YAAM-compaction[data-status="started"], .chat-YAAM-compaction[data-status="queued"]'))) renderThread();
          if (!state.active) {
            for (const resolve of idleWaiters) resolve();
            idleWaiters.clear();
          }
        },
        error: (failure) => {
          const kind = queues.get(owner)?.state().active?.entry.kind;
          const key = kind === "compact" ? "YAAM summary failed" : kind === "provider_compact" ? "Provider compaction failed" : "";
          showChatError(key || failure?.message || "Execution failed.", key ? failure?.message || "" : "", owner);
        },
      }));
      return queues.get(owner);
    }

    function queueState(owner = current) {
      return queues.get(owner)?.state() || { active: null, pending: [], paused: false, held: false };
    }

    let inputSizing = null;
    let inputMeasure = null;
    let typingComposerSignature = "";
    function ensureInputMeasure() {
      if (inputMeasure?.isConnected) return inputMeasure;
      // The measure is as tall as the whole draft. A 0x0 clipping host keeps
      // that height out of the scrollable overflow of #chat-view: otherwise a
      // long draft lets the view scroll and carries the composer away from the
      // bottom of the pane.
      const host = document.createElement("div");
      host.className = "chat-input-measure-host";
      host.setAttribute("aria-hidden", "true");
      Object.assign(host.style, { position: "absolute", left: "0", top: "0", width: "0", height: "0",
        overflow: "hidden", visibility: "hidden", pointerEvents: "none" });
      inputMeasure = document.createElement("div");
      inputMeasure.className = "chat-input-measure";
      const node = inputMeasure.style;
      node.position = "absolute";
      node.left = "0";
      node.top = "0";
      node.boxSizing = "border-box";
      node.whiteSpace = "pre-wrap";
      node.overflowWrap = "break-word";
      node.maxHeight = "none";
      node.border = "0";
      host.append(inputMeasure);
      chatInput.parentElement?.append(host);
      return inputMeasure;
    }
    function resizeInput({ paint = true } = {}) {
      if (!root.isConnected) return;
      // Chromium sizes the empty textarea from its localized placeholder,
      // including when zoom, pane width or the placeholder itself changes.
      if (!chatInput.value) {
        if (inputSizing?.length === 0) return;
        inputSizing = [];
        chatInput.style.removeProperty("height");
        chatInput.style.removeProperty("overflow-y");
        if (paint) mentionEditor.paint();
        return;
      }
      const style = getComputedStyle(chatInput);
      const width = chatInput.clientWidth;
      if (!width) return;
      const maxHeight = parseFloat(style.maxHeight) || 192;
      const stamp = [chatInput.value, width, maxHeight, style.font, style.lineHeight, style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft];
      if (inputSizing && stamp.every((value, index) => value === inputSizing[index])) return;
      inputSizing = stamp;
      // An overlay keeps the real field at its current height. Collapsing it to
      // "auto" on every character reflowed the whole transcript.
      const measure = ensureInputMeasure();
      const node = measure.style;
      node.width = `${width}px`;
      node.font = style.font;
      node.lineHeight = style.lineHeight;
      node.letterSpacing = style.letterSpacing;
      node.padding = `${style.paddingTop} ${style.paddingRight} ${style.paddingBottom} ${style.paddingLeft}`;
      node.minHeight = style.minHeight;
      measure.textContent = chatInput.value;
      measure.append(document.createTextNode("\n"));
      const height = measure.offsetHeight;
      const next = `${Math.min(height, maxHeight)}px`;
      const overflow = height > maxHeight ? "auto" : "hidden";
      // A field already rendered at that height (a pane shown with an empty
      // draft sits at its min-height) keeps its geometry: writing the same
      // height made the next read lay out the whole transcript again.
      if (chatInput.style.height !== next && !(chatInput.style.height === "" && chatInput.offsetHeight === Math.min(height, maxHeight))) chatInput.style.height = next;
      if (chatInput.style.overflowY !== overflow) chatInput.style.overflowY = overflow;
      if (paint) mentionEditor.paint();
    }

    const cloneQuotes = items => Array.isArray(items) ? items.map(item =>
      typeof item === "string" ? (item.trim() ? item : null) : window.YAAMChatQuotes?.normalize(item)).filter(Boolean) : [];
    const externalQuotePreviews = new Map();
    let quotePreviewDirty = false;
    function quoteText(source, owner = current) {
      if (typeof source === "string") return source;
      if (source.chatId === owner?.id) return window.YAAMChatQuotes?.resolve(source, owner) ?? null;
      const key = JSON.stringify(source), cached = externalQuotePreviews.get(key);
      if (cached) return cached.text;
      if (typeof window.YAAM.readChatQuote !== "function") return null;
      const pending = { chatId: source.chatId, text: null };
      externalQuotePreviews.set(key, pending);
      if (externalQuotePreviews.size > 64) externalQuotePreviews.delete(externalQuotePreviews.keys().next().value);
      void window.YAAM.readChatQuote(source).then(result => {
        if (destroyed || externalQuotePreviews.get(key) !== pending) return;
        pending.text = result?.ok && typeof result.text === "string" ? result.text : null;
        if (owner === current && pending.text !== null) { renderThread(); renderQuotes(); }
      }).catch(() => {});
      return null;
    }
    const quoteSourceDeleted = event => {
      for (const [key, value] of externalQuotePreviews) if (value.chatId === event.detail?.chatId) {
        externalQuotePreviews.delete(key); quotePreviewDirty = true;
      }
      if (!destroyed && current && root.isConnected && quotePreviewDirty) { renderThread(); renderQuotes(); quotePreviewDirty = false; }
    };
    document.addEventListener("yaam-chat-quote-source-deleted", quoteSourceDeleted);
    function quotedPrompt(text, items = quotes) {
      // Legacy literal quotes remain readable. Linked selections enter context
      // as descriptors; expanding them here would duplicate them in every turn.
      return [...items.filter(source => typeof source === "string").map(source => source.split("\n").map(line => `> ${line}`).join("\n")), text.trim()].filter(Boolean).join("\n\n");
    }

    let viewingSubagent = null;
    let subagentOutputEl = null;
    const subagentViews = new WeakMap();
    let renderedSubagentView = null;
    let renderedSubagentLanguage = "";
    let renderedSubagentSelection = null;
    const subagentArchive = window.YAAMSubagentConversation?.createArchive({
      root, button: field("chat-subagent-archive"), t,
      items: () => subagentView(current).archive,
      searchArchive: (query, requestId) => window.YAAM.searchSubagentArchive?.(current.id, query, requestId),
      onSearchProgress: callback => window.YAAM.onSubagentArchiveSearchProgress?.(callback),
      cancelSearch: () => window.YAAM.cancelSubagentArchiveSearch?.(),
      open: openSubagent,
      removeCompleted: async () => {
        try { await host.deleteCompletedSubagents?.(); }
        catch (error) { showChatError("Could not delete completed subagents.", error?.message || ""); }
      },
    });

    function liveSubagents(owner) {
      const live = [];
      for (const run of runs.values()) {
        if (run.entry?.conversation === owner && Array.isArray(run.assistant?.subagents)) {
          live.push(...run.assistant.subagents);
        }
      }
      return live;
    }

    function subagentView(owner = current) {
      const api = window.YAAMChatSubagents;
      if (!owner || !api) return { archive: [], visible: [] };
      const live = liveSubagents(owner);
      // Compare references and small metadata, never serialize the transcript
      // or child logs on a pane switch. Include in-place resolution updates.
      const stamp = [owner.messages, owner.provider, ...(owner.dismissedSubagents || []), null];
      const add = item => {
        if (!item || typeof item !== "object") { stamp.push(item); return; }
        for (const key of Object.keys(item)) {
          stamp.push(key);
          const value = item[key];
          if (Array.isArray(value)) stamp.push(value.length, ...value);
          else if (value && typeof value === "object") stamp.push(...Object.entries(value).flat());
          else stamp.push(value);
        }
        stamp.push(null);
      };
      for (const item of owner.subagents || []) add(item);
      for (const message of owner.messages || []) if (Array.isArray(message.subagents)) {
        stamp.push(message.provider, message.context?.provider);
        for (const item of message.subagents) add(item);
      }
      stamp.push(null);
      for (const item of live) add(item);
      const previous = subagentViews.get(owner);
      if (previous && previous.stamp.length === stamp.length && stamp.every((value, index) => value === previous.stamp[index])) return previous;
      const archive = api.archiveForChat(owner, live);
      const view = { stamp, archive, visible: archive.filter(item => !item.hidden) };
      subagentViews.set(owner, view);
      return view;
    }

    function conversationSubagents(owner = current) {
      return subagentView(owner).visible;
    }

    async function dismissSubagent(item) {
      const owner = current;
      const api = window.YAAMChatSubagents;
      if (!owner || !api || item?.status !== "completed") return;
      if (!await window.YAAM?.confirm?.("Archive subagent", "Archive this completed subagent permanently? Its conversation will be read-only and unavailable to the parent agent.")) return;
      try {
        await persist(owner);
        const result = await window.YAAM.archiveSubagent(owner.id, item.id);
        if (!result?.ok && !result?.saved) throw new Error(result?.detail || t(result?.errorKey || "Could not archive the subagent."));
        delete owner.compaction;
        delete owner.providerSession;
        owner.contextInvalidated = true;
        owner.subagentDeletionVersion = result.generation;
        await persist(owner, () => {
          const latest = conversationSubagents(owner).find((entry) => api.same(entry, item));
          if (latest?.status !== "completed") return null;
          const previous = owner.dismissedSubagents;
          owner.dismissedSubagents = api.dismiss(previous, latest);
          if (owner === current) renderSubagents();
          return () => {
            if (previous === undefined) delete owner.dismissedSubagents;
            else owner.dismissedSubagents = previous;
            if (owner === current) renderSubagents();
          };
        });
        if (!result.ok) showChatError("Could not archive the subagent.", result.detail || "", owner);
      } catch (error) {
        if (owner === current) closeSubagentView();
        showChatError("Could not save the chat.", error?.message || "", owner);
      }
    }

    function statusLabel(status) {
      if (status === "running") return t("Running");
      if (status === "failed") return t("Failed");
      if (status === "waiting") return t("Waiting");
      return t("Completed");
    }

    function closeSubagentView() {
      if (!viewingSubagent) return;
      messageFolds.reset();
      viewingSubagent = null;
      subagentOutputEl = null;
      renderSubagents();
      renderThread();
      reading.release();
      resizeInput();
    }

    function openSubagent(item) {
      const api = window.YAAMChatSubagents;
      if (!item) return;
      if (host.openSubagentConversation) {
        void host.openSubagentConversation(item).catch(error => showChatError("Could not load chats.", error.message));
        return;
      }
      if (api?.same(viewingSubagent, item)) {
        closeSubagentView();
        return;
      }
      if (!viewingSubagent) reading.hold();
      messageFolds.reset();
      viewingSubagent = item;
      renderSubagents();
      renderThread();
      resizeInput();
    }

    function renderSubagentHeader(item, onBack = closeSubagentView) {
      const banner = document.createElement("div");
      banner.className = "chat-subagent-banner";
      const back = document.createElement("button");
      back.type = "button";
      back.className = "chat-subagent-back hover-relief";
      back.textContent = t("Back to chat");
      back.setAttribute("aria-label", t("Back to chat"));
      back.addEventListener("click", onBack);
      const heading = document.createElement("div");
      heading.className = "chat-subagent-heading";
      heading.textContent = window.YAAMChatSubagents.displayTitle(item, t);
      const status = document.createElement("span");
      status.className = "chat-subagent-status";
      status.textContent = item.resolution ? t("Task resolved") : statusLabel(item.status);
      banner.append(back, heading, status);
      chatThread.append(banner);
      if (current?.subagentOrigin && archivedSubagent()) {
        const notice = document.createElement("p");
        notice.className = "chat-subagent-continuation-note";
        notice.textContent = t("Archived subagent · read-only");
        chatThread.append(notice);
      }
      if (item.resolution) {
        const box = document.createElement("div");
        box.className = "chat-subagent-failure chat-subagent-resolution";
        box.setAttribute("role", "status");
        const title = document.createElement("div");
        title.className = "chat-subagent-failure-title";
        title.textContent = t("Task marked resolved by the model");
        const detail = document.createElement("div");
        detail.className = "chat-subagent-failure-detail";
        detail.textContent = item.resolution.summary;
        box.append(title, detail);
        chatThread.append(box);
      }
      if (item.status === "failed" || (item.resolution && item.failureReason)) {
        const contextApi = window.YAAMChatContext;
        const reason = contextApi.subagentFailureReason(item, { answerText: window.YAAMLlmOutput.answerText });
        const displayReason = reason === contextApi.SUBAGENT_FAILURE_UNKNOWN
          ? t("The provider did not supply a failure reason and no diagnostic output was captured.")
          : reason === contextApi.SUBAGENT_FAILURE_INTERRUPTED ? t(reason) : reason;
        chatThread.append(window.YAAMSubagentFeedback.render(displayReason, { t, resolved: Boolean(item.resolution) }));
      }
    }

    function renderSubagentThread(item) {
      chatThread.replaceChildren();
      subagentOutputEl = null;
      renderSubagentHeader(item);
      const conversation = window.YAAMSubagentConversation;
      const reply = { role: "assistant", content: item.output || "", ...conversation.resultMetadata(current, item) };
      // Its indicator counts from the latest input of the running subagent
      // (sentAt, or the engine's timestamp in seconds).
      const input = item.status === "running" ? item.messages?.findLast(row => row.role === "user") : null;
      const began = new Date(input?.sentAt || input?.timestamp * 1000);
      if (Number.isFinite(began.getTime())) reply.startedAt = began.toISOString();
      const content = conversation.assignmentBody(item, item.input, reply.provider);
      if (content) bubbleUser({ content, sender: "parent", provider: reply.provider, sentAt: conversation.assignmentTime(item, item.input) });
      subagentOutputEl = bubbleAssistant(reply.content, item.status === "running", reply.provider, undefined, undefined, reply);
    }

    // The counts the history shows for this chat (chat-state-summary.js),
    // kept current as its draft, queue, schedule, tasks and subagents change.
    let stateSummary = {};
    let stateSignature = "{}";
    function refreshStateSummary() {
      const summaries = window.YAAMChatStateSummary;
      if (destroyed || !current || !summaries) return;
      const next = summaries.summarize({ composerState: composerSnapshot(), tasks: current.tasks,
        subagents: subagentView(current).archive });
      const signature = summaries.signature(next);
      if (signature === stateSignature) return;
      stateSummary = next;
      stateSignature = signature;
      host.stateChanged?.();
    }

    function renderSubagents() {
      refreshStateSummary();
      const api = window.YAAMChatSubagents;
      // A task's robot names its subagent with the subagent's current title.
      if (current?.tasks?.some(task => task.agentId)) renderTasks();
      if (!chatSubagents || !api) return;
      typingHints?.refreshContext();
      const view = subagentView();
      const items = view.visible;
      host.preloadSubagentConversations?.(items);
      if (renderedSubagentView === view && renderedSubagentLanguage === language() && renderedSubagentSelection === viewingSubagent) return;
      subagentArchive?.refresh();
      if (renderedSubagentView !== view) host.refreshSubagentConversations?.(view.archive);
      renderedSubagentView = view;
      renderedSubagentLanguage = language();
      const previous = viewingSubagent;
      viewingSubagent = api.renderChips(chatSubagents, items, viewingSubagent, {
        t, onSelect: openSubagent, onDismiss: dismissSubagent,
      });
      renderedSubagentSelection = viewingSubagent;
      if (previous && !viewingSubagent) {
        subagentOutputEl = null;
        reading.release();
        renderThread();
      } else if (previous && viewingSubagent && (
        api.displayTitle(previous, t) !== api.displayTitle(viewingSubagent, t)
        || previous.status !== viewingSubagent.status || previous.input !== viewingSubagent.input
        || JSON.stringify(previous.resolution) !== JSON.stringify(viewingSubagent.resolution)
        || ((viewingSubagent.status === "failed" || viewingSubagent.resolution) && (previous.failureReason !== viewingSubagent.failureReason
          || previous.output !== viewingSubagent.output || previous.answerText !== viewingSubagent.answerText))
      )) {
        renderThread();
      }
    }

    function renderTasks() {
      refreshStateSummary();
      if (!chatTasks) return;
      const tasks = current?.tasks || [];
      const api = window.YAAMChatSubagents;
      const titles = new Map();
      if (api && tasks.some(task => task.agentId)) {
        for (const item of subagentView().archive) {
          if (item.hidden && !api.archivedCompleted(item)) continue;
          const title = api.displayTitle(item, t);
          for (const id of api.idsOf(item)) titles.set(id, title);
        }
      }
      window.YAAMChatTasks?.render(chatTasks, tasks, { t, agentTitle: id => titles.get(id),
        canClear: current?.subagentArchived !== true });
    }

    // The trash button of the task list: only the completed tasks go, from the
    // list and from the chat file, so the next message no longer carries them.
    // A running engine drops them from its own copy of the list too; the
    // authoritative task state of a subagent conversation belongs to the engine.
    async function clearCompletedTasks() {
      const api = window.YAAMChatTasks;
      const owner = current;
      if (!api || !owner || owner.subagentArchived === true) return;
      const { tasks, cleared } = api.clearCompleted(owner.tasks || []);
      if (!cleared.length) return;
      if (/^subchat-[a-f0-9]{40}$/.test(owner.id || "") && owner.subagentOrigin) {
        const result = await window.YAAM.clearCompletedChatTasks?.(owner.id, cleared);
        if (!result?.ok) { showChatError(result?.error || t("Could not save the chat."), "", owner); return; }
        if (!Array.isArray(result.tasks) || !Number.isSafeInteger(result.tasksRevision)
            || result.tasksRevision < (owner.tasksRevision || 0)) return;
        owner.tasksRevision = result.tasksRevision;
        const remaining = api.normalize(result.tasks);
        if (remaining.length) owner.tasks = remaining; else delete owner.tasks;
        if (owner === current) renderTasks();
        return;
      }
      if (tasks.length) owner.tasks = tasks; else delete owner.tasks;
      // Native tool receipts contain earlier task snapshots. Build the next user
      // turn from the chat history and the remaining tasks in a fresh session.
      historyVersions.set(owner, (historyVersions.get(owner) || 0) + 1);
      delete owner.providerSession;
      owner.contextInvalidated = true;
      if (owner === current) typingHints?.contextChanged();
      if (owner === current) renderTasks();
      persist(owner).catch(failure => showChatError(failure.message, "", owner));
      try { await window.YAAM.clearCompletedChatTasks?.(owner.id, cleared); } catch { /* the saved list above still applies */ }
    }
    chatTasksClear?.addEventListener("click", () => { void clearCompletedTasks(); });

    function renderQuotes() {
      refreshStateSummary();
      if (!chatQuotes) return;
      chatQuotes.replaceChildren();
      chatQuotes.classList.toggle("hidden", quotes.length === 0);
      chatQuotes.setAttribute("role", "group");
      chatQuotes.setAttribute("aria-label", t("Quoted text"));
      const rendered = quotes;
      for (const [index, source] of quotes.entries()) {
        const block = document.createElement("div");
        block.className = "chat-composer-quote";
        block.setAttribute("contenteditable", "false");
        const text = document.createElement("div");
        text.className = "chat-composer-quote-text";
        const passage = quoteText(source);
        text.textContent = passage === null ? t("Quoted message is no longer available.") : `"${passage}"`;
        highlightChatMentions(text);
        const remove = document.createElement("button");
        remove.className = "chat-composer-quote-remove";
        remove.type = "button";
        labelButton(remove, t("Remove quote"));
        const icon = document.createElement("span");
        icon.className = "menu-icon-trash";
        icon.setAttribute("aria-hidden", "true");
        remove.append(icon);
        remove.addEventListener("click", () => {
          if (destroyed || rendered !== quotes || !chatQuotes.contains(block)) return;
          quotes = quotes.filter((_, position) => position !== index);
          if (current) promptHistories.delete(current);
          renderQuotes();
          resizeInput();
          updateComposer();
          chatInput.focus();
        });
        block.append(text, remove);
        chatQuotes.append(block);
      }
    }

    function showPromptHistory(text, selection) {
      chatInput.value = text;
      quotes = cloneQuotes(selection?.quotes);
      renderQuotes();
      chatInput.setSelectionRange(selection?.start ?? text.length, selection?.end ?? text.length,
        selection?.direction || "none");
      mentionEditor.close();
      resizeInput();
      updateComposer();
      chatInput.scrollTop = selection?.scrollTop ?? chatInput.scrollHeight;
      chatInput.scrollLeft = selection?.scrollLeft ?? 0;
      mentionEditor.paint();
    }

    function browsePromptHistory(direction) {
      if (messageEdit || !current || chatInput.selectionStart !== chatInput.selectionEnd) return false;
      let history = promptHistories.get(current);
      if (history && history.value !== chatInput.value) {
        promptHistories.delete(current);
        history = null;
      }
      // Leave vertical cursor movement available while editing multiline drafts.
      // An unchanged recalled message can be browsed repeatedly even if multiline.
      if (!history && (direction > 0 || chatInput.value.slice(0, chatInput.selectionStart).includes("\n"))) return false;
      const messages = current.messages.filter(message => message.role === "user" &&
        typeof message.content === "string" && (message.content.trim() || message.quotes?.length));
      if (!history) {
        if (!messages.length) return false;
        history = { index: messages.length, message: null, value: chatInput.value,
          draft: { text: chatInput.value, quotes: quotes.slice(), start: chatInput.selectionStart, end: chatInput.selectionEnd,
            direction: chatInput.selectionDirection, scrollTop: chatInput.scrollTop, scrollLeft: chatInput.scrollLeft } };
        promptHistories.set(current, history);
      }
      const found = messages.indexOf(history.message);
      // Look up message identity on every step: deletion or a newly dispatched
      // queued prompt must not leave stale entries or shift the current position.
      const index = found < 0 ? Math.min(history.index, messages.length) : found;
      const next = index + (found < 0 && direction > 0 ? 0 : direction);
      if (!messages.length || next >= messages.length) {
        promptHistories.delete(current);
        showPromptHistory(history.draft.text, history.draft);
      } else if (next >= 0) {
        history.index = next;
        history.message = messages[next];
        const message = messages[next];
        const savedQuotes = cloneQuotes(message.quotes);
        const structured = typeof message.promptText === "string" && savedQuotes.length &&
          quotedPrompt(message.promptText, savedQuotes).trim() === message.content.trim();
        history.value = structured ? message.promptText : message.content;
        showPromptHistory(history.value, { quotes: structured ? savedQuotes : [] });
      }
      return true;
    }

    function labelButton(button, label) {
      if (!button) return;
      button.removeAttribute("data-i18n-aria");
      button.title = label;
      button.setAttribute("aria-label", label);
    }

    function broadcastTargets() {
      if (broadcastSending) return broadcastSending;
      const editing = Boolean(messageEdit || current && (edits.has(current) || scheduledEdits.has(current)));
      const ids = host.selectedChats?.() || [];
      return !editing && ids.length ? ids : [];
    }

    function archivedSubagent() { return Boolean(current?.subagentArchived || current?.subagentOrigin?.archived); }
    function updateComposer({ typing = false } = {}) {
      const child = Boolean(current?.subagentOrigin), archived = archivedSubagent();
      updateSettingsLock();
      if (field("chat-subagent-archive")) field("chat-subagent-archive").disabled = child;
      chatInput.disabled = archived || offline;
      chatInput.readOnly = closing || rewindPending || Boolean(broadcastSending);
      if (chatComposerBox) chatComposerBox.inert = rewindPending;
      if (queuePanel) queuePanel.inert = rewindPending;
      chatComposerBox?.classList.toggle("is-editing-message", Boolean(messageEdit));
      chatComposerBox?.classList.toggle("is-input-disabled", archived || offline);
      if (chatMic) chatMic.disabled = archived || (!dictation?.recording && (offline || Boolean(dictation?.busy)));
      for (const control of root.querySelectorAll('.chat-input-wrap button, .chat-input-wrap input, .chat-input-wrap textarea, .chat-composer-bar button, .chat-composer-bar input')) {
        if (archived && ![chatProviderButton, chatPermissionButton, chatProviderClose, chatPermissionClose].includes(control)) control.disabled = true;
      }
      const { active, held } = queueState();
      const stopping = Boolean(active?.stopping || backgroundStops.has(current));
      const hasPrompt = Boolean(chatInput.value.trim() || quotes.length || attachments.length);
      const runningHere = !messageEdit && ((child && !archived && current.subagentOrigin.status === "running") || active?.entry.conversation === current || (backgroundRuns().length > 0 &&
        (!hasPrompt || composerCollapse?.collapsed || stopping)));
      const targets = broadcastTargets();
      const broadcasting = targets.length > 0;
      if (typing) {
        const signature = [closing, deletingConversation, provider, model, effort, Boolean(active), held === true, stopping,
          hasPrompt, runningHere, broadcasting, targets.length, Boolean(broadcastSending), pastedImages.size, Boolean(composerCollapse?.collapsed),
          edits.has(current), scheduledEdits.has(current), selectionReady()].join("\0");
        // The labels do not change between characters. Rewriting them called the
        // synchronous translation bridge and stalled the field whenever the main
        // process was busy, including while a writing suggestion was running.
        if (signature === typingComposerSignature) {
          composer.changed();
          return;
        }
        typingComposerSignature = signature;
      } else typingComposerSignature = "";
      const composerBar = root.querySelector(".chat-composer-bar");
      const wasBroadcast = composerBar?.classList.contains("is-broadcast");
      composerBar?.classList.toggle("is-broadcast", broadcasting);
      // A task list belongs to one conversation; a broadcast targets several.
      chatTasks?.classList.toggle("is-broadcast", broadcasting);
      if (broadcasting && !wasBroadcast) {
        closeProviderMenu();
        closePermissionMenu();
        // The archive lists one conversation's subagents; its button is hidden while broadcasting.
        subagentArchive?.close();
      }
      if (chatBroadcastCount) {
        chatBroadcastCount.textContent = String(targets.length);
        chatBroadcastCount.hidden = !broadcasting;
        chatBroadcastCount.setAttribute("aria-hidden", broadcasting ? "false" : "true");
        chatBroadcastCount.title = broadcasting ? t("{count} chats", { count: targets.length }) : "";
      }
      const canSend = !offline && !archived && !closing && !deletingConversation && !rewindPending && !broadcastSending && !backgroundStops.has(current) && !pastedImages.size && (broadcasting || selectionReady());
      const editing = Boolean(current && edits.has(current));
      const scheduledEditing = Boolean(current && scheduledEdits.has(current));
      const submitLabel = t(messageEdit ? "Replace and send" : broadcasting ? "Send to {count} chats" : editing ? "Save queued message" : active || held ? "Add to queue" : "Send",
        { count: targets.length });
      chatSend.classList.toggle("is-stop", !broadcasting && runningHere);
      chatSend.disabled = !broadcasting && runningHere ? stopping : !canSend || !hasPrompt;
      labelButton(chatSend, !broadcasting && runningHere ? t(stopping ? "Stopping…" : "Stop") : submitLabel);
      chatEnqueue?.classList.toggle("hidden", broadcasting || !runningHere || !hasPrompt);
      if (chatEnqueue) chatEnqueue.disabled = !canSend || !hasPrompt;
      labelButton(chatEnqueue, submitLabel);
      if (chatScheduleButton) {
        chatScheduleButton.disabled = !canSchedule();
        labelButton(chatScheduleButton, t("Schedule send"));
        chatScheduleButton.setAttribute("data-tip", t("Schedule send"));
      }
      if (submitHint) submitHint.textContent = submitLabel;
      queueEdit?.classList.toggle("hidden", !messageEdit && !editing && !scheduledEditing);
      queueEdit?.classList.toggle("is-editing-message", Boolean(messageEdit));
      if (queueEditLabel) queueEditLabel.textContent = t(messageEdit ? "Editing message · sending replaces this message and all later messages."
        : scheduledEditing ? "Editing scheduled message" : "Editing queued message");
      labelButton(queueEditCancel, t("Cancel"));
      if (queueEditCancel) queueEditCancel.disabled = closing || deletingConversation || Boolean(pastedImages.size);
      if (!typing) {
        renderScheduled();
        renderContextUsage();
        typingHints?.refreshContext();
      }
      composer.changed();
      const selection = JSON.stringify([provider, model, effort]);
      if (selection !== historySelection) {
        historySelection = selection;
        changed();
      }
    }

    function validTokenCount(value) {
      return Number.isSafeInteger(value) && value >= 0;
    }

    function compactTokenCount(value) {
      if (!validTokenCount(value)) return "—";
      const locale = i18nState()?.language || undefined;
      const scale = value >= 1000000 ? 1000000 : value >= 1000 ? 1000 : 1;
      return (value / scale).toLocaleString(locale, { maximumFractionDigits: scale === 1 ? 0 : 1 }) +
        (scale === 1000000 ? "M" : scale === 1000 ? "k" : "");
    }

    function renderContextUsage() {
      if (!chatContextUsage || !chatContextCount) return;
      const messages = current?.messages || [];
      const matches = message => message.role === "assistant" &&
        message.context?.provider === provider && message.context?.model === model;
      const measured = current?.contextInvalidated ? null : messages.findLast(message =>
        matches(message) && message.context.usedKnown === true && validTokenCount(message.context.used));
      const used = measured?.context.used;
      const last = messages.findLast(message => message.role === "assistant");
      const usePrevious = measured && (last !== measured || !sessionRuns.has(current));
      const reportedWindow = messages.findLast(message => matches(message) &&
        message.context.totalEstimated === false && validTokenCount(message.context.total) && message.context.total > 0)?.context.total;
      const knownWindow = catalog.models.find(item => item.id === model)?.contextWindow;
      const total = reportedWindow || (validTokenCount(knownWindow) && knownWindow > 0 ? knownWindow : null);
      chatContextCount.textContent = compactTokenCount(used) + " / " + compactTokenCount(total);
      const fraction = window.YAAMChatContext.usageFill(used, total);
      chatContextUsage.style.setProperty("--context-fill", `${fraction * 100}%`);
      const tone = window.YAAMChatContext.usageTone(used, total);
      if (tone) chatContextUsage.dataset.contextTone = tone;
      else delete chatContextUsage.dataset.contextTone;
      const locale = i18nState()?.language || undefined;
      const full = (number) => validTokenCount(number) ? number.toLocaleString(locale) : "—";
      const label = t("{used}/{total} tokens", { used: full(used), total: full(total) });
      const { active, pending } = queueState();
      const compacting = active?.entry.kind === "provider_compact";
      const YAAMCompacting = active?.entry.kind === "compact";
      const canCompact = messages.some(message => message.kind !== "provider_compact");
      const ready = selectionReady();
      const busy = Boolean(active) || current?.subagentOrigin?.status === "running" || backgroundRuns().length > 0 ||
        sessionRuns.has(current);
      const session = current?.providerSession;
      const savedSession = session?.sessionId && session.provider === provider && session.model === model;
      const available = ["openai", "claude", "antigravity"].includes(provider) && !current?.subagentOrigin &&
        (sessionRuns.has(current) || (savedSession && provider !== "antigravity"));
      chatContextUsage.disabled = !available || !canCompact || !ready || busy || closing || deletingConversation ||
        pending.some(entry => entry.kind === "provider_compact");
      const waitTip = sessionRuns.has(current) ? "Wait for the CLI session to close before compacting."
        : "Wait for the current response before compacting.";
      const tooltip = compacting ? "Provider is compacting the context…" : busy ? waitTip
        : chatContextUsage.disabled ? "Provider context · read-only" : "Compact provider context";
      const usageTip = !measured ? "Usage: unavailable" : usePrevious ? "Usage: last CLI reading" : "Usage: CLI";
      const windowTip = !total ? "Capacity: unavailable" : reportedWindow ? "Capacity: CLI" : "Capacity: model catalog";
      chatContextUsage.setAttribute("data-i18n-tip", tooltip);
      chatContextUsage.setAttribute("data-tip", [t(tooltip), [t(usageTip), t(windowTip)].join(" · ")].join("\n"));
      chatContextUsage.setAttribute("aria-label", [t("Context"), label, t(tooltip), t(usageTip), t(windowTip)].join(". "));
      if (chatYAAMCompact) {
        const YAAMTooltip = YAAMCompacting ? "Summarizing YAAM history…" : busy ? waitTip
          : !canCompact ? "No messages to compact." : catalogLoading ? "Loading models..."
          : !ready ? "Select a connected provider and model to compact the context." : "Summarize YAAM history";
        chatYAAMCompact.disabled = archivedSubagent() || busy || closing || deletingConversation || rewindPending || !ready || !canCompact;
        chatYAAMCompact.classList.toggle("is-compacting", YAAMCompacting);
        chatYAAMCompact.setAttribute("aria-busy", String(YAAMCompacting));
        chatYAAMCompact.setAttribute("data-i18n-tip", YAAMTooltip);
        chatYAAMCompact.setAttribute("data-tip", t(YAAMTooltip));
        chatYAAMCompact.setAttribute("aria-label", t(YAAMTooltip));
      }
      if (chatContextStatus) {
        const progress = YAAMCompacting && runs.get(active.requestId)?.progress;
        chatContextStatus.textContent = compacting ? t("Provider is compacting the context…") : YAAMCompacting
          ? (progress ? t("Summarizing YAAM history… ({current}/{total})", progress) : t("Summarizing YAAM history…"))
          : (contextNotices.get(current) || "");
        chatContextStatus.classList.toggle("hidden", !chatContextStatus.textContent);
      }
    }

    function recordContext(run, context) {
      if (!context || !validTokenCount(context.used) || !validTokenCount(context.total)) return;
      if (run.entry.kind !== "compact" && run.historyVersion === (historyVersions.get(run.entry.conversation) || 0)) {
        if (context.contextInvalidated === true) run.entry.conversation.contextInvalidated = true;
        else if (context.usedKnown === true) delete run.entry.conversation.contextInvalidated;
      }
      const previous = run.assistant.context;
      const compactions = context.compactions || previous?.compactions;
      run.assistant.context = {
        used: context.used, total: context.total,
        usedKnown: context.usedKnown === true,
        totalEstimated: context.totalEstimated !== false,
        provider: run.entry.provider, model: run.entry.model,
        ...(compactions?.length ? { compactions } : {}),
      };
      if (previous?.usedKnown === true && context.usedKnown !== true && context.contextInvalidated !== true) {
        run.assistant.context.used = previous.used;
        run.assistant.context.usedKnown = true;
      }
      if (previous?.totalEstimated === false && context.totalEstimated !== false) {
        run.assistant.context.total = previous.total;
        run.assistant.context.totalEstimated = false;
      }
      if (JSON.stringify(previous?.compactions) !== JSON.stringify(compactions)) {
        for (const event of compactions || []) if (event?.id && run.entry.kind !== "provider_compact") {
          // A native compaction notification is itself a provider pause; its
          // continuation need not begin with a reasoning/tool marker.
          timelineEvent(run.assistant, { kind: "provider_compaction", id: event.id }, true);
        }
        if (run.entry.conversation === current) renderThread();
        if (run.entry.kind !== "compact") persist(run.entry.conversation).catch(() => {});
      }
      if (run.entry.conversation === current) renderContextUsage();
    }

    function updateEffortLabel() {
      if (chatEffortValue) chatEffortValue.textContent = effort === "default" ? t("Provider default") : effort;
      chatEffort?.setAttribute("aria-valuetext", effort);
      updateModelButton();
    }

    function updateModelButton() {
      if (!chatProviderButton) return;
      const name = catalog.models.find(item => item.id === model)?.label || model;
      const selection = [provider ? providerLabel(provider) : "", name, effort].filter(Boolean).join(" · ");
      const caption = `${t("Model settings")}${selection ? `: ${selection}` : ""}`;
      for (const light of [chatProviderButton.querySelector(".connector-light"), chatProviderList?.querySelector(".is-current .connector-light")]) {
        if (light) light.dataset.status = provider ? "connected" : "unknown";
      }
      chatProviderButton.removeAttribute("data-i18n-aria");
      chatProviderButton.title = caption;
      chatProviderButton.setAttribute("aria-label", caption);
    }

    function connectedProviders() {
      const connectors = window.YAAM?.getSettingsSync?.()?.connectors || {};
      connectedIds = window.YAAMProviders.ids.filter(
        (id) => connectors[id] === "connected"
      );
      return connectedIds;
    }

    function canDispatch(entry) {
      return !offline && connectedIds.includes(entry?.provider);
    }

    function providerLabel(id) {
      return t(window.YAAMProviders.labels[id] || id);
    }

    function providerIcon(id) {
      const filename = Object.hasOwn(providerIcons, id) ? providerIcons[id] : "";
      if (!filename) {
        const fallback = document.createElement("span");
        fallback.className = "chat-provider-icon";
        return fallback;
      }
      const icon = document.createElement("img");
      icon.src = `../assets/icons/${filename}`;
      icon.className = `provider-icon chat-provider-logo${window.YAAMProviders.get(id)?.monochrome ? " provider-icon-mono" : ""}`;
      icon.alt = "";
      icon.draggable = false;
      return icon;
    }

    function messageProvider(message) {
      // The composer can change independently of an in-flight or historical reply.
      // Legacy replies without attribution keep the generic icon.
      return [message.provider, message.context?.provider].find(id => Object.hasOwn(providerIcons, id)) || "";
    }

    let markdownHtmlCache = new WeakMap();
    const messageHeights = new WeakMap();
    const threadWindow = window.YAAMChatThreadWindow || {
      RECENT: 20, SMALL: 24, HYDRATE_MARGIN: 1400, DEHYDRATE_MARGIN: 3600,
      previewText: message => String(message?.content || "").replace(/\s+/g, " ").trim().slice(0, 280),
      estimateHeight: () => 72,
      initialHydration: count => { const items = new Set(); for (let i = 0; i < count; i++) items.add(i); return items; },
      distance: () => 0,
      retainedBytes: () => 0,
    };
    // Above this transcript size a switch uses the tighter heavy hydration window.
    const HEAVY_THREAD_BYTES = 4 * 1024 * 1024;
    const isHeavyThread = () => threadWindow.retainedBytes(current, HEAVY_THREAD_BYTES) >= HEAVY_THREAD_BYTES;
    let hydrateObserver = null;
    let prefetchObserver = null;
    let threadWindowFrame = 0;
    let dehydrateTimer = 0;

    // Reading clientWidth while a render appends nodes forces a full layout of
    // the transcript each time: once per placeholder that made a rebuild
    // quadratic (seconds for a long chat). One synchronous pass reads it once.
    let threadWidthCache = -1;
    function threadWidth() {
      if (threadWidthCache < 0) {
        threadWidthCache = chatThread.clientWidth;
        queueMicrotask(() => { threadWidthCache = -1; });
      }
      return threadWidthCache;
    }

    function rememberMessageHeight(wrap, message) {
      if (!message || wrap.classList.contains("is-deferred")) return;
      const height = wrap.getBoundingClientRect().height;
      if (height > 0) messageHeights.set(message, {
        height, width: threadWidth(), content: message.content, expanded: messageFolds.isExpanded(messageFoldKey(message)),
      });
    }

    function deferredHeight(message) {
      const measured = messageHeights.get(message);
      return measured?.width === threadWidth() && measured.content === message.content && measured.expanded === messageFolds.isExpanded(messageFoldKey(message))
        ? measured.height : threadWindow.estimateHeight(message);
    }

    const markdownOptions = message => ({ groupActivity: true, indexOffsets: timeline.range(message)?.indexes });
    function renderMarkdownHtml(text, message) {
      const source = text || "";
      if (message) {
        const cached = markdownHtmlCache.get(message);
        if (cached && cached.source === source) return cached.html;
      }
      const html = window.YAAMLlmOutput.formatHtml(source, markdownOptions(message));
      if (message) {
        // A renderer failure is temporary; retry this transcript on the next render.
        if (html.startsWith('<pre class="markdown-render-fallback">')) markdownHtmlCache.delete(message);
        else markdownHtmlCache.set(message, { source, html });
      }
      return html;
    }

    function placeThreadNode(node, before) {
      if (before && before.parentNode === chatThread) chatThread.insertBefore(node, before);
      else chatThread.append(node);
      window.YAAMChatAttachmentPreview?.prepare?.(node);
    }

    function chatDisclosures(bubble) {
      const counts = new Map();
      return [...bubble.querySelectorAll("details:not(.chat-message-fold)")].map((node) => {
        if (node.dataset.chatDisclosureKey) return [node.dataset.chatDisclosureKey, node];
        // Markdown disclosures belong to their own output/inner activity section.
        // A new outer group or tool cannot inherit a different box's open state.
        const parent = node.parentElement.closest("[data-chat-disclosure-key], [data-chat-output-key]");
        const scope = parent?.dataset.chatDisclosureKey || parent?.dataset.chatOutputKey || "message";
        const index = counts.get(scope) || 0;
        counts.set(scope, index + 1);
        return [`${scope}:details:${index}`, node];
      });
    }

    function disclosureStates(bubble) {
      return new Map(chatDisclosures(bubble).map(([key, node]) => [key, search?.isTemporaryOpen(node) ? false : node.open]));
    }

    // html: a render of content prepared in the background (live updates).
    function renderBubble(bubble, content, { states = new Map(), message, html, foldKey, unfolded = false } = {}) {
      const restoreSelection = captureMessageSelection(bubble);
      bubble.innerHTML = typeof html === "string" ? html : renderMarkdownHtml(content || "", message);
      highlightChatMentions(bubble, message);
      if (bubble.querySelector(".markdown-render-fallback")) renderedBubbles.delete(bubble);
      else renderedBubbles.set(bubble, content || "");
      chatDisclosures(bubble).forEach(([key, node]) => { node.open = states.get(key) ?? false; });
      bubble.classList.toggle("is-empty", !bubble.innerHTML.trim());
      if (!unfolded) messageFolds.wrap(bubble.childNodes, foldKey ?? (viewingSubagent ? "subagent-output" : messageFoldKey(message)), content);
      window.YAAMChatAttachmentPreview?.prepare?.(bubble);
      restoreSelection?.();
    }

    function collapseRepeatedLines(text) {
      if (typeof text !== "string" || !text) return "";
      const out = [];
      for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) {
          if (out.length && out[out.length - 1] !== "") out.push("");
          continue;
        }
        let previous = "";
        for (let index = out.length - 1; index >= 0; index--) {
          if (out[index].trim()) { previous = out[index].trim(); break; }
        }
        if (previous === trimmed) continue;
        out.push(line);
      }
      while (out.length && !out[0].trim()) out.shift();
      while (out.length && !out[out.length - 1].trim()) out.pop();
      return out.join("\n").trim();
    }

    function uniqueTextBlocks(parts) {
      const seen = new Set();
      const blocks = [];
      for (const part of parts) {
        const text = collapseRepeatedLines(part);
        if (!text) continue;
        const normalized = text.replace(/\n{2,}/g, "\n");
        if (seen.has(text) || seen.has(normalized)) continue;
        if ([...seen].some(item => item === normalized || item.replace(/\n{2,}/g, "\n") === normalized)) continue;
        seen.add(text);
        seen.add(normalized);
        blocks.push(text);
      }
      return blocks;
    }

    function lastAssistantHasError(owner) {
      const messages = owner?.messages || [];
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === "assistant") return messages[i].status === "error";
      }
      return false;
    }

    function diagnosticText(error = {}) {
      return collapseRepeatedLines([error.detail, error.key === "Execution failed." ? "" : error.key].filter(Boolean).join("\n"));
    }

    function errorBox(error = {}, before, message) {
      const box = document.createElement("section");
      box.className = "chat-error";
      box.setAttribute("role", "alert");
      const icon = document.createElement("span");
      icon.className = "chat-error-icon";
      icon.textContent = "!";
      icon.setAttribute("aria-hidden", "true");
      const body = document.createElement("div");
      body.className = "chat-error-body";
      const heading = document.createElement("h3");
      heading.className = "chat-error-title";
      heading.textContent = t("Execution failed.");
      const details = uniqueTextBlocks([error.key ? t(error.key, error.vars || {}) : "", error.detail ? t(error.detail) : ""]).map((part) => {
        for (const title of [heading.textContent, "Execution failed."]) {
          if (part === title) return "";
          if (part.startsWith(title + "\n")) part = part.slice(title.length).trim();
        }
        return part;
      }).filter(Boolean).join("\n\n");
      body.append(heading);
      if (details) {
        const text = document.createElement("div");
        text.className = "chat-error-details";
        text.textContent = details;
        body.append(text);
        messageFolds.wrap([text], message?.error || error, details);
      }
      box.append(icon, body);
      highlightChatMentions(body, message);
      placeThreadNode(box, before);
      return box;
    }

    function showChatError(key, detail = "", owner = current) {
      owner ||= current;
      if (!owner || deleted.has(owner)) return;
      const last = owner.messages.at(-1);
      if (last?.status === "cancelled" && last.error) {
        const shown = diagnosticText(last.error), incoming = diagnosticText({ key, detail });
        if (shown && incoming && (incoming.includes(shown) || shown.includes(incoming))) return;
      }
      const run = [...recentRuns.values(), ...runs.values()].findLast(item =>
        item.entry.conversation === owner && !item.entry.kind && item.assistant === last);
      if (run) {
        timelineEvent(last, { kind: "error", id: makeId(), error: { key, detail } }, run.finished && !run.acceptLateOutput);
        run.timelineDirty = true;
      } else {
        (owner.chatEvents ||= []).push({id: makeId(), kind: "error", timestamp: new Date().toISOString(),
          through: owner.messages.length, error: {key, detail}});
      }
      // An error in an unsaved, empty pane joins its first real checkpoint.
      if (owner.messages.length || owner.correspondence?.length || owner.draftOnly || owner.composerState?.draft?.text)
        void persist(owner, null, {quiet: true}).catch(() => {});
      if (owner === current) renderThread();
    }

    // A failed turn of the shared engine keeps its transcript (reasoning, tools,
    // text) in content: it renders like any answer, with only the diagnostic in
    // the error box.
    function engineTranscript(message) {
      const content = typeof message?.content === "string" ? message.content : "";
      return content.includes("<<<YAAM_TOOL:") || content.includes("<<<YAAM_THINK>>>");
    }

    function failedMessage(message) {
      // Only the shared engine's explicit answer is a conversational response.
      // Older failed records stored diagnostics in content, without answerText.
      const error = message.error || {};
      const partial = collapseRepeatedLines(message.answerText || "");
      const transcript = collapseRepeatedLines(message.content || "");
      const leftover = partial && transcript.includes(partial)
        ? collapseRepeatedLines(transcript.replace(partial, ""))
        : transcript;
      const details = uniqueTextBlocks([error.detail, leftover]).join("\n\n");
      if (partial && partial !== details && !details.includes(partial)) {
        bindMessage(bubbleAssistant(partial, false, messageProvider(message), undefined, undefined,
          { ...message, content: partial }).closest(".chat-msg"), message);
      }
      bindMessage(errorBox({ ...error, detail: details }, undefined, message), message);
    }

    function closeProviderMenu({ focus = false } = {}) {
      modelMenuEvents?.abort();
      modelMenuEvents = null;
      modelMenuResize.disconnect();
      if (chatProviderMenu?.matches(":popover-open")) chatProviderMenu.hidePopover();
      chatProviderMenu?.classList.add("hidden");
      chatProviderButton?.setAttribute("aria-expanded", "false");
      if (focus && isActive()) chatProviderButton?.focus({ preventScroll: true });
    }

    function positionProviderMenu() {
      if (!chatProviderMenu || chatProviderMenu.classList.contains("hidden")) return;
      if (!root.isConnected || !chatProviderButton.getClientRects().length) { closeProviderMenu(); return; }
      const anchor = chatProviderButton.getBoundingClientRect();
      if (anchor.bottom <= 0 || anchor.top >= innerHeight || anchor.right <= 0 || anchor.left >= innerWidth) { closeProviderMenu(); return; }
      const margin = 8, gap = 8;
      const above = Math.max(0, anchor.top - gap - margin);
      const below = Math.max(0, innerHeight - anchor.bottom - gap - margin);
      const desired = Math.min(chatProviderMenu.scrollHeight + 2, 384);
      const upwards = above >= desired || above >= below;
      chatProviderMenu.style.maxHeight = `${Math.max(0, Math.min(384, upwards ? above : below))}px`;
      const box = chatProviderMenu.getBoundingClientRect();
      chatProviderMenu.style.left = `${Math.max(margin, Math.min(anchor.left, innerWidth - box.width - margin))}px`;
      chatProviderMenu.style.top = `${Math.max(margin, Math.min(upwards ? anchor.top - box.height - gap : anchor.bottom + gap, innerHeight - box.height - margin))}px`;
    }

    function openProviderMenu() {
      if (!chatProviderMenu || !root.isConnected || destroyed) return;
      // Refresh local installation state without blocking the popover. The
      // shared connectors:changed event updates every open pane if needed.
      void window.YAAM?.getSettings?.({ checkInstallations: true })?.catch?.(() => {});
      closePermissionMenu();
      closeMicMenu();
      closeScheduleMenu();
      closeScheduledList();
      fillProviderList();
      mentionEditor.close();
      updateModelButton();
      chatProviderMenu.classList.remove("hidden");
      chatProviderMenu.setAttribute("aria-label", t("Model settings"));
      chatProviderClose?.setAttribute("aria-label", t("Close"));
      chatProviderButton.setAttribute("aria-expanded", "true");
      // The top layer keeps the menu usable above short, scrolling composers
      // and across split-pane boundaries without moving its owning DOM nodes.
      if (!chatProviderMenu.matches(":popover-open")) chatProviderMenu.showPopover();
      positionProviderMenu();
      modelMenuEvents?.abort();
      modelMenuEvents = new AbortController();
      const options = { signal: modelMenuEvents.signal, passive: true };
      window.addEventListener("resize", positionProviderMenu, options);
      document.addEventListener("scroll", event => {
        if (!chatProviderMenu.contains(event.target)) positionProviderMenu();
      }, { ...options, capture: true });
      document.addEventListener("focusin", () => {
        queueMicrotask(() => {
          if (!chatProviderMenu.contains(document.activeElement) && document.activeElement !== chatProviderButton) closeProviderMenu();
        });
      }, { signal: modelMenuEvents.signal });
      modelMenuResize.observe(chatProviderMenu);
      modelMenuResize.observe(chatProviderButton);
      const option = chatProviderList.querySelector(".is-current") || chatProviderList.querySelector("button");
      (option && !option.disabled ? option : chatProviderMenu).focus({ preventScroll: true });
    }

    function renderPermissions() {
      for (const label of chatPermissionMenu?.querySelectorAll("[data-i18n]") || []) label.textContent = t(label.dataset.i18n);
      chatPermissionMenu?.setAttribute("aria-label", `${t("Permissions")}${provider ? ` · ${providerLabel(provider)}` : ""}`);
      chatPermissionClose?.setAttribute("aria-label", t("Close"));
      const spec = permissions.catalog(provider);
      if (chatPermissionButton) chatPermissionButton.disabled = !spec;
      if (!spec) {
        closePermissionMenu();
        if (chatPermissionLabel) chatPermissionLabel.textContent = t("Permissions");
        return;
      }
      const selected = permissions.decode(provider, permissionMode);
      const fill = (name, control, options, value) => {
        if (!control) return;
        control.replaceChildren(...options.map(item => {
          const option = document.createElement("option");
          option.value = item.value;
          option.disabled = name === "execution" && item.value === "auto" && catalog.autoModeAvailable === false;
          option.textContent = `${t(item.label)} · ${item.value}`;
          return option;
        }));
        control.value = value || "";
        const details = control.nextElementSibling;
        const summary = details.querySelector("summary");
        summary.textContent = control.selectedOptions[0]?.textContent || "";
        summary.setAttribute("aria-label", `${control.labels[0]?.textContent || ""} · ${summary.textContent}`);
        details.querySelector("ul").replaceChildren(...options.map((item, index) => {
          const row = document.createElement("li");
          const label = document.createElement("strong");
          label.textContent = control.options[index].textContent;
          if (item.value === value) row.setAttribute("aria-current", "true");
          const description = document.createElement("p");
          description.className = "chat-permission-description";
          description.textContent = t(item.description);
          row.append(label, description);
          return row;
        }));
        field(`chat-permission-${name}-wrap`)?.classList.toggle("hidden", !options.length);
        const description = field(name === "mode" ? "chat-permission-description" : `chat-permission-${name}-description`);
        if (description) {
          description.textContent = control.selectedOptions[0]?.disabled
            ? t("Antigravity could not confirm Auto mode for this account and device.")
            : t(options.find(item => item.value === value)?.description || "");
          description.classList.toggle("hidden", !options.length);
        }
      };
      fill("mode", chatPermissionMode, spec.modes, selected.mode);
      fill("execution", chatPermissionExecution, spec.executions, selected.execution);
      fill("sandbox", chatPermissionSandbox, spec.sandboxes, selected.sandbox);
      fill("reviewer", chatPermissionReviewer, spec.reviewers, selected.reviewer);
      // Keep the saved reviewer when switching policies, even while Never
      // makes it inactive. Changing one native axis must not reset another.
      updateSettingsLock();
      const modeLabel = t(spec.modes.find(item => item.value === selected.mode).label);
      if (chatPermissionLabel) { chatPermissionLabel.removeAttribute("data-i18n"); chatPermissionLabel.textContent = modeLabel; }
      chatPermissionButton?.setAttribute("aria-label", `${t("Permissions")}: ${modeLabel}`);
      chatPermissionButton?.removeAttribute("data-i18n-aria");
      if (chatPermissionButton) chatPermissionButton.title = [providerLabel(provider), modeLabel,
        ...spec.executions.filter(item => item.value === selected.execution).map(item => t(item.label)),
        ...spec.sandboxes.filter(item => item.value === selected.sandbox).map(item => t(item.label)),
        ...spec.reviewers.filter(item => item.value === selected.reviewer && selected.mode !== "never").map(item => t(item.label))].join(" · ");
      if (accessPainted && accessPainted.chatId === current?.id && chatPermissionMenu?.matches(":popover-open")) {
        paintAccess(accessPainted.chatId, accessPainted.result);
      }
      positionPermissionMenu();
    }

    function closePermissionMenu({ focus = false } = {}) {
      permissionMenuEvents?.abort();
      permissionMenuEvents = null;
      permissionMenuResize.disconnect();
      if (chatPermissionMenu?.matches(":popover-open")) chatPermissionMenu.hidePopover();
      chatPermissionMenu?.classList.add("hidden");
      chatPermissionButton?.setAttribute("aria-expanded", "false");
      if (focus && isActive()) chatPermissionButton?.focus({ preventScroll: true });
    }

    function positionPermissionMenu() {
      if (!chatPermissionMenu || chatPermissionMenu.classList.contains("hidden")) return;
      if (!root.isConnected || !chatPermissionButton?.getClientRects().length) { closePermissionMenu(); return; }
      const anchor = chatPermissionButton.getBoundingClientRect();
      if (anchor.bottom <= 0 || anchor.top >= innerHeight || anchor.right <= 0 || anchor.left >= innerWidth) { closePermissionMenu(); return; }
      const margin = 8, gap = 8;
      const above = Math.max(0, anchor.top - gap - margin);
      const below = Math.max(0, innerHeight - anchor.bottom - gap - margin);
      const desired = Math.min(chatPermissionMenu.scrollHeight + 2, 512);
      const upwards = above >= desired || above >= below;
      chatPermissionMenu.style.maxHeight = `${Math.max(0, Math.min(512, upwards ? above : below))}px`;
      const box = chatPermissionMenu.getBoundingClientRect();
      chatPermissionMenu.style.left = `${Math.max(margin, Math.min(anchor.right - box.width, innerWidth - box.width - margin))}px`;
      chatPermissionMenu.style.top = `${Math.max(margin, Math.min(upwards ? anchor.top - box.height - gap : anchor.bottom + gap, innerHeight - box.height - margin))}px`;
    }

    // The chat's file access: what the user attached, typed, selected or
    // approved, each entry removable. The engine keeps the list.
    const ACCESS_SOURCES = { attachment: "Attached", typed: "Typed path", named: "Named folder",
      knowledge: "Knowledge Base", chat: "Tagged chat", request: "Approved request", declared: "Declared in chat",
      message: 'Delegated in a message' };
    const ACCESS_LEVELS = { read: "Read", create: "Read and create files", write: "Read, create and change in place",
      delete: "Read, create, change in place, rename, move and delete", message: 'Send messages' };
    let accessTicket = 0;

    function paintAccess(chatId, result) {
      if (!chatAccessList) return;
      accessPainted = { chatId, result };
      chatAccessList.replaceChildren();
      const entries = result?.ok && Array.isArray(result.entries) ? result.entries : [];
      chatAccessError?.classList.toggle("hidden", Boolean(result?.ok));
      chatAccessEmpty?.classList.toggle("hidden", !result?.ok || entries.length > 0);
      for (const entry of entries) {
        const item = document.createElement("li");
        item.className = "chat-access-entry";
        const text = document.createElement("div");
        text.className = "chat-access-text";
        const name = document.createElement("span");
        name.className = "chat-access-path";
        name.textContent = entry.chat ? `@${entry.chat}` : entry.path;
        name.title = name.textContent;
        const detail = document.createElement("span");
        detail.className = "chat-access-detail";
        detail.textContent = [t(ACCESS_SOURCES[entry.source] || entry.source),
          t(ACCESS_LEVELS[entry.access] || entry.access)].join(" · ");
        text.append(name, detail);
        if (typeof entry.declared === "string" && entry.declared) {
          // The user's own words that allowed it, as the model quoted them.
          const quote = document.createElement("span");
          quote.className = "chat-access-detail chat-access-quote";
          quote.textContent = t("Your words: “{quote}”", { quote: entry.declared });
          text.append(quote);
        }
        item.append(text);
        chatAccessList.append(item);
        if (current?.subagentOrigin) continue;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "chat-access-remove";
        remove.setAttribute("aria-label", `${t("Remove access")}: ${name.textContent}`);
        remove.title = t("Remove access");
        remove.disabled = permissionsLocked();
        remove.innerHTML = '<span class="home-icon-close" aria-hidden="true"></span>';
        remove.addEventListener("click", async () => {
          if (remove.disabled || permissionsLocked() || current?.id !== chatId || !chatAccessList.contains(remove)) return;
          remove.dataset.pending = "true";
          remove.disabled = true;
          const ticket = ++accessTicket;
          const removal = entry.id ? { grant: entry.id } : entry.chat ? { chat: entry.chat } : { path: entry.path };
          const next = await Promise.resolve(window.YAAM?.removeChatAccess?.(chatId, removal)).catch(() => null);
          if (ticket !== accessTicket || current?.id !== chatId) return;
          paintAccess(chatId, next);
          positionPermissionMenu();
        });
        item.append(remove);
      }
    }

    async function renderAccess() {
      const chatId = current?.id;
      if (!chatAccessList || !chatId || typeof window.YAAM?.chatAccess !== "function") return;
      const ticket = ++accessTicket;
      const result = await Promise.resolve(window.YAAM.chatAccess(chatId)).catch(() => null);
      if (ticket !== accessTicket || current?.id !== chatId) return;
      paintAccess(chatId, result);
      positionPermissionMenu();
    }

    function openPermissionMenu() {
      if (!chatPermissionMenu || !root.isConnected || destroyed || chatPermissionButton.disabled || !provider) return;
      closeProviderMenu();
      closeMicMenu();
      closeScheduleMenu();
      closeScheduledList();
      mentionEditor.close();
      renderPermissions();
      chatPermissionMenu.classList.remove("hidden");
      chatPermissionMenu.setAttribute("aria-label", `${t("Permissions")} · ${providerLabel(provider)}`);
      chatPermissionClose?.setAttribute("aria-label", t("Close"));
      chatPermissionButton.setAttribute("aria-expanded", "true");
      if (!chatPermissionMenu.matches(":popover-open")) chatPermissionMenu.showPopover();
      positionPermissionMenu();
      permissionMenuEvents?.abort();
      permissionMenuEvents = new AbortController();
      const options = { signal: permissionMenuEvents.signal, passive: true };
      window.addEventListener("resize", positionPermissionMenu, options);
      document.addEventListener("scroll", event => {
        if (!chatPermissionMenu.contains(event.target)) positionPermissionMenu();
      }, { ...options, capture: true });
      document.addEventListener("focusin", () => queueMicrotask(() => {
        if (!chatPermissionMenu.contains(document.activeElement) && document.activeElement !== chatPermissionButton) closePermissionMenu();
      }), { signal: permissionMenuEvents.signal });
      permissionMenuResize.observe(chatPermissionMenu);
      permissionMenuResize.observe(chatPermissionButton);
      (chatPermissionMode.hidden ? chatPermissionMode.nextElementSibling.querySelector("summary") : chatPermissionMode).focus({ preventScroll: true });
      renderAccess();
    }

    function paintMicLevel(level) {
      const value = Math.max(0, Math.min(1, Number(level) || 0));
      if (chatMicLevelFill) chatMicLevelFill.style.transform = `scaleX(${value})`;
      chatMicLevel?.setAttribute("aria-valuenow", String(Math.round(value * 100)));
      chatMicLevel?.classList.toggle("is-live", value > 0.04);
    }

    function stopMicPreview() {
      dictation?.stopPreview?.();
      paintMicLevel(0);
    }

    async function startMicPreview() {
      if (destroyed || closing || chatMicMenu?.classList.contains("hidden") || !chatMicDevice?.value) {
        chatMicLevel?.classList.add("hidden");
        stopMicPreview();
        return;
      }
      chatMicLevel?.classList.remove("hidden");
      paintMicLevel(0);
      try { await dictation?.previewDevice?.(chatMicDevice.value); }
      catch { paintMicLevel(0); }
      if (!destroyed && !chatMicMenu.classList.contains("hidden")) positionMicMenu();
    }

    function closeMicMenu({ focus = false } = {}) {
      micMenuEvents?.abort();
      micMenuEvents = null;
      micMenuResize.disconnect();
      stopMicPreview();
      chatMicLevel?.classList.add("hidden");
      if (chatMicMenu?.matches(":popover-open")) chatMicMenu.hidePopover();
      chatMicMenu?.classList.add("hidden");
      chatMic?.setAttribute("aria-expanded", "false");
      if (focus && isActive()) chatMic?.focus({ preventScroll: true });
    }

    function positionMicMenu() {
      if (!chatMicMenu || chatMicMenu.classList.contains("hidden")) return;
      if (!root.isConnected || !chatMic?.getClientRects().length) { closeMicMenu(); return; }
      const anchor = chatMic.getBoundingClientRect();
      if (anchor.bottom <= 0 || anchor.top >= innerHeight || anchor.right <= 0 || anchor.left >= innerWidth) { closeMicMenu(); return; }
      const margin = 8, gap = 8;
      const above = Math.max(0, anchor.top - gap - margin);
      const below = Math.max(0, innerHeight - anchor.bottom - gap - margin);
      const desired = Math.min(chatMicMenu.scrollHeight + 2, 360);
      const upwards = above >= desired || above >= below;
      chatMicMenu.style.maxHeight = `${Math.max(0, Math.min(360, upwards ? above : below))}px`;
      const box = chatMicMenu.getBoundingClientRect();
      chatMicMenu.style.left = `${Math.max(margin, Math.min(anchor.right - box.width, innerWidth - box.width - margin))}px`;
      chatMicMenu.style.top = `${Math.max(margin, Math.min(upwards ? anchor.top - box.height - gap : anchor.bottom + gap, innerHeight - box.height - margin))}px`;
    }

    function fillMicDevices(devices) {
      if (!chatMicDevice) return;
      chatMicDevice.replaceChildren();
      for (const device of devices) {
        const option = document.createElement("option");
        option.value = device.id;
        option.textContent = device.label;
        chatMicDevice.append(option);
      }
      const empty = !devices.length;
      chatMicEmpty?.classList.toggle("hidden", !empty);
      chatMicLevel?.classList.toggle("hidden", empty);
      chatMicDevice.disabled = empty;
      if (chatMicConfirm) chatMicConfirm.disabled = empty;
    }

    async function openMicMenu() {
      if (!chatMicMenu || !root.isConnected || destroyed || closing) return;
      closeProviderMenu();
      closePermissionMenu();
      closeScheduleMenu();
      closeScheduledList();
      mentionEditor.close();
      slashEditor?.close?.();
      if (chatMicLanguage) {
        let storage;
        try { storage = window.localStorage; } catch { /* optional preference */ }
        chatMicLanguage.value = window.YAAMChatDictation.preferredLanguage(storage, language());
      }
      chatMicMenu.classList.remove("hidden");
      chatMic?.setAttribute("aria-expanded", "true");
      if (!chatMicMenu.matches(":popover-open")) chatMicMenu.showPopover();
      positionMicMenu();
      micMenuEvents?.abort();
      micMenuEvents = new AbortController();
      const options = { signal: micMenuEvents.signal, passive: true };
      window.addEventListener("resize", positionMicMenu, options);
      document.addEventListener("scroll", event => {
        if (!chatMicMenu.contains(event.target)) positionMicMenu();
      }, { ...options, capture: true });
      micMenuResize.observe(chatMicMenu);
      micMenuResize.observe(chatMic);
      fillMicDevices([]);
      chatMicDevice.disabled = true;
      if (chatMicConfirm) chatMicConfirm.disabled = true;
      try {
        const devices = await dictation?.listDevices?.() || [];
        if (destroyed || chatMicMenu.classList.contains("hidden")) return;
        fillMicDevices(devices);
        await startMicPreview();
        chatMicDevice?.focus({ preventScroll: true });
      } catch {
        closeMicMenu();
        showChatError("Could not access the microphone.");
      }
    }

    function closeScheduleMenu({ focus = false } = {}) {
      scheduleMenuEvents?.abort();
      scheduleMenuEvents = null;
      scheduleMenuResize.disconnect();
      if (chatScheduleMenu?.matches(":popover-open")) chatScheduleMenu.hidePopover();
      chatScheduleMenu?.classList.add("hidden");
      chatScheduleButton?.setAttribute("aria-expanded", "false");
      if (focus && isActive()) chatScheduleButton?.focus({ preventScroll: true });
    }

    function positionScheduleMenu() {
      if (!chatScheduleMenu || chatScheduleMenu.classList.contains("hidden")) return;
      if (!root.isConnected || !chatScheduleButton?.getClientRects().length) { closeScheduleMenu(); return; }
      const anchor = chatScheduleButton.getBoundingClientRect();
      if (anchor.bottom <= 0 || anchor.top >= innerHeight || anchor.right <= 0 || anchor.left >= innerWidth) { closeScheduleMenu(); return; }
      const margin = 8, gap = 8;
      const above = Math.max(0, anchor.top - gap - margin);
      const below = Math.max(0, innerHeight - anchor.bottom - gap - margin);
      const desired = Math.min(chatScheduleMenu.scrollHeight + 2, 360);
      const upwards = above >= desired || above >= below;
      chatScheduleMenu.style.maxHeight = `${Math.max(0, Math.min(360, upwards ? above : below))}px`;
      const box = chatScheduleMenu.getBoundingClientRect();
      chatScheduleMenu.style.left = `${Math.max(margin, Math.min(anchor.right - box.width, innerWidth - box.width - margin))}px`;
      chatScheduleMenu.style.top = `${Math.max(margin, Math.min(upwards ? anchor.top - box.height - gap : anchor.bottom + gap, innerHeight - box.height - margin))}px`;
    }

    function openScheduleMenu() {
      if (!chatScheduleMenu || !root.isConnected || destroyed || closing || !canSchedule()) return;
      closeProviderMenu();
      closePermissionMenu();
      closeMicMenu();
      closeScheduledList();
      mentionEditor.close();
      slashEditor?.close?.();
      const existing = scheduledEdits.get(current)?.entry.sendAt;
      const existingDate = existing ? new Date(existing) : null;
      const initial = existingDate && window.YAAMChatSchedule.isFuture(existingDate)
        ? existingDate
        : new Date(Date.now() + 5 * 60 * 1000);
      if (chatScheduleWhen) {
        chatScheduleWhen.min = window.YAAMChatSchedule.minLocalValue();
        chatScheduleWhen.value = window.YAAMChatSchedule.toLocalValue(initial);
      }
      for (const label of chatScheduleMenu.querySelectorAll("[data-i18n]")) label.textContent = t(label.dataset.i18n);
      chatScheduleMenu.setAttribute("aria-label", t("Schedule send"));
      chatScheduleClose?.setAttribute("aria-label", t("Close"));
      chatScheduleMenu.classList.remove("hidden");
      chatScheduleButton?.setAttribute("aria-expanded", "true");
      if (!chatScheduleMenu.matches(":popover-open")) chatScheduleMenu.showPopover();
      positionScheduleMenu();
      scheduleMenuEvents?.abort();
      scheduleMenuEvents = new AbortController();
      const options = { signal: scheduleMenuEvents.signal, passive: true };
      window.addEventListener("resize", positionScheduleMenu, options);
      document.addEventListener("scroll", event => {
        if (!chatScheduleMenu.contains(event.target)) positionScheduleMenu();
      }, { ...options, capture: true });
      scheduleMenuResize.observe(chatScheduleMenu);
      scheduleMenuResize.observe(chatScheduleButton);
      chatScheduleWhen?.focus({ preventScroll: true });
    }

    function closeScheduledList({ focus = false } = {}) {
      scheduledListEvents?.abort();
      scheduledListEvents = null;
      scheduledListResize.disconnect();
      if (chatScheduledList?.matches(":popover-open")) chatScheduledList.hidePopover();
      chatScheduledList?.classList.add("hidden");
      chatScheduledBadge?.setAttribute("aria-expanded", "false");
      if (focus && isActive()) chatScheduledBadge?.focus({ preventScroll: true });
    }

    function positionScheduledList() {
      if (!chatScheduledList || chatScheduledList.classList.contains("hidden")) return;
      if (!root.isConnected || !chatScheduledBadge?.getClientRects().length) { closeScheduledList(); return; }
      const anchor = chatScheduledBadge.getBoundingClientRect();
      if (anchor.bottom <= 0 || anchor.top >= innerHeight || anchor.right <= 0 || anchor.left >= innerWidth) { closeScheduledList(); return; }
      const margin = 8, gap = 8;
      const above = Math.max(0, anchor.top - gap - margin);
      const below = Math.max(0, innerHeight - anchor.bottom - gap - margin);
      const desired = Math.min(chatScheduledList.scrollHeight + 2, 420);
      const upwards = above >= desired || above >= below;
      chatScheduledList.style.maxHeight = `${Math.max(0, Math.min(420, upwards ? above : below))}px`;
      const box = chatScheduledList.getBoundingClientRect();
      chatScheduledList.style.left = `${Math.max(margin, Math.min(anchor.right - box.width, innerWidth - box.width - margin))}px`;
      chatScheduledList.style.top = `${Math.max(margin, Math.min(upwards ? anchor.top - box.height - gap : anchor.bottom + gap, innerHeight - box.height - margin))}px`;
    }

    function openScheduledList() {
      if (!chatScheduledList || !root.isConnected || destroyed || !scheduled.length) return;
      closeProviderMenu();
      closePermissionMenu();
      closeMicMenu();
      closeScheduleMenu();
      mentionEditor.close();
      slashEditor?.close?.();
      chatScheduledList.classList.remove("hidden");
      chatScheduledBadge?.setAttribute("aria-expanded", "true");
      chatScheduledList.setAttribute("aria-label", t("Scheduled messages"));
      if (!chatScheduledList.matches(":popover-open")) chatScheduledList.showPopover();
      renderScheduled({ fill: true });
      positionScheduledList();
      scheduledListEvents?.abort();
      scheduledListEvents = new AbortController();
      const options = { signal: scheduledListEvents.signal, passive: true };
      window.addEventListener("resize", positionScheduledList, options);
      document.addEventListener("scroll", event => {
        if (!chatScheduledList.contains(event.target)) positionScheduledList();
      }, { ...options, capture: true });
      scheduledListResize.observe(chatScheduledList);
      scheduledListResize.observe(chatScheduledBadge);
      chatScheduledList.focus({ preventScroll: true });
    }

    function supportedEfforts() {
      const selected = catalog.models.find((item) => item.id === model);
      // An explicit empty model list means this model does not accept effort,
      // even when another model supplies provider-wide fallback values.
      return Array.isArray(selected?.efforts) ? selected.efforts : catalog.efforts || [];
    }

    function selectionReady() {
      if (offline || !provider || !model || catalogLoading || !catalogReady) return false;
      if (!catalog.models.some((item) => item.id === model)) return false;
      const efforts = supportedEfforts();
      return efforts.length ? efforts.includes(effort) : effort === "";
    }

    function fillEffort() {
      const selected = catalog.models.find((item) => item.id === model);
      const efforts = supportedEfforts();
      if (chatEffort) chatEffort.disabled = settingsLocked() || catalogLoading || !provider;
      if (current?.subagentOrigin) {
        chatEffortWrap?.classList.toggle("hidden", !effort);
        if (chatEffort) { chatEffort.max = String(Math.max(0, efforts.length - 1)); chatEffort.value = String(Math.max(0, efforts.indexOf(effort))); }
        updateEffortLabel();
        return;
      }
      if (!provider || !efforts.length) {
        chatEffortWrap?.classList.add("hidden");
        // A failed listing tells us nothing about the draft's saved effort.
        if (!provider || catalogReady) effort = "";
        updateEffortLabel();
        return;
      }
      chatEffortWrap?.classList.remove("hidden");
      chatEffort.max = String(efforts.length - 1);
      let index = efforts.indexOf(effort);
      if (index < 0) {
        const fallback =
          selected?.defaultEffort || efforts[Math.min(1, efforts.length - 1)] || efforts[0];
        index = Math.max(0, efforts.indexOf(fallback));
        effort = efforts[index] || "";
      }
      chatEffort.value = String(index);
      updateEffortLabel();
    }

    function fillModel() {
      if (!chatModel) return;
      chatModel.replaceChildren();
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = t(catalogLoading ? "Loading models..." : "Model");
      chatModel.append(placeholder);
      for (const item of catalog.models) {
        const option = document.createElement("option");
        option.value = item.id;
        option.textContent = item.label || item.id;
        chatModel.append(option);
      }
      if (model && (!catalog.models.length || (current?.subagentOrigin && !catalog.models.some(item => item.id === model)))) {
        const saved = document.createElement("option");
        saved.value = model;
        saved.textContent = model;
        chatModel.append(saved);
      }
      if (model && (current?.subagentOrigin || !catalog.models.length || catalog.models.some((item) => item.id === model))) {
        chatModel.value = model;
      } else {
        model = catalog.defaultModel || catalog.models[0]?.id || "";
        chatModel.value = model;
      }
      chatModel.title = catalog.models.find((item) => item.id === model)?.label || model || t("Model");
      chatModel.disabled = Boolean(current?.subagentOrigin) || catalogLoading || !provider || !catalog.models.length;
      chatModel.setAttribute("aria-busy", String(catalogLoading));
      fillEffort();
      updateComposer();
    }

    async function loadCatalog(id) {
      const token = ++catalogToken;
      catalogLoading = !offline;
      catalogReady = false;
      catalog = { models: [], efforts: [], defaultModel: "" };
      fillModel();
      if (offline) return;
      let result;
      try { result = await window.YAAM?.listProviderModels?.(id); }
      catch { /* An IPC failure is distinct from a native connector failure. */ }
      if (token !== catalogToken) return;
      catalogLoading = false;
      if (!result?.ok || !result.models?.length) {
        fillModel();
        if (result?.stale && connectedProviders().includes(id)) void loadCatalog(id);
        else if (!result?.offline && !result?.disconnected && !offline && !result?.stale) {
          void window.YAAM?.showError?.("LLM Connectors", result?.errorKey || "Could not load models.", result?.vars);
        }
        return;
      }
      catalogReady = true;
      catalog = {
        models: result.models || [],
        efforts: result.efforts || [],
        defaultModel: result.defaultModel || "",
        autoModeAvailable: result.autoModeAvailable,
      };
      if (id === "antigravity") renderPermissions();
      fillModel();
    }

    function setProvider(id, selectedModel = "", selectedEffort = "", selectedPermission) {
      const previousProvider = provider;
      const connected = connectedProviders();
      provider = connected.includes(id) ? id : "";
      // Only a brand-new empty pane may fall back from an inherited selection.
      // Keep existing drafts bound to their intended account until the person
      // chooses a replacement or explicitly reconnects it.
      const inherited = restoringComposer && !hasSavedChat && !current?.messages.length && !current?.subagentOrigin &&
        !recoveredPending && !chatInput.value && !quotes.length && !attachments.length && !chatKb.length;
      unavailableSelection = id && !provider && !inherited
        ? { provider: id, model: selectedModel, effort: selectedEffort, permissionMode: selectedPermission } : null;
      model = provider ? selectedModel : "";
      effort = provider ? selectedEffort : "";
      permissionMode = permissions.normalize(provider, selectedPermission ?? (provider === previousProvider ? permissionMode : "ask"));
      if (current && !unavailableSelection && !messageEdit && !edits.has(current) && !scheduledEdits.has(current)) current.permissionMode = permissionMode;
      renderPermissions();
      chatProviderSymbol?.replaceChildren(providerIcon(provider));
      const caption = provider ? providerLabel(provider) : t("Provider");
      if (chatProviderLabel) {
        chatProviderLabel.removeAttribute("data-i18n");
        chatProviderLabel.textContent = caption;
      }
      updateModelButton();
      chatLlmOptions?.classList.toggle("hidden", !provider);
      if (provider && provider === previousProvider && (catalogReady || catalogLoading)) fillModel();
      else if (provider) loadCatalog(provider);
      else {
        ++catalogToken;
        catalogLoading = false;
        catalogReady = false;
        catalog = { models: [], efforts: [], defaultModel: "" };
        fillModel();
      }
      fillProviderList();
      if (previousProvider !== provider) {
        ++slashRequest;
        slashCatalog = [];
        slashExpires = 0;
        slashLoading = slashFailure = false;
        slashEditor?.update?.();
      }
    }

    function fillProviderList() {
      if (!chatProviderList) return;
      const connected = connectedProviders();
      chatProviderList.replaceChildren();
      chatProviderEmpty?.classList.toggle("hidden", connected.length > 0);
      for (const id of connected) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "chat-provider-option";
        button.dataset.provider = id;
        button.disabled = settingsLocked();
        button.setAttribute("aria-pressed", String(id === provider));
        if (id === provider) button.classList.add("is-current");
        const light = document.createElement("span");
        light.className = "connector-light";
        light.dataset.status = "connected";
        const label = document.createElement("span");
        label.textContent = providerLabel(id);
        light.setAttribute("aria-hidden", "true");
        button.append(providerIcon(id), label, light);
        button.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (settingsLocked()) return;
          if (id !== provider) setProvider(id);
          else if (!catalogReady && !catalogLoading) loadCatalog(id);
          // Keep all three controls available until the user finishes choosing.
          (chatProviderList.querySelector(`[data-provider="${id}"]`) || chatModel).focus({ preventScroll: true });
          positionProviderMenu();
        });
        chatProviderList.append(button);
      }
    }

    const stopConnectorWatch = window.YAAM?.onConnectorsChanged?.(() => {
      if (destroyed) return;
      const connected = connectedProviders();
      if (provider && !connected.includes(provider)) setProvider(provider, model, effort, permissionMode);
      else if (unavailableSelection && connected.includes(unavailableSelection.provider)) {
        const saved = unavailableSelection;
        setProvider(saved.provider, saved.model, saved.effort, saved.permissionMode);
      } else fillProviderList();
      positionProviderMenu();
      renderQueue();
      if (!offline && !closing) { armScheduled(); queues.get(current)?.schedule(); }
    }) ?? (() => {});

    let restoreInputFocus = false;
    const stopInternetWatch = window.YAAM?.onInternetChanged?.(value => {
      if (destroyed || offline === value) return;
      offline = value;
      if (chatOffline) chatOffline.hidden = !offline;
      if (offline) {
        restoreInputFocus = document.activeElement === chatInput;
        // Keep a valid catalog and the entire draft, discard only an unfinished lookup.
        ++catalogToken;
        if (catalogLoading) { catalogLoading = false; fillModel(); }
        scheduleClock.clear();
        closeScheduleMenu();
        closeMicMenu();
        mentionEditor.close();
        slashEditor?.close?.();
        typingHints?.hide();
      } else if (!closing) {
        if (provider && !catalogReady && !catalogLoading) void loadCatalog(provider);
        armScheduled();
        queues.get(current)?.schedule();
        if (hintsVisible && root.isConnected) refreshTypingHints();
      }
      renderQueue();
      updateComposer();
      if (!offline && restoreInputFocus && document.activeElement === document.body && !chatInput.disabled) {
        focusInput({ reveal: false });
      }
    }) ?? (() => {});

    function appendAttachmentFolderIcon(chip, item) {
      if (item.kind !== "folder") return;
      const icon = document.createElement("span");
      icon.className = "chat-attachment-folder-icon";
      icon.setAttribute("role", "img");
      icon.setAttribute("aria-label", t("Folder"));
      icon.title = `${t("Folder")}: ${item.path || item.name || ""}`;
      chip.append(icon);
    }

    function attachmentCard(item, caption, options) {
      if (item.kind !== "folder") {
        const figure = window.YAAMOutputPreview.createAttachment(item, caption, {
          conversationId: current?.id || paneId, ...options,
        });
        figure.classList.add("chat-chip");
        return figure;
      }
      const chip = document.createElement("span");
      chip.className = "chat-chip";
      appendAttachmentFolderIcon(chip, item);
      chip.append(caption);
      return chip;
    }

    function attachmentChipName(item) {
      const name = document.createElement("span");
      name.className = "chat-chip-name";
      name.textContent = item.name || item.path || "";
      if (item.path) {
        name.dataset.outputLink = item.path;
        name.setAttribute("role", "link");
        name.tabIndex = 0;
        name.title = t("Cmd/Ctrl + click to open");
      }
      return name;
    }

    function appendMessageAttachments(bubble, items, options) {
      if (!items?.length) return;
      const files = document.createElement("div");
      files.className = "chat-attachments";
      for (const item of items) files.append(attachmentCard(item, attachmentChipName(item), options));
      bubble.append(files);
    }

    function renderAttachments() {
      refreshStateSummary();
      if (!chatAttachments) return;
      chatAttachments.replaceChildren();
      chatAttachments.classList.toggle("hidden", attachments.length === 0 && !pastedImages.size);
      attachments.forEach((item, index) => {
        const name = document.createElement("button");
        name.type = "button";
        name.className = "chat-chip-name chat-chip-mention";
        name.textContent = item.name;
        labelButton(name, `${t("Mention attachment")}: ${item.name}`);
        name.addEventListener("click", () => mentionEditor.choose(item));
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "chat-attachment-remove";
        remove.setAttribute("aria-label", `${t("Delete")}: ${item.name}`);
        remove.textContent = "×";
        remove.addEventListener("click", () => {
          attachments.splice(index, 1);
          renderAttachments();
        });
        const caption = document.createDocumentFragment();
        caption.append(name, remove);
        chatAttachments.append(attachmentCard(item, caption, {draft: true}));
      });
      for (const pending of pastedImages) {
        const chip = document.createElement("span");
        chip.className = "chat-chip chat-paste-pending";
        chip.setAttribute("role", "status");
        chip.setAttribute("aria-busy", "true");
        chip.title = pending.file.name || t("Pasted image");
        const spinner = document.createElement("span");
        spinner.className = "loading loading-spinner loading-xs";
        spinner.setAttribute("aria-hidden", "true");
        const label = document.createElement("span");
        label.className = "chat-chip-name";
        label.textContent = t("Adding image…");
        chip.append(spinner, label);
        chatAttachments.append(chip);
      }
      mentionEditor.update();
      updateComposer();
    }

    function renderChatKbList() {
      if (!chatKbList) return;
      chatKbContext?.classList.toggle("hidden", chatKb.length === 0);
      if (chatKbCount) chatKbCount.textContent = String(chatKb.length);
      chatKbList.replaceChildren();
      for (const [index, item] of chatKb.entries()) {
        const row = document.createElement("div");
        row.className = "chat-kb-item";
        row.setAttribute("role", "listitem");
        const icon = document.createElement("span");
        icon.className = `kb-row-icon ${kbIconClass(item.kind, item)}`;
        icon.setAttribute("aria-hidden", "true");
        const name = document.createElement("span");
        name.className = "chat-kb-item-name";
        name.textContent = kbDisplayName(item);
        name.title = item.path || name.textContent;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "chat-kb-remove";
        remove.setAttribute("aria-label", `${t("Delete")}: ${name.textContent}`);
        const close = document.createElement("span");
        close.className = "home-icon-close";
        close.setAttribute("aria-hidden", "true");
        remove.append(close);
        remove.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          const id = kbItemId(item);
          chatKb = chatKb.filter((entry) => kbItemId(entry) !== id);
          renderChatKbList();
          const buttons = chatKbList.querySelectorAll("button");
          (buttons[Math.min(index, buttons.length - 1)] || chatKbAdd)?.focus();
        });
        row.append(icon, name, remove);
        chatKbList.append(row);
      }
      composer.changed();
      typingHints?.refreshContext();
    }

    function appendUserText(bubble, message, content, searchOnly = false) {
      const text = document.createElement("div");
      text.className = "chat-bubble-text";
      const targets = [...(message.attachments || []), ...mentionTargets(message.chatTargets)];
      const savedQuotes = cloneQuotes(message.quotes);
      const structured = savedQuotes.length && typeof message.promptText === "string" &&
        quotedPrompt(message.promptText, savedQuotes).trim() === (message.content || "").trim();
      const render = (container, source) => window.YAAMChatMentions.render(container, source, targets, { quoteBlocks: true });
      if (structured) {
        text.classList.add("chat-bubble-text--quoted");
        for (const source of savedQuotes) {
          const holder = document.createElement("div");
          const block = document.createElement("blockquote");
          block.className = "chat-message-quote";
          const body = document.createElement("div");
          body.className = "chat-message-quote-text";
          const passage = quoteText(source);
          body.textContent = passage === null ? t("Quoted message is no longer available.") : `"${passage}"`;
          highlightChatMentions(body, message, !searchOnly);
          block.append(body);
          holder.append(block);
          text.append(...holder.childNodes);
        }
        if (message.promptText) {
          const prompt = document.createElement("div");
          prompt.className = "chat-message-prompt";
          render(prompt, message.promptText);
          text.append(prompt);
        }
      } else render(text, content || "");
      if (!searchOnly) window.YAAMMarkdown.linkifyText(text);
      highlightChatMentions(text, message, !searchOnly);
      bubble.append(text);
      if (!searchOnly) messageFolds.wrap([text], viewingSubagent ? "subagent-input" : messageFoldKey(message), structured ? null : content);
    }

    // Project virtual rows without mounting previews or changing scroll geometry.
    async function searchDeferredContent(wrap) {
      const message = messageElements.get(wrap)?.view;
      if (!message) return "";
      const user = message.role === "user";
      const content = (user ? window.YAAMSubagentConversation.visibleInput(current, message) : message.content) || "";
      if (!message.attachments?.length && !message.quotes?.length) {
        if (user && !/[@>]/.test(content)) return content;
        // A single paragraph of ordinary prose needs no Markdown renderer.
        if (!user && /^[\p{L}\p{N} ,.!?]*$/u.test(content) && !/^(?: {4}| {0,3}\d+\. )/.test(content)) return content;
      }
      // An inert document keeps embedded Markdown images and media dormant.
      const template = document.createElement("template");
      const bubble = template.content.ownerDocument.createElement("div");
      if (user) appendUserText(bubble, message, content, true);
      else {
        const options = { ...markdownOptions(message), publicOnly: true };
        const payload = { op: "output", source: content, options, labels: YAAMRenderLabels(), ephemeral: true };
        const result = await window.YAAM.renderContent(payload);
        if (!wrap.isConnected) return "";
        bubble.className = "chat-bubble-assistant";
        if (result?.ok) {
          template.innerHTML = result.value;
          bubble.append(template.content);
        } else {
          const fallback = bubble.ownerDocument.createElement("pre");
          fallback.className = "markdown-render-fallback";
          fallback.textContent = content;
          bubble.append(fallback);
        }
        highlightChatMentions(bubble, message, false);
      }
      if (message.attachments?.length) {
        const files = document.createElement("div");
        for (const item of message.attachments) if (item.kind === "folder") files.append(attachmentChipName(item));
        bubble.append(files);
      }
      return bubble;
    }

    function fillUser(wrap, message, deferred) {
      // Provider transports use the user role for task instructions too. The
      // saved seed records their real author independently of that wire role.
      const fromParent = message.subagentSeed === "assignment" || message.sender === "parent";
      wrap.className = `chat-msg chat-msg--${fromParent ? "parent" : "user"}${deferred ? " is-deferred" : ""}`;
      wrap.replaceChildren();
      const bubble = document.createElement("div");
      bubble.className = `chat-bubble chat-bubble-${fromParent ? "parent" : "user"}`;
      if (fromParent) {
        const label = document.createElement("div");
        label.className = "chat-parent-message-label";
        const origin = messageProvider(message) || messageProvider(
          current?.messages?.find(item => item.subagentSeed === "result") || {});
        if (origin) label.append(providerIcon(origin));
        const caption = document.createElement("span");
        caption.dataset.i18n = "Task from parent agent";
        caption.textContent = t("Task from parent agent");
        label.append(caption);
        if (origin) {
          const name = document.createElement("span");
          name.className = "chat-parent-provider";
          name.textContent = providerLabel(origin);
          label.append(name);
        }
        bubble.append(label);
      }
      const sent = sentTimeElement(message.sentAt, "chat-message-time", "Sent {when}");
      if (sent) wrap.append(sent);
      const content = window.YAAMSubagentConversation.visibleInput(current, message);
      if (deferred) {
        wrap.style.minHeight = `${deferredHeight(message)}px`;
        const text = document.createElement("div");
        text.className = "chat-bubble-text chat-deferred-preview";
        text.textContent = threadWindow.previewText(content === message.content ? message : { ...message, content }) || (message.quotes?.length ? t("Quoted text") : "");
        highlightChatMentions(text, message);
        bubble.append(text);
        wrap.append(bubble);
        bindMessage(wrap, message);
        return wrap;
      }
      wrap.style.minHeight = "";
      appendUserText(bubble, message, content);
      appendMessageAttachments(bubble, message.attachments, {userMessage: !fromParent});
      wrap.append(bubble);
      bindMessage(wrap, message);
      window.YAAMChatAttachmentPreview?.prepare?.(wrap);
      return wrap;
    }

    function bubbleUser(message, before) {
      // The first message ends the empty state together with its animation.
      if (inspiration?.element.parentNode === chatThread) dropEmptyState();
      chatThread.querySelector(".chat-empty")?.remove();
      const wrap = document.createElement("div");
      fillUser(wrap, message, false);
      placeThreadNode(wrap, before);
      return wrap;
    }

    function bindMessage(element, message) {
      if (element && current) {
        const editing = messageEdit?.message === timeline.source(message);
        element.classList.toggle("is-editing-message", editing);
        if (editing) element.setAttribute("aria-current", "true");
        else element.removeAttribute("aria-current");
        element.toggleAttribute("data-chat-search-excluded", window.YAAMHistorySearchText.isActivity(message)
          || Boolean(message.role && !["user", "assistant"].includes(message.role)));
        messageElements.set(element, { owner: current, message: timeline.source(message), view: message });
      }
    }

    function timelineAnchorIndex(items) {
      const position = current?.readingPosition;
      const index = position?.anchor?.index;
      if (!current?.messages || !Number.isSafeInteger(index) || !current.messages[index]) return -1;
      const message = current.messages[index];
      return items.findIndex(item => timeline.source(item) === message);
    }

    function deferredUser(message, before) {
      const wrap = document.createElement("div");
      fillUser(wrap, message, true);
      placeThreadNode(wrap, before);
      return wrap;
    }

    function deferredAssistant(message, before) {
      const wrap = document.createElement("div");
      fillAssistant(wrap, message, { deferred: true });
      placeThreadNode(wrap, before);
      return wrap;
    }

    function appendAssistant(message, states, before) {
      const el = bubbleAssistant(message.content || "", message.status === "running", messageProvider(message),
        states?.get(message), before, message);
      const wrap = el.closest(".chat-msg");
      bindMessage(wrap, message);
      if (message.status === "cancelled") {
        const status = document.createElement("div");
        status.className = "chat-message-status";
        status.textContent = t("Stopped");
        el.after(status);
      }
      if (message.error) bindMessage(errorBox(message.error, wrap.nextSibling, message), message);
      for (const run of runs.values()) {
        if (run.assistant === timeline.source(message) && timeline.range(message)?.live !== false) { run.el = el; run.view = message; }
      }
      return wrap;
    }

    function hydrateElement(wrap) {
      if (!wrap || !wrap.classList.contains("is-deferred") || !wrap.isConnected) return wrap;
      const binding = messageElements.get(wrap);
      if (!binding || binding.owner !== current) return wrap;
      const message = binding.view || binding.message;
      if (message.role !== "user" && message.role !== "assistant") return wrap;
      reading.beforeRender();
      hydrateObserver?.unobserve(wrap);
      if (message.role === "user") fillUser(wrap, message, false);
      else {
        const bubble = fillAssistant(wrap, message, { running: message.status === "running" });
        if (message.status === "cancelled" && !wrap.querySelector(".chat-message-status")) {
          const status = document.createElement("div");
          status.className = "chat-message-status";
          status.textContent = t("Stopped");
          bubble.after(status);
        }
        for (const run of runs.values()) if (run.assistant === timeline.source(message) && timeline.range(message)?.live !== false) { run.el = bubble; run.view = message; }
        window.YAAMChatCodeExecution?.refresh(wrap);
      }
      observeHydrated(wrap);
      reading.afterRender();
      scheduleMinimapPosition();
      return wrap;
    }

    function dehydrateElement(wrap, { measured = false } = {}) {
      if (!wrap || wrap.classList.contains("is-deferred") || !wrap.classList.contains("chat-msg")) return;
      if (search?.containsMatch(wrap) || wrap.contains(messageDrag?.bubble || null) || window.getSelection()?.containsNode(wrap, true)) return;
      const binding = messageElements.get(wrap);
      if (!binding || binding.owner !== current) return;
      const message = binding.view || binding.message;
      if (message.status === "running" || message.error || message.status === "error") return;
      for (const run of runs.values()) if (run.el && wrap.contains(run.el)) return;
      reading.beforeRender();
      // Keep the measured space while offscreen. Shrinking a long reply to
      // an estimate changes the scrollbar range and can clamp a wheel gesture.
      // A batch measures every element before its first DOM change.
      if (!measured) rememberMessageHeight(wrap, message);
      wrap.querySelector(".chat-message-status")?.remove();
      if (message.role === "user") fillUser(wrap, message, true);
      else fillAssistant(wrap, message, { deferred: true });
      observeDeferred(wrap);
      reading.afterRender();
    }

    function observeDeferred(wrap) {
      if (hydrateObserver && wrap?.classList.contains("is-deferred")) {
        hydrateObserver.observe(wrap);
        prefetchObserver?.observe(wrap);
      }
    }

    // Well beyond the hydration margin, placeholders get their rendering
    // prepared in the background (asynchronous IPC): scrolling to them then
    // hydrates from the renderer cache instead of the synchronous engine call.
    function ensurePrefetchObserver() {
      if (prefetchObserver || !chatThread || !window.YAAMChatRenderPrefetch) return;
      prefetchObserver = new IntersectionObserver(entries => {
        const messages = [];
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          prefetchObserver?.unobserve(entry.target);
          const binding = messageElements.get(entry.target);
          if (binding && binding.owner === current) messages.push(binding.view || binding.message);
        }
        if (messages.length) void window.YAAMChatRenderPrefetch.prepare(messages);
      }, { root: chatThread, rootMargin: `${threadWindow.HYDRATE_MARGIN * 4}px 0px` });
    }

    function observeHydrated(wrap) {
      if (!wrap || !root.isConnected) return;
      try { minimapResize.observe(wrap); } catch { /* detached */ }
    }

    // Hydrating several messages restores the reading position once, after
    // the batch, instead of measuring the transcript between two messages.
    function hydrateBatch(elements) {
      if (!elements.length) return;
      if (elements.length === 1) { hydrateElement(elements[0]); return; }
      reading.beforeRender();
      try { for (const element of elements) hydrateElement(element); }
      finally { reading.afterRender(); }
    }

    function ensureHydrateObserver() {
      ensurePrefetchObserver();
      if (hydrateObserver || !chatThread) return;
      hydrateObserver = new IntersectionObserver(entries => {
        hydrateBatch(entries.filter(entry => entry.isIntersecting).map(entry => entry.target));
      }, { root: chatThread, rootMargin: `${threadWindow.HYDRATE_MARGIN}px 0px` });
    }

    function disconnectHydrateObserver() {
      hydrateObserver?.disconnect();
      hydrateObserver = null;
      prefetchObserver?.disconnect();
      prefetchObserver = null;
    }

    function syncThreadWindow({ dehydrate = false } = {}) {
      if (!chatThread || viewingSubagent) return;
      const rootBox = chatThread.getBoundingClientRect();
      if (!rootBox.height) return;
      // Read every position (one layout), then change the DOM. Interleaving
      // the two forced a full reflow of the transcript per message.
      const hydrate = [], dehydrateList = [];
      for (const child of chatThread.children) {
        if (!child.classList.contains("chat-msg")) continue;
        const box = child.getBoundingClientRect();
        const away = threadWindow.distance(box, rootBox);
        if (child.classList.contains("is-deferred")) {
          if (away <= threadWindow.HYDRATE_MARGIN) hydrate.push(child);
        } else if (dehydrate && away > threadWindow.DEHYDRATE_MARGIN) dehydrateList.push(child);
      }
      if (!hydrate.length && !dehydrateList.length) return;
      for (const child of dehydrateList) rememberMessageHeight(child, (messageElements.get(child)?.view || messageElements.get(child)?.message));
      reading.beforeRender();
      try {
        for (const child of dehydrateList) dehydrateElement(child, { measured: true });
        for (const child of hydrate) hydrateElement(child);
      } finally { reading.afterRender(); }
    }

    function scheduleThreadWindow() {
      if (threadWindowFrame) return;
      threadWindowFrame = requestAnimationFrame(() => {
        threadWindowFrame = 0;
        syncThreadWindow();
        clearTimeout(dehydrateTimer);
        dehydrateTimer = setTimeout(() => syncThreadWindow({ dehydrate: true }), 220);
      });
    }

    function hydrateAll() {
      hydrateBatch([...chatThread.querySelectorAll(".chat-msg.is-deferred")]);
    }

    function hydrateReadingWindow() {
      const children = [...chatThread.querySelectorAll(".chat-msg")];
      if (!children.length) return;
      const anchor = current?.messages?.[current.readingPosition?.anchor?.index];
      const hydrate = threadWindow.initialHydration(children.length, {
        atBottom: !current?.readingPosition || current.readingPosition.atBottom !== false,
        anchorIndex: anchor ? children.findIndex(child => messageElements.get(child)?.message === anchor) : -1,
        heavy: isHeavyThread(),
      });
      hydrateBatch(children.filter((child, index) => hydrate.has(index)));
    }

    function hydrateHistoryHits(query, { ignoreCase }) {
      const normalize = value => window.YAAMHistorySearchText.normalize(value, { ignoreCase });
      const needle = normalize(query);
      if (!needle) return;
      const parts = needle.split(/\s+/u).filter(Boolean);
      hydrateBatch([...chatThread.querySelectorAll(".chat-msg.is-deferred")].filter(wrap => {
        const message = messageElements.get(wrap)?.view;
        if (!message || wrap.hasAttribute("data-chat-search-excluded")) return false;
        const source = normalize(`${message?.content || ""} ${message?.answerText || ""} ${(message?.attachments || []).map(item => item.name || item.path).join(" ")}`);
        if (!parts.every(part => source.includes(part))) return false;
        // A raw candidate may occur only in a folded block. Avoid rendering it
        // just to discover that the visible answer has no matching words.
        if (message.role === "user" || !window.YAAMHistorySearchText.hasProtocol(message.content || "")) return true;
        const visible = normalize([window.YAAMLlmOutput.answerText(message.content),
          ...(message.attachments || []).map(item => item.name || item.path)].join(" "));
        return parts.every(part => visible.includes(part));
      }));
    }

    function appendTimelineItem(item, mailStates, states, hydrate) {
      if (item.role === "timeline-event") {
        if (item.kind === "terminal") terminals?.append(item.id);
        else if (item.kind === "provider_compaction") renderProviderCompactions({ context: { ...item.message.context, compactions: [item.event] } });
        else if (item.kind === "yaam_compaction") renderCompactionFeedback(item.event);
        else if (item.kind === "error") {
          const box = errorBox(item.error, undefined, item.message);
          if (item.message) bindMessage(box, item.message);
        }
        return;
      }
      if (item.kind === "provider_compact") return;
      if (item.role === "chat-mail") renderCorrespondenceBox(item.transfer, item.sent, mailStates.get(item.transfer.id));
      else if (item.role === "user") {
        if (hydrate) bubbleUser(item);
        else deferredUser(item);
      } else if (item.status === "error" && !engineTranscript(item) && !timeline.range(item)) failedMessage(item);
      else if (hydrate || item.status === "running" || item.error) appendAssistant(item, states);
      else deferredAssistant(item);
    }

    function scheduleMinimapPosition() {
      if (minimapFrame) return;
      minimapFrame = requestAnimationFrame(() => {
        minimapFrame = 0;
        const reveal = minimapRevealOnExpand;
        minimapRevealOnExpand = false;
        if (minimapCollapsed || !minimapEntries.length || !chatThread.clientHeight) return;
        const top = chatThread.getBoundingClientRect().top + 40;
        let active = minimapEntries[0];
        if (chatThread.scrollHeight - chatThread.scrollTop - chatThread.clientHeight < 2) {
          active = minimapEntries.at(-1);
        } else {
          for (const entry of minimapEntries) {
            if (entry.target.getBoundingClientRect().top > top) break;
            active = entry;
          }
        }
        const changed = active.button.getAttribute("aria-current") !== "location";
        for (const entry of minimapEntries) {
          if (entry === active) entry.button.setAttribute("aria-current", "location");
          else entry.button.removeAttribute("aria-current");
        }
        // Keep the position marker visible without fighting a user browsing the
        // index. Scroll just this list, never the document or another sidebar.
        if ((changed || reveal) && (reveal || !chatMinimap.matches(":hover, :focus-within"))) {
          const item = active.button.getBoundingClientRect();
          const list = chatMinimapList.getBoundingClientRect();
          if (item.top < list.top) chatMinimapList.scrollTop += item.top - list.top;
          else if (item.bottom > list.bottom) chatMinimapList.scrollTop += item.bottom - list.bottom;
        }
      });
    }

    function updateMinimapDisplay() {
      if (!chatMinimap || !chatMinimapList) return;
      chatMinimap.classList.toggle("is-collapsed", minimapCollapsed);
      chatMinimapList.hidden = minimapCollapsed;
      chatMinimapToggle?.setAttribute("aria-expanded", String(!minimapCollapsed));
      labelButton(chatMinimapToggle, t(minimapCollapsed ? "Expand your messages" : "Collapse your messages"));
    }

    chatMinimapToggle?.addEventListener("click", () => {
      minimapCollapsed = !minimapCollapsed;
      updateMinimapDisplay();
      if (!minimapCollapsed) {
        minimapRevealOnExpand = true;
        // Focus stays on the toggle; reveal the current shortcut only in its
        // own list, without scrolling the transcript or another pane.
        scheduleMinimapPosition();
      }
    });

    function renderMinimap() {
      if (!chatMinimap || !chatMinimapList) return;
      minimapResize.disconnect();
      minimapEntries = [];
      clearTimeout(minimapHighlightTimer);
      minimapHighlight?.classList.remove("is-minimap-target");
      minimapHighlight = null;
      const owner = current;
      const generation = ++minimapGeneration;
      const fragment = document.createDocumentFragment();
      for (const target of chatThread.querySelectorAll(".chat-msg--user")) {
        const binding = messageElements.get(target);
        if (binding?.owner !== owner || binding.message.role !== "user") continue;
        const number = String(minimapEntries.length + 1);
        const message = binding.message;
        const source = message.content || (message.attachments || []).map(item => item.name || item.path || "").join(", ");
        const compact = source.replace(/\s+/g, " ").trim();
        const jumpLabel = t("Go to message {number}").replace("{number}", number);
        const preview = compact ? compact.slice(0, 240) + (compact.length > 240 ? "…" : "") : jumpLabel;
        const row = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.className = "chat-minimap-item";
        target.id = `chat-message-${paneId}-${generation}-${number}`;
        button.setAttribute("aria-controls", target.id);
        labelButton(button, `${jumpLabel}: ${preview}`);
        const ordinal = document.createElement("span");
        ordinal.className = "chat-minimap-number";
        ordinal.textContent = number;
        ordinal.setAttribute("aria-hidden", "true");
        const text = document.createElement("span");
        text.className = "chat-minimap-text";
        text.textContent = preview;
        button.append(ordinal, text);
        button.addEventListener("click", () => {
          if (current !== owner) return;
          const currentTarget = minimapEntries.find(item => item.button === button)?.target || target;
          const node = hydrateElement(currentTarget) || currentTarget;
          if (!node?.isConnected) return;
          clearTimeout(minimapHighlightTimer);
          minimapHighlight?.classList.remove("is-minimap-target");
          minimapHighlight = node;
          node.classList.add("is-minimap-target");
          minimapHighlightTimer = setTimeout(() => {
            node.classList.remove("is-minimap-target");
            if (minimapHighlight === node) minimapHighlight = null;
          }, 1600);
          const offset = node.getBoundingClientRect().top - chatThread.getBoundingClientRect().top;
          chatThread.scrollTo({
            top: chatThread.scrollTop + offset - 20,
            // Move before the next streaming frame: a smooth scroll initially
            // still looks pinned to the bottom and can be cancelled by auto-follow.
            behavior: "instant",
          });
          reading.navigate();
          scheduleMinimapPosition();
        });
        row.append(button);
        fragment.append(row);
        minimapEntries.push({ target, button });
      }
      chatMinimapList.replaceChildren(fragment);
      updateMinimapDisplay();
      chatMinimap.classList.toggle("hidden", !minimapEntries.length);
      if (chatMinimapCount) chatMinimapCount.textContent = String(minimapEntries.length);
      observeMinimap();
    }

    function observeMinimap() {
      minimapResize.disconnect();
      if (minimapEntries.length && root.isConnected) {
        minimapResize.observe(chatThread);
        // Loading previews, expanding activity and streaming output move anchors
        // without necessarily scrolling the conversation.
        for (const child of chatThread.children) {
          if (!child.classList.contains("is-deferred")) minimapResize.observe(child);
        }
      }
      scheduleMinimapPosition();
    }

    function messageTarget(element) {
      const wrapper = element?.closest?.(".chat-msg, .chat-error");
      if (!root.isConnected || !wrapper?.isConnected || !root.contains(wrapper)) return null;
      const target = messageElements.get(wrapper);
      return target && target.owner === current && !deleted.has(target.owner) &&
        target.owner.messages.includes(target.message) ? target : null;
    }

    function currentMessageElement(element) {
      const wrapper = element?.closest?.(".chat-msg, .chat-error");
      if (messageTarget(wrapper)) return wrapper;
      const target = messageElements.get(wrapper);
      if (!root.isConnected || !target || target.owner !== current || deleted.has(current)
          || !current.messages.includes(target.message)) return null;
      // A checkpoint, a completed turn or another UI update can replace the
      // wrapper after the context menu captured the selection.
      const matching = [...chatThread.querySelectorAll(".chat-msg, .chat-error")].filter(node => messageElements.get(node)?.message === target.message);
      return matching.find(node => messageElements.get(node)?.view === target.view) || matching[0] || null;
    }

    function canModifyMessage(element) {
      const message = messageTarget(element)?.message;
      return !closing && !deletingConversation && !rewindPending && !broadcastSending && !archivedSubagent()
        && !pastedImages.size && !dictation?.busy && message?.role === "user" && !message.subagentSeed
        && (!message.sender || message.sender === "user") && !message.transfer && !message.transferId
        && !message.inReplyToTransferId && !message.sourceTransferId && !message.sourceChatId;
    }

    function modifyMessage(element) {
      if (!canModifyMessage(element)) return;
      const { message, owner } = messageTarget(element);
      if (edits.has(current)) cancelEdit();
      if (scheduledEdits.has(current)) cancelScheduledEdit();
      if (messageEdit?.message === message) { focusInput(); return; }
      const draft = messageEdit?.draft || readDraft();
      const original = structuredClone(message);
      visibilityVersion += 1;
      messageEdit = { message, original, draft, index: owner.messages.indexOf(message),
        previousVersion: owner.messageDeletionVersion || "", collapsed: messageEdit?.collapsed ?? composerCollapse?.collapsed };
      const source = message.composerMessage;
      const explicit = Array.isArray(source?.attachmentPaths) ? new Set(source.attachmentPaths) : null;
      const literalPrefix = quotedPrompt("", cloneQuotes(message.quotes));
      let text = source?.text ?? message.promptText;
      if (typeof text !== "string") {
        text = message.content || "";
        if (literalPrefix && text === literalPrefix) text = "";
        else if (literalPrefix && text.startsWith(literalPrefix + "\n\n")) text = text.slice(literalPrefix.length + 2);
      }
      composerCollapse?.set(false, { persist: false });
      restoreDraft({ ...draft, text,
        attachments: explicit ? (message.attachments || []).filter(file => explicit.has(file.path)) : message.attachments,
        quotes: message.quotes, kb: message.kb });
      renderThread();
      focusInput();
    }

    function cancelMessageEdit() {
      if (!messageEdit || rewindPending || pastedImages.size) return;
      const { draft, collapsed } = messageEdit;
      visibilityVersion += 1;
      messageEdit = null;
      restoreDraft(draft);
      composerCollapse?.set(collapsed, { persist: false });
      renderThread();
      focusInput({ reveal: false });
    }

    function watchPointerRelease(pointerId, finish) {
      const events = new AbortController();
      const options = { capture: true, signal: events.signal };
      for (const type of ["pointerup", "pointercancel"]) window.addEventListener(type, end => {
        if (end.pointerId === pointerId) finish();
      }, options);
      window.addEventListener("pointermove", move => {
        if (move.pointerId === pointerId && !(move.buttons & 1)) finish();
      }, options);
      window.addEventListener("blur", finish, { signal: events.signal });
      return events;
    }

    // Keep the native drag anchor mounted from the press through the release.
    // The model continues to collect chunks; only paints touching it wait.
    let messageDrag = null;
    function finishMessageDrag() {
      const drag = messageDrag;
      if (!drag) return;
      messageDrag = null;
      drag.events.abort();
      if (drag.thread || drag.run) requestAnimationFrame(() => {
        if (destroyed || current !== drag.owner) return;
        if (drag.thread) renderThread({ resetDisclosures: drag.reset });
        else renderLive(drag.run);
      });
    }
    chatThread.addEventListener("pointerdown", event => {
      if (event.button !== 0 || !event.isPrimary) return;
      const bubble = event.target.closest?.(".chat-bubble");
      if (!bubble) return;
      finishMessageDrag();
      messageDrag = { bubble, events: watchPointerRelease(event.pointerId, finishMessageDrag), owner: current };
    });

    // Once released, rebind a selected passage to the same Markdown section
    // after a repaint, including selections made backwards or across messages.
    function captureMessageSelection(changing) {
      if (!changing.isConnected) return;
      const selection = window.getSelection();
      if (!selection?.rangeCount || selection.isCollapsed ||
          !(changing.contains(selection.anchorNode) || changing.contains(selection.focusNode))) return;
      function endpoint(node, offset) {
        if (!changing.contains(node)) return () => node.isConnected && [node, offset];
        const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        const bubble = element.closest(".chat-bubble");
        if (!bubble) return;
        const section = element.closest("[data-chat-output-key], [data-chat-disclosure-key]");
        const key = section?.hasAttribute("data-chat-output-key") ? "data-chat-output-key" : "data-chat-disclosure-key";
        const scope = section || bubble;
        const before = document.createRange();
        before.selectNodeContents(scope);
        before.setEnd(node, offset);
        const prefix = before.toString();
        return () => {
          if (node.isConnected) return [node, offset];
          const nextBubble = bubble.isConnected ? bubble : hydrateElement(currentMessageElement(bubble))?.querySelector(".chat-bubble");
          const next = section ? nextBubble?.querySelector(`[${key}="${CSS.escape(section.getAttribute(key))}"]`) : nextBubble;
          if (!next) return;
          const walker = document.createTreeWalker(next, NodeFilter.SHOW_TEXT);
          let consumed = 0;
          while (walker.nextNode()) {
            const text = walker.currentNode;
            const length = Math.min(text.length, prefix.length - consumed);
            if (!prefix.startsWith(text.data.slice(0, length), consumed)) return;
            consumed += length;
            if (consumed === prefix.length) return [text, length];
          }
        };
      }
      const anchor = endpoint(selection.anchorNode, selection.anchorOffset);
      const focus = selection.isCollapsed ? anchor : endpoint(selection.focusNode, selection.focusOffset);
      if (!anchor || !focus) return;
      return () => {
        const from = anchor(), to = focus === anchor ? from : focus();
        if (from && to && (selection.anchorNode !== from[0] || selection.anchorOffset !== from[1] ||
            selection.focusNode !== to[0] || selection.focusOffset !== to[1])) selection.setBaseAndExtent(...from, ...to);
      };
    }

    // When an answer began, for the time shown by its indicator: its run in
    // this window or, for a subagent's reply, the first of the inputs it
    // answers. NaN when unknown: the indicator counts from its first display.
    function answerStart(message) {
      for (const run of runs.values()) if (run.assistant === message) return run.startedAt ?? Date.parse(message.startedAt);
      const own = Date.parse(message.startedAt);
      if (!Number.isNaN(own)) return own;
      const messages = current?.messages || [];
      let start = NaN;
      for (let index = messages.indexOf(message) - 1; index >= 0 && messages[index].role === "user"; index--) {
        const sent = Date.parse(messages[index].sentAt);
        if (!Number.isNaN(sent)) start = sent;
      }
      return start;
    }

    function fillAssistant(wrap, message, { deferred = false, running = false, states } = {}) {
      const origin = messageProvider(message);
      wrap.className = `chat-msg chat-msg--assistant${deferred ? " is-deferred" : ""}`;
      wrap.replaceChildren();
      const avatar = document.createElement("span");
      avatar.className = "chat-avatar";
      avatar.setAttribute("aria-hidden", "true");
      avatar.append(providerIcon(origin));
      if (origin) avatar.title = providerLabel(origin);
      const body = document.createElement("div");
      body.className = "chat-message-body";
      const label = document.createElement("div");
      label.className = "chat-message-label";
      label.textContent = origin ? providerLabel(origin) : "YAAM";
      const bubble = document.createElement("div");
      bubble.className = "chat-bubble chat-bubble-assistant";
      const sent = sentTimeElement(message.sentAt, "chat-message-time", "Completed {when}");
      const generation = window.YAAMChatTimestamps?.generationElement(document, message, {
        modelLabel: t("Model"), effortLabel: t("Effort"), unknownEffortLabel: t("Not recorded"), noEffortLabel: t("Not applicable"),
      });
      const original = timeline.source(message);
      const range = timeline.range(message);
      const tail = !range || range.tail;
      wrap.classList.toggle("chat-version-superseded", !tail && selectedVersions.has(original));
      function paintVersion() {
        const index = tail ? selectedVersions.get(original) : undefined;
        const historical = index !== undefined;
        const content = historical ? original.messageVersions[index] : message.content || "";
        bubble.toggleAttribute("data-chat-search-excluded", historical);
        renderBubble(bubble, content, { states, message, unfolded: historical,
          html: historical ? renderMarkdownHtml(content) : undefined });
        appendMessageAttachments(bubble, message.attachments);
        if (!historical) applyBlockTimes(bubble, message);
      }
      function selectVersion(index) {
        const top = wrap.getBoundingClientRect().top;
        if (!deferred && !selectedVersions.has(original)) states = disclosureStates(bubble);
        if (index === undefined) selectedVersions.delete(original);
        else {
          if (search?.isOpen) search.close({ focus: false });
          selectedVersions.set(original, index);
        }
        if (range) for (const part of chatThread.querySelectorAll(".chat-msg--assistant")) {
          if (part !== wrap && messageElements.get(part)?.message === original)
            part.classList.toggle("chat-version-superseded", index !== undefined);
        }
        if (deferred) hydrateElement(wrap);
        else paintVersion();
        const visible = wrap.querySelector(".chat-bubble");
        window.YAAMChatCodeExecution?.refresh(visible);
        chatThread.scrollTop += wrap.getBoundingClientRect().top - top;
        reading.navigate();
        if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
          visible.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
      }
      const versions = original.messageVersions?.length && tail
        ? window.YAAMMessageVersions.button(original, { selected: selectedVersions.get(original),
          select: selectVersion, t, locale: language(), draftTime: () => versionDraftTimes.get(original) }) : null;
      if (sent || generation) {
        const head = document.createElement("div");
        head.className = "chat-message-head";
        head.append(label);
        if (sent) head.append(sent);
        if (generation) head.append(generation);
        body.append(head);
      } else body.append(label);
      if (versions) {
        const row = document.createElement("div");
        row.className = "chat-version-row";
        row.append(versions, bubble);
        body.append(row);
      } else body.append(bubble);
      if (deferred) {
        wrap.style.minHeight = `${deferredHeight(message)}px`;
        const preview = document.createElement("div");
        preview.className = "chat-deferred-preview";
        preview.textContent = threadWindow.previewText(message);
        highlightChatMentions(preview, message);
        bubble.append(preview);
        wrap.append(avatar, body);
        bindMessage(wrap, message);
        return bubble;
      }
      wrap.style.minHeight = "";
      paintVersion();
      if (running || message.status === "running") {
        const loading = document.createElement("div");
        loading.className = "chat-thinking";
        loading.setAttribute("role", "status");
        const spinner = document.createElement("span");
        spinner.className = "chat-thinking-spinner";
        spinner.setAttribute("aria-hidden", "true");
        const caption = document.createElement("span");
        caption.className = "chat-thinking-label";
        caption.dataset.i18n = "Thinking...";
        caption.textContent = t("Thinking...");
        loading.append(spinner, caption);
        // Then playful phrases take turns (chat-thinking.js), followed by the
        // time since the answer began. The sequence belongs to the answer: a
        // rebuilt transcript continues it.
        window.YAAMChatThinking?.attach(loading, { key: original, t, started: answerStart(original) });
        body.append(loading);
      }
      wrap.append(avatar, body);
      bindMessage(wrap, message);
      window.YAAMChatAttachmentPreview?.prepare?.(wrap);
      return bubble;
    }

    function bubbleAssistant(content, running = false, origin = "", states, before, message) {
      const wrap = document.createElement("div");
      const item = message || { content, status: running ? "running" : "complete", provider: origin };
      const bubble = fillAssistant(wrap, item, { running, states });
      placeThreadNode(wrap, before);
      return bubble;
    }

    function renderCorrespondenceBox(transfer, sent, open = true, before) {
      const counterpart = sent ? transfer.target : transfer.source;
      const currentContact = host.chatContacts?.()?.find(item => item.id === counterpart?.id);
      const name = currentContact?.identifierLabel || counterpart?.identifierLabel || counterpart?.id || "";
      const box = document.createElement("details");
      box.className = `chat-correspondence chat-correspondence--${sent ? "sent" : "received"}`;
      box.dataset.transferId = transfer.id;
      box.open = open;
      const heading = document.createElement("summary");
      heading.className = "chat-correspondence-heading";
      const icon = document.createElement("span");
      icon.className = "chat-correspondence-icon";
      icon.textContent = sent ? "↗" : "↙";
      icon.setAttribute("aria-hidden", "true");
      const label = document.createElement("span");
      const key = transfer.replyTo
        ? (sent ? "Reply sent to {identifier}" : "Reply received from {identifier}")
        : (sent ? "Message sent to {identifier}" : "Message received from {identifier}");
      const parts = t(key).split("{identifier}");
      const tag = document.createElement("button");
      tag.type = "button";
      tag.className = "chat-correspondence-contact";
      tag.dataset.chatContactId = counterpart?.id || "";
      tag.dataset.chatContactName = counterpart?.identifierLabel || counterpart?.id || "";
      tag.dataset.chatContactColor = counterpart?.identifierColor || "";
      tag.textContent = "@" + name;
      tag.title = counterpart?.title || name;
      tag.style.color = window.YAAMChatIdentifierColors.normalizeIdentifierColor(currentContact?.identifierColor || counterpart?.identifierColor) || "";
      tag.disabled = !currentContact;
      tag.addEventListener("click", event => { event.preventDefault(); event.stopPropagation(); host.openChat?.(counterpart.id); });
      label.append(parts[0] || "", tag, parts.slice(1).join("{identifier}"));
      heading.append(icon, label);
      const body = document.createElement("div");
      body.className = "chat-correspondence-content";
      // Use the same sanitized Markdown/code/media parser as normal results.
      renderBubble(body, transfer.content, { foldKey: transfer.id });
      for (const attachment of transfer.attachments || []) {
        const file = document.createElement('div');
        file.className = 'chat-correspondence-attachment';
        const link = document.createElement('button');
        link.type = 'button';
        link.textContent = `${attachment.name} (${t(ACCESS_LEVELS[attachment.access] || attachment.access)})`;
        link.title = attachment.path;
        link.addEventListener('click', () => window.YAAM.openOutputFile?.(attachment.path, { conversationId: current.id }));
        file.append(link);
        body.append(file);
      }
      for (const grant of transfer.chatPermissions || []) {
        const permission = document.createElement('div');
        permission.className = 'chat-correspondence-permission';
        const contact = host.chatContacts?.()?.find(item => item.id === grant.chatId);
        permission.textContent = `@${contact?.identifierLabel || grant.chatId} (${t(ACCESS_LEVELS[grant.access] || grant.access)})`;
        body.append(permission);
      }
      box.append(heading, body);
      highlightChatMentions(body);
      if (!sent && ["pending", "processing"].includes(transfer.status)) {
        const status = document.createElement("span");
        status.className = "chat-correspondence-status";
        status.textContent = t(transfer.status === "processing" ? "Thinking..." : "Queued messages");
        box.append(status);
      }
      placeThreadNode(box, before);
    }

    function updateTransfer(transfer) {
      if (!transfer || !current) return;
      current.correspondence = messaging.mergeTransfers(current.correspondence, [transfer]);
      typingHints?.refreshContext();
      recordMessageActivity(current, transfer.createdAt);
    }

    async function settleTransfer(transfer, requestId, status, assistant) {
      // Return only the final answer. Tool output/reasoning/private history is
      // never included in the system's automatic response.
      let replyContent = assistant?.answerText || (assistant?.content
        ? window.YAAMLlmOutput.answerText(assistant.content) : '');
      if (assistant?.inReplyToTransferIds?.length) replyContent = '';
      if (!replyContent.trim()) replyContent = assistant?.error ? t('Execution failed.')
        : status === 'cancelled' ? t('Cancelled') : '';
      const encoder = new TextEncoder();
      while (encoder.encode(replyContent).length > 64 * 1024) replyContent = replyContent.slice(0, -1024);
      const result = await window.YAAM.settleChatMessage(transfer.id, transfer.targetId, requestId, status, replyContent || undefined);
      if (!result?.ok) throw new Error(t(result?.errorKey || "Could not update the chat message."));
      updateTransfer(result.transfer);
      if (result.reply) await host.receiveChatMessage?.(result.reply);
      renderThread();
      void host.refreshCorrespondence?.()?.catch(error => showChatError(error.message));
    }

    // Every return to the Chat section refreshes the mailbox of all panes. The
    // transcript is rebuilt only when this chat's mail actually changed.
    const correspondenceSignature = list => {
      try { return JSON.stringify(list || []); } catch { return String(Math.random()); }
    };
    function receiveCorrespondence(transfers, { liveId = "", resumeNew = false, recovered = false } = {}) {
      if (!current || destroyed || deleted.has(current)) return;
      const previous = current.correspondence || [];
      const previousMail = correspondenceSignature(previous);
      current.correspondence = messaging.visibleTransfers(current, messaging.mergeTransfers(current.correspondence,
        transfers.filter(item => item.sourceId === current.id || item.targetId === current.id)));
      const mailChanged = correspondenceSignature(current.correspondence) !== previousMail;
      typingHints?.refreshContext();
      for (const transfer of current.correspondence) recordMessageActivity(current, transfer.createdAt);
      const queue = queueFor();
      const before = queue.state();
      const last = current.messages.at(-1);
      const run = mailChanged && !recovered && (runs.get(before.active?.requestId)
        || [...recentRuns.values()].findLast(item => item.assistant === last));
      if (run?.startedAt && last === run.assistant) {
        const known = new Set(previous.map(item => item.id));
        for (const transfer of current.correspondence) {
          if (known.has(transfer.id) || Date.parse(transfer.createdAt) < run.startedAt) continue;
          timelineEvent(last, { kind: "mail", id: transfer.id, at: transfer.createdAt }, run.finished && !run.acceptLateOutput);
          run.timelineDirty = true;
        }
        if (run.timelineDirty) {
          if (run.finished) void persist(current, null, { quiet: true }).catch(() => {});
          else scheduleCheckpoint(current, { urgent: true });
        }
      }
      const existing = new Set([...before.pending.map(entry => entry.id), before.active?.entry.id]);
      for (const transfer of current.correspondence) {
        if (transfer.targetId !== current.id) continue;
        if (!["pending", "processing"].includes(transfer.status)) {
          queue.remove(`mail-${transfer.id}`);
          continue;
        }
        const id = `mail-${transfer.id}`;
        if (existing.has(id)) continue;
        const completed = current.messages.find(message => message.receivedReplyIds?.includes(transfer.id) ||
          ((message.inReplyToTransferId === transfer.id || message.inReplyToTransferIds?.includes(transfer.id)) &&
          message.status !== "running" && !message.interruptedOnLoad));
        if (completed) {
          // The transcript may have committed just before a crash interrupted
          // the final acknowledgement. Never run its external actions twice.
          const requestId = transfer.requestId || `recovered-${transfer.id}`;
          void persist(current).then(() => transfer.status === "processing"
            ? { ok: true, claimed: true, transfer }
            : window.YAAM.claimChatMessage(transfer.id, current.id, requestId)).then(result => {
            if (!result?.ok) throw new Error(t(result?.errorKey || "Could not receive the chat message."));
            updateTransfer(result.transfer);
            if (result.claimed) return settleTransfer(transfer, requestId, completed.status === "cancelled" ? "cancelled" : "complete", completed);
          }).catch(error => showChatError(error.message));
          continue;
        }
        if (transfer.status === "processing") continue;
        const selection = draftSelection();
        queue.enqueue({ id, transfer, conversation: current, text: transfer.content,
          attachments: cloneItems(transfer.attachments), kb: cloneItems(chatKb), ...selection,
          model: selection.model || current.model, effort: selection.effort || current.effort });
        if (recovered || closing) queue.pause();
      }
      if (!closing && resumeNew && liveId && !before.active &&
          !recoveredPending && !recoveredQueuePaused &&
          queue.state().pending.every(entry => entry.transfer?.id === liveId)) queue.resume();
      // The outgoing request's broadcast may arrive after its reply.
      if (mailChanged && queue.state().active) queue.schedule();
      if (mailChanged || !chatThread.childElementCount) renderThread();
      // Other panes also receive mailbox refreshes. Keep this pane's drag
      // source attached while its queue and correspondence are unchanged.
      if (mailChanged) renderQueue();
      mentionEditor.update();
    }

    function compactionSavingsText({ beforeTokens, afterTokens }) {
      const freed = beforeTokens - afterTokens;
      const locale = i18nState()?.language || undefined;
      return t("{count} tokens freed", { count: `${freed ? "≈ " : ""}${freed.toLocaleString(locale)}` });
    }

    function renderCompactionFeedback(feedback) {
      const { beforeTokens, afterTokens } = feedback;
      const hasReduction = feedback.estimated === true && validTokenCount(beforeTokens) && validTokenCount(afterTokens) && afterTokens <= beforeTokens;
      if (!hasReduction && !["queued", "started", "failed", "cancelled"].includes(feedback.status)) return;
      const box = document.createElement("div");
      box.className = "chat-compaction-feedback chat-YAAM-compaction";
      box.dataset.status = feedback.status || (feedback.unchanged ? "unchanged" : "completed");
      box.classList.toggle("is-unchanged", Boolean(feedback.unchanged));
      box.setAttribute("role", "status");
      box.setAttribute("aria-atomic", "true");
      const icon = document.createElement("span");
      icon.className = "chat-compaction-feedback-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.textContent = ["queued", "started"].includes(feedback.status) ? "…" : feedback.status === "failed" ? "!" : feedback.status === "cancelled" ? "−" : feedback.unchanged ? "=" : "✓";
      const body = document.createElement("div");
      body.className = "chat-compaction-feedback-body";
      const heading = document.createElement("div");
      heading.className = "chat-compaction-feedback-title";
      const savings = document.createElement("div");
      savings.className = "chat-compaction-feedback-savings";
      const details = document.createElement("div");
      details.className = "chat-compaction-feedback-details";
      const localize = () => {
        const locale = i18nState()?.language || undefined;
        heading.textContent = t(feedback.status === "queued" ? "YAAM summary queued" : feedback.status === "started" ? "Summarizing YAAM history…"
          : feedback.status === "failed" ? "YAAM summary failed" : feedback.status === "cancelled" ? "YAAM summary cancelled"
          : feedback.unchanged ? "YAAM history is already summarized" : "YAAM history summarized");
        savings.textContent = hasReduction ? compactionSavingsText(feedback) : "";
        details.textContent = hasReduction ? t("Estimated YAAM prompt: {before} → {after} tokens", {
          before: beforeTokens.toLocaleString(locale), after: afterTokens.toLocaleString(locale) }) : ["queued", "started"].includes(feedback.status)
            ? `${t("Manual YAAM summary")} · ${providerLabel(feedback.provider)}` : t(feedback.detail || "");
      };
      localize();
      body.append(heading, savings, details);
      box.append(icon, body);
      chatThread.append(box);
    }

    function renderProviderCompactions(message) {
      for (const event of message.context?.compactions || []) {
        if (!event || !["started", "completed", "unchanged", "failed", "cancelled"].includes(event.status)) continue;
        const box = document.createElement("div");
        box.className = "chat-compaction-feedback chat-provider-compaction";
        box.dataset.status = event.status;
        box.setAttribute("role", "status");
        const body = document.createElement("div");
        body.className = "chat-compaction-feedback-body";
        const title = document.createElement("div");
        title.className = "chat-compaction-feedback-title";
        title.textContent = t({completed: "Provider compacted the context.", started: "Provider is compacting the context…",
          unchanged: "Provider did not report a completed compaction", failed: "Provider compaction failed", cancelled: "Provider compaction cancelled"}[event.status]);
        const details = document.createElement("div");
        details.className = "chat-compaction-feedback-details";
        details.textContent = providerLabel(event.provider || message.context.provider);
        if (event.trigger === "auto") details.textContent += ` · ${t("Automatic compaction")}`;
        if (validTokenCount(event.beforeTokens) && validTokenCount(event.afterTokens)) {
          details.textContent += ` · ${t("{before} → {after} tokens", { before: compactTokenCount(event.beforeTokens), after: compactTokenCount(event.afterTokens) })}`;
        }
        if (event.trigger === "manual") details.textContent += ` · ${t("Manual provider compaction")}`;
        if (event.detail) details.textContent += `\n${t(event.detail)}`;
        body.append(title, details);
        box.append(body);
        chatThread.append(box);
      }
    }

    // The empty state shows the inspiration sentence, animated by
    // chat-inspiration.js. It is one element for the whole empty life of the
    // chat (a new language only changes its text), so its entrance plays once;
    // as soon as the chat has a message it is destroyed with every timer,
    // frame and observer of its animation.
    function emptyState() {
      const text = t(inspirationKey);
      if (inspiration) {
        inspiration.setText(text);
        return inspiration.element;
      }
      if (window.YAAMChatInspiration) {
        inspiration = window.YAAMChatInspiration.create(text);
        return inspiration.element;
      }
      const empty = document.createElement("div");
      empty.className = "chat-empty";
      empty.innerHTML = '<span class="chat-empty-icon" aria-hidden="true"><span class="chat-icon"></span></span><h2></h2>';
      empty.querySelector("h2").textContent = text;
      return empty;
    }

    function dropEmptyState() {
      inspiration?.destroy();
      inspiration = null;
    }

    function renderThread({ resetDisclosures = false } = {}) {
      if (messageDrag?.bubble.isConnected && messageDrag.owner === current) {
        messageDrag.thread = true;
        messageDrag.reset ||= resetDisclosures;
        return;
      }
      const restoreSelection = captureMessageSelection(chatThread);
      if (resetDisclosures) messageFolds.reset();
      const reusableUsers = new Map();
      if (threadLanguage && threadLanguage !== language()) {
        for (const wrap of chatThread.querySelectorAll(".chat-msg--user:not(.is-deferred)")) {
          const target = messageElements.get(wrap);
          const message = target?.message;
          // Plain user text has only its mention labels localized. Preserve its
          // DOM and selection when refreshing translated assistant controls.
          if (target?.owner === current && message && !message.sentAt && !message.quotes?.length && !message.attachments?.length && !wrap.querySelector(".chat-message-fold")) {
            reusableUsers.set(message, wrap);
          }
        }
      }
      mentionCount = -1;
      threadLanguage = language();
      const searchScroll = chatThread.scrollTop;
      const api = window.YAAMChatSubagents;
      if (viewingSubagent) {
        const item = conversationSubagents().find((entry) => api?.same(entry, viewingSubagent)) || viewingSubagent;
        viewingSubagent = item;
        renderSubagentThread(item);
        restoreSelection?.();
        renderInteractions();
        minimapEntries = [];
        minimapResize.disconnect();
        chatMinimap?.classList.add("hidden");
        if (search?.isOpen) { chatThread.scrollTop = searchScroll; reading.navigate(); }
        return;
      }
      reading.beforeRender();
      if (!resetDisclosures) {
        for (const wrap of chatThread.children) rememberMessageHeight(wrap, messageElements.get(wrap)?.view);
      }
      const states = new Map();
      const mailStates = new Map([...chatThread.querySelectorAll(".chat-correspondence")]
        .map(box => [box.dataset.transferId, box.open]));
      if (!resetDisclosures) {
        chatThread.querySelectorAll(".chat-msg--assistant").forEach((wrapper) => {
          const target = messageElements.get(wrapper);
          const bubble = wrapper.querySelector(".chat-bubble-assistant");
          if (target?.owner === current && bubble) states.set(target.view || target.message, disclosureStates(bubble));
        });
      }
      terminals?.beforeRender();
      const isEmpty = !current?.messages?.length && !current?.correspondence?.length && !current?.chatEvents?.length && !terminals?.size;
      // A render of the still empty chat keeps its animated state attached:
      // detaching it would restart its CSS animations.
      const keptEmpty = isEmpty && inspiration?.element.parentNode === chatThread ? inspiration.element : null;
      if (keptEmpty) {
        for (const node of [...chatThread.childNodes]) if (node !== keptEmpty) node.remove();
      } else chatThread.replaceChildren();
      if (!isEmpty) dropEmptyState();
      if (current?.subagentOrigin) {
        renderSubagentHeader({ ...current.subagentOrigin, ...subagentDisplay.get(current) }, () => host.openChat?.(current.subagentOrigin.chatId));
        if (keptEmpty) while (keptEmpty.nextSibling) chatThread.insertBefore(keptEmpty.nextSibling, keptEmpty);
      }
      if (isEmpty) {
        const empty = emptyState();
        if (empty !== keptEmpty) chatThread.append(empty);
        inspiration?.sync();
      }
      const transient = compactionFeedback.get(current);
      const checkpoint = pendingCompactions.has(current) ? pendingCompactions.get(current) : current?.compaction;
      const feedback = transient?.historyVersion === (historyVersions.get(current) || 0) ? transient
        : window.YAAMChatContext.validCompaction(current?.messages, checkpoint) && checkpoint.reduction
          ? { ...checkpoint.reduction, through: checkpoint.through } : null;
      const records = (pendingYAAMFeedback.has(current) ? pendingYAAMFeedback.get(current) : current?.YAAMCompactions || []).map(event => ({ ...event, ...(event.reduction || {}), unchanged: event.status === "unchanged" }));
      if (feedback && !records.some(event => ["completed", "unchanged"].includes(event.status))) records.unshift(feedback);
      const compactQueue = queueState();
      for (const entry of compactQueue.pending.filter(entry => entry.kind === "compact")) {
        records.push({ id: entry.id, through: current.messages.length, timestamp: entry.sentAt, status: "queued", provider: entry.provider });
      }
      const compactActive = compactQueue.active;
      if (compactActive?.entry.kind === "compact" && !records.some(event => event.id === compactActive.requestId)) {
        records.push({ id: compactActive.requestId, through: runs.get(compactActive.requestId)?.through ?? current.messages.length,
          position: runs.get(compactActive.requestId)?.position,
          timestamp: compactActive.entry.sentAt, status: "started", provider: compactActive.entry.provider });
      }
      const extraRows = (current?.chatEvents || []).map(event => ({ ...event, role: "timeline-event", at: event.timestamp }));
      const positions = new Map();
      for (const record of records) {
        const message = current?.messages[record.through - 1];
        if (message?.role === "assistant" && (record.position || record === feedback)) {
          if (!positions.has(message)) positions.set(message, []);
          // A legacy checkpoint covers this message. Keep its feedback ahead
          // of a new compaction at the same end of the transcript.
          const position = record.position || { offset: (message.content || "").length, at: message.sentAt };
          positions.get(message).push({ kind: "yaam_compaction", id: record.id, ...position });
        } else extraRows.push({ role: "timeline-event", kind: "yaam_compaction", through: record.through,
          at: record.timestamp, event: record });
      }
      for (const [index, message] of (current?.messages || []).entries()) {
        for (const record of message.context?.compactions || []) {
          if (message.timeline?.some(event => event.kind === "provider_compaction" && event.id === record.id)) continue;
          extraRows.push({ role: "timeline-event", kind: "provider_compaction", through: index + 1,
            at: message.startedAt || message.sentAt, message, event: record });
        }
      }
      const terminalRows = terminals?.timeline(current, extraRows);
      const baseItems = messaging.timeline(current, extraRows);
      const mail = new Map(baseItems.filter(item => item.role === "chat-mail").map(item => [item.transfer.id, item]));
      const items = timeline.project(baseItems, (message, event) => {
        if (event.kind === "terminal") return terminalRows?.get(event.id);
        if (event.kind === "mail") return mail.get(event.id);
        if (event.kind === "user") return current.messages.find(item => item.role === "user" && item.queueEntryId === event.id);
        if (event.kind === "provider_compaction") {
          const record = message.context?.compactions?.find(item => item.id === event.id);
          if (!record) return null;
          return { role: "timeline-event", kind: event.kind, message, event: record };
        }
        if (event.kind === "yaam_compaction") {
          const record = records.find(item => item.id === event.id);
          if (!record) return null;
          return { role: "timeline-event", kind: event.kind, message, event: record };
        }
        if (event.kind === "error") return { role: "timeline-event", kind: event.kind, message, error: event.final ? message.error || event.error : event.error };
        return null;
      }, parseTranscript, message => positions.get(message) || []);
      for (const run of runs.values()) if (run.entry.conversation === current) { run.el = null; run.view = null; run.timelineDirty = false; }
      // A few very large messages cost as much to build as hundreds of small
      // ones. Detect that cheaply (the byte scan stops at the threshold) and use
      // the tighter heavy window so a switch does not build the whole transcript.
      const hydrateSet = threadWindow.initialHydration(items.length, {
        atBottom: !current?.readingPosition || current.readingPosition.atBottom !== false,
        anchorIndex: timelineAnchorIndex(items),
        heavy: isHeavyThread(),
      });
      disconnectHydrateObserver();
      ensureHydrateObserver();
      for (const [index, message] of items.entries()) {
        const hydrate = hydrateSet.has(index) || message.status === "running" || message.status === "error" || Boolean(message.error);
        const original = timeline.source(message);
        const existing = hydrate && message.role === "user" && reusableUsers.get(original);
        if (existing) {
          chatThread.append(existing);
          highlightChatMentions(existing, original);
        } else appendTimelineItem(message, mailStates, states, hydrate);
      }
      for (const child of chatThread.querySelectorAll(".chat-msg.is-deferred")) observeDeferred(child);
      terminals?.afterRender();
      window.YAAMChatCodeExecution?.refresh(chatThread);
      renderInteractions();
      renderMinimap();
      restoreSelection?.();
      reading.afterRender();
      if (search?.isOpen) { chatThread.scrollTop = searchScroll; reading.navigate(); }
      scheduleThreadWindow();
    }

    const cloneItems = (items) => (items || []).map((item) => ({ ...item }));
    const makeId = () => crypto.randomUUID();

    function emptyChat() {
      const now = new Date().toISOString();
      const chat = { id: paneId, title: "", createdAt: now, updatedAt: now,
        provider, model, effort, permissionMode, kb: [], messages: [] };
      return chat;
    }

    function draftSelection() {
      return unavailableSelection || { provider, model, effort, permissionMode };
    }

    function readDraft() {
      return { text: chatInput.value, quotes: quotes.slice(), attachments: cloneItems(attachments), kb: cloneItems(chatKb), ...draftSelection() };
    }

    function queuedSnapshot(entry) {
      return {
        id: entry.id, text: entry.text,
        ...(entry.composerMessage ? { composerMessage: structuredClone(entry.composerMessage) } : {}),
        ...(entry.sentAt ? { sentAt: entry.sentAt } : {}),
        ...(typeof entry.promptText === "string" ? { promptText: entry.promptText } : {}),
        ...(entry.chatTargets?.length ? { chatTargets: contactSnapshots(entry.chatTargets) } : {}),
        quotes: cloneQuotes(entry.quotes), attachments: cloneItems(entry.attachments), kb: cloneItems(entry.kb),
        provider: entry.provider, model: entry.model, effort: entry.effort, permissionMode: entry.permissionMode,
      };
    }

    function scheduledSnapshot(entry) {
      return { ...queuedSnapshot(entry), sendAt: entry.sendAt };
    }

    function composerSnapshot() {
      const queue = queueState();
      const edit = edits.get(current);
      const pendingScheduled = [...scheduled, ...[...scheduledDispatches.values()].filter(entry => entry.conversation === current)]
        .map(scheduledSnapshot);
      const scheduledEdit = scheduledEdits.get(current);
      if (scheduledEdit) pendingScheduled.splice(scheduledEdit.index, 0, scheduledSnapshot(scheduledEdit.entry));
      return {
        // A historical edit must never reopen as a new, sendable draft.
        version: 1, draft: messageEdit?.draft || readDraft(),
        ...((messageEdit?.collapsed ?? composerCollapse?.collapsed) ? { collapsed: true } : {}),
        queue: { paused: queue.paused || queue.held === true, ...(queue.held === true ? { held: true } : {}),
          pending: queue.pending.filter(entry => !entry.kind && !entry.transfer && entry.id !== edit?.entry.id).map(queuedSnapshot) },
        ...(pendingScheduled.length ? { scheduled: pendingScheduled } : {}),
        ...(edit && !edit.entry.kind ? { edit: {
          entry: queuedSnapshot(edit.entry), index: Math.max(0, queue.pending.filter(entry => !entry.kind && !entry.transfer).findIndex(entry => entry.id === edit.entry.id)),
          draft: { ...edit.draft, quotes: cloneQuotes(edit.draft.quotes),
            attachments: cloneItems(edit.draft.attachments), kb: cloneItems(edit.draft.kb) },
        } } : {}),
      };
    }

    function restoreDraft(draft, { keepPromptHistory = false } = {}) {
      if (current?.subagentOrigin) draft = { ...draft, provider: current.provider, model: current.model,
        effort: current.effort, permissionMode: current.permissionMode };
      typingHints?.clear();
      if (!keepPromptHistory && current) promptHistories.delete(current);
      chatInput.value = typeof draft.promptText === "string" ? draft.promptText : draft.text || "";
      quotes = cloneQuotes(draft.quotes);
      attachments = cloneItems(draft.attachments);
      chatKb = cloneItems(draft.kb);
      // A queued edit uses its own saved settings. The active request keeps
      // its captured entry, and the controls stay locked until it finishes.
      const editing = messageEdit || edits.has(current) || scheduledEdits.has(current);
      const selection = editing ? draft : sessionRuns.get(current)?.entry || queueState().active?.entry || draft;
      const draftPermission = !permissionsLocked() && selection.provider === draft.provider ? draft.permissionMode : null;
      setProvider(selection.provider || connectedProviders()[0] || "", selection.model || "", selection.effort || "", draftPermission || selection.permissionMode || "ask");
      renderAttachments();
      renderQuotes();
      renderChatKbList();
      resizeInput();
      updateComposer();
    }

    function selectChat(chat, { rewind = false } = {}) {
      typingHints?.hide();
      // Legacy task names use the same Python resolver as live provider events.
      // Normalize once on load, retaining the transcript and unrelated metadata.
      if (typeof YAAMRenderRequest === "function") {
        window.YAAMChatSubagents?.normalizeSavedTitles(chat.messages,
          source => YAAMRenderRequest("normalize_subagents", source));
      }
      mentionEditor.close();
      if (viewingSubagent) reading.release();
      viewingSubagent = null;
      subagentOutputEl = null;
      if (rewind) drafts.delete(chat);
      else if (current) drafts.set(current, readDraft());
      const stored = (!current || rewind) && chat.composerState?.version === 1 ? chat.composerState : null;
      recoveredQueuePaused = false;
      recoveredPending = Boolean(stored?.queue?.pending?.length || stored?.edit || stored?.scheduled?.length);
      let recoveredDraft = stored?.draft;
      restoringComposer = true;
      if (current !== chat || rewind) selectedVersions.clear();
      current = chat;
      terminals?.select(chat);
      promptComposing = false;
      scheduleClock.clear();
      scheduled = [];
      scheduledEdits.delete(chat);
      if (stored) {
        const consumed = new Set(chat.messages.map(message => message.queueEntryId).filter(Boolean));
        const queue = queueFor();
        const ids = new Set(consumed);
        for (const entry of Array.isArray(stored.queue?.pending) ? stored.queue.pending : []) {
          if (!entry || typeof entry.id !== "string" || !entry.id || ids.has(entry.id) || typeof entry.text !== "string" || entry.kind) continue;
          ids.add(entry.id);
          queue.enqueue({ ...queuedSnapshot(entry), conversation: chat });
        }
        const edit = stored.edit;
        if (consumed.has(edit?.entry?.id) && edit.draft) recoveredDraft = edit.draft;
        if (edit?.entry?.id && !ids.has(edit.entry.id) && typeof edit.entry.text === "string" && edit.draft && !edit.entry.kind) {
          const entry = { ...queuedSnapshot(edit.entry), conversation: chat };
          queue.enqueue(entry, Number.isSafeInteger(edit.index) ? Math.max(0, edit.index) : 0);
          edits.set(chat, { ...queue.beginEdit(entry.id), draft: edit.draft });
          ids.add(edit.entry.id);
        }
        // Restore a pause only after recovering actual waiting entries. Stale
        // flags on an empty queue must not block a future scheduled message.
        if (queue.state().pending.length) {
          queue.pause();
          if (stored.queue?.held === true) queue.hold();
          recoveredQueuePaused = stored.queue?.paused === true;
        }
        for (const entry of Array.isArray(stored.scheduled) ? stored.scheduled : []) {
          if (!entry || typeof entry.id !== "string" || !entry.id || ids.has(entry.id) || typeof entry.text !== "string"
            || typeof entry.sendAt !== "string" || Number.isNaN(new Date(entry.sendAt).getTime())) continue;
          ids.add(entry.id);
          scheduled.push({ ...scheduledSnapshot(entry), conversation: chat });
        }
      }
      restoreDraft(drafts.get(chat) || recoveredDraft || { ...chat, text: "", attachments: [] }, { keepPromptHistory: true });
      if (stored) composerCollapse?.set(stored.collapsed === true, { persist: false });
      renderSubagents();
      renderTasks();
      renderThread({ resetDisclosures: true });
      renderQueue();
      restoringComposer = false;
      armScheduled();
      if (chat.correspondence?.length) receiveCorrespondence(chat.correspondence, { recovered: true });
      composer.changed();
      changed();
    }

    function newChat() {
      if (!current) selectChat(emptyChat());
      return current;
    }

    async function deleteConversation({ saveDraft = true } = {}) {
      deletingConversation = true;
      typingHints?.hide();
      queueFor()?.pause();
      updateComposer();
      try {
        // Finish the current attachment before the delete transaction starts.
        // A failed deletion must leave its image in the restored draft.
        await imageImportTail;
        // A sent draft being discarded is not written again as an empty one:
        // the history would show that chat, retitled, until it is deleted.
        if (saveDraft) await composer.flush().catch(() => {});
        return await deleteConversationNow();
      } finally {
        deletingConversation = false;
        if (!destroyed) { updateComposer(); renderQueue(); refreshTypingHints(); }
      }
    }

    async function deleteConversationNow() {
      const owner = current;
      if (!owner || destroyed) return { ok: true };
      for (const message of owner.messages || []) {
        const stopped = await window.YAAMChatCodeExecution?.forgetMessage(message);
        if (stopped?.ok === false) {
          showChatError("Could not stop the code.", stopped.detail || "", owner);
          return { ok: false, errorKey: "Could not stop the code.", detail: stopped.detail || "" };
        }
      }
      deleted.add(owner);
      const queue = queueFor(owner);
      queue.pause();
      if (queue.state().active) {
        try { await queue.stop({ hold: false }); }
        catch (failure) {
          deleted.delete(owner);
          showChatError(failure?.message || "Execution failed.", "", owner);
          return { ok: false, errorKey: "Execution failed.", detail: failure?.message || "" };
        }
      }
      // A failed older save does not prevent deleting the conversation itself.
      if (typeof window.YAAM.closeChatSession === "function") {
        let stopped;
        try { stopped = await window.YAAM.closeChatSession(owner.id); }
        catch (error) { stopped = { ok: false, detail: error?.message || "" }; }
        if (stopped?.ok === false) {
          deleted.delete(owner);
          showChatError(stopped.errorKey || "Execution failed.", stopped.detail || "", owner);
          return stopped;
        }
      }
      await Promise.resolve(saves.get(owner)).catch(() => {});
      let result;
      try { result = await window.YAAM?.deleteChat?.(owner.id); }
      catch (error) { result = { ok: false, errorKey: "Could not delete the chat.", detail: error?.message || "" }; }
      if (!result?.ok) {
        deleted.delete(owner);
        showChatError(result?.errorKey || "Could not delete the chat.", result?.detail || "", owner);
        return result || { ok: false, errorKey: "Could not delete the chat." };
      }
      queue.removeConversation(owner);
      edits.delete(owner);
      scheduledEdits.delete(owner);
      if (owner === current) {
        scheduleClock.clear();
        scheduled = [];
      }
      return result;
    }

    async function persist(owner, change = null, { quiet = false, messageEdit: mutation, beforeDispatch = false, forTerminal = false } = {}) {
      if (!owner?.messages || deleted.has(owner)) return;
      const saving = (saves.get(owner) || Promise.resolve()).catch(() => {}).then(async () => {
        if (deleted.has(owner)) return;
        // Mutations, their rollback and snapshot capture share the save queue.
        // Later autosaves must see a successful deletion or a restored message.
        const rollback = change?.();
        if (change && !rollback) return;
        if (!owner.messages.length && !owner.subagents?.length && !owner.chatEvents?.length && !change && !forTerminal) return;
        const previousUpdatedAt = owner.updatedAt;
        try {
          owner.updatedAt = new Date().toISOString();
          // Queued turns can use another provider than the current draft.
          // Persist the complete composer selection as one unit; combining a
          // queued provider with the draft's native permissions is invalid.
          const source = { ...owner, messageDeletionVersion: owner.messageDeletionVersion || "",
            ...(owner === current && !messageEdit ? { provider, model, effort, permissionMode } : {}),
          };
          // Capture before IPC without parsing/stringifying multi-megabyte
          // transcripts on the UI thread. Disk JSON encoding stays in storage.
          const snapshot = typeof structuredClone === "function" ? structuredClone(source) : JSON.parse(JSON.stringify(source));
          if (mutation) snapshot.messageEdit = mutation;
          if (typeof beforeDispatch === "string") snapshot.preDispatchEntry = beforeDispatch;
          const result = await window.YAAM.saveChat(snapshot);
          if (!result?.ok || ((mutation || beforeDispatch) && (result.archived || result.deleted))) {
            const error = new Error(result?.detail || t(result?.errorKey || "Could not save the chat."));
            error.saved = result?.saved === true;
            throw error;
          }
          if (typeof beforeDispatch === "string" && scheduledDispatches.delete(beforeDispatch)) composer.changed();
          if (result.identifier) owner.identifier = result.identifier;
          if (result.identifierColor) owner.identifierColor = result.identifierColor;
          if (result.messageDeletionVersion) owner.messageDeletionVersion = result.messageDeletionVersion;
          if (!result.deleted) { rememberPersistedSubagents(owner, snapshot); host.searchSaved?.(); }
          if (owner === current && !result.deleted) hasSavedChat = true;
          if (owner.messages.length) delete owner.draftOnly;
          else if (forTerminal) owner.draftOnly = true;
          // A save started before Rename may return an older automatic title.
          if (result.titleEdited === false && owner.title === snapshot.title) delete owner.titleEdited;
          if (!owner.titleEdited) owner.title = result.title || owner.title;
          if (owner === current) void reading.flush({ captureCurrent: false });
        } catch (error) {
          owner.updatedAt = previousUpdatedAt;
          if (!error.saved) rollback?.();
          throw error;
        }
      });
      saves.set(owner, saving);
      await saving;
      // A checkpoint of a running turn changes neither its title nor its
      // place in the history; the turn's final save refreshes both.
      if (quiet) return;
      changed();
      await refreshHistory();
    }

    // While a turn runs, its partial answer and the states of its subagents
    // reach the disk too, so a crash loses seconds of work instead of the
    // turn. The end of the turn still saves as before. A subagent change is
    // written within a second; streamed text less often, and less often
    // again for large transcripts, whose every save costs more.
    const CHECKPOINT_MEDIUM_BYTES = 1024 * 1024;
    const CHECKPOINT_LARGE_BYTES = 8 * 1024 * 1024;
    let checkpointTimer = 0;
    let checkpointDue = 0;
    function checkpointInterval(owner) {
      const bytes = threadWindow.retainedBytes(owner, CHECKPOINT_LARGE_BYTES);
      return bytes >= CHECKPOINT_LARGE_BYTES ? 45000 : bytes >= CHECKPOINT_MEDIUM_BYTES ? 15000 : 5000;
    }
    function scheduleCheckpoint(owner, { urgent = false } = {}) {
      if (destroyed || closing || !owner || owner !== current || deleted.has(owner)) return;
      if (checkpointTimer && !urgent) return;
      const delay = urgent ? 1000 : checkpointInterval(owner);
      const due = Date.now() + delay;
      if (checkpointTimer && checkpointDue <= due) return;
      clearTimeout(checkpointTimer);
      checkpointDue = due;
      checkpointTimer = setTimeout(() => {
        checkpointTimer = 0;
        if (destroyed || closing || deleted.has(owner)) return;
        if (![...runs.values()].some(run => run.entry.conversation === owner && !run.finished && !run.entry.kind)) return;
        // A failed checkpoint is retried by the next one and by the turn's
        // own final save, which reports a persistent disk error.
        persist(owner, null, { quiet: true }).catch(() => {});
      }, delay);
    }
    const subagentStates = list => (Array.isArray(list) ? list : []).map(item => [item?.id, item?.status, item?.nativeStatus,
      item?.title, item?.resolution?.resolvedAt || "", item?.continuationId || ""].join("\u0000")).join("\u0001");

    function recordMessageActivity(owner, value = new Date().toISOString(), reply = false) {
      if (!owner || typeof value !== "string") return;
      const timestamp = Date.parse(value);
      if (reply && timestamp > (Date.parse(owner.lastReplyAt) || 0)) owner.lastReplyAt = new Date(timestamp).toISOString();
      if (!Number.isFinite(timestamp) || timestamp <= (Date.parse(owner.lastMessageAt) || 0)) return;
      owner.lastMessageAt = new Date(timestamp).toISOString();
    }

    async function deleteMessage(element) {
      if (archivedSubagent() || rewindPending) return;
      const target = messageTarget(element);
      if (!target) return { ok: true };
      const { owner, message } = target;
      try {
        const stopped = await window.YAAMChatCodeExecution?.forgetMessage(message);
        if (stopped?.ok === false) return { ok: false, errorKey: "Could not stop the code." };
        const queue = queueFor(owner);
        const active = queue.state().active;
        const run = active && runs.get(active.requestId);
        if (active?.entry.conversation === owner &&
            (active.entry.kind === "compact" || run?.assistant === message || run?.user === message || run?.followupUsers?.includes(message))) {
          // Stop the selected live turn before removing one of its records.
          // Pending prompts remain available in the paused queue.
          await queue.stop();
        }
        const messageEdit = {version: makeId(), id: message.id, seed: message.subagentSeed};
        await persist(owner, () => {
          const index = owner.messages.indexOf(message);
          if (index < 0) return null;
          const compaction = owner.compaction;
          const invalidated = owner.contextInvalidated;
          const providerSession = owner.providerSession;
          const notice = contextNotices.get(owner);
          const version = historyVersions.get(owner) || 0;
          const previousChildren = owner.subagents;
          if (message.role === "assistant" && message.subagents?.length) {
            const api = window.YAAMChatSubagents;
            const remaining = api.archive(owner.messages.filter(row => row !== message));
            const children = api.archiveForChat(owner).filter(item => !remaining.some(other => api.same(item, other)));
            if (children.length) owner.subagents = children.map(item => api.normalize(item));
          }
          const previousDeletion = {messageDeletionVersion: owner.messageDeletionVersion,
            deletedMessageIds: owner.deletedMessageIds, deletedMessageKeys: owner.deletedMessageKeys};
          messageEdit.previousVersion = owner.messageDeletionVersion || "";
          owner.messageDeletionVersion = messageEdit.version;
          if (message.id) owner.deletedMessageIds = [...(owner.deletedMessageIds || []), message.id];
          if (message.subagentSeed) owner.deletedMessageKeys = [...(owner.deletedMessageKeys || []), "seed:" + message.subagentSeed];
          owner.messages.splice(index, 1);
          if (owner === current) typingHints?.contextChanged();
          const remainingCount = owner.messages.length;
          if (!owner.messages.length || (compaction && index < compaction.through)) delete owner.compaction;
          owner.contextInvalidated = true;
          delete owner.providerSession;
          historyVersions.set(owner, version + 1);
          contextNotices.delete(owner);
          const refresh = () => {
            if (owner !== current) return;
            renderSubagents();
            renderThread();
            renderQuotes();
            mentionEditor.paint();
            updateComposer();
          };
          refresh();
          return () => {
            const newerTurn = owner.messages.length > remainingCount;
            owner.messages.splice(index, 0, message);
            Object.assign(owner, previousDeletion);
            if (previousChildren) owner.subagents = previousChildren;
            else delete owner.subagents;
            if (compaction === undefined) delete owner.compaction;
            else owner.compaction = compaction;
            // A prompt sent during the pending save used the reduced history.
            // Its usage is stale once this failed deletion restores the message.
            if (newerTurn) owner.contextInvalidated = true;
            else {
              if (invalidated === undefined) delete owner.contextInvalidated;
              else owner.contextInvalidated = invalidated;
              if (providerSession) owner.providerSession = providerSession;
            }
            historyVersions.set(owner, (historyVersions.get(owner) || 0) + 1);
            if (notice === undefined) contextNotices.delete(owner);
            else contextNotices.set(owner, notice);
            refresh();
          };
        }, {messageEdit});
        document.dispatchEvent(new CustomEvent("yaam-chat-quote-source-deleted", { detail: { chatId: owner.id } }));
        return { ok: true };
      } catch (error) {
        return { ok: false, errorKey: "Could not delete the message.", ...(owner.subagentOrigin ? {detail: error.message} : {}) };
      }
    }

    function renderLive(run) {
      if (messageDrag && messageDrag.bubble === run.el) {
        messageDrag.run = run;
        return;
      }
      if (run.entry.conversation === current && run.assistant.timeline?.length) {
        if (run.timelineDirty || !run.el?.isConnected) { renderThread(); return; }
        if (run.view !== run.assistant) run.view.content = run.assistant.content.slice(timeline.range(run.view)?.start || 0);
      }
      const target = run.view || run.assistant;
      const content = target.content || "";
      if (selectedVersions.has(run.assistant)) return;
      if (run.entry.conversation !== current || !run.el?.isConnected || renderedBubbles.get(run.el) === content) return;
      if (!liveVisible(run.el)) return;
      const cached = markdownHtmlCache.get(target);
      if (cached?.source === content) { paintLive(run, target, content, cached.html); return; }
      if (typeof window.YAAM?.renderContent !== "function" || typeof YAAMRenderPayload !== "function") { paintLive(run, target, content); return; }
      let state = liveStates.get(run);
      if (!state) liveStates.set(run, state = { busy: false, timer: 0, next: 0 });
      if (state.busy || state.timer) return;
      const wait = state.next - performance.now();
      if (wait > 0) { state.timer = setTimeout(() => { state.timer = 0; if (!destroyed) renderLive(run); }, wait); return; }
      state.busy = true;
      const began = performance.now();
      const requestedCache = markdownHtmlCache;
      window.YAAM.renderContent({ ...YAAMRenderPayload("output", content, markdownOptions(target)), ephemeral: true })
        .then(result => result?.ok && typeof result.value === "string" && !result.value.startsWith('<pre class="markdown-render-fallback">') ? result.value : null, () => null)
        .then(html => {
          state.busy = false;
          // Pause in proportion to the cost of a render: a very long turn
          // updates a few times per second without saturating the engine.
          state.next = performance.now() + (html === null ? 1000 : Math.min(400, (performance.now() - began) / 2));
          if (destroyed || run.entry.conversation !== current || !run.el?.isConnected) return;
          if (requestedCache !== markdownHtmlCache) { renderLive(run); return; }
          if (html !== null && (run.view || run.assistant) === target) {
            markdownHtmlCache.set(target, { source: content, html });
            // Chunks that arrived meanwhile follow with the next render. A
            // newer render (a rebuild of the thread) is never replaced.
            if ((renderedBubbles.get(run.el)?.length ?? -1) < content.length) paintLive(run, target, content, html);
          } else if (html === null && (run.view || run.assistant) === target) {
            // The engine pool failed: the synchronous path shows the answer
            // (or its readable fallback) as before.
            paintLive(run, target, target.content || "");
          }
          renderLive(run);
        });
    }

    // Live updates of a running answer are rendered by the engine pool in the
    // background (asynchronous IPC). The synchronous path re-rendered the
    // whole transcript on every frame: with a long agent turn (hundreds of
    // tool calls) that blocked typing, scrolling and the other sections for
    // hundreds of milliseconds at a time. One render per answer is in flight;
    // chunks arriving meanwhile are rendered next. A bubble that cannot be seen
    // (far above the reading position, Code section or another pane shown)
    // waits and catches up as soon as it is visible again.
    const liveStates = new WeakMap();
    const liveVisibility = new WeakMap();
    const liveObserved = new Set();
    let liveObserver = null;
    function liveVisible(el) {
      if (!chatThread || typeof IntersectionObserver !== "function") return true;
      if (!liveObserver) {
        liveObserver = new IntersectionObserver(entries => {
          let shown = false;
          for (const entry of entries) {
            const visible = entry.isIntersecting && Boolean(entry.rootBounds?.width || entry.rootBounds?.height);
            if (visible && liveVisibility.get(entry.target) === false) shown = true;
            liveVisibility.set(entry.target, visible);
          }
          if (shown && !destroyed) for (const run of runs.values()) renderLive(run);
        }, { root: chatThread, rootMargin: "1500px 0px" });
      }
      if (!liveObserved.has(el)) {
        for (const old of liveObserved) if (!old.isConnected) { liveObserver.unobserve(old); liveObserved.delete(old); }
        liveObserved.add(el);
        liveObserver.observe(el);
      }
      return liveVisibility.get(el) !== false;
    }

    // Rebuilds the thread once the final renders of these answers are ready,
    // prepared in the background: rendering a long finished turn synchronously
    // froze the page right when the answer arrived. A slow engine never
    // delays the rebuild by more than a moment, and a chat switched away from
    // meanwhile was already rebuilt by the switch.
    function renderThreadWhenRendered(targets) {
      const owner = current;
      const pending = new Set(targets.filter(target => target && typeof target === "object"));
      const ready = [...pending].filter(target => markdownHtmlCache.get(target)?.source !== (target.content || ""))
        .map(target => window.YAAMMarkdown?.prefetch?.("output", target.content || "", markdownOptions(target))).filter(Boolean);
      if (!ready.length) { renderThread(); return; }
      let timer = 0;
      void Promise.race([Promise.all(ready), new Promise(resolve => { timer = setTimeout(resolve, 1500); })])
        .finally(() => { clearTimeout(timer); if (!destroyed && current === owner && !deleted.has(owner)) renderThread(); });
    }

    function paintLive(run, target, content, html) {
      if (selectedVersions.has(run.assistant)) return;
      if (messageDrag && messageDrag.bubble === run.el) {
        messageDrag.run = run;
        return;
      }
      reading.beforeRender();
      renderBubble(run.el, content, { states: disclosureStates(run.el), message: target, html });
      applyBlockTimes(run.el, run.assistant);
      window.YAAMChatCodeExecution?.refresh(run.el);
      reading.afterRender();
    }

    // Interactive requests belong to this run, not to saved assistant content.
    // Keeping their DOM separately also preserves partially entered answers while
    // streaming replaces Markdown, or the workspace parks/reopens the pane.
    const interactionList = document.createElement("section");
    interactionList.className = "chat-interactions";
    interactionList.setAttribute("aria-label", t("Requests awaiting your response"));

    function liveInteraction(run, state) {
      const active = queueState().active;
      const foreground = !run.finished && runs.get(run.requestId) === run && active?.requestId === run.requestId;
      const background = run.background && (recentRuns.get(run.requestId) === run || runs.get(run.requestId) === run);
      return !destroyed && !closing && !backgroundStops.has(run.entry.conversation) && !active?.stopping && (foreground || background) &&
        run.interactions.get(state.interaction.id) === state;
    }

    function interactionAnswers(state) {
      const answers = Object.create(null);
      for (const question of state.interaction.questions || []) {
        const answer = state.answers.get(question.id);
        const selected = [...(answer?.selected || [])];
        const text = answer?.text.trim();
        answers[question.id] = question.multiSelect ? [...selected, ...(text ? [text] : [])] :
          text ? [text] : selected.slice(0, 1);
      }
      return answers;
    }

    function validInteractionAnswers(state) {
      const questions = state.interaction.questions || [];
      const answers = interactionAnswers(state);
      return questions.length > 0 && questions.every(question => answers[question.id]?.length > 0);
    }

    function updateInteraction(run, state) {
      const disabled = state.busy || !liveInteraction(run, state);
      for (const control of state.element.querySelectorAll("button, input, textarea")) control.disabled = disabled;
      if (state.submit) state.submit.disabled = disabled || !validInteractionAnswers(state);
      state.element.setAttribute("aria-busy", String(state.busy));
      state.errorElement.textContent = state.error ? t(state.error) : "";
      state.errorElement.hidden = !state.error;
    }

    async function answerInteraction(run, state, decision) {
      if (!liveInteraction(run, state) || state.busy || !root.isConnected ||
          !state.element.isConnected || !root.contains(state.element)) return;
      if (decision !== "deny" && state.interaction.kind === "question" && !validInteractionAnswers(state)) return;
      state.busy = true;
      state.error = "";
      updateInteraction(run, state);
      const payload = { requestId: run.requestId, interactionId: state.interaction.id, decision };
      if (decision !== "deny" && state.interaction.kind === "question") payload.answers = interactionAnswers(state);
      let result;
      try { result = await window.YAAM?.respondChatInteraction?.(payload); }
      catch { result = { ok: false, errorKey: "Could not send the response." }; }
      // Stop, another request or a final result can arrive while IPC is pending.
      if (!liveInteraction(run, state)) return;
      state.busy = false;
      if (result?.ok || result?.errorKey === "This request is no longer pending.") {
        run.interactionIds.add(state.interaction.id);
        run.interactions.delete(state.interaction.id);
        queueFor(run.entry.conversation).schedule();
        renderInteractions();
      } else {
        state.error = result?.errorKey || "Could not send the response.";
        updateInteraction(run, state);
      }
    }

    function interactionCard(run, state) {
      const { interaction } = state;
      const card = document.createElement("form");
      card.className = "chat-interaction";
      card.dataset.interactionId = interaction.id;
      card.dataset.interactionKind = interaction.kind;
      const heading = document.createElement("div");
      heading.className = "chat-interaction-heading";
      const symbol = document.createElement("span");
      symbol.className = "chat-interaction-symbol";
      symbol.textContent = interaction.kind === "permission" ? "!" : "?";
      symbol.setAttribute("aria-hidden", "true");
      const title = document.createElement("h3");
      title.textContent = t(interaction.title || (interaction.kind === "permission" ? "Approval required" : "Your input is needed"));
      heading.append(symbol, title);
      card.append(heading);
      // A request_file_access call: the paths, the access and the model's reason, in the UI language.
      const access = interaction.access && Array.isArray(interaction.access.paths) ? interaction.access : null;
      if (interaction.tool && !access) {
        const tool = document.createElement("div");
        tool.className = "chat-interaction-tool";
        tool.textContent = ["Shell", "Files", "Permissions"].includes(interaction.tool) ? t(interaction.tool) : interaction.tool;
        card.append(tool);
      }
      if (access) {
        const detail = document.createElement("div");
        detail.className = "chat-interaction-detail";
        detail.textContent = [...access.paths.map(String),
          "", t("Access: {access}", { access: t(ACCESS_LEVELS[access.access] || String(access.access || "")) }),
          ...(access.reason ? [t("Reason: {reason}", { reason: String(access.reason) })] : []),
          t("An approval stays valid for the whole chat until you remove it from the chat's access list.")].join("\n");
        card.append(detail);
      } else if (interaction.detail) {
        const detail = document.createElement("div");
        detail.className = "chat-interaction-detail";
        detail.textContent = interaction.detail;
        card.append(detail);
      }
      if (interaction.kind === "question") {
        for (const [index, question] of (interaction.questions || []).entries()) {
          const fieldset = document.createElement("fieldset");
          fieldset.className = "chat-interaction-question";
          const legend = document.createElement("legend");
          legend.textContent = question.header || question.question;
          fieldset.append(legend);
          if (question.header && question.question) {
            const prompt = document.createElement("p");
            prompt.textContent = question.question;
            fieldset.append(prompt);
          }
          const answer = state.answers.get(question.id) || { selected: new Set(), text: "" };
          state.answers.set(question.id, answer);
          const options = document.createElement("div");
          options.className = "chat-interaction-options";
          const controls = [];
          const free = document.createElement("textarea");
          free.className = "chat-interaction-answer";
          free.rows = 2;
          free.value = answer.text;
          free.maxLength = 8192;
          free.placeholder = t("Write your answer…");
          free.setAttribute("aria-label", `${question.question || question.header}: ${t("Write your answer…")}`);
          for (const option of question.options || []) {
            const label = document.createElement("label");
            label.className = "chat-interaction-option";
            const input = document.createElement("input");
            input.type = question.multiSelect ? "checkbox" : "radio";
            input.name = `interaction-${paneId}-${run.requestId}-${interaction.id}-${index}`;
            input.value = option.label;
            input.checked = answer.selected.has(option.label);
            controls.push(input);
            const caption = document.createElement("span");
            const name = document.createElement("span");
            name.textContent = t(option.label);
            caption.append(name);
            if (option.description) {
              const description = document.createElement("small");
              description.textContent = option.description;
              caption.append(description);
            }
            label.append(input, caption);
            input.addEventListener("change", () => {
              if (!question.multiSelect) { answer.selected.clear(); answer.text = ""; free.value = ""; }
              if (input.checked) answer.selected.add(option.label);
              else answer.selected.delete(option.label);
              state.error = "";
              updateInteraction(run, state);
            });
            options.append(label);
          }
          free.addEventListener("input", () => {
            answer.text = free.value;
            if (!question.multiSelect && free.value.trim()) {
              answer.selected.clear();
              for (const input of controls) input.checked = false;
            }
            state.error = "";
            updateInteraction(run, state);
          });
          fieldset.append(options, free);
          card.append(fieldset);
        }
      }
      const error = document.createElement("p");
      error.className = "chat-interaction-error";
      error.setAttribute("role", "alert");
      error.hidden = true;
      state.errorElement = error;
      const actions = document.createElement("div");
      actions.className = "chat-interaction-actions";
      const addAction = (name, key, primary = false) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = `chat-interaction-button${primary ? " is-primary" : ""}`;
        button.dataset.chatInteractionAction = name;
        button.textContent = t(key);
        button.addEventListener("click", () => answerInteraction(run, state, name === "deny" ? "deny" : "allow"));
        actions.append(button);
        return button;
      };
      if (interaction.kind === "permission") {
        addAction("deny", "Deny");
        addAction("allow", "Allow", true);
      } else {
        addAction("deny", "Decline");
        state.submit = addAction("answer", "Send answers", true);
      }
      card.addEventListener("submit", event => event.preventDefault());
      card.append(error, actions);
      return card;
    }

    function renderInteractions() {
      const retained = new Set();
      for (const run of new Set([...runs.values(), ...recentRuns.values()])) {
        if (run.finished && !run.background) continue;
        if (queueState().active?.requestId === run.requestId && queueState().active.stopping) {
          for (const id of run.interactions.keys()) run.interactionIds.add(id);
          run.interactions.clear();
        }
        for (const state of run.interactions.values()) {
          if (!state.element) state.element = interactionCard(run, state);
          retained.add(state.element);
          if (state.element.parentElement !== interactionList) interactionList.append(state.element);
          updateInteraction(run, state);
        }
        const pending = [...run.interactions.values()];
        const caption = run.el?.closest(".chat-message-body")?.querySelector(".chat-thinking-label");
        if (caption) {
          const key = pending.some(state => state.interaction.kind === "question") ? "Waiting for your response…" :
            pending.length ? "Waiting for approval…" : "Thinking...";
          caption.dataset.i18n = key;
          caption.textContent = t(key);
          caption.parentElement.classList.toggle("is-awaiting-input", pending.length > 0);
          window.YAAMChatThinking?.wait(caption.parentElement, pending.length > 0);
        }
      }
      for (const element of [...interactionList.children]) if (!retained.has(element)) element.remove();
      if (retained.size && !destroyed) {
        if (interactionList.parentElement !== chatThread) chatThread.append(interactionList);
        if (root.isConnected && minimapEntries.length) minimapResize.observe(interactionList);
      } else interactionList.remove();
      scheduleMinimapPosition();
    }

    function receiveInteraction(run, interaction) {
      if (!interaction || typeof interaction.id !== "string" || !interaction.id) return;
      if (interaction.status === "resolved") {
        run.interactionIds.add(interaction.id);
        run.interactions.delete(interaction.id);
        queueFor(run.entry.conversation).schedule();
        renderInteractions();
        return;
      }
      if ((run.finished && !run.background) || run.interactionIds.has(interaction.id) ||
          !["permission", "question"].includes(interaction.kind) || queueState().active?.stopping) return;
      // Providers can repeat a pending notification. The original card and its
      // edits remain intact until that interaction is explicitly resolved.
      if (run.interactions.has(interaction.id)) return;
      reading.beforeRender();
      run.interactions.set(interaction.id, { interaction, answers: new Map(), busy: false, error: "", element: null });
      renderInteractions();
      reading.afterRender();
      notifyInteraction(run, interaction);
    }

    function receiveNativeTasks(chunk) {
      const api = window.YAAMChatTasks;
      if (!api || chunk?.conversationId !== current?.id
          || chunk.parentConversationId !== current.subagentOrigin?.chatId
          || !Array.isArray(chunk.tasks) || !Number.isSafeInteger(chunk.tasksRevision) || chunk.tasksRevision < 1
          || chunk.tasksRevision <= (current.tasksRevision || 0)) return false;
      current.tasksRevision = chunk.tasksRevision;
      const tasks = api.normalize(chunk.tasks);
      if (tasks.length) current.tasks = tasks;
      else delete current.tasks;
      host.searchSaved?.();
      // The engine committed the authoritative task state before this event.
      // Do not save the entire transcript just to refresh a task strip.
      renderTasks();
      return true;
    }

    function onChunk(chunk) {
      if (destroyed) return;
      pruneRecentRuns();
      const run = runs.get(chunk?.requestId) || (["subagent", "subagent_resolution", "subagent_message", "subagent_notification", "tasks", "context", "session", "interaction", "stdout", "completion"].includes(chunk?.stream) ? recentRuns.get(chunk.requestId) : null);
      if (!run) return;
      if (chunk.stream === "completion") {
        if (!run.finalized) run.lateOutputAt = chunk.completedAt;
        else {
          run.assistant.sentAt = chunk.completedAt;
          const owner = run.entry.conversation;
          recordMessageActivity(owner, chunk.completedAt, true);
          if (owner === current) renderThreadWhenRendered([run.view, run.assistant]);
          persist(owner).catch(failure => showChatError(failure.message, "", owner));
        }
        return;
      }
      if (chunk.stream === "context-recovered" && chunk.checkpoint?.nativeContextRecovery) {
        const chat = run.entry.conversation;
        Object.assign(chat, chunk.checkpoint, { contextInvalidated: true });
        if (!chat.compaction) delete chat.compaction;
        delete chat.providerSession;
        return;
      }
      if (chunk.stream === "subagent_notification") {
        run.background = true;
        run.acceptLateOutput = true;
        updateComposer();
        return;
      }
      if (chunk.stream === "subagent_message") {
        host.receiveSubagentMessage?.(chunk.message);
        return;
      }
      if (chunk.stream === "session") {
        if (!["open", "background", "idle", "closed"].includes(chunk.status)) return;
        const owner = run.entry.conversation;
        if (chunk.status === "open") sessionRuns.set(owner, run);
        else if (chunk.status === "closed" && sessionRuns.get(owner) === run) sessionRuns.delete(owner);
        run.background = chunk.status === "background";
        if (run.background) run.acceptLateOutput = true;
        else if (chunk.status === "closed") run.acceptLateOutput = false;
        if (!run.background && run.finished) {
          run.retainUntil = Date.now() + 10000;
          for (const id of run.interactions.keys()) run.interactionIds.add(id);
          run.interactions.clear();
        }
        pruneRecentRuns();
        renderInteractions();
        updateComposer();
        return;
      }
      if (chunk.stream === "interaction") {
        receiveInteraction(run, chunk.interaction);
        return;
      }
      if (chunk.stream === "context") {
        if (run.entry.kind === "compact") return;
        const owner = run.entry.conversation;
        const latest = owner.messages.at(-1);
        if (run.finished && sessionRuns.get(owner) === run && latest?.kind === "provider_compact" &&
            latest.context?.compactions?.at(-1)?.status === "completed" && chunk.context?.usedKnown) {
          // Late native telemetry still carries the original turn's request ID.
          // Put the measurement on the more recent checkpoint in the timeline.
          recordContext({ ...run, assistant: latest }, { ...chunk.context, compactions: latest.context.compactions });
        } else recordContext(run, chunk.context);
        if (run.finished) persist(run.entry.conversation).catch(failure => showChatError(failure.message, "", run.entry.conversation));
        return;
      }
      if (chunk.stream === "message_edit") {
        if (run.finished || run.entry.kind || run.entry.conversation.messages.at(-1) !== run.assistant) return;
        const message = run.assistant;
        delete run.entry.conversation.providerSession;
        message.messageVersions = chunk.messageVersions;
        if (chunk.messageVersionTimes) message.messageVersionTimes = chunk.messageVersionTimes;
        versionDraftTimes.delete(message);
        timeline.replace(message, chunk.content, parseTranscript);
        delete message.answerText;
        delete message.contextAnswer;
        host.searchReplaced?.(message);
        if (run.entry.conversation === current) {
          typingHints?.contextChanged();
          renderThread();
          search?.refresh();
        }
        scheduleCheckpoint(run.entry.conversation, { urgent: true });
        return;
      }
      if (chunk.stream === "tasks") {
        // The engine sends the complete list after every accepted MCP change.
        const api = window.YAAMChatTasks;
        const owner = run.entry.conversation;
        if (chunk.conversationId) {
          if (chunk.conversationId === current?.id) receiveNativeTasks(chunk);
          else host.receiveSubagentTasks?.(chunk);
          return;
        }
        if (!api || !Array.isArray(chunk.tasks) || run.entry.kind === "compact" || run.entry.kind === "provider_compact") return;
        const tasks = api.normalize(chunk.tasks);
        if (api.same(owner.tasks, tasks)) return;
        if (tasks.length) owner.tasks = tasks;
        else delete owner.tasks;
        persist(owner).catch(failure => showChatError(failure.message, "", owner));
        if (owner === current) renderTasks();
        return;
      }
      if (chunk.stream === "subagent_resolution") {
        const api = window.YAAMChatSubagents;
        const owner = run.entry.conversation;
        if (api?.deleted(chunk.resolution, owner.dismissedSubagents)) return;
        const liveLists = [...recentRuns.values(), ...runs.values()]
          .filter(item => item.entry.conversation === owner).map(item => item.assistant.subagents);
        const history = owner.subagents?.length ? [{ role: "assistant", subagents: owner.subagents }, ...owner.messages] : owner.messages;
        if (!api?.applyResolution(history, liveLists, chunk.resolution)) return;
        host.refreshSubagentConversations?.(subagentView(owner).archive);
        persist(owner).catch(failure => showChatError(failure.message, "", owner));
        if (owner === current) { renderSubagents(); if (viewingSubagent) renderThread(); }
        return;
      }
      if (chunk.stream === "subagent") {
        const api = window.YAAMChatSubagents;
        if (!api) return;
        const owner = run.entry.conversation;
        if (api.deleted(chunk.subagent, owner.deletedSubagents) || api.deleted(chunk.subagent, owner.dismissedSubagents)) return;
        const previousStates = subagentStates(run.assistant.subagents);
        run.assistant.subagents = api.merge(run.assistant.subagents, chunk.subagent);
        host.refreshSubagentConversations?.(subagentView(run.entry.conversation).archive);
        if (run.finished) persist(run.entry.conversation).catch(failure => showChatError(failure.message, "", run.entry.conversation));
        // Persist state transitions promptly. An open history search also
        // sees streamed child output at the normal checkpoint cadence.
        else if (subagentStates(run.assistant.subagents) !== previousStates) scheduleCheckpoint(run.entry.conversation, { urgent: true });
        else if (host.searchActive?.()) scheduleCheckpoint(run.entry.conversation);
        if (run.entry.conversation === current) {
          renderSubagents();
          const item = conversationSubagents().find((entry) => api.same(entry, chunk.subagent));
          if (item && api.same(viewingSubagent, item)) {
            const statusChanged = viewingSubagent.status !== item.status || viewingSubagent.input !== item.input
              || viewingSubagent.title !== item.title || viewingSubagent.failureReason !== item.failureReason
              || JSON.stringify(viewingSubagent.resolution) !== JSON.stringify(item.resolution);
            viewingSubagent = item;
            if (!statusChanged && subagentOutputEl?.isConnected) {
              if (messageDrag?.bubble === subagentOutputEl) messageDrag.thread = true;
              else renderBubble(subagentOutputEl, item.output || "", { states: disclosureStates(subagentOutputEl) });
            } else renderThread();
          }
        }
        return;
      }
      if (run.entry.kind === "provider_compact" || !chunk.text || chunk.stream === "stderr") return;
      if (chunk.late === true) {
        if (!run.acceptLateOutput || backgroundStops.has(run.entry.conversation) ||
            queueState(run.entry.conversation).active?.stopping) return;
      } else if (run.finished) return;
      if (chunk.answer === true && !run.entry.kind && chunk.text.trim()) {
        if (run.assistant.messageVersions && !versionDraftTimes.has(run.assistant))
          versionDraftTimes.set(run.assistant, new Date().toISOString());
        run.streamedAnswer = true;
        host.receivedReply?.();
      }
      // A late reply can arrive in the same IPC batch as the turn result.
      if (chunk.late === true && !run.finalized) {
        run.lateOutputAt = new Date().toISOString();
        run.lateOutput = (run.lateOutput || "") + chunk.text;
        return;
      }
      if (!run.entry.kind) host.searchChunk?.(run.assistant, chunk.text, chunk.answer === true);
      run.assistant.content += chunk.text;
      if (run.assistant.timeline?.some(event => !Number.isSafeInteger(event.offset)) && /[>\n`~)\]}$\ue201]/.test(run.assistant.content.slice(-chunk.text.length - 3))) {
        if (timeline.settle(run.assistant, parseTranscript)) run.timelineDirty = true;
      }
      trackBlocks(run);
      // History order moves when the turn finishes, not on each streamed token.
      // Concurrent chats would otherwise swap places on every partial update.
      if (run.finished) {
        run.assistant.sentAt = new Date().toISOString();
        recordMessageActivity(run.entry.conversation, run.assistant.sentAt, true);
        delete run.assistant.answerText;
        run.lateTextDirty = true;
        if (run.entry.conversation === current) typingHints?.refreshContext();
        persist(run.entry.conversation).catch(failure => showChatError(failure.message, "", run.entry.conversation));
      } else if (!run.entry.kind) scheduleCheckpoint(run.entry.conversation);
      if (!liveFrame) liveFrame = requestAnimationFrame(() => {
        liveFrame = 0;
        for (const item of runs.values()) renderLive(item);
        let lateTextChanged = false;
        const finals = [];
        for (const item of recentRuns.values()) if (item.lateTextDirty) {
          if (item.entry.conversation === current) {
            lateTextChanged = true;
            finals.push(item.view, item.assistant);
          }
          item.lateTextDirty = false;
        }
        if (lateTextChanged) renderThreadWhenRendered(finals);
        // The workspace (history rows, pane title) follows a streaming answer
        // a few times per second instead of on every frame; the last change
        // always arrives (trailing call).
        const now = performance.now();
        if (lateTextChanged || now - liveChangedAt >= 250) {
          clearTimeout(liveChangedTimer); liveChangedTimer = 0;
          liveChangedAt = now;
          changed();
        } else if (!liveChangedTimer) {
          liveChangedTimer = setTimeout(() => { liveChangedTimer = 0; liveChangedAt = performance.now(); changed(); }, 250 - (now - liveChangedAt));
        }
      });
    }

    function userMessage(entry) {
      const user = { role: "user", content: entry.text, queueEntryId: entry.id, ...(entry.sentAt ? { sentAt: entry.sentAt } : {}),
        ...(entry.composerMessage ? { composerMessage: structuredClone(entry.composerMessage) } : {}),
        ...(entry.composerMessage?.chatMentionRefs?.length ? { chatMentionRefs: structuredClone(entry.composerMessage.chatMentionRefs) } : {}),
        attachments: cloneItems(entry.attachments), kb: cloneItems(entry.kb),
        ...(entry.chatTargets?.length ? { chatTargets: contactSnapshots(entry.chatTargets) } : {}) };
      if (entry.quotes?.length) {
        user.quotes = cloneQuotes(entry.quotes);
        user.promptText = entry.promptText;
      }
      return user;
    }

    function nativeQuotedInput(entry) {
      return entry.quotes?.some(source => window.YAAMChatQuotes?.isReference(source))
        ? window.YAAMChatContext.buildFollowupPrompt(entry, entry.conversation.messages) : entry.text;
    }

    function chatRunPayload(entry, requestId) {
      // Rewind commits the replacement before dispatch. All context builders see
      // only its prefix as history; the replacement is today's input exactly once.
      const owner = entry.rewoundUser ? { ...entry.conversation, messages: entry.conversation.messages.slice(0, -1) } : entry.conversation;
      const messages = modelMessages(owner);
      const promptEntry = entry.transfer ? { ...entry,
        text: `A message from another YAAM chat has arrived. Use only this chat's context and the explicitly delegated permissions. ${entry.transfer.requiresReply === false || entry.transfer.replyTo
          ? 'This is a reply: process it without sending an automatic acknowledgement.'
          : 'You must answer the sender. Use send_chat_message with reply_to to include attachments or selected chat permissions; otherwise YAAM automatically delivers your final answer.'}\n\n${JSON.stringify({ from: entry.transfer.source?.identifierLabel,
            sourceId: entry.transfer.sourceId, deliveryId: entry.transfer.id, message: entry.text,
            attachments: entry.transfer.attachments || [], chatPermissions: entry.transfer.chatPermissions || [] })}` } : entry;
      const ident = owner.identifier;
      const identText = typeof ident?.custom === "string" && ident.custom.trim()
        ? ident.custom.trim() : [ident?.word, ident?.suffix].filter(Boolean).join(" ");
      const boardTitle = [identText, typeof owner.title === "string" ? owner.title.trim() : ""].filter(Boolean).join(" · ").slice(0, 80);
      const commandContext = /^\s*\/(context|tasks|status)(?:\s|$)/i.test(entry.promptText ?? entry.text ?? "") ? {
        contextInvalidated: owner.contextInvalidated === true,
        contextUsage: owner.messages.findLast(message => message.role === "assistant" &&
          message.context?.provider === entry.provider && message.context?.model === entry.model &&
          message.context.usedKnown === true)?.context || null,
      } : null;
      return { requestId, conversationId: owner.id, provider: entry.provider, model: entry.model,
        ...(owner.providerSession ? { providerSession: { ...owner.providerSession } } : {}),
        ...(commandContext ? { commandContext } : {}),
        historyVersion: historyVersions.get(owner) || 0,
        messageDeletionVersion: owner.messageDeletionVersion || "",
        subagentDeletionVersion: owner.subagentDeletionVersion || "",
        effort: entry.effort, permissionMode: entry.permissionMode,
        prompt: window.YAAMChatContext.buildPrompt(messages, promptEntry, window.YAAMLlmOutput.answerText, owner.compaction,
          messaging.context(owner, entry.transfer?.id), owner),
        followupPrompt: window.YAAMChatContext.buildFollowupPrompt(promptEntry, messages),
        kb: window.YAAMChatContext.conversationKnowledgeBase(owner, entry), sourceQueueEntryId: entry.id,
        currentKb: cloneItems(entry.kb),
        tasks: window.YAAMChatTasks ? window.YAAMChatTasks.normalize(owner.tasks) : [],
        subagentSummaries: window.YAAMChatContext.collectSubagentSummaries(messages, { owner, answerText: window.YAAMLlmOutput.answerText }),
        chatTargets: contactSnapshots(messaging.contacts(owner, host.chatContacts?.(), entry.chatTargets)),
        chatMentionTargets: (entry.chatTargets || []).map(item => item.id),
        ...(boardTitle ? { whiteboardTitle: boardTitle } : {}),
        ...(entry.transfer ? {} : { input: entry.text, sourceText: entry.promptText ?? entry.text,
          attachments: cloneItems(entry.attachments) }) };
    }

    function modelMessages(owner) {
      if (owner.subagentOrigin) return owner.messages.map(message => {
        if (!message?.subagents) return message;
        const { subagents, ...own } = message;
        return own;
      });
      if (!owner.dismissedSubagents?.length) return owner.messages;
      const snapshot = { messages: structuredClone(owner.messages) };
      window.YAAMChatSubagents.purge(snapshot, owner.dismissedSubagents);
      return snapshot.messages;
    }

    async function claimEntryTransfer(entry, requestId) {
      if (entry.transferRequestId) return { ok: true, claimed: true, transfer: entry.transfer };
      const claimed = await window.YAAM.claimChatMessage(entry.transfer.id, entry.conversation.id, requestId);
      if (claimed?.ok) updateTransfer(claimed.transfer);
      if (claimed?.claimed) {
        entry.transfer = claimed.transfer;
        entry.transferRequestId = requestId;
      }
      return claimed;
    }

    function followupEntry(entry, requestId, activeRequestId) {
      const run = runs.get(activeRequestId);
      const owner = entry.conversation;
      if (!run || run.finished || run.entry.kind || run.entry.conversation !== owner ||
          closing || deleted.has(owner) || typeof window.YAAM.followupChat !== "function") {
        return Promise.resolve({ ok: false, turnEnded: !run || run.finished, detail: t("The current response has finished. The message remains queued.") });
      }
      const delivery = (async () => {
        // A first message or linked quote is committed before launch.
        // Its follow-up must reach the same IPC channel after the run.
        if (run.initialSave) await run.initialSave;
        if (!entry.transfer) await persist(owner, null, { quiet: true, beforeDispatch: true });
        if (queueState(owner).active?.stopping || closing || rewindPending || deleted.has(owner)) return { ok: false, cancelled: true };
        if (entry.transfer) {
          const claim = await claimEntryTransfer(entry, requestId);
          if (!claim?.ok) return { ok: false, errorKey: "Could not receive the chat message." };
          // Another window already owns this delivery.
          if (!claim.claimed) return { ok: true, accepted: true };
          if (queueState(owner).active?.stopping || closing || deleted.has(owner)) return { ok: false, cancelled: true };
        }
        const result = owner.subagentOrigin ? await window.YAAM.controlSubagent({
          conversationId: owner.subagentOrigin.chatId, agentId: owner.subagentOrigin.id, action: "message",
          childConversationId: owner.id, messageDeletionVersion: owner.messageDeletionVersion || "",
          activeEntry: run.entry.id, tasks: window.YAAMChatTasks.normalize(owner.tasks), sourceQueueEntryId: entry.id,
          content: nativeQuotedInput(entry), sourceText: entry.promptText ?? entry.text,
          sender: "user", messageId: entry.id, attachments: cloneItems(entry.attachments),
          kb: cloneItems(entry.kb), chatTargets: entry.chatTargets || [], immediate: true,
        }) : await window.YAAM.followupChat({ ...chatRunPayload(entry, requestId), activeEntry: run.entry.id, activeRequestId, immediate: true,
          ...(entry.transfer ? { linkedChatReply: true } : {}) });
        if (!result?.ok || result.accepted !== true) {
          const detail = result?.detail || t(result?.errorKey || "Could not send the follow-up.");
          return { ...result, ok: false, detail: result?.deliveryUncertain
            ? `${t("Follow-up delivery could not be confirmed. The queue is paused; check the current result before sending it again.")}\n\n${detail}` : detail };
        }
        if (entry.transfer) {
          // The provider accepted this reply inside the original turn. Persist
          // that fact before settling so recovery can acknowledge without replay.
          (run.assistant.receivedReplyIds ||= []).push(entry.transfer.id);
          try {
            await persist(owner);
            await settleTransfer(entry.transfer, entry.transferRequestId, "complete");
          } catch (failure) { showChatError(failure.message, "", owner); }
          return result;
        }
        const user = { ...userMessage(entry), followupToQueueEntryId: run.entry.id };
        const index = owner.messages.indexOf(run.assistant);
        // Preserve the logical turn for context reconstruction. Its durable
        // timeline anchor places the input between visual reply segments.
        owner.messages.splice(index < 0 ? owner.messages.length : index, 0, user);
        timelineEvent(run.assistant, { kind: "user", id: user.queueEntryId });
        run.timelineDirty = true;
        (run.followupUsers ||= []).push(user);
        recordMessageActivity(owner, user.sentAt);
        owner.kb = cloneItems(entry.kb);
        if (owner === current) typingHints?.contextChanged();
        if (owner === current && !deleted.has(owner)) renderThread();
        changed();
        // Delivery is already confirmed: a disk error must not cause a second
        // injection of the same message. Keep it in memory and surface the save.
        await persist(owner).catch(failure => showChatError(failure.message, "", owner));
        return result;
      })();
      run.followupDelivery = delivery;
      return delivery.finally(() => { if (run.followupDelivery === delivery) delete run.followupDelivery; });
    }

    async function runEntry(entry, requestId) {
      const owner = entry.conversation;
      if (owner?.subagentArchived || owner?.subagentOrigin?.archived) return { ok: false, errorKey: "Archived subagent · read-only" };
      if (owner?.subagentOrigin) for (const key of ["provider", "model", "effort", "permissionMode"]) entry[key] = owner[key];
      const source = entry.promptText ?? entry.text;
      const compact = /^\s*\/compact(?:\s+([\s\S]*?))?\s*$/i.exec(source);
      const instructions = compact?.[1] || "";
      if (!entry.rewoundUser && !entry.kind && !entry.transfer && !owner.subagentOrigin &&
          compact && ((entry.provider === "openai" && !instructions) ||
           (entry.provider === "claude" && !["--help", "-h"].includes(instructions)))) {
        entry.kind = "provider_compact";
        entry.providerSession = owner.providerSession;
      }
      if (entry.kind === "provider_compact") {
        const assistant = { role: "assistant", kind: "provider_compact", content: "", status: "running", startedAt: new Date().toISOString(), provider: entry.provider, queueEntryId: entry.id,
          model: entry.model, effort: entry.effort,
          context: { used: 0, total: 0, usedKnown: false, totalEstimated: true, provider: entry.provider, model: entry.model,
            compactions: [{ id: requestId, provider: entry.provider, status: "started", trigger: "manual" }] } };
        owner.messages.push(assistant);
        const run = { entry, requestId, interactions: new Map(), interactionIds: new Set(), assistant,
          historyVersion: historyVersions.get(owner) || 0, el: null };
        runs.set(requestId, run);
        if (owner === current) renderThread();
        if (scheduledDispatches.has(entry.id)) await persist(owner, null, {beforeDispatch: entry.id});
        const result = window.YAAM.runChat({ requestId, conversationId: owner.id, provider: entry.provider, model: entry.model,
          effort: entry.effort, permissionMode: entry.permissionMode, mode: "provider_compact", providerSession: entry.providerSession,
          historyVersion: run.historyVersion, messageDeletionVersion: owner.messageDeletionVersion || "",
          ...(entry.provider === "claude" ? { compactInstructions: instructions } : {}) });
        persist(owner).catch(failure => showChatError(failure.message, "", owner));
        return result;
      }
      if (entry.kind === "compact") {
        compactionFeedback.delete(owner);
        const contextApi = window.YAAMChatContext;
        const run = { entry, requestId, interactions: new Map(), interactionIds: new Set(), assistant: { content: "" },
          through: owner.messages.length, historyVersion: historyVersions.get(owner) || 0, el: null };
        const previousAssistant = owner.messages.at(-1);
        if (previousAssistant?.role === "assistant") run.position = { offset: (previousAssistant.content || "").length, at: new Date().toISOString() };
        // Register before preparing the prompt so preparation errors use the
        // same error box and cleanup as failures returned by a provider.
        runs.set(requestId, run);
        if (owner === current) renderThread();
        const plan = contextApi.buildCompactionPlan(modelMessages(owner), owner.compaction, window.YAAMLlmOutput.answerText,
          messaging.context(owner, undefined, { unbounded: true }), owner);
        run.compactionReferences = plan.references;
        run.compactionCorrespondenceIds = plan.correspondenceIds;
        let subagentLedger = contextApi.collectSubagentSummaries(modelMessages(owner), { owner, answerText: window.YAAMLlmOutput.answerText });
        let summary = plan.previousSummary || "";
        const interrupted = () => closing || deleted.has(owner) || queueState(owner).active?.stopping ||
          owner.messages.length !== run.through || run.historyVersion !== (historyVersions.get(owner) || 0);
        for (let index = 0; index < plan.total; index++) {
          if (interrupted()) return { ok: false, cancelled: true };
          run.progress = { current: index + 1, total: plan.total };
          run.assistant.content = "";
          if (owner === current) renderContextUsage();
          const prompt = contextApi.buildCompactionStepPrompt(plan.chunks[index], summary, index, plan.total);
          // Reuse the queue's request id: Stop always addresses the current
          // step, and no partial summary replaces the saved checkpoint.
          const result = await window.YAAM.runChat({ requestId, conversationId: owner.id, provider: entry.provider, model: entry.model,
            effort: entry.effort, permissionMode: entry.permissionMode, mode: "compact", compactionStep: true, prompt, kb: [],
            messageDeletionVersion: owner.messageDeletionVersion || "",
            subagentSummaries: subagentLedger });
          if (interrupted()) return { ...result, ok: false, cancelled: true };
          if (!result?.ok || result.cancelled) return result || { ok: false };
          if (Array.isArray(result.subagentLedger)) subagentLedger = result.subagentLedger;
          summary = contextApi.plainCompactionSummary(typeof result.output === "string" && result.output.trim()
            ? result.output : window.YAAMLlmOutput.answerText(result.stdout || run.assistant.content || ""), window.YAAMLlmOutput.answerText).trim();
          if (!summary) return { ok: false, errorKey: "The model returned an empty context summary." };
          if (JSON.stringify(summary).length > contextApi.MAX_COMPACTION_SUMMARY_CHARS) {
            return { ok: false, errorKey: "The context summary is too long. Please try again." };
          }
        }
        // Preserve the complete factual child ledger once, independently of
        // the rolling prose budget. Large ledgers are chunked on later passes.
        if (subagentLedger.length) summary += "\n\n[YAAM subagent ledger]\n" + JSON.stringify(subagentLedger);
        return { ok: true, output: summary };
      }
      if (entry.transfer) {
        let claimed;
        try { claimed = await claimEntryTransfer(entry, requestId); }
        catch { claimed = { ok: false, errorKey: "Could not receive the chat message." }; }
        if (!claimed?.ok) {
          queueFor(owner).pause();
          showChatError(claimed?.errorKey || "Could not receive the chat message.");
          setTimeout(() => receiveCorrespondence(owner.correspondence || []), 0);
          return { ok: false };
        }
        if (!claimed.claimed) return { ok: true };
        if (closing || deleted.has(owner) || queueState(owner).active?.stopping) {
          await settleTransfer(claimed.transfer, entry.transferRequestId || requestId, "cancelled");
          return { ok: false, cancelled: true };
        }
      }
      const payload = chatRunPayload(entry, requestId);
      contextNotices.delete(owner);
      delete owner.providerSession;
      owner.provider = entry.provider;
      owner.model = entry.model;
      owner.effort = entry.effort;
      if (!entry.rewoundUser) owner.kb = cloneItems(entry.kb);
      const user = entry.rewoundUser || userMessage(entry);
      if (!entry.transfer && !entry.rewoundUser) owner.messages.push(user);
      const assistant = { role: "assistant", content: "", status: "running", provider: entry.provider, queueEntryId: entry.id,
        model: entry.model, effort: entry.effort,
        ...(entry.transfer ? { inReplyToTransferId: entry.transfer.id } : {}) };
      owner.messages.push(assistant);
      if (!entry.transfer) recordMessageActivity(owner, user.sentAt);
      if (owner === current) typingHints?.contextChanged();
      const run = { entry, requestId, startedAt: Date.now(), interactions: new Map(), interactionIds: new Set(), user, assistant, historyVersion: historyVersions.get(owner) || 0, el: null };
      runs.set(requestId, run);
      if (owner === current) renderThread();
      changed();
      {
        // The host checkpoints the running reply, permissions and tasks against this durable turn
        // before launching it. Stop can still cancel during the write.
        run.initialSave = entry.transfer ? persist(owner) : persist(owner, null, { beforeDispatch: entry.id });
        await run.initialSave;
        delete run.initialSave;
        if (closing || deleted.has(owner) || queueState(owner).active?.stopping) return { ok: false, cancelled: true };
      }
      // Stop can cancel native preparation as soon as the run reaches IPC.
      if (owner.subagentOrigin) {
        const originAtDispatch = owner.subagentOrigin;
        const done = new Promise(resolve => { run.finishNative = resolve; });
        const result = await window.YAAM.controlSubagent({ conversationId: owner.subagentOrigin.chatId,
          agentId: owner.subagentOrigin.id, action: "message", content: nativeQuotedInput(entry),
          childConversationId: owner.id, messageDeletionVersion: owner.messageDeletionVersion || "",
          tasks: window.YAAMChatTasks.normalize(owner.tasks),
          sourceText: entry.promptText ?? entry.text, sender: "user",
          attachments: cloneItems(entry.attachments), kb: cloneItems(entry.kb), chatTargets: entry.chatTargets || [],
          messageId: user.id || entry.id, sourceQueueEntryId: entry.id });
        if (!result?.ok) {
          run.finishNative = null;
          return result || { ok: false };
        }
        if (owner.subagentOrigin === originAtDispatch && run.finishNative) {
          owner.subagentOrigin.status = "running";
          owner.subagentOrigin.resolution = null;
        }
        persist(owner).catch(failure => showChatError(failure.message, "", owner));
        return done;
      }
      const result = window.YAAM.runChat(payload);
      if (entry.transfer) persist(owner).catch((failure) => showChatError(failure.message, "", owner));
      return result;
    }

    function YAAMCompactionRecord(run, status, extra = {}) {
      return { id: run.requestId, through: Math.min(run.through, run.entry.conversation.messages.length), status, trigger: run.entry.trigger || "manual", timestamp: new Date().toISOString(),
        ...(run.position ? { position: run.position } : {}), ...extra };
    }

    async function saveYAAMCompaction(owner, event) {
      await persist(owner, () => {
        const previous = owner.YAAMCompactions;
        owner.YAAMCompactions = [...(previous || []), event];
        return () => { if (previous) owner.YAAMCompactions = previous; else delete owner.YAAMCompactions; };
      });
      if (owner === current) renderThread();
    }

    async function finishEntry(entry, result, requestId) {
      const run = runs.get(requestId);
      if (!run) return;
      const completedAt = result.completedAt || new Date().toISOString();
      if (run.followupDelivery) await run.followupDelivery.catch(() => {});
      run.finished = true;
      for (const key of ["provider", "model", "effort"]) {
        if (typeof result.generation?.[key] === "string") run.assistant[key] = result.generation[key];
      }
      if (!run.background) run.interactions.clear();
      renderInteractions();
      if (entry.kind === "provider_compact") {
        const owner = entry.conversation;
        const { assistant } = run;
        if (deleted.has(owner)) { runs.delete(requestId); return; }
        recordContext(run, result.context);
        const confirmed = result.ok && result.nativeCompaction === true;
        const nativeEvent = result.compaction || assistant.context.compactions?.at(-1) || {};
        const completed = confirmed && (result.compactionCompleted === true || (result.compactionCompleted == null && nativeEvent.status === "completed"));
        const unchanged = confirmed && result.compactionCompleted === false;
        const status = result.cancelled ? "cancelled" : completed ? "completed" : unchanged ? "unchanged" : "failed";
        if (status === "completed" && assistant.context.usedKnown !== true) owner.contextInvalidated = true;
        const detail = status === "failed" ? [...new Set([
          result.errorKey ? t(result.errorKey, result.vars || {}) : t("The provider did not confirm native compaction."),
          result.detail && t(result.detail), result.stderr,
        ].filter(Boolean))].join("\n\n") : (result.providerNotice || "");
        assistant.context.compactions = [{ ...nativeEvent, id: requestId, provider: entry.provider, status, trigger: "manual", ...(detail ? { detail } : {}) }];
        assistant.status = result.cancelled ? "cancelled" : completed || unchanged ? "complete" : "error";
        assistant.sentAt = completedAt;
        assistant.content = "";
        if (run.historyVersion === (historyVersions.get(owner) || 0) && result.providerSession?.provider === entry.provider && result.providerSession?.model === entry.model && result.providerSession?.sessionId) {
          owner.providerSession = result.providerSession;
        }
        if (["No native provider session is available for this chat.", "The native provider session does not match this chat or model."].includes(result.errorKey)) delete owner.providerSession;
        if (result.stopError) queueFor(owner).pause();
        runs.delete(requestId);
        await persist(owner);
        if (owner === current) { renderThread(); renderContextUsage(); }
        return;
      }
      if (entry.kind === "compact") {
        runs.delete(requestId);
        const owner = entry.conversation;
        if (deleted.has(owner)) return;
        if (result.stopError) queueFor(owner).pause();
        if (result.cancelled) {
          contextNotices.set(owner, t("YAAM summary cancelled"));
          await saveYAAMCompaction(owner, YAAMCompactionRecord(run, "cancelled"));
        } else if (!result.ok) {
          contextNotices.set(owner, t("YAAM summary failed"));
          const reason = result.errorKey && result.errorKey !== "Could not compact the context." ? t(result.errorKey, result.vars || {}) : "";
          const detail = [...new Set([reason, result.detail, result.stderr].filter(Boolean))].join("\n\n");
          await saveYAAMCompaction(owner, YAAMCompactionRecord(run, "failed", { detail }));
        } else {
          const contextApi = window.YAAMChatContext;
          const summary = contextApi.plainCompactionSummary(typeof result.output === "string" ? result.output : window.YAAMLlmOutput.answerText(result.stdout || ""), window.YAAMLlmOutput.answerText).trim();
          const next = { summary, through: run.through, sourcePath: `YAAM-data/chats/${owner.id}/${owner.id}.json`,
            correspondenceIds: run.compactionCorrespondenceIds || [],
            ...(run.compactionReferences && Object.keys(run.compactionReferences).length ? { references: run.compactionReferences } : {}) };
          const before = contextApi.buildPrompt(owner.messages, { text: "" }, window.YAAMLlmOutput.answerText, owner.compaction);
          const after = contextApi.buildPrompt(owner.messages, { text: "" }, window.YAAMLlmOutput.answerText, next);
          // The compactor CLI reports its own summary request, not this chat's
          // before/after context. Compare the same local estimate on both sides.
          const reduction = { beforeTokens: Math.ceil(contextApi.promptSize(before) / 4),
            afterTokens: Math.ceil(contextApi.promptSize(after) / 4), estimated: true };
          if (!summary) {
            contextNotices.set(owner, t("YAAM summary failed"));
            await saveYAAMCompaction(owner, YAAMCompactionRecord(run, "failed", { detail: t("The model returned an empty context summary.") }));
          } else if (contextApi.promptSize(after) >= contextApi.promptSize(before)) {
            contextNotices.set(owner, t("YAAM history is already summarized"));
            await saveYAAMCompaction(owner, YAAMCompactionRecord(run, "unchanged", {
              reduction: { ...reduction, afterTokens: reduction.beforeTokens } }));
          } else if (owner.messages.length === run.through && run.historyVersion === (historyVersions.get(owner) || 0)) {
            next.reduction = reduction;
            let applied = false;
            try {
              await persist(owner, () => {
                if (owner.messages.length !== run.through || run.historyVersion !== (historyVersions.get(owner) || 0)) return null;
                const previous = owner.compaction;
                const previousEvents = owner.YAAMCompactions;
                const previousSession = owner.providerSession;
                const previousInvalidated = owner.contextInvalidated;
                pendingCompactions.set(owner, previous);
                pendingYAAMFeedback.set(owner, previousEvents || []);
                owner.compaction = next;
                delete owner.providerSession;
                owner.contextInvalidated = true;
                owner.YAAMCompactions = [...(previousEvents || []), YAAMCompactionRecord(run, "completed", { reduction, summary: next.summary })];
                applied = true;
                return () => {
                  owner.compaction = previous;
                  if (previousEvents) owner.YAAMCompactions = previousEvents; else delete owner.YAAMCompactions;
                  if (previousSession) owner.providerSession = previousSession; else delete owner.providerSession;
                  if (previousInvalidated === undefined) delete owner.contextInvalidated; else owner.contextInvalidated = previousInvalidated;
                };
              });
            } finally { pendingCompactions.delete(owner); pendingYAAMFeedback.delete(owner); }
            if (applied) {
              contextNotices.set(owner, `${t("YAAM history summarized")} · ${compactionSavingsText(reduction)}`);
              if (owner === current) renderThread();
            }
          }
        }
        if (owner === current) renderContextUsage();
        return;
      }
      const { assistant } = run;
      if (result.generatedFiles?.length) assistant.generatedFiles = result.generatedFiles;
      if (run.historyVersion === (historyVersions.get(entry.conversation) || 0) && result.providerSession?.provider === entry.provider && result.providerSession?.model === entry.model && result.providerSession?.sessionId) {
        entry.conversation.providerSession = result.providerSession;
      }
      if (!result.cancelled || result.output || result.stdout) recordMessageActivity(entry.conversation, completedAt, true);
      recordContext(run, result.context);
      if (Array.isArray(assistant.context?.compactions)) {
        assistant.context.compactions = assistant.context.compactions.map(event => event?.status === "started"
          ? { ...event, status: result.cancelled ? "cancelled" : "failed" } : event);
      }
      if (result.messageVersions?.length) assistant.messageVersions = result.messageVersions;
      if (result.messageVersionTimes?.length) assistant.messageVersionTimes = result.messageVersionTimes;
      const alreadyDelivered = run.streamedAnswer && result.stdout === assistant.content;
      if (typeof result.output === "string" && result.output.trim()) assistant.answerText = result.output;
      if (typeof result.contextAnswer === "string") assistant.contextAnswer = result.contextAnswer;
      if (typeof result.stdout === "string" && result.stdout) timeline.replace(assistant, result.stdout, parseTranscript);
      if (entry.conversation.deletedSubagents?.length) window.YAAMChatSubagents.purge(
        { messages: [assistant] }, entry.conversation.deletedSubagents);
      assistant.status = result.cancelled ? "cancelled" : result.ok ? "complete" : "error";
      if (result.stopError) queueFor(entry.conversation).pause();
      if (!result.ok && !result.cancelled) {
        let detail = uniqueTextBlocks([result.detail, result.stderr]).join("\n\n");
        const output = collapseRepeatedLines(assistant.answerText || "");
        // A localized error with its own values is complete; it must not
        // repeat the answer, which the bubble above already shows.
        if (!detail && !result.vars) detail = output;
        assistant.error = { key: result.errorKey || "Execution failed.", vars: result.vars || {}, detail };
        if (output && output !== detail && !detail.includes(output)) assistant.answerText = output;
        else delete assistant.answerText;
        const collapsed = collapseRepeatedLines(assistant.content || "");
        if (assistant.timeline?.length || engineTranscript(assistant)) {
          // Cuts and linked quotations address the original transcript. Do
          // not trim whitespace or collapse repeated lines underneath them.
          if (!collapsed || collapsed === detail || (detail && detail.includes(collapsed) && !assistant.answerText)) {
            timeline.replace(assistant, assistant.answerText || "");
          }
        } else assistant.content = collapsed && collapsed !== detail && !(detail && detail.includes(collapsed) && !assistant.answerText)
          ? collapsed : (assistant.answerText || detail || "");
      } else if (result.stopError) {
        assistant.error = { key: "Execution failed.", detail: result.stopError };
      }
      timeline.settle(assistant, parseTranscript, { final: true });
      if (assistant.error && (engineTranscript(assistant) || assistant.timeline?.length)) {
        timelineEvent(assistant, { kind: "error", id: `${requestId}-error`, final: true, error: assistant.error }, true);
      }
      if (run.lateOutput) {
        assistant.content += run.lateOutput;
        delete assistant.answerText;
        delete run.lateOutput;
      }
      trackBlocks(run, true);
      assistant.sentAt = run.lateOutputAt || completedAt;
      responseFinished(entry.conversation, assistant, alreadyDelivered);
      run.finalized = true;
      run.retainUntil = Date.now() + 10000;
      recentRuns.set(requestId, run);
      pruneRecentRuns();
      runs.delete(requestId);
      if (entry.conversation === current && !deleted.has(current)) {
        typingHints?.contextChanged();
        renderSubagents();
        renderThreadWhenRendered([run.view, assistant]);
      }
      await persist(entry.conversation);
      if (entry.transfer) await settleTransfer(entry.transfer, entry.transferRequestId || requestId, result.cancelled ? "cancelled" : "complete", assistant);
    }

    // Records when each reasoning or tool block of the streaming response
    // began (chat-timestamps.js); the blocks are saved with the message.
    function trackBlocks(run, final = false) {
      const api = window.YAAMChatTimestamps;
      if (!api || run.entry.kind === "compact") return;
      if (!run.blockScan) run.blockScan = api.createScan(api.normalizeBlocks(run.assistant.blocks));
      const added = api.scanBlocks(run.blockScan, run.assistant.content || "", new Date().toISOString(), final);
      if (added.length || (final && run.blockScan.blocks.length)) run.assistant.blocks = run.blockScan.blocks.slice();
    }

    function sentTimeElement(value, className, label) {
      const api = window.YAAMChatTimestamps;
      if (!api) return null;
      const locale = i18nState()?.language || undefined;
      const when = api.formatSentAt(value, locale);
      return when ? api.timeElement(document, value, { locale, className, label: t(label, { when }) }) : null;
    }

    // The reasoning and tool folds of a rendered bubble get the instant they began.
    function applyBlockTimes(bubble, message) {
      const api = window.YAAMChatTimestamps;
      const blocks = api ? api.normalizeBlocks(message?.blocks) : [];
      if (!blocks.length) return;
      const byKey = new Map(blocks.map(item => [`${item.kind}:${item.index}`, item]));
      for (const fold of bubble.querySelectorAll("details.execution-fold[data-chat-disclosure-key]")) {
        const [kind, index] = String(fold.dataset.chatDisclosureKey).split(":");
        const block = byKey.get(`${kind}:${Number(index)}`);
        const summary = fold.querySelector(":scope > summary");
        if (!block || !summary || summary.querySelector(":scope > .chat-block-time")) continue;
        const time = sentTimeElement(block.at, "chat-block-time", "Started {when}");
        if (time) summary.append(time);
      }
    }

    // The operating system's notification for a finished turn: the chat's
    // title and the beginning of the last message of the answer (the text
    // after its last reasoning or tool block). The main process applies the
    // preference and the state of the window; a stopped turn is the user's
    // own doing and never notifies.
    function responseFinished(conversation, assistant, alreadyDelivered) {
      const failed = assistant.status === "error";
      const reply = failed ? assistant.answerText : lastAnswerMessage(assistant);
      if (!alreadyDelivered && reply?.trim()) host.receivedReply?.();
      if (assistant.status === "cancelled" || typeof window.YAAM?.notifyResponse !== "function") return;
      const body = failed ? window.YAAMChatNotificationText.errorSummary(assistant.error, t) : reply;
      Promise.resolve(window.YAAM.notifyResponse({ conversationId: conversation.id, title: conversation.title || t("New chat"),
        body: String(body || "").slice(0, 2000), ...(assistant.status === "error" ? { isError: true } : {}) })).catch(() => {});
    }

    function lastAnswerMessage(assistant) {
      const chunks = assistant.content ? window.YAAMLlmOutput?.parseTranscript?.(assistant.content) : null;
      return window.YAAMChatNotificationText?.lastAnswerMessage(chunks) || assistant.answerText || "";
    }

    // A request that waits for the person (an approval, a file access, a
    // question) notifies too: the chat's title and a summary of the request.
    function notifyInteraction(run, interaction) {
      const conversation = run.entry.conversation;
      if (typeof window.YAAM?.notifyInteraction !== "function" || !conversation || deleted.has(conversation)) return;
      const body = window.YAAMChatNotificationText?.interactionSummary(interaction, t)
        || t(interaction.kind === "question" ? "Your input is needed" : "Approval required");
      Promise.resolve(window.YAAM.notifyInteraction({ conversationId: conversation.id, title: conversation.title || t("New chat"),
        body: String(body).slice(0, 2000) })).catch(() => {});
    }

    function queueButton(label, icon, action) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "chat-queue-button";
      labelButton(button, label);
      const image = document.createElement("span");
      image.className = `chat-queue-icon chat-queue-icon--${icon}`;
      image.setAttribute("aria-hidden", "true");
      button.append(image);
      button.addEventListener("click", action);
      return button;
    }

    // Drag and drop between the queued messages changes their order of
    // sending. The handle of a row starts the drag; the rows show where the
    // message would land (above or below the row under the pointer) and the
    // drop moves it there. The same handle moves the message with the arrow
    // keys.
    let queueDrag = null;
    let queueHandleFocus = "";
    function clearQueueDropMarks() {
      for (const row of queueList?.querySelectorAll(".is-drop-before, .is-drop-after") || []) row.classList.remove("is-drop-before", "is-drop-after");
    }
    function queueDropPosition(row, clientY) {
      const rect = row.getBoundingClientRect();
      return clientY > rect.top + rect.height / 2 ? "after" : "before";
    }
    function moveQueuedEntry(id, index, { focus = false } = {}) {
      const queue = queueFor();
      if (!queue || closing) return false;
      if (focus) queueHandleFocus = id;
      const moved = queue.move(id, index);
      if (!moved) queueHandleFocus = "";
      return moved;
    }
    function dropQueuedEntry(row, clientY) {
      if (!queueDrag || queueDrag.owner !== current) return;
      const rows = [...queueList.querySelectorAll(".chat-queue-item")];
      const from = rows.findIndex(item => item.dataset.queueId === queueDrag.id);
      let to = row ? rows.indexOf(row) + (queueDropPosition(row, clientY) === "after" ? 1 : 0) : rows.length;
      if (from >= 0 && from < to) to -= 1;
      const id = queueDrag.id;
      queueDrag = null;
      clearQueueDropMarks();
      moveQueuedEntry(id, to);
    }
    function queueHandle(entry, row, index, count, disabled) {
      const handle = document.createElement("button");
      handle.type = "button";
      handle.className = "chat-queue-button chat-queue-handle";
      labelButton(handle, t("Drag to reorder"));
      const grip = document.createElement("span");
      grip.className = "chat-queue-icon chat-queue-icon--handle";
      grip.setAttribute("aria-hidden", "true");
      handle.append(grip);
      handle.disabled = disabled;
      handle.draggable = !disabled;
      handle.addEventListener("dragstart", (event) => {
        if (disabled || closing) { event.preventDefault(); return; }
        // Like history and terminal drags, this intentional drag must not
        // reach the document handler that cancels accidental dragging.
        event.stopPropagation();
        queueDrag = { id: entry.id, owner: current };
        row.classList.add("is-dragging");
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          try { event.dataTransfer.setData("text/plain", entry.id); } catch { /* not every transfer accepts data */ }
          try { event.dataTransfer.setDragImage(row, 16, row.getBoundingClientRect().height / 2); } catch { /* synthetic events have no image */ }
        }
      });
      handle.addEventListener("dragend", () => {
        queueDrag = null;
        row.classList.remove("is-dragging");
        clearQueueDropMarks();
      });
      handle.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const target = index + (event.key === "ArrowUp" ? -1 : 1);
        if (target < 0 || target >= count) return;
        moveQueuedEntry(entry.id, target, { focus: true });
      });
      return handle;
    }
    function queueDropTargets(row) {
      row.addEventListener("dragover", (event) => {
        if (!queueDrag || queueDrag.owner !== current || row.dataset.queueId === queueDrag.id) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        const position = queueDropPosition(row, event.clientY);
        if (!row.classList.contains(`is-drop-${position}`)) {
          clearQueueDropMarks();
          row.classList.add(`is-drop-${position}`);
        }
      });
      row.addEventListener("dragleave", (event) => {
        if (!row.contains(event.relatedTarget)) row.classList.remove("is-drop-before", "is-drop-after");
      });
      row.addEventListener("drop", (event) => {
        if (!queueDrag || queueDrag.owner !== current) return;
        event.preventDefault();
        event.stopPropagation();
        dropQueuedEntry(row, event.clientY);
      });
    }
    queueList?.addEventListener("dragover", (event) => {
      // Below the last row: the message goes to the end of the queue.
      if (!queueDrag || queueDrag.owner !== current || event.target !== queueList) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      clearQueueDropMarks();
      queueList.lastElementChild?.classList.add("is-drop-after");
    });
    queueList?.addEventListener("drop", (event) => {
      if (!queueDrag || queueDrag.owner !== current || event.target !== queueList) return;
      event.preventDefault();
      dropQueuedEntry(null, event.clientY);
    });

    // An earlier receipt can arrive between pointerdown and click. Keep the
    // pressed button mounted so the browser can still deliver or cancel the click.
    let sendPress = null;
    function finishSendPress() {
      const press = sendPress;
      if (!press) return;
      sendPress = null;
      press.events.abort();
      if (press.dirty) requestAnimationFrame(() => {
        if (!destroyed && press.button.isConnected) renderQueue();
      });
    }

    function renderQueue() {
      refreshStateSummary();
      if (!queueList) return;
      const { pending, paused, held, active, delivering, waiting, editing } = queueState();
      const waitingIds = new Set(waiting);
      const entries = pending.filter((entry) => entry.conversation === current);
      if (sendPress && sendPress.active === active && !active.stopping && !active.finishing &&
          !closing && entries.includes(sendPress.entry)) {
        sendPress.dirty = true;
        return;
      }
      const managed = subagentDisplay.get(current);
      const external = archivedSubagent() ? [] : (managed?.pendingMessages || []).filter(row => !entries.some(entry => entry.id === row.id));
      const count = entries.length + external.length;
      const stopped = paused || held || (!entries.length && managed?.queuePaused === true);
      queuePanel.classList.toggle("hidden", !count);
      queueLabel.textContent = `${t(stopped ? "Queue paused" : "Queued messages")} · ${count}`;
      if (queuePause) {
        queuePause.setAttribute("aria-pressed", String(stopped));
        queuePause.dataset.state = stopped ? "paused" : "running";
        const icon = queuePause.querySelector(".chat-queue-icon");
        if (icon) icon.className = `chat-queue-icon chat-queue-icon--${stopped ? "play" : "pause"}`;
        labelButton(queuePause, t(stopped ? "Resume queue" : "Pause queue"));
        queuePause.disabled = !entries.length || closing || Boolean(active?.stopping);
      }
      queueList.replaceChildren();
      for (const message of external) {
        const row = document.createElement("div");
        row.className = "chat-queue-item";
        row.setAttribute("role", "listitem");
        const body = document.createElement("div");
        body.className = "chat-queue-text";
        const label = document.createElement("span");
        label.className = "chat-correspondence-status";
        label.textContent = t(message.sender === "parent" ? "Task from parent agent" : "Your messages");
        body.append(label, document.createElement("br"), message.content);
        row.append(body);
        queueList.append(row);
      }
      queueDrag = null;
      let focusHandle = null;
      entries.forEach((entry, index) => {
        const row = document.createElement("div");
        row.className = "chat-queue-item";
        row.classList.toggle("is-editing", editing === entry.id);
        row.setAttribute("role", "listitem");
        row.dataset.queueId = entry.id;
        const sending = delivering === entry.id;
        const busy = sending || waitingIds.has(entry.id);
        const handle = queueHandle(entry, row, index, entries.length, closing || entries.length < 2 || busy);
        if (queueHandleFocus === entry.id) focusHandle = handle;
        queueDropTargets(row);
        const body = document.createElement("div");
        body.className = "chat-queue-text";
        const caption = entry.text || (entry.quotes?.length ? t("Quoted text") : (entry.attachments || []).map(item => item.name || item.path).join(", "));
        window.YAAMChatMentions.render(body, caption, [...(entry.attachments || []), ...mentionTargets(entry.chatTargets)]);
        highlightChatMentions(body);
        if (entry.transfer) {
          const from = document.createElement("span");
          from.className = "chat-correspondence-status";
          from.textContent = t("Message received from {identifier}").replace("{identifier}", entry.transfer.source?.identifierLabel || "");
          body.prepend(from, document.createElement("br"));
        }
        body.title = caption;
        if (editing === entry.id) row.setAttribute("aria-label", t("Editing queued message"));
        const actions = document.createElement("div");
        actions.className = "chat-queue-actions";
        const sendLabel = sending ? t("Sending…") : busy ? t("Waiting to send…") : t("Send now");
        const force = queueButton(sendLabel, "send", () => {
          if (closing || busy || !canDispatch(entry)) return;
          if (editing === entry.id && !saveQueueEdit()) return;
          queueFor(entry.conversation).force(entry.id).catch((failure) => window.YAAM?.showError?.("Chat", failure.message));
        });
        force.disabled = closing || busy || !canDispatch(entry) || Boolean(active?.stopping ||
          (active ? !queueFor(entry.conversation).canFollowup(entry, active) : delivering));
        if (active && !force.disabled) force.addEventListener("pointerdown", event => {
          if (event.button !== 0 || !event.isPrimary) return;
          finishSendPress();
          sendPress = { button: force, entry, active, events: watchPointerRelease(event.pointerId, finishSendPress) };
        });
        if (busy) {
          force.setAttribute("aria-busy", "true");
          force.firstElementChild.className = "chat-queue-icon--send loading loading-xs " + (sending ? "loading-spinner" : "loading-dots");
        }
        actions.append(force);
        if (!entry.transfer) {
          const edit = queueButton(t("Edit"), "edit", () => editEntry(entry.id));
          edit.disabled = closing || deletingConversation || Boolean(pastedImages.size) || busy || editing === entry.id;
          actions.append(edit);
        }
        const remove = queueButton(t("Delete"), "delete", async () => {
          if (closing || busy) return;
          if (entry.transfer) {
            try { await settleTransfer(entry.transfer, entry.transferRequestId, "cancelled"); }
            catch (error) { showChatError(error.message); return; }
          }
          const edit = edits.get(entry.conversation);
          if (edit?.entry.id === entry.id) edits.delete(entry.conversation);
          queueFor(entry.conversation).remove(entry.id);
          if (edit?.entry.id === entry.id) { restoreDraft(edit.draft); focusInput(); }
        });
        remove.disabled = closing || busy;
        actions.append(remove);
        row.append(handle, body, actions);
        queueList.append(row);
      });
      queueHandleFocus = "";
      focusHandle?.focus();
    }

    function editEntry(id) {
      if (closing || deletingConversation || rewindPending || pastedImages.size) return;
      if (messageEdit) cancelMessageEdit();
      // Restore an existing edit before opening a different one.
      if (edits.has(current)) cancelEdit();
      const taken = queueFor().beginEdit(id);
      if (!taken) return;
      edits.set(current, { ...taken, draft: readDraft() });
      restoreDraft(taken.entry);
      focusInput();
    }

    function cancelEdit() {
      if (closing || deletingConversation || pastedImages.size) return;
      const edit = edits.get(current);
      if (!edit) return;
      edits.delete(current);
      queueFor().finishEdit(edit.entry);
      restoreDraft(edit.draft);
      focusInput();
    }

    function saveQueueEdit(entry) {
      const edit = edits.get(current);
      if (!edit || closing || deletingConversation || pastedImages.size || !selectionReady()) return false;
      entry ||= composeEntry(edit.entry.id);
      if (!entry) return false;
      edits.delete(current);
      entry.sentAt = edit.entry.sentAt || new Date().toISOString();
      if (!queueFor().finishEdit(entry)) { edits.set(current, edit); return false; }
      restoreDraft(edit.draft);
      return true;
    }

    async function stop(owner = current) {
      if (backgroundStops.has(owner) || owner?.subagentArchived || owner?.subagentOrigin?.archived) return;
      try {
        if (owner?.subagentOrigin && owner.subagentOrigin.status === "running" && !queueState(owner).active) {
          backgroundStops.add(owner);
          queueFor(owner).hold();
          updateComposer();
          const result = await window.YAAM.controlSubagent({ conversationId: owner.subagentOrigin.chatId,
            agentId: owner.subagentOrigin.id, action: "stop" });
          if (!result?.ok) throw new Error(t(result?.errorKey || result?.detail || "Could not control the subagent."));
          owner.subagentOrigin.status = "waiting";
          renderThread();
          return;
        }
        if (queueState(owner).active) await queueFor(owner)?.stop();
        else if (backgroundRuns(owner).length && !backgroundStops.has(owner)) {
          backgroundStops.add(owner);
          renderInteractions();
          updateComposer();
          const result = await window.YAAM.closeChatSession(owner.id);
          if (result?.ok === false) showChatError(result.errorKey || "Execution failed.", result.detail || "", owner);
        }
      }
      catch (failure) { showChatError(failure.message, "", owner); }
      finally {
        backgroundStops.delete(owner);
        if (!destroyed) { renderInteractions(); updateComposer(); }
      }
    }

    function canSchedule() {
      if (offline || messageEdit || archivedSubagent() || broadcastSending) return false;
      const { active } = queueState();
      const runningHere = active?.entry.conversation === current;
      const hasPrompt = Boolean(chatInput.value.trim() || quotes.length || attachments.length);
      const broadcasting = broadcastTargets().length > 0;
      if (broadcasting) {
        return !closing && !deletingConversation && !destroyed && !pastedImages.size && hasPrompt;
      }
      return !closing && !deletingConversation && !destroyed && !pastedImages.size && !runningHere
        && hasPrompt && selectionReady() && !edits.has(current);
    }

    function composePromptPayload() {
      const promptText = chatInput.value.trim();
      const text = quotedPrompt(promptText);
      if (!text && !quotes.length && !attachments.length) return null;
      const targets = text.includes("@") ? mentionMatching.targets(mentionItems()) : [];
      const references = targets.length ? mentionMatching.matches(text, targets) : [];
      const referencedFiles = references.filter(match => match.item.kind !== "chat").map(({ item }) => {
        const { token, ...file } = item;
        return file;
      });
      const attached = [...new Map([...attachments, ...referencedFiles].map(item => [item.path, item])).values()];
      // Only the user's own text selects chat contacts. Legacy quotes may
      // still contribute file references to the composed message.
      const explicit = promptText === text ? references : mentionMatching.matches(promptText, targets);
      const mentioned = explicit.filter(({item}) => item.kind === "chat").map(({ item, token }) => {
        if (!messageEdit || token === "@" + item.chatId || token === "@" + item.path) return item;
        // Keep the spelling used to select this UUID, including a historical alias.
        return { ...item, name: token.slice(1), identifierLabel: token.slice(1) };
      });
      const chatTargets = contactSnapshots([...new Map(mentioned.filter(item => !item.deleted && item.available !== false)
        .map(item => [item.chatId, item])).values()]);
      // The user row holds resolved attachments, kb, quotes and chatTargets. This
      // snapshot retains verbatim text, the explicit chips, and historical tag
      // identities for display (including retired tags, which grant no access).
      const composerMessage = { text: chatInput.value, attachmentPaths: attachments.map(file => file.path) };
      if (messageEdit) messaging.rememberMentions(composerMessage, mentioned, host.chatContactsReady?.() === true, mentionExists);
      return { text, composerMessage,
        ...(quotes.length ? { promptText, quotes: quotes.slice() } : {}),
        attachments: cloneItems(attached), kb: cloneItems(chatKb),
        ...(chatTargets.length ? { chatTargets } : {}) };
    }

    function composeEntry(id = makeId()) {
      const payload = composePromptPayload();
      if (!payload) return null;
      return { id, conversation: current, ...payload, provider, model, effort, permissionMode };
    }

    function acceptBroadcast(payload, sendAt) {
      if (offline) return { ok: false, errorKey: "No Internet connection." };
      if (destroyed || closing || deletingConversation) return { ok: false, errorKey: "Could not send the chat message." };
      if (sendAt !== undefined && !window.YAAMChatSchedule.isFuture(sendAt)) {
        return { ok: false, errorKey: "The send time must be in the future." };
      }
      if (!current) newChat();
      if (!provider) return { ok: false, errorKey: "No connected providers." };
      const entry = window.YAAMChatBroadcast?.entryForDestination?.(
        sendAt ? { ...payload, sendAt } : payload,
        { conversation: current, provider, model, effort, permissionMode },
        makeId(),
      );
      if (!entry) return { ok: false, errorKey: "Could not send the chat message." };
      try {
        if (sendAt) {
          insertScheduled(entry);
          scheduleClock.arm(entry.id, entry.sendAt, fireScheduled);
          renderScheduled({ fill: !chatScheduledList?.classList.contains("hidden") });
          composer.changed();
        } else {
          entry.sentAt = payload.sentAt || new Date().toISOString();
          queueFor().enqueue(entry);
          queueFor().resume();
        }
      } catch (failure) {
        return { ok: false, errorKey: failure.message };
      }
      updateComposer();
      changed();
      return { ok: true };
    }

    function clearComposerDraft() {
      typingHints?.clear();
      chatInput.value = "";
      quotes = [];
      renderQuotes();
      attachments = [];
      renderAttachments();
      resizeInput();
    }

    function insertScheduled(entry, index = scheduled.length) {
      scheduled.splice(Math.max(0, Math.min(index, scheduled.length)), 0, entry);
    }

    function takeScheduled(id) {
      const index = scheduled.findIndex(item => item.id === id);
      if (index < 0) return null;
      const [entry] = scheduled.splice(index, 1);
      scheduleClock.disarm(id);
      return { entry, index };
    }

    function armScheduled() {
      if (offline || archivedSubagent() || rewindPending) return;
      const ordered = [...scheduled].sort((a, b) => new Date(a.sendAt).getTime() - new Date(b.sendAt).getTime());
      for (const item of ordered) if (canDispatch(item)) scheduleClock.arm(item.id, item.sendAt, fireScheduled);
    }

    function fireScheduled(id) {
      if (archivedSubagent() || destroyed || restoringComposer || closing || deletingConversation) return;
      if (!canDispatch(scheduled.find(entry => entry.id === id))) return;
      const taken = takeScheduled(id);
      if (!taken) return;
      // Keep the deadline recoverable until the dispatched turn is on disk.
      // An overdue entry runs independently of the manual queue's pause and edit state.
      const owner = taken.entry.conversation || current;
      scheduledDispatches.set(id, taken.entry);
      const entry = { ...queuedSnapshot(taken.entry), sentAt: new Date().toISOString(), conversation: owner };
      if (!queueFor(owner).startScheduled(entry)) {
        scheduledDispatches.delete(id);
        insertScheduled(taken.entry, taken.index);
        scheduleClock.arm(id, Date.now() + 1000, fireScheduled);
        return;
      }
      renderScheduled({ fill: !chatScheduledList?.classList.contains("hidden") });
      composer.changed();
      void composer.flush().catch(() => {});
    }

    function renderScheduled({ fill = false } = {}) {
      refreshStateSummary();
      const count = scheduled.length;
      chatInput.closest(".chat-input-wrap")?.classList.toggle("has-scheduled", count > 0);
      chatScheduledBadge?.classList.toggle("hidden", count === 0);
      if (chatScheduledCount) chatScheduledCount.textContent = String(count);
      if (chatScheduledBadge) {
        chatScheduledBadge.setAttribute("aria-label", `${t("Scheduled messages")} · ${count}`);
        chatScheduledBadge.title = `${t("Scheduled messages")} · ${count}`;
      }
      if (!count) closeScheduledList();
      if (!fill || !chatScheduledList || chatScheduledList.classList.contains("hidden")) return;
      const heading = document.createElement("div");
      heading.className = "chat-scheduled-list-header";
      const title = document.createElement("span");
      title.textContent = t("Scheduled messages");
      const close = document.createElement("button");
      close.type = "button";
      close.className = "chat-provider-close";
      labelButton(close, t("Close"));
      const closeIcon = document.createElement("span");
      closeIcon.className = "home-icon-close";
      closeIcon.setAttribute("aria-hidden", "true");
      close.append(closeIcon);
      close.addEventListener("click", () => closeScheduledList({ focus: true }));
      heading.append(title, close);
      chatScheduledList.replaceChildren(heading);
      for (const item of scheduled) {
        const row = document.createElement("div");
        row.className = "chat-scheduled-item";
        const body = document.createElement("div");
        body.className = "chat-scheduled-item-text";
        const caption = item.text || (item.quotes?.length ? t("Quoted text") : (item.attachments || []).map(file => file.name || file.path).join(", "));
        window.YAAMChatMentions.render(body, caption, [...(item.attachments || []), ...mentionTargets(item.chatTargets)]);
        highlightChatMentions(body);
        body.title = caption;
        const controls = document.createElement("div");
        controls.className = "chat-scheduled-item-row";
        const when = document.createElement("input");
        when.type = "datetime-local";
        when.step = "60";
        when.className = "chat-schedule-when";
        when.setAttribute("aria-label", t("Date and time"));
        when.min = window.YAAMChatSchedule.minLocalValue();
        when.value = window.YAAMChatSchedule.toLocalValue(item.sendAt);
        when.addEventListener("focus", () => {
          when.min = window.YAAMChatSchedule.minLocalValue();
        });
        when.addEventListener("change", () => {
          const date = window.YAAMChatSchedule.fromLocalValue(when.value);
          if (!date) { when.value = window.YAAMChatSchedule.toLocalValue(item.sendAt); return; }
          if (!window.YAAMChatSchedule.isFuture(date)) {
            when.value = window.YAAMChatSchedule.toLocalValue(item.sendAt);
            showChatError("The send time must be in the future.");
            return;
          }
          item.sendAt = date.toISOString();
          scheduleClock.arm(item.id, item.sendAt, fireScheduled);
          composer.changed();
        });
        const actions = document.createElement("div");
        actions.className = "chat-scheduled-item-actions";
        const edit = queueButton(t("Edit"), "edit", () => editScheduled(item.id));
        edit.disabled = closing || deletingConversation || Boolean(pastedImages.size);
        actions.append(edit, queueButton(t("Delete"), "delete", () => {
          if (closing) return;
          takeScheduled(item.id);
          renderScheduled({ fill: true });
          composer.changed();
        }));
        controls.append(when, actions);
        row.append(body, controls);
        chatScheduledList.append(row);
      }
      positionScheduledList();
    }

    function editScheduled(id) {
      if (closing || deletingConversation || rewindPending || pastedImages.size) return;
      if (messageEdit) cancelMessageEdit();
      if (edits.has(current)) cancelEdit();
      if (scheduledEdits.has(current)) cancelScheduledEdit();
      const taken = takeScheduled(id);
      if (!taken) return;
      scheduledEdits.set(current, { ...taken, draft: readDraft() });
      restoreDraft(taken.entry);
      closeScheduledList();
      focusInput();
    }

    function cancelScheduledEdit() {
      if (closing || deletingConversation || pastedImages.size) return;
      const edit = scheduledEdits.get(current);
      if (!edit) return;
      scheduledEdits.delete(current);
      insertScheduled(edit.entry, edit.index);
      scheduleClock.arm(edit.entry.id, edit.entry.sendAt, fireScheduled);
      restoreDraft(edit.draft);
      focusInput();
    }

    function finishBroadcastComposer() {
      promptHistories.delete(current);
      mentionEditor.close();
      slashEditor?.close?.();
      closeScheduleMenu();
      closeScheduledList();
      clearComposerDraft();
      updateComposer();
      focusInput();
    }

    // The history leaves selection mode as soon as the broadcast starts, while
    // the destinations load. Chats that refuse it are selected again and the
    // draft stays to retry them. Once all accept it, the draft is cleared and a
    // chat that existed only to hold it leaves the history.
    async function sendBroadcast(targets, sendAt, sentAt) {
      if (broadcastSending) return;
      const payload = composePromptPayload();
      if (!payload) return;
      if (sentAt) payload.sentAt = sentAt;
      broadcastSending = targets.slice();
      updateComposer();
      let result;
      try { result = await host.broadcastPrompt?.(payload, sendAt ? { sendAt } : {}); }
      catch (failure) { result = { ok: false, failures: [{ errorKey: failure?.message }] }; }
      finally {
        broadcastSending = null;
        if (!destroyed) updateComposer();
      }
      if (destroyed) return;
      if (!result?.ok) {
        showChatError(result?.failures?.[0]?.errorKey || "Could not send the chat message.");
        return;
      }
      if (result.failures?.length) {
        showChatError("Could not send to some chats.");
        return;
      }
      // Keep the accepted draft on disk through the deletion handshake. A
      // retained source chat still needs to persist its cleared composer.
      finishingBroadcast = true;
      try {
        finishBroadcastComposer();
        await host.discardSentDraft?.(targets);
      } finally {
        finishingBroadcast = false;
        if (!destroyed) composer.changed();
      }
    }

    async function scheduleCurrent() {
      if (!canSchedule()) return;
      if (dictation?.busy) await dictation.stopRecording();
      if (!canSchedule()) return;
      const when = window.YAAMChatSchedule.fromLocalValue(chatScheduleWhen?.value);
      if (!when) { showChatError("Choose a send time."); return; }
      if (!window.YAAMChatSchedule.isFuture(when)) { showChatError("The send time must be in the future."); return; }
      if (viewingSubagent) closeSubagentView();
      const targets = broadcastTargets();
      if (targets.length) {
        await sendBroadcast(targets, when.toISOString());
        return;
      }
      if (!provider) { showChatError("No connected providers."); return; }
      if (!current) newChat();
      const scheduledEdit = scheduledEdits.get(current);
      const entry = composeEntry(scheduledEdit?.entry.id);
      if (!entry) return;
      entry.sendAt = when.toISOString();
      promptHistories.delete(current);
      mentionEditor.close();
      slashEditor?.close?.();
      closeScheduleMenu();
      if (scheduledEdit) scheduledEdits.delete(current);
      insertScheduled(entry, scheduledEdit ? scheduledEdit.index : scheduled.length);
      scheduleClock.arm(entry.id, entry.sendAt, fireScheduled);
      if (scheduledEdit) restoreDraft(scheduledEdit.draft);
      else clearComposerDraft();
      renderScheduled({ fill: !chatScheduledList?.classList.contains("hidden") });
      updateComposer();
      focusInput();
    }

    async function stopBeforeRewind(owner, queue) {
      if (queue.state().active) {
        await queue.stop();
        if (queue.state().active) await new Promise(resolve => idleWaiters.add(resolve));
      }
      if (owner.subagentOrigin) {
        if (owner.subagentOrigin.status === "running") {
          const result = await window.YAAM.controlSubagent({ conversationId: owner.subagentOrigin.chatId,
            agentId: owner.subagentOrigin.id, action: "stop" });
          if (!result?.ok) throw new Error(result?.detail || t(result?.errorKey || "Could not control the subagent."));
          owner.subagentOrigin.status = "waiting";
        }
      } else {
        const result = await window.YAAM.closeChatSession(owner.id);
        if (!result?.ok) throw new Error(result?.detail || t(result?.errorKey || "Execution failed."));
      }
    }

    async function commitMessageEdit(edit, entry) {
      const owner = entry.conversation, queue = queueFor(owner);
      if (offline) throw new Error(t("No Internet connection."));
      if (closing || destroyed || deletingConversation || archivedSubagent() || owner.messages[edit.index] !== edit.message
          || (owner.messageDeletionVersion || "") !== edit.previousVersion) throw new Error(t("The conversation has changed."));
      const user = userMessage(entry);
      const messages = [...owner.messages.slice(0, edit.index), user];
      const version = makeId();
      const snapshot = structuredClone({ ...owner, provider: entry.provider, model: entry.model, effort: entry.effort,
        permissionMode: entry.permissionMode, messages, updatedAt: entry.sentAt,
        messageEdit: { version, previousVersion: edit.previousVersion, rewind: { index: edit.index, original: edit.original } } });
      const receipt = await window.YAAM.saveChat(snapshot);
      if ((!receipt?.ok && !receipt?.saved) || receipt?.deleted || receipt?.archived) {
        throw new Error(receipt?.detail || t(receipt?.errorKey || "Could not modify the message."));
      }
      let state = receipt.rewindState;
      if (!state) {
        // A native release can report a failure after the disk commit.
        // Reconcile that record before allowing another edit or autosave.
        const loaded = await window.YAAM.loadChat(owner.id);
        if (!loaded?.ok || loaded.chat?.messageDeletionVersion !== version) {
          throw new Error(receipt.detail || t(receipt.errorKey || "Could not modify the message."));
        }
        state = Object.fromEntries([...new Set([...Object.keys(owner), ...Object.keys(loaded.chat)])]
          .filter(key => key !== "messages").map(key => [key, loaded.chat[key] ?? null]));
        owner.messages = loaded.chat.messages;
      } else {
        owner.messages = messages;
      }
      for (const [key, value] of Object.entries(state)) {
        if (value === null) delete owner[key];
        else owner[key] = value;
      }
      owner.updatedAt = entry.sentAt;
      if (!edit.explicitPermission && Object.hasOwn(state, "permissionMode")) {
        entry.permissionMode = permissions.normalize(entry.provider, state.permissionMode || "ask");
      }
      owner.permissionMode = entry.permissionMode;
      if (owner.correspondence) owner.correspondence = messaging.visibleTransfers(owner, owner.correspondence);
      if (owner.deletedSubagents?.length) window.YAAMChatSubagents.purge(owner, owner.deletedSubagents);
      entry.rewoundUser = owner.messages.at(-1);
      historyVersions.set(owner, (historyVersions.get(owner) || 0) + 1);
      recentRuns.clear();
      sessionRuns.delete(owner);
      contextNotices.delete(owner);
      compactionFeedback.delete(owner);
      rememberPersistedSubagents(owner);
      messageEdit = null;
      host.reconcileRewind?.();
      if (Object.hasOwn(state, "composerState")) {
        queue.removeConversation(owner);
        edits.delete(owner);
        selectChat(owner, { rewind: true });
      } else {
        // Retire deliveries that existed only on the discarded branch.
        const mail = new Set((owner.correspondence || []).map(item => item.id));
        for (const pending of queue.state().pending) if (pending.transfer && !mail.has(pending.transfer.id)) queue.remove(pending.id);
        restoreDraft({ ...edit.draft, ...(Object.hasOwn(state, "kb") ? { kb: owner.kb } : {}),
          provider: entry.provider, model: entry.model, effort: entry.effort, permissionMode: entry.permissionMode });
        renderTasks();
        renderSubagents();
        renderThread({ resetDisclosures: true });
      }
      document.dispatchEvent(new CustomEvent("yaam-chat-quote-source-deleted", { detail: { chatId: owner.id } }));
      typingHints?.contextChanged();
      changed();
      if (!receipt.ok) throw new Error(receipt.detail || t(receipt.errorKey || "Could not modify the message."));
      if (owner.messages.length !== edit.index + 1 || entry.rewoundUser?.queueEntryId !== entry.id) {
        throw new Error(t("The conversation has changed."));
      }
    }

    async function sendMessageEdit(submittedAt) {
      const edit = messageEdit, owner = current, queue = queueFor();
      if (!edit || rewindPending || !selectionReady()) return;
      const entry = composeEntry();
      if (!entry) return;
      entry.sentAt = submittedAt;
      const draftWrite = composer.flush();
      visibilityVersion += 1;
      rewindPending = true;
      scheduleClock.clear();
      dismiss();
      updateComposer();
      try {
        await draftWrite;
        await stopBeforeRewind(owner, queue);
        for (const message of owner.messages.slice(edit.index)) {
          const result = await window.YAAMChatCodeExecution?.forgetMessage(message);
          if (result?.ok === false) throw new Error(result.detail || t("Could not stop the code."));
        }
        // Share the transcript save queue: a pending autosave finishes before
        // this snapshot, and subsequent saves see the committed generation.
        const commit = Promise.resolve(saves.get(owner)).catch(() => {}).then(() => commitMessageEdit(edit, entry));
        saves.set(owner, commit.catch(() => {}));
        await commit;
        if (closing || destroyed || deletingConversation || deleted.has(owner)) return;
        reading.followBottom();
        if (queue.state().paused) queue.hold();
        queue.enqueue(entry, 0);
        // The network may have changed during the transcript commit. Keep
        // the committed message in the queue until it can be dispatched.
        if (!canDispatch(entry)) return;
        if (!await queue.force(entry.id)) {
          queue.remove(entry.id);
          throw new Error(t("Could not send the chat message."));
        }
      } catch (error) {
        showChatError("Could not modify the message.", error.message, owner);
      } finally {
        rewindPending = false;
        if (!destroyed) {
          if (!closing) { armScheduled(); queue.schedule(); }
          updateComposer();
          renderQueue();
          if (!messageEdit) await refreshHistory();
          if (root.isConnected && !closing) focusInput();
        }
      }
    }

    async function send() {
      if (offline || archivedSubagent() || closing || deletingConversation || pastedImages.size || broadcastSending || rewindPending) return;
      const editAtSubmit = messageEdit;
      const submittedAt = new Date().toISOString();
      if (dictation?.busy) await dictation.stopRecording();
      if (offline || editAtSubmit !== messageEdit || rewindPending || closing || destroyed) return;
      if (messageEdit) {
        rewindWork = sendMessageEdit(submittedAt);
        try { await rewindWork; } finally { rewindWork = null; }
        return;
      }
      if (viewingSubagent) closeSubagentView();
      const targets = broadcastTargets();
      if (targets.length) {
        await sendBroadcast(targets, undefined, submittedAt);
        return;
      }
      if (!provider) { showChatError("No connected providers."); return; }
      if (!selectionReady()) return;
      if (!current) newChat();
      const local = window.YAAMChatSlash?.localCommand(chatInput.value, provider);
      const liveUsage = local?.name === "usage" && provider === "claude" && sessionRuns.has(current);
      if (local && !liveUsage && !edits.has(current) && !scheduledEdits.has(current)) {
        const summarizeHistory = ["compact", "compress", "compress-fast", "summarize"].includes(local.name);
        if (summarizeHistory && chatYAAMCompact?.disabled) {
          showChatError(sessionRuns.has(current) ? "Wait for the CLI session to close before compacting." : queueState().active || backgroundRuns().length
            ? "Wait for the current response before compacting." : "No messages to compact.");
          return;
        }
        if (local.name === "model" && local.argument && !catalog.models.some(item => item.id === local.argument)) {
          showChatError(t("Unknown model: {name}.", { name: local.argument }));
          return;
        }
        if (local.name === "effort" && local.argument && !supportedEfforts().includes(local.argument)) {
          showChatError(t("Unknown effort: {name}.", { name: local.argument }));
          return;
        }
        if ((local.name === "plan" && permissionsLocked()) || (settingsLocked() && local.argument && ["model", "effort"].includes(local.name))) {
          if (local.name === "plan") showChatError("Wait for the CLI session to close before changing provider, model, effort or permissions.");
          else openProviderMenu();
          return;
        }
        if (local.name === "copy") {
          const owner = current, draft = chatInput.value;
          const which = Number(local.argument || 1);
          const last = owner.messages.filter(message => message.role === "assistant" && message.status === "complete" &&
            !message.kind && (message.answerText || message.content)).at(-which);
          const answer = last?.answerText || (last && window.YAAMLlmOutput.answerText(last.content));
          const copied = answer && await window.YAAM.copyOutputCode(answer).catch(() => null);
          if (!copied?.ok) { showChatError("Could not copy the text.", "", owner); return; }
          if (current !== owner || chatInput.value !== draft || destroyed) return;
        }
        if (["exit", "quit"].includes(local.name)) {
          const owner = current, draft = chatInput.value;
          const result = await window.YAAM.closeChatSession(owner.id).catch(() => null);
          if (!result?.ok) { showChatError(result?.errorKey || "Execution failed.", result?.detail || "", owner); return; }
          if (current !== owner || chatInput.value !== draft || destroyed) return;
        }
        if (local.name === "add-dir" && local.argument) {
          const owner = current, draft = chatInput.value;
          const [folder] = await window.YAAM.importChatFiles([local.argument], { directoryOnly: true }).catch(() => []);
          if (current !== owner || chatInput.value !== draft || destroyed) return;
          if (folder?.kind !== "folder") { showChatError("Directory not found.", local.argument, owner); return; }
          addAttachments([folder]);
        }
        if (local.name === "model" && local.argument) {
          model = local.argument;
          fillModel();
        } else if (local.name === "effort" && local.argument) {
          effort = local.argument;
          fillEffort();
        }
        typingHints?.clear();
        chatInput.value = local.name === "mention" ? "@" : "";
        resizeInput();
        composer.changed();
        updateComposer();
        if (local.name === "agents") field("chat-subagent-archive")?.click();
        else if (local.name === "permissions") openPermissionMenu();
        else if (local.name === "add-dir" && !local.argument) void chooseAttachments({ directoryOnly: true });
        else if (local.name === "mention") { focusInput(); mentionEditor.update(); }
        else if (local.name === "rename") host.renameCurrent?.(local.argument);
        else if (local.name === "resume") host.browseHistory?.();
        else if (local.name === "usage") document.getElementById("nav-usage")?.click();
        else if (local.name === "plan") {
          (provider === "antigravity" ? chatPermissionExecution : chatPermissionMode).value = "plan";
          changePermissions();
          if (local.argument) {
            chatInput.value = local.argument;
            chatInput.dispatchEvent(new Event("input", { bubbles: true }));
            return sendPreparedMessage(submittedAt);
          }
        }
        else if (["clear", "reset", "new"].includes(local.name)) host.newChat?.();
        else if (summarizeHistory) chatYAAMCompact?.click();
        else if (["model", "effort"].includes(local.name)) openProviderMenu();
        return;
      }
      return sendPreparedMessage(submittedAt);
    }

    async function sendPreparedMessage(submittedAt) {
      if (offline) return;
      const queue = queueFor();
      const edit = edits.get(current);
      const scheduledEdit = scheduledEdits.get(current);
      const entry = composeEntry(edit?.entry.id || scheduledEdit?.entry.id);
      if (!entry) return;
      if (!queue.state().active && !edit) reading.followBottom();
      promptHistories.delete(current);
      mentionEditor.close();
      slashEditor?.close?.();
      closeScheduleMenu();
      closeScheduledList();
      if (edit) {
        if (!saveQueueEdit(entry)) return;
      } else {
        if (scheduledEdit) scheduledEdits.delete(current);
        entry.sentAt = submittedAt;
        queue.enqueue(entry);
        if (scheduledEdit) restoreDraft(scheduledEdit.draft);
        else clearComposerDraft();
      }
      queue.resume();
      updateComposer();
      focusInput();
    }

    chatProviderButton?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (chatProviderMenu.classList.contains("hidden")) openProviderMenu();
      else closeProviderMenu({ focus: true });
    });
    chatProviderClose?.addEventListener("click", () => closeProviderMenu({ focus: true }));
    chatModel?.addEventListener("change", () => {
      if (settingsLocked()) { chatModel.value = model; return; }
      model = chatModel.value;
      chatModel.title = chatModel.selectedOptions[0]?.textContent || model;
      fillEffort();
      updateComposer();
    });
    chatPermissionButton?.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      if (chatPermissionMenu.classList.contains("hidden")) openPermissionMenu();
      else closePermissionMenu({ focus: true });
    });
    chatPermissionClose?.addEventListener("click", () => closePermissionMenu({ focus: true }));
    chatMic?.addEventListener("click", async event => {
      event.preventDefault();
      event.stopPropagation();
      if (closing || destroyed || (dictation?.busy && !dictation?.recording)) return;
      if (dictation?.recording) {
        await dictation.stopRecording();
        focusInput();
        return;
      }
      if (chatMicMenu.classList.contains("hidden")) openMicMenu();
      else closeMicMenu({ focus: true });
    });
    chatMicClose?.addEventListener("click", () => closeMicMenu({ focus: true }));
    chatMicCancel?.addEventListener("click", () => closeMicMenu({ focus: true }));
    chatMicDevice?.addEventListener("change", () => { void startMicPreview(); });
    chatMicConfirm?.addEventListener("click", async () => {
      const deviceId = chatMicDevice?.value || "";
      const selectedLanguage = window.YAAMChatDictation.speechLanguage(chatMicLanguage?.value || language());
      let storage;
      try { storage = window.localStorage; } catch { /* optional preference */ }
      window.YAAMChatDictation.rememberLanguage(storage, selectedLanguage);
      closeMicMenu();
      try {
        await dictation?.startRecording(deviceId, selectedLanguage);
      } catch {
        showChatError("Could not access the microphone.");
      }
    });
    function changePermissions(event) {
      if (permissionsLocked() || !provider || event?.target?.disabled) { renderPermissions(); return; }
      const spec = permissions.catalog(provider);
      permissionMode = permissions.encode(provider, {
        mode: chatPermissionMode.value,
        ...(spec.executions.length ? { execution: chatPermissionExecution.value } : {}),
        ...(spec.sandboxes.length ? { sandbox: chatPermissionSandbox.value } : {}),
        ...(spec.reviewers.length ? { reviewer: chatPermissionReviewer.value } : {}),
      });
      renderPermissions();
      if (messageEdit) messageEdit.explicitPermission = true;
      else if (current) {
        current.permissionMode = permissionMode;
        if (current.messages.length) persist(current).catch(failure => showChatError(failure.message));
      }
      composer.changed();
    }
    for (const control of [chatPermissionMode, chatPermissionExecution, chatPermissionSandbox, chatPermissionReviewer]) control?.addEventListener("change", changePermissions);
    function requestCompaction(kind) {
      const button = kind === "provider_compact" ? chatContextUsage : chatYAAMCompact;
      if (closing || deletingConversation || rewindPending || button.disabled || !current ||
          sessionRuns.has(current) || queueState().active || backgroundRuns().length) return;
      const queue = queueFor();
      contextNotices.delete(current);
      const summary = { id: makeId(), kind, sentAt: new Date().toISOString(), conversation: current,
        text: kind === "provider_compact" ? "/compact" : t("Summarize YAAM history"),
        provider, model, effort, permissionMode: kind === "provider_compact"
          ? sessionRuns.get(current)?.entry.permissionMode ?? permissionMode : permissionMode,
        providerSession: current.providerSession, attachments: [], kb: [] };
      queue.enqueue(summary, 0);
      // An explicit request: it runs now even while the queue is paused, like Send now.
      queueMicrotask(() => {
        if (queue.state().pending.some(entry => entry.id === summary.id)) {
          void queue.force(summary.id).then(started => { if (!started) queue.resume(); });
        }
      });
      updateComposer();
    }
    chatContextUsage?.addEventListener("click", () => requestCompaction("provider_compact"));
    chatYAAMCompact?.addEventListener("click", () => requestCompaction("compact"));
    chatKbAdd?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const version = visibilityVersion;
      const owner = current;
      window.YAAMKbPicker?.open?.(chatKb, (items) => {
        if (destroyed || version !== visibilityVersion || owner !== current || !root.isConnected) return;
        chatKb = items;
        renderChatKbList();
      }, { context: "chat" });
    });
    chatEffort?.addEventListener("input", () => {
      const efforts = supportedEfforts();
      if (settingsLocked()) { chatEffort.value = String(Math.max(0, efforts.indexOf(effort))); return; }
      effort = efforts[Number(chatEffort.value)] || "";
      updateEffortLabel();
      updateComposer();
    });
    function addAttachments(files) {
      if (!files?.length || closing || deletingConversation || destroyed) return;
      if (!current) newChat();
      appendAttachments(files);
      renderAttachments();
      updateComposer();
      focusInput();
    }

    function appendAttachments(files) {
      const seen = new Set(attachments.map(item => item.path));
      for (const item of files) {
        if (!item?.path || !item?.name || seen.has(item.path)) continue;
        seen.add(item.path);
        attachments.push({ name: item.name, path: item.path,
          ...(typeof item.realPath === 'string' && item.realPath !== item.path ? {realPath:item.realPath} : {}),
          ...(item.kind === "folder" ? { kind: "folder" } : {}) });
      }
    }

    function setFileDropActive(on) {
      if (!chatComposerBox) return;
      chatComposerBox.classList.toggle("is-file-drop", Boolean(on));
      chatFileDrop?.setAttribute("aria-hidden", on ? "false" : "true");
    }

    let fileDragDepth = 0;
    function clearFileDrop() {
      fileDragDepth = 0;
      setFileDropActive(false);
    }

    async function chooseAttachments(options) {
      const version = visibilityVersion;
      const owner = current;
      const files = await window.YAAM?.chooseChatFiles?.(options);
      if (!files?.length || destroyed || version !== visibilityVersion || owner !== current || !root.isConnected) return;
      addAttachments(files);
    }
    chatAttach?.addEventListener("click", () => chooseAttachments());
    // The composer box reads as one text field (see app.css): pressing one of
    // its empty parts (the padding, the row of the collapse button, the space
    // between the message and the toolbar) edits the message, with the caret
    // at the end when pressed below the text. Controls and chips keep their
    // own behaviour; a disabled or collapsed composer is not a text field.
    const composerFieldParts = ".chat-composer-box, .chat-composer-collapse-controls, .chat-composer-title, .chat-input-wrap, .chat-input-highlights, .chat-input-mirror, .chat-composer-bar";
    chatComposerBox?.addEventListener("mousedown", event => {
      const target = event.target;
      if (event.button !== 0 || event.defaultPrevented || !(target instanceof Element) || !target.matches(composerFieldParts)) return;
      if (destroyed || chatInput.disabled || chatComposerBox.classList.contains("is-composer-collapsed") || !chatInput.getClientRects().length) return;
      // No native focus change or selection gesture on the box itself.
      event.preventDefault();
      const below = event.clientY >= chatInput.getBoundingClientRect().bottom;
      chatInput.focus({ preventScroll: true });
      if (below) {
        const end = chatInput.value.length;
        chatInput.setSelectionRange(end, end);
        chatInput.scrollTop = chatInput.scrollHeight;
      }
    });
    chatComposerBox?.addEventListener("dragenter", event => {
      if (!window.YAAMChatFileDrop?.isOsFileDrag(event) || closing || deletingConversation || destroyed) return;
      event.preventDefault();
      if (!fileDragDepth) setFileDropActive(true);
      fileDragDepth += 1;
    });
    chatComposerBox?.addEventListener("dragover", event => {
      if (!window.YAAMChatFileDrop?.isOsFileDrag(event) || closing || deletingConversation || destroyed) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    });
    chatComposerBox?.addEventListener("dragleave", event => {
      if (!window.YAAMChatFileDrop?.isOsFileDrag(event)) return;
      fileDragDepth = Math.max(0, fileDragDepth - 1);
      if (!fileDragDepth) setFileDropActive(false);
    });
    chatComposerBox?.addEventListener("drop", async event => {
      if (!window.YAAMChatFileDrop?.isOsFileDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      clearFileDrop();
      if (closing || deletingConversation || destroyed || chatInput.disabled || chatInput.readOnly) return;
      if (!current) newChat();
      const version = visibilityVersion;
      const owner = current;
      const paths = [...(event.dataTransfer?.files || [])]
        .map(file => window.YAAM?.droppedChatFilePath?.(file))
        .filter(item => typeof item === "string" && item);
      if (!paths.length) {
        showChatError("Could not attach the dropped files.");
        return;
      }
      const files = await window.YAAM?.importChatFiles?.(paths);
      if (destroyed || version !== visibilityVersion || owner !== current || !root.isConnected) return;
      if (!files?.length) {
        showChatError("Could not attach the dropped files.");
        return;
      }
      addAttachments(files);
    });
    document.addEventListener("dragend", clearFileDrop);
    async function storePastedImages(images, valid) {
      const stored = [];
      // Decode one screenshot at a time, retaining successes in clipboard order.
      for (const image of images) {
        if (!valid()) break;
        if (!image.size || image.size > maxPastedImageBytes) {
          showChatError(image.size > maxPastedImageBytes ? "The pasted image is too large." : "Could not attach the pasted image.");
          continue;
        }
        try {
          const bytes = new Uint8Array(await image.arrayBuffer());
          if (!valid()) break;
          const result = await window.YAAM?.storeChatPastedImage?.({ bytes, name: image.name, conversationId: current.id });
          if (!valid()) break;
          if (result?.ok && result.file?.path && result.file?.name) stored.push(result.file);
          else showChatError(result?.errorKey || "Could not attach the pasted image.");
        } catch {
          if (valid()) showChatError("Could not attach the pasted image.");
        }
      }
      // Screenshots commonly arrive as "image.png". Name the generated copies
      // together at commit time so each filename tag keeps identifying its file.
      const names = new Set(mentionItems().map(item => item.name));
      return stored.map(file => {
        let name = file.name;
        const stem = name.replace(/\.png$/i, "");
        for (let n = 2; names.has(name); n++) name = `${stem} (${n}).png`;
        names.add(name);
        return { name, path: file.path };
      });
    }

    chatInput.addEventListener("paste", event => {
      // Shortcuts and the context menu both deliver a native ClipboardEvent.
      const clipboard = event.clipboardData;
      const clipboardFiles = [...(clipboard?.files || [])];
      const onDisk = new Map();
      for (const file of clipboardFiles) {
        const path = window.YAAM?.droppedChatFilePath?.(file);
        if (path) onDisk.set(path, file);
      }
      const isImage = file => file.type.startsWith("image/") ||
        ["image", "svg"].includes(window.YAAMChatAttachmentKinds?.kindFromName(file.name));
      const items = [...(clipboard?.items || [])].filter(item => item.kind === "file" && item.type.startsWith("image/"));
      const images = onDisk.size ? [...onDisk.values()].filter(isImage)
        : items.length ? items.map(item => item.getAsFile()).filter(Boolean)
        : clipboardFiles.filter(file => file.type.startsWith("image/"));
      if (!images.length && !onDisk.size) return;
      event.preventDefault();
      if (closing || deletingConversation || destroyed || chatInput.disabled || chatInput.readOnly) return;
      if (!current) newChat();
      const owner = current;
      const valid = () => !destroyed && !deleted.has(owner) && current === owner;
      const finishPaste = images.length ? mentionEditor.capturePaste() : null;
      const pending = images.map(file => ({ file, owner }));
      for (const item of pending) pastedImages.add(item);

      imageImportTail = imageImportTail.then(async () => {
        let mentions = [];
        try {
          if (!valid()) return;
          if (onDisk.size) {
            // Files copied in Finder keep their original paths, like a drop.
            const files = await window.YAAM?.importChatFiles?.([...onDisk.keys()]);
            if (!valid()) return;
            if (!files?.length) { showChatError("Could not attach the dropped files."); return; }
            appendAttachments(files);
            for (const file of files) {
              const source = onDisk.get(file.path);
              if (source && file.kind !== "folder" && isImage(source)) mentions.push(file);
            }
          } else {
            mentions = await storePastedImages(images, valid);
            if (valid()) appendAttachments(mentions);
          }
        } catch {
          if (valid()) showChatError("Could not attach the dropped files.", "", owner);
        } finally {
          for (const item of pending) pastedImages.delete(item);
          finishPaste?.(valid() ? mentions : []);
          if (valid()) { renderAttachments(); renderQueue(); }
        }
      });
      if (pending.length) { renderAttachments(); renderQueue(); }
    });
    chatSend?.addEventListener("click", (event) => {
      event.preventDefault();
      if (messageEdit || broadcastTargets().length) send();
      else if (queueState().active || current?.subagentOrigin?.status === "running" || (backgroundRuns().length &&
          (composerCollapse?.collapsed || !(chatInput.value.trim() || quotes.length || attachments.length)))) stop();
      else send();
    });
    chatScheduleButton?.addEventListener("click", (event) => {
      event.preventDefault();
      if (chatScheduleMenu?.classList.contains("hidden")) openScheduleMenu();
      else closeScheduleMenu({ focus: true });
    });
    chatScheduleClose?.addEventListener("click", () => closeScheduleMenu({ focus: true }));
    chatScheduleCancel?.addEventListener("click", () => closeScheduleMenu({ focus: true }));
    chatScheduleConfirm?.addEventListener("click", () => { void scheduleCurrent(); });
    chatScheduledBadge?.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!scheduled.length) return;
      if (chatScheduledList?.classList.contains("hidden")) openScheduledList();
      else closeScheduledList({ focus: true });
    });
    chatEnqueue?.addEventListener("click", () => send());
    queuePause?.addEventListener("click", () => {
      if (closing) return;
      const queue = queueFor();
      if (!queue) return;
      const { paused, held } = queue.state();
      if (paused || held) queue.release();
      else queue.hold();
    });
    queueEditCancel?.addEventListener("click", () => {
      if (messageEdit) cancelMessageEdit();
      else if (scheduledEdits.has(current)) cancelScheduledEdit();
      else cancelEdit();
    });
    chatInput.addEventListener("keydown", (event) => {
      if (offline) { event.preventDefault(); return; }
      if (event.defaultPrevented || event.isComposing || promptComposing || event.keyCode === 229) return;
      if (event.key === "Escape" && messageEdit) {
        event.preventDefault();
        cancelMessageEdit();
        return;
      }
      if ((event.key === "ArrowUp" || event.key === "ArrowDown") &&
        !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        if (browsePromptHistory(event.key === "ArrowUp" ? -1 : 1)) event.preventDefault();
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        send();
      }
    });
    chatInput.addEventListener("input", () => {
      if (current) promptHistories.delete(current);
      // Native textarea editing stays synchronous. Layout and controls are
      // coalesced once per frame, and typing never revisits the transcript.
      composer.changed();
      if (!composerFrame) composerFrame = requestAnimationFrame(() => {
        composerFrame = 0;
        if (destroyed) return;
        resizeInput({ paint: false });
        updateComposer({ typing: true });
        // The history marks an unsent draft: recount only when one appears or goes.
        const drafting = Boolean(chatInput.value.trim() || quotes.length);
        if (drafting !== (stateSummary.draft === true)) refreshStateSummary();
      });
    });
    chatInput.addEventListener("compositionstart", () => { promptComposing = true; });
    chatInput.addEventListener("compositionend", () => { promptComposing = false; });
    chatThread.addEventListener("scroll", () => {
      scheduleMinimapPosition();
      scheduleThreadWindow();
    }, { passive: true });
    chatJumpLatest?.addEventListener("click", () => {
      reading.followBottom();
      focusInput();
    });
    let inputContainerSize = "";
    let inputResizeFrame = 0;
    const inputResize = new ResizeObserver(entries => {
      const bounds = entries[0]?.contentRect;
      const size = bounds ? `${bounds.width}:${bounds.height}` : "";
      if (size === inputContainerSize) return;
      inputContainerSize = size;
      if (inputResizeFrame) return;
      // A preview can resize the composer in the same layout pass. Defer the
      // textarea write so it does not invalidate another observer's entries.
      inputResizeFrame = requestAnimationFrame(() => {
        inputResizeFrame = 0;
        if (root.isConnected && !destroyed) resizeInput();
      });
    });
    inputResize.observe(chatView);

    function onPointerDown(event) {
      if (!chatProviderMenu?.classList.contains("hidden") && !chatProviderMenu?.contains(event.target) && !chatProviderButton?.contains(event.target)) closeProviderMenu();
      if (!chatPermissionMenu?.classList.contains("hidden") && !chatPermissionMenu?.contains(event.target) && !chatPermissionButton?.contains(event.target)) closePermissionMenu();
      if (!chatMicMenu?.classList.contains("hidden") && !chatMicMenu?.contains(event.target) && !chatMic?.contains(event.target)) closeMicMenu();
      if (!chatScheduleMenu?.classList.contains("hidden") && !chatScheduleMenu?.contains(event.target) && !chatScheduleButton?.contains(event.target)
        && document.activeElement !== chatScheduleWhen && !chatScheduleMenu.contains(document.activeElement)) closeScheduleMenu();
      if (!chatScheduledList?.classList.contains("hidden") && !chatScheduledList?.contains(event.target) && !chatScheduledBadge?.contains(event.target)
        && !chatScheduledList.contains(document.activeElement)) closeScheduledList();
    }

    function onKeyDown(event) {
      if (event.defaultPrevented) return;
      if (root.contains(event.target) && event.key === "Escape" && !chatScheduleMenu?.classList.contains("hidden")) {
        event.preventDefault();
        event.stopPropagation();
        closeScheduleMenu({ focus: true });
        return;
      }
      if (root.contains(event.target) && event.key === "Escape" && !chatScheduledList?.classList.contains("hidden")) {
        event.preventDefault();
        event.stopPropagation();
        closeScheduledList({ focus: true });
        return;
      }
      if (root.contains(event.target) && event.key === "Escape" && !chatMicMenu?.classList.contains("hidden")) {
        event.preventDefault();
        event.stopPropagation();
        closeMicMenu({ focus: true });
        return;
      }
      if (root.contains(event.target) && event.key === "Escape" && !chatPermissionMenu?.classList.contains("hidden")) {
        event.preventDefault();
        event.stopPropagation();
        closePermissionMenu({ focus: true });
        return;
      }
      if (root.contains(event.target) && event.key === "Escape" && !chatProviderMenu?.classList.contains("hidden")) {
        event.preventDefault();
        event.stopPropagation();
        closeProviderMenu({ focus: true });
        return;
      }
      if (isActive()) search?.onKeyDown(event);
    }

    function dismiss() {
      subagentArchive?.close();
      closeProviderMenu();
      closePermissionMenu();
      closeMicMenu();
      closeScheduleMenu();
      closeScheduledList();
      mentionEditor.close();
      slashEditor?.close?.();
      clearFileDrop();
    }

    function hide() {
      terminals?.hide();
      finishMessageDrag();
      finishSendPress();
      hintsVisible = false;
      typingHints?.hide();
      void dictation?.stopRecording?.({ transcribe: Boolean(dictation?.recording) });
      void reading.hide();
      const flushed = composer.flush().catch(() => {});
      visibilityVersion += 1;
      search?.close({ focus: false });
      if (current) drafts.set(current, readDraft());
      dismiss();
      promptComposing = false;
      disconnectHydrateObserver();
      if (threadWindowFrame) cancelAnimationFrame(threadWindowFrame);
      threadWindowFrame = 0;
      clearTimeout(dehydrateTimer);
      minimapResize.disconnect();
      if (minimapFrame) cancelAnimationFrame(minimapFrame);
      minimapFrame = 0;
      clearTimeout(minimapHighlightTimer);
      minimapHighlight?.classList.remove("is-minimap-target");
      minimapHighlight = null;
      return flushed;
    }

    function destroy({ retired = false } = {}) {
      recentRuns.clear();
      if (destroyed) return;
      if (retired && current) {
        deleted.add(current);
        queueFor(current).removeConversation(current);
        for (const run of runs.values()) run.finishNative?.({ ok: false, cancelled: true });
      }
      if (current?.id && typeof window.YAAM.closeChatSession === "function") {
        void window.YAAM.closeChatSession(current.id).catch(() => {});
      }
      hide();
      destroyed = true;
      terminals?.destroy();
      dropEmptyState();
      root.removeEventListener("click", openChatMention);
      root.removeEventListener("keydown", openChatMention);
      document.removeEventListener("yaam-chat-quote-source-deleted", quoteSourceDeleted);
      externalQuotePreviews.clear();
      stopConnectorWatch();
      stopInternetWatch();
      typingHints?.destroy();
      subagentArchive?.destroy();
      composerCollapse?.destroy();
      if (composerFrame) cancelAnimationFrame(composerFrame);
      composerFrame = 0;
      clearTimeout(checkpointTimer);
      checkpointTimer = 0;
      scheduleClock.clear();
      catalogToken += 1;
      inputResize.disconnect();
      if (inputResizeFrame) cancelAnimationFrame(inputResizeFrame);
      mentionEditor.destroy?.();
      slashEditor?.destroy?.();
      document.removeEventListener("dragend", clearFileDrop);
      dictation?.destroy?.();
      search?.destroy();
      void reading.destroy();
      void composer.destroy().catch(() => {});
      for (const resolve of idleWaiters) resolve();
      idleWaiters.clear();
      if (liveFrame) cancelAnimationFrame(liveFrame);
      liveFrame = 0;
      clearTimeout(liveChangedTimer);
      liveChangedTimer = 0;
      liveObserver?.disconnect();
      liveObserved.clear();
    }

    api = {
      root,
      id: paneId,
      openSearch(options) {
        dismiss();
        if (selectedVersions.size) { selectedVersions.clear(); renderThread(); }
        search?.open(options);
      },
      refreshSearch() { search?.refresh(); },
      refreshLanguage() {
        if (destroyed) return;
        markdownHtmlCache = new WeakMap();
        updateModelButton();
        renderPermissions();
        renderContextUsage();
        if (chatSubagents?.childElementCount) renderSubagents();
        if (current) renderThread();
      },
      refreshPermissions() { if (!destroyed) renderPermissions(); },
      refreshTypingHints,
      refreshContacts() {
        mentionEditor.update();
        typingHints?.refreshContext();
        // Catalogs may arrive after bubbles/quotes, or change while a pane is
        // parked. Repaint tags in place without re-parsing or resetting media.
        highlightChatMentions(chatThread);
        if (chatQuotes) highlightChatMentions(chatQuotes);
        if (queueList) highlightChatMentions(queueList);
        if (chatScheduledList) highlightChatMentions(chatScheduledList);
        // A history refresh can change names/colors without changing a single
        // message. Update the contact controls, not every parsed result.
        const contacts = new Map((host.chatContacts?.() || []).map(item => [item.id, item]));
        for (const tag of chatThread.querySelectorAll(".chat-correspondence-contact")) {
          const contact = contacts.get(tag.dataset.chatContactId);
          tag.textContent = "@" + (contact?.identifierLabel || tag.dataset.chatContactName);
          tag.title = contact?.title || tag.textContent;
          tag.style.color = window.YAAMChatIdentifierColors.normalizeIdentifierColor(contact?.identifierColor || tag.dataset.chatContactColor) || "";
          tag.disabled = !contact;
        }
      },
      receiveCorrespondence,
      get chat() { return current; },
      save: () => persist(current),
      applySubagentDeletion(result) {
        if (!current || !result?.deletedIds?.length) return;
        window.YAAMChatSubagents.purge(current, result.deletedIds);
        for (const run of [...runs.values(), ...recentRuns.values()]) if (run.entry.conversation === current) {
          window.YAAMChatSubagents.purge({ messages: [run.assistant] }, result.deletedIds);
        }
        current.deletedSubagentContinuations = [...new Set([...(current.deletedSubagentContinuations || []), ...(result.continuationIds || [])])];
        current.subagentDeletionVersion = result.deletionVersion;
        delete current.compaction; delete current.providerSession;
        current.contextInvalidated = true;
        historyVersions.set(current, (historyVersions.get(current) || 0) + 1);
        typingHints?.contextChanged?.();
        if (viewingSubagent && window.YAAMChatSubagents.deleted(viewingSubagent, result.deletedIds)) closeSubagentView();
        renderSubagents(); renderThread(); changed();
      },
      get canDeleteArchivedContinuation() {
        const queue = queueState();
        return !destroyed && !closing && !deletingConversation && !queue.active && !queue.pending.length && !queue.delivering &&
          ![...recentRuns.values()].some(run => run.background) &&
          !scheduled.length && !dictation?.busy && !window.YAAMChatCodeExecution?.isRunningFor?.(current);
      },
      freezeArchivedContinuation(frozen) {
        deletingConversation = frozen;
        if (frozen) typingHints?.hide();
        updateComposer();
      },
      receiveNativeTasks,
      isSubagentPersisted(item) {
        return (persistedSubagentOrigins.get(current) || []).some(origin => window.YAAMChatSubagents.same(origin, item));
      },
      // The current record of a subagent, including live updates of a running turn.
      latestSubagent(item) {
        return subagentView().archive.find(candidate => window.YAAMChatSubagents.same(candidate, item)) || null;
      },
      revealHistorySearchSource(item) {
        if (!current?.subagentOrigin || !window.YAAMChatSubagents.same(current.subagentOrigin, item) || queueState().active) return;
        // The disk source was verified against this child by the main process.
        // Restore its original result even when later user turns exist; the
        // ordinary refreshSeed intentionally preserves that result in this case.
        const message = current.messages.find(message => message.subagentSeed === "result");
        if (!message || typeof item.output !== "string" || !item.output || message.content === item.output) return;
        timeline.replace(message, item.output, parseTranscript);
        if (typeof item.answerText === "string") message.answerText = item.answerText;
        renderThread();
      },
      async linkSubagentConversation(item, id) {
        if (!/^subchat-[a-f0-9]{40}$/.test(id)) return;
        await persist(current, () => {
          const matches = current.messages.flatMap(message => message.subagents || [])
            .filter(candidate => window.YAAMChatSubagents.same(candidate, item));
          const target = matches.at(-1);
          if (!target || target.continuationId === id) return null;
          const previous = target.continuationId;
          target.continuationId = id;
          return () => { if (previous) target.continuationId = previous; else delete target.continuationId; };
        });
      },
      refreshSubagentOrigin(parent, item, { openingArchive = false } = {}) {
        if (!current?.subagentOrigin || (archivedSubagent() && !openingArchive) || !window.YAAMChatSubagents.same(current.subagentOrigin, item)) return;
        const origin = window.YAAMSubagentConversation.origin(parent, item, window.YAAMLlmOutput.answerText);
        // The first recorded identity defines the on-disk continuation ID.
        // A later native UUID enriches its aliases instead of moving the file.
        if (origin.id !== current.subagentOrigin.id) {
          origin.aliases = [...new Set([origin.id, ...(origin.aliases || []), ...(current.subagentOrigin.aliases || [])])]
            .filter(id => id !== current.subagentOrigin.id);
          origin.id = current.subagentOrigin.id;
        }
        const seeded = window.YAAMSubagentConversation.seed(parent, item, current.id, window.YAAMLlmOutput.answerText);
        const inputsChanged = window.YAAMSubagentConversation.syncNativeInputs(current, item);
        const nativeRun = [...runs.values()].find(run => run.entry.conversation === current && run.finishNative);
        if (nativeRun && (item.type !== "managed" || nativeRun.entry.id === item.activeMessageId)) {
          timeline.replace(nativeRun.assistant, item.output || item.answerText || "", parseTranscript);
          timeline.settle(nativeRun.assistant, parseTranscript, { final: item.status !== "running" });
          if (item.context) nativeRun.assistant.context = structuredClone(item.context);
          if (item.status !== "running") {
            nativeRun.finishNative({ ok: item.status !== "failed", stdout: nativeRun.assistant.content,
              completedAt: item.completedAt, generation: item.selection,
              ...(item.status === "failed" ? { detail: item.failureReason || "" } : {}) });
            nativeRun.finishNative = null;
          }
        }
        const messagesChanged = nativeRun ? true : window.YAAMSubagentConversation.refreshSeed(current, seeded) || inputsChanged;
        // Keep the heading's label equal to the parent's chip, e.g. a duplicate suffix.
        const display = { number: item.number, duplicateNumber: item.duplicateNumber,
          pendingMessages: item.pendingMessages, queuePaused: item.queuePaused };
        const displayChanged = JSON.stringify(display) !== JSON.stringify(subagentDisplay.get(current) || {});
        subagentDisplay.set(current, display);
        if (displayChanged) renderQueue();
        if (JSON.stringify(origin) === JSON.stringify(current.subagentOrigin) && !messagesChanged) {
          if (displayChanged) renderThread();
          return;
        }
        current.subagentOrigin = origin;
        if (item.hidden || item.archived) current.subagentArchived = true;
        if (origin.status !== "running" && !archivedSubagent()) queues.get(current)?.schedule();
        if (messagesChanged) {
          current.contextInvalidated = true;
          delete current.providerSession;
          historyVersions.set(current, (historyVersions.get(current) || 0) + 1);
          typingHints?.contextChanged?.();
        }
        renderThread();
        if (!archivedSubagent()) void persist(current).catch(error => showChatError("Could not save the chat.", error.message));
        updateComposer();
      },
      receiveParentInput(message) {
        if (!current?.subagentOrigin || archivedSubagent() || message?.sender !== "parent") return;
        // Managed controls acknowledge enqueuing; their active snapshot reports delivery.
        if (current.subagentOrigin.type === "managed") return;
        if (message.messageId && current.messages.some(item => item.id === message.messageId)) return;
        window.YAAMSubagentConversation.appendParentInput(current, message, message.messageId || makeId());
        current.subagentOrigin.status = "running";
        current.subagentOrigin.resolution = null;
        recordMessageActivity(current);
        renderThread();
        updateComposer();
        void persist(current).catch(error => showChatError("Could not save the chat.", error.message));
      },
      checkpointSearchChildren() {
        if (this.liveSearchMessage?.subagents?.length) scheduleCheckpoint(current);
      },
      get liveSearchMessage() { return runs.get(queueState().active?.requestId)?.assistant; },
      get isRunning() { return !destroyed && Boolean(queueState().active); },
      get canUnload() {
        const queue = queueState();
        pruneRecentRuns();
        return !destroyed && !closing && !deletingConversation && !messageEdit && !rewindPending && !broadcastSending && !queue.active && !queue.pending.length &&
          !queue.delivering && !recentRuns.size &&
          !scheduled.length && !pastedImages.size && !dictation?.busy &&
          !window.YAAMChatCodeExecution?.isRunningFor?.(current);
      },
      get isError() { return !destroyed && lastAssistantHasError(current); },
      get selection() { return { provider, model, effort, permissionMode }; },
      get stateSummary() { return destroyed ? {} : stateSummary; },
      get isDiscardableDraft() { return !destroyed && !closing && canDiscardDraft(); },
      settleComposerState: () => composer.settle(),
      refreshBroadcast() { if (!destroyed) updateComposer(); },
      enqueueBroadcast(payload) { return acceptBroadcast(payload); },
      scheduleBroadcast(payload, sendAt) { return acceptBroadcast(payload, sendAt); },
      // The study window's laser trace: the picture of the page with the red
      // trace is already an attachment of this chat; ask the model to explain it.
      acceptStudyExplain(payload) {
        const attachment = payload && typeof payload === "object" ? payload.attachment : null;
        if (destroyed || !attachment || typeof attachment.path !== "string" || !attachment.path) return { ok: false, errorKey: "Could not send the chat message." };
        const page = Number.isSafeInteger(payload.page) && payload.page > 0 ? payload.page : 1;
        const pages = Number.isSafeInteger(payload.pages) && payload.pages >= page ? payload.pages : page;
        const name = typeof payload.name === "string" && payload.name.trim() ? payload.name.trim().slice(0, 200) : t("Document");
        const kb = cloneItems(chatKb);
        const studyMcp = "YAAM_help_studying_docs";
        if (!kb.some(item => item?.kind === "mcp" && (item.server === studyMcp || item.name === studyMcp))) kb.push({ kind: "mcp", name: studyMcp, server: studyMcp });
        const text = t("Explain the part of the document I traced in red on the attached picture (page {page} of {pages} of “{name}”).", { page, pages, name });
        const file = { name: typeof attachment.name === "string" && attachment.name ? attachment.name : "trace.png", path: attachment.path };
        return acceptBroadcast({ text, attachments: [file], kb });
      },
      get catalogSnapshot() { return !destroyed && catalogReady && !catalogLoading ? { provider, catalog } : null; },
      load(chat, { persisted = false } = {}) {
        if (destroyed || !chat || chat.id !== paneId || (current && current !== chat)) return false;
        hasSavedChat = persisted;
        if (persisted) rememberPersistedSubagents(chat);
        selectChat(chat);
        return true;
      },
      newChat,
      hide,
      destroy,
      flushReadingPosition: () => reading.flush(),
      freezePending() {
        if (scheduledEdits.has(current)) cancelScheduledEdit();
        closing = true;
        scheduleClock.clear();
        typingHints?.hide();
        closePermissionMenu();
        closeMicMenu();
        closeScheduleMenu();
        closeScheduledList();
        void dictation?.stopRecording?.({ transcribe: Boolean(dictation?.recording) });
        chatInput.readOnly = true;
        queues.get(current)?.pause();
        updateComposer();
      },
      cancelPendingClose() {
        closing = false;
        chatInput.readOnly = false;
        armScheduled();
        renderQueue();
        updateComposer();
        refreshTypingHints();
      },
      async flushPendingState({ waitForTurn = false } = {}) {
        if (rewindWork) await rewindWork;
        // The close handshake must keep screenshots already being imported,
        // including ones pasted into a draft with no sent messages yet.
        await imageImportTail;
        // The first close flush freezes and snapshots before main stops the CLI.
        // Its final flush waits for the renderer to finish storing that turn.
        if (waitForTurn && closing && queueState().active) {
          await new Promise(resolve => idleWaiters.add(resolve));
        }
        await Promise.resolve(saves.get(current)).catch(() => persist(current));
        if (closing && queueState().active && queueState().active.entry.kind !== "compact") {
          await persist(current);
        }
        await composer.flush();
        await reading.flush();
      },
      dismiss,
      onChunk,
      onPointerDown,
      onKeyDown,
      deleteConversation,
      // The notification of a request opened this chat: show the requests
      // awaiting a response, at the end of the thread.
      revealRequests() {
        if (destroyed || !interactionList.isConnected) return false;
        reading.followBottom();
        return true;
      },
      rename(title, metadata = {}) {
        if (!current || destroyed) return;
        current.title = title;
        if (typeof metadata.titleEdited === "boolean") {
          if (metadata.titleEdited) current.titleEdited = true;
          else delete current.titleEdited;
        } else current.titleEdited = true;
        if (metadata.identifier) current.identifier = metadata.identifier;
        if (metadata.identifierColor) current.identifierColor = metadata.identifierColor;
        changed();
      },
      setAvatarEmoji(avatarEmoji) {
        if (!current || destroyed) return;
        const emoji = window.YAAMChatAvatar?.normalizeAvatarEmoji(avatarEmoji) || "";
        if (emoji) current.avatarEmoji = emoji;
        else delete current.avatarEmoji;
      },
      applySelection({ provider: nextProvider, model: nextModel, effort: nextEffort } = {}) {
        if (!current || settingsLocked() || destroyed || !nextProvider || !nextModel) return;
        const providerChanged = current.provider !== nextProvider;
        const modelChanged = current.model !== nextModel;
        current.provider = nextProvider;
        current.model = nextModel;
        current.effort = typeof nextEffort === "string" ? nextEffort : "";
        if (providerChanged || modelChanged) {
          delete current.providerSession;
          current.contextInvalidated = true;
        }
        setProvider(nextProvider, nextModel, current.effort, providerChanged ? "ask" : current.permissionMode);
        changed();
      },
      showError: showChatError,
      codeTarget(element) {
        const target = messageTarget(element);
        if (!target || target.message.role !== "assistant" ||
            !element?.closest?.(".chat-bubble-assistant") || element.closest(".execution-fold")) return null;
        return target;
      },
      canModifyMessage, modifyMessage,
      canDeleteMessage: (element) => !archivedSubagent() && !rewindPending && Boolean(messageTarget(element)),
      currentMessageElement,
      deleteMessage,
      composeQuote(source, sourceElement, options) {
        if (archivedSubagent() || destroyed || broadcastSending || !root.isConnected || typeof source !== "string" || !source.trim()) return false;
        let item = source.replace(/\r\n?/g, "\n");
        if (sourceElement) {
          let target = messageTarget(sourceElement);
          if (!target || target.owner !== current) return false;
          if (Number.isSafeInteger(options?.quoteIndex)) {
            const reference = target.message.quotes?.[options.quoteIndex];
            if (window.YAAMChatQuotes?.isReference(reference)) {
              const passage = quoteText(reference, target.owner);
              if (passage === null) return false;
              if (item === `"${passage}"`) item = passage;
              item = window.YAAMChatQuotes.select(reference, passage, item, options);
              if (!item) return false;
              target = null;
            }
          }
          const addedId = target && !target.message.id;
          if (addedId) target.message.id = makeId();
          if (target) {
            const keys = options?.sourceKeys;
            if (target.message.role === "assistant" && Array.isArray(keys) && keys.length) {
              const segment = timeline.range(target.view);
              const chunks = parseTranscript(segment ? target.view.content : target.message.content, { sourceRanges: true });
              const counts = { md: 0, thinking: 0, tool: 0, ...segment?.indexes }, ranges = new Map();
              for (const chunk of chunks) {
                const span = chunk.sourceRange;
                ranges.set(`${chunk.type}:${counts[chunk.type]++}`, span && {
                  start: (segment?.start || 0) + span.start, end: (segment?.start || 0) + span.end,
                });
              }
              const selectedRanges = keys.map(key => ranges.get(key));
              item = selectedRanges.every(Boolean)
                ? window.YAAMChatQuotes?.createInRanges(target.message, target.owner.id, item, selectedRanges, options)
                : window.YAAMChatQuotes?.create(target.message, target.owner.id, item, options);
            } else item = window.YAAMChatQuotes?.create(target.message, target.owner.id, item, options);
          }
          if (!item) { if (addedId) delete target.message.id; return false; }
          // A recovered draft must find the same source ID on disk. Persist its
          // identity as well as the separately saved composer descriptor.
          if (addedId) void persist(target.owner, null, { quiet: true }).catch(error => showChatError("Could not save the chat.", error.message));
        }
        composerCollapse?.set(false);
        quotes = [...quotes, item];
        if (current) promptHistories.delete(current);
        renderQuotes();
        resizeInput();
        updateComposer();
        // Keep quoted text with its originating pane and preserve the draft's
        // cursor and native undo history when focus returns from the menu.
        chatInput.focus();
        mentionEditor.close();
        return true;
      },
      composeFollowup(prompt) {
        if (offline || destroyed || broadcastSending || !root.isConnected || typeof prompt !== "string" || !prompt.trim() || prompt.length > 8192) return false;
        // Preserve the current draft, its attachments, and any queued-message
        // edit. A suggestion only prepares text; sending follows the normal UI.
        composerCollapse?.set(false);
        chatInput.value += `${chatInput.value && !chatInput.value.endsWith("\n\n") ? "\n\n" : ""}${prompt}`;
        chatInput.dispatchEvent(new Event("input", { bubbles: true }));
        chatInput.focus();
        chatInput.setSelectionRange(chatInput.value.length, chatInput.value.length);
        return true;
      },
      hydrateAll,
      show({ focus = true, resetDisclosures = true } = {}) {
        if (destroyed) return;
        hintsVisible = true;
        updateModelButton();
        fillProviderList();
        renderPermissions();
        if (!provider && !unavailableSelection) {
          const connected = connectedProviders();
          if (connected.length) setProvider(connected[0]);
        }
        if (!current) newChat();
        terminals?.show();
        const languageChanged = threadLanguage !== language() || quotePreviewDirty;
        quotePreviewDirty = false;
        // An entrance of the empty state cut short while the chat was hidden
        // ends at once, before the first frame, instead of starting over.
        inspiration?.sync();
        if (languageChanged || chatThread.querySelector(".markdown-render-fallback")) renderThread({ resetDisclosures });
        else if (resetDisclosures) {
          messageFolds.reset();
          // The controller already owns an up-to-date DOM, even while parked.
          // Closing folds must not reparse code/math or recreate every preview.
          const opened = chatThread.querySelectorAll("details[open]:not(.chat-correspondence)");
          if (opened.length) {
            reading.beforeRender();
            for (const box of opened) box.open = false;
            reading.afterRender();
            search?.refresh();
          }
        }
        // A parked run still collects chunks but skips DOM work. Catch up only
        // its changed bubble on return, including between two streamed chunks.
        for (const run of runs.values()) renderLive(run);
        window.YAAMChatCodeExecution?.refresh(chatThread);
        renderQueue();
        renderScheduled({ fill: !chatScheduledList?.classList.contains("hidden") });
        // Composer nodes already reflect their draft, including changes while
        // parked. Rebuilding them just to show the pane forces layout and
        // restarts thumbnail work before the first frame.
        if (languageChanged) { renderAttachments(); renderQuotes(); }
        renderSubagents();
        observeMinimap();
        ensureHydrateObserver();
        hydrateReadingWindow();
        for (const child of chatThread.querySelectorAll(".chat-msg.is-deferred")) {
          const message = messageElements.get(child)?.view;
          if (resetDisclosures && messageHeights.get(message)?.expanded) child.style.minHeight = `${deferredHeight(message)}px`;
          observeDeferred(child);
        }
        scheduleThreadWindow();
        window.YAAMChatAttachmentPreview?.refresh?.(chatThread);
        chatInput.placeholder = t("Message or / to passthrough commands or drag and drop attachments here or @ to tag");
        chatAttach.title = t("Attach");
        chatJumpLatest?.setAttribute("data-tip", t("Jump to latest"));
        if (chatKbAdd) {
          chatKbAdd.setAttribute("data-tip", t("Knowledge Base"));
        }
        if (!inputSizing || languageChanged) resizeInput();
        updateComposer();
        reading.show();
        composerCollapse?.refresh();
        if (focus) focusInput({ reveal: false });
        refreshTypingHints();
      },
    };
    return api;
  }
  window.YAAMChatPane = { create };
})();
