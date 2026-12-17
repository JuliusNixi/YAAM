const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { readNotebookImage, MAX_IMAGE_BYTES } = require('../src/main/notebook-images');

async function fixture(t) {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'notebook-images-'));
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  const write = async (relative, content) => {
    const file = path.join(project, relative);
    await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content);
    return file;
  };
  await write('codebase/ocaml/list.ipynb', '{}');
  const read = source => readNotebookImage(project, 'ocaml/list.ipynb', source);
  return { project, write, read };
}

test('relative images and classic Jupyter files/ resolve beside the notebook', async t => {
  const { write, read } = await fixture(t);
  await write('codebase/ocaml/images/Lista3.png', 'three');
  await write('codebase/ocaml/images/Lista4.png', 'four');
  for (const ref of ['images/Lista3.png', './images/Lista3.png', 'files/images/Lista3.png', './files/images/Lista3.png']) {
    assert.deepEqual(await read(ref), { ok: true, src: 'data:image/png;base64,dGhyZWU=' });
  }
  assert.equal((await read('files/images/Lista4.png')).src, 'data:image/png;base64,Zm91cg==');
  await write('codebase/ocaml/files/images/Lista3.png', 'real-folder');
  assert.equal((await read('files/images/Lista3.png')).src, 'data:image/png;base64,cmVhbC1mb2xkZXI=');
});

test('URL encoding, query strings, fragments and parents within the codebase work', async t => {
  const { write, read } = await fixture(t);
  await write('codebase/shared/caffè & diagram.png', 'encoded');
  assert.equal((await read('../shared/caff%C3%A8%20%26%20diagram.png?version=1#image')).ok, true);
  await write('codebase/ocaml/images/vector.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.match((await read('images/vector.svg')).src, /^data:image\/svg\+xml;base64,/);
});

test('Markdown previews resolve images beside the document with the same confinement and no Jupyter route fallback', async t => {
  const { project, write } = await fixture(t);
  await write('codebase/docs/README.MD', '# Preview');
  await write('codebase/docs/images/dot.png', 'dot');
  const outside = await write('private.png', 'secret');
  await fs.symlink(outside, path.join(project, 'codebase/docs/images/link.png'));
  const read = source => readNotebookImage(project, 'docs/README.MD', source);
  assert.equal((await read('images/dot.png')).src, 'data:image/png;base64,ZG90');
  for (const source of ['../../private.png', '%2e%2e/%2e%2e/private.png', 'images/link.png', 'files/images/dot.png']) {
    assert.equal((await read(source)).ok, false, source);
  }
  await write('outside.md', '# Private');
  await fs.symlink(path.join(project, 'outside.md'), path.join(project, 'codebase/docs/link.md'));
  assert.equal((await readNotebookImage(project, 'docs/link.md', 'images/dot.png')).ok, false);
});

test('absolute paths, schemes, encoded traversal and symlinks cannot escape the codebase', async t => {
  const { project, write, read } = await fixture(t);
  const outside = await write('private.png', 'private');
  await fs.symlink(outside, path.join(project, 'codebase/ocaml/link.png'));
  await fs.symlink(project, path.join(project, 'codebase/ocaml/linked'));
  for (const ref of [outside, `file://${outside}`, '//server/a.png', 'https://example.org/a.png', 'data:image/png;base64,eA==',
    '../../private.png', '%2e%2e/%2e%2e/private.png', '%2fprivate.png', 'link.png', 'linked/private.png',
    'C:\\private.png', '..\\..\\private.png', 'a%00.png', '%zz.png', 'images/../..:secret.png']) {
    assert.equal((await read(ref)).ok, false, ref);
  }
  await write('outside.ipynb', '{}');
  await fs.symlink(path.join(project, 'outside.ipynb'), path.join(project, 'codebase/ocaml/linked.ipynb'));
  assert.equal((await readNotebookImage(project, 'ocaml/linked.ipynb', 'images/a.png')).ok, false);
  assert.equal((await readNotebookImage(project, '../outside.ipynb', 'private.png')).ok, false);
});

test('missing files, directories, non-images and oversized images fail without reading arbitrary data', async t => {
  const { write, read, project } = await fixture(t);
  await write('codebase/ocaml/notes.txt', 'text');
  const large = await write('codebase/ocaml/large.png', '');
  await fs.truncate(large, MAX_IMAGE_BYTES + 1);
  await fs.mkdir(path.join(project, 'codebase/ocaml/folder.png'));
  for (const ref of ['missing.png', 'notes.txt', 'large.png', 'folder.png', '', null, {}]) assert.equal((await read(ref)).ok, false);
});

test('the canonical renderer marks only notebook image references and keeps code literal', async () => {
  const context = vm.createContext({}); context.window = context;
  vm.runInContext(await fs.readFile(require.resolve('../engine/rendering/markdown.js'), 'utf8'), context);
  const render = (source, options = {}) => new JSDOM(context.renderMarkdown(source, options)).window.document;
  const source = '![Lista3](files/images/Lista3.png)\n\n![Lista4](files/images/Lista4.png "example")';
  const document = render(source, { notebookImages: true });
  assert.deepEqual([...document.querySelectorAll('img')].map(e => [e.dataset.notebookImage, e.alt, e.hasAttribute('src')]),
    [['files/images/Lista3.png', 'Lista3', false], ['files/images/Lista4.png', 'Lista4', false]]);
  assert.equal(render(source).querySelector('img'), null);
  for (const literal of ['`![Lista3](files/images/Lista3.png)`', '```md\n![Lista3](files/images/Lista3.png)\n```']) {
    assert.equal(render(literal, { notebookImages: true }).querySelector('img'), null);
  }
  const escaped = render('![x](<images/a&quot;%20.png>)', { notebookImages: true });
  assert.equal(escaped.querySelector('img').dataset.notebookImage, 'images/a"%20.png');
  assert.equal(escaped.querySelector('img').attributes.length, 4);
  const mapped = render('![dot](attachment:dot.png)', { notebookImages: true, imageSources: { 'attachment:dot.png': 'https://yaam-notebook.invalid/dot' } });
  assert.equal(mapped.querySelector('img').getAttribute('src'), 'https://yaam-notebook.invalid/dot');
  assert.equal(mapped.querySelector('[data-notebook-image]'), null);
});
