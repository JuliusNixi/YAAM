const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createChatStorage } = require('../src/main/chat-storage');
const { createChatRunPool } = require('../src/main/chat-run');
const { continuationId } = require('../src/main/chat-subagent-delete');
const { withNativeDeletion } = require('../src/main/native-child-delete');
const { seed } = require('../src/renderer/js/chat-subagent-conversation');
const { resolvePython } = require('../src/main/engine');
const { waitForReady } = require('./helpers/process-ready');
const python = resolvePython();
assert.ok(python, 'Python 3 is required for the native deletion tests.');
const ERASED = 'UNIQUE_ERASED_NATIVE_CHILD_SENTINEL';
const makeStore = options => createChatStorage({ useWorker: false, ...options });
const defer = () => { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'yaam-native-delete-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'YAAM-data/chats'); await fs.mkdir(folder, { recursive: true });
  const done = { id: 'deleted-original', aliases: ['deleted-active'], status: 'completed', title: 'Deleted task', output: ERASED,
    resolution: { source: 'llm', summary: 'Reviewed', resolvedAt: '2026-09-28T00:00:00Z' } };
  const sibling = { id: 'sibling', status: 'running', title: 'Surviving task', output: 'KEEP_SIBLING' };
  const parent = { id: 'chat-parent', provider: 'openai', model: 'fixture', permissionMode: 'ask', messages: [
    { role: 'user', content: 'KEEP_PARENT' }, { role: 'assistant', content: 'Review', subagents: [done, sibling] }] };
  const store = makeStore(); await store.save(folder, parent);
  const child = seed(parent, done, continuationId(parent.id, done.id));
  const kept = seed(parent, sibling, continuationId(parent.id, sibling.id));
  for (const [chat, type] of [[child, 'deleted-private'], [kept, 'surviving-private']]) {
    await store.save(folder, chat);
    await fs.writeFile(path.join(folder, chat.id, 'native.json'), JSON.stringify({ id: chat.subagentOrigin.id, parentChatId: 'chat-parent', type }));
    await fs.writeFile(path.join(folder, chat.id, 'subagent-scope.json'), JSON.stringify({ originalSnapshot: chat.id, grant: 'STATIC_PRIVATE_GRANT' }));
  }
  await store.archiveSubagent(folder, 'chat-parent', done.id);
  const entry = (id, chatId) => ({ logicalId: id, childChatId: chatId, provider: 'openai', phase: 'active', generation: 2,
    activeNativeId: id, activeIds: [id], retiredIds: [] });
  const journal = { version: 1, parentChatId: 'chat-parent', runtime: { runtimePid: process.pid }, children: {
    [done.id]: { ...entry(done.id, child.id), activeNativeId: 'deleted-active', activeIds: [done.id, 'deleted-active'], retiredIds: ['deleted-old'],
      transaction: { prompt: ERASED, oldIds: ['deleted-old'], candidateIds: [] },
      offlineCheckpoint: { token: 'saved', context: ERASED, summary: ERASED, through: 1, configuration: { provider: 'openai' } } },
    sibling: entry('sibling', kept.id) },
    codexRollouts: { 'deleted-original': ERASED, 'deleted-active': ERASED, 'deleted-old': ERASED, sibling: 'KEEP_NATIVE_ROLLOUT' },
    definitions: { 'deleted-private': { name: 'deleted-private', system_prompt: ERASED },
      'surviving-private': { name: 'surviving-private', system_prompt: 'KEEP_NATIVE_DEFINITION' } } };
  const journalFile = path.join(folder, 'chat-parent/native-child-generations.json');
  await fs.writeFile(journalFile, JSON.stringify(journal));
  await fs.writeFile(path.join(folder, 'chat-parent/subagent-index.json'), JSON.stringify({ version: 1, agents: { [done.id]: child.id, sibling: kept.id } }));
  return { root, folder, store, parent, child, kept, journal, journalFile,
    readJournal: async () => JSON.parse(await fs.readFile(journalFile)),
    readParent: async () => JSON.parse(await fs.readFile(path.join(folder, 'chat-parent/chat-parent.json'))) };
}
async function contents(directory) {
  let text = '';
  for (const item of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, item.name);
    text += item.isDirectory() ? await contents(file) : await fs.readFile(file, 'utf8');
  }
  return text;
}

