const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createChatStorage } = require('../src/main/chat-storage');
const { createChatFolderStore } = require('../src/main/chat-folders');
const { chatFile } = require('../src/shared/project-layout');
const { executeChatAction, buildCatalog } = require('../src/main/chat-manage');
const { resolveOwnedChat, messageRequiresCreatorTag, FILE_NAME } = require('../src/main/chat-management-access');
const { createChatMessageBridge, ENV_URL, ENV_TOKEN } = require('../src/main/chat-message-bridge');

const selection = { provider: 'openai', model: 'test-model', effort: 'high' };
const formatIdentifier = value => typeof value === 'string' ? value : value.custom || value.word + (value.suffix === '1' ? '' : value.suffix || '');
async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yaam-management-policy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'YAAM-data', 'chats');
  await fs.mkdir(dir, { recursive: true });
  const storage = createChatStorage({ useWorker: false, getIdentifierWords: () => ['dolphin', 'turtle', 'pineapple', 'dog', 'cat', 'fox', 'lake', 'tree'], randomInt: () => 0 });
  const folders = createChatFolderStore();
  const deps = { dir, storage, folders, formatIdentifier, isConnected: () => true,
    listModels: async () => ({ ok: true, models: [{ id: 'test-model', efforts: ['high', 'low'] }] }),
    catalog: () => buildCatalog({ dir, formatIdentifier, readMetadata: async file => JSON.parse(await fs.readFile(file)), listFolders: () => folders.list(dir) }) };
  const act = (action, fields, auth = {}, actor = 'creator') => executeChatAction(deps, action, fields, actor,
    action === 'create_chat' ? { createChatAuthorized: true, userQuote: 'Crea una chat globale.', ...auth } : auth);
  const create = async title => (await act('create_chat', { title, ...selection })).result;
  const folder = async name => (await act('create_chat_folder', { name })).result;
  const userChat = async title => storage.createEmpty(dir, { title, ...selection });
  const userFolder = async name => (await folders.create(dir, name, '')).folder;
  return { root, dir, storage, folders, deps, act, create, folder, userChat, userFolder };
}

test('A/A.1: only the creator gets durable ownership; a renderer save cannot confer or remove it', async t => {
  const f = await setup(t), own = await f.create('Created'), user = await f.userChat('User');
  assert.equal(own.ownedByCaller, true);
  assert.equal((await resolveOwnedChat(f.dir, 'creator', own.id)).id, own.id);
  assert.equal(await resolveOwnedChat(f.dir, 'other', own.id), null);
  assert.equal(await resolveOwnedChat(f.dir, 'creator', user.id), null);
  const stored = JSON.parse(await fs.readFile(chatFile(f.dir, own.id)));
  await f.storage.save(f.dir, { ...stored, messages: [{ role: 'user', content: 'Hello' }], createdByChatId: 'other' });
  const result = await f.act('read_chat_messages', { chat: own.id });
  assert.equal(result.ok, true);
  assert.equal(result.result.entries[0].content, 'Hello');
  assert.equal((await f.act('read_chat_messages', { chat: own.id }, {}, 'other')).ok, false);
  assert.equal((await f.act('rename_chat', { chat: own.id, title: 'Forbidden', actor_chat_id: 'creator', _authorization: { chatIds: [own.id] } }, {}, 'other')).ok, false);
  const restarted = { ...f.deps, storage: createChatStorage({ useWorker: false }), folders: createChatFolderStore() };
  assert.equal((await executeChatAction(restarted, 'set_chat_pinned', { chat: own.id, pinned: true }, 'creator')).ok, true);
  const readAfterRestart = await executeChatAction(restarted, 'read_chat_messages', { chat: own.identifier }, 'creator');
  assert.equal(readAfterRestart.result.entries[0].content, 'Hello');
  const catalog = (await f.act('list_chats')).result;
  assert.equal(catalog.chats.find(c => c.id === own.id).ownedByCaller, true);
  assert.equal(catalog.chats.find(c => c.id === user.id).ownedByCaller, false);
});

