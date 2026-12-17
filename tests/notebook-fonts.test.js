const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const fixture = require('./fixtures/notebook-fonts.json');
const context = vm.createContext({ katex: require('../src/renderer/vendor/katex/katex.min.js') });
context.window = context;
vm.runInContext(fs.readFileSync(require.resolve('../engine/rendering/markdown.js'), 'utf8'), context);
const render = (source, options = {}) => context.renderMarkdown(source, { htmlFonts: true, htmlLinks: true, notebookMath: true, ...options });
const dom = html => new JSDOM(html).window.document;

test('the OCaml screenshot renders red text, a heading, lists and emphasis', () => {
  const document = dom(render(fixture.source));
  assert.equal(document.querySelector('h1').textContent, fixture.title);
  assert.deepEqual([...document.querySelectorAll('span[style]')].map(e => [e.textContent, e.style.color]), [[fixture.title, 'red'], ['cuore funzionale', 'red']]);
  assert.equal(document.querySelectorAll('li').length, 2);
  assert.equal(document.querySelector('em').textContent, 'espressione di scelta condizionale');
  assert.equal(document.querySelector('code').textContent, 'if');
  assert.equal(document.querySelector('strong').textContent, 'ricorsione');
  assert.doesNotMatch(document.body.textContent, /<\/?font/);
});

test('font colors accept quoted, unquoted, uppercase, named and hex forms with Unicode', () => {
  for (const color of ['red', 'darkblue', '#f00', '#aabbcc', '#abcd', '#11223344']) {
    for (const value of [color, `"${color}"`, `'${color}'`]) {
      const document = dom(render(`<FONT COLOR=${value}>caffè λ → **OCaml**</FONT>`));
      assert.equal(document.querySelector('span').getAttribute('style'), `color:${color}`);
      assert.equal(document.querySelector('strong').textContent, 'OCaml');
      assert.equal(document.body.textContent, 'caffè λ → OCaml');
    }
  }
});

test('nested colors preserve Markdown, links and formula evaluation order', () => {
  const document = dom(render('$\\newcommand{\\label}{FIRST}$ <font color=red>$\\label$ <font color=blue>**inner**</font> `</font>` <a href="https://example.org">link</a> $\\renewcommand{\\label}{LAST}$</font> $\\label$'));
  assert.deepEqual([...document.querySelectorAll('.katex')].map(e => e.textContent).filter(Boolean), ['FIRST', 'LAST']);
  assert.equal(document.querySelector('span[style="color:blue"] strong').textContent, 'inner');
  assert.equal(document.querySelector('code').textContent, '</font>');
  assert.equal(document.querySelector('a').getAttribute('href'), 'https://example.org');
  assert.equal(document.querySelector('span[style="color:red"]').querySelectorAll('.katex').length, 2);
});

test('code and escaped font examples stay literal and other Markdown consumers opt out', () => {
  const source = '<font color="red">caffè</font>';
  for (const text of ['`' + source + '`', '```html\n' + source + '\n```', '    ' + source]) {
    const document = dom(render(text));
    assert.equal(document.querySelector('code').textContent, source);
    assert.equal(document.querySelector('span[style]'), null);
  }
  for (const html of [render('\\' + source), render('&lt;font color="red"&gt;caffè&lt;/font&gt;'), context.renderMarkdown(source), render(source, { htmlFonts: false })]) {
    const document = dom(html);
    assert.equal(document.body.textContent, source);
    assert.equal(document.querySelector('span[style]'), null);
  }
});

test('font markup never imports event handlers, CSS injection or active HTML', () => {
  for (const color of ['red;position:fixed', 'url(https://example.org/x)', 'var(--x)', 'expression(alert(1))', 'red&quot; onclick=&quot;alert(1)', '#ggg']) {
    const document = dom(render(`<font color="${color}" onmouseover="alert(1)" style="position:fixed" id="app">safe</font>`));
    assert.equal(document.body.textContent, 'safe');
    assert.equal(document.querySelector('span').attributes.length, 0);
  }
  const document = dom(render('<font color=red onmouseover="alert(1)" style="position:fixed"><script>alert(1)</script><img src=x onerror="alert(1)">safe</font>'));
  assert.equal(document.querySelector('script, img, [onmouseover], [onerror]'), null);
  assert.equal(document.querySelector('span').getAttribute('style'), 'color:red');
  assert.match(document.body.textContent, /safe/);
});

test('unclosed and cross-paragraph font tags cannot color following blocks', () => {
  for (const source of ['<font color=red>unclosed\n\n# Next', '<font color=red>first\n\nsecond</font>\n\n# Next']) {
    const document = dom(render(source));
    assert.equal(document.querySelector('span[style]'), null);
    assert.equal(document.querySelector('h1').textContent, 'Next');
  }
});
