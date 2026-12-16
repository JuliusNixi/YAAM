/* Local, shared document viewer for Chat and workflow output. */
(() => {
  const failureKey = "Could not preview the file.";
  const rowsPerPage = 100;
  const maxCanvasPixels = 16 * 1024 * 1024;
  let ui = null;
  let current = null;
  let pdfLibrary = null;
  let closing = false;
  const text = (key, vars = {}) => typeof t === "function" ? t(key, vars) : key.replace(/\{\{(\w+)\}\}/g, (_, name) => vars[name] ?? "");

  function node(tag, className = "", value) {
    const result = document.createElement(tag);
    result.className = className;
    if (value !== undefined) result.textContent = value;
    return result;
  }

  function button(key, action, icon) {
    const result = node("button", "document-preview-button");
    result.type = "button";
    result.dataset.documentPreviewAction = action;
    result.title = text(key);
    result.setAttribute("aria-label", text(key));
    if (icon) {
      const glyph = node("span", icon);
      glyph.setAttribute("aria-hidden", "true");
      result.append(glyph);
    }
    result.append(document.createTextNode(text(key)));
    return result;
  }

  function setHidden(element, hidden) {
    if (element) element.hidden = hidden;
  }

  function ensureUI() {
    if (ui?.dialog?.isConnected) {
      if (!ui.fileActions) {
        ui.fileActions = ui.dialog.querySelector(".document-preview-file-actions");
        if (!ui.fileActions) {
          ui.fileActions = node("div", "document-preview-file-actions");
          ui.fileActions.append(button("Open", "open", "menu-icon-open"), button("Save", "save", "menu-icon-write"));
          ui.toolbar?.insertBefore(ui.fileActions, ui.pdfToolbar || ui.toolbar.firstChild);
        }
      }
      return ui;
    }
    const dialog = node("dialog", "document-preview");
    dialog.id = "document-preview";
    dialog.setAttribute("aria-labelledby", "document-preview-title");
    const header = node("header", "document-preview-heading");
    const title = node("h2");
    title.id = "document-preview-title";
    const closeButton = button("Close", "close");
    header.append(title, closeButton);
    const toolbar = node("div", "document-preview-toolbar");
    const fileActions = node("div", "document-preview-file-actions");
    fileActions.append(button("Open", "open", "menu-icon-open"), button("Save", "save", "menu-icon-write"));
    const pdfToolbar = node("div", "document-preview-pdf-toolbar");
    const previous = button("Previous page", "previous-page");
    const next = button("Next page", "next-page");
    const pageLabel = node("span", "document-preview-page-number");
    pageLabel.setAttribute("aria-live", "polite");
    const zoomLabel = node("span", "document-preview-zoom");
    pdfToolbar.append(previous, pageLabel, next, button("Zoom out", "zoom-out"), zoomLabel, button("Zoom in", "zoom-in"), button("Fit width", "fit-width"));
    pdfToolbar.hidden = true;
    toolbar.append(fileActions, pdfToolbar);
    const notice = node("p", "document-preview-notice");
    notice.hidden = true;
    const status = node("p", "document-preview-status");
    status.id = "document-preview-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    const stage = node("div", "document-preview-stage");
    dialog.append(header, toolbar, notice, status, stage);
    document.body.append(dialog);
    ui = { dialog, title, closeButton, toolbar, fileActions, pdfToolbar, previous, next, pageLabel, zoomLabel, notice, status, stage };
    dialog.addEventListener("cancel", event => { event.preventDefault(); close(); });
    dialog.addEventListener("close", () => { if (ui?.dialog === dialog && !dialog.open) close(); });
    dialog.addEventListener("click", event => {
      if (event.target === dialog) {
        const rect = dialog.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close();
        return;
      }
      const target = event.target.closest?.("button[data-document-preview-action]");
      if (target && !target.disabled) void action(target.dataset.documentPreviewAction, target);
    });
    return ui;
  }

  function active(session) { return current === session && !session.failed && ui?.dialog.open; }

  function status(key = "", error = false) {
    if (!ui?.status) return;
    ui.status.textContent = key ? text(key) : "";
    setHidden(ui.status, !key);
    ui.status.classList.toggle("is-error", error);
    ui.stage?.setAttribute("aria-busy", String(Boolean(key && !error)));
  }

  function release(session) {
    session.releaseBrowser?.(); session.releaseBrowser = null;
    session.releaseWatch?.(); session.releaseWatch = null;
    session.releaseText?.();
    session.renderRevision += 1;
    for (const cancel of session.waits) cancel();
    session.renderTask?.cancel();
    session.resizeObserver?.disconnect();
    clearTimeout(session.resizeTimer);
    if (session.loadingTask) void session.loadingTask.destroy().catch(() => {});
    if (session.frame) { session.frame.removeAttribute("srcdoc"); session.frame.remove(); }
    if (session.canvas) { session.canvas.width = 0; session.canvas.height = 0; }
    if (session.mediaUrl) { URL.revokeObjectURL(session.mediaUrl); }
    session.loadingTask = null;
    session.pdf = null;
    session.frame = null;
    session.canvas = null;
    session.sheets = null;
    session.mediaUrl = "";
  }

  function close() {
    if (closing) return;
    closing = true;
    const session = current;
    current = null;
    try {
      if (session) {
        release(session);
        session.resolveCanceled({ ok: false, canceled: true });
        try { void Promise.resolve(window.YAAM?.cancelDocumentPreview?.()).catch(() => {}); } catch {}
      }
      if (!ui) return;
      if (ui.dialog?.open) ui.dialog.close();
      ui.stage?.replaceChildren();
      setHidden(ui.pdfToolbar, true);
      setHidden(ui.fileActions, false);
      setHidden(ui.notice, true);
      setHidden(ui.status, true);
      if (session?.opener?.isConnected) session.opener.focus({ preventScroll: true });
    } finally {
      closing = false;
    }
  }

  function timed(promise, milliseconds, session) {
    let timer;
    let cancel;
    const timeout = new Promise((_, reject) => {
      cancel = () => { clearTimeout(timer); reject(new Error(failureKey)); };
      timer = setTimeout(cancel, milliseconds);
    });
    session.waits.add(cancel);
    return Promise.race([promise, timeout]).finally(() => { clearTimeout(timer); session.waits.delete(cancel); });
  }

  function reportFailure(session, errorKey = failureKey) {
    if (current !== session || !ui?.dialog.open) return;
    session.failed = true;
    release(session);
    try { void Promise.resolve(window.YAAM?.cancelDocumentPreview?.()).catch(() => {}); } catch {}
    ui.stage?.replaceChildren();
    setHidden(ui.pdfToolbar, true);
    status(errorKey, true);
  }

  async function action(name, target) {
    if (name === "close") return close();
    const session = current;
    if (!session) return;
    if (name === "open" || name === "save") {
      const key = name === "open" ? "Could not open the file." : "Could not save the file.";
      target.disabled = true;
      try {
        const result = await window.YAAM?.[name === "open" ? "openOutputFile" : "saveOutputFile"]?.(session.source, session.context);
        if (current === session && !result?.ok && !result?.canceled) status(key, true);
        if (current === session && result?.ok && ui.status.textContent === text(key)) status();
      } catch { if (current === session) status(key, true); }
      finally { target.disabled = false; }
      return;
    }
    if (!active(session) || !session.pdf) return;
    if (name === "previous-page") session.page = Math.max(1, session.page - 1);
    else if (name === "next-page") session.page = Math.min(session.pdf.numPages, session.page + 1);
    else if (name === "zoom-in") { session.fit = false; session.zoom = Math.min(3, session.zoom + 0.25); }
    else if (name === "zoom-out") { session.fit = false; session.zoom = Math.max(0.25, session.zoom - 0.25); }
    else if (name === "fit-width") session.fit = true;
    else return;
    try { await renderPdfPage(session); }
    catch { if (active(session)) reportFailure(session); }
  }

  function officeDocument(html, thumbnail = false) {
    // A detached template never becomes part of the app document. Strip active
    // elements/navigation as a second boundary after the backend's allowlist.
    const template = document.createElement("template");
    template.innerHTML = html;
    const root = template.content.firstElementChild;
    const odt = root?.matches("article[data-odt-page]");
    const pptx = root?.matches("article[data-pptx-slides]");
    const rtfStyle = root?.matches("article[data-rtf-document]")
      ? window.YAAMPreviewStyle.rtfCss(root, document.documentElement.dataset.theme === "dark", thumbnail) : "";
    const allowed = new Set("p h1 h2 h3 h4 h5 h6 div span section article header footer blockquote pre code br hr strong em b i u s del ins sub sup small ul ol li dl dt dd table caption colgroup col thead tbody tfoot tr th td a img".split(" "));
    const attributes = new Set(["style", "title", "alt", "dir", "lang", "colspan", "rowspan", "span", "width", "height", "start", "value", "type"]);
    for (const element of [...template.content.querySelectorAll("*")].reverse()) {
      if (!allowed.has(element.localName)) { element.remove(); continue; }
      for (const attribute of [...element.attributes]) {
        const raster = element.localName === "img" && attribute.name === "src" && /^data:image\/(?:png|jpeg|gif|webp|bmp|avif);base64,[a-z0-9+/\s]+=*$/i.test(attribute.value);
        if (!attributes.has(attribute.name) && !raster) element.removeAttribute(attribute.name);
      }
    }
    const policy = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; media-src 'none'";
    if (odt || rtfStyle || pptx) {
      const fit = thumbnail ? ":root{overflow:hidden;background:white}article{zoom:min(1,calc(100vw / var(--odt-width)))}" : "";
      const style = pptx ? window.YAAMPreviewStyle.pptxCss(thumbnail ? "thumbnail" : "dialog")
        : rtfStyle || window.YAAMPreviewStyle.odtPageCss + fit;
      return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${style}</style><body>${template.innerHTML}</body>`;
    }
    if (thumbnail) {
      for (const element of template.content.querySelectorAll('[style]')) {
        const pt = element.style.fontSize;
        if (pt.endsWith('pt')) element.style.fontSize = Math.min(20, Math.max(8, parseFloat(pt) * 0.6)) + 'px';
      }
      const style = 'html{overflow:hidden;color-scheme:light;background:white;color:#202124}body{margin:5px;font:10px/1.3 system-ui,sans-serif;overflow-wrap:anywhere}p,h2,pre{margin:0 0 .35em}img{max-width:100%;max-height:80px;object-fit:contain}table{border-collapse:collapse}td{border:1px solid #ccc}';
      return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${style}</style><body>${template.innerHTML}</body>`;
    }
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>html{color-scheme:light;background:#e8eaed;color:#202124}*{box-sizing:border-box}body{max-width:960px;margin:0 auto;padding:24px;font:16px/1.6 system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{border-collapse:collapse;max-width:100%;background:#fff}th,td{border:1px solid #dadce0;padding:6px 10px;vertical-align:top}pre{white-space:pre-wrap}blockquote{margin-left:0;padding-left:16px;border-left:3px solid #dadce0}a{color:inherit}hr{clear:both;height:32px;margin:0;border:0;background:transparent;box-shadow:inset 0 16px #e8eaed}:is(p,h1,h2,h3,h4,h5,h6):not(table *){background:#fff}section{background:#fff;margin:0 0 24px;padding:24px;min-height:12rem}@media(max-width:600px){body{padding:12px}}</style></head><body>${template.innerHTML}</body></html>`;
  }

  function pageSrcdoc(html) {
    const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
    const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
    const source = String(html || "");
    if (/<head\b[^>]*>/i.test(source)) return source.replace(/<head\b[^>]*>/i, (match) => match + meta);
    if (/<html\b[^>]*>/i.test(source)) return source.replace(/<html\b[^>]*>/i, (match) => `${match}<head>${meta}</head>`);
    return `<!doctype html><html><head><meta charset="utf-8">${meta}</head><body>${source}</body></html>`;
  }

  async function renderHtml(session, result) {
    if (typeof result.html !== "string" || result.html.length > 16 * 1024 * 1024) throw new Error(failureKey);
    if (result.html.length > 512 * 1024) {
      ui.stage.replaceChildren(node('p', '', text('This file is too large for an inline preview. Open or save the original file.')));
      return;
    }
    const frame = node("iframe", "document-preview-frame");
    frame.title = `${text("Document preview")}: ${result.name || ""}`;
    frame.setAttribute("sandbox", "");
    frame.setAttribute("allow", "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'");
    frame.referrerPolicy = "no-referrer";
    session.frame = frame;
    const loaded = new Promise(resolve => frame.addEventListener("load", resolve, { once: true }));
    frame.srcdoc = officeDocument(result.html);
    ui.stage.replaceChildren(frame);
    await timed(loaded, 15000, session);
  }

  function columnName(index) {
    let name = "";
    do { name = String.fromCharCode(65 + index % 26) + name; index = Math.floor(index / 26) - 1; } while (index >= 0);
    return name;
  }

  function readCell(value) {
    const model = window.YAAMPreviewStyle?.cellModel?.(value);
    if (model && typeof model.text === "string") return model;
    if (typeof value === "string") return { text: value, style: "" };
    throw new Error(failureKey);
  }

  function spreadsheetBody(sheet, start, end, columns, thumbnail = false) {
    const body = node("tbody");
    const spans = new Map();
    for (const [top, left, bottom, right] of sheet.merges || []) {
      if (bottom < start || top >= end || left >= columns) continue;
      const first = Math.max(top, start), stop = Math.min(bottom + 1, end);
      const width = Math.min(right + 1, columns) - left;
      for (let r = first; r < stop; r++) {
        spans.set(r * columns + left, { top, width, height: r === first ? stop - first : 0 });
      }
    }
    for (let r = start; r < end; r++) {
      const row = node("tr");
      if (!thumbnail) {
        const number = node("th", "", String(r + 1));
        number.scope = "row";
        row.append(number);
      }
      const count = thumbnail ? Math.min(columns, sheet.rows[r].length) : columns;
      for (let c = 0; c < count;) {
        const span = spans.get(r * columns + c);
        if (!span || span.height) {
          const model = readCell(sheet.rows[span?.top ?? r]?.[c] ?? "");
          const cell = node("td", "", thumbnail ? model.text.slice(0, 24) : model.text);
          if (model.style) cell.setAttribute("style", model.style);
          if (span?.width > 1) cell.colSpan = span.width;
          if (span?.height > 1) cell.rowSpan = span.height;
          row.append(cell);
        }
        c += span?.width || 1;
      }
      body.append(row);
    }
    return body;
  }

  function renderSpreadsheet(session, result) {
    if (!Array.isArray(result.sheets) || !result.sheets.length || result.sheets.length > 50) throw new Error(failureKey);
    let cells = 0;
    for (const sheet of result.sheets) {
      if (!Array.isArray(sheet?.rows) || sheet.rows.length > 5000) throw new Error(failureKey);
      for (const row of sheet.rows) {
        if (!Array.isArray(row) || row.length > 100) throw new Error(failureKey);
        for (const value of row) if (readCell(value).text.length > 10000) throw new Error(failureKey);
        cells += row.length;
      }
    }
    if (cells > 100000) throw new Error(failureKey);
    session.sheets = result.sheets;
    const tabs = node("div", "document-preview-sheet-tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", result.name || text("Document preview"));
    const scroll = node("div", "document-preview-table-scroll");
    scroll.id = "document-preview-sheet-panel";
    scroll.setAttribute("role", "tabpanel");
    scroll.tabIndex = 0;
    const pager = node("div", "document-preview-rows");
    const previous = button("Previous rows", "previous-rows");
    const next = button("Next rows", "next-rows");
    const range = node("span", "document-preview-row-range");
    range.setAttribute("aria-live", "polite");
    pager.append(previous, range, next);
    let sheetIndex = 0;
    let rowStart = 0;
    function paint() {
      if (!active(session)) return;
      const sheet = session.sheets[sheetIndex];
      if (!Array.isArray(sheet.rows) || sheet.rows.length > 5000) throw new Error(failureKey);
      const rows = sheet.rows;
      const columns = Math.min(100, Math.max(1, ...rows.map(row => Array.isArray(row) ? row.length : 0)));
      const table = node("table", "document-preview-table");
      table.setAttribute("aria-label", String(sheet.name || sheetIndex + 1));
      const head = node("thead");
      const headings = node("tr");
      headings.append(node("th"));
      for (let column = 0; column < columns; column++) {
        const cell = node("th", "", columnName(column));
        cell.scope = "col";
        headings.append(cell);
      }
      head.append(headings);
      const rowEnd = Math.min(rows.length, rowStart + rowsPerPage);
      table.append(head, spreadsheetBody(sheet, rowStart, rowEnd, columns));
      scroll.replaceChildren(table);
      scroll.scrollTop = 0;
      range.textContent = text("Rows {{start}}–{{end}} of {{total}}", { start: rows.length ? rowStart + 1 : 0, end: rowEnd, total: rows.length });
      previous.disabled = rowStart === 0;
      next.disabled = rowEnd >= rows.length;
      [...tabs.children].forEach((tab, index) => { tab.setAttribute("aria-selected", String(index === sheetIndex)); tab.tabIndex = index === sheetIndex ? 0 : -1; });
      scroll.setAttribute("aria-labelledby", `document-preview-sheet-${sheetIndex}`);
    }
    result.sheets.forEach((sheet, index) => {
      const tab = node("button", "document-preview-sheet-tab", String(sheet.name || index + 1));
      tab.type = "button";
      tab.id = `document-preview-sheet-${index}`;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", scroll.id);
      tab.addEventListener("click", () => { sheetIndex = index; rowStart = 0; paint(); });
      tab.addEventListener("keydown", event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        sheetIndex = event.key === "Home" ? 0 : event.key === "End" ? result.sheets.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + result.sheets.length) % result.sheets.length;
        rowStart = 0;
        paint();
        tabs.children[sheetIndex].focus();
      });
      tabs.append(tab);
    });
    previous.addEventListener("click", () => { rowStart = Math.max(0, rowStart - rowsPerPage); paint(); });
    next.addEventListener("click", () => { rowStart += rowsPerPage; paint(); });
    ui.stage.classList.add("is-spreadsheet");
    ui.stage.replaceChildren(tabs, scroll, pager);
    paint();
  }

  async function getPdfLibrary() {
    if (!pdfLibrary) {
      const base = new URL("../../node_modules/pdfjs-dist/", document.baseURI);
      pdfLibrary = import(new URL("build/pdf.mjs", base).href).then(library => {
        library.GlobalWorkerOptions.workerSrc = new URL("build/pdf.worker.mjs", base).href;
        return { library, base };
      }).catch(error => { pdfLibrary = null; throw error; });
    }
    return pdfLibrary;
  }

  function pdfBytes(value) {
    try {
      if (value instanceof Uint8Array) return value.byteLength ? value.slice() : null;
      if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      if (value instanceof ArrayBuffer) return value.byteLength ? new Uint8Array(value.slice(0)) : null;
      if (value?.type === "Buffer" && Array.isArray(value.data)) return Uint8Array.from(value.data);
    } catch { return null; }
    return null;
  }

  function pdfOptions(libraryBytes, base) {
    const data = pdfBytes(libraryBytes);
    if (!data) throw new Error(failureKey);
    return {
      data,
      cMapUrl: new URL("cmaps/", base).href,
      cMapPacked: true,
      standardFontDataUrl: new URL("standard_fonts/", base).href,
      wasmUrl: new URL("wasm/", base).href,
      useSystemFonts: true,
      isEvalSupported: false,
      enableXfa: false,
      maxImageSize: maxCanvasPixels,
      canvasMaxAreaInBytes: maxCanvasPixels * 4,
    };
  }

  async function thumbnail(bytes, size = 160) {
    const data = pdfBytes(bytes);
    if (!data || data.byteLength < 8 || data.byteLength > 50 * 1024 * 1024) return null;
    let loadingTask;
    try {
      const { library, base } = await getPdfLibrary();
      loadingTask = library.getDocument(pdfOptions(data, base));
      const pdf = await loadingTask.promise;
      const page = await pdf.getPage(1);
      try {
        const initial = page.getViewport({ scale: 1 });
        if (!Number.isFinite(initial.width) || !Number.isFinite(initial.height) || initial.width <= 0 || initial.height <= 0) return null;
        const scale = Math.min(size / initial.width, (size * 1.4) / initial.height, 2);
        const viewport = page.getViewport({ scale: Math.max(scale, 0.08) });
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        const canvas = node("canvas");
        canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
        canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
        await page.render({
          canvasContext: canvas.getContext("2d", { alpha: false }),
          viewport,
          transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0],
          annotationMode: 0,
        }).promise;
        return canvas.toDataURL("image/png");
      } finally { page.cleanup(); }
    } catch { return null; }
    finally { if (loadingTask) await loadingTask.destroy().catch(() => {}); }
  }

  async function renderPdfPage(session) {
    if (!active(session)) return;
    const revision = ++session.renderRevision;
    session.renderTask?.cancel();
    const valid = () => active(session) && session.renderRevision === revision;
    status("Loading...");
    const pageNumber = session.page;
    let page;
    let canvas;
    let task;
    try {
      page = await session.pdf.getPage(pageNumber);
      if (!valid()) return;
      const initial = page.getViewport({ scale: 1 });
      if (!Number.isFinite(initial.width) || !Number.isFinite(initial.height) || initial.width <= 0 || initial.height <= 0) throw new Error(failureKey);
      if (session.fit) session.zoom = Math.max(0.25, Math.min(3, (ui.stage.clientWidth - 32) / initial.width));
      session.zoom = Math.min(session.zoom, 8192 / initial.width, 8192 / initial.height);
      const viewport = page.getViewport({ scale: session.zoom });
      const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(maxCanvasPixels / (viewport.width * viewport.height)), 8192 / viewport.width, 8192 / viewport.height);
      canvas = node("canvas", "document-preview-canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
      canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      const pageLabel = text("Page {{page}} of {{pages}}", { page: pageNumber, pages: session.pdf.numPages });
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", pageLabel);
      const content = node("div", "document-preview-page");
      content.style.width = `${viewport.width}px`;
      const details = node("details", "document-preview-text-details");
      const readable = node("pre", "document-preview-page-text");
      details.append(node("summary", "", text("Page text")), readable);
      content.append(canvas, details);
      session.canvas = canvas;
      ui.stage.replaceChildren(content);
      ui.stage.scrollTop = 0;
      ui.pageLabel.textContent = pageLabel;
      ui.zoomLabel.textContent = `${Math.round(session.zoom * 100)}%`;
      ui.previous.disabled = pageNumber <= 1;
      ui.next.disabled = pageNumber >= session.pdf.numPages;
      task = page.render({ canvasContext: canvas.getContext("2d", { alpha: false }), viewport, transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0], annotationMode: 0 });
      session.renderTask = task;
      await timed(task.promise, 20000, session);
      if (!valid()) return;
      // A page can still be viewed when its optional text extraction fails.
      const extracted = await timed(page.getTextContent(), 10000, session).catch(() => ({ items: [] }));
      if (!valid()) return;
      let remaining = 200000;
      const parts = [];
      for (const item of extracted.items) {
        if (typeof item.str !== "string" || remaining <= 0) continue;
        const value = item.str.slice(0, remaining);
        parts.push(value, item.hasEOL ? "\n" : " ");
        remaining -= value.length;
      }
      readable.textContent = parts.join("").trim() || text("No text on this page.");
      status();
    } catch (error) { if (valid()) throw error; }
    finally {
      if (canvas && !valid()) { canvas.width = 0; canvas.height = 0; }
      if (session.renderTask === task) session.renderTask = null;
      page?.cleanup();
    }
  }

  async function load(session) {
    const result = session.attachment
      ? await window.YAAM?.previewChatDocument?.(session.source, session.context)
      : await window.YAAM?.loadDocumentPreview?.(session.source, session.context);
    if (!active(session)) { if (result?.previewWatchId) window.YAAM?.releasePreviewFile?.(result.previewWatchId); if (result?.browserPreview) window.YAAM.releaseHtmlPreview(result.browserPreview.id); return; }
    if (!result?.ok) throw Object.assign(new Error(failureKey), { errorKey: result?.errorKey });
    if (result.previewWatchId) {
      session.releaseWatch = window.YAAM?.watchPreviewFile?.(result.previewWatchId, event => reportFailure(session, event.errorKey));
    }
    ui.title.textContent = session.displayName || result.name || text("Document preview");
    const notices = [result.noticeKey, result.truncated ? "Preview is truncated." : ""].filter(Boolean);
    if (ui.notice) {
      ui.notice.textContent = notices.map(key => text(key)).join(" ");
      setHidden(ui.notice, !notices.length);
    }
    if (result.kind === 'limited') {
      ui.stage.replaceChildren();
    }
    else if (result.kind === 'text-page') {
      if (!window.YAAMPagedTextPreview) throw new Error(failureKey);
      session.releaseText = window.YAAMPagedTextPreview.mount(ui.stage, result.textPage,
        options => session.attachment ? window.YAAM.previewChatDocument(session.source, {...options, ...session.context}) : window.YAAM.loadDocumentPreview(session.source, {...options, ...session.context}),
        () => active(session));
    }
    else if (result.kind === "latex") {
      ui.stage.classList.add("is-markdown", "markdown-body");
      ui.stage.innerHTML = result.html;
      if (ui.stage.querySelector("article.latex-document")) {
        const details = node("details");
        details.append(node("summary", "", text("Code")), node("pre", "document-preview-plain-text", result.text));
        ui.stage.append(details);
      }
    }
    else if (result.kind === "html") await renderHtml(session, result);
    else if (result.kind === "spreadsheet") renderSpreadsheet(session, result);
    else if (result.kind === "text") {
      if (typeof result.text !== "string" || result.text.length > 2 * 1024 * 1024) throw new Error(failureKey);
      if (result.language === "markdown") {
        // Use the same safe renderer and typography as Chat and the KB viewer.
        ui.stage.classList.add("is-markdown", "markdown-body");
        ui.stage.innerHTML = window.YAAMMarkdown.render(result.text, { hideFrontmatter: true });
      } else {
        const highlighted = window.YAAMMarkdown?.highlightCode?.(result.text, result.language || "");
        if (highlighted) {
          ui.stage.classList.add("is-code");
          ui.stage.innerHTML = highlighted;
        } else ui.stage.replaceChildren(node("pre", "document-preview-plain-text", result.text));
      }
    } else if (result.kind === "svg") {
      if (typeof result.text !== "string") throw new Error(failureKey);
      const preview = window.YAAMMarkdown?.previewSvg?.(result.text);
      if (!preview?.src) throw new Error(failureKey);
      const image = node("img", "document-preview-svg");
      image.src = preview.src;
      image.alt = preview.title || result.name || text("SVG preview");
      ui.stage.classList.add("is-svg");
      ui.stage.replaceChildren(image);
    } else if (result.kind === "image") {
      if (typeof result.src !== "string" || !/^data:image\/(?:png|gif|webp);base64,[a-z0-9+/]+=*$/i.test(result.src)) throw new Error(failureKey);
      const image = node("img", "document-preview-svg");
      image.src = result.src;
      image.alt = result.alt || session.displayName || result.name || text("Preview image");
      ui.stage.classList.add("is-svg");
      ui.stage.replaceChildren(image);
    } else if (result.kind === "media") {
      const data = pdfBytes(result.bytes);
      const mime = typeof result.mime === "string" ? result.mime : "";
      if (!data || !/^(audio|video)\//.test(mime)) throw new Error(failureKey);
      const url = URL.createObjectURL(new Blob([data], { type: mime }));
      session.mediaUrl = url;
      const player = node(mime.startsWith("video/") ? "video" : "audio", "document-preview-media");
      player.controls = true;
      player.preload = "metadata";
      player.addEventListener("error", () => {
        if (active(session)) status(result.playbackErrorKey || "This media could not be decoded. Open or save the original file.", true);
      }, {once:true});
      player.src = url;
      if (player.tagName === "VIDEO") player.setAttribute("playsinline", "");
      ui.stage.classList.add("is-media");
      ui.stage.replaceChildren(player);
    } else if (result.kind === "fallback") {
      const source = result.path || session.source;
      const html = window.YAAMMarkdown?.fallbackFile?.(source);
      if (typeof html !== "string" || !html.includes('class="markdown-output-file"') || /<script/i.test(html)) throw new Error(failureKey);
      ui.stage.classList.add("markdown-body");
      ui.stage.innerHTML = html;
      // The toolbar already provides the actions with this viewer's source and chat scope.
      ui.stage.querySelector(".markdown-output-file-actions")?.remove();
    } else if (result.kind === "page") {
      if (typeof result.html !== "string" || !result.html.trim() || result.html.length > 2 * 1024 * 1024) throw new Error(failureKey);
      const frame = node("iframe", "document-preview-frame");
      frame.title = `${text("Preview")}: ${result.name || ""}`;
      frame.setAttribute("sandbox", "allow-scripts allow-forms");
      frame.setAttribute("allow", "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'");
      frame.referrerPolicy = "no-referrer";
      if (result.browserPreview && window.YAAMHtmlPreview) {
        session.releaseBrowser = () => window.YAAM.releaseHtmlPreview(result.browserPreview.id);
        session.releaseBrowser = await window.YAAMHtmlPreview.mount(frame, result, crypto.randomUUID(), () => {
          if (active(session) && ui.notice) { ui.notice.hidden = false; ui.notice.textContent = text('Some page resources could not be loaded.'); }
        });
        if (!active(session)) { session.releaseBrowser(); return; }
      } else frame.srcdoc = pageSrcdoc(result.html);
      session.frame = frame;
      ui.stage.classList.add("is-html");
      ui.stage.replaceChildren(frame);
    } else if (result.kind === "mermaid") {
      if (typeof result.text !== "string" || !result.text.trim() || result.text.length > 100000) throw new Error(failureKey);
      const figure = node("figure", "markdown-mermaid-preview");
      figure.dataset.mermaidSource = result.text;
      const stage = node("div", "markdown-mermaid-stage");
      const status = node("span", "markdown-preview-status", text("Loading..."));
      status.setAttribute("role", "status");
      stage.append(status);
      figure.append(stage);
      const source = node("div", "markdown-body");
      source.innerHTML = window.YAAMMarkdown.highlightCode(result.text, "mermaid");
      ui.stage.classList.add("is-mermaid");
      ui.stage.replaceChildren(figure, source);
      window.YAAMMermaidPreview?.scan?.(figure);
    } else if (result.kind === "pdf") {
      const data = pdfBytes(result.bytes);
      if (!data || data.byteLength > 50 * 1024 * 1024) throw new Error(failureKey);
      const { library, base } = await getPdfLibrary();
      if (!active(session)) return;
      session.loadingTask = library.getDocument(pdfOptions(data, base));
      session.pdf = await session.loadingTask.promise;
      if (!active(session)) return;
      setHidden(ui.pdfToolbar, false);
      ui.stage.classList.add("is-pdf");
      await renderPdfPage(session);
      if (!active(session)) return;
      let lastWidth = ui.stage.clientWidth;
      session.resizeObserver = new ResizeObserver(() => {
        if (!active(session)) return;
        const width = ui.stage.clientWidth;
        if (!session.fit || width === lastWidth) return;
        lastWidth = width;
        clearTimeout(session.resizeTimer);
        session.resizeTimer = setTimeout(() => { if (active(session)) void renderPdfPage(session).catch(() => reportFailure(session)); }, 120);
      });
      session.resizeObserver.observe(ui.stage);
    } else throw new Error(failureKey);
    if (active(session)) status();
  }

  async function open(source, options = {}) {
    close();
    ensureUI();
    if (!ui?.dialog || typeof source !== "string" || !source.trim()) return { ok: false, errorKey: failureKey };
    let resolveCanceled;
    const canceled = new Promise(resolve => { resolveCanceled = resolve; });
    const session = { source, attachment: options.attachment === true, displayName: options.displayName,
      context:typeof options.conversationId === 'string'
        ? {conversationId:options.conversationId, ...(options.pickedAttachment && {attachment:true})} : {},
      opener: document.activeElement, resolveCanceled, page: 1, zoom: 1, fit: true, renderRevision: 0, failed: false, waits: new Set() };
    current = session;
    try {
      ui.title.textContent = session.displayName || text("Document preview");
      ui.stage.className = "document-preview-stage";
      setHidden(ui.fileActions, session.attachment);
      status("Loading...");
      ui.dialog.showModal();
      ui.closeButton?.focus({ preventScroll: true });
    } catch (error) {
      reportFailure(session, failureKey);
      return { ok: false, errorKey: failureKey, detail: error?.message || "" };
    }
    const completion = timed(load(session), 30000, session).then(() => active(session) ? { ok: true } : { ok: false, canceled: true }).catch(error => {
      if (current !== session) return { ok: false, canceled: true };
      const errorKey = typeof error?.errorKey === "string" ? error.errorKey : failureKey;
      reportFailure(session, errorKey);
      return { ok: false, errorKey };
    });
    return Promise.race([completion, canceled]);
  }

  function dispose() { close(); ui?.dialog.remove(); ui = null; }
  window.addEventListener("pagehide", dispose);
  window.YAAMDocumentPreview = { open, close, dispose, thumbnail, pageSrcdoc, officeDocument, spreadsheetBody };
})();
