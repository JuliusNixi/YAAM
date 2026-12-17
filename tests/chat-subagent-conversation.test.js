const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { identity, identityFor, assignment, seed, refreshSeed } = require("../src/renderer/js/chat-subagent-conversation");
const { archive } = require("../src/renderer/js/chat-subagents");
const { buildPrompt } = require("../src/renderer/js/chat-context");
const { createChatStorage, normalizeSubagentOrigin } = require("../src/main/chat-storage");
const worker = require("../src/main/chat-storage-worker");
const { chatFile } = require("../src/shared/project-layout");

test("Codex v1 assignment bubbles hide the transport header in live and saved conversations", () => {
  const { visibleInput } = require("../src/renderer/js/chat-subagent-conversation");
  const body = "  Controlla il parser.\r\n\nEsempio: [YAAM task title] testo letterale.\n";
  const content = "[YAAM task title] Titolo iniziale\r\n" + body;
  const seed = { role: "user", sender: "parent", subagentSeed: "assignment", content };
  const echo = { role: "user", sender: "parent", content };
  const later = { ...echo };
  const origin = { title: "Titolo aggiornato", selection: { provider: "openai" } };
  const chat = { provider: "openai", subagentOrigin: origin, messages: [seed, echo, later] };
  assert.equal(visibleInput(chat, seed), body);
  origin.inputCapture = { availability: "available", source: "collabAgentToolCall.prompt" };
  assert.equal(visibleInput(chat, echo), body);
  assert.equal(visibleInput(chat, later), content);
  assert.equal(visibleInput(chat, { ...echo, sender: "user" }), content);
  for (const other of [{ type: "managed" }, { selection: { provider: "claude" } },
    { inputCapture: { source: "rawResponseItem/completed", availability: "available" } }]) {
    assert.equal(visibleInput({ ...chat, subagentOrigin: other }, seed), content);
  }
  assert.equal(visibleInput({}, seed), content);
  assert.equal(seed.content, content);
});

test("observed native parent inputs and child compactions survive refresh without changing previous results", async () => {
  const helper = require("../src/renderer/js/chat-subagent-conversation");
  const owner = { id: "parent-native", provider: "claude", model: "fixture", messages: [] };
  const initial = { id: "native", title: "Inspect files", input: "Initial task", status: "waiting", output: "First answer" };
  const chat = seed(owner, initial, await identity(owner.id, initial.id));
  const context = { used: 50, total: 1000, usedKnown: true, totalEstimated: false,
    compactions: [{ id: "native-compact", provider: "claude", status: "completed", trigger: "automatic" }] };
  const item = { ...initial, output: "Second answer", context, messages: [
    { id: "assignment:native", role: "user", sender: "parent", content: "Initial task" },
    { id: "steering", role: "user", sender: "parent", content: "Check another file", timestamp: 1790503200 },
  ] };
  assert.equal(helper.syncNativeInputs(chat, item), true);
  assert.deepEqual(chat.messages.slice(-2).map(message => message.content), ["Check another file", "Second answer"]);
  assert.equal(chat.messages.at(-2).sender, "parent");
  assert.deepEqual(chat.messages.at(-1).context, context);
  assert.equal(chat.messages[1].content, "First answer");
  assert.equal(helper.syncNativeInputs(chat, item), false);
  chat.messages.push({ role: "user", content: "User's newer task" }, { role: "assistant", content: "Third answer" });
  helper.syncNativeInputs(chat, { ...item, output: "Third answer" });
  assert.equal(chat.messages[3].content, "Second answer");
  assert.deepEqual(seed(owner, { ...initial, context }, await identity(owner.id, initial.id)).messages[1].context, context);
});

test("refreshing an edited child keeps deleted native inputs and seed rows out of its history", async () => {
  const helper = require("../src/renderer/js/chat-subagent-conversation");
  const owner = {id: "parent", provider: "claude", messages: []};
  const source = {id: "native", status: "running", input: "Removed assignment", output: "Removed reply",
    inputCapture: {availability: "available"}, messages: [{id: "steer", role: "user", sender: "parent", content: "Removed steer"}]};
  const initial = seed(owner, source, await identity(owner.id, source.id));
  const edited = {...initial, messages: [], messageDeletionVersion: "changed", deletedMessageIds: ["steer"],
    deletedMessageKeys: ["seed:assignment", "seed:result"]};
  assert.equal(refreshSeed(edited, initial), false);
  assert.equal(helper.syncNativeInputs(edited, source), false);
  assert.deepEqual(edited.messages, []);
});

