const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { CHAT_ID } = require("../src/main/chat-storage");
const model = require("../src/shared/chat-folders");
const { createChatFolderStore, FILE_NAME } = require("../src/main/chat-folders");

const NOW = "2026-09-24T12:00:00.000Z";
const idFor = n => `folder-${String(n).padStart(16, "0")}`;

function memoryStore() {
  let serial = 0;
  return createChatFolderStore({
    now: () => NOW,
    createId: () => idFor(++serial),
  });
}

async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-chat-folders-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "YAAM-data", "chats");
  await fs.mkdir(folder, {recursive: true});
  return folder;
}

function snapshot(state) { return JSON.parse(JSON.stringify(state)); }

test("folder activity takes the newest descendant message regardless of pins, collapse or folder creation", () => {
  const folders = [
    { id: idFor(1), parentId: "", pinned: true, createdAt: "2099-01-01", expanded: false },
    { id: idFor(2), parentId: idFor(1), expanded: false },
    { id: idFor(3), parentId: idFor(2) },
    { id: idFor(4), parentId: "", createdAt: "2099-01-01" },
  ];
  const placements = { direct: idFor(1), deep: idFor(3), pinned: idFor(2), missing: idFor(4), orphan: idFor(99) };
  const chats = [{ id: "direct", at: 30 }, { id: "deep", at: 80 }, { id: "pinned", at: 20, pinned: true },
    { id: "root", at: 999 }, { id: "orphan", at: 999 }];
  const before = snapshot({ folders, placements, chats });
  const activity = () => model.activityByFolder(folders, placements, chats, chat => chat.at);
  assert.deepEqual([...activity().values()], [80, 80, 80, 0]);
  assert.deepEqual({ folders, placements, chats }, before, "aggregation does not alter the catalog");
  placements.deep = idFor(4);
  assert.deepEqual([...activity().values()], [30, 20, 0, 80], "moves update both subtrees");
  chats.splice(1, 1);
  assert.deepEqual([...activity().values()], [30, 20, 0, 0], "deleted chats leave no stale activity");
});

test("folder activity visits each placed chat once across the maximum nesting depth", () => {
  const folders = Array.from({ length: model.MAX_DEPTH }, (_, i) => ({ id: idFor(i + 1), parentId: i ? idFor(i) : "" }));
  const chats = folders.map((folder, i) => ({ id: `chat-${i}`, at: i + 1 }));
  const placements = Object.fromEntries(chats.map((chat, i) => [chat.id, folders[i].id]));
  let reads = 0;
  const activity = model.activityByFolder([...folders].reverse(), placements, chats, chat => { reads++; return chat.at; });
  assert.equal(reads, chats.length);
  assert.ok([...activity.values()].every(value => value === model.MAX_DEPTH));
});

test("folder ids stay out of the chat list and names follow chat title rules", () => {
  assert.equal(FILE_NAME.startsWith("."), false, "the index must survive copies that omit hidden files");
  assert.equal(CHAT_ID.test(FILE_NAME.slice(0, -5)), false);
  assert.equal(model.normalizeName("  Work  "), "Work");
  assert.equal(model.normalizeName("   "), null);
  assert.equal(model.normalizeName(`line\nbreak`), null);
  assert.equal(model.normalizeName("a".repeat(120)), "a".repeat(120));
  assert.equal(model.normalizeName("a".repeat(121)), null);
});

test("folder operations ignore legacy indices and store new data outside the transcripts", async t => {
  const folder = await directory(t);
  const legacy = model.createFolder(model.blank(), { name: "Legacy", id: idFor(9), now: NOW }).state;
  const names = [FILE_NAME, ".YAAM-chat-folders.json", ".bdnf-chat-folders.json"];
  for (const name of names) await fs.writeFile(path.join(folder, name), JSON.stringify(legacy));
  const store = memoryStore();
  assert.deepEqual(await store.list(folder), {ok: true, folders: [], placements: {}});
  const created = await store.create(folder, "Current", "");
  assert.equal(created.ok, true);
  for (const name of names) assert.equal(await fs.readFile(path.join(folder, name), "utf8"), JSON.stringify(legacy));
  assert.deepEqual((await memoryStore().list(folder)).folders, [created.folder]);
});

