(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatAttachmentKinds = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const IMAGE = Object.freeze(["png", "jpg", "jpeg", "jpe", "jfif", "gif", "webp", "bmp", "tif", "tiff", "avif", "heic", "heif"]);
  const PDF = Object.freeze(["pdf"]);
  const SVG = Object.freeze(["svg"]);
  const FONT = Object.freeze(["ttf", "otf"]);
  const OFFICE = Object.freeze(["doc", "docx", "rtf", "odt", "xls", "xlsx", "ppt", "pptx"]);
  // Same media set as the LLM file preview. MOV is stored as video/quicktime;
  // playbackType() remaps it to video/mp4, which is what the inline player uses.
  const MEDIA = Object.freeze({
    mp3: "audio/mpeg", wav: "audio/wav", aac: "audio/aac", ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac",
    mp4: "video/mp4", mov: "video/quicktime", avi: "video/x-msvideo", mkv: "video/x-matroska", webm: "video/webm",
  });
  const HTML = Object.freeze(["html", "htm"]);
  const MERMAID = Object.freeze(["mmd", "mermaid"]);
  const TEXT = Object.freeze({
    txt: "", md: "markdown", markdown: "markdown", json: "json", csv: "",
    xml: "xml", yaml: "yaml", yml: "yaml",
    py: "python", c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp",
    java: "java", js: "javascript", mjs: "javascript", cjs: "javascript",
    css: "css", ts: "typescript", tsx: "typescript", jsx: "javascript", sh: "bash", log: "", toml: "ini", tsv: "", tex: "latex",
  });
  const image = new Set(IMAGE);
  const pdf = new Set(PDF);
  const svg = new Set(SVG);
  const office = new Set(OFFICE);
  const html = new Set(HTML);
  const mermaid = new Set(MERMAID);

  function extensionOf(name) {
    const base = String(name || "").split(/[?#]/)[0];
    const slash = Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\"));
    const file = slash >= 0 ? base.slice(slash + 1) : base;
    const dot = file.lastIndexOf(".");
    if (dot <= 0 || dot === file.length - 1) return "";
    return file.slice(dot + 1).toLowerCase();
  }

  function kindFromName(name) {
    const ext = extensionOf(name);
    if (image.has(ext)) return "image";
    if (pdf.has(ext)) return "pdf";
    if (svg.has(ext)) return "svg";
    if (FONT.includes(ext)) return "font";
    if (office.has(ext)) return "office";
    if (Object.hasOwn(MEDIA, ext)) return "media";
    if (html.has(ext)) return "html";
    if (mermaid.has(ext)) return "mermaid";
    if (Object.hasOwn(TEXT, ext)) return "text";
    return "";
  }

  function languageFor(name) {
    const ext = extensionOf(name);
    return Object.hasOwn(TEXT, ext) ? TEXT[ext] : "";
  }

  function mediaType(name) {
    return MEDIA[extensionOf(name)] || "";
  }

  // Chromium rejects video/quicktime data and blob URLs before reading the
  // container. The inline LLM preview therefore plays MOV as video/mp4.
  function playbackType(name) {
    const ext = extensionOf(name);
    if (ext === "mov") return "video/mp4";
    return MEDIA[ext] || "";
  }

  function previewExtensions() {
    return [...new Set([...IMAGE, ...PDF, ...SVG, ...FONT, ...OFFICE, ...Object.keys(MEDIA), ...HTML, ...MERMAID, ...Object.keys(TEXT)])];
  }

  function previewable(name) {
    return Boolean(kindFromName(name));
  }

  return Object.freeze({
    IMAGE, PDF, SVG, OFFICE, MEDIA, HTML, MERMAID, TEXT, extensionOf, kindFromName, languageFor, mediaType, playbackType,
    previewExtensions, previewable,
  });
});
