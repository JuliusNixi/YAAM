const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { catalog, writeChat } = require('./helpers/chat-catalog-fixture.cjs');
const { chatFile } = require('../src/shared/project-layout');
async function setup(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-historical-catalog-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  return folder;
}
test('catalog distinguishes missing transcripts from hidden children and corrupt metadata', async t => {
  const folder = await setup(t);
  await writeChat(folder, 'live');
  await fs.mkdir(path.join(folder, 'residual', 'output'), { recursive: true });
  const corrupt = await writeChat(folder, 'unreadable');
  await fs.writeFile(corrupt, '{broken');
  const parentId = 'parent', agentId = 'native-child';
  const childId = `subchat-${createHash('sha256').update(JSON.stringify([parentId, agentId])).digest('hex').slice(0,40)}`;
  await writeChat(folder, childId, { subagentOrigin: { chatId: parentId, id: agentId, title: 'Hidden child', status: 'waiting' } });
  const list = catalog(folder), first = await list();
  assert.equal(first.ok, true);
  assert.equal(first.complete, false);
  assert.deepEqual(first.chats.map(item => item.id), ['live']);
  assert.deepEqual(new Set(first.existingIds), new Set(['live', 'unreadable', childId]));
  assert.equal(first.existingIds.includes('residual'), false);
  assert.equal(first.existingIds.includes('already-deleted'), false);
  await fs.unlink(corrupt);
  const next = await list();
  assert.equal(next.existingIds.includes('unreadable'), false);
  assert.equal(next.existingIds.includes(childId), true);
});
test('permission errors retain the uncertain identity without blocking other missing references', async t => {
  const folder = await setup(t);
  await writeChat(folder, 'protected');
  const list = catalog(folder, {
    fs: { ...fs, stat: async filename => {
      if (filename === chatFile(folder, 'protected')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fs.stat(filename);
    } },
  });
  const result = await list();
  assert.equal(result.ok, true);
  assert.deepEqual(result.existingIds, ['protected']);
  assert.equal(result.complete, false);
});

for (const state of ['empty', 'populated']) test('history repairs an imported ' + state + ' chat only once', async t => {
  const folder = await setup(t);
  const filename = await writeChat(folder, 'live', state === 'empty' ? {} : {
    messages: [{ role: 'user', content: 'Caffè e tè' }], updatedAt: '2026-01-01T10:00:00Z',
  });
  // Inspecting a transcript alone remains read-only. The history handler
  // assigns the missing identity when it imports the chat into the catalog.
  const before = await fs.readFile(filename);
  const metadata = await require('../src/main/chat-storage-worker').request('metadata', { filename });
  assert.equal(metadata.identifier, undefined);
  assert.equal(metadata.identifierColor, undefined);
  assert.deepEqual(await fs.readFile(filename), before);
  const original = JSON.parse(before);
  const list = catalog(folder);
  const result = await list();
  assert.equal(result.ok, true);
  assert.deepEqual(result.chats.map(row => row.id), ['live']);
  const { identifier, identifierColor, identifierLabel } = result.chats[0];
  assert.ok(identifier.word && identifierLabel);
  assert.match(identifierColor, /^#[a-f0-9]{6}$/i);
  const bytes = await fs.readFile(filename);
  assert.deepEqual(JSON.parse(bytes), { ...original, identifier, identifierColor });
  assert.deepEqual((await list()).chats[0].identifier, identifier);
  assert.deepEqual(await fs.readFile(filename), bytes);
});
