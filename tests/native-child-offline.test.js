const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { createChatRunPool } = require("../src/main/chat-run");
const { createChatStorage } = require("../src/main/chat-storage");
const { createOfflineCheckpoints, pending, maintenancePayload } = require("../src/main/native-child-offline");
const { configKey } = require("../src/main/live-chat-runner");
const { checkpoint } = require("../src/main/chat-native-context");
const { chatFile } = require("../src/shared/project-layout");

const scope = { senderId: 9, projectRoot: __dirname };
const request = { conversationId: "parent", requestId: "user-turn", provider: "claude", model: "same", effort: "high",
  prompt: "DEPENDENT USER WORK", liveSession: true };
const ticket = { agentId: "native-child", token: "saved", context: "EXACT SAVED SUMMARY" };
const defer = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function fixture({ pause, prepared = { ok: true, contextReplaced: true, contextToken: "native-ack" } } = {}) {
  const calls = [];
  let items = [ticket], created = 0;
  const offlineCheckpoints = { pending: () => items, maintenancePayload: payload => ({ ...payload,
    requestId: "maintenance", prompt: "HOST MAINTENANCE ONLY" }),
    prepare: async payload => { calls.push(["offline", payload]); return { ok: true, nativePending: true, contextToken: "offline" }; },
    finish: async (_root, payload, committed) => { calls.push(["offline-release", payload, committed]); return { ok: true }; } };
  const pool = createChatRunPool({ offlineCheckpoints, createRunner: () => {
    created++;
    return { hasActiveRun: () => true, runChat: async payload => {
      calls.push(["run", payload]); if (pause && payload.requestId === "maintenance") await pause.promise;
      return { ok: true, requestId: payload.requestId };
    }, replaceContext: async payload => {
      calls.push(["native", payload]);
      if (payload.operation === "release") { items = []; return { ok: true, released: true }; }
      return prepared;
    }, stopChat: async requestId => { calls.push(["stop", requestId]); return { ok: true, stopped: true }; }, holdChatSession: () => {},
    followupChat: async () => { calls.push(["followup"]); return { ok: true }; },
    controlSubagent: async () => { calls.push(["control"]); return { ok: true }; } };
  } });
  return { pool, calls, offlineCheckpoints, count: () => created };
}

test("pending offline context uses one ordinary parent runtime and native ACK before dependent input", async () => {
  const f = fixture();
  assert.equal((await f.pool.runChat(request, null, scope)).ok, true);
  assert.equal(f.count(), 1);
  assert.deepEqual(f.calls.map(call => call[0]), ["run", "native", "native", "run"]);
  assert.doesNotMatch(f.calls[0][1].prompt, /DEPENDENT/);
  assert.equal(f.calls[1][1].context, ticket.context);
  assert.equal(f.calls[1][1].offlineToken, ticket.token);
  assert.equal(f.calls[2][1].operation, "release");
  assert.equal(f.calls[3][1].prompt, request.prompt);
  assert.equal((await f.pool.replaceContext({ conversationId: "parent", agentId: "native-child",
    context: "NEXT", checkpointChat: {} }, { projectRoot: scope.projectRoot })).ok, true);
  assert.equal(f.count(), 1, "a live parent never starts another runtime for compaction");
  assert.equal(f.calls.at(-1)[0], "native");
});

test("an OK without native context ACK never releases user work", async () => {
  const f = fixture({ prepared: { ok: true, inactive: true } });
  const result = await f.pool.runChat(request, null, scope);
  assert.equal(result.ok, false);
  assert.equal(f.calls.filter(call => call[0] === "run").length, 1);
  assert.match(result.detail, /did not acknowledge/);
  assert.equal((await f.pool.followupChat({ ...request, requestId: "after-failure" }, scope)).ok, false);
  assert.equal((await f.pool.controlSubagent({ conversationId: "parent", agentId: "native-child", action: "message" }, scope)).ok, false);
  assert.equal(f.calls.some(call => ["followup", "control"].includes(call[0])), false,
    "the durable checkpoint still blocks ordinary controls after the temporary maintenance barrier is released");
  f.offlineCheckpoints.pending = () => { throw new Error("Saved checkpoint is incomplete"); };
  assert.match((await f.pool.followupChat(request, scope)).detail, /incomplete/);
  assert.match((await f.pool.controlSubagent({ conversationId: "parent", agentId: "native-child", action: "message" }, scope)).detail, /incomplete/);
});