test('physical erasure prunes only the deleted generation, checkpoints, rollouts and private definition across reopening', async t => {
  const f = await fixture(t), snapshotFile = path.join(f.folder, f.kept.id, 'subagent-scope.json');
  const original = await fs.readFile(snapshotFile, 'utf8');
  assert.equal((await f.store.deleteCompletedSubagents(f.folder, 'chat-parent', ['deleted-original'])).ok, true);
  const journal = await f.readJournal();
  assert.deepEqual(journal.children, { sibling: f.journal.children.sibling });
  assert.deepEqual(journal.codexRollouts, { sibling: 'KEEP_NATIVE_ROLLOUT' });
  assert.deepEqual(journal.definitions, { 'surviving-private': f.journal.definitions['surviving-private'] });
  assert.equal(journal.runtime.runtimePid, process.pid);
  assert.equal(await fs.readFile(snapshotFile, 'utf8'), original);
  assert.doesNotMatch(await contents(f.root), new RegExp(ERASED));
  const reopened = makeStore();
  assert.equal((await reopened.save(f.folder, f.parent)).ok, true);
  assert.equal((await reopened.save(f.folder, f.child)).deleted, true);
  const parent = await f.readParent(); parent.compaction = { summary: 'Fresh remaining parent history', through: 1 };
  assert.equal((await reopened.save(f.folder, parent)).ok, true);
  assert.doesNotMatch(await contents(f.root), new RegExp(ERASED));
  assert.equal(await fs.readFile(snapshotFile, 'utf8'), original);
});

test('failure after pruning retains the deletion journal and retry completes without erasing the sibling', async t => {
  const f = await fixture(t); let fail = true;
  const store = makeStore({ fileSystem: { ...fs, rename: async (from, to) => {
    if (fail && to === path.join(f.folder, 'chat-parent/chat-parent.json')) { fail = false; throw new Error('Injected disk failure'); }
    return fs.rename(from, to);
  } } });
  assert.equal((await store.deleteCompletedSubagents(f.folder, 'chat-parent', ['deleted-original'])).ok, false);
  const retry = JSON.parse(await fs.readFile(path.join(path.dirname(f.folder), '.chat-metadata', '.subagent-delete-chat-parent.json')));
  assert.ok(retry.deletedIds.includes('deleted-original'));
  assert.doesNotMatch(JSON.stringify(await f.readJournal()), new RegExp(ERASED));
  const retried = await makeStore().deleteCompletedSubagents(f.folder, 'chat-parent', ['deleted-original']);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.doesNotMatch(await contents(f.root), new RegExp(ERASED));
  assert.deepEqual((await f.readJournal()).children.sibling, f.journal.children.sibling);
});

test('a native definition shared with a surviving child remains available', async t => {
  const f = await fixture(t);
  f.journal.definitions = { shared: { name: 'shared', system_prompt: 'KEEP_SHARED_DEFINITION' } };
  await fs.writeFile(f.journalFile, JSON.stringify(f.journal));
  for (const child of [f.child, f.kept]) await fs.writeFile(path.join(f.folder, child.id, 'native.json'),
    JSON.stringify({ id: child.subagentOrigin.id, parentChatId: 'chat-parent', type: 'shared' }));
  assert.equal((await f.store.deleteCompletedSubagents(f.folder, 'chat-parent', ['deleted-original'])).ok, true);
  assert.deepEqual((await f.readJournal()).definitions, f.journal.definitions);
  assert.doesNotMatch(await contents(f.root), new RegExp(ERASED));
});

