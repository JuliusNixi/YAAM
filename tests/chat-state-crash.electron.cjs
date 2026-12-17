/* Crash recovery of every chat's saved state: the real main process, preload,
 * IPC, storage, engine helpers and renderer, in YAAM instances of their own
 * (HOME, Electron data and project in a scratch folder; see code-editor-app.cjs).
 * This driver starts a first YAAM that builds the state through the UI and
 * kills it with SIGKILL while two responses are still running, then starts a
 * second YAAM on the same HOME and project, which must list and restore it all.
 * Providers are deterministic fakes: no CLI, login or network is used.
 * Run: node_modules/.bin/electron tests/chat-state-crash.electron.cjs
 * YAAM_CHAT_STATE_TMPDIR overrides the scratch location; YAAM_CHAT_STATE_KEEP=1 keeps it;
 * YAAM_CHAT_STATE_ARTIFACT_DIR saves a screenshot of the restored history there.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const phase = process.env.YAAM_CHAT_STATE_PHASE || '';
const repository = path.resolve(__dirname, '..');
const BULK = 60;
const CRASH = 'CRASH-READY';

// The provider boundary. A prompt starting with WAIT: or CRASH: never
// finishes; CRASH: also streams an answer, a task list and two subagents.
function fakeRunner(calls) {
  let active = 0;
  return {
    hasActiveRun: () => active > 0,
    holdChatSession: () => ({ ok: true }),
    async runChat(payload, onChunk) {
      const input = String(payload.input || '');
      calls.push({ input, conversationId: payload.conversationId, provider: payload.provider, model: payload.model,
        effort: payload.effort, permissionMode: payload.permissionMode });
      const send = chunk => onChunk({ requestId: payload.requestId, ...chunk });
      if (input.startsWith('WAIT:')) { active += 1; return new Promise(() => {}); }
      if (input.startsWith('CRASH:')) {
        active += 1;
        send({ stream: 'stdout', text: 'Prima parte della risposta, salvata prima del crash.' });
        send({ stream: 'tasks', tasks: [{ id: 'leggere', text: 'Leggere il contratto', done: true },
          { id: 'confrontare', text: 'Confrontare il verbale', done: false }] });
        send({ stream: 'subagent', subagent: { id: 'agente-analisi', title: 'Analisi delle clausole', titleSource: 'reported',
          status: 'running', nativeStatus: 'running' } });
        send({ stream: 'subagent', subagent: { id: 'agente-sintesi', title: 'Sintesi del verbale', titleSource: 'reported',
          status: 'completed', nativeStatus: 'completed', output: 'Sintesi pronta.' } });
        // Streamed after the last subagent change: only the periodic checkpoint saves it.
        setTimeout(() => send({ stream: 'stdout', text: '\n\nSeconda parte, arrivata dopo i subagenti.' }), 1500);
        return new Promise(() => {});
      }
      return { ok: true, stdout: `Risposta a: ${input}`, output: `Risposta a: ${input}` };
    },
    followupChat: async () => ({ ok: true, accepted: false }),
    controlSubagent: async () => ({ ok: true, accepted: true }),
    replaceContext: async () => ({ ok: true, inactive: true }),
    respondChatInteraction: async () => ({ ok: true }),
    stopChat: async () => ({ ok: true, stopped: true }),
  };
}

// An archive of earlier chats, written before the first YAAM starts.
function seed(project, home) {
  const chats = path.join(project, 'YAAM-data', 'chats');
  for (let index = 0; index < BULK; index++) {
    const id = `chat-archivio-${String(index).padStart(2, '0')}`;
    fs.mkdirSync(path.join(chats, id), { recursive: true });
    fs.writeFileSync(path.join(chats, id, `${id}.json`), JSON.stringify({ id, title: `Archivio ${index}`,
      provider: 'openai', model: 'gpt-fixture', effort: 'medium', permissionMode: 'ask', kb: [],
      createdAt: '2026-01-01T00:00:00.000Z', lastMessageAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      messages: [{ role: 'user', content: `Domanda ${index}` }, { role: 'assistant', content: `Risposta ${index}`, status: 'complete' }],
      ...(index % 3 === 0 ? { tasks: [{ id: 'fatto', text: 'Fatto', done: true }, { id: 'aperto', text: 'Aperto', done: false }] } : {}) }));
  }
  fs.writeFileSync(path.join(project, 'kb', 'Appunti.md'), '# Appunti\n\nNote del progetto.\n');
  const documents = path.join(home, 'Documenti');
  fs.mkdirSync(documents, { recursive: true });
  for (const name of ['Bilancio.txt', 'Contratto.txt', 'Verbale.txt']) fs.writeFileSync(path.join(documents, name), `${name}\n`);
}

function open(scratch) {
  const { launch } = require('./code-editor-app.cjs');
  const calls = [];
  const harness = launch({ reuse: scratch, language: 'it', connectors: { openai: 'connected', claude: 'connected' }, beforeMain({ project, home }) {
    const connectors = require('../src/shared/connectors');
    const catalogs = {
      openai: { ok: true, defaultModel: 'gpt-fixture', efforts: ['low', 'medium', 'high'],
        models: [{ id: 'gpt-fixture', label: 'GPT fixture', efforts: ['low', 'medium', 'high'], contextWindow: 128000 }] },
      claude: { ok: true, defaultModel: 'claude-fixture', efforts: ['low', 'high'],
        models: [{ id: 'claude-fixture', label: 'Claude fixture', efforts: ['low', 'high'], contextWindow: 200000 },
          { id: 'claude-other', label: 'Claude other', efforts: ['low', 'high'], contextWindow: 200000 }] },
    };
    connectors.listProviderModels = async provider => catalogs[provider] || { ok: false, models: [], efforts: [] };
    connectors.listProviderUsage = async () => ({ ok: true });
    const runner = require('../src/main/chat-run');
    Object.assign(runner, runner.createChatRunPool({ resolvePython: async () => path.join(repository, 'engine/.venv/bin/python'),
      createRunner: () => fakeRunner(calls) }));
    if (phase === 'write') {
      require('../src/main/engine-service').callSync('project.create', {root: project});
      seed(project, home);
    }
  } });
  const chats = path.join(harness.project, 'YAAM-data', 'chats');
  const saved = id => { try { return JSON.parse(fs.readFileSync(path.join(chats, id, `${id}.json`), 'utf8')); } catch { return null; } };
  const page = harness.page;
  const input = text => page(`(() => { const input = document.getElementById('chat-input'); input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const enter = () => page(`document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); 0`);
  return { harness, calls, chats, saved, page, until: harness.until, input, enter };
}

async function boot(harness) {
  await harness.start();
  harness.win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_details, callback) => callback({ cancel: true }));
}

// First YAAM: everything a user leaves behind, then a crash.
async function write(scratch) {
  const { harness, calls, saved, page, until, input, enter } = open(scratch);
  const documents = path.join(harness.home, 'Documenti');
  const timings = {};
  await boot(harness);
  await page(`document.getElementById('nav-chat').click(); 0`);
  await until(() => page(`Boolean(YAAMChat.active()) && !document.getElementById('chat-model').disabled`), 'the Chat section');
  const newChat = async previous => {
    await page(`document.getElementById('chat-new').click(); 0`);
    await until(() => page(`(() => { const id = YAAMChat.active()?.id; return Boolean(id) && !${JSON.stringify(previous)}.includes(id)
      && !document.getElementById('chat-model').disabled && Boolean(document.getElementById('chat-model').value); })()`), 'a new chat');
    return page('YAAMChat.active().id');
  };

  // Erasing an unsent draft must remove it from both the UI and the next
  // session. Use the actual textarea undo stack, without forcing a save.
  const cleared = await newChat([]);
  const listedDraft = () => page(`Boolean(document.querySelector('.chat-history-item[data-chat-id="${cleared}"]'))`);
  const dialogs = harness.native.dialogs.length;
  const selection = await page('YAAMChat.active().selection');
  await input('Bozza da cancellare');
  await until(() => saved(cleared)?.draftOnly && listedDraft(), 'the unsent draft in history');
  await page(`window.draftField = document.getElementById('chat-input');
    draftField.focus(); draftField.select(); document.execCommand('delete')`);
  await until(async () => !saved(cleared) && !await listedDraft(), 'automatic draft removal');
  assert.equal(await page('document.activeElement === draftField && !draftField.value'), true);
  assert.deepEqual(await page('YAAMChat.active().selection'), selection);
  await page(`document.execCommand('undo')`);
  await until(() => saved(cleared)?.composerState?.draft.text === 'Bozza da cancellare' && listedDraft(), 'undo recreates the draft');
  harness.native.openResponses.push([path.join(documents, 'Bilancio.txt')]);
  await page(`document.getElementById('chat-attach').click(); 0`);
  await until(() => saved(cleared)?.composerState?.draft.attachments.length === 1, 'draft attachment');
  await input('  ');
  await until(() => saved(cleared)?.composerState?.draft.text === '  ', 'attachment-only draft');
  assert.equal(await listedDraft(), true);
  await page(`document.querySelector('#chat-attachments .chat-attachment-remove').click(); 0`);
  await until(async () => !saved(cleared) && !await listedDraft(), 'removing the final attachment');
  assert.equal(harness.native.dialogs.length, dialogs);
  assert.equal(fs.readFileSync(path.join(documents, 'Bilancio.txt'), 'utf8'), 'Bilancio.txt\n');
  process.stdout.write('PASS erased draft disappears silently, supports undo and keeps the original attachment\n');

  // A: an unsent draft with an attachment, a knowledge-base link and its own
  // provider, model, effort, permissions, title and avatar.
  const a = await newChat([]);
  await input('/rename');
  await until(() => saved(a)?.composerState?.draft.text === '/rename', 'a local command as the first draft');
  await enter();
  await until(() => page("document.getElementById('chat-rename-dialog').open"), 'rename from the composer');
  await page('YAAMChat.active().flushPendingState().then(() => 0)');
  assert.equal(saved(a)?.composerState?.draft.text, '', 'the rename dialog must keep its chat');
  await page("document.getElementById('chat-rename-dialog').close(); 0");
  await page(`document.getElementById('chat-provider-button').click(); 0`);
  await until(() => page(`Boolean(document.querySelector('#chat-provider-list [data-provider="claude"]'))`), 'the provider list');
  await page(`document.querySelector('#chat-provider-list [data-provider="claude"]').click(); 0`);
  await until(() => page(`[...document.getElementById('chat-model').options].some(option => option.value === 'claude-other')
    && !document.getElementById('chat-model').disabled`), 'the Claude models');
  await page(`(() => { const model = document.getElementById('chat-model'); model.value = 'claude-other';
    model.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(() => page(`YAAMChat.active().selection.model === 'claude-other'`), 'the chosen model');
  await page(`(() => { const effort = document.getElementById('chat-effort'); effort.value = '0';
    effort.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await until(() => page(`YAAMChat.active().selection.effort === 'low'`), 'the chosen effort');
  await page(`document.getElementById('chat-provider-close').click(); 0`);
  await page(`document.getElementById('chat-permission-button').click(); 0`);
  await page(`(() => { const mode = document.getElementById('chat-permission-mode'); mode.value = 'acceptEdits';
    mode.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(() => page(`YAAMChat.active().selection.permissionMode === 'claude:acceptEdits'`), 'the chosen permissions');
  await page(`document.getElementById('chat-permission-close').click(); 0`);
  await input('Bozza non inviata: riassumere il bilancio trimestrale per il consiglio.');
  harness.native.openResponses.push([path.join(documents, 'Bilancio.txt')]);
  await page(`document.getElementById('chat-attach').click(); 0`);
  await until(() => page(`document.querySelectorAll('#chat-attachments .chat-chip').length === 1`), 'the attachment');
  await page(`document.getElementById('chat-kb-add').click(); 0`);
  await until(() => page(`document.getElementById('kb-pick-dialog').open && Boolean(document.querySelector('#kb-pick-list [data-kb-id="file:Appunti.md"]'))`),
    'the knowledge-base picker');
  await page(`document.querySelector('#kb-pick-list [data-kb-id="file:Appunti.md"]').click(); document.getElementById('kb-pick-confirm').click(); 0`);
  await until(() => page(`document.querySelectorAll('#chat-kb-list .chat-kb-item').length === 1`), 'the knowledge-base link');
  await until(() => {
    const draft = saved(a)?.composerState?.draft;
    return draft?.text.startsWith('Bozza non inviata') && draft.attachments.length === 1 && draft.kb.length === 1
      && draft.provider === 'claude' && draft.model === 'claude-other' && draft.effort === 'low' && draft.permissionMode === 'claude:acceptEdits';
  }, 'the saved draft of A');
  await until(() => page(`Boolean(document.querySelector('.chat-history-item[data-chat-id="${a}"] .chat-history-rename'))`), 'the history row of A');
  await page(`document.querySelector('.chat-history-item[data-chat-id="${a}"] .chat-history-rename').click(); 0`);
  await until(() => page(`document.getElementById('chat-rename-dialog').open`), 'the rename dialog');
  await page(`(() => { const input = document.getElementById('chat-rename-input'); input.value = 'Piano trimestrale';
    input.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('chat-rename-confirm').click(); })()`);
  await until(() => saved(a)?.title === 'Piano trimestrale' && page(`!document.getElementById('chat-rename-dialog').open`), 'the saved title');
  await page(`document.querySelector('.chat-history-item[data-chat-id="${a}"] .chat-history-avatar').click(); 0`);
  await until(() => page(`Boolean(document.querySelector('.chat-avatar-dialog[open]'))`), 'the avatar picker');
  await page(`(() => { const dialog = document.querySelector('.chat-avatar-dialog[open]'), input = dialog.querySelector('.chat-avatar-input');
    input.value = '🦊'; input.dispatchEvent(new Event('input', { bubbles: true })); dialog.querySelector('.chat-avatar-form').requestSubmit(); })()`);
  await until(() => saved(a)?.avatarEmoji === '🦊' && page(`!document.querySelector('.chat-avatar-dialog[open]')`), 'the saved avatar');

  // B: a message scheduled for tomorrow, then a running turn with two queued
  // messages behind it (scheduling is offered only while the chat is idle).
  const b = await newChat([a]);
  await input('Promemoria programmato per domani');
  // The composer enables its buttons on the frame after typing.
  await until(() => page(`!document.getElementById('chat-schedule-button').disabled`), 'the schedule button');
  await page(`document.getElementById('chat-schedule-button').click(); 0`);
  await until(() => page(`!document.getElementById('chat-schedule-menu').classList.contains('hidden')`), 'the schedule planner');
  await page(`(() => { const when = document.getElementById('chat-schedule-when'), date = new Date(Date.now() + 86400000);
    const pad = value => String(value).padStart(2, '0');
    when.value = date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
    when.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('chat-schedule-confirm').click(); })()`);
  await until(() => page(`document.getElementById('chat-scheduled-count').textContent === '1'`), 'the scheduled message');
  await input('WAIT: prima domanda lunga'); await enter();
  await until(() => calls.some(call => call.input === 'WAIT: prima domanda lunga') && page('YAAMChat.active().isRunning'), 'the running turn of B');
  const queued = () => page(`[...document.querySelectorAll('#chat-queue-list .chat-queue-text')].map(item => item.textContent).join('|')`);
  await input('Primo in coda'); await enter();
  await until(async () => await queued() === 'Primo in coda', 'the first queued message');
  await input('Secondo in coda'); await enter();
  await until(async () => await queued() === 'Primo in coda|Secondo in coda', 'the second queued message');
  await until(() => {
    const chat = saved(b);
    return chat?.messages?.some(message => message.content === 'WAIT: prima domanda lunga')
      && chat.composerState?.queue?.pending?.map(entry => entry.text).join('|') === 'Primo in coda|Secondo in coda'
      && chat.composerState.scheduled?.[0]?.text === 'Promemoria programmato per domani';
  }, 'the saved queue of B');

  // C: a streaming answer with tasks and subagents, a new draft typed while
  // it runs, and one file access removed by the user.
  const c = await newChat([a, b]);
  harness.native.openResponses.push([path.join(documents, 'Contratto.txt'), path.join(documents, 'Verbale.txt')]);
  await page(`document.getElementById('chat-attach').click(); 0`);
  await until(() => page(`document.querySelectorAll('#chat-attachments .chat-chip').length === 2`), 'the attachments of C');
  await input('CRASH: analizza il contratto e il verbale');
  const sent = Date.now();
  await enter();
  await until(() => {
    const chat = saved(c), answer = chat?.messages?.[1];
    return answer?.content?.includes('Prima parte') && answer.subagents?.length === 2 && chat.tasks?.length === 2;
  }, 'the checkpoint of the running answer');
  timings.firstCheckpointMs = Date.now() - sent;
  await until(() => saved(c)?.messages?.[1]?.content?.includes('Seconda parte'), 'the periodic checkpoint of streamed text', 20000);
  timings.streamedTextMs = Date.now() - sent - 1500;
  await input('Bozza scritta durante la risposta');
  await until(() => saved(c)?.composerState?.draft?.text === 'Bozza scritta durante la risposta', 'the draft typed during the answer');
  const verbale = path.join(documents, 'Verbale.txt'), contratto = path.join(documents, 'Contratto.txt');
  const listed = await page(`YAAM.chatAccess(${JSON.stringify(c)})`);
  const paths = result => (result?.entries || []).map(entry => entry.path);
  assert.ok(paths(listed).includes(verbale) && paths(listed).includes(contratto), JSON.stringify(listed));
  const revoked = await page(`YAAM.removeChatAccess(${JSON.stringify(c)}, { path: ${JSON.stringify(verbale)} })`);
  assert.ok(!paths(revoked).includes(verbale) && paths(revoked).includes(contratto), JSON.stringify(revoked));
  assert.equal(await page(`YAAMChat.forConversation(${JSON.stringify(b)})?.isRunning === true`), true, 'B is still running');

  assert.equal((await page(`YAAM.setChatUnread('chat-archivio-04', true)`)).ok, true);
  assert.equal(saved('chat-archivio-04').unread, true);
  fs.writeFileSync(path.join(scratch, 'expected.json'), JSON.stringify({ a, b, c, verbale, contratto, bilancio: path.join(documents, 'Bilancio.txt'),
    checkpoint: saved(c).messages[1].content }));
  process.stdout.write(`TIMING ${JSON.stringify(timings)}\n${CRASH}\n`);
}

// Second YAAM, after the crash: the history and every chat as they were left.
async function verify(scratch) {
  const expected = JSON.parse(fs.readFileSync(path.join(scratch, 'expected.json'), 'utf8'));
  const { a, b, c } = expected;
  const { harness, calls, chats, saved, page, until } = open(scratch);
  const failures = [];
  const test = async (name, run) => {
    try { await run(); process.stdout.write(`PASS ${name}\n`); }
    catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
  };
  const openChat = async id => {
    await page(`document.querySelector('.chat-history-item[data-chat-id="${id}"] .chat-history-open').click(); 0`);
    await until(() => page(`YAAMChat.active()?.id === ${JSON.stringify(id)} && !document.getElementById('chat-input').disabled`), 'chat ' + id);
  };
  await boot(harness);

  await test('the crash left only whole chat files and nothing was lost from the last checkpoints', async () => {
    const names = fs.readdirSync(chats).filter(name => fs.existsSync(path.join(chats, name, `${name}.json`)));
    assert.equal(names.length, BULK + 3);
    for (const name of names) JSON.parse(fs.readFileSync(path.join(chats, name, `${name}.json`), 'utf8'));
    assert.equal(saved(c).messages[1].content, expected.checkpoint);
    assert.equal(saved(c).messages[1].status, 'running', 'the file still describes the turn the crash interrupted');
  });

  await test('opening the project loads the history of every chat with its saved state, before Chat is opened', async () => {
    const started = Date.now();
    await until(() => page(`document.querySelectorAll('#chat-history-list .chat-history-item').length === ${BULK + 3}`), 'every history row', 30000);
    process.stdout.write(`TIMING ${JSON.stringify({ historyRowsMs: Date.now() - started })}\n`);
    const rows = await page(`(() => {
      const row = id => document.querySelector('.chat-history-item[data-chat-id="' + id + '"]');
      const describe = id => ({
        name: row(id).querySelector('.chat-history-title')?.textContent || '',
        avatar: row(id).querySelector('.chat-history-avatar')?.textContent.trim() || '',
        selection: row(id).querySelector('.chat-history-selection')?.textContent || '',
        label: row(id).querySelector('.chat-history-open')?.getAttribute('aria-label') || '',
        state: [...row(id).querySelectorAll('.chat-history-state-item')].map(item => [item.dataset.kind,
          item.querySelector('.chat-history-state-count')?.textContent || '', item.title]),
      });
      return { chatShown: !document.getElementById('chat-view').classList.contains('hidden'),
        a: describe(${JSON.stringify(a)}), b: describe(${JSON.stringify(b)}), c: describe(${JSON.stringify(c)}),
        withTasks: describe('chat-archivio-03'), plain: describe('chat-archivio-04'), ids: [...document.querySelectorAll('.chat-history-item')].map(item => item.dataset.chatId) };
    })()`);
    process.stdout.write(`INFO the Chat section was ${rows.chatShown ? 'already shown' : 'still hidden'} when the history was checked\n`);
    assert.deepEqual(rows.ids.slice(0, 3).sort(), [a, b, c].sort(), 'the chats of the last session come first');
    assert.match(rows.a.name, /Piano trimestrale/);
    assert.equal(rows.a.avatar, '🦊');
    assert.equal(rows.a.selection, 'Claude · claude-other · low');
    assert.deepEqual(rows.a.state, [['draft', '', 'Bozza non inviata'], ['attachments', '1', 'Allegati: 1'], ['kb', '1', 'Elementi della KB: 1']]);
    assert.deepEqual(rows.b.state, [['queue', '2', 'Messaggi in coda: 2 (in pausa)'], ['scheduled', '1', 'Messaggi sospesi: 1']]);
    assert.deepEqual(rows.c.state, [['draft', '', 'Bozza non inviata'], ['tasks', '1/2', 'Task completati: 1 di 2'],
      ['subagents-failed', '0/2', 'Subagenti completati con successo: 0 su 2 · Subagenti in attesa: 1 · Subagenti interrotti o non riusciti: 1']]);
    assert.deepEqual(rows.withTasks.state, [['tasks', '1/2', 'Task completati: 1 di 2']]);
    assert.deepEqual(rows.plain.state, []);
    assert.match(rows.b.label, /Messaggi in coda: 2 \(in pausa\) · Messaggi sospesi: 1/);
    // B holds a message scheduled for tomorrow: its chat is loaded in the
    // background so that the message leaves on time; the others wait to be opened.
    await until(() => page(`Boolean(YAAMChat.forConversation(${JSON.stringify(b)}))`), 'the background load of the scheduled chat');
    assert.equal(await page(`Boolean(YAAMChat.forConversation(${JSON.stringify(a)}) || YAAMChat.forConversation(${JSON.stringify(c)}))`), false);
    assert.doesNotMatch(JSON.stringify(rows), /Primo in coda|Bozza scritta|Leggere il contratto|Analisi delle clausole/);
  });

  await page(`document.getElementById('nav-chat').click(); 0`);
  await until(() => page(`Boolean(YAAMChat.active())`), 'the Chat section');
  if (process.env.YAAM_CHAT_STATE_ARTIFACT_DIR) {
    await new Promise(resolve => setTimeout(resolve, 500));
    await harness.screenshot(path.join(process.env.YAAM_CHAT_STATE_ARTIFACT_DIR, 'YAAM-chat-state-history.png'));
  }

  await test('A reopens with its draft, attachment, knowledge-base link, provider, model, effort, permissions, title and avatar', async () => {
    await openChat(a);
    await until(() => page(`document.getElementById('chat-model').value === 'claude-other'`), 'the restored model');
    const state = await page(`(() => { const api = YAAMChat.active(); return { draft: document.getElementById('chat-input').value,
      attachments: [...document.querySelectorAll('#chat-attachments .chat-chip-name')].map(item => item.textContent),
      kb: [...document.querySelectorAll('#chat-kb-list .chat-kb-item-name')].map(item => item.textContent),
      selection: api.selection, permission: document.getElementById('chat-permission-mode').value,
      effort: document.getElementById('chat-effort-value')?.textContent || '', title: api.chat.title, avatar: api.chat.avatarEmoji,
      pane: api.root.querySelector('.chat-pane-title')?.textContent || '' }; })()`);
    assert.equal(state.draft, 'Bozza non inviata: riassumere il bilancio trimestrale per il consiglio.');
    assert.deepEqual(state.attachments, ['Bilancio.txt']);
    assert.deepEqual(state.kb, ['Appunti']);
    assert.deepEqual(state.selection, { provider: 'claude', model: 'claude-other', effort: 'low', permissionMode: 'claude:acceptEdits' });
    assert.equal(state.permission, 'acceptEdits');
    assert.equal(state.title, 'Piano trimestrale'); assert.equal(state.pane, 'Piano trimestrale'); assert.equal(state.avatar, '🦊');
  });

  await test('B reopens with its queue paused in order and its scheduled message, and nothing was sent by itself', async () => {
    await openChat(b);
    const state = await page(`(() => ({ queue: [...document.querySelectorAll('#chat-queue-list .chat-queue-text')].map(item => item.textContent),
      paused: document.getElementById('chat-queue-pause').getAttribute('aria-pressed'),
      scheduled: document.getElementById('chat-scheduled-count').textContent,
      interrupted: YAAMChat.active().chat.messages.map(message => message.status || '') }))()`);
    assert.deepEqual(state.queue, ['Primo in coda', 'Secondo in coda']);
    assert.equal(state.paused, 'true');
    assert.equal(state.scheduled, '1');
    assert.deepEqual(state.interrupted, ['', 'cancelled'], 'the turn the crash stopped is shown as interrupted');
    assert.deepEqual(calls, [], 'restoring never starts a provider');
  });

  await test('the user continues B where it stopped: play sends the queued messages in their order', async () => {
    await page(`document.getElementById('chat-queue-pause').click(); 0`);
    await until(() => calls.length === 2 && page(`YAAMChat.active().chat.messages.filter(message => message.role === 'assistant' && message.status !== 'cancelled').length === 2
      && !YAAMChat.active().isRunning`), 'the queued messages sent', 20000);
    assert.deepEqual(calls.map(call => call.input), ['Primo in coda', 'Secondo in coda']);
    assert.equal(await page(`document.getElementById('chat-scheduled-count').textContent`), '1', 'the message scheduled for tomorrow waits');
    await until(() => (saved(b)?.composerState?.queue?.pending || []).length === 0, 'the emptied queue saved');
  });

  await test('C reopens with its partial answer, tasks, interrupted and waiting subagents, draft and file access', async () => {
    await openChat(c);
    await until(() => page(`document.getElementById('chat-thread').textContent.includes('Seconda parte')`), 'the partial answer');
    const state = await page(`(() => { const api = YAAMChat.active(), answer = api.chat.messages[1];
      return { draft: document.getElementById('chat-input').value, status: answer.status,
        tasks: [...document.querySelectorAll('#chat-tasks .chat-task')].map(row => [row.querySelector('.chat-task-text').textContent, row.classList.contains('is-done')]),
        subagents: answer.subagents.map(item => [item.id, item.status, item.failureReason || '']),
        chips: [...document.querySelectorAll('#chat-subagents .chat-subagent')].map(chip => chip.className) }; })()`);
    assert.equal(state.draft, 'Bozza scritta durante la risposta');
    assert.equal(state.status, 'cancelled');
    assert.deepEqual(state.tasks, [['Leggere il contratto', true], ['Confrontare il verbale', false]]);
    assert.deepEqual(state.subagents, [
      ['agente-analisi', 'failed', 'Interrupted: YAAM closed or crashed before this subagent finished.'],
      ['agente-sintesi', 'waiting', '']]);
    assert.ok(state.chips.some(name => /is-failed/.test(name)) && state.chips.some(name => /is-waiting/.test(name)), JSON.stringify(state.chips));
    await page(`[...document.querySelectorAll('#chat-subagents .chat-subagent')].find(chip => /is-failed/.test(chip.className)).click(); 0`);
    await until(() => page(`document.getElementById('chat-thread').textContent.includes('Interrotto: YAAM si è chiuso o è andato in crash prima che questo subagente finisse.')`),
      'the translated reason of the interrupted subagent');
    const access = await page(`YAAM.chatAccess(${JSON.stringify(c)})`);
    const paths = (access?.entries || []).map(entry => entry.path);
    assert.ok(paths.includes(expected.contratto), JSON.stringify(access));
    assert.ok(!paths.includes(expected.verbale), 'the removal made before the crash is kept');
    assert.deepEqual(calls.map(call => call.input), ['Primo in coda', 'Secondo in coda'], 'C was not resumed by itself');
  });

  await test('the unread receipt survives restart and the desktop deletion removes the physical subagent tree', async () => {
    const id = 'chat-archivio-04';
    await until(() => page(`document.querySelector('[data-chat-id="chat-archivio-04"].is-unread') !== null`), 'the restored unread badge');
    const original = saved(id);
    const agent = 'index-only';
    const child = require('../src/main/chat-subagent-delete').continuationId(id, agent);
    const ownerDir = path.join(chats, id), childDir = path.join(chats, child);
    fs.mkdirSync(path.join(childDir, 'output'), {recursive:true});
    fs.writeFileSync(path.join(childDir, 'output', 'answer.txt'), 'subagent result');
    fs.writeFileSync(path.join(ownerDir, 'subagent-index.json'), JSON.stringify({version:1, agents:{[agent]:child}}));
    const result = await page(`YAAM.deleteChat(${JSON.stringify(id)})`);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual([ownerDir, childDir].map(folder => fs.existsSync(folder)), [false, false]);
    const stale = await page(`YAAM.saveChat(${JSON.stringify(original)})`);
    assert.equal(stale.deleted, true);
    assert.equal(fs.existsSync(ownerDir), false);
    assert.ok(saved('chat-archivio-03'));
  });

  await test('no renderer errors were reported', async () => {
    const errors = harness.native.consoleErrors.filter(message => /TypeError|ReferenceError|SyntaxError|YAAMChatStateSummary|chat-state/.test(message));
    assert.deepEqual(errors, []);
  });
  process.stdout.write(`${failures.length ? 'FAILED' : 'VERIFIED'} ${failures.length}\n`);
  return failures.length;
}

// The driver: two YAAM processes on one scratch folder, the first killed.
function descendants(root) {
  const children = new Map();
  for (const line of execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const found = [], stack = [root];
  while (stack.length) for (const pid of children.get(stack.pop()) || []) { found.push(pid); stack.push(pid); }
  return found;
}

function runPhase(name, scratch, { crash = false } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [__filename], { cwd: repository, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, YAAM_CHAT_STATE_PHASE: name, YAAM_CHAT_STATE_SCRATCH: scratch } });
    let output = '', errors = '', tree = [], killed = false;
    const timer = setTimeout(() => { tree = descendants(child.pid); child.kill('SIGKILL'); }, 5 * 60 * 1000);
    child.stdout.on('data', chunk => {
      const text = chunk.toString();
      output += text;
      process.stdout.write(text.split('\n').filter(line => line && line !== CRASH).map(line => `[${name}] ${line}\n`).join(''));
      if (crash && !killed && output.includes(`${CRASH}\n`)) {
        killed = true;
        tree = descendants(child.pid);
        process.stdout.write(`[driver] SIGKILL to YAAM ${child.pid} while two responses are running\n`);
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', chunk => { errors += chunk.toString(); });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      // Helpers of a killed main process (renderer, GPU, engine) are orphaned: end them too.
      setTimeout(() => {
        for (const pid of [...tree, ...descendants(child.pid)]) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
        resolve({ code, signal, killed, output, errors });
      }, 1500);
    });
  });
}

async function driver() {
  const { app } = require('electron');
  app.dock?.hide();
  const tmpRoot = process.env.YAAM_CHAT_STATE_TMPDIR || os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, 'YAAM-chat-state-')));
  let ok = false;
  try {
    const first = await runPhase('write', scratch, { crash: true });
    if (!first.killed || first.signal !== 'SIGKILL') {
      process.stdout.write(`FAIL the first YAAM did not reach the crash point (code ${first.code}, signal ${first.signal})\n${first.errors.slice(-4000)}\n`);
    } else {
      process.stdout.write('PASS the first YAAM saved its state and was killed with SIGKILL mid-response\n');
      const second = await runPhase('verify', scratch);
      ok = second.code === 0 && second.output.includes('VERIFIED 0');
      if (!ok) process.stdout.write(`FAIL the second YAAM did not restore everything (code ${second.code})\n${second.errors.slice(-4000)}\n`);
    }
  } finally {
    if (ok && process.env.YAAM_CHAT_STATE_KEEP !== '1') fs.rmSync(scratch, { recursive: true, force: true });
    else process.stdout.write(`Scratch folder kept: ${scratch}\n`);
  }
  app.exit(ok ? 0 : 1);
}

if (!phase) driver().catch(error => { process.stdout.write(`FAIL ${error.stack}\n`); require('electron').app.exit(1); });
else {
  const scratch = process.env.YAAM_CHAT_STATE_SCRATCH;
  const run = phase === 'write' ? write(scratch).then(() => null) : verify(scratch);
  run.then(failures => {
    if (phase === 'verify') require('electron').app.exit(failures ? 1 : 0);
    // The write phase waits for its SIGKILL.
  }, error => {
    process.stdout.write(`FAIL ${phase}: ${error.stack}\n`);
    require('electron').app.exit(1);
  });
}
