/* File explorer of the Code section. It shows <project>/codebase only, one
 * folder level at a time, and draws its rows with the knowledge-base tree so
 * both explorers look and drag alike. File operations live in the workspace. */
(() => {
  "use strict";
  // DataTransfer reports formats in lowercase: keep these lowercase so types.includes() matches.
  const FILE_DRAG = "application/x-yaam-code-file";

  function create({ list, scroll, empty, error, host }) {
    const dirs = new Map();          // folder path -> { entries, truncated, total }
    const expanded = new Set();      // folder paths shown open
    let selected = "";               // keyboard and toolbar target
    let open = new Set(), dirty = new Set();
    let clipboard = null;            // { path, kind, cut }
    let token = 0, failed = false;

    const parentOf = rel => (typeof kbRelParent === "function" ? kbRelParent(rel) : rel.split("/").slice(0, -1).join("/"));
    const rowOf = rel => [...list.querySelectorAll("[data-kb-path]")].find(row => row.dataset.kbPath === rel) || null;
    const rows = () => [...list.querySelectorAll(".kb-explorer-row")].filter(row => row.getClientRects().length);
    const itemOf = rel => {
      for (const { entries } of dirs.values()) { const found = entries.find(entry => entry.path === rel); if (found) return found; }
      return null;
    };

    async function loadDir(rel) {
      let result;
      try { result = await window.YAAM?.listCodebase?.(rel); }
      catch { result = null; }
      if (!result?.ok) return false;
      dirs.set(rel, { entries: result.entries || [], truncated: result.truncated === true, total: result.total || 0 });
      return true;
    }

    // Reloads what is visible; folders that disappeared simply close.
    async function refresh() {
      const current = ++token;
      const wanted = ["", ...[...expanded].sort()];
      const loaded = await Promise.all(wanted.map(rel => loadDir(rel).then(ok => [rel, ok])));
      if (current !== token) return;
      failed = !loaded[0][1];
      for (const [rel, ok] of loaded) if (!ok && rel && !host.isMoving(rel)) { expanded.delete(rel); dirs.delete(rel); }
      for (const rel of [...dirs.keys()]) if (rel && !expanded.has(rel)) dirs.delete(rel);
      if (selected && !itemOf(selected)) selected = "";
      render();
    }

    function tree(rel) {
      return (dirs.get(rel)?.entries || []).map(entry => entry.kind !== "folder" ? entry
        : { ...entry, children: expanded.has(entry.path) ? tree(entry.path) : [] });
    }

    function paint() {
      for (const row of list.querySelectorAll("[data-kb-path]")) {
        const rel = row.dataset.kbPath, isSelected = rel === selected;
        row.classList.toggle("is-selected", isSelected);
        row.classList.toggle("is-kb-open", open.has(rel));
        row.classList.toggle("is-cut", Boolean(clipboard?.cut) && (rel === clipboard.path || rel.startsWith(`${clipboard.path}/`)));
        const modified = dirty.has(rel) || (row.dataset.kbKind === "folder" && [...dirty].some(file => file.startsWith(`${rel}/`)));
        row.classList.toggle("is-modified", modified);
        row.setAttribute("aria-selected", String(isSelected));
        row.tabIndex = isSelected ? 0 : -1;
      }
      const focusable = list.querySelector('[data-kb-path][tabindex="0"]') || list.querySelector("[data-kb-path]");
      if (focusable) focusable.tabIndex = 0;
    }

    function decorateRow(row, item, { icon, label }) {
      row.setAttribute("role", "treeitem");
      label.textContent = item.name;
      row.title = item.path;
      // An open folder without rows yet is still reading the disk.
      if (item.kind === "folder" && expanded.has(item.path)) row.setAttribute("aria-busy", String(!dirs.has(item.path)));
      if (item.kind === "file") {
        icon.className = "kb-row-icon code-file-icon";
        icon.dataset.icon = window.YAAMCodeFileTypes?.iconFor(item.name) || "file";
      }
      const mark = document.createElement("span");
      mark.className = "code-row-modified";
      mark.setAttribute("aria-hidden", "true");
      row.querySelector(".kb-explorer-name")?.append(mark);
      row.addEventListener("pointerdown", () => select(item.path, { focus: false }));
      row.addEventListener("dblclick", event => { if (item.kind === "file") { event.preventDefault(); host.openFile(item.path, { focus: true }); } });
    }

    function render() {
      const focusedPath = list.contains(document.activeElement) ? document.activeElement.closest("[data-kb-path]")?.dataset.kbPath : "";
      const top = scroll.scrollTop;
      const resources = tree("");
      empty.classList.toggle("hidden", failed || resources.length > 0);
      error.classList.toggle("hidden", !failed);
      error.textContent = failed ? t("Could not load the codebase.") : "";
      // Folders start closed; only the remembered ones are open.
      const collapsed = new Set();
      const visit = items => { for (const item of items) if (item.kind === "folder") {
        if (!expanded.has(item.path)) collapsed.add(kbItemId(item));
        visit(item.children);
      } };
      visit(resources);
      list._kbCollapsed = collapsed;
      renderKbExplorer(list, {
        resources, mode: "browse", reservedFolders: false, decorateRow,
        onOpenFile: item => host.openFile(item.path),
        onToggleFolder: (item, isOpen) => toggleFolder(item.path, isOpen),
        onFolderMenu: (event, item) => { select(item.path); host.showMenu(event, item); },
        onMoveFile: (from, toDir, kind) => host.move(from, toDir === "__self__" ? from : toDir, kind),
        onDragStart: (event, item) => {
          // The same drag moves entries inside the tree and opens files in panels.
          event.dataTransfer.effectAllowed = "copyMove";
          if (item.kind === "file") { event.dataTransfer.setData(FILE_DRAG, item.path); host.dragStart(item.path); }
        },
        onDragEnd: () => host.dragEnd(),
      });
      for (const [rel, info] of dirs) {
        if (!info.truncated) continue;
        const note = document.createElement("p");
        note.className = "code-explorer-note";
        note.textContent = t("{count} more items are not shown.", { count: info.total - info.entries.length });
        const group = rel ? rowOf(rel)?.nextElementSibling : list;
        if (group?.classList.contains(rel ? "kb-explorer-children" : "kb-explorer")) group.append(note);
      }
      paint();
      scroll.scrollTop = top;
      if (focusedPath) rowOf(focusedPath)?.focus({ preventScroll: true });
    }

    async function toggleFolder(rel, isOpen) {
      if (!isOpen) { expanded.delete(rel); host.changed(); return; }
      expanded.add(rel);
      host.changed();
      if (dirs.has(rel)) { render(); return; }
      rowOf(rel)?.setAttribute("aria-busy", "true");
      const current = token;
      const ok = await loadDir(rel);
      if (current !== token) return;
      if (!ok) { expanded.delete(rel); await host.error("Could not load the codebase."); }
      render();
    }

    function select(rel, { focus = true } = {}) {
      selected = rel;
      paint();
      if (focus) rowOf(rel)?.focus({ preventScroll: true });
      rowOf(rel)?.scrollIntoView({ block: "nearest" });
    }

    // Opens the ancestors of a path and selects it (after create, paste, open).
    async function reveal(rel) {
      const parts = rel.split("/");
      for (let depth = 1; depth < parts.length; depth += 1) expanded.add(parts.slice(0, depth).join("/"));
      await refresh();
      if (itemOf(rel)) select(rel, { focus: false });
      host.changed();
    }

    // Where a new or pasted entry goes: the selected folder, or the folder of
    // the selected file, or the root.
    function targetFolder(item = itemOf(selected)) {
      if (!item) return "";
      return item.kind === "folder" ? item.path : parentOf(item.path);
    }

    list.addEventListener("keydown", event => {
      if (event.target.closest("input, textarea") || event.isComposing) return;
      const row = event.target.closest?.("[data-kb-path]");
      const item = row ? itemOf(row.dataset.kbPath) : null;
      const visible = rows(), index = visible.indexOf(row);
      const command = event.ctrlKey || event.metaKey;
      const go = next => { if (next) { event.preventDefault(); select(next.dataset.kbPath); } };
      if (event.key === "ArrowDown") go(visible[index + 1] || (index < 0 ? visible[0] : null));
      else if (event.key === "ArrowUp") go(visible[index - 1]);
      else if (event.key === "Home") go(visible[0]);
      else if (event.key === "End") go(visible.at(-1));
      else if (!item) return;
      else if (event.key === "ArrowRight" && item.kind === "folder") {
        event.preventDefault();
        if (!expanded.has(item.path)) row.click(); else go(visible[index + 1]);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (item.kind === "folder" && expanded.has(item.path)) row.click();
        else if (parentOf(item.path)) select(parentOf(item.path));
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (item.kind === "folder") row.click(); else host.openFile(item.path, { focus: event.key === "Enter" });
      } else if (event.key === "F2") { event.preventDefault(); host.action("rename", item); }
      else if (event.key === "Delete" || (event.key === "Backspace" && command)) { event.preventDefault(); host.action("delete", item); }
      else if (command && !event.shiftKey && !event.altKey && ["c", "x", "v"].includes(event.key.toLowerCase())) {
        event.preventDefault();
        host.action({ c: "copy", x: "cut", v: "paste" }[event.key.toLowerCase()], item);
      }
    });

    // A right click on the empty area targets the codebase root.
    scroll.addEventListener("contextmenu", event => {
      if (event.target.closest("[data-kb-path]")) return;
      event.preventDefault();
      selected = "";
      paint();
      host.showMenu(event, null);
    });
    scroll.addEventListener("pointerdown", event => {
      if (event.target.closest("[data-kb-path]") || event.button !== 0) return;
      selected = "";
      paint();
    });

    // Files dragged in from the operating system are copied into the folder
    // under the pointer. Internal drags are handled by the shared tree.
    const isOsDrag = event => window.YAAMChatFileDrop?.isOsFileDrag(event) === true;
    const dropFolder = event => {
      const row = event.target.closest?.("[data-kb-path]");
      return { row, dir: row ? (row.dataset.kbKind === "folder" ? row.dataset.kbPath : parentOf(row.dataset.kbPath)) : "" };
    };
    scroll.addEventListener("dragover", event => {
      if (!isOsDrag(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      kbClearDropTargets(list);
      (dropFolder(event).row || list).classList.add("is-drop-target");
    });
    scroll.addEventListener("dragleave", event => { if (!scroll.contains(event.relatedTarget)) kbClearDropTargets(list); });
    scroll.addEventListener("drop", event => {
      if (!isOsDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      kbClearDropTargets(list);
      const paths = [...event.dataTransfer.files].map(file => window.YAAM?.droppedChatFilePath?.(file)).filter(Boolean);
      if (paths.length) host.importFiles(paths, dropFolder(event).dir);
    });

    return {
      FILE_DRAG, refresh, reveal, select, targetFolder, itemOf,
      get selected() { return itemOf(selected); },
      get clipboard() { return clipboard; },
      set clipboard(value) { clipboard = value; paint(); },
      get expanded() { return [...expanded]; },
      set expanded(paths) { expanded.clear(); for (const rel of paths || []) if (rel) expanded.add(rel); },
      setOpen(paths) { open = new Set(paths); paint(); },
      setDirty(paths) { dirty = new Set(paths); paint(); },
      // Keeps open folders and the selection when an entry gets a new path.
      retarget(from, to) {
        const move = rel => (rel === from ? to : rel.startsWith(`${from}/`) ? `${to}${rel.slice(from.length)}` : rel);
        const moved = [...expanded].map(move);
        expanded.clear();
        for (const rel of moved) expanded.add(rel);
        selected = selected ? move(selected) : "";
        if (clipboard) clipboard = { ...clipboard, path: move(clipboard.path) };
      },
      forget(rel) {
        for (const item of [...expanded]) if (item === rel || item.startsWith(`${rel}/`)) expanded.delete(item);
        if (clipboard && (clipboard.path === rel || clipboard.path.startsWith(`${rel}/`))) clipboard = null;
      },
      collapseAll() { expanded.clear(); host.changed(); return refresh(); },
      focus() { (rowOf(selected) || list.querySelector("[data-kb-path]"))?.focus({ preventScroll: true }); },
    };
  }

  window.YAAMCodeExplorer = { create, FILE_DRAG };
})();
