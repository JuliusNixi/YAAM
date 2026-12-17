const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createChatStorage } = require("../src/main/chat-storage");
const worker = require("../src/main/chat-storage-worker");
const { chatFile } = require("../src/shared/project-layout");

async function fixture(t, count = 120) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-storage-worker-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const filename = chatFile(folder, "chat-worker");
  await fs.mkdir(path.dirname(filename));
  const chat = { id: "chat-worker", title: "Worker fixture", provider: "openai", model: "fixture", permissionMode: "ask",
    identifier: { word: "dolphin", suffix: "1" }, identifierColor: "#aa6688", avatarEmoji: "🐬",
    messages: Array.from({ length: count }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `Message ${index}` })),
    createdAt: "2026-09-01T10:00:00.000Z", lastMessageAt: "2026-09-02T10:00:00.000Z" };
  await fs.writeFile(filename, JSON.stringify(chat));
  return { folder, filename, chat };
}

test("worker speculative loads contain only recent or saved reading-window messages", async t => {
  const { filename, chat } = await fixture(t, 10000);
  const latest = await worker.request("window", { filename });
  assert.equal(latest.partial, true);
  assert.equal(latest.chat.messages.length, 24);
  assert.deepEqual(latest.messageWindow, { start: 9976, total: 10000 });
  assert.equal(latest.chat.messages[23].content, "Message 9999");
  await fs.writeFile(filename, JSON.stringify({ ...chat, readingPosition: { version: 1, atBottom: false, scrollTop: 1000,
    anchor: { index: 500, key: "fixture", offset: 0 } } }));
  const anchor = await worker.request("window", { filename });
  assert.equal(anchor.messageWindow.start, 488);
  assert.equal(anchor.chat.messages[12].content, "Message 500");
  assert.equal((await worker.request("read", { filename })).messages.length, 10000);
  const metadata = await worker.request("metadata", { filename });
  assert.equal(metadata.avatarEmoji, "🐬");
  assert.equal(Object.hasOwn(metadata, "messages"), false);
});

test("a deleted parent reply leaves verified child conversations available on reopen and through archive cleanup", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-detached-child-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const folder = path.join(root, "YAAM-data", "chats");
  const id = "chat-parent";
  const filename = chatFile(folder, id);
  const {continuationId} = require("../src/main/chat-subagent-delete");
  const child = continuationId(id, "worker");
  const target = chatFile(folder, child);
  await fs.mkdir(path.dirname(target), {recursive: true});
  await fs.mkdir(path.dirname(filename), {recursive: true});
  const parent = {id, title: "Parent", provider: "openai", permissionMode: "ask",
    messageDeletionVersion: "previous", deletedMessageKeys: ["queue:assistant:first"],
    messages: [{role:"user", queueEntryId:"first", content:"Check settings"}],
    tasks: ["worker", "unknown"].map(agentId => ({id: "task-" + agentId, text: agentId, done: true, agentId}))};
  await fs.writeFile(filename, JSON.stringify(parent));
  const native = {id: "worker", parentChatId: id, chatId: child, title: "Verified settings", titleSource:"reported",
    status:"completed", nativeStatus:"completed", answerText:"The six files are present.",
    resolution:{source:"llm", previousStatus:"waiting", summary:"Verified all six settings files.", resolvedAt:"2026-09-22T12:00:00Z"}};
  await fs.writeFile(target, JSON.stringify({id:child, subagentOrigin:{chatId:id, id:"worker"}, messages:[]}));
  const receipt = path.join(path.dirname(target), "native.json");
  await fs.writeFile(receipt, JSON.stringify({...native, parentChatId:"chat-other"}));
  assert.equal((await worker.request("read", {filename})).subagents, undefined);
  await fs.writeFile(receipt, JSON.stringify(native));
  const recovered = await worker.request("read", {filename});
  assert.deepEqual(recovered.messages, parent.messages);
  assert.deepEqual(recovered.subagents.map(row => [row.id, row.title, row.continuationId]), [["worker", native.title, child]]);
  // Independently discover the same child through the parent index after the task list was cleared.
  await fs.writeFile(path.join(path.dirname(filename), "subagent-index.json"), JSON.stringify({version:1, agents:{worker:child}}));
  await fs.writeFile(filename, JSON.stringify({...parent, tasks:[]}));
  assert.equal((await worker.request("window", {filename})).chat.subagents[0].id, "worker");
  const storage = createChatStorage();
  assert.equal((await storage.save(folder, recovered)).ok, true);
  const archive = await storage.archiveSubagent(folder, id, "worker");
  assert.equal(archive.ok, true, JSON.stringify(archive));
  assert.deepEqual((await worker.request("read", {filename})).dismissedSubagents, ["worker"]);
  const removed = await storage.deleteCompletedSubagents(folder, id, ["worker"]);
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.ok(removed.continuationIds.includes(child));
  assert.equal((await storage.save(folder, recovered)).ok, true);
  assert.equal((await worker.request("read", {filename})).subagents, undefined);
  await assert.rejects(fs.access(target), {code:"ENOENT"});
});

