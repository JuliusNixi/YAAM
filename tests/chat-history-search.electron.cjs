/* Isolated real renderer + IPC + worker threads. Only synthetic conversations,
 * with a private Electron profile; never starts the production main process. */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');
const { registerHistorySearchIpc } = require('../src/main/chat-history-search');
const scratch = fs.mkdtempSync(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), 'YAAM-history-search-ui-'));
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
const folder = path.join(scratch, 'chats'); fs.mkdirSync(folder);
const renderer = path.resolve(__dirname, '../src/renderer');
const shared = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const mocks = shared.slice(shared.indexOf('function mocks() {'), shared.indexOf('\nfunction page(script)'));
let win, closeSearch;
const page = script => win.webContents.executeJavaScript(script, true).catch(async error => {
  const errors = await win.webContents.executeJavaScript('fixture.data.errors').catch(() => []);
  throw new Error(script.slice(0, 180) + '\n' + error.message + '\n' + JSON.stringify(errors));
});
const chats = [
  { id: 'alpha', title: 'Progetto Alpha', pinned: true, messages: [{ role: 'user', content: 'Unico nella prima: cIaO TitoloRaro' }] },
  { id: 'beta', title: 'Progetto Beta', identifier: { custom: 'identificativoBeta' }, composerState: { version: 1,
    draft: { text: 'BozzaBeta', provider: 'openai', model: 'gpt-5.4', effort: 'high' },
    queue: { paused: true, pending: [{ id: 'pending-beta', text: 'CodaBeta e ancora CodaBeta', provider: 'openai', model: 'gpt-5.4', effort: 'high' }] },
  }, messages: [
    { role: 'user', content: 'CAFFÈ iniziale e caffè ripetuto. ciao cIaO CIAO' },
    { role: 'assistant', status: 'complete', content: '<<<YAAM_THINK>>>\ncaffè SoloRagionamento\n<<<END_YAAM_THINK>>>\n<<<YAAM_TOOL:mcp__SoloTool>>>\ncaffè SoloTool\n<<<END_YAAM_TOOL>>>\nDocumento con caffè e [x].*\n\nUn **caffè** finale.' },
    { role: 'user', content: 'Allegato e @contattoBeta', attachments: [{ name: 'DocumentoBeta.txt', path: '/synthetic/DocumentoBeta.txt' }], chatReferences: [{ id: 'alpha', identifierLabel: 'contattoBeta' }] },
  ] },
  { id: 'gamma', title: 'Progetto Gamma TitoloRaro', messages: [{ role: 'user', content: 'Nessuna corrispondenza' },
    { role: 'assistant', status: 'complete', content: 'Conclusione', subagents: [{ id: 'native-child', title: 'Verifica delegata', status: 'waiting', input: 'Analizza', output: 'Segreto in fondo al subagente' }] },
  ], tasks: [{ id: 't', text: 'Verifica contabile', done: false }] },
].map((chat, index) => ({ provider: 'openai', model: 'gpt-5.4', effort: 'high', createdAt: '2020-01-01T00:00:00Z', updatedAt: `2020-01-0${index + 1}T00:00:00Z`, ...chat }));
function write(id, data, name = `${id}.json`) {
  fs.mkdirSync(path.join(folder, id), { recursive: true }); fs.writeFileSync(path.join(folder, id, name), JSON.stringify(data));
}
for (const chat of chats) write(chat.id, chat);
const childId = 'subchat-' + createHash('sha256').update(JSON.stringify(['gamma', 'native-child'])).digest('hex').slice(0, 40);
write(childId, { id: 'native-child', parentChatId: 'gamma', output: '```text\n' + 'x'.repeat(250000) + '\n```\n\nSegreto in fondo al subagente. SoloNelTranscriptCompleto' }, 'native.json');
const savedChild = { id: childId, title: 'Verifica delegata', provider: 'openai', model: 'gpt-5.4', effort: 'high',
  subagentOrigin: { chatId: 'gamma', id: 'native-child', title: 'Verifica delegata', status: 'waiting' }, messages: [
    { role: 'user', content: 'Analizza', subagentSeed: 'assignment' },
    { role: 'assistant', status: 'complete', content: 'Prefisso salvato', subagentSeed: 'result' },
    { role: 'user', content: 'DomandaSuccessivaConservata' },
    { role: 'assistant', status: 'complete', content: 'RispostaSuccessivaConservata' },
  ] };
