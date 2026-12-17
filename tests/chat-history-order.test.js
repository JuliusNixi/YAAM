const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createChatStorage, chatLastMessageAt, compareChatActivity } = require("../src/main/chat-storage");
const { createChatMailbox } = require("../src/main/chat-mailbox");

const original = { id: "history-chat", title: "Synthetic conversation", provider: "openai",
  identifier: { custom: "HistoryTest" }, identifierColor: "#aa6688",
  createdAt: "2026-09-01T10:00:00.000Z", updatedAt: "2026-09-02T11:00:00.000Z",
  lastMessageAt: "2026-09-02T10:00:00.000Z",
  messages: [{ role: "user", content: "Synthetic prompt" }, { role: "assistant", content: "Synthetic reply" }] };
const failure = { ok: false, errorKey: "Could not save the chat." };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-history-order-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const filename = path.join(folder, original.id, `${original.id}.json`);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, JSON.stringify(original));
  return { folder, filename, read: async () => JSON.parse(await fs.readFile(filename, "utf8")) };
}

test("pinning survives restart and stale saves while preserving transcript and message chronology", async t => {
  const f = await fixture(t);
  let storage = createChatStorage();
  assert.deepEqual(await storage.setPinned(f.folder, original.id, true), { ok: true, id: original.id, pinned: true });
  assert.deepEqual(await f.read(), { ...original, pinned: true });
  storage = createChatStorage({ now: () => "2026-09-20T12:00:00.000Z" });
  assert.equal((await storage.save(f.folder, { ...original, pinned: false })).ok, true);
  assert.equal((await f.read()).pinned, true);
  assert.equal((await f.read()).lastMessageAt, original.lastMessageAt);
  assert.deepEqual(await storage.setPinned(f.folder, original.id, false), { ok: true, id: original.id, pinned: false });
  assert.equal((await storage.save(f.folder, { ...original, pinned: true })).ok, true);
  assert.equal((await f.read()).pinned, false);
  assert.deepEqual((await f.read()).messages, original.messages);
});

test("pin mutations retain arrival order with streaming saves and cannot revive deleted chats", async t => {
  const f = await fixture(t), entered = deferred(), release = deferred();
  let commits = 0;
  const storage = createChatStorage({ fileSystem: { ...fs, rename: async (...args) => {
    if (++commits === 1) { entered.resolve(); await release.promise; }
    return fs.rename(...args);
  } } });
  const saving = storage.save(f.folder, original);
  await entered.promise;
  const pinning = storage.setPinned(f.folder, original.id, true);
  const lastMessageAt = "2026-09-20T11:00:00.000Z";
  const messages = [...original.messages, { role: "assistant", content: "New streamed reply" }];
  const stale = storage.save(f.folder, { ...original, messages, lastMessageAt, pinned: false });
  release.resolve();
  for (const result of await Promise.all([saving, pinning, stale])) assert.equal(result.ok, true);
  const chat = await f.read();
  assert.equal(chat.pinned, true);
  assert.equal(chat.lastMessageAt, lastMessageAt);
  assert.deepEqual(chat.messages, messages);
  const removing = storage.remove(f.folder, original.id);
  const latePin = storage.setPinned(f.folder, original.id, false);
  assert.equal((await removing).ok, true);
  assert.deepEqual(await latePin, failure);
  await assert.rejects(fs.stat(f.filename), { code: "ENOENT" });
});

test("invalid, missing and failed pin writes leave stored chats intact", async t => {
  const f = await fixture(t), storage = createChatStorage();
  const before = await fs.readFile(f.filename);
  for (const value of [null, undefined, 1, "true", {}, []]) {
    assert.deepEqual(await storage.setPinned(f.folder, original.id, value), failure);
  }
  for (const id of ["missing", "../escape", "", {}, 10]) assert.deepEqual(await storage.setPinned(f.folder, id, true), failure);
  const broken = createChatStorage({ fileSystem: { ...fs, rename: async () => { throw Error("Synthetic write failure"); } } });
  assert.deepEqual(await broken.setPinned(f.folder, original.id, true), failure);
  assert.deepEqual(await fs.readFile(f.filename), before);
  assert.deepEqual(await fs.readdir(f.folder), [original.id]);
});

