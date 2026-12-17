const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { registerChatCodeIpc } = require('../src/main/chat-code-ipc');

function fixture() {
  const handlers = new Map(), calls = [], sent = [];
  const projectPage = path.resolve('src/renderer/project.html');
  const mainFrame = { url: pathToFileURL(projectPage).href };
  const sender = { id: 42, mainFrame, isDestroyed: () => false,
    send: (...args) => sent.push(args) };
  registerChatCodeIpc({ projectPage, ipcMain: { handle: (key, fn) => handlers.set(key, fn) }, runner: {
    capabilities: () => ({ ok: true, languages: ['bash'] }),
    run: (owner, payload, emit) => { calls.push({ owner, payload }); emit({ requestId: payload.requestId, text: 'ok' }); return { ok: true }; },
    stop: (owner, requestId) => { calls.push({ owner, requestId }); return { ok: true }; },
  } });
  return { handlers, calls, sent, sender, event: { sender, senderFrame: mainFrame } };
}

test('code IPC accepts only the app project main frame, never previews or external pages', async () => {
  const f = fixture();
  for (const frame of [
    { url: f.sender.mainFrame.url }, // A subframe, even with the same URL.
    { url: 'https://example.com/project.html' },
    { url: pathToFileURL(path.resolve('src/renderer/index.html')).href },
    { url: pathToFileURL(path.resolve('output/project.html')).href },
    { url: 'data:text/html,test' },
    undefined,
  ]) {
    const event = { sender: f.sender, senderFrame: frame };
    if (frame !== undefined && frame.url !== f.sender.mainFrame.url) event.sender = { ...f.sender, mainFrame: frame };
    for (const channel of ['chat:code-run', 'chat:code-stop', 'chat:code-capabilities']) {
      assert.equal((await f.handlers.get(channel)(event, {})).ok, false);
    }
  }
  assert.equal(f.calls.length, 0);
});

test('code IPC keeps process ownership in main and streams only to its initiating window', async () => {
  const f = fixture();
  assert.deepEqual(await f.handlers.get('chat:code-capabilities')(f.event), { ok: true, languages: ['bash'] });
  const payload = { requestId: 'code-1', owner: 99, language: 'bash', code: 'printf ok' };
  assert.equal((await f.handlers.get('chat:code-run')(f.event, payload)).ok, true);
  assert.deepEqual(f.calls[0], { owner: 42, payload });
  assert.deepEqual(f.sent, [['chat:code-chunk', { requestId: 'code-1', text: 'ok' }]]);
  f.sender.isDestroyed = () => true;
  await f.handlers.get('chat:code-run')(f.event, payload);
  assert.equal(f.sent.length, 1);
  await f.handlers.get('chat:code-stop')(f.event, 'code-1');
  assert.deepEqual(f.calls[2], { owner: 42, requestId: 'code-1' });
});
