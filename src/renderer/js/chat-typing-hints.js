(function (root, factory) {
  const api = factory(typeof module === "object" && module.exports ? require("../../shared/provider-catalog") : root.YAAMProviders);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatTypingHints = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (providers) {
  const DELAY_MS = 4000;
  function configuration(settings) {
    const value = settings?.typingHints;
    if (!value?.enabled || !providers.has(value.provider)
      || settings?.connectors?.[value.provider] !== "connected"
      || typeof value.model !== "string" || !value.model.trim()
      || typeof value.effort !== "string" || !value.effort.trim()) return null;
    const timeoutMinutes = value.timeoutMinutes ?? 120;
    if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) return null;
    return { provider: value.provider, model: value.model, effort: value.effort, timeoutMinutes };
  }

  function contextKey(payload) {
    // Draft characters vary on every keystroke; everything that can change
    // their meaning or authorized context must invalidate cached predictions.
    return JSON.stringify([payload?.conversationId, payload?.typingContextPrompt,
      payload?.historyVersion, payload?.messageDeletionVersion, payload?.subagentDeletionVersion,
      payload?.subagentSummaries || [], payload?.attachments || [], payload?.kb || [],
      payload?.chatTargets || [], payload?.chatMentionTargets || [], payload?.tasks || [], payload?.typingConversation || []]);
  }

  // Compare immutable strings by identity/value instead of serializing and
  // parsing whole transcripts on every key, paint and ResizeObserver callback.
  // The selected fields mirror buildPrompt/collectSubagentSummaries; DOM state
  // and unrelated persisted metadata never enter this snapshot.
  function contextRevision() {
    let previous = [], revision = 0;
    return ({ conversation, entry, contacts, historyVersion }) => {
      const next = [conversation, historyVersion];
      const append = value => {
        if (Array.isArray(value)) { next.push(value.length); for (const item of value) append(item); }
        else if (value && typeof value === "object") {
          const keys = Object.keys(value).sort(); next.push(keys.length);
          for (const key of keys) { next.push(key); append(value[key]); }
        } else next.push(value);
      };
      append([entry, contacts, conversation?.compaction, conversation?.correspondence,
        conversation?.messageDeletionVersion, conversation?.subagentDeletionVersion, conversation?.tasks,
        conversation?.dismissedSubagents, conversation?.deletedSubagents]);
      for (const message of conversation?.messages || []) {
        next.push(message, message.role, message.kind, message.status, message.content, message.answerText,
          message.promptText, message.contextAnswer);
        append([message.attachments, message.kb, message.chatTargets, message.quotes]);
        for (const item of message.subagents || []) {
          next.push(item);
          for (const field of ["id", "title", "titleSource", "status", "input", "output", "answerText", "failureReason",
            "taskSummary", "resultSummary", "activitySummary", "continuationId"]) next.push(item[field]);
          append([item.aliases, item.resolution, item.hidden, item.archived, item.archivedAt]);
        }
        next.push(null);
      }
      if (next.length !== previous.length || next.some((value, index) => value !== previous[index])) {
        previous = next; ++revision;
      }
      return revision;
    };
  }

  function continuation(text, draft) {
    if (typeof text !== "string") return "";
    let value = text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
    if (draft && value.startsWith(draft)) value = value.slice(draft.length);
    // Some providers return the complete last word despite the suffix policy.
    // Remove its already typed part, including when a leading space was added.
    const partial = draft?.match(/[\p{L}\p{M}]{3,}$/u)?.[0];
    const word = value.trimStart().match(/^[\p{L}\p{M}]+/u)?.[0];
    if (partial && word?.startsWith(partial) && word.length > partial.length)
      value = value.trimStart().slice(partial.length);
    // Completing a word and volunteering extra qualifications in the same
    // Tab can leave more work than typing the word by hand.
    if (/[\p{L}\p{M}]$/u.test(draft) && /^[\p{L}\p{M}]/u.test(value))
      value = value.match(/^[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*(?:\.[\p{L}\p{N}]+)*/u)[0];
    return value.trim() ? value.slice(0, 1600) : "";
  }

  function characters(before, after) {
    const a = Array.from(before), b = Array.from(after);
    const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; --i) for (let j = b.length - 1; j >= 0; --j)
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    const segments = [];
    const push = (kind, text) => {
      if (segments.at(-1)?.kind === kind) segments.at(-1).text += text;
      else segments.push({ kind, text });
    };
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { push("same", a[i++]); ++j; }
      else if (j < b.length && (i === a.length || table[i][j + 1] > table[i + 1][j])) push("insert", b[j++]);
      else push("remove", a[i++]);
    }
    return segments;
  }

  function findWord(draft, word, occurrence) {
    // Match whole words, not substrings in other words, file names or tags.
    // A repeated word needs an explicit occurrence to avoid guessing its anchor.
    if (occurrence !== undefined && (!Number.isSafeInteger(occurrence) || occurrence < 1)) return -1;
    let found = -1, count = 0;
    for (let i = draft.indexOf(word); i >= 0; i = draft.indexOf(word, i + word.length)) {
      const end = i + word.length;
      const left = draft.slice(Math.max(0, i - 3), i), right = draft.slice(end, end + 3);
      if (/[\p{L}\p{M}\p{N}_/@\\\x60]$/u.test(left) || /^[\p{L}\p{M}\p{N}_/\\@\x60]/u.test(right) ||
        /[\p{L}\p{N}_]\.$/u.test(left) || /^\.[\p{L}\p{N}_]/u.test(right)) continue;
      if (occurrence !== undefined) {
        if (++count === occurrence) return i;
      } else {
        if (found >= 0) return -1;
        found = i;
      }
    }
    return found;
  }

  function buildSuggestion(draft, edits, suffix, caret) {
    if (!edits.length && !suffix) return null;
    const segments = [];
    let cursor = 0, corrected = "", offset = caret;
    for (const edit of edits) {
      segments.push({ kind: "same", text: draft.slice(cursor, edit.start) }, ...edit.segments);
      corrected += draft.slice(cursor, edit.start) + edit.after;
      if (edit.end <= caret) offset += edit.after.length - (edit.end - edit.start);
      cursor = edit.end;
    }
    corrected += draft.slice(cursor);
    segments.push({ kind: "same", text: draft.slice(cursor) });
    const replacement = corrected.slice(0, offset) + suffix + corrected.slice(offset);
    return replacement !== draft ? { replacement, suffix, edits, segments, caret } : null;
  }

  function suggestion(text, draft, caret = draft.length) {
    let value;
    if (typeof text !== "string" || !Number.isSafeInteger(caret) || caret < 0 || caret > draft.length) return null;
    if (text.trimStart().startsWith("{")) {
      try { value = JSON.parse(text); } catch { return null; }
      if (!value || typeof value.continuation !== "string" || !Array.isArray(value.corrections)) return null;
    } else value = { continuation: text, corrections: [] };
    const edits = [];
    for (const edit of value.corrections.slice(0, 4)) {
      const before = edit?.old, after = edit?.new;
      if (typeof before !== "string" || typeof after !== "string" || before === after ||
        !/^[\p{L}\p{M}'’\-]{1,80}$/u.test(before) || !/^[\p{L}\p{M}'’\-]{1,80}$/u.test(after)) continue;
      const start = findWord(draft, before, edit.occurrence), end = start + before.length;
      if (start < 0 || edits.some(item => start < item.end && end > item.start)) continue;
      const segments = characters(before, after);
      const changed = segments.filter(item => item.kind !== "same").reduce((count, item) => count + Array.from(item.text).length, 0);
      if (changed > Math.min(8, Math.max(2, Math.ceil(before.length / 2)))) continue;
      edits.push({ start, end, after, segments });
    }
    edits.sort((a, b) => a.start - b.start);
    const left = draft.slice(0, caret), right = draft.slice(caret);
    let suffix = continuation(value.continuation, left);
    if (edits.some(edit => edit.start < caret && caret < edit.end)) suffix = "";
    if (/\s$/u.test(left)) suffix = suffix.trimStart();
    // Do not duplicate existing right-hand text or a space on either side.
    if (right && suffix.endsWith(right)) suffix = suffix.slice(0, -right.length);
    else if (right && suffix) {
      // Some providers complete the whole word even with its ending
      // already on the right, followed by more text or punctuation.
      const ending = right.match(/^(?:[ \t]+[\p{L}\p{M}\p{N}]+|(?:\.[\p{L}\p{N}]+)+|[\p{L}\p{M}\p{N}]+)/u)?.[0];
      if (ending && suffix.endsWith(ending)) suffix = suffix.slice(0, -ending.length);
    }
    if (/^\s/u.test(right)) suffix = suffix.trimEnd();
    return buildSuggestion(draft, edits, suffix, caret);
  }

  function rebase(hint, before, after, caret = after.length) {
    // Only rebase compatible new typing at the original insertion site.
    if (!hint || hint.edits.length || caret <= hint.caret ||
      after.slice(caret) !== before.slice(hint.caret) ||
      !after.startsWith(before.slice(0, hint.caret))) return null;
    const typed = after.slice(hint.caret, caret);
    if (!hint.suffix.startsWith(typed)) return null;
    return buildSuggestion(after, [], hint.suffix.slice(typed.length), caret);
  }

  function mappedCaret(edit, caret) {
    if (caret <= edit.start) return caret;
    if (caret >= edit.end) return caret + edit.after.length - (edit.end - edit.start);
    let original = edit.start, mapped = edit.start;
    for (const part of edit.segments) {
      // A replacement is rendered as removal followed by insertion. At
      // their shared boundary the inserted letters precede the caret.
      if (part.kind === "insert") mapped += part.text.length;
      else {
        const used = Math.min(caret - original, part.text.length);
        if (part.kind === "same") mapped += used;
        original += used;
        if (used < part.text.length) break;
      }
    }
    return mapped;
  }

  function acceptFirst(hint, draft, caret) {
    if (!hint) return null;
    const first = hint.edits[0];
    const insert = hint.suffix && (!first || hint.caret <= first.start);
    const edit = insert ? { start: hint.caret, end: hint.caret, after: hint.suffix } : first;
    const replacement = draft.slice(0, edit.start) + edit.after + draft.slice(edit.end);
    // Keep original positions instead of matching the remaining words again:
    // accepting one correction can introduce another occurrence of a later word.
    const delta = edit.after.length - (edit.end - edit.start);
    const rest = (insert ? hint.edits : hint.edits.slice(1)).map(item =>
      ({ ...item, start: item.start + delta, end: item.end + delta }));
    const remaining = buildSuggestion(replacement, rest, insert ? "" : hint.suffix, mappedCaret(edit, hint.caret));
    if (remaining) remaining.predictionId = hint.predictionId;
    return { ...edit, replacement, caret: mappedCaret(edit, caret), remaining };
  }

  function create({ input, layer, start, request, stop, activity, setup, followup, subscribe, contextKey: getContextKey,
    usable = () => true, delay = DELAY_MS }) {
    if (!input || !layer || !start || !request || !stop) return null;
    const doc = input.ownerDocument;
    const view = doc.defaultView;
    const lifetime = new AbortController();
    const prefix = doc.createElement("span");
    const suffix = doc.createElement("span");
    const tail = doc.createElement("span");
    const cursor = doc.createElement("span");
    cursor.className = "chat-typing-hint-caret";
    suffix.className = "chat-typing-hint-text";
    const mirror = doc.createElement("div");
    mirror.className = "chat-typing-hint-mirror";
    mirror.append(prefix, cursor, suffix, tail);
    layer.replaceChildren(mirror);
    layer.hidden = true;
    let active = false, destroyed = false, composing = false;
    let configKey = "", sessionId = "", ready = false, starting = false;
    let epoch = 0, revision = 0, timer = 0, setupTimer = 0, lastInputAt = 0;
    let inflight = false, due = false, lastRequested = null;
    let offeredDraft = "", offered = null;
    const cache = new Map();
    let prediction = null, contextVersion = 0, contextSnapshot, nativeContext = null;
    let accepting = false, dormant = false, scheduledCaret = -1;
    let savedMinHeight = null;
    const cacheKey = (draft, caret) => caret + ":" + draft;
    function remember(draft, caret, hint) {
      if (draft.length > 16000) return;
      const key = cacheKey(draft, caret);
      cache.delete(key);
      cache.set(key, hint);
      if (cache.size > 24) cache.delete(cache.keys().next().value);
    }
    const listen = (target, event, fn, options = {}) => target.addEventListener(event, fn, { ...options, signal: lifetime.signal });
    const eligible = () => active && !destroyed && !composing && usable() &&
      doc.activeElement === input && !input.disabled && !input.readOnly && input.value.trim() &&
      input.selectionStart === input.selectionEnd;

    function clear() {
      offeredDraft = "";
      offered = null;
      layer.hidden = true;
      if (savedMinHeight !== null) {
        input.style.minHeight = savedMinHeight;
        savedMinHeight = null;
      }
      input.parentElement?.classList.remove("has-typing-corrections");
      prefix.textContent = suffix.textContent = tail.textContent = "";
    }
    function paintSegments() {
      prefix.replaceChildren();
      tail.replaceChildren();
      const append = (container, kind, text) => {
        if (!text) return;
        const node = doc.createElement("span");
        node.className = "chat-typing-hint-" + kind;
        node.textContent = text;
        container.append(node);
      };
      let offset = 0;
      for (const {kind, text} of offered.segments) {
        if (kind === "insert") {
          append(offset <= offered.caret ? prefix : tail, kind, text);
          continue;
        }
        const split = Math.max(0, offered.caret - offset);
        append(prefix, kind, text.slice(0, split));
        append(tail, kind, text.slice(split));
        offset += text.length;
      }
    }
    function paint() {
      if (!offered) return;
      if (synchronizeContext()) { schedule(); return; }
      if (offeredDraft !== input.value || offered.caret !== input.selectionStart || !eligible()) { clear(); return; }
      const style = view.getComputedStyle(input);
      for (const property of ["font", "fontSize", "fontFamily", "fontWeight", "fontStyle", "fontVariant", "lineHeight",
        "letterSpacing", "wordSpacing", "textIndent", "textTransform", "tabSize", "direction", "textAlign",
        "paddingTop", "paddingRight", "paddingBottom", "paddingLeft"]) mirror.style[property] = style[property];
      layer.style.width = `${input.clientWidth}px`;
      const inline = offered.edits.length > 0 || offered.caret < offeredDraft.length;
      if (inline) paintSegments();
      else { prefix.textContent = offeredDraft; tail.textContent = ""; }
      cursor.hidden = !inline;
      suffix.textContent = offered.suffix;
      layer.hidden = false;
      // The textarea sizes itself from committed text. A wrapped suggestion
      // needs room too, otherwise its last line can be completely invisible.
      const height = mirror.offsetHeight;
      const limit = parseFloat(style.maxHeight) || input.clientHeight;
      if (savedMinHeight !== null && height < input.clientHeight) {
        input.style.minHeight = savedMinHeight;
        savedMinHeight = null;
      }
      const expand = Math.min(height, limit);
      if (expand > input.clientHeight) {
        if (savedMinHeight === null) savedMinHeight = input.style.minHeight;
        input.style.minHeight = expand + "px";
      }
      layer.style.height = input.clientHeight + "px";
      const atEnd = offered.caret === offeredDraft.length && input.scrollTop + input.clientHeight >= input.scrollHeight - 1;
      const scroll = atEnd ? Math.max(input.scrollTop, height - input.clientHeight) : input.scrollTop;
      const masked = inline || savedMinHeight !== null || scroll !== input.scrollTop;
      if (masked && !inline) {
        paintSegments();
        cursor.hidden = false;
      }
      input.parentElement?.classList.toggle("has-typing-corrections", masked);
      mirror.style.transform = "translate(" + -input.scrollLeft + "px, " + -scroll + "px)";
    }
    function suppressPending() {
      ++revision;
      due = false;
      clearTimeout(timer);
      timer = 0;
    }
    function invalidate() {
      suppressPending();
      clear();
    }
    function dismiss() {
      if (prediction) prediction.dismissed = true;
      scheduledCaret = -1;
      lastInputAt = 0;
      invalidate();
    }
    function synchronizeContext() {
      if (!active || !getContextKey) return false;
      const next = getContextKey();
      if (next === contextSnapshot) return false;
      contextSnapshot = next;
      ++contextVersion;
      cache.clear();
      lastRequested = null;
      invalidate();
      return true;
    }
    function release() {
      ++epoch;
      invalidate();
      clearTimeout(setupTimer);
      setupTimer = 0;
      const previous = sessionId;
      sessionId = "";
      scheduledCaret = -1;
      lastInputAt = 0;
      ready = starting = inflight = false;
      lastRequested = null;
      cache.clear();
      prediction = null;
      nativeContext = null;
      if (previous) void Promise.resolve(stop({ sessionId: previous })).catch(() => {});
    }
    async function begin() {
      if (!active || sessionId || destroyed) return;
      synchronizeContext();
      const context = contextVersion;
      const version = ++epoch;
      const id = view.crypto.randomUUID();
      sessionId = id;
      starting = true;
      try {
        const payload = await setup();
        // Preparing legacy context is asynchronous. Closing/changing the pane
        // while it is being parsed must never start a late provider session.
        if (version !== epoch || !active || destroyed) return;
        if (synchronizeContext() || context !== contextVersion) {
          sessionId = ""; starting = false;
          setupTimer = setTimeout(() => { setupTimer = 0; void begin(); }, delay);
          schedule();
          return;
        }
        const result = await start({ ...payload, sessionId: id, draft: input.value });
        if (version !== epoch || !active || destroyed) return;
        starting = false;
        if (!result?.ok || (result.sessionId && result.sessionId !== id)) {
          // Keep this pane dormant until another edit. Never keep touching
          // a session id which the host has already discarded.
          release();
          dormant = true;
          return;
        }
        if (result.reuseContext && getContextKey) nativeContext = context;
        ready = true;
        if (due) void predict();
      } catch {
        if (version === epoch) { release(); dormant = true; }
      }
    }
    function receive(text, pending) {
      if (synchronizeContext()) { schedule(); return; }
      if (!pending || pending.dismissed || pending.epoch !== epoch || pending.context !== contextVersion) return;
      const next = suggestion(text, pending.draft, pending.caret);
      // A provider may stream valid JSON and later finish with a rejected or
      // empty response. Retract that prediction instead of leaving its early
      // proposal visible after the authoritative result was discarded.
      if (!next && offered?.predictionId === pending.id) clear();
      if (next) next.predictionId = pending.id;
      remember(pending.draft, pending.caret, next);
      if (!eligible()) return;
      const caret = input.selectionStart;
      const candidate = pending.revision === revision && input.value === pending.draft && pending.caret === caret
        ? next : rebase(next, pending.draft, input.value, caret);
      if (!candidate) return;
      candidate.predictionId = pending.id;
      offered = candidate;
      offeredDraft = input.value;
      if (offeredDraft !== pending.draft) { due = false; clearTimeout(timer); timer = 0; }
      paint();
    }
    const unsubscribe = subscribe?.(update => {
      if (update?.sessionId === sessionId && update.sessionEnded) { release(); dormant = true; return; }
      if (update?.sessionId === sessionId && prediction?.draft === update.draft &&
        prediction.id === update.predictionId) receive(update.text, prediction);
    });
    async function predict() {
      if (synchronizeContext()) { schedule(); return; }
      if (!eligible() || !ready || inflight || !due || scheduledCaret !== input.selectionStart) return;
      const draft = input.value, caret = input.selectionStart, version = epoch, stamp = revision, id = sessionId;
      due = false;
      lastInputAt = 0;
      const key = cacheKey(draft, caret);
      if (lastRequested === key) return;
      inflight = true;
      lastRequested = key;
      const pending = { id: view.crypto.randomUUID(), draft, caret, epoch: version, revision: stamp, context: contextVersion };
      prediction = pending;
      try {
        const payload = nativeContext === pending.context ? { reuseContext: true } : await followup?.() || {};
        if (version !== epoch || !active || destroyed) return;
        if (pending.dismissed || !eligible()) { lastRequested = null; return; }
        if (synchronizeContext() || pending.context !== contextVersion || input.value !== draft || input.selectionStart !== caret) {
          lastRequested = null;
          schedule();
          return;
        }
        const result = await request({ ...payload, sessionId: id, predictionId: pending.id, draft, caret });
        if (version !== epoch) return;
        if (result?.sessionEnded) { release(); dormant = true; return; }
        if (!result?.ok) return;
        if (nativeContext !== null) nativeContext = pending.context;
        receive(result.text, pending);
      } catch { /* Hints never replace the draft or surface background errors. */ }
      finally {
        if (version === epoch) {
          inflight = false;
          prediction = null;
          if (due) void predict();
        }
      }
    }
    function schedule() {
      if (!active || accepting) return;
      // A context change drops the previous suggestion. Rebase only a hint that
      // still belongs to this conversation, and keep it painted while the user
      // types through it instead of clearing the field on every character.
      const contextChanged = synchronizeContext();
      const previous = contextChanged ? null : offered;
      const previousDraft = contextChanged ? "" : offeredDraft;
      if (!eligible()) { invalidate(); return; }
      scheduledCaret = input.selectionStart;
      const cached = contextChanged ? null : (cache.get(cacheKey(input.value, scheduledCaret)) ||
        rebase(previous, previousDraft, input.value, scheduledCaret));
      if (cached) {
        if (!cached.predictionId) cached.predictionId = previous?.predictionId;
        suppressPending();
        offeredDraft = input.value;
        offered = cached;
        paint();
        return;
      }
      invalidate();
      // Context, layout and focus events must not restart a pending four
      // second pause measured from the last real keystroke.
      if (!lastInputAt) lastInputAt = Date.now();
      const afterPause = () => {
        timer = 0;
        if (!eligible() || input.selectionStart !== scheduledCaret) return;
        const remaining = delay - (Date.now() - lastInputAt);
        if (remaining > 0) { timer = setTimeout(afterPause, remaining); return; }
        due = true;
        void predict();
      };
      timer = setTimeout(afterPause, Math.max(0, delay - (Date.now() - lastInputAt)));
    }
    function accept(event) {
      if (event.defaultPrevented || event.key !== "Tab" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey
        || event.isComposing || event.keyCode === 229 || !eligible() || offeredDraft !== input.value || !offered) return;
      if (synchronizeContext()) { schedule(); return; }
      if (input.selectionStart !== offered.caret) { dismiss(); return; }
      event.preventDefault();
      const previous = input.value, next = acceptFirst(offered, previous, input.selectionStart);
      const { start: from, end, after: text } = next;
      const scrollTop = input.scrollTop, scrollLeft = input.scrollLeft;
      accepting = true;
      dismiss();
      input.setSelectionRange(from, end);
      // Chromium's editing command preserves the textarea's native Undo stack.
      let inserted = false;
      try { inserted = doc.execCommand("insertText", false, text); } catch { /* Fallback for other renderers. */ }
      if (!inserted || input.value === previous) {
        input.setRangeText(text, from, end, "end");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      input.setSelectionRange(next.caret, next.caret);
      input.scrollTop = scrollTop; input.scrollLeft = scrollLeft;
      accepting = false;
      if (input.value === next.replacement && next.remaining) {
        offered = next.remaining; offeredDraft = input.value;
        scheduledCaret = next.caret;
        remember(offeredDraft, next.caret, offered);
        paint();
      }
      touch();
    }
    function touch() {
      if (!active || destroyed) return;
      dormant = false;
      if (!sessionId) { void begin(); return; }
      void Promise.resolve(activity?.({ sessionId })).catch(() => {});
    }
    listen(input, "input", () => {
      if (!accepting && active) { lastInputAt = Date.now(); touch(); schedule(); }
    });
    listen(input, "keydown", event => {
      accept(event);
      if (event.key === "Escape") { if (offered) event.preventDefault(); dismiss(); }
      else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Enter"].includes(event.key)) dismiss();
    });
    listen(input, "compositionstart", () => { composing = true; dismiss(); });
    listen(input, "compositionend", () => {
      composing = false;
      // The composer and mention editors clear their own IME state in the
      // same dispatch; wait until those listeners have also finished.
      queueMicrotask(schedule);
    });
    listen(input, "blur", dismiss);
    listen(input, "pointerdown", dismiss);
    listen(input, "focus", schedule);
    function checkSelection() {
      if (!active || accepting || scheduledCaret < 0) return;
      if (!eligible() || input.selectionStart !== scheduledCaret) dismiss();
    }
    listen(input, "click", checkSelection);
    listen(input, "scroll", paint, { passive: true });
    listen(doc, "selectionchange", checkSelection);
    const resize = new view.ResizeObserver(paint);
    resize.observe(input);

    return {
      update(isActive, settings) {
        const config = configuration(settings);
        const nextKey = config ? JSON.stringify(config) : "";
        const nextActive = Boolean(isActive && config && !destroyed);
        if (!nextActive || configKey !== nextKey) { release(); dormant = false; }
        configKey = nextKey;
        const wasActive = active;
        active = nextActive;
        if (active && !sessionId && !dormant) { void begin(); schedule(); }
        else if (active && !wasActive) schedule();
      },
      clear: dismiss,
      contextChanged() { ++contextVersion; cache.clear(); lastRequested = null; clear(); schedule(); },
      refreshContext() { if (synchronizeContext()) schedule(); },
      paint,
      hide() { active = false; dormant = false; release(); },
      destroy() { if (destroyed) return; active = false; release(); destroyed = true; lifetime.abort(); resize.disconnect(); unsubscribe?.(); },
      get pending() { return starting || inflight; },
    };
  }
  return { DELAY_MS, configuration, contextKey, contextRevision, continuation, suggestion, rebase, acceptFirst, create };
});
