const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createChatStorage } = require('../src/main/chat-storage');
const { continuationId } = require('../src/main/chat-subagent-delete');
const { seed } = require('../src/renderer/js/chat-subagent-conversation');

test('a quoted subagent_id in child output cannot authorize erasing native parent history', async t => {
  const base = path.resolve(__dirname, '../.cache/native-delete-review-tests');
  await fs.mkdir(base, { recursive: true });
  const root = await fs.realpath(await fs.mkdtemp(path.join(base, 'output-identity-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'YAAM-data/chats');
  await fs.mkdir(folder, { recursive: true });
  const parentNative = 'aaaaaaaa-1111-4111-8111-111111111111';
  const childNative = 'bbbbbbbb-2222-4222-8222-222222222222';
  const siblingNative = 'cccccccc-3333-4333-8333-333333333333';
  const done = { id: childNative, title: 'Verificare dati', status: 'completed',
    output: `Quoted documentation example: subagent_id: ${parentNative}`,
    resolution: { source: 'llm', summary: 'Verificato', resolvedAt: '2026-09-28T00:00:00Z' } };
  const parent = { id: 'chat-parent', provider: 'antigravity', model: 'fixture', permissionMode: 'ask',
    messages: [{ role: 'user', content: 'KEEP_PARENT' }, { role: 'assistant', content: 'Review', subagents: [done] }] };
  const store = createChatStorage({ useWorker: false });
  assert.equal((await store.save(folder, parent)).ok, true);
  const child = seed(parent, done, continuationId(parent.id, childNative));
  assert.equal((await store.save(folder, child)).ok, true);
  // Authoritative native metadata attests only the real child. The quoted
  // parent UUID occurs solely in untrusted transcript text, never as an alias.
  await fs.writeFile(path.join(folder, child.id, 'native.json'), JSON.stringify({ id: childNative,
    parentChatId: parent.id, type: 'fixture-child', aliases: [], nativeActiveId: childNative }));
  await fs.writeFile(path.join(folder, child.id, 'subagent-scope.json'), JSON.stringify({
    agentId: childNative, parentChatId: parent.id, childChatId: child.id, provider: 'antigravity' }));
  const journalFile = path.join(folder, parent.id, 'native-child-generations.json');
  await fs.writeFile(journalFile, JSON.stringify({ version: 1, parentChatId: parent.id, children: {
    [childNative]: { logicalId: childNative, childChatId: child.id, provider: 'antigravity', phase: 'active',
      generation: 0, activeNativeId: childNative, activeIds: [childNative], retiredIds: [] } } }));
  await fs.writeFile(path.join(folder, parent.id, 'subagent-index.json'), JSON.stringify({ version: 1,
    agents: { [childNative]: child.id } }));
  const runtime = path.join(folder, parent.id, 'tmp/provider-test/provider-antigravity-native/.gemini/antigravity-cli/brain');
  const log = identity => path.join(runtime, identity, '.system_generated/logs/transcript_full.jsonl');
  for (const [identity, content] of [[parentNative, 'KEEP_NATIVE_PARENT'], [childNative, 'DELETE_NATIVE_CHILD'],
    [siblingNative, 'KEEP_NATIVE_SIBLING']]) {
    await fs.mkdir(path.dirname(log(identity)), { recursive: true });
    await fs.writeFile(log(identity), content);
  }
  assert.equal((await store.archiveSubagent(folder, parent.id, childNative)).ok, true);
  const result = await store.deleteCompletedSubagents(folder, parent.id, [childNative]);
  assert.ok(result.ok || result.nativeCleanupPending === true, JSON.stringify(result));
  const parentHistory = await fs.readFile(log(parentNative), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  assert.equal(parentHistory, 'KEEP_NATIVE_PARENT',
    `Deleting only the child followed a UUID quoted in its output: ${JSON.stringify(result)}`);
  assert.equal(await fs.readFile(log(siblingNative), 'utf8'), 'KEEP_NATIVE_SIBLING');
  const journal = JSON.parse(await fs.readFile(journalFile, 'utf8'));
  assert.ok(!journal.deletedNativeIds?.includes(parentNative), 'Unattested text must not become a native identity tombstone.');
  if (result.ok) await assert.rejects(fs.stat(log(childNative)), { code: 'ENOENT' });
});
