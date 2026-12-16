(function () {
  const providerActions = {
    agents: ["openai"], clear: ["claude", "openai", "qwen", "antigravity"], new: ["claude", "openai", "qwen", "antigravity"],
    reset: ["claude", "qwen"], compress: ["qwen"], "compress-fast": ["qwen"], summarize: ["qwen"],
    copy: ["claude", "openai", "antigravity"], mention: ["openai"], "add-dir": ["claude", "antigravity"],
    rename: ["openai", "claude", "antigravity"], resume: ["openai", "claude", "antigravity"],
    exit: ["openai", "claude", "antigravity"], quit: ["openai", "claude", "antigravity"], plan: ["claude", "antigravity"],
    usage: ["openai", "claude"], compact: ["antigravity"],
  };
  // State-changing commands must act on the visible YAAM conversation, not
  // on a short-lived CLI home whose changes disappear when the command exits.
  function localCommand(value, provider) {
    const match = /^\s*\/([\w-]+)(?:\s+(.*?))?\s*$/s.exec(String(value || ""));
    if (!match) return null;
    const token = match[1].toLowerCase();
    const claudeAliases = { name: "rename", continue: "resume", "allowed-tools": "permissions", cost: "usage", stats: "usage" };
    let name = provider === "claude" && Object.hasOwn(claudeAliases, token) ? claudeAliases[token] : token;
    if (provider === "antigravity" && ["switch", "conversation"].includes(name)) name = "resume";
    if (!["model", "effort", "permissions"].includes(name) && !(Object.hasOwn(providerActions, name) && providerActions[name].includes(provider))) return null;
    let argument = match[2] || "";
    const quoted = /^(["']).*\1$/s.test(argument);
    // Native options and a model followed by a prompt have provider-specific
    // semantics; they are not a single selection for the YAAM dropdown.
    if (["model", "effort"].includes(name) && argument &&
        (argument.startsWith("-") || (!quoted && /\s/.test(argument)))) return null;
    if (/^(["']).*\1$/s.test(argument)) argument = argument.slice(1, -1);
    if (argument && (argument.startsWith("-") || !(["model", "effort", "rename", "add-dir", "plan"].includes(name) ||
        (name === "copy" && ["claude", "antigravity"].includes(provider) && /^[1-9]\d*$/.test(argument))))) return null;
    return { name, argument };
  }
  function activeQuery(value, cursor) {
    const text = typeof value === "string" ? value : "";
    const at = Number.isInteger(cursor) ? cursor : text.length;
    const before = text.slice(0, at);
    const match = /^(?:[ \t]*)(\/[A-Za-z0-9_:-]*)$/.exec(before);
    if (!match) return null;
    const tail = /^[A-Za-z0-9_:-]*/.exec(text.slice(at))[0];
    if (text[at + tail.length] && !/\s/.test(text[at + tail.length])) return null;
    return { prefix: match[1], start: match[0].length - match[1].length, end: at + tail.length };
  }

  function filterCommands(commands, prefix) {
    const needle = String(prefix || "").replace(/^\//, "").toLowerCase();
    const exact = [], aliases = [], prefixes = [], descriptions = [];
    for (const item of commands || []) {
      const tokens = [item.name, ...(item.aliases || [])].map(token => token.slice(1).toLowerCase());
      if (tokens[0] === needle) exact.push(item);
      else if (tokens.includes(needle)) aliases.push(item);
      else if (tokens.some(token => token.startsWith(needle))) prefixes.push(item);
      else if ([item.description, item.usage, ...tokens].some(text => text?.toLowerCase().includes(needle))) descriptions.push(item);
    }
    return [...exact, ...aliases, ...prefixes, ...descriptions];
  }

  function create({ input, menu, getCommands, emptyMessage, translate, onOpen, onClose }) {
    const list = menu.querySelector("[role=listbox]");
    const heading = menu.querySelector(".chat-mention-heading, .chat-slash-heading");
    const previousControls = input.getAttribute("aria-controls");
    const optionPrefix = `${input.id || "chat-input"}-slash-${Math.random().toString(36).slice(2, 8)}`;
    const lifetime = new AbortController();
    const listen = (target, type, listener, capture = false) =>
      target.addEventListener(type, listener, { capture, signal: lifetime.signal });
    let destroyed = false;
    let query = null;
    let selected = 0;
    let composing = false;
    let dismissed = "";
    document.body.append(menu);

    function close() {
      menu.classList.add("hidden");
      input.removeAttribute("aria-activedescendant");
      if (previousControls) input.setAttribute("aria-controls", previousControls);
      else input.removeAttribute("aria-controls");
      query = null;
      onClose?.();
    }

    function position() {
      if (destroyed || menu.classList.contains("hidden")) return;
      const rect = input.getBoundingClientRect();
      const width = Math.min(480, Math.max(280, rect.width), innerWidth - 16);
      menu.style.width = `${width}px`;
      menu.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - width - 8))}px`;
      menu.style.maxHeight = `${Math.max(48, Math.min(280, rect.top - 16))}px`;
      menu.style.top = `${Math.max(8, rect.top - menu.offsetHeight - 8)}px`;
    }

    function choose(item) {
      if (destroyed || !item?.name) return close();
      const active = query || activeQuery(input.value, input.selectionStart);
      const start = active?.start ?? 0;
      const end = active?.end ?? input.selectionStart;
      const token = (item.aliases || []).find(alias => alias.toLowerCase() === active?.prefix.toLowerCase()) || item.name;
      const suffix = /^\s/.test(input.value.slice(end)) ? "" : " ";
      input.focus();
      input.setSelectionRange(start, end);
      const replacement = token + suffix;
      if (!document.execCommand("insertText", false, replacement)) {
        input.setRangeText(replacement, start, end, "end");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      close();
    }

    function select(index) {
      selected = index;
      [...list.querySelectorAll("[role=option]")].forEach((option, i) => {
        option.setAttribute("aria-selected", String(i === selected));
        if (i === selected) {
          input.setAttribute("aria-activedescendant", option.id);
          option.scrollIntoView({ block: "nearest" });
        }
      });
    }

    function update() {
      if (destroyed) return;
      const stamp = `${input.selectionStart}:${input.value}`;
      if (document.activeElement !== input || composing || dismissed === stamp || input.selectionStart !== input.selectionEnd) {
        return close();
      }
      const next = activeQuery(input.value, input.selectionStart);
      if (!next) return close();
      const items = filterCommands(getCommands() || [], next.prefix);
      const same = query?.start === next.start && query?.prefix === next.prefix;
      query = { ...next, items };
      if (heading) heading.textContent = translate("Commands");
      list.setAttribute("aria-label", translate("Commands"));
      list.replaceChildren();
      items.forEach((item, index) => {
        const option = document.createElement("button");
        option.type = "button";
        option.className = "chat-mention-option chat-slash-option";
        option.id = `${optionPrefix}-option-${index}`;
        option.setAttribute("role", "option");
        option.tabIndex = -1;
        const mark = document.createElement("span");
        mark.className = "chat-slash-mark";
        mark.setAttribute("aria-hidden", "true");
        mark.textContent = "/";
        const text = document.createElement("span");
        text.className = "chat-mention-option-text";
        const name = document.createElement("span");
        name.className = "chat-mention-name";
        name.textContent = item.usage || item.name;
        const path = document.createElement("span");
        path.className = "chat-mention-path";
        path.textContent = item.description || "";
        text.append(name, path);
        option.append(mark, text);
        option.addEventListener("pointerdown", (event) => event.preventDefault());
        option.addEventListener("click", () => choose(item));
        option.addEventListener("pointermove", () => select(index));
        list.append(option);
      });
      if (!items.length) {
        const empty = document.createElement("div");
        empty.className = "chat-mention-empty";
        empty.textContent = translate(emptyMessage?.() || "No matching commands");
        list.append(empty);
        input.removeAttribute("aria-activedescendant");
      }
      menu.classList.remove("hidden");
      if (list.id) input.setAttribute("aria-controls", list.id);
      onOpen?.();
      position();
      if (items.length) select(same ? Math.min(selected, items.length - 1) : 0);
    }

    listen(input, "keydown", (event) => {
      if (event.isComposing || composing || !query || menu.classList.contains("hidden")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        dismissed = `${input.selectionStart}:${input.value}`;
        close();
      } else if (["ArrowDown", "ArrowUp"].includes(event.key) && query.items.length) {
        event.preventDefault();
        select((selected + (event.key === "ArrowDown" ? 1 : -1) + query.items.length) % query.items.length);
      } else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && query.items.length) {
        const item = query.items[selected];
        if (event.key === "Enter" && input.selectionStart === input.value.length &&
            [item.name, ...(item.aliases || [])].some(token => token.toLowerCase() === query.prefix.toLowerCase())) {
          close();
          return; // Let the composer's normal Enter handler submit exactly what was typed.
        }
        event.preventDefault();
        choose(item);
      }
    }, true);
    listen(input, "input", () => { dismissed = ""; update(); });
    listen(input, "click", update);
    listen(input, "keyup", (event) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) update();
    });
    listen(input, "focus", update);
    listen(input, "blur", close);
    listen(document, "pointerdown", (event) => {
      if (event.target !== input && !menu.contains(event.target)) close();
    });
    listen(document, "scroll", (event) => { if (!menu.contains(event.target)) position(); }, true);
    listen(window, "resize", position);
    function destroy() {
      if (destroyed) return;
      destroyed = true;
      close();
      lifetime.abort();
      menu.replaceChildren();
      menu.remove();
    }
    return { update, close, choose, destroy, activeQuery, filterCommands };
  }

  const api = { create, activeQuery, filterCommands, localCommand };
  if (typeof window === "object" && window) window.YAAMChatSlash = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})();
