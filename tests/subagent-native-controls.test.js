const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { createLiveChatRunner } = require("../src/main/live-chat-runner");

function harness(options = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.exitCode = null;
  let launch; const launched = new Promise(resolve => { launch = resolve; });
  let buffer = ""; const received = [], chunks = [];
  child.stdin.on("data", bytes => {
    buffer += bytes;
    for (let index; (index = buffer.indexOf("\n")) !== -1;) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (line) received.push(JSON.parse(line));
    }
  });
  const runner = createLiveChatRunner({ resolvePython: async () => process.execPath,
    spawn: () => { launch(); return child; }, terminateTree: async () => { child.exitCode = 0; child.emit("close", 0); }, ...options });
  const emit = event => child.stdout.write(JSON.stringify(event) + "\n");
  const run = runner.runChat({ provider: "openai", model: "fixture", effort: "", permissionMode: "ask",
    requestId: "parent-turn", conversationId: "parent", prompt: "Delegate", chatTargets: [] }, chunk => chunks.push(chunk));
  return { runner, received, chunks, emit, launched, run, child };
}

test("native child control waits for provider acknowledgement and preserves errors", async t => {
  const h = harness(); t.after(() => h.runner.stopChat()); await h.launched;
  let delivered = false;
  const pending = h.runner.controlSubagent({ conversationId: "parent", agentId: "native-child", action: "message", content: "Continue" })
    .then(value => { delivered = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered, false, "writing stdin does not confirm provider delivery");
  const request = h.received.find(event => event.type === "subagent_control");
  assert.equal(request.agentId, "native-child"); assert.equal(request.content, "Continue");
  h.emit({ type: "subagent_control_result", controlId: "unrelated", result: { ok: true } });
  assert.equal(delivered, false);
  h.emit({ type: "subagent_control_result", controlId: request.controlId, result: { ok: false, detail: "Native resume unavailable" } });
  assert.deepEqual(await pending, { ok: false, detail: "Native resume unavailable" });
  const stop = h.runner.controlSubagent({ conversationId: "parent", agentId: "native-child", action: "stop" });
  const second = h.received.filter(event => event.type === "subagent_control").at(-1);
  h.emit({ type: "subagent_control_result", controlId: second.controlId, result: { ok: true, stopped: true } });
  assert.deepEqual(await stop, { ok: true, stopped: true });
  h.emit({ type: "result", requestId: "parent-turn", result: { ok: true } }); await h.run;
});

test("system child notification and parent inputs retain their original route after turn completion", async t => {
  const h = harness(); t.after(() => h.runner.stopChat()); await h.launched;
  h.emit({ type: "subagent", requestId: "parent-turn", subagent: { id: "native-child", title: "Review", status: "running" } });
  h.emit({ type: "result", requestId: "parent-turn", result: { ok: true, output: "Delegated" } }); await h.run;
  h.emit({ type: "subagent_notification", requestId: "parent-turn", events: [{ id: "native-child", status: "waiting" }] });
  h.emit({ type: "subagent_message", requestId: "parent-turn", agentId: "native-child", sender: "parent", content: "Inspect again", messageId: "input-id" });
  h.emit({ type: "chunk", requestId: "parent-turn", text: "Reviewed actual result" });
  assert.equal(h.chunks.find(chunk => chunk.stream === "subagent_notification").events[0].status, "waiting");
  assert.equal(h.chunks.find(chunk => chunk.stream === "subagent_message").message.sender, "parent");
  assert.ok(h.chunks.some(chunk => chunk.stream === "stdout" && chunk.late && chunk.text === "Reviewed actual result"));
});

test("stopping the parent resolves pending native controls without leaving promises or children", async () => {
  const h = harness(); await h.launched;
  const pending = h.runner.controlSubagent({ conversationId: "parent", agentId: "native-child", action: "stop" });
  await h.runner.stopChat();
  assert.equal((await pending).ok, false);
  assert.equal((await h.run).cancelled, true);
  assert.equal((await h.runner.controlSubagent({ agentId: "native-child", action: "stop" })).ok, false);
});

test("native context replacement has its own deadline and retains the idle CLI through commit", async t => {
  const h = harness({ idleTimeoutMs: 1, contextTimeoutMs: 90, controlTimeoutMs: 30 });
  t.after(() => h.runner.stopChat()); await h.launched;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  h.emit({ type: "result", requestId: "parent-turn", result: { ok: true } }); await h.run;
  let settled = false;
  const pending = h.runner.replaceContext({ conversationId: "parent", agentId: "child", context: "Checkpoint" })
    .then(result => { settled = true; return result; });
  h.emit({ type: "context_mutation", active: true });
  t.mock.timers.tick(35); await Promise.resolve();
  assert.equal(settled, false, "context preparation can outlast an ordinary control");
  const request = h.received.find(item => item.type === "context_control");
  h.emit({ type: "context_control_result", controlId: request.controlId,
    result: { ok: true, contextReplaced: true, contextToken: "transaction" } });
  assert.equal((await pending).contextToken, "transaction");
  t.mock.timers.tick(2100); await Promise.resolve();
  assert.equal(h.child.exitCode, null, "native ACK does not release the host commit barrier");
  h.emit({ type: "context_mutation", active: false });
  t.mock.timers.tick(2100);
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(h.child.exitCode, null, "ordinary idle shutdown resumes after commit");
});

test("context release keeps the short control deadline and failure remains uncertain", async t => {
  const h = harness({ contextTimeoutMs: 90, controlTimeoutMs: 30 });
  t.after(() => h.runner.stopChat()); await h.launched;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = h.runner.replaceContext({ conversationId: "parent", operation: "release", contextToken: "transaction" });
  t.mock.timers.tick(30);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.deliveryUncertain, true);
});
