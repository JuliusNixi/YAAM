(() => {
  const list = document.getElementById("connections-list");
  const status = document.getElementById("connections-status");
  const connect = document.getElementById("connections-connect");
  const picker = document.getElementById("connection-chat-dialog");
  const trigger = document.getElementById("connection-chat");
  const menu = document.getElementById("connection-chat-menu");
  const options = document.getElementById("connection-chat-options");
  const search = menu.querySelector("input");
  const noMatches = menu.querySelector('[role="status"]');
  const confirm = picker.querySelector('[type="submit"]');
  let choices = [];
  let pickerVersion = 0;
  let visible = false, generation = 0, timer;

  function showStatus(message) {
    status.hidden = !message;
    const label = message ? t(message) : "";
    if (status.textContent !== label) status.textContent = label;
  }

  function createRow(chatId) {
    const item = document.createElement("li");
    item.dataset.chatId = chatId;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "connection-row";
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-controls", "chat-rdp");
    for (const name of ["endpoint", "chat", "state"]) {
      const label = document.createElement("span");
      label.className = "connection-" + name;
      button.append(label);
    }
    button.addEventListener("click", () => window.YAAMChatRdp.openFromConnections(chatId));
    item.append(button);
    return item;
  }

  function render(connections) {
    const existing = new Map([...list.children].map(row => [row.dataset.chatId, row]));
    for (const { chatId, host, port, state } of connections) {
      const item = existing.get(chatId) || createRow(chatId);
      existing.delete(chatId);
      const address = host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host;
      const [endpoint, chat, connectionState] = item.firstElementChild.children;
      endpoint.textContent = address + ":" + port;
      chat.textContent = window.YAAMChat.conversationTitle(chatId);
      connectionState.textContent = state === "connected" ? t("Connected") : t("Connecting…");
      if (!item.isConnected) list.append(item);
    }
    for (const row of existing.values()) row.remove();
  }

  function setPrompt(key) {
    choices = [];
    trigger.dataset.i18n = key;
    trigger.textContent = t(key);
    trigger.value = "";
    trigger.disabled = confirm.disabled = true;
    options.replaceChildren();
  }

  function chatLabel({ title, identifierLabel, identifierColor }) {
    const label = document.createElement("span");
    label.textContent = title || t("New chat");
    if (identifierLabel) {
      const identifier = document.createElement("span");
      identifier.textContent = "@" + identifierLabel;
      identifier.style.color = window.YAAMChatIdentifierColors.normalizeIdentifierColor(identifierColor) || "";
      label.append(" (", identifier, ")");
    }
    return label;
  }

  function filterChats() {
    const query = search.value.trim().replace(/^@/, "");
    let matches = 0;
    for (const option of options.children) {
      option.hidden = Boolean(query) && !window.YAAMHistorySearchText.matchesIdentifier(option.dataset.identifier, query, true);
      if (!option.hidden) matches++;
    }
    noMatches.hidden = matches > 0;
    options.scrollTop = 0;
  }

  async function chooseChat() {
    const version = ++pickerVersion;
    setPrompt("Loading…");
    picker.showModal();
    let result;
    try { result = await window.YAAM.listChats(); }
    catch { /* Show the catalog error below. */ }
    if (!picker.open || version !== pickerVersion) return;
    if (!result?.ok) { setPrompt("Could not load chats."); return; }
    const chats = [...result.chats];
    const active = window.YAAMChat?.active();
    // A new chat can be open before it appears in the saved history.
    if (active?.id && !chats.some(chat => chat.id === active.id)) {
      chats.unshift({ ...active.chat, id: active.id });
    }
    setPrompt(chats.length ? "Choose a chat" : "No chats yet.");
    choices = chats;
    for (const chat of chats) {
      const option = document.createElement("button");
      option.type = "button";
      option.tabIndex = -1;
      option.value = chat.id;
      option.dataset.identifier = chat.identifierLabel || "";
      option.setAttribute("aria-pressed", "false");
      option.append(chatLabel(chat));
      options.append(option);
    }
    if (chats.length) {
      trigger.disabled = false;
      trigger.focus();
    }
  }

  async function refresh(version) {
    let result;
    try { result = await window.YAAM.listRdpConnections(); }
    catch { /* The next poll retries if the main process is unavailable. */ }
    if (version !== generation) return;
    if (result?.ok) {
      render(result.connections);
      showStatus(result.partial ? "Could not load all connections." : result.connections.length ? "" : "No active connections.");
    } else {
      showStatus("Could not load all connections.");
    }
    timer = setTimeout(refresh, 1500, version);
  }

  function setVisible(show) {
    if (visible === show) return;
    visible = show;
    ++generation;
    clearTimeout(timer);
    if (show) {
      render([]);
      showStatus("Loading…");
      void refresh(generation);
    } else {
      if (picker.open) picker.close();
      window.YAAMChatRdp?.closeConnectionsPanel();
    }
  }
  connect.addEventListener("click", chooseChat);
  menu.addEventListener("beforetoggle", event => {
    if (event.newState === "open") {
      search.value = "";
      filterChats();
    }
  });
  search.addEventListener("input", filterChats);
  menu.addEventListener("focusout", event => {
    if (event.relatedTarget && event.relatedTarget !== trigger && !menu.contains(event.relatedTarget)) menu.hidePopover();
  });
  picker.addEventListener("close", () => {
    menu.hidePopover();
    if (!picker.open) choices = [];
  });
  options.addEventListener("click", event => {
    const option = event.target.closest("button");
    if (!option || option.hidden) return;
    options.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
    option.setAttribute("aria-pressed", "true");
    delete trigger.dataset.i18n;
    trigger.replaceChildren(option.firstElementChild.cloneNode(true));
    trigger.value = option.value;
    confirm.disabled = false;
    menu.hidePopover();
    trigger.focus();
  });
  menu.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.target === search && event.key === "Enter") {
      event.preventDefault();
      options.querySelector("button:not([hidden])")?.click();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const visible = [...options.querySelectorAll("button:not([hidden])")];
      const index = visible.indexOf(event.target);
      if (event.key === "ArrowDown") visible[Math.min(index + 1, visible.length - 1)]?.focus();
      else if (index < 1) search.focus();
      else visible[index - 1].focus();
    }
  });
  trigger.addEventListener("keydown", event => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      menu.showPopover();
      search.focus();
    }
  });
  picker.querySelector("[data-connection-cancel]").addEventListener("click", () => picker.close());
  picker.querySelector("form").addEventListener("submit", event => {
    event.preventDefault();
    if (!picker.open || !trigger.value) return;
    const chat = choices.find(item => item.id === trigger.value);
    if (!chat) return;
    picker.close();
    window.YAAMChatRdp.openFromConnections(chat.id, chat);
  });
  window.addEventListener("pagehide", () => setVisible(false));
  window.YAAMConnections = { setVisible, chatLabel };
})();
