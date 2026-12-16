function kbItemId(item) {
  const kind = String(item?.kind || "").trim();
  const name = String(item?.name || "").trim();
  if (!kind || !name) return "";
  if (kind === "mcp") {
    const server = String(item.server || "").trim();
    if (!server) return "";
    return `mcp:${server}/${name}`;
  }
  const loc = String(item.path || name).trim();
  return `${kind}:${encodeURIComponent(loc)}`;
}

function kbParseItemId(id) {
  const text = String(id || "");
  const colon = text.indexOf(":");
  if (colon <= 0) return null;
  const kind = text.slice(0, colon);
  const rest = text.slice(colon + 1);
  if (!kind || !rest) return null;
  if (kind === "mcp") {
    const split = rest.indexOf("/");
    if (split <= 0 || split === rest.length - 1) return null;
    return {
      kind: "mcp",
      server: rest.slice(0, split),
      name: rest.slice(split + 1),
    };
  }
  try {
    return { kind, name: decodeURIComponent(rest) };
  } catch {
    return { kind, name: rest };
  }
}

function kbMcpId(item) {
  return item?.kind === "mcp" ? kbItemId(item) : kbItemId({ kind: "mcp", ...item });
}

function kbFlattenItems(resources, out = []) {
  for (const item of resources || []) {
    if (kbItemId(item)) out.push(item);
    if (Array.isArray(item?.children)) kbFlattenItems(item.children, out);
  }
  return out;
}

// "markdown", "pdf" or "audio" for a disk file: the listing says it, the
// extension decides for saved references that predate the listing field.
function kbFileType(item) {
  if (!item || typeof item !== "object" || item.kind !== "file") return "";
  if (item.fileType) return item.fileType;
  const types = typeof globalThis !== "undefined" ? globalThis.YAAMKbFileTypes : null;
  const name = String(item.path || item.name || "");
  return types ? types.kbFileType(name) : (/\.md$/i.test(name) ? "markdown" : "");
}

function kbTypeLabel(item) {
  const kind = typeof item === "string" ? item : item?.kind;
  if (kind === "mcp") return t("MCP");
  if (kind === "folder") return t("Folder");
  if (kind === "file") {
    const docType = typeof item === "object" ? item.docType : "";
    if (docType) return t(docType);
    const type = kbFileType(item);
    if (type === "pdf") return t("PDF");
    if (type === "audio") return t("Audio");
    if (type && type !== "markdown") return String(type);
    return t("Markdown");
  }
  return kind || "";
}

function kbIconClass(kind, item) {
  if (kind === "mcp") return "kb-row-icon-mcp";
  if (kind === "folder") return "kb-row-icon-folder";
  const type = kbFileType(item);
  if (type === "pdf") return "kb-row-icon-file kb-row-icon-pdf";
  if (type === "audio") return "kb-row-icon-file kb-row-icon-audio";
  return "kb-row-icon-file";
}

function kbDisplayName(item) {
  if (item?.kind === "folder" && item.name === "MCP") return t("MCP");
  if (item?.kind === "file") {
    if (item.label) return item.label;
    const name = item.name || "";
    return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
  }
  return item?.label || item?.name || "";
}

function kbSyncSelection(container, selected) {
  for (const row of container?.querySelectorAll("[data-kb-id]") || []) {
    const checked = selected.has(row.dataset.kbId);
    row.classList.toggle("is-selected", checked);
    const checkbox = row.querySelector(".kb-system-checkbox");
    if (checkbox) checkbox.checked = checked;
  }
}

function kbSystemTitle(row) {
  return [row.dataset.kbSystemLabel, t(row.dataset.kbDescription), row.dataset.kbFixed === "true"
    ? t("Automatically managed by the chat. Cannot be deselected.") : ""].filter(Boolean).join("\n");
}

function kbRelParent(rel) {
  const text = String(rel || "").replace(/\\/g, "/");
  const index = text.lastIndexOf("/");
  return index === -1 ? "" : text.slice(0, index);
}

