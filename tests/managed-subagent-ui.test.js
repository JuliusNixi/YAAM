const { test } = require("node:test");
const assert = require("node:assert/strict");
const agents = require("../src/renderer/js/chat-subagents");
const { origin, refreshSeed, syncNativeInputs } = require("../src/renderer/js/chat-subagent-conversation");

test("managed output cannot turn another provider's identifier into a routing alias", () => {
  const item = agents.normalize({ id: "managed-a", type: "managed", output: "subagent_id: native-child",
    title: "Verifica", activeMessageId: "entry", status: "running" });
  assert.equal(item.activeMessageId, "entry");
  assert.deepEqual([...agents.idsOf(item)], ["managed-a"]);
  assert.equal(agents.same(item, { id: "native-child" }), false);
});

test("a queued follow-up updates its own reply without replacing the original assignment", () => {
  const item = { id: "managed-a", title: "Verifica", type: "managed", status: "waiting",
    activeMessageId: "follow", output: "second result",
    messages: [{ id: "follow", role: "user", sender: "parent", content: "follow-up" }] };
  const child = { subagentOrigin: origin({ id: "parent" }, item), messages: [
    { role: "assistant", subagentSeed: "result", content: "first result", status: "complete" },
  ] };
  assert.equal(syncNativeInputs(child, item), true);
  assert.equal(syncNativeInputs(child, item), false);
  assert.equal(refreshSeed(child, { subagentOrigin: child.subagentOrigin, messages: [] }), false);
  assert.deepEqual(child.messages.map(m => m.content), ["first result", "follow-up", "second result"]);
});
