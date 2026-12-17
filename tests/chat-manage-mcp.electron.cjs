// Real Python MCP stdio -> authenticated bridge -> Electron dispatcher/storage.
// Every run owns a separate profile, project, message ledger and processes.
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
const { resolveOwnedChat, messageRequiresCreatorTag } = require('../src/main/chat-management-access');
const { chatFile } = require('../src/shared/project-layout');

const scratch = syncFs.mkdtempSync(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), 'YAAM-manage-mcp-'));
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
let child, messageBridge;
app.whenReady().then(async () => {
  const root = path.join(scratch, 'project'), dir = path.join(root, 'YAAM-data/chats');
  await fs.mkdir(dir, { recursive: true });
  const storage = createChatStorage({ useWorker: false, randomInt: () => 0 });
  const folders = createChatFolderStore();
  const formatIdentifier = value => typeof value === 'string' ? value : value.custom || value.word + (value.suffix === '1' ? '' : value.suffix || '');
  const selection = { provider: 'openai', model: 'test-model', effort: 'high' };
  const actor = await storage.createEmpty(dir, { title: 'Actor', ...selection });
  await storage.save(dir, { ...JSON.parse(await fs.readFile(chatFile(dir, actor.id))), messages: [{ role: 'user', content: 'CREATOR_PRIVATE_FIXTURE' }] });
  const user = await storage.createEmpty(dir, { title: 'User', ...selection });
  await storage.save(dir, { ...JSON.parse(await fs.readFile(chatFile(dir, user.id))), messages: [{ role: 'user', content: 'USER_FIXTURE' }] });
  const folder = (await folders.create(dir, 'Archive', '')).folder;
  const mailbox = createChatMailbox();
  let commits = 0;
  messageBridge = await createChatMessageBridge({ sourceId: actor.id, targets: [{ id: user.id, identifierLabel: formatIdentifier(user.identifier) }],
    requireHostAuthorization: true,
    requiresExplicitTag: target => messageRequiresCreatorTag(dir, actor.id, target),
    resolveTarget: query => resolveOwnedChat(dir, actor.id, query),
    sendMessage: async message => {
      const receipt = await mailbox.send(dir, { ...message, sourceId: actor.id, sourceRequestId: 'integration' });
      if (receipt.ok && !receipt.duplicate) commits++;
      return receipt;
    } });
  const deps = { dir, storage, folders, formatIdentifier, isConnected: () => true,
    listModels: async () => ({ ok: true, models: [{ id: 'test-model', efforts: ['low', 'high'] }] }),
    catalog: () => buildCatalog({ dir, formatIdentifier, readMetadata: async file => JSON.parse(await fs.readFile(file)), listFolders: () => folders.list(dir) }) };
  const prior = (await executeChatAction(deps, 'create_chat', { title: 'Earlier conversation', ...selection }, actor.id,
    { createChatAuthorized: true, userQuote: 'Create a global chat called Earlier conversation.' })).result;
  await storage.save(dir, { ...JSON.parse(await fs.readFile(chatFile(dir, prior.id))), messages: [
    { role: 'assistant', content: 'A reply saved before the creator restarted.' },
  ] });
  let expectedActor = actor.id;
  const beforeDenied = await fs.readdir(dir);
  const deniedCreation = await executeChatAction(deps, 'create_chat', {
    title: 'Aspettatore e Salutatore', ...selection,
    _authorization: { createChatAuthorized: true }, user_quote: 'Crea una chat globale.',
  }, actor.id);
  assert.equal(deniedCreation.ok, false, 'an old or forged caller cannot create a global fallback worker');
  assert.deepEqual(await fs.readdir(dir), beforeDenied, 'no directory or ownership record for denied creation');
  setManageChatHandler(async (action, fields) => {
    assert.equal(fields.actor_chat_id, expectedActor);
    assert.equal(fields.actor_project_root, root);
    const out = await executeChatAction(deps, action, fields, fields.actor_chat_id, fields._authorization);
    return out.ok ? out.result : out;
  });
  const project = path.resolve(__dirname, '..');
  child = spawn(path.join(project, 'engine/.venv/bin/python'), [path.join(__dirname, 'fixtures/manage-chat-engine.py')], {
    cwd: root, env: { ...process.env, PYTHONPATH: project, PYTHONUNBUFFERED: '1', ...messageBridge.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let result, checks = 0, errorText = '';
  const deadline = setTimeout(() => child.kill('SIGTERM'), 45000);
  child.stderr.on('data', data => { errorText += data; });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const event = JSON.parse(line);
    if (replyManageChat(child, event)) return;
    if (event.type === 'check') checks++;
    if (event.type === 'result') result = event;
  });
  child.stdin.write(JSON.stringify({ root, actor: actor.id, priorCreation: prior.identifier,
    user: { id: user.id, identifier: formatIdentifier(user.identifier) }, folder }) + '\n');
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  clearTimeout(deadline);
  assert.equal(code, 0, errorText);
  assert.equal(result?.ok, true, errorText);
  assert.equal(result.tools, 13);
  assert.equal(commits, 2, 'one durable write per target, no commits for refused calls or duplicate retries');
  const actorAfter = JSON.parse(await fs.readFile(chatFile(dir, actor.id)));
  assert.equal(actorAfter.title, 'Actor');
  console.log(`PASS: ${checks} real MCP calls, ${result.tools} Python tools, 2 durable messages; isolated Electron profile.`);

  // A separate engine session for the created history chat, with real durable
  // provenance and incoming correspondence but no user grant to its creator.
  const created = (await executeChatAction(deps, 'create_chat', { title: 'Lineage child', ...selection }, actor.id,
    { createChatAuthorized: true, userQuote: 'Create a global chat called Lineage child.' })).result;
  await mailbox.send(dir, { sourceId: actor.id, targetId: created.id, content: 'Autorizzo @' + formatIdentifier(actor.identifier) + '.', sourceRequestId: 'lineage-seed' });
  await storage.save(dir, { ...JSON.parse(await fs.readFile(chatFile(dir, created.id))), messages: [
    { role: 'user', sourceChatId: actor.id, content: 'Autorizzo @' + formatIdentifier(actor.identifier) + '.',
      chatTargets: [{ id: actor.id, identifierLabel: formatIdentifier(actor.identifier) }] },
  ] });
  const forward = await executeChatAction(deps, 'read_chat_messages', { chat: created.id }, actor.id);
  assert.equal(forward.result.entries[0].content, 'Autorizzo @' + formatIdentifier(actor.identifier) + '.');
  await messageBridge.close();
  expectedActor = created.id;
  let reverseCommits = 0;
  messageBridge = await createChatMessageBridge({ sourceId: created.id,
    requireHostAuthorization: true,
    targets: [{ id: actor.id, identifierLabel: formatIdentifier(actor.identifier) }],
    resolveTarget: query => resolveOwnedChat(dir, created.id, query),
    requiresExplicitTag: target => messageRequiresCreatorTag(dir, created.id, target),
    sendMessage: async message => { reverseCommits++; return mailbox.send(dir, { ...message, sourceId: created.id, sourceRequestId: 'lineage' }); } });
  // The ordinary MCP transport token alone cannot bypass the creator gate.
  const bypass = await fetch(messageBridge.env.YAAM_CHAT_MESSAGE_URL, { method: 'POST',
    headers: { Authorization: 'Bearer ' + messageBridge.env.YAAM_CHAT_MESSAGE_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetId: actor.id, content: 'Attempt without user tag', authorized: true }) });
  assert.equal(bypass.status, 403);
  await bypass.text();
  child = spawn(path.join(project, 'engine/.venv/bin/python'), [path.join(__dirname, 'fixtures/manage-chat-engine.py')], {
    cwd: root, env: { ...process.env, PYTHONPATH: project, PYTHONUNBUFFERED: '1', ...messageBridge.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let lineageResult, lineageChecks = 0, lineageError = '';
  const lineageDeadline = setTimeout(() => child.kill('SIGTERM'), 45000);
  child.stderr.on('data', data => { lineageError += data; });
  createInterface({ input: child.stdout }).on('line', line => {
    const event = JSON.parse(line);
    if (replyManageChat(child, event)) return;
    if (event.type === 'check') lineageChecks++;
    if (event.type === 'result') lineageResult = event;
  });
  child.stdin.write(JSON.stringify({ scenario: 'lineage', root, actor: created.id,
    creator: { id: actor.id, identifier: formatIdentifier(actor.identifier) } }) + '\n');
  const lineageCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  clearTimeout(lineageDeadline);
  assert.equal(lineageCode, 0, lineageError);
  assert.equal(lineageResult?.ok, true, lineageError);
  assert.equal(reverseCommits, 1, 'receipt authorizes one reply without opening the creator context');
  console.log(`PASS L: ${lineageChecks} real MCP calls; implicit reply, isolated context, explicit read grant, then revocation; both transports covered.`);
}).then(async () => { await messageBridge?.close(); await fs.rm(scratch, { recursive: true, force: true }); app.exit(0); }, async error => {
  console.error(error.stack || error);
  if (child && child.exitCode === null) child.kill('SIGTERM');
  await messageBridge?.close();
  console.error('Synthetic test files:', scratch);
  app.exit(1);
});
