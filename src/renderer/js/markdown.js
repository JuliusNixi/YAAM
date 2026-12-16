/* Browser projection of the canonical Python rendering service. No Markdown parser here. */
function escapeHtml(text) {
  return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
const YAAM_RENDER_LABEL_KEYS = ["Result · {tool}", "Error · {tool}", "Tool", "Activity", "Web search", "View image", "File", "Files", "Plan", "Shell", "Tool execution failed.", "File changes failed.", "Task", "Image unavailable", "Copy code", "Code", "SVG preview", "Mermaid preview", "Loading...", "Preview", "Open", "Save", "Thinking", "Reasoning and tools", "Back to reference", "Footnotes", "Cmd/Ctrl + click to open", "Use suggestion", "The transcript contains no details for this tool call.", "Waiting for tool details…", "YAAM authentication", "YAAM asked the model to repeat this call with a one-time authentication code. This first attempt was not executed."];
// The labels change only with the language: build them once per revision.
let yaamRenderLabels = null, yaamRenderLabelsRevision, yaamRenderLabelsKey = "";
function YAAMRenderLabels() {
  const revision = window.YAAM?.getI18nRevision?.();
  if (yaamRenderLabels && revision !== undefined && revision === yaamRenderLabelsRevision) return yaamRenderLabels;
  const labels = {};
  for (const key of YAAM_RENDER_LABEL_KEYS) labels[key] = typeof t === "function" ? t(key) : key;
  const signature = JSON.stringify([revision, labels]);
  if (signature !== yaamRenderLabelsKey) { yaamRenderLabels = labels; yaamRenderLabelsKey = signature; }
  yaamRenderLabelsRevision = revision;
  return yaamRenderLabels;
}
function YAAMRenderPayload(op, source, options = {}) {
  const labels = YAAMRenderLabels();
  if (op !== "output" || !window.YAAMI18nMessage || typeof t !== "function") return { op, source, options, labels };
  let chunks = options.chunks;
  if (!Array.isArray(chunks)) {
    // Legacy saved turns may carry only a framed transcript. Reuse the canonical
    // parse for rendering as well; ordinary messages never need this lookup.
    if (!/(?:YAAM|BDNF)[_:]TOOL:(?:Error|Result) · (?:mcp[_.:]+)?YAAM[_:.]/i.test(source) ||
        !/Error · |"error"|"ok"\s*:\s*false/.test(source)) return { op, source, options, labels };
    chunks = YAAMRenderRequest("transcript", source);
    if (!Array.isArray(chunks)) return { op, source, options, labels };
    options = { ...options, chunks };
    source = "";
  }
  let additions;
  for (const chunk of chunks) window.YAAMI18nMessage.toolDiagnostic(chunk, key => {
    const label = t(key);
    if (label !== key && !Object.hasOwn(labels, key)) (additions ||= Object.create(null))[key] = label;
    return label;
  });
  return { op, source, options, labels: additions ? { ...labels, ...additions } : labels };
}

/* engine.rendering is pure: the same op, source, options and labels always
 * give the same result. The renderer keeps recent results so that rebuilding
 * a transcript, returning to a chat or re-hydrating a message never crosses
 * the synchronous IPC again, and prefetch() prepares results in the
 * background (asynchronous IPC) before they are displayed. Bounded LRU: a
 * source string is the first key, so a long message is never copied into a
 * composite key. Callers receive copies of structured results. */
const YAAMRenderCache = (() => {
  const MAX_CHARS = 64 * 1024 * 1024, MAX_SOURCE_CHARS = 8 * 1024 * 1024;
  const sources = new Map(); // source -> { results: Map(subkey -> { value, size }), chars }
  const pending = new Map(); // source -> Map(subkey -> Promise)
  let chars = 0;
  const cacheable = op => ["markdown", "output", "code", "svg", "literal", "links", "transcript", "answer", "normalize_subagents", "subagent_activity"].includes(op);
  const sizeOf = value => typeof value === "string" ? value.length : (() => { try { return JSON.stringify(value)?.length || 16; } catch { return 16; } })();
  function subkey(op, options) {
    let text;
    try { text = JSON.stringify(options || {}); } catch { return null; }
    return `${op}\u0001${yaamRenderLabelsKey}\u0001${text}`;
  }
  const copy = value => value && typeof value === "object" ? structuredClone(value) : value;
  function lookup(source, key) {
    const record = sources.get(source);
    const entry = record?.results.get(key);
    if (entry) {
      sources.delete(source); sources.set(source, record);
      record.results.delete(key); record.results.set(key, entry);
    }
    return entry;
  }
  function cacheKey(op, source, options) {
    return cacheable(op) && typeof source === "string" && source.length <= MAX_SOURCE_CHARS ? subkey(op, options) : null;
  }
  function get(op, source, options) {
    if (sources.has(source)) return copy(lookup(source, cacheKey(op, source, options))?.value);
  }
  function store(source, key, value) {
    if (key === null) return;
    const size = sizeOf(value) + key.length;
    if (size + source.length > MAX_CHARS) return;
    const entry = { value: copy(value), size };
    let record = sources.get(source);
    if (!record) {
      record = { results: new Map(), chars: source.length };
      chars += source.length;
    }
    sources.delete(source);
    sources.set(source, record);
    const previous = record.results.get(key);
    const delta = size - (previous?.size || 0);
    record.results.delete(key);
    record.results.set(key, entry);
    record.chars += delta;
    chars += delta;
    while (chars > MAX_CHARS) {
      const oldest = sources.keys().next().value;
      if (oldest !== source) {
        chars -= sources.get(oldest).chars;
        sources.delete(oldest);
      } else {
        // A single source can have many output variants, e.g. framed chunks.
        const variant = record.results.keys().next().value;
        const removed = record.results.get(variant).size;
        record.results.delete(variant);
        record.chars -= removed;
        chars -= removed;
      }
    }
  }
  function set(op, source, options, value) {
    store(source, cacheKey(op, source, options), value);
  }
  function request(op, source, options, key) {
    const cached = lookup(source, key);
    if (cached) return Promise.resolve({ ok: true, value: cached.value });
    const render = () => window.YAAM?.renderContent?.(YAAMRenderPayload(op, source, options));
    if (key === null) return Promise.resolve().then(render);
    let waiting = pending.get(source);
    if (waiting?.has(key)) return waiting.get(key);
    if (!waiting) { waiting = new Map(); pending.set(source, waiting); }
    const promise = Promise.resolve().then(render)
      .then(result => {
        if (result?.ok && key === subkey(op, options)) store(source, key, result.value);
        return result;
      })
      .finally(() => { waiting.delete(key); if (!waiting.size && pending.get(source) === waiting) pending.delete(source); });
    waiting.set(key, promise);
    return promise;
  }
  function has(op, source, options) { return sources.has(source) && !!lookup(source, cacheKey(op, source, options)); }
  async function prefetch(op, source, options = {}) {
    YAAMRenderLabels();
    const key = cacheKey(op, source, options);
    if (key === null) return false;
    if (lookup(source, key)) return true;
    if (typeof window.YAAM?.renderContent !== "function") return false;
    try {
      await request(op, source, options, key);
      return key === subkey(op, options) && !!lookup(source, key);
    } catch { return false; }
  }
  async function markdownHtml(source, options) {
    YAAMRenderLabels();
    const key = cacheKey("markdown", source, options);
    let result;
    try { result = await request("markdown", source, options, key); }
    catch (error) { if (key === null) throw error; }
    // Preserve the preview's retry on a transient failure or a language change.
    if (key !== null && (!result?.ok || key !== subkey("markdown", options))) {
      result = await request("markdown", source, options, cacheKey("markdown", source, options));
    }
    return result?.ok ? result.value : null;
  }
  function clear() { sources.clear(); chars = 0; }
  return Object.freeze({ get, set, prefetch, clear, has, markdownHtml, get size() { return chars; } });
})();
window.YAAMRenderCache = YAAMRenderCache;

// While collecting, a missing result is recorded instead of requested and
// the caller receives the failure value: estimates use it without blocking,
// then repeat once prefetch() has prepared every recorded request.
let yaamRenderCollect = null;
function YAAMRenderRequest(op, source, options = {}) {
  YAAMRenderLabels();
  const cached = YAAMRenderCache.get(op, source, options);
  yaamRenderCollect?.push({ op, source, options, missing: cached === undefined });
  if (cached !== undefined) return cached;
  if (yaamRenderCollect) {
    return ["markdown", "output", "code"].includes(op) ? `<pre class="markdown-render-fallback">${escapeHtml(source)}</pre>` : null;
  }
  const result = window.YAAM?.renderContentSync?.(YAAMRenderPayload(op, source, options));
  if (result?.ok) {
    YAAMRenderCache.set(op, source, options, result.value);
    return result.value;
  }
  // Engine failures remain visible plain text; they never invoke a second parser.
  return ["markdown", "output", "code"].includes(op) ? `<pre class="markdown-render-fallback">${escapeHtml(source)}</pre>` : null;
}
const YAAMMarkdown = Object.freeze({
  render: (source, options) => YAAMRenderRequest("markdown", source, options),
  async renderAsync(source, options) {
    try {
      const html = await YAAMRenderCache.markdownHtml(source, options);
      if (typeof html === "string") return html;
    } catch { /* Keep a failed preview readable without blocking the editor. */ }
    return `<pre class="markdown-render-fallback">${escapeHtml(source)}</pre>`;
  },
  // Asynchronous preparation of a later synchronous render (never blocks).
  prefetch: (op, source, options) => YAAMRenderCache.prefetch(op, source, options),
  // Runs fn without synchronous engine requests: { value, missing, ready }.
  // ready resolves once every missing result has been prepared in background.
  collect(fn) {
    const previous = yaamRenderCollect, requests = [];
    yaamRenderCollect = requests;
    let value;
    try { value = fn(); } finally { yaamRenderCollect = previous; }
    if (previous) for (const item of requests) previous.push(item);
    const missing = requests.filter(item => item.missing);
    // A new result can evict an earlier hit. Only retry the estimate if the
    // whole working set is still available when the last request finishes.
    const ready = missing.length ? Promise.all(missing.map(item => YAAMRenderCache.prefetch(item.op, item.source, item.options)))
      .then(results => results.every(Boolean) && requests.every(item => YAAMRenderCache.has(item.op, item.source, item.options))) : Promise.resolve(true);
    return { value, missing: missing.length, ready };
  },
  highlightCode: (source, language) => YAAMRenderRequest("code", source, { language }),
  previewSvg: source => YAAMRenderRequest("svg", source),
  fallbackFile: source => YAAMRenderRequest("fallback", source),
  literalAt: (source, start) => YAAMRenderRequest("literal", source, { start }),
  linkifyText(container) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT), nodes = [];
    while (walker.nextNode()) if (!walker.currentNode.parentElement.closest("a, [data-output-link], mark, code, pre")) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const source = node.textContent, links = YAAMRenderRequest("links", source) || [];
      if (!links.length) continue;
      const parts = []; let copied = 0;
      for (const item of links) {
        parts.push(document.createTextNode(source.slice(copied, item.start)));
        const link = document.createElement(item.web ? "a" : "span");
        if (item.web) { link.href = item.target; link.rel = "noopener noreferrer"; }
        else { link.dataset.outputLink = item.target; link.setAttribute("role", "link"); link.tabIndex = 0; }
        link.title = typeof t === "function" ? t("Cmd/Ctrl + click to open") : "Cmd/Ctrl + click to open";
        link.textContent = source.slice(item.start, item.end); parts.push(link); copied = item.end;
      }
      parts.push(document.createTextNode(source.slice(copied))); node.replaceWith(...parts);
    }
  },
});
function renderMarkdown(source, options) { return YAAMMarkdown.render(source, options); }
window.YAAMMarkdown = YAAMMarkdown;