// DataTransfer reports formats in lowercase: keep these lowercase so types.includes() matches.
const KB_FILE_DRAG = "application/x-yaam-kb-file";
const KB_ITEM_DRAG = "application/x-yaam-kb-item";

function kbClearDropTargets(container) {
  if (!container) return;
  container.classList.remove("is-drop-target");
  for (const el of container.querySelectorAll(".is-drop-target")) {
    el.classList.remove("is-drop-target");
  }
}

function kbIsSkillsFolder(item) {
  if (!item || item.kind !== "folder") return false;
  const rel = String(item.path || item.name || "").replace(/\\/g, "/");
  const parts = rel.split("/").filter(Boolean);
  return parts.length === 1 && parts[0].toLowerCase() === "skills";
}

function kbDropHit(event, container) {
  const node = event.target instanceof Element ? event.target : null;
  if (!node || !container.contains(node)) {
    return { kind: "root", path: "", el: container };
  }
  const fileRow = node.closest(".kb-explorer-row.is-disk-file");
  if (fileRow && container.contains(fileRow)) {
    return {
      kind: "folder",
      path: kbRelParent(fileRow.dataset.kbPath || ""),
      el: fileRow,
    };
  }
  const folderRow = node.closest(".kb-explorer-row.is-disk-folder");
  if (folderRow && container.contains(folderRow)) {
    return { kind: "folder", path: folderRow.dataset.kbPath || "", el: folderRow };
  }
  const group = node.closest(".kb-explorer-children");
  if (group && container.contains(group)) {
    const parentId = group.dataset.kbParent || "";
    const parentRow = parentId
      ? container.querySelector(`[data-kb-folder="${CSS.escape(parentId)}"]`)
      : null;
    if (parentRow?.dataset.kbKind === "folder") {
      return { kind: "folder", path: parentRow.dataset.kbPath || "", el: group };
    }
    if (parentRow?.dataset.kbMcp) {
      return { kind: "mcp", path: "", el: group };
    }
  }
  const mcp = node.closest("[data-kb-mcp]");
  if (mcp) {
    return { kind: "mcp", path: "", el: mcp.closest(".kb-explorer-row, .kb-explorer-children") || mcp };
  }
  return { kind: "root", path: "", el: container };
}

function kbHasItemDrag(event) {
  const types = event.dataTransfer?.types;
  if (!types) return false;
  const list = [...types];
  return list.includes(KB_ITEM_DRAG) || list.includes(KB_FILE_DRAG);
}

function kbParseDrag(event) {
  const item = event.dataTransfer.getData(KB_ITEM_DRAG);
  if (item && item.includes("\t")) {
    const tab = item.indexOf("\t");
    return { kind: item.slice(0, tab), path: item.slice(tab + 1) };
  }
  const file = event.dataTransfer.getData(KB_FILE_DRAG);
  if (file) return { kind: "file", path: file };
  return null;
}

function kbNestedDest(from, dest) {
  if (!from || !dest) return false;
  return dest === from || dest.startsWith(`${from}/`);
}

