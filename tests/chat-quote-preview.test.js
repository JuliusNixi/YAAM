const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chatFile } = require('../src/shared/project-layout');
const quotes = require('../src/renderer/js/chat-quotes');
const { registerChatQuotePreview } = require('../src/main/chat-quote-preview');

test('UI quote IPC exposes only the exact live excerpt to the main file frame', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-quote-ui-ipc-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'YAAM-data', 'chats');
  const source = { id: 'source', role: 'assistant', content: 'PRIVATE_PREFIX selected excerpt PRIVATE_SUFFIX' };
  const ref = quotes.create(source, 'origin', 'selected excerpt');
  const filename = chatFile(folder, 'origin');
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, JSON.stringify({ id: 'origin', messages: [source] }));
  let read;
  registerChatQuotePreview({ ipcMain: { handle: (name, fn) => { assert.equal(name, 'chat:quote-preview'); read = fn; } }, getFolder: () => folder });
  const frame = { url: 'file:///test/project.html' }, event = { senderFrame: frame, sender: { mainFrame: frame } };
  assert.deepEqual(await read(event, ref), { ok: true, text: 'selected excerpt' });
  assert.deepEqual(await read({ ...event, senderFrame: { url: 'file:///preview.html' } }, ref), { ok: false });
  assert.deepEqual(await read(event, { ...ref, chatId: '../escape' }), { ok: false });
  source.content = 'changed';
  await fs.writeFile(filename, JSON.stringify({ id: 'origin', messages: [source] }));
  assert.deepEqual(await read(event, ref), { ok: false });
  await fs.unlink(filename);
  assert.deepEqual(await read(event, ref), { ok: false });
});

test('quote preview resolves storage root ancestors but rejects chat file and directory symlinks', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-quote-ui-alias-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const storage = path.join(root, 'storage'), alias = path.join(root, 'storage-alias');
  await fs.mkdir(path.join(storage, 'chats', 'origin'), { recursive: true });
  await fs.symlink(storage, alias, 'dir');
  const folder = path.join(alias, 'chats'), filename = chatFile(folder, 'origin');
  const source = { id: 'source', role: 'assistant', content: 'PRIVATE_PREFIX selected excerpt PRIVATE_SUFFIX' };
  const ref = quotes.create(source, 'origin', 'selected excerpt');
  const chat = JSON.stringify({ id: 'origin', messages: [source] });
  await fs.writeFile(filename, chat);
  let read;
  registerChatQuotePreview({ ipcMain: { handle: (_name, fn) => { read = fn; } }, getFolder: () => folder });
  const frame = { url: 'file:///test/project.html' }, event = { senderFrame: frame, sender: { mainFrame: frame } };
  assert.deepEqual(await read(event, ref), { ok: true, text: 'selected excerpt' });

  const outside = path.join(root, 'outside'), outsideFile = path.join(outside, 'origin.json');
  await fs.mkdir(outside);
  await fs.writeFile(outsideFile, chat);
  await fs.unlink(filename);
  await fs.symlink(outsideFile, filename);
  assert.deepEqual(await read(event, ref), { ok: false });
  await fs.unlink(filename);
  await fs.rmdir(path.dirname(filename));
  await fs.symlink(outside, path.dirname(filename), 'dir');
  assert.deepEqual(await read(event, ref), { ok: false });
});
