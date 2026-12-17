/* Shared chat terminals. Only a card in the reading window owns an xterm.
 * The PTY and its chronological stream live in the project worker. */
(() => {
  "use strict";
  const icons = {
    terminal: "m4 5 6 5-6 5m8 0h5",
    stop: "M5 5h10v10H5z",
    start: "M6 4v12l10-6z",
    history: "M3 9a7 7 0 1 1 1 5M3 4v5h5m2-3v4l3 2",
    expand: "M3 8V3h5m4 0h5v5m0 4v5h-5m-4 0H3v-5",
    fold: "m5 8 5 5 5-5",
    back: "m12 5-5 5 5 5",
    next: "m8 5 5 5-5 5",
    add: "M10 4v12M4 10h12",
    close: "M5 5l10 10M5 15 15 5",
  };
  function el(tag, name, text) {
    const node = document.createElement(tag);
    node.className = "chat-terminal-" + name;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function label(element, text) {
    element.title = text;
    element.setAttribute("aria-label", text);
  }
  function button(action, icon, click) {
    const node = el("button", "button");
    node.type = "button";
    node.dataset.terminalAction = action;
    if (icons[icon]) {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      const path = document.createElementNS(svg.namespaceURI, "path");
      svg.setAttribute("viewBox", "0 0 20 20");
      svg.setAttribute("aria-hidden", "true");
      path.setAttribute("d", icons[icon]);
      svg.append(path);
      node.append(svg);
    } else node.textContent = icon;
    node.addEventListener("click", click);
    return node;
  }
  // One dialog for the entire project window, outside the rerendered thread.
  const renameDialog = document.getElementById("chat-terminal-rename-dialog");
  const renameForm = document.getElementById("chat-terminal-rename-form");
  const renameInput = document.getElementById("chat-terminal-name");
  const renameMessage = document.getElementById("chat-terminal-rename-error");
  let editing;
  function renameError(key) {
    renameMessage.textContent = key ? t(key) : "";
    renameMessage.hidden = !key;
    renameInput.setAttribute("aria-invalid", String(!!key));
  }
  function renameBusy(busy) {
    for (const control of renameDialog.querySelectorAll("input,button")) control.disabled = busy;
    renameForm.setAttribute("aria-busy", String(busy));
  }
  function editName(record, opener, save) {
    if (renameDialog.open) return;
    editing = { record, opener, save };
    renameInput.value = record.title;
    renameBusy(false);
    renameError();
    renameDialog.showModal();
    renameInput.select();
  }
  renameInput.addEventListener("input", () => renameError());
  document.getElementById("chat-terminal-rename-cancel").addEventListener("click", () => renameDialog.close());
  renameDialog.addEventListener("cancel", event => { if (editing?.pending) event.preventDefault(); });
  renameDialog.addEventListener("close", () => {
    if (renameDialog.open) return;
    const opener = editing?.opener;
    editing = null;
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  });
  renameForm.addEventListener("submit", async event => {
    event.preventDefault();
    const state = editing;
    if (!state || state.pending) return;
    const title = renameInput.value.trim();
    if (!title) { renameError("Enter a terminal name."); renameInput.focus(); return; }
    state.pending = true;
    renameBusy(true);
    const result = await state.save(title);
    if (editing !== state || !renameDialog.open) return;
    state.pending = false;
    renameBusy(false);
    if (result.ok) renameDialog.close();
    else { renameError(result.error || "The terminal is unavailable."); renameInput.focus(); }
  });

  function statusOf(record) {
    if (record.stopping) return t("Stopping…");
    if (record.running) return t("Running");
    return record.exitCode != null ? t("Exit {code}", { code: record.exitCode }) : t("Stopped");
  }
  function literal(data) {
    return data.replace(/\r\n?/g, " ↵\n").replace(/\n$/, "").replace(/\x03/g, "Ctrl+C")
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, c => JSON.stringify(c).slice(1, -1));
  }
  // One preload listener even when many panes are cached. Route by ID so
  // output from a busy terminal never traverses every other conversation.
  const receivers = new Map();
  // Only for repeatedly hiding a full-screen application. The bookmark in
  // SQLite also works when a card has been destroyed or the app restarted.
  const screens = new Map();
  let disconnect;
  function subscribe(id, receive) {
    if (!receivers.size) {
      disconnect = window.YAAM.onChatTerminalChanged(event => {
        for (const listener of receivers.get(event.chatId) || []) listener(event);
      });
    }
    if (!receivers.has(id)) receivers.set(id, new Set());
    const listeners = receivers.get(id);
    listeners.add(receive);
    return () => {
      listeners.delete(receive);
      if (!listeners.size) receivers.delete(id);
      if (!receivers.size) { disconnect?.(); disconnect = null; }
    };
  }
  function card(record, host) {
    const surface = el("section", "card"), header = el("header", "header");
    surface.dataset.terminalId = record.id;
    surface.setAttribute("aria-live", "off");
    surface.setAttribute("data-chat-search-excluded", "");
    const title = el("strong", "title"), shell = el("span", "shell"), status = el("span", "status");
    const viewport = el("div", "viewport"), screen = el("div", "screen");
    const footer = el("div", "footer"), note = el("span", "note"), dimensions = el("span", "size");
    const history = el("div", "history"), controls = el("div", "controls"), entries = el("div", "entries");
    const failure = el("div", "failure");
    history.hidden = failure.hidden = true;
    failure.setAttribute("role", "alert");
    entries.tabIndex = 0;
    let visible = false, expanded = false, folded = false, gone = false, busy = false, reading = false;
    let term, fit, resize, Serializer, frame = 0, mountId = 0, loading = false, cursor = 0, target = record.last;
    let screenAfter = 0, replayThrough = 0;
    let page, historyToken = 0, ready = false, lastInput = null, preview = null, focusWanted = false;
    const call = (action, fields = {}) => host.call(action, { terminal_id: record.id, ...fields });
    const fold = button("fold", "fold", () => { folded = !folded; paint(); updateMount(); });
    const rename = button("rename", "", () => {
      if (gone || host.readOnly()) return;
      editName(record, rename, title => gone || host.readOnly() ? { ok: false } : call("rename_terminal", { title }));
    });
    rename.setAttribute("aria-haspopup", "dialog");
    // Same bundled Icons8 pencil as Rename chat.
    const pencil = document.createElement("span");
    pencil.className = "chat-history-rename-icon";
    pencil.setAttribute("aria-hidden", "true");
    rename.append(pencil);
    const maximise = button("expand", "expand", () => { expanded = !expanded; viewport.style.height = ""; paint(); scheduleFit(); });
    const interrupt = button("interrupt", "⌃C", () => { input("\x03"); term?.focus(); });
    const stop = button("stop", "stop", () => action("close_terminal"));
    const restart = button("restart", "start", () => action("restart_terminal"));
    const clock = button("history", "history", () => history.hidden ? showHistory() : leaveHistory());
    const previous = button("previous", "back", () => showHistory({ before: page.first }));
    const next = button("next", "next", () => showHistory({ after: page.cursor }));
    const back = button("return", "close", leaveHistory);
    const heading = el("span", "heading");
    const activity = el("button", "activity");
    activity.type = "button";
    activity.addEventListener("click", () => {
      const current = preview || lastInput;
      if (current) showHistory({ after: current.start - 1 });
    });
    controls.append(heading, previous, next, back);
    history.append(controls, entries);
    header.append(fold, shell, title, rename, status, interrupt, clock, maximise, stop, restart);
    viewport.append(screen, history);
    footer.append(note, activity, dimensions);
    surface.append(header, viewport, failure, footer);
    // Let xterm handle control keys even when the chat has an active run.
    screen.addEventListener("keydown", event => event.stopPropagation());
    screen.addEventListener("keyup", event => event.stopPropagation());
    const inputQueue = [];
    let sending = false;
    function error(key) {
      failure.textContent = t(key || "The terminal is unavailable.");
      failure.hidden = false;
    }
    function showInput() {
      const current = preview || lastInput;
      activity.hidden = !current;
      const text = current ? literal(current.data) : "";
      activity.textContent = current ? t("Model input") + "  " + text.slice(0, 400) : "";
      if (current) label(activity, t("Model input") + "\n" + text.slice(0, 4096));
    }
    function paint() {
      const active = record.running && !host.readOnly();
      surface.classList.toggle("is-expanded", expanded);
      surface.classList.toggle("is-running", record.running);
      surface.classList.toggle("is-folded", folded);
      title.textContent = record.title;
      title.title = [record.title, record.shell, record.id, record.cwd].join("\n");
      label(surface, t("Shared terminal") + " · " + record.title);
      shell.title = shell.textContent = record.shell;
      rename.hidden = host.readOnly();
      label(rename, t("Rename terminal") + " · " + record.title);
      status.title = status.textContent = statusOf(record);
      note.textContent = t("Shared terminal");
      note.title = t("Visible output is saved in this chat and can be read by the model.");
      viewport.hidden = footer.hidden = folded;
      screen.hidden = !history.hidden;
      clock.hidden = maximise.hidden = folded;
      interrupt.hidden = !active || folded || !history.hidden;
      restart.hidden = active || record.stopping || host.readOnly();
      stop.hidden = !active;
      restart.disabled = stop.disabled = busy;
      interrupt.disabled = !ready;
      label(fold, folded ? t("Expand terminal") : t("Collapse terminal"));
      fold.setAttribute("aria-expanded", String(!folded));
      label(maximise, expanded ? t("Restore terminal size") : t("Enlarge terminal"));
      label(interrupt, t("Interrupt (Ctrl+C)"));
      label(stop, t("Close terminal"));
      label(restart, t("Restart terminal"));
      label(clock, t("Terminal history"));
      clock.setAttribute("aria-pressed", String(!history.hidden));
      label(previous, t("Earlier output"));
      label(next, t("Later output"));
      label(back, t("Back to terminal"));
      heading.textContent = t("Terminal history");
      showInput();
      if (term) term.options.disableStdin = !active || !ready || !history.hidden;
    }
    async function action(op) {
      if (host.readOnly() || busy || gone) return;
      busy = true;
      failure.hidden = true;
      paint();
      try {
        const result = await call(op);
        if (!result.ok) error(result.error);
        else if (op === "restart_terminal") reveal();
      } finally { busy = false; paint(); }
    }
    function input(data) {
      if (gone || host.readOnly() || !data || !ready || !record.running || !history.hidden) return;
      // Chunk large pastes on scalar boundaries, preserving bracketed paste
      // markers and order without an IPC round trip for every character.
      while (data.length) {
        let n = Math.min(16384, data.length);
        if (n < data.length && /[\ud800-\udbff]/.test(data[n - 1])) n--;
        inputQueue.push(data.slice(0, n));
        data = data.slice(n);
      }
      if (!sending) void send();
    }
    async function send() {
      sending = true;
      while (!gone && record.running && inputQueue.length) {
        let text = inputQueue.shift();
        while (inputQueue.length && text.length + inputQueue[0].length <= 16384) text += inputQueue.shift();
        const result = await call("write_terminal", { text });
        if (!result.ok) { error(result.error); break; }
      }
      inputQueue.length = 0;
      sending = false;
    }

    async function showHistory(bounds = {}) {
      const token = ++historyToken;
      previous.disabled = next.disabled = true;
      const result = await call("read_terminal", { ...bounds, transcript: true });
      if (token !== historyToken || gone) return;
      if (!result.ok) { error(result.error); return; }
      page = result;
      history.hidden = false;
      const fragment = document.createDocumentFragment();
      for (const event of result.events) {
        if (event.kind === "resize") continue;
        if (event.kind === "output") {
          fragment.append(document.createTextNode(event.data));
        } else {
          const description = event.kind === "model" ? t("Model input") + "  " + literal(event.data)
            : event.kind === "user" ? (event.action === "interrupt" ? t("User sent Ctrl+C") : t("User pressed Enter"))
              : event.kind === "exit" ? t("Stopped")
              : event.kind === "restart" ? t("Session restored") : event.data;
          const timestamp = new Date(event.at).toLocaleTimeString();
          fragment.append(el("div", "entry", timestamp + "  " + description));
        }
      }
      entries.replaceChildren(fragment);
      previous.disabled = !result.hasEarlier;
      next.disabled = !result.hasMore;
      paint();
      entries.scrollTop = bounds.after != null ? 0 : entries.scrollHeight;
      entries.focus({ preventScroll: true });
    }
    function leaveHistory() {
      historyToken++;
      history.hidden = true;
      page = null;
      entries.replaceChildren();
      paint();
      updateMount();
      scheduleFit();
      if (ready) term?.focus();
    }
    function scheduleFit() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!term || !ready || !screen.isConnected || !screen.clientWidth || !screen.clientHeight) return;
        try { fit.fit(); } catch { return; }
        dimensions.textContent = term.cols + " × " + term.rows;
        if (record.running && !host.readOnly() && (record.cols !== term.cols || record.rows !== term.rows)) {
          record.cols = term.cols;
          record.rows = term.rows;
          void call("resize", { cols: term.cols, rows: term.rows }).then(result => {
            if (!gone && !result.ok && record.running) error(result.error);
          });
        }
      });
    }
    async function pull() {
      if (!term || reading || !visible || !history.hidden || folded || gone) return;
      const token = mountId;
      reading = true;
      try {
        do {
          let text = "", changedInput = false;
          let result = await call("read_terminal", cursor ? { after: cursor } : { screen: true });
          if (token !== mountId) return;
          if (!result.ok) { error(result.error); return; }
          if (!cursor) {
            replayThrough = result.terminal.last;
            const start = result.terminal.screenAfter;
            const saved = screens.get(surface);
            screens.delete(surface);
            if (start && start + 1 < result.first) {
              if (saved?.start === start && saved.cursor <= replayThrough &&
                  saved.cols === term.cols && saved.rows === term.rows) {
                text = saved.text;
                lastInput = saved.input;
                result = await call("read_terminal", { after: saved.cursor });
              } else {
                // Preserve the normal screen under the TUI too. The following
                // pages begin at the exact alternate-buffer transition.
                result = await call("read_terminal", { before: start + 1, screen: true });
              }
              if (token !== mountId) return;
              if (!result.ok) { error(result.error); return; }
            }
          }
          for (const event of result.events) {
            if (event.kind === "output") text += event.data;
            if (event.kind === "restart") {
              // Discard earlier bytes in this page. CAN cancels a partial
              // escape, RIS resets both buffers in stream order. xterm can
              // retain a hidden cursor across RIS, so explicitly show it.
              text = "\x18\x1bc\x1b[?25h";
              lastInput = null;
              changedInput = true;
            }
            if (event.kind === "user" && lastInput) lastInput.partial = false;
            if (event.kind === "model") {
              const prior = lastInput?.partial && lastInput.seq < event.seq ? lastInput : null;
              lastInput = { seq: event.seq, start: prior?.start ?? event.seq, partial: !/[\n\r\x03]$/.test(event.data),
                data: ((prior?.data || "") + event.data).slice(-4096) };
              changedInput = true;
            }
          }
          if (text) await new Promise(resolve => term.write(text, resolve));
          if (token !== mountId) return;
          cursor = result.cursor;
          if (preview && cursor >= preview.seq) { preview = null; changedInput = true; }
          screenAfter = result.terminal.screenAfter;
          target = Math.max(target, result.terminal.last);
          // Never send answers to historic device status queries back to a
          // shell. Attach input only after the initial replay has drained.
          if (!ready && cursor >= replayThrough) {
            ready = true;
            paint();
            if (focusWanted) { focusWanted = false; term.focus(); }
            scheduleFit();
          } else if (changedInput) showInput();
        } while (cursor < target && visible && history.hidden && !folded);
      } finally { if (token === mountId) reading = false; }
    }
    function unmount() {
      mountId++;
      resize?.disconnect();
      cancelAnimationFrame(frame);
      if (gone) screens.delete(surface);
      else if (ready && !reading && screenAfter && Serializer && term?.buffer.active.type === "alternate") {
        try {
          const addon = new Serializer();
          term.loadAddon(addon);
          const text = addon.serialize({ scrollback: 200 });
          if (text && text.length <= 65536) {
            screens.set(surface, { text, cursor, start: screenAfter, cols: term.cols, rows: term.rows, input: lastInput });
            if (screens.size > 8) screens.delete(screens.keys().next().value);
          }
        } catch { /* Replay from disk. */ }
      }
      term?.dispose();
      term = fit = resize = Serializer = null;
      cursor = screenAfter = replayThrough = 0;
      lastInput = preview = null;
      loading = ready = reading = false;
      screen.replaceChildren();
    }
    async function updateMount() {
      if (!visible || folded || gone || !surface.isConnected) { if (term || loading) unmount(); return; }
      if (term) { if (cursor < target) void pull(); return; }
      if (loading || !history.hidden) return;
      loading = true;
      const token = ++mountId;
      try {
        const libs = await window.YAAMCodeTerminal.load();
        if (token !== mountId) return;
        Serializer = libs.SerializeAddon;
        term = new libs.Terminal({ allowProposedApi: true, fontSize: 13, lineHeight: 1.16, cursorBlink: false,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
          scrollback: 5000, disableStdin: true, theme: window.YAAMCodeTerminal.theme(),
          cols: record.cols, rows: record.rows, scrollOnUserInput: true, allowTransparency: false });
        fit = new libs.FitAddon();
        term.loadAddon(fit);
        if (libs.Unicode11Addon) { term.loadAddon(new libs.Unicode11Addon()); term.unicode.activeVersion = "11"; }
        term.open(screen);
        term.onData(input);
        term.onBinary(input);
        term.attachCustomKeyEventHandler(event => {
          if (event.type !== "keydown" || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return true;
          const key = event.key.toLowerCase();
          if (key !== "c" && key !== "v") return true;
          event.preventDefault();
          if (key === "v") void window.YAAM.pasteChatText?.();
          else if (term.hasSelection()) void window.YAAM.copyOutputCode?.(term.getSelection());
          return false;
        });
        resize = new ResizeObserver(scheduleFit);
        resize.observe(screen);
        void pull();
      } catch { error("The terminal could not be loaded."); }
      finally { if (token === mountId) loading = false; }
    }
    function reveal() {
      folded = false;
      visible = true;
      focusWanted = true;
      leaveHistory();
      surface.scrollIntoView({ block: "nearest", behavior: "instant" });
    }
    paint();
    return { surface, reveal, paint, refreshTheme() { if (term) term.options.theme = window.YAAMCodeTerminal.theme(); },
      visibility(value) { visible = value; void updateMount(); },
      restoreFocus() { if (term && ready && !folded && history.hidden) term.focus(); },
      update(event) {
        if (event.terminal) {
          Object.assign(record, event.terminal);
          paint();
          if (record.running) scheduleFit();
        }
        if (event.error) { record.running = record.stopping = false; paint(); error(event.error); }
        // Show typing even while xterm is still rendering a large output page.
        if (event.modelInput && event.cursor > cursor && visible && !folded) {
          preview = { data: event.modelInput, seq: event.cursor, start: event.cursor };
          showInput();
        }
        if (event.cursor) target = Math.max(target, event.cursor);
        if (page && target > page.cursor) next.disabled = false;
        if (target > cursor) void pull();
      },
      destroy() {
        gone = true;
        if (editing?.record === record) renameDialog.close();
        historyToken++;
        unmount();
        surface.remove();
      },
    };
  }

  function create({ root, thread, readOnly, inserted, ensureSaved, refresh, error }) {
    if (!window.YAAM?.chatTerminal || !window.YAAM?.onChatTerminalChanged) return null;
    const records = new Map(), cards = new Map();
    const jump = button("terminals", "terminal", openMenu);
    const menu = el("div", "menu");
    menu.popover = "auto";
    jump.classList.add("chat-terminal-jump");
    jump.setAttribute("aria-haspopup", "true");
    jump.hidden = true;
    root.querySelector(".chat-composer-collapse-controls")?.append(jump, menu);
    let chat, focus, unsubscribe, observer, theme, hidden = false, disposed = false, opening = false, revision = 0;
    const visible = new Set();
    function observe(surface) {
      if (!observer) {
        observer = new IntersectionObserver(items => {
          for (const { target, isIntersecting } of items) {
            const view = cards.get(target.dataset.terminalId);
            if (!view || view.surface !== target) continue;
            if (isIntersecting) visible.add(view);
            else visible.delete(view);
            view.visibility(isIntersecting && !hidden);
          }
        }, { root: thread, rootMargin: "280px 0px" });
        theme = new MutationObserver(() => { for (const view of visible) view.refreshTheme(); });
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      }
      observer.observe(surface);
    }
    function call(action, fields = {}) {
      return window.YAAM.chatTerminal(chat.id, action, fields).catch(() => ({ ok: false, error: "The terminal is unavailable." }));
    }
    function refreshButton() {
      jump.hidden = !chat || (!records.size && readOnly());
      jump.classList.toggle("is-running", [...records.values()].some(record => record.running));
      label(jump, t("Terminals"));
    }
    // A follow-up can use a shell many messages above the reader. Leave the
    // reading position and keyboard focus alone until the user chooses to jump.
    let notice, noticeFrame = 0;
    function dismiss() {
      cancelAnimationFrame(noticeFrame);
      thread.removeEventListener("scroll", checkNotice);
      notice?.remove();
      notice = null;
    }
    function inView(surface) {
      const screen = surface.querySelector(".chat-terminal-screen");
      if (!screen?.clientHeight) return false;
      const box = screen.getBoundingClientRect(), container = thread.getBoundingClientRect();
      return Math.min(box.bottom, container.bottom) - Math.max(box.top, container.top) >= 48;
    }
    function checkNotice() {
      cancelAnimationFrame(noticeFrame);
      noticeFrame = requestAnimationFrame(() => {
        const view = cards.get(notice?.dataset.forTerminal);
        if (!view || inView(view.surface)) dismiss();
      });
    }
    function showNotice(record, value) {
      const view = cards.get(record.id);
      if (hidden || !view || !root.isConnected) return;
      if (inView(view.surface)) {
        if (notice?.dataset.forTerminal === record.id) dismiss();
        return;
      }
      if (!notice) {
        notice = el("div", "notice");
        const go = button("show", "terminal", () => {
          const target = cards.get(notice.dataset.forTerminal);
          dismiss();
          target?.reveal();
        });
        const close = button("dismiss", "close", dismiss);
        label(close, t("Dismiss terminal input"));
        go.append(el("span", "title"), el("code", "preview"));
        notice.append(go, close);
        root.querySelector(".chat-composer")?.prepend(notice);
        thread.addEventListener("scroll", checkNotice, { passive: true });
      }
      notice.dataset.forTerminal = record.id;
      notice.querySelector(".chat-terminal-preview").textContent = literal(value);
      updateNoticeTitle(record);
    }
    function updateNoticeTitle(record) {
      const title = t("Model input") + " · " + record.title;
      notice.querySelector(".chat-terminal-title").textContent = title;
      label(notice.firstChild, t("Show terminal") + " · " + title + "\n" + notice.querySelector(".chat-terminal-preview").textContent);
    }
    function updateRow(row, record) {
      row.title = record.title + " · " + record.shell;
      row.querySelector(".chat-terminal-title").textContent = record.title;
      row.querySelector(".chat-terminal-state").textContent = statusOf(record);
    }
    function menuRow(record) {
      const row = button("go", "terminal", () => { menu.hidePopover(); cards.get(record.id)?.reveal(); });
      row.dataset.forTerminal = record.id;
      row.append(el("span", "title"), el("span", "state"));
      updateRow(row, record);
      return row;
    }
    async function openMenu() {
      if (menu.matches(":popover-open")) { menu.hidePopover(); return; }
      const owner = chat;
      menu.replaceChildren();
      for (const record of records.values()) menu.append(menuRow(record));
      const add = el("div", "options");
      if (!readOnly()) {
        menu.append(el("div", "caption", t("New terminal")), add);
        add.textContent = t("Loading…");
      }
      const rect = jump.getBoundingClientRect();
      menu.style.left = Math.max(6, Math.min(rect.left, innerWidth - 286)) + "px";
      menu.style.bottom = Math.max(6, innerHeight - rect.top + 6) + "px";
      menu.style.maxHeight = Math.max(104, rect.top - 14) + "px";
      menu.showPopover();
      if (readOnly()) return;
      const result = await call("shells");
      if (disposed || owner !== chat || !add.isConnected) return;
      add.replaceChildren();
      if (!result.ok || !result.shells.length) { add.textContent = t("No shell was found."); return; }
      for (const choice of result.shells) {
        const row = button("new", "add", async () => {
          menu.hidePopover();
          if (owner !== chat || readOnly() || opening) return;
          opening = jump.disabled = true;
          try {
            if (!await ensureSaved(owner) || readOnly()) return;
            const created = await call("create_terminal", { shell: choice.id });
            if (disposed || owner !== chat) return;
            if (!created.ok) { error(created.error); return; }
            cards.get(created.terminal.id)?.reveal();
          } catch { if (!disposed) error("Could not save the chat."); }
          finally { opening = jump.disabled = false; }
        });
        row.dataset.shellId = choice.id;
        row.append(el("span", "title", choice.name));
        if (choice.id === result.default) row.append(el("span", "state", t("Default")));
        add.append(row);
      }
    }
    function clear() {
      dismiss();
      if (menu.matches(":popover-open")) menu.hidePopover();
      unsubscribe?.();
      observer?.disconnect();
      theme?.disconnect();
      observer = theme = null;
      for (const view of cards.values()) view.destroy();
      records.clear();
      cards.clear();
      visible.clear();
    }
    function receive(event) {
      if (disposed || !chat || event.chatId !== chat.id) return;
      const record = records.get(event.terminalId);
      if (!record && event.terminal) {
        records.set(event.terminalId, event.terminal);
        inserted(event.terminal);
      } else if (record) {
        if (event.terminal) Object.assign(record, event.terminal);
        if (event.cursor) record.last = Math.max(record.last, event.cursor);
        cards.get(record.id)?.update(event);
        if (event.modelInput) showNotice(record, event.modelInput);
      }
      if (event.terminal || event.error) {
        refreshButton();
        const current = records.get(event.terminalId);
        if (current && menu.matches(":popover-open")) {
          const row = menu.querySelector('[data-for-terminal="' + current.id + '"]');
          if (row) updateRow(row, current);
          else menu.insertBefore(menuRow(current), menu.querySelector(".chat-terminal-caption"));
        }
        if (current && notice?.dataset.forTerminal === current.id) updateNoticeTitle(current);
      }
    }
    function select(owner) {
      clear();
      const version = ++revision;
      chat = owner;
      unsubscribe = subscribe(chat.id, receive);
      refreshButton();
      void call("list_terminals").then(result => {
        if (disposed || version !== revision) return;
        if (!result.ok) { if (result.error) error(result.error); return; }
        // The user can open the picker before the saved list arrives. Keep
        // its shell choices and any rows already received from the worker.
        const showing = menu.matches(":popover-open");
        const caption = showing && menu.querySelector(".chat-terminal-caption");
        let added = false;
        for (const record of result.terminals) {
          if (records.has(record.id)) continue;
          records.set(record.id, record);
          if (showing) menu.insertBefore(menuRow(record), caption);
          added = true;
        }
        if (added) refresh();
      });
    }
    function timeline(owner, extra) {
      if (!records.size || !owner) return;
      const rows = new Map();
      for (const record of records.values()) {
        let index = record.entry ? owner.messages.findIndex(row => row.role === "assistant" && row.queueEntryId === record.entry) : -1;
        if (index < 0) index = owner.messages.findLastIndex(row =>
          !row.sentAt || Date.parse(row.startedAt || row.sentAt) <= Date.parse(record.createdAt));
        const event = { role: "timeline-event", kind: "terminal", id: record.id, at: record.createdAt, through: index + 1 };
        rows.set(record.id, event);
        extra.push(event);
      }
      return rows;
    }
    return {
      get size() { return records.size; }, get opening() { return opening; }, select, timeline,
      beforeRender() {
        focus = document.activeElement?.closest?.(".chat-terminal-screen")?.parentElement?.closest(".chat-terminal-card")?.dataset.terminalId;
      },
      append(id) {
        if (!records.has(id)) return;
        let view = cards.get(id);
        if (!view) {
          view = card(records.get(id), { call, readOnly });
          cards.set(id, view);
          observe(view.surface);
        } else view.paint();
        thread.append(view.surface);
      },
      afterRender() {
        refreshButton();
        if (focus) cards.get(focus)?.restoreFocus();
        focus = null;
      },
      hide() {
        hidden = true;
        dismiss();
        if (menu.matches(":popover-open")) menu.hidePopover();
        for (const view of visible) view.visibility(false);
      },
      show() { hidden = false; for (const view of visible) view.visibility(true); },
      destroy() { disposed = true; clear(); menu.remove(); jump.remove(); },
    };
  }
  window.YAAMChatTerminals = { create };
})();