test('parent or sibling context transactions and unsafe native metadata refuse before any removal', async t => {
  const f = await fixture(t);
  const pending = { token: 'token', nonce: 'nonce', tool: 'agent', prompt: 'SIBLING PROMPT', snapshotHash: 'hash', arguments: {}, oldIds: [], candidateIds: [] };
  for (const change of [journal => { journal.parentReset = { token: 'reset' }; },
    journal => { journal.children.sibling.phase = 'prepared'; journal.children.sibling.transaction = pending; }]) {
    const journal = structuredClone(f.journal); change(journal); await fs.writeFile(f.journalFile, JSON.stringify(journal));
    assert.equal((await f.store.deleteCompletedSubagents(f.folder, 'chat-parent', ['deleted-original'])).ok, false);
    await fs.stat(path.join(f.folder, f.child.id, 'subagent-scope.json'));
    await assert.rejects(fs.stat(path.join(path.dirname(f.folder), '.chat-metadata', '.subagent-delete-chat-parent.json')), { code: 'ENOENT' });
    assert.deepEqual(await f.readJournal(), journal);
  }
  await fs.writeFile(f.journalFile, JSON.stringify(f.journal));
  await fs.link(f.journalFile, f.journalFile + '.hardlink');
  assert.equal((await f.store.deleteCompletedSubagents(f.folder, 'chat-parent', ['deleted-original'])).ok, false);
  await fs.unlink(f.journalFile + '.hardlink');
  assert.equal((await f.store.deleteCompletedSubagents(f.folder, 'chat-parent', ['deleted-original'])).ok, true);
});

test('the deletion lease holds the actual Python journal lock through the host commit', async t => {
  const f = await fixture(t), started = defer(); let writer, closed, output = '';
  t.after(async () => {
    if (writer && writer.exitCode === null && writer.signalCode === null) writer.kill();
    if (closed) await closed;
  });
  const repository = path.resolve(__dirname, '..');
  await withNativeDeletion(f.folder, 'chat-parent', ['deleted-original'], [f.child.id], async prune => {
    await fs.mkdir(path.join(path.dirname(f.folder), '.chat-metadata'), {recursive: true});
    await fs.writeFile(path.join(path.dirname(f.folder), '.chat-metadata', '.subagent-delete-chat-parent.json'), JSON.stringify({ parentId: 'chat-parent',
      deletedIds: ['deleted-original'], children: [{ id: f.child.id }] }));
    await prune();
    const script = 'import json,sys\nfrom engine.native_child_generations import update_journal\nscope=json.loads(sys.argv[1])\nprint("attempt",flush=True)\nupdate_journal(scope,lambda journal:journal["codexRollouts"].update({"sibling-new":"KEEP_NEW"}))\nprint("committed",flush=True)';
    writer = spawn(python, ['-c', script, JSON.stringify({ root: f.root, chat_id: 'chat-parent' })], { cwd: repository });
    closed = new Promise(resolve => writer.once('close', resolve));
    writer.once('error', started.reject);
    writer.stdout.on('data', chunk => { output += chunk; if (output.includes('attempt')) started.resolve(); });
    writer.stderr.resume();
    await waitForReady(started.promise, closed);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(writer.exitCode, null); assert.doesNotMatch(output, /committed/);
  });
  assert.equal(await closed, 0); assert.match(output, /committed/);
  const journal = await f.readJournal();
  assert.equal(journal.codexRollouts['sibling-new'], 'KEEP_NEW');
  assert.equal(journal.children['deleted-original'], undefined);
});

test('host archive guard rejects native checkpoints in both directions without stopping the parent', async () => {
  let mutation = true, stopped = 0, executed = 0;
  const scope = { projectRoot: __dirname, conversationId: 'chat-parent', senderId: 1 };
  const pool = createChatRunPool({ offlineCheckpoints: { pending: () => [] }, createRunner: () => ({
    runChat: async () => ({ ok: true }), hasActiveRun: () => true, hasContextMutation: () => mutation,
    stopChat: async () => { stopped++; return { ok: true }; }, replaceContext: async () => ({ ok: true }) }) });
  await pool.runChat({ conversationId: 'chat-parent', requestId: 'parent-live' }, null, scope);
  await assert.rejects(pool.withArchiveDeletion(scope, async () => { executed++; }), /context transaction/);
  mutation = false;
  await pool.withArchiveDeletion(scope, async () => {
    executed++;
    assert.equal((await pool.replaceContext({ conversationId: 'chat-parent', context: 'checkpoint' }, scope)).ok, false);
  });
  assert.equal((await pool.replaceContext({ conversationId: 'chat-parent', context: 'checkpoint' }, scope)).ok, true);
  assert.equal(executed, 1); assert.equal(stopped, 0);
});

