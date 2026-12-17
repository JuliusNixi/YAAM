/* Offline history actions in the real Chat renderer, with synthetic IPC only.
 * Run: YAAM_CHAT_UI_TMPDIR=/your/scratch node_modules/.bin/electron tests/chat-history-actions.electron.cjs
 * No application preload, user conversations, provider process, or network is used.
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');

const scratchRoot = process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir();
fs.mkdirSync(scratchRoot, { recursive: true });
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'YAAM-chat-history-actions-'));
app.setPath('userData', path.join(scratch, 'data'));
app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
const renderer = path.resolve(__dirname, '../src/renderer');
const shared = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const start = shared.indexOf('function mocks() {');
const end = shared.indexOf('\nfunction page(script)', start);
assert.ok(start >= 0 && end > start, 'the shared offline bootstrap is available');
let win, total = 0, projectKey;
const failures = [], networkRequests = [];
const page = script => win.webContents.executeJavaScript(script, true);

function setup(theme, saved, savedFolders, projectKey) {
  YAAM.getSettingsSync = () => ({ theme, connectors: { openai: 'connected' } });
  YAAM.getI18nSync = () => ({ translations: {}, language: 'en', languages: [] });
  const clone = value => JSON.parse(JSON.stringify(value));
  const stamp = minute => '2020-01-01T10:' + String(minute).padStart(2, '0') + ':00.000Z';
  fixture.make = (id, minute, pinned = false) => fixture.data.chats[id] = {
    id, title: 'Synthetic ' + id, provider: 'openai', model: 'gpt-5.4', effort: 'high', permissionMode: 'ask',
    createdAt: stamp(0), updatedAt: stamp(minute), lastReplyAt: stamp(minute), lastMessageAt: stamp(minute), pinned,
    messages: [{ role: 'user', content: 'Synthetic history for ' + id }], kb: [],
  };
  // Deliberately not sorted: the renderer must respect message activity and pins.
  fixture.make('unpinned-old', 10);
  fixture.make('pinned-old', 5, true);
  fixture.make('unpinned-new', 30);
  fixture.make('pinned-new', 20, true);
  if (saved) fixture.data.chats = clone(saved);
  if (savedFolders) fixture.folderState = clone(savedFolders);
  fixture.listCount = 0;
  YAAM.listChats = async () => {
    fixture.listCount++;
    return { ok: true, projectKey, chats: Object.values(fixture.data.chats).map(chat => clone(chat)) };
  };
  const save = YAAM.saveChat;
  fixture.messageClock = Date.now();
  YAAM.saveChat = async chat => {
    const previous = clone(fixture.data.chats[chat.id] || {});
    const messageChanged = JSON.stringify(previous.messages || []) !== JSON.stringify(chat.messages || []);
    const result = await save(chat);
    if (!result.ok || result.deleted) return result;
    const stored = fixture.data.chats[chat.id];
    stored.pinned = previous.pinned === true;
    if (typeof previous.unread === 'boolean') stored.unread = previous.unread;
    stored.avatarEmoji = previous.avatarEmoji || '';
    if (messageChanged) fixture.messageClock = Math.max(Date.now(), fixture.messageClock + 1);
    stored.lastMessageAt = messageChanged ? new Date(fixture.messageClock).toISOString() : previous.lastMessageAt;
    stored.updatedAt = stored.lastMessageAt;
    return { ...result, pinned: stored.pinned, lastMessageAt: stored.lastMessageAt };
  };
  fixture.pinCalls = [];
  fixture.avatarCalls = [];
  YAAM.setChatUnread = async (id, unread) => {
    const chat = fixture.data.chats[id];
    if (!chat) return { ok: false };
    chat.unread = unread;
    return { ok: true, id, unread };
  };
  YAAM.setChatAvatar = async (id, avatarEmoji) => {
    fixture.avatarCalls.push({ id, avatarEmoji });
    if (fixture.failAvatar) return { ok: false, errorKey: 'Could not save the chat avatar.' };
    const chat = fixture.data.chats[id];
    if (!chat) return { ok: false };
    chat.avatarEmoji = avatarEmoji;
    return { ok: true, id, avatarEmoji };
  };
  fixture.folderSerial = 0;
  fixture.folderRow = id => document.querySelector('.chat-history-folder-row[data-folder-id="' + id + '"]');
  fixture.folderCount = id => {
    const row = fixture.folderRow(id);
    if (!row) return null;
    return row.querySelector('.chat-history-running-count').textContent + '/' + row.querySelector('.chat-history-folder-total').textContent;
  };
  const transform = async (action, params) => applyFolder(
    await window.YAAMRenderingFixture.transformFolder({state: ensureFolderState(), action, ...params}));
  const ensureFolderState = () => {
    if (!fixture.folderState) fixture.folderState = window.YAAMChatFolders.blank();
    return fixture.folderState;
  };
  const applyFolder = result => {
    if (result?.state) fixture.folderState = result.state;
    if (!result?.ok) return { ok: false, errorKey: result?.errorKey || 'Could not save the folder.' };
    const response = { ...result };
    delete response.state;
    delete response.changed;
    return response;
  };
  YAAM.listChatFolders = async () => {
    const state = ensureFolderState();
    return { ok: true, folders: state.folders.map(folder => ({ ...folder })), placements: { ...state.placements } };
  };
  YAAM.createChatFolder = async (name, parentId) => transform('create', {
    name, parentId, id: 'folder-' + String(++fixture.folderSerial).padStart(16, '0'), now: '2020-01-02T00:00:00.000Z',
  });
  YAAM.renameChatFolder = async (id, name) => transform('rename', {id, name});
  YAAM.deleteChatFolder = async id => transform('remove', {id});
  YAAM.setChatFolderAvatar = async (id, avatarEmoji) => transform('setAvatar', {id, value: avatarEmoji});
  fixture.folderPinCalls = [];
  fixture.pendingFolderPins = [];
  YAAM.setChatFolderPinned = async (id, pinned) => {
    fixture.folderPinCalls.push({ id, pinned });
    if (fixture.holdFolderPins) await new Promise(resolve => fixture.pendingFolderPins.push(resolve));
    if (fixture.failFolderPin) return { ok: false, errorKey: 'Could not save the folder.' };
    return transform('setPinned', {id, value: pinned});
  };
  YAAM.setChatFolderExpanded = async (id, expanded) => transform('setExpanded', {id, value: expanded});
  YAAM.moveChatFolderItem = async (kind, id, parentId) => transform('move', {kind, id, parentId});
  fixture.pendingPins = [];
  YAAM.setChatPinned = async (id, pinned) => {
    fixture.pinCalls.push({ id, pinned });
    if (fixture.holdPins) await new Promise(resolve => fixture.pendingPins.push(resolve));
    if (fixture.failPin) return { ok: false, errorKey: 'Could not pin the chat.' };
    const chat = fixture.data.chats[id];
    if (!chat) return { ok: false, errorKey: 'Could not load chats.' };
    chat.pinned = pinned;
    return { ok: true, id, pinned };
  };
  // A long chat takes a while to load: its loads wait until releaseLoads().
  fixture.slowLoads = new Map();
  const load = YAAM.loadChat;
  YAAM.loadChat = async (id, options) => {
    if (fixture.slowLoads.has(id)) await fixture.slowLoads.get(id).promise;
    return load(id, options);
  };
  fixture.slowLoad = async id => {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    fixture.slowLoads.set(id, { promise, release });
    // A changed history row discards the chat already preloaded.
    fixture.data.chats[id].updatedAt = new Date().toISOString();
    await fixture.refresh();
  };
  fixture.releaseLoads = () => {
    for (const item of fixture.slowLoads.values()) item.release();
    fixture.slowLoads.clear();
  };
  fixture.newChat = async () => {
    document.getElementById('chat-new').click();
    await fixture.settle();
    return YAAMChat.active().id;
  };
  fixture.pressEnter = () => document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  fixture.confirmAnswer = true;
  fixture.pendingConfirms = [];
  YAAM.confirm = async (...args) => {
    fixture.data.confirms.push(args);
    if (fixture.holdConfirm) await new Promise(resolve => fixture.pendingConfirms.push(resolve));
    return fixture.confirmAnswer;
  };
  fixture.deleteCalls = [];
  fixture.failedDeletes = new Set();
  fixture.pendingDeletes = [];
  const remove = YAAM.deleteChat;
  YAAM.deleteChat = async id => {
    fixture.deleteCalls.push(id);
    if (fixture.holdDeletes) await new Promise(resolve => fixture.pendingDeletes.push({ id, resolve }));
    if (fixture.failedDeletes.has(id)) return { ok: false, errorKey: 'Could not delete the chat.', detail: 'Synthetic deletion failure' };
    return remove(id);
  };
  fixture.row = id => document.querySelector('#chat-history-list [data-chat-id="' + id + '"]');
  fixture.order = () => [...document.querySelectorAll('#chat-history-list .chat-history-item')].map(row => row.dataset.chatId);
  fixture.selected = () => [...document.querySelectorAll('#chat-history-list .chat-history-item.is-selected')].map(row => row.dataset.chatId);
  fixture.refresh = async () => {
    const before = fixture.listCount;
    YAAMChat.show();
    await fixture.until(() => fixture.listCount > before);
    await fixture.settle();
  };
  fixture.open = async id => {
    fixture.row(id).querySelector('.chat-history-open').click();
    await fixture.until(() => YAAMChat.active()?.id === id && !document.getElementById('chat-model').disabled);
    return YAAMChat.active().root;
  };
  fixture.select = async ids => {
    const toggle = document.getElementById('chat-history-select');
    if (toggle.getAttribute('aria-pressed') !== 'true') toggle.click();
    for (const id of ids) fixture.row(id).querySelector('.chat-history-check').click();
    await fixture.settle();
  };
  fixture.bulk = () => document.getElementById('chat-history-delete-selected');
  fixture.broadcastState = () => {
    const count = document.getElementById('chat-broadcast-count');
    return { count: Number(count.textContent), hidden: count.hidden,
      active: YAAMChat.active().root.querySelector('.chat-composer-bar').classList.contains('is-broadcast') };
  };
  fixture.split = async (id, target) => {
    const source = fixture.row(id).querySelector('.chat-history-open');
    const dataTransfer = new DataTransfer(), rect = target.getBoundingClientRect();
    const clientX = rect.right - 20, clientY = rect.top + rect.height / 2;
    source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer, clientX, clientY }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer, clientX, clientY }));
    source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
    await fixture.until(() => YAAMChat.active()?.id === id && !document.getElementById('chat-model').disabled);
    return YAAMChat.active().root;
  };
  fixture.longHistory = async () => {
    for (let i = 0; i < 70; i++) fixture.make('long-' + i, 0, true);
    await YAAM.createChatFolder('Misc', '');
    await fixture.refresh();
    const list = document.getElementById('chat-history-list');
    list.scrollTop = 0;
    fixture.dragList = list;
    fixture.dragRect = list.getBoundingClientRect();
    fixture.dragSource = fixture.row('pinned-new').querySelector('.chat-history-open');
    fixture.dragTransfer = new DataTransfer();
    fixture.dragEvent = (type, target, x, y, relatedTarget = null) => target.dispatchEvent(new DragEvent(type, {
      bubbles: true, cancelable: true, dataTransfer: fixture.dragTransfer, clientX: x, clientY: y, relatedTarget,
    }));
    fixture.dragAt = (x, y) => fixture.dragEvent('dragover', document.elementFromPoint(x, y) || document.body, x, y);
    fixture.edge = direction => {
      const rect = fixture.dragRect;
      fixture.dragAt(rect.left + rect.width / 2, direction < 0 ? rect.top + 10 : rect.bottom - 10);
    };
    fixture.sampleScroll = async ms => {
      const samples = [], start = performance.now();
      do {
        await new Promise(requestAnimationFrame);
        samples.push({ time: performance.now() - start, top: list.scrollTop });
      } while (performance.now() - start < ms);
      return samples;
    };
    fixture.dragEvent('dragstart', fixture.dragSource, fixture.dragRect.left + 50, fixture.dragRect.top + 30);
  };
}

async function loadFixture(theme, saved, savedFolders, scope = projectKey) {
  let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8')
    .replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, '');
  const args = JSON.stringify([theme, saved || null, savedFolders || null, scope]).replaceAll('<', '\\u003c');
  html = html.replace('<head>', `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${shared.slice(start, end)};mocks();(${setup})(...${args});</script>`);
  const file = path.join(scratch, 'fixture.html');
  fs.writeFileSync(file, html);
  await win.loadFile(file);
  await page(`(async () => {
    document.documentElement.dataset.theme = ${JSON.stringify(theme)};
    document.documentElement.style.setProperty('--chat-history-width', '280px');
    document.getElementById('workflow-view').classList.add('hidden');
    for (const id of ['chat-view', 'chat-history', 'chat-history-divider']) document.getElementById(id).classList.remove('hidden');
    document.getElementById('nav-workflow').classList.remove('menu-active');
    document.getElementById('nav-chat').classList.add('menu-active');
    await fixture.refresh();
    await fixture.until(() => fixture.order().length === Object.keys(fixture.data.chats).length);
  })()`);
}

async function test(theme, name, run) {
  if (process.env.YAAM_HISTORY_TEST_FILTER && !new RegExp(process.env.YAAM_HISTORY_TEST_FILTER).test(name)) return;
  total++;
  projectKey = String(total);
  try {
    await loadFixture(theme);
    await run();
    assert.deepEqual(await page('fixture.data.errors'), [], 'no renderer errors');
    process.stdout.write(`PASS ${theme}: ${name}\n`);
  } catch (error) {
    failures.push({ theme, name, error: error.message });
    process.stdout.write(`FAIL ${theme}: ${name}: ${error.stack}\n`);
  }
}

async function main() {
  await app.whenReady();
  const preload = path.join(scratch, 'rendering-preload.cjs');
  fs.writeFileSync(preload, `const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('YAAMRenderingFixture', {transformFolder: params => ipcRenderer.invoke('fixture:folder-transform', params), renderContentSync: payload => ipcRenderer.sendSync('fixture:render-content', payload)});`);
  ipcMain.handle('fixture:folder-transform', (_event, params) => require('../src/main/engine-service').call('folders.transform', params));
  ipcMain.on('fixture:render-content', async (event, payload) => { event.returnValue = await renderContent(payload); });
  win = new BrowserWindow({ width: 1300, height: 900, useContentSize: true, show: false,
    webPreferences: { preload, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: 'history-actions-' + Date.now() } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
    networkRequests.push(details.url);
    callback({ cancel: true });
  });
  for (const theme of ['light', 'dark']) {
    await test(theme, 'a pending folder save respects the first click and keystroke in the composer', async () => {
      const point = await page(`(async () => {
        await fixture.open('pinned-old');
        const id = (await YAAM.createChatFolder('Folder')).folder.id;
        await fixture.refresh();
        const gate = Promise.withResolvers();
        YAAM.setChatFolderExpanded = () => gate.promise;
        fixture.finishFolderSave = () => gate.resolve({ ok: true });
        fixture.input('original draft');
        const toggle = fixture.folderRow(id).querySelector('.chat-history-folder-toggle');
        toggle.focus(); toggle.click();
        const input = document.getElementById('chat-input');
        const rect = input.getBoundingClientRect();
        return { x: Math.ceil(rect.left + parseFloat(getComputedStyle(input).paddingLeft) + 10),
          y: Math.ceil(rect.top + parseFloat(getComputedStyle(input).paddingTop) + 8) };
      })()`);
      for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
      const caret = await page(`(async () => {
        const input = document.getElementById('chat-input');
        await fixture.until(() => document.activeElement === input);
        const caret = input.selectionStart;
        fixture.finishFolderSave();
        await fixture.settle();
        return caret;
      })()`);
      assert.ok(caret > 0 && caret < 'original'.length, 'the first click places the caret inside the draft');
      assert.equal(await page("document.activeElement.id"), 'chat-input', 'saving the folder must leave the caret in the composer');
      await win.webContents.insertText('X');
      assert.equal(await page("document.getElementById('chat-input').value"), 'original draft'.slice(0, caret) + 'X' + 'original draft'.slice(caret));
    });

    await test(theme, 'the first message drag survives streaming and completion', async () => {
      const points = await page(`(async () => {
        await fixture.open('pinned-old');
        fixture.enter('Test the selection');
        await fixture.until(() => fixture.data.requests.length === 1);
        fixture.emit(0, 'alpha bravo charlie');
        const text = () => document.querySelector('#chat-thread .chat-bubble-assistant p')?.firstChild;
        await fixture.until(() => text()?.textContent === 'alpha bravo charlie');
        function point(offset) {
          const range = document.createRange();
          range.setStart(text(), offset); range.collapse(true);
          const r = range.getBoundingClientRect();
          return { x: Math.round(r.x), y: Math.round(r.y + r.height / 2) };
        }
        return [point(2), point(7), point(14)];
      })()`);
      const mouse = (type, point) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',
        { type, ...point, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
      win.webContents.debugger.attach();
      try {
        const backwards = theme === 'dark';
        const start = backwards ? points[2] : points[0];
        const end = backwards ? points[0] : points[2];
        await mouse('mousePressed', start);
        await page(`(async () => {
          fixture.emit(0, ' more');
          await fixture.until(() => YAAMChat.active().chat.messages.at(-1).content.includes('more'));
        })()`);
        await mouse('mouseMoved', points[1]);
        assert.equal(await page('getSelection().toString()'), backwards ? 'ravo ch' : 'pha b');
        await page(`(async () => {
          fixture.emit(0, ' delta');
          await fixture.until(() => YAAMChat.active().chat.messages.at(-1).content.includes('delta'));
        })()`);
        await mouse('mouseMoved', end);
        await mouse('mouseReleased', end);
        await page("fixture.until(() => document.querySelector('#chat-thread .chat-bubble-assistant').textContent.includes('delta'))");
        assert.equal(await page('getSelection().toString()'), 'pha bravo ch');
        await page(`(async () => {
          fixture.finish(0, 'alpha bravo charlie delta finished');
          await fixture.until(() => document.querySelector('#chat-thread .chat-bubble-assistant').textContent.includes('finished'));
        })()`);
        assert.equal(await page('getSelection().toString()'), 'pha bravo ch');
        assert.equal(await page('getSelection().anchorOffset > getSelection().focusOffset'), backwards);
      } finally { win.webContents.debugger.detach(); }
    });

    await test(theme, 'overlay scrollbar clears chat and folder trash icons without narrowing the rows', async () => {
      const samples = await page(`(async () => {
        const folder = (await YAAM.createChatFolder('Folder', '')).folder;
        for (let i = 0; i < 16; i++) fixture.make('overflow-' + i, 0);
        await fixture.refresh();
        const list = document.getElementById('chat-history-list');
        return [200, 280].map(width => {
          document.documentElement.style.setProperty('--chat-history-width', width + 'px');
          const end = list.getBoundingClientRect().left + list.clientWidth;
          const rows = [fixture.row('pinned-new'), fixture.folderRow(folder.id)];
          return {
            scrolls: list.scrollHeight > list.clientHeight && list.scrollWidth === list.clientWidth,
            gaps: rows.map(row => end - row.querySelector('.chat-history-delete-icon').getBoundingClientRect().right),
            rowWidth: rows[0].getBoundingClientRect().width,
            available: document.querySelector('.chat-history-head').getBoundingClientRect().width - (list.offsetWidth - list.clientWidth),
          };
        });
      })()`);
      for (const sample of samples) {
        assert.ok(sample.scrolls);
        // The expanded macOS thumb reaches 13 logical pixels inward even at 75% UI scale.
        assert.ok(sample.gaps.every(gap => gap * 0.75 > 13), JSON.stringify(sample));
        assert.ok(Math.abs(sample.rowWidth - sample.available) < 1);
      }
    });

    await test(theme, 'history drag autoscroll continues with a stationary pointer and reaches a distant folder', async () => {
      const samples = await page(`(async () => {
        await fixture.longHistory();
        fixture.edge(1);
        // One dragover only: native drag events are sparse even while the mouse is held still.
        return fixture.sampleScroll(700);
      })()`);
      assert.ok(samples.at(-1).top - samples[0].top > 300, 'holding the bottom edge keeps scrolling');
      const moving = samples.slice(1).filter((sample, i) => sample.top > samples[i].top).length;
      assert.ok(moving > samples.length * 0.75, 'scroll advances on animation frames, not dragover events');
      assert.ok(samples.every((sample, i) => !i || sample.top >= samples[i - 1].top), 'no backward jumps');
      assert.ok(samples.every((sample, i) => !i || sample.top - samples[i - 1].top < 50), 'no large frame jumps');
      const result = await page(`(async () => {
        const list = fixture.dragList;
        const start = performance.now();
        while (list.scrollTop < list.scrollHeight - list.clientHeight - 1) {
          if (performance.now() - start > 12000) throw new Error('Drag never reached the bottom');
          await new Promise(requestAnimationFrame);
        }
        const atBottom = list.scrollTop;
        const bottomSamples = await fixture.sampleScroll(150);
        const stableBottom = bottomSamples.every(sample => Math.abs(sample.top - atBottom) <= 1);
        const row = list.querySelector('.chat-history-folder-row');
        const rect = row.getBoundingClientRect();
        const x = rect.left + 60, y = rect.top + rect.height / 2;
        fixture.dragAt(x, y);
        fixture.dragEvent('drop', row, x, y);
        await fixture.until(() => fixture.row('pinned-new')?.dataset.parentFolder === row.dataset.folderId);
        const afterDrop = list.scrollTop;
        await fixture.sampleScroll(150);
        return { stableBottom, moved: fixture.row('pinned-new').dataset.parentFolder === row.dataset.folderId,
          stopped: list.scrollTop === afterDrop, dragging: document.getElementById('chat-view').classList.contains('is-dragging-chat') };
      })()`);
      assert.deepEqual(result, { stableBottom: true, moved: true, stopped: true, dragging: false });
    });
    await test(theme, 'history drag autoscroll reverses, varies speed and stops outside the edge or after cancellation', async () => {
      const result = await page(`(async () => {
        await fixture.longHistory();
        const list = fixture.dragList, rect = fixture.dragRect, x = rect.left + rect.width / 2;
        const center = () => fixture.dragAt(x, rect.top + rect.height / 2);
        list.scrollTop = 1500;
        fixture.dragAt(x, rect.bottom - 65);
        const slowStart = list.scrollTop;
        await fixture.sampleScroll(350);
        const slow = list.scrollTop - slowStart;
        fixture.edge(1);
        const fastStart = list.scrollTop;
        await fixture.sampleScroll(350);
        const fast = list.scrollTop - fastStart;
        center();
        const middle = list.scrollTop;
        await fixture.sampleScroll(180);
        const centerStopped = list.scrollTop === middle;
        fixture.edge(-1);
        const upStart = list.scrollTop;
        await fixture.sampleScroll(350);
        const up = upStart - list.scrollTop;
        // Child-to-child dragleave must not interrupt a stationary pointer.
        fixture.dragEvent('dragleave', fixture.row('long-0'), x, rect.top + 10, fixture.row('long-1'));
        const leaveStart = list.scrollTop;
        await fixture.sampleScroll(200);
        const childLeaveContinues = list.scrollTop < leaveStart;
        fixture.dragAt(rect.right + 30, rect.top + 10);
        const outside = list.scrollTop;
        await fixture.sampleScroll(180);
        const outsideStopped = list.scrollTop === outside;
        fixture.edge(-1);
        await fixture.sampleScroll(150);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const cancelled = list.scrollTop;
        fixture.edge(1);
        await fixture.sampleScroll(180);
        return { slow, fast, up, centerStopped, childLeaveContinues, outsideStopped, reentered: cancelled < outside,
          cancelled: list.scrollTop === cancelled, dragging: document.getElementById('chat-view').classList.contains('is-dragging-chat') };
      })()`);
      assert.ok(result.slow > 10 && result.fast > result.slow * 2, JSON.stringify(result));
      assert.ok(result.up > 150, JSON.stringify(result));
      for (const key of ['centerStopped', 'childLeaveContinues', 'outsideStopped', 'reentered', 'cancelled']) assert.equal(result[key], true, key);
      assert.equal(result.dragging, false);
    });
    await test(theme, 'history drag autoscroll reaches the top and handles folders, live changes and drag termination', async () => {
      const result = await page(`(async () => {
        await fixture.longHistory();
        fixture.dragEvent('dragend', fixture.dragSource, 0, 0);
        await YAAM.createChatFolder('Alpha', '');
        const alpha = fixture.folderState.folders.find(folder => folder.name === 'Alpha');
        for (let i = 0; i < 70; i++) fixture.folderState.placements['long-' + i] = alpha.id;
        await fixture.refresh();
        await fixture.open('unpinned-old');
        const list = fixture.dragList, rect = fixture.dragRect, x = rect.left + rect.width / 2;
        list.scrollTop = 0;
        const folderSource = list.querySelector('[data-folder-id="' + alpha.id + '"] .chat-history-folder-open');
        fixture.dragEvent('dragstart', folderSource, x, rect.top + 50);
        fixture.edge(1);
        const before = list.scrollTop;
        await fixture.sampleScroll(300);
        const folderScrolls = list.scrollTop > before + 100;
        const invalidTarget = !list.querySelector('.is-drop-target');
        // A live activity change reorders the catalog during a folder drag.
        YAAMChat.active().chat.lastReplyAt = new Date().toISOString();
        YAAMChat.active().rename('Updated during drag');
        fixture.data.chats['unpinned-old'].title = 'Updated during drag';
        await fixture.refresh();
        const sourceRetained = folderSource.isConnected;
        fixture.dragEvent('dragend', folderSource, x, rect.bottom - 10);
        await fixture.settle();
        const ended = list.scrollTop;
        await fixture.sampleScroll(150);
        const endStopped = list.scrollTop === ended;
        const catalogApplied = fixture.row('unpinned-old').textContent.includes('Updated during drag');
        // Now travel all the way up from the bottom and move a chat out of its folder.
        list.scrollTop = list.scrollHeight;
        const chatSource = fixture.row('long-9').querySelector('.chat-history-open');
        fixture.dragEvent('dragstart', chatSource, x, rect.bottom - 50);
        fixture.edge(-1);
        const start = performance.now();
        while (list.scrollTop > 0) {
          if (performance.now() - start > 12000) throw new Error('Drag never reached the top');
          await new Promise(requestAnimationFrame);
        }
        await fixture.sampleScroll(150);
        const stableTop = list.scrollTop === 0;
        const rootRow = fixture.row('pinned-new');
        const rootRect = rootRow.getBoundingClientRect();
        fixture.dragEvent('drop', rootRow, x, rootRect.top + 10);
        await fixture.until(() => fixture.row('long-9')?.dataset.parentFolder === '');
        const movedToRoot = fixture.row('long-9').dataset.parentFolder === '';
        list.scrollTop = 500;
        fixture.dragEvent('dragstart', fixture.row('pinned-new').querySelector('.chat-history-open'), x, rect.top + 30);
        fixture.edge(1);
        await fixture.sampleScroll(100);
        fixture.dragEvent('dragleave', document.documentElement, x, innerHeight + 1);
        const leftWindow = list.scrollTop;
        await fixture.sampleScroll(150);
        const windowLeaveStopped = list.scrollTop === leftWindow;
        fixture.edge(1);
        await fixture.sampleScroll(100);
        window.dispatchEvent(new Event('blur'));
        await fixture.settle();
        const blurred = list.scrollTop;
        // An unrelated/external drag must never restart history scrolling.
        fixture.edge(1);
        await fixture.sampleScroll(150);
        return { folderScrolls, invalidTarget, sourceRetained, endStopped, catalogApplied, stableTop, movedToRoot,
          windowLeaveStopped, blurStopped: list.scrollTop === blurred };
      })()`);
      for (const [key, value] of Object.entries(result)) assert.equal(value, true, key + ': ' + JSON.stringify(result));
    });
    await test(theme, 'chat avatar is initially empty, supports duplicates and survives reopening', async () => {
      const result = await page(`(async () => {
        const active = YAAMChat.active().id;
        const empty = fixture.row('unpinned-old').querySelector('.chat-history-avatar').textContent;
        for (const id of ['unpinned-old', 'pinned-new']) {
          fixture.row(id).querySelector('.chat-history-avatar').click();
          document.querySelector('.chat-avatar-choice[data-emoji="🧠"]').click();
          await fixture.until(() => !document.querySelector('.chat-avatar-dialog').open);
        }
        return { empty, sameActive: active === YAAMChat.active().id, calls: fixture.avatarCalls,
          emojis: ['unpinned-old', 'pinned-new'].map(id => fixture.row(id).querySelector('.chat-history-avatar').textContent),
          saved: JSON.parse(JSON.stringify(fixture.data.chats)) };
      })()`);
      assert.equal(result.empty, ''); assert.equal(result.sameActive, true);
      assert.deepEqual(result.emojis, ['🧠', '🧠']); assert.equal(result.calls.length, 2);
      await loadFixture(theme, result.saved);
      assert.deepEqual(await page(`['unpinned-old', 'pinned-new'].map(id => fixture.row(id).querySelector('.chat-history-avatar').textContent)`), ['🧠', '🧠']);
      const payload = await page(`(async () => {
        await fixture.open('unpinned-old'); fixture.enter('Continue synthetic conversation');
        await fixture.until(() => fixture.data.calls.length === 1);
        return JSON.stringify(fixture.data.calls[0]);
      })()`);
      assert.equal(payload.includes('avatarEmoji'), false); assert.equal(payload.includes('🧠'), false);
    });

    await test(theme, 'avatar picker validates custom emoji, reports save errors and allows removal', async () => {
      const result = await page(`(async () => {
        const choose = async value => {
          const input = document.querySelector('.chat-avatar-input'); input.value = value;
          document.querySelector('.chat-avatar-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          await fixture.settle();
        };
        fixture.row('unpinned-old').querySelector('.chat-history-avatar').click();
        await choose('not emoji');
        const invalid = { calls: fixture.avatarCalls.length, error: document.querySelector('.chat-avatar-error').textContent };
        fixture.failAvatar = true;
        await choose('👩🏽‍💻');
        const failed = { open: document.querySelector('.chat-avatar-dialog').open, error: document.querySelector('.chat-avatar-error').textContent };
        fixture.failAvatar = false; await choose('👩🏽‍💻');
        await fixture.until(() => !document.querySelector('.chat-avatar-dialog').open);
        const stored = fixture.data.chats['unpinned-old'].avatarEmoji;
        const button = fixture.row('unpinned-old').querySelector('.chat-history-avatar');
        const rect = button.getBoundingClientRect();
        const circle = { width: rect.width, height: rect.height, radius: getComputedStyle(button).borderRadius };
        button.click(); document.querySelector('.chat-avatar-remove').click();
        await fixture.until(() => !document.querySelector('.chat-avatar-dialog').open);
        return { invalid, failed, stored, circle, removed: fixture.data.chats['unpinned-old'].avatarEmoji,
          focused: document.activeElement.classList.contains('chat-history-avatar') };
      })()`);
      assert.deepEqual(result.invalid, { calls: 0, error: 'Choose one emoji.' });
      assert.deepEqual(result.failed, { open: true, error: 'Could not save the chat avatar.' });
      assert.equal(result.stored, '👩🏽‍💻'); assert.equal(result.removed, ''); assert.equal(result.focused, true);
      assert.equal(result.circle.width, result.circle.height); assert.equal(result.circle.radius, '50%');
    });

    await test(theme, 'history sorts pinned partitions by message activity and supports old summaries', async () => {
      assert.deepEqual(await page('fixture.order()'), ['pinned-new', 'pinned-old', 'unpinned-new', 'unpinned-old']);
      const result = await page(`(async () => {
        const updated = fixture.make('legacy-updated', 25), created = fixture.make('legacy-created', 15);
        delete updated.lastReplyAt; delete updated.lastMessageAt;
        delete created.lastReplyAt; delete created.lastMessageAt; delete created.updatedAt; created.createdAt = '2020-01-01T10:15:00.000Z';
        fixture.data.chats['unpinned-old'].updatedAt = '2099-01-01T00:00:00.000Z';
        await fixture.refresh();
        return fixture.order();
      })()`);
      assert.deepEqual(result, ['pinned-new', 'pinned-old', 'unpinned-new', 'legacy-updated', 'legacy-created', 'unpinned-old']);
    });

    await test(theme, 'pin persists across a renderer reload, keeps the current chat, and can be undone', async () => {
      const result = await page(`(async () => {
        await fixture.open('unpinned-new');
        fixture.holdPins = true;
        const pin = fixture.row('unpinned-old').querySelector('.chat-history-pin');
        pin.focus();
        pin.click(); pin.click();
        await fixture.until(() => fixture.pendingPins.length === 1);
        const pending = { calls: fixture.pinCalls.length, disabled: fixture.row('unpinned-old').querySelector('.chat-history-pin').disabled };
        fixture.pendingPins.shift()(); fixture.holdPins = false;
        await fixture.until(() => fixture.row('unpinned-old').classList.contains('is-pinned'));
        const row = fixture.row('unpinned-old'), icon = row.querySelector('.chat-history-pinned-icon');
        return { pending, calls: fixture.pinCalls, order: fixture.order(), active: YAAMChat.active().id,
          focused: document.activeElement === row.querySelector('.chat-history-pin'),
          pressed: row.querySelector('.chat-history-pin').getAttribute('aria-pressed'),
          icon: { visible: icon.checkVisibility({ checkOpacity: true }), hidden: icon.getAttribute('aria-hidden'), width: icon.getBoundingClientRect().width },
          saved: fixture.data.chats };
      })()`);
      assert.deepEqual(result.pending, { calls: 1, disabled: true });
      assert.deepEqual(result.calls, [{ id: 'unpinned-old', pinned: true }]);
      assert.deepEqual(result.order, ['pinned-new', 'unpinned-old', 'pinned-old', 'unpinned-new']);
      assert.equal(result.active, 'unpinned-new');
      assert.equal(result.focused, true, 'keyboard focus follows the pin control when history rows are rebuilt');
      assert.equal(result.pressed, 'true');
      assert.equal(result.icon.visible, true); assert.equal(result.icon.hidden, 'true'); assert.ok(result.icon.width > 0);
      await loadFixture(theme, result.saved);
      assert.deepEqual(await page('fixture.order()'), result.order);
      const unpinned = await page(`(async () => {
        fixture.row('unpinned-old').querySelector('.chat-history-pin').click();
        await fixture.until(() => !fixture.row('unpinned-old').classList.contains('is-pinned'));
        return { calls: fixture.pinCalls, stored: fixture.data.chats['unpinned-old'].pinned,
          pressed: fixture.row('unpinned-old').querySelector('.chat-history-pin').getAttribute('aria-pressed'), order: fixture.order() };
      })()`);
      assert.deepEqual(unpinned.calls, [{ id: 'unpinned-old', pinned: false }]);
      assert.equal(unpinned.stored, false); assert.equal(unpinned.pressed, 'false');
      assert.deepEqual(unpinned.order, ['pinned-new', 'pinned-old', 'unpinned-new', 'unpinned-old']);
    });

    await test(theme, 'failed pin retains its previous state and can be retried', async () => {
      const result = await page(`(async () => {
        fixture.failPin = true;
        fixture.row('unpinned-old').querySelector('.chat-history-pin').click();
        await fixture.until(() => fixture.pinCalls.length === 1 && !fixture.row('unpinned-old').querySelector('.chat-history-pin').disabled);
        const failed = { pinned: fixture.row('unpinned-old').classList.contains('is-pinned'),
          stored: fixture.data.chats['unpinned-old'].pinned, order: fixture.order(), error: Boolean(document.querySelector('.chat-error')) };
        fixture.failPin = false;
        fixture.row('unpinned-old').querySelector('.chat-history-pin').click();
        await fixture.until(() => fixture.row('unpinned-old').classList.contains('is-pinned'));
        return { failed, stored: fixture.data.chats['unpinned-old'].pinned, calls: fixture.pinCalls };
      })()`);
      assert.deepEqual(result.failed, { pinned: false, stored: false,
        order: ['pinned-new', 'pinned-old', 'unpinned-new', 'unpinned-old'], error: true });
      assert.equal(result.stored, true);
      assert.deepEqual(result.calls, [{ id: 'unpinned-old', pinned: true }, { id: 'unpinned-old', pinned: true }]);
    });

    await test(theme, 'unread replies survive reload and only clear when their chat is viewed', async () => {
      const saved = await page(`(async () => {
        // Keep the Electron window offscreen while exercising foreground and background events.
        document.hasFocus = () => true;
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        YAAM.notifyResponse = undefined;
        await fixture.open('pinned-old');
        fixture.enter('First reply');
        await fixture.until(() => fixture.data.calls.length === 1);
        await fixture.open('unpinned-new');
        fixture.enter('Second reply');
        await fixture.until(() => fixture.data.calls.length === 2);
        await fixture.open('unpinned-old');
        fixture.emit(0, '<<<YAAM_THINK>>>thinking<<<END_YAAM_THINK>>>');
        await fixture.settle();
        if (document.querySelector('.is-unread')) throw Error('A tool or reasoning update marked the chat unread');
        fixture.emit(0, 'First answer', {answer: true});
        await fixture.until(() => fixture.row('pinned-old').classList.contains('is-unread'));
        fixture.finish(0, undefined, {output: 'First answer'});
        fixture.finish(1, 'Second answer');
        await YAAMChat.flushPendingState();
        await fixture.until(() => document.querySelectorAll('.chat-history-item.is-unread').length === 2);
        const row = fixture.row('pinned-old');
        if (!row.querySelector('.chat-history-open').getAttribute('aria-label').includes('Unread reply') ||
            getComputedStyle(row.querySelector('.chat-history-title-line'), '::before').content !== '""') throw Error('Missing unread indicator');
        return fixture.data.chats;
      })()`);
      // Another project can contain the same chat IDs with independent receipts.
      await loadFixture(theme, null, null, projectKey + '-other');
      assert.equal(await page("document.querySelectorAll('.chat-history-item.is-unread').length"), 0);
      await loadFixture(theme, saved);
      const result = await page(`(async () => {
        let focused = true;
        document.hasFocus = () => focused;
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        const unread = () => [...document.querySelectorAll('.chat-history-item.is-unread')].map(row => row.dataset.chatId).sort();
        const restored = unread();
        await fixture.select(['unpinned-new']);
        const selected = unread();
        fixture.click('#chat-history-select');
        await fixture.open('pinned-old');
        const opened = unread();
        fixture.enter('Reply in an open pane');
        await fixture.until(() => fixture.data.calls.length === 1);
        await fixture.split('unpinned-new', YAAMChat.active().root);
        fixture.finish(0, 'Visible in the other pane');
        await YAAMChat.flushPendingState();
        const split = unread();
        focused = false;
        fixture.enter('Reply with the window in background');
        await fixture.until(() => fixture.data.calls.length === 2);
        fixture.finish(1, 'While unfocused');
        await YAAMChat.flushPendingState();
        const background = unread();
        focused = true;
        window.dispatchEvent(new Event('focus'));
        await fixture.settle();
        return { restored, selected, opened, split, background, afterFocus: unread() };
      })()`);
      assert.deepEqual(result, { restored: ['pinned-old', 'unpinned-new'], selected: ['pinned-old', 'unpinned-new'],
        opened: ['unpinned-new'], split: [], background: ['unpinned-new'], afterFocus: [] });
      await loadFixture(theme, await page('fixture.data.chats'));
      assert.equal(await page("document.querySelectorAll('.chat-history-item.is-unread').length"), 0);
    });

    await test(theme, 'unread dots follow every ancestor through collapse, moves and partial reads', async () => {
      const result = await page(`(async () => {
        document.hasFocus = () => true;
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        const create = async (name, parent) => (await YAAM.createChatFolder(name, parent)).folder.id;
        const root = await create('Root'), child = await create('Child', root);
        const deep = await create('Deep', child), sibling = await create('Sibling', root);
        const marked = () => [root, child, deep, sibling]
          .filter(id => fixture.folderRow(id).classList.contains('is-unread'))
          .map(id => fixture.folderRow(id).querySelector('.chat-history-folder-name').textContent);
        await YAAM.moveChatFolderItem('chat', 'pinned-old', deep);
        await YAAM.moveChatFolderItem('chat', 'unpinned-new', child);
        await fixture.refresh();
        await fixture.open('pinned-old');
        fixture.enter('Reply in the deep folder');
        await fixture.until(() => fixture.data.calls.length === 1);
        await fixture.open('pinned-new');
        await YAAM.setChatFolderExpanded(root, false);
        await fixture.refresh();
        fixture.finish(0, 'New answer');
        await fixture.until(() => fixture.row('pinned-old').classList.contains('is-unread'));
        const collapsed = marked();
        const opener = fixture.folderRow(root).querySelector('.chat-history-folder-open');
        const visible = opener.checkVisibility() && !fixture.row('pinned-old').checkVisibility();
        const dot = element => {
          const s = getComputedStyle(element, '::before');
          return [s.content, s.backgroundColor, s.height, s.flexBasis, s.borderRadius];
        };
        opener.click();
        await fixture.until(() => fixture.row('pinned-old').checkVisibility());
        const expanded = marked();
        const sameDot = JSON.stringify(dot(opener)) === JSON.stringify(dot(fixture.row('pinned-old').querySelector('.chat-history-title-line')));
        const label = opener.getAttribute('aria-label');
        await YAAM.setChatUnread('unpinned-new', true);
        await YAAM.moveChatFolderItem('folder', deep, sibling);
        await fixture.refresh();
        const moved = marked();
        await fixture.open('unpinned-new');
        const partiallyRead = marked();
        await fixture.open('pinned-old');
        return { collapsed, expanded, visible, sameDot, label, moved, partiallyRead, allRead: marked(), readLabel: opener.getAttribute('aria-label') };
      })()`);
      assert.deepEqual(result.collapsed, ['Root', 'Child', 'Deep']);
      assert.deepEqual(result.expanded, result.collapsed);
      assert.ok(result.visible && result.sameDot);
      assert.match(result.label, /Unread reply/);
      assert.deepEqual(result.moved, ['Root', 'Child', 'Deep', 'Sibling']);
      assert.deepEqual(result.partiallyRead, ['Root', 'Deep', 'Sibling']);
      assert.deepEqual(result.allRead, []);
      assert.doesNotMatch(result.readLabel, /Unread reply/);
    });

    await test(theme, 'new messages move their chat within its partition while metadata changes preserve activity order', async () => {
      const result = await page(`(async () => {
        await fixture.open('unpinned-old');
        const index = fixture.data.calls.length;
        fixture.enter('Synthetic new activity');
        await fixture.until(() => fixture.data.calls.length === index + 1);
        fixture.emit(index, 'Synthetic streamed reply');
        fixture.finish(index, 'Synthetic completed reply');
        await fixture.until(() => !YAAMChat.active().isRunning);
        await YAAMChat.flushPendingState();
        await fixture.until(() => fixture.order()[2] === 'unpinned-old');
        const afterMessage = fixture.order();
        fixture.data.chats['unpinned-new'].updatedAt = '2099-01-01T00:00:00.000Z';
        fixture.data.chats['pinned-old'].updatedAt = '2099-01-01T00:00:00.000Z';
        fixture.data.chats['unpinned-new'].title = 'Synthetic renamed chat';
        await fixture.refresh();
        const afterMetadata = fixture.order();
        await fixture.open('pinned-old');
        fixture.enter('Synthetic new pinned activity');
        await fixture.until(() => fixture.data.calls.length === index + 2);
        fixture.finish(index + 1, 'Synthetic pinned reply');
        await fixture.until(() => !YAAMChat.active().isRunning);
        await YAAMChat.flushPendingState();
        await fixture.until(() => fixture.order()[0] === 'pinned-old');
        return { afterMessage, afterMetadata, afterPinnedMessage: fixture.order(),
          pinned: fixture.data.chats['pinned-old'].pinned, messages: fixture.data.chats['unpinned-old'].messages.map(item => item.content) };
      })()`);
      assert.deepEqual(result.afterMessage, ['pinned-new', 'pinned-old', 'unpinned-old', 'unpinned-new']);
      assert.deepEqual(result.afterMetadata, result.afterMessage);
      assert.deepEqual(result.afterPinnedMessage, ['pinned-old', 'pinned-new', 'unpinned-old', 'unpinned-new']);
      assert.equal(result.pinned, true);
      assert.ok(result.messages.includes('Synthetic completed reply'));
    });

    await test(theme, 'streaming updates keep history order until a chat finishes its result', async () => {
      const result = await page(`(async () => {
        const prompt = 'Synthetic broadcast order';
        const unpinned = order => order.filter(id => id === 'unpinned-new' || id === 'unpinned-old');
        await fixture.open('pinned-old');
        await fixture.select(['unpinned-new', 'unpinned-old']);
        const index = fixture.data.calls.length;
        fixture.enter(prompt);
        await fixture.until(() => fixture.data.calls.filter(call => String(call.prompt || '').includes(prompt)).length === 2
          && ['unpinned-new', 'unpinned-old'].every(id => (fixture.data.chats[id].messages || []).some(message => message.role === 'user' && message.content === prompt)));
        await YAAMChat.flushPendingState();
        await fixture.settle();
        const afterSend = fixture.order();
        const trailing = unpinned(afterSend);
        const lower = trailing[1];
        const higher = trailing[0];
        const callFor = id => fixture.data.calls.findIndex(call => call.conversationId === id);
        const lowerCall = callFor(lower);
        const higherCall = callFor(higher);
        for (let step = 0; step < 4; step++) {
          fixture.emit(lowerCall, 'partial ' + step + ' ');
          fixture.emit(higherCall, 'other ' + step + ' ');
          await fixture.settle();
        }
        const duringStream = fixture.order();
        fixture.finish(lowerCall, 'Synthetic finished result');
        await fixture.until(() => YAAMChat.forConversation(lower)?.isRunning === false && unpinned(fixture.order())[0] === lower);
        await YAAMChat.flushPendingState();
        const afterFirst = fixture.order();
        fixture.finish(higherCall, 'Synthetic later result');
        await fixture.until(() => YAAMChat.forConversation(higher)?.isRunning === false && unpinned(fixture.order())[0] === higher);
        await YAAMChat.flushPendingState();
        return { afterSend, duringStream, afterFirst, afterSecond: fixture.order(), lower, higher, index };
      })()`);
      assert.deepEqual(result.duringStream, result.afterSend, 'partial output must not reorder chats');
      assert.deepEqual(result.afterSend.slice(0, 2), ['pinned-new', 'pinned-old']);
      assert.deepEqual(result.afterFirst.slice(0, 2), ['pinned-new', 'pinned-old']);
      assert.equal(result.afterFirst.filter(id => id === 'unpinned-new' || id === 'unpinned-old')[0], result.lower);
      assert.equal(result.afterSecond.filter(id => id === 'unpinned-new' || id === 'unpinned-old')[0], result.higher);
      assert.ok(result.lower && result.higher && result.lower !== result.higher);
    });

    await test(theme, 'selecting chats hides the subagent archive button and closes its dialog', async () => {
      const result = await page(`(async () => {
        const pane = await fixture.open('unpinned-old');
        const button = () => pane.querySelector('#chat-subagent-archive, [data-chat-field="chat-subagent-archive"]');
        const dialog = () => pane.querySelector('dialog.chat-subagent-archive');
        const state = () => ({ visible: button().checkVisibility(), open: Boolean(dialog()?.open), broadcast: fixture.broadcastState() });
        const single = state();
        button().click();
        await fixture.settle();
        const opened = state();
        await fixture.select(['unpinned-old', 'pinned-new']);
        const selected = state();
        fixture.row('pinned-new').querySelector('.chat-history-check').click();
        await fixture.settle();
        const one = state();
        fixture.row('unpinned-old').querySelector('.chat-history-check').click();
        await fixture.settle();
        const none = state();
        document.getElementById('chat-history-select').click();
        await fixture.settle();
        return { single, opened, selected, one, none, left: state(), selecting: document.getElementById('chat-history-select').getAttribute('aria-pressed') };
      })()`);
      const idle = { count: 0, hidden: true, active: false };
      assert.deepEqual(result.single, { visible: true, open: false, broadcast: idle });
      assert.deepEqual(result.opened, { visible: true, open: true, broadcast: idle });
      assert.deepEqual(result.selected, { visible: false, open: false, broadcast: { count: 2, hidden: false, active: true } });
      assert.deepEqual(result.one, { visible: false, open: false, broadcast: { count: 1, hidden: false, active: true } });
      assert.deepEqual(result.none, { visible: true, open: false, broadcast: idle }, 'an empty selection sends to the current chat only');
      assert.deepEqual(result.left, { visible: true, open: false, broadcast: idle });
      assert.equal(result.selecting, 'false');
    });

    await test(theme, 'sending or scheduling to the selected chats leaves selection mode', async () => {
      const result = await page(`(async () => {
        const selection = () => ({
          pressed: document.getElementById('chat-history-select').getAttribute('aria-pressed'),
          selecting: document.getElementById('chat-history').classList.contains('is-selecting'),
          selected: fixture.selected(),
          broadcast: fixture.broadcastState(),
          draft: document.getElementById('chat-input').value,
        });
        const scheduledCount = id => YAAMChat.forConversation(id)?.root.querySelector('[data-chat-field="chat-scheduled-count"]')?.textContent || '';
        await fixture.open('unpinned-old');
        await fixture.select(['pinned-new', 'unpinned-new']);
        const index = fixture.data.calls.length;
        fixture.enter('Synthetic broadcast');
        await fixture.until(() => fixture.data.calls.filter(call => String(call.prompt || '').includes('Synthetic broadcast')).length === 2
          && document.getElementById('chat-history-select').getAttribute('aria-pressed') === 'false');
        for (let cursor = index; cursor < fixture.data.calls.length; cursor++) fixture.finish(cursor, 'Synthetic broadcast reply');
        await fixture.settle();
        const sent = {
          ...selection(),
          destinations: fixture.data.calls.slice(index).filter(call => String(call.prompt || '').includes('Synthetic broadcast')).map(call => call.conversationId).sort(),
        };
        await fixture.select(['pinned-new', 'unpinned-new']);
        fixture.input('Synthetic scheduled broadcast');
        await fixture.settle();
        document.getElementById('chat-schedule-button').click();
        await fixture.settle();
        document.getElementById('chat-schedule-confirm').click();
        await fixture.until(() => document.getElementById('chat-history-select').getAttribute('aria-pressed') === 'false'
          && document.getElementById('chat-input').value === '');
        return { sent, scheduled: { ...selection(), counts: ['pinned-new', 'unpinned-new'].map(scheduledCount).sort(),
          calls: fixture.data.calls.filter(call => String(call.prompt || '').includes('Synthetic scheduled broadcast')).length } };
      })()`);
      const idle = { count: 0, hidden: true, active: false };
      assert.deepEqual(result.sent.destinations, ['pinned-new', 'unpinned-new']);
      assert.equal(result.sent.pressed, 'false');
      assert.equal(result.sent.selecting, false);
      assert.deepEqual(result.sent.selected, []);
      assert.deepEqual(result.sent.broadcast, idle);
      assert.equal(result.sent.draft, '');
      assert.equal(result.scheduled.pressed, 'false');
      assert.equal(result.scheduled.selecting, false);
      assert.deepEqual(result.scheduled.selected, []);
      assert.deepEqual(result.scheduled.broadcast, idle);
      assert.equal(result.scheduled.draft, '');
      assert.deepEqual(result.scheduled.counts, ['1', '1']);
      assert.equal(result.scheduled.calls, 0);
    });

    await test(theme, 'a broadcast that no chat accepts keeps selection mode', async () => {
      const result = await page(`(async () => {
        await fixture.open('pinned-new');
        await fixture.open('unpinned-new');
        await fixture.open('unpinned-old');
        for (const id of ['pinned-new', 'unpinned-new']) {
          YAAMChat.forConversation(id).enqueueBroadcast = () => ({ ok: false, errorKey: 'Could not send the chat message.' });
        }
        await fixture.select(['pinned-new', 'unpinned-new']);
        const index = fixture.data.calls.length;
        fixture.enter('Synthetic broadcast that fails');
        await fixture.until(() => Boolean(document.querySelector('.chat-error')));
        await fixture.settle();
        return {
          pressed: document.getElementById('chat-history-select').getAttribute('aria-pressed'),
          selecting: document.getElementById('chat-history').classList.contains('is-selecting'),
          selected: fixture.selected().slice().sort(),
          broadcast: fixture.broadcastState(),
          draft: document.getElementById('chat-input').value,
          calls: fixture.data.calls.length - index,
        };
      })()`);
      assert.equal(result.pressed, 'true');
      assert.equal(result.selecting, true);
      assert.deepEqual(result.selected, ['pinned-new', 'unpinned-new']);
      assert.deepEqual(result.broadcast, { count: 2, hidden: false, active: true });
      assert.equal(result.draft, 'Synthetic broadcast that fails');
      assert.equal(result.calls, 0);
    });

    await test(theme, 'a broadcast leaves selection mode at once and sends its locked draft once while a chat loads', async () => {
      const result = await page(`(async () => {
        const state = () => ({
          pressed: document.getElementById('chat-history-select').getAttribute('aria-pressed'),
          selecting: document.getElementById('chat-history').classList.contains('is-selecting'),
          selected: fixture.selected(),
          broadcast: fixture.broadcastState(),
          draft: document.getElementById('chat-input').value,
          readOnly: document.getElementById('chat-input').readOnly,
          sendDisabled: document.getElementById('chat-send').disabled,
        });
        await fixture.open('unpinned-old');
        await fixture.slowLoad('unpinned-new');
        await fixture.select(['pinned-new', 'unpinned-new']);
        const index = fixture.data.calls.length;
        const prompt = 'Synthetic broadcast to a slow chat';
        fixture.enter(prompt);
        await fixture.until(() => fixture.data.calls.length === index + 1);
        const loading = state();
        // Enter again while the long chat loads: the draft must not be sent twice.
        fixture.pressEnter();
        await fixture.settle();
        const early = fixture.data.calls.slice(index).map(call => call.conversationId);
        fixture.releaseLoads();
        await fixture.until(() => fixture.data.calls.length === index + 2 && !document.getElementById('chat-input').value);
        await new Promise(resolve => setTimeout(resolve, 100));
        const destinations = fixture.data.calls.slice(index).filter(call => String(call.prompt || '').includes(prompt)).map(call => call.conversationId).sort();
        for (let cursor = index; cursor < fixture.data.calls.length; cursor++) fixture.finish(cursor, 'Synthetic reply');
        await fixture.settle();
        return { loading, early, destinations, done: state(), kept: Boolean(fixture.data.chats['unpinned-old']), deletes: fixture.deleteCalls };
      })()`);
      assert.deepEqual(result.loading, { pressed: 'false', selecting: false, selected: [],
        broadcast: { count: 2, hidden: false, active: true }, draft: 'Synthetic broadcast to a slow chat', readOnly: true, sendDisabled: true });
      assert.deepEqual(result.early, ['pinned-new']);
      assert.deepEqual(result.destinations, ['pinned-new', 'unpinned-new'], 'each chat receives the message once');
      assert.deepEqual(result.done, { pressed: 'false', selecting: false, selected: [],
        broadcast: { count: 0, hidden: true, active: false }, draft: '', readOnly: false, sendDisabled: true });
      assert.equal(result.kept, true, 'a conversation with messages is never discarded');
      assert.deepEqual(result.deletes, []);
    });

    await test(theme, 'a broadcast drafted in a new chat, sent or scheduled, leaves no empty chat in the history', async () => {
      const result = await page(`(async () => {
        const broadcast = async (prompt, schedule) => {
          const draftId = await fixture.newChat();
          await fixture.select(['pinned-new', 'unpinned-new']);
          fixture.input(prompt);
          // The unsent draft is saved as a chat of its own while it is written.
          await fixture.until(() => fixture.data.chats[draftId]?.draftOnly === true && Boolean(fixture.row(draftId)));
          const drafted = { title: fixture.data.chats[draftId].title, listed: fixture.order().includes(draftId) };
          const index = fixture.data.calls.length;
          if (schedule) {
            document.getElementById('chat-schedule-button').click();
            await fixture.settle();
            document.getElementById('chat-schedule-confirm').click();
          } else fixture.pressEnter();
          await fixture.until(() => !fixture.data.chats[draftId] && !fixture.row(draftId) && YAAMChat.active().id !== draftId);
          const pane = YAAMChat.active();
          return { drafted, deleted: fixture.deleteCalls.includes(draftId), listed: fixture.order().includes(draftId),
            paneEmpty: pane.chat.messages.length === 0 && !fixture.data.chats[pane.id], draft: document.getElementById('chat-input').value,
            pressed: document.getElementById('chat-history-select').getAttribute('aria-pressed'),
            panes: document.querySelectorAll('#chat-layout .chat-pane').length,
            // Once created, never saved again as an empty "Chat" before it left the history.
            emptySaves: fixture.data.composerStateCalls.filter(call => call.id === draftId)
              .filter((call, index, calls) => calls.slice(0, index).some(earlier => earlier.state.draft.text.trim()) && !call.state.draft.text.trim()).length,
            calls: fixture.data.calls.slice(index).map(call => call.conversationId).sort(),
            scheduled: ['pinned-new', 'unpinned-new'].map(id => YAAMChat.forConversation(id)?.root.querySelector('[data-chat-field="chat-scheduled-count"]')?.textContent || '') };
        };
        const sent = await broadcast('Synthetic broadcast drafted in a new chat', false);
        for (let cursor = 0; cursor < fixture.data.calls.length; cursor++) fixture.finish(cursor, 'Synthetic reply');
        await fixture.settle();
        const scheduled = await broadcast('Synthetic scheduled broadcast drafted in a new chat', true);
        return { sent, scheduled, order: fixture.order() };
      })()`);
      for (const [name, value] of Object.entries({ sent: result.sent, scheduled: result.scheduled })) {
        assert.equal(value.drafted.listed, true, name);
        assert.match(value.drafted.title, /^Synthetic (scheduled )?broadcast drafted in a new chat$/, name);
        assert.equal(value.deleted, true, name);
        assert.equal(value.listed, false, name);
        assert.equal(value.paneEmpty, true, name);
        assert.equal(value.draft, '', name);
        assert.equal(value.pressed, 'false', name);
        assert.equal(value.panes, 1, name);
        assert.equal(value.emptySaves, 0, name);
      }
      assert.deepEqual(result.sent.calls, ['pinned-new', 'unpinned-new']);
      assert.deepEqual(result.scheduled.calls, []);
      assert.deepEqual(result.scheduled.scheduled, ['1', '1']);
      assert.deepEqual([...result.order].sort(), ['pinned-new', 'pinned-old', 'unpinned-new', 'unpinned-old']);
    });

    await test(theme, 'a draft chat still being created when its broadcast is sent leaves the history once saved', async () => {
      const result = await page(`(async () => {
        const draftId = await fixture.newChat();
        const save = YAAM.saveChatComposerState;
        let release, holding = false;
        const held = new Promise(resolve => { release = resolve; });
        // The first save of the draft, which creates the chat, is still running.
        YAAM.saveChatComposerState = async (id, state, seed) => {
          if (id === draftId && state?.draft?.text?.trim() && !holding) { holding = true; await held; }
          return save(id, state, seed);
        };
        try {
          await fixture.select(['pinned-new', 'unpinned-new']);
          fixture.input('Synthetic broadcast sent while its draft is saved');
          await fixture.until(() => holding);
          const index = fixture.data.calls.length;
          fixture.pressEnter();
          await fixture.until(() => fixture.data.calls.length === index + 2 && !document.getElementById('chat-input').value);
          const pending = { exists: Boolean(fixture.data.chats[draftId]), deletes: [...fixture.deleteCalls], active: YAAMChat.active().id === draftId };
          release();
          await fixture.until(() => fixture.deleteCalls.includes(draftId) && !fixture.data.chats[draftId] && !fixture.row(draftId) && YAAMChat.active().id !== draftId);
          return { pending, calls: fixture.data.calls.slice(index).map(call => call.conversationId).sort() };
        } finally { YAAM.saveChatComposerState = save; }
      })()`);
      assert.deepEqual(result.pending, { exists: false, deletes: [], active: true });
      assert.deepEqual(result.calls, ['pinned-new', 'unpinned-new']);
    });

    await test(theme, 'a broadcast that some chats refuse keeps its draft chat and selects them to retry', async () => {
      const result = await page(`(async () => {
        const state = () => ({
          pressed: document.getElementById('chat-history-select').getAttribute('aria-pressed'),
          selected: fixture.selected(),
          broadcast: fixture.broadcastState(),
          draft: document.getElementById('chat-input').value,
          readOnly: document.getElementById('chat-input').readOnly,
        });
        await fixture.open('pinned-new');
        const refusing = YAAMChat.forConversation('pinned-new'), accept = refusing.enqueueBroadcast;
        refusing.enqueueBroadcast = () => ({ ok: false, errorKey: 'Could not send the chat message.' });
        const draftId = await fixture.newChat();
        await fixture.select(['pinned-new', 'unpinned-new']);
        const prompt = 'Synthetic broadcast that one chat refuses';
        fixture.input(prompt);
        await fixture.until(() => fixture.data.chats[draftId]?.draftOnly === true);
        const index = fixture.data.calls.length;
        fixture.pressEnter();
        await fixture.until(() => Boolean(document.querySelector('.chat-error')) && fixture.data.calls.length === index + 1);
        await new Promise(resolve => setTimeout(resolve, 100));
        const refused = { ...state(), error: document.querySelector('.chat-error')?.textContent || '',
          kept: fixture.data.chats[draftId]?.title, listed: fixture.order().includes(draftId), deletes: [...fixture.deleteCalls],
          calls: fixture.data.calls.slice(index).map(call => call.conversationId), active: YAAMChat.active().id === draftId };
        refusing.enqueueBroadcast = accept;
        const retryIndex = fixture.data.calls.length;
        fixture.pressEnter();
        await fixture.until(() => !fixture.data.chats[draftId] && !fixture.row(draftId) && fixture.data.calls.length === retryIndex + 1);
        return { refused, retried: { ...state(), calls: fixture.data.calls.slice(retryIndex).map(call => call.conversationId),
          prompts: fixture.data.calls.slice(index).map(call => String(call.prompt || '').includes(prompt)) } };
      })()`);
      assert.deepEqual(result.refused, { pressed: 'true', selected: ['pinned-new'], broadcast: { count: 1, hidden: false, active: true },
        draft: 'Synthetic broadcast that one chat refuses', readOnly: false, error: result.refused.error,
        kept: 'Synthetic broadcast that one chat refuses', listed: true, deletes: [], calls: ['unpinned-new'], active: true });
      assert.match(result.refused.error, /Could not send to some chats\./);
      assert.deepEqual(result.retried, { pressed: 'false', selected: [], broadcast: { count: 0, hidden: true, active: false },
        draft: '', readOnly: false, calls: ['pinned-new'], prompts: [true, true] });
    });

    await test(theme, 'an unsent broadcast draft stays in the history, also after a crash', async () => {
      const result = await page(`(async () => {
        const draftId = await fixture.newChat();
        await fixture.select(['pinned-new', 'unpinned-new']);
        fixture.input('Synthetic broadcast never sent');
        await fixture.until(() => fixture.data.chats[draftId]?.draftOnly === true && Boolean(fixture.row(draftId)));
        // Leaving selection mode does not send, nor discard, the draft.
        document.getElementById('chat-history-select').click();
        await fixture.settle();
        await YAAMChat.flushPendingState();
        return { draftId, draft: document.getElementById('chat-input').value, deletes: fixture.deleteCalls,
          calls: fixture.data.calls.length, saved: JSON.parse(JSON.stringify(fixture.data.chats)) };
      })()`);
      assert.equal(result.draft, 'Synthetic broadcast never sent');
      assert.deepEqual(result.deletes, []);
      assert.equal(result.calls, 0);
      // A new window over the saved chats, as when YAAM restarts after a crash.
      await loadFixture(theme, result.saved);
      const restored = await page(`(async () => {
        const id = ${JSON.stringify(result.draftId)};
        const title = fixture.row(id)?.querySelector('.chat-history-title')?.textContent;
        await fixture.open(id);
        return { title, draft: document.getElementById('chat-input').value, draftOnly: fixture.data.chats[id]?.draftOnly };
      })()`);
      assert.deepEqual(restored, { title: 'Synthetic broadcast never sent', draft: 'Synthetic broadcast never sent', draftOnly: true });
    });

    await test(theme, 'a draft chat the person pinned is kept after its broadcast', async () => {
      const result = await page(`(async () => {
        const draftId = await fixture.newChat();
        fixture.input('Synthetic broadcast from a pinned draft');
        await fixture.until(() => Boolean(fixture.row(draftId)));
        fixture.row(draftId).querySelector('.chat-history-pin').click();
        await fixture.until(() => fixture.data.chats[draftId]?.pinned === true && YAAMChat.active().chat.pinned === true);
        await fixture.select(['pinned-new', 'unpinned-new']);
        const index = fixture.data.calls.length;
        fixture.pressEnter();
        await fixture.until(() => fixture.data.calls.length === index + 2 && !document.getElementById('chat-input').value);
        await new Promise(resolve => setTimeout(resolve, 150));
        return { kept: Boolean(fixture.data.chats[draftId]), listed: fixture.order().includes(draftId), deletes: fixture.deleteCalls,
          active: YAAMChat.active().id === draftId, pressed: document.getElementById('chat-history-select').getAttribute('aria-pressed') };
      })()`);
      assert.deepEqual(result, { kept: true, listed: true, deletes: [], active: true, pressed: 'false' });
    });

    await test(theme, 'a discarded draft keeps its split pane, which shows a new chat', async () => {
      const result = await page(`(async () => {
        const first = await fixture.open('unpinned-old');
        await fixture.split('pinned-old', first);
        const draftId = await fixture.newChat();
        await fixture.select(['pinned-new', 'unpinned-new']);
        fixture.input('Synthetic broadcast from a split pane');
        await fixture.until(() => fixture.data.chats[draftId]?.draftOnly === true);
        const before = [...document.querySelectorAll('#chat-layout .chat-pane')].map(pane => pane.dataset.chatPaneId);
        fixture.pressEnter();
        await fixture.until(() => !fixture.data.chats[draftId] && YAAMChat.active().id !== draftId);
        const after = [...document.querySelectorAll('#chat-layout .chat-pane')].map(pane => pane.dataset.chatPaneId);
        return { before, after, draftId, active: YAAMChat.active().id, empty: YAAMChat.active().chat.messages.length === 0 };
      })()`);
      assert.equal(result.before.length, 2);
      assert.ok(result.before.includes('unpinned-old') && result.before.includes(result.draftId));
      assert.equal(result.after.length, 2, 'the split layout keeps both panes');
      assert.ok(result.after.includes('unpinned-old') && result.after.includes(result.active));
      assert.ok(!result.after.includes(result.draftId));
      assert.equal(result.empty, true);
    });

    await test(theme, 'bulk toolbar requires a selection and cancelling preserves every selected chat', async () => {
      const result = await page(`(async () => {
        const initial = fixture.bulk().checkVisibility();
        await fixture.select([]);
        const empty = { visible: fixture.bulk().checkVisibility(), disabled: fixture.bulk().disabled };
        await fixture.select(['unpinned-old', 'pinned-new']);
        const before = fixture.broadcastState();
        const enabled = !fixture.bulk().disabled, bounds = fixture.bulk().getBoundingClientRect(), history = document.getElementById('chat-history').getBoundingClientRect();
        fixture.confirmAnswer = false; fixture.holdConfirm = true;
        fixture.bulk().click();
        await fixture.until(() => fixture.pendingConfirms.length === 1);
        const pending = fixture.broadcastState();
        fixture.holdConfirm = false; fixture.pendingConfirms.shift()();
        await fixture.until(() => !fixture.bulk().disabled);
        await fixture.settle();
        return { initial, empty, enabled, before, pending, after: fixture.broadcastState(),
          bounded: bounds.left >= history.left && bounds.right <= history.right && bounds.width >= 16,
          confirms: fixture.data.confirms, deletes: fixture.deleteCalls, selected: fixture.selected(), order: fixture.order(), disabled: fixture.bulk().disabled };
      })()`);
      assert.equal(result.initial, false);
      assert.deepEqual(result.empty, { visible: true, disabled: true });
      assert.equal(result.enabled, true); assert.equal(result.bounded, true);
      assert.deepEqual(result.before, { count: 2, hidden: false, active: true });
      assert.deepEqual(result.pending, { count: 0, hidden: true, active: false });
      assert.deepEqual(result.after, result.before, 'cancelling restores the selected broadcast targets');
      assert.deepEqual(result.confirms, [['Delete', 'Delete the selected chats?']]);
      assert.deepEqual(result.deletes, []); assert.deepEqual(result.selected, ['pinned-new', 'unpinned-old']);
      assert.equal(result.order.length, 4); assert.equal(result.disabled, false);
    });

    await test(theme, 'bulk confirmation and pending deletion accept only one click and delete exactly the selected chats', async () => {
      const result = await page(`(async () => {
        await fixture.open('unpinned-new');
        await fixture.select(['unpinned-old', 'pinned-new']);
        fixture.holdConfirm = true; fixture.holdDeletes = true;
        fixture.bulk().click(); fixture.bulk().click();
        await fixture.until(() => fixture.pendingConfirms.length === 1);
        const confirming = { count: fixture.data.confirms.length, disabled: fixture.bulk().disabled, deletes: fixture.deleteCalls.length,
          broadcast: fixture.broadcastState() };
        fixture.holdConfirm = false; fixture.pendingConfirms.shift()();
        await fixture.until(() => fixture.pendingDeletes.length > 0);
        fixture.bulk().click();
        const deleting = { disabled: fixture.bulk().disabled, confirms: fixture.data.confirms.length, broadcast: fixture.broadcastState() };
        // A send from the unaffected pane must never enqueue either selected target
        // while the confirmation/deletion transaction owns those chats.
        const index = fixture.data.calls.length;
        fixture.enter('Synthetic message from the unaffected pane during deletion');
        await fixture.until(() => fixture.data.calls.length > index);
        await fixture.settle();
        const destinations = fixture.data.calls.slice(index).map(call => call.conversationId);
        for (let i = index; i < fixture.data.calls.length; i++) fixture.finish(i, 'Synthetic unaffected pane reply');
        await fixture.until(() => !YAAMChat.active().isRunning);
        fixture.holdDeletes = false;
        for (const job of fixture.pendingDeletes.splice(0)) job.resolve();
        await fixture.until(() => !fixture.row('unpinned-old') && !fixture.row('pinned-new'));
        await fixture.settle();
        return { confirming, deleting, destinations, confirms: fixture.data.confirms, deletes: fixture.deleteCalls,
          remaining: fixture.order(), selected: fixture.selected(), disabled: fixture.bulk().disabled };
      })()`);
      assert.deepEqual(result.confirming, { count: 1, disabled: true, deletes: 0,
        broadcast: { count: 0, hidden: true, active: false } });
      assert.deepEqual(result.deleting, { disabled: true, confirms: 1,
        broadcast: { count: 0, hidden: true, active: false } });
      assert.deepEqual(result.destinations, ['unpinned-new'], 'neither selected chat receives a broadcast during deletion');
      assert.deepEqual(result.confirms, [['Delete', 'Delete the selected chats?']]);
      assert.deepEqual([...result.deletes].sort(), ['pinned-new', 'unpinned-old']);
      assert.deepEqual(result.remaining, ['pinned-old', 'unpinned-new']);
      assert.deepEqual(result.selected, []); assert.equal(result.disabled, true);
    });

    await test(theme, 'partial bulk failure retains only the failed selection and retry deletes that chat', async () => {
      const result = await page(`(async () => {
        fixture.failedDeletes.add('unpinned-old');
        await fixture.select(['unpinned-old', 'pinned-new']);
        fixture.bulk().click();
        await fixture.until(() => !fixture.row('pinned-new') && !fixture.bulk().disabled);
        const failed = { selected: fixture.selected(), remaining: fixture.order(), calls: [...fixture.deleteCalls],
          error: Boolean(document.querySelector('.chat-error')), visible: fixture.bulk().checkVisibility(), broadcast: fixture.broadcastState() };
        fixture.failedDeletes.clear();
        fixture.bulk().click();
        await fixture.until(() => !fixture.row('unpinned-old'));
        await fixture.settle();
        return { failed, calls: fixture.deleteCalls, confirms: fixture.data.confirms, selected: fixture.selected(), disabled: fixture.bulk().disabled };
      })()`);
      assert.deepEqual(result.failed.selected, ['unpinned-old']);
      assert.deepEqual(result.failed.remaining, ['pinned-old', 'unpinned-new', 'unpinned-old']);
      assert.deepEqual([...result.failed.calls].sort(), ['pinned-new', 'unpinned-old']);
      assert.equal(result.failed.error, true); assert.equal(result.failed.visible, true);
      assert.deepEqual(result.failed.broadcast, { count: 1, hidden: false, active: true }, 'the failed selection becomes a broadcast target again');
      assert.equal(result.calls.filter(id => id === 'unpinned-old').length, 2);
      assert.equal(result.calls.filter(id => id === 'pinned-new').length, 1);
      assert.equal(result.confirms.length, 2); assert.deepEqual(result.selected, []); assert.equal(result.disabled, true);
    });

    await test(theme, 'bulk deletion stops a running pane, discards its queue, and preserves the other pane', async () => {
      const result = await page(`(async () => {
        const running = await fixture.open('unpinned-old'), api = YAAMChat.active(), index = fixture.data.calls.length;
        fixture.enter('Synthetic running request');
        await fixture.until(() => fixture.data.calls.length === index + 1);
        fixture.enter('Synthetic queued request to discard');
        await fixture.until(() => fixture.queued().length === 1);
        const other = await fixture.split('unpinned-new', running);
        const otherId = YAAMChat.active().id;
        await fixture.select(['unpinned-old', 'pinned-new']);
        fixture.bulk().click();
        await fixture.until(() => !fixture.row('unpinned-old') && !fixture.row('pinned-new'));
        await fixture.settle();
        await YAAMChat.flushPendingState();
        return { active: YAAMChat.active().id, otherId, otherConnected: other.isConnected, runningConnected: running.isConnected,
          panes: document.querySelectorAll('.chat-pane').length, running: api.isRunning,
          retained: Boolean(YAAMChat.forConversation('unpinned-old')), stored: Boolean(fixture.data.chats['unpinned-old']),
          aborted: fixture.data.aborts.includes(fixture.data.calls[index].requestId), calls: fixture.data.calls.length - index,
          confirms: fixture.data.confirms, deletes: fixture.deleteCalls };
      })()`);
      assert.equal(result.active, result.otherId); assert.equal(result.otherConnected, true); assert.equal(result.runningConnected, false);
      assert.equal(result.panes, 1); assert.equal(result.running, false); assert.equal(result.retained, false); assert.equal(result.stored, false);
      assert.equal(result.aborted, true); assert.equal(result.calls, 1);
      assert.deepEqual(result.confirms, [['Delete', 'Delete the selected chats?']]);
      assert.deepEqual([...result.deletes].sort(), ['pinned-new', 'unpinned-old']);
    });

    await test(theme, 'folder activity sorts both pin groups recursively and survives reload, moves and deletion', async () => {
      const result = await page(`(async () => {
        const create = async (name, parent = '') => (await YAAM.createChatFolder(name, parent)).folder.id;
        const a = await create('Alpha old'), z = await create('Zulu recent');
        const b = await create('Beta old'), c = await create('Omega recent'), empty = await create('Empty');
        const older = await create('Alpha branch', z), newer = await create('Zulu branch', z);
        const deep = await create('Deep', newer);
        await YAAM.setChatFolderPinned(a, true); await YAAM.setChatFolderPinned(z, true);
        await YAAM.setChatFolderExpanded(z, false); await YAAM.setChatFolderExpanded(newer, false);
        await YAAM.moveChatFolderItem('chat', 'pinned-old', a);
        await YAAM.moveChatFolderItem('chat', 'pinned-new', older);
        await YAAM.moveChatFolderItem('chat', 'unpinned-new', deep);
        await YAAM.moveChatFolderItem('chat', 'unpinned-old', b);
        fixture.make('normal-recent', 40); await YAAM.moveChatFolderItem('chat', 'normal-recent', c);
        fixture.make('root-pinned', 1, true); fixture.make('root-normal', 50);
        fixture.folderState.folders.find(folder => folder.id === empty).createdAt = '2099-01-01T00:00:00.000Z';
        fixture.data.chats['pinned-old'].updatedAt = '2099-01-01T00:00:00.000Z';
        fixture.level = parent => {
          const container = parent ? document.querySelector('.chat-history-folder[data-folder-id="' + parent + '"] > .chat-history-folder-children')
            : document.getElementById('chat-history-list');
          return [...container.children].map(node => node.dataset.chatId || node.dataset.folderId);
        };
        await fixture.refresh();
        const initial = fixture.level(''), nested = fixture.level(z);
        const saved = JSON.parse(JSON.stringify(fixture.data.chats)), savedFolders = JSON.parse(JSON.stringify(fixture.folderState));
        await YAAM.renameChatFolder(b, 'A renamed old folder');
        await YAAM.setChatFolderAvatar(b, '🧠');
        await YAAM.setChatFolderExpanded(b, false);
        await fixture.refresh();
        const metadata = fixture.level('');
        await YAAM.moveChatFolderItem('chat', 'unpinned-new', a);
        await fixture.refresh();
        const moved = fixture.level(''), movedNested = fixture.level(z);
        await YAAM.deleteChat('unpinned-new');
        await fixture.refresh();
        return { a, z, b, c, empty, older, newer, initial, nested, metadata, moved, movedNested,
          deleted: fixture.level(''), saved, savedFolders };
      })()`);
      const { a, z, b, c, empty, older, newer } = result;
      assert.deepEqual(result.initial, ['root-pinned', z, a, 'root-normal', c, b, empty]);
      assert.deepEqual(result.nested, [newer, older]);
      assert.deepEqual(result.metadata, result.initial);
      assert.deepEqual(result.moved, ['root-pinned', a, z, 'root-normal', c, b, empty]);
      assert.deepEqual(result.movedNested, [older, newer]);
      assert.deepEqual(result.deleted, result.initial);
      await loadFixture(theme, result.saved, result.savedFolders);
      assert.deepEqual(await page(`[...document.getElementById('chat-history-list').children].map(node => node.dataset.chatId || node.dataset.folderId)`), result.initial);
      assert.equal(await page(`document.querySelector('.chat-history-folder[data-folder-id="${z}"]').classList.contains('is-collapsed')`), true);
    });

    await test(theme, 'only received replies reorder ancestor folders even when global chat order cannot change', async () => {
      const result = await page(`(async () => {
        const a = (await YAAM.createChatFolder('Alpha')).folder.id;
        const z = (await YAAM.createChatFolder('Zulu')).folder.id;
        const child = (await YAAM.createChatFolder('Nested', z)).folder.id;
        const deep = (await YAAM.createChatFolder('Deep', child)).folder.id;
        await YAAM.moveChatFolderItem('chat', 'pinned-old', deep);
        await YAAM.moveChatFolderItem('chat', 'unpinned-new', a);
        fixture.data.chats['pinned-new'].pinned = false;
        const order = () => [...document.querySelectorAll('#chat-history-list > .chat-history-folder')].map(node => node.dataset.folderId);
        await fixture.refresh();
        const initial = order();
        await fixture.open('pinned-old');
        await YAAM.setChatFolderExpanded(z, false); await fixture.refresh();
        const first = fixture.data.calls.length;
        fixture.enter('Synthetic message in the deepest folder');
        await fixture.until(() => fixture.data.calls.length === first + 1 && order()[0] === a);
        const sent = order();
        await fixture.open('unpinned-new');
        fixture.enter('Synthetic message in the other folder');
        await fixture.until(() => fixture.data.calls.length === first + 2 && order()[0] === a);
        const otherSent = order();
        fixture.emit(first, 'Synthetic partial reply');
        await fixture.settle();
        const streaming = order();
        fixture.finish(first, 'Synthetic received reply in the deep folder');
        await fixture.until(() => !YAAMChat.forConversation('pinned-old').isRunning && order()[0] === z);
        const received = order();
        fixture.finish(first + 1, 'Synthetic later reply in the other folder');
        await fixture.until(() => !YAAMChat.active().isRunning && order()[0] === a);
        await YAAMChat.flushPendingState();
        await fixture.refresh();
        return { a, z, initial, sent, otherSent, streaming, received, later: order(),
          collapsed: document.querySelector('.chat-history-folder[data-folder-id="' + z + '"]').classList.contains('is-collapsed') };
      })()`);
      assert.deepEqual(result.initial, [result.a, result.z]);
      assert.deepEqual(result.sent, result.initial);
      assert.deepEqual(result.otherSent, result.initial);
      assert.deepEqual(result.streaming, result.otherSent);
      assert.deepEqual(result.received, [result.z, result.a]);
      assert.deepEqual(result.later, result.initial);
      assert.equal(result.collapsed, true);
    });

    await test(theme, 'history total updates when the last chat is deleted and the first chat is saved', async () => {
      const counts = await page(`(async () => {
        const total = document.getElementById('chat-history-total-count');
        const parent = (await YAAM.createChatFolder('Parent')).folder.id;
        const child = (await YAAM.createChatFolder('Child', parent)).folder.id;
        await YAAM.moveChatFolderItem('chat', 'pinned-old', parent);
        await YAAM.moveChatFolderItem('chat', 'pinned-new', child);
        await fixture.refresh();
        const counts = () => [total.value, fixture.folderCount(parent), fixture.folderCount(child)];
        const initial = counts();
        await fixture.select(fixture.order());
        fixture.bulk().click();
        await fixture.until(() => fixture.order().length === 0);
        const empty = counts();
        const id = await fixture.newChat();
        fixture.input('First saved chat');
        await fixture.until(() => fixture.row(id));
        return [initial, empty, counts()];
      })()`);
      assert.deepEqual(counts, [['4', '0/2', '0/1'], ['0', '0/0', '0/0'], ['1', '0/0', '0/0']]);
    });

    await test(theme, 'running indicators reach every ancestor until the last descendant stops', async () => {
      const result = await page(`(async () => {
        const root = (await YAAM.createChatFolder('Root')).folder.id;
        const child = (await YAAM.createChatFolder('Child', root)).folder.id;
        const deep = (await YAAM.createChatFolder('Deep', child)).folder.id;
        const sibling = (await YAAM.createChatFolder('Sibling', root)).folder.id;
        const empty = (await YAAM.createChatFolder('Empty')).folder.id;
        const ids = [root, child, deep, sibling, empty];
        const row = fixture.folderRow;
        const badge = document.getElementById('chat-history-running-count');
        const status = () => ({ folders: ids.map(fixture.folderCount), count: badge.value });
        await YAAM.moveChatFolderItem('chat', 'pinned-old', deep);
        await YAAM.moveChatFolderItem('chat', 'unpinned-old', deep);
        await YAAM.moveChatFolderItem('chat', 'unpinned-new', sibling);
        await fixture.refresh();
        const idle = status();
        await fixture.open('pinned-old');
        const first = fixture.data.calls.length;
        fixture.enter('Synthetic deep response');
        await fixture.until(() => fixture.data.calls.length === first + 1);
        await fixture.settle();
        const started = status();
        const folderBadge = row(root).querySelector('.chat-history-running-count');
        const dot = getComputedStyle(folderBadge, '::before');
        const chatDot = getComputedStyle(fixture.row('pinned-old').querySelector('.chat-history-running'));
        const badgeDot = getComputedStyle(badge, '::before');
        const pulse = { badge: badgeDot.animation, chat: chatDot.animation, name: badgeDot.animationName,
          reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches };
        const style = { display: dot.display, color: dot.backgroundColor, chatColor: chatDot.backgroundColor,
          width: dot.width, chatWidth: chatDot.width, animation: dot.animationName, chatAnimation: chatDot.animationName };
        const label = row(root).querySelector('.chat-history-folder-open').getAttribute('aria-label');
        await YAAM.setChatFolderExpanded(root, false);
        await YAAM.setChatFolderExpanded(child, false);
        await fixture.refresh();
        const pinLeft = row(root).querySelector('.chat-history-pin').getBoundingClientRect().left;
        const nameRight = row(root).querySelector('.chat-history-folder-name').getBoundingClientRect().right;
        const totalRight = row(root).querySelector('.chat-history-folder-total').getBoundingClientRect().right;
        const collapsed = { status: status(), visible: folderBadge.checkVisibility(),
          besidePin: nameRight <= folderBadge.getBoundingClientRect().left && totalRight <= pinLeft,
          chatVisible: fixture.row('pinned-old').checkVisibility() };
        await fixture.open('unpinned-old');
        fixture.enter('Synthetic concurrent deep response');
        await fixture.until(() => fixture.data.calls.length === first + 2);
        const total = document.getElementById('chat-history-total-count');
        const pair = { count: badge.value, total: total.value, visible: badge.checkVisibility() && total.checkVisibility(), active: badge.classList.contains('is-running') };
        await fixture.open('unpinned-new');
        fixture.enter('Synthetic sibling response');
        await fixture.until(() => fixture.data.calls.length === first + 3);
        fixture.emit(first, 'Synthetic streamed update');
        await fixture.settle();
        const concurrent = status();
        fixture.finish(first, 'First complete');
        await fixture.until(() => !YAAMChat.forConversation('pinned-old').isRunning);
        await fixture.settle();
        const oneDeepLeft = status();
        fixture.finish(first + 1, 'Second complete');
        await fixture.until(() => !YAAMChat.forConversation('unpinned-old').isRunning);
        await fixture.settle();
        const siblingLeft = status();
        document.getElementById('chat-send').click();
        await fixture.until(() => !YAAMChat.active().isRunning);
        await fixture.settle();
        return { idle, started, style, pulse, label, collapsed, pair, concurrent, oneDeepLeft, siblingLeft, stopped: status(),
          stoppedPulse: getComputedStyle(badge, '::before').animationName,
          stoppedActive: badge.classList.contains('is-running'),
          stoppedLabel: row(root).querySelector('.chat-history-folder-open').getAttribute('aria-label'),
          stoppedFolderPulse: getComputedStyle(folderBadge, '::before').animationName,
          stoppedFolderColor: getComputedStyle(folderBadge, '::before').backgroundColor,
          idleBadgeColor: getComputedStyle(badge, '::before').backgroundColor };
      })()`);
      assert.deepEqual(result.idle, { folders: ['0/3', '0/2', '0/2', '0/1', '0/0'], count: '0' });
      assert.deepEqual(result.started, { folders: ['1/3', '1/2', '1/2', '0/1', '0/0'], count: '1' });
      assert.equal(result.style.display, 'block');
      assert.equal(result.style.color, result.style.chatColor);
      assert.equal(result.style.width, result.style.chatWidth);
      assert.equal(result.style.animation, result.style.chatAnimation);
      assert.equal(result.pulse.badge, result.pulse.chat);
      assert.equal(result.pulse.name, result.pulse.reducedMotion ? 'none' : 'chat-history-pulse');
      assert.equal(result.stoppedPulse, 'none');
      assert.equal(result.label, 'Root · Chats responding: 1 · Total chats: 3');
      assert.deepEqual(result.collapsed, { status: result.started, visible: true, besidePin: true, chatVisible: false });
      assert.deepEqual(result.pair, { count: '2', total: '4', visible: true, active: true });
      assert.deepEqual(result.concurrent, { folders: ['3/3', '2/2', '2/2', '1/1', '0/0'], count: '3' });
      assert.deepEqual(result.oneDeepLeft, { folders: ['2/3', '1/2', '1/2', '1/1', '0/0'], count: '2' });
      assert.deepEqual(result.siblingLeft, { folders: ['1/3', '0/2', '0/2', '1/1', '0/0'], count: '1' });
      assert.deepEqual(result.stopped, result.idle);
      assert.equal(result.stoppedActive, false);
      assert.equal(result.stoppedLabel, 'Root · Unread reply · Chats responding: 0 · Total chats: 3');
      assert.equal(result.stoppedFolderPulse, 'none');
      assert.equal(result.stoppedFolderColor, result.idleBadgeColor);
    });

    await test(theme, 'running indicators follow moves and search-hidden chats and clear after failure', async () => {
      const result = await page(`(async () => {
        const a = (await YAAM.createChatFolder('Alpha')).folder.id;
        const b = (await YAAM.createChatFolder('Beta')).folder.id;
        const child = (await YAAM.createChatFolder('Child', a)).folder.id;
        const deep = (await YAAM.createChatFolder('Deep', child)).folder.id;
        const ids = [a, b, child, deep];
        const row = fixture.folderRow;
        const counts = () => ids.map(fixture.folderCount);
        await YAAM.moveChatFolderItem('chat', 'pinned-old', deep);
        await YAAM.moveChatFolderItem('chat', 'pinned-new', deep);
        await YAAM.moveChatFolderItem('chat', 'unpinned-old', b);
        await fixture.refresh();
        await fixture.open('pinned-old');
        const index = fixture.data.calls.length;
        fixture.enter('Synthetic moving response');
        await fixture.until(() => fixture.data.calls.length === index + 1);
        YAAM.searchChatHistory = async payload => ({ ok: true, requestId: payload.requestId, ids: ['pinned-new'], done: true });
        const input = document.getElementById('chat-history-search-input');
        input.value = 'Synthetic pinned-new'; input.dispatchEvent(new Event('input', { bubbles: true }));
        await fixture.until(() => document.getElementById('chat-history-list').getAttribute('aria-busy') === 'false');
        const badge = document.getElementById('chat-history-running-count');
        const filtered = { folders: counts(), count: badge.value, total: document.getElementById('chat-history-total-count').value, runningHidden: fixture.row('pinned-old').hidden,
          ancestorVisible: row(a).querySelector('.chat-history-running-count').checkVisibility() };
        document.getElementById('chat-history-search-clear').click();
        await YAAM.moveChatFolderItem('folder', child, b);
        await fixture.refresh();
        const movedFolder = counts();
        await YAAM.moveChatFolderItem('chat', 'pinned-old', '');
        await fixture.refresh();
        const rootChat = { folders: counts(), running: fixture.row('pinned-old').classList.contains('is-running') };
        await YAAM.moveChatFolderItem('chat', 'pinned-old', deep);
        await fixture.refresh();
        const movedBack = counts();
        await YAAM.deleteChatFolder(deep);
        await fixture.refresh();
        const deletedFolder = counts();
        fixture.finish(index, 'Synthetic execution failure', { ok: false, errorKey: 'Execution failed.' });
        await fixture.until(() => !YAAMChat.active().isRunning);
        await fixture.settle();
        return { filtered, movedFolder, rootChat, movedBack, deletedFolder, failed: counts(), failedCount: badge.value,
          chatFailed: fixture.row('pinned-old').classList.contains('is-error') };
      })()`);
      assert.deepEqual(result.filtered, { folders: ['1/2', '0/1', '1/2', '1/2'], count: '1', total: '4', runningHidden: true, ancestorVisible: true });
      assert.deepEqual(result.movedFolder, ['0/0', '1/3', '1/2', '1/2']);
      assert.deepEqual(result.rootChat, { folders: ['0/0', '0/2', '0/1', '0/1'], running: true });
      assert.deepEqual(result.movedBack, result.movedFolder);
      assert.deepEqual(result.deletedFolder, ['0/0', '1/3', '1/2', null]);
      assert.deepEqual(result.failed, ['0/0', '0/3', '0/2', null]);
      assert.equal(result.failedCount, '0');
      assert.equal(result.chatFailed, true);
    });

    await test(theme, 'opening a folder survives a history refresh started before the click', async () => {
      const state = await page(`(async () => {
        const id = (await YAAM.createChatFolder('OK PREVIEW')).folder.id;
        await YAAM.setChatFolderPinned(id, true);
        await YAAM.moveChatFolderItem('chat', 'pinned-old', id);
        await YAAM.setChatFolderExpanded(id, false);
        await fixture.refresh();
        const title = fixture.folderRow(id).querySelector('.chat-history-folder-open');
        const toggle = fixture.folderRow(id).querySelector('.chat-history-folder-toggle');
        const child = fixture.row('pinned-old');
        const snapshot = () => [toggle.getAttribute('aria-expanded'), child.checkVisibility()];
        const before = snapshot();

        // The folder list is ready, while the rest of the same refresh is still loading.
        const listChats = YAAM.listChats;
        const gate = Promise.withResolvers();
        YAAM.listChats = async () => { const result = await listChats(); await gate.promise; return result; };
        fixture.data.chats['unpinned-new'].title = 'Updated during expansion';
        YAAMChat.show();
        await Promise.resolve();
        title.click();
        const clicked = snapshot();
        await fixture.until(() => fixture.folderState.folders.find(f => f.id === id).expanded);
        gate.resolve();
        await fixture.until(() => fixture.row('unpinned-new').querySelector('.chat-history-title').textContent === 'Updated during expansion');
        const refreshed = snapshot();
        YAAM.listChats = listChats;
        await fixture.refresh();
        await fixture.open('pinned-old');
        const selected = [...document.querySelectorAll('.chat-history-item.is-current')].map(row => row.dataset.chatId);
        toggle.click();
        await fixture.until(() => !fixture.folderState.folders.find(f => f.id === id).expanded);
        await fixture.refresh();
        return { before, clicked, refreshed, selected, closed: snapshot() };
      })()`);
      assert.deepEqual(state, { before: ['false', false], clicked: ['true', true], refreshed: ['true', true],
        selected: ['pinned-old'], closed: ['false', false] });
    });

    await test(theme, 'folder pins order whole trees after equally pinned chats at every level', async () => {
      const result = await page(`(async () => {
        const a = (await YAAM.createChatFolder('Alpha')).folder.id;
        const z = (await YAAM.createChatFolder('Zulu')).folder.id;
        const child = (await YAAM.createChatFolder('Child', z)).folder.id;
        const empty = (await YAAM.createChatFolder('Empty', z)).folder.id;
        await YAAM.moveChatFolderItem('chat', 'unpinned-old', z);
        await YAAM.moveChatFolderItem('chat', 'pinned-old', z);
        await YAAM.setChatFolderPinned(child, true);
        await fixture.refresh();
        const block = id => document.querySelector('.chat-history-folder[data-folder-id="' + id + '"]');
        const button = id => block(id).querySelector('.chat-history-folder-row .chat-history-pin');
        const order = parent => [...parent.children].map(node => node.dataset.chatId || node.querySelector('.chat-history-folder-name')?.textContent);
        const root = document.getElementById('chat-history-list');
        const before = order(root);
        const stored = JSON.stringify(fixture.data.chats);
        const active = YAAMChat.active().id;
        button(z).focus(); button(z).click();
        await fixture.until(() => button(z).getAttribute('aria-pressed') === 'true' && !button(z).disabled);
        const pinned = order(root);
        const nested = order(block(z).querySelector('.chat-history-folder-children'));
        const focused = document.activeElement === button(z);
        const label = button(z).getAttribute('aria-label');
        const pinColor = getComputedStyle(button(z)).color;
        const normalColor = getComputedStyle(button(a)).color;
        block(z).querySelector('.chat-history-folder-toggle').click();
        await fixture.settle();
        block(z).querySelector('.chat-history-folder-row').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
        const menuPin = document.querySelector('[data-history-action="pin"]');
        const menuLabel = menuPin.textContent.trim();
        menuPin.click();
        await fixture.until(() => button(z).getAttribute('aria-pressed') === 'false' && !button(z).disabled);
        const unpinned = order(root);
        const collapsed = block(z).classList.contains('is-collapsed');
        return { before, pinned, nested, focused, label, menuLabel, differentColor: pinColor !== normalColor,
          unpinned, collapsed, childPinned: button(child).getAttribute('aria-pressed'),
          parent: fixture.folderState.folders.find(folder => folder.id === child).parentId === z,
          sameChats: JSON.stringify(fixture.data.chats) === stored, sameActive: active === YAAMChat.active().id,
          calls: fixture.folderPinCalls.map(call => call.pinned) };
      })()`);
      assert.deepEqual(result.before, ['pinned-new', 'unpinned-new', 'Zulu', 'Alpha']);
      assert.deepEqual(result.pinned, ['pinned-new', 'Zulu', 'unpinned-new', 'Alpha']);
      assert.deepEqual(result.nested, ['pinned-old', 'Child', 'unpinned-old', 'Empty']);
      assert.deepEqual(result.unpinned, result.before);
      assert.equal(result.label, 'Unpin folder'); assert.equal(result.menuLabel, 'Unpin');
      for (const key of ['focused', 'collapsed', 'parent', 'sameChats', 'sameActive', 'differentColor']) assert.equal(result[key], true, key);
      assert.equal(result.childPinned, 'true');
      assert.deepEqual(result.calls, [true, true, false]);
    });

    await test(theme, 'chat context menu matches folders and acts on the clicked chat', async () => {
      const point = await page(`(() => {
        const rect = fixture.row('pinned-new').querySelector('.chat-history-title').getBoundingClientRect();
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      })()`);
      for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'right', clickCount: 1 });
      await page(`fixture.until(() => document.getElementById('chat-history-menu').checkVisibility())`);
      const result = await page(`(async () => {
        const parent = (await YAAM.createChatFolder('Parent')).folder.id;
        const child = (await YAAM.createChatFolder('Child', parent)).folder.id;
        const id = 'unpinned-old';
        fixture.data.chats[id].identifierLabel = 'Example';
        await YAAM.moveChatFolderItem('chat', id, child);
        await fixture.refresh();
        await fixture.open('unpinned-new');
        const menu = document.getElementById('chat-history-menu');
        const open = node => {
          node.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, button: 2, clientX: 60, clientY: 100}));
          return [...menu.querySelectorAll('button')].filter(button => button.checkVisibility()).map(button => button.textContent.trim());
        };
        const click = action => menu.querySelector('[data-history-action="' + action + '"]').click();
        const title = () => fixture.row(id).querySelector('.chat-history-title');
        const root = open(fixture.row('pinned-new').querySelector('.chat-history-avatar'));
        const folder = open(fixture.folderRow(child).querySelector('.chat-history-folder-name'));
        const nested = open(title());
        click('pin');
        await fixture.until(() => fixture.row(id).classList.contains('is-pinned') && !fixture.row(id).querySelector('.chat-history-pin').disabled);
        const pinned = open(title());
        click('pin');
        await fixture.until(() => !fixture.row(id).classList.contains('is-pinned'));
        open(title()); click('rename');
        const input = document.getElementById('chat-rename-input');
        const original = input.value;
        input.value = 'Renamed in menu';
        document.getElementById('chat-rename-form').requestSubmit();
        await fixture.until(() => title().textContent === 'Renamed in menu' && !document.getElementById('chat-rename-dialog').open);
        fixture.confirmAnswer = false;
        open(title()); click('delete');
        await fixture.settle();
        const cancelled = !!fixture.row(id) && fixture.deleteCalls.length === 0;
        fixture.confirmAnswer = true;
        open(title()); click('delete');
        await fixture.until(() => !fixture.row(id));
        return { folder, root, nested, pinned, original, cancelled, deletes: fixture.deleteCalls,
          confirmations: fixture.data.confirms, parents: fixture.folderState.folders.map(f => f.name),
          remaining: fixture.order().sort(), active: YAAMChat.active().id };
      })()`);
      assert.deepEqual(result.folder, ['Pin', 'Rename', 'Delete']);
      assert.deepEqual(result.nested, result.folder);
      assert.deepEqual(result.root, ['Unpin', 'Rename', 'Delete']);
      assert.deepEqual(result.pinned, result.root);
      assert.equal(result.original, 'Synthetic unpinned-old');
      assert.equal(result.cancelled, true);
      assert.deepEqual(result.deletes, ['unpinned-old']);
      assert.deepEqual(result.confirmations, Array(2).fill(['Delete', 'Delete this chat?']));
      assert.deepEqual(result.parents.sort(), ['Child', 'Parent']);
      assert.deepEqual(result.remaining, ['pinned-new', 'pinned-old', 'unpinned-new']);
      assert.equal(result.active, 'unpinned-new');
    });

    await test(theme, 'folder pin failure keeps the order and pending clicks save only once', async () => {
      const result = await page(`(async () => {
        const id = (await YAAM.createChatFolder('Failure')).folder.id;
        await fixture.refresh();
        const button = () => document.querySelector('.chat-history-folder-row[data-folder-id="' + id + '"] .chat-history-pin');
        const order = () => [...document.getElementById('chat-history-list').children].map(node => node.dataset.chatId || node.dataset.folderId);
        const before = order();
        fixture.holdFolderPins = true; fixture.failFolderPin = true;
        button().click(); button().click();
        await fixture.until(() => fixture.pendingFolderPins.length === 1);
        const pending = { disabled: button().disabled, calls: fixture.folderPinCalls.length, order: order() };
        fixture.pendingFolderPins.shift()();
        await fixture.until(() => !button().disabled);
        const failed = { pressed: button().getAttribute('aria-pressed'), order: order(), error: document.querySelector('.chat-error')?.textContent || '' };
        fixture.holdFolderPins = false; fixture.failFolderPin = false;
        button().click();
        await fixture.until(() => button().getAttribute('aria-pressed') === 'true' && !button().disabled);
        return { before, pending, failed, retried: fixture.folderPinCalls.length };
      })()`);
      assert.equal(result.pending.disabled, true); assert.equal(result.pending.calls, 1);
      assert.deepEqual(result.pending.order, result.before); assert.deepEqual(result.failed.order, result.before);
      assert.equal(result.failed.pressed, 'false'); assert.equal(result.retried, 2);
      assert.match(result.failed.error, /Could not save the folder/);
    });

    await test(theme, 'mixed selection removes nested and empty folders after one confirmation', async () => {
      const result = await page(`(async () => {
        const top = (await YAAM.createChatFolder('Same')).folder.id;
        const child = (await YAAM.createChatFolder('Same', top)).folder.id;
        const empty = (await YAAM.createChatFolder('Empty')).folder.id;
        await YAAM.moveChatFolderItem('chat', 'unpinned-old', child);
        await fixture.refresh();
        document.getElementById('chat-history-select').click();
        fixture.folderRow(top).querySelector('input').click();
        fixture.folderRow(empty).querySelector('input').click();
        fixture.row('pinned-new').querySelector('input').click();
        await fixture.settle();
        fixture.confirmAnswer = false;
        fixture.bulk().click(); await fixture.settle();
        const cancelled = !fixture.deleteCalls.length && fixture.folderRow(empty).querySelector('input').checked;
        fixture.confirmAnswer = true;
        fixture.bulk().click();
        await fixture.until(() => !fixture.folderRow(top) && !fixture.folderRow(empty) && fixture.bulk().hidden);
        return {cancelled, calls: fixture.deleteCalls.sort(), folders: fixture.folderState.folders.length,
          left: fixture.order(), confirmations: fixture.data.confirms.length};
      })()`);
      assert.deepEqual(result, {cancelled:true, calls:['pinned-new','unpinned-old'], folders:0,
        left:['pinned-old','unpinned-new'], confirmations:2});
    });

    await test(theme, 'folders nest chats, select them recursively, and new chat is an icon', async () => {
      const result = await page(`(async () => {
        const button = document.getElementById('chat-new');
        const folderButton = document.getElementById('chat-new-folder');
        const icon = button.querySelector('.chat-new-icon');
        const folderIcon = folderButton.querySelector('.chat-new-folder-icon');
        const mask = node => getComputedStyle(node).maskImage || getComputedStyle(node).webkitMaskImage || '';
        const header = {
          label: Boolean(button.querySelector('.chat-new-label')),
          aria: button.getAttribute('aria-label'),
          iconWidth: icon.getBoundingClientRect().width,
          iconMask: mask(icon),
          folderAria: folderButton.getAttribute('aria-label'),
          folderMask: mask(folderIcon),
        };
        const names = () => [...document.querySelectorAll('#chat-history-list > .chat-history-folder > .chat-history-folder-row .chat-history-folder-name')].map(node => node.textContent);
        folderButton.click();
        const dialog = document.getElementById('chat-folder-dialog');
        await fixture.until(() => dialog.open);
        document.getElementById('chat-folder-name').value = 'Alpha';
        document.getElementById('chat-folder-form').requestSubmit();
        await fixture.until(() => !dialog.open && names().includes('Alpha'));
        const createdEmpty = document.querySelector('#chat-history-list > .chat-history-folder > .chat-history-folder-children').childElementCount;
        const rootOrder = fixture.order();
        const alphaRow = document.querySelector('#chat-history-list > .chat-history-folder > .chat-history-folder-row');
        const rect = alphaRow.getBoundingClientRect();
        alphaRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 12, clientY: rect.top + 8 }));
        const menu = document.getElementById('chat-history-menu');
        const actions = [...menu.querySelectorAll('[data-history-action]')].filter(item => !item.classList.contains('hidden')).map(item => item.dataset.historyAction);
        document.getElementById('chat-history-list').dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true}));
        const backgroundActions = [...menu.querySelectorAll('[data-history-action]')].filter(item => item.checkVisibility()).map(item => item.dataset.historyAction);
        menu.querySelector('[data-history-action="create"]').click();
        await fixture.until(() => dialog.open);
        document.getElementById('chat-folder-name').value = 'Nested';
        document.getElementById('chat-folder-form').requestSubmit();
        await fixture.until(() => !dialog.open && names().includes('Nested'));
        const drag = (source, target) => {
          const dataTransfer = new DataTransfer();
          source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
          const box = target.getBoundingClientRect();
          target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer, clientX: box.left + 8, clientY: box.top + 8 }));
          target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer, clientX: box.left + 8, clientY: box.top + 8 }));
          source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
        };
        const nestedName = [...document.querySelectorAll('.chat-history-folder-name')].find(node => node.textContent === 'Nested');
        drag(nestedName.closest('.chat-history-folder-open'), alphaRow);
        await fixture.until(() => document.querySelector('#chat-history-list > .chat-history-folder .chat-history-folder'));
        drag(fixture.row('unpinned-old').querySelector('.chat-history-open'), document.querySelector('#chat-history-list .chat-history-folder .chat-history-folder > .chat-history-folder-row'));
        await fixture.until(() => document.querySelector('#chat-history-list .chat-history-folder .chat-history-folder [data-chat-id="unpinned-old"]'));
        drag(fixture.row('pinned-new').querySelector('.chat-history-open'), document.querySelector('#chat-history-list > .chat-history-folder > .chat-history-folder-row'));
        await fixture.until(() => document.querySelector('#chat-history-list > .chat-history-folder > .chat-history-folder-children > [data-chat-id="pinned-new"]'));
        const alphaBefore = fixture.folderState.folders.find(folder => folder.name === 'Alpha').parentId;
        drag(document.querySelector('#chat-history-list > .chat-history-folder > .chat-history-folder-row .chat-history-folder-open'), document.querySelector('#chat-history-list .chat-history-folder .chat-history-folder > .chat-history-folder-row'));
        await fixture.settle();
        const alphaAfter = fixture.folderState.folders.find(folder => folder.name === 'Alpha').parentId;
        document.getElementById('chat-history-select').click();
        document.querySelector('#chat-history-list > .chat-history-folder > .chat-history-folder-row .chat-history-check').click();
        await fixture.settle();
        const selected = fixture.selected().slice().sort();
        document.getElementById('chat-history-select').click();
        drag(document.querySelector('#chat-history-list .chat-history-folder .chat-history-folder .chat-history-folder-open'), document.getElementById('chat-history-list'));
        await fixture.until(() => names().includes('Nested'));
        const nestedRow = [...document.querySelectorAll('#chat-history-list > .chat-history-folder > .chat-history-folder-row')].find(row => row.querySelector('.chat-history-folder-name').textContent === 'Alpha');
        nestedRow.querySelector('.chat-history-rename').click();
        await fixture.until(() => dialog.open);
        document.getElementById('chat-folder-name').value = 'Beta';
        document.getElementById('chat-folder-form').requestSubmit();
        await fixture.until(() => !dialog.open && names().includes('Beta'));
        document.querySelector('#chat-history-list > .chat-history-folder > .chat-history-folder-row .chat-history-avatar').click();
        await fixture.until(() => document.querySelector('.chat-avatar-dialog[open]'));
        const avatarTitle = document.querySelector('.chat-avatar-dialog[open] .chat-avatar-heading').textContent;
        document.querySelector('.chat-avatar-dialog[open] .chat-avatar-choice[data-emoji="🧠"]').click();
        await fixture.until(() => !document.querySelector('.chat-avatar-dialog[open]') && document.querySelector('#chat-history-list > .chat-history-folder > .chat-history-folder-row .chat-history-avatar').textContent === '🧠');
        const nested = [...document.querySelectorAll('#chat-history-list > .chat-history-folder > .chat-history-folder-row')].find(row => row.querySelector('.chat-history-folder-name').textContent === 'Nested');
        nested.querySelector('.chat-history-delete').click();
        await fixture.until(() => !names().includes('Nested') && !fixture.row('unpinned-old'));
        await fixture.settle();
        return { header, createdEmpty, rootOrder, actions, backgroundActions, menuHidden: menu.classList.contains('hidden'), alphaBefore, alphaAfter, selected,
          avatarTitle, avatar: document.querySelector('#chat-history-list > .chat-history-folder .chat-history-avatar').textContent,
          order: fixture.order(), confirms: fixture.data.confirms.slice(-1), rootNames: names() };
      })()`);
      assert.equal(result.header.label, false);
      assert.equal(result.header.aria, 'New chat');
      assert.ok(result.header.iconWidth > 0);
      assert.match(result.header.iconMask, /add-to-chat\.png/);
      assert.equal(result.header.folderAria, 'New folder');
      assert.match(result.header.folderMask, /add-folder\.png/);
      assert.equal(result.createdEmpty, 0);
      assert.deepEqual(result.rootOrder, ['pinned-new', 'pinned-old', 'unpinned-new', 'unpinned-old']);
      assert.deepEqual(result.actions, ['pin', 'rename', 'delete']);
      assert.deepEqual(result.backgroundActions, ['create']);
      assert.equal(result.menuHidden, true);
      assert.equal(result.alphaBefore, '');
      assert.equal(result.alphaAfter, '');
      assert.deepEqual(result.selected, ['pinned-new', 'unpinned-old']);
      assert.equal(result.avatarTitle, 'Folder avatar');
      assert.equal(result.avatar, '🧠');
      assert.deepEqual(result.rootNames, ['Beta']);
      assert.deepEqual(result.order, ['pinned-old', 'unpinned-new', 'pinned-new']);
      assert.deepEqual(result.confirms, [['Delete', 'Delete the selected folders and all their contents, including chats?']]);
    });
  }
  assert.deepEqual(networkRequests, [], 'the offline fixture makes no network requests');
  process.stdout.write(`RESULT ${total - failures.length}/${total} tests passed\n`);
  win.destroy(); stopContentRenderer(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(failures.length ? 1 : 0);
}
main().catch(error => {
  process.stderr.write(error.stack + '\n');
  if (win && !win.isDestroyed()) win.destroy();
  stopContentRenderer(); fs.rmSync(scratch, { recursive: true, force: true }); app.exit(1);
});
