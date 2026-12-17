const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

function fixture(t, html) {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  for (const name of ['chat-mention-matching', 'chat-mentions']) {
    dom.window.eval(fs.readFileSync(path.join(__dirname, '../src/renderer/js', name + '.js'), 'utf8'));
  }
  const document = dom.window.document;
  return { document, api: dom.window.YAAMChatMentions, root: document.body };
}
const contact = name => [{kind:'chat',chatId:'cow-id',path:'chat:cow-id',name,aliases:['cow','mucca'],available:true,color:'#123456'}];

test('translated tags preserve IDs, formatting and source selections across repeated locale changes', t => {
  const { document, api, root } = fixture(t, '<p>Leggi @<strong>mucca</strong> e @mucca.</p>');
  const strong = root.querySelector('strong');
  for (const name of ['cow','mucca','cow']) {
    api.highlight(root, contact(name));
    assert.equal(root.textContent, `Leggi @${name} e @${name}.`);
    assert.equal(root.querySelector('strong'), strong);
    assert.ok([...root.querySelectorAll('mark')].every(mark => mark.dataset.chatId === 'cow-id'));
    const range = document.createRange();range.selectNodeContents(root.querySelector('p'));
    assert.equal((api.sourceRange(range) || range).toString(), 'Leggi @mucca e @mucca.');
  }
  const range = document.createRange(), mark = root.querySelector('strong mark');
  range.selectNodeContents(mark.firstChild);
  assert.equal(api.sourceRange(range).toString(), 'mucca');
  const final = [...root.querySelectorAll('mark')].at(-1);
  range.setStart(final.firstChild, 1);range.setEnd(final.firstChild, 4);
  assert.equal(api.sourceRange(range).toString(), 'mucca');
  assert.equal(range.toString(), 'cow');
});

test('localization keeps code, links, attachment tags and textarea mirrors literal where required', t => {
  const { document, api, root } = fixture(t,
    '<p><a href="https://example.invalid/@mucca">@mucca</a></p><pre><code>@mucca</code></pre><textarea>@mucca</textarea><div id="mirror"></div>');
  api.highlight(root, contact('cow'));
  assert.equal(root.querySelector('a').textContent, '@cow');
  assert.equal(root.querySelector('a').getAttribute('href'), 'https://example.invalid/@mucca');
  assert.equal(root.querySelector('code').textContent, '@mucca');
  assert.equal(root.querySelector('textarea').value, '@mucca');
  const mirror = document.getElementById('mirror');
  api.render(mirror, '@mucca @report.pdf', [...contact('cow'), {path:'/report.pdf',name:'report.pdf'}]);
  assert.equal(mirror.textContent, '@mucca @report.pdf');
  api.highlight(mirror, contact('cow'));
  assert.equal(mirror.textContent, '@cow @report.pdf');
  const mark = mirror.querySelector('[data-chat-id]');
  assert.equal(mark.getAttribute('role'), 'link');
  api.highlight(mirror, contact('cow').map(item => ({...item,available:false})));
  assert.equal(mark.hasAttribute('tabindex'), false);
  assert.equal(mark.hasAttribute('role'), false);
});

test('a shorter translation cannot lose source text in an empty formatting fragment', t => {
  const { document, api, root } = fixture(t, '<p>@<strong>muc</strong>ca</p>');
  api.highlight(root, contact('cow'));
  assert.equal(root.textContent, '@cow');
  const range = document.createRange();
  range.setStart(root.querySelector('mark').firstChild, 0);
  const word = root.querySelector('strong mark').firstChild;
  range.setEnd(word, word.length);
  assert.equal(api.sourceRange(range).toString(), '@mucca');
  api.highlight(root, contact('mucca'));
  assert.equal(root.textContent, '@mucca');
});

test('deleted tags remain struck and inert across formatting, code and catalog refreshes', t => {
  const { api, root } = fixture(t, '<p>@<strong>mucca</strong> e @mucca</p><pre><code>@mucca</code></pre>');
  const used = api.highlight(root, contact('cow').map(item => ({ ...item, available: false, deleted: true })));
  assert.equal(used.length, 1);
  for (const name of ['cow', 'mucca']) {
    api.highlight(root, contact(name));
    const marks = [...root.querySelectorAll('mark')];
    assert.ok(marks.length >= 4);
    assert.ok(marks.every(mark => mark.classList.contains('chat-mention--deleted')));
    assert.ok(marks.every(mark => mark.dataset.chatMentionDeleted === 'true' && !mark.hasAttribute('role') && !mark.hasAttribute('tabindex')));
  }
  assert.equal(root.querySelector('code').textContent, '@mucca');
});
