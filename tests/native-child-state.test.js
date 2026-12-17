const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const execute = promisify(execFile);
const root = path.resolve(__dirname, '..');
const python = path.join(root, 'engine', '.venv', 'bin', 'python');
const { createChatStorage } = require('../src/main/chat-storage');
const worker = require('../src/main/chat-storage-worker');
const { taskAwareVersion } = require('../src/main/subagent-task-state');
const { createChatMessageBridge, ENV_URL, ENV_TOKEN, ENV_CHILD_TOKEN } = require('../src/main/chat-message-bridge');
const { registerChatRunIpc } = require('../src/main/chat-run-ipc');
const { createChatMailbox } = require('../src/main/chat-mailbox');

async function fixture(t) {
  const project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-child-state-')));
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  const folder = path.join(project, 'YAAM-data/chats');
  const id = `subchat-${createHash('sha256').update(JSON.stringify(['parent', 'native-child'])).digest('hex').slice(0, 40)}`;
  const file = identity => path.join(folder, identity, `${identity}.json`);
  const write = async (filename, data) => { await fs.mkdir(path.dirname(filename), { recursive: true }); await fs.writeFile(filename, JSON.stringify(data)); };
  await write(file('parent'), { id: 'parent', title: 'Parent', messages: [], tasks: [{ id: 'parent-task', text: 'Parent work' }] });
  await write(file('external'), { id: 'external', title: 'External', messages: [] });
  await write(file(id), { id, title: 'Child work', subagentOrigin: { chatId: 'parent', id: 'native-child', title: 'Child work' }, messages: [] });
  await execute(python, ['-c', `import sys\nfrom engine.chat_scope import build_chat_scope\nfrom engine.subagent_scope import capture_subagent_scope,persist_subagent_scope\ns=build_chat_scope({'conversationId':'parent','sourceText':'Use @External','chatTargets':[{'id':'external','identifierLabel':'External'}],'chatMentionTargets':['external']},sys.argv[1])\na=capture_subagent_scope(s,'native-child',provider='openai')\npersist_subagent_scope(sys.argv[1],a['childChatId'],a)`, project],
    { cwd: root, env: { ...process.env, PYTHONPATH: root }, timeout: 15000 });
  return { project, folder, id, file, write };
}

test('native task sidecar survives stale saves, cached reads and mid-save concurrent updates', async t => {
  const f = await fixture(t);
  const sidecar = path.join(f.folder, f.id, 'native-tasks.json');
  const state = (revision, tasks) => ({ version: 1, chatId: f.id, parentChatId: 'parent', agentId: 'native-child', revision, tasks });
  const old = JSON.parse(await fs.readFile(f.file(f.id), 'utf8'));
  const one = [{ id: 'one', text: 'Child work', done: false }];
  await f.write(sidecar, state(1, one));
  await worker.request('read', { filename: f.file(f.id) }); // Warm transcript cache before update.
  const beforeVersion = await taskAwareVersion(f.file(f.id), 'unchanged-transcript', fs);
  let intercept = true;
  const store = createChatStorage({ useWorker: false, fileSystem: { ...fs,
    async writeFile(filename, text, options) {
      if (intercept && path.basename(filename).startsWith(`.${f.id}.json.`)) {
        intercept = false;
        await f.write(sidecar, state(2, [])); // Native update after Electron's read.
      }
      return fs.writeFile(filename, text, options);
    },
  } });
  assert.equal((await store.save(f.folder, { ...old, tasks: [{ id: 'stale', text: 'Wrong' }] })).ok, true);
  const current = await worker.request('read', { filename: f.file(f.id) });
  assert.equal(current.tasksRevision, 2);
  assert.equal(current.tasks, undefined, 'empty authoritative list cannot be resurrected');
  assert.notEqual(await taskAwareVersion(f.file(f.id), 'unchanged-transcript', fs), beforeVersion);
  await worker.request('write', { filename: f.file(f.id), chat: { ...old, tasks: one } });
  assert.equal(JSON.parse(await fs.readFile(f.file(f.id), 'utf8')).tasks, undefined);
  assert.equal(JSON.parse(await fs.readFile(f.file('parent'), 'utf8')).tasks[0].id, 'parent-task');
});