test('native runtime copies are physically erased after archive deletion, reopening and stale saves', async t => {
  const f = await fixture(t), repository = path.resolve(__dirname, '..');
  const runtime = path.join(f.folder, 'chat-parent/tmp/provider-outer/provider-antigravity-native');
  const native = identity => path.join(runtime, '.gemini/antigravity-cli/brain', identity, '.system_generated/logs/transcript_full.jsonl');
  const deleted = native('deleted-active'), sibling = native('sibling'), ordinary = path.join(runtime, 'tool-results/ordinary.txt');
  for (const filename of [deleted, sibling, ordinary]) {
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, filename === deleted ? 'REVOKED_LIVE_NATIVE_LOG' : 'KEEP_NATIVE_CONTENT');
  }
  async function access() {
    const script = 'import json,sys\nfrom engine.file_access import Policy,canonical\nfrom engine.chat_isolation import path_is_readable\nfrom engine.live_scope import read_selected_path\nscope=json.loads(sys.argv[1]);paths=json.loads(sys.argv[2]);policy=Policy(scope)\nresult={name:{"policy":policy.can_read(canonical(path)),"host":path_is_readable(path,scope)} for name,path in paths.items()}\ntry:\n read_selected_path(scope,paths["deleted"])\n result["readDenied"]=False\nexcept ValueError:\n result["readDenied"]=True\nprint(json.dumps(result))';
    const child = spawn(python, ['-c', script,
      JSON.stringify({ root: f.root, chat_id: 'chat-parent', write_dirs: [path.join(f.folder, 'chat-parent/tmp')] }),
      JSON.stringify({ deleted, sibling, ordinary })], { cwd: repository });
    let output = '', error = '';
    child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { error += data; });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    assert.equal(code, 0, error);
    assert.deepEqual(JSON.parse(output), { deleted: { policy: false, host: false }, sibling: { policy: true, host: true },
      ordinary: { policy: true, host: true }, readDenied: true });
  }
  await access();
  assert.equal((await f.store.deleteCompletedSubagents(f.folder, 'chat-parent', ['deleted-original'])).ok, true);
  const reopened = makeStore();
  assert.equal((await reopened.save(f.folder, f.parent)).ok, true);
  await access();
  await assert.rejects(fs.stat(deleted), { code: 'ENOENT' });
  assert.doesNotMatch(await contents(f.root), /REVOKED_LIVE_NATIVE_LOG/);
  assert.equal(await fs.readFile(sibling, 'utf8'), 'KEEP_NATIVE_CONTENT');
});

test('a failed deletion from an older release can finish with the same parent still running', async t => {
  const f = await fixture(t);
  const owner = path.dirname(f.journalFile);
  const shared = 'tmp/provider-live/claude/projects/work/parent.jsonl';
  await fs.mkdir(path.dirname(path.join(owner, shared)), { recursive: true });
  await fs.writeFile(path.join(owner, shared), JSON.stringify({type: 'assistant', content: 'KEEP_PARENT'}) + '\n');

  // The old eraser had already pruned the native journal when it returned
  // the runtime error. The YAAM deletion proposal and child folder survived.
  const proposal = path.join(path.dirname(f.folder), '.chat-metadata', '.subagent-delete-chat-parent.json');
  const ids = ['deleted-original', 'deleted-active'];
  await fs.mkdir(path.dirname(proposal), {recursive: true});
  await fs.writeFile(proposal, JSON.stringify({parentId: 'chat-parent', deletionVersion: 'legacy-attempt',
    deletedIds: ids, children: [{id: f.child.id, parentId: 'chat-parent', agentId: ids[0]}]}));
  const native = await f.readJournal();
  delete native.children[ids[0]];
  delete native.definitions['deleted-private'];
  native.deletedNativeIds = [...ids, 'deleted-old'];
  for (const id of native.deletedNativeIds) delete native.codexRollouts[id];
  native.nativeDeletionPending = [{path: shared, reason: 'Native runtime is still active; shared cleanup resumes after release.'}];
  await fs.writeFile(f.journalFile, JSON.stringify(native));

  const result = await makeStore().deleteCompletedSubagents(f.folder, 'chat-parent', ids);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.deletionVersion, 'legacy-attempt');
  for (const file of [proposal, path.join(f.folder, f.child.id)]) {
    await assert.rejects(fs.stat(file), {code: 'ENOENT'});
  }
  assert.equal((await f.readJournal()).runtime.runtimePid, process.pid);
  assert.deepEqual((await f.readJournal()).children.sibling, native.children.sibling);
});

