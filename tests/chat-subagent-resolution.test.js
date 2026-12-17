const test = require("node:test");
const assert = require("node:assert/strict");
const api = require("../src/renderer/js/chat-subagents");
const context = require("../src/renderer/js/chat-context");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createChatStorage } = require("../src/main/chat-storage");
const { chatFile } = require("../src/shared/project-layout");
const resolution = { id: "native-child", summary: "The parent completed the parser fix and verified the regression tests.",
  resolvedAt: "2026-09-20T18:30:00.000Z", previousStatus: "failed", source: "llm" };
const history = () => [{ role: "assistant", subagents: [{ id: "spawn-call", aliases: ["native-child"], title: "Fix parser",
  status: "failed", input: "Fix the parser", output: "Captured original output", failureReason: "CLI connection lost" }] }];

test("resolution updates the exact historical assignment without replacing evidence or inventing a native result", () => {
  const messages = history();
  assert.equal(api.applyResolution(messages, [], resolution), true);
  const saved = JSON.parse(JSON.stringify(messages));
  const [item] = api.collect(saved);
  assert.equal(item.status, "completed");
  assert.equal(item.resolution.summary, resolution.summary);
  assert.equal(item.failureReason, "CLI connection lost");
  assert.equal(item.output, "Captured original output");
  assert.equal(item.resultSummary, undefined);
  assert.deepEqual(api.dismiss([], item), ["spawn-call", "native-child"]);
  assert.deepEqual(api.collect(saved, [], api.dismiss([], item)), []);
});

test("unknown, invalid and parent targets do not create or alter subagents", () => {
  const messages = history(), before = JSON.stringify(messages);
  for (const payload of [{ ...resolution, id: "unknown" }, { ...resolution, summary: "" }, { ...resolution, resolvedAt: "bad" },
    { ...resolution, source: "provider" }, { ...resolution, id: "/root" }]) {
    assert.equal(api.applyResolution(messages, [], payload), false);
  }
  assert.equal(JSON.stringify(messages), before);
});

test("stale running events cannot undo resolution, but a new assignment explicitly clears it", () => {
  const messages = history();
  api.applyResolution(messages, [], resolution);
  const stale = { id: "native-child", status: "running", output: "Late old activity" };
  const [merged] = api.collect(messages, [stale]);
  assert.equal(merged.status, "completed");
  assert.equal(merged.resolution.summary, resolution.summary);
  assert.equal(merged.failureReason, "CLI connection lost");
  for (const next of [{ ...stale, resolution: null }, { ...stale, input: "Review a different file" }]) {
    const [restarted] = api.collect(messages, [next]);
    assert.equal(restarted.status, "running");
    assert.equal(restarted.resolution, null);
    assert.equal(restarted.failureReason, undefined);
    assert.deepEqual(api.dismiss([], restarted), []);
  }
});

test("resolution targets the latest assignment without changing old records or equal task names", () => {
  const messages = history();
  messages.push({ role: "assistant", subagents: [{ id: "native-child", input: "New task", status: "running" },
    { id: "other-native", aliases: ["/root/review"], input: "New task", status: "running" }] });
  api.applyResolution(messages, [], resolution);
  assert.equal(messages[0].subagents[0].status, "failed");
  assert.equal(messages[1].subagents[0].status, "completed");
  assert.equal(messages[1].subagents[1].status, "running");
});

test("a late native failure remains diagnostic evidence after a running task was resolved", () => {
  const messages = [{ role: "assistant", subagents: [{ id: "native-child", status: "running", input: "Fix parser" }] }];
  api.applyResolution(messages, [], { ...resolution, previousStatus: "running" });
  const late = { id: "native-child", status: "failed", failureReason: "Late CLI disconnection" };
  const [item] = api.collect(messages, [late]);
  assert.equal(item.status, "completed");
  assert.equal(item.failureReason, "Late CLI disconnection");
  messages.push({ role: "assistant", subagents: [late] });
  const [record] = context.collectSubagentSummaries(messages);
  assert.equal(record.resolution.previousStatus, "running");
  assert.equal(record.failureReason, "Late CLI disconnection");
  assert.equal(record.needsReview, undefined);
});

test("pending work and separate resolution evidence survive prompt memory and YAAM compaction", () => {
  const messages = history();
  const pending = context.collectSubagentSummaries(messages);
  assert.equal(pending[0].needsReview, true);
  assert.equal(pending[0].failureReason, "CLI connection lost");
  api.applyResolution(messages, [], resolution);
  // Result must come from explicit provider evidence, not the resolution.
  messages[0].subagents[0].activitySummary = "One command attempted";
  const [record] = context.collectSubagentSummaries(messages);
  assert.equal(record.status, "completed");
  assert.equal(record.resolution.summary, resolution.summary);
  assert.equal(record.failureReason, "CLI connection lost");
  assert.equal(record.result, undefined);
  assert.equal(record.needsReview, undefined);
  messages.push({ role: "assistant", subagents: [{ id: "native-child", status: "running", input: "Fix the parser" }] });
  assert.equal(context.collectSubagentSummaries(messages)[0].status, "completed");
  messages.at(-1).subagents[0].resolution = null;
  const [restarted] = context.collectSubagentSummaries(messages);
  assert.equal(restarted.status, "running");
  assert.equal(restarted.resolution, undefined);
  assert.equal(restarted.needsReview, true);
  assert.equal(restarted.result, undefined);
});

test("manual resolution and native failure survive the actual storage worker and reopening", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-resolution-storage-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const messages = history();
  api.applyResolution(messages, [], resolution);
  const storage = createChatStorage({ getIdentifierWords: () => ["pineapple"], getIdentifierLists: () => ({ en: ["pineapple"] }) });
  const payload = { id: "chat-resolution", provider: "openai", permissionMode: "ask", model: "fixture", effort: "medium",
    messages, dismissedSubagents: [] };
  assert.equal((await storage.save(folder, payload)).ok, true);
  const file = chatFile(folder, "chat-resolution");
  const restored = JSON.parse(await fs.readFile(file, "utf8"));
  assert.deepEqual(restored.messages, messages);
  const [item] = api.collect(restored.messages);
  assert.equal(item.resolution.summary, resolution.summary);
  assert.equal(item.failureReason, "CLI connection lost");
  restored.dismissedSubagents = api.dismiss([], item);
  assert.equal((await storage.save(folder, restored)).ok, true);
  const dismissed = JSON.parse(await fs.readFile(file, "utf8"));
  assert.deepEqual(api.collect(dismissed.messages, [], dismissed.dismissedSubagents), []);
});
