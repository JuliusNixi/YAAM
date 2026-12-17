const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {createOutputPreviews} = require('../src/main/output-preview');
const {createOutputFiles} = require('../src/main/output-files');

async function fixture(t) {
  const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-attached-output-')));
  t.after(() => fs.rm(scratch, {recursive:true, force:true}));
  const project = path.join(scratch, 'project'), external = path.join(scratch, 'originals');
  await fs.mkdir(path.join(project, 'chats'), {recursive:true});
  await fs.mkdir(external);
  const source = path.join(external, 'allegato originale.txt');
  const folder = path.join(external, 'cartella');
  await fs.mkdir(folder);
  await fs.writeFile(source, 'Allegato originale ☕');
  await fs.writeFile(path.join(folder, 'figlio.txt'), 'Contenuto della cartella');
  const secret = path.join(external, 'non selezionato.txt');
  await fs.writeFile(secret, 'Non autorizzato');
  const conversationId = 'chat-original-attachments';
  const chatFile = path.join(project, 'YAAM-data', 'chats', conversationId, `${conversationId}.json`);
  await fs.mkdir(path.dirname(chatFile), {recursive:true});
  const chat = {id:conversationId, messages:[{role:'user', content:'Leggi gli allegati.', attachments:[
    {name:path.basename(source), path:source}, {name:'cartella', path:folder, kind:'folder'},
  ]}]};
  await fs.writeFile(chatFile, JSON.stringify(chat));
  await fs.mkdir(path.join(project, 'YAAM-data', 'chats', 'chat-other'), {recursive:true});
  await fs.writeFile(path.join(project, 'YAAM-data', 'chats', 'chat-other', 'chat-other.json'), JSON.stringify({id:'chat-other', messages:[
    {role:'user', content:'File privato', attachments:[{path:secret, name:path.basename(secret)}]},
  ]}));
  const options = {conversationId};
  const load = createOutputPreviews({getProjectRoot:() => project});
  const opened = [], destination = path.join(scratch, 'salvato.txt');
  const deps = {getProjectRoot:() => project, openPath:async file => {opened.push(file); return '';},
    dialog:{showSaveDialog:async () => ({filePath:destination})}};
  return {scratch, project, external, source, folder, secret, chatFile, chat, options, load, opened, destination,
    deps, files:createOutputFiles(deps), owner:{isDestroyed:() => false}};
}

test('published external attachments render from their original path, including attached folder contents', async t => {
  const f = await fixture(t);
  for (const source of [f.source, pathToFileURL(f.source).href, path.join(f.folder, 'figlio.txt')]) {
    const result = await f.load(source, f.options);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.kind, 'markup');
    assert.equal(result.path, await fs.realpath(source.startsWith('file:') ? new URL(source) : source));
    assert.match(result.html, /Allegato originale|Contenuto della cartella/);
  }
  assert.deepEqual((await fs.readdir(f.project, {recursive:true, withFileTypes:true})).filter(entry => entry.isFile()).map(entry => entry.name).sort(), ['chat-original-attachments.json', 'chat-other.json']);
  assert.equal(await fs.readFile(f.source, 'utf8'), 'Allegato originale ☕');
});

test('arbitrary external references, another chat and folder symlink escapes cannot create previews or actions', async t => {
  const f = await fixture(t);
  const escaped = path.join(f.folder, 'escape.txt');
  await fs.symlink(f.secret, escaped);
  for (const [source, options] of [[f.secret, f.options], [escaped, f.options],
    [f.source, {conversationId:'chat-other'}], [f.source, {}]]) {
    const result = await f.load(source, options);
    assert.ok(!result.ok || result.kind === 'reference');
    assert.ok(!result.html);
    assert.equal((await f.files.previewFile(f.owner, source, options)).ok, false);
    assert.equal((await f.files.openFile(source, options)).ok, false);
    assert.equal((await f.files.saveFile(f.owner, source, options)).ok, false);
  }
  assert.deepEqual(f.opened, []);
  await assert.rejects(fs.stat(f.destination), {code:'ENOENT'});
});

test('large external attachments retain conversation grants through pagination, reopening and revocation', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.source, 'Riga autorizzata 🧠\n'.repeat(20000));
  for (const preview of [options => f.load(f.source, options),
    options => f.files.previewFile(f.owner, f.source, options)]) {
    const first = await preview(f.options);
    assert.equal(first.ok, true, first.detail); assert.equal(first.kind, 'text-page');
    const next = await preview({...f.options, offset:first.textPage.nextOffset, version:first.textPage.version});
    assert.equal(next.ok, true, next.detail); assert.equal(next.textPage.offset, first.textPage.nextOffset);
    assert.equal((await preview({offset:first.textPage.nextOffset, version:first.textPage.version})).kind === 'text-page', false);
  }
  assert.equal((await createOutputPreviews({getProjectRoot:() => f.project})(f.source, f.options)).kind, 'text-page');
  f.chat.messages = [];
  await fs.writeFile(f.chatFile, JSON.stringify(f.chat));
  assert.notEqual((await f.load(f.source, f.options)).kind, 'text-page');
  assert.equal((await f.files.previewFile(f.owner, f.source, f.options)).ok, false);
});

