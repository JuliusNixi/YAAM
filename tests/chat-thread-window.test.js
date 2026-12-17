const test = require("node:test");
const assert = require("node:assert/strict");
const windowing = require("../src/renderer/js/chat-thread-window");

test("short transcripts hydrate every item and long ones keep a recent tail plus an optional reading anchor", () => {
  const small = windowing.initialHydration(10);
  assert.equal(small.size, 10);
  const bottom = windowing.initialHydration(80, { atBottom: true });
  assert.equal(bottom.has(79), true);
  assert.equal(bottom.has(0), false);
  assert.ok(bottom.size <= windowing.RECENT + 1);
  const mid = windowing.initialHydration(80, { atBottom: false, anchorIndex: 12 });
  assert.equal(mid.has(12), true);
  assert.equal(mid.has(0), false);
  assert.equal(mid.has(79), true);
});

test("preview text is plain and height estimates stay bounded", () => {
  const message = { role: "assistant", content: "# Title\n\n" + "word ".repeat(400), attachments: [{ name: "a.png" }] };
  const preview = windowing.previewText(message);
  assert.match(preview, /^# Title /);
  assert.ok(preview.length <= 280);
  assert.ok(windowing.estimateHeight(message) <= 420);
  assert.ok(windowing.estimateHeight({ role: "user", content: "Hi" }) >= 52);
});

test("parked payload budgets include fresh drafts and subagent logs without serializing them", () => {
  const chat = { messages: [{ content: "Short", subagents: [{ output: "x".repeat(100000) }] }],
    composerState: { draft: { text: "y".repeat(200000) } } };
  assert.ok(windowing.retainedBytes(chat) > 600000);
  chat.composerState.draft.text += "z".repeat(100000);
  assert.ok(windowing.retainedBytes(chat) > 800000);
  chat.loop = chat;
  assert.ok(Number.isFinite(windowing.retainedBytes(chat)));
  assert.ok(windowing.retainedBytes(chat, 1000) > 1000);
});
