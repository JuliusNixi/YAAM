// Pure document conversion from bytes. Run this module in the bounded preview
// worker: third-party Office parsers can be CPU-intensive on malformed files.
const yauzl = require("yauzl");
const mammoth = require("mammoth");
const WordExtractor = require("word-extractor");
const sanitizeHtml = require("sanitize-html");
const { safeStyle } = require("../../src/shared/preview-style");
const { prepareCellColors } = require("./docx-table-colors.cjs");
const { odtStyles, safeRichTextStyle, fontStack, mergeText, points } = require("./odt-styles.cjs");

const LIMITS = Object.freeze({
  inputBytes: 50 * 1024 * 1024, expandedBytes: 50 * 1024 * 1024, zipEntries: 4096,
  sheets: 50, rows: 5000, columns: 100, cells: 100000,
  textChars: 2 * 1024 * 1024, cellChars: 10000,
  imageBytes: 2 * 1024 * 1024, totalImageBytes: 8 * 1024 * 1024,
  htmlBytes: 16 * 1024 * 1024,
});
const OLE = Buffer.from("d0cf11e0a1b11ae1", "hex");
const RASTER = /^image\/(?:png|jpeg|gif|webp|bmp|avif)$/;
const IMAGE_DATA = /^data:image\/(?:png|jpeg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/]*={0,2}$/;

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

// Validate every entry, including unused media and embedded objects. Counting
// streamed bytes also catches forged sizes; ZIP metadata alone is insufficient.
function validateArchive(bytes) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (error, zip) => {
      if (error) { reject(error); return; }
      let done = false, expanded = 0, count = 0, stream;
      const names = new Set();
      function fail(error) {
        if (done) return;
        done = true;
        stream?.destroy();
        zip.close();
        reject(error);
      }
      zip.on("error", fail);
      zip.on("end", () => {
        if (!done) { done = true; resolve(names); }
      });
      zip.on("entry", entry => {
        if (done) return;
        if (++count > LIMITS.zipEntries || !Number.isSafeInteger(entry.uncompressedSize)
          || entry.uncompressedSize > LIMITS.expandedBytes - expanded) {
          fail(failure("DOCUMENT_TOO_LARGE", "Document archive exceeds the preview limit")); return;
        }
        if ((entry.generalPurposeBitFlag & 1) || names.has(entry.fileName)) {
          fail(failure("DOCUMENT_INVALID", "Encrypted or ambiguous document archive")); return;
        }
        names.add(entry.fileName);
        zip.openReadStream(entry, (error, opened) => {
          if (error) { fail(error); return; }
          if (done) { opened.destroy(); return; }
          stream = opened;
          opened.on("error", fail);
          opened.on("data", chunk => {
            expanded += chunk.length;
            if (expanded > LIMITS.expandedBytes) fail(failure("DOCUMENT_TOO_LARGE", "Expanded document exceeds the preview limit"));
          });
          opened.on("end", () => { if (!done) zip.readEntry(); });
        });
      });
      zip.readEntry();
    });
  });
}

function limitedText(value, limit) {
  const text = String(value ?? "");
  let end = Math.min(text.length, Math.max(0, limit));
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end] || "")) end -= 1;
  return { text: text.slice(0, end), truncated: end < text.length };
}

function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const RTF_SKIP = new Set([
  "info", "pict", "object", "objdata", "datastore",
  "themedata", "colorschememapping", "latentstyles", "generator", "listtable",
  "listoverridetable", "revtbl", "rsidtbl", "rsids", "xmlnstbl", "filetbl", "pgdsctbl",
  "wgrffmtfilter", "keymap", "keymaps", "nonshppict", "shpinst", "blipuid", "svb",
  "datafield", "fldinst", "nesttableprops", "xmlopen", "xmlclose", "atnid", "atnauthor",
  "annotation", "atnicn", "pnseclvl", "pntext", "listtext", "bkmkstart", "bkmkend",
  "expandedcolortbl", "background",
]);
const RTF_KEEP = new Set(["fldrslt", "shptxt"]);
const RTF_FONT_FAMILIES = new Map(Object.entries({
  froman:"roman", fswiss:"swiss", fmodern:"modern", fscript:"script", fdecor:"decorative",
}));
const RTF_ALIGN = new Map(Object.entries({ql:"left", qr:"right", qc:"center", qj:"justify"}));
const RTF_STYLE_WORDS = new Set(["f", "fs", "cf", "cb", "chcbpat", "highlight", "b", "i", "ul",
  "ulnone", "ulc", "strike", "striked", "strikec", ...RTF_ALIGN.keys()]);
const RTF_CHARS = { lquote: "\u2018", rquote: "\u2019", ldblquote: "\u201c", rdblquote: "\u201d", bullet: "\u2022", endash: "\u2013", emdash: "\u2014" };

function rtfControl(source, pos) {
  const ch = source[pos];
  if (!ch) return null;
  if (ch === "'") {
    const hex = source.slice(pos + 1, pos + 3);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return { type: "symbol", symbol: "'", next: pos + 1 };
    return { type: "byte", value: Number.parseInt(hex, 16), next: pos + 3 };
  }
  if (!/[a-zA-Z]/.test(ch)) return { type: "symbol", symbol: ch, next: pos + 1 };
  let index = pos + 1;
  while (index < source.length && /[a-zA-Z]/.test(source[index])) index += 1;
  const word = source.slice(pos, index).toLowerCase();
  let number = null;
  if (source[index] === "-" || /[0-9]/.test(source[index] || "")) {
    const start = index;
    if (source[index] === "-") index += 1;
    const digits = index;
    while (index < source.length && /[0-9]/.test(source[index])) index += 1;
    if (index > digits) number = Number(source.slice(start, index));
    else index = start;
  }
  if (source[index] === " ") index += 1;
  return { type: "word", word, number, next: index };
}

function rtfSkip(source, start, count) {
  let pos = start;
  let left = count;
  while (left > 0 && pos < source.length) {
    const ch = source[pos];
    if (ch === "{" || ch === "}") return pos;
    if (ch === "\r" || ch === "\n") { pos += 1; continue; }
    if (ch === "\\") {
      const token = rtfControl(source, pos + 1);
      if (!token || (token.type === "word" && token.word === "bin")) return pos;
      pos = token.next;
      left -= 1;
      continue;
    }
    pos += 1;
    left -= 1;
  }
  return pos;
}

