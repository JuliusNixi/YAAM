// Exercise hover, click and native drag initiation in an isolated history.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./code-editor-app.cjs');
const { FILE_NAME } = require('../src/shared/chat-folders');

const target = 'chat-hover-target', other = 'chat-hover-other';
const outer = 'folder-0000000000000001', inner = 'folder-0000000000000002';
const stamp = '2026-10-01T10:00:00.000Z';
const harness = launch({ language: 'it', theme: 'dark', beforeMain({ project }) {
  const dir = path.join(project, 'YAAM-data', 'chats');
  const chats = [[target, 'Rifare'], [other, 'Subagents Work']];
  for (let i = 0; i < 165; i++) chats.push(['chat-catalog-' + i, 'Synthetic chat ' + i]);
  for (const [id, title] of chats) {
    fs.mkdirSync(path.join(dir, id), { recursive: true });
    fs.writeFileSync(path.join(dir, id, id + '.json'), JSON.stringify({
      id, title, provider: 'openai', model: 'fixture', createdAt: stamp, updatedAt: stamp,
      pinned: id === other, messages: [{ role: 'user', content: 'Synthetic message' }],
    }));
  }
  const metadata = path.join(project, 'YAAM-data', '.chat-metadata');
  fs.mkdirSync(metadata, {recursive: true});
  fs.writeFileSync(path.join(metadata, FILE_NAME), JSON.stringify({ version: 1, folders: [
    { id: outer, name: 'Subagents', parentId: '', pinned: true, expanded: true, createdAt: stamp },
    { id: inner, name: 'Subagents Tests', parentId: outer, expanded: true, createdAt: stamp },
  ], placements: { [target]: inner, [other]: outer } }));
} });
const { page, until, wait } = harness;
const targetRow = '[data-chat-id="' + target + '"]';
const targetTitle = targetRow + ' .chat-history-title';
const otherTitle = '[data-chat-id="' + other + '"] .chat-history-title';
const folderRow = id => '.chat-history-folder-row[data-folder-id="' + id + '"]';
const cursorOf = selector => page(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).cursor`);

function centerOf(selector) {
  return page(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return { error: "missing node" };
    const r = node.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
    const hit = document.elementFromPoint(x, y);
    if (!node.contains(hit)) return { error: "unreachable", x, y, hit: hit?.className };
    return { x, y };
  })()`).then(point => {
    assert.ok(!point.error, selector + ": " + JSON.stringify(point));
    return point;
  });
}

