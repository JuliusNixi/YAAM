/* node_modules/.bin/electron tests/chat-message-rewind.electron.cjs
 * YAAM_CODE_TMPDIR seleziona la directory madre di progetto, HOME e profili.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { launch } = require('./code-editor-app.cjs');

const owner = 'chat-rewind-owner';
const contact = 'chat-rewind-contact';
const prefix = 'DOMANDA_PREFISSO_884';
const passage = 'Passaggio da citare';
const prefixAnswer = 'RISPOSTA_PREFISSO_268. ' + passage;
const old = 'DOMANDA_ORIGINALE_481 @Riferimento @documento.txt';
const tail = 'DOMANDA_CODA_835';
const replacement = 'DOMANDA_NUOVA_894 @Riferimento @documento.txt';
const followup = 'DOMANDA_VERIFICA_339';
const replies = ['RISPOSTA_ORIGINALE_713', 'RISPOSTA_CODA_547', 'RISPOSTA_NUOVA_192', 'RISPOSTA_VERIFICA_315'];
const discarded = ['DOMANDA_ORIGINALE_481', tail, ...replies.slice(0, 2), 'solo-coda.txt',
  'TASK_RAMO_SCARTATO', 'FIGLIO_RAMO_SCARTATO', 'ESITO_FIGLIO_SCARTATO'];
const keptTask = { id: 'task-prefix', text: 'TASK_PREFISSO', done: true };
const selection = { provider: 'claude', model: 'rewind-fixture', effort: 'high', permissionMode: 'ask' };
const fixture = path.join(__dirname, 'fixtures', 'rewind-provider.py');
let pool, folder, capture;

function chatFile(id) { return path.join(folder, id, id + '.json'); }
function record() { return JSON.parse(fs.readFileSync(chatFile(owner), 'utf8')); }
function inputs() {
  if (!fs.existsSync(capture)) return [];
  return fs.readFileSync(capture, 'utf8').trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(event => !event.childNotice);
}
function seed(id, fields) {
  fs.mkdirSync(path.dirname(chatFile(id)), { recursive: true });
  fs.writeFileSync(chatFile(id), JSON.stringify({ id, titleEdited: true, ...selection, ...fields }));
}

// Il processo principale e i suoi worker devono appartenere al test anche
// quando il comando parte da un ambiente che ha già un motore YAAM.
delete process.env.YAAM_ENGINE_URL;
delete process.env.YAAM_ENGINE_TOKEN;
process.env.YAAM_NOTIFICATIONS_HELPER = 'off';
const h = launch({
  language: 'en', connectors: { claude: 'connected' },
  files: { 'documento.txt': 'Allegato del turno', 'solo-coda.txt': 'Allegato della coda', 'bozza.txt': 'Allegato della bozza' },
  beforeMain({ project, scratch, home }) {
    process.env.ZDOTDIR = home;
    folder = path.join(project, 'YAAM-data', 'chats');
    capture = path.join(scratch, 'prompt.jsonl');
    seed(owner, { title: 'Prova Modifica', tasks: [keptTask], messages: [
      { role: 'user', content: prefix }, { role: 'assistant', content: prefixAnswer, status: 'complete' },
    ] });
    seed(contact, { title: 'Contatto di prova', identifier: { custom: 'Riferimento' },
      messages: [{ role: 'user', sender: 'parent', content: 'MESSAGGIO_DAL_GENITORE' }] });
    pool = require('./fixtures/claude-offline.cjs')(selection.model, fixture, capture);
  },
});

// Solo azioni DOM e API pubbliche del preload oltre questo punto.
async function dom(fn, ...args) {
  const call = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
  const result = await h.page('(() => { try { return {value: ' + call + '}; } catch (e) { return {error: e.message}; } })()');
  if (result.error) throw Error(result.error);
  return result.value;
}
const click = selector => dom(s => {
  const button = document.querySelector(s);
  if (!button?.getClientRects().length || button.disabled) throw Error('Controllo non disponibile: ' + s);
  button.click();
}, selector);
const present = selector => dom(s => Boolean(document.querySelector(s)?.getClientRects().length), selector);
const type = value => dom(text => {
  const input = document.getElementById('chat-input');
  input.focus();
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  // Place the caret at the end as in a real edit. Hidden windows can defer
  // the animation frame that normally paints the mention under the caret.
  input.setSelectionRange(text.length, text.length);
  input.dispatchEvent(new KeyboardEvent('keyup', { key: 'End', bubbles: true }));
}, value);
async function open(id, visibleText) {
  const selector = '[data-chat-id="' + id + '"] .chat-history-open';
  await h.until(() => present(selector), 'chat in cronologia ' + id);
  await click(selector);
  await h.until(() => dom(text => document.querySelector('#chat-thread')?.textContent.includes(text)
    && !document.getElementById('chat-model').disabled, visibleText), 'apertura ' + id);
}
async function menu(text, action) {
  return dom((text, action) => {
    const thread = document.getElementById('chat-thread');
    const walker = document.createTreeWalker(thread, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.textContent.includes(text) && node.parentElement.closest('.chat-bubble') && node.parentElement.getClientRects().length) break;
    }
    if (!node) throw Error('Testo non trovato nel messaggio: ' + text);
    const selection = getSelection();
    selection.removeAllRanges();
    if (action === 'quote') {
      const start = node.textContent.indexOf(text);
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + text.length);
      selection.addRange(range);
    }
    node.parentElement.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const menu = document.querySelector('#chat-media-menu:not(.hidden)');
    if (!menu) throw Error('Il menu contestuale non si è aperto per ' + text);
    const buttons = [...menu.querySelectorAll('[role=menuitem]')];
    if (action) {
      const item = buttons.find(button => button.dataset.chatMediaAction === action);
      if (!item?.getClientRects().length || item.disabled) throw Error('Azione di menu assente: ' + action);
      item.click();
    }
    return buttons.map(button => button.textContent.trim());
  }, text, action);
}
async function quote(text) {
  await menu(text, 'quote');
  await h.until(() => dom(value => document.querySelector('#chat-quotes').textContent.includes(value), text), 'citazione ' + text);
}
async function attach(name) {
  // Windows and Linux first ask whether to open the file or folder picker.
  if (process.platform !== 'darwin') h.native.dialogResponses.push(0);
  h.native.openResponses.push([h.at(name)]);
  await click('#chat-attach');
  await h.until(() => dom(value => [...document.querySelectorAll('#chat-attachments .chat-chip-name')]
    .some(chip => chip.textContent === value), name), 'allegato ' + name);
}
async function draft() {
  return dom(() => {
    const texts = selector => [...document.querySelectorAll(selector)].map(node => node.textContent);
    return { text: document.getElementById('chat-input').value,
      attachments: texts('#chat-attachments .chat-chip-name'), quotes: texts('#chat-quotes .chat-composer-quote-text'),
      tags: [...document.querySelectorAll('#chat-input-highlights .chat-mention')].map(tag => [tag.textContent, tag.dataset.chatId || '']) };
  });
}
async function submit(index) {
  await h.until(() => dom(() => {
    const button = document.getElementById('chat-send');
    return button?.getClientRects().length && !button.disabled;
  }), 'pulsante di invio disponibile per ' + replies[index]);
  await click('#chat-send');
  await h.until(async () => {
    const state = await dom(() => ({ thread: document.getElementById('chat-thread').textContent,
      error: [...document.querySelectorAll('#chat-thread .chat-error')].map(node => node.textContent).join(' '),
      running: window.YAAMChat.active().isRunning }));
    if (state.error) throw Error(state.error);
    return !state.running && state.thread.includes(replies[index]);
  }, 'risposta ' + replies[index]);
  await h.until(() => {
    const last = record().messages.at(-1);
    return last?.status === 'complete' && last.content.includes(replies[index]);
  }, 'risposta completa su disco');
  assert.equal(inputs().length, index + 1, 'una sola consegna per invio');
}
function cleanBranch(value) {
  const text = JSON.stringify(value);
  for (const token of discarded) assert.ok(!text.includes(token), 'Dato del ramo scartato ancora presente: ' + token);
}
function promptHistory(prompt) {
  const history = prompt.match(/Conversation history \(JSON\):\s*(\[[\s\S]*?\])\s*Current user message \(JSON\):/);
  assert.ok(history, 'cronologia serializzata nel prompt nativo');
  return JSON.parse(history[1]).map(row => [row.role, row.content]);
}
function turns(messages) {
  return messages.map(row => [row.role, row.role === 'assistant' ? (row.answerText || row.content) : (row.promptText || row.content)]);
}
const prefixTurns = [['user', prefix], ['assistant', prefixAnswer]];
const editedTurns = [...prefixTurns, ['user', replacement], ['assistant', replies[2]]];
async function main() {
  await h.start();
  await click('#nav-chat');
  await open(contact, 'MESSAGGIO_DAL_GENITORE');
  assert.ok(!(await menu('MESSAGGIO_DAL_GENITORE')).includes('Modify'));
  await open(owner, prefix);
  assert.ok((await menu(prefix)).includes('Modify'));
  assert.ok(!(await menu(prefixAnswer)).includes('Modify'));
  await h.page('YAAM.setLanguage("it")');
  assert.ok((await menu(prefix)).includes('Modifica'));
  assert.ok(!(await menu(prefixAnswer)).includes('Modifica'));
  console.log('PASS menu inglese e italiano, autore umano e messaggi esclusi');

  await quote(passage);
  await attach('documento.txt');
  await type(old);
  await submit(0);
  const terminal = await h.page('YAAM.chatTerminal(' + JSON.stringify(owner) +
    ', "create_terminal", {title:"TERMINALE_RAMO_SCARTATO"})');
  assert.ok(terminal.ok, terminal.error);
  const terminalId = terminal.terminal.id;
  const card = '[data-terminal-id="' + terminalId + '"]';
  await h.until(() => present(card), 'terminale del ramo scartato');
  discarded.push(terminalId, terminal.terminal.title);
  await attach('solo-coda.txt');
  await type(tail);
  await submit(1);
  // The offline peer emits a child completion followed by its own reply
  // to the automatic notification. Compare snapshots of the settled turn.
  await h.until(async () => {
    const last = record().messages.at(-1);
    return last?.status === 'complete' && last.content.includes('ESITO_FIGLIO_SCARTATO')
      && await dom(() => !YAAMChat.active().isRunning && document.getElementById('chat-thread').textContent.includes('ESITO_FIGLIO_SCARTATO'));
  }, 'risposta alla notifica di completamento del figlio');
  assert.ok(inputs()[1].prompt.includes(terminalId), 'il terminale è noto al turno successivo');
  await attach('bozza.txt');
  await quote(prefix);
  await type('BOZZA_PRECEDENTE @Riferimento');
  await h.page('YAAMChat.flushPendingState()');
  const before = record();
  assert.ok(before.tasks.some(item => item.text === 'TASK_RAMO_SCARTATO' && item.done));
  const child = before.messages.flatMap(message => message.subagents || []).find(item => item.title === 'FIGLIO_RAMO_SCARTATO');
  assert.ok(child, 'figlio sintetico registrato nel ramo');
  const archives = fs.readdirSync(folder).filter(id => id.startsWith('subchat-'));
  assert.equal(archives.length, 1, 'un archivio figlio sintetico nel progetto isolato');
  const childFile = chatFile(archives[0]);
  assert.equal(JSON.parse(fs.readFileSync(childFile)).subagentOrigin.chatId, owner);

  await h.until(async () => (await draft()).tags.length === 1, 'risoluzione del tag nella bozza');
  const previousDraft = await draft();
  assert.deepEqual(previousDraft.tags, [['@Riferimento', contact]]);
  async function edit() {
    await menu('DOMANDA_ORIGINALE_481', 'modify');
    await h.until(async () => (await draft()).tags.length === 2, 'risoluzione dei tag del turno modificato');
    const restored = await draft();
    assert.deepEqual(restored, { text: old, attachments: ['documento.txt'], quotes: ['"' + passage + '"'],
      tags: [['@Riferimento', contact], ['@documento.txt', '']] });
  }
  await edit();
  await type('BOZZA_DA_ANNULLARE');
  await click('#chat-attachments .chat-attachment-remove');
  await click('#chat-quotes .chat-composer-quote-remove');
  await click('#chat-queue-edit-cancel');
  await h.until(async () => (await draft()).tags.length === 1, 'ripristino del tag della bozza annullata');
  assert.deepEqual(await draft(), previousDraft, 'Annulla ripristina la bozza precedente completa');
  assert.deepEqual(record().messages, before.messages, 'Annulla preserva la cronologia su disco');
  assert.deepEqual(record().tasks, before.tasks);
  assert.ok(fs.existsSync(childFile));
  assert.equal(inputs().length, 2, 'Annulla non invia al provider');
  assert.ok(await present(card), 'Annulla conserva il terminale del ramo attivo');
  console.log('PASS allegati, citazioni e tag nel composer e ripristino con Annulla');

  await h.page('YAAMChat.openChat(' + JSON.stringify(archives[0]) + ')');
  await h.until(() => dom(id => YAAMChat.active()?.id === id, archives[0]), 'apertura della scheda figlia');
  await h.page('YAAMChat.openChat(' + JSON.stringify(owner) + ')');
  await h.until(() => dom(id => YAAMChat.active()?.id === id, owner), 'ritorno alla scheda padre');
  assert.ok(await dom(id => Boolean(YAAMChat.forConversation(id)), archives[0]));
  await edit();
  await type(replacement);
  await submit(2);
  assert.equal(await present(card), false);
  const terminalCall = (op, fields = {}) => h.page('YAAM.chatTerminal(...' + JSON.stringify([owner, op, fields]) + ')');
  assert.deepEqual((await terminalCall('list_terminals')).terminals, []);
  assert.equal((await terminalCall('read_terminal', { terminal_id: terminalId })).ok, false);
  console.log('PASS terminale del ramo scartato escluso dalla chat, dal prompt e dalle letture');
  const delivery = inputs()[2];
  assert.notEqual(delivery.session, inputs()[1].session, 'sessione nativa fresca dopo il taglio');
  cleanBranch(delivery.prompt);
  assert.deepEqual(promptHistory(delivery.prompt), prefixTurns, 'la sostituzione è input corrente una sola volta');
  for (const token of [prefix, 'RISPOSTA_PREFISSO_268', 'DOMANDA_NUOVA_894', h.at('documento.txt'), contact, keptTask.text])
    assert.ok(delivery.prompt.includes(token), 'Manca nel prompt sostitutivo: ' + token);
  cleanBranch(delivery.messages);
  assert.deepEqual(turns(delivery.messages.filter(m => m.status !== 'running')), editedTurns.slice(0, -1), 'commit prima della risposta nativa');
  assert.deepEqual(delivery.tasks.map(item => item.text), [keptTask.text]);
  const after = record();
  cleanBranch(after.messages);
  assert.deepEqual(turns(after.messages), editedTurns);
  assert.deepEqual(after.messages[2].quotes, before.messages[2].quotes);
  assert.deepEqual(after.messages[2].attachments, before.messages[2].attachments);
  assert.deepEqual(after.messages[2].chatTargets.map(item => item.id), [contact]);
  assert.deepEqual(after.tasks.map(item => item.text), [keptTask.text]);
  assert.ok(!fs.existsSync(path.dirname(childFile)), 'rimozione su disco del solo archivio figlio scartato');
  assert.equal(await dom(id => Boolean(YAAMChat.forConversation(id)), archives[0]), false, 'scheda figlia rimossa dalla UI');
  console.log('PASS taglio su disco prima del provider, task e archivio figlio del ramo rimossi');

  const loaded = once(h.win.webContents, 'did-finish-load');
  h.win.webContents.reload();
  await loaded;
  await h.until(() => present('#nav-chat'), 'navigazione dopo il caricamento del renderer');
  await click('#nav-chat');
  await open(owner, replies[2]);
  const thread = await dom(() => document.getElementById('chat-thread').innerText);
  cleanBranch(thread);
  assert.ok(thread.includes('DOMANDA_NUOVA_894'));
  assert.ok(thread.includes(prefixAnswer));
  await type(followup);
  await submit(3);
  const next = inputs()[3].prompt;
  cleanBranch(next);
  assert.deepEqual(promptHistory(next), [...prefixTurns,
    ['user', replacement.replace('@documento.txt', '`' + h.at('documento.txt') + '`')], ['assistant', replies[2]]]);
  assert.ok(next.includes(followup), 'il prompt riaperto contiene la nuova domanda');
  assert.deepEqual(turns(record().messages), [...editedTurns, ['user', followup], ['assistant', replies[3]]]);
  console.log('PASS riapertura da disco e prompt successivo sul ramo modificato');
}

let failed = false;
main().catch(async error => {
  failed = true;
  console.error(error.stack, '\nProgetto isolato:', h.project);
  if (h.win) console.error(await draft().catch(String));
  if (h.win) console.error(await dom(() => document.querySelector('#chat-thread')?.innerText.slice(-1800)).catch(String));
  if (h.win) console.error(await dom(() => Object.fromEntries(['chat-input', 'chat-provider', 'chat-model', 'chat-send']
    .map(id => { const el = document.getElementById(id); return [id, el && {value: el.value, disabled: el.disabled, label: el.title}]; }))).catch(String));
  console.error(h.native.dialogs.map(dialog => [dialog.message, dialog.detail]));
}).finally(async () => {
  try { await pool.stopChat(); } finally {
    if (!failed) h.cleanup();
    h.app.exit(failed ? 1 : 0);
  }
});