const item = { id: "native-agent", aliases: ["/root/review"], title: "Controllare il report", titleSource: "reported", status: "failed",
  input: "Controllare i dati del report", taskSummary: "Verificare il report", activitySummary: "Ispezionati due file.",
  output: "RAW_REASONING_TOOL_SECRET", failureReason: "Token expired", resultSummary: "", answerText: "" };
const parent = provider => ({ id: `parent-${provider}`, provider, model: "small", effort: "low", permissionMode: "ask", kb: [{ kind: "file", path: "selected.md" }], messages: [
  { role: "user", content: "Parent context", attachments: [{ name: "report.txt", path: "/external/report.txt" }] },
  { role: "assistant", content: "Parent response", subagents: [item] },
] });

test("archive includes old and dismissed agents without reviving root or merging separate native identities", () => {
  const messages = [{ role: "assistant", subagents: [item, { ...item, id: "other-native", status: "completed" },
    { ...item, id: "main", aliases: ["/root"] }] }];
  const records = archive(messages, [], ["other-native"]);
  assert.deepEqual(records.map(record => [record.id, record.hidden]), [["native-agent", false], ["other-native", true]]);
});

test("a late native alias keeps its existing continuation and unrelated markers are rejected", async () => {
  const owner = parent("openai"), old = "/root/review", linked = await identity(owner.id, old);
  assert.equal(await identityFor(owner, { ...item, aliases: [old], continuationId: linked }), linked);
  assert.notEqual(await identityFor({ ...owner, id: "different-parent" }, { ...item, aliases: [old], continuationId: linked }), linked);
  const updated = require("../src/renderer/js/chat-subagents").merge([{ ...item, continuationId: linked }], { ...item, output: "New live output" });
  assert.equal(updated[0].continuationId, linked);
  const summary = require("../src/renderer/js/chat-context").collectSubagentSummaries([{role:"assistant",subagents:updated}])[0];
  assert.equal(summary.continuationId, linked);
  assert.equal(summary.continuationPath, `YAAM-data/chats/${linked}/${linked}.json`);
});

for (const provider of ["openai", "claude", "grok", "qwen", "antigravity"]) test(`${provider}: independent stable continuation preserves authorized references and bounded memory`, async () => {
  const owner = parent(provider), id = await identity(owner.id, item.id);
  assert.equal(await identity(owner.id, item.id), id);
  assert.notEqual(await identity(owner.id, "other-native"), id);
  const chat = seed(owner, item, id, text => text === "RAW_REASONING_TOOL_SECRET" ? "" : text);
  assert.equal(chat.provider, provider);
  assert.equal(chat.messages.find(message => message.subagentSeed === "result").provider, "", "legacy results without a recorded provider remain unattributed");
  assert.equal(chat.subagentOrigin.chatId, owner.id);
  assert.equal(chat.subagentOrigin.failureReason, "Token expired");
  assert.equal(chat.messages[0].attachments, undefined);
  assert.equal(chat.messages[0].kb, undefined);
  assert.deepEqual(chat.kb, [], "creation scope is inherited by the engine snapshot, never from current parent KB");
  const prompt = buildPrompt(chat.messages, { text: "Continua il controllo" }, text => text === "RAW_REASONING_TOOL_SECRET" ? "" : text);
  assert.match(prompt, /Verificare il report/);
  assert.match(prompt, /Ispezionati due file/);
  assert.match(prompt, /Token expired/);
  assert.doesNotMatch(prompt, /RAW_REASONING_TOOL_SECRET/);
  assert.equal(normalizeSubagentOrigin(chat.subagentOrigin, id).id, item.id);
  assert.equal(normalizeSubagentOrigin(chat.subagentOrigin, owner.id), null);
});

test("the original result keeps the provider of its parent reply when the composer changes", async () => {
  const owner = parent("antigravity");
  owner.messages[1].provider = "openai";
  const id = await identity(owner.id, item.id), chat = seed(owner, item, id);
  assert.equal(chat.provider, "antigravity");
  assert.equal(chat.messages[1].provider, "openai");
  const completedAt = "2026-10-12T13:04:02.321Z";
  const child = seed(owner, { ...item, completedAt, selection: { provider: "grok", model: "child", effort: "high" } }, id);
  assert.deepEqual([child.messages[1].sentAt, child.messages[1].provider, child.messages[1].model, child.messages[1].effort],
    [completedAt, "grok", "child", "high"]);
  delete owner.messages[1].provider;
  owner.messages[1].context = { provider: "claude" };
  assert.equal(seed(owner, item, id).messages[1].provider, "claude");
  const unrelated = { ...item, id: "unrelated", aliases: [] };
  owner.messages.push({ role: "assistant", provider: "grok", subagents: [unrelated] });
  assert.equal(seed(owner, item, id).messages[1].provider, "claude");
});

