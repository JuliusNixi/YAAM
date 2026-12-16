// The disk files a project's Knowledge Base lists and imports, by extension.
// Markdown documents are edited in place; PDF and M4A audio are imported as
// they are and opened with the system application. Icons are Icons8 iOS
// glyphs in src/assets/icons/filetypes (see app.css).
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMKbFileTypes = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const TYPES = Object.freeze({ md: "markdown", pdf: "pdf", m4a: "audio" });
  // Translation keys of the type column.
  const LABELS = Object.freeze({ markdown: "Markdown", pdf: "PDF", audio: "Audio" });
  const EXTENSIONS = Object.freeze(Object.keys(TYPES));

  function baseName(name) {
    return String(name || "").replace(/\\/g, "/").split("/").pop() || "";
  }

  function extensionOf(name) {
    const base = baseName(name);
    const dot = base.lastIndexOf(".");
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  }

  function kbFileType(name) {
    return TYPES[extensionOf(name)] || "";
  }

  return Object.freeze({
    KB_FILE_EXTENSIONS: EXTENSIONS,
    KB_FILE_TYPE_LABELS: LABELS,
    baseName,
    extensionOf,
    kbFileType,
    kbFileTypeLabel: (type) => LABELS[type] || LABELS.markdown,
    isKbFileName: (name) => Boolean(kbFileType(name)),
    isKbMarkdownName: (name) => kbFileType(name) === "markdown",
  });
});