function parseRtf(bytes) {
  let source = bytes.toString("latin1");
  if (source.startsWith("\u00ef\u00bb\u00bf")) source = source.slice(3);
  if (!/^\s*\{\\rtf\d?[\s\\{]/.test(source) && !/^\s*\{\\rtf\d?\}$/.test(source)) {
    throw failure("DOCUMENT_INVALID", "Document format does not match its extension");
  }
  const plain = {bold:false, italic:false, underline:false, strike:false, font:null, size:null,
    foreground:null, background:null, underlineColor:null, strikeColor:null};
  const stack = [{...plain, skip:false, ignorable:false, uc:1, codepage:"windows-1252", align:""}];
  const current = () => stack[stack.length - 1];
  const fonts = new Map(), colors = [], paragraphs = [];
  const localFonts = new Map();
  let needsLightPaper = false;
  const namedStyles = new Map();
  let defaultFont = 0;
  let html = "";
  let tags = [];
  let formatDirty = true;
  let paragraphAlign = "";
  let paragraphOpen = false;
  let textChars = 0;
  let truncated = false;
  const utf8 = [];

  // The text of these destinations describes formatting, never document content.
  // Group state handles both {\f0 Name;} entries and TextEdit's flat font table.
  function tableText(state, text) {
    if (state.table === "stylesheet") return;
    for (const ch of text) {
      if (ch !== ";") {
        if (state.table === "fonttbl" && state.fontLabel.length < 128) state.fontLabel += ch;
        continue;
      }
      if (state.table === "colortbl") {
        if (colors.length < 4096) {
          const rgb = [state.red, state.green, state.blue];
          colors.push(rgb.some(channel => channel != null)
            ? "#" + rgb.map(channel => (channel ?? 0).toString(16).padStart(2, "0")).join("") : "");
        }
        state.red = state.green = state.blue = null;
      } else {
        if (Number.isInteger(state.font) && state.font >= 0 && state.font < 65536 && fonts.size < 4096) {
          const name = state.fontLabel.trim();
          // CSS normally looks up a family. Cocoa also writes PostScript face names.
          const family = fontStack(name + ",YAAM RTF " + state.font, state.family);
          fonts.set(state.font, {id:state.font, name, family});
        }
        state.fontLabel = "";
      }
    }
  }
  function closeTag() { html += "</" + tags.pop().split(" ", 1)[0] + ">"; }
  function closeFormat() {
    while (tags.length) closeTag();
  }
  function syncFormat() {
    if (!formatDirty) return;
    formatDirty = false;
    const state = current();
    const want = [];
    const style = [];
    const font = fonts.get(state.font ?? defaultFont);
    if (font) {
      style.push("font-family:" + font.family);
      localFonts.set(font.id, font.name);
    }
    if (state.size) style.push("font-size:" + state.size + "pt");
    const ink = colors[state.foreground], background = colors[state.background];
    if (ink) {
      style.push("color:" + ink);
      // Keep explicitly dark ink legible when no run background was specified.
      if (!background && !needsLightPaper) {
        const [r, g, b] = ink.slice(1).match(/../g).map(v => parseInt(v, 16) / 255)
          .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        needsLightPaper = 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.14;
      }
    }
    if (background) style.push("background-color:" + background);
    if (style.length) want.push(`span style="${escapeHtml(style.join(";"))}"`);
    if (state.bold) want.push("strong");
    if (state.italic) want.push("em");
    if (state.underline) want.push(colors[state.underlineColor] ? `u style="text-decoration-color:${colors[state.underlineColor]}"` : "u");
    if (state.strike) want.push(colors[state.strikeColor] ? `s style="text-decoration-color:${colors[state.strikeColor]}"` : "s");
    let index = 0;
    while (index < tags.length && index < want.length && tags[index] === want[index]) index += 1;
    while (tags.length > index) closeTag();
    while (tags.length < want.length) {
      const tag = want[tags.length];
      tags.push(tag);
      html += `<${tag}>`;
    }
  }
  const decoders = new Map();
  function decodePage(page, byte) {
    if (!decoders.has(page)) {
      try { decoders.set(page, new TextDecoder(page)); }
      catch { decoders.set(page, null); }
    }
    const decoder = decoders.get(page);
    return decoder ? decoder.decode(Uint8Array.of(byte)) : String.fromCharCode(byte);
  }
  function emitRaw(text, flushing = false) {
    if (!flushing) flushUtf8();
    if (!text || current().skip || truncated) return;
    if (current().table) { tableText(current(), text); return; }
    const limited = limitedText(text, LIMITS.textChars - textChars);
    truncated ||= limited.truncated;
    if (!limited.text) return;
    openParagraph();
    syncFormat();
    html += escapeHtml(limited.text);
    textChars += limited.text.length;
  }
  function flushUtf8() {
    if (!utf8.length) return;
    const text = new TextDecoder("utf-8").decode(Uint8Array.from(utf8));
    utf8.length = 0;
    emitRaw(text, true);
  }
  function emitByte(byte) {
    if (current().skip || truncated) return;
    if (current().codepage === "utf-8") { utf8.push(byte); return; }
    emitRaw(decodePage(current().codepage, byte));
  }
  function openParagraph() {
    if (paragraphOpen) return;
    paragraphOpen = true;
    paragraphAlign = current().align;
    formatDirty = true;
  }
  function closeParagraph(explicit = false) {
    if (current().skip || current().table) return;
    flushUtf8();
    if (!paragraphOpen && !explicit) return;
    openParagraph();
    closeFormat();
    const align = paragraphAlign ? ` style="text-align:${paragraphAlign}"` : "";
    paragraphs.push(`<p${align}>${html || "<br>"}</p>`);
    html = "";
    paragraphOpen = false;
  }
  function lineBreak() {
    if (current().skip || truncated) return;
    flushUtf8();
    openParagraph();
    syncFormat();
    html += "<br>";
  }
  function enabled(number) { return number == null || number !== 0; }
  function applyNamedStyle(family, number) {
    const chain = [];
    let style = namedStyles.get(family + number);
    while (style && chain.length < 64 && !chain.includes(style)) {
      chain.push(style);
      style = style.parent != null ? namedStyles.get(family + style.parent) : null;
    }
    for (const item of chain.reverse()) for (const [word, value] of item.controls) applyWord(word, value);
  }
  function applyWord(word, number) {
    const state = current();
    if (state.skip) return;
    const styleDefinition = state.table === "stylesheet" && (word === "s" || word === "cs");
    if (RTF_SKIP.has(word) || (state.ignorable && !RTF_KEEP.has(word) && !styleDefinition)) {
      state.skip = true;
      state.ignorable = false;
      return;
    }
    state.ignorable = false;
    if (word === "fonttbl" || word === "colortbl" || word === "stylesheet") {
      state.table = word;
      state.font = null;
      state.fontLabel = "";
      return;
    }
    if (state.table === "stylesheet") {
      if (styleDefinition && Number.isInteger(number) && namedStyles.size < 4096) {
        state.definition = {controls: []};
        namedStyles.set(word + number, state.definition);
      } else if (state.definition && word === "sbasedon") state.definition.parent = number;
      else if (state.definition && RTF_STYLE_WORDS.has(word) && state.definition.controls.length < 128) {
        state.definition.controls.push([word, number]);
      }
      return;
    }
    if (state.table === "colortbl") {
      if (["red", "green", "blue"].includes(word) && Number.isInteger(number) && number >= 0 && number <= 255) state[word] = number;
      return;
    }
    if (state.table === "fonttbl" && word === "f") {
      state.font = number;
      state.fontLabel = "";
      state.family = "";
      return;
    }
    if (state.table === "fonttbl" && RTF_FONT_FAMILIES.has(word)) state.family = RTF_FONT_FAMILIES.get(word);
    if (word === "uc" && Number.isSafeInteger(number)) state.uc = Math.max(0, Math.min(16, number));
    else if (word === "ansicpg" && Number.isSafeInteger(number)) state.codepage = number === 65001 ? "utf-8" : `windows-${number}`;
    else if (word === "ansi") state.codepage = "windows-1252";
    else if (word === "mac") state.codepage = "macintosh";
    else if (word === "pc") state.codepage = "ibm437";
    else if (word === "pca") state.codepage = "ibm850";
    else if (word === "plain") Object.assign(state, plain);
    else if (word === "deff" && !state.table) defaultFont = number;
    else if (word === "s" || word === "cs") applyNamedStyle(word, number);
    else if (word === "f") state.font = number;
    else if (word === "fs" && number > 0 && number <= 2000) state.size = number / 2;
    else if (word === "cf") state.foreground = number;
    else if (word === "highlight" || word === "cb" || word === "chcbpat") state.background = number;
    else if (word === "ulc") state.underlineColor = number;
    else if (word === "strikec") state.strikeColor = number;
    else if (word === "strike" || word === "striked") state.strike = enabled(number);
    else if (word === "pard" || RTF_ALIGN.has(word)) {
      state.align = RTF_ALIGN.get(word) || "";
      if (paragraphOpen) paragraphAlign = state.align;
    }
    else if (word === "b") state.bold = enabled(number);
    else if (word === "i") state.italic = enabled(number);
    else if (word === "ulnone") state.underline = false;
    else if (word === "ul") state.underline = enabled(number);
    else if (word === "par" || word === "page" || word === "sect") closeParagraph(true);
    else if (word === "line") lineBreak();
    else if (word === "tab") emitRaw("    ");
    else if (Object.hasOwn(RTF_CHARS, word)) emitRaw(RTF_CHARS[word]);
    else if (word === "u" && Number.isSafeInteger(number)) {
      let code = number < 0 ? number + 65536 : number;
      flushUtf8();
      if (code >= 0 && code <= 0xffff) emitRaw(String.fromCharCode(code));
      return "skip-fallback";
    }
  }

  let pos = 0;
  while (pos < source.length && !truncated) {
    const ch = source[pos];
    if (ch === "{" || ch === "}") { flushUtf8(); formatDirty = true; }
    if (ch === "{") {
      const parent = current();
      stack.push({ ...parent, ignorable: false });
      pos += 1;
      continue;
    }
    if (ch === "}") {
      if (stack.length > 1) stack.pop();
      pos += 1;
      continue;
    }
    if (ch === "\\") {
      const token = rtfControl(source, pos + 1);
      if (!token) break;
      if (token.type !== "byte") { flushUtf8(); formatDirty = true; }
      if (token.type === "word" && token.word === "bin") {
        const count = Number.isSafeInteger(token.number) && token.number > 0 ? token.number : 0;
        pos = Math.min(source.length, token.next + count);
        continue;
      }
      if (token.type === "byte") {
        emitByte(token.value);
        pos = token.next;
        continue;
      }
      if (token.type === "symbol") {
        if (!current().skip) {
          if (token.symbol === "*") current().ignorable = true;
          else if (token.symbol === "~") emitRaw("\u00a0");
          else if (token.symbol === "_") emitRaw("-");
          else if (token.symbol === "\r" || token.symbol === "\n") closeParagraph(true);
          else if (token.symbol === "\\" || token.symbol === "{" || token.symbol === "}") emitRaw(token.symbol);
        }
        pos = token.next;
        continue;
      }
      const action = applyWord(token.word, token.number);
      pos = action === "skip-fallback" ? rtfSkip(source, token.next, current().uc) : token.next;
      continue;
    }
    if (ch === "\r" || ch === "\n") { pos += 1; continue; }
    if (ch.charCodeAt(0) < 32) { pos += 1; continue; }
    emitByte(ch.charCodeAt(0) & 255);
    pos += 1;
  }
  flushUtf8();
  closeParagraph();
  if (!textChars || !paragraphs.length) throw failure("DOCUMENT_INVALID", "Document format does not match its extension");
  const result = sanitizeDocumentHtml(paragraphs.join(""), truncated, "rtf");
  const faces = localFonts.size ? ` data-rtf-fonts="${escapeHtml(JSON.stringify([...localFonts]))}"` : "";
  result.html = `<article data-rtf-document${faces}${needsLightPaper ? " data-light-paper" : ""}>${result.html}</article>`;
  return result;
}

function readZipFiles(bytes, wanted) {
  const needed = new Set(wanted);
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (error, zip) => {
      if (error) { reject(error); return; }
      const found = new Map();
      let done = false;
      let stream;
      function finish(failureError) {
        if (done) return;
        done = true;
        stream?.destroy();
        zip.close();
        if (failureError) reject(failureError);
        else resolve(found);
      }
      zip.on("error", finish);
      zip.on("end", () => finish());
      zip.on("entry", entry => {
        if (done) return;
        if (!needed.has(entry.fileName)) { zip.readEntry(); return; }
        if (entry.uncompressedSize > LIMITS.expandedBytes) {
          finish(failure("DOCUMENT_TOO_LARGE", "Document archive exceeds the preview limit"));
          return;
        }
        zip.openReadStream(entry, (openError, opened) => {
          if (openError) { finish(openError); return; }
          if (done) { opened.destroy(); return; }
          stream = opened;
          const chunks = [];
          let size = 0;
          opened.on("error", finish);
          opened.on("data", chunk => {
            size += chunk.length;
            if (size > LIMITS.expandedBytes) finish(failure("DOCUMENT_TOO_LARGE", "Expanded document exceeds the preview limit"));
            else chunks.push(chunk);
          });
          opened.on("end", () => {
            if (done) return;
            found.set(entry.fileName, Buffer.concat(chunks));
            needed.delete(entry.fileName);
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

function localName(node) {
  return node?.localName || node?.nodeName || "";
}

function attr(node, name) {
  const attributes = node?.attributes;
  if (!attributes) return "";
  for (let index = 0; index < attributes.length; index += 1) {
    const attribute = attributes[index];
    const key = attribute.localName || attribute.name || "";
    if (key === name || key.endsWith(`:${name}`)) return attribute.value || "";
  }
  return "";
}

function childElements(node) {
  const result = [];
  const children = node?.childNodes || [];
  for (let index = 0; index < children.length; index += 1) if (children[index].nodeType === 1) result.push(children[index]);
  return result;
}

function rasterType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes.toString("ascii", 1, 4) === "PNG") return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (bytes.toString("ascii", 0, 6) === "GIF87a" || bytes.toString("ascii", 0, 6) === "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return "";
}

function safeZipPath(value) {
  if (!value || value.length > 512) return "";
  let name = value;
  try { name = decodeURIComponent(value); } catch { return ""; }
  if (name.includes("\\") || name.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(name)) return "";
  const parts = name.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) return "";
  return parts.join("/");
}

function parseXml(bytes) {
  let source;
  try { source = typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw failure("DOCUMENT_INVALID", "Invalid document markup"); }
  if (/[\u0000]|<!DOCTYPE|<!ENTITY/i.test(source)) throw failure("DOCUMENT_INVALID", "Invalid document markup");
  const { DOMParser } = require("@xmldom/xmldom");
  const parsed = new DOMParser({
    onError(level) {
      if (level === "error" || level === "fatalError") throw failure("DOCUMENT_INVALID", "Invalid document markup");
    },
  }).parseFromString(source, "text/xml");
  if (localName(parsed.documentElement) === "parsererror") throw failure("DOCUMENT_INVALID", "Invalid document markup");
  return parsed;
}

async function parseOdt(bytes, names) {
  if (!names.has("content.xml")) throw failure("DOCUMENT_INVALID", "Document format does not match its extension");
  const wanted = ["content.xml"];
  if (names.has("styles.xml")) wanted.push("styles.xml");
  if (names.has("mimetype")) wanted.push("mimetype");
  const files = await readZipFiles(bytes, wanted);
  if (names.has("mimetype")) {
    const mime = files.get("mimetype")?.toString("utf8").trim() || "";
    if (mime && !mime.startsWith("application/vnd.oasis.opendocument.text")) {
      throw failure("DOCUMENT_INVALID", "Document format does not match its extension");
    }
  }
  const content = files.get("content.xml");
  if (!content) throw failure("DOCUMENT_INVALID", "Document format does not match its extension");
  const document = parseXml(content);
  const documents = files.has("styles.xml") ? [parseXml(files.get("styles.xml")), document] : [document];
  const styles = odtStyles(documents);
  const ordered = new Set();
  for (const doc of documents) {
    for (const node of Array.from(doc.getElementsByTagNameNS("*", "list-style"))) {
      if (node.getElementsByTagNameNS("*", "list-level-style-number").length) ordered.add(attr(node, "name"));
    }
  }
  const imageNames = new Set();
  const all = document.getElementsByTagName("*");
  for (let index = 0; index < all.length; index += 1) {
    if (localName(all[index]) !== "image") continue;
    const href = safeZipPath(attr(all[index], "href"));
    if (href && names.has(href)) imageNames.add(href);
  }
  const images = imageNames.size ? await readZipFiles(bytes, [...imageNames]) : new Map();
  let truncated = false;
  let imageBytes = 0;
  function hasImage(node) {
    if (localName(node) === "image") return true;
    const nodes = node.getElementsByTagName?.("*") || [];
    for (let index = 0; index < nodes.length; index += 1) if (localName(nodes[index]) === "image") return true;
    return false;
  }
  function imageHtml(node) {
    const href = safeZipPath(attr(node, "href"));
    const media = href ? images.get(href) : null;
    if (!media) {
      if (href) truncated = true;
      return "";
    }
    const type = rasterType(media);
    if (!type || media.length > LIMITS.imageBytes || imageBytes + media.length > LIMITS.totalImageBytes) {
      truncated = true;
      return "";
    }
    imageBytes += media.length;
    const width = localName(node.parentNode) === "frame" ? points(attr(node.parentNode, "width")) : null;
    const dimension = width > 0 ? ` width="${Math.max(1, Math.round(width * 4 / 3))}"` : "";
    return `<img src="data:${type};base64,${media.toString("base64")}" alt=""${dimension}>`;
  }
  function styleAttribute(properties) {
    const css = Object.entries(properties).map(([key, value]) => `${key}:${value}`).join(";");
    return css ? ` style="${escapeHtml(css)}"` : "";
  }
  function run(inner, properties, baseline) {
    if (!inner) return "";
    const css = {...properties};
    for (const key of Object.keys(baseline)) if (css[key] === baseline[key]) delete css[key];
    if (css["text-decoration"] === "underline") { inner = `<u>${inner}</u>`; delete css["text-decoration"]; }
    if (css["font-style"] === "italic") { inner = `<em>${inner}</em>`; delete css["font-style"]; }
    if (css["font-weight"] === "bold") { inner = `<strong>${inner}</strong>`; delete css["font-weight"]; }
    const attrs = styleAttribute(css);
    return attrs ? `<span${attrs}>${inner}</span>` : inner;
  }
  function inline(node, properties, baseline) {
    let html = "";
    const children = node?.childNodes || [];
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index];
      if (child.nodeType === 3 || child.nodeType === 4) html += run(escapeHtml(child.nodeValue || ""), properties, baseline);
      else if (child.nodeType !== 1) continue;
      else {
        const name = localName(child);
        if (name === "s") {
          const count = Number(attr(child, "c") || 1);
          html += run(" ".repeat(Number.isSafeInteger(count) && count > 0 ? Math.min(count, 100) : 1), properties, baseline);
        } else if (name === "tab") html += run("&#9;", properties, baseline);
        else if (name === "line-break") html += "<br>";
        else if (name === "image") html += imageHtml(child);
        else if (name === "span") {
          const style = styles.resolve("text", attr(child, "style-name"));
          html += inline(child, mergeText(properties, style.text), baseline);
        } else if (name !== "deletion" && name !== "annotation" && name !== "change") html += inline(child, properties, baseline);
      }
    }
    return html;
  }
  function renderChildren(node) {
    return childElements(node).map(renderBlock).join("");
  }
  function renderStyled(node, tag) {
    const style = styles.resolve("paragraph", attr(node, "style-name"));
    const baseline = {};
    for (const key of ["font-family", "font-size", "color"]) if (style.text[key]) baseline[key] = style.text[key];
    const inner = inline(node, style.text, baseline);
    return `<${tag}${styleAttribute({...style.block, ...baseline})}>${inner || "<br>"}</${tag}>`;
  }
  function renderList(node) {
    const name = attr(node, "style-name");
    const tag = ordered.has(name) || /number|numer/i.test(name) ? "ol" : "ul";
    const items = childElements(node).filter(child => localName(child) === "list-item").map(child => `<li>${renderChildren(child)}</li>`);
    return items.length ? `<${tag}>${items.join("")}</${tag}>` : "";
  }
  function renderRow(row) {
    let columns = 0;
    const cells = [];
    for (const cell of childElements(row)) {
      const name = localName(cell);
      if (name === "covered-table-cell") continue;
      if (name !== "table-cell") continue;
      if (columns >= LIMITS.columns) { truncated = true; break; }
      const spanRaw = Number(attr(cell, "number-columns-spanned") || 1);
      const span = Number.isSafeInteger(spanRaw) && spanRaw > 0 ? Math.min(spanRaw, LIMITS.columns) : 1;
      const rowSpanRaw = Number(attr(cell, "number-rows-spanned") || 1);
      const rowSpan = Number.isSafeInteger(rowSpanRaw) && rowSpanRaw > 0 ? Math.min(rowSpanRaw, LIMITS.rows) : 1;
      const repeatRaw = Number(attr(cell, "number-columns-repeated") || 1);
      const meaningful = Boolean((cell.textContent || "").trim()) || hasImage(cell);
      const room = Math.max(1, LIMITS.columns - columns);
      const repeat = meaningful && Number.isSafeInteger(repeatRaw) && repeatRaw > 1 ? Math.min(repeatRaw, room) : 1;
      if (meaningful && Number.isFinite(repeatRaw) && repeatRaw > repeat) truncated = true;
      const attrs = `${span > 1 ? ` colspan="${span}"` : ""}${rowSpan > 1 ? ` rowspan="${rowSpan}"` : ""}`;
      const cellStyle = styles.resolve("table-cell", attr(cell, "style-name"));
      const html = `<td${attrs}${styleAttribute({...cellStyle.text, ...cellStyle.block})}>${renderChildren(cell)}</td>`;
      for (let copy = 0; copy < repeat && columns < LIMITS.columns; copy += 1) {
        cells.push(html);
        columns += Math.max(1, span);
      }
    }
    return `<tr>${cells.join("")}</tr>`;
  }
  function renderTable(node) {
    const rows = [];
    function visit(parent) {
      for (const child of childElements(parent)) {
        const name = localName(child);
        if (name === "table-row") {
          if (rows.length >= LIMITS.rows) { truncated = true; return; }
          const repeatRaw = Number(attr(child, "number-rows-repeated") || 1);
          const meaningful = Boolean((child.textContent || "").trim());
          const room = Math.max(1, LIMITS.rows - rows.length);
          const repeat = meaningful && Number.isSafeInteger(repeatRaw) && repeatRaw > 1 ? Math.min(repeatRaw, room) : 1;
          if (meaningful && Number.isFinite(repeatRaw) && repeatRaw > repeat) truncated = true;
          const html = renderRow(child);
          for (let copy = 0; copy < repeat && rows.length < LIMITS.rows; copy += 1) rows.push(html);
        } else if (name === "table-header-rows" || name === "table-rows" || name === "table-row-group") visit(child);
      }
    }
    visit(node);
    return rows.length ? `<table>${rows.join("")}</table>` : "";
  }
  function renderBlock(node) {
    const name = localName(node);
    if (name === "h") {
      const level = Math.min(6, Math.max(1, Number(attr(node, "outline-level")) || 1));
      return renderStyled(node, `h${level}`);
    }
    if (name === "p") return renderStyled(node, "p");
    if (name === "list") return renderList(node);
    if (name === "table") return renderTable(node);
    if (name === "image") return imageHtml(node);
    if (name === "deletion" || name === "annotation" || name === "change") return "";
    return renderChildren(node);
  }
  let body = null;
  for (let index = 0; index < all.length; index += 1) {
    if (localName(all[index]) === "text" && localName(all[index].parentNode) === "body") { body = all[index]; break; }
  }
  if (!body) throw failure("DOCUMENT_INVALID", "Document format does not match its extension");
  const html = renderChildren(body);
  if (!html.trim()) throw failure("DOCUMENT_INVALID", "Document format does not match its extension");
  const result = sanitizeDocumentHtml(html, truncated, "odt");
  result.html = `<article data-odt-page style="${styles.pageStyle}">${result.html}</article>`;
  return result;
}

const HIGHLIGHTS = Object.freeze({
  yellow: "ffff00", green: "00ff00", cyan: "00ffff", magenta: "ff00ff", blue: "0000ff", red: "ff0000",
  darkBlue: "00008b", darkCyan: "008b8b", darkGreen: "006400", darkMagenta: "8b008b", darkRed: "8b0000",
  darkYellow: "808000", darkGray: "a9a9a9", lightGray: "d3d3d3", black: "000000", white: "ffffff",
});

function cssDeclarations(parts) {
  return safeStyle(parts.filter(Boolean).join(";"));
}

function loadZip() {
  try { return require("jszip"); }
  catch { return require(require.resolve("jszip", { paths: [require.resolve("mammoth")] })); }
}

async function prepareDocx(bytes) {
  let zip;
  try { zip = await loadZip().loadAsync(bytes); }
  catch { return { bytes, styleMap: [] }; }
  const entry = zip.file("word/document.xml");
  if (!entry) return { bytes, styleMap: [] };
  const original = await entry.async("string");
  const cellColors = await prepareCellColors(original, zip, parseXml);
  let xml = cellColors.xml;
  const pageRule = "</w:r></w:p><w:p><w:r><w:br w:type=\"page\"/></w:r></w:p><w:p><w:r>";
  xml = xml.replace(/<w:br\b[^>]*w:type="page"[^>]*\/>|<w:lastRenderedPageBreak\s*\/>/g, pageRule);
  xml = xml.replace(/<w:p\b[^>]*>\s*<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/g, (block) => {
    const marker = block.match(/<w:pageBreakBefore\b([^>]*)\/>/);
    if (!marker || /w:val="(?:0|false|off)"/.test(marker[1] || "")) return block;
    return `<w:p><w:r><w:br w:type="page"/></w:r></w:p>${block}`;
  });
  const alignments = new Map();
  xml = xml.replace(/<w:p\b[^>]*>\s*<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/g, (block) => {
    const align = block.match(/<w:jc\b[^>]*w:val="(center|right|both)"/);
    if (!align || /<w:pStyle\b/.test(block)) return block;
    const id = align[1] === "center" ? "YAAMCenter" : align[1] === "right" ? "YAAMRight" : "YAAMJustify";
    alignments.set(id, align[1] === "both" ? "justify" : align[1]);
    return block.replace(/<w:pPr\b([^>]*)>/, `<w:pPr$1><w:pStyle w:val="${id}"/>`);
  });
  const runs = new Map();
  xml = xml.replace(/<w:rPr\b[^>]*>[\s\S]*?<\/w:rPr>/g, (properties) => {
    if (/<w:rStyle\b/.test(properties)) return properties;
    const color = properties.match(/<w:color\b[^>]*w:val="([0-9A-Fa-f]{6})"/);
    const size = properties.match(/<w:sz\b[^>]*w:val="(\d+)"/);
    const highlight = properties.match(/<w:highlight\b[^>]*w:val="([A-Za-z]+)"/);
    const shade = properties.match(/<w:shd\b[^>]*w:fill="([0-9A-Fa-f]{6})"/);
    const declarations = cssDeclarations([
      color ? `color:#${color[1]}` : "",
      size && Number(size[1]) >= 12 && Number(size[1]) !== 22 ? `font-size:${Number(size[1]) / 2}pt` : "",
      highlight && HIGHLIGHTS[highlight[1]] ? `background-color:#${HIGHLIGHTS[highlight[1]]}` : "",
      shade && !/^(?:auto|ffffff)$/i.test(shade[1]) ? `background-color:#${shade[1]}` : "",
    ]);
    if (!declarations) return properties;
    const id = `YAAM${declarations.replace(/[^0-9A-Za-z]/g, "")}`;
    runs.set(id, declarations);
    return properties.replace("</w:rPr>", `<w:rStyle w:val="${id}"/></w:rPr>`);
  });
  if (xml === original && !runs.size && !alignments.size) return { bytes, styleMap: [] };
  zip.file("word/document.xml", xml);
  return {
    bytes: await zip.generateAsync({ type: "nodebuffer" }),
    restoreCellColors: cellColors.restore,
    styleMap: [
      ...[...alignments].map(([id, align]) => `p.${id} => p[style='text-align:${align}']:fresh`),
      ...[...runs].map(([id, style]) => `r.${id} => span[style='${style}']`),
    ],
  };
}

async function parseDocx(bytes) {
  let truncated = false, imageBytes = 0;
  const prepared = await prepareDocx(bytes);
  const converted = await mammoth.convertToHtml({ buffer: prepared.bytes }, {
    externalFileAccess: false,
    includeEmbeddedStyleMap: false,
    styleMap: ["br[type='page'] => hr:fresh", ...(prepared.styleMap || [])],
    convertImage: mammoth.images.imgElement(image => {
      if (!RASTER.test(image.contentType || "")) { truncated = true; return {}; }
      try {
        // Attach rejection handling directly to Mammoth's promise; avoid a
        // transient unhandled Bluebird rejection through native await interop.
        return image.readAsBuffer().then(content => {
          if (content.length > LIMITS.imageBytes || imageBytes + content.length > LIMITS.totalImageBytes) {
            truncated = true; return {};
          }
          imageBytes += content.length;
          return { src: `data:${image.contentType};base64,${content.toString("base64")}` };
        }, () => { truncated = true; return {}; });
      } catch {
        // External/missing images are omitted without reading paths or URLs.
        truncated = true;
        return {};
      }
    }),
  });
  const html = prepared.restoreCellColors ? prepared.restoreCellColors(converted.value) : converted.value;
  return sanitizeDocumentHtml(html, truncated);
}

function sanitizeDocumentHtml(source, truncated = false, format = "") {
  const sanitizeStyle = format === "odt" || format === "rtf" ? safeRichTextStyle : safeStyle;
  let textLeft = LIMITS.textChars, imageBytes = 0;
  const tableCell = (tagName, attrs) => {
    const attribs = {};
    for (const [name, limit] of [["colspan", LIMITS.columns], ["rowspan", LIMITS.rows]]) {
      if (!/^\d+$/.test(attrs[name] || "")) continue;
      const value = Number(attrs[name]);
      if (!Number.isSafeInteger(value)) throw failure("DOCUMENT_INVALID", "Invalid table dimensions");
      truncated ||= value > limit;
      if (value > 0) attribs[name] = String(Math.min(value, limit));
    }
    const style = sanitizeStyle(attrs.style);
    if (style) attribs.style = style;
    return { tagName, attribs };
  };
  const styled = (tagName, attrs) => {
    const style = sanitizeStyle(attrs.style);
    return { tagName, attribs: style ? { style } : {} };
  };
  const html = sanitizeHtml(source, {
    allowedTags: ["p", "br", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "em", "b", "i", "u", "s", "del", "sup", "sub", "ul", "ol", "li", "blockquote", "pre", "code", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "img", "a", "span", "div", "hr"],
    allowedAttributes: {
      img: ["src", "alt", "width"], th: ["colspan", "rowspan", "style"], td: ["colspan", "rowspan", "style"],
      ol: ["start"], li: ["value"],
      p: ["style"], span: ["style"], div: ["style"], h1: ["style"], h2: ["style"], h3: ["style"], h4: ["style"], h5: ["style"], h6: ["style"],
      ...(format === "rtf" && {u:["style"], s:["style"]}),
    },
    allowedSchemes: [], allowedSchemesByTag: { img: ["data"] }, allowProtocolRelative: false,
    nonTextTags: ["style", "script", "textarea", "option", "head", "title", "iframe", "object", "embed", "noscript"],
    transformTags: {
      p: styled, span: styled, div: styled, h1: styled, h2: styled, h3: styled, h4: styled, h5: styled, h6: styled,
      ...(format === "doc" && { font: (_tag, attrs) => {
        // Cocoa exports point sizes as CSS pixels in its font shorthand.
        const size = /(?:^|;)\s*font:\s*(?:[^;]*?\s)?(\d+(?:\.\d+)?)px\b/i.exec(attrs.style || "")?.[1];
        const style = [size && `font-size:${Number(size)}pt`, attrs.color && `color:${attrs.color}`].filter(Boolean).join(";");
        return styled("span", { style });
      } }),
      ...(format === "rtf" && {u:styled, s:styled}),
      img: (_tag, attrs) => {
        if (!IMAGE_DATA.test(attrs.src || "")) return { tagName: "img", attribs: {} };
        const encoded = attrs.src.slice(attrs.src.indexOf(',') + 1);
        const size = Math.floor(encoded.length * 3 / 4) - (encoded.match(/=+$/)?.[0].length || 0);
        if (size > LIMITS.imageBytes || imageBytes + size > LIMITS.totalImageBytes) {
          truncated = true;
          return { tagName: "img", attribs: {} };
        }
        imageBytes += size;
        const width = format === "odt" && /^\d{1,4}$/.test(attrs.width) ? {width: attrs.width} : {};
        return { tagName: "img", attribs: { src: attrs.src, alt: attrs.alt || "", ...width } };
      },
      td: tableCell, th: tableCell,
    },
    exclusiveFilter: frame => frame.tag === "img" && !frame.attribs.src,
    textFilter: text => {
      const limited = limitedText(text, textLeft);
      textLeft -= limited.text.length;
      truncated ||= limited.truncated;
      // textFilter receives escaped HTML. Avoid leaving half an entity at the
      // truncation boundary; no document text is interpreted as markup.
      return limited.truncated ? limited.text.replace(/&[^;\s]*$/, "") : limited.text;
    },
  });
  if (Buffer.byteLength(html) > LIMITS.htmlBytes) throw failure("DOCUMENT_TOO_LARGE", "Rendered document exceeds the preview limit");
  return { kind: "html", html, truncated, noticeKey: "This preview may differ from the original document layout." };
}

// Some generators save Word-readable HTML or Excel XML/HTML using legacy
// extensions. Inspect their contents before selecting a codec; never send the
// original markup to a browser or fall through to SheetJS's arbitrary-text
// guessing. Modern .docx/.xlsx names still require a validated OOXML archive.
function legacyMarkup(bytes) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  let source;
  try { source = new TextDecoder(encoding, { fatal: true }).decode(bytes); }
  catch { return null; }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(source) || /<!ENTITY\b/i.test(source)) return null;
  const start = source.replace(/^\s*(?:<\?xml\b[^?]*\?>\s*)?/i, "")
    .replace(/^(?:\s*<!--[\s\S]*?-->)*\s*/, "");
  if (/^(?:<!doctype\s+html\b[^>]*>\s*)?<(?:html|table)\b/i.test(start)) return { kind: "html", source };
  const root = start.match(/^<(?:[\w.-]+:)?Workbook\b([^>]*)>/i);
  if (root && /\bxmlns(?::[\w.-]+)?\s*=\s*["']urn:schemas-microsoft-com:office:spreadsheet["']/i.test(root[1])
    && !/<!DOCTYPE\b/i.test(source)) return { kind: "spreadsheet", source };
  return null;
}

async function parseDoc(bytes) {
  // textutil's HTML export retains Word tables, emphasis and display sizes.
  // Use pipes only, force its DOC reader and keep all output behind the same
  // sanitizer as DOCX. Minimal or older files can still use word-extractor.
  if (process.platform === "darwin") {
    const { spawnSync } = require("node:child_process");
    const converted = spawnSync("/usr/bin/textutil", ["-stdin", "-format", "doc", "-convert", "html", "-stdout",
      "-strip", "-noload", "-nostore", "-excludedelements", "(style)"],
      { input: bytes, encoding: "utf8", timeout: 4000, killSignal: "SIGKILL", maxBuffer: LIMITS.htmlBytes });
    if (converted.status === 0 && !converted.error && converted.stdout) {
      const rich = sanitizeDocumentHtml(converted.stdout, false, "doc");
      if (rich.html.replace(/<[^>]+>/g, "").trim() || rich.html.includes("<img ")) return rich;
    }
  }
  const document = await new WordExtractor().extract(bytes);
  const options = { filterUnicode: false };
  const parts = [document.getHeaders({ ...options, includeFooters: false }), document.getBody(options),
    document.getTextboxes(options), document.getFootnotes(options), document.getEndnotes(options), document.getFooters(options)];
  const result = limitedText(parts.filter(part => part?.trim()).join("\n\n").replace(/\r\n?/g, "\n"), LIMITS.textChars);
  return { kind: "text", text: result.text, truncated: result.truncated,
    noticeKey: "This is a text preview. The original document layout may differ." };
}

function flagTag(body, name) {
  const tag = body.match(new RegExp(`<${name}\\b([^>]*)\\/?>`));
  return Boolean(tag) && !/val="(?:0|false)"/.test(tag[1] || "");
}

function cssFromOfficeStyle(font, fill, alignment) {
  const color = font?.color && font.color.toLowerCase() !== "000000" ? `color:#${font.color}` : "";
  const background = fill?.pattern === "solid" && fill.fg && !/^ffffff$/i.test(fill.fg) ? `background-color:#${fill.fg}` : "";
  return cssDeclarations([
    color, background,
    alignment?.horizontal ? `text-align:${alignment.horizontal}` : "",
    alignment?.vertical ? `vertical-align:${alignment.vertical}` : "",
    font?.bold ? "font-weight:700" : "",
    font?.italic ? "font-style:italic" : "",
    font?.underline ? "text-decoration:underline" : "",
    font?.size && font.size !== 11 ? `font-size:${font.size}pt` : "",
  ]);
}

function parseStyleTable(xml) {
  const fonts = [...xml.matchAll(/<font\b[^>]*>([\s\S]*?)<\/font>/g)].map(match => {
    const body = match[1];
    const color = body.match(/<color\b[^>]*rgb="([0-9A-Fa-f]{6,8})"/);
    const size = body.match(/<sz\b[^>]*val="([0-9.]+)"/);
    return {
      color: color ? color[1].slice(-6) : "",
      size: size ? Number(size[1]) : 0,
      bold: flagTag(body, "b"),
      italic: flagTag(body, "i"),
      underline: flagTag(body, "u"),
    };
  });
  const fills = [...xml.matchAll(/<fill\b[^>]*>([\s\S]*?)<\/fill>/g)].map(match => {
    const body = match[1];
    return {
      pattern: body.match(/patternType="([^"]+)"/)?.[1] || "",
      fg: body.match(/<fgColor\b[^>]*rgb="([0-9A-Fa-f]{6,8})"/)?.[1].slice(-6) || "",
    };
  });
  const block = xml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
  return [...(block?.[1] || "").matchAll(/<xf\b([^>]*?)(?:\/>|>([\s\S]*?)<\/xf>)/g)].map(match => {
    const fontId = Number(match[1].match(/\bfontId="(\d+)"/)?.[1]);
    const fillId = Number(match[1].match(/\bfillId="(\d+)"/)?.[1]);
    const applyFont = /\bapplyFont="(?:1|true)"/.test(match[1]);
    const applyFill = /\bapplyFill="(?:1|true)"/.test(match[1]);
    const tag = !/\bapplyAlignment="(?:0|false)"/.test(match[1]) && match[2]?.match(/<alignment\b([^>]*)>/)?.[1];
    const horizontal = tag && tag.match(/\bhorizontal="(left|center|right|justify)"/)?.[1];
    const vertical = tag && tag.match(/\bvertical="(top|center|bottom)"/)?.[1];
    return cssFromOfficeStyle(applyFont ? fonts[fontId] : null, applyFill ? fills[fillId] : null,
      { horizontal, vertical: vertical === "center" ? "middle" : vertical });
  });
}

function decodeSheetRef(ref) {
  const match = /^([A-Z]{1,3})(\d+)$/.exec(ref || "");
  if (!match) return null;
  let column = 0;
  for (const character of match[1]) column = column * 26 + character.charCodeAt(0) - 64;
  const row = Number(match[2]) - 1;
  if (!Number.isSafeInteger(row) || row < 0 || column < 1) return null;
  return { r: row, c: column - 1 };
}

function styleGrid(xml, styles) {
  const grid = new Map();
  if (!xml) return grid;
  for (const match of xml.matchAll(/<c\b([^>]*?)>/g)) {
    const ref = decodeSheetRef(match[1].match(/\br="([A-Z]{1,3}\d+)"/)?.[1]);
    const index = Number(match[1].match(/\bs="(\d+)"/)?.[1]);
    const style = styles[index] || "";
    if (ref && style) grid.set(`${ref.r}:${ref.c}`, style);
  }
  return grid;
}

async function xlsxStyleMaps(bytes) {
  try {
    const names = await validateArchive(bytes);
    if (!names.has("xl/styles.xml") || !names.has("xl/workbook.xml") || !names.has("xl/_rels/workbook.xml.rels")) return [];
    const base = await readZipFiles(bytes, ["xl/styles.xml", "xl/workbook.xml", "xl/_rels/workbook.xml.rels"]);
    const styles = parseStyleTable(base.get("xl/styles.xml").toString("utf8"));
    const workbook = base.get("xl/workbook.xml").toString("utf8");
    const rels = base.get("xl/_rels/workbook.xml.rels").toString("utf8");
    const targets = new Map();
    for (const match of rels.matchAll(/<Relationship\b([^>]*?)\/>/g)) {
      const id = match[1].match(/\bId="([^"]+)"/)?.[1];
      const target = match[1].match(/\bTarget="([^"]+)"/)?.[1];
      if (!id || !target || target.includes("..") || /^[a-z]+:/i.test(target)) continue;
      const path = target.replace(/^\/+/, "").replace(/^xl\//, "");
      targets.set(id, `xl/${path}`);
    }
    const paths = [];
    for (const match of workbook.matchAll(/<sheet\b([^>]*?)\/>/g)) {
      const id = match[1].match(/\br:id="([^"]+)"/)?.[1];
      if (targets.has(id)) paths.push(targets.get(id));
    }
    const present = paths.filter(path => names.has(path));
    const sheets = present.length ? await readZipFiles(bytes, present) : new Map();
    return present.map(path => styleGrid(sheets.get(path)?.toString("utf8") || "", styles));
  } catch { return []; }
}

function worksheetLayout(sheet, cellsLeft, XLSX) {
  const ref = sheet?.["!fullref"] || sheet?.["!ref"];
  let height = 0, width = 0;
  if (ref) {
    const { e } = XLSX.utils.decode_range(ref);
    if (![e.r, e.c].every(value => Number.isSafeInteger(value) && value >= 0)) throw failure("DOCUMENT_INVALID", "Invalid worksheet dimensions");
    height = e.r + 1;
    width = e.c + 1;
  }
  const ranges = [];
  for (const {s, e} of sheet?.["!merges"] || []) {
    if (![s.r, s.c, e.r, e.c].every(Number.isSafeInteger) || s.r < 0 || s.c < 0 || e.r < s.r || e.c < s.c) continue;
    // Some writers report only populated cells in !ref, excluding the empty end of a merge.
    height = Math.max(height, e.r + 1);
    width = Math.max(width, e.c + 1);
    if (s.r < LIMITS.rows && s.c < LIMITS.columns) ranges.push([s.r, s.c, e.r, e.c]);
  }
  const columns = Math.min(width, LIMITS.columns);
  const rowCount = columns ? Math.min(height, LIMITS.rows, Math.floor(cellsLeft / columns)) : 0;
  const merges = [];
  // In top-to-bottom order only the last occupied row in each column is needed
  // to reject overlaps, even for ranges much larger than the preview.
  const occupied = new Int32Array(columns).fill(-1);
  for (const [row, column, endRow, endColumn] of ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    if (row >= rowCount) break;
    const bottom = Math.min(endRow, rowCount - 1), right = Math.min(endColumn, columns - 1);
    if ((row === bottom && column === right) || occupied.subarray(column, right + 1).some(last => last >= row)) continue;
    occupied.fill(bottom, column, right + 1);
    merges.push([row, column, bottom, right]);
  }
  return { rowCount, columns, merges, truncated: height > rowCount || width > columns };
}

async function parseSpreadsheet(bytes, binary = false) {
  const XLSX = require("xlsx");
  const options = { type: typeof bytes === "string" ? "string" : "buffer", dense: true, cellText: true, cellHTML: false, cellFormula: false,
    cellStyles: binary, bookVBA: false, bookDeps: false, sheetRows: LIMITS.rows + 1 };
  const grids = Buffer.isBuffer(bytes) && bytes.readUInt32LE(0) === 0x04034b50 ? await xlsxStyleMaps(bytes) : [];
  const metadata = XLSX.read(bytes, { ...options, bookSheets: true, bookProps: true });
  if (!Array.isArray(metadata.SheetNames) || !metadata.SheetNames.length) throw failure("DOCUMENT_INVALID", "No worksheets found");
  const names = metadata.SheetNames.slice(0, LIMITS.sheets);
  const workbook = XLSX.read(bytes, { ...options, sheets: names.map((_name, index) => index) });
  const sheets = [];
  let truncated = metadata.SheetNames.length > names.length;
  let cellsLeft = LIMITS.cells, textLeft = LIMITS.textChars;
  for (const [sheetIndex, name] of names.entries()) {
    const sheet = workbook.Sheets[name];
    const grid = grids[sheetIndex];
    const rows = [];
    const layout = worksheetLayout(sheet, cellsLeft, XLSX);
    const { rowCount, columns, merges } = layout;
    truncated ||= layout.truncated;
    for (let r = 0; r < rowCount; r += 1) {
      const row = [];
      for (let c = 0; c < columns; c += 1) {
        const cell = sheet["!data"]?.[r]?.[c] || sheet[XLSX.utils.encode_cell({ r, c })];
        // Only cached/formatted values are displayed. Formula expressions,
        // hyperlinks, macros and workbook objects never enter the viewer.
        const value = cell ? (cell.w ?? XLSX.utils.format_cell(cell)) : "";
        const limited = limitedText(value, Math.min(textLeft, LIMITS.cellChars));
        textLeft -= limited.text.length;
        truncated ||= limited.truncated;
        const fill = cell?.s;
        const style = grid?.get(`${r}:${c}`) || (binary && fill?.patternType === "solid"
          ? cssFromOfficeStyle(null, { pattern: "solid", fg: fill.fgColor?.rgb }) : "");
        row.push(style ? { text: limited.text, style } : limited.text);
      }
      rows.push(row);
    }
    cellsLeft -= rowCount * columns;
    sheets.push({ name: String(name), rows, merges });
  }
  return { kind: "spreadsheet", sheets, truncated,
    noticeKey: "This table preview does not include charts or document layout." };
}

async function parseDocument({ extension, bytes, firstOnly = false, slideLabel = "Slide {number}", htmlLimit = 512 * 1024 } = {}) {
  const ext = typeof extension === "string" ? extension.replace(/^\./, "").toLowerCase() : "";
  if (!["doc", "docx", "xls", "xlsx", "ppt", "rtf", "odt"].includes(ext)) throw failure("DOCUMENT_UNSUPPORTED", "Unsupported preview format");
  if (!Buffer.isBuffer(bytes) || bytes.length < 8) throw failure("DOCUMENT_INVALID", "Invalid document bytes");
  if (bytes.length > LIMITS.inputBytes) throw failure("DOCUMENT_TOO_LARGE", "Document exceeds the preview limit");
  const zip = bytes.readUInt32LE(0) === 0x04034b50;
  const ole = bytes.subarray(0, OLE.length).equals(OLE);
  const biff = bytes[0] === 0x09 && [0x00, 0x02, 0x04, 0x08].includes(bytes[1]);
  try {
    if (ext === "rtf") return parseRtf(bytes);
    if (zip) {
      const names = await validateArchive(bytes);
      if (ext === "odt") return await parseOdt(bytes, names);
      if (["doc", "docx"].includes(ext) && names.has("word/document.xml")) return await parseDocx(bytes);
      if (["xls", "xlsx"].includes(ext) && names.has("xl/workbook.xml")) return await parseSpreadsheet(bytes);
    } else if (ext === "doc" && ole) return await parseDoc(bytes);
    else if (ext === "xls" && (ole || biff)) return await parseSpreadsheet(bytes, true);
    else if (ext === "ppt" && ole) return require("./ppt-binary.cjs").parsePpt(bytes, { firstOnly, slideLabel, htmlLimit, escapeHtml });
    else if (ext === "doc" || ext === "xls") {
      const markup = legacyMarkup(bytes);
      if (markup?.kind === "html") {
        const safe = sanitizeDocumentHtml(markup.source);
        if (ext === "doc") return safe;
        if (/<table\b/i.test(safe.html)) {
          const table = await parseSpreadsheet('<html><body>' + safe.html + '</body></html>');
          table.truncated ||= safe.truncated;
          return table;
        }
      } else if (ext === "xls" && markup?.kind === "spreadsheet") return await parseSpreadsheet(markup.source);
    }
    throw failure("DOCUMENT_INVALID", "Document format does not match its extension");
  } catch (error) {
    if (error?.code?.startsWith("DOCUMENT_")) throw error;
    throw failure("DOCUMENT_INVALID", "Could not parse the document");
  }
}

module.exports = { parseDocument, LIMITS };
