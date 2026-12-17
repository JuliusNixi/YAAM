const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createChatStorage } = require("../src/main/chat-storage");
const agents = require("../src/renderer/js/chat-subagents");
const { seed } = require("../src/renderer/js/chat-subagent-conversation");
const { continuationId } = require("../src/main/chat-subagent-delete");
const completed = { id: "native-done", aliases: ["/root/review"], title: "Review", status: "completed", resolution: { source: "llm", summary: "Verified", resolvedAt: "2026-09-27T09:00:00Z" }, input: "Task", output: "ERASED_CHILD_LOG" };
const failed = { id: "native-failed", title: "Failed", status: "failed", output: "KEEP_FAILED" };
const running = { id: "native-running", title: "Running", status: "running", output: "KEEP_RUNNING" };
const resolved = { id: "native-resolved", title: "Resolved", status: "failed", output: "ERASED_RESOLVED_LOG",
  resolution: { source: "llm", summary: "Verified", previousStatus: "failed", resolvedAt: "2026-09-20T22:00:00.000Z" } };
const clone = value => JSON.parse(JSON.stringify(value));
const storage = options => createChatStorage({ useWorker: false, getIdentifierWords: () => ["sun"],
  getIdentifierLists: () => ({ en: ["sun"] }), randomInt: () => 0, ...options });

async function fixture(t, options) {
  const root = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-agent-delete-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "YAAM-data", "chats"); await fs.mkdir(folder, { recursive: true });
  const store = storage(options);
  const parent = { id: "chat-parent", title: "Parent", provider: "openai", model: "test", permissionMode: "ask", messages: [
    { role: "user", content: "KEEP_USER", attachments: [{ path: "/external/shared.txt" }] },
    { role: "assistant", content: "KEEP_PARENT\n<<<YAAM_TOOL:Result · Task>>>native-done ERASED_CHILD_LOG<<<END_YAAM_TOOL>>>",
      subagents: [clone(completed), clone(failed), clone(running), clone(resolved)] },
  ], compaction: { summary: "ERASED_CHILD_LOG in old summary", through: 1 }, dismissedSubagents: [] };
  await store.save(folder, parent);
  const child = seed(parent, completed, continuationId(parent.id, completed.id));
  await store.save(folder, child);
  for (const name of ["output", "tmp"]) {
    await fs.writeFile(path.join(folder, child.id, name, "private.txt"), "ERASED_CHILD_LOG");
  }
  const media = path.join(folder, child.id, "media");
  await fs.mkdir(media, { recursive: true });
  await fs.writeFile(path.join(media, "private.txt"), "ERASED_CHILD_LOG");
  const legacy = path.join(root, ".YAAM", "media", "chats", child.id);
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, "old.txt"), "EXTERNAL_ARCHIVE");
  await fs.mkdir(path.join(folder, "unrelated", "output"), { recursive: true });
  await fs.writeFile(path.join(folder, "unrelated", "output", "keep.txt"), "KEEP_UNRELATED");
  await fs.mkdir(path.join(root, ".YAAM", "media", "chats", "unrelated"), { recursive: true });
  await fs.writeFile(path.join(root, ".YAAM", "media", "chats", "unrelated", "keep.txt"), "KEEP_UNRELATED");
  await store.archiveSubagent(folder, parent.id, completed.id);
  await store.archiveSubagent(folder, parent.id, resolved.id);
  const read = async id => JSON.parse(await fs.readFile(path.join(folder, id, `${id}.json`), "utf8"));
  return { root, folder, store, parent, child, read };
}

test("completed and resolved archive entries and their owned files are physically removed; active and failed remain", async t => {
  const { root, folder, store, parent, child, read } = await fixture(t);
  const nativeIndex = path.join(folder, parent.id, "subagent-index.json");
  const keepId = continuationId(parent.id, running.id);
  await fs.writeFile(nativeIndex, JSON.stringify({version: 1, agents: {
    [completed.id]: child.id, "/root/review": child.id, [running.id]: keepId,
  }, managed: { [completed.id]: {pending: []}, [running.id]: {pending: []} }}));
  const result = await store.deleteCompletedSubagents(folder, parent.id, [completed.id, failed.id, running.id, resolved.id]);
  assert.equal(result.ok, true); assert.ok(result.continuationIds.includes(child.id));
  const saved = await read(parent.id);
  assert.deepEqual(agents.archive(saved.messages).map(item => item.id), [failed.id, running.id]);
  assert.equal(saved.compaction, undefined); assert.equal(saved.contextInvalidated, true);
  assert.doesNotMatch(JSON.stringify(saved), /ERASED_CHILD_LOG|ERASED_RESOLVED_LOG/);
  assert.match(saved.messages[1].content, /KEEP_PARENT/); assert.equal(saved.messages[0].content, "KEEP_USER");
  await assert.rejects(read(child.id), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(folder, child.id)), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(await fs.readFile(nativeIndex, "utf8")).agents, { [running.id]: keepId });
  assert.deepEqual(JSON.parse(await fs.readFile(nativeIndex, "utf8")).managed, { [running.id]: {pending: []} });
  assert.equal(await fs.readFile(path.join(root, ".YAAM", "media", "chats", child.id, "old.txt"), "utf8"), "EXTERNAL_ARCHIVE");
  assert.equal(await fs.readFile(path.join(folder, "unrelated", "output", "keep.txt"), "utf8"), "KEEP_UNRELATED");
  assert.equal(await fs.readFile(path.join(root, ".YAAM", "media", "chats", "unrelated", "keep.txt"), "utf8"), "KEEP_UNRELATED");
});