test("new folders are empty and can nest, rename, and keep an emoji avatar", () => {
  let state = model.blank();
  const root = model.createFolder(state, { name: " Alpha ", parentId: "", id: idFor(1), now: NOW });
  assert.equal(root.ok, true);
  assert.deepEqual(root.folder, { id: idFor(1), name: "Alpha", parentId: "", avatarEmoji: "", createdAt: NOW, expanded: true, pinned: false });
  assert.deepEqual(root.state.placements, {});
  const before = snapshot(root.state);
  const missing = model.createFolder(root.state, { name: "Child", parentId: idFor(9), id: idFor(2), now: NOW });
  assert.deepEqual(missing, { ok: false, errorKey: "Could not create the folder." });
  assert.deepEqual(root.state, before);
  const child = model.createFolder(root.state, { name: "Child", parentId: idFor(1), id: idFor(2), now: NOW });
  state = child.state;
  assert.equal(state.folders[0].expanded, true);
  assert.equal(child.folder.parentId, idFor(1));
  const renamed = model.renameFolder(state, idFor(2), "Nested");
  assert.equal(renamed.folder.name, "Nested");
  const avatar = model.setAvatar(renamed.state, idFor(2), "🧠");
  assert.equal(avatar.avatarEmoji, "🧠");
  assert.equal(model.setAvatar(avatar.state, idFor(2), "not emoji").errorKey, "Choose one emoji.");
  assert.equal(model.setAvatar(avatar.state, idFor(2), "").folder.avatarEmoji, "");
  assert.equal(model.renameFolder(state, idFor(2), " ").errorKey, "Enter a folder name.");
});

test("chats and folders move in and out without cycles, and deletion moves children up", () => {
  let state = model.blank();
  for (const [n, name, parent] of [[1, "A", ""], [2, "B", idFor(1)], [3, "C", idFor(2)]]) {
    state = model.createFolder(state, { name, parentId: parent, id: idFor(n), now: NOW }).state;
  }
  state = model.moveItem(state, "chat", "chat-root", idFor(1)).state;
  state = model.moveItem(state, "chat", "chat-b", idFor(2)).state;
  state = model.moveItem(state, "chat", "chat-c", idFor(3)).state;
  assert.equal(model.moveItem(state, "folder", idFor(1), idFor(3)).errorKey, "A folder cannot contain itself.");
  assert.equal(model.moveItem(state, "folder", idFor(2), idFor(2)).errorKey, "A folder cannot contain itself.");
  assert.equal(model.canMoveFolder(state.folders, idFor(1), idFor(3)), false);
  const out = model.moveItem(state, "chat", "chat-b", "");
  assert.equal(out.state.placements["chat-b"], undefined);
  const removed = model.removeFolder(out.state, idFor(2));
  const byName = Object.fromEntries(removed.state.folders.map(folder => [folder.name, folder.parentId]));
  assert.equal(byName.A, "");
  assert.equal(byName.B, undefined);
  assert.equal(byName.C, idFor(1));
  assert.equal(removed.state.placements["chat-root"], idFor(1));
  assert.equal(removed.state.placements["chat-b"], undefined);
  assert.equal(removed.state.placements["chat-c"], idFor(3));
  const selected = model.descendantChatIds(state.folders, state.placements, idFor(1), ["chat-root", "chat-b", "chat-c", "chat-other"]);
  assert.deepEqual(selected.sort(), ["chat-b", "chat-c", "chat-root"]);
  assert.deepEqual(snapshot(state).placements, state.placements);
});

