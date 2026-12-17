const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createChatStorage } = require('../src/main/chat-storage');
const { createLiveChatRunner } = require('../src/main/live-chat-runner');
const { createChatRunPool } = require('../src/main/chat-run');
const { registerChatRunIpc } = require('../src/main/chat-run-ipc');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');

async function fixture(t) {
  const base = path.resolve(__dirname, '../.cache/agy-recovery-host-tests');
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'case-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'YAAM-data/chats'), own = path.join(folder, 'chat-parent');
  await fs.mkdir(own, { recursive: true });
  const filename = path.join(own, 'chat-parent.json');
  const original = { id: 'chat-parent', provider: 'antigravity', model: '', effort: '', permissionMode: 'antigravity:request-review',
    identifier: { word: 'pineapple', suffix: '1' }, identifierColor: '#aa6688',
    messages: [{ role: 'user', content: 'OLD_HISTORY' }], title: 'Recovery' };
  const checkpointChat = { ...original, compaction: { summary: 'EXACT CHECKPOINT', through: 1 }, dismissedSubagents: ['retired-child'] };
  const proposal = { contextToken: 'saved:reopen', journalToken: 'saved', threadId: 'new-parent',
    checkpoint: 'EXACT CHECKPOINT', checkpointChat };
  await fs.writeFile(filename, JSON.stringify({ ...original, messages: [...original.messages, { role: 'user', content: 'NEW_USER' }] }));
  await fs.writeFile(path.join(own, 'native-child-generations.json'), JSON.stringify({ version: 1, parentChatId: 'chat-parent', children: {},
    parentReset: { phase: 'prepared', token: 'saved', newParentId: 'new-parent', checkpoint: proposal.checkpoint, checkpointChat } }));
  const storage = createChatStorage({ useWorker: false });
  return { root, folder, filename, original, proposal, storage, read: async () => JSON.parse(await fs.readFile(filename, 'utf8')) };
}

test('cold recovery commits the saved checkpoint, preserves new tail and rejects stale renderer saves', async t => {
  const f = await fixture(t);
  const recovered = await f.storage.recoverNativeCheckpoint(f.folder, 'chat-parent', f.proposal);
  assert.equal(recovered.ok, true, recovered.detail);
  let saved = await f.read();
  assert.equal(saved.compaction.summary, 'EXACT CHECKPOINT');
  assert.equal(saved.messages.at(-1).content, 'NEW_USER');
  assert.deepEqual(saved.dismissedSubagents, ['retired-child']);
  assert.equal((await f.storage.save(f.folder, { ...f.original, messages: saved.messages })).ok, true);
  saved = await f.read();
  assert.equal(saved.compaction.summary, 'EXACT CHECKPOINT');
  assert.equal(saved.nativeContextRecovery.token, 'saved');
  assert.deepEqual(saved.dismissedSubagents, ['retired-child']);
});

test('cold recovery refuses mismatched receipts and edited history without writing', async t => {
  const f = await fixture(t);
  const before = await fs.readFile(f.filename, 'utf8');
  for (const change of [{ journalToken: 'wrong' }, { threadId: 'old-parent' }, { checkpoint: 'different' }]) {
    assert.equal((await f.storage.recoverNativeCheckpoint(f.folder, 'chat-parent', { ...f.proposal, ...change })).ok, false);
    assert.equal(await fs.readFile(f.filename, 'utf8'), before);
  }
  const edited = await f.read(); edited.messages[0].content = 'USER_EDIT';
  await fs.writeFile(f.filename, JSON.stringify(edited));
  assert.match((await f.storage.recoverNativeCheckpoint(f.folder, 'chat-parent', f.proposal)).detail, /history changed/);
});

test('trusted IPC carries only the host recovery callback and revokes it when its project changes', async t => {
  const f = await fixture(t), handlers = new Map(), calls = [];
  const page = path.resolve(__dirname, '../src/renderer/project.html');
  let current = f.root, received;
  const sender = Object.assign(new EventEmitter(), { id: 17, mainFrame: { url: pathToFileURL(page).href },
    isDestroyed: () => false, send: () => {} });
  registerChatRunIpc({ ipcMain: { handle: (key, action) => handlers.set(key, action) }, projectPage: page,
    getProjectRoot: () => current, runner: { runChat: async (_payload, _chunk, scope) => { received = scope; return { ok: true }; } },
    commitRecoveredCheckpoint: async (...args) => { calls.push(args); return { ok: true }; } });
  await handlers.get('chat:run')({ sender, senderFrame: sender.mainFrame }, { conversationId: 'chat-parent', sourceText: 'NEW', commitRecoveredCheckpoint: 'renderer-input' });
  assert.equal((await received.commitRecoveredCheckpoint(f.proposal)).ok, true);
  assert.deepEqual(calls[0], [f.root, 'chat-parent', f.proposal]);
  current = path.join(f.root, 'other');
  assert.equal((await received.commitRecoveredCheckpoint(f.proposal)).ok, false);
  assert.equal(calls.length, 1);
});