write(childId, savedChild);
function setup(theme, chats, savedChild) {
  YAAM.getSettingsSync = () => ({ theme, connectors: { openai: 'connected' } });
  YAAM.getI18nSync = () => ({ translations: {}, language: 'en', languages: [] });
  fixture.data.chats = Object.fromEntries(chats.map(chat => [chat.id, chat]));
  fixture.data.chats[savedChild.id] = savedChild;
  fixture.loads = [];
  const load = YAAM.loadChat;
  YAAM.loadChat = (id, options) => { fixture.loads.push(id); return load(id, options); };
  YAAM.listChats = async () => ({ ok: true, chats: Object.values(fixture.data.chats).filter(chat => !chat.subagentOrigin).map(({ messages, tasks, ...row }) => row) });
  YAAM.listChatFolders = async () => ({ ok: true, folders: [
    { id: 'folder-1111111111111111', name: 'Cartella chiusa', parentId: '', expanded: false },
    { id: 'folder-2222222222222222', name: 'Sottocartella', parentId: 'folder-1111111111111111', expanded: false },
    { id: 'folder-3333333333333333', name: 'Vuota', parentId: '', expanded: false },
  ], placements: { beta: 'folder-2222222222222222', gamma: 'folder-1111111111111111' } });
  fixture.searchCalls = []; fixture.progress = [];
  YAAM.searchChatHistory = payload => { fixture.searchCalls.push(payload); return YAAMSearchFixture.search(payload); };
  YAAM.cancelChatHistorySearch = () => YAAMSearchFixture.cancel();
  YAAM.loadHistorySearchSource = (parentId, target) => YAAMSearchFixture.source(parentId, target);
  YAAM.onChatHistorySearchProgress = callback => {
    fixture.deliver = callback;
    return YAAMSearchFixture.onProgress(result => { fixture.progress.push(result); callback(result); });
  };
  fixture.visible = () => [...document.querySelectorAll('#chat-history-list .chat-history-item')].filter(row => row.checkVisibility()).map(row => row.dataset.chatId);
  fixture.search = value => {
    const input = document.getElementById('chat-history-search-input'); input.focus(); input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  fixture.finished = () => fixture.until(() => document.getElementById('chat-history-list').getAttribute('aria-busy') === 'false');
  fixture.openResult = async (id, expected = id) => {
    const query = document.getElementById('chat-history-search-input').value.trim();
    document.querySelector('.chat-history-item[data-chat-id="' + id + '"] .chat-history-open').click();
    await fixture.until(() => {
      const pane = document.querySelector('#chat-layout .chat-pane[data-chat-pane-id="' + expected + '"]');
      return pane?.querySelector('[data-chat-field="chat-search"]')?.hidden === false
        && pane.querySelector('[data-chat-field="chat-search-input"]').value === query;
    });
    await fixture.settle();
  };
  fixture.hits = () => [...(CSS.highlights.get('YAAM-chat-search') || [])].map(hit => {
    const range = document.createRange(); range.setStart(hit.startContainer, hit.startOffset); range.setEnd(hit.endContainer, hit.endOffset);
    return { text: range.toString(), thinking: Boolean(hit.startContainer.parentElement.closest('.execution-thinking')) };
  });
}
async function load(theme) {
  let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, '');
  html = html.replace('<head>', `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${mocks}; mocks(); (${setup})(${JSON.stringify(theme)}, ${JSON.stringify(chats)}, ${JSON.stringify(savedChild)});</script>`);
  const filename = path.join(scratch, 'fixture.html'); fs.writeFileSync(filename, html); await win.loadFile(filename);
  await page(`(async () => {
    document.documentElement.dataset.theme = ${JSON.stringify(theme)};
    document.documentElement.style.setProperty('--chat-history-width', '280px');
    document.getElementById('workflow-view').classList.add('hidden');
    for (const id of ['chat-view', 'chat-history', 'chat-history-divider']) document.getElementById(id).classList.remove('hidden');
    YAAMChat.show(); await fixture.until(() => document.querySelectorAll('.chat-history-item').length === 3);
  })()`);
}
async function main() {
  await app.whenReady();
  const preload = path.join(scratch, 'preload.cjs');
  fs.writeFileSync(preload, `const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('YAAMRenderingFixture', {renderContentSync: payload => ipcRenderer.sendSync('fixture:render-content', payload)});
contextBridge.exposeInMainWorld('YAAMSearchFixture', {
search: payload => ipcRenderer.invoke('chat:search-history', payload), cancel: () => ipcRenderer.send('chat:cancel-history-search'),
source: (parentId, target) => ipcRenderer.invoke('chat:history-search-source', parentId, target),
onProgress: callback => { const fn = (_event, value) => callback(value); ipcRenderer.on('chat:history-search-progress', fn); return () => ipcRenderer.removeListener('chat:history-search-progress', fn); }
});`);
  ipcMain.on('fixture:render-content', async (event, payload) => { event.returnValue = await renderContent(payload); });
  closeSearch = registerHistorySearchIpc({ ipcMain, getFolder: () => folder, getLanguage: () => 'en' });
  win = new BrowserWindow({ width: 1300, height: 900, show: false, webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  const network = [];
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => { network.push(details.url); callback({ cancel: true }); });
  let count = 0;
  for (const theme of ['light', 'dark']) {
    await load(theme);
    const initial = await page(`(() => {
      const input = document.getElementById('chat-history-search-input'), box = input.getBoundingClientRect();
      const head = document.querySelector('.chat-history-head').getBoundingClientRect(), list = document.getElementById('chat-history-list').getBoundingClientRect();
      const toggle = document.getElementById('chat-history-search-ignore-case'), toggleBox = toggle.getBoundingClientRect();
      return { visible: fixture.visible(), below: box.top >= head.bottom, above: box.bottom <= list.top,
        pressed: toggle.getAttribute('aria-pressed'), toggleLabel: toggle.getAttribute('aria-label'),
        toggleRight: toggleBox.left >= box.right && toggle === toggle.parentElement.lastElementChild,
        toggleMask: getComputedStyle(toggle.firstElementChild).maskImage,
        mask: getComputedStyle(document.querySelector('.chat-history-search > span')).maskImage, label: input.getAttribute('aria-label') };
    })()`);
    assert.deepEqual(initial.visible, ['alpha']); assert.equal(initial.below, true); assert.equal(initial.above, true);
    assert.match(initial.mask, /search\.png/); assert.equal(initial.label, 'Search all chats'); count++;
    assert.equal(initial.pressed, 'false'); assert.equal(initial.toggleLabel, 'Ignore case');
    assert.equal(initial.toggleRight, true); assert.match(initial.toggleMask, /lowercase\.png/); count++;
    await page(`fixture.search('TitoloRaro'); fixture.finished()`);
    assert.deepEqual(await page('fixture.visible()'), ['gamma', 'alpha']); count++;
    await page(`fixture.search('ciao'); fixture.finished()`);
    assert.deepEqual(await page('fixture.visible()'), ['beta']);
    assert.equal(await page('fixture.searchCalls.at(-1).ignoreCase'), false); count++;
    const folded = await page(`(async () => {
      const toggle = document.getElementById('chat-history-search-ignore-case'); toggle.click(); await fixture.finished();
      return { visible: fixture.visible(), pressed: toggle.getAttribute('aria-pressed'),
        shadow: getComputedStyle(toggle).boxShadow, query: document.getElementById('chat-history-search-input').value,
        focused: document.activeElement.id, ignoreCase: fixture.searchCalls.at(-1).ignoreCase };
    })()`);
    assert.deepEqual(folded.visible.sort(), ['alpha', 'beta']); assert.equal(folded.pressed, 'true'); assert.notEqual(folded.shadow, 'none');
    assert.equal(folded.query, 'ciao'); assert.equal(folded.focused, 'chat-history-search-input'); assert.equal(folded.ignoreCase, true); count++;
    const switched = await page(`(async () => {
      const old = fixture.searchCalls.at(-1).requestId, toggle = document.getElementById('chat-history-search-ignore-case');
      toggle.click(); toggle.click(); toggle.click(); await fixture.finished();
      fixture.deliver({ requestId: old, ok: true, ids: ['alpha', 'beta'], done: true });
      return { visible: fixture.visible(), pressed: toggle.getAttribute('aria-pressed') };
    })()`);
    assert.deepEqual(switched, { visible: ['beta'], pressed: 'false' }); count++;
    await page(`fixture.search('progetto alpha'); fixture.finished()`);
    assert.deepEqual(await page('fixture.visible()'), []);
    await page(`document.getElementById('chat-history-search-ignore-case').click(); fixture.finished()`);
    assert.deepEqual(await page('fixture.visible()'), ['alpha']); count++;
    const busy = await page(`(() => { fixture.search('caffè e [x].*'); return { busy: document.getElementById('chat-history-list').getAttribute('aria-busy'), spinner: document.getElementById('chat-history-search-spinner').checkVisibility() }; })()`);
    assert.deepEqual(busy, { busy: 'true', spinner: true });
    await page('fixture.finished()');
    assert.deepEqual(await page('fixture.visible()'), ['beta']);
    assert.equal(await page(`document.querySelectorAll('.chat-history-folder:not([hidden]).is-collapsed').length`), 0);
    assert.equal(await page(`document.querySelector('.chat-history-folder[data-folder-id="folder-3333333333333333"]').hidden`), true); count++;
    await page(`fixture.search('Segreto in fondo al subagente'); fixture.finished()`);
    assert.deepEqual(await page('fixture.visible()'), ['gamma']); count++;
    await page(`fixture.search('Verifica contabile'); fixture.finished()`);
    assert.deepEqual(await page('fixture.visible()'), ['gamma']); count++;
    const stale = await page(`(async () => {
      const old = fixture.searchCalls.at(-1).requestId;
      fixture.search('prima'); fixture.search('Progetto Alpha'); await fixture.finished();
      fixture.deliver({ requestId: old, ok: true, ids: ['gamma'], done: true });
      return { visible: fixture.visible(), focused: document.activeElement.id, errors: fixture.data.errors };
    })()`);
    assert.deepEqual(stale.visible, ['alpha']); assert.equal(stale.focused, 'chat-history-search-input'); assert.deepEqual(stale.errors, []); count++;
    await page(`fixture.search('zero-risultati'); fixture.finished()`);
    assert.deepEqual(await page('fixture.visible()'), []);
    assert.equal(await page(`document.getElementById('chat-history-empty').textContent`), 'No matching chats.'); count++;
    await page(`document.getElementById('chat-history-search-clear').click(); fixture.settle()`);
    assert.deepEqual(await page('fixture.visible()'), ['alpha']);
    assert.equal(await page(`document.querySelectorAll('.chat-history-folder.is-collapsed').length`), 3);
    assert.equal(await page(`document.getElementById('chat-history-search-status').hidden`), true); count++;
    assert.equal(await page(`document.getElementById('chat-history-search-ignore-case').getAttribute('aria-pressed')`), 'true'); count++;
    await page(`fixture.search('beta'); fixture.finished()`);
    await page(`document.getElementById('chat-history-search-input').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true})); fixture.settle()`);
    assert.equal(await page(`document.getElementById('chat-history-search-input').value`), '');
    assert.deepEqual(await page('fixture.visible()'), ['alpha']); count++;
    const selection = await page(`(async () => {
      fixture.search('beta'); await fixture.finished();
      document.getElementById('chat-history-select').click();
      document.querySelector('.chat-history-folder[data-folder-id="folder-1111111111111111"] > .chat-history-folder-row .chat-history-check').click();
      await fixture.settle();
      const selected = [...document.querySelectorAll('.chat-history-item.is-selected')].map(row => row.dataset.chatId);
      fixture.search('alpha'); await fixture.finished();
      const remaining = document.querySelectorAll('.chat-history-item.is-selected').length;
      document.getElementById('chat-history-select').click();
      return { selected, remaining };
    })()`);
    assert.deepEqual(selection, { selected: ['beta'], remaining: 0 }); count++;
    const failed = await page(`(async () => {
      const search = YAAM.searchChatHistory;
      YAAM.searchChatHistory = ({requestId}) => Promise.resolve({requestId, ok:false, errorKey:'Could not search chat history.'});
      fixture.search('beta'); await fixture.finished();
      YAAM.searchChatHistory = search;
      await fixture.settle();
      return {text:document.getElementById('chat-history-search-status-text').textContent,
        status:document.getElementById('chat-history-search-status').checkVisibility(), spinner:document.getElementById('chat-history-search-spinner').checkVisibility()};
    })()`);
    assert.deepEqual(failed, { text: 'Could not search chat history.', status: true, spinner: false }); count++;
    await page(`fixture.search('beta'); fixture.finished()`);
    const narrow = await page(`(() => {
      document.documentElement.style.setProperty('--chat-history-width', '205px');
      const box = document.querySelector('.chat-history-search').getBoundingClientRect(), input = document.getElementById('chat-history-search-input').getBoundingClientRect();
      const toggle = document.getElementById('chat-history-search-ignore-case').getBoundingClientRect(), clear = document.getElementById('chat-history-search-clear').getBoundingClientRect();
      return { fits: input.width > 20 && input.right <= clear.left && clear.right <= toggle.left && toggle.right <= box.right,
        errors: fixture.data.errors, loads: fixture.loads, progress: fixture.progress.length };
    })()`);
    assert.equal(narrow.fits, true); assert.deepEqual(narrow.errors, []); assert.deepEqual(narrow.loads, []); assert.ok(narrow.progress > 0); count++;
    await page(`fixture.search('ciao'); document.getElementById('chat-history-search-ignore-case').click(); fixture.finished()`);
    await page(`fixture.openResult('beta')`);
    assert.deepEqual((await page('fixture.hits()')).map(hit => hit.text), ['ciao']); count++;
    await page(`document.getElementById('chat-history-search-ignore-case').click(); fixture.finished()`);
    await page(`fixture.openResult('beta')`);
    assert.deepEqual((await page('fixture.hits()')).map(hit => hit.text), ['ciao', 'cIaO', 'CIAO']); count++;
    await page(`document.getElementById('chat-history-search-ignore-case').click(); fixture.finished()`);
    await page(`fixture.openResult('beta')`);
    assert.deepEqual((await page('fixture.hits()')).map(hit => hit.text), ['ciao']); count++;
    await page(`fixture.search('caffè'); fixture.finished()`);
    await page(`fixture.openResult('beta')`);
    assert.deepEqual((await page('fixture.hits()')).map(hit => hit.text), ['caffè', 'caffè']); count++;
    await page(`document.getElementById('chat-history-search-ignore-case').click(); fixture.finished()`);
    for (const term of ['SoloRagionamento', 'SoloTool']) {
      await page(`fixture.search(${JSON.stringify(term)}); fixture.finished()`);
      assert.deepEqual(await page('fixture.visible()'), []); count++;
    }
    await page(`fixture.search('caffè'); fixture.finished()`);
    await page(`fixture.openResult('beta')`);
    const opened = await page(`(() => {
      const hits = fixture.hits();
      return { hits, query: document.getElementById('chat-search-input').value, count: document.getElementById('chat-search-count').textContent,
        openThoughts: document.querySelectorAll('#chat-layout .execution-thinking[open]').length, calls: fixture.data.calls.length,
        source: fixture.data.chats.beta.messages[1].content };
    })()`);
    assert.deepEqual(opened.hits.map(hit => hit.text), ['CAFFÈ', 'caffè', 'caffè']);
    assert.ok(opened.hits.every(hit => !hit.thinking)); assert.equal(opened.query, 'caffè'); assert.equal(opened.count, '1 / 3');
    assert.equal(opened.openThoughts, 0); assert.equal(opened.calls, 0); assert.equal(opened.source, chats[1].messages[1].content); count++;
    await page(`document.getElementById('chat-search-next').click(); fixture.settle()`);
    assert.equal(await page(`document.getElementById('chat-search-count').textContent`), '2 / 3'); count++;
    for (const [query, id, expected] of [['caffè e [x].*', 'beta', 'caffè e [x].*'], ['Progetto Beta', 'beta', 'Progetto Beta'],
      ['DocumentoBeta', 'beta', 'DocumentoBeta'], ['contattoBeta', 'beta', 'contattoBeta'], ['identificativoBeta', 'beta', 'identificativoBeta'],
      ['gpt-5.4', 'beta', 'gpt-5.4'], ['/synthetic/', 'beta', '/synthetic/'], ['BozzaBeta', 'beta', 'BozzaBeta'],
      ['CodaBeta', 'beta', 'CodaBeta'], ['Verifica contabile', 'gamma', 'Verifica contabile']]) {
      await page(`fixture.search(${JSON.stringify(query)}); fixture.finished()`);
      await page(`fixture.openResult(${JSON.stringify(id)})`);
      const hits = await page('fixture.hits()');
      assert.ok(hits.some(hit => hit.text === expected), query + ': ' + JSON.stringify(hits)); count++;
    }
    await page(`fixture.search('Segreto in fondo al subagente'); fixture.finished()`);
    await page(`fixture.openResult('gamma', ${JSON.stringify(childId)})`);
    assert.deepEqual((await page('fixture.hits()')).map(hit => hit.text), ['Segreto in fondo al subagente']); count++;
    await page(`fixture.search('SoloNelTranscriptCompleto'); fixture.finished()`);
    await page(`fixture.openResult('gamma', ${JSON.stringify(childId)})`);
    assert.deepEqual((await page('fixture.hits()')).map(hit => hit.text), ['SoloNelTranscriptCompleto']); count++;
    await page(`fixture.search('soloneltranscriptcompleto'); fixture.finished()`);
    await page(`fixture.openResult('gamma', ${JSON.stringify(childId)})`);
    assert.deepEqual((await page('fixture.hits()')).map(hit => hit.text), ['SoloNelTranscriptCompleto']); count++;
    await page(`document.getElementById('chat-history-search-ignore-case').click(); fixture.finished()`);
    assert.deepEqual(await page('fixture.visible()'), []);
    await page(`fixture.search('SoloNelTranscriptCompleto'); fixture.finished()`);
    await page(`fixture.openResult('gamma', ${JSON.stringify(childId)})`);
    assert.deepEqual((await page('fixture.hits()')).map(hit => hit.text), ['SoloNelTranscriptCompleto']); count++;
    await page(`document.getElementById('chat-history-search-ignore-case').click(); fixture.finished()`);
    await page(`fixture.search('DomandaSuccessivaConservata'); fixture.finished()`);
    await page(`fixture.openResult('gamma', ${JSON.stringify(childId)})`);
    assert.deepEqual((await page('fixture.hits()')).map(hit => hit.text), ['DomandaSuccessivaConservata']);
    assert.equal(await page(`document.getElementById('chat-thread').textContent.includes('RispostaSuccessivaConservata')`), true); count++;
    await page(`document.getElementById('chat-search-close').click(); fixture.settle()`);
    assert.deepEqual(await page('fixture.hits()'), []); count++;
    // An offscreen message must be hydrated using the same case mode as
    // the history scan; the first hit must become the reading position.
    const long = { id: 'long-search', title: 'Conversazione lunga', provider: 'openai', model: 'gpt-5.4', effort: 'high',
      messages: Array.from({ length: 140 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', status: 'complete',
        content: i === 70 ? 'Occorrenza remota Àgora e ancora àgora.'
          : i === 71 ? '<<<YAAM_TOOL:Shell>>>\nÀgora nel log\n<<<END_YAAM_TOOL>>>\nRisposta remota'
          : 'Messaggio ' + i + '\n\n' + 'Testo ordinario. '.repeat(80) })) };
    write(long.id, long);
    await page(`fixture.data.chats['long-search'] = ${JSON.stringify(long)}; YAAMChat.show(); fixture.until(() => document.querySelector('.chat-history-item[data-chat-id="long-search"]'))`);
    await page(`fixture.search('àgora'); document.getElementById('chat-history-search-ignore-case').click(); fixture.finished()`);
    await page(`fixture.openResult('long-search')`);
    assert.deepEqual((await page('fixture.hits()')).map(hit => hit.text), ['àgora']); count++;
    await page(`document.getElementById('chat-history-search-ignore-case').click(); fixture.finished()`);
    await page(`fixture.openResult('long-search')`);
    await page(`fixture.until(() => {
      const hit = [...(CSS.highlights.get('YAAM-chat-search-current') || [])][0]; if (!hit) return false;
      const range = document.createRange(); range.setStart(hit.startContainer, hit.startOffset); range.setEnd(hit.endContainer, hit.endOffset);
      const rect = range.getBoundingClientRect(), thread = document.getElementById('chat-thread').getBoundingClientRect();
      return rect.top >= thread.top && rect.bottom <= thread.bottom;
    })`);
    assert.deepEqual((await page('fixture.hits()')).map(hit => hit.text), ['Àgora', 'àgora']);
    const geometry = await page(`(() => {
      const hit = [...CSS.highlights.get('YAAM-chat-search-current')][0], range = document.createRange();
      range.setStart(hit.startContainer, hit.startOffset); range.setEnd(hit.endContainer, hit.endOffset);
      const rect = range.getBoundingClientRect(), thread = document.getElementById('chat-thread').getBoundingClientRect();
      return { visible: rect.top >= thread.top && rect.bottom <= thread.bottom, rect: {top:rect.top,bottom:rect.bottom}, thread: {top:thread.top,bottom:thread.bottom}, errors: fixture.data.errors, calls: fixture.data.calls.length };
    })()`);
    assert.equal(geometry.visible, true, JSON.stringify(geometry)); assert.deepEqual(geometry.errors, []); assert.equal(geometry.calls, 0); count++;
    const live = await page(`(async () => {
      fixture.search(''); document.querySelector('[data-chat-id="alpha"] .chat-history-open').click();
      await fixture.until(() => YAAMChat.active().id === 'alpha' && !document.getElementById('chat-model').disabled);
      fixture.enter('Stream fixture'); await fixture.until(() => fixture.data.requests.length === 1);
      fixture.search('NeedleLive'); await fixture.finished();
      const baseline = fixture.searchCalls.at(-1), row = document.querySelector('[data-chat-id="alpha"]');
      const history = document.getElementById('chat-history-list');
      const resets = [];
      const observer = new MutationObserver(() => resets.push(history.getAttribute('aria-busy')));
      observer.observe(history, {attributes:true, attributeFilter:['aria-busy']});
      fixture.emit(0, '<<<YAAM_TOOL:Shell>>>\\nNeedleLive\\n<<<END_YAAM_TOOL>>>\\n');
      await fixture.settle();
      const hidden = row.hidden;
      fixture.emit(0, 'Nee', {answer:true}); fixture.emit(0, 'dleLive', {answer:true});
      await fixture.until(() => !row.hidden);
      for (let i=0; i<10; i++) fixture.emit(0, ' more', {answer:true});
      await new Promise(resolve => setTimeout(resolve, 750));
      observer.disconnect();
      const stable = fixture.searchCalls.filter(call => call.query === 'NeedleLive' && !call.childSources).length;
      const progress = document.getElementById('chat-history-search-status-text').textContent;
      fixture.finish(0, 'NeedleLive'); await fixture.until(() => !YAAMChat.active().isRunning);
      return { running: baseline.runningIds, stable, hidden, progress, resets:resets.includes('true'), sameRow: row.isConnected };
    })()`);
    assert.deepEqual(live, {running:['alpha'], stable:1, hidden:true, progress:'4/4', resets:false, sameRow:true}); count++;
    // The next theme starts with the original three history entries.
    fs.rmSync(path.join(folder, long.id), { recursive: true, force: true });
    if (process.env.YAAM_CHAT_UI_ARTIFACT_DIR) {
      fs.mkdirSync(process.env.YAAM_CHAT_UI_ARTIFACT_DIR, { recursive: true });
      const capture = await win.webContents.capturePage(); fs.writeFileSync(path.join(process.env.YAAM_CHAT_UI_ARTIFACT_DIR, `history-search-${theme}.png`), capture.toPNG());
    }
    process.stdout.write(`PASS ${theme}: default case sensitivity, ignore-case toggle, matching highlights, cache switches, search position, progressive loading, folders, full subagent history, cancellation, clear, Escape and narrow layout\n`);
  }
  assert.deepEqual(network, []);
  process.stdout.write(`RESULT ${count}/${count} checks passed; real IPC and worker threads, zero user chats or provider calls\n`);
}
main().then(() => finish(0)).catch(error => { process.stderr.write(error.stack + '\n'); finish(1); });
function finish(code) {
  if (win && !win.isDestroyed()) win.destroy(); closeSearch?.(); stopContentRenderer();
  fs.rmSync(scratch, { recursive: true, force: true }); app.exit(code);
}