test("the initial message is a recorded task, never a generic label or the parent's attachments", async () => {
  const owner = parent("openai");
  for (const generic of ["Subagent", "Subagent 1", "Worker", "root"]) {
    const legacy = { id: `legacy-${generic}`, title: generic, titleSource: "generic", status: "completed", output: "Recorded result" };
    const chat = seed(owner, legacy, await identity(owner.id, legacy.id));
    assert.equal(chat.messages.length, 1);
    assert.equal(chat.messages[0].role, "assistant");
    assert.equal(chat.messages[0].content, "Recorded result");
    assert.doesNotMatch(JSON.stringify(chat.messages), /external\/report/);
  }
  assert.equal(assignment({ title: "RandomNickname", titleSource: "nickname" }), "");
  assert.equal(assignment({ title: "Verificare le autorizzazioni", titleSource: "reported" }), "");
  assert.equal(assignment({ input: "Original full task", taskSummary: "Task digest" }), "Original full task");
  assert.equal(assignment({ input: "", taskSummary: "Task digest" }), "");
  assert.equal(assignment({ input: "Opaque provider content", inputCapture: { availability: "encrypted" } }), "");
});

test("encrypted native originals remain distinct from summaries after save, merge and reopening", async () => {
  const owner = parent("openai");
  const raw = { id: "encrypted-native", title: "Describe task", taskSummary: "Parent's task digest",
    titleSource: "reported", status: "waiting", input: "", output: "Confirmed result",
    inputCapture: { availability: "encrypted", source: "rawResponseItem/completed", nativeAgentId: "encrypted-native",
      toolCallId: "native-call", itemId: "native-input", parentThreadId: "parent", recipient: "/root/describe_task" } };
  const id = await identity(owner.id, raw.id), current = seed(owner, raw, id);
  assert.equal(current.messages.length, 1);
  assert.deepEqual(current.subagentOrigin.inputCapture, raw.inputCapture);
  current.messages.push({ role: "user", content: "A real follow-up" });
  refreshSeed(current, seed(owner, JSON.parse(JSON.stringify(raw)), id));
  assert.equal(current.messages.some(message => message.subagentSeed === "assignment"), false);
  assert.equal(current.messages.at(-1).content, "A real follow-up");
  const available = { ...raw, input: "The exact original", inputCapture: { ...raw.inputCapture, availability: "available" } };
  refreshSeed(current, seed(owner, available, id));
  assert.equal(current.messages[0].content, "The exact original");
  assert.equal(current.messages.at(-1).content, "A real follow-up");
});

test("reopening preserves stored assignments before and after follow-ups", async () => {
  const owner = parent("openai"), legacy = { id: "legacy", title: "Subagent", titleSource: "generic", status: "completed", output: "Original result" };
  const id = await identity(owner.id, legacy.id), current = seed(owner, legacy, id);
  const oldAssignment = { id: `${id}-assignment`, role: "user", content: "Subagent", attachments: [{ path: "/external/report.txt" }], kb: owner.kb, subagentSeed: "assignment" };
  current.messages.unshift(oldAssignment);
  const before = JSON.stringify(current.messages);
  assert.equal(refreshSeed(current, seed(owner, legacy, id)), false);
  assert.equal(JSON.stringify(current.messages), before);
  current.messages.push({ role: "user", content: "Continue" });
  const started = JSON.stringify(current.messages);
  assert.equal(refreshSeed(current, seed(owner, { ...legacy, output: "Late native result" }, id)), false);
  assert.equal(JSON.stringify(current.messages), started);
});