test("maintenance blocks concurrent input and Stop cannot replay the deferred user turn", async () => {
  const pause = defer(), f = fixture({ pause });
  const running = f.pool.runChat(request, null, scope);
  const concurrent = await f.pool.runChat({ ...request, requestId: "concurrent" }, null, scope);
  assert.equal(concurrent.ok, false);
  assert.equal((await f.pool.controlSubagent({ conversationId: "parent", agentId: "native-child", action: "message" }, scope)).ok, false);
  await f.pool.stopChat(request.requestId, scope);
  assert.equal(f.calls.find(call => call[0] === "stop")[1], undefined,
    "Stop must close the host maintenance request even though the UI knows only the deferred user request ID");
  pause.resolve();
  assert.equal((await running).ok, false);
  assert.equal(f.calls.filter(call => call[0] === "run").length, 1);
});

test("stopping an unrelated request cannot cancel deferred checkpoint work", async () => {
  const pause = defer(), f = fixture({ pause });
  const running = f.pool.runChat(request, null, scope);
  await f.pool.stopChat("another-conversation-request", scope);
  await f.pool.stopChat(undefined, { ...scope, senderId: scope.senderId + 1 });
  pause.resolve();
  assert.equal((await running).ok, true);
  assert.equal(f.calls.filter(call => call[0] === "run").length, 2);
});

test("offline save keeps a cross-window barrier until the host commit or abort", async () => {
  const f = fixture();
  const prepare = await f.pool.replaceContext({ conversationId: "parent", agentId: "native-child",
    context: ticket.context, checkpointChat: {} }, scope);
  assert.equal(prepare.nativePending, true);
  assert.equal((await f.pool.runChat(request, null, { ...scope, senderId: 10 })).ok, false);
  assert.equal((await f.pool.replaceContext({ conversationId: "parent", operation: "abort", contextToken: "offline" }, scope)).ok, true);
  assert.equal(f.calls.at(-1)[2], false);
});

async function diskFixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "yaam-offline-checkpoint-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const real = await fs.realpath(root), folder = path.join(real, "YAAM-data/chats");
  const id = "subchat-" + createHash("sha256").update(JSON.stringify(["parent", "original-native"])).digest("hex").slice(0, 40);
  await fs.mkdir(path.join(folder, id), { recursive: true });
  await fs.mkdir(path.join(folder, "parent"), { recursive: true });
  await fs.writeFile(chatFile(folder, "parent"), JSON.stringify({ id: "parent", messages: [{ role: "user", content: "PARENT HISTORY" }] }));
  const snapshot = { version: 1, agentId: "original-native", childChatId: id, parentChatId: "parent", provider: "claude",
    model: "same", effort: "high", permissionMode: "ask", scope: { root: real, chat_id: id, subagent_parent_chat_id: "parent" } };
  await fs.writeFile(path.join(folder, id, "subagent-scope.json"), JSON.stringify(snapshot));
  await fs.writeFile(path.join(folder, id, "native.json"), JSON.stringify({ id: "original-native", parentChatId: "parent",
    title: "Stable title", aliases: [], type: "general-purpose", messages: [], status: "completed" }));
  const chat = { id, provider: "claude", model: "same", effort: "high", permissionMode: "ask", title: "Stable title",
    subagentOrigin: { chatId: "parent", id: "original-native", title: "Stable title", status: "waiting" },
    messages: [{ role: "user", content: "OLD TASK" }], compaction: { summary: "SAVED SUMMARY", through: 1 } };
  return { root: real, folder, chat, snapshot };
}

