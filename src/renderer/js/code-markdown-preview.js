/* Live preview of the current Monaco buffer. Rendering uses the canonical
 * asynchronous service: one request at a time, with obsolete results ignored. */
(() => {
  "use strict";
  const tr = key => typeof t === "function" ? t(key) : key;
  const MAX_SOURCE = 1024 * 1024;
  let serial = 0;
  const isMarkdown = doc => doc && !doc.notebook &&
    (/\.(md|markdown|mdown|mkdn|mkd|mdx)$/i.test(doc.path) || /^readme$/i.test(doc.name));

  function create(root, editor) {
    const body = root.querySelector(".code-pane-body");
    const button = document.createElement("button");
    button.className = "code-markdown-toggle";
    button.type = "button";
    button.hidden = true;
    const icon = document.createElement("span");
    icon.className = "menu-icon-preview";
    icon.setAttribute("aria-hidden", "true");
    button.append(icon);
    root.querySelector(".chat-pane-header").insertBefore(button, root.querySelector(".chat-pane-close"));
    const preview = document.createElement("div");
    preview.id = `code-markdown-preview-${++serial}`;
    preview.className = "code-markdown-preview markdown-body";
    preview.hidden = true;
    preview.tabIndex = 0;
    preview.setAttribute("role", "region");
    preview.setAttribute("aria-label", tr("Markdown preview"));
    button.setAttribute("aria-controls", preview.id);
    body.append(preview);

    let doc = null, unsubscribe = null, enabled = false, disposed = false;
    let timer = 0, revision = 0, rendering = false, pending = false;
    let version = null, documentPath = "";
    const visible = () => !disposed && enabled && isMarkdown(doc);

    function updateVisibility() {
      const active = visible();
      button.hidden = !isMarkdown(doc);
      button.title = tr(active ? "Hide Markdown preview" : "Show Markdown preview");
      button.setAttribute("aria-label", button.title);
      button.setAttribute("aria-pressed", String(Boolean(active)));
      preview.hidden = !active;
      body.classList.toggle("code-markdown-split", Boolean(active));
      if (!active) {
        ++revision;
        clearTimeout(timer); timer = 0; pending = false;
        preview.removeAttribute("aria-busy");
      }
    }

    function schedule(immediate = false) {
      ++revision;
      pending = true;
      clearTimeout(timer); timer = 0;
      if (visible()) timer = setTimeout(render, immediate ? 0 : 180);
    }

    function changed() {
      const nextVersion = doc?.model.getAlternativeVersionId();
      const nextPath = doc?.path || "";
      const moved = nextPath !== documentPath;
      if (!moved && nextVersion === version) return;
      version = nextVersion; documentPath = nextPath;
      if (moved) { preview.replaceChildren(); preview.scrollTop = 0; }
      updateVisibility();
      if (visible()) schedule(moved);
    }

    function resolveResources(fragment, owner, path, current) {
      const directory = path.split("/").slice(0, -1).join("/");
      for (const attribute of ["data-output-link", "data-output-path", "data-preview-path"]) {
        for (const node of fragment.querySelectorAll(`[${attribute}]`)) {
          const target = node.getAttribute(attribute);
          if (target && !/^(?:[a-z][a-z0-9+.-]*:|[\\/]|~[\\/])/i.test(target)) {
            node.setAttribute(attribute, `codebase/${directory ? `${directory}/` : ""}${target}`);
          }
        }
      }
      for (const image of fragment.querySelectorAll("img[data-notebook-image]")) {
        void window.YAAM.readNotebookImage(path, image.dataset.notebookImage).catch(() => null).then(result => {
          if (!visible() || doc !== owner || doc.path !== path || revision !== current || !preview.contains(image)) return;
          if (result?.ok) image.src = result.src;
          else {
            const missing = document.createElement("span");
            missing.className = "markdown-image-unavailable";
            missing.textContent = image.alt;
            image.replaceWith(missing);
          }
        });
      }
    }

    async function render() {
      timer = 0;
      if (!visible() || rendering) return;
      pending = false;
      if (doc.model.getValueLength() > MAX_SOURCE) {
        preview.textContent = tr("This Markdown file is too large for a live preview.");
        preview.removeAttribute("aria-busy");
        return;
      }
      const owner = doc, path = doc.path, current = revision;
      rendering = true;
      preview.setAttribute("aria-busy", "true");
      try {
        const html = await window.YAAMMarkdown.renderAsync(doc.model.getValue(), {
          hideFrontmatter: true, notebookImages: true, htmlLinks: true, htmlFonts: true,
        });
        if (!visible() || doc !== owner || doc.path !== path || revision !== current) return;
        const fragment = document.createElement("template");
        fragment.innerHTML = html;
        resolveResources(fragment.content, owner, path, current);
        const top = preview.scrollTop, left = preview.scrollLeft;
        preview.replaceChildren(fragment.content);
        preview.scrollTop = top; preview.scrollLeft = left;
      } finally {
        rendering = false;
        preview.removeAttribute("aria-busy");
        if (pending && visible() && !timer) timer = setTimeout(render, 180);
      }
    }

    button.addEventListener("click", () => {
      enabled = !enabled;
      updateVisibility();
      if (visible()) schedule(true);
      else editor.focus();
    });
    function localize() {
      preview.setAttribute("aria-label", tr("Markdown preview"));
      updateVisibility();
      if (visible()) schedule(true);
    }
    window.addEventListener("YAAM:language-changed", localize);

    return {
      show(next) {
        unsubscribe?.();
        ++revision;
        clearTimeout(timer); timer = 0; pending = false;
        doc = next; version = null; documentPath = "";
        preview.replaceChildren(); preview.scrollTop = 0;
        updateVisibility();
        // Document notifications only track dirty-state transitions and renames;
        // Monaco content events also cover subsequent edits to an already dirty file.
        const off = doc?.onChange(changed);
        const content = doc?.model.onDidChangeContent(changed);
        unsubscribe = () => { off?.(); content?.dispose(); };
        changed();
      },
      dispose() {
        disposed = true;
        ++revision;
        clearTimeout(timer);
        unsubscribe?.();
        window.removeEventListener("YAAM:language-changed", localize);
        button.remove(); preview.remove();
        body.classList.remove("code-markdown-split");
      },
    };
  }
  window.YAAMCodeMarkdownPreview = Object.freeze({ create });
})();
