// Provider MCP stdio -> engine authority -> Electron storage and durable mail.
// No remote model, existing user chat or active application profile is used.
const { app } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const syncFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { createChatStorage } = require('../src/main/chat-storage');
const { createChatFolderStore } = require('../src/main/chat-folders');
const { createChatMailbox } = require('../src/main/chat-mailbox');
const { buildCatalog, executeChatAction } = require('../src/main/chat-manage');
const { setManageChatHandler, replyManageChat } = require('../src/main/chat-manage-dispatch');
const { createChatMessageBridge } = require('../src/main/chat-message-bridge');
const { FILE_NAME, resolveOwnedChat, messageRequiresCreatorTag } = require('../src/main/chat-management-access');
const { chatFile } = require('../src/shared/project-layout');

const scratch = syncFs.mkdtempSync(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), 'YAAM-history-separation-'));
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
let child, messageBridge;

async function scenario(provider) {
  const root = path.join(scratch, provider), dir = path.join(root, 'YAAM-data/chats');
  await fs.mkdir(dir, { recursive: true });
  const storage = createChatStorage({ useWorker: false, getIdentifierWords: () => ['dolphin', 'turtle'], randomInt: () => 0 });
  const folders = createChatFolderStore(), mailbox = createChatMailbox();
  const formatIdentifier = value => typeof value === 'string' ? value : value.custom || value.word + (value.suffix === '1' ? '' : value.suffix || '');
  const actor = await storage.createEmpty(dir, { title: 'Parent', provider, model: 'test-model', effort: 'high' });
  const oldQuote = 'Crea una chat globale chiamata Archivio.';
  await storage.save(dir, { ...JSON.parse(await fs.readFile(chatFile(dir, actor.id))),
    messages: [{ role: 'user', content: oldQuote }] });
  const nativeChild = 'subchat-' + 'a'.repeat(40), nativeFile = chatFile(dir, nativeChild);
  await fs.mkdir(path.dirname(nativeFile));
  const nativeData = JSON.stringify({ id: nativeChild, subagentOrigin: { parentChatId: actor.id, nativeAgentId: 'fixture-child' },
    messages: [{ role: 'assistant', content: 'NATIVE_CHILD_FIXTURE' }] });
  await fs.writeFile(nativeFile, nativeData);
  const before = await fs.readdir(dir), beforeActor = await fs.readFile(chatFile(dir, actor.id), 'utf8');
  let commits = 0, checks = 0, phases = [];
  messageBridge = await createChatMessageBridge({ sourceId: actor.id, targets: [], requireHostAuthorization: true,
    requiresExplicitTag: target => messageRequiresCreatorTag(dir, actor.id, target),
    resolveTarget: query => resolveOwnedChat(dir, actor.id, query),
    sendMessage: async message => {
      commits++;
      return mailbox.send(dir, { ...message, sourceId: actor.id, sourceRequestId: provider + '-separation' });
    } });
  const deps = { dir, storage, folders, formatIdentifier, isConnected: () => true,
    listModels: async () => ({ ok: true, models: [{ id: 'test-model', efforts: ['high'] }] }),
    catalog: () => buildCatalog({ dir, formatIdentifier, readMetadata: async file => JSON.parse(await fs.readFile(file)),
      listFolders: () => folders.list(dir) }) };
  setManageChatHandler(async (action, fields) => {
    assert.equal(fields.actor_chat_id, actor.id);
    assert.equal(fields.actor_project_root, root);
    const result = await executeChatAction(deps, action, fields, actor.id, fields._authorization);
    return result.ok ? result.result : result;
  });
  const project = path.resolve(__dirname, '..');
  child = spawn(path.join(project, 'engine/.venv-tests/bin/python'), [path.join(__dirname, 'fixtures/manage-chat-engine.py')], {
    cwd: root, env: { ...process.env, PYTHONPATH: project, PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1', ...messageBridge.env },
    stdio: ['pipe', 'pipe', 'pipe'] });
  let result, errorText = '', queue = Promise.resolve(), processingError;
  const deadline = setTimeout(() => child.kill('SIGTERM'), 60000);
  child.stderr.on('data', data => { errorText += data; });
  createInterface({ input: child.stdout }).on('line', line => {
    queue = queue.then(async () => {
      const event = JSON.parse(line);
      if (replyManageChat(child, event)) return;
      if (event.type === 'check') checks++;
      if (event.type === 'result') result = event;
      if (event.type !== 'checkpoint') return;
      phases.push(event.phase);
      if (event.phase === 'denied') {
        assert.deepEqual(await fs.readdir(dir), before, 'denied creation adds no chat, ownership or mailbox');
        assert.equal(commits, 0, 'neither global messaging tool queues a worker after denial');
      } else if (event.phase === 'created') {
        const record = JSON.parse(await fs.readFile(chatFile(dir, event.id)));
        assert.equal(record.provider, provider);
        assert.deepEqual(record.messages, [], 'explicit creation remains empty until a separate send');
        assert.equal(record.subagentOrigin, undefined, 'global creation has no native child identity');
        const ledger = JSON.parse(await fs.readFile(path.join(path.dirname(dir), '.chat-metadata', FILE_NAME)));
        assert.equal(ledger.chats[event.id].creatorChatId, actor.id);
        assert.equal(commits, 0);
      } else if (event.phase === 'messaged') {
        const ledger = await mailbox.list(dir, event.id);
        assert.equal(ledger.ok, true);
        assert.equal(ledger.transfers.length, 1);
        assert.equal(ledger.transfers[0].content, 'Messaggio globale autorizzato.');
        assert.equal(ledger.transfers[0].sourceId, actor.id);
        assert.equal(ledger.transfers[0].targetId, event.id);
        assert.equal(ledger.transfers[0].status, 'pending', 'durable delivery is queued, not a fabricated model reply');
        assert.equal(commits, 1, 'both transports share one durable delivery');
      }
      assert.equal(await fs.readFile(nativeFile, 'utf8'), nativeData, 'global operations preserve native child data');
      const actorData = await fs.readFile(chatFile(dir, actor.id), 'utf8');
      if (event.phase === 'messaged') {
        // The global send persists one outgoing transfer. The conversation
        // and native child must otherwise be identical to the originals.
        const { correspondence, ...unchanged } = JSON.parse(actorData);
        assert.deepEqual(unchanged, JSON.parse(beforeActor));
        assert.equal(correspondence.length, 1);
        assert.equal(correspondence[0].id, (await mailbox.list(dir, event.id)).transfers[0].id);
        assert.equal(correspondence[0].content, 'Messaggio globale autorizzato.');
      } else {
        assert.equal(actorData, beforeActor);
      }
    }).catch(error => { processingError = error; child.kill('SIGTERM'); });
  });
  child.stdin.write(JSON.stringify({ scenario: 'separation', provider, root, actor: actor.id, nativeChild, oldQuote,
    blockedTarget: 'chat-228b0d8e-2921-4ce2-b47d-54347b265788' }) + '\n');
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  clearTimeout(deadline);
  await queue;
  if (processingError) throw processingError;
  assert.equal(code, 0, errorText);
  assert.equal(result?.ok, true, errorText);
  assert.equal(result.provider, provider);
  assert.equal(result.tools, 13);
  assert.deepEqual(phases, ['denied', 'created', 'messaged']);
  assert.equal(commits, 1);
  await messageBridge.close();
  messageBridge = null;
  console.log(`PASS ${provider}: ${checks} real MCP calls, denied swimsuit fallback without side effects, explicit global creation and one durable message.`);
}

app.whenReady().then(async () => {
  for (const provider of ['openai', 'claude', 'grok', 'qwen', 'antigravity']) await scenario(provider);
}).then(async () => { await fs.rm(scratch, { recursive: true, force: true }); app.exit(0); }, async error => {
  console.error(error.stack || error);
  if (child && child.exitCode === null) child.kill('SIGTERM');
  await messageBridge?.close();
  console.error('Synthetic test files:', scratch);
  app.exit(1);
});
