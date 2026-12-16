const { randomBytes } = require("node:crypto");
const { XMLSerializer } = require("@xmldom/xmldom");

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const DRAWING = "http://schemas.openxmlformats.org/drawingml/2006/main";
const themeSlots = {dark1:"dk1", light1:"lt1", dark2:"dk2", light2:"lt2", text1:"dk1",
  background1:"lt1", text2:"dk2", background2:"lt2", hyperlink:"hlink", followedHyperlink:"folHlink"};
const rgb = value => /^[0-9a-f]{6}$/i.test(value || "") ? value : "";
const value = (node, name = "val") => node?.getAttributeNS(WORD, name);

function children(node, name) {
  return Array.from(node?.childNodes || []).filter(child => child.namespaceURI === WORD && child.localName === name);
}
const child = (node, name) => children(node, name)[0];

function automaticText(fill) {
  const [r, g, b] = fill.match(/../g).map(channel => {
    const n = parseInt(channel, 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "000000" : "FFFFFF";
}

function adjustLuminance(base, tint, shade) {
  const isTint = /^[0-9a-f]{2}$/i.test(tint || "");
  if (!isTint && !/^[0-9a-f]{2}$/i.test(shade || "")) return base;
  const factor = parseInt(isTint ? tint : shade, 16) / 255;
  const channels = base.match(/../g).map(pair => parseInt(pair, 16) / 255);
  const light = (Math.min(...channels) + Math.max(...channels)) / 2;
  const target = isTint ? 1 - (1 - light) * factor : light * factor;
  // Change HSL lightness, keeping the hue and saturation of the theme color.
  const scale = light > 0 && light < 1 ? Math.min(target, 1-target) / Math.min(light, 1-light) : 0;
  return channels.map(n => Math.round(255 * (target + (n-light) * scale)).toString(16).padStart(2, "0")).join("");
}

// Mammoth preserves bookmarks through row/column merges and drops them with
// deleted cells. Carry the colors with the cell instead of indexing HTML rows.
async function prepareCellColors(xml, zip, parseXml) {
  if (!/<[\w.-]+:tbl[\s>]/.test(xml)) return {xml};
  const document = parseXml(xml);
  const tables = Array.from(document.getElementsByTagNameNS(WORD, "tbl"));
  const part = async name => {
    const file = zip.file(name);
    return file ? parseXml(await file.async("nodebuffer")) : null;
  };
  const styles = new Map(), palette = new Map();
  const styleDoc = await part("word/styles.xml");
  let defaultStyle;
  for (const style of children(styleDoc?.documentElement, "style")) {
    if (value(style, "type") !== "table") continue;
    const id = value(style, "styleId");
    styles.set(id, style);
    if (["1", "true", "on"].includes(value(style, "default"))) defaultStyle = id;
  }
  const theme = await part("word/theme/theme1.xml");
  const scheme = theme?.getElementsByTagNameNS(DRAWING, "clrScheme")[0];
  for (const slot of Array.from(scheme?.childNodes || [])) {
    const color = Array.from(slot.childNodes || []).find(node => node.nodeType === 1);
    if (color) palette.set(slot.localName, rgb(color.getAttribute("lastClr")) || rgb(color.getAttribute("val")));
  }

  function color(node, literal, themeAttribute) {
    if (!node) return undefined;
    const key = value(node, themeAttribute);
    const base = palette.get(themeSlots[key] || key);
    if (!base) return rgb(value(node, literal));
    const modifier = themeAttribute === "themeFill" ? "themeFill" : "theme";
    return adjustLuminance(base, value(node, modifier + "Tint"), value(node, modifier + "Shade"));
  }
  function shading(properties) {
    const shade = child(properties, "shd");
    if (value(shade) === "nil") return "";
    if (value(shade) === "solid") return color(shade, "color", "themeColor") || color(shade, "fill", "themeFill");
    return color(shade, "fill", "themeFill");
  }
  function applyStyle(colors, style) {
    const fill = shading(child(style, "tcPr")) ?? shading(child(style, "tblPr"));
    const ink = color(child(child(style, "rPr"), "color"), "val", "themeColor");
    if (fill !== undefined) colors.fill = fill;
    if (ink !== undefined) colors.ink = ink;
  }
  const rulesById = new Map();
  function tableRules(id) {
    if (rulesById.has(id)) return rulesById.get(id);
    const chain = [], seen = new Set(), rules = new Map();
    for (let style = styles.get(id); style && !seen.has(style); style = styles.get(value(child(style, "basedOn")))) {
      seen.add(style);
      chain.push(style);
    }
    for (const style of chain.reverse()) {
      for (const region of [style, ...children(style, "tblStylePr")]) {
        const key = region === style ? "wholeTable" : value(region, "type");
        const colors = rules.get(key) || {};
        applyStyle(colors, region);
        rules.set(key, colors);
      }
    }
    rulesById.set(id, rules);
    return rules;
  }

  const prefix = "YAAMCell" + randomBytes(8).toString("hex");
  const markers = [];
  for (const table of tables) {
    const properties = child(table, "tblPr");
    const rules = tableRules(value(child(properties, "tblStyle")) || defaultStyle);
    const look = child(properties, "tblLook");
    const flag = (name, mask) => look?.hasAttributeNS(WORD, name)
      ? ["1", "true", "on"].includes(value(look, name)) : !!(parseInt(value(look), 16) & mask);
    const firstRow = flag("firstRow", 0x20), lastRow = flag("lastRow", 0x40);
    const rows = children(table, "tr");
    const banded = !flag("noHBand", 0x200);
    const tableFill = shading(properties);
    const bandSize = Math.max(1, parseInt(value(child(properties, "tblStyleRowBandSize")), 10) || 1);
    for (const [index, row] of rows.entries()) {
      const base = {...rules.get("wholeTable")};
      const band = index - Number(firstRow);
      if (band >= 0 && banded) Object.assign(base, rules.get(Math.floor(band / bandSize) % 2 ? "band2Horz" : "band1Horz"));
      if (index === 0 && firstRow) Object.assign(base, rules.get("firstRow"));
      if (index === rows.length - 1 && lastRow) Object.assign(base, rules.get("lastRow"));
      for (const cell of children(row, "tc")) {
        const fill = shading(child(cell, "tcPr")) ?? tableFill ?? base.fill;
        const ink = base.ink || (fill && automaticText(fill));
        if (!fill && !ink) continue;
        const css = [fill && "background-color:#" + fill, ink && "color:#" + ink].filter(Boolean).join(";");
        const mark = document.createElementNS(WORD, "w:bookmarkStart");
        mark.setAttributeNS(WORD, "w:name", prefix + markers.length);
        markers.push(css);
        cell.insertBefore(mark, cell.firstChild);
      }
    }
  }
  if (!markers.length) return {xml};
  const marked = new RegExp('(<t[dh]\\b[^>]*?)><a id="' + prefix + '(\\d+)"></a>', 'g');
  return {
    xml: new XMLSerializer().serializeToString(document),
    restore: html => html.replace(marked, (_, cell, index) => cell + ' style="' + markers[index] + '">'),
  };
}

module.exports = {prepareCellColors};