test("linked conversation survives real storage, is excluded from main history, and stale saves preserve linkage", async t => {
  const dir = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-subagent-storage-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const storage = createChatStorage({ useWorker: true });
  const owner = parent("openai"), id = await identity(owner.id, item.id);
  const chat = seed(owner, item, id, text => text === "RAW_REASONING_TOOL_SECRET" ? "" : text);
  const result = await storage.save(dir, chat);
  assert.equal(result.ok, true);
  chat.messages.push({ role: "user", content: "Seconda richiesta" }, { role: "assistant", content: "Completato", status: "complete" });
  delete chat.subagentOrigin;
  assert.equal((await storage.save(dir, chat)).ok, true);
  const saved = JSON.parse(await fs.readFile(chatFile(dir, id), "utf8"));
  assert.equal(saved.subagentOrigin.chatId, owner.id);
  assert.equal(saved.messages.length, 4);
  assert.equal(saved.title, item.title);
  assert.equal(await worker.request("metadata", { filename: chatFile(dir, id) }), null);
  assert.equal((await worker.request("identifier", { filename: chatFile(dir, id) })).identifier, undefined);
  const parentSaved = await storage.save(dir, owner);
  assert.equal(parentSaved.ok, true);
  const unrelated = { ...parent("claude"), id: "unrelated" };
  await storage.save(dir, unrelated);
  assert.equal((await storage.remove(dir, owner.id)).ok, true);
  await assert.rejects(fs.stat(chatFile(dir, id)), { code: "ENOENT" });
  assert.equal(JSON.parse(await fs.readFile(chatFile(dir, "unrelated"), "utf8")).id, "unrelated");
});

for (const status of ["running", "failed"]) test(`${status}: a native completion refreshes the original result after follow-ups`, async () => {
  const owner = parent("claude"), initial = { ...item, status, output: "Partial native result", failureReason: "Old incomplete capture" };
  const id = await identity(owner.id, initial.id), current = seed(owner, initial, id);
  const followups = [{ role: "user", content: "My continuation" }, { role: "assistant", content: "Follow-up answer", status: "complete" }];
  current.messages.push(...followups);
  const original = current.messages.find(message => message.subagentSeed === "result");
  const final = seed(owner, { ...initial, status: "completed", output: "Verified native final result", failureReason: "" }, id);
  assert.equal(refreshSeed(current, final), true);
  assert.equal(original.content, "Verified native final result");
  assert.equal(original.answerText, final.messages.find(message => message.subagentSeed === "result").answerText);
  assert.doesNotMatch(original.answerText, /Old incomplete capture/);
  assert.deepEqual(current.messages.slice(-2), followups);
  current.subagentOrigin = final.subagentOrigin;
  assert.equal(refreshSeed(current, final), false);
});

test("a native summary before the actual answer remains replaceable after follow-ups and serialization", async () => {
  const owner = parent("claude"), initial = { ...item, status: "running", output: "", failureReason: "" };
  const id = await identity(owner.id, initial.id), chat = seed(owner, initial, id);
  chat.messages.push({ role: "user", content: "My follow-up" }, { role: "assistant", content: "My answer" });
  const notification = { ...initial, status: "completed", resultSummary: "Task completed; answer pending." };
  const notificationSeed = seed(owner, notification, id);
  refreshSeed(chat, notificationSeed);
  chat.subagentOrigin = notificationSeed.subagentOrigin;
  const current = JSON.parse(JSON.stringify(chat));
  const original = current.messages.find(message => message.subagentSeed === "result");
  assert.equal(original.seedPendingResult, true);
  assert.equal(original.content, notification.resultSummary);
  const finalSeed = seed(owner, { ...notification, output: "Detailed authentic native answer." }, id);
  assert.equal(refreshSeed(current, finalSeed), true);
  assert.equal(original.content, "Detailed authentic native answer.");
  assert.equal(original.seedPendingResult, undefined);
  assert.deepEqual(current.messages.slice(-2).map(message => message.content), ["My follow-up", "My answer"]);
  assert.equal(refreshSeed(current, seed(owner, { ...notification, output: "Reused task must not replace the original." }, id)), false);
  assert.equal(original.content, "Detailed authentic native answer.");
});

test("a stopped task can fill its empty seed once when the native completion arrives", async () => {
  const owner = parent("openai");
  const task = { id: "native-stop", input: "Check the queue", status: "running", output: "" };
  const id = await identity(owner.id, task.id);
  const stopped = seed(owner, task, id);
  stopped.subagentOrigin.status = "waiting";
  const completed = { ...task, status: "waiting", nativeStatus: "completed", output: "Native result" };
  const result = () => stopped.messages.find(row => row.subagentSeed === "result");
  for (const changes of [{ input: "Another assignment" }, { id: "other" }, { nativeStatus: "running" }]) {
    assert.equal(refreshSeed(stopped, seed(owner, { ...completed, ...changes }, id)), false);
    assert.equal(result().content, "");
  }
  assert.equal(refreshSeed(stopped, seed(owner, completed, id)), true);
  assert.equal(result().content, completed.output);
  assert.equal(refreshSeed(stopped, seed(owner, { ...completed, output: "Later answer" }, id)), false);
  assert.equal(result().content, completed.output);
});

