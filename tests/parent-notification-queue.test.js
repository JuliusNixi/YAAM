const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { createChatRunner } = require("../src/main/chat-run");
const { createQueue } = require("../src/renderer/js/chat-queue");

function setup(t, mode, idleTimeoutMs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-parent-queue-"));
  const python = process.env.YAAM_TEST_PYTHON || require("../src/main/engine").resolvePython();
  const fixture = path.join(__dirname, "test_parent_lifecycle.py");
  const runner = createChatRunner({
    resolvePython: async () => python, idleTimeoutMs,
    spawn: (bin, args, options) => spawn(bin, [fixture, "engine", mode, root], options),
    terminateTree: async child => {
      if (child.exitCode !== null || child.signalCode) return;
      const closed = once(child, "close");
      child.kill("SIGTERM");
      await closed;
    },
  });
  t.after(async () => {
    await runner.stopChat();
    require("../src/main/engine-service").close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const payload = { conversationId: "parent", provider: "claude", model: "fixture",
    permissionMode: "ask", liveSession: true, cwd: root };
  const log = () => fs.readFileSync(path.join(root, "peer.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  return { runner, payload, root, log };
}

test("the same native CLI survives the engine grace and Electron watchdog until the last resolution",
  { timeout: 12000 }, async t => {
    const { runner, payload, log } = setup(t, "watchdog", 30);
    const closes = Promise.withResolvers();
    const result = await runner.runChat({ ...payload, requestId: "parent", prompt: "Check both assignments." }, event => {
      if (event.stream === "session" && event.status === "closed") closes.resolve();
    });
    assert.equal(result.ok, true);
    await closes.promise;
    const rows = log();
    assert.deepEqual(rows.map(row => row[2]), ["start", "assignment", "resolved-first-child", "resolved-last-child"]);
    assert.ok(rows[3][1] - rows[2][1] > 2.03);
    assert.equal(new Set(rows.map(row => row[0])).size, 1);
  });

test("Claude delivers every queued message once after checkpoint commit overlaps a child notification",
  { timeout: 30000 }, async t => {
    const { runner, payload, root, log } = setup(t, "queue", 1000);
    runner.holdChatSession("parent", true);
    const first = await runner.runChat({ ...payload, requestId: "root", prompt: "Initialize the fixture." });
    assert.equal(first.ok, true, JSON.stringify(first));
    const prepared = await runner.replaceContext({ conversationId: "parent", reason: "compaction",
      context: "COMMITTED-CHECKPOINT", holdUntilCommit: true });
    assert.equal(prepared.contextReplaced, true, JSON.stringify(prepared));
    const commit = await runner.replaceContext({ conversationId: "parent", operation: "release",
      contextToken: prepared.contextToken });
    assert.equal(commit.released, true, JSON.stringify(commit));
    const deadline = Date.now() + 5000;
    while (!log().some(row => row[2] === "notification-start") && Date.now() < deadline) await delay(10);
    assert.ok(log().some(row => row[2] === "notification-start"));

    const batch = Array.from({ length: 32 }, (_, index) => "QUEUED-INPUT-" + index);
    const receipts = [];
    const { resolve, reject, promise } = Promise.withResolvers();
    const queue = createQueue({
      run: (entry, requestId) => runner.runChat({ ...payload, requestId, prompt: entry.id, followupPrompt: entry.id }),
      complete: (entry, result, requestId) => {
        if (!result.ok) {
          queue.pause();
          return reject(new Error(JSON.stringify(result)));
        }
        receipts.push([entry.id, requestId, result.requestId]);
        if (receipts.length === batch.length) resolve();
      },
      error: reject,
    });
    for (const id of batch) queue.enqueue({ id });
    await promise;
    assert.ok(fs.existsSync(path.join(root, "release-review")), "the engine actually held the first input during review");
    assert.deepEqual(receipts.map(row => row[0]), batch);
    assert.equal(new Set(receipts.map(row => row[1])).size, batch.length);
    assert.ok(receipts.every(row => row[1] === row[2]));
    assert.deepEqual(log().filter(row => row[2].startsWith("QUEUED-INPUT-")).map(row => row[2]), batch);
    assert.equal(new Set(log().map(row => row[0])).size, 1);
  });
