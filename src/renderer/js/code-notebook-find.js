/* Notebook-wide source search. Index cell strings, not Monaco instances: an
 * offscreen cell participates without mounting its editor or rendering output. */
(() => {
  "use strict";
  const searches = new Set(), LIMIT = 10000;
  const tr = (key, vars) => t(key, vars);
  function highlight() {
    const all = new Highlight(), current = new Highlight(); current.priority = 1;
    for (const search of searches) for (const item of search.ranges) {
      all.add(item.range); if (item.current) current.add(item.range);
    }
    CSS.highlights.set("YAAM-notebook-find", all);
    CSS.highlights.set("YAAM-notebook-find-current", current);
  }
  function expression(query) { return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu"); }
  function offsets(text, query, limit = LIMIT) {
    if (!query) return [];
    const result = [], re = expression(query); let match;
    while (result.length < limit && (match = re.exec(text))) result.push({ start: match.index, end: match.index + match[0].length });
    return result;
  }
  // Preserve the rendered Markdown. Only syntax/URLs absent from the preview
  // need a temporary source view; ordinary text is highlighted in place.
  function previewMatches(record, query) {
    const nodes = [], walker = document.createTreeWalker(record.preview, NodeFilter.SHOW_TEXT, {
      acceptNode(node) { return node.parentElement.closest('script, style, button, svg, math, .katex-mathml, [hidden]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; },
    });
    let node, text = "";
    while ((node = walker.nextNode())) { nodes.push({ node, start: text.length, end: text.length + node.length }); text += node.data; }
    let cursor = 0;
    return offsets(text, query).flatMap(match => {
      while (cursor < nodes.length && nodes[cursor].end <= match.start) cursor++;
      const first = nodes[cursor]; let last = cursor;
      while (last < nodes.length && nodes[last].end < match.end) last++;
      if (!first || !nodes[last]) return [];
      return rangeWithOffsets(first, nodes[last], match);
    });
  }
  function rangeWithOffsets(first, last, match) {
    return new StaticRange({ startContainer: first.node, startOffset: match.start - first.start,
      endContainer: last.node, endOffset: match.end - last.start });
  }
  function create({ monaco, bar, scroll, records, prepare, showSource, restoreSource, revealCell, onClose }) {
    const input = bar.querySelector('.code-find-input'), count = bar.querySelector('.code-find-count');
    const previous = bar.querySelector('.code-find-prev'), next = bar.querySelector('.code-find-next');
    const events = new AbortController(), state = { ranges: [] }; searches.add(state);
    const listen = (node, name, fn) => node.addEventListener(name, fn, { signal: events.signal });
    let matches = [], byKey = new Map(), previews = new Map(), selected = -1, timer = 0, transient = null, limited = false, painting = false;
    const rangeFor = (record, match) => {
      const start = record.model.getPositionAt(match.start), end = record.model.getPositionAt(match.end);
      return new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column);
    };
    function paint() {
      if (painting) return;
      painting = true; state.ranges = []; previews.clear();
      for (const record of records()) {
        const found = bar.hidden ? [] : byKey.get(record.entry.key) || [];
        if (record.editor) {
          record.findMarks ||= record.editor.createDecorationsCollection();
          record.findMarks.set(found.map(match => ({ range: rangeFor(record, match), options: {
            className: match === matches[selected] ? 'code-find-match-current' : 'code-find-match', inlineClassName: 'code-find-text',
            stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
          } })));
        }
        if (found.length && record.cellType === 'markdown' && record.rendered && !record.preview.hidden) {
          const ranges = previewMatches(record, input.value);
          if (ranges.length === found.length) {
            previews.set(record.entry.key, ranges);
            ranges.forEach((range, index) => state.ranges.push({ range, current: found[index] === matches[selected] }));
          }
        }
      }
      highlight(); painting = false;
    }
    function restore() {
      const record = transient; transient = null;
      if (record?.root.isConnected) restoreSource(record);
    }
    function show() {
      const match = matches[selected]; if (!match) return;
      if (transient?.entry.key !== match.key) restore();
      const record = Array.from(records()).find(record => record.entry.key === match.key); if (!record) return;
      revealCell(match.key); prepare(record); paint();
      const found = byKey.get(match.key), preview = previews.get(match.key)?.[found.indexOf(match)];
      let rect;
      if (preview) {
        for (let node = preview.startContainer.parentElement; node && node !== record.preview; node = node.parentElement) if (node.tagName === 'DETAILS') node.open = true;
        const range = document.createRange(); range.setStart(preview.startContainer, preview.startOffset); range.setEnd(preview.endContainer, preview.endOffset);
        rect = range.getBoundingClientRect();
      } else {
        if (record.host.hidden) { transient = record; showSource(record); }
        const editor = record.ensureEditor(), range = rangeFor(record, match);
        editor.layout(); editor.revealRangeInCenter(range, monaco.editor.ScrollType.Immediate); paint();
        const host = record.host.getBoundingClientRect(), top = host.top + editor.getTopForLineNumber(range.startLineNumber) - editor.getScrollTop();
        rect = { top, bottom: top + editor.getOption(monaco.editor.EditorOption.lineHeight) };
      }
      const viewport = scroll.getBoundingClientRect();
      if (rect.top < viewport.top || rect.bottom > viewport.bottom) scroll.scrollTop += (rect.top + rect.bottom - viewport.top - viewport.bottom) / 2;
    }
    function paintCount() {
      count.textContent = input.value && !matches.length ? tr('No results') : `${matches.length ? selected + 1 : 0} / ${matches.length}${limited ? '+' : ''}`;
      count.setAttribute('aria-label', tr('Match {current} of {total}', { current: matches.length ? selected + 1 : 0, total: matches.length }));
      previous.disabled = next.disabled = matches.length < 2;
    }
    function refresh({ reset = false, reveal = false } = {}) {
      clearTimeout(timer); timer = 0;
      if (bar.hidden) return;
      const old = matches[selected]; matches = []; byKey = new Map();
      for (const record of records()) {
        const found = offsets(window.YAAMNotebook.source(record.entry.cell.source), input.value, LIMIT + 1 - matches.length).map(item => ({ ...item, key: record.entry.key }));
        byKey.set(record.entry.key, found); matches.push(...found);
        if (matches.length > LIMIT) break;
      }
      limited = matches.length > LIMIT;
      if (limited) { const last = matches.pop(); byKey.get(last.key).pop(); }
      const retained = !reset && old ? matches.findIndex(match => match.key === old.key && match.start === old.start) : -1;
      selected = matches.length ? reset ? 0 : retained >= 0 ? retained : Math.max(0, Math.min(selected, matches.length - 1)) : -1;
      if (!matches.length) restore();
      paint(); if (reveal) show(); paintCount();
    }
    function close({ focus = true } = {}) {
      clearTimeout(timer); timer = 0;
      if (bar.hidden) return;
      bar.hidden = true; restore(); matches = []; byKey.clear(); selected = -1; paint();
      if (focus) onClose();
    }
    function step(direction) {
      if (timer) refresh();
      if (!matches.length) return;
      selected = (selected + direction + matches.length) % matches.length; show(); paintCount();
    }
    listen(input, 'input', () => { clearTimeout(timer); timer = setTimeout(() => refresh({ reset: true, reveal: true }), 120); });
    listen(bar, 'keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      else if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); step(event.shiftKey ? -1 : 1); }
    });
    listen(previous, 'click', () => step(-1)); listen(next, 'click', () => step(1));
    listen(bar.querySelector('.code-find-close'), 'click', () => close());
    return {
      open() { bar.hidden = false; refresh(); input.focus(); input.select(); }, close, paint,
      keepSource(record) { if (transient === record) transient = null; },
      refresh() { if (!bar.hidden) { clearTimeout(timer); timer = setTimeout(() => refresh(), 120); } },
      dispose() { close({ focus: false }); events.abort(); searches.delete(state); highlight(); bar.remove(); },
    };
  }
  window.YAAMNotebookFind = Object.freeze({ create });
})();
