/* Collapse the complete composer while its DOM, undo history and pending work stay alive. */
(() => {
  function create({ root, input, field, translate = key => key, beforeChange = () => {}, afterChange = () => {}, onChange = () => {} }) {
    const box = root.querySelector(".chat-composer-box");
    const collapse = field("chat-composer-collapse");
    const restore = field("chat-composer-restore");
    const lifetime = new AbortController();
    let collapsed = false;

    function refresh() {
      collapse?.setAttribute("aria-label", translate("Collapse message input"));
      collapse?.setAttribute("title", translate("Collapse message input"));
      restore?.setAttribute("aria-label", translate("Show message input"));
      restore?.setAttribute("title", translate("Show message input"));
      const label = restore?.querySelector("[data-composer-restore-label]");
      if (label) label.textContent = translate("Show message input");
      collapse?.setAttribute("aria-expanded", String(!collapsed));
      restore?.setAttribute("aria-expanded", String(!collapsed));
      if (collapse) collapse.hidden = collapsed;
      if (restore) restore.hidden = !collapsed;
      box?.classList.toggle("is-composer-collapsed", collapsed);
      root.querySelector(".chat-composer")?.classList.toggle("is-composer-collapsed", collapsed);
    }

    function set(value, { persist = true, focus = false } = {}) {
      const next = value === true;
      if (next !== collapsed) {
        beforeChange(next);
        collapsed = next;
        refresh();
        afterChange(next);
        if (persist) onChange(next);
      }
      if (focus) (collapsed ? restore : input)?.focus({ preventScroll: true });
    }
    collapse?.addEventListener("click", () => set(true, { focus: true }), { signal: lifetime.signal });
    restore?.addEventListener("click", () => set(false, { focus: true }), { signal: lifetime.signal });
    refresh();
    return { set, refresh, get collapsed() { return collapsed; },
      focus() { (collapsed ? restore : input)?.focus({ preventScroll: true }); },
      destroy() { lifetime.abort(); } };
  }
  window.YAAMChatComposerCollapse = { create };
})();