test("stale saves after restart cannot restore deleted logs, checkpoints or continuations; fresh compactions persist", async t => {
  const { folder, store, parent, child, read } = await fixture(t);
  const result = await store.deleteCompletedSubagents(folder, parent.id, [completed.id]);
  assert.equal(result.ok, true);
  const reopened = storage(); await reopened.save(folder, parent);
  let saved = await read(parent.id);
  assert.equal(agents.archive(saved.messages).some(item => item.id === completed.id), false);
  assert.equal(saved.compaction, undefined); assert.doesNotMatch(saved.messages[1].content, /ERASED_CHILD_LOG/);
  assert.equal((await reopened.save(folder, child)).deleted, true);
  await assert.rejects(read(child.id), { code: "ENOENT" });
  saved.compaction = { summary: "Fresh remaining context", through: 1 };
  await reopened.save(folder, saved);
  assert.equal((await read(parent.id)).compaction.summary, "Fresh remaining context");
});

test("canonical-only spawn records disappear while a reused alias with another native ID stays", () => {
  const chat = { messages: [{ role: "assistant", subagents: [{ id: "/root/review", status: "completed" }, completed] }] };
  agents.purge(chat, [completed.id]); assert.deepEqual(agents.archive(chat.messages), []);
  const reused = { messages: [{ role: "assistant", subagents: [completed,
    { id: "/root/review", status: "running" }, { id: "new-native", aliases: ["/root/review"], status: "running", output: "Keep new" }] }] };
  agents.purge(reused, [completed.id, "/root/review"]);
  assert.equal(agents.archive(reused.messages).some(item => agents.idsOf(item).has("new-native")), true);
  assert.equal(agents.deleted({ id: "new-native", aliases: ["/root/review"] }, [completed.id, "/root/review"]), false);
});

test("active continuations and unresolved descendants protect their completed original task", async t => {
  const { folder, store, parent, child, read } = await fixture(t);
  let result = await store.deleteCompletedSubagents(folder, parent.id, [completed.id], { isBusy: id => id === child.id });
  assert.deepEqual(result.deletedIds, []); assert.ok(await read(child.id));
  child.messages.push({ role: "assistant", content: "Nested result", subagents: [failed] }); await fs.writeFile(path.join(folder, child.id, `${child.id}.json`), JSON.stringify(child));
  result = await store.deleteCompletedSubagents(folder, parent.id, [completed.id]);
  assert.deepEqual(result.deletedIds, []); assert.ok(await read(child.id));
});

test("a changed child snapshot is rechecked after its serialized save", async t => {
  const base = await fixture(t);
  let resume, entered;
  const paused = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const filename = path.join(base.folder, base.child.id, `${base.child.id}.json`); let intercept = true;
  const fileSystem = { ...fs, readFile: async (...args) => {
    const result = await fs.readFile(...args);
    if (args[0] === filename && intercept) { intercept = false; entered(); await gate; }
    return result;
  } };
  const store = storage({ fileSystem });
  const deletion = store.deleteCompletedSubagents(base.folder, base.parent.id, [completed.id]);
  await paused;
  base.child.messages.push({ role: "assistant", subagents: [failed] });
  await fs.writeFile(filename, JSON.stringify(base.child)); resume();
  const result = await deletion;
  assert.equal(result.ok, false); assert.equal(result.errorKey, "The subagent archive changed. Please try again.");
  assert.ok(await base.read(base.child.id));
});

test("a failed parent commit can retry after child files were already removed", async t => {
  const base = await fixture(t); let fail = true;
  const store = storage({ fileSystem: { ...fs, rename: async (from, to) => {
    if (fail && to === path.join(base.folder, base.parent.id, `${base.parent.id}.json`)) { fail = false; throw new Error("Simulated disk failure"); }
    return fs.rename(from, to);
  } } });
  assert.equal((await store.deleteCompletedSubagents(base.folder, base.parent.id, [completed.id])).ok, false);
  await assert.rejects(base.read(base.child.id), { code: "ENOENT" });
  assert.ok(await fs.stat(path.join(path.dirname(base.folder), ".chat-metadata", ".subagent-delete-chat-parent.json")));
  const retried = await storage().deleteCompletedSubagents(base.folder, base.parent.id, [completed.id]);
  assert.equal(retried.ok, true); assert.ok(retried.continuationIds.includes(base.child.id));
  assert.equal(agents.archive((await base.read(base.parent.id)).messages).some(item => item.id === completed.id), false);
  await assert.rejects(fs.stat(path.join(path.dirname(base.folder), ".chat-metadata", ".subagent-delete-chat-parent.json")), { code: "ENOENT" });
});