test('B/C: every metadata and pin change on user or foreign LLM chats needs @', async t => {
  const f = await setup(t), user = await f.userChat('User'), own = await f.create('Other LLM');
  for (const chat of [user, own]) {
    for (const [action, fields] of [
      ['rename_chat', { chat: chat.id, title: 'Changed', avatar: '🌳' }],
      ['set_chat_settings', { chat: chat.id, ...selection, effort: 'low' }],
      ['set_chat_pinned', { chat: chat.id, pinned: true }],
      ['set_chat_pinned', { chat: chat.id, pinned: false }],
      ['read_chat_messages', { chat: chat.id }],
    ]) {
      let flushes = 0;
      f.deps.flushChat = async () => { flushes++; return { ok: true }; };
      assert.equal((await f.act(action, fields, {}, 'another')).ok, false, action);
      assert.equal(flushes, 0, 'denial precedes side effects');
      assert.equal((await f.act(action, fields, { chatIds: [chat.id], readChatIds: [chat.id] }, 'another')).ok, true, action);
    }
  }
});

test('L: creator access is one-way, non-transitive and reversible only by the created chat user tagging its creator', async t => {
  const f = await setup(t), creator = await f.userChat('Creator');
  const child = (await f.act('create_chat', { title: 'Created', ...selection }, {}, creator.id)).result;
  const sibling = (await f.act('create_chat', { title: 'Sibling', ...selection }, {}, creator.id)).result;
  const descendant = (await f.act('create_chat', { title: 'Descendant', ...selection }, {}, child.id)).result;
  assert.equal((await resolveOwnedChat(f.dir, creator.id, child.id)).id, child.id);
  assert.equal(await resolveOwnedChat(f.dir, child.id, creator.id), null);
  assert.equal(await resolveOwnedChat(f.dir, child.id, sibling.id), null);
  assert.equal(await resolveOwnedChat(f.dir, creator.id, descendant.id), null);
  assert.equal(await messageRequiresCreatorTag(f.dir, child.id, creator.id), true);
  assert.equal(await messageRequiresCreatorTag(f.dir, creator.id, child.id), false);
  for (const [action, fields] of [
    ['read_chat_messages', {}], ['write_chat_message', { content: 'Hello' }],
    ['rename_chat', { title: 'Creator' }], ['set_chat_settings', selection], ['set_chat_pinned', { pinned: true }],
  ]) {
    assert.equal((await f.act(action, { ...fields, chat: child.id }, {}, creator.id)).ok, true, action);
    assert.equal((await f.act(action, { ...fields, chat: creator.id }, {}, child.id)).ok, false, action);
    assert.equal((await f.act(action, { ...fields, chat: creator.id }, { chatIds: [creator.id], readChatIds: [creator.id] }, child.id)).ok, true, action);
    assert.equal((await f.act(action, { ...fields, chat: creator.id }, {}, child.id)).ok, false, 'revocation: ' + action);
  }
  const listed = (await f.act('list_chats', {}, {}, child.id)).result;
  for (const [actor, chat] of [[creator, descendant], [child, sibling], [sibling, child]]) {
    assert.equal((await f.act('read_chat_messages', { chat: chat.id }, {}, actor.id)).ok, false);
  }
  assert.equal((await f.act('read_chat_messages', { chat: creator.id }, { readChatIds: [creator.id] }, child.id)).ok, false);
  assert.equal(listed.chats.find(row => row.id === creator.id).ownedByCaller, false);
  assert.equal(listed.chats.find(row => row.id === descendant.id).ownedByCaller, true);
});

test('D: deleting any chat requires the tag and a deletion request for that chat', async t => {
  const f = await setup(t);
  for (const [chat, actor] of [[await f.create('Owned'), 'creator'], [await f.userChat('User'), 'creator'], [await f.create('Other LLM'), 'another']]) {
    const act = (fields, auth) => f.act('delete_chat', fields, auth, actor);
    assert.equal((await act({ chat: chat.id })).ok, false);
    assert.equal((await act({ chat: chat.id }, { chatIds: [chat.id] })).ok, false);
    assert.equal((await act({ chat: chat.id }, { userQuote: `Elimina @${chat.id}.` })).ok, false);
    for (const userQuote of ['Elimina @unrelated.', `Leggi @${chat.id}.`, `Non eliminare @${chat.id}.`, `Elimina il messaggio di @${chat.id}.`]) {
      assert.equal((await act({ chat: chat.id }, { chatIds: [chat.id], userQuote })).ok, false, userQuote);
    }
    assert.ok((await f.act('list_chats')).result.chats.some(item => item.id === chat.id));
    assert.equal((await act({ chat: chat.id }, { chatIds: [chat.id], userQuote: `Elimina @${chat.id}.` })).ok, true);
    assert.equal(await resolveOwnedChat(f.dir, 'creator', chat.id), null);
  }
});

