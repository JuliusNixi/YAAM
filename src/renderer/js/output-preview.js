/* A disk-backed text viewport shared by inline and full-screen previews. Only
 * three chunks remain in the DOM; discarded text is read again when scrolling
 * backwards. The offset index contains numbers, never previous file contents. */
window.YAAMPagedTextPreview = {
  mount(container, initial, load, alive = () => container.isConnected) {
    const tr = key => typeof t === 'function' ? t(key) : key;
    const root = document.createElement('div');
    const notice = document.createElement('p');
    notice.textContent = tr('Large file: text loads as you scroll.');
    const viewport = document.createElement('div');
    viewport.className = 'markdown-paged-text';
    viewport.style.cssText = 'height:480px;max-height:60vh;overflow:auto;overscroll-behavior:contain;border:1px solid var(--color-base-300,#bbb);border-radius:8px;position:relative';
    viewport.tabIndex = 0;
    viewport.setAttribute('aria-label', tr('Preview'));
    const before = document.createElement('button'), after = document.createElement('button');
    for (const button of [before, after]) { button.type = 'button'; button.className = 'btn btn-ghost btn-sm'; }
    before.textContent = tr('Previous rows'); after.textContent = tr('Next rows');
    const content = document.createElement('div');
    viewport.append(before, content, after); root.append(notice, viewport); container.replaceChildren(root);
    const offsets = [initial.offset], chunks = [];
    let busy = false, dead = false, failure = false;
    const valid = () => !dead && alive() && root.isConnected;
    function add(page, index, prepend) {
      const pre = document.createElement('pre');
      pre.style.cssText = 'margin:0;padding:0 12px;white-space:pre-wrap;overflow-wrap:anywhere;tab-size:4;font:12px/1.5 ui-monospace,monospace';
      pre.textContent = page.text;
      const chunk = {page, index, pre};
      if (prepend) { chunks.unshift(chunk); content.prepend(pre); }
      else { chunks.push(chunk); content.append(pre); }
      offsets[index + 1] = page.nextOffset;
      before.hidden = chunks[0].index === 0;
      after.hidden = !chunks.at(-1).page.hasMore;
    }
    add(initial, 0, false);
    async function more(direction) {
      if (busy || !valid()) return;
      const edge = direction > 0 ? chunks.at(-1) : chunks[0];
      if ((direction > 0 && !edge.page.hasMore) || (direction < 0 && edge.index === 0)) return;
      const index = edge.index + direction;
      busy = true; before.disabled = after.disabled = true;
      try {
        const result = await load({offset:offsets[index], version:initial.version});
        if (!valid()) return;
        const page = result?.textPage;
        if (!result.ok || !page || page.version !== initial.version || typeof page.text !== 'string' || page.text.length > 65536 || page.offset !== offsets[index]) throw Object.assign(new Error('Changed preview'), {errorKey:result?.errorKey});
        const oldHeight = viewport.scrollHeight, oldTop = viewport.scrollTop;
        add(page, index, direction < 0);
        if (direction < 0) viewport.scrollTop = oldTop + viewport.scrollHeight - oldHeight;
        if (chunks.length > 3) {
          const removed = direction > 0 ? chunks.shift() : chunks.pop();
          const height = removed.pre.getBoundingClientRect().height;
          removed.pre.remove();
          if (direction > 0) viewport.scrollTop = Math.max(0, viewport.scrollTop - height);
        }
        before.hidden = chunks[0].index === 0;
        failure = false; notice.textContent = tr('Large file: text loads as you scroll.');
      } catch (error) {
        if (valid()) { failure = true; notice.textContent = tr(error?.errorKey || 'Could not load the preview.'); }
      } finally {
        busy = false; before.disabled = after.disabled = false;
      }
    }
    const scroll = () => {
      if (failure) return;
      if (viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 120) void more(1);
      else if (viewport.scrollTop < 80) void more(-1);
    };
    viewport.addEventListener('scroll', scroll, {passive:true});
    before.onclick = () => { failure = false; void more(-1); };
    after.onclick = () => { failure = false; void more(1); };
    return () => { dead = true; viewport.removeEventListener('scroll', scroll); root.remove(); };
  },
};

