const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn, execFileSync } = require("node:child_process");
const path = require("node:path");
const { createChatRunner, createChatRunPool } = require("../src/main/chat-run");
const { readInteraction, readInteractionResponse } = require("../src/main/chat-interactions");
const python = execFileSync(process.platform === "win32" ? "where" : "which", ["python3"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
const fixture = path.join(__dirname, "fixtures", "fake_chat_engine.py");
const deps = { resolvePython: async () => python, spawn: (bin, _args, options) => spawn(bin, [fixture], options) };
const pendingId = "0123456789abcdef0123456789abcdef";
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { resolve, promise }; };

test("native permissions wait for one explicit matching reply for every provider", { timeout: 10000 }, async () => {
  for (const provider of ["claude", "grok", "openai"]) {
    const runner = createChatRunner(deps);
    const ready = deferred(), chunks = [];
    let finished = false;
    const run = runner.runChat({ requestId: provider, provider, prompt: "permission", permissionMode: "ask" }, (chunk) => {
      chunks.push(chunk);
      if (chunk.interaction?.status === "pending") ready.resolve();
    }).then((result) => { finished = true; return result; });
    try {
      await ready.promise;
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(finished, false, "waiting must not autoapprove");
      const payload = { requestId: provider, interactionId: pendingId, decision: "allow" };
      assert.equal((await runner.respondChatInteraction({ ...payload, requestId: "stale" })).ok, false);
      assert.equal((await runner.respondChatInteraction({ ...payload, interactionId: "unrelated" })).ok, false);
      assert.equal((await runner.respondChatInteraction(payload)).ok, true);
      assert.equal((await runner.respondChatInteraction(payload)).ok, false, "a click cannot authorize twice");
      const result = await run;
      assert.equal(result.ok, true);
      assert.equal(JSON.parse(result.stdout).decision, "allow");
      assert.deepEqual(chunks.map((chunk) => chunk.stream), ["interaction", "interaction"]);
      assert.equal(chunks[1].interaction.status, "resolved");
    } finally { await runner.stopChat(); }
  }
});

test("denial and question replies use the private pipe without entering prompt text", { timeout: 10000 }, async () => {
  for (const prompt of ["permission", "question"]) {
    const runner = createChatRunner(deps), ready = deferred();
    const run = runner.runChat({ requestId: prompt, provider: "claude", prompt }, () => ready.resolve());
    try {
      await ready.promise;
      const payload = { requestId: prompt, interactionId: pendingId, decision: prompt === "permission" ? "deny" : "allow" };
      if (prompt === "question") {
        assert.equal((await runner.respondChatInteraction(payload)).ok, false, "missing answer keeps the question pending");
        payload.answers = { format: ['Testo libero: caffè ☕\n"PDF"'], ignored: ["not forwarded"] };
      }
      assert.equal((await runner.respondChatInteraction(payload)).ok, true);
      const result = await run;
      const response = JSON.parse(result.stdout);
      assert.equal(response.decision, payload.decision);
      assert.deepEqual(response.answers, prompt === "question" ? { format: payload.answers.format } : {});
    } finally { await runner.stopChat(); }
  }
});

test("Stop cancels a waiting permission and late clicks cannot revive its process", { timeout: 10000 }, async () => {
  const runner = createChatRunner(deps), ready = deferred();
  const run = runner.runChat({ requestId: "waiting", provider: "grok", prompt: "permission" }, () => ready.resolve());
  await ready.promise;
  assert.equal((await runner.stopChat("waiting")).ok, true);
  assert.equal((await run).cancelled, true);
  assert.equal((await runner.respondChatInteraction({ requestId: "waiting", interactionId: pendingId, decision: "allow" })).ok, false);
});

test("approval ownership is isolated by window and project even with equal request IDs", { timeout: 10000 }, async () => {
  const pool = createChatRunPool(deps);
  const scopeA = { senderId: 1, projectRoot: __dirname }, scopeB = { senderId: 2, projectRoot: __dirname };
  const readyA = deferred(), readyB = deferred();
  const payload = { conversationId: "same", requestId: "same", provider: "openai", prompt: "permission" };
  const a = pool.runChat(payload, () => readyA.resolve(), scopeA), b = pool.runChat(payload, () => readyB.resolve(), scopeB);
  try {
    await Promise.all([readyA.promise, readyB.promise]);
    const reply = { requestId: "same", interactionId: pendingId, decision: "allow" };
    assert.equal((await pool.respondChatInteraction(reply, { ...scopeA, projectRoot: path.dirname(__dirname) })).ok, false);
    assert.equal((await pool.respondChatInteraction(reply, scopeA)).ok, true);
    assert.equal(JSON.parse((await a).stdout).decision, "allow");
    assert.equal((await pool.respondChatInteraction({ ...reply, decision: "deny" }, scopeB)).ok, true);
    assert.equal(JSON.parse((await b).stdout).decision, "deny");
  } finally { await pool.stopChat(); }
});

test("malformed permission modes fail closed before launching a CLI", async () => {
  const runner = createChatRunner({ resolvePython: () => { throw new Error("must not launch"); } });
  assert.equal((await runner.runChat({ provider: "claude", prompt: "hello", permissionMode: "unexpected" })).errorKey, "Unknown permission mode.");
});

test("interaction validation preserves literal operation details and validates every answer", () => {
  const interaction = readInteraction({ id: pendingId, kind: "question", title: "<script>literal</script>", detail: "rm -- 'a b'",
    questions: [{ id: "__proto__", question: "Text?", options: [] }, { id: "many", question: "Choose", multiSelect: true, options: [{ label: "A" }] }] });
  assert.equal(interaction.title, "<script>literal</script>");
  assert.equal(readInteraction({ id: pendingId, kind: "question", questions: [] }), null);
  assert.equal(readInteractionResponse({ decision: "allow", answers: {} }, interaction), null);
  const answers = JSON.parse('{"__proto__":["literal"],"many":["A","B"]}');
  const result = readInteractionResponse({ decision: "allow", answers }, interaction);
  assert.equal(Object.getPrototypeOf(result.answers), Object.prototype);
  assert.deepEqual(result.answers.__proto__, ["literal"]);
  assert.deepEqual(result.answers.many, ["A", "B"]);
});

test("the real Python chat bridge roundtrips native requests and exits with its parent pipe open", { timeout: 10000 }, async () => {
  const driver = [
    "import json",
    "from unittest.mock import patch",
    "from engine.chat import main",
    "def provider(*args, permission_mode=None, on_interaction=None, **kwargs):",
    "    assert permission_mode == 'claude:manual'",
    "    reply = on_interaction({'kind': 'permission', 'title': 'Write notes', 'detail': 'notes.txt'})",
    "    answer = on_interaction({'kind': 'question', 'title': 'Name?', 'questions': [{'id': 'name', 'question': 'File name?', 'options': []}]})",
    "    text = json.dumps([reply, answer], ensure_ascii=False)",
    "    print(text, end='')",
    "    return {'code': 0, 'stdout': text, 'output': text, 'stderr': ''}",
    "with patch('engine.chat.run_llm_cli', side_effect=provider):",
    "    raise SystemExit(main())",
  ].join("\n");
  const runner = createChatRunner({ ...deps, spawn: (bin, _args, options) => spawn(bin, ["-c", driver], options) });
  const pending = [], responses = [];
  const result = await runner.runChat({ requestId: "real-bridge", provider: "claude", prompt: "hello" }, (chunk) => {
    const interaction = chunk.interaction;
    if (interaction?.status !== "pending") return;
    pending.push(interaction);
    responses.push(runner.respondChatInteraction({ requestId: chunk.requestId, interactionId: interaction.id,
      decision: "allow", answers: interaction.kind === "question" ? { name: ["caffè ☕.txt"] } : {} }));
  });
  assert.equal(result.ok, true, result.detail || result.stderr);
  assert.equal(result.stderr, "", "no daemon BufferedReader shutdown failure");
  assert.deepEqual((await Promise.all(responses)).map((response) => response.ok), [true, true]);
  assert.equal(pending.length, 2);
  assert.notEqual(pending[0].id, pending[1].id);
  assert.deepEqual(JSON.parse(result.stdout), [{ decision: "allow", answers: {} }, { decision: "allow", answers: { name: ["caffè ☕.txt"] } }]);
});