test('E: creating a folder requires a name and persists an optional emoji', async t => {
  const f = await setup(t);
  for (const fields of [{}, { name: '   ' }, { name: 'Invalid', avatar: 'two words' }]) {
    assert.equal((await f.act('create_chat_folder', fields)).ok, false);
  }
  const plain = await f.folder('Plain');
  const decorated = (await f.act('create_chat_folder', { name: 'Decorated', avatar: '📁' })).result;
  const rows = (await createChatFolderStore().list(f.dir)).folders;
  assert.deepEqual(rows.map(row => [row.id, row.avatarEmoji]), [[plain.id, ''], [decorated.id, '📁']]);
});

test('F/G: folder ownership, avatars, explicit deletion and duplicate-name clarification', async t => {
  const f = await setup(t), own = await f.folder('Mine'), user = await f.userFolder('Archive');
  assert.equal((await f.act('rename_chat_folder', { folder: own.id, name: 'Mine again', avatar: '⭐' })).ok, true);
  assert.equal((await f.act('rename_chat_folder', { folder: user.id, name: 'Denied' })).ok, false);
  assert.equal((await f.act('rename_chat_folder', { folder: user.id, name: 'Archive', avatar: '🌲' }, { userQuote: 'Cambia emoji alla cartella Archive.' })).ok, true);
  assert.equal((await f.act('rename_chat_folder', { folder: user.id, name: 'Denied' }, { userQuote: 'Cambia Archivex.' })).ok, false);
  const duplicate = await f.userFolder('Archive');
  assert.equal((await f.act('rename_chat_folder', { folder: 'Archive', name: 'Ambiguous' }, { userQuote: 'Rinomina Archive.' })).ok, false);
  assert.equal((await f.act('rename_chat_folder', { folder: user.id, name: 'Picked by model' }, { userQuote: 'Rinomina Archive.' })).ok, false);
  assert.equal((await f.act('rename_chat_folder', { folder: user.id, name: 'Clarified' }, { userQuote: `Rinomina la cartella ${user.id}.` })).ok, true);
  assert.equal((await f.act('delete_chat_folder', { folder: own.id }, {}, 'another')).ok, false);
  assert.equal((await f.act('delete_chat_folder', { folder: own.id })).ok, false);
  assert.equal((await f.act('delete_chat_folder', { folder: own.id }, { userQuote: 'Elimina la cartella Mine again, per favore.' })).ok, true);
  assert.equal((await f.act('delete_chat_folder', { folder: duplicate.id })).ok, false);
  assert.equal((await f.act('delete_chat_folder', { folder: duplicate.id }, { userQuote: `Elimina la cartella ${duplicate.id}.` })).ok, true);
});

test('G: a duplicate of an owned folder requires the user to identify the deletion target', async t => {
  const f = await setup(t), own = await f.folder('Archivio'), duplicate = await f.userFolder('Archivio');
  const fields = { folder: own.id };
  for (const userQuote of ['Elimina Archivio.', `Elimina la cartella ${duplicate.id}.`,
      `Non eliminare la cartella ${own.id}.`, `Rinomina la cartella ${own.id}.`]) {
    assert.equal((await f.act('delete_chat_folder', fields, { userQuote })).ok, false, userQuote);
  }
  assert.equal((await f.act('delete_chat_folder', fields, { userQuote: `Potresti eliminare la cartella ${own.id}, per favore?` })).ok, true);
  assert.equal((await f.act('delete_chat_folder', { folder: duplicate.id }, { userQuote: 'Elimina la cartella Archivio, per favore.' })).ok, true);
});

