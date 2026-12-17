const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn, execFileSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const fs = require("node:fs");
const path = require("node:path");
const { createChatRunPool } = require("../src/main/chat-run");

const fixture = path.join(__dirname, "fixtures", "fake_chat_engine.py");
const python = execFileSync(process.platform === "win32" ? "where" : "which", ["python3"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const scope = { senderId: 7, projectRoot: __dirname };
const turn = (conversationId, requestId, prompt = "quick", provider = "grok") => ({ conversationId, requestId, prompt, provider });
function nativePool() {
  return createChatRunPool({ resolvePython: async () => python,
    spawn: (bin, _args, options) => spawn(bin, [fixture], options) });
}
function fakePool({ terminate } = {}) {
  const children = [];
  const temporary = [];
  const runner = createChatRunPool({ resolvePython: async () => python,
    spawn: (_bin, _args, options) => {
      const child = new EventEmitter();
      Object.assign(child, { pid: 424242 + children.length, exitCode: null, signalCode: null,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      child.finish = () => { child.exitCode = 0; child.stdout.end(); child.stderr.end(); child.emit("close", 0, null); };
      children.push(child);
      temporary.push(options.env.YAAM_CHAT_TEMP_DIR);
      return child;
    },
    terminateTree: async (child) => {
      await terminate?.(child, children);
      child.finish();
    },
  });
  return { runner, children, temporary, tick: () => new Promise((resolve) => setImmediate(resolve)) };
}

test("Grok and Claude chats run independently, including two chats using the same CLI", { timeout: 10000 }, async () => {
  const runner = nativePool();
  const ready = deferred();
  const chunks = [];
  let firstFinished = false;
  const first = runner.runChat(turn("grok-active", "grok-1", "graceful"), (chunk) => { chunks.push(chunk); ready.resolve(); }, scope)
    .then((result) => { firstFinished = true; return result; });
  try {
    await ready.promise;
    const claude = await runner.runChat(turn("claude-empty", "claude-1", "quick", "claude"), null, scope);
    assert.equal(claude.ok, true);
    assert.equal(firstFinished, false, "starting another conversation must not stop the active Grok process");
    const anotherGrok = await runner.runChat(turn("grok-other", "grok-2"), null, scope);
    assert.equal(anotherGrok.ok, true);
    assert.equal(firstFinished, false, "the provider must not be a global execution lock");
    assert.deepEqual(chunks, [{ requestId: "grok-1", stream: "stdout", text: "ready" }]);
    assert.equal((await runner.stopChat("grok-1", scope)).ok, true);
    assert.equal((await first).cancelled, true);
  } finally { await runner.stopChat(); }
});

test("replacement and Stop affect only their conversation while other native processes keep running", { timeout: 10000 }, async () => {
  const runner = nativePool();
  const readyA = deferred(), readyB = deferred();
  let bFinished = false;
  const a = runner.runChat(turn("a", "a-1", "graceful"), () => readyA.resolve(), scope);
  const b = runner.runChat(turn("b", "b-1", "graceful"), () => readyB.resolve(), scope)
    .then((result) => { bFinished = true; return result; });
  try {
    await Promise.all([readyA.promise, readyB.promise]);
    const replacement = await runner.runChat(turn("a", "a-2"), null, scope);
    assert.equal((await a).cancelled, true);
    assert.equal(replacement.ok, true);
    assert.equal(bFinished, false);
    assert.equal((await runner.stopChat("a-1", scope)).stopped, false);
    assert.equal(bFinished, false);
    assert.equal((await runner.stopChat("b-1", scope)).stopped, true);
    assert.equal((await b).cancelled, true);
  } finally { await runner.stopChat(); }
});

test("the same conversation and request IDs remain isolated across windows and projects", async () => {
  const { runner, children, temporary, tick } = fakePool();
  const owners = [scope, { ...scope, senderId: 8 }, { ...scope, projectRoot: path.dirname(__dirname) }];
  const runs = owners.map((owner) => runner.runChat(turn("same-chat", "same-request", "hold"), null, owner));
  try {
    await tick();
    assert.equal(children.length, 3);
    assert.equal((await runner.stopChat("same-request", owners[0])).stopped, true);
    assert.equal((await runs[0]).cancelled, true);
    assert.equal(children[0].exitCode, 0);
    assert.equal(children[1].exitCode, null);
    assert.equal(children[2].exitCode, null);
    assert.equal((await runner.stopChat(undefined, { senderId: 7 })).stopped, true);
    assert.equal((await runs[2]).cancelled, true);
    assert.equal(children[1].exitCode, null);
    assert.equal((await runner.stopChat()).stopped, true);
    assert.equal((await runs[1]).cancelled, true);
    assert.ok(temporary.every((directory) => !fs.existsSync(directory)));
    assert.equal((await runner.stopChat()).stopped, false);
  } finally { await runner.stopChat(); }
});

test("a failed termination blocks only its own chat and remains available for cleanup retries", async () => {
  let denied = true;
  const { runner, children, temporary, tick } = fakePool({ terminate: (child, all) => {
    if (denied && child === all[0]) throw new Error("Process still running: EPERM.");
  } });
  const blocked = runner.runChat(turn("blocked", "blocked-1", "hold"), null, scope);
  try {
    await tick();
    assert.equal((await runner.stopChat("blocked-1", scope)).ok, false);
    assert.match((await blocked).stopError, /EPERM/);
    const rejected = await runner.runChat(turn("blocked", "blocked-2", "hold"), null, scope);
    assert.match(rejected.stopError, /EPERM/);
    assert.equal(children.length, 1);
    const other = runner.runChat(turn("other", "other-1", "hold", "claude"), null, scope);
    await tick();
    assert.equal(children.length, 2, "cleanup failure in one chat must not block another provider/chat");
    const stopped = await runner.stopChat();
    assert.equal(stopped.ok, false);
    assert.match(stopped.detail, /EPERM/);
    assert.equal((await other).cancelled, true);
    assert.equal(children[1].exitCode, 0);
    assert.equal(fs.existsSync(temporary[0]), true);
    denied = false;
    assert.equal((await runner.stopChat()).ok, true);
    assert.ok(temporary.every((directory) => !fs.existsSync(directory)));
    const resumed = runner.runChat(turn("blocked", "blocked-3", "hold"), null, scope);
    await tick();
    assert.equal(children.length, 3);
    await runner.stopChat("blocked-3", scope);
    assert.equal((await resumed).cancelled, true);
  } finally { denied = false; await runner.stopChat(); }
});

test("window/project cleanup prevents new runs for that scope until all its processes stop", async () => {
  const ending = deferred();
  const { runner, children, tick } = fakePool({ terminate: () => ending.promise });
  const a = runner.runChat(turn("a", "a-1", "hold"), null, scope);
  const b = runner.runChat(turn("b", "b-1", "hold"), null, scope);
  await tick();
  const closing = runner.stopChat(undefined, scope);
  try {
    const orphan = await runner.runChat(turn("c", "c-1", "hold"), null, scope);
    assert.equal(orphan.cancelled, true);
    assert.equal(children.length, 2);
    const other = runner.runChat(turn("a", "other-window", "hold"), null, { ...scope, senderId: 8 });
    await tick();
    assert.equal(children.length, 3);
    ending.resolve();
    assert.equal((await closing).ok, true);
    assert.equal((await a).cancelled, true);
    assert.equal((await b).cancelled, true);
    assert.equal(children[2].exitCode, null);
    await runner.stopChat();
    assert.equal((await other).cancelled, true);
  } finally { ending.resolve(); await runner.stopChat(); }
});
test("a rewind blocks new turns for its selected continuations until the archive commit", async () => {
  const runner = nativePool();
  const started = deferred(), release = deferred();
  const projectRoot = scope.projectRoot;
  const archive = runner.withArchiveDeletion({projectRoot, conversationId: "parent"}, async () => {
    started.resolve();
    await release.promise;
  }, ["subchat-retired"]);
  try {
    await started.promise;
    for (const id of ["parent", "subchat-retired"]) {
      const result = await runner.runChat(turn(id, "blocked"), null, scope);
      assert.equal(result.followupRejected, true);
    }
    const sibling = await runner.runChat(turn("subchat-sibling", "other"), null, scope);
    assert.equal(sibling.ok, true);
  } finally {
    release.resolve();
    await archive;
    await runner.stopChat();
  }
});
