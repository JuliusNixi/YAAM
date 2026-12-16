// Lossless nbformat v4 editing: preserve unknown fields, metadata and MIME bundles.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMNotebook = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const object = value => value && typeof value === "object" && !Array.isArray(value);
  const multiline = value => typeof value === "string" || (Array.isArray(value) && value.every(line => typeof line === "string"));
  const source = value => Array.isArray(value) ? value.join("") : String(value ?? "");
  function cell(type = "code") {
    return { cell_type: type, id: globalThis.crypto?.randomUUID?.() || `cell-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      metadata: {}, source: [], ...(type === "code" ? { execution_count: null, outputs: [] } : {}) };
  }
  function empty() {
    return { cells: [cell()], metadata: { kernelspec: { name: "python3", display_name: "Python 3", language: "python" },
      language_info: { name: "python" } }, nbformat: 4, nbformat_minor: 5 };
  }
  function parse(text) {
    const data = JSON.parse(text);
    if (!object(data) || data.nbformat !== 4 || !Number.isInteger(data.nbformat_minor) || !object(data.metadata) || !Array.isArray(data.cells) ||
        !data.cells.every(item => object(item) && ["code", "markdown", "raw"].includes(item.cell_type) && object(item.metadata) && multiline(item.source) &&
          (item.cell_type !== "code" || (Array.isArray(item.outputs) && item.outputs.every(object) && (item.execution_count === null || Number.isInteger(item.execution_count)))))) {
      throw new Error("Invalid notebook");
    }
    return data;
  }
  const serialize = data => `${JSON.stringify(data, null, 1)}\n`;
  function setSource(item, text) { item.source = Array.isArray(item.source) ? (text.match(/[^\n]*\n|[^\n]+$/g) || []) : text; }
  function changeType(item, type) {
    if (!["code", "markdown", "raw"].includes(type)) return;
    item.cell_type = type;
    if (type === "code") { delete item.attachments; item.execution_count = null; item.outputs = []; }
    else { delete item.execution_count; delete item.outputs; }
  }
  // Indices refer to the original cells; building a deck never changes nbformat.
  function slides(cells) {
    const types = cells.map(cell => cell.metadata?.slideshow?.slide_type);
    const explicit = types.some(type => ["slide", "subslide", "fragment"].includes(type));
    const deck = [];
    let current, step = 0;
    cells.forEach((cell, index) => {
      const type = types[index];
      if (type === "skip" || type === "notes") return;
      if (!current || !explicit || type === "slide" || type === "subslide") {
        current = { cells: [], steps: 0 }; deck.push(current); step = 0;
      } else if (type === "fragment") step += 1;
      current.cells.push({ index, step }); current.steps = step;
    });
    return deck;
  }
  // Physical pages depend on the viewport, not on the saved slide boundaries.
  // Keep cell order and fragment reveals; an oversized cell gets its own page.
  function fitSlides(deck, heights, capacity, gap = 0) {
    const pages = [];
    let page, used = 0, step = 0;
    for (const slide of deck) {
      let previousStep = 0;
      for (const item of slide.cells) {
        const height = Math.max(1, heights[item.index] || capacity);
        if (!page || used + gap + height > capacity) {
          page = { cells: [], steps: 0 }; pages.push(page); used = 0; step = 0;
        } else if (item.step > previousStep) step += 1;
        page.cells.push({ ...item, step }); page.steps = step;
        used += (page.cells.length > 1 ? gap : 0) + height;
        previousStep = item.step;
      }
    }
    return pages;
  }
  return Object.freeze({ cell, empty, parse, serialize, source, setSource, changeType, slides, fitSlides });
});