async function run() {
  const win = await harness.start();
  win.webContents.focus();
  await page("document.getElementById('nav-chat').click()");
  await until(() => page(`Boolean(document.querySelector('${targetRow} .chat-history-title')?.getClientRects().length)`), 'nested history');
  await page(`window.hoverButton = document.querySelector('${targetTitle}').closest('button'); hoverButton.scrollIntoView({block: 'nearest'})`);
  const point = await centerOf(targetTitle);
  const input = type => win.webContents.sendInputEvent({ type, ...point, ...(type === 'mouseMove' ? {} : {button:'left', clickCount:1}) });
  const cursors = [];
  win.webContents.on('cursor-changed', (_event, cursor) => cursors.push(cursor));
  // Start over an editable field so entering the list must emit a native cursor change.
  const field = await centerOf('.chat-pane.is-active #chat-input');
  win.webContents.sendInputEvent({ type: 'mouseMove', ...field });
  await until(() => cursors.at(-1) === 'text', 'native text cursor in composer');
  input('mouseMove');
  await until(() => page("hoverButton.matches(':hover')"), 'pointer over title');
  assert.equal(await page('getComputedStyle(hoverButton).cursor'), 'default', 'arrow over draggable chat');
  await until(() => cursors.at(-1) === 'pointer', 'native arrow over title');
  cursors.length = 0;
  async function update(step) {
    const title = 'Synthetic update ' + step;
    const saved = await page(`YAAM.renameChat(${JSON.stringify(other)}, ${JSON.stringify(title)})`);
    assert.equal(saved.ok, true);
    win.webContents.send('chat:managed', { type: 'apply', change: { id: other, action: 'appearance', title } });
    await until(() => page(`document.querySelector('${otherTitle}').textContent === ${JSON.stringify(title)}`), 'catalog change');
  }
  let retained = 0;
  for (let step = 0; step < 6; step++) {
    await update(step);
    if (await page(`hoverButton === document.elementFromPoint(${point.x}, ${point.y})?.closest('button') && hoverButton.matches(':hover')`)) retained++;
    await wait(100);
  }
  input('mouseDown');
  await until(() => page("hoverButton.matches(':active')"), 'chat pressed');
  await update(6);
  assert.equal(await page('getComputedStyle(hoverButton).cursor'), 'default', 'holding still keeps the arrow');
  input('mouseUp');
  await until(() => page(`YAAMChat.active()?.id === ${JSON.stringify(target)}`), 'chat opened by uninterrupted click');
  const restingChanges = cursors.slice();
  console.log('Stable hover samples:', retained, 'of 6. Resting cursor changes:', restingChanges);
  assert.equal(retained, 6, 'the same button remains under the stationary pointer');
  assert.ok(restingChanges.every(cursor => cursor === 'pointer'), 'hover, refresh and click keep the native arrow');
  const otherPoint = await centerOf(otherTitle);
  win.webContents.sendInputEvent({ type: 'mouseMove', ...otherPoint });
  await until(() => page(`document.querySelector('${otherTitle}').matches(':hover')`), 'pointer over another chat');
  const backgrounds = await page(`[...document.querySelectorAll('.chat-history-item')].map(row => ({
    id: row.dataset.chatId, color: getComputedStyle(row).backgroundColor
  }))`);
  assert.equal(backgrounds.length, 167);
  assert.deepEqual(backgrounds.filter(row => row.color !== 'rgba(0, 0, 0, 0)').map(row => row.id), [target],
    'hovering another chat leaves only the open row highlighted');
  const padding = await page(`(() => {
    const row = document.querySelector('${otherTitle}').closest('.chat-history-item');
    const r = row.getBoundingClientRect();
    const x = Math.ceil(r.left) + 1, y = Math.round(r.top + r.height / 2);
    return { x, y, hitsRow: document.elementFromPoint(x, y) === row };
  })()`);
  assert.equal(padding.hitsRow, true);
  for (const type of ['mouseDown', 'mouseUp']) {
    win.webContents.sendInputEvent({ type, x: padding.x, y: padding.y, button: 'left', clickCount: 1 });
  }
  await until(() => page(`YAAMChat.active()?.id === ${JSON.stringify(other)}`), 'chat opened from row padding');
  for (const part of ['folder-toggle', 'avatar', 'folder-name', 'folder-total', 'pin']) {
    const selector = folderRow(outer) + ' .chat-history-' + part;
    win.webContents.sendInputEvent({ type: 'mouseMove', ...await centerOf(selector) });
    await until(() => page(`document.querySelector('${selector}').matches(':hover')`), 'hover over ' + part);
    assert.equal(await cursorOf(selector), 'default', 'arrow over folder ' + part);
  }
  assert.ok(cursors.every(cursor => cursor === 'pointer'), 'crossing adjacent rows and controls keeps the arrow');

  // Intercept the drag in Chromium so the hidden window can deliver a real
  // mouse gesture and drop payload without taking over the desktop pointer.
  const devtools = win.webContents.debugger;
  devtools.attach();
  try {
    await devtools.sendCommand('Input.setInterceptDrags', { enabled: true });
    let dragData;
    devtools.on('message', (_event, method, params) => {
      if (method === 'Input.dragIntercepted') dragData = params.data;
    });
    async function moveItem(source, destination, type) {
      const start = await centerOf(source), end = await centerOf(destination);
      const mouse = (type, options) => devtools.sendCommand('Input.dispatchMouseEvent', { type, ...options });
      dragData = null;
      await mouse('mouseMoved', start);
      await mouse('mousePressed', { ...start, button: 'left', buttons: 1, clickCount: 1 });
      await mouse('mouseMoved', { ...start, x: start.x + 1, button: 'left', buttons: 1 });
      assert.equal(await cursorOf(source), 'default', 'press with minimal movement keeps the arrow');
      await mouse('mouseMoved', { ...start, x: start.x + 18, button: 'left', buttons: 1 });
      await until(() => dragData, 'native drag threshold');
      assert.ok(dragData.items.some(item => item.mimeType === type));
      for (const selector of [source, destination]) assert.equal(await cursorOf(selector), 'grabbing', selector);
      for (const phase of ['dragEnter', 'dragOver', 'drop']) {
        await devtools.sendCommand('Input.dispatchDragEvent', { type: phase, ...end, data: dragData });
      }
      await mouse('mouseReleased', { ...end, button: 'left', clickCount: 1 });
      assert.equal(await cursorOf(destination), 'default', 'arrow after drop');
    }
    const folder = id => folderRow(id) + ' .chat-history-folder-open';
    await moveItem(targetTitle, folder(outer), 'application/x-yaam-chat');
    await until(() => page(`document.querySelector('${targetRow}').dataset.parentFolder === '${outer}'`), 'chat moved to outer folder');
    const rootChat = '[data-chat-id="chat-catalog-0"] .chat-history-title';
    await moveItem(folder(inner), rootChat, 'application/x-yaam-chat-folder');
    await until(() => page(`document.querySelector('.chat-history-folder-row[data-folder-id="${inner}"]').dataset.parentFolder === ''`), 'folder moved to root');
    assert.equal(await page('YAAMChat.active().id'), other, 'dragging does not open the dragged chat');
  } finally { devtools.detach(); }
}
run().then(() => { harness.cleanup(); harness.app.exit(0); }).catch(error => {
  console.error(error); harness.cleanup(); harness.app.exit(1);
});
