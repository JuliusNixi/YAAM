/* Full application regression for opening a multi-megabyte legacy chat.
 * Run through scripts/test-chat-loading.js: its external watchdog also stops
 * a synchronous main/renderer hang. An optional fixture is copied, never edited.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { app } = require('electron');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-large-history-'));
const testHome = path.join(scratch, 'home');
const project = path.join(scratch, 'project');
fs.mkdirSync(testHome, { recursive: true });
// Isolate settings without changing HOME or the user's real profile.
os.homedir = () => testHome;
app.setPath('home', testHome);
app.setPath('userData', path.join(scratch, 'profile'));
app.setPath('sessionData', path.join(scratch, 'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');

function syntheticChat() {
  const messages = [];
  for (let turn = 0; turn < 24; turn++) {
    const log = Array.from({ length: 4000 }, (_, i) =>
      `Step ${turn}-${i}: the **tool** returned \`ok\` for _work_ in [the log](file:///fixture.log) | done |\n\n`).join('');
    const answer = `Ready: the unique result number ${turn}.`;
    // Use the saved transcript format: large tool logs and a short answer.
    messages.push({ role: 'assistant', status: 'complete',
      content: ['<<<YAAM_TOOL:Result · fixture>>>', '```text', log, '```', '<<<END_YAAM_TOOL>>>', '', answer].join('\n'),
      answerText: answer });
    messages.push({ role: 'user', content: `> unique result number ${turn}\n\nThanks`, promptText: 'Thanks',
      quotes: [`unique result number ${turn}`] });
  }
  return { id: 'chat-large-history', title: 'Large legacy history', provider: 'openai', model: 'fixture',
    permissionMode: 'ask', identifier: { word: 'park', suffix: '' }, identifierColor: '#aa6688', messages };
}
const fixture = process.env.YAAM_LARGE_CHAT_FIXTURE;
const original = fixture ? fs.readFileSync(fixture) : Buffer.from(JSON.stringify(syntheticChat()));
const originalDigest = createHash('sha256').update(original).digest('hex');
const chat = JSON.parse(original);
assert.match(chat.id, /^[A-Za-z0-9_-]{1,80}$/);
assert.ok(chat.messages.length > 0);
require('../src/main/engine-service').callSync('project.create', { root: project, version: require('../package.json').version });
const data = path.join(project, 'YAAM-data');
const chatDir = path.join(data, 'chats', chat.id);
fs.mkdirSync(chatDir, { recursive: true });
fs.writeFileSync(path.join(chatDir, chat.id + '.json'), original);

const report = { chatId: chat.id, bytes: original.length, messages: chat.messages.length, scratch, stages: [] };
const begin = Date.now();
let finished = false;
function stage(name) { report.stages.push({ name, ms: Date.now() - begin }); }
function finish(error) {
  if (finished) return;
  finished = true;
  report.ok = !error;
  if (error) report.error = String(error.stack || error);
  report.totalMs = Date.now() - begin;
  fs.writeFileSync(path.join(scratch, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  app.exit(error ? 1 : 0);
}
function bounded(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' timed out')), ms);
  })]).finally(() => clearTimeout(timer));
}
const page = (win, script, ms = 5000) => bounded(win.webContents.executeJavaScript(script, true), ms, 'renderer');
async function until(win, script, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await page(win, script, Math.max(1, end - Date.now()))) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('UI condition timed out: ' + script);
}
const target = JSON.stringify(chat.id);
const isOpen = `window.YAAMChat?.active?.()?.chat?.id === ${target} && document.querySelector('#chat-thread .chat-msg:not(.is-deferred)') !== null`;
async function drive(win) {
  await until(win, 'Boolean(window.YAAMChat && document.getElementById("nav-chat"))');
  await page(win, 'document.getElementById("nav-chat").click()');
  const selector = JSON.stringify(`[data-chat-id="${chat.id}"] .chat-history-open`);
  await until(win, `Boolean(document.querySelector(${selector}))`);
  stage('history-listed');
  const clicked = Date.now();
  await page(win, `document.querySelector(${selector}).click()`, 15000);
  await until(win, isOpen, 15000);
  report.openMs = Date.now() - clicked;
  stage('opened');
  const state = await page(win, `({ messages: YAAMChat.active().chat.messages.length,
    bubbles: document.querySelectorAll('#chat-thread .chat-msg').length,
    fallbacks: document.querySelectorAll('#chat-thread .markdown-render-fallback').length,
    text: document.getElementById('chat-thread').textContent.length })`);
  assert.equal(state.messages, chat.messages.length, 'all messages reach the editable controller');
  assert.ok(state.bubbles > 0 && state.text > 0, 'visible chat content');
  assert.equal(state.fallbacks, 0, 'no rendering failures');
  report.state = state;
  report.scrollMs = await page(win, `(async () => {
    const thread = document.getElementById('chat-thread'), start = performance.now();
    for (const top of [0, thread.scrollHeight / 2, thread.scrollHeight]) {
      thread.scrollTop = top;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    return performance.now() - start;
  })()`, 10000);
  assert.ok(Number.isFinite(report.scrollMs), 'scroll and animation frames finish');
  stage('scrolled');
  await page(win, 'document.getElementById("chat-new").click()');
  await until(win, `YAAMChat.active()?.chat?.id !== ${target}`);
  const reopened = Date.now();
  await page(win, `document.querySelector(${selector}).click()`);
  await until(win, isOpen);
  report.reopenMs = Date.now() - reopened;
  assert.equal(await page(win, 'YAAMChat.active().chat.messages.length'), chat.messages.length);
  stage('reopened');
  if (fixture) assert.equal(createHash('sha256').update(fs.readFileSync(fixture)).digest('hex'), originalDigest, 'source fixture remains unchanged');
  finish();
}
// Installed before main.js so even the first application window is observed.
app.on('browser-window-created', (_event, win) => {
  // The scroll assertion waits for actual animation frames. A hidden or
  // occluded test window would otherwise stop receiving them on macOS.
  win.webContents.setBackgroundThrottling(false);
  win.hide();
  win.webContents.on('render-process-gone', (_event, detail) => finish(new Error(JSON.stringify(detail))));
  win.webContents.on('did-finish-load', () => {
    const url = win.webContents.getURL();
    if (url.endsWith('/index.html')) {
      page(win, `window.YAAM.openRecentProject(${JSON.stringify(project)}).then(result => {
        if (!result.ok) throw new Error('Project open failed'); location.href = 'project.html';
      })`).catch(finish);
    } else if (url.endsWith('/project.html')) drive(win).catch(finish);
  });
});
require('../src/main/main');
