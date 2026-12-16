(function () {
  const dialog = document.getElementById("chat-image-preview");
  const image = document.getElementById("chat-image-preview-image");
  const title = document.getElementById("chat-image-preview-title");
  const status = document.getElementById("chat-image-preview-status");
  const closeButton = document.getElementById("chat-image-preview-close");
  if (!dialog || !image || !title || !status || !closeButton) return;
  const thumbnails = new Map();
  const documents = new Map();
  const buttons = new WeakMap();
  const fileWatches = new Map();
  let releaseImageWatch = null;
  const missingKey = 'File not found. It may have been deleted, renamed or moved.';
  const pending = [];
  const CHAT_IMAGE = "img.markdown-image";
  const PREVIEW_VARIANTS = "is-pdf is-text is-svg is-font is-media is-office is-file is-html is-mermaid";
  let loading = 0;
  let revision = 0;
  let opener = null;
  let selectedPath = "";

  function previewContext(node, options) {
    // Chips are mounted before they enter the pane DOM. Keep the explicit
    // owner through later refreshes and modal opens, even after focus changes.
    const controller = window.YAAMChat?.forElement?.(node);
    const conversationId = options?.conversationId || controller?.chat?.id || controller?.id;
    return typeof conversationId === "string" && conversationId ? { conversationId } : {};
  }

  // The same path may be authorized in one conversation and denied in another.
  const cacheKey = (path, context) => JSON.stringify([context?.conversationId || "", path]);

  function schedule() {
    while (loading < 3 && pending.length) {
      loading += 1;
      const task = pending.shift();
      read(task.path, true, task.context).then(task.resolve).finally(() => { loading -= 1; schedule(); });
    }
  }

  async function read(path, thumbnail, context = {}) {
    try {
      const result = await window.YAAM?.previewChatImage?.(path, { thumbnail, ...context });
      if (!result?.ok) return result || {ok:false};
      if (typeof result.src !== "string" || !/^data:image\/(?:png|gif|webp);base64,[a-z0-9+/]+=*$/i.test(result.src)) return {ok:false};
      const decoded = new Image();
      decoded.src = result.src;
      await decoded.decode();
      return result;
    } catch { return {ok:false}; }
  }

  function stopWatch(node) { fileWatches.get(node)?.(); fileWatches.delete(node); }
  function missingPreview(node, errorKey = missingKey) {
    stopWatch(node);
    const state = buttons.get(node);
    if (state) { state.generation += 1; state.pending = null; }
    if (node.tagName === 'IMG') {
      node.removeAttribute('src'); node.hidden = true;
      let label = node.nextElementSibling;
      if (!label?.classList.contains('chat-attachment-preview-error')) { label = document.createElement('span'); label.className = 'chat-attachment-preview-error'; node.after(label); }
      label.setAttribute('role', 'status'); label.textContent = t(errorKey);
    } else {
      clearPreview(node);
      const label = document.createElement('span'); label.className = 'chat-attachment-preview-error'; label.setAttribute('role', 'status'); label.textContent = t(errorKey);
      node.append(label); showPreview(node, 'text');
      node.classList.add('is-missing'); node.title = t(errorKey); node.setAttribute('aria-label', t(errorKey));
    }
  }
  function watchNode(node, result) {
    stopWatch(node);
    if (result?.previewWatchId) {
      const release = window.YAAM?.watchPreviewFile?.(result.previewWatchId, event => missingPreview(node, event.errorKey));
      if (release) fileWatches.set(node, release);
    }
  }
  new MutationObserver(mutations => {
    if (!mutations.some(mutation => mutation.removedNodes.length)) return;
    for (const node of fileWatches.keys()) if (!node.isConnected) stopWatch(node);
  }).observe(document.body, {childList:true, subtree:true});
  window.addEventListener('pagehide', () => { for (const node of fileWatches.keys()) stopWatch(node); releaseImageWatch?.(); });

  function itemKind(item) {
    if (item?.kind === "folder") return "folder";
    const kinds = window.YAAMChatAttachmentKinds;
    const kind = kinds?.kindFromName?.(item?.name || item?.path);
    if (kind) return kind;
    // Unknown extensions are file cards, the same fallback already used for .zip.
    return kinds ? "file" : "image";
  }

  function usesDocument(kind) {
    return kind === "pdf" || kind === "text" || kind === "svg" || kind === "font" || kind === "office" || kind === "media" || kind === "file" || kind === "html" || kind === "mermaid";
  }

  function htmlExcerpt(html) {
    return String(html || "")
      .replace(/<\s*br\s*\/?\s*>/gi, "\n")
      .replace(/<\/\s*(?:p|h[1-6]|tr|li|section|div|table|ul|ol)\s*>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/[^\S\n]+/g, " ")
      .replace(/ *\n */g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, 400);
  }

  function thumbnail(path, context) {
    const key = cacheKey(path, context);
    if (!thumbnails.has(key)) {
      const promise = new Promise(resolve => pending.push({ path, context, resolve }));
      thumbnails.set(key, promise);
      // Share in-flight work only. Every remount must check the saved path
      // again; the native cache validates the file before reusing its pixels.
      // Preview bytes never enter draft/queue/message objects or the CLI.
      promise.finally(() => { if (thumbnails.get(key) === promise) thumbnails.delete(key); });
      schedule();
    }
    return thumbnails.get(key);
  }

  function documentPreview(path, context) {
    const key = cacheKey(path, context);
    if (!documents.has(key)) {
      const promise = Promise.resolve().then(() => window.YAAM?.previewChatDocument?.(path, context))
        .catch(() => null)
        .finally(() => { if (documents.get(key) === promise) documents.delete(key); });
      documents.set(key, promise);
    }
    return documents.get(key);
  }

  function clear() {
    releaseImageWatch?.(); releaseImageWatch = null;
    revision += 1;
    selectedPath = "";
    image.removeAttribute("src");
    image.alt = "";
    image.hidden = true;
    title.textContent = "";
    status.textContent = "";
    status.hidden = true;
  }

  function close() {
    if (dialog.open) dialog.close();
    clear();
  }

  function chatImage(node) {
    const img = node?.closest?.(CHAT_IMAGE);
    const thread = img?.closest(".chat-thread, [data-chat-field='chat-thread']");
    return img && thread?.contains(img) && !img.closest(".chat-attachment-preview, .markdown-artifact-preview") ? img : null;
  }

  function prepareFileChips(container) {
    if (!container?.querySelectorAll) return;
    for (const button of container.querySelectorAll("button[data-chat-file-preview]")) {
      const path = button.getAttribute("data-chat-file-preview") || "";
      const name = button.getAttribute("data-chat-file-name") || "";
      if (!path || path.length > 32768) continue;
      if (!buttons.has(button)) mount(button, { path, name: name || path.split(/[\\/]/).pop() || path });
      else if (button.isConnected && button.classList.contains("hidden")) void refreshButton(button);
    }
  }

  function prepareImages(container) {
    if (!container) return;
    for (const img of container.querySelectorAll(CHAT_IMAGE)) {
      if (!chatImage(img)) continue;
      img.setAttribute("role", "button");
      img.tabIndex = 0;
      img.setAttribute("aria-haspopup", "dialog");
      img.setAttribute("aria-controls", "chat-image-preview");
      const label = img.alt ? `${t("Preview image")}: ${img.alt}` : t("Preview image");
      img.setAttribute("aria-label", label);
      const disk = img.getAttribute("data-YAAM-file") || "";
      if (disk && (!img.getAttribute("src") || !fileWatches.has(img)) && img.dataset.YAAMHydrating !== "1") {
        img.dataset.YAAMHydrating = "1";
        read(disk, false).then((result) => {
          if (!img.isConnected || img.getAttribute("data-YAAM-file") !== disk) return;
          if (result?.ok && result.src) {
            img.src = result.src; img.hidden = false;
            if (img.nextElementSibling?.classList.contains('chat-attachment-preview-error')) img.nextElementSibling.remove();
            img.classList.remove("markdown-image-pending");
            watchNode(img, result);
          } else if (result?.errorKey === missingKey) {
            missingPreview(img, result.errorKey);
          }
        }).finally(() => {
          // Parked chat panes retain their nodes. Let the next refresh retry
          // when a preview finished while its image was detached.
          delete img.dataset.YAAMHydrating;
        });
      }
    }
  }

  async function open(item, button, options) {
    releaseImageWatch?.(); releaseImageWatch = null;
    const ownRevision = ++revision;
    selectedPath = item.path || "";
    opener = button;
    title.textContent = item.name || item.path || t("Preview image");
    image.hidden = true;
    image.removeAttribute("src");
    image.alt = item.name || "";
    status.hidden = false;
    status.classList.remove("is-error");
    status.textContent = t("Loading...");
    if (!dialog.open) dialog.showModal();
    closeButton.focus({ preventScroll: true });
    const inline = typeof item.src === "string" ? item.src : "";
    // A disk-backed image must be revalidated even if its old data URL remains
    // in the message DOM; only pathless inline images can reuse those pixels.
    // Attachment buttons carry their conversation. Markdown output images
    // keep their existing generated-image route through the native host.
    const context = options || buttons.get(button)?.context || {};
    const result = item.path ? await read(item.path, false, context) : {ok:Boolean(inline), src:inline};
    const src = result?.ok ? result.src : null;
    if (ownRevision !== revision || !dialog.open) return;
    if (result?.previewWatchId) releaseImageWatch = window.YAAM?.watchPreviewFile?.(result.previewWatchId, event => {
      revision += 1; image.removeAttribute('src'); image.hidden = true;
      status.hidden = false; status.classList.add('is-error'); status.textContent = t(event.errorKey);
      if (button?.isConnected) missingPreview(button, event.errorKey);
      releaseImageWatch?.(); releaseImageWatch = null;
    });
    if (src) {
      image.src = src;
      try { await image.decode(); } catch { /* keep the decoded frame if the browser already painted it */ }
      if (ownRevision !== revision || !dialog.open) return;
      if (image.naturalWidth > 0) {
        image.hidden = false;
        status.hidden = true;
        return;
      }
    }
    const state = button && buttons.get(button);
    if (state) {
      state.generation += 1;
      state.pending = null;
      clearPreview(button);
    }
    status.classList.add("is-error");
    status.textContent = t(result?.errorKey || "Could not preview the image.");
    if (result?.errorKey === missingKey && button?.isConnected) missingPreview(button, result.errorKey);
  }

  function openImage(img) {
    const src = img?.currentSrc || img?.src;
    const disk = img?.getAttribute("data-YAAM-file") || "";
    if (!src && !disk) return;
    void open({ src, path: disk, name: img.alt || t("Preview image") }, img);
  }

  function revokeMedia(button) {
    const url = button?.dataset?.mediaUrl;
    if (url) {
      URL.revokeObjectURL(url);
      delete button.dataset.mediaUrl;
    }
  }

  function clearPreview(button) {
    stopWatch(button);
    revokeMedia(button);
    button.replaceChildren();
    button.classList.add("hidden");
    button.classList.remove(...PREVIEW_VARIANTS.split(" "));
    button.classList.remove('is-missing');
    button.closest(".chat-chip")?.classList.remove("has-image-preview", "has-pdf-preview", "has-file-preview");
  }

  function showPreview(button, kind) {
    if (button.classList.contains('is-missing')) {
      const item = buttons.get(button)?.item;
      const label = `${t(kind === 'image' ? 'Preview image' : 'Preview')}: ${item?.name || item?.path || ''}`;
      button.title = label; button.setAttribute('aria-label', label);
    }
    button.classList.remove('is-missing');
    button.classList.remove(...PREVIEW_VARIANTS.split(" "));
    if (kind && kind !== "image") button.classList.add(`is-${kind}`);
    button.classList.remove("hidden");
    button.closest(".chat-chip")?.classList.toggle("has-pdf-preview", kind === "pdf");
    button.closest(".chat-chip")?.classList.add(kind === "image" || kind === "pdf" ? "has-image-preview" : "has-file-preview");
    if (kind !== "image" && kind !== "pdf") button.closest(".chat-chip")?.classList.add("has-image-preview");
  }

  function paintImage(button, src, kind) {
    if (!src) { clearPreview(button); return; }
    if (button.querySelector("img")?.getAttribute("src") !== src) {
      const img = document.createElement("img");
      img.src = src;
      img.alt = "";
      img.draggable = false;
      button.replaceChildren(img);
    }
    showPreview(button, kind);
  }

  function paintCode(button, text, language) {
    const snippet = String(text || "").split(/\r?\n/).slice(0, 8).join("\n").slice(0, 400);
    if (!snippet.trim()) { clearPreview(button); return; }
    const pre = document.createElement("pre");
    pre.className = "chat-attachment-code";
    const html = window.YAAMMarkdown?.highlightCode?.(snippet, language || "");
    if (html) {
      const code = document.createElement("div");
      code.innerHTML = html;
      const inner = code.querySelector("code");
      pre.innerHTML = inner ? inner.innerHTML : "";
      if (!pre.innerHTML) pre.textContent = snippet;
    } else pre.textContent = snippet;
    button.replaceChildren(pre);
    showPreview(button, "text");
  }

  function paintOffice(button, result) {
    if (result?.kind === "spreadsheet") {
      const table = document.createElement("table");
      table.className = "chat-attachment-sheet";
      const sheet = result.sheets?.[0];
      if (sheet?.rows) table.append(window.YAAMDocumentPreview.spreadsheetBody(sheet, 0, Math.min(4, sheet.rows.length), 3, true));
      if (!table.rows.length) { clearPreview(button); return; }
      button.replaceChildren(table);
      showPreview(button, "office");
      return;
    }
    if (result?.kind === "html") {
      const excerpt = htmlExcerpt(result.html);
      if (excerpt) {
        const pre = document.createElement("pre");
        pre.className = "chat-attachment-code";
        pre.textContent = excerpt;
        button.replaceChildren(pre);
        showPreview(button, "office");
        return;
      }
      const raster = String(result.html).match(/src="(data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+)"/);
      if (raster && raster[1].length <= 2 * 1024 * 1024) {
        paintImage(button, raster[1], "office");
        return;
      }
    }
    if (typeof result?.text === "string" && result.text.trim()) {
      paintCode(button, result.text, "");
      return;
    }
    clearPreview(button);
  }

  function paintMermaid(button, text) {
    const source = String(text || "").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    if (!source.trim() || source.length > 100000) { clearPreview(button); return; }
    const figure = document.createElement("figure");
    figure.className = "markdown-mermaid-preview";
    figure.dataset.mermaidSource = source;
    const stage = document.createElement("div");
    stage.className = "markdown-mermaid-stage";
    const status = document.createElement("span");
    status.className = "markdown-preview-status";
    status.setAttribute("role", "status");
    status.textContent = t("Loading...");
    stage.append(status);
    figure.append(stage);
    button.replaceChildren(figure);
    showPreview(button, "mermaid");
    window.YAAMMermaidPreview?.scan?.(figure);
  }

  function paintFileBadge(button, extension) {
    const badge = document.createElement("span");
    badge.className = "chat-attachment-file-badge";
    const label = String(extension || "").replace(/[^a-z0-9]/gi, "").slice(0, 4).toUpperCase() || t("File").toLocaleUpperCase();
    badge.textContent = label;
    button.replaceChildren(badge);
    showPreview(button, "file");
  }

  function paintMedia(button, result) {
    const bytes = result?.bytes;
    const mime = result?.mime;
    const data = bytes instanceof Uint8Array ? bytes
      : ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : bytes instanceof ArrayBuffer ? new Uint8Array(bytes)
      : bytes?.type === "Buffer" && Array.isArray(bytes.data) ? Uint8Array.from(bytes.data)
      : null;
    if (!data || !/^(audio|video)\//.test(String(mime || ""))) { clearPreview(button); return; }
    revokeMedia(button);
    const url = URL.createObjectURL(new Blob([data], { type: mime }));
    button.dataset.mediaUrl = url;
    const player = document.createElement(mime.startsWith("video/") ? "video" : "audio");
    player.preload = "metadata";
    player.muted = true;
    player.addEventListener('error', () => {
      if (!button.contains(player)) return;
      const notice = document.createElement('span');
      notice.setAttribute('role', 'status');
      notice.textContent = t(result.playbackErrorKey || 'This media could not be decoded. Open or save the original file.');
      player.replaceWith(notice);
    }, {once:true});
    player.src = url;
    if (player.tagName === "VIDEO") {
      player.setAttribute("playsinline", "");
      player.muted = true;
    }
    button.replaceChildren(player);
    showPreview(button, "media");
  }

  async function paintDocument(button, path, kind, generation, context) {
    const result = await documentPreview(path, context);
    const state = buttons.get(button);
    const valid = () => button.isConnected && buttons.get(button) === state && state.generation === generation && state.item.path === path && itemKind(state.item) === kind;
    if (!valid()) return;
    if (!result?.ok) { if (result?.errorKey === missingKey) missingPreview(button, result.errorKey); else clearPreview(button); return; }
    if (result.kind === "limited") {
      paintFileBadge(button, window.YAAMChatAttachmentKinds?.extensionOf?.(path) || "");
      if (kind === "media" && result.noticeKey) button.title = t(result.noticeKey);
      return;
    }
    if (kind === "pdf") {
      const src = await window.YAAMDocumentPreview?.thumbnail?.(result.bytes) || null;
      if (!valid()) return;
      paintImage(button, src, "pdf");
      watchNode(button, result);
      return;
    }
    if (kind === "font") {
      paintImage(button, result.src, "font");
      watchNode(button, result);
      return;
    }
    if (kind === "svg") {
      const preview = window.YAAMMarkdown?.previewSvg?.(result.text);
      paintImage(button, preview?.src || null, "svg");
      watchNode(button, result);
      return;
    }
    if (kind === "text") {
      if (result.kind === "latex") {
        const excerpt = document.createElement("div");
        excerpt.className = "markdown-body";
        excerpt.innerHTML = result.html;
        button.replaceChildren(excerpt);
        showPreview(button, "text");
        watchNode(button, result);
        return;
      }
      if (result.kind === "spreadsheet") {
        paintOffice(button, result);
        watchNode(button, result);
        return;
      }
      paintCode(button, result.text, result.language);
      watchNode(button, result);
      return;
    }
    if (kind === "office") {
      paintOffice(button, result);
      watchNode(button, result);
      return;
    }
    if (kind === "media") {
      paintMedia(button, result);
      watchNode(button, result);
      return;
    }
    if (kind === "html" && result.kind === "page") {
      const excerpt = htmlExcerpt(result.html);
      if (excerpt) {
        paintCode(button, excerpt, "");
        showPreview(button, "html");
      } else paintFileBadge(button, "html");
      watchNode(button, result);
      return;
    }
    if (kind === "mermaid" && result.kind === "mermaid") {
      paintMermaid(button, result.text);
      watchNode(button, result);
      return;
    }
    if (kind === "file" && result.kind === "fallback") {
      paintFileBadge(button, result.extension);
      watchNode(button, result);
      return;
    }
    clearPreview(button);
  }

  function refreshButton(button) {
    const state = buttons.get(button);
    if (!state) return Promise.resolve();
    const path = state.item.path;
    const kind = itemKind(state.item);
    if (kind === "folder") { clearPreview(button); return Promise.resolve(); }
    if (state.pending && state.pendingPath === path && state.pendingKind === kind) return state.pending;
    const generation = state.generation;
    state.pendingPath = path;
    state.pendingKind = kind;
    const request = Promise.resolve().then(async () => {
      if (usesDocument(kind)) {
        await paintDocument(button, path, kind, generation, state.context);
        return;
      }
      const result = await thumbnail(path, state.context);
      if (!button.isConnected || buttons.get(button) !== state || state.generation !== generation || state.item.path !== path) return;
      if (result?.errorKey === missingKey) missingPreview(button, result.errorKey);
      else { paintImage(button, result?.ok ? result.src : null, "image"); watchNode(button, result); }
    }).catch(() => {
      if (button.isConnected && buttons.get(button) === state && state.generation === generation) clearPreview(button);
    }).finally(() => { if (state.pending === request) state.pending = null; });
    state.pending = request;
    return request;
  }

  function mount(button, item, options) {
    let state = buttons.get(button);
    const kind = itemKind(item);
    const context = previewContext(button, options);
    if (!state) {
      state = { item, context, generation: 0, pending: null };
      buttons.set(button, state);
      button.className = "chat-attachment-preview hidden";
      button.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        if (itemKind(state.item) === "folder") return;
        if (usesDocument(itemKind(state.item))) {
          const opened = window.YAAMDocumentPreview?.open?.(state.item.path, { attachment: true, ...state.context });
          if (opened && typeof opened.then === "function") void opened.catch(() => {});
          return;
        }
        open(state.item, button);
      });
    } else if (state.item.path !== item.path || itemKind(state.item) !== kind || state.context.conversationId !== context.conversationId) {
      state.generation += 1;
      state.pending = null;
      clearPreview(button);
    }
    state.item = item;
    state.context = context;
    if (kind === "folder") { clearPreview(button); return; }
    button.type = "button";
    button.setAttribute("aria-haspopup", "dialog");
    const preview = usesDocument(kind) ? t("Preview") : t("Preview image");
    button.setAttribute("aria-controls", usesDocument(kind) ? "document-preview" : "chat-image-preview");
    button.setAttribute("aria-label", `${preview}: ${item.name || item.path}`);
    button.title = button.getAttribute("aria-label");
    void refreshButton(button);
  }

  closeButton.addEventListener("click", close);
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    clear();
    const target = opener?.isConnected ? opener : document.getElementById("chat-input");
    opener = null;
    target?.focus({ preventScroll: true });
  });
  document.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const img = chatImage(event.target);
    if (!img) return;
    event.preventDefault();
    event.stopPropagation();
    openImage(img);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const img = chatImage(event.target);
    if (!img || event.target !== img) return;
    event.preventDefault();
    openImage(img);
  });
  window.YAAMChatAttachmentPreview = {
    mount, close, open,
    prepare(container) {
      prepareFileChips(container);
      prepareImages(container);
    },
    refresh(container) {
      prepareFileChips(container);
      prepareImages(container);
      return Promise.all([...container.querySelectorAll(".chat-attachment-preview")].map(refreshButton));
    },
    forget(path) {
      for (const cache of [thumbnails, documents]) {
        for (const key of cache.keys()) if (JSON.parse(key)[1] === path) cache.delete(key);
      }
      if (path && path === selectedPath) close();
    },
  };
})();
