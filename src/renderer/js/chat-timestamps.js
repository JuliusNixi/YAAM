(() => {
  // When a message was sent, and when each reasoning or tool block of a
  // response began. The renderer records the instants; the chat JSON keeps
  // them (`sentAt` on every message, `blocks` on an assistant message); the
  // thread shows block times when the pointer rests on the block.
  const THINK = "<<<YAAM_THINK>>>";
  const TOOL = "<<<YAAM_TOOL:";
  const FENCE = "```";
  // Longer than any marker: text closer to the end may still be a marker's head.
  const LOOKBACK = 24;

  function createScan(blocks = []) {
    const counts = { thinking: 0, tool: 0 };
    for (const block of blocks) counts[block.kind] = Math.max(counts[block.kind] || 0, block.index + 1);
    return { cursor: 0, fence: false, counted: 0, counts, blocks };
  }

  // Marks the start of every reasoning or tool block as the transcript streams
  // in, counting exactly like the transcript parser: a marker inside a fenced
  // code block or escaped with a backslash is text, not a block. Only the part
  // of the text that can no longer change is consumed; `final` consumes it all.
  function scanBlocks(state, text, at = new Date().toISOString(), final = false) {
    const added = [];
    const stable = final ? text.length : Math.max(state.cursor, text.length - LOOKBACK);
    let i = state.cursor;
    while (i < stable) {
      const fence = text.indexOf(FENCE, i);
      const thinking = text.indexOf(THINK, i);
      const tool = text.indexOf(TOOL, i);
      const candidates = [fence, thinking, tool].filter(index => index >= 0 && index < stable);
      if (!candidates.length) break;
      const next = Math.min(...candidates);
      if (next === fence) {
        if (next === 0 || text[next - 1] === "\n") state.fence = !state.fence;
        i = next + FENCE.length;
        continue;
      }
      const kind = next === thinking ? "thinking" : "tool";
      const escaped = next > 0 && text[next - 1] === "\\";
      if (!state.fence && !escaped && next >= state.counted) {
        const block = { kind, index: state.counts[kind]++, at };
        state.blocks.push(block);
        added.push(block);
        state.counted = next + 1;
      }
      i = next + (kind === "thinking" ? THINK : TOOL).length;
    }
    state.cursor = stable;
    return added;
  }

  function validTime(value) {
    if (typeof value !== "string" || !value || value.length > 64) return null;
    const time = Date.parse(value);
    return Number.isFinite(time) ? new Date(time) : null;
  }

  // "23 set 2026, 14:05" in the interface language: the date and the time to the minute.
  // One formatter per locale: toLocaleString built a new Intl.DateTimeFormat on
  // every call, and a long answer labels every reasoning/tool block on each
  // live update (over a second of work per turn).
  const SENT_AT = { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" };
  const formatters = new Map();
  function sentAtFormatter(locale) {
    const key = locale || "";
    let format = formatters.get(key);
    if (!format) {
      try { format = new Intl.DateTimeFormat(locale || undefined, SENT_AT); }
      catch { format = new Intl.DateTimeFormat(undefined, SENT_AT); }
      if (formatters.size >= 16) formatters.clear();
      formatters.set(key, format);
    }
    return format;
  }
  function formatSentAt(value, locale) {
    const date = validTime(value);
    if (!date) return "";
    return sentAtFormatter(locale).format(date);
  }

  function normalizeBlocks(value) {
    const seen = new Set();
    const blocks = [];
    for (const item of Array.isArray(value) ? value : []) {
      if (!item || typeof item !== "object" || !["thinking", "tool"].includes(item.kind)) continue;
      if (!Number.isSafeInteger(item.index) || item.index < 0 || !validTime(item.at)) continue;
      const key = `${item.kind}:${item.index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      blocks.push({ kind: item.kind, index: item.index, at: item.at });
    }
    return blocks;
  }

  // The `<time>` element for a recorded instant; null when the value is not a date.
  function timeElement(document, value, { locale, className = "chat-message-time", label = "" } = {}) {
    const text = formatSentAt(value, locale);
    if (!text) return null;
    const time = document.createElement("time");
    time.className = className;
    time.dateTime = new Date(value).toISOString();
    time.textContent = text;
    if (label) time.title = label;
    return time;
  }

  // Only recorded attribution is trustworthy: the composer may have changed
  // provider, model or effort since this answer was produced.
  function generationElement(document, message, { modelLabel = "Model", effortLabel = "Effort", unknownEffortLabel = "Not recorded", noEffortLabel = "Not applicable" } = {}) {
    if (message?.role !== "assistant") return null;
    const model = message.model || message.context?.model;
    // Older replies saved only context.model. Make their missing effort
    // explicit and distinguish it from a model without an effort setting.
    const effort = typeof message.effort === "string" ? (message.effort || noEffortLabel) : model ? unknownEffortLabel : "";
    if (!model && !effort) return null;
    const element = document.createElement("span");
    element.className = "chat-message-generation";
    element.textContent = [model && `${modelLabel}: ${model}`, effort && `${effortLabel}: ${effort}`].filter(Boolean).join(" · ");
    return element;
  }

  const api = { THINK, TOOL, LOOKBACK, createScan, scanBlocks, formatSentAt, normalizeBlocks, timeElement, generationElement };
  if (typeof window === "object") window.YAAMChatTimestamps = api;
  if (typeof module === "object") module.exports = api;
})();
