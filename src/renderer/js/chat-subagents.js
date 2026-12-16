(() => {
  const context = typeof module === "object" && module.exports ? require("./chat-context") : window.YAAMChatContext;
  const MAX_TITLE = 80;
  const MAX_TEXT = 200000;
  const MAX_SUMMARY = 2000;
  const STATUSES = new Set(["running", "completed", "failed", "waiting"]);
  const TITLE_SOURCES = new Set(["reported", "task", "prompt", "nickname", "role", "generic"]);
  const SPAWN_TITLES = new Set([
    "collabagenttoolcall", "collab_agent_tool_call", "spawn_subagent", "spawn_agent",
    "task", "agent", "agenttoolcall", "agent_tool_call",
  ]);

  function text(value, limit = MAX_TEXT) {
    if (typeof value !== "string") return "";
    return value.length > limit ? value.slice(0, limit) : value;
  }

  function aliasesOf(raw) {
    return Array.isArray(raw?.aliases) ? raw.aliases.map((value) => String(value)).filter(Boolean) : [];
  }

  function isRootAgent(raw) {
    // /root is the main Codex session, not a spawned child. A display title
    // alone is insufficient: a real child may legitimately be called root.
    return [raw?.id, raw?.agentPath, raw?.agent_path, ...aliasesOf(raw)]
      .some((value) => typeof value === "string" && value.trim().replace(/\/+$/, "") === "/root");
  }

  function outputBlobs(value) {
    const raw = String(value || "");
    const blobs = [raw, raw.replace(/\\n/g, "\n")];
    const stripped = raw.trim();
    if (stripped.startsWith("{") && stripped.endsWith("}")) {
      try {
        const nested = JSON.parse(stripped);
        if (nested && typeof nested === "object" && !Array.isArray(nested)) {
          if (typeof nested.text === "string") blobs.push(nested.text);
          if (typeof nested.subagent_id === "string") blobs.push(`subagent_id: ${nested.subagent_id}`);
          if (typeof nested.session_id === "string") blobs.push(`session_id: ${nested.session_id}`);
        }
      } catch {
        /* keep the raw tool payload */
      }
    }
    return blobs;
  }

  function spawnReceipt(value) {
    return outputBlobs(value).some((blob) => /started in background/i.test(blob) && /subagent_id\s*:/i.test(blob));
  }

  function childIdFromOutput(value) {
    for (const blob of outputBlobs(value)) {
      const match = blob.match(/(?:^|[^A-Za-z0-9_])subagent_id\s*:\s*([A-Za-z0-9_-]{6,200})/i);
      if (match) return match[1];
    }
    return "";
  }

  function inferredAliases(raw) {
    if (raw?.type === "managed") return [];
    const listed = aliasesOf(raw);
    const child = childIdFromOutput(raw?.output);
    const id = String(raw?.id || "").trim();
    if (child && child !== id) listed.push(child);
    return [...new Set(listed.filter(Boolean))];
  }

  function normalizeResolution(raw, record) {
    return context.normalizeSubagentResolution(raw, record);
  }

  function withoutMetadataAnswers(raw) {
    if (!raw || raw.titleSource !== "reported") return raw;
    const identities = new Set([raw.id, ...aliasesOf(raw)]);
    function metadataOnly(value) {
      if (typeof value !== "string" || !value.trim() || value.length > 32768) return false;
      const source = value.trim();
      if (!source.startsWith("{") || !source.includes('"agentId"')) return false;
      let depth = 0, quoted = false, escaped = false, start = 0, count = 0;
      for (let index = 0; index < source.length; index++) {
        const char = source[index];
        if (depth === 0) {
          if (/\s/.test(char)) continue;
          if (char !== "{") return false;
          start = index;
        }
        if (quoted) {
          if (escaped) escaped = false;
          else if (char === "\\") escaped = true;
          else if (char === '"') quoted = false;
          continue;
        }
        if (char === '"') { quoted = true; continue; }
        if (char === "{") depth++;
        if (char !== "}") continue;
        if (--depth !== 0) continue;
        let ack;
        try { ack = JSON.parse(source.slice(start, index + 1)); } catch { return false; }
        if (ack.accepted !== true || !identities.has(ack.agentId)) return false;
        const keys = Object.keys(ack).sort().join(",");
        const naming = keys === "accepted,agentId,matched,pending,title" && typeof ack.matched === "boolean"
          && typeof ack.pending === "boolean" && typeof ack.title === "string" && ack.title === raw.title;
        const resolution = keys === "accepted,agentId,resolution,status" && ack.status === "completed"
          && ack.resolution?.source === "llm";
        if (!naming && !resolution) return false;
        count++;
      }
      return depth === 0 && !quoted && count > 0;
    }
    const fields = ["output", "answerText"].filter(key => metadataOnly(raw[key]));
    return fields.length ? { ...raw, ...Object.fromEntries(fields.map(key => [key, ""])) } : raw;
  }

  function normalize(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (isRootAgent(raw)) return null;
    raw = withoutMetadataAnswers(raw);
    const id = String(raw.id || "").trim();
    if (!id || id.length > 200) return null;
    const status = STATUSES.has(raw.status) ? raw.status : "running";
    const title = text(raw.title, MAX_TITLE).replace(/\s+/g, " ").trim() || text(raw.type, MAX_TITLE) || "Subagent";
    const item = {
      id,
      title,
      type: text(raw.type, MAX_TITLE).replace(/\s+/g, " ").trim(),
      status: status === "completed" ? "waiting" : status,
      input: text(raw.input),
      output: text(raw.output),
    };
    const aliases = inferredAliases(raw);
    Object.assign(item, context.nativeChildIdentity(raw));
    if (typeof raw.nativeStatus === "string") item.nativeStatus = text(raw.nativeStatus, 40);
    else if (status === "completed") item.nativeStatus = "completed";
    if (raw.archived === true || raw.hidden === true) item.archived = true;
    if (raw.type === "managed" && typeof raw.activeMessageId === "string") item.activeMessageId = raw.activeMessageId;
    if (raw.type === "managed" && Number.isSafeInteger(raw.managedRevision) && raw.managedRevision >= 0) {
      item.managedRevision = raw.managedRevision;
    }
    if (raw.type === "managed" && Array.isArray(raw.pendingMessages)) {
      item.pendingMessages = raw.pendingMessages.filter(row => row && typeof row.id === "string" &&
        ["parent", "user"].includes(row.sender) && typeof row.content === "string")
        .map(({ id, sender, content }) => ({ id, sender, content }));
      item.queuePaused = raw.queuePaused === true;
    }
    if (typeof raw.completedAt === "string" && status !== "running") item.completedAt = raw.completedAt;
    if (raw.selection && typeof raw.selection === "object") item.selection = { ...raw.selection };
    if (Array.isArray(raw.messages)) item.messages = raw.messages.filter(message => message && message.role === "user"
      && typeof message.content === "string").map(message => ({ ...message, content: text(message.content) }));
    if (raw.context && typeof raw.context === "object") item.context = { ...raw.context };
    if (["available", "encrypted", "unsupported"].includes(raw.inputCapture?.availability)) {
      item.inputCapture = { availability: raw.inputCapture.availability };
      for (const key of ["source", "nativeAgentId", "parentThreadId", "itemId", "toolCallId", "recipient"]) {
        if (typeof raw.inputCapture[key] === "string") item.inputCapture[key] = text(raw.inputCapture[key], 200);
      }
      if (item.inputCapture.availability !== "available") item.input = "";
    }
    if (aliases.length) item.aliases = aliases;
    if (typeof raw.continuationId === "string" && /^subchat-[a-f0-9]{40}$/.test(raw.continuationId)) item.continuationId = raw.continuationId;
    if (TITLE_SOURCES.has(raw.titleSource)) item.titleSource = raw.titleSource;
    for (const key of ["taskSummary", "resultSummary", "activitySummary", "answerText", "failureReason"]) {
      const reason = typeof raw[key] === "string" ? raw[key] : "";
      const prefix = reason.startsWith(context.SUBAGENT_FAILURE_OUTPUT_PREFIX) ? context.SUBAGENT_FAILURE_OUTPUT_PREFIX : "";
      const value = key === "failureReason" ? (prefix ? prefix + reason.slice(prefix.length).slice(-(1600 - prefix.length)) : reason.slice(-1600))
        : text(raw[key], key === "answerText" ? MAX_TEXT : MAX_SUMMARY);
      if (value.trim() || (key === "activitySummary" && typeof raw[key] === "string")) item[key] = value;
    }
    const resolution = normalizeResolution(raw.resolution, raw);
    if (resolution) { item.resolution = resolution; item.status = "completed"; }
    else if (raw.resolution === null || raw.resolution) {
      item.resolution = null;
      if (status === "completed") item.status = ["failed", "error"].includes(raw.nativeStatus || raw.resolution?.previousStatus) ? "failed" : "waiting";
    }
    return item;
  }

  function idsOf(item) {
    return new Set([item?.id, ...aliasesOf(item)].filter(Boolean));
  }

  function stableIdsOf(item) {
    const ids = idsOf(item);
    const native = new Set([...ids].filter(id => !id.startsWith("/")));
    return native.size ? native : ids;
  }

  function same(left, right, allowCanonical = false) {
    if (!left || !right) return false;
    const keys = idsOf(left), other = idsOf(right);
    const shared = [...other].filter(id => keys.has(id));
    if (shared.some(id => !id.startsWith("/"))) return true;
    if (left.id === right.id && ![...keys, ...other].some(id => !id.startsWith("/"))) return true;
    // Canonical task paths such as /root/review can be reused by the next
    // provider session. Two different native UUIDs remain distinct agents.
    return allowCanonical && shared.length > 0 && (![...keys].some(id => !id.startsWith("/"))
      || ![...other].some(id => !id.startsWith("/")));
  }

  function filled(value) {
    return typeof value === "string" && value.length > 0;
  }

  function spawnToolTitle(title) {
    const name = String(title || "").trim().toLowerCase().replace(/-/g, "_");
    return SPAWN_TITLES.has(name.split(".").pop().split("__").pop());
  }

  function genericTitle(item) {
    if (["reported", "task", "prompt"].includes(item?.titleSource)) return false;
    const title = String(item?.title || "").trim();
    return !title || title.toLowerCase() === "subagent" || spawnToolTitle(title)
      || /^(?:sub[ _-]?agente?|worker|tool[ _-]?progress)(?:[ _-]*\d+)?$/i.test(title)
      || Boolean(item?.type && title.toLowerCase() === item.type.toLowerCase());
  }

  function progressHeartbeat(item) {
    // Claude elapsed-time events use "<tool_use_id>-heartbeat-N". They are not agents.
    const ids = [item?.id, ...aliasesOf(item)];
    if (!ids.some((id) => typeof id === "string" && /-heartbeat-\d+$/i.test(id))) return false;
    return !filled(item?.input) && !filled(item?.taskSummary) && !filled(item?.resultSummary)
      && !meaningfulOutput(item?.output) && !meaningfulOutput(item?.answerText);
  }

  function meaningfulOutput(value) {
    const raw = String(value || "").trim();
    return Boolean(raw) && raw !== "{}" && raw !== "[]" && !spawnReceipt(raw);
  }

  function isSpawnWrapper(item) {
    return spawnToolTitle(item?.title) && !filled(item?.input) && !filled(item?.taskSummary)
      && !filled(item?.resultSummary) && !filled(item?.activitySummary) && !meaningfulOutput(item?.output);
  }

  function preferredTitle(base, extra) {
    const priorities = { reported: 5, task: 4, prompt: 3, nickname: 2, role: 0, generic: 0 };
    const priority = (item) => TITLE_SOURCES.has(item.titleSource) ? priorities[item.titleSource] : genericTitle(item) ? 0
      : item.title === text(item.input).replace(/\s+/g, " ").trim().slice(0, MAX_TITLE) ? 1 : 2;
    return priority(extra) >= priority(base) ? extra : base;
  }

  function chooseOutput(base, extra) {
    if (!filled(extra)) return base;
    if (!filled(base)) return extra;
    if (spawnReceipt(extra) && !spawnReceipt(base)) return base;
    if (spawnReceipt(base) && !spawnReceipt(extra)) return extra;
    return extra;
  }

  function fold(base, extra) {
    if (base.type === "managed" && (base.managedRevision || 0) > (extra.managedRevision || 0)) return base;
    base = withoutMetadataAnswers(base);
    extra = withoutMetadataAnswers(extra);
    const aliases = [...new Set([...aliasesOf(base), ...aliasesOf(extra), extra.id].filter((id) => id && id !== base.id))];
    // A retired execution cannot restore its old completion or output after
    // the current generation has started another assignment.
    if ((base.nativeGeneration ?? -1) > (extra.nativeGeneration ?? -1)) {
      return { ...base, ...(aliases.length ? { aliases } : {}) };
    }
    const named = preferredTitle(base, extra);
    const merged = {
      ...base,
      ...extra,
      id: base.id,
      title: named.title,
      type: filled(extra.type) ? extra.type : base.type,
      input: filled(extra.input) ? extra.input : base.input,
      output: chooseOutput(base.output, extra.output),
      status: extra.status || base.status,
    };
    if (extra.status === "running") delete merged.completedAt;
    if (merged.inputCapture && merged.inputCapture.availability !== "available") merged.input = "";
    if (named.titleSource) merged.titleSource = named.titleSource;
    else delete merged.titleSource;
    if (aliases.length) merged.aliases = aliases;
    else delete merged.aliases;
    const newAssignment = extra.resolution === null || (extra.status === "running" &&
      ["input", "taskSummary"].some(key => filled(base[key]) && filled(extra[key]) && base[key] !== extra[key]));
    const resolution = normalizeResolution(extra.resolution) || (!newAssignment && normalizeResolution(base.resolution));
    if (resolution) { merged.resolution = resolution; merged.status = "completed"; }
    else if (newAssignment) merged.resolution = null;
    const restarted = base.status !== "running" && extra.status === "running" && !resolution;
    const newAnswer = filled(extra.answerText) && extra.answerText !== base.answerText;
    const newOutput = filled(extra.output) && extra.output !== base.output && !spawnReceipt(extra.output);
    if (restarted && !filled(extra.output)) merged.output = "";
    for (const key of ["taskSummary", "resultSummary", "activitySummary", "answerText", "failureReason"]) {
      if (key === "activitySummary") {
        if (typeof extra[key] === "string") merged[key] = extra[key];
        else if (restarted) merged[key] = "";
        else if (newOutput) delete merged[key];
        else if (typeof base[key] === "string") merged[key] = base[key];
        else delete merged[key];
      }
      else if (key === "failureReason" && base.status === "failed" && extra.status === "failed") {
        const reason = context.preferSubagentFailure(base[key], extra[key]);
        if (reason) merged[key] = reason;
        else delete merged[key];
      }
      else if (filled(extra[key])) merged[key] = extra[key];
      else if ((restarted && key !== "taskSummary") || (newAnswer && key === "resultSummary")) delete merged[key];
      else if (filled(base[key])) merged[key] = base[key];
      else delete merged[key];
    }
    if (merged.status !== "failed" && !resolution) delete merged.failureReason;
    if (merged.resolution && !normalizeResolution(merged.resolution, merged)) {
      const native = merged.nativeStatus || merged.resolution.previousStatus;
      merged.resolution = null;
      merged.status = ["failed", "error"].includes(native) ? "failed" : "waiting";
    }
    return merged;
  }

  function applyResolution(messages, liveLists, payload) {
    const id = typeof payload?.id === "string" ? payload.id.trim() : "";
    const resolution = normalizeResolution(payload);
    if (!id || id.length > 200 || !resolution) return false;
    const lists = [...(Array.isArray(messages) ? messages : [])
      .filter(message => message?.role === "assistant" && Array.isArray(message.subagents))
      .map(message => message.subagents), ...(Array.isArray(liveLists) ? liveLists : [])];
    let target;
    for (const list of new Set(lists)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) if (!isRootAgent(item) && idsOf(item).has(id)) target = item;
    }
    // The engine validates identity; never create a record from an unknown ID.
    // Update the latest assignment only, retaining older execution history.
    if (!target || !normalizeResolution(payload, target)) return false;
    target.resolution = resolution;
    target.status = "completed";
    return true;
  }

  function merge(list, payload, allowCanonical = true) {
    const entries = (Array.isArray(list) ? list : []).filter((entry) => !isRootAgent(entry));
    // An activity event may identify the parent only after an earlier UUID
    // update. Remove that earlier record as soon as its root alias arrives.
    if (isRootAgent(payload)) return entries.filter((entry) => !same(entry, payload, allowCanonical));
    const item = normalize(payload);
    if (!item || progressHeartbeat(item)) return entries;
    const next = [];
    let survivor = null;
    // Streaming updates must not move chips or renumber unnamed sessions.
    let position = -1;
    for (const entry of entries) {
      if (same(entry, item, allowCanonical)) {
        if (position < 0) position = next.length;
        survivor = survivor ? fold(survivor, entry) : fold(entry, item);
      }
      else next.push(entry);
    }
    if (survivor) next.splice(position, 0, fold(survivor, item));
    else next.push(item);
    return next;
  }

  function dismissedIds(value) {
    return new Set((Array.isArray(value) ? value : [])
      .filter((id) => typeof id === "string" && id.trim() && id.length <= 200).map((id) => id.trim()));
  }

  function dismiss(list, item) {
    const ids = dismissedIds(list);
    if (item?.status === "completed") for (const id of stableIdsOf(item)) ids.add(id);
    return [...ids];
  }

  function collect(messages, live, dismissed) {
    let list = [];
    const history = (Array.isArray(messages) ? messages : [])
      .filter((message) => message?.role === "assistant" && Array.isArray(message.subagents));
    const current = Array.isArray(live) ? live : [];
    const rootIds = new Set();
    for (const records of [...history.map((message) => message.subagents), current]) {
      for (const item of records) if (isRootAgent(item)) for (const id of idsOf(item)) rootIds.add(id);
    }
    const parentRecord = (item) => [...idsOf(item)].some((id) => rootIds.has(id));
    for (const message of history) {
      let turn = [];
      for (const item of message.subagents) if (!parentRecord(item)) turn = merge(turn, item);
      for (const item of turn) list = merge(list, item, false);
    }
    for (const item of current) if (!parentRecord(item)) list = merge(list, item, false);
    list = list.filter((item) => !isSpawnWrapper(item) && !progressHeartbeat(item));
    // Legacy records have no provider name. Derive labels only for display,
    // keeping persisted metadata available for a later named update.
    const totals = new Map();
    const seen = new Map();
    const hidden = dismissedIds(dismissed);
    const keyOf = (item) => item.title.toLowerCase();
    for (const item of list) totals.set(keyOf(item), (totals.get(keyOf(item)) || 0) + 1);
    return list.map((item, index) => {
      const key = keyOf(item);
      const occurrence = (seen.get(key) || 0) + 1;
      seen.set(key, occurrence);
      return { ...item, number: index + 1, duplicateNumber: totals.get(key) > 1 ? occurrence : 0 };
    }).filter((item) => ![...stableIdsOf(item)].some((id) => hidden.has(id)));
  }

  function displayTitle(item, t = (key) => key) {
    if (genericTitle(item)) return `${t("Subagent")} ${item.number || 1}`;
    return item.title + (item.duplicateNumber ? ` · ${item.duplicateNumber}` : "");
  }

  function archive(messages, live, dismissed) {
    const hidden = dismissedIds(dismissed);
    return collect(messages, live).map(item => ({ ...item,
      hidden: [...stableIdsOf(item)].some(id => hidden.has(id)),
    }));
  }

  function archiveForChat(chat, live = []) {
    const history = chat?.subagents?.length
      ? [{ role: "assistant", subagents: chat.subagents }, ...(chat.messages || [])] : chat?.messages;
    return archive(history, live, chat?.dismissedSubagents);
  }

  function archivedCompleted(item) {
    // Before parent verification was introduced, the user could archive a
    // native success directly. Keep that historical choice read-only without
    // manufacturing a model resolution or exposing it to the parent again.
    return Boolean(item?.hidden && (item.status === "completed" ||
      (item.status === "waiting" && ["completed", "complete"].includes(item.nativeStatus))));
  }

  function deleted(item, tombstones) {
    const removed = new Set(Array.isArray(tombstones) ? tombstones : []);
    return [...stableIdsOf(item)].some(id => removed.has(id));
  }

  function purge(chat, tombstones) {
    const removed = [...new Set([...(chat.deletedSubagents || []), ...(tombstones || [])])];
    chat.deletedSubagents = removed;
    if (!removed.length) return chat;
    if (chat.subagents) {
      chat.subagents = chat.subagents.filter(item => !deleted(item, removed));
      if (!chat.subagents.length) delete chat.subagents;
    }
    const messages = (chat.messages || []).map(row => {
      if (!row) return null;
      const data = {role: row.role};
      if (Array.isArray(row.subagents)) data.subagents = row.subagents.map(item => item && ({
        id: item.id, aliases: item.aliases, title: item.title, type: item.type, status: item.status,
        ...(item.output?.includes?.("subagent_id") ? {output: item.output} : {}),
      }));
      if (typeof row.content === "string" && row.content.includes("_TOOL") && removed.some(id => row.content.includes(id))) data.content = row.content;
      return data;
    });
    const params = {messages, tombstones: removed, dismissed: chat.dismissedSubagents};
    const result = typeof module === "object" && module.exports ? require("../../main/engine-service").repeatedSync("native.purge", params)
      : window.YAAM.renderContentSync({op:"purgeSubagents", params});
    for (const patch of result.patches) {
      const row = chat.messages[patch.i];
      if (patch.keep) {
        if (patch.keep.length) row.subagents = patch.keep.map(i => row.subagents[i]);
        else delete row.subagents;
      }
      if (patch.content !== undefined) row.content = patch.content;
    }
    if (Array.isArray(chat.dismissedSubagents)) chat.dismissedSubagents = result.dismissed;
    return chat;
  }

  function statusText(status, t) {
    if (status === "running") return t("Running");
    if (status === "failed") return t("Failed");
    if (status === "waiting") return t("Waiting");
    return t("Completed");
  }

  function normalizeSavedTitles(messages, request) {
    if (typeof request !== "function") return;
    const titleFields = ["id", "title", "type", "task_name", "taskName", "description", "name",
      "agent_path", "agentPath", "agentNickname", "agent_nickname", "nickname", "titleSource", "taskSummary"];
    const promptFields = ["input", "prompt", "instructions", "task", "query", "message"];
    // Python accepts 8 MiB of source. Bound naming metadata and batch below
    // that cap; complete outputs never cross this synchronous rendering call.
    const maxSource = 7 * 1024 * 1024;
    let batch = [], encoded = [], length = 2;
    const flush = () => {
      if (!batch.length) return;
      const named = request(`[${encoded.join(",")}]`);
      const originals = new Map();
      for (const item of batch) {
        const matches = originals.get(item.id) || [];
        matches.push(item);
        originals.set(item.id, matches);
      }
      // The engine can omit non-agent records. Match by identity, not by
      // returned position, so one omitted record cannot shift every title.
      if (Array.isArray(named)) named.forEach((item) => {
        const original = originals.get(item?.id)?.shift();
        if (original && typeof item.title === "string" && TITLE_SOURCES.has(item.titleSource)) {
          original.title = item.title;
          original.titleSource = item.titleSource;
        }
      });
      batch = []; encoded = []; length = 2;
    };
    for (const message of Array.isArray(messages) ? messages : []) {
      if (message?.role !== "assistant" || !Array.isArray(message.subagents)) continue;
      for (const item of message.subagents) {
        const cleaned = withoutMetadataAnswers(item);
        if (cleaned !== item) {
          item.output = cleaned.output;
          item.answerText = cleaned.answerText;
        }
        if (!item || typeof item !== "object" || isRootAgent(item)
          || (item.titleSource && !["generic", "role"].includes(item.titleSource))) continue;
        const metadata = {};
        for (const key of titleFields) if (typeof item[key] === "string") metadata[key] = text(item[key], 1000);
        for (const key of promptFields) if (typeof item[key] === "string") metadata[key] = text(item[key]);
        const source = JSON.stringify(metadata);
        if (length + source.length + 1 > maxSource) flush();
        batch.push(item); encoded.push(source); length += source.length + 1;
      }
    }
    flush();
  }

  const chipViews = new WeakMap();

  function createChipView(doc) {
    const entry = doc.createElement("div");
    entry.setAttribute("role", "listitem");
    const chip = doc.createElement("button");
    chip.type = "button";
    const mark = doc.createElement("span");
    mark.className = "chat-subagent-mark";
    mark.title = ""; // Suppress the button's inherited native tooltip over the dot.
    mark.setAttribute("aria-hidden", "true");
    const label = doc.createElement("span");
    label.className = "chat-subagent-label";
    chip.append(mark, label);
    const remove = doc.createElement("button");
    remove.type = "button";
    remove.className = "chat-subagent-dismiss hover-relief";
    remove.textContent = "×";
    const tip = doc.createElement("span");
    tip.className = "chat-subagent-tip";
    tip.setAttribute("aria-hidden", "true"); // The button exposes the same state via aria-description.
    entry.append(chip, remove, tip);
    const view = { entry, chip, tip, label, remove, item: null, host: null };
    // Read the latest state when clicked: events can arrive while the mouse
    // is pressed, including a new task for a previously completed agent.
    chip.addEventListener("click", () => view.host.onSelect?.(view.item));
    remove.addEventListener("click", () => {
      if (!remove.disabled && view.item.status === "completed") view.host.onDismiss?.(view.item);
    });
    return view;
  }

  function renderChips(container, items, viewing, host = {}) {
    if (!container) return viewing;
    const t = host.t || ((key) => key);
    const nextView = viewing && items.some((item) => same(viewing, item))
      ? items.find((item) => same(viewing, item))
      : null;
    // Preserve buttons across streaming updates, keeping hover, keyboard
    // focus and a pointer press intact until the matching release/click.
    const available = new Set((chipViews.get(container) || []).filter(view => view.entry.parentNode === container));
    const next = [];
    container.classList.toggle("hidden", items.length === 0);
    container.setAttribute("role", "list");
    container.setAttribute("aria-label", t("Subagents"));
    for (const item of items) {
      const view = [...available].find(candidate => same(candidate.item, item, true)) || createChipView(container.ownerDocument);
      available.delete(view);
      next.push(view);
      view.item = item;
      view.host = host;
      const { entry, chip, tip, label, remove } = view;
      const active = same(nextView, item);
      const entryClass = `chat-subagent-entry is-${item.status}${active ? " is-active" : ""}`;
      const chipClass = `chat-subagent hover-relief is-${item.status}${active ? " is-active" : ""}`;
      if (entry.className !== entryClass) entry.className = entryClass;
      if (chip.className !== chipClass) chip.className = chipClass;
      chip.setAttribute("aria-pressed", String(active));
      const title = displayTitle(item, t);
      if (label.textContent !== title) label.textContent = title;
      const state = item.resolution ? t("Task resolved") : statusText(item.status, t);
      if (tip.textContent !== state) tip.textContent = state;
      chip.setAttribute("aria-description", state);
      chip.title = `${title}${item.type ? ` · ${item.type}` : ""} · ${state}`;
      chip.setAttribute("aria-label", `${t("Open subagent")}: ${title}`);
      remove.disabled = item.status !== "completed";
      remove.hidden = remove.disabled;
      remove.title = t(remove.disabled ? "Available when the subagent is completed" : "Remove subagent from view");
      remove.setAttribute("aria-label", `${remove.title}: ${title}`);
    }
    for (const view of available) view.entry.remove();
    for (const [index, view] of next.entries()) {
      const current = container.children[index] || null;
      if (current !== view.entry) container.insertBefore(view.entry, current);
    }
    chipViews.set(container, next);
    return nextView;
  }

  const api = { normalize, withoutMetadataAnswers, normalizeResolution, applyResolution, merge, collect, archive, archiveForChat, archivedCompleted, dismiss, idsOf, same, deleted, purge, displayTitle, statusText, normalizeSavedTitles, renderChips };
  if (typeof window === "object") window.YAAMChatSubagents = api;
  if (typeof module === "object") module.exports = api;
})();
