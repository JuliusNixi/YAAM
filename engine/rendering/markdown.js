/* Shared, HTML-safe Markdown renderer. SVG previews use isolated images;
 * supported notebook HTML is reconstructed with validated attributes. */
function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeHref(href) {
  const url = decodeMarkdownEntities(String(href || "")).trim();
  return /^(https?:\/\/|mailto:)/i.test(url) && !/[\u0000-\u0020\u007f]/.test(url) ? url : "";
}

function fileReferenceTarget(href, { decodeEntities = true } = {}) {
  const raw = String(href || "");
  const target = decodeEntities ? decodeMarkdownEntities(raw) : raw;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(target)) return "";
  // Keep the visible file reference distinct from validated document actions
  // and from previews explicitly requested by visualization markers.
  return /^(?:file:\/|sandbox:\/|\/|\.{1,2}\/|~\/|[a-z]:[\\/])/i.test(target) ? target : "";
}

function localImageFilePath(value) {
  const text = decodeMarkdownEntities(String(value || "")).trim();
  if (!text || text.length > 32768 || /[\u0000-\u001f\u007f]/.test(text)) return "";
  if (/^file:\/\//i.test(text) || /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(text)) return text;
  return "";
}

function localDiskPath(value) {
  const text = localImageFilePath(value);
  if (!text) return "";
  let target = text;
  if (/^file:/i.test(text)) {
    if (!/^file:\/\/\/(?!\/)/i.test(text) || /[?#]/.test(text)) return "";
    try { target = decodeURIComponent(text.slice(7)); } catch { return ""; }
    if (/^\/[A-Za-z]:[\\/]/.test(target)) target = target.slice(1);
  }
  return target;
}

const RASTER_IMAGE = /\.(?:png|jpe?g|jpe|jfif|gif|webp|avif|bmp|tiff?|heic|heif)$/i;

function diskImagePath(value) {
  const target = localDiskPath(value);
  if (!target) return "";
  const bare = target.split(/[?#]/)[0];
  return RASTER_IMAGE.test(bare) ? target : "";
}

const MAX_INLINE_DATA_URI = 120000;

function safeImageSrc(src) {
  const url = decodeMarkdownEntities(String(src || "")).trim();
  const compact = url.replace(/\s/g, "");
  if (/^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,[a-z0-9+/]+=*$/i.test(compact)) {
    return compact.length <= MAX_INLINE_DATA_URI ? compact : "";
  }
  if (/^https:\/\//i.test(url) || /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(url)) {
    return /[\u0000-\u0020\u007f]/.test(url) ? "" : url;
  }
  return "";
}

function decodeMarkdownEntities(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, value) => {
    if (value[0] !== "#") return named[value.toLowerCase()];
    const point = value[1].toLowerCase() === "x" ? parseInt(value.slice(2), 16) : parseInt(value.slice(1), 10);
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : "\ufffd";
  });
}

function renderMath(tex, display, mathOptions, optionalPreview = false) {
  const source = String(tex || "").trim();
  if (!source) return "";
  const wrap = (html) => `<${display ? "div" : "span"} class="markdown-math" data-latex="${escapeHtml(source)}">${html}</${display ? "div" : "span"}>`;
  const fallback = () => optionalPreview ? "" : wrap(`<${display ? "div" : "span"} class="katex-fallback">${escapeHtml(source)}</${display ? "div" : "span"}>`);
  if (typeof katex === "undefined") return fallback();
  try {
    return wrap(katex.renderToString(source, {
      displayMode: Boolean(display), throwOnError: optionalPreview, strict: "ignore", output: "html",
      trust: false, maxExpand: 1000, maxSize: 50,
      macros: mathOptions?.macros, globalGroup: mathOptions?.globalGroup === true,
    }));
  } catch {
    return fallback();
  }
}

const YAAMMarkdown = (() => {
  const TOKEN = /\u0000P(\d+)\u0000/g;
  const TOKEN_LINE = /^\u0000P(\d+)\u0000$/;
  let renderSequence = 0;
  const codeCache = new Map();
  const svgCache = new Map();

  const localized = (key) => typeof t === "function" ? t(key) : key;

  function linkAttributes(target, title = localized("Cmd/Ctrl + click to open")) {
    return `data-output-link="${escapeHtml(target)}" role="link" tabindex="0" title="${escapeHtml(title)}"`;
  }

  function renderSourceCitation(link) {
    const target = decodeMarkdownEntities(link.url);
    const label = escapeHtml(decodeMarkdownEntities(link.label));
    if (!label || /[\u0000-\u001f\u007f-\u009f]/.test(target)) return label;
    const kind = link.title.slice("yaam-source:".length);
    const badge = 'class="markdown-source-citation"';
    const title = escapeHtml(target);
    if (kind === "web" && /^https?:\/\/[^/\\\s]+/i.test(target) && safeHref(link.url)) {
      return `<a ${badge} href="${title}" title="${title}" rel="noopener noreferrer">${label}</a>`;
    }
    if ((kind === "file" || kind === "kb") && (/^(?:\/(?!\/)|[a-z]:[\\/])/i.test(target)
        || (kind === "kb" && target.startsWith("kb/") && !target.split(/[\\/]/).includes("..")))) {
      const hint = target + "\n" + localized("Cmd/Ctrl + click to open");
      return `<span ${badge} ${linkAttributes(target, hint)}>${label}</span>`;
    }
    if (kind === "mcp" && /^mcp:[\w.-]+\/[\w.-]+$/.test(target)) {
      return `<span ${badge} title="${escapeHtml(target.slice(4))}">${label}</span>`;
    }
    return label;
  }

  function autolinkAt(text, start) {
    if (!/[hfs]/i.test(text[start] || "")) return null;
    if (start && /[\w@/]/.test(text[start - 1])) return null;
    let target = text.slice(start).match(/^(?:https?:\/\/|file:\/\/\/|sandbox:\/)[^\s<>"`]+/i)?.[0];
    if (!target) return null;
    target = target.replace(/[.,;:!?]+$/, "");
    for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
      while (target.endsWith(close) && target.split(close).length > target.split(open).length) target = target.slice(0, -1);
    }
    const web = safeHref(target);
    if (!web && !fileReferenceTarget(target)) return null;
    return { target: decodeMarkdownEntities(target), web: Boolean(web), end: start + target.length };
  }

  function textLinks(source) {
    const links = [];
    for (let i = 0; i < source.length;) {
      const markdown = source[i] === "[" ? readLink(source, i, false) : null;
      const web = markdown ? safeHref(markdown.url) : "";
      const file = markdown && !web && !/^[#?]/.test(markdown.url)
        ? fileReferenceTarget(markdown.url) || outputFileTarget(decodeMarkdownEntities(markdown.url))?.path : "";
      const found = web || file ? { target: web || file, web: Boolean(web), end: markdown.end } : autolinkAt(source, i);
      if (!found) { i += 1; continue; }
      links.push({ ...found, start: i }); i = found.end;
    }
    return links;
  }

  function renderSvgPreview(source) {
    // Keep SVG in the browser's image context: never insert its document into
    // the app DOM, where scripts, event handlers and links could become active.
    // Preview bytes are transient HTML, not part of the saved answer or prompt.
    if (source.length > 512000 || typeof YAAMPreviewSvg !== "function") return "";
    if (!svgCache.has(source)) {
      svgCache.set(source, JSON.parse(YAAMPreviewSvg(source)));
      if (svgCache.size > 8) svgCache.delete(svgCache.keys().next().value);
    }
    const preview = svgCache.get(source);
    if (!preview) return "";
    const label = escapeHtml(localized("SVG preview"));
    return `<figure class="markdown-svg-preview"><figcaption>${label}</figcaption><div class="markdown-svg-stage"><img class="markdown-svg-image" src="${escapeHtml(preview.src)}" alt="${escapeHtml(preview.title || localized("SVG preview"))}" loading="lazy" decoding="async" draggable="false" /></div></figure>`;
  }

  function previewSvg(source) {
    renderSvgPreview(source);
    return svgCache.get(source) || null;
  }

  function renderCode(source, language = "", complete = false, thumbnail = false) {
    const lang = /^[a-z0-9_+#.-]{1,80}$/i.test(language) ? language.toLowerCase() : "";
    const highlightLanguage = lang === "svg" ? "xml" : lang;
    const grammar = typeof hljs !== "undefined" && highlightLanguage ? hljs.getLanguage(highlightLanguage) : null;
    let content = escapeHtml(source);
    // Bound expensive highlighting while streaming large files. Plain code
    // always remains readable and copyable, including unknown languages.
    if (grammar && source.length <= 128000) {
      const key = `${lang}\u0000${source}`;
      if (codeCache.has(key)) content = codeCache.get(key);
      else {
        try { content = hljs.highlight(source, { language: highlightLanguage, ignoreIllegals: true }).value; } catch {}
        codeCache.set(key, content);
        if (codeCache.size > 20) codeCache.delete(codeCache.keys().next().value);
      }
    }
    if (thumbnail) return `<pre class="chat-attachment-code"><code>${content}</code></pre>`;
    const title = escapeHtml(localized("Copy code"));
    const label = escapeHtml(lang === "svg" ? "SVG" : grammar?.name || lang || localized("Code"));
    const attribute = lang ? ` class="language-${escapeHtml(lang)}"` : "";
    return `<div class="markdown-code-block" data-code-language="${escapeHtml(lang)}" data-code-complete="${complete === true}"><div class="markdown-code-toolbar"><span class="markdown-code-language">${label}</span><button type="button" class="markdown-code-copy" title="${title}" aria-label="${title}"><span class="menu-icon-copy" aria-hidden="true"></span><span class="sr-only" aria-live="polite"></span></button></div><pre><code${attribute}>${content}</code></pre></div>`;
  }

  function highlightCode(source, language = "", thumbnail = false) {
    return renderCode(source, language, true, thumbnail);
  }

  function collectFootnotes(text, parts) {
    const definitions = new Map();
    const lines = text.split("\n");
    const main = [];
    for (let i = 0; i < lines.length;) {
      const definition = lines[i].match(/^ {0,3}\[\^([^\]\n]+)\]:[ \t]*(.*)$/);
      if (!definition) { main.push(lines[i++]); continue; }
      const body = [definition[2]];
      i += 1;
      while (i < lines.length) {
        if (/^(?: {4}|\t)/.test(lines[i])) {
          body.push(lines[i++].replace(/^(?: {4}|\t)/, ""));
        } else if (!lines[i].trim()) {
          let next = i + 1;
          while (next < lines.length && !lines[next].trim()) next += 1;
          if (!/^(?: {4}|\t)/.test(lines[next] || "")) break;
          body.push(...lines.slice(i, next));
          i = next;
        } else break;
      }
      const key = definition[1].trim().toLowerCase();
      if (key && !definitions.has(key)) definitions.set(key, { body: body.join("\n"), references: [] });
      main.push("");
    }
    // Keep this render's notes with its protected literals. Recursive list and
    // details rendering shares the scope; another message receives fresh IDs.
    parts.footnotes = { definitions, order: [], prefix: `YAAM-footnote-${++renderSequence}` };
    return main.join("\n");
  }

  function footnoteReferences(text, parts) {
    const scope = parts.footnotes;
    if (!scope?.definitions.size) return text;
    return text.replace(/\[\^([^\]\n]+)\]/g, (raw, label) => {
      const note = scope.definitions.get(label.trim().toLowerCase());
      if (!note) return raw;
      if (!note.number) { scope.order.push(note); note.number = scope.order.length; }
      const id = `${scope.prefix}-ref-${note.number}-${note.references.length + 1}`;
      note.references.push(id);
      const value = `<sup class="markdown-footnote-ref" id="${id}" tabindex="-1"><a href="#${scope.prefix}-note-${note.number}" data-markdown-footnote role="doc-noteref">${note.number}</a></sup>`;
      return `\u0000P${parts.push({ kind: "html", value, raw }) - 1}\u0000`;
    });
  }

  function renderFootnotes(parts) {
    const scope = parts.footnotes;
    if (!scope?.order.length) return "";
    // A note may refer to another note. Render each definition once, then build
    // backlinks after every reference has been seen (including repeated ones).
    for (let i = 0; i < scope.order.length; i += 1) {
      const note = scope.order[i];
      note.html = renderBlocks(note.body, parts);
    }
    const notes = scope.order.map((note) => {
      const back = note.references.map((id) => `<a class="markdown-footnote-backref" href="#${id}" data-markdown-footnote aria-label="${escapeHtml(localized("Back to reference"))}">↩︎</a>`).join(" ");
      const body = /<\/p>$/.test(note.html) ? note.html.replace(/<\/p>$/, () => ` ${back}</p>`) : `${note.html} ${back}`;
      return `<li id="${scope.prefix}-note-${note.number}" tabindex="-1">${body}</li>`;
    }).join("");
    return `<section class="markdown-footnotes" role="doc-endnotes" aria-label="${escapeHtml(localized("Footnotes"))}"><ol>${notes}</ol></section>`;
  }

  function detailsAt(lines, start) {
    const opening = lines[start].match(/^ {0,3}<details([ \t]+open)?[ \t]*>/i);
    if (!opening) return null;
    const source = [lines[start].slice(opening[0].length), ...lines.slice(start + 1)].join("\n");
    const tags = /<details(?:[ \t]+open)?[ \t]*>|<\/details[ \t]*>/gi;
    let depth = 1;
    let match;
    while ((match = tags.exec(source))) {
      depth += /^<\//.test(match[0]) ? -1 : 1;
      if (!depth) break;
    }
    const end = match ? match.index + match[0].length : source.length;
    const endLine = start + (source.slice(0, end).match(/\n/g) || []).length;
    const newline = source.indexOf("\n", end);
    return {
      body: source.slice(0, match ? match.index : source.length), open: Boolean(opening[1]),
      endLine, tail: match ? source.slice(end, newline === -1 ? source.length : newline) : "",
    };
  }

  function unescapedIndex(text, needle, start) {
    for (let i = start; i < text.length; i += 1) {
      if (text[i] === "\\") {
        if (needle[0] === "\\" && text.startsWith(needle, i)) return i;
        i += 1;
      } else if (text.startsWith(needle, i)) return i;
    }
    return -1;
  }

  function inlineParagraphEnd(text, start) {
    // Inline code may contain soft line breaks, but never cross a blank line
    // into another paragraph (CommonMark block structure precedes inlines).
    const blank = /\r?\n[ \t]*\r?\n/g;
    blank.lastIndex = start;
    return blank.exec(text)?.index ?? text.length;
  }

  // Also used by the transcript parser: protocol-looking text in code/math is literal.
  // A streaming fence without its closing line remains a code block through EOF.
  function literalAt(text, start, notebookMath = false) {
    const ch = text[start];
    if (ch === "`" || ch === "~") {
      let run = 1;
      while (text[start + run] === ch) run += 1;
      const lineStart = text.lastIndexOf("\n", start - 1) + 1;
      const prefix = text.slice(lineStart, start);
      if (run >= 3 && /^[ \t]*(?:>[ \t]*)*$/.test(prefix)) {
        const nl = text.indexOf("\n", start + run);
        const info = text.slice(start + run, nl === -1 ? text.length : nl).trim();
        if (ch !== "`" || !info.includes("`")) {
          const bodyStart = nl === -1 ? text.length : nl + 1;
          const quoteDepth = (prefix.match(/>/g) || []).length;
          const quotePrefix = quoteDepth ? `(?:[ \\t]*>[ \\t]?){${quoteDepth}}` : "";
          const close = new RegExp(`^${quotePrefix}[ \\t]*${ch}{${run},}[ \\t]*\\r?$`, "gm");
          close.lastIndex = bodyStart;
          const match = close.exec(text);
          const indentation = prefix.match(/[ \t]*$/)[0].length;
          let end = match ? match.index : text.length;
          if (text[end - 1] === "\n") {
            end--;
            if (text[end - 1] === "\r") end--;
          }
          let value = text.slice(bodyStart, end);
          if (quoteDepth || indentation) {
            const linePrefix = new RegExp(quoteDepth ? `^${quotePrefix}` : `^ {0,${indentation}}`);
            value = value.split("\n").map(line => line.replace(linePrefix, "")).join("\n");
          }
          return {
            kind: "fence", block: true, lang: info.split(/\s/)[0].toLowerCase(), closed: Boolean(match),
            value,
            end: match ? match.index + match[0].length : text.length,
          };
        }
      }
      if (ch === "`") {
        const paragraphEnd = inlineParagraphEnd(text, start);
        let next = start + run;
        while ((next = text.indexOf("`", next)) !== -1 && next < paragraphEnd) {
          let count = 1;
          while (text[next + count] === "`") count += 1;
          if (count === run) {
            let value = text.slice(start + run, next).replace(/\r?\n/g, " ");
            if (/^ .* $/.test(value) && /\S/.test(value)) value = value.slice(1, -1);
            return { kind: "code", value, end: next + run };
          }
          next += count;
        }
      }
    }
    for (const [open, close, block] of [["$$", "$$", true], ["\\[", "\\]", true], ["\\(", "\\)", false]]) {
      if (!text.startsWith(open, start)) continue;
      const end = unescapedIndex(text, close, start + open.length);
      // Notebook prose can escape square brackets around a title containing
      // $inline math$. Such an inline label is Markdown, not nested TeX.
      if (notebookMath && open === "\\[" && end !== -1) {
        const value = text.slice(start + open.length, end);
        const prefix = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
        if (prefix.trim() && !value.includes("\n") && unescapedIndex(value, "$", 0) !== -1) return null;
      }
      if (end !== -1) return { kind: "math", block, value: text.slice(start + open.length, end), end: end + close.length };
    }
    if (ch === "$" && text[start + 1] !== "$" && /[^\s$]/.test(text[start + 1] || "")) {
      const end = unescapedIndex(text, "$", start + 1);
      const value = text.slice(start + 1, end);
      // Keep ordinary prices ($5 and $10) as text.
      if (end > start + 1 && !/[\s]$/.test(value) && !value.includes("\n") && !/\d/.test(text[end + 1] || "")) {
        return { kind: "math", block: false, value, end: end + 1 };
      }
    }
    return null;
  }

  function readLink(text, start, image) {
    const labelStart = start + (image ? 2 : 1);
    let depth = 1;
    let labelEnd = labelStart;
    for (; labelEnd < text.length; labelEnd += 1) {
      if (text[labelEnd] === "\\") { labelEnd += 1; continue; }
      if (text[labelEnd] === "[") depth += 1;
      if (text[labelEnd] === "]") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (labelEnd === text.length || text[labelEnd + 1] !== "(") return null;
    let i = labelEnd + 2;
    while (/\s/.test(text[i] || "") && i < text.length) i += 1;
    if (text.startsWith("data:image/", i)) {
      const comma = text.indexOf(",", i);
      if (comma === -1) return null;
      let j = comma + 1;
      const n = text.length;
      while (j < n) {
        const code = text.charCodeAt(j);
        const base64 = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
          || code === 43 || code === 47 || code === 61 || code === 32 || code === 9 || code === 10 || code === 13;
        if (!base64) break;
        j += 1;
      }
      const url = text.slice(i, j).replace(/\s/g, "");
      while (/\s/.test(text[j] || "") && j < text.length) j += 1;
      let title = "";
      if (text[j] === '"' || text[j] === "'") {
        const quote = text[j++];
        const end = unescapedIndex(text, quote, j);
        if (end === -1) return null;
        title = text.slice(j, end);
        j = end + 1;
        while (/\s/.test(text[j] || "") && j < text.length) j += 1;
      }
      if (text[j] !== ")") return null;
      return { label: text.slice(labelStart, labelEnd), url, title, end: j + 1 };
    }
    let url = "";
    if (text[i] === "<") {
      const end = text.indexOf(">", i + 1);
      if (end === -1) return null;
      url = text.slice(i + 1, end);
      i = end + 1;
    } else {
      depth = 0;
      for (; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === "\\" && i + 1 < text.length && /[()\\]/.test(text[i + 1])) { url += text[++i]; continue; }
        if (ch === "(") depth += 1;
        if (ch === ")") { if (depth === 0) break; depth -= 1; }
        if (/\s/.test(ch)) break;
        url += ch;
      }
    }
    while (/\s/.test(text[i] || "") && i < text.length) i += 1;
    let title = "";
    if (text[i] === '"' || text[i] === "'") {
      const quote = text[i++];
      const end = unescapedIndex(text, quote, i);
      if (end === -1) return null;
      title = text.slice(i, end);
      i = end + 1;
      while (/\s/.test(text[i] || "") && i < text.length) i += 1;
    }
    if (text[i] !== ")") return null;
    return { label: text.slice(labelStart, labelEnd), url, title, end: i + 1 };
  }

  function renderFileReference(target, label = "") {
    const sameLabel = decodeMarkdownEntities(label.replace(/<[^>]*>/g, "")) === target;
    return `<span class="markdown-file-reference" ${linkAttributes(target)}>${label && !sameLabel ? label + " " : ""}<code>${escapeHtml(target)}</code></span>`;
  }

  function renderPreviewPath(target, inline = false) {
    const tag = inline ? "span" : "div";
    // The same reference control also avoids nesting anchors for linked images.
    return `<${tag} class="markdown-preview-path">${renderFileReference(target)}</${tag}>`;
  }

  function renderImagePreview(image, source) {
    // A span keeps images valid inside paragraphs, lists and linked labels.
    // Embedded image bytes without provenance have no file path to display.
    return source ? `<span class="markdown-image-preview">${image}${renderPreviewPath(source, true)}</span>` : image;
  }

  const OPEN_OUTPUT_EXTENSIONS = new Set("xls xlsx doc docx ppt pptx pdf csv tsv txt md markdown tex rtf png jpg jpeg gif webp avif bmp tif tiff heic ttf otf ods odt odp mp3 wav aac ogg m4a flac mp4 mov avi mkv webm zip rar 7z tar gz tgz".split(" "));
  const PREVIEW_OUTPUT_EXTENSIONS = new Set(
    (typeof globalThis !== "undefined" && globalThis.YAAMChatAttachmentKinds?.previewExtensions?.())
    || "png jpg jpeg jpe jfif gif webp bmp tif tiff avif heic heif ttf otf pdf svg doc docx rtf odt xls xlsx ppt pptx mp3 wav aac ogg m4a flac mp4 mov avi mkv webm html htm mmd mermaid tex txt md markdown json csv xml yaml yml py c h cpp cc cxx hpp java js mjs cjs css ts tsx jsx sh log toml tsv".split(" ")
  );

  function outputFileTarget(value) {
    if (!value || value.length > 32768 || value !== value.trim() || /[\u0000-\u001f\u007f-\u009f]/.test(value)) return null;
    let pathname = value;
    if (/^file:/i.test(value)) {
      if (!/^file:\/\/\/(?!\/)/i.test(value) || /[?#]/.test(value)) return null;
      try { pathname = decodeURIComponent(value.slice(7)); } catch { return null; }
      if (/[\u0000-\u001f\u007f-\u009f]/.test(pathname)) return null;
    } else if (/^(?:\/\/|\\\\)/.test(value) || (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value))) return null;
    const name = pathname.split(/[\\/]/).pop();
    if (!name || name === "." || name === "..") return null;
    const extension = name.match(/\.([a-z0-9]{1,16})$/i)?.[1].toLowerCase() || "";
    return { path: value, name, extension };
  }

  function renderFallbackFileCard(target, { labelHtml = "", visiblePath = target.path } = {}) {
    const labelText = decodeMarkdownEntities(labelHtml.replace(/<[^>]*>/g, ""));
    const label = labelHtml && ![target.name, target.path, visiblePath].includes(labelText)
      ? `<span class="markdown-output-file-label">${labelHtml}</span>` : "";
    const button = (action, icon, title) => `<button type="button" data-output-file-action="${action}"><span class="menu-icon-${icon}" aria-hidden="true"></span>${escapeHtml(localized(title))}</button>`;
    const preview = PREVIEW_OUTPUT_EXTENSIONS.has(target.extension) ? button("preview", "preview", "Preview") : "";
    const open = OPEN_OUTPUT_EXTENSIONS.has(target.extension) ? button("open", "open", "Open") : "";
    return `<div class="markdown-output-file" data-output-path="${escapeHtml(target.path)}"><span class="markdown-output-file-badge" aria-hidden="true">${escapeHtml(target.extension.toUpperCase() || "FILE")}</span><div class="markdown-output-file-info" ${linkAttributes(target.path)}>${label}<span class="markdown-output-file-name">${escapeHtml(target.name)}</span><span class="markdown-output-file-path">${escapeHtml(visiblePath)}</span></div><div class="markdown-output-file-actions">${preview}${open}${button("save", "write", "Save")}</div><p class="markdown-output-action-status" role="status" hidden></p></div>`;
  }

  function renderOutputFileCard(target, { labelHtml = "", visiblePath = target.path } = {}) {
    return `<figure class="markdown-artifact-preview" data-preview-path="${escapeHtml(target.path)}"><figcaption>${labelHtml || escapeHtml(target.name)}</figcaption><div class="markdown-artifact-stage"><p class="markdown-preview-status" role="status">${escapeHtml(localized("Loading..."))}</p></div>${renderPreviewPath(visiblePath)}</figure>`;
  }
  function fallbackFile(source) {
    const target = outputFileTarget(source);
    return target ? renderFallbackFileCard(target) : "";
  }

  function readOutputAttributes(source) {
    const attributes = new Map();
    const escapes = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
    let i = 0;
    while (i < source.length) {
      const beforeSpace = i;
      while (/\s/.test(source[i] || "") && i < source.length) i += 1;
      if (i === source.length) break;
      if (attributes.size && i === beforeSpace) return null;
      const name = source.slice(i).match(/^[a-z][a-z0-9_-]*/i)?.[0];
      if (!name || attributes.has(name)) return null;
      i += name.length;
      while (/\s/.test(source[i] || "") && i < source.length) i += 1;
      if (source[i++] !== "=") return null;
      while (/\s/.test(source[i] || "") && i < source.length) i += 1;
      const quote = source[i++];
      if (quote !== '"' && quote !== "'") return null;
      let value = "";
      let closed = false;
      for (; i < source.length;) {
        const ch = source[i++];
        if (ch === quote) { closed = true; break; }
        if (ch !== "\\") { value += ch; continue; }
        const escaped = source[i++];
        if (escaped === quote || escaped === "\\" || escaped === "/") value += escaped;
        else if (Object.hasOwn(escapes, escaped)) value += escapes[escaped];
        else if (escaped === "u" && /^[\da-f]{4}$/i.test(source.slice(i, i + 4))) { value += String.fromCharCode(parseInt(source.slice(i, i + 4), 16)); i += 4; }
        else return null;
      }
      if (!closed) return null;
      attributes.set(name, value);
    }
    return attributes;
  }

  function outputDirectiveAt(text, start) {
    if (text[start] !== ":" && text[start] !== "\\") return null;
    const escaped = text[start] === "\\" && text[start + 1] === ":";
    const at = start + (escaped ? 1 : 0);
    const names = [":codex-file-citation", ":codex-followup"];
    const name = names.find((candidate) => text.startsWith(candidate, at));
    if (!name) return null;
    let i = at + name.length;
    const file = name === names[0];
    const literal = (end) => ({ kind: "literal", value: text.slice(at, end), raw: text.slice(start, end), end });
    if (i === text.length) return literal(i);
    if (text[i] !== (file ? "{" : "[")) return null;
    let label = "";
    if (!file) {
      let depth = 1;
      i += 1;
      for (; i < text.length && depth;) {
        const ch = text[i++];
        if (ch === "\\" && /[\\[\]]/.test(text[i] || "")) { label += text[i++]; continue; }
        if (ch === "[") depth += 1;
        if (ch === "]") depth -= 1;
        if (depth) label += ch;
      }
      if (depth || text[i] !== "{") return literal(i);
    }
    const bodyStart = ++i;
    let quote = "";
    for (; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "}") break;
    }
    const end = Math.min(i + 1, text.length);
    if (i >= text.length || escaped || end - at > 32768) return literal(end);
    const attributes = readOutputAttributes(text.slice(bodyStart, i));
    if (!attributes) return literal(end);
    let value;
    if (file) {
      if (attributes.size !== 2 || attributes.get("purpose") !== "output" || !attributes.has("path")) return literal(end);
      const target = outputFileTarget(attributes.get("path"));
      if (!target) return literal(end);
      value = renderOutputFileCard(target);
    } else {
      const prompt = attributes.get("prompt");
      if (attributes.size !== 1 || !prompt?.trim() || prompt.length > 8192 || !label.trim() || label.length > 2000) return literal(end);
      value = `<span class="markdown-followup-wrap"><button type="button" class="markdown-followup" data-followup-prompt="${escapeHtml(prompt)}" title="${escapeHtml(localized("Use suggestion"))}"><span class="menu-icon-rename" aria-hidden="true"></span>${escapeHtml(label)}</button><span class="markdown-output-action-status" role="status" hidden></span></span>`;
    }
    return { kind: "html", block: file, value, raw: text.slice(start, end), end };
  }

  function renderPendingDiskImage(label, disk, title) {
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
    return renderImagePreview(`<img alt="${escapeHtml(label || "image")}"${titleAttr} data-YAAM-file="${escapeHtml(disk)}" class="markdown-image markdown-image-pending" loading="lazy">`, disk);
  }

  function generatedPathRefAt(text, start) {
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    if (start !== lineStart) return null;
    const match = /^([^\n:`]{1,80}): (`+)((?:\/|[A-Za-z]:\\|file:\/\/)[^`\n]+)\2(?=[ \t]*(?:\n|$))/.exec(text.slice(start));
    if (!match) return null;
    const disk = localDiskPath(match[3]);
    if (!disk) return null;
    const raw = match[0];
    const end = start + raw.length;
    const image = diskImagePath(match[3]);
    if (image) return { kind: "html", block: true, value: renderPendingDiskImage(match[1].trim() || "image", image, image), raw, end };
    const target = outputFileTarget(disk.split(/[?#]/)[0]);
    if (!target?.extension || !PREVIEW_OUTPUT_EXTENSIONS.has(target.extension)) return null;
    return { kind: "html", block: true, value: renderOutputFileCard(target), raw, end };
  }

  function visualizationAt(text, start) {
    const opening = "\ue200visualize\ue202";
    if (!text.startsWith(opening, start)) return null;
    const close = text.indexOf("\ue201", start + opening.length);
    const end = close === -1 ? text.length : close + 1;
    const raw = text.slice(start, end);
    const literal = { kind: "literal", value: raw, raw, end };
    // Keep partial/malformed payloads literal while streaming, and respect an
    // explicitly escaped marker. File loading happens later through the shared
    // preview module, never while parsing the transcript or building a prompt.
    let slashes = 0;
    for (let i = start - 1; i >= 0 && text[i] === "\\"; i -= 1) slashes += 1;
    if (close === -1 || slashes % 2) return literal;
    try {
      const payload = JSON.parse(text.slice(start + opening.length, close));
      if (!payload || Array.isArray(payload) || typeof payload.path !== "string") return literal;
      const target = fileReferenceTarget(payload.path, { decodeEntities: false });
      if (!target) return literal;
      if (/\.html?$/i.test(target)) {
        return { kind: "html", block: true, value: renderOutputFileCard({ path: target }, { labelHtml: escapeHtml(localized("Preview")) }), raw, end };
      }
      return { kind: "html", value: renderFileReference(target), raw, end };
    } catch { return literal; }
  }

  function htmlAttributes(source) {
    const attrs = new Map();
    const pattern = /\s+([^\s=<>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>"'=]+)))?/g;
    for (const match of source.matchAll(pattern)) {
      const key = match[1].toLowerCase();
      if (!attrs.has(key)) attrs.set(key, match[2] ?? match[3] ?? match[4] ?? "");
    }
    return attrs;
  }

  function notebookFontAt(text, start, notebookMath) {
    const opening = text.slice(start).match(/^<font\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/i);
    if (!opening) return null;
    const bodyStart = start + opening[0].length;
    const paragraphEnd = inlineParagraphEnd(text, start);
    let depth = 1;
    for (let i = bodyStart; i < paragraphEnd;) {
      // A literal </font> in code, math or an escaped example is not a close.
      const literal = literalAt(text, i, notebookMath);
      if (literal) { i = literal.end; continue; }
      if (text[i] === "\\") { i += 2; continue; }
      const tag = text[i] === "<" && text.slice(i).match(/^<(\/?)font\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/i);
      if (!tag) { i += 1; continue; }
      if (tag[1] && tag[2].trim()) { i += tag[0].length; continue; }
      depth += tag[1] ? -1 : 1;
      if (depth > 16) return null;
      if (!depth) {
        const value = decodeMarkdownEntities(htmlAttributes(opening[1]).get("color") || "").trim();
        // Legacy font colors are names or hex values. Never copy arbitrary CSS,
        // event handlers, URLs or other source attributes into the app DOM.
        const color = /^(?:[a-z]{1,32}|#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8}))$/i.test(value) ? value : "";
        return { color, value: text.slice(bodyStart, i), end: i + tag[0].length };
      }
      i += tag[0].length;
    }
    return null;
  }

  function protect(text, parts, level) {
    const token = (part, separate = true) => {
      if (parts.previews === false && part.kind === "fence") part.previews = false;
      const index = parts.push(part) - 1;
      const key = `\u0000P${index}\u0000`;
      return part.block && separate ? `\n\n${key}\n\n` : key;
    };
    let out = "";
    for (let i = 0; i < text.length;) {
      const literal = literalAt(text, i, parts.notebookMath);
      if (literal) {
        literal.raw = text.slice(i, literal.end);
        const prefix = text.slice(text.lastIndexOf("\n", i - 1) + 1, i);
        const lineEnd = text.indexOf("\n", literal.end);
        const suffix = text.slice(literal.end, lineEnd === -1 ? text.length : lineEnd);
        out += token(literal, !/^[ \t>]*$/.test(prefix) || Boolean(suffix.trim())); i = literal.end; continue;
      }
      const visualization = visualizationAt(text, i);
      if (visualization && parts.previews !== false) {
        const prefix = text.slice(text.lastIndexOf("\n", i - 1) + 1, i);
        out += token(visualization, !/^[ \t>]*$/.test(prefix)); i = visualization.end; continue;
      }
      const generated = generatedPathRefAt(text, i);
      if (generated && parts.previews !== false) {
        out += token(generated); i = generated.end; continue;
      }
      const directive = outputDirectiveAt(text, i);
      if (directive && parts.previews !== false) {
        const prefix = text.slice(text.lastIndexOf("\n", i - 1) + 1, i);
        const lineEnd = text.indexOf("\n", directive.end);
        const suffix = text.slice(directive.end, lineEnd === -1 ? text.length : lineEnd);
        const indentedCode = /^(?: {4}|\t)/.test(prefix);
        out += token(directive, !indentedCode && (!/^[ \t>]*$/.test(prefix) || Boolean(suffix.trim()))); i = directive.end; continue;
      }
      if (text[i] === "\\" && text[i + 1] === "\n") {
        out += token({ kind: "html", value: "<br>", raw: "\\\n" }); i += 2; continue;
      }
      if (text[i] === "\\" && /[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/.test(text[i + 1] || "")) {
        out += token({ kind: "literal", value: text[i + 1], raw: text.slice(i, i + 2) }); i += 2; continue;
      }
      const image = parts.previews !== false && text.startsWith("![", i);
      if ((image || text[i] === "[") && level < 16) {
        const link = readLink(text, i, image);
        if (link) {
          if (!image && !level && link.title.startsWith("yaam-source:")) {
            const raw = text.slice(i, link.end);
            out += token(parts.previews === false ? { kind: "literal", value: raw, raw }
              : { kind: "html", value: renderSourceCitation(link), raw });
            i = link.end; continue;
          }
          // Notebook attachment references can be mapped to inert image URLs
          // by the caller. The same URL policy still applies; code literals
          // never pass through this branch and remain byte-for-byte visible.
          const mappedImage = image && parts.imageSources && Object.hasOwn(parts.imageSources, link.url);
          const imageSource = mappedImage ? parts.imageSources[link.url] : link.url;
          const url = image ? safeImageSrc(imageSource) : safeHref(link.url);
          const title = link.title ? ` title="${escapeHtml(link.title)}"` : "";
          const label = renderInline(link.label, parts, level + 1);
          const local = !image && !url && !/^[#?]/.test(link.url)
            ? fileReferenceTarget(link.url) || outputFileTarget(decodeMarkdownEntities(link.url))?.path || "" : "";
          // Standalone file links request the shared Python preview. References in
          // prose must stay inline: a block here would split the surrounding
          // sentence and strand its punctuation in a separate paragraph.
          // Preserve legacy sandbox paths visibly while validating the local path.
          const visiblePath = decodeMarkdownEntities(link.url);
          const target = !image && !url && level === 0
            ? outputFileTarget(visiblePath.replace(/^sandbox:(?=\/(?!\/))/i, "")) : null;
          if (target && target.extension && parts.previews !== false) {
            const prefix = text.slice(text.lastIndexOf("\n", i - 1) + 1, i);
            const lineEnd = text.indexOf("\n", link.end);
            const suffix = text.slice(link.end, lineEnd === -1 ? text.length : lineEnd);
            const standalone = /^[ \t>]*(?:(?:[-+*]|\d+[.)])[ \t]+)?$/.test(prefix) && !suffix.trim();
            const indentedCode = /^(?: {4}|\t)/.test(prefix);
            if (standalone && !indentedCode) {
              out += token({ kind: "html", block: true, value: renderOutputFileCard(target, { labelHtml: label, visiblePath }), raw: text.slice(i, link.end) }, false);
              i = link.end; continue;
            }
          }
          const reference = local ? renderFileReference(local, label) : label;
          const filePath = image ? (localImageFilePath(link.title) || diskImagePath(link.url)) : "";
          const fileAttr = filePath ? ` data-YAAM-file="${escapeHtml(filePath)}"` : "";
          const notebookImage = image && parts.notebookImages && !url && !mappedImage &&
            !/^(?:[a-z][a-z\d+.-]*:|[/\\#?~])/i.test(link.url) && !/[\x00-\x1f\x7f]/.test(link.url)
            ? decodeMarkdownEntities(link.url) : "";
          const html = image
            ? (url ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(link.label)}"${title}${fileAttr} class="markdown-image" loading="lazy">`
              : notebookImage ? `<img data-notebook-image="${escapeHtml(notebookImage)}" alt="${escapeHtml(link.label)}"${title} class="markdown-image" loading="lazy">`
              : filePath ? `<img alt="${escapeHtml(link.label)}"${title}${fileAttr} class="markdown-image markdown-image-pending" loading="lazy">`
              : `<span class="markdown-image-unavailable">${escapeHtml(link.label || localized("Image unavailable"))}</span>`)
            : (url ? `<a href="${escapeHtml(url)}"${title} rel="noopener noreferrer">${label}</a>` : reference);
          const value = image ? renderImagePreview(html, mappedImage ? "" : filePath || (/^https?:\/\//i.test(url) ? url : "")) : html;
          out += token({ kind: "html", value, raw: text.slice(i, link.end) }); i = link.end; continue;
        }
        // Do not put an unfinished base64 image into the DOM on every stream tick.
        if (image && /^!\[[^\]\n]*\]\(\s*data:image\//i.test(text.slice(i))) break;
      }
      if (text[i] === "<") {
        const font = parts.htmlFonts && level < 16 && notebookFontAt(text, i, parts.notebookMath);
        if (font) {
          out += token({ kind: "font", color: font.color, value: protect(font.value, parts, level + 1), raw: text.slice(i, font.end) });
          i = font.end; continue;
        }
        // Notebook authors commonly use HTML anchors. Reconstruct only the
        // link and its plain label; never admit arbitrary HTML or attributes.
        // Literal/code tokens above remain untouched. Other consumers opt out.
        const anchor = parts.htmlLinks && text.slice(i).match(/^<a\b((?:[^<>"']|"[^"]*"|'[^']*')*)>([^<]*)<\/a\s*>/i);
        if (anchor) {
          const attrs = htmlAttributes(anchor[1]);
          const href = safeHref(attrs.get("href"));
          const label = escapeHtml(decodeMarkdownEntities(anchor[2]));
          const title = attrs.has("title") ? ` title="${escapeHtml(decodeMarkdownEntities(attrs.get("title")))}"` : "";
          out += token({ kind: "html", value: href ? `<a href="${escapeHtml(href)}"${title} rel="noopener noreferrer">${label}</a>` : label, raw: anchor[0] });
          i += anchor[0].length; continue;
        }
        const autolink = text.slice(i).match(/^<(https?:\/\/[^<>\s]+|mailto:[^<>\s]+)>/i);
        if (autolink && safeHref(autolink[1])) {
          out += token({ kind: "html", value: `<a href="${escapeHtml(safeHref(autolink[1]))}" rel="noopener noreferrer">${escapeHtml(autolink[1])}</a>`, raw: autolink[0] });
          i += autolink[0].length; continue;
        }
      }
      const bareLink = level === 0 ? autolinkAt(text, i) : null;
      if (bareLink) {
        const value = bareLink.web
          ? `<a href="${escapeHtml(bareLink.target)}" rel="noopener noreferrer">${escapeHtml(bareLink.target)}</a>`
          : renderFileReference(bareLink.target);
        out += token({ kind: "html", value, raw: text.slice(i, bareLink.end) });
        i = bareLink.end; continue;
      }
      out += text[i++];
    }
    return out;
  }

  // The figure is hydrated by mermaid-preview.js (chat, workflow output) from
  // data-mermaid-source alone; the source text itself is never made active.
  const MAX_MERMAID_SOURCE = 100000;
  function renderMermaidPreview(source, { caption = true } = {}) {
    const heading = caption ? `<figcaption>${escapeHtml(localized("Mermaid preview"))}</figcaption>` : "";
    return `<figure class="markdown-mermaid-preview" data-mermaid-source="${escapeHtml(source)}">${heading}<div class="markdown-mermaid-stage"><span class="markdown-preview-status" role="status">${escapeHtml(localized("Loading..."))}</span></div></figure>`;
  }

  // A published .mmd/.mermaid file renders exactly like a fenced mermaid block:
  // the diagram above its copyable source. The enclosing file preview already
  // shows the file name, so the figure carries no caption of its own.
  function previewMermaid(source) {
    const value = String(source ?? "").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    const code = renderCode(value, "mermaid", true);
    if (!value.trim() || value.length > MAX_MERMAID_SOURCE) return code;
    return renderMermaidPreview(value, { caption: false }) + code;
  }

  function renderPart(part, parts) {
    if (part.kind === "html") return part.value;
    if (part.kind === "font") {
      const style = part.color ? ` style="color:${escapeHtml(part.color)}"` : "";
      return `<span${style}>${finishInline(part.value, parts)}</span>`;
    }
    if (part.kind === "literal") return escapeHtml(part.value);
    if (part.kind === "code") return `<code>${escapeHtml(part.value)}</code>`;
    if (part.kind === "fence") {
      if (part.lang === "math") return renderMath(part.value, true, parts?.mathOptions);
      if (part.lang === "latex" || part.lang === "tex") {
        // Full TeX documents are valid source even when KaTeX cannot typeset them.
        return renderMath(part.value, true, parts?.mathOptions, true) + renderCode(part.value, part.lang, part.closed);
      }
      if (part.closed && part.previews !== false && ["mermaid", "mmd"].includes(part.lang) && part.value.length <= MAX_MERMAID_SOURCE) {
        return renderMermaidPreview(part.value) + renderCode(part.value, part.lang, part.closed);
      }
      const preview = part.closed && part.previews !== false && ["svg", "xml", "html"].includes(part.lang) ? renderSvgPreview(part.value) : "";
      return preview + renderCode(part.value, part.lang, part.closed);
    }
    return renderMath(part.value, part.block, parts?.mathOptions);
  }

  function finishInline(text, parts) {
    let html = escapeHtml(decodeMarkdownEntities(footnoteReferences(text, parts)));
    html = html.replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>")
      .replace(/\*\*([^\n]+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^\w])__([^\n]+?)__(?!\w)/g, "$1<strong>$2</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>")
      .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>")
      .replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
      .replace(/ {2,}\n/g, "\n").replace(/\n/g, "<br>");
    return html.replace(TOKEN, (_, index) => parts[index] ? renderPart(parts[index], parts) : "");
  }

  function renderInline(text, parts = [], level = 0) {
    return finishInline(protect(text, parts, level), parts);
  }

  function tableCells(line) {
    let value = line.trim();
    if (value.startsWith("|")) value = value.slice(1);
    if (value.endsWith("|")) value = value.slice(0, -1);
    return value.split("|").map((cell) => cell.trim());
  }
  function tableAlignment(line) {
    if (!line || !line.includes("|")) return null;
    const cells = tableCells(line);
    if (!cells.every((cell) => /^:?-{3,}:?$/.test(cell))) return null;
    return cells.map((cell) => cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "left");
  }
  const listItem = (line) => line.match(/^( *)([-+*]|\d+[.)])[ \t]+(.*)$/);
  const isRule = (line) => /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
  function startsBlock(lines, i) {
    return !lines[i].trim() || TOKEN_LINE.test(lines[i].trim()) || /^ {0,3}(#{1,6})\s/.test(lines[i]) ||
      /^ {0,3}>/.test(lines[i]) || /^ {0,3}<details(?:[ \t]+open)?[ \t]*>/i.test(lines[i]) ||
      isRule(lines[i]) || listItem(lines[i]) || tableAlignment(lines[i + 1]);
  }

  function renderBlocks(text, parts, depth = 0) {
    if (depth > 24) return `<p>${finishInline(text, parts)}</p>`;
    const lines = text.split("\n");
    const html = [];
    for (let i = 0; i < lines.length;) {
      if (!lines[i].trim()) { i += 1; continue; }
      if (/^(?: {4}|\t)/.test(lines[i])) {
        const code = [];
        while (i < lines.length && (/^(?: {4}|\t)/.test(lines[i]) || !lines[i].trim())) code.push(lines[i++].replace(/^(?: {4}|\t)/, ""));
        const raw = code.join("\n").replace(/\n+$/, "").replace(TOKEN, (_, index) => parts[index]?.raw ?? parts[index]?.value ?? "");
        html.push(renderCode(raw)); continue;
      }
      const token = lines[i].trim().match(TOKEN_LINE);
      if (token && parts[token[1]]?.block) { html.push(renderPart(parts[token[1]], parts)); i += 1; continue; }
      const details = detailsAt(lines, i);
      if (details) {
        const summary = details.body.match(/^\s*<summary>([\s\S]*?)<\/summary>[ \t]*(?:\n|$)?/i);
        const title = summary ? `<summary>${finishInline(summary[1].trim(), parts)}</summary>` : "";
        const body = summary ? details.body.slice(summary[0].length) : details.body;
        html.push(`<details class="markdown-details"${details.open ? " open" : ""}>${title}${renderBlocks(body, parts, depth + 1)}</details>`);
        i = details.endLine;
        if (details.tail.trim()) lines[i] = details.tail;
        else i += 1;
        continue;
      }
      const heading = lines[i].match(/^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/);
      if (heading) { html.push(`<h${heading[1].length}>${finishInline(heading[2], parts)}</h${heading[1].length}>`); i += 1; continue; }
      if (i + 1 < lines.length && /^ {0,3}(?:=+|-+)\s*$/.test(lines[i + 1])) {
        const level = lines[i + 1].trim()[0] === "=" ? 1 : 2;
        html.push(`<h${level}>${finishInline(lines[i], parts)}</h${level}>`); i += 2; continue;
      }
      if (isRule(lines[i])) { html.push("<hr>"); i += 1; continue; }
      if (/^ {0,3}>/.test(lines[i])) {
        const quote = [];
        while (i < lines.length && /^ {0,3}>/.test(lines[i])) quote.push(lines[i++].replace(/^ {0,3}> ?/, ""));
        html.push(`<blockquote>${renderBlocks(quote.join("\n"), parts, depth + 1)}</blockquote>`); continue;
      }
      const alignment = tableAlignment(lines[i + 1]);
      if (alignment && lines[i].includes("|") && tableCells(lines[i]).length === alignment.length) {
        const row = (cells, tag) => `<tr>${alignment.map((align, j) => {
          const value = cells[j] || "";
          // Keep short amounts, ranges and ratios together, including their currency.
          const numeric = value.length <= 40 && /\p{Nd}/u.test(value) &&
            /^[\p{Nd}\p{P}\p{S}\s]+$/u.test(value);
          const classes = `markdown-align-${align}${numeric ? " markdown-numeric" : ""}`;
          return `<${tag} class="${classes}">${finishInline(value, parts)}</${tag}>`;
        }).join("")}</tr>`;
        const header = row(tableCells(lines[i]), "th");
        i += 2;
        const body = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) body.push(row(tableCells(lines[i++]), "td"));
        html.push(`<div class="markdown-table-scroll"><table><thead>${header}</thead><tbody>${body.join("")}</tbody></table></div>`); continue;
      }
      const first = listItem(lines[i]);
      if (first) {
        const indent = first[1].length;
        const ordered = /^\d/.test(first[2]);
        const tag = ordered ? "ol" : "ul";
        const start = ordered && parseInt(first[2], 10) !== 1 ? ` start="${parseInt(first[2], 10)}"` : "";
        const items = [];
        while (i < lines.length) {
          const item = listItem(lines[i]);
          if (!item || item[1].length !== indent || /^\d/.test(item[2]) !== ordered) break;
          const contentIndent = item[0].length - item[3].length;
          const body = [item[3]];
          i += 1;
          while (i < lines.length) {
            const next = listItem(lines[i]);
            if (next && next[1].length <= indent) break;
            if (!lines[i].trim()) {
              let nextLine = i + 1;
              while (nextLine < lines.length && !lines[nextLine].trim()) nextLine += 1;
              if (nextLine === lines.length || (lines[nextLine].match(/^ */)[0].length <= indent && !listItem(lines[nextLine]))) break;
              body.push(""); i += 1; continue;
            }
            const spaces = lines[i].match(/^ */)[0].length;
            if (spaces <= indent) break;
            body.push(lines[i++].slice(Math.min(spaces, contentIndent)));
          }
          let task = "";
          if (/^\[[ xX]\]\s/.test(body[0])) {
            task = `<input type="checkbox" disabled${/^\[[xX]\]/.test(body[0]) ? " checked" : ""} aria-label="${escapeHtml(localized("Task"))}"> `;
            body[0] = body[0].slice(4);
          }
          let rendered = renderBlocks(body.join("\n"), parts, depth + 1);
          rendered = rendered.replace(/^<p>([\s\S]*?)<\/p>(?=<[uo]l>|$)/, "$1");
          items.push(`<li${task ? ' class="markdown-task"' : ""}>${task}${rendered}</li>`);
          while (i < lines.length && !lines[i].trim()) i += 1;
        }
        html.push(`<${tag}${start}>${items.join("")}</${tag}>`); continue;
      }
      const paragraph = [lines[i++]];
      while (i < lines.length && !startsBlock(lines, i) && !(lines[i + 1] && /^ {0,3}(?:=+|-+)\s*$/.test(lines[i + 1]))) paragraph.push(lines[i++]);
      html.push(`<p>${finishInline(paragraph.join("\n"), parts)}</p>`);
    }
    return html.join("");
  }

  function withoutDocumentFrontmatter(text) {
    const opening = /^(?:\uFEFF)?(?:[ \t]*\n)*---[ \t]*\n/.exec(text);
    if (!opening) return text;
    const rest = text.slice(opening[0].length);
    const closing = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(rest);
    if (!closing) return text;
    // A leading Markdown rule around ordinary prose is not metadata. Recognize
    // a YAML mapping (or an empty/comment-only header), without parsing values.
    const first = rest.slice(0, closing.index).split("\n")
      .find(line => line.trim() && !line.trimStart().startsWith("#"));
    if (first && !/^[ \t]*[^\s:#][^:]*:(?:[ \t]|$)/.test(first)) return text;
    return rest.slice(closing.index + closing[0].length);
  }

  function render(source, options = {}, mathOptions = null) {
    if (source == null || source === "") return "";
    const parts = [];
    parts.previews = options.previews;
    parts.imageSources = options.imageSources;
    parts.notebookImages = options.notebookImages === true;
    parts.htmlLinks = options.htmlLinks === true;
    parts.htmlFonts = options.htmlFonts === true;
    parts.notebookMath = options.notebookMath === true;
    if (parts.notebookMath) {
      // Recreate the context from source on each request: render workers and
      // their caches are stateless, and another notebook must never inherit it.
      parts.mathOptions = mathOptions || { macros: { "\\mbox": "\\text{#1}" }, globalGroup: true };
      if (!mathOptions && Array.isArray(options.mathPreamble)) {
        for (const preamble of options.mathPreamble) {
          if (typeof preamble === "string") render(preamble, { notebookMath: true, previews: false }, parts.mathOptions);
        }
      }
    }
    let normalized = String(source);
    if (normalized.includes("\r")) normalized = normalized.replace(/\r\n?/g, "\n");
    normalized = normalized.replaceAll("\u0000", "");
    const text = options.hideFrontmatter ? withoutDocumentFrontmatter(normalized) : normalized;
    const protectedText = collectFootnotes(protect(text, parts, 0), parts);
    return renderBlocks(protectedText, parts) + renderFootnotes(parts);
  }

  function transcriptLiteralAt(text, start) {
    const literal = literalAt(text, start);
    if (literal) return literal;
    const visualization = visualizationAt(text, start);
    if (visualization) return { end: visualization.end };
    const directive = outputDirectiveAt(text, start);
    if (directive) return { end: directive.end };
    if (text[start] === "`") {
      // An unfinished inline span remains protected while its paragraph is
      // streaming. Once a blank line proves it cannot close, protect only its
      // own line: a later protocol terminator must not disappear into it.
      const paragraphEnd = inlineParagraphEnd(text, start);
      const newline = text.indexOf("\n", start);
      return { end: paragraphEnd < text.length && newline >= 0 ? newline : text.length };
    }
    const image = text.startsWith("![", start);
    if (image || text[start] === "[") {
      const link = readLink(text, start, image);
      if (link) return { end: link.end };
      // A partial generated image is literal too; skip its large base64 payload.
      if (image && /^!\[[^\]\n]*\]\(\s*data:image\//i.test(text.slice(start))) return { end: text.length };
    }
    if ((start === 0 || text[start - 1] === "\n") && /^(?: {4}|\t)/.test(text.slice(start, start + 4))) {
      let end = start;
      while (end < text.length) {
        const newline = text.indexOf("\n", end);
        const lineEnd = newline === -1 ? text.length : newline + 1;
        const line = text.slice(end, lineEnd);
        if (line.trim() && !/^(?: {4}|\t)/.test(line)) break;
        end = lineEnd;
      }
      return { end };
    }
    return null;
  }
  return Object.freeze({ render, literalAt: transcriptLiteralAt, textLinks, previewSvg, previewMermaid, highlightCode, fallbackFile });
})();

function renderMarkdown(source, options) {
  return YAAMMarkdown.render(source, options);
}
if (typeof window !== "undefined") window.YAAMMarkdown = YAAMMarkdown;