test("message timestamps advance on sent/received snapshots and stay fixed for deletion or metadata saves", async t => {
  const f = await fixture(t), storage = createChatStorage({ now: () => "2026-09-20T12:00:00.000Z" });
  const sentAt = "2026-09-03T10:00:00.000Z", receivedAt = "2026-09-03T10:01:00.000Z";
  for (const lastMessageAt of [sentAt, receivedAt]) {
    assert.equal((await storage.save(f.folder, { ...original, lastMessageAt })).ok, true);
    assert.equal((await f.read()).lastMessageAt, lastMessageAt);
  }
  for (const lastMessageAt of [undefined, "invalid", sentAt]) {
    assert.equal((await storage.save(f.folder, { ...original, messages: [], lastMessageAt })).ok, true);
    assert.equal((await f.read()).lastMessageAt, receivedAt);
  }
  const fresh = { ...original, id: "fresh", lastMessageAt: sentAt };
  assert.equal((await storage.save(f.folder, fresh)).ok, true);
  const created = JSON.parse(await fs.readFile(path.join(f.folder, "fresh", "fresh.json"), "utf8"));
  assert.equal(created.lastMessageAt, sentAt, "a delayed save records the event time, not the disk commit time");
});

test("history sorts pins first and both groups by message activity with legacy and draft fallbacks", () => {
  const legacy = { ...original, lastMessageAt: undefined };
  assert.equal(chatLastMessageAt(legacy), original.updatedAt);
  assert.equal(chatLastMessageAt({ ...legacy, messages: [] }), original.createdAt);
  assert.equal(chatLastMessageAt({ createdAt: "not a date", updatedAt: "bad" }), "");
  const chats = [
    { id: "normal-old", pinned: false, lastMessageAt: "2026-09-04T00:00:00Z" },
    { id: "pinned-old", pinned: true, lastMessageAt: "2026-09-01T00:00:00Z" },
    { id: "normal-new", lastMessageAt: "2026-09-05T00:00:00Z" },
    { id: "pinned-new", pinned: true, lastMessageAt: "2026-09-03T00:00:00Z" },
  ];
  assert.deepEqual(chats.sort(compareChatActivity).map(chat => chat.id), ["pinned-new", "pinned-old", "normal-new", "normal-old"]);
  chats[0].pinned = false;
  assert.deepEqual(chats.sort(compareChatActivity).map(chat => chat.id), ["pinned-old", "normal-new", "normal-old", "pinned-new"]);
});

test("mailbox chronology includes sent and received messages without exposing contents or status-change dates", async t => {
  const f = await fixture(t);
  const target = { ...original, id: "target" };
  await fs.mkdir(path.join(f.folder, "target"), { recursive: true });
  await fs.writeFile(path.join(f.folder, "target", "target.json"), JSON.stringify(target));
  let timestamp = "2026-09-04T10:00:00.000Z";
  const mailbox = createChatMailbox({ now: () => timestamp });
  assert.deepEqual(await mailbox.activity(f.folder), { ok: true, chats: [] });
  const sent = await mailbox.send(f.folder, { sourceId: original.id, targetId: "target", sourceRequestId: "send-one", content: "Synthetic transfer" });
  assert.equal(sent.ok, true);
  const expected = { ok: true, chats: [{ id: original.id, lastMessageAt: timestamp }, { id: "target", lastMessageAt: timestamp }] };
  assert.deepEqual(await mailbox.activity(f.folder), expected);
  timestamp = "2026-09-05T10:00:00.000Z";
  assert.equal((await mailbox.claim(f.folder, { id: sent.transfer.id, targetId: "target", requestId: "reply-one" })).ok, true);
  assert.deepEqual(await mailbox.activity(f.folder), expected);
  assert.equal((await mailbox.send(f.folder, { sourceId: "target", targetId: original.id, sourceRequestId: "send-two", content: "Synthetic answer" })).ok, true);
  assert.deepEqual(await mailbox.activity(f.folder), { ok: true, chats: expected.chats.map(chat => ({ ...chat, lastMessageAt: timestamp })) });
});