if (typeof document !== "undefined") document.addEventListener("error", (event) => {
  // Unsupported SVG features or a decode failure leave the original code
  // available without a broken-image placeholder in the conversation.
  if (event.target.matches?.("img.markdown-svg-image")) event.target.closest(".markdown-svg-preview")?.setAttribute("hidden", "");
}, true);

if (typeof document !== "undefined") document.addEventListener("click", async (event) => {
  const button = event.target.closest?.("button.markdown-code-copy");
  const code = button?.closest(".markdown-code-block")?.querySelector("pre code");
  if (!code || button.disabled) return;
  event.preventDefault();
  const text = (key) => typeof t === "function" ? t(key) : key;
  const source = code.textContent;
  const controller = button.closest(".chat-thread, #chat-thread")
    ? (typeof window.YAAMChat?.forElement === "function" ? window.YAAMChat.forElement(button) : window.YAAMChat) : null;
  button.disabled = true;
  try {
    const result = await window.YAAM?.copyOutputCode?.(source);
    if (!result?.ok) throw new Error("Copy failed");
    button.dataset.copied = "true";
    button.title = text("Copied!");
    button.querySelector('[aria-live]').textContent = text("Copied!");
    setTimeout(() => {
      // A retained chat pane can be parked when the feedback expires.
      delete button.dataset.copied;
      button.title = text("Copy code");
      button.querySelector('[aria-live]').textContent = "";
    }, 1600);
  } catch {
    if (controller?.showError) controller.showError("Could not copy the code.");
    else await window.YAAM?.showError?.(text("Copy code"), text("Could not copy the code."));
  } finally { button.disabled = false; }
});