/* File previews in the composer, conversation and workflow output. */
(() => {
  const selector = ".markdown-artifact-preview[data-preview-path]";
  const chatSurface = ".chat-thread, [data-chat-field='chat-thread'], #chat-attachments, [data-chat-field='chat-attachments']";
  const attachments = new WeakMap();
  const states = new WeakMap();
  const tracked = new Set();
  const observed = new Set();
  const frames = new Map();
  const pending = [];
  const retryDelays = [250, 1000];
  let active = 0;
  const text = (key) => typeof t === "function" ? t(key) : key;

  function showMediaError(event) {
    const player = event.target;
    if (!player.matches?.('audio[data-media-error], video[data-media-error]')) return;
    const note = document.createElement('span');
    note.className = 'markdown-preview-status is-error';
    note.setAttribute('role', 'status');
    note.textContent = player.dataset.mediaError;
    player.replaceWith(note);
  }

  function previewOptions(figure) {
    const attachment = attachments.get(figure);
    const controller = attachment?.conversationId ? null : window.YAAMChat?.forElement?.(figure);
    const conversationId = attachment?.conversationId || controller?.chat?.id || controller?.id;
    return conversationId ? {conversationId, ...(attachment?.draft && {attachment:true})} : {};
  }

  function createAttachment(item, caption, options) {
    const figure = document.createElement("figure");
    figure.className = "markdown-artifact-preview";
    figure.dataset.previewPath = item.path;
    attachments.set(figure, options);
    const heading = document.createElement("figcaption");
    heading.append(caption);
    const stage = document.createElement("div");
    stage.className = "markdown-artifact-stage";
    const kinds = window.YAAMChatAttachmentKinds;
    const name = item.name || item.path;
    const kind = kinds.kindFromName(name) || kinds.kindFromName(item.path);
    if (options?.draft || options?.userMessage) {
      figure.dataset.previewThumbnail = kind === "media" && kinds.mediaType(name).startsWith("audio/") ? "audio" : kind || "file";
      stage.inert = true;
    }
    const status = document.createElement("p");
    status.className = "markdown-preview-status";
    status.setAttribute("role", "status");
    status.textContent = text("Loading...");
    stage.append(status);
    const footer = document.createElement("div");
    footer.className = "markdown-preview-path";
    const reference = document.createElement("span");
    reference.className = "markdown-file-reference";
    reference.dataset.outputLink = item.path;
    reference.setAttribute("role", "link");
    reference.title = text("Cmd/Ctrl + click to open");
    reference.tabIndex = 0;
    const path = document.createElement("code");
    path.textContent = item.path;
    reference.append(path);
    footer.append(reference);
    figure.append(heading, stage, footer);
    return figure;
  }

  function addViewer(figure) {
    if (!figure.closest(chatSurface) || figure.querySelector(":scope > .chat-file-preview-open, :scope > figcaption > .chat-file-preview-open")) return;
    const heading = figure.querySelector(":scope > figcaption");
    if (!heading || window.YAAM?.canPreviewOutputFiles === false) return;
    const button = document.createElement("button");
    button.className = "chat-file-preview-open btn btn-ghost btn-xs";
    button.type = "button";
    const thumbnail = Boolean(figure.dataset.previewThumbnail);
    if (!thumbnail || figure.dataset.previewThumbnail === "audio") button.textContent = text("Preview");
    const displayName = heading.querySelector(".chat-chip-name")?.textContent;
    const name = displayName || heading.textContent;
    button.setAttribute("aria-label", `${text("Preview")}: ${name}`);
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-controls", "document-preview");
    button.addEventListener("click", () => {
      figure.querySelector(":scope > .markdown-artifact-stage > audio")?.pause();
      const {conversationId, attachment} = previewOptions(figure);
      void window.YAAMDocumentPreview?.open?.(figure.dataset.previewPath, {conversationId, pickedAttachment:attachment, displayName});
    });
    if (thumbnail) figure.append(button);
    else heading.insertBefore(button, heading.querySelector(":scope > .chat-attachment-remove"));
  }
  window.YAAMOutputPreview = {createAttachment, optionsFor:node => {
    const figure = node.closest(selector);
    return figure && previewOptions(figure);
  }};

  // This function is serialized into the opaque sandbox. It has no app API,
  // parent DOM access, file access, external resources, or navigation privileges.
  function monitor(id, browser = false) {
    const send = (kind, extra = {}) => parent.postMessage({ type: "YAAM-output-preview", id, kind, ...extra }, "*");
    // The opaque origin makes Web Storage and cookies throw. Pages that keep
    // settings or scores there get private in-memory stores for this frame.
    const memoryStorage = () => {
      const data = new Map();
      const api = {
        get length() { return data.size; },
        key: (index) => [...data.keys()][index] ?? null,
        getItem: (key) => data.has(String(key)) ? data.get(String(key)) : null,
        setItem: (key, value) => { data.set(String(key), String(value)); },
        removeItem: (key) => { data.delete(String(key)); },
        clear: () => { data.clear(); },
      };
      return new Proxy(api, {
        get: (target, key) => typeof key !== "string" || key in target ? target[key] : data.get(key),
        set: (target, key, value) => { if (typeof key === "string" && !(key in target)) data.set(key, String(value)); return true; },
        deleteProperty: (_target, key) => data.delete(String(key)),
        has: (target, key) => key in target || data.has(String(key)),
        ownKeys: () => [...data.keys()],
        getOwnPropertyDescriptor: (_target, key) => data.has(String(key))
          ? { value: data.get(String(key)), writable: true, enumerable: true, configurable: true } : undefined,
      });
    };
    for (const name of ["localStorage", "sessionStorage"]) {
      try { void window[name].length; } catch {
        try { Object.defineProperty(window, name, { configurable: true, value: memoryStorage() }); } catch { /* keep the native error */ }
      }
    }
    try { void document.cookie; } catch {
      const cookies = new Map();
      try {
        Object.defineProperty(document, "cookie", {
          configurable: true,
          get: () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
          set: (text) => {
            const [pair, ...attributes] = String(text).split(";");
            const index = pair.indexOf("=");
            const name = (index < 0 ? "" : pair.slice(0, index)).trim();
            if (!name) return;
            const expired = attributes.some((part) => {
              const [key, value = ""] = part.split("=").map((item) => item.trim());
              return (/^max-age$/i.test(key) && Number(value) <= 0) || (/^expires$/i.test(key) && Date.parse(value) <= Date.now());
            });
            if (expired) cookies.delete(name); else cookies.set(name, pair.slice(index + 1).trim());
          },
        });
      } catch { /* keep the native error */ }
    }
    // Errors while the page loads mean it did not render: show an error box.
    // Once it has loaded, an exception in an interaction (a click handler, a
    // timer) must not remove an otherwise working page.
    let loaded = false;
    addEventListener("load", () => setTimeout(() => { loaded = true; }, 1000));
    let scheduled = false;
    let lastHeight;
    let previousSize;
    const resize = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        const body = document.body;
        const bounds = body.getBoundingClientRect();
        const marginBottom = parseFloat(getComputedStyle(body).marginBottom) || 0;
        const height = Math.ceil(Math.max(bounds.height, bounds.bottom + scrollY + marginBottom));
        const previous = previousSize;
        previousSize = { height, width: innerWidth, viewport: innerHeight };
        // A viewport-sized child inside body padding (or a content-box body)
        // can grow by the entire amount of our own last resize. There is no
        // auto-fit height for that layout: retain the viewport and let the
        // document scroll instead of repeatedly expanding toward the cap.
        // A later content change or width change is still measured normally.
        if (previous && previous.width === innerWidth && innerHeight > previous.viewport &&
            innerHeight === Math.min(1400, Math.max(180, lastHeight)) &&
            height > innerHeight && height - previous.height >= innerHeight - previous.viewport - 1) return;
        if (height !== lastHeight) { lastHeight = height; send("size", { height }); }
      });
    };
    addEventListener("error", (event) => {
      // Responsive SVG/canvas widgets can resize an observed element while
      // drawing. Chromium defers those notifications to the next paint; this
      // diagnostic does not mean the widget's script failed. Keep actual JS
      // exceptions fatal, even if they use the same message.
      if (event.error == null && event.message === "ResizeObserver loop completed with undelivered notifications.") return;
      if (event.message && !loaded) send(browser ? "warning" : "error");
    });
    addEventListener("unhandledrejection", () => { if (!loaded) send(browser ? "warning" : "error"); });
    if (browser) addEventListener('error', event => {
      if (event.target !== window && ['SCRIPT','LINK','IMG'].includes(event.target?.tagName)) send('warning');
    }, true);
    addEventListener("DOMContentLoaded", () => {
      new ResizeObserver(resize).observe(document.body);
      // Chromium can suspend animation frames for a hidden/minimized pane.
      // Parsing is complete even then; only measuring its size needs a paint.
      resize();
      send("ready");
    });
    // Chart tooltips use the same data-tooltip convention as generated visuals.
    addEventListener("pointerover", (event) => {
      const target = event.target.closest?.("[data-tooltip]");
      if (target) target.setAttribute("title", target.dataset.tooltip);
    });
  }

  // Preserve the document's head, body, attributes, cascade and browser
  // defaults. No YAAM reset/theme/classes are injected into a saved website.
  async function browserFrame(frame, result, id, onWarning) {
    const ticket = result.browserPreview;
    const doc = new DOMParser().parseFromString(result.html, 'text/html');
    const script = doc.createElement('script');
    script.textContent = `(${monitor.toString()})(${JSON.stringify(id)}, true);`;
    const scripts = [script];
    for (const library of [result.d3, result.mermaid]) if (library) {
      const node = doc.createElement('script'); node.textContent = library; scripts.push(node);
    }
    doc.head.prepend(...scripts);
    // DOMParser leaves script text verbatim; escape its HTML end-tag sentinel
    // before serialization (also covers the serialized monitoring function).
    for (const node of scripts) node.textContent = node.textContent.replace(/<\/script/gi, '<\\/script');
    const source = (doc.doctype ? '<!DOCTYPE html>\n' : '') + doc.documentElement.outerHTML;
    const mounted = await window.YAAM.mountHtmlPreview(ticket.id, source);
    if (!mounted?.ok || mounted.url !== ticket.url) throw new Error('Preview expired');
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-downloads');
    frame.src = mounted.url;
    const warn = event => {
      if (event.source === frame.contentWindow && event.data?.type === 'YAAM-output-preview' && event.data.id === id && event.data.kind === 'warning') onWarning?.();
    };
    if (onWarning) addEventListener('message', warn);
    return () => { removeEventListener('message', warn); window.YAAM.releaseHtmlPreview(ticket.id); };
  }
  window.YAAMHtmlPreview = {mount:browserFrame};

  function frameDocument(result, id) {
    // Complex self-contained pages may evaluate code, compile WebAssembly, and
    // start workers or modules from blob:/data: URLs. Nothing leaves the frame:
    // every directive still excludes the network and the parent's origin.
    const policy = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: data:; worker-src blob: data:; style-src 'unsafe-inline' blob: data:; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src data: blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
    const dark = document.documentElement.dataset.theme === "dark";
    const colors = dark ? ["#1d232a", "#e6edf3", "#a3adb8", "#434c56"] : ["#ffffff", "#24292f", "#656d76", "#d8dee4"];
    const theme = getComputedStyle(document.documentElement);
    const primary = theme.getPropertyValue("--color-primary").trim() || "#6655d7";
    const primaryContent = theme.getPropertyValue("--color-primary-content").trim() || "#ffffff";
    // Generated widgets share these small base classes with the visualization
    // format; the isolated frame cannot inherit the application's stylesheet.
    const style = `
      :root{color-scheme:${dark ? "dark" : "light"};--background:${colors[0]};--foreground:${colors[1]};--muted-foreground:${colors[2]};--border:${colors[3]};--primary:${primary};--primary-foreground:${primaryContent};--blue:${dark ? "#60a5fa" : "#2563eb"};--red:${dark ? "#f87171" : "#dc2626"};--viz-series-1:#3182bd;--viz-series-2:#e9a23b;--viz-series-3:#7a68b8;--viz-series-4:#43a58c;--viz-series-5:#d76882;--viz-series-6:#8a9458;--viz-grid:var(--border);--viz-text:var(--foreground)}
      *{box-sizing:border-box}html{background:var(--background)}body{margin:0;padding:16px;font:14px/1.5 system-ui,sans-serif;color:var(--foreground);overflow-wrap:anywhere}
      svg,canvas,img,video,audio{max-width:100%}img{height:auto}button,input,select{font:inherit}pre{white-space:pre-wrap}.YAAM-table-scroll{max-height:600px;overflow:auto}table{border-collapse:collapse;width:100%}td,th{border:1px solid var(--border);padding:6px 10px;text-align:left}.YAAM-sheet{margin:12px 0}.YAAM-sheet summary{cursor:pointer;font-weight:600}.YAAM-pdf-controls{position:sticky;top:0;display:flex;justify-content:center;align-items:center;gap:16px;background:var(--background);padding:8px}.YAAM-slide{padding:16px;border:1px solid var(--border);margin-bottom:16px}hr{clear:both;height:28px;margin:0;border:0;background:transparent;box-shadow:inset 0 14px var(--border)}.tabular-nums{font-variant-numeric:tabular-nums}.text-small{font-size:12px}.text-muted{color:var(--muted-foreground)}
      .YAAM-table-scroll > table { width: max-content; min-width: 100%; }
      .YAAM-table-scroll :is(td, th) { max-width: min(30rem, 85vw); white-space: pre-wrap; vertical-align: top; }
      .viz-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
      .viz-controls{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-top:16px}
      .sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
      .btn{display:inline-flex;justify-content:center;align-items:center;gap:8px;max-width:100%;padding:9px 14px;border:1px solid var(--border);border-radius:10px;background:var(--background);color:var(--foreground);font-weight:600;cursor:pointer}
      .btn-primary{background:var(--primary);border-color:var(--primary);color:var(--primary-foreground)}.btn:disabled{opacity:.45;cursor:default}.btn:not(:disabled):hover{filter:brightness(.94)}
      :focus-visible{outline:2px solid var(--primary);outline-offset:3px}
      .form-check{display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--border);border-radius:10px;cursor:pointer}
      .form-check:has(input:checked){border-color:var(--primary);background:color-mix(in srgb,var(--primary) 10%,transparent)}.form-check:has(input:disabled){cursor:default}
      .form-check-input{flex-shrink:0;margin:0;accent-color:var(--primary)}.form-check-label{min-width:0}
      .progress{height:6px;overflow:hidden;border-radius:999px;background:var(--border)}.progress-bar{height:100%;border-radius:inherit;background:var(--primary)}
      ${["doc", "docx"].includes(result.extension) ? ":root{color-scheme:light;--background:#fff;--foreground:#202124;--border:#dadce0}" : ""}
      ${result.extension === "odt" ? window.YAAMPreviewStyle.odtPageCss : ""}
      ${["ppt", "pptx"].includes(result.extension) ? window.YAAMPreviewStyle.pptxCss("inline") : ""}
      ${result.extension === "rtf" ? window.YAAMPreviewStyle.rtfCss(result.html, dark) : ""}
    `;
    const d3 = result.d3.replace(/<\/script/gi, "<\\/script");
    // Pages that referenced the public Mermaid library receive the bundled one
    // from the shared renderer; the frame stays offline and app-isolated.
    const mermaid = typeof result.mermaid === "string" && result.mermaid ? `<script>${result.mermaid.replace(/<\/script/gi, "<\\/script")}</script>` : "";
    const mediaEvents = result.html.startsWith('<video ') || result.html.startsWith('<audio ')
      ? `document.addEventListener('error', ${showMediaError.toString()}, true);` : '';
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${style}</style><script>${d3}</script>${mermaid}<script>${mediaEvents}(${monitor.toString()})(${JSON.stringify(id)})</script></head><body>${result.html}</body></html>`;
  }

  function fail(figure, state, retry = false, errorKey = 'Could not load the preview.') {
    if (states.get(figure) !== state || !figure.isConnected) return;
    state.releaseWatch?.(); state.releaseWatch = null;
    state.releaseText?.(); state.releaseText = null;
    state.releaseBrowser?.(); state.releaseBrowser = null;
    if (state.entry) {
      clearTimeout(state.entry.timer);
      frames.delete(state.entry.id);
      state.entry = null;
    }
    figure.querySelector(".markdown-artifact-frame")?.remove();
    // A reference can arrive while the model is still writing/converting the
    // file. Do not keep that first read failure forever on the retained pane.
    // Only loading is retried: rerunning an artifact's failed script is unsafe.
    if (retry && state.attempts <= retryDelays.length) {
      state.retryTimer = setTimeout(() => {
        state.retryTimer = null;
        if (!figure.isConnected || states.get(figure) !== state) return;
        pending.push({ figure, state });
        drain();
      }, retryDelays[state.attempts - 1]);
      return;
    }
    const status = document.createElement('p');
    status.className = 'markdown-preview-status is-error'; status.setAttribute('role', 'status'); status.textContent = text(errorKey);
    figure.querySelector('.markdown-artifact-stage')?.replaceChildren(status);
    figure.setAttribute("aria-busy", "false");
    if (figure.dataset.previewThumbnail) {
      const viewer = figure.querySelector(":scope > .chat-file-preview-open");
      if (viewer) viewer.title = text(errorKey);
      return;
    }
    if (!figure.querySelector("[data-preview-retry]")) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-ghost btn-sm";
      button.dataset.previewRetry = "";
      button.textContent = text("Retry");
      button.addEventListener("click", () => {
        if (!figure.isConnected || states.get(figure) !== state || button.disabled) return;
        button.disabled = true;
        state.missing = false;
        state.attempts = 0;
        pending.push({ figure, state });
        drain();
      });
      figure.querySelector(".markdown-artifact-stage")?.append(button);
    }
  }

  function alreadyVisible(figure, path) {
    const scope = figure.closest(".chat-bubble, #message, #execution-output") || figure.parentElement;
    const identity = value => {
      if (!value) return "";
      try { return value.startsWith("file:///") ? decodeURIComponent(value.slice(7)) : value.replace(/^sandbox:/, ""); }
      catch { return value; }
    };
    const target = identity(path);
    for (const item of scope.querySelectorAll("img.markdown-image[data-YAAM-file], .markdown-artifact-preview[data-preview-path]")) {
      if (item === figure || figure.contains(item) || item.closest("[hidden]")) continue;
      if (identity(item.getAttribute("data-YAAM-file") || item.dataset.previewResolved) !== target && item.dataset.previewPath !== figure.dataset.previewPath) continue;
      if (item.tagName === "IMG" || item.compareDocumentPosition(figure) & Node.DOCUMENT_POSITION_FOLLOWING) return true;
    }
    return false;
  }

  async function mount(figure, state) {
    if (!figure.isConnected || states.get(figure) !== state || state.missing) return;
    state.options ||= previewOptions(figure);
    state.attempts = (state.attempts || 0) + 1;
    clearTimeout(state.retryTimer);
    figure.querySelector("[data-preview-retry]")?.remove();
    figure.setAttribute("aria-busy", "true");
    const status = figure.querySelector(".markdown-preview-status");
    if (status) { status.hidden = false; status.classList.remove("is-error"); status.textContent = text("Loading..."); }
    try {
      let result;
      try {
        const options = figure.dataset.previewThumbnail ? {...state.options, thumbnail: true} : state.options;
        result = await window.YAAM?.loadOutputPreview?.(figure.dataset.previewPath, options);
      }
      catch { fail(figure, state, true); return; }
      if (!figure.isConnected || states.get(figure) !== state || state.missing) { if (result?.previewWatchId) window.YAAM?.releasePreviewFile?.(result.previewWatchId); if (result?.browserPreview) window.YAAM.releaseHtmlPreview(result.browserPreview.id); return; }
      if (!result?.ok || typeof result.html !== "string" || typeof result.d3 !== "string") { fail(figure, state, true, result?.errorKey); return; }
      state.releaseWatch?.();
      state.releaseBrowser?.(); state.releaseBrowser = null;
      if (result.previewWatchId) state.releaseWatch = window.YAAM?.watchPreviewFile?.(result.previewWatchId, event => {
        state.missing = true;
        clearTimeout(state.retryTimer);
        fail(figure, state, false, event.errorKey);
      });
      if (result.kind === 'reference') {
        const stage = figure.querySelector('.markdown-artifact-stage');
        const notice = document.createElement('p');
        notice.className = 'markdown-preview-status';
        notice.setAttribute('role', 'status');
        notice.textContent = text(result.noticeKey);
        stage.replaceChildren(notice);
        figure.setAttribute('aria-busy', 'false');
        return;
      }
      if (result.path) {
        figure.dataset.previewResolved = result.path;
        if (alreadyVisible(figure, result.path)) {
          if (result.browserPreview) window.YAAM.releaseHtmlPreview(result.browserPreview.id);
          figure.hidden = true; figure.setAttribute("aria-busy", "false"); return;
        }
      }
      if (result.kind === "fallback") {
        figure.querySelector(".markdown-artifact-stage").innerHTML = result.html;
        const card = figure.querySelector(".markdown-output-file");
        if (card) card.dataset.outputPath = figure.dataset.previewPath;
        // Keep the same visible source footer for every preview, including a
        // failed/unsupported conversion. The card's extra path is redundant.
        figure.querySelector(".markdown-output-file-path")?.remove();
        if (result.limited) figure.querySelector('[data-output-file-action="preview"]')?.remove();
        if (result.noticeKey) {
          const notice = document.createElement('p');
          notice.className = 'markdown-preview-status';
          notice.setAttribute('role', 'status');
          notice.textContent = text(result.noticeKey);
          figure.querySelector('.markdown-artifact-stage').prepend(notice);
        }
        figure.setAttribute("aria-busy", "false");
        return;
      }
      if (result.kind === 'text-page') {
        state.releaseText = window.YAAMPagedTextPreview.mount(figure.querySelector('.markdown-artifact-stage'), result.textPage,
          options => window.YAAM.loadOutputPreview(figure.dataset.previewPath, {...options, ...state.options}),
          () => figure.isConnected && states.get(figure) === state);
        figure.setAttribute('aria-busy', 'false');
        return;
      }
      if (result.kind === "markup") {
        const stage = figure.querySelector(".markdown-artifact-stage");
        stage.classList.add("markdown-body");
        if (figure.dataset.previewThumbnail === 'audio' || figure.dataset.previewThumbnail === 'media') {
          stage.addEventListener('error', showMediaError, true);
        }
        stage.innerHTML = result.html;
        if (figure.dataset.previewThumbnail === "audio" && stage.querySelector(":scope > audio")) stage.inert = false;
        const image = stage.querySelector(":scope > img.markdown-image");
        const viewer = figure.querySelector(":scope > figcaption > .chat-file-preview-open");
        if (image && viewer) image.addEventListener("click", () => {
          viewer.focus({preventScroll:true});
          viewer.click();
        });
        figure.setAttribute("aria-busy", "false");
        return;
      }
      if (figure.dataset.previewThumbnail === "office" && result.kind === "html") {
        const frame = document.createElement("iframe");
        frame.className = "chat-office-thumbnail";
        frame.title = result.name;
        frame.setAttribute("sandbox", "");
        frame.srcdoc = window.YAAMDocumentPreview.officeDocument(result.html, true);
        figure.querySelector(".markdown-artifact-stage").replaceChildren(frame);
        figure.setAttribute("aria-busy", "false");
        return;
      }
      const frame = document.createElement("iframe");
      const id = crypto.randomUUID();
      frame.className = "markdown-artifact-frame";
      frame.name = `YAAM-output-preview-${id}`;
      frame.title = `${text("Preview")}: ${result.name}`;
      // Local quiz/calculator submit handlers need allow-forms. Native form
      // navigation and transmission remain blocked by form-action 'none'.
      frame.setAttribute("sandbox", "allow-scripts allow-forms");
      frame.setAttribute("allow", "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'");
      frame.referrerPolicy = "no-referrer";
      if (result.browserPreview) {
        state.releaseBrowser = () => window.YAAM.releaseHtmlPreview(result.browserPreview.id);
        await browserFrame(frame, result, id);
        if (!figure.isConnected || states.get(figure) !== state || state.missing) { state.releaseBrowser(); return; }
      } else frame.srcdoc = frameDocument(result, id);
      const entry = { figure, frame, id, state, failed: false, timer: setTimeout(() => {
        if (!result.browserPreview) return fail(figure, state);
        // A slow CDN must not erase a page that Chromium is still loading.
        entry.warning = true;
        const notice = figure.querySelector('.markdown-preview-status');
        notice.hidden = false; notice.textContent = text('Some page resources could not be loaded.');
        figure.setAttribute('aria-busy', 'false');
      }, result.browserPreview ? 30000 : 10000) };
      frames.set(id, entry);
      state.entry = entry;
      figure.querySelector(".markdown-artifact-stage").append(frame);
      entry.window = frame.contentWindow;
    } catch { fail(figure, state); }
  }

  function drain() {
    while (active < 2 && pending.length) {
      const { figure, state } = pending.shift();
      active += 1;
      mount(figure, state).finally(() => { active -= 1; drain(); });
    }
  }

  const visible = new IntersectionObserver((entries) => {
    for (const entry of entries) if (entry.isIntersecting) {
      visible.unobserve(entry.target); observed.delete(entry.target);
      const state = states.get(entry.target);
      if (state && !state.queued) { state.queued = true; pending.push({ figure: entry.target, state }); }
    }
    drain();
  }, { rootMargin: "300px" });

  function scan(root) {
    const figures = root.matches?.(selector) ? [root] : root.querySelectorAll?.(selector) || [];
    for (const figure of figures) if (figure.isConnected && !states.has(figure)) {
      addViewer(figure);
      states.set(figure, {}); tracked.add(figure); observed.add(figure); visible.observe(figure);
    }
  }

  function retire(figure) {
    const state = states.get(figure);
    figure.querySelector(":scope > .markdown-artifact-stage > audio")?.pause();
    state?.releaseWatch?.();
    state?.releaseText?.();
    state?.releaseBrowser?.();
    clearTimeout(state?.retryTimer);
    if (state?.entry) {
      clearTimeout(state.entry.timer);
      frames.delete(state.entry.id);
      state.entry.frame.remove();
    }
    visible.unobserve(figure);
    observed.delete(figure);
    tracked.delete(figure);
    states.delete(figure);
  }

  addEventListener("message", (event) => {
    const data = event.data;
    if (data?.type === "YAAM-artifact-page" && Number.isSafeInteger(data.page) && data.page > 0) {
      const entry = [...frames.values()].find(item => item.frame.contentWindow === event.source && item.figure.isConnected);
      if (!entry || entry.pageLoading) return;
      entry.pageLoading = true;
      Promise.resolve(window.YAAM?.loadOutputPreview?.(entry.figure.dataset.previewPath, {page:data.page, ...entry.state.options}))
        .then(result => {
          if (result?.previewWatchId) window.YAAM?.releasePreviewFile?.(result.previewWatchId);
          if (result?.errorKey === 'File not found. It may have been deleted, renamed or moved.' && frames.get(entry.id) === entry) { fail(entry.figure, entry.state, false, result.errorKey); return; }
          if (entry.figure.isConnected && frames.get(entry.id) === entry) entry.frame.contentWindow?.postMessage({type:"YAAM-artifact-page-result", result}, "*");
        }).catch(() => entry.frame.contentWindow?.postMessage({type:"YAAM-artifact-page-result", result:{ok:false}}, "*"))
        .finally(() => { entry.pageLoading = false; });
      return;
    }
    if (data?.type !== "YAAM-output-preview") return;
    const entry = frames.get(data.id);
    if (!entry || !entry.figure.isConnected || states.get(entry.figure) !== entry.state || event.source !== entry.frame.contentWindow) return;
    if (data.kind === "size" && Number.isFinite(data.height)) {
      // The iframe has no border. Adding even two pixels here makes a document
      // with min-height:100vh grow on every ResizeObserver delivery forever.
      const height = `${Math.min(1400, Math.max(180, data.height))}px`;
      entry.frame.style.setProperty("--preview-frame-height", height);
    }
    if (data.kind === "error") { entry.failed = true; clearTimeout(entry.timer); fail(entry.figure, entry.state); }
    if (data.kind === 'warning') {
      entry.warning = true;
      const status = entry.figure.querySelector('.markdown-preview-status');
      status.hidden = false; status.textContent = text('Some page resources could not be loaded.');
      // Keep the rendered page usable even when one dependency fails.
    }
    if (data.kind === "ready") {
      clearTimeout(entry.timer);
      if (!entry.failed) { entry.figure.querySelector(".markdown-preview-status").hidden = !entry.warning; entry.figure.setAttribute("aria-busy", "false"); }
    }
  });
  new MutationObserver((mutations) => {
    // Parking a pane destroys an iframe's browsing context. Retire its state
    // so the same retained figure can hydrate when it is attached again.
    for (const figure of tracked) if (!figure.isConnected) retire(figure);
    for (const entry of frames.values()) if (!entry.frame.isConnected || entry.frame.contentWindow !== entry.window) {
      retire(entry.figure);
      scan(entry.figure);
    }
    for (const mutation of mutations) for (const node of mutation.addedNodes) if (node.nodeType === 1) scan(node);
  }).observe(document.body, { childList: true, subtree: true });
  scan(document.body);
})();