test("late result refresh requires the same original task and native completion", async () => {
  const owner = parent("claude"), id = await identity(owner.id, item.id);
  const initial = { ...item, status: "running", output: "Original captured result" };
  for (const changes of [
    { input: "New task in the reused native session" },
    { taskSummary: "An unrelated reassignment" },
    { id: "another-native-agent", aliases: [] },
    { resolution: { summary: "Parent resolved it", resolvedAt: "2026-09-22T10:00:00Z", previousStatus: "running", source: "llm" } },
    { output: "", answerText: "", resultSummary: "" },
  ]) {
    const current = seed(owner, initial, id);
    current.messages.push({ role: "user", content: "Continue" });
    const original = current.messages.find(message => message.subagentSeed === "result");
    const final = seed(owner, { ...initial, status: "completed", output: "Other result", ...changes }, id);
    refreshSeed(current, final);
    assert.equal(original.content, "Original captured result", JSON.stringify(changes));
    assert.equal(current.messages.at(-1).content, "Continue");
  }
});

test("reopening replaces only the matching receipt-only seed with the recorded result", async () => {
  const owner = parent("qwen"), title = "Read the report";
  const ack = JSON.stringify({ accepted: true, matched: true, pending: false, agentId: "child-alias", title });
  const receipts = ack + "\n" + ack;
  const raw = { id: "spawn-call", aliases: ["child-alias"], title, titleSource: "reported", status: "completed",
    output: receipts, answerText: receipts, resultSummary: "Report reviewed" };
  const id = await identity(owner.id, raw.id), fresh = seed(owner, raw, id);
  const saved = structuredClone(fresh), original = saved.messages.find(row => row.subagentSeed === "result");
  assert.equal(original.content, raw.resultSummary);
  original.content = receipts;
  original.answerText = receipts + "\n\n[YAAM subagent context]\n" + JSON.stringify({ result: receipts });
  saved.messages.push({ role: "user", content: ack }, { role: "assistant", content: ack });
  assert.equal(refreshSeed(saved, fresh), true);
  assert.equal(original.content, raw.resultSummary);
  assert.doesNotMatch(original.answerText, /"accepted"/);
  assert.deepEqual(saved.messages.slice(-2).map(row => row.content), [ack, ack]);
  assert.equal(refreshSeed(saved, fresh), false);
});

test("reopening preserves recorded results, naming acknowledgements and follow-up JSON", async () => {
  const owner = parent("qwen"), title = "Attendere e salutare";
  const raw = { id: "spawn-call", aliases: ["child-alias"], title, titleSource: "reported", status: "completed", input: title,
    resultSummary: "Risultato aggiornato" };
  const ack = JSON.stringify({ accepted: true, matched: true, pending: false, agentId: "child-alias", title });
  const id = await identity(owner.id, raw.id), fresh = seed(owner, raw, id);
  for (const content of ["Risposta autentica", ack + "\nSaluto autentico", ack.replace("child-alias", "different-child"),
    { text: ack }]) {
    const saved = seed(owner, raw, id), original = saved.messages.find(message => message.subagentSeed === "result");
    original.content = content;
    original.answerText = content + "\n\n[YAAM subagent context]\n{}";
    saved.messages.push({ role: "user", content: ack }, { role: "assistant", content: ack, answerText: ack });
    const before = JSON.stringify(saved.messages);
    assert.equal(refreshSeed(saved, fresh), false);
    assert.equal(JSON.stringify(saved.messages), before);
  }
  const saved = seed(owner, raw, id), original = saved.messages.find(message => message.subagentSeed === "result");
  original.content = ack;
  original.answerText = "Riepilogo autentico\n\n[YAAM subagent context]\n{}";
  saved.messages.push({ role: "user", content: "Continua" });
  assert.equal(refreshSeed(saved, fresh), false);
  assert.equal(original.content, ack);
  assert.equal(original.answerText, "Riepilogo autentico\n\n[YAAM subagent context]\n{}");
});
