// The caption buttons stay in Electron's Windows Controls Overlay. The rest
// of the frame uses the same theme and translations as the current page.
(() => {
  if (window.YAAM?.platform !== "win32") return;
  const root = document.documentElement;
  const frame = document.createElement("div");
  frame.className = "window-chrome";
  const title = document.createElement("div");
  title.className = "window-caption";
  const updateTitle = () => { title.textContent = document.title || "YAAM"; };
  updateTitle();
  new MutationObserver(updateTitle).observe(document.querySelector("title"), {
    childList: true, subtree: true, characterData: true,
  });
  frame.append(title);
  document.body.prepend(frame);
  root.classList.add("windows-frame");
  if (root.dataset.i18nTitle === "Credits") return;

  const menu = document.createElement("div");
  menu.className = "window-menubar";
  menu.setAttribute("role", "menubar");
  frame.append(menu);
  root.classList.add("with-window-menu");
  let returnFocus;
  function restoreFocus() {
    if (returnFocus?.isConnected) returnFocus.focus();
    if (menu.contains(document.activeElement)) document.activeElement.blur();
  }
  const buttons = ["File", "Edit", "View", "Window"].map(id => {
    const button = document.createElement("button");
    button.type = "button";
    button.tabIndex = -1;
    button.dataset.i18n = id;
    button.textContent = window.t?.(id) || id;
    button.setAttribute("role", "menuitem");
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    // Keep Edit commands targeted at the active editor and its selection.
    button.addEventListener("mousedown", event => event.preventDefault());
    button.addEventListener("click", async () => {
      if (menu.contains(document.activeElement)) restoreFocus();
      const { left, bottom } = button.getBoundingClientRect();
      button.setAttribute("aria-expanded", "true");
      try { await window.YAAM.popupWindowMenu(id, left, bottom); }
      finally { button.setAttribute("aria-expanded", "false"); }
    });
    menu.append(button);
    return button;
  });

  function toggleMenuFocus() {
    if (menu.contains(document.activeElement)) {
      restoreFocus();
    } else {
      returnFocus = document.activeElement;
      buttons[0].focus();
    }
  }
  let altAlone = false;
  window.addEventListener("blur", () => { altAlone = false; });
  window.addEventListener("keyup", event => {
    if (event.key === "Alt" && altAlone) toggleMenuFocus();
    altAlone = false;
  });
  window.addEventListener("keydown", event => {
    altAlone = event.key === "Alt" && !event.ctrlKey && !event.shiftKey && !event.metaKey;
    if (event.defaultPrevented || event.ctrlKey || event.shiftKey || event.metaKey) return;
    if (event.key === "F10" && !event.altKey) {
      event.preventDefault();
      if (!event.repeat) toggleMenuFocus();
      return;
    }
    if (event.altKey && event.key.length === 1) {
      const button = buttons.find(item => item.textContent[0]?.toLowerCase() === event.key.toLowerCase());
      if (button) { event.preventDefault(); button.click(); }
      return;
    }
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    switch (event.key) {
      case "ArrowLeft": buttons[(index + buttons.length - 1) % buttons.length].focus(); break;
      case "ArrowRight": buttons[(index + 1) % buttons.length].focus(); break;
      case "ArrowDown": buttons[index].click(); break;
      case "Escape": toggleMenuFocus(); break;
      default: return;
    }
    event.preventDefault();
  });
})();
