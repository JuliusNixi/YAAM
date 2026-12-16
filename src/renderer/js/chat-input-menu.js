(function () {
  const inputSelector = "textarea.chat-input, textarea#chat-input";
  const menu = document.createElement("div");
  menu.id = "chat-input-menu";
  menu.className = "workflow-menu hidden";
  menu.setAttribute("role", "menu");
  const copy = document.createElement("button");
  copy.type = "button";
  copy.dataset.chatInputAction = "copy";
  copy.setAttribute("role", "menuitem");
  const copyIcon = document.createElement("span");
  copyIcon.className = "menu-icon-copy";
  copyIcon.setAttribute("aria-hidden", "true");
  const copyLabel = document.createElement("span");
  copy.append(copyIcon, copyLabel);
  const paste = document.createElement("button");
  paste.type = "button";
  paste.dataset.chatInputAction = "paste";
  paste.setAttribute("role", "menuitem");
  const icon = document.createElement("span");
  icon.className = "menu-icon-paste";
  icon.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  paste.append(icon, label);
  menu.append(paste);
  document.body.append(menu);
  let selection = null;

  function hide() {
    menu.classList.add("hidden");
    selection = null;
  }

  document.addEventListener("contextmenu", (event) => {
    const input = event.target.closest?.(inputSelector);
    if (!input) return;
    if (input.disabled) return;
    const hasText = input.selectionEnd > input.selectionStart && window.YAAM?.copyOutputCode;
    const canPaste = !input.readOnly && window.YAAM?.pasteChatText;
    if (!hasText && !canPaste) return;
    event.preventDefault();
    event.stopPropagation();
    document.querySelectorAll(".workflow-menu").forEach(item => item.classList.add("hidden"));
    selection = { input, start: input.selectionStart, end: input.selectionEnd,
      direction: input.selectionDirection, value: input.value };
    menu.replaceChildren(...(hasText ? [copy] : []), ...(canPaste ? [paste] : []));
    copyLabel.textContent = t("Copy");
    copy.setAttribute("aria-label", t("Copy"));
    label.textContent = t("Paste");
    paste.setAttribute("aria-label", t("Paste"));
    menu.classList.remove("hidden");
    const rect = menu.getBoundingClientRect();
    const inputRect = input.getBoundingClientRect();
    const keyboard = event.clientX === 0 && event.clientY === 0;
    const x = keyboard ? inputRect.left + 12 : event.clientX;
    const y = keyboard ? inputRect.top + 24 : event.clientY;
    menu.style.left = `${Math.max(8, Math.min(x, innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, innerHeight - rect.height - 8))}px`;
    menu.querySelector("button")?.focus({ preventScroll: true });
  });

  copy.addEventListener("click", async () => {
    const target = selection;
    hide();
    if (!target || target.start === target.end) return;
    const controller = typeof window.YAAMChat?.forElement === "function"
      ? window.YAAMChat.forElement(target.input) : window.YAAMChat;
    if (target.input.getClientRects().length && target.input.value === target.value) {
      target.input.focus({ preventScroll: true });
      target.input.setSelectionRange(target.start, target.end, target.direction);
    }
    try {
      const result = await window.YAAM?.copyOutputCode?.(target.value.slice(target.start, target.end));
      if (!result?.ok) throw new Error("Clipboard write failed");
    } catch {
      if (controller?.showError) controller.showError("Could not copy the text.");
      else await window.YAAM?.showError?.("Chat", "Could not copy the text.");
    }
  });

  paste.addEventListener("click", () => {
    const target = selection;
    hide();
    const input = target?.input;
    if (!target || input.disabled || input.readOnly || !input.getClientRects().length || input.value !== target.value) return;
    // Restore the editor before the native paste command. This preserves the
    // selection, plain text, undo history and the normal input/mention updates.
    input.focus({ preventScroll: true });
    input.setSelectionRange(target.start, target.end, target.direction);
    window.YAAM.pasteChatText();
  });

  document.addEventListener("pointerdown", event => { if (!menu.contains(event.target)) hide(); }, true);
  document.addEventListener("contextmenu", event => { if (!event.target.matches?.(inputSelector)) hide(); }, true);
  document.addEventListener("keydown", event => {
    if (menu.classList.contains("hidden")) return;
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const actions = [...menu.querySelectorAll("button")];
      const current = actions.indexOf(document.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? actions.length - 1
        : (current + (event.key === "ArrowUp" ? -1 : 1) + actions.length) % actions.length;
      actions[next]?.focus({ preventScroll: true });
    } else if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      const input = selection?.input;
      hide();
      if (input?.isConnected) input.focus({ preventScroll: true });
    }
  });
  document.addEventListener("input", event => { if (event.target === selection?.input) hide(); });
  document.addEventListener("scroll", hide, true);
  window.addEventListener("resize", hide);
  window.addEventListener("blur", hide);
})();
