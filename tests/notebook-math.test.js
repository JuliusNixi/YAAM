const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const fixture = require('./fixtures/notebook-math.json');
const context = vm.createContext({ katex: require('../src/renderer/vendor/katex/katex.min.js') });
context.window = context;
vm.runInContext(fs.readFileSync(require.resolve('../engine/rendering/markdown.js'), 'utf8'), context);
const render = (source, mathPreamble = []) => context.renderMarkdown(source, { notebookMath: true, mathPreamble });
const dom = html => new JSDOM(html).window.document;
const clean = html => assert.doesNotMatch(html, /katex-error|katex-fallback|color:(?:#cc0000|red)/);

test('the OCaml definition renders its label, local macro and text boxes', () => {
  const html = render(fixture.definition), document = dom(html);
  clean(html);
  assert.equal(document.querySelector('strong').textContent, 'Definizione [Encoding λ-calcolo in OCaml].');
  assert.match(document.querySelector('.katex-display').textContent, /fun/);
  assert.match(document.querySelector('.katex-display').textContent, /->/);
  assert.doesNotMatch(document.body.textContent, /\\encode|\\mbox|\*\*/);
  assert.ok([...document.querySelectorAll('[data-latex]')].some(el => el.dataset.latex.includes('\\encode{n}')));
});

test('later cells receive definitions even when rendered first or repeatedly', () => {
  for (const source of [fixture.steps, fixture.uses, fixture.definition, fixture.steps]) {
    const preamble = source === fixture.definition ? [] : [fixture.definition];
    clean(render(source, preamble));
  }
  assert.match(render('$\\encode{x}$'), /color:#cc0000/);
  assert.match(context.renderMarkdown('$\\encode{x}$'), /color:#cc0000/);
});

test('editing, removing and reordering definitions rebuilds their scope from source', () => {
  const first = String.raw`$\newcommand{\label}{FIRST}$`;
  const second = String.raw`$\renewcommand{\label}{SECOND}$`;
  assert.equal(dom(render('$\\label$', [first])).body.textContent, 'FIRST');
  assert.equal(dom(render('$\\label$', [first, second])).body.textContent, 'SECOND');
  assert.equal(dom(render('$\\label$', [first.replace('FIRST', 'EDITED')])).body.textContent, 'EDITED');
  assert.match(render('$\\label$', []), /color:#cc0000/);
});

test('code examples and nested groups never export notebook definitions', () => {
  for (const preamble of [
    '`$\\newcommand{\\hidden}{BAD}$`',
    '```ocaml\n$\\newcommand{\\hidden}{BAD}$\n```',
    '    $\\newcommand{\\hidden}{BAD}$',
    '${\\newcommand{\\hidden}{BAD}}$',
  ]) assert.match(render('$\\hidden$', [preamble]), /color:#cc0000/);
  const literal = dom(render('`\\mbox{a} \\[literal\\]`')).querySelector('code');
  assert.equal(literal.textContent, '\\mbox{a} \\[literal\\]');
});

test('ordinary display delimiters still work and KaTeX trust and expansion limits remain enforced', () => {
  for (const source of [String.raw`\[x^2\]`, '\\[\nx^2\n\\]', String.raw`\(x^2\)`, '$$x^2$$']) {
    const html = render(source); clean(html); assert.match(html, /class="katex/);
  }
  const unsafe = render(String.raw`$\attack$`, [String.raw`$\newcommand{\attack}{\href{javascript:alert(1)}{x}}$`]);
  assert.doesNotMatch(unsafe, /href="javascript:/);
  assert.match(render(String.raw`$\loop$`, [String.raw`$\def\loop{\loop}$`]), /katex-error/);
  clean(render('$\\mbox{<script> \\& caffè λ}$'));
  assert.doesNotMatch(render('$\\mbox{<script>}$'), /<script>/);
});