test("worker draft/view writes serialize with full saves, avatar, rename and pin without losing messages", async t => {
  const { folder, filename, chat } = await fixture(t, 2000);
  const storage = createChatStorage();
  const state = { version: 1, draft: { text: "Latest unsent draft", quotes: [], attachments: [], kb: [],
    provider: "openai", model: "fixture", effort: "", permissionMode: "ask" }, queue: { paused: true, pending: [] } };
  const position = { version: 1, atBottom: false, scrollTop: 321, anchor: { index: 500, key: "fixture", offset: 20 } };
  const results = await Promise.all([
    storage.saveComposerState(folder, chat.id, state), storage.setAvatar(folder, chat.id, "🚀"),
    storage.saveReadingPosition(folder, chat.id, position), storage.setPinned(folder, chat.id, true),
    storage.rename(folder, chat.id, "Renamed"), storage.save(folder, chat),
  ]);
  assert.ok(results.every(result => result.ok), JSON.stringify(results));
  await storage.drain();
  const disk = JSON.parse(await fs.readFile(filename, "utf8"));
  assert.deepEqual(disk.messages, chat.messages);
  assert.equal(disk.composerState.draft.text, state.draft.text);
  assert.deepEqual(disk.readingPosition, position);
  assert.equal(disk.avatarEmoji, "🚀"); assert.equal(disk.title, "Renamed"); assert.equal(disk.pinned, true);
  const removed = await Promise.all([storage.remove(folder, chat.id), storage.saveComposerState(folder, chat.id, state),
    storage.saveReadingPosition(folder, chat.id, position)]);
  assert.ok(removed.every(result => result.ok));
  await assert.rejects(fs.access(filename), { code: "ENOENT" });
});

test("malformed worker JSON stays untouched and surfaces parse failures", async t => {
  const { filename } = await fixture(t);
  await fs.writeFile(filename, "{broken");
  await assert.rejects(worker.request("read", { filename }), SyntaxError);
  assert.equal(await fs.readFile(filename, "utf8"), "{broken");
});

test("worker cached prefetches observe full, draft and reading commits without retaining deleted chats", async t => {
  const { folder, filename, chat } = await fixture(t);
  const storage = createChatStorage();
  await worker.request("window", { filename });
  const next = { ...chat, messages: [...chat.messages, { role: "user", content: "New message" }] };
  assert.equal((await storage.save(folder, next)).ok, true);
  assert.equal((await worker.request("read", { filename })).messages.at(-1).content, "New message");
  const state = { version: 1, draft: { text: "New draft", quotes: [], attachments: [], kb: [],
    provider: "openai", model: "fixture", effort: "", permissionMode: "ask" }, queue: { paused: true, pending: [] } };
  assert.equal((await storage.saveComposerState(folder, chat.id, state)).ok, true);
  assert.equal((await worker.request("read", { filename })).composerState.draft.text, "New draft");
  const position = { version: 1, atBottom: false, scrollTop: 321, anchor: { index: 50, key: "fixture", offset: 20 } };
  assert.equal((await storage.saveReadingPosition(folder, chat.id, position)).ok, true);
  assert.equal((await worker.request("window", { filename })).messageWindow.start, 38);
  assert.equal((await storage.remove(folder, chat.id)).ok, true);
  await assert.rejects(worker.request("read", { filename }), { code: "ENOENT" });
});

