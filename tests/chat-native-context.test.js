const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { checkpoint } = require("../src/main/chat-native-context");
const { createChatStorage } = require("../src/main/chat-storage");
const { chatFile } = require("../src/shared/project-layout");

const child = { id: "child", title: "Verificare dati", status: "completed", input: "CHILD_SECRET",
  resolution: { source: "llm", summary: "Verified", resolvedAt: "2026-09-27T10:00:00Z" } };
const parent = () => ({ id: "parent", provider: "openai", permissionMode: "ask", messages: [
  { role: "user", content: "Controlla" }, { role: "assistant", content: "Parent answer", subagents: [child] }] });

test("native archive checkpoint excludes the archived child and raw tool copies", () => {
  const chat = parent();
  chat.messages[1].content += "<<<YAAM_TOOL>>>child CHILD_SECRET<<<END_YAAM_TOOL>>>";
  chat.dismissedSubagents = [child.id];
  const text = checkpoint(chat);
  assert.doesNotMatch(text, /CHILD_SECRET|Verificare dati/);
  assert.match(text, /Parent answer/);
  assert.equal(chat.messages[1].subagents.length, 1, "historical UI data remains intact");
});

test("native compaction checkpoint contains the summary and pending child ledger", () => {
  const chat = parent();
  chat.messages[1].subagents[0] = { ...child, id: "pending", status: "waiting", resolution: null };
  chat.compaction = { summary: "Saved summary", through: 2 };
  const text = checkpoint(chat);
  assert.match(text, /Saved summary/);
  assert.match(text, /pending/);
  assert.doesNotMatch(text, /Parent answer/);
});

test("parent checkpoints identify the current child generation after late retired snapshots", () => {
  const chat = parent();
  const current = { ...child, status: "running", input: "CURRENT_TASK", resolution: null, nativeActiveId: "child-generation-two",
    nativeGeneration: 2, retiredNativeIds: [child.id, "child-generation-one"], contextUpdating: false };
  chat.messages[1].subagents = [current];
  chat.messages.push({ role: "assistant", subagents: [{ ...current, nativeActiveId: "child-generation-one",
    nativeGeneration: 1, retiredNativeIds: [child.id], contextUpdating: true, status: "completed", input: "OLD_TASK",
    answerText: "OLD_RESULT", resolution: child.resolution }] });
  const payload = JSON.parse(checkpoint(chat).split("\n").at(-1));
  assert.equal(payload.subagents.length, 1);
  assert.equal(payload.subagents[0].id, child.id);
  assert.equal(payload.subagents[0].nativeActiveId, "child-generation-two");
  assert.equal(payload.subagents[0].nativeGeneration, 2);
  assert.equal(payload.subagents[0].contextUpdating, false);
  assert.equal(payload.subagents[0].status, "running");
  assert.equal(payload.subagents[0].task, "CURRENT_TASK");
  assert.doesNotMatch(JSON.stringify(payload.subagents), /OLD_TASK|OLD_RESULT|Verified/);
});

test("native checkpoints preserve authorized file and chat references", () => {
  const chat = parent();
  chat.messages[0].attachments = [{ path: "/tmp/authorized.png", name: "Image", kind: "file" }];
  chat.compaction = { summary: "Summary", through: 2, references: {
    attachments: [{ path: "/tmp/earlier.pdf", name: "Earlier", kind: "file" }] } };
  assert.match(checkpoint(chat), /authorized.png/);
  assert.match(checkpoint(chat), /earlier.pdf/);
});

test("archive commits only after native context ACK and a rejection preserves both conversations", async t => {
  const folder = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-native-archive-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  let allow = false, attempts = 0;
  const store = createChatStorage({ useWorker: false, replaceNativeContext: async (_folder, chat, reason) => {
    attempts++;
    assert.equal(reason, "archive");
    assert.doesNotMatch(checkpoint(chat), /CHILD_SECRET/);
    const before = JSON.parse(await fs.readFile(chatFile(folder, chat.id), "utf8"));
    assert.equal(before.dismissedSubagents, undefined);
    return allow ? { ok: true, contextReplaced: true, release: async () => {
      const committed = JSON.parse(await fs.readFile(chatFile(folder, chat.id), "utf8"));
      assert.ok(committed.dismissedSubagents.includes("child"), "release follows durable archive commit");
      return { ok: true };
    } } : { ok: false, detail: "Native refusal" };
  } });
  await store.save(folder, parent());
  const denied = await store.archiveSubagent(folder, "parent", "child");
  assert.equal(denied.ok, false); assert.equal(denied.detail, "Native refusal");
  assert.equal(JSON.parse(await fs.readFile(chatFile(folder, "parent"), "utf8")).dismissedSubagents, undefined);
  allow = true;
  assert.equal((await store.archiveSubagent(folder, "parent", "child")).ok, true);
  assert.equal(attempts, 2);
});

