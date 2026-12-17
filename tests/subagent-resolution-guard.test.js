const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const cases = require("./fixtures/subagent-resolution-cases.json");
const evidenceCases = require("./fixtures/subagent-resolution-evidence-cases.json");
const context = require("../src/renderer/js/chat-context");
const agents = require("../src/renderer/js/chat-subagents");
const { createChatStorage } = require("../src/main/chat-storage");
const { chatFile } = require("../src/shared/project-layout");
const failure = "The tool had already completed; its output was discarded.";
const resolution = summary => ({ source: "llm", summary, resolvedAt: "2026-10-03T23:17:01Z", previousStatus: "failed" });
const record = (summary = cases[0].summary) => ({ id: "church-child", title: "Aspettatore e Salutatore", status: "completed",
  nativeStatus: "failed", resolution: resolution(summary), failureReason: failure, output: failure });

for (const entry of evidenceCases) test(`terminal child evidence guards saved, streamed and merged completion: ${entry.output}`, async t => {
  const child = { id: "timed-child", title: "Aspettatore e Salutatore", status: "completed", nativeStatus: "completed",
    answerText: entry.output, resolution: { ...resolution(entry.summary), previousStatus: "waiting" } };
  const messages = [{ role: "assistant", subagents: [child] }], before = structuredClone(messages);
  assert.equal(context.resolutionEvidenceAllowed(entry.summary, child), entry.allowed);
  assert.equal(agents.collect(messages)[0].status, entry.allowed ? "completed" : "waiting");
  assert.equal(context.collectSubagentSummaries(messages)[0].needsReview ?? false, !entry.allowed);
  assert.deepEqual(messages, before);
  const live = { ...child, status: "waiting", resolution: null };
  assert.equal(agents.applyResolution([], [[live]], { id: live.id, ...child.resolution }), entry.allowed);
  const previouslyResolved = { ...child, answerText: "Both timestamps recorded; wait finished." };
  const [merged] = agents.merge([previouslyResolved], { id: child.id, status: "waiting", nativeStatus: "completed", answerText: entry.output });
  assert.equal(merged.status, entry.allowed ? "completed" : "waiting");
  if (!entry.allowed) {
    const root = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-terminal-evidence-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    let replacements = 0;
    const store = createChatStorage({ useWorker: false, replaceNativeContext: async () => { replacements++; return { ok: true }; } });
    const folder = path.join(root, "YAAM-data", "chats");
    assert.equal((await store.save(folder, { id: "chat-parent", provider: "qwen", messages })).ok, true);
    const denied = await store.archiveSubagent(folder, "chat-parent", child.id);
    assert.equal(denied.ok, false);
    assert.equal(replacements, 0);
  }
});

for (const item of cases) test(`resolution consistency: ${JSON.stringify(item.summary)}`, () => {
  assert.equal(context.resolutionSummaryAllowed(item.summary), item.allowed);
  assert.equal(Boolean(agents.normalizeResolution(resolution(item.summary))), item.allowed);
});

for (const entry of cases.filter(item => !item.allowed)) test(`saved completion stays failed and reviewable: ${entry.id || entry.summary}`, () => {
  const saved = record(entry.summary), before = structuredClone(saved);
  const messages = [{ role: "assistant", subagents: [saved] }];
  const [item] = agents.collect(messages);
  assert.equal(item.status, "failed");
  assert.equal(item.resolution, null);
  assert.equal(item.failureReason, failure);
  assert.deepEqual(agents.dismiss([], item), []);
  const [summary] = context.collectSubagentSummaries(messages);
  assert.equal(summary.status, "failed");
  assert.equal(summary.needsReview, true);
  assert.equal(summary.failureReason, failure);
  assert.equal(summary.resolution, undefined);
  assert.deepEqual(saved, before, "historical diagnostics are not rewritten");
});

test("a refused streamed completion never mutates historical or live records", () => {
  const item = { ...record(), status: "failed" };
  delete item.resolution;
  const messages = [{ role: "assistant", subagents: [item] }], live = [{ ...item }];
  const before = JSON.stringify([messages, live]);
  for (const entry of cases.filter(item => !item.allowed)) {
    assert.equal(agents.applyResolution(messages, [live], { id: item.id, ...resolution(entry.summary) }), false);
    assert.equal(JSON.stringify([messages, live]), before);
  }
  assert.equal(agents.applyResolution(messages, [live], { id: item.id,
    ...resolution("Esecuzione originale fallita. Il padre ha completato e verificato l'incarico con i test di regressione.") }), true);
  assert.equal(agents.collect(messages, live)[0].status, "completed");
  assert.equal(messages[0].subagents[0].status, "failed", "only the latest record is resolved");
  assert.equal(item.failureReason, failure);
});

for (const item of [cases[0], ...cases.filter(item => /^(?:banana|root)-/.test(item.id || ""))]) test(`false resolution cannot authorize archive or native context replacement: ${item.id || "church"}`, async t => {
  const root = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-resolution-guard-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let replacements = 0;
  const store = createChatStorage({ useWorker: false, replaceNativeContext: async () => { replacements++; return { ok: true }; } });
  const folder = path.join(root, "YAAM-data", "chats");
  const parent = { id: "chat-parent", provider: "qwen", messages: [{ role: "assistant", subagents: [record(item.summary)] }] };
  assert.equal((await store.save(folder, parent)).ok, true);
  const filename = chatFile(folder, parent.id), before = await fs.readFile(filename, "utf8");
  const denied = await store.archiveSubagent(folder, parent.id, "church-child");
  assert.equal(denied.ok, false);
  assert.equal(replacements, 0);
  assert.equal(await fs.readFile(filename, "utf8"), before);
  assert.deepEqual(await fs.readdir(folder), [parent.id]);
});

test("the full summary is checked before it is shortened for display", () => {
  const summary = "Verified implementation. " + "Test evidence. ".repeat(150) + "Task still incomplete.";
  assert.ok(summary.length > 1600);
  assert.equal(agents.normalizeResolution(resolution(summary)), null);
  const lateProof = "Child failed. " + "Diagnostic detail. ".repeat(100) + "Parent completed and verified the assignment elsewhere.";
  assert.equal(context.resolutionSummaryAllowed(lateProof), true);
  assert.equal(agents.normalizeResolution(resolution(lateProof)), null, "verification must survive display shortening");
});