function kbBindExplorerDrop(container) {
  if (!container || container._kbDropBound) return;
  container._kbDropBound = true;
  container.addEventListener("dragover", (event) => {
    if (!kbHasItemDrag(event)) return;
    event.preventDefault();
    const from = container._kbDragFrom || "";
    const kind = container._kbDragKind || "file";
    const hit = kbDropHit(event, container);
    const dest = hit.kind === "mcp" ? "" : hit.path || "";
    const invalid =
      hit.kind === "mcp" || (kind === "folder" && kbNestedDest(from, dest));
    event.dataTransfer.dropEffect = invalid ? "none" : "move";
    kbClearDropTargets(container);
    if (!invalid) (hit.el || container).classList.add("is-drop-target");
  });
  container.addEventListener("dragleave", (event) => {
    const next = event.relatedTarget;
    if (next instanceof Node && container.contains(next)) return;
    kbClearDropTargets(container);
  });
  container.addEventListener("drop", (event) => {
    if (!kbHasItemDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const dragged = kbParseDrag(event);
    kbClearDropTargets(container);
    container.classList.remove("is-kb-dragging");
    container._kbDragFrom = "";
    container._kbDragKind = "";
    const hit = kbDropHit(event, container);
    const onMove = container._kbOnMoveFile;
    if (typeof onMove !== "function" || !dragged?.path) return;
    const kind = dragged.kind === "folder" ? "folder" : "file";
    if (hit.kind === "mcp") {
      onMove(dragged.path, "__mcp__", kind);
      return;
    }
    const dest = hit.path || "";
    if (kind === "folder" && kbNestedDest(dragged.path, dest)) {
      onMove(dragged.path, "__self__", kind);
      return;
    }
    onMove(dragged.path, dest, kind);
  });
}

function kbToggleFolder(container, folderId) {
  if (!container || !folderId) return;
  const collapsed = container._kbCollapsed || new Set();
  container._kbCollapsed = collapsed;
  if (collapsed.has(folderId)) collapsed.delete(folderId);
  else collapsed.add(folderId);
  kbApplyFolderState(container, folderId);
}

function kbApplyFolderState(container, folderId) {
  const collapsed = container._kbCollapsed || new Set();
  const hide = collapsed.has(folderId);
  const folderRow = container.querySelector(`[data-kb-folder="${CSS.escape(folderId)}"]`);
  if (folderRow) {
    folderRow.classList.toggle("is-collapsed", hide);
    folderRow.setAttribute("aria-expanded", hide ? "false" : "true");
  }
  for (const el of container.querySelectorAll(
    `[data-kb-parent="${CSS.escape(folderId)}"]`
  )) {
    el.hidden = hide;
    el.classList.toggle("hidden", hide);
  }
}

function kbExplorerRow(item, child, options, parentId = "") {
  const row = document.createElement("div");
  row.className = child ? "kb-explorer-row is-child" : "kb-explorer-row";
  row.setAttribute("role", "listitem");
  const id = kbItemId(item);
  const isFolder = item?.kind === "folder";
  const folderId = isFolder ? id || `folder:${item?.name || ""}` : "";
  if (parentId) row.dataset.kbParent = parentId;
  const selectable = options.mode === "pick" && Boolean(id);
  const system = item?.kind === "mcp" && item.system === true;
  const locked = options.lockedSelected?.has(id) || options.disabledIds?.has(id);
  if (selectable) {
    row.dataset.kbId = id;
    row.tabIndex = 0;
    row.classList.add("is-selectable");
    if (options.selected?.has(id)) row.classList.add("is-selected");
    if (locked) {
      row.classList.add("is-locked");
      row.setAttribute("aria-disabled", "true");
    }
  }
  if (system) {
    row.dataset.kbSystem = "true";
    row.dataset.kbSystemLabel = kbDisplayName(item);
    if (options.lockedSelected?.has(id)) row.dataset.kbFixed = "true";
    row.dataset.kbDescription = item.description || "Automatically managed by the chat. Cannot be deselected.";
    row.title = kbSystemTitle(row);
  }
  if (isFolder) {
    row.dataset.kbFolder = folderId;
    row.classList.add("is-folder");
    row.setAttribute("aria-expanded", "true");
    if (!selectable) row.tabIndex = 0;
  }
  const nameWrap = document.createElement("div");
  nameWrap.className = "kb-explorer-name";
  const icon = document.createElement("span");
  icon.className = `kb-row-icon ${kbIconClass(item?.kind, item)}`;
  icon.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.className = "kb-explorer-label";
  label.textContent = kbDisplayName(item);
  if (system && selectable) {
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "checkbox checkbox-xs kb-system-checkbox";
    checkbox.checked = options.selected?.has(id) || false;
    checkbox.disabled = true;
    checkbox.setAttribute("data-i18n-aria", "System MCP");
    checkbox.setAttribute("aria-label", t("System MCP"));
    nameWrap.append(checkbox);
  }
  nameWrap.append(icon, label);
  if (kbIsSkillsFolder(item) && options.mode === "browse" && typeof options.onFindSkills === "function") {
    const search = document.createElement("button");
    search.type = "button";
    search.className = "kb-skills-search hover-relief";
    search.setAttribute("data-i18n-aria", "Find SKILL.md files");
    search.setAttribute("aria-label", t("Find SKILL.md files"));
    const glyph = document.createElement("span");
    glyph.className = "kb-skills-search-icon";
    glyph.setAttribute("aria-hidden", "true");
    search.append(glyph);
    search.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      options.onFindSkills(item);
    });
    nameWrap.append(search);
  }
  const type = document.createElement("span");
  type.className = "kb-explorer-type";
  if (system) {
    type.classList.add("kb-system-type");
    const lock = document.createElement("span");
    lock.className = "kb-system-lock";
    lock.setAttribute("aria-hidden", "true");
    lock.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>';
    const caption = document.createElement("span");
    caption.dataset.i18n = "System MCP";
    caption.textContent = t("System MCP");
    type.append(lock, caption);
  } else if (item?.kind === "file" && item.docType) {
    type.classList.add("kb-explorer-type-kind");
    const light = document.createElement("span");
    light.className = "kb-kind-light";
    light.dataset.kind = item.docType;
    const typeLabel = document.createElement("span");
    typeLabel.textContent = kbTypeLabel(item);
    type.append(light, typeLabel);
  } else {
    type.textContent = kbTypeLabel(item);
  }
  row.append(nameWrap, type);
  const managedDisk = item?.source !== "codebase";
  const diskFolder =
    item?.kind === "folder" && String(item.name || "") !== "MCP" && managedDisk;
  const diskFile = item?.kind === "file" && managedDisk;
  const lockedFolder = options.reservedFolders !== false && kbIsSkillsFolder(item);
  if (item?.kind === "mcp" || (item?.kind === "folder" && item.name === "MCP")) {
    row.dataset.kbMcp = "1";
  }
  if (diskFolder || diskFile) {
    row.classList.add(diskFolder ? "is-disk-folder" : "is-disk-file");
    row.dataset.kbName = item.name;
    row.dataset.kbPath = item.path || item.name;
    row.dataset.kbKind = item.kind;
    if (lockedFolder) row.dataset.kbLocked = "1";
  }
  let dragged = false;
  if (
    (diskFile || (diskFolder && !lockedFolder)) &&
    options.mode === "browse" &&
    typeof options.onMoveFile === "function"
  ) {
    row.draggable = true;
    row.addEventListener("dragstart", (event) => {
      event.stopPropagation();
      dragged = true;
      const itemPath = item.path || item.name;
      const kind = diskFolder ? "folder" : "file";
      event.dataTransfer.setData(KB_ITEM_DRAG, `${kind}\t${itemPath}`);
      event.dataTransfer.setData(KB_FILE_DRAG, itemPath);
      event.dataTransfer.effectAllowed = "move";
      row.classList.add("is-dragging");
      if (options.container) {
        options.container.classList.add("is-kb-dragging");
        options.container._kbDragFrom = itemPath;
        options.container._kbDragKind = kind;
      }
      options.onDragStart?.(event, item);
    });
    row.addEventListener("dragend", () => {
      row.classList.remove("is-dragging");
      kbClearDropTargets(options.container);
      if (options.container) {
        options.container.classList.remove("is-kb-dragging");
        options.container._kbDragFrom = "";
        options.container._kbDragKind = "";
      }
      options.onDragEnd?.(item);
      setTimeout(() => {
        dragged = false;
      }, 0);
    });
  }
  if (diskFile && options.mode === "browse" && typeof options.onOpenFile === "function") {
    row.addEventListener("click", (event) => {
      if (dragged || event.detail > 1) return;
      event.preventDefault();
      options.onOpenFile(item);
    });
  }
  if (isFolder || selectable) {
    row.addEventListener("click", (event) => {
      if (isFolder && (event.detail > 1 || dragged)) return;
      if (isFolder) {
        kbToggleFolder(options.container, folderId);
        options.onToggleFolder?.(item, !options.container?._kbCollapsed?.has(folderId));
      }
      if (!selectable || locked) return;
      const selected = options.selected;
      if (!selected) return;
      if (event.metaKey || event.ctrlKey) {
        if (selected.has(id)) selected.delete(id);
        else selected.add(id);
      } else {
        selected.clear();
        selected.add(id);
      }
      for (const fixed of options.lockedSelected || []) selected.add(fixed);
      kbSyncSelection(options.container, selected);
      options.onChange?.(selected);
    });
    if (isFolder) {
      row.addEventListener("dblclick", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
    }
  }
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if ((diskFolder || diskFile) && typeof options.onFolderMenu === "function") {
      options.onFolderMenu(event, item);
    }
  });
  // Other trees reuse these rows with their own icons, labels and badges.
  options.decorateRow?.(row, item, { icon, label });
  return row;
}

