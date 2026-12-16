/* Asynchronous preparation of chat rendering. The engine renders messages
 * through the asynchronous IPC ahead of time — the reading window of recent
 * chats listed in the history, the window of a chat being opened, the
 * messages just beyond the viewport of an open chat — so that displaying them
 * finds every result in the renderer cache (markdown.js) instead of waiting on
 * the synchronous IPC. It never touches the page DOM or any chat state; a
 * prediction that misses only means the usual synchronous render later. */
(() => {
  const MAX_IN_FLIGHT = 4;
  const queue = [];
  let active = 0;
  function drain() {
    while (active < MAX_IN_FLIGHT && queue.length) {
      const job = queue.shift();
      active++;
      job().finally(() => { active--; drain(); });
    }
  }
  function schedule(op, source, options) {
    return new Promise(resolve => {
      queue.push(() => Promise.resolve(window.YAAMMarkdown.prefetch(op, source, options)).then(resolve, () => resolve(false)));
      drain();
    });
  }

  // The engine requests that showing a saved message makes (see fillUser and
  // fillAssistant in chat.js).
  const LINK_SKIP = "a, [data-output-link], mark, code, pre";
  function requests(message) {
    const out = [];
    if (!message || typeof message !== "object" || message.status === "running") return out;
    if (message.role === "assistant") {
      const range = window.YAAMChatTimeline?.range?.(message);
      out.push(["output", String(message.content || ""), { groupActivity: true, indexOffsets: range?.indexes }]);
    } else if (message.role === "user" && typeof window.YAAMChatMentions?.render === "function") {
      const holder = document.createElement("div");
      try { window.YAAMChatMentions.render(holder, String(message.content || ""), message.attachments || [], { quoteBlocks: true }); }
      catch { return out; }
      const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.textContent && !node.parentElement?.closest(LINK_SKIP)) out.push(["links", node.textContent, {}]);
      }
    }
    return out;
  }

  // Resolves true when every result is ready (false on a failure or after
  // `timeout` ms, when given). Never rejects.
  function prepare(messages, { timeout = 0 } = {}) {
    if (typeof window.YAAMMarkdown?.prefetch !== "function" || !window.YAAMRenderCache) return Promise.resolve(true);
    const jobs = [];
    for (const message of messages || []) {
      for (const [op, source, options] of requests(message)) {
        if (!window.YAAMRenderCache.has(op, source, options)) jobs.push(schedule(op, source, options));
      }
    }
    if (!jobs.length) return Promise.resolve(true);
    const done = Promise.all(jobs).then(results => results.every(Boolean));
    if (!timeout) return done;
    let timer;
    return Promise.race([done, new Promise(resolve => { timer = setTimeout(() => resolve(false), timeout); })])
      .finally(() => clearTimeout(timer));
  }

  // The messages a chat shows first when opened, as chat.js hydrates them.
  function initialWindow(chat) {
    const messages = Array.isArray(chat?.messages) ? chat.messages : [];
    const windowApi = window.YAAMChatThreadWindow;
    if (!windowApi || !messages.length) return [];
    const position = chat.readingPosition;
    const anchor = Number.isSafeInteger(position?.anchor?.index) ? position.anchor.index : -1;
    let heavy = false;
    try { heavy = windowApi.retainedBytes(chat.messages, 4 * 1024 * 1024) >= 4 * 1024 * 1024; } catch { /* estimate only */ }
    const indices = windowApi.initialHydration(messages.length, { atBottom: !position || position.atBottom !== false, anchorIndex: anchor, heavy });
    return [...indices].sort((a, b) => a - b).map(index => messages[index]).filter(Boolean);
  }

  window.YAAMChatRenderPrefetch = Object.freeze({ prepare, requests, initialWindow });
})();