test("real host helper + chat storage persist offline intent, exact summary and original snapshot", async t => {
  const f = await diskFixture(t);
  const offline = createOfflineCheckpoints({ resolvePython: async () => path.resolve(__dirname, "../engine/.venv/bin/python") });
  let failWrite = false;
  const store = createChatStorage({ useWorker: false, fileSystem: { ...fs, rename: async (...args) => {
    if (failWrite && args[1] === chatFile(f.folder, f.chat.id)) throw new Error("Disk full");
    return fs.rename(...args);
  } }, replaceNativeContext: async (_folder, chat) => {
    const route = { conversationId: "parent", agentId: "original-native", checkpointChat: chat, context: checkpoint(chat) };
    const result = await offline.prepare(f.root, route);
    return { ...result, release: committed => offline.finish(f.root, { ...route, contextToken: result.contextToken }, committed) };
  } });
  const result = await store.save(f.folder, f.chat);
  assert.equal(result.ok, true, result.detail);
  assert.equal(result.nativePending, true);
  const entries = pending(f.root, "parent");
  assert.equal(entries.length, 1);
  assert.match(entries[0].context, /SAVED SUMMARY/);
  const user = { ...request, cwd: f.root, model: "parent-model", effort: "low", historyVersion: 17, permissionMode: "claude:default",
    followupPrompt: "DEPENDENT FOLLOWUP WORK", kb: [{ kind: "mcp", server: "original-server" }], attachments: [{ path: "/unsent/user-only" }] };
  const maintenance = maintenancePayload(user, f.root, entries);
  assert.equal(configKey(maintenance), configKey(user), "history, permission mode and MCP selections retain the live CLI");
  assert.deepEqual(maintenance.attachments, []);
  assert.match(maintenance.prompt, /PARENT HISTORY/);
  assert.doesNotMatch(maintenance.prompt, /DEPENDENT USER WORK|unsent\/user-only/);
  assert.doesNotMatch(maintenance.followupPrompt, /DEPENDENT FOLLOWUP WORK/);
  assert.match(maintenance.followupPrompt, /offline child checkpoint maintenance/);
  const journal = JSON.parse(await fs.readFile(path.join(f.folder, "parent/native-child-generations.json")));
  assert.equal(journal.children["original-native"].phase, "offline");
  assert.equal(journal.children["original-native"].offlineCheckpoint.saved, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.folder, f.chat.id, "subagent-scope.json"))), f.snapshot);
  failWrite = true;
  const failed = await store.save(f.folder, { ...f.chat, compaction: { summary: "NEXT SUMMARY", through: 1 } });
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /offline checkpoint remains blocked/);
  assert.match(failed.detail, /No native context has been changed/);
  assert.doesNotMatch(failed.detail, /native context has changed and remains paused/);
  assert.throws(() => pending(f.root, "parent"), /not saved completely/);
});

test("deleting a child message commits only after its owning session accepts the edited context", async t => {
  const f = await diskFixture(t);
  const filename = chatFile(f.folder, f.chat.id);
  const original = {...f.chat, compaction: undefined, messages: [
    {id: "keep", role: "user", content: "SURVIVING_TASK"},
    {id: "remove", role: "assistant", content: "PRIVATE_REPLY", status: "complete"},
  ]};
  await fs.writeFile(filename, JSON.stringify(original));
  let acknowledge = false, releaseSawCleanDisk = false;
  const store = createChatStorage({replaceNativeContext: async (_folder, _chat, reason, context) => {
    assert.equal(reason, "messageDeletion");
    assert.ok(context.includes("SURVIVING_TASK"));
    assert.ok(!context.includes("PRIVATE_REPLY"));
    if (!acknowledge) return {ok:true, inactive:true};
    return {ok:true, contextReplaced:true, contextToken:"test-ack", release: async committed => {
      releaseSawCleanDisk = committed && !(await fs.readFile(filename, "utf8")).includes("PRIVATE_REPLY");
      return {ok:true};
    }};
  }});
  const edit = {...original, messages: original.messages.slice(0, 1), contextInvalidated: true,
    messageEdit: {id:"remove", version:require("node:crypto").randomUUID(), previousVersion:""}};
  assert.equal((await store.save(f.folder, edit)).ok, false);
  assert.deepEqual(JSON.parse(await fs.readFile(filename)).messages, original.messages);
  acknowledge = true;
  const saved = await store.save(f.folder, edit);
  assert.equal(saved.ok, true, saved.detail);
  assert.equal(releaseSawCleanDisk, true);
  assert.deepEqual(JSON.parse(await fs.readFile(filename)).messages, edit.messages);
});

test("crash before chat save stays blocked and symlink metadata is refused", async t => {
  const f = await diskFixture(t);
  await fs.writeFile(chatFile(f.folder, f.chat.id), JSON.stringify({ ...f.chat, compaction: undefined }));
  const offline = createOfflineCheckpoints({ resolvePython: async () => path.resolve(__dirname, "../engine/.venv/bin/python") });
  assert.equal((await offline.prepare(f.root, { checkpointChat: f.chat, context: checkpoint(f.chat) })).ok, true);
  assert.throws(() => pending(f.root, "parent"), /not saved completely/);
  const filename = path.join(f.folder, "parent/native-child-generations.json");
  await fs.rename(filename, filename + ".original");
  await fs.symlink(filename + ".original", filename);
  assert.throws(() => pending(f.root, "parent"));
});
