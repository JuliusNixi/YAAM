const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createChatRunner, terminateTree } = require("../src/main/chat-run");
const { buildPrompt } = require("../src/renderer/js/chat-context");
const { fileURLToPath } = require("node:url");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { resolvePython } = require("../src/main/engine");
const { waitForReady } = require("./helpers/process-ready");

const fixture = path.join(__dirname, "fixtures", "fake_chat_engine.py");
const python = resolvePython();
assert.ok(python, "Python 3 is required for the engine tests.");
const deferred = () => { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
function fixtureRunner() {
  return createChatRunner({ resolvePython: async () => python, spawn: (bin, _args, options) => spawn(bin, [fixture], options) });
}

function openEngine() {
  const child = new EventEmitter();
  Object.assign(child, { pid: 424242, exitCode: null, signalCode: null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  return child;
}

test("success and chunks retain the request ID and exact UTF-8 transcript", async () => {
  const runner = fixtureRunner();
  const chunks = [];
  const result = await runner.runChat({ requestId: "one", provider: "claude", prompt: "quick" }, (chunk) => chunks.push(chunk));
  assert.equal(result.ok, true);
  assert.equal(result.requestId, "one");
  assert.equal(result.stdout, "caffè ☕");
  assert.deepEqual(chunks, [{ requestId: "one", stream: "stdout", text: "caffè ☕" }]);
});

test("the chat bridge launches only the selected provider CLI with the exact model, effort and prompt", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-cli-selection-"));
  const providerStub = path.join(__dirname, "fixtures", "fake_llm.py");
  const driver = [
    "import sys",
    "from unittest.mock import patch",
    "from engine.chat import main",
    "def selected_binary(name):",
    "    assert name == sys.argv[1], f'Wrong CLI: {name}'",
    "    return sys.argv[2]",
    "with patch('engine.providers.resolve_binary', side_effect=selected_binary):",
    "    raise SystemExit(main())",
  ].join("\n");
  const cases = [
    { provider: "openai", binary: "codex", effort: "xhigh", modelFlag: "-m", effortFlag: "-c", effortValue: "model_reasoning_effort=xhigh" },
    { provider: "claude", binary: "claude", effort: "low", modelFlag: "--model", effortFlag: "--effort", effortValue: "low" },
    { provider: "grok", binary: "grok", effort: "high", modelFlag: "-m", effortFlag: "--effort", effortValue: "high" },
  ];
  try {
    for (const selected of cases) {
      const capture = path.join(folder, `${selected.provider}.json`);
      const runner = createChatRunner({
        resolvePython: async () => python,
        spawn: (bin, args, options) => {
          assert.deepEqual(args, ["-m", "engine.chat"]);
          return spawn(bin, ["-c", driver, selected.binary, providerStub], { ...options, env: { ...options.env, YAAM_TEST_CAPTURE: capture } });
        },
      });
      try {
        const model = `chosen-${selected.provider}-model`;
        const prompt = 'Messaggio selezionato: caffè ☕\n"Queste parole sono il prompt."';
        const chunks = [];
        const result = await runner.runChat({ requestId: `selected-${selected.provider}`, provider: selected.provider,
          model, effort: selected.effort, prompt, cwd: folder, kb: [] }, chunk => chunks.push(chunk));
        assert.equal(result.ok, true, result.stderr || result.detail);
        assert.equal(result.requestId, `selected-${selected.provider}`);
        assert.equal(chunks.filter(chunk => chunk.answer).map(chunk => chunk.text).join("").trim(), result.output.trim());
        const recorded = JSON.parse(fs.readFileSync(capture, "utf8"));
        if (selected.provider === "openai") {
          const turn = recorded.protocol.find((event) => event.method === "turn/start").params;
          assert.equal(turn.model, model);
          assert.equal(turn.effort, selected.effort);
          assert.equal(recorded.args[0], "app-server");
        } else {
          assert.equal(recorded.args[recorded.args.indexOf("--model") + 1], model);
          const effortFlag = selected.provider === "grok" ? "--reasoning-effort" : "--effort";
          assert.equal(recorded.args[recorded.args.indexOf(effortFlag) + 1], selected.effort);
        }
        assert.ok(recorded.prompt.endsWith(prompt));
        // Claude and Grok receive YAAM's instructions once, as system prompt or session rules.
        const system = selected.provider === "claude" ? recorded.args[recorded.args.indexOf("--append-system-prompt") + 1]
          : selected.provider === "grok" ? recorded.protocol.find((event) => event.method === "session/new").params._meta.rules
          : recorded.prompt;
        assert.match(system, /show_html/);
        if (system !== recorded.prompt) assert.doesNotMatch(recorded.prompt, /show_html/);
        assert.doesNotMatch(recorded.prompt, /YAAM_whiteboard/);
        assert.equal(fs.realpathSync(recorded.cwd), fs.realpathSync(folder));
      } finally { await runner.stopChat(); }
    }
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test("an unrecognized provider fails without launching a different CLI", async () => {
  const runner = createChatRunner({ resolvePython: () => { throw new Error("Must reject before launching the engine"); } });
  const result = await runner.runChat({ requestId: "invalid-provider", provider: "other", model: "chosen-model", effort: "high", prompt: "Hello" });
  assert.equal(result.ok, false);
  assert.equal(result.errorKey, "Unknown provider: {name}.");
  assert.deepEqual(result.vars, { name: "other" });
});

test("live context retains request ownership without entering the transcript", async () => {
  const runner = fixtureRunner();
  const chunks = [];
  const result = await runner.runChat({ requestId: "context-one", provider: "claude", prompt: "context-quick" }, (chunk) => chunks.push(chunk));
  assert.equal(result.ok, true);
  assert.deepEqual(chunks, [
    { requestId: "context-one", stream: "context", context: { used: 0, total: 200000, usedKnown: false, totalEstimated: false } },
    { requestId: "context-one", stream: "context", context: { used: 1200, total: 200000, usedKnown: true, totalEstimated: false } },
    { requestId: "context-one", stream: "context", context: { used: 1350, total: 200000, usedKnown: true, totalEstimated: false } },
    { requestId: "context-one", stream: "stdout", text: "caffè ☕" },
  ]);
  assert.deepEqual(result.context, { used: 1400, total: 200000, usedKnown: true, totalEstimated: false });
  assert.equal(result.stdout, "caffè ☕");
  assert.equal(result.stderr, "");
  const next = await runner.runChat({ requestId: "context-two", provider: "claude", prompt: "quick" });
  assert.equal(next.context, undefined);
});

test("task list snapshots reach the renderer in order, malformed ones are dropped and the request carries the list", async () => {
  const runner = fixtureRunner();
  const chunks = [];
  const tasks = [{ id: "task-old", text: "Leggere la richiesta", done: true }];
  const result = await runner.runChat({ requestId: "tasks-one", conversationId: "chat-tasks", provider: "claude", prompt: "tasks", tasks },
    (chunk) => chunks.push(chunk));
  assert.equal(result.ok, true);
  assert.deepEqual(chunks, [
    { requestId: "tasks-one", stream: "stdout", text: "Aggiorno i task" },
    { requestId: "tasks-one", stream: "tasks", tasks: [{ id: "task-one", text: "Scrivere i test", done: false }] },
    { requestId: "tasks-one", stream: "tasks", tasks: [{ id: "task-one", text: "Scrivere i test", done: true, completedAt: "2026-09-22T12:00:00+00:00" }] },
  ]);
  assert.deepEqual(result.received, { tasks, conversationId: "chat-tasks" });
  assert.equal(result.stdout, "Aggiorno i task");
});

test("an engine crash retains the latest context without a final result", async () => {
  const runner = fixtureRunner();
  const result = await runner.runChat({ requestId: "context-crash", provider: "claude", prompt: "context-exit" });
  assert.equal(result.ok, false);
  assert.deepEqual(result.context, { used: 1350, total: 200000, usedKnown: true, totalEstimated: false });
  assert.equal(result.stdout, "");
});

test("Stop retains the latest context even when the engine exits without a result", async () => {
  const runner = fixtureRunner();
  const ready = deferred();
  const execution = runner.runChat({ requestId: "context-stop", provider: "claude", prompt: "context-stop" }, (chunk) => {
    if (chunk.stream === "stdout") ready.resolve();
  });
  try {
    await waitForReady(ready.promise, execution);
    assert.equal((await runner.stopChat("context-stop")).ok, true);
    const result = await execution;
    assert.equal(result.cancelled, true);
    assert.deepEqual(result.context, { used: 1350, total: 200000, usedKnown: true, totalEstimated: false });
    assert.equal(result.stdout, "caffè ☕");
  } finally {
    await runner.stopChat();
  }
});

test("abort while preparation is pending prevents any process launch", async () => {
  const preparing = deferred();
  let spawned = false;
  const runner = createChatRunner({ resolvePython: () => preparing.promise, spawn: () => { spawned = true; throw new Error("must not spawn"); } });
  const result = runner.runChat({ requestId: "preparing", provider: "claude", prompt: "hello" });
  await new Promise((resolve) => setImmediate(resolve));
  const stopped = runner.stopChat("preparing");
  assert.equal((await stopped).stopped, true);
  preparing.resolve(python);
  assert.equal((await result).cancelled, true);
  assert.equal(spawned, false);
});

test("explicit stop remains cancelled when the engine handles TERM and exits zero", async () => {
  const runner = fixtureRunner();
  const ready = deferred();
  const execution = runner.runChat({ requestId: "graceful", provider: "claude", prompt: "graceful" }, () => ready.resolve());
  try {
    await waitForReady(ready.promise, execution);
    const stale = await runner.stopChat("an-old-request");
    assert.equal(stale.stopped, false);
    const stopped = await runner.stopChat("graceful");
    assert.equal(stopped.ok, true);
    const result = await execution;
    assert.equal(result.cancelled, true);
    assert.equal(result.ok, false);
    assert.equal(result.code, 0);
  } finally {
    await runner.stopChat();
  }
});

test("stop kills a TERM-ignoring engine and its detached child before the next run", async () => {
  const runner = fixtureRunner();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-stop-test-"));
  const pidFile = path.join(folder, "child.pid");
  const ready = deferred();
  let execution;
  try {
    execution = runner.runChat({ requestId: "slow", provider: "claude", prompt: "stubborn", pidFile }, () => ready.resolve());
    await waitForReady(ready.promise, execution);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    const next = runner.runChat({ requestId: "next", provider: "claude", prompt: "quick" });
    const first = await execution;
    assert.equal(first.cancelled, true);
    assert.equal(first.signal, "SIGKILL");
    assert.equal((await next).ok, true);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal((await runner.stopChat("slow")).stopped, false);
  } finally {
    await runner.stopChat();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("group EPERM falls back to real individual processes and does not fail the next chat", { skip: process.platform === "win32" }, async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-group-eperm-"));
  const pidFile = path.join(folder, "child.pid");
  const ready = deferred();
  let deniedGroups = 0;
  const runner = createChatRunner({
    resolvePython: async () => python,
    spawn: (bin, _args, options) => spawn(bin, [fixture], options),
    terminateTree: (child) => terminateTree(child, 80, {
      kill: (pid, signal) => {
        if (pid < 0) { deniedGroups += 1; throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); }
        process.kill(pid, signal);
      },
    }),
  });
  try {
    const execution = runner.runChat({ requestId: "group-denied", provider: "claude", prompt: "stubborn", pidFile }, () => ready.resolve());
    await waitForReady(ready.promise, execution);
    const descendant = Number(fs.readFileSync(pidFile, "utf8"));
    assert.equal((await runner.stopChat("group-denied")).ok, true);
    const result = await execution;
    assert.equal(result.cancelled, true);
    assert.equal(result.stopError, undefined);
    assert.ok(deniedGroups > 0);
    assert.throws(() => process.kill(descendant, 0), { code: "ESRCH" });
    assert.equal((await runner.runChat({ requestId: "after-group-denied", provider: "claude", prompt: "quick" })).ok, true);
  } finally {
    await runner.stopChat();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("Stop resolves after a termination failure even while the engine keeps its pipes open", { timeout: 2000 }, async () => {
  const child = openEngine();
  const started = deferred();
  const chunks = [];
  let temporary;
  const runner = createChatRunner({
    resolvePython: async () => python,
    spawn: (_bin, _args, options) => { temporary = options.env.YAAM_CHAT_TEMP_DIR; started.resolve(); return child; },
    terminateTree: async () => { throw new Error("Could not stop execution process 424242: EPERM (permission denied)."); },
  });
  const execution = runner.runChat({ requestId: "permission-stop", provider: "claude", prompt: "hello" }, (chunk) => chunks.push(chunk));
  try {
    await started.promise;
    child.stdout.write(JSON.stringify({ type: "chunk", text: "partial answer" }) + "\n");
    const stopped = await runner.stopChat("permission-stop");
    assert.equal(stopped.ok, false);
    assert.match(stopped.detail, /EPERM/);
    const result = await execution;
    assert.equal(result.cancelled, true);
    assert.equal(result.stdout, "partial answer");
    assert.match(result.stopError, /EPERM/);
    assert.equal(fs.existsSync(temporary), true, "a surviving process may still need its configuration");
    child.stdout.write(JSON.stringify({ type: "chunk", text: "late answer" }) + "\n");
    child.stderr.write("late error");
    assert.deepEqual(chunks.map((chunk) => chunk.text), ["partial answer"]);
  } finally {
    child.stdout.end(); child.stderr.end();
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("failed cleanup blocks new providers until a later retry confirms termination", { timeout: 3000 }, async () => {
  const child = openEngine();
  const started = deferred();
  let launches = 0;
  let attempts = 0;
  let denied = true;
  let temporary;
  const runner = createChatRunner({
    resolvePython: async () => python,
    spawn: (bin, _args, options) => {
      launches += 1;
      if (launches > 1) return spawn(bin, [fixture], options);
      temporary = options.env.YAAM_CHAT_TEMP_DIR;
      started.resolve();
      return child;
    },
    terminateTree: async (target) => {
      assert.equal(target, child);
      attempts += 1;
      if (denied) throw new Error("Process 424242 still running: EPERM (permission denied).");
      child.exitCode = 0;
      child.stdout.end(); child.stderr.end();
      child.emit("close", 0, null);
    },
  });
  try {
    const first = runner.runChat({ requestId: "blocked-first", provider: "claude", prompt: "hello" });
    await started.promise;
    await runner.stopChat("blocked-first");
    assert.match((await first).stopError, /EPERM/);
    const rejected = await runner.runChat({ requestId: "blocked-second", provider: "claude", prompt: "quick" });
    assert.equal(rejected.ok, false);
    assert.match(rejected.stopError, /EPERM/);
    assert.equal(launches, 1);
    assert.equal(attempts, 2);
    denied = false;
    const resumed = await runner.runChat({ requestId: "unblocked", provider: "claude", prompt: "quick" });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.stopError, undefined);
    assert.equal(attempts, 3);
    assert.equal(launches, 2);
    assert.equal(fs.existsSync(temporary), false);
  } finally {
    denied = false;
    await runner.stopChat();
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("rapid replacements cannot bypass a failed stop via a cancelled pending request", { timeout: 2000 }, async () => {
  const child = openEngine();
  const started = deferred();
  const ending = deferred();
  let launches = 0;
  let temporary;
  const runner = createChatRunner({
    resolvePython: async () => python,
    spawn: (_bin, _args, options) => { launches += 1; temporary = options.env.YAAM_CHAT_TEMP_DIR; started.resolve(); return child; },
    terminateTree: () => ending.promise,
  });
  try {
    const first = runner.runChat({ requestId: "chain-a", provider: "claude", prompt: "hello" });
    await started.promise;
    const second = runner.runChat({ requestId: "chain-b", provider: "claude", prompt: "hello" });
    const third = runner.runChat({ requestId: "chain-c", provider: "claude", prompt: "hello" });
    ending.reject(new Error("Process 424242 still running: EPERM."));
    assert.match((await first).stopError, /EPERM/);
    assert.equal((await second).cancelled, true);
    const last = await third;
    assert.equal(last.ok, false);
    assert.match(last.stopError, /EPERM/);
    assert.equal(launches, 1);
  } finally {
    child.stdout.end(); child.stderr.end();
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  }
});


test("rapid replacements cannot let an old preparation spawn after a newer request", async () => {
  const preparing = deferred();
  let lookups = 0;
  const started = [];
  const runner = createChatRunner({
    resolvePython: () => ++lookups === 1 ? preparing.promise : Promise.resolve(python),
    spawn: (bin, _args, options) => {
      started.push(options.env.YAAM_CHAT_TEMP_DIR);
      return spawn(bin, [fixture], options);
    },
  });
  const a = runner.runChat({ requestId: "a", provider: "claude", prompt: "quick" });
  await new Promise((resolve) => setImmediate(resolve));
  const b = runner.runChat({ requestId: "b", provider: "claude", prompt: "quick" });
  const c = runner.runChat({ requestId: "c", provider: "claude", prompt: "quick" });
  preparing.resolve(python);
  assert.equal((await a).cancelled, true);
  assert.equal((await b).cancelled, true);
  assert.equal((await c).ok, true);
  assert.equal(started.length, 1);
  assert.equal(fs.existsSync(started[0]), false);
});

test("a missing engine executable resolves with an error and cleans its run directory", async () => {
  let temporary;
  const runner = createChatRunner({
    resolvePython: async () => "/nonexistent/YAAM-test-python",
    spawn: (bin, args, options) => { temporary = options.env.YAAM_CHAT_TEMP_DIR; return spawn(bin, args, options); },
  });
  const result = await runner.runChat({ requestId: "missing", provider: "claude", prompt: "quick" });
  assert.equal(result.ok, false);
  assert.equal(result.spawnError, true);
  assert.equal(result.requestId, "missing");
  assert.equal(fs.existsSync(temporary), false);
});

test("the real shared engine stops its provider and detached MCP child and removes MCP config", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-engine-test-"));
  const capture = path.join(folder, "capture.json");
  const provider = path.join(__dirname, "fixtures", "fake_llm.py");
  const driver = "import sys; from unittest.mock import patch; from engine.chat import main; patch('engine.providers.resolve_binary', return_value=sys.argv[1]).start(); raise SystemExit(main())";
  const runner = createChatRunner({
    resolvePython: async () => python,
    spawn: (bin, _args, options) => spawn(bin, ["-c", driver, provider], { ...options, env: { ...options.env, YAAM_TEST_CAPTURE: capture } }),
  });
  const ready = deferred();
  try {
    const execution = runner.runChat({ requestId: "real-engine", provider: "claude", prompt: "slow-provider", kb: [{ kind: "mcp", server: "YAAM", name: "YAAM_to_pdf" }] }, (chunk) => { if (chunk.stream === "stdout" && chunk.text.includes("ready")) ready.resolve(); });
    await waitForReady(ready.promise, execution);
    const recorded = JSON.parse(fs.readFileSync(capture, "utf8"));
    const config = recorded.args[recorded.args.indexOf("--mcp-config") + 1];
    const pid = Number(fs.readFileSync(capture + ".pid", "utf8"));
    assert.equal(fs.existsSync(config), true);
    assert.equal((await runner.stopChat("real-engine")).ok, true);
    assert.equal((await execution).cancelled, true);
    assert.equal(fs.existsSync(config), false);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    await runner.stopChat();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("a follow-up after a 3 MB image reaches every provider with a persistent file reference", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM media's é-"));
  const providerStub = path.join(__dirname, "fixtures", "fake_llm.py");
  const driver = "import sys; from unittest.mock import patch; from engine.chat import main; patch('engine.providers.resolve_binary', return_value=sys.argv[1]).start(); raise SystemExit(main())";
  const image = Buffer.concat([
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5foAAAAASUVORK5CYII=", "base64"),
    Buffer.alloc(2253788),
  ]);
  const answer = `Ecco il delfino felice!\n\n![Delfino](data:image/png;base64,${image.toString("base64")})`;
  const history = [
    { role: "user", content: "Genera un delfino felice" },
    { role: "assistant", content: answer, answerText: answer, status: "complete" },
  ];
  const prompt = buildPrompt(history, { text: "Ora genera il delfino, ma triste" });
  assert.ok(prompt.length > 3000000);
  const references = new Set();
  try {
    for (const provider of ["openai", "claude", "grok"]) {
      const capture = path.join(folder, `${provider}.json`);
      const runner = createChatRunner({
        resolvePython: async () => python,
        spawn: (bin, _args, options) => spawn(bin, ["-c", driver, providerStub], { ...options, env: { ...options.env, YAAM_TEST_CAPTURE: capture } }),
      });
      try {
        const result = await runner.runChat({ requestId: `image-follow-up-${provider}`, provider, prompt, cwd: folder, kb: [] });
        assert.equal(result.ok, true, result.stderr || result.detail);
        const sent = JSON.parse(fs.readFileSync(capture, "utf8")).prompt;
        // Mandatory delegation/isolation policy adds text; media must still
        // be represented by a short path instead of its 3 MB inline payload.
        assert.ok(sent.length < 16000, `${provider} received ${sent.length} characters`);
        assert.doesNotMatch(sent, /data:image\/png;base64,/);
        const sentHistory = JSON.parse(sent.split("Conversation history (JSON):\n\n")[1].split("\n\nCurrent user message (JSON):")[0]);
        const current = JSON.parse(sent.split("Current user message (JSON):\n\n")[1]);
        assert.equal(current.content, "Ora genera il delfino, ma triste");
        assert.equal(sentHistory.length, 2);
        assert.equal(sentHistory[0].content, history[0].content);
        const uri = sentHistory[1].content.match(/file:\/\/[^\s)]+/)?.[0];
        assert.ok(uri, "the model must be able to access the previous image");
        const localImage = fileURLToPath(uri);
        assert.deepEqual(fs.readFileSync(localImage), image);
        references.add(localImage);
        // Preparing the provider input must not change the displayed/saved answer.
        assert.equal(history[1].content, answer);
        assert.equal(history[1].answerText, answer);
      } finally { await runner.stopChat(); }
    }
    assert.equal(references.size, 1, "providers reuse the same persistent image file");
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