test('F/G: distinguish folder names from action verbs and closing courtesies', async t => {
  const f = await setup(t);
  const rename = await f.userFolder('Rinomina');
  const fields = { folder: rename.id, name: 'Nuovo nome' };
  assert.equal((await f.act('rename_chat_folder', fields, { userQuote: 'Rinomina la cartella Documenti.' })).ok, false);
  assert.equal((await f.act('rename_chat_folder', fields, { userQuote: 'Rinomina la cartella Rinomina.' })).ok, true);
  const consent = await f.userFolder('Autorizzo');
  assert.equal((await f.act('rename_chat_folder', { folder: consent.id, name: 'Nuovo' },
    { userQuote: 'Autorizzo la modifica della cartella Autorizzo.' })).ok, true);

  const thanks = await f.userFolder('Grazie');
  const archive = await f.userFolder('Archivio');
  const archiveThanks = await f.userFolder('Archivio Grazie');
  const remove = (folder, userQuote) => f.act('delete_chat_folder', { folder: folder.id }, { userQuote });
  assert.equal((await remove(thanks, 'Elimina la cartella Grazie.')).ok, true);
  assert.equal((await remove(archiveThanks, 'Elimina la cartella Archivio Grazie.')).ok, true);
  assert.equal((await remove(archive, 'Elimina la cartella Archivio, grazie.')).ok, true);
});

test('D/G: a condition in a name or tag is data, and a condition on the request prevents deletion', async t => {
  const f = await setup(t);
  for (const name of ['After', 'Non archiviare']) {
    const folder = await f.folder(name);
    const label = name === 'After' ? name : '«' + name + '»';
    for (const userQuote of [`Non eliminare la cartella ${label}.`, `Elimina la cartella ${label} se è vuota.`]) {
      assert.equal((await f.act('delete_chat_folder', { folder: folder.id }, { userQuote })).ok, false);
    }
    assert.equal((await f.act('delete_chat_folder', { folder: folder.id }, { userQuote: `Elimina la cartella ${label}.` })).ok, true);
  }
  const chat = await f.create('After');
  const act = userQuote => f.act('delete_chat', { chat: chat.id }, { chatIds: [chat.id], userQuote });
  assert.equal((await act('Delete @After if it is empty.')).ok, false);
  assert.equal((await act('Delete @After, please.')).ok, true);
});

test('I: folder pin/unpin persists across stores, preserves placement and enforces ownership', async t => {
  const f = await setup(t), parent = await f.folder('Parent'), own = await f.folder('Owned'), user = await f.userFolder('Archive');
  await f.folders.move(f.dir, 'folder', own.id, parent.id);
  for (const pinned of [true, false]) {
    const result = await f.act('set_chat_folder_pinned', { folder: own.id, pinned });
    assert.equal(result.ok, true);
    assert.equal(result.change.action, 'folder-pinned');
    assert.equal(result.result.pinned, pinned);
    const reloaded = (await createChatFolderStore().list(f.dir)).folders.find(row => row.id === own.id);
    assert.equal(reloaded.pinned, pinned);
    assert.equal(reloaded.parentId, parent.id);
    assert.equal((await f.act('list_chats')).result.folders.find(row => row.id === own.id).pinned, pinned);
    assert.equal((await f.act('set_chat_folder_pinned', { folder: own.id, pinned }, {}, 'another')).ok, false);
    assert.equal((await f.act('set_chat_folder_pinned', { folder: user.id, pinned })).ok, false);
    assert.equal((await f.act('set_chat_folder_pinned', { folder: user.id, pinned }, { userQuote: 'Modifica il pin di Archive.' })).ok, true);
  }
  assert.equal((await f.act('set_chat_folder_pinned', { folder: own.id, pinned: 'true' })).ok, false);
  await f.userFolder('Archive');
  assert.equal((await f.act('set_chat_folder_pinned', { folder: user.id, pinned: true }, { userQuote: 'Pinna Archive.' })).ok, false);
  assert.equal((await f.act('set_chat_folder_pinned', { folder: user.id, pinned: true }, { userQuote: `Pinna ${user.id}.` })).ok, true);
});

test('H: mixed chat moves check source and destination; @ alone never grants a user folder', async t => {
  const f = await setup(t), own = await f.create('Owned'), user = await f.userChat('User');
  const mine = await f.folder('Mine'), theirs = await f.userFolder('Theirs');
  const move = (chat, parent, auth) => f.act('move_chat_item', { kind: 'chat', item: chat.id, parent: parent?.id || '' }, auth);
  assert.equal((await move(own, mine)).ok, true);
  assert.equal((await move(own, theirs)).ok, false);
  assert.equal((await move(own, theirs, { userQuote: 'Sposta nella cartella Theirs.' })).ok, true);
  assert.equal((await move(own, mine)).ok, false, 'leaving a user folder needs its authorization');
  assert.equal((await move(own, mine, { userQuote: 'Sposta da Theirs a Mine.' })).ok, true);
  assert.equal((await move(user, mine)).ok, false);
  assert.equal((await move(user, mine, { chatIds: [user.id] })).ok, true);
  assert.equal((await move(user, theirs, { chatIds: [user.id] })).ok, false);
  assert.equal((await move(user, theirs, { chatIds: [user.id], userQuote: 'Sposta nella cartella Theirs.' })).ok, true);
  assert.equal((await move(user, null, { chatIds: [user.id] })).ok, false);
  assert.equal((await move(user, null, { chatIds: [user.id], userQuote: 'Sposta fuori da Theirs.' })).ok, true);
});