test('emptying the archive commits with a live parent and releases shared log data automatically', async t => {
  const f = await fixture(t), repository = path.resolve(__dirname, '..');
  // The writer holds the same lifetime lease as a provider invocation.
  delete f.journal.runtime;
  await fs.writeFile(f.journalFile, JSON.stringify(f.journal));
  const scope = JSON.stringify({ root: f.root, chat_id: 'chat-parent' });
  const log = path.join(f.folder, 'chat-parent/tmp/provider-live/logs/unified.jsonl');
  await fs.mkdir(path.dirname(log), { recursive: true });
  const kept = JSON.stringify({ msg: 'subagent completed', ctx: { subagent_id: 'sibling', output_preview: 'KEEP_LOG_ROW' } }) + '\n';
  await fs.writeFile(log, JSON.stringify({ msg: 'subagent completed', ctx: { subagent_id: 'deleted-active', output_preview: ERASED } }) + '\n' + kept);
  const ready = defer();
  const writer = spawn(python, ['-u', '-c',
    ['import json,sys', 'from engine.chat_isolation import chat_isolation',
      'with chat_isolation(json.loads(sys.argv[1])):',
      ' with open(sys.argv[2],"a") as stream:', '  print("ready",flush=True)',
      '  sys.stdin.readline()', '  stream.write(sys.argv[3])'].join('\n'), scope, log, kept], {cwd: repository});
  const closed = new Promise(resolve => writer.once('close', resolve));
  t.after(async () => { if (writer.exitCode === null) writer.kill(); await closed; });
  writer.once('error', ready.reject);
  writer.stdout.once('data', () => ready.resolve()); writer.stderr.resume();
  await waitForReady(ready.promise, closed);
  const first = await f.store.deleteCompletedSubagents(f.folder, 'chat-parent', ['deleted-original']);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.ok(first.deletedIds.includes('deleted-original'));
  await assert.rejects(fs.stat(path.join(f.folder, f.child.id)), { code: 'ENOENT' });
  assert.equal((await f.store.save(f.folder, f.child)).deleted, true);
  assert.equal((await f.readJournal()).nativeDeletionPending.length, 1);
  assert.equal(writer.exitCode, null);
  const nested = spawnSync(python, ['-c', [
    'import json,sys', 'from engine.chat_isolation import chat_isolation,path_is_readable',
    'scope=json.loads(sys.argv[1])', 'with chat_isolation(scope):',
    ' assert not path_is_readable(sys.argv[2],scope)'
  ].join('\n'), scope, log], {cwd: repository, encoding: 'utf8', timeout: 5000});
  assert.equal(nested.status, 0, nested.stderr);
  assert.match(await fs.readFile(log, 'utf8'), new RegExp(ERASED));
  writer.stdin.end('\n'); assert.equal(await closed, 0);
  assert.equal(await fs.readFile(log, 'utf8'), kept + kept);
  assert.doesNotMatch(await contents(f.root), new RegExp(ERASED));
  assert.equal((await f.readJournal()).nativeDeletionPending, undefined);
});
