const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {readTextPreview, CHUNK_BYTES} = require('../src/main/text-preview');
const {createOutputFiles} = require('../src/main/output-files');
const {createChatImagePreviews} = require('../src/main/chat-image-preview');

test('TXT files keep empty content and BOM-marked UTF-16 across a split surrogate pair', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-txt-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const file = path.join(root, 'notes.TXT'), owner = {};
  const project = createOutputFiles({getProjectRoot:() => root});
  const attachment = createChatImagePreviews();
  await fs.writeFile(file, '');
  attachment.allowFiles(owner, [file]);
  const load = [options => project.previewFile(owner, file, options), options => attachment.previewDocument(owner, file, options)];
  for (const preview of load) assert.equal((await preview()).text, '');
  const value = 'a'.repeat(CHUNK_BYTES / 2 - 2) + '🧠fine';
  const bytes = Buffer.from('\ufeff' + value, 'utf16le');
  for (const data of [bytes, Buffer.from(bytes).swap16()]) {
    await fs.writeFile(file, data);
    for (const preview of load) {
      const first = (await preview()).textPage;
      const last = (await preview({offset:first.nextOffset, version:first.version})).textPage;
      assert.equal(first.text + last.text, value);
      assert.equal(last.hasMore, false);
    }
  }
});

test('UTF-8 pagination is lossless, bounded and detects modified files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-text-pages-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const source = path.join(root, 'source.md');
  const original = '\ufeff' + 'Pàgina 🧠\n'.repeat(40000);
  await fs.writeFile(source, original);
  const file = await fs.open(source, 'r');
  t.after(() => file.close());
  const stat = await file.stat();
  let maxRead = 0, count = 0;
  const tracked = {read(...args) { maxRead = Math.max(maxRead, args[2]); count++; return file.read(...args); }};
  let result = await readTextPreview(tracked, stat);
  assert.equal(result.kind, 'text-page');
  const version = result.textPage.version;
  const parts = [];
  while (true) {
    parts.push(result.text);
    if (!result.textPage.hasMore) break;
    result = await readTextPreview(tracked, stat, {version, offset:result.textPage.nextOffset});
  }
  assert.equal(parts.join(''), original.slice(1));
  assert.equal(maxRead, CHUNK_BYTES);
  assert.ok(count > 3);
  for (const offset of [-1, '0', 1.5, stat.size]) await assert.rejects(readTextPreview(tracked, stat, {offset}));
  await assert.rejects(readTextPreview(tracked, {...stat, size:stat.size + 1}, {version}), /changed/);
});

test('project and attachment viewers page giant files without weakening grants', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-giant-text-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const source = path.join(root, 'giant.log');
  const file = await fs.open(source, 'w');
  await file.write(Buffer.alloc(CHUNK_BYTES * 3, 97));
  await file.truncate(2 ** 30); // A sparse GB file; no GB allocation.
  await file.close();
  const owner = {isDestroyed:() => false};
  const files = createOutputFiles({getProjectRoot:() => root});
  const attachment = createChatImagePreviews();
  assert.equal((await attachment.previewDocument(owner, source)).ok, false);
  attachment.allowFiles(owner, [source]);
  for (const preview of [(options) => files.previewFile(owner, source, options), (options) => attachment.previewDocument(owner, source, options)]) {
    const first = await preview();
    assert.equal(first.ok, true); assert.equal(first.kind, 'text-page');
    assert.equal(first.textPage.totalBytes, 2 ** 30); assert.equal(first.text.length, CHUNK_BYTES);
    const next = await preview({offset:first.textPage.nextOffset, version:first.textPage.version});
    assert.equal(next.ok, true); assert.equal(next.textPage.offset, CHUNK_BYTES);
    assert.equal((await preview({offset:0, version:'stale'})).ok, false);
  }
  attachment.revoke(owner);
  assert.equal((await attachment.previewDocument(owner, source)).ok, false);
});

test('a burst of attachment documents pins and parses at most two files at once', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-document-burst-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  let open = 0, maximum = 0;
  const fileSystem = {...fs, async open(...args) {
    const file = await fs.open(...args); open++; maximum = Math.max(maximum, open);
    const close = file.close.bind(file); file.close = async () => { await close(); open--; };
    return file;
  }};
  const files = [];
  for (let index=0; index<8; index++) {
    const source = path.join(root, `${index}.docx`);
    await fs.writeFile(source, 'synthetic document'); files.push(source);
  }
  const attachment = createChatImagePreviews({fileSystem, parseDocument:async () => {
    await new Promise(resolve => setTimeout(resolve, 10)); return {kind:'text', text:'Ready'};
  }});
  const owner = {isDestroyed:() => false}; attachment.allowFiles(owner, files);
  const results = await Promise.all(files.map(source => attachment.previewDocument(owner, source)));
  assert.ok(results.every(result => result.ok)); assert.equal(maximum, 2); assert.equal(open, 0);
});
