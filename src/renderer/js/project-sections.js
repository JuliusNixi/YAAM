/* Each section owns one live view and its inspectors. Tabs select a view in
 * the focused pane. Dragging a tab or sidebar entry splits at the chosen edge. */
window.YAAMProjectSections = (() => {
  let focused = null;
  let split = false;
  const ownsKeys = name => !split || focused?.name === name;

  function create({ onVisibility, onFocus }) {
    const main = document.querySelector("main");
    main.classList.add("project-section-workspace");
    const tabs = document.createElement("div");
    tabs.className = "project-section-tabs";
    const viewport = document.createElement("div");
    viewport.className = "project-section-viewport";
    const layout = document.createElement("div");
    layout.className = "project-section-layout";
    viewport.append(layout);
    const parked = document.createElement("div");
    parked.hidden = true;
    main.append(tabs, viewport, parked);
    const panes = window.YAAMPaneLayout.create({
      view: viewport, layout, minWidth: 360, minHeight: 240,
      onRender: ({ multiple }) => { split = multiple; },
    });
    const sections = new Map();
    const open = new Set();
    const dragType = "application/x-yaam-project-section";
    let dragging;

    function button(key, content) {
      const el = document.createElement("button");
      el.type = "button";
      el.dataset.i18nAria = el.dataset.i18nTitle = key;
      el.title = t(key);
      el.setAttribute("aria-label", el.title);
      el.textContent = content;
      return el;
    }

    function focus(section) {
      if (focused === section) return;
      focused = section;
      for (const item of sections.values()) {
        const active = item === section;
        item.nav.classList.toggle("menu-active", active);
        item.root.classList.toggle("is-current", active);
        item.tab.classList.toggle("is-current", active);
        item.select.setAttribute("aria-pressed", String(active));
      }
      onFocus();
    }

    function syncTabs() {
      for (const item of open) {
        if (item.tab.parentElement !== tabs) {
          // A closed tab can miss a language change while detached.
          for (const button of item.tab.children) {
            button.title = t(button.dataset.i18nTitle);
            button.setAttribute("aria-label", button.title);
          }
          item.select.textContent = item.select.title;
          tabs.append(item.tab);
        }
        const visible = Boolean(panes.leafFor(item));
        item.tab.classList.toggle("is-visible", visible);
        item.beside.hidden = visible;
        item.close.hidden = open.size === 1;
      }
    }

    function setHidden(item, hidden) {
      item.view.classList.toggle("hidden", hidden);
      for (const el of item.autoPanels) el.classList.toggle("hidden", hidden);
    }

    function park(item) {
      // Capture the reading position and editor state while still laid out.
      onVisibility(item.name, false);
      setHidden(item, true);
      parked.moveBefore(item.root, null);
    }

    function show(name, target = focused, edge) {
      const item = sections.get(name);
      if (!item) return;
      const leaf = panes.leafFor(item);
      if (leaf && (!edge || target === item)) {
        focus(item);
        reveal(item);
        return;
      }
      if (leaf) {
        parked.moveBefore(item.root, null);
        panes.close(leaf);
      }
      const destination = panes.leafFor(target);
      open.add(item);
      if (edge && destination) panes.split(destination, item, edge);
      else {
        if (destination) park(target);
        panes.show(item, destination);
      }
      focus(item);
      syncTabs();
      if (!leaf) {
        setHidden(item, false);
        onVisibility(item.name, true);
      }
      reveal(item);
    }

    function reveal(item) {
      const nearest = { block: "nearest", inline: "nearest" };
      item.tab.scrollIntoView(nearest);
      if (split) item.root.scrollIntoView(nearest);
    }

    function close(item) {
      if (open.size <= 1) return;
      open.delete(item);
      item.tab.remove();
      const leaf = panes.leafFor(item);
      if (leaf) {
        park(item);
        panes.close(leaf);
        if (panes.isEmpty) show([...open].at(-1).name, null);
        else if (focused === item) focus(panes.leaves()[0].record);
      }
      syncTabs();
    }

    function dragSource(el, item) {
      el.draggable = true;
      el.addEventListener("dragstart", event => {
        dragging = item;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(dragType, item.name);
        viewport.classList.add("is-dragging-section");
      });
    }

    function endDrag() {
      dragging = null;
      viewport.classList.remove("is-dragging-section");
      panes.clearPreview();
    }

    for (const view of main.querySelectorAll(":scope > [id$='-view']")) {
      const name = view.id.slice(0, -5);
      const nav = document.getElementById("nav-" + name);
      const key = nav.querySelector(".sidebar-label").dataset.i18n;
      const root = document.createElement("section");
      root.className = "project-section-pane";
      root.dataset.section = name;
      root.dataset.i18nAria = key;
      root.setAttribute("aria-label", t(key));
      const header = document.createElement("header");
      header.className = "project-section-heading";
      header.dataset.i18n = key;
      header.textContent = t(key);
      const row = document.createElement("div");
      row.className = "project-section-row";
      const center = document.createElement("div");
      center.className = "project-section-center";
      parked.append(root);
      root.append(header, row);
      row.append(center);
      center.moveBefore(view, null);

      const tab = document.createElement("div");
      tab.className = "project-section-tab";
      tab.dataset.section = name;
      const select = button(key, t(key));
      select.dataset.i18n = key;
      select.setAttribute("aria-controls", view.id);
      const beside = button("Open to the side", "◫");
      const closeButton = button("Close panel", "×");
      tab.append(select, beside, closeButton);
      const item = { name, view, nav, root, row, tab, select, beside, close: closeButton, autoPanels: [] };
      sections.set(name, item);
      for (const el of [nav, select]) {
        dragSource(el, item);
        el.addEventListener("click", event => {
          event.preventDefault();
          show(name, focused, event.shiftKey ? "right" : null);
        });
      }
      nav.href = "#" + view.id;
      nav.dataset.i18nAria = key;
      nav.setAttribute("aria-label", t(key));
      nav.dataset.i18nTitle = "Drag to a pane edge or Shift-click to open beside it";
      nav.title = t("Drag to a pane edge or Shift-click to open beside it");
      beside.addEventListener("click", () => show(name, focused, "right"));
      closeButton.addEventListener("click", () => close(item));
      for (const event of ["pointerdown", "focusin"]) root.addEventListener(event, () => focus(item), true);
      for (const type of ["dragover", "drop"]) root.addEventListener(type, event => {
        if (!dragging || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        event.stopPropagation();
        const edge = panes.edgeAt(root, event);
        if (type === "dragover") {
          event.dataTransfer.dropEffect = dragging === item ? "none" : "move";
          if (dragging !== item) panes.showPreview(item, edge, t("Open to the side"));
          else panes.clearPreview();
        } else {
          const incoming = dragging;
          endDrag();
          if (incoming !== item) show(incoming.name, item, edge);
        }
      }, true);
      root.addEventListener("dragleave", event => {
        if (panes.previewPane === item && !root.contains(event.relatedTarget)) panes.clearPreview();
      });
    }
    for (const panel of main.parentElement.querySelectorAll(":scope > aside:not(#project-sidebar)")) {
      const name = panel.dataset.sectionOwner || "workflow";
      const item = sections.get(name);
      const divider = document.getElementById(panel.id + "-divider");
      for (const el of [divider, panel]) {
        item.row.moveBefore(el, null);
        if (name === "code" || name === "chat") item.autoPanels.push(el);
      }
    }
    document.addEventListener("dragend", endDrag);
    window.addEventListener("blur", endDrag);
    show("chat", null);
  }
  return { create, ownsKeys };
})();
