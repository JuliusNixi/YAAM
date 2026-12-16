/* A cosmetic chat attribute. This picker has no provider or prompt integration. */
(() => {
  const choices = ["😀", "😎", "🤓", "🥳", "🤔", "🧠", "🤖", "👩‍💻", "👨‍💻", "👩‍🔬", "👨‍🎨", "🧑‍🚀",
    "🐶", "🐱", "🦊", "🐼", "🐸", "🦉", "🐙", "🦋", "🐬", "🦁", "🐢", "🦄",
    "🌱", "🌻", "🌳", "🍀", "🍎", "🍋", "🍕", "☕", "🌍", "🌙", "☀️", "⭐",
    "🔥", "🌈", "⚡", "💡", "🔬", "🧪", "🧬", "🩺", "📚", "📝", "💻", "📊",
    "🎨", "🎵", "🎬", "🎮", "🏆", "⚽", "🚀", "✈️", "🏠", "💼", "🛠️", "🔑",
    "🎯", "🧩", "💎", "❤️", "💜", "💚", "🔵", "🟠", "🇮🇹", "🇪🇺", "✅", "📌"];

  function createPicker({ save, onClose, copy = {} }) {
    const text = (key, fallback) => t(copy[key] || fallback);
    const dialog = document.createElement("dialog");
    dialog.className = "modal chat-avatar-dialog";
    const panel = document.createElement("div");
    panel.className = "modal-box chat-avatar-panel";
    const heading = document.createElement("h2");
    heading.className = "chat-avatar-heading";
    const hint = document.createElement("p");
    hint.className = "chat-avatar-hint";
    const grid = document.createElement("div");
    grid.className = "chat-avatar-grid";
    grid.setAttribute("role", "group");
    const form = document.createElement("form");
    form.className = "chat-avatar-form";
    const input = document.createElement("input");
    input.className = "input input-bordered chat-avatar-input";
    input.setAttribute("aria-label", t("Custom emoji"));
    input.placeholder = t("Custom emoji");
    input.maxLength = 64;
    input.autocomplete = "off";
    input.spellcheck = false;
    const apply = document.createElement("button");
    apply.type = "submit";
    apply.className = "btn btn-ghost btn-sm";
    apply.textContent = t("Save");
    const message = document.createElement("p");
    message.className = "chat-avatar-error";
    message.setAttribute("role", "alert");
    message.hidden = true;
    const footer = document.createElement("div");
    footer.className = "chat-avatar-actions";
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "btn btn-ghost btn-sm chat-avatar-remove";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn-ghost btn-sm chat-avatar-cancel";
    cancel.textContent = t("Cancel");
    footer.append(clear, cancel);
    form.append(input, apply);
    panel.append(heading, hint, grid, form, message, footer);
    dialog.append(panel);
    document.body.append(dialog);
    let state = null;
    const invalidKey = () => copy.invalid || "Choose one emoji.";
    const saveErrorKey = () => copy.error || "Could not save the chat avatar.";
    function paintCopy() {
      const title = text("title", "Chat avatar");
      dialog.setAttribute("aria-label", title);
      heading.textContent = title;
      hint.textContent = text("hint", "Choose an emoji or paste your own.");
      grid.setAttribute("aria-label", text("group", "Choose an emoji"));
      const custom = text("custom", "Custom emoji");
      input.setAttribute("aria-label", custom);
      input.placeholder = custom;
      clear.textContent = text("remove", "Remove avatar");
      apply.textContent = t("Save");
      cancel.textContent = t("Cancel");
    }
    paintCopy();
    const busy = value => {
      for (const element of panel.querySelectorAll("button, input")) element.disabled = value;
      panel.setAttribute("aria-busy", String(value));
    };
    const error = key => {
      message.textContent = key ? t(key) : "";
      message.hidden = !key;
    };
    async function choose(value) {
      const current = state;
      if (!current || current.pending) return;
      const emoji = window.YAAMChatAvatar.normalizeAvatarEmoji(value);
      if (emoji === null) { error(invalidKey()); input.focus(); return; }
      current.pending = true; busy(true); error("");
      try {
        const result = await save(current.id, emoji);
        if (!result?.ok) { error(result?.errorKey || saveErrorKey()); return; }
        if (state === current) dialog.close();
      } catch { error(saveErrorKey()); }
      finally { current.pending = false; busy(false); }
    }
    for (const emoji of choices) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "chat-avatar-choice hover-relief";
      button.textContent = emoji;
      button.dataset.emoji = emoji;
      button.setAttribute("aria-label", emoji);
      button.addEventListener("click", () => choose(emoji));
      grid.append(button);
    }
    form.addEventListener("submit", event => { event.preventDefault(); void choose(input.value); });
    input.addEventListener("input", () => error(""));
    clear.addEventListener("click", () => choose(""));
    cancel.addEventListener("click", () => { if (!state?.pending) dialog.close(); });
    dialog.addEventListener("cancel", event => { if (state?.pending) event.preventDefault(); });
    dialog.addEventListener("click", event => {
      if (event.target !== dialog || state?.pending) return;
      const bounds = panel.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
    });
    dialog.addEventListener("close", () => {
      // close is queued by the browser. If the picker was reopened before
      // delivery, that event belongs to the previous opening, not this one.
      if (dialog.open) return;
      const previous = state; state = null;
      if (previous) onClose?.(previous);
    });
    return {
      open(id, value, opener) {
        if (state?.pending) return;
        state = { id, opener, pending: false };
        paintCopy();
        const emoji = window.YAAMChatAvatar.normalizeAvatarEmoji(value) || "";
        input.value = emoji;
        for (const button of grid.children) button.setAttribute("aria-pressed", String(button.dataset.emoji === emoji));
        error(""); busy(false);
        if (!dialog.open) dialog.showModal();
        (grid.querySelector('[aria-pressed="true"]') || grid.firstElementChild || input).focus();
      },
      close() { if (!state?.pending) dialog.close(); },
    };
  }
  window.YAAMChatAvatarPicker = { create: createPicker };
})();
