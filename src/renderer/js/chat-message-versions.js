/* Only mount the timestamp choices while the native, anchored popover is open. */
(() => {
  const formatters = new Map();
  function timestamp(value, locale) {
    if (!value || !Number.isFinite(Date.parse(value))) return "";
    if (!formatters.has(locale)) formatters.set(locale, new Intl.DateTimeFormat(locale || undefined, {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
      second: "2-digit", fractionalSecondDigits: 3,
    }));
    return formatters.get(locale).format(new Date(value));
  }

  function button(message, { selected, select, t, locale, draftTime }) {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "chat-version-button hover-relief";
    trigger.setAttribute("aria-haspopup", "menu");
    const menu = document.createElement("div");
    menu.popover = "auto";
    menu.className = "chat-version-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", t("Message versions"));
    trigger.popoverTargetElement = menu;

    function labelTrigger() {
      const history = selected !== undefined;
      trigger.classList.toggle("is-historical", history);
      const version = history ? t("Version {n}", { n: selected + 1 }) : "";
      const stamp = history ? timestamp(message.messageVersionTimes?.[selected], locale) : "";
      trigger.title = [t("Message versions"), version, stamp].filter(Boolean).join(" · ");
      trigger.setAttribute("aria-label", trigger.title);
    }
    labelTrigger();

    menu.addEventListener("beforetoggle", event => {
      if (event.newState !== "open") return;
      const versions = message.messageVersions;
      const latest = (message.contextAnswer ?? message.answerText ?? window.YAAMLlmOutput.answerText(message.content)).trim();
      const last = versions.length - 1 + Number(Boolean(latest && latest !== versions.at(-1)));
      const rows = document.createDocumentFragment();
      for (let i = 0; i <= last; i++) {
        const current = i === last;
        const checked = i === (selected ?? last);
        const row = document.createElement("button");
        row.type = "button";
        row.setAttribute("role", "menuitemradio");
        row.setAttribute("aria-checked", String(checked));
        row.autofocus = checked;
        row.tabIndex = checked ? 0 : -1;
        const version = t(current ? "Version {n} (current)" : "Version {n}", { n: i + 1 });
        const at = message.messageVersionTimes?.[i] || (current && (message.sentAt || draftTime()));
        const stamp = timestamp(at, locale);
        if (stamp) {
          const time = document.createElement("time");
          time.dateTime = at;
          time.textContent = stamp;
          row.append(time);
        } else row.textContent = version; // Legacy transcripts have no per-edit clock.
        row.title = version;
        row.setAttribute("aria-label", [version, stamp].filter(Boolean).join(" · "));
        row.addEventListener("click", () => {
          menu.hidePopover();
          trigger.focus({ preventScroll: true });
          const next = current ? undefined : i;
          if (selected === next) return;
          selected = next;
          labelTrigger();
          select(next);
        });
        rows.append(row);
      }
      menu.replaceChildren(rows);
    });
    menu.addEventListener("toggle", () => {
      if (!menu.matches(":popover-open")) menu.replaceChildren();
    });
    menu.addEventListener("keydown", event => {
      const items = [...menu.children];
      const index = items.indexOf(document.activeElement);
      const to = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      items[(to + items.length) % items.length].focus();
    });
    const controls = document.createDocumentFragment();
    controls.append(trigger, menu);
    return controls;
  }
  window.YAAMMessageVersions = { button };
})();