test('H: a chat tag cannot authorize a same-named folder and a changed source is checked at commit', async t => {
  const f = await setup(t), own = await f.create('Owned'), mine = await f.folder('Mine');
  const external = await f.userFolder('Archive');
  const fields = { kind: 'chat', item: own.id, parent: external.id };
  assert.equal((await f.act('move_chat_item', fields, { userQuote: 'Sposta @Archive.' })).ok, false);
  const longer = await f.userFolder('Archive 2026');
  assert.equal((await f.act('move_chat_item', fields, { userQuote: 'Sposta in Archive 2026.' })).ok, false);
  f.deps.flushChat = async () => f.folders.move(f.dir, 'chat', own.id, longer.id);
  assert.equal((await f.act('move_chat_item', { ...fields, parent: mine.id })).ok, false);
  assert.equal((await f.folders.list(f.dir)).placements[own.id], longer.id);
});

test('H: folder moves cannot smuggle user descendants; creation in a user folder needs a quote', async t => {
  const f = await setup(t), container = await f.folder('Container'), destination = await f.folder('Destination');
  const theirs = await f.userFolder('External'), user = await f.userChat('User');
  assert.equal((await f.act('create_chat_folder', { name: 'Child', parent: theirs.id })).ok, false);
  assert.equal((await f.act('create_chat_folder', { name: 'Child', parent: theirs.id }, { userQuote: 'Crea Child dentro External.' })).ok, true);
  await f.folders.move(f.dir, 'folder', theirs.id, container.id);
  await f.folders.move(f.dir, 'chat', user.id, theirs.id);
  const fields = { kind: 'folder', item: container.id, parent: destination.id };
  assert.equal((await f.act('move_chat_item', fields)).ok, false);
  assert.equal((await f.act('move_chat_item', fields, { userQuote: 'Sposta anche External.' })).ok, false);
  assert.equal((await f.act('move_chat_item', fields, { chatIds: [user.id], userQuote: 'Sposta anche External.' })).ok, true);
  assert.equal((await f.act('move_chat_item', { kind: 'folder', item: destination.id, parent: container.id }, { chatIds: [user.id], userQuote: 'Sposta External.' })).ok, false, 'cycles rejected');
});