function renderKbExplorer(container, options = {}) {
  if (!container) return [];
  const resources = Array.isArray(options.resources) ? options.resources : [];
  const mode = options.mode || "browse";
  const selected = options.selected || new Set();
  for (const fixed of options.lockedSelected || []) selected.add(fixed);
  const items = kbFlattenItems(resources);
  container.replaceChildren();
  if (!container._kbCollapsed) container._kbCollapsed = new Set();
  if (!resources.length) return items;
  const head = document.createElement("div");
  head.className = "kb-explorer-head";
  const nameHead = document.createElement("span");
  nameHead.setAttribute("data-i18n", "Name");
  nameHead.textContent = t("Name");
  const typeHead = document.createElement("span");
  typeHead.setAttribute("data-i18n", "Type");
  typeHead.textContent = t("Type");
  head.append(nameHead, typeHead);
  container.append(head);
  const opts = { ...options, container, selected, mode };
  container._kbOnMoveFile = options.onMoveFile;
  if (mode === "browse" && typeof options.onMoveFile === "function") {
    kbBindExplorerDrop(container);
  }
  const walk = (nodes, child, parentId, parentEl) => {
    const target = parentEl || container;
    (nodes || []).forEach((item, index) => {
      const row = kbExplorerRow(item, child, opts, parentId);
      if (!child) row.dataset.kbIndex = String(index);
      target.append(row);
      const folderId = row.dataset.kbFolder || "";
      if (item?.kind === "folder") {
        const group = document.createElement("div");
        group.className = "kb-explorer-children";
        const childParent = folderId || kbItemId(item);
        group.dataset.kbParent = childParent;
        if (item.name === "MCP") group.dataset.kbMcp = "1";
        target.append(group);
        walk(item.children || [], true, childParent, group);
      }
    });
  };
  walk(resources, false, "");
  for (const folderId of container._kbCollapsed) {
    kbApplyFolderState(container, folderId);
  }
  if (mode === "browse" && typeof options.onAdd === "function") {
    const add = document.createElement("button");
    add.type = "button";
    add.className = "kb-explorer-add hover-relief";
    add.setAttribute("data-i18n-aria", "Add");
    add.setAttribute("aria-label", t("Add"));
    const plus = document.createElement("span");
    plus.className = "kb-explorer-add-icon";
    plus.setAttribute("aria-hidden", "true");
    add.append(plus);
    add.addEventListener("click", () => options.onAdd());
    const row = document.createElement("div");
    row.className = "kb-explorer-add-row";
    row.append(add);
    container.append(row);
  }
  if (typeof applyI18n === "function") applyI18n();
  return items;
}

window.addEventListener("YAAM:language-changed", () => {
  for (const row of document.querySelectorAll("[data-kb-description]")) row.title = kbSystemTitle(row);
});
