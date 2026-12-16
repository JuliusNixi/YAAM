(function () {
  function create({ input, clear, caseToggle, status, spinner, statusText, translate, onUpdate, onQuery, runningChats }) {
    if (!input) return null;
    const {contains, matchesIdentifier} = window.YAAMHistorySearchText;
    let items = [], versions = new Map(), query = "", ignoreCase = false, sequence = 0;
    let timer = 0, job = null, initial = false, error = "", partial = false, scanned = 0;
    const hits = new Set(), quick = new Set(), priority = new Set(), dirty = new Set(), targets = new Map(), sources = new Map();
    const live = new Map(), completed = new Set();
    function paint(reorder = false, filter = true) {
      clear.hidden = !input.value;
      spinner.hidden = !initial;
      status.hidden = !query;
      const count = `${Math.min(scanned, items.length)}/${items.length}`;
      statusText.textContent = error ? translate(error) : initial ? translate("Searching chats…") + " " + count
        : partial ? translate("Some chats could not be searched.") + " " + count : count;
      if (filter) onUpdate(reorder);
    }

    function preview() {
      quick.clear(); priority.clear();
      for (const item of items) {
        if (contains(item.title, query, ignoreCase) || matchesIdentifier(item.identifierLabel || item.identifier?.custom, query, ignoreCase)) {
          priority.add(item.id); quick.add(item.id);
        } else if ([item.provider, window.YAAMProviders?.labels?.[item.provider], item.model, item.effort, item.id]
            .some(text => contains(text, query, ignoreCase))) quick.add(item.id);
      }
    }

    function receive(result) {
      if (!query || !job || result?.requestId !== job.requestId || result.cancelled) return;
      if (result.ok === false) {
        error = result.errorKey || "Could not search chat history.";
        initial = false; job = null; paint(); schedule(); return;
      }
      if (job.delta && !result.done) return;
      const filter = job.delta || result.done || result.ids?.length !== hits.size;
      if (job.delta) {
        for (const id of job.chatIds) { hits.delete(id); targets.delete(id); }
      }
      for (const id of result.ids || []) hits.add(id);
      for (const [id, target] of result.targets || []) targets.set(id, target);
      for (const [id, children] of result.childSources || []) {
        sources.set(id, [...new Set([...(sources.get(id) || []), ...children])]);
      }
      if (!job.delta) scanned = result.scanned || 0;
      partial = result.errors > 0;
      if (result.done) {
        for (const {id, source, state} of job.retired) {
          if (live.get(id)?.get(source) === state) live.get(id).delete(source);
        }
        for (const id of job.chatIds) if (versions.has(id)) completed.add(id);
        job = null; initial = false; scanned = completed.size;
      }
      paint(false, filter); schedule();
    }

    function run(delta) {
      timer = 0;
      const chatIds = delta ? [...dirty] : items.map(item => item.id);
      const running = runningChats?.() || [];
      if (!delta) seedStreams(running);
      const runningIds = running.map(item => item.id);
      dirty.clear();
      const requestId = "history-" + ++sequence;
      const retired = chatIds.flatMap(id => [...(live.get(id) || [])]
        .filter(([,state]) => state.saved).map(([source, state]) => ({id, source, state})));
      job = {requestId, chatIds, delta, retired};
      const payload = {query, ignoreCase, requestId, chatIds, runningIds};
      if (delta) {
        const related = new Set(chatIds);
        payload.childSources = [];
        for (const id of related) {
          const children = sources.get(id);
          if (!children) continue;
          payload.childSources.push([id, children]);
          for (const child of children) related.add(child);
        }
      }
      Promise.resolve(window.YAAM.searchChatHistory(payload)).then(result => receive(result || {requestId, ok:false}),
        () => receive({requestId, ok:false}));
    }
    function schedule() {
      if (!query || job || timer || !dirty.size) return;
      timer = setTimeout(() => run(true), 220);
    }
    function refresh(id) {
      if (!query || !id) return;
      dirty.add(id);
      schedule();
    }

    function liveHit(id) {
      for (const state of live.get(id)?.values() || []) if (state.hit) return state;
    }

    function streamState(id, message, target) {
      if (!live.has(id)) live.set(id, new Map());
      const streams = live.get(id), source = target?.chatId || id;
      let state = streams.get(source);
      if (state?.message !== message) {
        state = {message, target, tail: "", hit: false};
        streams.set(source, state);
      }
      return state;
    }

    function append(id, message, value, answer, target) {
      if (!query) return;
      const state = streamState(id, message, target);
      if (!answer) { state.tail = ""; state.boundary = true; return; }
      if (state.seed && !state.boundary && state.prefix.length < query.length * 2) {
        state.prefix += value.slice(0, query.length * 2 - state.prefix.length);
      }
      const text = state.tail + value;
      state.tail = text.slice(-query.length * 2);
      if (!state.hit && contains(text, query, ignoreCase)) {
        state.hit = true;
        if (!initial) paint();
      }
    }

    function seedStreams(running) {
      for (const {id, message, target} of running) {
        if (!message?.content || !window.YAAM.renderContent) continue;
        const state = streamState(id, message, target);
        const source = message.content;
        state.seed = true; state.prefix = ""; state.tail = ""; state.boundary = false;
        // Parse the existing open turn once. Buffer only enough public text
        // to find a match crossing the snapshot boundary while parsing.
        Promise.resolve(window.YAAM.renderContent({op: "transcript", source, options: {sourceRanges:true}})).then(reply => {
          if (live.get(id)?.get(target?.chatId || id) !== state) return;
          const chunks = reply?.value || [];
          const last = chunks.at(-1);
          const suffix = last?.type === "md" && last.sourceRange?.end === source.length ? last.text.slice(-query.length * 2) : "";
          state.hit ||= chunks.some(chunk => chunk.type === "md" && contains(chunk.text, query, ignoreCase))
            || contains(suffix + state.prefix, query, ignoreCase);
          if (!state.boundary) state.tail = (suffix + state.tail).slice(-query.length * 2);
          state.seed = false; state.prefix = "";
          if (state.hit && !initial) paint();
        }).catch(() => { state.seed = false; });
      }
    }

    function start() {
      clearTimeout(timer); timer = 0; job = null; ++sequence;
      window.YAAM?.cancelChatHistorySearch?.();
      query = input.value;
      hits.clear(); targets.clear(); sources.clear(); dirty.clear(); live.clear(); completed.clear(); quick.clear(); priority.clear();
      initial = Boolean(query); partial = false; error = ""; scanned = 0;
      if (query) {
        preview(); timer = setTimeout(() => run(false), 120);
      }
      onQuery?.(); paint(true);
    }

    input.addEventListener("input", start);
    input.addEventListener("keydown", event => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault(); event.stopPropagation(); input.value = ""; start();
    });
    clear.addEventListener("click", () => { input.value = ""; start(); input.focus(); });
    caseToggle?.addEventListener("click", () => {
      ignoreCase = !ignoreCase; caseToggle.setAttribute("aria-pressed", String(ignoreCase)); start(); input.focus();
    });
    const unsubscribe = window.YAAM?.onChatHistorySearchProgress?.(receive);
    return {
      get active() { return Boolean(query); }, get busy() { return initial; },
      get query() { return query; }, get ignoreCase() { return ignoreCase; },
      primary: id => priority.has(id),
      target: id => quick.has(id) ? null : targets.get(id) || liveHit(id)?.target,
      includes: id => !query || hits.has(id) || quick.has(id) || (!initial && Boolean(liveHit(id))),
      append, refresh,
      replace(id, message, target) {
        if (!query) return;
        live.get(id)?.delete(target?.chatId || id);
        seedStreams([{id, message, target}]);
        refresh(id);
        paint();
      },
      setCatalog(value) {
        items = value;
        const next = new Map();
        let changed = false;
        for (const item of items) {
          const version = JSON.stringify([item.cacheVersion, item.updatedAt, item.lastMessageAt, item.title, item.identifierLabel, item.provider, item.model, item.effort]);
          next.set(item.id, version);
          if (version !== versions.get(item.id)) {
            changed = true;
            if (query) refresh(item.id);
          }
        }
        for (const id of versions.keys()) if (!next.has(id)) {
          hits.delete(id); targets.delete(id); dirty.delete(id); live.delete(id); sources.delete(id); completed.delete(id); changed = true;
        }
        versions = next;
        if (!initial) scanned = completed.size;
        if (query && changed) {
          const previous = new Set(priority);
          preview();
          paint(priority.size !== previous.size || [...priority].some(id => !previous.has(id)));
        }
      },
      saved(id, running, source) {
        if (!query) return;
        if (source !== id && !(sources.get(id) || []).includes(source)) sources.set(id, [...(sources.get(id) || []), source]);
        const state = live.get(id)?.get(source);
        if (state && (!running || state.message.status !== "running")) state.saved = true;
        refresh(id);
      },
      destroy() { clearTimeout(timer); query = ""; job = null; unsubscribe?.(); window.YAAM?.cancelChatHistorySearch?.(); },
    };
  }
  window.YAAMChatHistorySearch = { create };
})();