// Open only a clicked output link through the validated native bridge. The
// application's window navigation guards remain in place.
async function followOutputLink(event) {
  const link = event.target.closest?.("a, [data-output-link]");
  if (!link?.closest(".markdown-body, .chat-bubble") || !link.closest(".chat-thread, #chat-thread, #execution-output, #kb-editor-preview, .code-markdown-preview, .document-preview-stage")
      || link.hasAttribute("data-markdown-footnote") || (event.button != null && event.button !== 0)) return;
  const local = link.getAttribute("data-output-link");
  if (event.type === "keydown" && (event.key !== "Enter" || event.repeat || !local)) return;
  event.preventDefault();
  if (local && event.type !== "keydown" && !event.metaKey && !event.ctrlKey) return;
  const text = (key) => typeof t === "function" ? t(key) : key;
  const controller = link.closest(".chat-thread, #chat-thread")
    ? (typeof window.YAAMChat?.forElement === "function" ? window.YAAMChat.forElement(link) : window.YAAMChat) : null;
  try {
    const result = await window.YAAM?.openOutputLink?.(local || link.getAttribute("href"));
    if (!result?.ok) throw new Error("Could not open link");
  } catch {
    if (controller?.showError) controller.showError("Could not open the link.");
    else await window.YAAM?.showError?.(text("Open"), text("Could not open the link."));
  }
}
if (typeof document !== "undefined") {
  document.addEventListener("click", followOutputLink, true);
  document.addEventListener("keydown", followOutputLink, true);
}

// Internal footnote navigation stays inside the rendered view. In particular,
// workflow dialogs suppress ordinary links and should never navigate the app.
if (typeof document !== "undefined") document.addEventListener("click", (event) => {
  const link = event.target.closest?.("a[data-markdown-footnote]");
  const href = link?.getAttribute("href") || "";
  if (!/^#YAAM-footnote-\d+-(?:note-\d+|ref-\d+-\d+)$/.test(href)) return;
  const target = document.getElementById(href.slice(1));
  if (!target) return;
  event.preventDefault();
  target.scrollIntoView({ block: "nearest" });
  target.focus({ preventScroll: true });
}, true);
