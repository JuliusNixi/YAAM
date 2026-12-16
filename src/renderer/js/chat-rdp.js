(() => {
  const dialog = document.getElementById("chat-rdp");
  if (!dialog || !window.YAAM?.rdpRequest) return;
  const form = dialog.querySelector("form");
  const forget = dialog.querySelector("[data-rdp-forget]");
  const screen = dialog.querySelector("[data-rdp-screen]");
  const disconnect = dialog.querySelector("[data-rdp-disconnect]");
  const status = dialog.querySelector("[data-rdp-status]");
  const activity = dialog.querySelector("[data-rdp-activity]");
  const help = document.getElementById("chat-rdp-help");
  const modelTimers = new Map();
  const keys = new Set();
  const buttons = new Set();
  let view, timer, lastPoint, frameUrl;

  function current(context) { return view === context && dialog.open; }
  function rpc(context, fields) {
    return window.YAAM.rdpRequest(context.id, fields).catch(() => ({ ok: false }));
  }
  function clearFrame() {
    screen.hidden = help.hidden = true;
    screen.removeAttribute("src");
    if (frameUrl) URL.revokeObjectURL(frameUrl);
    frameUrl = null;
  }
  function showStatus(key) {
    if (status.dataset.i18n === key) return;
    status.dataset.i18n = key;
    status.textContent = t(key);
  }
  function paint(context, state, code) {
    if (!current(context)) return;
    context.state = state;
    const labels = {
      loading: "Loading…", connecting: "Connecting…", connected: "Connected",
      disconnected: "Disconnected", error: "Remote desktop request failed.",
    };
    showStatus(window.YAAMRdpErrors[code] || labels[state]);
    form.hidden = state !== "disconnected";
    disconnect.hidden = !["connecting", "connected", "error"].includes(state);
    if (state !== "connected") {
      releaseInput();
      clearFrame();
      context.frame = undefined;
    }
  }
  async function poll(context) {
    const version = context.version;
    const valid = () => current(context) && version === context.version;
    if (!valid()) return;
    if (context.state !== "connected" || Date.now() >= context.checkStatus) {
      const result = await rpc(context, { op: "status" });
      if (!valid()) return;
      forget.hidden = !result.saved;
      const resume = context.resume && result.saved && result.state === "disconnected";
      context.resume = false;
      if (resume) {
        paint(context, "connecting");
        const connection = await rpc(context, { op: "connectSaved" });
        if (!valid()) return;
        paint(context, connection.ok ? connection.state : "error", connection.errorCode);
      } else {
        paint(context, result.ok ? result.state : "error", result.errorCode);
      }
      context.checkStatus = Date.now() + 1200;
    }
    if (context.state === "connected") {
      const result = await rpc(context, { op: "screen", afterFrame: context.frame ?? 0 });
      if (!valid()) return;
      if (result.errorCode === "RDP_NO_FRAME" || (result.unchanged && context.frame === undefined)) {
        showStatus(window.YAAMRdpErrors.RDP_NO_FRAME);
      } else if (!result.ok) {
        paint(context, "error", result.errorCode);
        return;
      } else if (!result.unchanged) {
        const bytes = result.bytes ?? Uint8Array.from(atob(result.data), char => char.charCodeAt(0));
        const previous = frameUrl;
        frameUrl = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
        screen.src = frameUrl;
        if (previous) URL.revokeObjectURL(previous);
        context.width = result.width;
        context.height = result.height;
        context.frame = result.frame;
        screen.hidden = help.hidden = false;
        showStatus("Connected");
      }
    }
    if (context.state === "connected" || context.state === "connecting") {
      timer = setTimeout(() => poll(context), context.state === "connected" ? 160 : 400);
    }
  }
  function modelActivity(id, active) {
    const nav = document.getElementById("nav-connections");
    const showActivity = modelTimers.size > 0;
    nav.toggleAttribute("data-active", showActivity);
    const key = showActivity ? "Model using remote desktop" : "Connections";
    if (nav.dataset.i18nTitle !== key) {
      nav.dataset.i18nTitle = key;
      nav.title = t(key);
    }
    if (view?.id === id) activity.hidden = !active;
  }
  window.YAAM.onRdpActivity(({ chatId, op, active, state }) => {
    if (op === "connect" && (state === "connecting" || state === "connected")) {
      if (view?.id === chatId) {
        ++view.version;
        clearTimeout(timer);
        view.resume = false;
        view.checkStatus = 0;
        form.reset();
        paint(view, state);
        void poll(view);
      } else {
        openActive(chatId);
      }
    }
    if (state === "disconnected" && view?.id === chatId) {
      ++view.version;
      clearTimeout(timer);
      clearTimeout(view.flushTimer);
      view.flushTimer = null;
      view.actions.length = 0;
      buttons.clear();
      keys.clear();
      paint(view, state);
      view.resume = false;
      void poll(view);
    }
    clearTimeout(modelTimers.get(chatId));
    if (active) {
      modelTimers.set(chatId, null);
      modelActivity(chatId, true);
    } else {
      // Keep even a single fast click visible long enough to read its label.
      modelTimers.set(chatId, setTimeout(() => {
        modelTimers.delete(chatId);
        modelActivity(chatId, false);
      }, 1200));
    }
  });
  function hide() {
    if (!view) return;
    window.YAAM.setRdpFocus(view.id, false);
    releaseInput();
    clearTimeout(timer);
    view = null;
    form.reset();
    clearFrame();
    if (dialog.open) dialog.close();
  }
  function openActive(id, fromModel = false) {
    if (fromModel && id && !document.getElementById("connections-view").classList.contains("hidden")) {
      return openPanel(id, true, true);
    }
    const chat = window.YAAMChat?.active();
    if (!id || chat?.id !== id || document.getElementById("chat-view").classList.contains("hidden")) {
      return { ok: false, state: "chat_inactive" };
    }
    return openPanel(id, fromModel, false);
  }
  function openFromConnections(id, chat) {
    if (!id || document.getElementById("connections-view").classList.contains("hidden")) return;
    return openPanel(id, false, true, chat);
  }
  async function showChatLabel(context, chat) {
    const owner = dialog.querySelector("[data-rdp-chat]");
    if (!chat) {
      owner.textContent = window.YAAMChat.conversationTitle(context.id);
      try {
        const result = await window.YAAM.listChats();
        if (result?.ok) chat = result.chats.find(item => item.id === context.id);
      } catch { /* Keep the title if the catalog is unavailable. */ }
    }
    if (chat && current(context)) owner.replaceChildren(window.YAAMConnections.chatLabel(chat));
  }
  function openPanel(id, fromModel, fromConnections, chat) {
    if (view?.id === id && dialog.open) {
      if (fromModel) {
        form.querySelector("[data-rdp-invite]").hidden = false;
        if (view.state === "loading") view.resume = true;
        if (view.state === "disconnected") {
          ++view.version;
          view.resume = true;
          paint(view, "loading");
          void poll(view);
        }
      }
      return { ok: true, state: "panel_open" };
    }
    if (document.querySelector("dialog[open]")) return { ok: false, state: "page_unavailable" };
    hide();
    const context = view = { id, version: 0, checkStatus: 0, actions: [], resume: fromModel, fromConnections };
    dialog.showModal();
    void showChatLabel(context, chat);
    form.querySelector("[data-rdp-invite]").hidden = !fromModel;
    activity.hidden = !modelTimers.has(id);
    paint(context, "loading");
    void poll(context);
    return { ok: true, state: "panel_open" };
  }
  window.YAAMChatRdp = { openActive, openFromConnections,
    closeConnectionsPanel() { if (view?.fromConnections) hide(); } };
  dialog.querySelector("[data-rdp-close]").addEventListener("click", hide);
  dialog.addEventListener("cancel", event => { event.preventDefault(); hide(); });
  dialog.addEventListener("close", () => { if (!dialog.open) hide(); });
  window.addEventListener("YAAM:active-chat-changed", () => {
    if (view && !view.fromConnections && window.YAAMChat.active()?.id !== view.id) hide();
  });
  dialog.addEventListener("keydown", event => event.stopPropagation());
  form.addEventListener("submit", event => {
    event.preventDefault();
    const context = view;
    if (!context || context.state !== "disconnected") return;
    const { host, port, username, password, domain, certificateSha256 } = form.elements;
    void startConnection(context, { op: "connect", host: host.value.trim(), port: Number(port.value),
      ...(form.elements.remember.checked ? { remember: true } : {}),
      username: username.value, password: password.value, ...(domain.value ? { domain: domain.value } : {}),
      ...(certificateSha256.value ? { certificateSha256: certificateSha256.value } : {}) });
  });
  async function startConnection(context, fields) {
    const version = ++context.version;
    const connection = rpc(context, fields);
    form.reset();
    paint(context, "connecting");
    const result = await connection;
    if (!current(context) || version !== context.version) return { ok: false };
    if (!result.ok || result.state === "error") {
      // Disconnect is idempotent, including when connect failed before the
      // worker was created. It also permits retrying a failed cleanup.
      paint(context, "error", result.errorCode);
      return result;
    }
    void poll(context);
    return result;
  }
  forget.addEventListener("click", async () => {
    const context = view;
    if (!context || context.state !== "disconnected") return;
    ++context.version;
    paint(context, "loading");
    const result = await rpc(context, { op: "forgetProfile" });
    if (!current(context)) return;
    if (result.ok) void poll(context);
    else paint(context, "error", result.errorCode);
  });
  disconnect.addEventListener("click", async () => {
    const context = view;
    if (!context) return;
    ++context.version;
    clearTimeout(timer);
    paint(context, "loading");
    const result = await rpc(context, { op: "disconnect" });
    if (!current(context)) return;
    context.resume = false;
    if (result.ok) void poll(context);
    else paint(context, "error", result.errorCode);
  });

  // Send transitions in order. Adjacent moves within a display interval
  // describe the same drag, so only their final position needs to cross IPC.
  function flush(context) {
    clearTimeout(context.flushTimer);
    context.flushTimer = null;
    if (!context.actions.length) return;
    void rpc(context, { op: "input", actions: context.actions.splice(0) }).then(result => {
      if (!result.ok && current(context) && context.state === "connected") paint(context, "error", result.errorCode);
    });
  }
  function queue(action) {
    if (action.type === "move" && view.actions.at(-1)?.type === "move") view.actions.pop();
    view.actions.push(action);
    if (view.actions.length === 64) { flush(view); return; }
    view.flushTimer ??= setTimeout(flush, 16, view);
  }
  function releaseButtons() {
    for (const button of buttons) queue({ type: "button", button, pressed: false, ...lastPoint });
    buttons.clear();
  }
  function releaseInput() {
    if (!view) return;
    releaseButtons();
    for (const code of keys) queue({ type: "key", code, pressed: false });
    keys.clear();
    flush(view);
  }
  function pointer(event) {
    if (screen.hidden || !view || !event.isPrimary) return;
    const rect = screen.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scale = (value, origin, size, pixels) => Math.max(0, Math.min(pixels - 1, Math.floor((value - origin) * pixels / size)));
    lastPoint = { x: scale(event.clientX, rect.left, rect.width, view.width),
      y: scale(event.clientY, rect.top, rect.height, view.height) };
    if (event.type === "pointerdown") {
      screen.focus({ preventScroll: true });
      screen.setPointerCapture(event.pointerId);
    } else if (event.type === "pointermove") queue({ type: "move", ...lastPoint });
    for (const [button, mask] of [["left", 1], ["right", 2]]) {
      const pressed = Boolean(event.buttons & mask);
      if (pressed === buttons.has(button)) continue;
      if (pressed) buttons.add(button);
      else buttons.delete(button);
      queue({ type: "button", button, pressed, ...lastPoint });
    }
    event.preventDefault();
  }
  for (const type of ["pointerdown", "pointermove", "pointerup"]) screen.addEventListener(type, pointer);
  for (const type of ["pointercancel", "lostpointercapture"]) screen.addEventListener(type, releaseButtons);
  screen.addEventListener("contextmenu", event => event.preventDefault());
  for (const type of ["keydown", "keyup"]) screen.addEventListener(type, event => {
    if (!view || screen.hidden || !event.code) return;
    event.preventDefault();
    event.stopPropagation();
    const pressed = type === "keydown";
    if (event.code === "F8") { if (pressed) disconnect.focus(); return; }
    if (pressed) keys.add(event.code);
    else if (!keys.delete(event.code)) return;
    queue({ type: "key", code: event.code, pressed });
  });
  function keyboardFocus(focused) {
    if (!view) return;
    window.YAAM.setRdpFocus(view.id, focused);
    if (!focused) releaseInput();
  }
  screen.addEventListener("focus", () => keyboardFocus(true));
  screen.addEventListener("blur", () => keyboardFocus(false));
  window.addEventListener("blur", () => keyboardFocus(false));
  window.addEventListener("focus", () => { if (document.activeElement === screen) keyboardFocus(true); });
  window.addEventListener("pagehide", hide);
})();
