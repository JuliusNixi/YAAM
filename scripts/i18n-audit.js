// Catalog checks use syntax trees: comments/tests never keep obsolete UI keys alive.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const acorn = require('acorn');
const { JSDOM } = require('jsdom');
const ROOT = path.resolve(__dirname, '..');
function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.name.startsWith('.') || ['vendor', '__pycache__', 'node_modules'].includes(entry.name) ? []
      : entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
}
function visit(node, fn, parent) {
  if (!node || typeof node !== 'object') return;
  if (node.type) fn(node, parent);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc') continue;
    if (Array.isArray(value)) value.forEach(child => visit(child, fn, node));
    else if (value && typeof value === 'object') visit(value, fn, node);
  }
}
// Test operands and property names are protocol values, not labels.
function alternatives(node) {
  if (!node) return [];
  if (node.type === 'Literal' && typeof node.value === 'string') return [node.value];
  if (node.type === 'TemplateLiteral' && !node.expressions.length) return [node.quasis[0].value.cooked];
  if (node.type === 'ConditionalExpression') return [...alternatives(node.consequent), ...alternatives(node.alternate)];
  if (node.type === 'LogicalExpression') return [...alternatives(node.left), ...alternatives(node.right)];
  if (node.type === 'MemberExpression' && node.object.type === 'ObjectExpression') return node.object.properties.flatMap(p => alternatives(p.value));
  return [];
}
function diagnosticKeys(node) {
  if (node?.type === 'TemplateLiteral') return [node.quasis.map((q, i) =>
    q.value.cooked + (i < node.expressions.length ? '{' + (node.expressions[i].name || 'value' + (i + 1)) + '}' : '')).join('')];
  if (node?.type !== 'BinaryExpression' || node.operator !== '+') return alternatives(node);
  let count = 0;
  function part(expr) {
    if (expr.type === 'BinaryExpression' && expr.operator === '+') return part(expr.left) + part(expr.right);
    if (typeof expr.value === 'string') return expr.value;
    count++;
    return '{' + (expr.name || expr.property?.name || 'value' + count) + '}';
  }
  return [part(node)];
}
const { placeholders } = require('../src/shared/i18n-message');
function inspectSources(root = ROOT) {
  const references = [], values = new Set(), hardcoded = [], inspirationKeys = [], thinkingKeys = [];
  const record = (file, line, key) => { if (key) references.push({ file, line, key }); };
  const technical = /^(?:YAAM|HEAD|Git|Markdown|Electron|TailwindCSS, daisyUI|Icons8|Google Antigravity|Qwen|Aa|ab|SKILLS|Ctrl\+Enter|v\. [\d.]+ \(alpha\))$/;
  const visible = value => /[A-Za-z]/.test(value) && !technical.test(value.trim().replace(/^:\s*/, '')) && !value.includes('YAAM_DYNAMIC_');
  function html(source, file, { fragment = false, scripts = false } = {}) {
    const dom = fragment ? null : new JSDOM(source);
    const document = dom ? dom.window.document : JSDOM.fragment(source);
    function inspect(container) {
      for (const el of container.querySelectorAll('*')) {
        if (el.tagName === 'TEMPLATE') inspect(el.content);
        if (scripts && el.tagName === 'SCRIPT' && !el.src && !el.type)
          javascript(el.textContent, file, true);
        if (!fragment && file.endsWith('.html') && el.hasAttribute('data-i18n') && el.textContent.trim())
          hardcoded.push({ file, kind: 'text beside data-i18n', key: el.textContent.trim(), id: el.id });
        for (const attribute of el.attributes) {
          const { name, value } = attribute;
          if (/^data-i18n(?:-(?:aria|title|placeholder|alt|tip))?$/.test(name) && !value.includes('YAAM_DYNAMIC_')) record(file, 0, value);
          else if (['aria-label', 'title', 'placeholder', 'alt', 'data-tip'].includes(name) && visible(value)) {
            const suffix = { 'aria-label': 'aria', title: 'title', placeholder: 'placeholder', alt: 'alt', 'data-tip': 'tip' }[name];
            if (!fragment && file.endsWith('.html') && (el.hasAttribute('data-i18n-' + suffix)
                || name === 'title' && el.hasAttribute('data-i18n-aria')))
              hardcoded.push({ file, kind: name + ' beside data-i18n', key: value, id: el.id });
            else if (!el.hasAttribute('data-i18n-' + suffix) && !(['title', 'aria-label'].includes(name) && el.hasAttribute('data-i18n-aria')))
              hardcoded.push({ file, kind: name, key: value, id: el.id });
          }
        }
        if (el.closest('script, style, [data-i18n], [data-i18n-code], [data-i18n-dynamic]')) continue;
        for (const child of el.childNodes) if (child.nodeType === 3) {
          const value = child.textContent.trim();
          if (visible(value)) hardcoded.push({ file, kind: 'text', key: value, id: el.id });
        }
      }
    }
    inspect(document); dom?.window.close();
  }
  function javascript(source, relative, ui) {
    const tree = acorn.parse(source, { ecmaVersion: 'latest', locations: true, allowReturnOutsideFunction: true });
    const aliases = new Set(['t', 'translate', 'localized', 'tr']);
    if (/const text\s*=.*typeof t/.test(source)) aliases.add('text');
    visit(tree, node => {
      const value = node.type === 'TemplateLiteral' ? node.quasis.map(q => q.value.cooked).join('YAAM_DYNAMIC_') : node.value;
      if (typeof value === 'string') {
        values.add(value);
        if ((ui || relative.startsWith('engine/rendering/')) && /^\s*<[a-z][\w-]*(?:\s|>)/i.test(value) && value.includes('>'))
          html(value, relative, { fragment: true });
      }
      if (node.type === 'NewExpression' && /^(?:Error|TypeError|RangeError)$/.test(node.callee.name)) {
        const arg = node.arguments[0];
        const keys = diagnosticKeys(arg);
        for (const key of keys) {
          if (/[a-zA-Z].*\s+.*[a-zA-Z]/.test(key.trim())) record(relative, node.loc.start.line, key.trim());
        }
      }
      if (node.type === 'CallExpression' && ['fail', 'failure'].includes(node.callee.name)) {
        for (const arg of node.arguments.slice(0, 2)) for (const key of diagnosticKeys(arg))
          if (/[a-zA-Z].*\s+.*[a-zA-Z]/.test(key)) record(relative, node.loc.start.line, key);
      }
      if (node.type === 'Property' && node.key.name === 'buttons' && node.value.type === 'ArrayExpression') {
        for (const button of node.value.elements) for (const key of alternatives(button))
          hardcoded.push({ file: relative, line: node.loc.start.line, kind: 'dialog button', key });
      }
      if (node.type === 'CallExpression') {
        const name = node.callee.name || node.callee.property?.name;
        if (name === 'option' && relative === 'src/shared/chat-permissions.js') {
          for (const arg of node.arguments.slice(1, 3)) for (const key of alternatives(arg)) record(relative, node.loc.start.line, key);
        }
        const count = ['showError', 'confirm'].includes(name) ? 2 : aliases.has(name) || name === 'showChatError' ? 1 : 0;
        for (let i = 0; i < count; i++) for (const key of alternatives(node.arguments[i])) record(relative, node.loc.start.line, key);
      }
      if (node.type === 'Property' && ['errorKey', 'messageKey', 'timeoutKey', 'noticeKey', 'detail', 'error'].includes(node.key.name || node.key.value))
        for (const key of diagnosticKeys(node.value)) {
          if ((node.key.name || node.key.value) !== 'error' || /[a-zA-Z].*\s+.*[a-zA-Z]/.test(key)) record(relative, node.loc.start.line, key);
        }
      if (node.type === 'VariableDeclarator' && ['YAAM_RENDER_LABEL_KEYS', 'inspirationKeys', 'thinkingPhraseKeys'].includes(node.id.name) && node.init?.type === 'ArrayExpression')
        for (const el of node.init.elements) for (const key of alternatives(el)) {
          record(relative, node.loc.start.line, key);
          if (node.id.name === 'inspirationKeys') inspirationKeys.push(key);
          if (node.id.name === 'thinkingPhraseKeys') thinkingKeys.push(key);
        }
      if (node.type === 'AssignmentExpression' && node.left.object?.property?.name === 'dataset' && /^i18n(?:Aria|Title|Placeholder|Alt|Tip)?$/.test(node.left.property?.name))
        for (const key of alternatives(node.right)) record(relative, node.loc.start.line, key);
      if (node.type === 'CallExpression' && node.callee.property?.name === 'setAttribute') {
        const [attribute, value] = node.arguments;
        if (['aria-label', 'title', 'placeholder', 'alt', 'data-tip'].includes(attribute?.value))
          for (const key of alternatives(value)) if (visible(key)) hardcoded.push({ file: relative, line: node.loc.start.line, kind: attribute.value, key });
        if (/^data-i18n(?:-(?:aria|title|placeholder|alt|tip))?$/.test(attribute?.value))
          for (const key of alternatives(value)) record(relative, node.loc.start.line, key);
      }
      if (ui && node.type === 'AssignmentExpression' && ['textContent', 'innerText', 'title', 'placeholder'].includes(node.left.property?.name))
        for (const key of alternatives(node.right)) if (visible(key) && !(node.right.type === "ConditionalExpression" && node.right.consequent.type === "CallExpression" && aliases.has(node.right.consequent.callee.name) && alternatives(node.right.consequent.arguments[0]).includes(key))) hardcoded.push({ file: relative, line: node.loc.start.line, kind: node.left.property.name, key });
    });
  }
  for (const file of [...files(path.join(root, 'src')), ...files(path.join(root, 'engine'))]) {
    if (!/\.(js|cjs|html)$/.test(file)) continue;
    const relative = path.relative(root, file), source = fs.readFileSync(file, 'utf8');
    if (file.endsWith('.html')) html(source, relative, { scripts: true });
    else javascript(source, relative, relative.startsWith('src/renderer/'));
  }
  const python = spawnSync('python3', [path.join(root, 'scripts/i18n-python-keys.py')], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (python.status !== 0) throw new Error(python.stderr || 'Python catalog extraction failed');
  const extracted = JSON.parse(python.stdout);
  for (const page of extracted.pages) {
    const source = page.source.replace(/\[\[(?:text|js):[^\]\n]+\]\]|__[A-Z][A-Z_]*__/g, 'YAAM_DYNAMIC_');
    html(source.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ''), page.file, { scripts: true });
  }
  extracted.values.forEach(value => values.add(value)); references.push(...extracted.references);
  return { references, values, hardcoded, inspirationKeys, thinkingKeys };
}
// JSON.parse keeps only the last occurrence of a repeated property.
function readCatalog(file, errors) {
  const source = fs.readFileSync(file, 'utf8');
  const catalog = JSON.parse(source);
  visit(acorn.parseExpressionAt(source, 0, { ecmaVersion: 'latest' }), node => {
    if (node.type !== 'ObjectExpression') return;
    const seen = new Set();
    for (const property of node.properties) {
      const key = property.key.value;
      if (seen.has(key)) errors.push(`${path.basename(file)}: duplicate JSON key: ${key}`);
      seen.add(key);
    }
  });
  return catalog;
}
function audit({ home, langDir } = {}) {
  const scheme = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/i18n/scheme.json'), 'utf8'));
  const errors = [];
  const defaults = readCatalog(path.join(ROOT, 'src/i18n/default-translations.json'), errors);
  const keys = new Set(scheme), sources = inspectSources();
  if (keys.size !== scheme.length) errors.push('Duplicate schema keys');
  for (const id of ['en', 'it']) if (!Object.hasOwn(defaults, id)) errors.push('Missing bundled catalog: ' + id);
  function checkTable(language, catalog = {}) {
    const groups = Object.keys(catalog);
    if (JSON.stringify(groups) !== JSON.stringify(Object.keys(defaults.en || {})))
      errors.push(`${language}: catalog groups/order differ from bundled English`);
    const labels = [];
    const table = new Map();
    for (const group of groups) {
      const entries = catalog[group];
      if (!entries || typeof entries !== 'object' || Array.isArray(entries) || !Object.keys(entries).length) {
        errors.push(`${language}: invalid or empty translation group: ${group}`);
        continue;
      }
      const groupKeys = Object.keys(entries);
      if (JSON.stringify(groupKeys) !== JSON.stringify(Object.keys(defaults.en?.[group] || {})))
        errors.push(`${language}: translation keys/order differ in group ${group}`);
      for (const key of groupKeys) {
        if (table.has(key)) errors.push(`${language}: duplicate translation key: ${key}`);
        table.set(key, entries[key]);
        labels.push(key);
      }
    }
    if (groups.at(-1) !== 'chat_inspiration' || !sources.inspirationKeys.length ||
        JSON.stringify(Object.keys(catalog.chat_inspiration || {})) !== JSON.stringify(sources.inspirationKeys))
      errors.push(`${language}: chat_inspiration must be last and contain all new-chat phrases in order`);
    if (!sources.thinkingKeys.length ||
        JSON.stringify(Object.keys(catalog.chat_thinking || {})) !== JSON.stringify(sources.thinkingKeys))
      errors.push(`${language}: chat_thinking must contain all the phrases of a running answer in order`);
    if (JSON.stringify(labels) !== JSON.stringify(scheme)) errors.push(`${language}: catalog keys/order differ from schema`);
    for (const key of scheme) {
      const value = table.get(key);
      if (typeof value !== 'string' || !value.trim()) errors.push(`${language}: empty/missing ${key}`);
      else if (JSON.stringify(placeholders(key)) !== JSON.stringify(placeholders(value))) errors.push(`${language}: placeholder mismatch: ${key}`);
    }
  }
  for (const [language, table] of Object.entries(defaults)) checkTable(language, table);
  const templateShape = key => key.replace(/\{\{\w+\}\}|\{\w+\}/g, '{}');
  const shapes = new Set(scheme.filter(key => key.includes('{')).map(templateShape));
  for (const ref of sources.references) if (!keys.has(ref.key) && !(ref.diagnostic && shapes.has(templateShape(ref.key)))) errors.push(`${ref.file}:${ref.line}: missing key: ${ref.key}`);
  for (const row of sources.hardcoded) errors.push(`${row.file}:${row.line || row.id || 0}: hardcoded ${row.kind}: ${row.key}`);
  const referenced = new Set(sources.references.map(ref => ref.key));
  for (const key of scheme) if (!sources.values.has(key) && !referenced.has(key)) errors.push(`Unused key: ${key}`);
  if (home || langDir) {
    const dir = langDir || path.join(home, '.YAAM/lang');
    if (JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, 'scheme.json'), 'utf8'))) !== JSON.stringify(scheme)) errors.push('Installed schema differs from bundled schema');
    const installed = fs.readdirSync(dir);
    for (const id of ['en', 'it']) if (!installed.includes(id + '.json')) errors.push('Missing installed catalog: ' + id);
    for (const file of installed.filter(name => name.endsWith('.json') && name !== 'scheme.json')) {
      const table = readCatalog(path.join(dir, file), errors).translations;
      checkTable(file, table || {});
    }
  }
  return { keys: scheme.length, references: sources.references.length, errors: [...new Set(errors)] };
}
if (require.main === module) {
  const at = process.argv.indexOf('--home');
  const languageAt = process.argv.indexOf('--lang-dir');
  const result = audit({ home: at >= 0 ? process.argv[at + 1] : undefined, langDir: languageAt >= 0 ? process.argv[languageAt + 1] : undefined });
  console.log(JSON.stringify(result, null, 2)); process.exitCode = result.errors.length ? 1 : 0;
}
module.exports = { audit, inspectSources, placeholders, alternatives };
