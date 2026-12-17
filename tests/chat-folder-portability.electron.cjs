/* Real main/preload/history in isolated YAAM processes. No user projects,
 * profiles, provider CLIs or network are used. Run:
 * node_modules/.bin/electron tests/chat-folder-portability.electron.cjs
 * YAAM_CODE_TMPDIR selects the scratch parent; failed fixtures are retained.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app } = require('electron');
const { FILE_NAME } = require('../src/main/chat-folders');
const phase = process.env.YAAM_FOLDER_TEST_PHASE;
const stamp = '2026-09-24T12:00:00.000Z';
const rootId = 'folder-0000000000000001';
const childId = 'folder-0000000000000002';
const emptyId = 'folder-0000000000000003';
const chatIds = ['chat-folder-one', 'chat-folder-two'];
const folderState = {
  version: 1,
  folders: [
    { id: rootId, name: 'Lavoro', parentId: '', avatarEmoji: '💼', createdAt: stamp, expanded: true },
    { id: childId, name: 'Città', parentId: rootId, avatarEmoji: '🧠', createdAt: stamp, expanded: false },
    { id: emptyId, name: 'Vuota', parentId: '', avatarEmoji: '📁', createdAt: stamp, expanded: true },
  ],
  placements: { [chatIds[0]]: childId },
};
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function seed(project) {
  // All phases reuse a scratch path, so launch() leaves project creation to the source.
  require('../src/main/engine-service').callSync('project.create', { root: project });
  const dir = path.join(project, 'YAAM-data', 'chats');
  for (const [index, id] of chatIds.entries()) {
    fs.mkdirSync(path.join(dir, id), { recursive: true });
    fs.writeFileSync(path.join(dir, id, `${id}.json`), JSON.stringify({
      id, title: `Synthetic chat ${index}`, provider: 'openai', model: 'fixture', effort: '', permissionMode: 'ask',
      identifier: { word: 'skateboard', suffix: String(index + 1) }, identifierColor: '#7799bb',
      createdAt: stamp, updatedAt: stamp,
      messages: [{ role: 'user', content: `Synthetic message ${index}` }],
    }));
  }
  const metadata = path.join(project, 'YAAM-data', '.chat-metadata');
  fs.mkdirSync(metadata, {recursive: true});
  fs.writeFileSync(path.join(metadata, FILE_NAME), JSON.stringify(folderState));
}

async function runInstance() {
  const { launch } = require('./code-editor-app.cjs');
  const harness = launch({ reuse: process.env.YAAM_FOLDER_TEST_SCRATCH, language: 'it',
    connectors: { openai: 'connected' }, beforeMain({ project }) {
      const connectors = require('../src/shared/connectors');
      connectors.listProviderModels = async () => ({ ok: true, defaultModel: 'fixture', efforts: [],
        models: [{ id: 'fixture', label: 'Fixture', efforts: [] }] });
      connectors.listProviderUsage = async () => ({ ok: true });
      if (phase === 'source') seed(project);
    } });
  app.whenReady().then(() => require('electron').session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_details, callback) => callback({ cancel: true })));
  await harness.start();
  const { page, until } = harness;
  const index = path.join(harness.project, 'YAAM-data', '.chat-metadata', FILE_NAME);
  const expectedFile = path.join(harness.scratch, 'expected.json');
  const expected = phase === 'source' ? folderState : read(expectedFile);
  const listed = await page('YAAM.listChatFolders()');
  assert.deepEqual(listed, { ok: true, folders: expected.folders, placements: expected.placements });
  assert.deepEqual(read(index), expected);
  assert.equal(fs.existsSync(path.join(path.dirname(index), '.YAAM-chat-folders.json')), false);

  await until(() => page(`document.querySelectorAll('.chat-history-folder').length === ${expected.folders.length}
    && document.querySelectorAll('.chat-history-item').length === ${chatIds.length}`), 'restored history');
  const rendered = await page(`(() => ({
    folders: [...document.querySelectorAll('.chat-history-folder')].map(block => ({
      id: block.dataset.folderId,
      name: block.querySelector('.chat-history-folder-name').textContent,
      avatarEmoji: block.querySelector('.chat-history-avatar').textContent,
      parentId: block.parentElement.closest('.chat-history-folder')?.dataset.folderId || '',
      expanded: !block.classList.contains('is-collapsed'),
      pinned: block.querySelector('.chat-history-pin').getAttribute('aria-pressed') === 'true',
    })),
    placements: Object.fromEntries([...document.querySelectorAll('.chat-history-item')]
      .filter(row => row.dataset.parentFolder).map(row => [row.dataset.chatId, row.dataset.parentFolder])),
  }))()`);
  assert.deepEqual(rendered.folders.sort((a, b) => a.id.localeCompare(b.id)),
    expected.folders.map(({ createdAt, ...folder }) => ({ ...folder, pinned: folder.pinned === true })).sort((a, b) => a.id.localeCompare(b.id)));
  assert.deepEqual(rendered.placements, expected.placements);
  const chats = await page('YAAM.listChats()');
  assert.deepEqual(chats.chats.map(chat => chat.id).sort(), chatIds);
  for (const [n, id] of chatIds.entries()) {
    const loaded = await page(`YAAM.loadChat(${JSON.stringify(id)})`);
    assert.equal(loaded.ok, true);
    assert.deepEqual(loaded.chat.messages, [{ role: 'user', content: `Synthetic message ${n}` }]);
  }
  console.log(`PASS ${phase}: names, avatars, nested and empty folders, collapsed state, pins, memberships and transcripts`);

  if (phase === 'source') {
    const operations = [
      `YAAM.renameChatFolder('${childId}', 'Trasferimenti')`,
      `YAAM.setChatFolderAvatar('${childId}', '🚀')`,
      `YAAM.moveChatFolderItem('folder', '${emptyId}', '${rootId}')`,
      `YAAM.moveChatFolderItem('chat', '${chatIds[1]}', '${childId}')`,
      `YAAM.createChatFolder('Nuova vuota', '${emptyId}')`,
      `YAAM.setChatFolderExpanded('${rootId}', false)`,
      `YAAM.setChatFolderPinned('${rootId}', true)`,
      `YAAM.setChatFolderPinned('${childId}', true)`,
    ];
    for (const operation of operations) assert.equal((await page(operation)).ok, true, operation);
    const saved = await page('YAAM.listChatFolders()');
    assert.equal(saved.folders.length, 4);
    assert.equal(saved.folders.find(folder => folder.id === rootId).pinned, true);
    assert.equal(saved.folders.find(folder => folder.id === childId).pinned, true);
    assert.deepEqual(saved.placements, { [chatIds[0]]: childId, [chatIds[1]]: childId });
    assert.equal(saved.folders.find(folder => folder.id === childId).name, 'Trasferimenti');
    assert.equal(saved.folders.find(folder => folder.id === childId).avatarEmoji, '🚀');
    assert.equal(saved.folders.find(folder => folder.id === rootId).expanded, false);
    assert.equal(saved.folders.find(folder => folder.id === emptyId).parentId, rootId);
    assert.equal(saved.folders.find(folder => folder.name === 'Nuova vuota').parentId, emptyId);
    assert.deepEqual(read(index), { version: 1, folders: saved.folders, placements: saved.placements });
    fs.writeFileSync(expectedFile, JSON.stringify(read(index)));
    console.log('PASS source: edits through real preload/IPC are immediately saved in the visible index');
  } else if (phase === 'destination') {
    assert.equal((await page(`YAAM.renameChatFolder('${rootId}', 'Modificata sul secondo PC')`)).ok, true);
    fs.writeFileSync(expectedFile, JSON.stringify(read(index)));
    console.log('PASS destination: copied folders remain editable');
  }
  assert.deepEqual(harness.native.consoleErrors, []);
  app.exit(0);
}

function runPhase(name, scratch) {
  fs.mkdirSync(scratch, { recursive: true });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename], { cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, YAAM_FOLDER_TEST_PHASE: name, YAAM_FOLDER_TEST_SCRATCH: scratch },
      stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), 60000);
    child.stdout.on('data', chunk => process.stdout.write(chunk));
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${name} failed (${code}, ${signal}): ${stderr.slice(-4000)}`));
    });
  });
}

async function driver() {
  const scratch = fs.mkdtempSync(path.join(process.env.YAAM_CODE_TMPDIR || os.tmpdir(), 'YAAM-folder-portability-'));
  app.setPath('userData', path.join(scratch, 'driver-profile'));
  app.setPath('sessionData', path.join(scratch, 'driver-session'));
  app.dock?.hide();
  const source = path.join(scratch, 'first-computer');
  const destination = path.join(scratch, 'second-computer');
  try {
    await runPhase('source', source);
    const sourceIndex = path.join(source, 'project', 'YAAM-data', '.chat-metadata', FILE_NAME);
    const sourceBytes = fs.readFileSync(sourceIndex, 'utf8');
    fs.cpSync(path.join(source, 'project'), path.join(destination, 'project'), {
      recursive: true,
    });
    fs.copyFileSync(path.join(source, 'expected.json'), path.join(destination, 'expected.json'));
    assert.equal(fs.existsSync(path.join(destination, 'home')), false, 'no user profile is transferred');
    await runPhase('destination', destination);
    await runPhase('restart', destination);
    assert.equal(fs.readFileSync(sourceIndex, 'utf8'), sourceBytes, 'destination edits leave the source untouched');
    console.log('PASS project portability including chat metadata and without the user profile, then a second restart');
    fs.rmSync(scratch, { recursive: true, force: true });
    app.exit(0);
  } catch (error) {
    console.error(`FAIL ${error.stack}\nFixture retained: ${scratch}`);
    app.exit(1);
  }
}

(phase ? runInstance() : driver()).catch(error => { console.error(error.stack); app.exit(1); });