test("history metadata carries each chat's saved work as counts only and follows atomic replacements", async t => {
  const { filename, chat } = await fixture(t, 4);
  const selection = { provider: "claude", model: "claude-fixture", effort: "high", permissionMode: "ask" };
  const draft = (text, extra = {}) => ({ text, quotes: [], attachments: [], kb: [], ...selection, ...extra });
  const entry = (id, text) => ({ id, text, attachments: [], kb: [], ...selection });
  const saved = { ...chat,
    composerState: { version: 1, draft: draft("SECRET DRAFT", { attachments: [{ name: "plan.pdf", path: "/fixture/plan.pdf" }] }),
      queue: { paused: false, pending: [entry("queued-one", "SECRET QUEUED")] },
      scheduled: [{ ...entry("scheduled-one", "SECRET LATER"), sendAt: "2031-01-01T09:00:00.000Z" }] },
    tasks: [{ id: "task-one", text: "SECRET TASK", done: true }, { id: "task-two", text: "Open task", done: false }],
    messages: [...chat.messages, { role: "assistant", content: "Working", status: "complete", subagents: [
      { id: "agent-running", title: "SECRET AGENT", status: "running" },
      { id: "agent-waiting", title: "Finished agent", status: "completed", nativeStatus: "completed" }] }] };
  await fs.writeFile(filename, JSON.stringify(saved));
  // The identifier scan and the history scan describe the same version.
  assert.deepEqual((await worker.request("identifier", { filename })).identifier, chat.identifier);
  const metadata = await worker.request("metadata", { filename });
  assert.deepEqual(metadata.state, { draft: true, attachments: 1, queued: 1, scheduled: 1,
    tasks: { done: 1, total: 2 }, subagents: { completed: 0, running: 1, waiting: 1, failed: 0, total: 2 } });
  assert.equal(metadata.provider, "claude");
  assert.doesNotMatch(JSON.stringify(metadata), /SECRET/);
  const temporary = `${filename}.replacement`;
  for (const agent of saved.messages.at(-1).subagents) {
    agent.resolution = { source: "llm", previousStatus: agent.status, resolvedAt: "2026-09-02T10:00:00Z", summary: "The parent verified the result." };
    agent.status = "completed";
  }
  await fs.writeFile(temporary, JSON.stringify({ ...saved, composerState: undefined, tasks: saved.tasks.map(task => ({ ...task, done: true })) }));
  await fs.rename(temporary, filename);
  assert.deepEqual((await worker.request("metadata", { filename })).state,
    { tasks: { done: 2, total: 2 }, subagents: { completed: 2, running: 0, waiting: 0, failed: 0, total: 2 } });
  await fs.rm(filename);
  await assert.rejects(worker.request("metadata", { filename }), { code: "ENOENT" });
});

test("many chats are described concurrently on the scan threads with the same results as one by one", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-storage-scan-worker-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  assert.ok(Number.isSafeInteger(worker.scanThreads) && worker.scanThreads >= 0 && worker.scanThreads <= 4);
  const filenames = [];
  for (let index = 0; index < 64; index++) {
    const id = `chat-${index}`, filename = chatFile(folder, id);
    await fs.mkdir(path.dirname(filename));
    await fs.writeFile(filename, JSON.stringify({ id, title: `Chat ${index}`, provider: "openai", model: "fixture", permissionMode: "ask",
      messages: [{ role: "user", content: `Message ${index}` }], tasks: Array.from({ length: index % 5 }, (_, task) =>
        ({ id: `task-${task}`, text: `Task ${task}`, done: task % 2 === 0 })) }));
    filenames.push(filename);
  }
  const parallel = await Promise.all(filenames.map(filename => worker.request("metadata", { filename })));
  const serial = [];
  for (const filename of filenames) serial.push(await worker.request("metadata", { filename }));
  assert.deepEqual(parallel, serial);
  assert.deepEqual(parallel.map(item => item.title), filenames.map((_, index) => `Chat ${index}`));
  assert.deepEqual(parallel[4].state, { tasks: { done: 2, total: 4 } });
  assert.deepEqual(parallel[5].state, {});
});

test("worker reads and metadata scans keep unidentified transcripts byte-for-byte intact", async t => {
  const {filename, chat} = await fixture(t);
  delete chat.identifier;
  delete chat.identifierColor;
  chat.messages.push({role: "user", content: "Quoted", quotes: ["Message 1"]});
  const bytes = JSON.stringify(chat, null, 2);
  await fs.writeFile(filename, bytes);
  assert.equal((await worker.request("metadata", {filename})).identifier, undefined);
  assert.deepEqual(await worker.request("read", {filename}), chat);
  assert.equal(await fs.readFile(filename, "utf8"), bytes);
});
