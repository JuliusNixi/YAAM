const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/js/markdown.js'), 'utf8');
function fixture(result) {
  const context = { window: { YAAM: { renderContentSync: () => result } } };
  vm.runInNewContext(source, context);
  return context;
}

test('failed Markdown, transcript and code rendering retain escaped source in the contained fallback', () => {
  const context = fixture({ ok: false, detail: "No module named 'quickjs'" });
  const text = '<<<YAAM_THINK>>>\n<img src="x" onerror=\'bad()\'>&\n<<<END_YAAM_THINK>>>\n**Answer**';
  for (const op of ['markdown', 'output', 'code']) {
    const html = context.YAAMRenderRequest(op, text);
    assert.match(html, /^<pre class="markdown-render-fallback">/);
    assert.match(html, /&lt;&lt;&lt;YAAM_THINK&gt;&gt;&gt;/);
    assert.match(html, /&lt;img src=&quot;x&quot; onerror=&#39;bad\(\)&#39;&gt;&amp;/);
    assert.match(html, /\n\*\*Answer\*\*<\/pre>$/);
    assert.doesNotMatch(html, /<img|<strong>/);
  }
  assert.equal(context.YAAMRenderRequest('transcript', text), null);
});

test('successful canonical HTML passes through without fallback markup', () => {
  const html = '<div class="markdown-body"><p><strong>Answer</strong></p></div>';
  const context = fixture({ ok: true, value: html });
  assert.equal(context.YAAMRenderRequest('output', '**Answer**'), html);
});

test('render cache enforces its budget for variants of one source and repeated writes', () => {
  const { window } = fixture();
  const cache = window.YAAMRenderCache;
  const limit = 64 * 1024 * 1024;
  const value = 'x'.repeat(limit / 4);
  for (let i = 0; i < 5; i++) cache.set('output', '', { variant: i }, value);
  assert.ok(cache.size <= limit, `cache retained ${cache.size} characters`);
  assert.equal(cache.get('output', '', { variant: 0 }), undefined);
  assert.equal(cache.get('output', '', { variant: 4 }), value);
  const size = cache.size;
  cache.set('output', '', { variant: 4 }, value);
  assert.equal(cache.size, size);
});

test('an oversize render is delivered without displacing cached results or claiming prefetch success', async () => {
  const value = 'x'.repeat(64 * 1024 * 1024);
  const { window, YAAMRenderRequest, YAAMRenderLabels } = fixture({ ok: true, value });
  const cache = window.YAAMRenderCache;
  YAAMRenderLabels();
  cache.set('output', 'piccolo', {}, 'ok');
  const size = cache.size;
  let renders = 0;
  window.YAAM.renderContent = async () => { renders++; return { ok: true, value }; };
  const [cached, html] = await Promise.all([
    cache.prefetch('markdown', 'grande'), window.YAAMMarkdown.renderAsync('grande')
  ]);
  assert.equal(cached, false);
  assert.ok(html === value);
  assert.equal(renders, 1);
  assert.ok(YAAMRenderRequest('markdown', 'grande') === value);
  assert.equal(cache.size, size);
  assert.equal(cache.has('markdown', 'grande'), false);
  assert.equal(cache.get('output', 'piccolo'), 'ok');
});

test('context estimation stops prefetching when its working set cannot fit together', async () => {
  const value = 'x'.repeat(33 * 1024 * 1024);
  const { window, YAAMRenderRequest } = fixture({ ok: true, value });
  YAAMRenderRequest('answer', 'primo');
  window.YAAM.renderContent = async () => ({ ok: true, value });
  const estimate = window.YAAMMarkdown.collect(() => {
    YAAMRenderRequest('answer', 'primo');
    YAAMRenderRequest('answer', 'secondo');
  });
  assert.equal(estimate.missing, 1);
  assert.equal(await estimate.ready, false);
  assert.equal(window.YAAMRenderCache.has('answer', 'secondo'), true);
});

test('asynchronous preview uses the canonical service and safely falls back on rejected or failed renders', async () => {
  const context = fixture({ ok: true, value: 'sync must not run' });
  context.window.YAAM.renderContentSync = () => { throw new Error('Preview must not block on synchronous IPC'); };
  let request;
  context.window.YAAM.renderContent = async payload => { request = payload; return { ok: true, value: '<h1>Live</h1>' }; };
  assert.equal(await context.window.YAAMMarkdown.renderAsync('# Live', { hideFrontmatter: true }), '<h1>Live</h1>');
  assert.equal(request.op, 'markdown');
  assert.equal(request.source, '# Live');
  assert.equal(request.options.hideFrontmatter, true);
  assert.equal(request.labels['Copy code'], 'Copy code');
  let attempts = 0;
  context.window.YAAM.renderContent = async () => ++attempts === 1 ? { ok: false } : { ok: true, value: '<p>Recovered</p>' };
  assert.equal(await context.window.YAAMMarkdown.renderAsync('New preview'), '<p>Recovered</p>');
  assert.equal(attempts, 2);
  for (const failure of [async () => ({ ok: false }), async () => { throw new Error('offline'); }]) {
    context.window.YAAM.renderContent = failure;
    const html = await context.window.YAAMMarkdown.renderAsync('<script>unsafe()</script>');
    assert.match(html, /^<pre class="markdown-render-fallback">&lt;script&gt;/);
    assert.doesNotMatch(html, /<script>/);
  }
});
