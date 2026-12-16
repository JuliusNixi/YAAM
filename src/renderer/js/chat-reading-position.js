/* Per-conversation reading anchors, independent of drafts and LLM context. */
(() => {
  function valid(value) {
    return value?.version === 1 && Number.isFinite(value.scrollTop) && value.scrollTop >= 0 &&
      typeof value.atBottom === "boolean";
  }

  function messageKey(message) {
    const source = `${message.role}:${String(message.content || "").slice(0, 256)}`;
    let hash = 2166136261;
    for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
    return `${message.role}:${(hash >>> 0).toString(16)}`;
  }

  function create({ root, thread, jumpButton, getChat, getBinding, canSave = () => true, onError = () => {} }) {
    let active = false;
    let position = null;
    let suspended = 0;
    let frame = 0;
    let saveTimer = 0;
    let intentTimer = 0;
    let interacting = false;
    let appliedTop = null;
    let saved = "";
    let saving = Promise.resolve();
    let failed = false;
    let stopped = false;
    const lifetime = new AbortController();
    const visible = () => active && root.isConnected && thread.clientHeight > 0 && thread.getClientRects().length > 0;

    function updateJumpButton() {
      if (jumpButton) jumpButton.hidden = !visible() || thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 24;
    }

    function anchors() {
      const chat = getChat();
      const indices = new Map((chat?.messages || []).map((message, index) => [message, index]));
      const seen = new Set();
      const result = [];
      for (const element of thread.children) {
        const binding = getBinding(element);
        if (!binding || binding.owner !== chat) continue;
        const index = indices.get(binding.message);
        if (index === undefined) continue;
        const start = window.YAAMChatTimeline?.range(binding.view)?.start || 0;
        const identity = `${index}:${start}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        result.push({ element, index, key: messageKey(binding.message) + (start ? `:${start}` : "") });
      }
      return result;
    }

    function remember(next) {
      position = next;
      const chat = getChat();
      if (chat && canSave()) chat.readingPosition = next;
    }

    function capture() {
      // Inside a render (or after destruction) nothing is measured: reading
      // layout between DOM writes forces a reflow of the whole transcript.
      if (suspended || stopped) return position;
      updateJumpButton();
      if (!visible()) return position;
      // A render may temporarily shorten a bubble while its previews reload.
      // Do not save our own clamped scroll as a new reading position on the
      // next streaming frame. Only actual navigation replaces that anchor.
      if (position && appliedTop !== null && Math.abs(thread.scrollTop - appliedTop) < 1) return position;
      const top = thread.getBoundingClientRect().top;
      const items = anchors();
      const anchor = items.find(item => item.element.getBoundingClientRect().bottom > top + 1) || items.at(-1);
      const next = {
        version: 1,
        scrollTop: Math.max(0, thread.scrollTop),
        atBottom: thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 24,
        ...(anchor ? { anchor: { index: anchor.index, key: anchor.key,
          offset: top - anchor.element.getBoundingClientRect().top } } : {}),
      };
      remember(next);
      return next;
    }

    function flush({ captureCurrent = true } = {}) {
      clearTimeout(saveTimer);
      if (captureCurrent) capture();
      const chat = getChat();
      if (!position || !chat?.messages?.length || !canSave() || !window.YAAM?.saveChatReadingPosition) return saving;
      const snapshot = JSON.parse(JSON.stringify(position));
      const signature = JSON.stringify(snapshot);
      saving = saving.then(async () => {
        if (signature === saved || !canSave()) return;
        try {
          const result = await window.YAAM.saveChatReadingPosition(chat.id, snapshot);
          if (!result?.ok) throw new Error("Could not save reading position.");
          if (!result.missing) saved = signature;
          failed = false;
        } catch {
          if (!failed) { failed = true; onError("Could not save reading position."); }
        }
      });
      return saving;
    }

    function saveSoon() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => { void flush({ captureCurrent: false }); }, 200);
    }

    function apply(force = false) {
      if (suspended || stopped || (!force && interacting) || !visible()) return;
      const state = position;
      let target = thread.scrollHeight;
      if (state && !state.atBottom) {
        target = state.scrollTop;
        if (state.anchor && Number.isInteger(state.anchor.index)) {
          const items = anchors();
          const matching = items.filter(item => item.key === state.anchor.key);
          const anchor = matching.sort((a, b) => Math.abs(a.index - state.anchor.index) - Math.abs(b.index - state.anchor.index))[0]
            || items.find(item => item.index >= state.anchor.index) || items.at(-1);
          if (anchor && Number.isFinite(state.anchor.offset)) {
            const bounds = anchor.element.getBoundingClientRect();
            // Reopened disclosures can be shorter; keep the anchor in view.
            // Retain the original saved offset for previews that load later.
            const offset = Math.min(state.anchor.offset, Math.max(0, bounds.height - 2));
            target = thread.scrollTop + bounds.top - thread.getBoundingClientRect().top + offset;
          }
        }
      }
      thread.scrollTop = Math.max(0, target);
      appliedTop = thread.scrollTop;
      if (!state) { capture(); saveSoon(); }
      updateJumpButton();
    }

    function scheduleRestore() {
      // apply() checks visibility in the frame; measuring here as well forced
      // a layout for every resize/mutation notification.
      if (frame || suspended || stopped || !active) return;
      frame = requestAnimationFrame(() => { frame = 0; apply(); });
    }

    const resize = new ResizeObserver(scheduleRestore);
    // Observe new messages only. Re-observing every message after each
    // mutation (each streamed chunk) re-measured the whole transcript.
    let observed = new WeakSet();
    function unobserveAll() { resize.disconnect(); observed = new WeakSet(); }
    function observe() {
      if (!active) { unobserveAll(); return; }
      if (suspended) return;
      if (!observed.has(thread)) { resize.observe(thread); observed.add(thread); }
      for (const child of thread.children) if (!observed.has(child)) { resize.observe(child); observed.add(child); }
    }
    const mutations = new MutationObserver(records => {
      for (const record of records) {
        if (record.target !== thread) continue;
        for (const node of record.removedNodes) if (observed.has(node)) { resize.unobserve(node); observed.delete(node); }
      }
      observe(); scheduleRestore();
    });
    mutations.observe(thread, { childList: true, subtree: true });

    function intent() {
      if (!visible() || suspended) return;
      interacting = true;
      appliedTop = null;
      clearTimeout(intentTimer);
      intentTimer = setTimeout(() => {
        interacting = false;
        capture();
        saveSoon();
      }, 120);
    }
    const options = { passive: true, signal: lifetime.signal };
    thread.addEventListener("wheel", intent, options);
    thread.addEventListener("touchstart", intent, options);
    root.addEventListener("pointerdown", intent, options);
    // Keys inside the composer edit the draft. They are not transcript navigation
    // and must not measure every message after each pause.
    root.addEventListener("keydown", (event) => {
      if (event.target?.closest?.("input, textarea, select, [contenteditable='true']")) return;
      intent();
    }, options);
    thread.addEventListener("scroll", () => {
      updateJumpButton();
      if (!visible() || suspended || stopped) return;
      if (appliedTop !== null && Math.abs(thread.scrollTop - appliedTop) < 1) return;
      appliedTop = null;
      capture();
      saveSoon();
    }, options);

    return {
      capture,
      flush,
      visible,
      beforeRender() { capture(); suspended++; },
      afterRender() {
        suspended = Math.max(0, suspended - 1);
        // Nested renders (a batch of hydrations) restore once, at the end.
        if (suspended) return;
        observe(); apply(true); scheduleRestore();
      },
      hold() { suspended++; },
      release() { suspended = Math.max(0, suspended - 1); observe(); },
      show() {
        if (!active) {
          const stored = getChat()?.readingPosition;
          position = valid(stored) ? JSON.parse(JSON.stringify(stored)) : null;
        }
        active = true;
        observe();
        apply();
        scheduleRestore();
      },
      followBottom() {
        remember({ version: 1, scrollTop: thread.scrollTop, atBottom: true });
        interacting = false;
        apply();
        saveSoon();
      },
      navigate() { appliedTop = null; capture(); saveSoon(); },
      hide() {
        capture();
        active = false;
        updateJumpButton();
        interacting = false;
        clearTimeout(intentTimer);
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        unobserveAll();
        return flush({ captureCurrent: false });
      },
      destroy() {
        const result = this.hide();
        stopped = true;
        lifetime.abort();
        unobserveAll();
        mutations.disconnect();
        return result;
      },
    };
  }
  window.YAAMChatReadingPosition = { create };
})();
