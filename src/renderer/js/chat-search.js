(function () {
  const searches = new Set();
  const skip = "button, input, textarea, select, script, style, svg, math, iframe, [hidden], .hidden, .sr-only, [role='status'], .katex-mathml, .markdown-code-toolbar, .markdown-footnote-backref, .markdown-artifact-preview, .chat-error-title, time.chat-message-time, time.chat-block-time";
  const activity = ".chat-activity, .execution-thinking, .execution-tool, [data-chat-search-excluded]";
  const blocks = new Set(["DIV", "P", "PRE", "LI", "UL", "OL", "TABLE", "TR", "TD", "TH", "BLOCKQUOTE", "DETAILS", "SUMMARY", "SECTION", "H1", "H2", "H3", "H4", "H5", "H6"]);

  function paint() {
    if (!window.CSS?.highlights || !window.Highlight) return;
    const all = new Highlight(), current = new Highlight();
    current.priority = 1;
    for (const search of searches) {
      if (!search.visible()) continue;
      for (const match of search.matches()) all.add(match.range);
      const selected = search.selected();
      if (selected?.range) current.add(selected.range);
    }
    CSS.highlights.set("YAAM-chat-search", all);
    CSS.highlights.set("YAAM-chat-search-current", current);
  }

  function* searchableText(root, history = false) {
    let visited = 0;
    const runs = [];
    let parts = [], size = 0, last = "", segments = [], offset = 0;
    function write(value) {
      parts.push(value); size += value.length; last = value.at(-1);
    }
    function newline() {
      if (size && !/\s/.test(last)) write("\n");
    }
    function finishRun() {
      if (segments.length) runs.push({ text: parts.join(""), segments, offset });
      offset += size;
      parts = []; size = 0; last = "";
      segments = [];
    }
    function append(node, from = 0, to = node.length) {
      if (from >= to) return;
      segments.push({ node, from, start: size, end: size + to - from });
      write(from === 0 && to === node.length ? node.data : node.data.slice(from, to));
    }
    function* visitRawTranscript(node, source) {
      // A failed render or an old error record can show the original protocol
      // as plain text. Map only public source spans back to their DOM nodes.
      finishRun();
      const chunks = yield source;
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let leaf = walker.nextNode(), at = 0;
      for (const { type, sourceRange } of chunks) {
        if (type !== "md" || !sourceRange) continue;
        while (leaf && at < sourceRange.end) {
          append(leaf, Math.max(0, sourceRange.start - at), Math.min(leaf.length, sourceRange.end - at));
          if (at + leaf.length > sourceRange.end) break;
          at += leaf.length;
          leaf = walker.nextNode();
        }
        finishRun();
      }
    }
    function* visit(node) {
      if (++visited % 256 === 0) yield;
      if (node.nodeType === Node.TEXT_NODE) {
        append(node);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (!history && node.matches(".chat-parent-message-label, .chat-correspondence-permission")) return;
      if (node.matches(skip) && !(history && node.matches("button.chat-correspondence-contact"))) return;
      if (node.matches(activity + ", .chat-deferred-preview, .chat-message-excerpt, .chat-message-fold > summary")) { finishRun(); return; }
      if (node.matches(".chat-error-details, .chat-bubble-assistant .markdown-render-fallback, .chat-correspondence-content .markdown-render-fallback")) {
        const source = node.textContent;
        if (window.YAAMHistorySearchText.hasProtocol(source)) { yield* visitRawTranscript(node, source); return; }
      }
      // KaTeX's visible HTML is aria-hidden for screen readers, but is the
      // searchable visual formula. Its MathML duplicate is excluded above.
      if (node.getAttribute("aria-hidden") === "true" && !node.classList.contains("katex-html")) return;
      if (node.tagName === "BR") { write("\n"); return; }
      const block = blocks.has(node.tagName);
      if (block) newline();
      for (let child = node.firstChild; child; child = child.nextSibling) yield* visit(child);
      if (block) newline();
    }
    yield* visit(root);
    finishRun();
    return runs;
  }

  async function localRuns(root, signal) {
    const reader = searchableText(root);
    let next = reader.next(), deadline = performance.now() + 6;
    while (!next.done) {
      let chunks;
      if (typeof next.value === "string") {
        const response = await window.YAAM.renderContent({ op: "transcript", source: next.value, options: { sourceRanges: true } });
        chunks = response?.value || [];
      } else if (performance.now() >= deadline) {
        await scheduler.yield(); deadline = performance.now() + 6;
      }
      signal.throwIfAborted();
      next = reader.next(chunks);
    }
    return next.value;
  }

  function historyRuns(root) {
    const reader = searchableText(root, true);
    let next = reader.next();
    while (!next.done) next = reader.next(typeof next.value === "string"
      ? window.YAAMLlmOutput.parseTranscript(next.value, { sourceRanges: true }) : undefined);
    return next.value;
  }

  function findHistory(thread, query, pane, ignoreCase) {
    if (!query.trim()) return [];
    const matches = [];
    const roots = [...thread.querySelectorAll(".chat-bubble, .chat-error")];
    roots.push(...pane.querySelectorAll(".chat-pane-title, .chat-task-text, .chat-queue-text, .chat-search-metadata"));
    for (const root of roots) {
      if (root.closest(activity)) continue;
      for (const { text, segments, offset } of historyRuns(root)) {
        const hits = window.YAAMHistorySearchText.ranges(text, query, { ignoreCase, literal: true });
        let cursor = 0;
        for (const { start, end } of hits) {
          while (cursor < segments.length && segments[cursor].end <= start) cursor += 1;
          const first = segments[cursor];
          let lastIndex = cursor;
          while (lastIndex < segments.length && segments[lastIndex].end < end) lastIndex += 1;
          const last = segments[lastIndex];
          if (!first || !last || start < first.start || end > last.end) continue;
          // Immutable endpoints avoid the browser adjusting thousands of live
          // ranges whenever a streamed message or the transcript is replaced.
          const range = new StaticRange({
            startContainer: first.node, startOffset: first.from + start - first.start,
            endContainer: last.node, endOffset: last.from + end - last.start,
          });
          matches.push({ root, start: offset + start, range });
        }
      }
    }
    return matches;
  }

  function create({ root, thread, field, translate, onClose, onNavigate, prepareHistory, deferredContent, prepareMatch, hydrate, historyMetadata }) {
    const bar = field("chat-search"), input = field("chat-search-input"), count = field("chat-search-count");
    const previous = field("chat-search-prev"), next = field("chat-search-next"), closeButton = field("chat-search-close");
    if (!bar || !input || !count || !previous || !next || !closeButton) return null;
    let opened = false, destroyed = false, matches = [], selected = -1, timer = 0;
    const caseToggle = field("chat-search-ignore-case");
    const local = window.YAAMChatMessageSearch.create(thread, localRuns, deferredContent, activity);
    let history = false, ignoreCase = false, scanning = false, dirty = false, revision = 0;
    let pendingReveal = false;
    let followMatch = false, navigationFrame = 0;
    const metadata = document.createElement("div");
    metadata.className = "chat-search-metadata"; metadata.hidden = true;
    bar.after(metadata);
    const revealed = new Set();
    const events = new AbortController();
    const listen = (element, name, action, options = {}) => element.addEventListener(name, action, { ...options, signal: events.signal });
    const state = { visible: () => opened && root.isConnected, matches: () => matches.painted ? matches.painted(selected) : matches, selected: () => selected < 0 ? null : matches.at(selected) };
    searches.add(state);

    function restore() {
      for (const details of revealed) if (details.isConnected) details.open = false;
      revealed.clear();
    }

    function reveal(scroll) {
      restore();
      const match = selected < 0 ? null : matches.at(selected);
      if (!match || !root.isConnected) return;
      if (!match.range) {
        if (match.root.classList.contains("is-deferred") && (scroll || pendingReveal)) {
          pendingReveal = true;
          const version = revision, index = selected;
          prepareMatch(match.root).then(() => {
            if (version === revision && index === selected && pendingReveal && match.root.isConnected) hydrate(match.root);
          });
        }
        return;
      }
      scroll ||= pendingReveal;
      pendingReveal = false;
      let element = match.range.startContainer.parentElement;
      const parents = [];
      for (let node = element; node && thread.contains(node); node = node.parentElement) {
        if (node.tagName === "DETAILS" && !node.open) parents.push(node);
      }
      for (const details of parents.reverse()) { revealed.add(details); details.open = true; }
      if (!scroll) return;
      // Only the selected match needs a live range for scroll geometry.
      const range = document.createRange();
      range.setStart(match.range.startContainer, match.range.startOffset);
      range.setEnd(match.range.endContainer, match.range.endOffset);
      // First scroll nested code/tool containers, then just this transcript.
      // scrollIntoView would also scroll the workspace and neighboring panes.
      for (let node = element; node && node !== thread; node = node.parentElement) {
        const style = getComputedStyle(node);
        const rect = range.getBoundingClientRect(), box = node.getBoundingClientRect();
        if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight &&
            (rect.top < box.top || rect.bottom > box.bottom)) node.scrollTop += rect.top - box.top - node.clientHeight / 2;
        if (/(auto|scroll)/.test(style.overflowX) && node.scrollWidth > node.clientWidth &&
            (rect.left < box.left || rect.right > box.right)) node.scrollLeft += rect.left - box.left - node.clientWidth / 2;
      }
      const rect = range.getBoundingClientRect(), box = thread.getBoundingClientRect();
      if (thread.contains(element) && (rect.height || rect.width)) {
        thread.scrollTop += rect.top - box.top - Math.max(0, (thread.clientHeight - rect.height) / 2);
        // The selected match is now the reading place. Report it at once: a
        // restore frame can run before this scroll's event and move back.
        onNavigate?.();
      }
      // Minimum pane sizes can put part of the active pane outside the shared
      // workspace viewport. Reveal it only when the selected text or this pane's
      // search bar is offscreen (a classic scrollbar can cover the pane's edge);
      // neighboring conversations keep their own scroll positions unchanged.
      const workspace = root.closest("#chat-view");
      if (workspace) {
        const hit = range.getBoundingClientRect(), viewport = workspace.getBoundingClientRect(), pane = root.getBoundingClientRect();
        const barRect = bar.getBoundingClientRect();
        const outsideX = rect => rect.left < viewport.left || rect.right > viewport.left + workspace.clientWidth;
        if (hit.top < viewport.top || hit.bottom > viewport.top + workspace.clientHeight) {
          const target = pane.height <= workspace.clientHeight ? pane : hit;
          workspace.scrollTop += target.top - viewport.top - Math.max(0, (workspace.clientHeight - target.height) / 2);
        }
        if (outsideX(hit) || (pane.width <= workspace.clientWidth && outsideX(barRect))) {
          const target = pane.width <= workspace.clientWidth ? pane : hit;
          workspace.scrollLeft += target.left - viewport.left - Math.max(0, (workspace.clientWidth - target.width) / 2);
        }
      }
    }

    function updateCount() {
      const total = matches.length;
      count.textContent = input.value.trim() && !total ? translate("No results") : `${total ? selected + 1 : 0} / ${total}`;
      count.setAttribute("aria-label", translate("Match {current} of {total}").replace("{current}", String(total ? selected + 1 : 0)).replace("{total}", String(total)));
      previous.disabled = next.disabled = total < 2;
    }

    async function refresh(reset = false, scroll = false) {
      clearTimeout(timer); timer = 0;
      if (!opened || destroyed) return;
      const version = ++revision;
      dirty = false;
      if (history) prepareHistory?.(input.value, { ignoreCase });
      const labels = history && input.value.trim() ? (historyMetadata?.() || [])
        .filter(value => window.YAAMHistorySearchText.contains(value, input.value, ignoreCase)) : [];
      const label = [...new Set(labels)].join(" · ");
      if (metadata.textContent !== label) metadata.textContent = label;
      metadata.hidden = !label;
      let result = [];
      if (history) result = findHistory(thread, input.value, root, ignoreCase);
      else if (input.value.trim()) {
        scanning = true;
        count.setAttribute("aria-busy", "true");
        try { result = await local.scan(input.value, ignoreCase); }
        catch (error) {
          if (version !== revision || error.name === "AbortError") return;
          matches = []; selected = -1; restore(); paint();
          count.removeAttribute("aria-label");
          console.error("Chat search failed", error);
          count.textContent = translate("Could not search chat history.");
          previous.disabled = next.disabled = true;
          return;
        } finally {
          if (version === revision) { scanning = false; count.removeAttribute("aria-busy"); }
        }
        if (version !== revision) return;
      }
      const old = !reset && selected >= 0 ? matches.at(selected) : null;
      matches = result;
      const retained = old ? history ? matches.findIndex(match => match.root === old.root && match.start === old.start)
        : matches.indexOf(old) : -1;
      selected = matches.length ? reset ? 0 : retained >= 0 ? retained : Math.max(0, Math.min(selected, matches.length - 1)) : -1;
      reveal(scroll || followMatch);
      updateCount();
      paint();
      if (dirty) scheduleRefresh();
    }

    function scheduleRefresh() {
      if (!opened || !input.value.trim()) return;
      dirty = true;
      if (!scanning && !timer) timer = setTimeout(() => refresh(false, false), 70);
    }

    const observer = new MutationObserver(records => {
      for (const record of records) local.invalidate(record.target);
      scheduleRefresh();
    });

    function changeQuery() {
      ++revision;
      clearTimeout(timer);
      if (input.value.trim()) local.cancel(); else local.close();
      scanning = dirty = pendingReveal = false;
      count.removeAttribute("aria-busy");
      followMatch = history;
      matches = []; selected = -1;
      restore(); paint();
      if (history || !input.value.trim()) { refresh(true, true); return; }
      count.textContent = "…"; count.removeAttribute("aria-label"); count.setAttribute("aria-busy", "true");
      previous.disabled = next.disabled = true;
      timer = setTimeout(() => refresh(true, true), 60);
    }

    function step(direction) {
      if (history && timer) refresh(false, false);
      if (!matches.length) return;
      selected = (selected + direction + matches.length) % matches.length;
      followMatch = history;
      reveal(true);
      updateCount();
      paint();
    }

    function close({ focus = true } = {}) {
      opened = false;
      ++revision; local.close(); scanning = dirty = pendingReveal = false;
      count.removeAttribute("aria-busy");
      followMatch = false;
      cancelAnimationFrame(navigationFrame); navigationFrame = 0;
      clearTimeout(timer); timer = 0;
      observer.disconnect();
      restore();
      matches = []; selected = -1;
      bar.hidden = true;
      metadata.hidden = true;
      root.classList.remove("is-searching");
      paint();
      if (focus && root.isConnected) onClose?.();
    }

    listen(input, "input", changeQuery);
    listen(caseToggle, "click", () => {
      ignoreCase = !ignoreCase;
      caseToggle.setAttribute("aria-pressed", String(ignoreCase));
      changeQuery();
      input.focus();
    });
    listen(input, "keydown", event => {
      if (event.isComposing) return;
      if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); step(event.shiftKey ? -1 : 1); }
    });
    listen(previous, "click", () => step(-1));
    listen(next, "click", () => step(1));
    listen(closeButton, "click", () => close());
    // Hydrating a distant hit changes the heights above it over several
    // frames. Follow that match until the person navigates on their own.
    for (const name of ["wheel", "touchstart", "pointerdown"]) listen(root, name, () => { followMatch = false; }, { passive: true });
    listen(thread, "keydown", () => { followMatch = false; });
    // A deliberate disclosure toggle belongs to the user and is not undone
    // when closing search. Search itself never rewrites message text or HTML.
    function ownToggle(event) {
      if (event.type === "keydown" && !["Enter", " "].includes(event.key)) return;
      const summary = event.target.closest?.("summary");
      if (summary?.parentElement.tagName === "DETAILS") revealed.delete(summary.parentElement);
    }
    listen(thread, "click", ownToggle, { capture: true });
    listen(thread, "keydown", ownToggle, { capture: true });

    return {
      get isOpen() { return opened; },
      containsMatch: element => opened && (history ? matches.some(match => element.contains(match.root)) : selected >= 0 && matches.at(selected)?.root === element),
      refresh: scheduleRefresh,
      isTemporaryOpen: node => revealed.has(node),
      open(options = {}) {
        if (destroyed || !root.isConnected) return;
        if (opened && !history && !options.history && typeof options.query !== "string") {
          input.focus(); input.select(); return;
        }
        if (typeof options.query === "string") input.value = options.query;
        const wasLocal = opened && !history;
        local.cancel(); ++revision; scanning = dirty = pendingReveal = false;
        observer.disconnect();
        history = options.history === true;
        ignoreCase = history ? options.ignoreCase === true : wasLocal && ignoreCase;
        caseToggle.setAttribute("aria-pressed", String(ignoreCase));
        matches = []; selected = -1;
        followMatch = history;
        opened = true; bar.hidden = false; root.classList.add("is-searching");
        input.placeholder = translate("Search this chat");
        for (const button of [caseToggle, previous, next, closeButton]) {
          button.title = translate(button.dataset.i18nAria);
          button.setAttribute("aria-label", button.title);
        }
        observer.observe(thread, { childList: true, characterData: true, subtree: true });
        if (history) for (const element of root.querySelectorAll(".chat-pane-title, .chat-tasks, .chat-queue")) observer.observe(element, { childList: true, characterData: true, subtree: true });
        refresh(typeof options.query === "string", true);
        cancelAnimationFrame(navigationFrame);
        if (history) navigationFrame = requestAnimationFrame(() => { navigationFrame = 0; refresh(false, true); });
        input.focus(); input.select();
      },
      onKeyDown(event) {
        if (!opened || event.defaultPrevented || event.isComposing || event.key !== "Escape") return false;
        event.preventDefault(); event.stopPropagation(); close(); return true;
      },
      close,
      destroy() { close({ focus: false }); destroyed = true; events.abort(); metadata.remove(); searches.delete(state); paint(); },
    };
  }
  window.YAAMChatSearch = { create };
})();
