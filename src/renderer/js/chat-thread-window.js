(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatThreadWindow = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const RECENT = 24;
  const ANCHOR_RADIUS = 10;
  const SMALL = 48;
  // Heavy transcripts (a few very large messages) must not hydrate every bubble
  // at once even when the message count is small: building that much DOM is what
  // freezes a chat switch. Hydrate a tighter window and let scrolling fill the
  // rest through the same IntersectionObserver used for large-count chats.
  const RECENT_HEAVY = 8;
  const ANCHOR_RADIUS_HEAVY = 4;
  const HYDRATE_MARGIN = 1400;
  const DEHYDRATE_MARGIN = 3600;

  function previewText(message) {
    const source = message?.role === "assistant"
      ? (message.answerText || message.content || "")
      : (message?.content || (message?.attachments || []).map(item => item.name || item.path || "").join(" "));
    return String(source).replace(/\s+/g, " ").trim().slice(0, 280);
  }

  function estimateHeight(message) {
    const source = String(message?.answerText || message?.content || "");
    const attachments = message?.attachments?.length || 0;
    return Math.min(420, 52 + Math.ceil(source.length / 140) * 18 + attachments * 36);
  }

  function initialHydration(count, { atBottom = true, anchorIndex = -1, heavy = false, recent, radius } = {}) {
    recent = recent ?? (heavy ? RECENT_HEAVY : RECENT);
    radius = radius ?? (heavy ? ANCHOR_RADIUS_HEAVY : ANCHOR_RADIUS);
    const hydrate = new Set();
    if (!Number.isSafeInteger(count) || count <= 0) return hydrate;
    if (count <= SMALL && !heavy) {
      for (let index = 0; index < count; index++) hydrate.add(index);
      return hydrate;
    }
    const start = atBottom || !Number.isSafeInteger(anchorIndex) || anchorIndex < 0
      ? Math.max(0, count - recent) : Math.max(0, Math.min(count - 1, anchorIndex) - radius);
    const end = atBottom || !Number.isSafeInteger(anchorIndex) || anchorIndex < 0
      ? count : Math.min(count, Math.min(count - 1, anchorIndex) + radius + 1);
    for (let index = start; index < end; index++) hydrate.add(index);
    if (Number.isSafeInteger(anchorIndex) && anchorIndex >= 0) {
      for (let index = Math.max(0, anchorIndex - radius); index <= Math.min(count - 1, anchorIndex + radius); index++) {
        hydrate.add(index);
      }
    }
    hydrate.add(count - 1);
    return hydrate;
  }

  function distance(entry, root) {
    if (entry.bottom < root.top) return root.top - entry.bottom;
    if (entry.top > root.bottom) return entry.top - root.bottom;
    return 0;
  }

  function retainedBytes(value, limit = Infinity) {
    // Conservative payload accounting without copying/stringifying transcripts.
    // Stop early once a pane cannot fit; shared object references count once.
    const pending = [value], seen = new Set();
    let bytes = 0;
    while (pending.length && bytes <= limit) {
      const item = pending.pop();
      if (typeof item === "string") bytes += item.length * 2 + 16;
      else if (item && typeof item === "object" && !seen.has(item)) {
        seen.add(item); bytes += 64;
        for (const key in item) if (Object.hasOwn(item, key)) {
          bytes += key.length * 2 + 16;
          pending.push(item[key]);
        }
      } else bytes += 8;
    }
    return bytes;
  }

  return { RECENT, ANCHOR_RADIUS, SMALL, RECENT_HEAVY, ANCHOR_RADIUS_HEAVY, HYDRATE_MARGIN, DEHYDRATE_MARGIN,
    previewText, estimateHeight, initialHydration, distance, retainedBytes };
});
