#!/usr/bin/env node
/* Post-build step for src/renderer/styles.css (see "build:css").
 *
 * A single `:has()` selector whose subject is universal — `X:has(...) > :nth-child(2)`,
 * `X:has(...) ::placeholder`, `X:has(...) *` — makes Chromium recalculate the
 * style of a large part of the document after every node inserted or removed
 * anywhere: about 20-45 ms per DOM change with a long chat open (typing in the
 * composer, streaming, opening chats, notebook cells). The same holds for a
 * ::placeholder of a :has() subject. daisyUI ships a few of these for
 * component variants YAAM never uses (toggles with icon children,
 * placeholders of wrapped disabled inputs). Only such selectors are dropped;
 * every other rule, and every other selector of the same rule, is unchanged.
 *
 * Usage: node scripts/css-optimize.js <file.css> [--check]
 *   --check  report what would be removed, without writing.
 */
const fs = require("node:fs");

// Splits on top-level commas (outside parentheses, brackets and strings).
function splitList(text) {
  const parts = [];
  let depth = 0, quote = "", start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === "," && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
    else if (c === "\\") i++;
  }
  parts.push(text.slice(start));
  return parts;
}

// The last compound selector (after the last top-level combinator).
function subject(selector) {
  let depth = 0, quote = "", cut = 0;
  const text = selector.trim();
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
    if (c === "\\") { i++; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (depth === 0 && (c === " " || c === ">" || c === "+" || c === "~" || c === "\n" || c === "\t")) cut = i + 1;
  }
  return text.slice(cut).trim();
}

// True when a compound has no type, class, id or attribute: `*`,
// `:nth-child(3)`, `::placeholder`, `:is(input)` is not universal.
function universal(compound) {
  if (!compound || compound === "*") return true;
  let depth = 0;
  for (let i = 0; i < compound.length; i++) {
    const c = compound[i];
    if (c === "\\") { i++; continue; }
    if (c === "(") { depth++; continue; }
    if (c === ")") { depth--; continue; }
    if (depth) continue;
    if (c === "." || c === "#" || c === "[" || c === "&") return false;
    if (c === ":") {
      // Pseudo-classes like :is()/:where() may carry a real filter.
      const name = /^::?([a-z-]+)/i.exec(compound.slice(i))?.[1]?.toLowerCase();
      if (["is", "where", "not", "has"].includes(name)) return false;
      while (compound[i + 1] === ":") i++;
      continue;
    }
    if (/[a-z]/i.test(c) && (i === 0 || compound[i - 1] === "*")) return false; // a type selector
  }
  return true;
}

// ::placeholder on a :has() subject (`.input:has(> input[disabled])::placeholder`)
// was measured as costly as a universal subject; ::before/::after are not.
function expensive(selector) {
  if (!selector.includes(":has(")) return false;
  const last = subject(selector);
  return universal(last) || /::placeholder\b/i.test(last);
}

function optimize(css) {
  const removed = [];
  let out = "", i = 0, preludeStart = 0, quote = "";
  // Copy the stylesheet, rewriting each block prelude that contains :has().
  const skipBlock = from => { // from: index of "{"; returns index after its "}"
    let depth = 0, q = "";
    for (let j = from; j < css.length; j++) {
      const c = css[j];
      if (q) { if (c === "\\") j++; else if (c === q) q = ""; continue; }
      if (c === "/" && css[j + 1] === "*") { j = css.indexOf("*/", j + 2) + 1; if (j === 0) return css.length; continue; }
      if (c === '"' || c === "'") q = c;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) return j + 1;
    }
    return css.length;
  };
  while (i < css.length) {
    const c = css[i];
    if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; i++; continue; }
    if (c === "/" && css[i + 1] === "*") { const end = css.indexOf("*/", i + 2); i = end < 0 ? css.length : end + 2; continue; }
    if (c === '"' || c === "'") { quote = c; i++; continue; }
    if (c === ";" || c === "}") { out += css.slice(preludeStart, i + 1); i++; preludeStart = i; continue; }
    if (c === "{") {
      const prelude = css.slice(preludeStart, i);
      const trimmed = prelude.trim();
      if (!trimmed.startsWith("@") && trimmed.includes(":has(")) {
        const selectors = splitList(prelude);
        const kept = selectors.filter(selector => !expensive(selector));
        if (kept.length !== selectors.length) {
          removed.push(...selectors.filter(expensive).map(selector => selector.trim()));
          if (!kept.length) { i = skipBlock(i); preludeStart = i; continue; }
          const leading = prelude.match(/^\s*/)[0];
          out += leading + kept.map(selector => selector.trim()).join(", ") + " {";
          i++; preludeStart = i; continue;
        }
      }
      out += css.slice(preludeStart, i + 1); i++; preludeStart = i; continue;
    }
    i++;
  }
  out += css.slice(preludeStart);
  return { css: out, removed };
}

module.exports = { optimize, expensive, subject, universal };

if (require.main === module) {
  const [file, flag] = process.argv.slice(2);
  if (!file) { console.error("Usage: node scripts/css-optimize.js <file.css> [--check]"); process.exit(2); }
  const source = fs.readFileSync(file, "utf8");
  const { css, removed } = optimize(source);
  const opens = text => (text.match(/{/g) || []).length - (text.match(/}/g) || []).length;
  if (opens(css) !== 0) { console.error("css-optimize: unbalanced output, file left unchanged"); process.exit(1); }
  if (flag === "--check") { for (const selector of removed) console.log(selector); }
  else if (css !== source) fs.writeFileSync(file, css);
  console.log(`css-optimize: removed ${removed.length} universal-subject :has() selector(s)`);
}
