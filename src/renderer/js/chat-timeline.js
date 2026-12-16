/* Presentation cuts in a response never change its transcript or model context.
 * Persist only event anchors; views and caches belong to this renderer. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatTimeline = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sources = new WeakMap(), ranges = new WeakMap(), views = new WeakMap();
  const source = message => sources.get(message) || message;
  const range = message => ranges.get(message);
  const interruptsText = event => event.kind === "mail" || event.kind === "error" || event.kind === "terminal";

  function add(message, event, parse, { final = false } = {}) {
    const events = message.timeline ||= [];
    const previous = events.find(item => item.kind === event.kind && item.id === event.id);
    if (previous) return previous;
    const item = { after: (message.content || "").length, at: new Date().toISOString(), ...event };
    events.push(item);
    settle(message, parse, { final });
    return item;
  }

  function settle(message, parse, { final = false } = {}) {
    const pending = (message.timeline || []).filter(item => !Number.isSafeInteger(item.offset));
    if (!pending.length) return false;
    const text = message.content || "";
    const layout = parse(text, { timeline: true });
    let changed = false;
    for (const event of pending) {
      let boundary = layout?.boundaries?.find(offset => offset >= event.after);
      if (interruptsText(event)) {
        const literal = layout?.literalEnds?.find(offset => offset >= event.after);
        if (literal !== undefined && (boundary === undefined || literal < boundary)) boundary = literal;
        if (layout?.plainEnd && event.after === text.length) boundary = text.length;
      }
      if (Number.isSafeInteger(boundary) || final || layout?.idle) {
        event.offset = Number.isSafeInteger(boundary) ? boundary : text.length;
        changed = true;
      }
    }
    return changed;
  }

  function replace(message, text, parse) {
    const previous = message.content || "";
    if (!text.startsWith(previous) && message.timeline?.length) {
      let common = 0;
      while (common < previous.length && common < text.length && previous[common] === text[common]) common++;
      let retainedBoundary;
      for (const event of message.timeline) if ((event.offset ?? event.after) > common) {
        if (interruptsText(event) || Number.isSafeInteger(event.offset)) {
          // A replacement answer was written after the event. Only complete
          // protocol sections shared with the old version can precede it.
          if (retainedBoundary === undefined) {
            const layout = common ? parse?.(text.slice(0, common), { timeline: true }) : null;
            retainedBoundary = layout?.boundaries?.at(-1) ?? 0;
          }
          event.after = event.offset = retainedBoundary;
        } else {
          delete event.offset;
          event.after = Math.min(text.length, Math.max(common, event.after));
        }
      }
      views.delete(message);
    }
    message.content = text;
  }

  function fragment(message, start, end, tail, parse, live = tail) {
    let cache = views.get(message);
    if (!cache) views.set(message, cache = new Map());
    // Inside an unfinished tool the prefix keeps streaming while its spinner
    // sits below the notice. Reuse that empty view as the tool grows.
    const key = tail && !live ? "waiting" : start;
    let view = cache.get(key);
    if (!view) {
      view = {};
      cache.set(key, view);
      sources.set(view, message);
    }
    let indexes = ranges.get(view)?.indexes;
    if (!indexes) {
      indexes = { md: 0, thinking: 0, tool: 0 };
      if (start && key !== "waiting") for (const chunk of parse((message.content || "").slice(0, start)) || []) {
        if (Object.hasOwn(indexes, chunk.type)) indexes[chunk.type]++;
      }
    }
    for (const key of Object.keys(view)) delete view[key];
    Object.assign(view, message, { content: (message.content || "").slice(start, end),
      status: tail ? message.status : "complete" });
    delete view.answerText;
    delete view.error;
    if (start) delete view.attachments;
    ranges.set(view, { start, end, tail, live, indexes });
    return view;
  }

  function project(items, resolveEvent, parse, extraEvents = () => []) {
    const linked = new Set();
    const projections = new Map();
    const times = new Map();
    for (const message of items) {
      if (message.role !== "assistant") continue;
      const savedEvents = [...(message.timeline || []), ...extraEvents(message)];
      if (!savedEvents.length) continue;
      const events = savedEvents.map((event, order) => ({ event, order, at: Date.parse(event.at), item: resolveEvent(message, event) }))
        .filter(entry => entry.item);
      if (!events.length) continue;
      // Preserve capture order within a millisecond, including diagnostics.
      // If the reply was broadcast first, place its request immediately before it.
      const replies = new Map();
      for (const entry of events) {
        const transfer = entry.item.transfer;
        if (transfer?.replyTo) replies.set(transfer.replyTo, entry.order);
        else if (transfer && replies.has(transfer.id)) entry.order = replies.get(transfer.id) - 0.5;
      }
      events.sort((a, b) => a.at - b.at || a.order - b.order);
      const length = (message.content || "").length;
      const runningTail = message.status === "running" && events.some(({ event }) =>
        Number.isSafeInteger(event.offset) || interruptsText(event));
      const waiting = runningTail && length > 0 && !Number.isSafeInteger(events.at(-1).event.offset);
      // A late mailbox refresh can report an older event after a newer cut
      // was captured. Never let the older notice swallow the newer segment.
      let nextOffset = length;
      for (let i = events.length - 1; i >= 0; i--) {
        const offset = events[i].event.offset;
        if (Number.isSafeInteger(offset)) nextOffset = Math.min(nextOffset, offset);
        events[i].offset = nextOffset;
      }
      const projected = [];
      let start = 0;
      for (const { at, item, offset } of events) {
        if (offset > start && message.content.slice(start, offset).trim()) {
          const tail = offset === length && !runningTail;
          const part = fragment(message, start, offset, tail, parse, tail || (waiting && offset === length));
          const completed = Date.parse(message.sentAt);
          times.set(part, Number.isFinite(completed) ? Math.min(at, completed) : at);
          projected.push(part);
        }
        times.set(item, at);
        projected.push(item);
        linked.add(item);
        start = offset;
      }
      if (start < length || runningTail || (!length && message.status === "running")) {
        projected.push(fragment(message, start, length, true, parse, !waiting));
      }
      // Legacy final diagnostics have no event position.
      if (message.error && !events.some(({ event }) => event.kind === "error" && event.final)) {
        projected.push({ role: "timeline-event", kind: "error", error: message.error, message });
      }
      projections.set(message, projected);
    }
    const rows = items.flatMap(item => linked.has(item) ? [] : projections.get(item) || [item]);
    // Undated historical rows keep their position beside the preceding known
    // instant. A stable sort preserves transcript order for simultaneous rows.
    let previous = -Infinity, ordered = true;
    for (const item of rows) {
      const at = times.get(item) ?? (item.status === "running" ? Infinity
        : Date.parse(item.transfer?.createdAt || item.at || item.sentAt));
      if (at < previous) ordered = false;
      if (!Number.isNaN(at)) previous = at;
      times.set(item, previous);
    }
    return ordered ? rows : rows.sort((a, b) => times.get(a) - times.get(b));
  }

  return { add, settle, replace, project, source, range };
});