test("folder trees repair cycles and refuse to nest past the depth limit", () => {
  const raw = {
    version: 1,
    folders: [
      { id: idFor(1), name: "A", parentId: idFor(2), avatarEmoji: "", createdAt: NOW, expanded: true },
      { id: idFor(2), name: "B", parentId: idFor(1), avatarEmoji: "", createdAt: NOW, expanded: true },
    ],
    placements: { "not a chat": idFor(1), "chat-ok": idFor(1) },
  };
  const repaired = model.normalizeState(raw);
  assert.equal(repaired.changed, true);
  assert.equal(repaired.state.folders.length, 2);
  assert.equal(repaired.state.folders.some(folder => folder.parentId === ""), true);
  assert.deepEqual(repaired.state.placements, { "chat-ok": idFor(1) });
  assert.equal(model.normalizeState(repaired.state).changed, false);
  let state = model.blank();
  let parent = "";
  for (let n = 1; n <= model.MAX_DEPTH; n += 1) {
    const created = model.createFolder(state, { name: `L${n}`, parentId: parent, id: idFor(n), now: NOW });
    assert.equal(created.ok, true, `level ${n}`);
    state = created.state;
    parent = created.folder.id;
  }
  assert.equal(model.createFolder(state, { name: "Too deep", parentId: parent, id: idFor(model.MAX_DEPTH + 1), now: NOW }).errorKey, "This folder is nested too deeply.");
});

test("the folder index persists beside chats and ignores missing transcripts and unsafe files", async t => {
  const folder = await directory(t);
  const store = memoryStore();
  assert.deepEqual(await store.list(folder), { ok: true, folders: [], placements: {} });
  const created = await store.create(folder, "Alpha", "");
  assert.equal(created.ok, true);
  const child = await store.create(folder, "Nested", created.folder.id);
  await store.move(folder, "chat", "chat-live", child.folder.id);
  await store.move(folder, "chat", "chat-gone", created.folder.id);
  await fs.mkdir(path.join(folder, "chat-live"));
  await fs.writeFile(path.join(folder, "chat-live", "chat-live.json"), "{}\n");
  const listed = await store.list(folder);
  assert.deepEqual(listed.placements, { "chat-live": child.folder.id });
  assert.equal(listed.folders.map(item => item.name).join("/"), "Alpha/Nested");
  const reloaded = memoryStore();
  assert.equal((await reloaded.list(folder)).folders[1].parentId, created.folder.id);
  await reloaded.setAvatar(folder, child.folder.id, "📁");
  await reloaded.setExpanded(folder, created.folder.id, false);
  await reloaded.rename(folder, created.folder.id, "Beta");
  const saved = JSON.parse(await fs.readFile(path.join(path.dirname(folder), ".chat-metadata", FILE_NAME), "utf8"));
  assert.equal(saved.folders.find(item => item.id === created.folder.id).name, "Beta");
  assert.equal(saved.folders.find(item => item.id === created.folder.id).expanded, false);
  assert.equal(saved.folders.find(item => item.id === child.folder.id).avatarEmoji, "📁");
  const removed = await reloaded.remove(folder, child.folder.id);
  assert.equal(removed.ok, true);
  const after = await reloaded.list(folder);
  assert.equal(after.folders.length, 1);
  assert.equal(after.placements["chat-live"], created.folder.id);
  await fs.writeFile(path.join(path.dirname(folder), ".chat-metadata", FILE_NAME), "{");
  assert.equal((await reloaded.list(folder)).ok, false);
  assert.equal(await fs.readFile(path.join(path.dirname(folder), ".chat-metadata", FILE_NAME), "utf8"), "{");
  await fs.rm(path.join(path.dirname(folder), ".chat-metadata", FILE_NAME));
  await fs.symlink(path.join(folder, "chat-live", "chat-live.json"), path.join(path.dirname(folder), ".chat-metadata", FILE_NAME));
  assert.equal((await reloaded.create(folder, "Nope", "")).ok, false);
  assert.equal((await fs.lstat(path.join(path.dirname(folder), ".chat-metadata", FILE_NAME))).isSymbolicLink(), true);
});

