/* Real main/preload/IPC/storage/run pool and renderer, with a deterministic
 * provider boundary. Only the host metadata Python helper is launched.
 * Run: node_modules/.bin/electron tests/chat-offline-checkpoint.electron.cjs
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { launch } = require('./code-editor-app.cjs');
const repository = path.resolve(__dirname, '..');
const output = process.env.YAAM_OFFLINE_UI_REPORT || path.join(repository, '.cache/offline-checkpoint-electron-report.json');
const childId = 'subchat-' + createHash('sha256').update(JSON.stringify(['chat-parent', 'original-native'])).digest('hex').slice(0, 40);
const calls = [], receipts = [], helperPids = [], helperExits = [], failures = [], checks = [];
let pool, folder, maintenanceResolve, maintenanceMode = 'missing-ack';
const selection = { provider: 'claude', model: 'claude-test', effort: 'high', permissionMode: 'claude:bypassPermissions' };
const summary = 'SAVED OFFLINE SUMMARY: preserve the original task and its authorized files.';
let initialSnapshot;

const harness = launch({ language: 'it', connectors: { claude: 'connected' }, beforeMain({ project }) {
  const connectors = require('../src/shared/connectors');
  connectors.listProviderModels = async provider => ({ ok: true, defaultModel: 'claude-test',
    models: [{ id: 'claude-test', label: 'Fixture model', efforts: ['high'], contextWindow: 128000 }], efforts: ['high'] });
  connectors.listProviderUsage = async () => ({ ok: true });
  folder = path.join(project, 'YAAM-data/chats');
  for (const id of ['chat-parent', childId]) fs.mkdirSync(path.join(folder, id), { recursive: true });
  const item = { id: 'original-native', title: 'Stable child task', titleSource: 'reported', status: 'waiting',
    taskSummary: 'Original child task', output: 'Prior child result', childChatId: childId };
  const parent = { id: 'chat-parent', title: 'Offline checkpoint parent', ...selection, kb: [], messages: [
    { role: 'user', content: 'PARENT ORIGINAL HISTORY' },
    { role: 'assistant', content: 'Parent remains available.', status: 'complete', subagents: [item] }] };
  const child = { id: childId, title: item.title, ...selection, kb: [],
    subagentOrigin: { chatId: 'chat-parent', id: item.id, title: item.title, status: 'waiting' }, messages: [
      { role: 'user', content: 'Original task and requirements. '.repeat(120) },
      { role: 'assistant', content: 'Prior child findings and decisions. '.repeat(120), status: 'complete' }] };
  for (const chat of [parent, child]) fs.writeFileSync(path.join(folder, chat.id, chat.id + '.json'), JSON.stringify(chat));
  const snapshot = { version: 1, agentId: item.id, childChatId: childId, parentChatId: 'chat-parent', ...selection,
    mcpServers: [], scope: { root: project, chat_id: childId, subagent_parent_chat_id: 'chat-parent' } };
  initialSnapshot = JSON.stringify(snapshot);
  fs.writeFileSync(path.join(folder, childId, 'subagent-scope.json'), initialSnapshot);
  fs.writeFileSync(path.join(folder, childId, 'native.json'), JSON.stringify({ id: item.id, parentChatId: 'chat-parent',
    title: item.title, aliases: [], type: 'general-purpose', messages: [], status: 'completed' }));
  const childProcess = require('node:child_process'), originalExecFile = childProcess.execFile;
  childProcess.execFile = function (...args) {
    const child = originalExecFile.apply(this, args);
    if (args[1]?.includes('engine.native_child_offline')) {
      helperPids.push(child.pid); child.once('close', (code, signal) => helperExits.push({ pid: child.pid, code, signal }));
    }
    return child;
  };
  const runner = require('../src/main/chat-run');
  pool = runner.createChatRunPool({ resolvePython: async () => path.join(repository, 'engine/.venv/bin/python'),
    createRunner: () => {
      let active = false, activeRequestId;
      return { hasActiveRun: () => active, holdChatSession: () => ({ ok: true }),
        runChat: async payload => {
          calls.push({ kind: 'run', payload: structuredClone(payload) });
          if (payload.mode === 'compact') return { ok: true, output: summary };
          active = true;
          activeRequestId = payload.requestId;
          if (payload.requestId.startsWith('YAAM-maintenance-')) {
            if (maintenanceMode === 'hold') return new Promise(resolve => { maintenanceResolve = resolve; });
            return { ok: true, requestId: payload.requestId };
          }
          return { ok: true, output: 'DEPENDENT WORK EXECUTED' };
        },
        replaceContext: async payload => {
          calls.push({ kind: 'native', payload: structuredClone(payload) });
          return { ok: true, inactive: true }; // Explicitly missing native ACK.
        },
        followupChat: async payload => { calls.push({ kind: 'delivered-followup', payload }); return { ok: true, accepted: true }; },
        controlSubagent: async payload => { calls.push({ kind: 'delivered-control', payload }); return { ok: true, accepted: true }; },
        stopChat: async requestId => {
          calls.push({ kind: 'stop', requestId });
          if (requestId && requestId !== activeRequestId) return { ok: true, stopped: false };
          active = false;
          const resolve = maintenanceResolve; maintenanceResolve = null;
          resolve?.({ ok: false, cancelled: true, requestId });
          return { ok: true, stopped: true };
        } };
    } });
  const replace = pool.replaceContext;
  pool.replaceContext = async (...args) => {
    const result = await replace(...args); receipts.push(structuredClone(result)); return result;
  };
  Object.assign(runner, pool);
} });
const { page, until } = harness;
const saved = id => JSON.parse(fs.readFileSync(path.join(folder, id, id + '.json')));
const journal = () => JSON.parse(fs.readFileSync(path.join(folder, 'chat-parent/native-child-generations.json')));
async function test(name, run) {
  try { await run(); checks.push(name); process.stdout.write('PASS ' + name + '\n'); }
  catch (error) { failures.push({ name, error: error.stack }); process.stdout.write('FAIL ' + name + ': ' + error.stack + '\n'); }
}
async function open(id) {
  await page(`YAAMChat.show();YAAMChat.openChat(${JSON.stringify(id)})`);
  await until(() => page(`YAAMChat.active()?.id===${JSON.stringify(id)}&&!document.getElementById('chat-input').disabled`), 'open ' + id);
}
async function input(text, enter = false) {
  await page(`(()=>{const input=document.getElementById('chat-input');input.value=${JSON.stringify(text)};input.dispatchEvent(new Event('input',{bubbles:true}));${enter ? "input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));" : ''}})()`);
}
async function state() {
  return page(`(()=>{const api=YAAMChat.active();return {id:api.id,running:api.isRunning,draft:document.getElementById('chat-input').value,
    messages:structuredClone(api.chat.messages),compaction:structuredClone(api.chat.compaction||null),
    feedback:[...api.root.querySelectorAll('.chat-compaction-feedback')].map(el=>el.textContent),
    errors:[...api.root.querySelectorAll('.chat-error')].map(el=>el.textContent),
    queue:[...api.root.querySelectorAll('.chat-queue-item')].map(el=>el.textContent),
    pause:document.getElementById('chat-queue-pause').getAttribute('aria-pressed')}})()`);
}

async function main() {
  await harness.start();
  harness.win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_event, callback) => callback({ cancel: true }));
  await test('inactive child summary is saved through the real UI, storage and host helper', async () => {
    await open(childId); await input('UNSENT CHILD DRAFT');
    await page(`document.getElementById('chat-YAAM-compact').click()`);
    await until(() => saved(childId).compaction?.summary === summary, 'offline summary persisted');
    await until(() => page('!YAAMChat.active().isRunning'), 'compaction completed');
    const ui = await state(), entry = journal().children['original-native'];
    assert.equal(ui.draft, 'UNSENT CHILD DRAFT'); assert.equal(ui.compaction.summary, summary);
    assert.equal(entry.phase, 'offline'); assert.equal(entry.offlineCheckpoint.saved, true);
    assert.ok(entry.retiredIds.includes('original-native'));
    assert.equal(fs.readFileSync(path.join(folder, childId, 'subagent-scope.json'), 'utf8'), initialSnapshot);
    assert.ok(receipts.some(item => item.nativePending === true));
    assert.equal(receipts.some(item => item.contextReplaced === true), false);
    assert.equal(calls.some(item => item.kind === 'native'), false);
    assert.equal(ui.feedback.length, 1); assert.match(ui.feedback[0], /Cronologia YAAM riassunta/);
    assert.doesNotMatch(ui.feedback[0], /nativo.*(?:applicato|compattato)|native.*(?:applied|compacted)/i);
  });
  if (failures.length) return;
  await test('missing native ACK surfaces an error and never delivers dependent user work', async () => {
    await open('chat-parent'); await input('USER WORK MUST SURVIVE FAILURE', true);
    await until(() => calls.some(item => item.kind === 'native'), 'maintenance native request');
    await until(() => page('!YAAMChat.active().isRunning'), 'failure displayed');
    await page('YAAMChat.flushPendingState()');
    const ui = await state();
    const message = require('./flat-translations.cjs').it['The provider did not acknowledge the saved child checkpoint.'];
    assert.ok(ui.errors.some(value => value.includes(message)), JSON.stringify(ui.errors));
    assert.ok(saved('chat-parent').messages.some(message => message.role === 'user' && message.content === 'USER WORK MUST SURVIVE FAILURE'));
    assert.equal(calls.filter(item => item.kind === 'run' && !item.payload.mode && !item.payload.requestId.startsWith('YAAM-maintenance-')).length, 0);
    assert.equal(journal().children['original-native'].phase, 'offline');
    assert.equal(saved(childId).compaction.summary, summary);
    const later = await page(`Promise.all([YAAM.followupChat({conversationId:'chat-parent',requestId:'late',activeRequestId:'old',...${JSON.stringify(selection)},input:'DO NOT DELIVER'}),
      YAAM.controlSubagent({conversationId:'chat-parent',agentId:'original-native',action:'message',content:'DO NOT DELIVER'})])`);
    assert.ok(later.every(result => result.ok === false));
    assert.equal(calls.some(item => item.kind.startsWith('delivered-')), false);
  });
  if (failures.length) return;
  await test('Stop during a retry preserves pending text and allows editing after reopening', async () => {
    maintenanceMode = 'hold'; await input('RETRY TEXT MUST SURVIVE STOP', true);
    await until(() => Boolean(maintenanceResolve), 'retry maintenance');
    const maintenance = calls.filter(item => item.kind === 'run' && item.payload.requestId.startsWith('YAAM-maintenance-')).at(-1).payload;
    assert.doesNotMatch(maintenance.followupPrompt, /RETRY TEXT MUST SURVIVE STOP/);
    assert.match(maintenance.followupPrompt, /offline child checkpoint maintenance/);
    await input('QUEUED TEXT MUST SURVIVE STOP', true);
    await until(async () => (await state()).queue.some(text => text.includes('QUEUED TEXT')), 'queued message');
    await page(`document.getElementById('chat-send').click()`);
    await until(() => page('!YAAMChat.active().isRunning'), 'stop finished');
    await page('YAAMChat.flushPendingState()');
    const ui = await state();
    assert.ok(ui.queue.some(text => text.includes('QUEUED TEXT MUST SURVIVE STOP')));
    assert.equal(ui.pause, 'true');
    assert.ok(saved('chat-parent').messages.some(message => message.content === 'RETRY TEXT MUST SURVIVE STOP'));
    assert.ok(JSON.stringify(saved('chat-parent').composerState).includes('QUEUED TEXT MUST SURVIVE STOP'));
    assert.equal(calls.some(item => item.kind.startsWith('delivered-')), false);
    await open(childId); await open('chat-parent');
    await page(`document.querySelector('.chat-queue-item .chat-queue-icon--edit').closest('button').click()`);
    await until(async () => (await state()).draft.includes('QUEUED TEXT MUST SURVIVE STOP'), 'recover queued text for editing');
    await page('YAAMChat.flushPendingState()');
    assert.equal(saved(childId).compaction.summary, summary);
    assert.equal(journal().children['original-native'].phase, 'offline');
    assert.equal((await page(`YAAM.closeChatSession('chat-parent')`)).ok, true);
  });
  await test('no renderer errors or dependent provider deliveries', async () => {
    assert.deepEqual(harness.native.consoleErrors, []);
    assert.equal(calls.some(item => item.kind.startsWith('delivered-')), false);
  });
}
main().catch(error => failures.push({ name: 'harness', error: error.stack })).finally(async () => {
  try { await pool.stopChat(); if (harness.win && !harness.win.isDestroyed()) await page('YAAMChat.flushPendingState()'); }
  catch (error) { failures.push({ name: 'cleanup', error: error.stack }); }
  require('../src/main/content-renderer').stopContentRenderer();
  const report = { passed: failures.length === 0, pid: process.pid, helperPids, helperExits,
    electronPids: harness.app.getAppMetrics().map(item => item.pid), checks, failures,
    providerBoundary: 'deterministic missing ACK; no native provider CLI launched',
    realLayers: ['main', 'preload', 'IPC', 'chat-storage', 'host Python metadata helper', 'chat-run pool', 'renderer', 'queue'],
    calls, receipts };
  fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ report: output, passed: report.passed, pid: process.pid, helperPids, checks: checks.length, failures }) + '\n');
  harness.cleanup(); harness.app.exit(failures.length ? 1 : 0);
});
