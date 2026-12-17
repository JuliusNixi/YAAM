const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../src/renderer/js/llm-output.js"), "utf8");
function fixture(request) {
  const scope = { window: {}, YAAMRenderRequest: request };
  vm.runInNewContext(source, scope);
  return scope.window.YAAMLlmOutput;
}

test("legacy activity bridge reuses Python results and does not recover transcripts during initialization", () => {
  const calls = [];
  const bridge = fixture((op, source) => { calls.push({ op, source }); return source === "reasoning" ? "" : "Observed operations."; });
  assert.equal(calls.length, 0);
  assert.equal(bridge.subagentActivity("tools"), "Observed operations.");
  assert.equal(bridge.subagentActivity("tools"), "Observed operations.");
  assert.equal(bridge.subagentActivity("reasoning"), "");
  assert.equal(bridge.subagentActivity("reasoning"), "");
  assert.equal(bridge.subagentActivity(""), "");
  assert.deepEqual(calls, [{op:"subagent_activity",source:"tools"}, {op:"subagent_activity",source:"reasoning"}]);
});

test("a temporary rendering failure is retried instead of cached as an empty activity digest", () => {
  let calls = 0;
  const bridge = fixture(() => ++calls === 1 ? null : "Recovered operations.");
  assert.equal(bridge.subagentActivity("same transcript"), "");
  assert.equal(bridge.subagentActivity("same transcript"), "Recovered operations.");
  assert.equal(bridge.subagentActivity("same transcript"), "Recovered operations.");
  assert.equal(calls, 2);
});

test("legacy activity caching evicts old entries and bounds transcript memory", () => {
  const calls = [];
  const bridge = fixture((_op, text) => { calls.push(text.length); return "Observed operations."; });
  for (let index = 0; index < 65; index++) bridge.subagentActivity(`transcript-${index}`);
  bridge.subagentActivity("transcript-64");
  assert.equal(calls.length, 65);
  bridge.subagentActivity("transcript-0");
  assert.equal(calls.length, 66);
  const oversized = "x".repeat(2 * 1024 * 1024 + 1);
  bridge.subagentActivity(oversized); bridge.subagentActivity(oversized);
  assert.deepEqual(calls.slice(-2), [oversized.length, oversized.length]);
});