test("chats stored in their own directory keep a folder placement", async t => {
  const folder = await directory(t);
  const store = memoryStore();
  const created = await store.create(folder, "Alpha", "");
  const id = created.folder.id;
  await store.move(folder, "chat", "chat-nested", id);
  await store.move(folder, "chat", "chat-flat", id);
  await store.move(folder, "chat", "chat-missing", id);
  await store.move(folder, "chat", "chat-link", id);
  await fs.mkdir(path.join(folder, "chat-nested"));
  await fs.writeFile(path.join(folder, "chat-nested", "chat-nested.json"), "{}\n");
  await fs.writeFile(path.join(folder, "chat-flat.json"), "{}\n");
  await fs.symlink(path.join(folder, "chat-nested"), path.join(folder, "chat-link"));
  const listed = await store.list(folder);
  assert.equal(listed.ok, true);
  assert.equal(listed.placements["chat-nested"], id);
  assert.equal(listed.placements["chat-flat"], undefined);
  assert.equal(listed.placements["chat-missing"], undefined);
  assert.equal(listed.placements["chat-link"], undefined);
  const saved = JSON.parse(await fs.readFile(path.join(path.dirname(folder), ".chat-metadata", FILE_NAME), "utf8"));
  assert.equal(saved.placements["chat-nested"], id);
  assert.equal(saved.placements["chat-missing"], undefined);
});

test("legacy folders default to unpinned without rewrites and malformed pins never become true", () => {
  const state = model.createFolder(model.blank(), { name: "Legacy", id: idFor(1), now: NOW }).state;
  delete state.folders[0].pinned;
  assert.deepEqual(model.normalizeState(state), { state, changed: false });
  assert.equal(model.setPinned(state, idFor(1), false).changed, false);
  for (const value of ["true", 1, null, {}, []]) {
    const normalized = model.normalizeState({ ...state, folders: [{ ...state.folders[0], pinned: value }] });
    assert.equal(normalized.changed, true);
    assert.equal(normalized.state.folders[0].pinned, false);
    assert.equal(model.setPinned(state, idFor(1), value).ok, false);
  }
  assert.equal(model.setPinned(state, idFor(99), true).ok, false);
  assert.equal(model.setPinned(state, "../invalid", true).ok, false);
});

test("pinning persists a whole folder in place and keeps descendants and chat bytes intact", async t => {
  const dir = await directory(t), store = memoryStore();
  const root = (await store.create(dir, "Work", "")).folder.id;
  const child = (await store.create(dir, "Nested", root)).folder.id;
  await fs.mkdir(path.join(dir, "conversation"));
  await fs.writeFile(path.join(dir, "conversation", "conversation.json"), '{"id":"conversation","pinned":false,"messages":[]}\n');
  await store.move(dir, "chat", "conversation", child);
  await store.setAvatar(dir, root, "💼");
  await store.setExpanded(dir, root, false);
  const before = await store.list(dir);
  const bytes = await fs.readFile(path.join(dir, "conversation", "conversation.json"), "utf8");
  assert.deepEqual(await store.setPinned(dir, root, true), { ok: true, pinned: true });
  assert.deepEqual(await memoryStore().list(dir), {
    ...before, folders: before.folders.map(folder => folder.id === root ? { ...folder, pinned: true } : folder),
  });
  assert.equal(await fs.readFile(path.join(dir, "conversation", "conversation.json"), "utf8"), bytes);
  assert.equal((await store.setPinned(dir, child, true)).ok, true);
  assert.equal((await store.setPinned(dir, root, false)).ok, true);
  const after = await memoryStore().list(dir);
  assert.equal(after.folders.find(folder => folder.id === child).pinned, true);
  assert.equal(after.folders.find(folder => folder.id === child).parentId, root);
  assert.equal(after.folders.find(folder => folder.id === root).expanded, false);
  assert.deepEqual(after.placements, before.placements);
});

test("folder pin writes serialize with rename and collapse, while repeated pins do not write", async t => {
  const dir = await directory(t), store = memoryStore();
  const id = (await store.create(dir, "Before", "")).folder.id;
  const results = await Promise.all([store.setPinned(dir, id, true), store.rename(dir, id, "After"), store.setExpanded(dir, id, false)]);
  assert.ok(results.every(result => result.ok));
  const saved = (await store.list(dir)).folders[0];
  assert.equal(saved.pinned, true); assert.equal(saved.name, "After"); assert.equal(saved.expanded, false);
  const index = path.join(path.dirname(dir), ".chat-metadata", FILE_NAME);
  const before = await fs.stat(index, {bigint: true});
  assert.deepEqual(await store.setPinned(dir, id, true), { ok: true, pinned: true });
  const after = await fs.stat(index, {bigint: true});
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.deepEqual((await store.list(dir)).folders[0], saved);
});
