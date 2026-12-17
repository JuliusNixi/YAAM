/* Real main/preload/renderer avatar persistence in a separate, offline YAAM.
 * Run: node_modules/.bin/electron tests/chat-avatar.electron.cjs
 * The harness owns its profile and project; no real conversations are opened.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./code-editor-app.cjs');
const id = 'chat-avatar-fixture';
let filename;
const original = { id, title: 'Avatar fixture', provider: 'openai', model: 'fixture', effort: '',
  permissionMode: 'ask', pinned: true, avatarEmoji: '🔵', identifier: { word: 'skateboard', suffix: '1' },
  identifierColor: '#7799bb', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-02T00:00:00.000Z',
  messages: [{ role: 'user', content: 'Synthetic message' }, { role: 'assistant', content: 'Synthetic answer', status: 'complete' }] };
const harness = launch({ connectors: { openai: 'connected' }, beforeMain({ project }) {
  require('../src/shared/connectors').listProviderModels = async () => ({ ok: true, defaultModel: 'fixture', efforts: [],
    models: [{ id: 'fixture', label: 'Fixture', efforts: [] }] });
  filename = path.join(project, 'YAAM-data', 'chats', id, `${id}.json`);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, JSON.stringify(original));
} });
const { page, until } = harness;
const row = `.chat-history-item[data-chat-id="${id}"]`;
const saved = () => JSON.parse(fs.readFileSync(filename, 'utf8'));

async function click(selector) {
  // Window size and zoom reach the renderer independently. Wait for the
  // requested viewport and a real hit target before sending one mouse click.
  const zoom = harness.win.webContents.getZoomFactor();
  const [width, height] = harness.win.getContentSize();
  const point = await until(() => page(`new Promise(resolve => {
    const element = document.querySelector(${JSON.stringify(selector)});
    element?.scrollIntoView({ block: 'nearest' });
    requestAnimationFrame(() => {
      if (!element?.isConnected || element.disabled
          || Math.abs(innerWidth - ${width / zoom}) > 1 || Math.abs(innerHeight - ${height / zoom}) > 1) {
        return resolve(null);
      }
      const rect = element.getBoundingClientRect();
      const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
      resolve(element.contains(document.elementFromPoint(x, y)) ? { x, y } : null);
    });
  })`), `clickable ${selector}`, 2000);
  point.x = Math.round(point.x * zoom); point.y = Math.round(point.y * zoom);
  harness.win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
  await harness.wait(80);
  harness.win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
}

async function change(value) {
  await click(`${row} .chat-history-avatar`);
  await until(() => page(`Boolean(document.querySelector('.chat-avatar-dialog[open]'))`), 'avatar picker');
  await page(`(() => {
    const dialog = document.querySelector('.chat-avatar-dialog[open]');
    const input = dialog.querySelector('input'); input.value = ${JSON.stringify(value)};
  })()`);
  await click('.chat-avatar-dialog[open] button[type="submit"]');
  await until(() => page(`!document.querySelector('.chat-avatar-dialog[open]')`), 'avatar save');
  assert.equal(saved().avatarEmoji, value, 'avatar persisted on disk');
  assert.equal(await page(`document.querySelector('${row} .chat-history-avatar').textContent`), value, 'history shows saved avatar');
  assert.equal((await page('YAAM.listChats()')).chats.find(chat => chat.id === id).avatarEmoji, value, 'metadata cache observes avatar');
  assert.deepEqual(saved().messages, original.messages);
}

async function main() {
  await harness.start();
  harness.win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_details, callback) => callback({ cancel: true }));
  await page(`document.getElementById('nav-chat').click(); 0`);
  await until(() => page(`Boolean(document.querySelector('${row} .chat-history-avatar'))`), 'history');
  for (const value of ['💻', '✅', '🔵']) {
    await click(`${row} .chat-history-avatar`);
    await until(() => page(`Boolean(document.querySelector('.chat-avatar-dialog[open]'))`), 'picker');
    await click(`.chat-avatar-dialog[open] .chat-avatar-choice[data-emoji="${value}"]`);
    await until(() => page(`!document.querySelector('.chat-avatar-dialog[open]')`), 'grid save');
    assert.equal(saved().avatarEmoji, value);
    assert.equal(await page(`document.querySelector('${row} .chat-history-avatar').textContent`), value);
  }
  console.log('PASS real mouse selection from emoji grid');
  await change('🧠');
  console.log('PASS closed chat avatar: real IPC, disk and history');
  await page(`document.querySelector('${row} .chat-history-open').click(); 0`);
  await until(() => page(`YAAMChat.active()?.id === '${id}'`), 'open chat');
  await change('👩🏽‍💻');
  assert.equal(await page('YAAMChat.active().chat.avatarEmoji'), '👩🏽‍💻');
  console.log('PASS open chat custom avatar');
  await change('');
  console.log('PASS avatar removal');
  await page(`(() => {
    const opener = document.querySelector('${row} .chat-history-avatar');
    opener.click();
    document.querySelector('.chat-avatar-dialog[open] .chat-avatar-cancel').click();
    opener.click();
  })()`);
  await harness.wait(50);
  await click('.chat-avatar-dialog[open] .chat-avatar-choice[data-emoji="🧠"]');
  await until(() => page(`!document.querySelector('.chat-avatar-dialog[open]')`), 'reopened picker save', 2000);
  assert.equal(saved().avatarEmoji, '🧠');
  console.log('PASS reopened picker');
  for (const zoom of [0.75, 1, 1.25, 1.5, 2]) {
    harness.win.webContents.setZoomFactor(zoom);
    for (const height of [500, 800, 1000]) {
      harness.win.setSize(1280, height);
      await change('🔵');
      await click(`${row} .chat-history-avatar`);
      await until(() => page(`Boolean(document.querySelector('.chat-avatar-dialog[open]'))`), 'scaled picker');
      await click('.chat-avatar-dialog[open] .chat-avatar-choice[data-emoji="💻"]');
      await until(() => page(`!document.querySelector('.chat-avatar-dialog[open]')`), 'scaled grid save');
      assert.equal(saved().avatarEmoji, '💻', `PC emoji at zoom ${zoom}, height ${height}`);
      console.log(`PASS PC grid selection: zoom ${zoom}, height ${height}`);
    }
  }
  assert.deepEqual(harness.native.consoleErrors, []);
}

const watchdog = setTimeout(() => { console.error('Avatar test timed out'); harness.app.exit(1); }, 90000);
main().then(() => { clearTimeout(watchdog); harness.cleanup(); harness.app.exit(0); }, error => {
  clearTimeout(watchdog); console.error(error.stack); console.error(harness.native.consoleErrors);
  harness.cleanup(); harness.app.exit(1);
});