test("symlinked data namespaces are refused without touching the target", async t => {
  const { root, folder, store, parent, child, read } = await fixture(t);
  const dir = path.join(folder, child.id, "output");
  await fs.rm(dir, { recursive: true }); await fs.symlink(path.join(folder, "unrelated", "output"), dir);
  assert.equal((await store.deleteCompletedSubagents(folder, parent.id, [completed.id])).ok, false);
  assert.ok(await read(child.id));
  assert.equal(await fs.readFile(path.join(dir, "keep.txt"), "utf8"), "KEEP_UNRELATED");
});

test("parent native snapshot resume is invalidated while unrelated saved and active data remain", async t => {
  const { root, folder, store, parent, read } = await fixture(t);
  const dir = path.join(folder, parent.id, "tmp"); await fs.mkdir(dir, { recursive: true });
  for (const name of ["native-provider-old", "provider-active"]) {
    await fs.mkdir(path.join(dir, name)); await fs.writeFile(path.join(dir, name, "session.txt"), "LOG");
  }
  await fs.writeFile(path.join(dir, "provider-session.json"), "{}");
  const result = await store.deleteCompletedSubagents(folder, parent.id, [completed.id]); assert.equal(result.ok, true);
  assert.equal(await fs.readFile(path.join(dir, "provider-session-generation"), "utf8"), result.deletionVersion);
  assert.equal(await fs.readFile(path.join(dir, "native-provider-old/session.txt"), "utf8"), "LOG");
  await assert.rejects(fs.stat(path.join(dir, "provider-session.json")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(dir, "provider-active/session.txt"), "utf8"), "LOG");
  assert.ok(await read(parent.id));
});

test("mixed MCP JSON loses only the deleted summary and its duplicate nested text", () => {
  const payload = { summaries: [{ id: completed.id, result: "ERASED_MIXED_RESULT" },
    { id: running.id, task: "KEEP_MIXED_TASK" }], total: 2, nextOffset: null };
  const chat = { messages: [{ role: "assistant", subagents: [completed, running],
    content: `Parent prose stays\n<<<YAAM_TOOL:mcp__YAAM_subagent_name_sys__get_subagent_summaries>>>\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n<<<END_YAAM_TOOL>>>` }] };
  agents.purge(chat, [completed.id]);
  assert.doesNotMatch(chat.messages[0].content, /ERASED_MIXED_RESULT|native-done/);
  assert.match(chat.messages[0].content, /KEEP_MIXED_TASK/);
  assert.match(chat.messages[0].content, /"total": 1/);
});

test("orphan owned directories are removed even when continuation JSON is missing", async t => {
  const { root, folder, store, parent, child } = await fixture(t);
  await fs.unlink(path.join(folder, child.id, `${child.id}.json`));
  assert.equal((await store.deleteCompletedSubagents(folder, parent.id, [completed.id])).ok, true);
  await assert.rejects(fs.stat(path.join(folder, child.id)), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(root, ".YAAM", "media", "chats", child.id, "old.txt"), "utf8"), "EXTERNAL_ARCHIVE");
});

test("a deletion journal cannot redirect cleanup to another parent's continuation", async t => {
  const { folder, store, parent, child, read } = await fixture(t);
  const wrong = { id: continuationId("unrelated-parent", "other-agent"), parentId: "unrelated-parent", agentId: "other-agent" };
  await fs.mkdir(path.join(path.dirname(folder), ".chat-metadata"), {recursive: true});
  await fs.writeFile(path.join(path.dirname(folder), ".chat-metadata", ".subagent-delete-chat-parent.json"), JSON.stringify({ parentId: parent.id,
    deletedIds: [completed.id], children: [wrong], deletionVersion: "generation" }));
  assert.equal((await store.deleteCompletedSubagents(folder, parent.id, [completed.id])).ok, false);
  assert.ok(await read(child.id));
});

test("unsafe journal generations and symlinked retry targets cannot redirect filesystem writes", async t => {
  const { root, folder, store, parent, child, read } = await fixture(t);
  const journalFile = path.join(path.dirname(folder), ".chat-metadata", ".subagent-delete-chat-parent.json");
  await fs.mkdir(path.dirname(journalFile), {recursive: true});
  const journal = { parentId: parent.id, deletedIds: [completed.id], deletionVersion: "../../unsafe",
    children: [{ id: child.id, parentId: parent.id, agentId: completed.id }] };
  await fs.writeFile(journalFile, JSON.stringify(journal));
  assert.equal((await store.deleteCompletedSubagents(folder, parent.id, [completed.id])).ok, false);
  assert.ok(await read(child.id));
  journal.deletionVersion = "safe-generation"; await fs.writeFile(journalFile, JSON.stringify(journal));
  const target = path.join(root, "unrelated.json"); await fs.writeFile(target, "KEEP_UNRELATED");
  await fs.unlink(path.join(folder, child.id, `${child.id}.json`)); await fs.symlink(target, path.join(folder, child.id, `${child.id}.json`));
  assert.equal((await store.deleteCompletedSubagents(folder, parent.id, [completed.id])).ok, false);
  assert.equal(await fs.readFile(target, "utf8"), "KEEP_UNRELATED");
});