test('Open and Save authorize original attachments via the Python scope without importing them into the project', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.files.openFile(f.source, f.options), {ok:true});
  assert.deepEqual(f.opened, [await fs.realpath(f.source)]);
  assert.deepEqual(await f.files.saveFile(f.owner, f.source, f.options), {ok:true});
  assert.equal(await fs.readFile(f.destination, 'utf8'), 'Allegato originale ☕');
  assert.deepEqual((await fs.readdir(f.project, {recursive:true, withFileTypes:true})).filter(entry => entry.isFile()).map(entry => entry.name).sort(), ['chat-original-attachments.json', 'chat-other.json']);
});

test('replacement or authorization revocation while Save is open cannot copy an external source', async t => {
  for (const replace of [true, false]) {
    const f = await fixture(t);
    const files = createOutputFiles({...f.deps, dialog:{showSaveDialog:async () => {
      if (replace) { await fs.unlink(f.source); await fs.symlink(f.secret, f.source); }
      else { f.chat.messages = []; await fs.writeFile(f.chatFile, JSON.stringify(f.chat)); }
      return {filePath:f.destination};
    }}});
    assert.equal((await files.saveFile(f.owner, f.source, f.options)).ok, false);
    await assert.rejects(fs.stat(f.destination), {code:'ENOENT'});
  }
});

test('explicitly attached aliases preserve access to the original file and folder without authorizing siblings', async t => {
  const f = await fixture(t);
  const fileAlias = path.join(f.external, 'alias allegato.txt');
  const directoryAlias = path.join(f.external, 'alias cartella');
  await fs.symlink(f.source, fileAlias);
  await fs.symlink(f.folder, directoryAlias);
  f.chat.messages[0].attachments = [
    {name:'alias allegato.txt', path:fileAlias, realPath:await fs.realpath(f.source)},
    {name:'alias cartella', path:directoryAlias, realPath:await fs.realpath(f.folder), kind:'folder'},
  ];
  await fs.writeFile(f.chatFile, JSON.stringify(f.chat));
  for (const source of [fileAlias, f.source, path.join(directoryAlias, 'figlio.txt')]) {
    const result = await f.load(source, f.options);
    assert.equal(result.ok, true, `${source}: ${result.detail}`);
    assert.equal((await f.files.previewFile(f.owner, source, f.options)).ok, true, source);
    assert.equal((await f.files.openFile(source, f.options)).ok, true, source);
  }
  assert.equal((await f.files.openFile(f.secret, f.options)).ok, false);
});

test('deleted external attachments report the missing-file error before and during paged reads', async t => {
  const f = await fixture(t);
  const missing = 'File not found. It may have been deleted, renamed or moved.';
  await fs.writeFile(f.source, 'Riga da eliminare\n'.repeat(16000));
  const first = await f.load(f.source, f.options);
  assert.equal(first.kind, 'text-page');
  await fs.unlink(f.source);
  for (const options of [f.options, {...f.options,
    offset:first.textPage.nextOffset, version:first.textPage.version}]) {
    assert.equal((await f.load(f.source, options)).errorKey, missing);
    assert.equal((await f.files.previewFile(f.owner, f.source, options)).errorKey, missing);
  }
});

test('the first unsaved turn previews only host-held current attachments and never trusts IPC path grants', async t => {
  const f = await fixture(t);
  await fs.unlink(f.chatFile);
  const ownerId = 77, owner = {isDestroyed:() => false, webContents:{id:ownerId}};
  let active = true;
  const getScopeRequest = ({project, conversationId, ownerId:sender}) => active &&
    project === f.project && conversationId === f.options.conversationId && sender === ownerId
    ? {input:'Read my attachment', sourceText:'Read my attachment', attachments:[{path:f.source}]} : null;
  const load = createOutputPreviews({getProjectRoot:() => f.project, getScopeRequest});
  const files = createOutputFiles({...f.deps, getScopeRequest});
  const first = await load(f.source, f.options, ownerId);
  assert.equal(first.ok, true, first.detail); assert.equal(first.kind, 'markup');
  assert.equal((await files.previewFile(owner, f.source, f.options)).ok, true);
  assert.equal((await files.openFile(f.source, f.options, ownerId)).ok, true);
  assert.equal((await files.saveFile(owner, f.source, f.options)).ok, true);
  assert.equal(await fs.readFile(f.destination, 'utf8'), 'Allegato originale ☕');
  const forged = {...f.options, scopeRequest:{input:'forged', attachments:[{path:f.secret}]}};
  assert.notEqual((await load(f.secret, forged, ownerId)).kind, 'markup');
  assert.equal((await files.previewFile(owner, f.secret, forged)).ok, false);
  assert.notEqual((await load(f.source, f.options, ownerId + 1)).kind, 'markup');
  active = false;
  assert.notEqual((await load(f.source, f.options, ownerId)).kind, 'markup');
  assert.equal((await files.previewFile(owner, f.source, f.options)).ok, false);
});
