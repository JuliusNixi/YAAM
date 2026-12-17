/* Offline Chat link regression. Real renderer, IPC and native validation; the
 * operating-system handlers are spies and all local files live in scratch. */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createOutputLinks } = require('../src/main/output-links');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-chat-links-'));
const project = path.join(scratch, 'project');
const renderer = path.resolve(__dirname, '../src/renderer');
const labels = require('./flat-translations.cjs').it;
fs.mkdirSync(path.join(project, 'outputs'), { recursive: true });
const documents = ['report finale.pdf', 'dati.csv', 'chart.html', 'caffè.svg', 'image.png', 'source.js'];
for (const name of documents) fs.writeFileSync(path.join(project, 'outputs', name), name === 'chart.html' ? '<h1>Chart</h1>' : 'scratch fixture');
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
let win;
let finishPending;
const opened = [], revealed = [], requests = [], actions = [], attemptedNavigation = [], network = [];
const native = createOutputLinks({
  getProjectRoot: () => project,
  openExternal: async source => { opened.push({ kind: 'web', source }); },
  openPath: async source => { opened.push({ kind: 'file', source }); return ''; },
  showItemInFolder: source => { revealed.push(source); },
});
const page = (fn, ...args) => win.webContents.executeJavaScript(`(${fn.toString()})(...${JSON.stringify(args)})`, true);
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(check, label) {
  const deadline = Date.now() + 6000;
  while (!await check()) { if (Date.now() > deadline) throw Error('Timed out: ' + label); await pause(); }
}
const settle = () => page(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
function pass(label) { process.stdout.write('PASS ' + label + '\n'); }
async function click(selector, modifiers = {}) {
  return page((selector, modifiers) => {
    const target = document.querySelector(selector);
    if (!target) throw Error('Missing link: ' + selector);
    return !target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...modifiers }));
  }, selector, modifiers);
}
async function nativeClick(selector) {
  const point = await page(selector => {
    const target = document.querySelector(selector); target.scrollIntoView({ block: 'center' });
    const rect = target.getBoundingClientRect(); return { x: Math.round(rect.x + Math.min(rect.width / 2, 30)), y: Math.round(rect.y + rect.height / 2) };
  }, selector);
  const modifiers = [process.platform === 'darwin' ? 'meta' : 'control'];
  win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, modifiers, ...point });
  win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, modifiers, ...point });
}
function fixture(translations) {
  window.t = key => translations[key] || key;
  window.fixtureErrors = [];
  window.fixturePaneErrors = { first: [], second: [] };
  window.fixtureActive = 'first';
  window.fixtureResolutions = [];
  window.YAAMChat = {
    forElement(element) {
      const id = element.closest('.chat-thread')?.dataset.owner || 'first';
      fixtureResolutions.push(id);
      return { showError: key => fixturePaneErrors[id].push(key) };
    },
    showError: key => fixturePaneErrors[fixtureActive].push(key),
  };
  addEventListener('error', event => fixtureErrors.push(event.message || 'Resource error'));
  addEventListener('unhandledrejection', event => fixtureErrors.push(String(event.reason)));
}
function cleanup() {
  if (win && !win.isDestroyed()) win.destroy();
  for (const channel of ['output:open-link', 'output:open-file', 'output:save-file', 'output:copy-code', 'dialog:error']) ipcMain.removeHandler(channel);
  ipcMain.removeAllListeners('engine:parse-transcript-sync');
  stopContentRenderer();
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

app.whenReady().then(async () => {
  ipcMain.handle('output:open-link', async (_event, source) => {
    requests.push(source);
    if (source === 'https://failure.invalid/pending') return new Promise(resolve => { finishPending = resolve; });
    return native(source);
  });
  ipcMain.handle('output:open-file', async (_event, source) => { actions.push(['open', source]); return { ok: true }; });
  ipcMain.handle('output:save-file', async (_event, source) => { actions.push(['save', source]); return { ok: true }; });
  ipcMain.handle('output:copy-code', async (_event, source) => { actions.push(['copy', source]); return { ok: true }; });
  ipcMain.handle('dialog:error', async () => ({ ok: true }));
  // The real preload renders Markdown through the main process, as in main.js.
  ipcMain.on('engine:parse-transcript-sync', async (event, source) => {
    event.returnValue = typeof source === 'string' && source.startsWith('\u001eYAAM_RENDER:')
      ? await renderContent(JSON.parse(source.slice(13))) : { ok: false, chunks: [], answer: '' };
  });
  const html = `<!doctype html><html lang="it" data-theme="light"><head><meta charset="utf-8"><base href="${pathToFileURL(renderer + path.sep)}"><link rel="stylesheet" href="styles.css"><style>body{padding:16px;font:14px system-ui}main{display:grid;grid-template-columns:1fr 1fr;gap:24px}.chat-thread{display:block;height:560px;overflow:auto;padding:12px}.chat-bubble{max-width:100%}.chat-bubble-user{display:block}.fixture-section{padding:10px 0}</style><script>(${fixture.toString()})(${JSON.stringify(labels)});</script></head><body><main><div id="chat-thread" class="chat-thread" data-owner="first"><div id="assistant" class="chat-bubble chat-bubble-assistant"></div><div id="user" class="chat-bubble chat-bubble-user"></div></div><div id="split-thread" class="chat-thread" data-owner="second"><div id="split" class="chat-bubble chat-bubble-assistant"></div></div></main><div id="execution-output"></div><script src="js/markdown.js"></script><script src="js/llm-output.js"></script><script src="js/output-actions.js"></script></body></html>`;
  const filename = path.join(scratch, 'links.html'); fs.writeFileSync(filename, html);
  win = new BrowserWindow({ show: false, width: 1150, height: 900, webPreferences: { preload: path.resolve(__dirname, '../src/main/preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, partition: 'chat-links-' + process.pid } });
  win.webContents.setWindowOpenHandler(details => { attemptedNavigation.push(details.url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (event, url) => { attemptedNavigation.push(url); event.preventDefault(); });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => { network.push(details.url); callback({ cancel: true }); });
  await win.loadFile(filename);
  const initialUrl = win.webContents.getURL();
  const absolutePdf = path.join(project, 'outputs', 'report finale.pdf');
  const absoluteHtml = path.join(project, 'outputs', 'chart.html');
  const cases = [
    ['web', '[**Website**](https://example.com/a_(b)?x=1&y=2#chart)', 'a'],
    ['mail', '<mailto:reader@example.com?subject=Ciao%20mare>', 'a'],
    ['relative', '[CSV](outputs/dati.csv)', '.markdown-file-reference'],
    ['fileurl', '[PDF](<' + pathToFileURL(absolutePdf).href + '>)', '.markdown-file-reference'],
    ['citation', ':codex-file-citation{path="outputs/report finale.pdf" purpose="output"}', '.markdown-file-reference'],
    ['visualize', 'visualize' + JSON.stringify({ path: absoluteHtml }) + '', '.markdown-file-reference'],
    ['image', '[Image](outputs/image.png)', '.markdown-file-reference'],
    ['unicode', '[SVG](<' + pathToFileURL(path.join(project, 'outputs', 'caffè.svg')).href + '>)', '.markdown-file-reference'],
  ];
  await page(cases => {
    for (const surface of ['assistant', 'user', 'split', 'execution-output']) {
      document.getElementById(surface).innerHTML = cases.map(([id, source]) => '<section class="fixture-section" data-case="' + id + '">' + YAAMLlmOutput.formatHtml(source) + '</section>').join('');
    }
  }, cases);
  assert.deepEqual(requests, [], 'Parsing must never open files or URLs');
  pass('loading and rendering have no native navigation side effects');

  for (const surface of ['assistant', 'user', 'split', 'execution-output']) {
    for (const [id, _source, selector] of cases) {
      const target = '#' + surface + ' [data-case="' + id + '"] ' + selector;
      if (!['web', 'mail'].includes(id)) {
        const before = requests.length; await click(target); await settle();
        assert.equal(requests.length, before, surface + ': plain file click must not launch');
      }
      for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
        const before = requests.length;
        await click(target, modifier); await until(() => requests.length === before + 1, surface + ' ' + id);
        await settle(); assert.equal(requests.length, before + 1, 'Each modified click opens once');
      }
    }
  }
  assert.equal(opened.filter(item => item.kind === 'web').length, 16);
  assert.equal(opened.filter(item => item.kind === 'file').length, 48);
  assert.deepEqual(revealed, []);
  pass('Cmd/Ctrl+click open websites, mail and local file references in Chat, split panes and workflow output');

  const beforeNormal = opened.length;
  await click('#assistant [data-case="web"] strong');
  await until(() => opened.length === beforeNormal + 1, 'regular web click');
  assert.equal(opened.at(-1).source, 'https://example.com/a_(b)?x=1&y=2#chart');
  const beforeNative = opened.length;
  await nativeClick('#assistant [data-case="relative"] .markdown-file-reference');
  await until(() => opened.length === beforeNative + 1, 'native modified file click');
  assert.equal(opened.at(-1).source, fs.realpathSync(path.join(project, 'outputs', 'dati.csv')));
  pass('nested web labels and a real platform modifier click reach the native bridge');

  const plainUserText = 'Guarda https://example.com/user_(links)?x=1&y=2.\n> https://example.com/quoted\n[Sito](https://example.com/markdown) [Dati](outputs/dati.csv)\n@dati.csv ' + pathToFileURL(path.join(project, 'outputs', 'image.png')).href;
  const userLinked = await page(source => {
    const bubble = document.getElementById('user');
    const text = document.createElement('div'); text.className = 'chat-bubble-text'; text.textContent = source;
    bubble.replaceChildren(text); YAAMMarkdown.linkifyText(text);
    const chip = document.createElement('span'); chip.className = 'chat-chip'; chip.textContent = 'dati.csv';
    chip.dataset.outputLink = 'outputs/dati.csv'; chip.setAttribute('role', 'link'); chip.tabIndex = 0; bubble.append(chip);
    const assistant = document.createElement('section'); assistant.id = 'bare-links';
    assistant.innerHTML = YAAMLlmOutput.formatHtml('https://example.com/bare_(url)?x=1&y=2.\n\n' + source.split(' ').at(-1));
    document.getElementById('assistant').append(assistant);
    return { exact: text.textContent === source, web: text.querySelectorAll('a').length, files: text.querySelectorAll('[data-output-link]').length };
  }, plainUserText);
  assert.deepEqual(userLinked, { exact: true, web: 3, files: 2 });
  for (const selector of ['#user a', '#user [data-output-link]', '#user .chat-chip', '#bare-links a', '#bare-links [data-output-link]']) {
    const before = requests.length; await click(selector, { ctrlKey: true });
    await until(() => requests.length === before + 1, 'plain user/assistant link');
  }
  pass('plain user and assistant URLs and sent attachment links work without changing the prompt text');

  const beforeKey = requests.length;
  await page(() => {
    const target = document.querySelector('#split [data-case="relative"] .markdown-file-reference');
    target.focus(); target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await until(() => requests.length === beforeKey + 1, 'keyboard activation');
  pass('file references are keyboard accessible');

  // A file that cannot be previewed inline gets the shared fallback card inside
  // its figure, as output-preview.js does; the card buttons keep their actions.
  await page(() => {
    const stage = document.querySelector('#assistant [data-case="citation"] .markdown-artifact-stage');
    stage.innerHTML = YAAMRenderRequest('fallback', 'outputs/report finale.pdf');
    stage.querySelector('.markdown-output-file-path')?.remove();
  });
  const beforeActions = requests.length;
  await click('#assistant [data-case="citation"] [data-output-file-action="save"]', { metaKey: true });
  await until(() => actions.length === 1, 'save action');
  await until(() => page(() => !document.querySelector('#assistant [data-case="citation"] [data-output-file-action="open"]').disabled), 'save action completed');
  await click('#assistant [data-case="citation"] [data-output-file-action="open"]', { ctrlKey: true });
  await until(() => actions.length === 2, 'open action');
  assert.deepEqual(actions.map(action => action[0]), ['save', 'open']);
  assert.equal(requests.length, beforeActions, 'Card buttons must not also open a link');
  pass('existing file buttons keep their own action without duplicate native opening');

  await page(() => {
    const holder = document.createElement('section'); holder.id = 'special-cases';
    holder.innerHTML = YAAMLlmOutput.formatHtml('Footnote[^1].\n\n[^1]: The note.\n\n`[literal](https://literal.invalid)`\n\n[unsafe](javascript:alert(1))\n\n[Missing](outputs/missing.txt)\n\n[Pending](https://failure.invalid/pending)');
    document.getElementById('assistant').append(holder);
  });
  const beforeSpecial = requests.length;
  await click('#special-cases a[data-markdown-footnote]', { metaKey: true });
  await click('#special-cases pre code, #special-cases p code', { ctrlKey: true });
  await settle();
  assert.equal(requests.length, beforeSpecial);
  assert.equal(await page(() => document.activeElement.id.includes('-note-')), true);
  assert.equal(await page(() => Boolean(document.querySelector('#special-cases a[href^="javascript:"]'))), false);
  await click('#special-cases .markdown-file-reference', { ctrlKey: true });
  await until(async () => (await page(() => fixturePaneErrors.first.length)) === 1, 'missing local file error');
  pass('footnotes stay internal, literals remain inert and missing-file errors stay in the chat');

  await click('#special-cases a[href="https://failure.invalid/pending"]', { metaKey: true });
  await until(() => Boolean(finishPending), 'pending native request');
  await page(() => { fixtureActive = 'second'; document.getElementById('split').focus(); });
  finishPending({ ok: false });
  await until(async () => (await page(() => fixturePaneErrors.first.length)) === 2, 'originating-pane error');
  assert.deepEqual(await page(() => fixturePaneErrors.second), []);
  pass('asynchronous errors return to the originating pane after another chat gains focus');

  assert.deepEqual(await page(() => fixtureErrors), []);
  assert.equal(win.webContents.getURL(), initialUrl);
  assert.deepEqual(attemptedNavigation, []);
  assert.deepEqual(network, []);
  pass('the application never navigates and the test makes no network or OS opening calls');
  cleanup(); app.exit(0);
}).catch(error => {
  process.stderr.write(String(error.stack || error) + '\n');
  try { cleanup(); } catch (cleanupError) { process.stderr.write(String(cleanupError) + '\n'); }
  app.exit(1);
});