const nativeFixture = String.raw`
const readline=require('node:readline');let current;
const emit=x=>process.stdout.write(JSON.stringify(x)+'\n');
readline.createInterface({input:process.stdin}).on('line', line=>{
 const m=JSON.parse(line);
 if(m.type==='context_control') {
   emit({type:'context_control_result',controlId:m.controlId,result:{ok:m.operation==='release',released:m.operation==='release'}});
   if(m.operation==='release') emit({type:'result',requestId:current.requestId,result:{ok:true,stdout:'NEW_USER'}});
 } else if(m.type==='close_session') process.exit(0);
 else if(!m.type) {current=m;emit({type:'context_mutation',active:true});emit({type:'context_recovery_prepared',result:current.fixtureProposal});}
});`;
test('production run pool sends release only after real storage completes and reports recovery to renderer', async t => {
  const f = await fixture(t), writes = [], chunks = [];
  let entered, complete;
  const started = new Promise(resolve => entered = resolve), gate = new Promise(resolve => complete = resolve);
  const runner = createChatRunPool({ resolvePython: async () => process.execPath,
    spawn: (bin, _args, options) => {
      const child = spawn(bin, ['-e', nativeFixture], options), write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (value, ...args) => { writes.push(JSON.parse(String(value))); return write(value, ...args); };
      return child;
    }, terminateTree: child => child.kill(), controlTimeoutMs: 1000 });
  t.after(() => runner.stopChat());
  const pending = runner.runChat({ provider: 'antigravity', permissionMode: 'antigravity:request-review', conversationId: 'chat-parent',
    requestId: 'new', prompt: 'OLD_HISTORY plus NEW_USER', sourceText: 'NEW_USER', cwd: f.root, liveSession: true, fixtureProposal: f.proposal }, chunk => chunks.push(chunk), {
    projectRoot: f.root,
    commitRecoveredCheckpoint: async proposal => { entered(); await gate; return f.storage.recoverNativeCheckpoint(f.folder, 'chat-parent', proposal); },
  });
  await started;
  assert.equal(writes.some(x => x.operation === 'release'), false);
  assert.equal((await f.read()).compaction, undefined);
  complete();
  assert.equal((await pending).ok, true);
  assert.equal((await f.read()).compaction.summary, 'EXACT CHECKPOINT');
  assert.deepEqual(writes.filter(x => x.type === 'context_control').map(x => x.operation), ['release']);
  assert.ok(chunks.some(x => x.stream === 'context-recovered' && x.checkpoint.nativeContextRecovery.token === 'saved'));
});

test('host save failure sends abort and keeps the native recovery barrier', async t => {
  const f = await fixture(t), writes = [];
  const runner = createLiveChatRunner({ resolvePython: async () => process.execPath,
    spawn: (bin, _args, options) => {
      const child = spawn(bin, ['-e', nativeFixture], options), write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (value, ...args) => { writes.push(JSON.parse(String(value))); return write(value, ...args); };
      return child;
    }, terminateTree: child => child.kill(), controlTimeoutMs: 1000 });
  t.after(() => runner.stopChat());
  const result = await runner.runChat({ provider: 'antigravity', permissionMode: 'antigravity:request-review', conversationId: 'chat-parent',
    requestId: 'failed', prompt: 'OLD_HISTORY plus NEW_USER', sourceText: 'NEW_USER', cwd: f.root, fixtureProposal: f.proposal }, () => {}, {
    commitRecoveredCheckpoint: async () => ({ ok: false, detail: 'injected host disk error' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.recoveryRequired, true);
  assert.match(result.detail, /injected host disk error/);
  assert.deepEqual(writes.filter(x => x.type === 'context_control').map(x => x.operation), ['abort']);
  assert.equal(runner.hasContextMutation(), true);
  assert.equal((await f.read()).compaction, undefined);
});