test('real Python authenticated child routing reaches mailbox with child sender, never parent or sibling', async t => {
  const f = await fixture(t), handlers = new Map(), page = path.join(root, 'src/renderer/project.html');
  const mailbox = createChatMailbox();
  let send;
  const sender = Object.assign(new EventEmitter(), { id: 71, mainFrame: { url: pathToFileURL(page).href }, isDestroyed: () => false });
  registerChatRunIpc({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, projectPage: page,
    getProjectRoot: () => f.project, runner: { runChat: async (_payload, _chunk, scope) => { send = scope.sendMessage; return { ok: true }; } },
    sendMessage: async ({ projectRoot, ...input }) => mailbox.send(path.join(projectRoot, 'YAAM-data/chats'), input),
  });
  // The current parent's contact list is empty. The child's birth snapshot
  // still holds its explicit external tag; parent followups cannot change it.
  await handlers.get('chat:run')({ sender, senderFrame: sender.mainFrame },
    { requestId: 'native-turn', conversationId: 'parent', chatTargets: [] });
  const bridge = await createChatMessageBridge({ sourceId: 'parent', targets: [], sendMessage: send });
  t.after(() => bridge.close());
  const post = async (nativeSource, token = '') => {
    const r = await fetch(bridge.env[ENV_URL], { method: 'POST', headers: { Authorization: `Bearer ${bridge.env[ENV_TOKEN]}`,
      'Content-Type': 'application/json', 'X-YAAM-Child-Capability': token },
      body: JSON.stringify({ targetId: 'external', content: 'Forgery', nativeSource }) });
    return r.status;
  };
  const nativeSource = { chatId: f.id, parentChatId: 'parent', agentId: 'native-child', authorizedTargetId: 'external' };
  assert.equal(await post(nativeSource), 403);
  assert.equal(await post(nativeSource, 'é'.repeat(64)), 403);
  assert.equal(await post({ ...nativeSource, chatId: 'subchat-' + '0'.repeat(40) }, bridge.env[ENV_CHILD_TOKEN]), 409);
  const script = `import sys,json\nfrom engine.chat_scope import build_chat_scope\nfrom engine.native_mcp_routing import NativeMCPRouter,TICKET_FIELD\nr=NativeMCPRouter(build_chat_scope({'conversationId':'parent'},sys.argv[1]),'openai')\ntry:\n for target in ['parent',sys.argv[2],'unmentioned','external']:\n  try:\n   a=r.authorize('openai',{'agent_id':'native-child','tool_name':'mcp__YAAM_chat_messages__send_chat_message','tool_input':{'target_id':target,'content':'Verified child result'},'cwd':sys.argv[1]})['arguments']\n   ticket=a.pop(TICKET_FIELD)\n   print(json.dumps({'target':target,'result':r.redeem('YAAM_chat_messages','send_chat_message',a,ticket)}))\n  except ValueError as e:print(json.dumps({'target':target,'error':str(e)}))\nfinally:r.close()`;
  const childEnv = { ...process.env, ...bridge.env, PYTHONPATH: root };
  // Empty scope paths are invalid; omit inherited scope settings entirely.
  delete childEnv.YAAM_CHAT_SCOPE_JSON;
  delete childEnv.YAAM_CHAT_SCOPE_FILE;
  const { stdout } = await execute(python, ['-c', script, f.project, 'subchat-' + '1'.repeat(40)],
    { cwd: root, env: childEnv, timeout: 20000 });
  const results = stdout.trim().split('\n').map(JSON.parse);
  assert.ok(results.slice(0, 3).every(row => row.error));
  assert.ok(results[3].result, JSON.stringify(results));
  assert.equal(results[3].result.result.sent, true);
  const ledger = await mailbox.list(f.folder);
  assert.equal(ledger.transfers.length, 1);
  assert.equal(ledger.transfers[0].sourceId, f.id);
  assert.equal(ledger.transfers[0].targetId, 'external');
  assert.equal(ledger.transfers[0].source.title, 'Child work');
  // Archive revokes even the private host callback before another commit.
  const child = JSON.parse(await fs.readFile(f.file(f.id), 'utf8'));
  await f.write(f.file(f.id), { ...child, subagentArchived: true });
  assert.equal((await send({ targetId: 'external', content: 'Too late', nativeSource })).ok, false);
  assert.equal((await mailbox.list(f.folder)).transfers.length, 1);
});
