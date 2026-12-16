// ODF separates named styles, automatic styles, font-face declarations and
// family defaults. Keep paragraph paint separate from character highlighting.
const ns = {
  style: "urn:oasis:names:tc:opendocument:xmlns:style:1.0",
  svg: "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0",
  fo: "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0",
};
const get = (node, prefix, key) => node?.getAttributeNS(ns[prefix], key) || "";
const elements = (node, key) => Array.from(node?.getElementsByTagNameNS(ns.style, key) || []);
const pointsPerUnit = {pt:1, pc:12, in:72, cm:72/2.54, mm:72/25.4, px:0.75};
function points(value) {
  const match = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(pt|pc|in|cm|mm|px)$/.exec(value);
  if (!match) return null;
  const number = Number(match[1]) * pointsPerUnit[match[2]];
  return Math.abs(number) <= 3000 ? Number(number.toFixed(3)) : null;
}

const genericFonts = new Map(Object.entries({roman:"serif", swiss:"sans-serif", modern:"monospace",
  script:"cursive", decorative:"fantasy", system:"system-ui"}));
const genericNames = new Set(genericFonts.values());
const substitutes = new Map([["Liberation Sans", "Arial"], ["Liberation Serif", "Times New Roman"], ["Liberation Mono", "Courier New"]]);
const fontName = /^[\p{L}\p{M}\p{N} _.'&()+-]{1,80}$/u;
function fontStack(source, generic) {
  const names = source.split(",").slice(0, 4).map(s => s.trim().replace(/^(['"])(.*)\1$/, "$2"))
    .filter(s => fontName.test(s));
  if (substitutes.has(names[0])) names.push(substitutes.get(names[0]));
  const stack = names.map(name => genericNames.has(name) ? name : '"' + name + '"');
  if (genericFonts.has(generic)) stack.push(genericFonts.get(generic));
  return stack.join(", ");
}

const color = /^(?:#[a-f\d]{6}|transparent)$/i;
const length = /^-?\d+(?:\.\d+)?pt$/;
const percent = /^\d+(?:\.\d+)?%$/;
function valid(key, value) {
  if (key === "font-family") return value.length <= 420 && value.split(", ").every(f =>
    (f.startsWith('"') && f.endsWith('"') && fontName.test(f.slice(1, -1))) || genericNames.has(f));
  if (key === "color" || key === "background-color" || key === "text-decoration-color") return color.test(value);
  if (key === "font-weight") return /^(?:bold|normal|[1-9]00)$/.test(value);
  if (key === "font-style") return /^(?:italic|oblique|normal)$/.test(value);
  if (key === "text-decoration") return /^(?:none|underline)$/.test(value);
  if (key === "text-align") return /^(?:left|right|center|justify|start|end)$/.test(value);
  if (key === "font-size" || key === "line-height") return (length.test(value) || percent.test(value)) && parseFloat(value) > 0 && parseFloat(value) <= 1000;
  return /^(?:margin-(?:left|right|bottom|top)|text-indent)$/.test(key) && length.test(value) && Math.abs(parseFloat(value)) <= 3000;
}
function safeRichTextStyle(value = "") {
  return value.split(";").filter(part => {
    const [key, val] = part.split(":");
    return val && part === key + ":" + val && valid(key, val);
  }).join(";");
}

function mergeText(base, local) {
  const text = {...base, ...local};
  if (base["font-size"] && local["font-size"]?.endsWith("%")) {
    const size = parseFloat(base["font-size"]) * parseFloat(local["font-size"]) / 100;
    text["font-size"] = Math.min(1000, Number(size.toFixed(3))) + (base["font-size"].endsWith("%") ? "%" : "pt");
  }
  return text;
}

function odtStyles(documents) {
  const faces = new Map(), common = new Map(), automatic = new Map(), defaults = new Map(), cache = new Map();
  for (const doc of documents) {
    for (const face of elements(doc, "font-face")) faces.set(get(face, "style", "name"), face);
  }
  function properties(node) {
    const block = {}, text = {};
    for (const props of Array.from(node.childNodes).filter(child => child.nodeType === 1)) {
      const isText = props.localName === "text-properties";
      if (!isText && !["paragraph-properties", "table-cell-properties"].includes(props.localName)) continue;
      const target = isText ? text : block;
      const keys = isText ? ["color","background-color","font-weight","font-style","font-size"]
        : ["background-color","text-align","line-height","text-indent","margin-top","margin-bottom","margin-left","margin-right"];
      for (const key of keys) {
        const raw = get(props, "fo", key);
        const pt = points(raw);
        const value = pt === null ? raw : pt + "pt";
        if (value && valid(key, value)) target[key] = value;
      }
      if (!isText) continue;
      const alias = get(props, "style", "font-name");
      const face = faces.get(alias);
      const family = fontStack(get(props, "fo", "font-family") || get(face, "svg", "font-family") || alias,
        get(props, "style", "font-family-generic") || get(face, "style", "font-family-generic"));
      if (family) text["font-family"] = family;
      const underline = get(props, "style", "text-underline-style");
      if (underline) text["text-decoration"] = underline === "none" ? "none" : "underline";
    }
    return {text, block, parent:get(node, "style", "parent-style-name")};
  }
  for (const doc of documents) {
    for (const node of elements(doc, "default-style")) defaults.set(get(node, "style", "family"), properties(node));
    for (const node of elements(doc, "style")) {
      const family = get(node, "style", "family");
      if (!["paragraph", "text", "table-cell"].includes(family)) continue;
      const group = node.parentNode.localName === "automatic-styles" ? automatic : common;
      group.set(family + "/" + get(node, "style", "name"), properties(node));
    }
  }
  function resolve(family, name) {
    const key = family + "/" + name;
    if (cache.has(key)) return cache.get(key);
    const chain = [], visited = new Set();
    let node = automatic.get(key) || common.get(key);
    while (node && !visited.has(node) && chain.length < 128) {
      visited.add(node);
      chain.unshift(node);
      node = node.parent && common.get(family + "/" + node.parent);
    }
    if (defaults.has(family)) chain.unshift(defaults.get(family));
    let text = {};
    const block = {};
    for (const style of chain) {
      Object.assign(block, style.block);
      text = mergeText(text, style.text);
    }
    const result = {block, text};
    cache.set(key, result);
    return result;
  }

  const layouts = documents.flatMap(doc => elements(doc, "page-layout"));
  const master = documents.flatMap(doc => elements(doc, "master-page"))[0];
  const layout = layouts.find(n => get(n, "style", "name") === get(master, "style", "page-layout-name")) || layouts[0];
  const page = elements(layout, "page-layout-properties")[0];
  const pageWidth = Math.max(72, points(get(page, "fo", "page-width")) || 595.28);
  const pageHeight = Math.max(72, points(get(page, "fo", "page-height")) || 841.89);
  const pageColor = get(page, "fo", "background-color");
  const margins = ["top","right","bottom","left"].map(edge => {
    const pt = points(get(page, "fo", "margin-" + edge) || get(page, "fo", "margin")) ?? 56.69;
    const margin = Math.max(0, Math.min(pt, pageWidth * 0.45));
    return 'min(' + margin + 'pt,' + (100 * margin / pageWidth).toFixed(3) + '%)';
  });
  const pageStyle = `--odt-width:${pageWidth}pt;min-height:${pageHeight}pt;padding:${margins.join(" ")}`
    + (/^#[\da-f]{6}$/i.test(pageColor) ? `;background-color:${pageColor}` : "");
  return {resolve, pageStyle};
}
module.exports = {odtStyles, safeRichTextStyle, fontStack, mergeText, points};
