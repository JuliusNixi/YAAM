(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMPreviewStyle = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  function safeStyle(value) {
    if (typeof value !== "string" || value.length > 300) return "";
    const allowed = [];
    for (const part of value.split(";")) {
      const split = part.indexOf(":");
      if (split <= 0) continue;
      const name = part.slice(0, split).trim().toLowerCase();
      const styleValue = part.slice(split + 1).trim();
      if ((name === "color" || name === "background-color") && /^#[0-9a-fA-F]{6}$/.test(styleValue)) allowed.push(`${name}:${styleValue}`);
      else if (name === "font-weight" && /^(?:bold|[1-9]00)$/.test(styleValue)) allowed.push(`${name}:${styleValue}`);
      else if (name === "font-style" && styleValue === "italic") allowed.push("font-style:italic");
      else if (name === "text-decoration" && styleValue === "underline") allowed.push("text-decoration:underline");
      else if (name === "text-align" && /^(?:left|center|right|justify)$/.test(styleValue)) allowed.push(`text-align:${styleValue}`);
      else if (name === "vertical-align" && /^(?:top|middle|bottom)$/.test(styleValue)) allowed.push(`vertical-align:${styleValue}`);
      else if (name === "font-size" && /^\d+(?:\.\d+)?pt$/.test(styleValue)) {
        const size = Number.parseFloat(styleValue);
        if (size >= 6 && size <= 96) allowed.push(`font-size:${styleValue}`);
      }
    }
    return allowed.join(";");
  }

  function cellModel(value) {
    if (typeof value === "string") return { text: value, style: "" };
    if (!value || typeof value !== "object" || typeof value.text !== "string") return null;
    if (value.style != null && typeof value.style !== "string") return null;
    if (Object.keys(value).some(key => key !== "text" && key !== "style")) return null;
    return { text: value.text, style: safeStyle(value.style || "") };
  }

  // Used inside the isolated Office viewer and the inline chat frame.
  const odtPageCss = `
    :root{background:#e8eaed;color-scheme:light}
    body{margin:0;padding:0;max-width:none;color:#000;font:12pt/normal "Times New Roman",serif}
    article{box-sizing:border-box;width:var(--odt-width);max-width:100%;margin:0 auto;background:white;overflow-wrap:anywhere;display:flow-root}
    article :is(p,h1,h2,h3,h4,h5,h6){margin:0;background:transparent;white-space:pre-wrap}
    article img{max-width:100%;height:auto;vertical-align:bottom}
    article table{border-collapse:collapse;max-width:100%}article td,article th{vertical-align:top}
  `;
  function pptxCss(mode) {
    const fit = mode === "dialog" ? "min(100%, calc((100vh - 16px) * var(--pptx-ratio)))" : "100%";
    return `
      :root{color-scheme:light;background:#e8eaed}
      body{margin:0;padding:${mode === "thumbnail" ? "0" : "8px"};color:#000;font:16px/normal Arial,sans-serif}
      article{width:${fit};margin:auto}
      article>section,article>.YAAM-slide{position:relative;container-type:inline-size;overflow:hidden;padding:0;border:0;margin:0 0 8px}
      section div{position:absolute;box-sizing:border-box;overflow:hidden}
      section p{margin:0;white-space:pre-wrap;overflow-wrap:break-word;font-size:1.875cqw;line-height:1.1;flex:none}
      section img{display:block;max-width:none;max-height:none}
      section table{border-collapse:collapse;table-layout:fixed;width:100%;height:100%}
      section td{border:1px solid #999;padding:0;vertical-align:middle}
      ${mode === "thumbnail" ? ":root{overflow:hidden}article>section~*{display:none}" : ""}
    `;
  }
  function rtfCss(article, dark, thumbnail = false) {
    if (typeof article === "string") {
      // The codec places document metadata on the opening article tag.
      const template = document.createElement("template");
      template.innerHTML = article.slice(0, article.indexOf(">") + 1);
      article = template.content.firstElementChild;
    }
    if (article?.hasAttribute("data-light-paper")) dark = false;
    let faces = [];
    try { faces = JSON.parse(article?.dataset.rtfFonts || "[]"); } catch { /* Older previews have no font table. */ }
    const rules = [];
    if (Array.isArray(faces)) for (const entry of faces) {
      if (!Array.isArray(entry)) continue;
      const [id, name] = entry;
      if (!Number.isInteger(id) || id < 0 || id >= 65536 || typeof name !== "string" ||
          !/^[\p{L}\p{M}\p{N} _.'&()+-]{1,80}$/u.test(name)) continue;
      rules.push(`@font-face{font-family:"YAAM RTF ${id}";src:local("${name}")}`);
    }
    return `
      ${rules.join("\n")}
      :root{color-scheme:${dark ? "dark" : "light"};background:${dark ? "#1e1e1e" : "#fff"}}
      body{margin:0;padding:4px 6px;font:12pt/normal "Times New Roman",serif;color:${dark ? "#fff" : "#000"};overflow-wrap:anywhere}
      article p{margin:0;background:transparent;white-space:pre-wrap}
      ${thumbnail ? ":root{overflow:hidden}body{zoom:.7}" : ""}
    `;
  }
  return Object.freeze({ safeStyle, cellModel, odtPageCss, rtfCss, pptxCss });
});