test('A.1: creator sends use live host provenance even when the raw bridge has no contacts', async t => {
  const f = await setup(t), delivered = [];
  const bridge = await createChatMessageBridge({ targets: [], sourceId: 'creator',
    resolveTarget: query => resolveOwnedChat(f.dir, 'creator', query),
    sendMessage: async message => { delivered.push(message); return { ok: true, transfer: { id: 'delivery', targetId: message.targetId } }; } });
  t.after(() => bridge.close());
  const send = async (targetId, content) => {
    const response = await fetch(bridge.env[ENV_URL], { method: 'POST', headers: { Authorization: `Bearer ${bridge.env[ENV_TOKEN]}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ targetId, content }) });
    return { status: response.status, value: await response.json() };
  };
  const user = await f.userChat('User');
  assert.equal((await send(user.id, 'Denied')).status, 400);
  const own = await f.create('New');
  assert.equal((await send(own.id, 'Hello')).status, 400);
  assert.equal((await f.act('write_chat_message', { chat: own.id })).ok, true);
  assert.equal((await f.act('write_chat_message', { chat: own.id }, {}, 'stranger')).ok, false);
  assert.equal((await f.act('read_chat_messages', { chat: user.id }, { chatIds: [user.id] })).ok, false);
  assert.equal((await f.act('write_chat_message', { chat: own.id }, { messageChatIds: [own.id] })).ok, true);
  const another = await f.create('By identifier');
  assert.equal((await send(another.identifier, 'Hello again')).status, 400);
  assert.equal(delivered.length, 0);
});

test('damaged ownership and replaced transcripts fail closed; message reads are bounded', async t => {
  const f = await setup(t), own = await f.create('Owned');
  const file = chatFile(f.dir, own.id), stored = JSON.parse(await fs.readFile(file));
  stored.messages = [{ role: 'assistant', content: 'x'.repeat(40000), private: 'not returned' }, { role: 'user', content: 'Next' }];
  await fs.writeFile(file, JSON.stringify(stored));
  const read = await f.act('read_chat_messages', { chat: own.id, limit: 1 }, { readChatIds: [own.id] });
  assert.equal(read.result.entries[0].truncated, true);
  assert.equal(read.result.entries[0].content.length, 32768);
  assert.equal(read.result.nextOffset, 1);
  const remainder = await f.act('read_chat_messages', { chat: own.id, offset: 0, limit: 1, content_offset: read.result.entries[0].nextContentOffset }, { readChatIds: [own.id] });
  assert.equal(read.result.entries[0].content + remainder.result.entries[0].content, stored.messages[0].content);
  assert.equal(remainder.result.entries[0].nextContentOffset, null);
  assert.equal(read.result.entries[0].private, undefined);
  assert.equal((await f.act('read_chat_messages', { chat: own.id, limit: 101 })).ok, false);
  const unicode = 'a' + '🐬'.repeat(33000);
  await fs.writeFile(file, JSON.stringify({ ...stored, messages: [{ role: 'assistant', content: unicode }] }));
  const first = (await f.act('read_chat_messages', { chat: own.id, limit: 1 }, { readChatIds: [own.id] })).result.entries[0];
  const second = (await f.act('read_chat_messages', { chat: own.id, limit: 1, content_offset: first.nextContentOffset }, { readChatIds: [own.id] })).result.entries[0];
  assert.equal(first.content + second.content, unicode);
  assert.equal(first.content.isWellFormed() && second.content.isWellFormed(), true);
  f.deps.flushChat = async () => {
    await fs.writeFile(file, JSON.stringify({ ...stored, createdAt: '2000-01-01T00:00:00Z' }));
    return { ok: true };
  };
  assert.equal((await f.act('read_chat_messages', { chat: own.id })).ok, false, 'chat replaced during flush');
  assert.equal((await f.act('read_chat_messages', { chat: own.id })).ok, false);
  assert.equal(await resolveOwnedChat(f.dir, 'creator', own.id), null);
  assert.equal((await f.act('write_chat_message', { chat: own.id })).ok, false);
  await fs.writeFile(path.join(path.dirname(f.dir), '.chat-metadata', FILE_NAME), '{broken');
  assert.equal((await f.act('set_chat_pinned', { chat: own.id, pinned: true })).ok, false);
});

test('A.1: production IPC requires host message authorization for a newly created target', async t => {
  const { EventEmitter } = require('node:events');
  const { pathToFileURL } = require('node:url');
  const { registerChatRunIpc } = require('../src/main/chat-run-ipc');
  const f = await setup(t), handlers = new Map(), deliveries = [];
  const page = path.join(f.root, 'project.html');
  const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame: { url: pathToFileURL(page).href }, isDestroyed: () => false, send() {} });
  const scopes = [];
  registerChatRunIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, projectPage: page, getProjectRoot: () => f.root,
    runner: { runChat: async (_payload, _chunk, scope) => { scopes.push(scope); return { ok: true }; }, stopChat: async () => ({ ok: true }) },
    sendMessage: async value => { deliveries.push(value); return { ok: true, transfer: { id: 'receipt' } }; } });
  const event = { sender, senderFrame: sender.mainFrame };
  await handlers.get('chat:run')(event, { requestId: 'first', conversationId: 'creator', chatTargets: [] });
  const own = await f.create('Created after runner launch'), user = await f.userChat('User');
  assert.equal((await scopes[0].sendMessage({ targetId: own.id, content: 'Hello' })).ok, false);
  assert.equal((await scopes[0].sendMessage({ targetId: own.id, content: 'Hello', hostAuthorized: true })).ok, true);
  assert.equal((await scopes[0].sendMessage({ targetId: user.id, content: 'Denied' })).ok, false);
  await handlers.get('chat:run')(event, { requestId: 'other', conversationId: 'another', chatTargets: [] });
  assert.equal((await scopes[1].sendMessage({ targetId: own.id, content: 'Denied' })).ok, false);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].sourceId, 'creator');
  assert.equal(deliveries[0].targetId, own.id);
});
