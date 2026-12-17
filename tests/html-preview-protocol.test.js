const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {EventEmitter} = require('node:events');
const {createHtmlPreviewProtocol} = require('../src/main/html-preview-protocol');

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-html-protocol-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const project = path.join(root, 'project'); await fs.mkdir(project);
  const source = path.join(project, 'index è.html'); await fs.writeFile(source, '<p>original</p>');
  await fs.writeFile(path.join(project, 'style.css'), 'body {color: green}');
  const owner = new EventEmitter(); owner.isDestroyed = () => false;
  owner.session = {protocol:{handle() {}}};
  const denied = new Set(); let currentProject = project;
  const service = createHtmlPreviewProtocol({getProjectRoot:() => currentProject,
    authorizeFile:async (_owner, file) => ({ok:!denied.has(file), path:file})});
  t.after(() => service.clear());
  const result = await service.decorate(owner, {ok:true, kind:'html', path:source, html:'<p>original</p>'});
  const {id, url} = result.browserPreview;
  assert.equal(service.mount(owner, id, '<p>mounted</p>').ok, true);
  return {root, project, source, owner, service, id, url, denied, switchProject:() => {currentProject = 'another project';},
    get:(name, init) => service.handle(new Request(new URL(name, url), init))};
}
test('native HTML and assets retain their MIME, bytes and query/Unicode paths', async t => {
  const f = await setup(t);
  const doc = await f.get(f.url); assert.equal(await doc.text(), '<p>mounted</p>');
  assert.match(doc.headers.get('content-security-policy'), /object-src 'none'/);
  const css = await f.get('style.css?v=1'); assert.equal(css.headers.get('content-type'), 'text/css');
  assert.equal(await css.text(), 'body {color: green}');
  await fs.writeFile(path.join(f.project, 'mod è.mjs'), 'export default 7');
  assert.equal((await f.get('mod%20%C3%A8.mjs')).headers.get('content-type'), 'text/javascript');
  assert.equal(await fs.readFile(f.source, 'utf8'), '<p>original</p>');
});
test('each asset is authorized; denial, traversal and symlink escape do not disclose bytes', async t => {
  const f = await setup(t);
  f.denied.add(path.join(f.project, 'style.css'));
  assert.equal((await f.get('style.css')).status, 403);
  const secret = path.join(f.root, 'secret.js'); await fs.writeFile(secret, 'secret');
  await fs.symlink(secret, path.join(f.project, 'escape.js'));
  for (const name of ['escape.js', '%2e%2e%2fsecret.js', '%5csecret.js', '%00.js']) assert.equal((await f.get(name)).status, 403, name);
  assert.equal((await f.get('missing.js')).status, 404);
  assert.equal((await f.get(f.url, {method:'POST', body:'x'})).status, 405);
});
test('streamed media supports byte ranges and HEAD without loading whole files', async t => {
  const f = await setup(t); await fs.writeFile(path.join(f.project, 'video.mp4'), '0123456789');
  const response = await f.get('video.mp4', {headers:{Range:'bytes=2-5'}});
  assert.equal(response.status, 206); assert.equal(response.headers.get('content-range'), 'bytes 2-5/10'); assert.equal(await response.text(), '2345');
  assert.equal(await (await f.get('video.mp4', {headers:{Range:'bytes=-3'}})).text(), '789');
  assert.equal((await f.get('video.mp4', {headers:{Range:'bytes=20-'}})).status, 416);
  const head = await f.get('video.mp4', {method:'HEAD'}); assert.equal(await head.text(), ''); assert.equal(head.headers.get('content-length'), '10');
});
test('tickets belong to their window, expire on release, navigation and project switch', async t => {
  const f = await setup(t);
  assert.equal(f.service.valid(f.owner, f.url), true);
  assert.equal(f.service.mount({}, f.id, 'stolen').ok, false);
  f.service.release({}, f.id); assert.equal((await f.get(f.url)).status, 200);
  f.switchProject(); assert.equal((await f.get(f.url)).status, 410);
  const g = await setup(t); g.owner.emit('did-start-navigation', {}, 'file:///other', false, true);
  assert.equal((await g.get(g.url)).status, 410);
  const h = await setup(t); h.service.release(h.owner, h.id); assert.equal((await h.get(h.url)).status, 410);
});
test('show_html publications keep their offline renderer', async t => {
  const f = await setup(t);
  const result = {ok:true, kind:'html', path:path.join(f.project, 'YAAM-previews', 'preview-example.html'), html:'hi'};
  assert.equal(await f.service.decorate(f.owner, result), result);
});

test('chat output is the web root and retiring a renderer clears only its preview storage', async t => {
  const f = await setup(t), output = path.join(f.project, 'YAAM-data/chats/chat-example/output');
  await fs.mkdir(output, {recursive:true});
  const source = path.join(output, 'index.html'); await fs.writeFile(source, '<p>site</p>');
  await fs.writeFile(path.join(output, 'style.css'), 'body{}');
  const result = await f.service.decorate(f.owner, {ok:true,kind:'html',path:source});
  assert.equal(new URL(result.browserPreview.url).pathname, '/index.html');
  f.service.mount(f.owner, result.browserPreview.id, '<p>site</p>');
  assert.equal((await f.service.handle(new Request(new URL('/style.css', result.browserPreview.url)))).status,200);
  const cleared = [];
  f.owner.session.clearStorageData = async options => {cleared.push(options.origin)};
  f.owner.emit('render-process-gone');
  assert.ok(cleared.includes(`yaam-preview://${result.browserPreview.id}`));
  assert.equal((await f.service.handle(new Request(result.browserPreview.url))).status,410);
});