test("a rejected native compaction never publishes its checkpoint", async t => {
  const folder = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-native-compact-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const store = createChatStorage({ useWorker: false,
    replaceNativeContext: async () => ({ ok: false, detail: "Unverified native operation" }) });
  const chat = parent();
  assert.equal((await store.save(folder, chat)).ok, true);
  chat.compaction = { summary: "Short", through: 2 };
  const result = await store.save(folder, chat);
  assert.equal(result.ok, false);
  assert.equal(result.detail, "Unverified native operation");
  assert.equal(JSON.parse(await fs.readFile(chatFile(folder, "parent"), "utf8")).compaction, undefined);
});

test("an inactive native session cannot restore its pre-compaction snapshot", async t => {
  const project = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-native-stale-"));
  const folder = path.join(project, "YAAM-data", "chats");
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  const store = createChatStorage({ useWorker: false, replaceNativeContext: async () => ({ ok: true, inactive: true }) });
  const chat = { ...parent(), id: "chat-parent" };
  chat.providerSession = { provider: "openai", model: "gpt-6-astra", sessionId: "old-session" };
  assert.equal((await store.save(folder, chat)).ok, true);
  const directory = path.join(folder, chat.id, "tmp");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "provider-session.json"), JSON.stringify(chat.providerSession));
  chat.compaction = { summary: "Fresh context", through: 2 };
  assert.equal((await store.save(folder, chat)).ok, true);
  const saved = JSON.parse(await fs.readFile(chatFile(folder, chat.id), "utf8"));
  assert.equal(saved.providerSession, undefined);
  assert.equal(saved.contextInvalidated, true);
  await assert.rejects(fs.readFile(path.join(directory, "provider-session.json")), { code: "ENOENT" });
  assert.ok(await fs.readFile(path.join(directory, "provider-session-generation"), "utf8"));
});

test("a failed disk commit aborts the native transaction instead of releasing followups", async t => {
  const folder = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-native-commit-fail-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  let fail = false;
  const releases = [];
  const store = createChatStorage({ useWorker: false, fileSystem: { ...fs, rename: async (...args) => {
    if (fail && args[1] === chatFile(folder, "parent")) throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
    return fs.rename(...args);
  } }, replaceNativeContext: async () => ({ ok: true, contextToken: "transaction", release: async committed => {
    releases.push(committed); return { ok: true };
  } }) });
  const chat = parent();
  assert.equal((await store.save(folder, chat)).ok, true);
  fail = true;
  chat.compaction = { summary: "Unsaved", through: 2 };
  assert.equal((await store.save(folder, chat)).ok, false);
  assert.deepEqual(releases, [false]);
  assert.equal(JSON.parse(await fs.readFile(chatFile(folder, "parent"), "utf8")).compaction, undefined);
});

test("a rejected release reports the durable checkpoint and its failure separately", async t => {
  const folder = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-native-release-fail-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const store = createChatStorage({ useWorker: false, replaceNativeContext: async () => ({ ok: true,
    contextToken: "transaction", release: async () => ({ ok: false, deliveryUncertain: true, detail: "Release refused" }) }) });
  const chat = parent();
  assert.equal((await store.save(folder, chat)).ok, true);
  chat.compaction = { summary: "Saved", through: 2 };
  const result = await store.save(folder, chat);
  assert.equal(result.ok, false); assert.equal(result.saved, true); assert.equal(result.detail, "Release refused");
  assert.equal(JSON.parse(await fs.readFile(chatFile(folder, "parent"), "utf8")).compaction.summary, "Saved");
});
