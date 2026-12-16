(() => {
  const agents = typeof module === "object" && module.exports ? require("./chat-subagents") : window.YAAMChatSubagents;
  const context = typeof module === "object" && module.exports ? require("./chat-context") : window.YAAMChatContext;
  const providers = typeof module === "object" && module.exports ? require("../../shared/provider-catalog") : window.YAAMProviders;
  const clone = value => JSON.parse(JSON.stringify(value));

  async function identity(chatId, agentId) {
    const bytes = new TextEncoder().encode(JSON.stringify([chatId, agentId]));
    const cryptoApi = typeof window === "object" ? window.crypto : require("node:crypto").webcrypto;
    const digest = new Uint8Array(await cryptoApi.subtle.digest("SHA-256", bytes));
    return `subchat-${[...digest].map(byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 40)}`;
  }

  async function identityFor(parent, item) {
    if (/^subchat-[a-f0-9]{40}$/.test(item.continuationId || "")) {
      for (const id of agents.idsOf(item)) if (await identity(parent.id, id) === item.continuationId) return item.continuationId;
    }
    return identity(parent.id, item.id);
  }

  function origin(parent, item, answer = text => text) {
    const normalized = agents.normalize(item);
    if (!normalized || !parent?.id) return null;
    const { output, input, answerText, continuationId, messages, pendingMessages, queuePaused, context: nativeContext, ...metadata } = normalized;
    return { ...metadata, chatId: parent.id,
      ...(normalized.status === "failed" ? { failureReason: context.subagentFailureReason(item, { answerText: answer }) } : {}),
    };
  }

  function unique(items) {
    const seen = new Set();
    return items.filter(item => {
      if (!item || typeof item !== "object") return false;
      const key = JSON.stringify([item.path, item.name, item.kind, item.id]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).map(clone);
  }

  function assignment(item) {
    // Titles and parent summaries describe the task; neither is its original
    // message. Codex may expose only encrypted native assignment content.
    if (item?.inputCapture && item.inputCapture.availability !== "available") return "";
    return typeof item?.input === "string" && item.input.trim() ? item.input : "";
  }

  function assignmentBody(origin, content, provider) {
    // Only the native Codex v1 spawn protocol puts a title on the first
    // line. Older live snapshots may precede the completed capture receipt.
    const capture = origin?.inputCapture;
    if (!origin || origin.type === "managed" || typeof content !== "string"
      || (capture ? capture.source !== "collabAgentToolCall.prompt" || capture.availability !== "available"
        : (origin.selection?.provider || provider) !== "openai")) return content;
    const header = /^\[YAAM task title\] [^\r\n]+\r?\n/u.exec(content);
    return header ? content.slice(header[0].length) : content;
  }

  function visibleInput(chat, message) {
    if (!chat?.subagentOrigin || (message.subagentSeed !== "assignment" && message.sender !== "parent")) return message.content;
    if (message.subagentSeed !== "assignment") {
      // Old versions also stored the native receipt as a parent follow-up.
      // Leave quoted markers and every subsequent instruction verbatim.
      if (!message.content?.startsWith("[YAAM task title] ")
        || chat.subagentOrigin.inputCapture?.source !== "collabAgentToolCall.prompt"
        || chat.messages.find(row => row.role === "user" && !row.subagentSeed) !== message
        || chat.messages.find(row => row.subagentSeed === "assignment")?.content !== message.content) return message.content;
    }
    return assignmentBody(chat.subagentOrigin, message.content, chat.provider);
  }

  function messageProvider(message) {
    return [message?.provider, message?.context?.provider].find(id => providers.has(id)) || "";
  }

  function resultProvider(parent, item) {
    // The parent can switch providers after this task was completed. Attribute
    // its recorded result to the reply that owns it, not the current composer.
    const recorded = messageProvider(item.selection) || messageProvider(item);
    if (recorded) return recorded;
    for (let index = (parent.messages || []).length - 1; index >= 0; index--) {
      const message = parent.messages[index];
      if (message.role !== "assistant" || !(message.subagents || []).some(candidate => agents.same(candidate, item))) continue;
      const provider = messageProvider(message);
      if (provider) return provider;
    }
    return "";
  }

  function resultMetadata(parent, item) {
    return { provider: resultProvider(parent, item),
      ...(item.selection ? { model: item.selection.model, effort: item.selection.effort } : {}),
      ...(item.completedAt && item.status !== "running" ? { sentAt: item.completedAt } : {}) };
  }

  function assignmentTime(item, content) {
    return inputTime(item.messages?.findLast(row => row.content === content && row.id?.startsWith("assignment:")));
  }

  // Legacy continuations could save a naming receipt as both the visible
  // result and the answer preceding the hidden subagent context. Keep any
  // genuine answer, including prose mixed with a receipt, untouched.
  function receiptOnly(origin, result) {
    if (origin.titleSource !== "reported" || typeof result?.content !== "string"
        || !result.content.trimStart().startsWith("{")
        || (result.answerText != null && typeof result.answerText !== "string")) return false;
    const answerText = result.answerText?.split("\n\n[YAAM subagent context]\n", 1)[0] || "";
    const cleaned = agents.withoutMetadataAnswers({ ...origin, output: result.content, answerText });
    return !cleaned.output && !cleaned.answerText;
  }

  function refreshSeed(chat, seeded) {
    if (seeded.subagentOrigin?.type === "managed" && seeded.subagentOrigin.activeMessageId
        && !seeded.subagentOrigin.activeMessageId.startsWith("assignment:")) return false;
    // A native status update can still contain the original assignment and result.
    if (chat.deletedMessageKeys?.some(key => key.startsWith("seed:"))) {
      seeded = {...seeded, messages: seeded.messages.filter(row => !chat.deletedMessageKeys.includes("seed:" + row.subagentSeed))};
    }
    const before = JSON.stringify(chat.messages);
    const started = chat.messages.some(message => !message.subagentSeed);
    const savedResult = chat.messages.find(message => message.subagentSeed === "result");
    const provider = messageProvider(savedResult) || messageProvider(seeded.messages.find(message => message.subagentSeed === "result"));
    if (!chat.messageDeletionVersion && !started && !["completed", "waiting"].includes(chat.subagentOrigin?.status)) chat.messages = seeded.messages.map(message => message.subagentSeed === "result" && provider
      ? { ...message, provider } : message);
    else {
      const actual = seeded.messages.find(message => message.subagentSeed === "assignment");
      const actualResult = seeded.messages.find(message => message.subagentSeed === "result");
      const previousOrigin = chat.subagentOrigin, nextOrigin = seeded.subagentOrigin;
      const previousTask = chat.messages.find(message => message.subagentSeed === "assignment");
      const comparable = value => String(value || "").replace(/\s+/g, " ").trim();
      const sameAssignment = comparable(previousTask?.content) === comparable(actual?.content)
        && (!previousOrigin?.taskSummary || !nextOrigin?.taskSummary
          || comparable(previousOrigin.taskSummary) === comparable(nextOrigin.taskSummary));
      const completedOriginal = previousOrigin?.chatId === nextOrigin?.chatId
        && agents.same(previousOrigin, nextOrigin)
        && sameAssignment
        && (["running", "failed"].includes(previousOrigin.status)
          // Stop sets the origin to waiting before the native transport
          // delivers its final output. Fill only a still-empty original.
          || (previousOrigin.status === "waiting" && !previousOrigin.resolution
            && !started && !chat.messageDeletionVersion && !comparable(savedResult?.content)
            && nextOrigin.nativeStatus === "completed")
          || receiptOnly(previousOrigin, savedResult)
          || (savedResult?.seedPendingResult === true
            && comparable(savedResult.content) === comparable(previousOrigin.resultSummary)))
        && ["waiting", "completed"].includes(nextOrigin.status) && !nextOrigin.resolution
        && Boolean(actualResult?.content?.trim());
      if (savedResult && actualResult) {
        if (sameAssignment && actualResult.context && !chat.messages.some(message => message.nativeReply))
          savedResult.context = clone(actualResult.context);
        // The native result may arrive after follow-up messages have been saved.
        if (completedOriginal) {
          savedResult.content = actualResult.content;
          savedResult.answerText = actualResult.answerText;
          if (actualResult.sentAt) savedResult.sentAt = actualResult.sentAt;
          if (actualResult.seedPendingResult) savedResult.seedPendingResult = true;
          else delete savedResult.seedPendingResult;
        }
      }
      if (actual && nextOrigin?.inputCapture?.availability === "available"
        && !chat.messages.some(message => message.subagentSeed === "assignment")) chat.messages.unshift(actual);
    }
    return before !== JSON.stringify(chat.messages);
  }

  function inputTime(input) {
    const value = input?.sentAt || input?.timestamp;
    if (value == null) return "";
    const date = new Date(typeof value === "number" ? value * 1000 : value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : "";
  }

  function appendParentInput(chat, input, id) {
    const sentAt = inputTime(input);
    const user = { id, role: "user", sender: "parent", content: input.content, ...(sentAt ? { sentAt } : {}),
      ...(input.attachments ? { attachments: clone(input.attachments) } : {}) };
    const active = chat.subagentOrigin?.type === "managed" ? -1 :
      chat.messages.findLastIndex(message => message.role === "assistant" && message.status === "running");
    if (active >= 0) chat.messages.splice(active, 0, user);
    else if (chat.deletedMessageIds?.includes(`${id}-reply`)) chat.messages.push(user);
    else chat.messages.push(user, { id: `${id}-reply`, role: "assistant", content: "", provider: chat.provider,
      model: chat.model, effort: chat.effort, status: "running", nativeReply: true });
  }

  function syncNativeInputs(chat, item) {
    let changed = false;
    const existing = new Set([...(chat.deletedMessageIds || []), ...chat.messages.map(message => message.id).filter(Boolean)]);
    for (const [index, input] of (item.messages || []).entries()) {
      if (input.sender !== "parent" || input.role !== "user" || !input.content || String(input.id || "").startsWith("assignment:")) continue;
      const id = input.id || `native-input-${input.timestamp || "legacy"}-${index}`;
      if (existing.has(id)) continue;
      existing.add(id);
      appendParentInput(chat, input, id);
      changed = true;
    }
    const last = item.type === "managed" ? chat.messages.find(message => message.id === item.activeMessageId + "-reply")
      : chat.messages.at(-1);
    const reply = last?.nativeReply ? last : null;
    if (reply && !(chat.messageDeletionVersion && reply.status !== "running")) {
      const content = item.output || item.answerText || "";
      const status = item.status === "running" ? "running" : item.status === "failed" ? "error" : "complete";
      if (reply.content !== content || reply.status !== status) changed = true;
      reply.content = content;
      reply.status = status;
      if (status !== "running" && item.completedAt && item.completedAt !== reply.sentAt) {
        reply.sentAt = item.completedAt;
        changed = true;
      }
      if (item.context && JSON.stringify(reply.context) !== JSON.stringify(item.context)) { reply.context = clone(item.context); changed = true; }
    }
    return changed;
  }

  function seed(parent, item, id, answerText = text => text) {
    item = agents.withoutMetadataAnswers(item);
    const now = new Date().toISOString();
    const userMessages = (parent.messages || []).filter(message => message.role === "user" &&
      !message.transfer && !message.inReplyToTransferId && !message.sourceTransferId && !message.sourceChatId);
    // Resource authorization is the immutable engine snapshot captured at spawn.
    // Copying the parent's current KB here would silently grant later additions.
    const kb = unique(item.scopeSnapshot?.kb || []);
    const selection = item.selection || parent;
    const task = assignment(item);
    const assignmentAt = assignmentTime(item, task);
    const memory = context.collectSubagentSummaries([{ role: "assistant", subagents: [item] }], { answerText })[0];
    if (memory) { delete memory.continuationId; delete memory.continuationPath; }
    let recordedAnswer = item.resultSummary || item.answerText || answerText(item.output || "");
    if (recordedAnswer.includes('"agentsStates"')) recordedAnswer = answerText(recordedAnswer);
    const pendingResult = ["waiting", "completed"].includes(item.status) && !item.resolution
      && !String(item.output || "").trim() && !String(item.answerText || "").trim()
      && Boolean(String(item.resultSummary || "").trim());
    const memoryText = JSON.stringify(memory || { task: item.taskSummary || item.input, status: item.status });
    // The raw transcript remains available in the UI. Only its final answer
    // and bounded task/activity/diagnostic summary enter subsequent prompts.
    const response = [recordedAnswer, `[YAAM subagent context]\n${memoryText}`].filter(Boolean).join("\n\n");
    return {
      id, title: agents.displayTitle(item), titleEdited: true,
      createdAt: now, updatedAt: now,
      provider: selection.provider || "", model: selection.model || "", effort: selection.effort || "",
      permissionMode: clone(selection.permissionMode || "ask"), kb,
      subagentOrigin: origin(parent, item, answerText),
      messages: [
        // Access to parent resources is inherited by the verified Python scope.
        // They were not attachments to this task and must not appear as its prompt.
        ...(task ? [{ id: `${id}-assignment`, role: "user", content: task, subagentSeed: "assignment", sender: "parent", ...(assignmentAt ? { sentAt: assignmentAt } : {}) }] : []),
        { id: `${id}-result`, role: "assistant", content: item.output || recordedAnswer || "",
          answerText: response, status: "complete", subagentSeed: "result", ...resultMetadata(parent, item),
          ...(item.context ? { context: clone(item.context) } : {}),
          ...(pendingResult ? { seedPendingResult: true } : {}) },
      ],
    };
  }

  let archiveSequence = 0;
  function createArchive({ root, button, items, open, removeCompleted, searchArchive, onSearchProgress, cancelSearch, t = text => text }) {
    if (!root || !button) return null;
    const normalize = value => window.YAAMHistorySearchText.normalize(value, {ignoreCase: true});
    const doc = root.ownerDocument;
    const dialog = doc.createElement("dialog");
    dialog.className = "chat-subagent-archive";
    const heading = doc.createElement("div");
    heading.className = "chat-subagent-archive-heading";
    const title = doc.createElement("h2");
    const remove = doc.createElement("button");
    remove.type = "button";
    remove.className = "chat-subagent-archive-delete";
    remove.innerHTML = '<span class="menu-icon-trash" aria-hidden="true"></span>';
    let removing = false;
    remove.addEventListener("click", async () => {
      if (removing || !removeCompleted) return;
      removing = true; refresh();
      try { await removeCompleted(); }
      finally { removing = false; refresh(); }
    });
    const close = doc.createElement("button");
    close.type = "button";
    close.className = "chat-provider-close";
    close.innerHTML = '<span class="home-icon-close" aria-hidden="true"></span>';
    close.addEventListener("click", () => dialog.close());
    heading.append(title, remove, close);
    const search = doc.createElement("input");
    search.type = "search";
    search.className = "chat-subagent-archive-search";
    const status = doc.createElement("div");
    status.className = "chat-subagent-archive-search-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    const spinner = doc.createElement("span");
    spinner.className = "chat-thinking-spinner chat-subagent-archive-search-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const statusText = doc.createElement("span");
    status.append(spinner, statusText);
    const list = doc.createElement("div");
    list.className = "chat-subagent-archive-list";
    list.setAttribute("role", "list");
    dialog.append(heading, search, status, list);
    root.append(dialog);
    const requestPrefix = `archive-${Date.now()}-${++archiveSequence}-`;
    let views = [], searchToken = 0, searchedQuery = "", matchingIds = null, searchTimer, activeRequest = null;
    let searching = false, searchError = "", destroyed = false;
    function invalidateSearch() {
      ++searchToken;
      clearTimeout(searchTimer);
      if (activeRequest) cancelSearch?.();
      activeRequest = null;
      searching = false;
      searchError = "";
      status.hidden = true;
      spinner.hidden = true;
      list.setAttribute("aria-busy", "false");
    }
    function acceptResult(job, result, final = false) {
      if (destroyed || !dialog.open || activeRequest !== job || job.token !== searchToken
        || (result?.requestId && result.requestId !== job.requestId)) return;
      if (result?.cancelled) { searching = false; activeRequest = null; refresh(); return; }
      for (const id of result?.ids || []) matchingIds.add(id);
      if (!result?.ok) {
        searchError = "Could not search the subagent archive.";
      }
      // One worker finishing is still a partial result. Only the pool's final
      // notification (or the invoke response) may turn off the spinner.
      if (final || result?.done || !result?.ok) { searching = false; activeRequest = null; }
      refresh();
    }
    const unsubscribe = onSearchProgress?.(result => {
      if (activeRequest && result?.requestId === activeRequest.requestId) acceptResult(activeRequest, result);
    });
    function refresh() {
      button.setAttribute("aria-label", t("Subagent archive"));
      button.title = t("Subagent archive");
      if (!dialog.open) return;
      dialog.setAttribute("aria-label", t("Subagent archive"));
      title.textContent = t("Subagent archive");
      remove.title = t("Delete completed subagents");
      remove.setAttribute("aria-label", remove.title);
      const archived = items().filter(agents.archivedCompleted);
      remove.disabled = removing || !removeCompleted || !archived.length;
      close.setAttribute("aria-label", t("Close"));
      search.placeholder = t("Search subagents");
      search.setAttribute("aria-label", search.placeholder);
      status.hidden = !searching && !searchError;
      spinner.hidden = !searching;
      statusText.textContent = searchError ? t(searchError) : searching ? t("Loading...") : "";
      list.setAttribute("aria-busy", String(searching));
      const available = new Map(views.map(view => [view.item.id, view]));
      const next = [];
      list.querySelector(":scope > p")?.remove();
      const query = normalize(search.value);
      const found = archived.filter(item => !query ||
        (matchingIds && searchedQuery === query && (matchingIds.has(item.id) || item.aliases?.some(id => matchingIds.has(id)))) || [item.title, item.id]
        .some(value => normalize(value).includes(query)));
      for (const item of found) {
        let view = available.get(item.id);
        if (!view) {
          const row = doc.createElement("div");
          row.className = "chat-subagent-archive-row";
          row.setAttribute("role", "listitem");
          const select = doc.createElement("button");
          select.type = "button";
          select.className = "chat-subagent-archive-open";
          const label = doc.createElement("strong");
          const id = doc.createElement("span");
          id.className = "chat-subagent-archive-id";
          select.append(label, id);
          row.append(select);
          view = { row, select, label, id, item };
          select.addEventListener("click", () => { dialog.close(); open(view.item); });
        }
        available.delete(item.id);
        view.item = item;
        next.push(view);
        const label = agents.displayTitle(item, t);
        if (view.label.textContent !== label) view.label.textContent = label;
        if (view.id.textContent !== item.id) view.id.textContent = item.id;
      }
      for (const view of available.values()) view.row.remove();
      for (const [index, view] of next.entries()) if (list.children[index] !== view.row) list.insertBefore(view.row, list.children[index] || null);
      views = next;
      if (!found.length && !searching && !searchError) {
        const empty = doc.createElement("p");
        empty.textContent = t("No subagents found.");
        list.append(empty);
      }
    }
    search.addEventListener("input", () => {
      invalidateSearch();
      matchingIds = new Set();
      const query = normalize(search.value);
      searchedQuery = query;
      if (!searchArchive || !query || !dialog.open) { refresh(); return; }
      const job = activeRequest = { token: searchToken, query, requestId: requestPrefix + searchToken };
      searching = true;
      refresh();
      searchTimer = setTimeout(async () => {
        if (activeRequest !== job || !dialog.open || destroyed) return;
        try {
          const result = await searchArchive(query, job.requestId);
          acceptResult(job, result, true);
        } catch { acceptResult(job, { ok: false }, true); }
      }, 120);
    });
    dialog.addEventListener("close", () => { if (!dialog.open) invalidateSearch(); });
    dialog.addEventListener("cancel", invalidateSearch);
    const onOpen = () => {
      invalidateSearch(); matchingIds = null; searchedQuery = ""; search.value = "";
      dialog.showModal(); refresh(); search.focus();
    };
    button.addEventListener("click", onOpen);
    dialog.addEventListener("click", event => { if (event.target === dialog) {
      const bounds = dialog.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
    } });
    refresh();
    invalidateSearch();
    return { refresh, close() { invalidateSearch(); if (dialog.open) dialog.close(); }, destroy() {
      destroyed = true; invalidateSearch(); unsubscribe?.(); button.removeEventListener("click", onOpen); dialog.remove();
    } };
  }

  const api = { identity, identityFor, origin, assignment, assignmentBody, assignmentTime, resultMetadata, visibleInput, seed, refreshSeed, appendParentInput, syncNativeInputs, createArchive };
  if (typeof window === "object") window.YAAMSubagentConversation = api;
  if (typeof module === "object") module.exports = api;
})();
