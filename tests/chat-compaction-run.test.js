const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { createChatRunner, createChatRunPool } = require("../src/main/chat-run");

function harness(timeout = 40) {
  const children = [], stopped = [];
  const deps = {
    resolvePython: async () => "offline-python",
    compactionTimeoutMs: timeout,
    spawn: (_binary, _args, options) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 990000 + children.length, exitCode: null, signalCode: null, options,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      child.stdin.on("data", line => { child.payload = JSON.parse(String(line)); });
      child.event = value => child.stdout.write(JSON.stringify(value) + "\n");
      child.finish = result => {
        child.event({ type: "result", result });
        child.exitCode = 0;
        child.emit("close", 0, null);
      };
      children.push(child);
      return child;
    },
    terminateTree: async child => {
      stopped.push(child);
      child.signalCode = "SIGTERM";
      child.emit("close", null, "SIGTERM");
    },
  };
  return { deps, children, stopped, runner: createChatRunner(deps) };
}

async function until(predicate) {
  for (let count = 0; count < 1000; count++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.fail("Offline engine did not reach the expected state.");
}
const payload = (provider = "openai") => ({
  requestId: "compact-parent", conversationId: "source-chat", mode: "compact", provider,
  model: `selected-${provider}`, effort: "high", permissionMode: "auto", prompt: "Summarize saved records only.",
});

test("compaction preserves provider selection and creates no chat messaging capability", async () => {
  for (const provider of ["openai", "claude", "grok"]) {
    const h = harness(1000), selected = payload(provider);
    const resultPromise = h.runner.runChat({ ...selected, chatTargets: [{ id: "target", identifierLabel: "target" }] }, null,
      { sendMessage: async () => { assert.fail("Summary must never send another chat a message."); } });
    await until(() => h.children[0]?.payload);
    const child = h.children[0];
    for (const key of ["mode", "provider", "model", "effort", "permissionMode", "requestId"]) assert.equal(child.payload[key], selected[key]);
    assert.deepEqual(child.payload.chatTargets, []);
    for (const key of ["YAAM_CHAT_MESSAGE_URL", "YAAM_CHAT_MESSAGE_TOKEN", "YAAM_CHAT_MESSAGE_TARGETS_FILE", "YAAM_CHAT_MESSAGE_TARGETS"]) {
      assert.equal(child.options.env[key], "", key);
    }
    child.finish({ ok: true, output: "Saved decisions." });
    assert.equal((await resultPromise).output, "Saved decisions.");
    assert.equal(fs.existsSync(child.options.env.YAAM_CHAT_TEMP_DIR), false);
    assert.equal(h.runner.hasActiveRun(), false);
    assert.deepEqual(h.stopped, []);
  }
});

test("native compaction passes only /compact and its session to the engine without creating messaging capabilities", async () => {
  for (const provider of ["openai", "claude", "grok"]) {
    const h = harness(1000);
    const providerSession = { provider, model: `selected-${provider}`, sessionId: `session-${provider}` };
    const pending = h.runner.runChat({ ...payload(provider), mode: "provider_compact", prompt: "must not become model input",
      input: "wrapped user message", sourceText: "wrapped history", providerSession,
      kb: [{ kind: "mcp", name: "YAAM_browser" }], chatTargets: [{ id: "target" }], chatMentionTargets: ["target"] });
    await until(() => h.children[0]?.payload);
    const child = h.children[0];
    assert.equal(child.payload.mode, "provider_compact");
    assert.equal(child.payload.prompt, "/compact");
    assert.equal(child.payload.input, "/compact");
    assert.equal(child.payload.sourceText, "/compact");
    assert.deepEqual(child.payload.providerSession, providerSession);
    assert.deepEqual(child.payload.kb, []);
    assert.deepEqual(child.payload.chatTargets, []);
    assert.deepEqual(child.payload.chatMentionTargets, []);
    assert.equal(child.options.env.YAAM_CHAT_MESSAGE_URL, "");
    child.finish({ ok: true, nativeCompaction: true, providerSession });
    const result = await pending;
    assert.equal(result.nativeCompaction, true);
    assert.deepEqual(result.providerSession, providerSession);
  }
});

test("native compaction accepts a command operation without a reconstructed prompt and surfaces CLI rejection", async () => {
  const h = harness(1000);
  const pending = h.runner.runChat({ ...payload(), mode: "provider_compact", prompt: undefined });
  await until(() => h.children[0]?.payload);
  h.children[0].finish({ ok: false, errorKey: "Provider session is unavailable." });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.errorKey, "Provider session is unavailable.");
  assert.equal(result.nativeCompaction, undefined);
  assert.deepEqual(h.stopped, []);
});

test("a native no-op preserves the provider reading and reaches the renderer without claiming a completed compaction", async () => {
  const h = harness(1000), events = [];
  const pending = h.runner.runChat({ ...payload(), mode: "provider_compact" }, value => events.push(value));
  await until(() => h.children[0]?.payload);
  const context = { used: 4000, total: 258400, usedKnown: true, totalEstimated: false,
    compactions: [{ id: "native-noop", provider: "openai", trigger: "manual", status: "unchanged" }] };
  h.children[0].event({ type: "context", context });
  h.children[0].finish({ ok: true, nativeCompaction: true, compactionCompleted: false, context });
  const result = await pending;
  assert.equal(result.compactionCompleted, false);
  assert.deepEqual(result.context, context);
  assert.deepEqual(events.find(item => item.stream === "context").context, context);
});

test("compaction watchdog terminates its owned child, releases loading and permits a retry", async () => {
  const h = harness();
  const result = await h.runner.runChat(payload());
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.errorKey, "Context compaction timed out.");
  assert.deepEqual(h.stopped, [h.children[0]]);
  assert.equal(h.runner.hasActiveRun(), false);
  assert.equal(fs.existsSync(h.children[0].options.env.YAAM_CHAT_TEMP_DIR), false);
  const retry = h.runner.runChat(payload());
  await until(() => h.children[1]?.payload);
  h.children[1].finish({ ok: true, output: "Successful retry." });
  assert.equal((await retry).ok, true);
  assert.equal(h.stopped.length, 1);
});

test("compaction preparation has a deadline even when Python discovery never resolves", async () => {
  const h = harness(15);
  const runner = createChatRunner({ ...h.deps, resolvePython: () => new Promise(() => {}) });
  const result = await runner.runChat(payload());
  assert.equal(result.errorKey, "Context compaction timed out.");
  assert.equal(result.cancelled, false);
  assert.equal(runner.hasActiveRun(), false);
  assert.deepEqual(h.children, []);
});

test("sequential compaction steps reuse their request id and Stop targets the current child", async () => {
  const h = harness(1000);
  const first = h.runner.runChat(payload());
  await until(() => h.children[0]?.payload);
  h.children[0].finish({ ok: true, output: "First partial summary." });
  assert.equal((await first).ok, true);
  const second = h.runner.runChat(payload());
  await until(() => h.children[1]?.payload);
  assert.equal((await h.runner.stopChat("different-request")).stopped, false);
  assert.deepEqual(h.stopped, []);
  assert.equal((await h.runner.stopChat("compact-parent")).ok, true);
  assert.equal((await second).cancelled, true);
  assert.deepEqual(h.stopped, [h.children[1]]);
  assert.equal(h.runner.hasActiveRun(), false);
});

test("an unexpected permission request fails compaction immediately without displaying a waiting card", async () => {
  const h = harness(1000), events = [];
  const pending = h.runner.runChat(payload(), event => events.push(event));
  await until(() => h.children[0]?.payload);
  h.children[0].event({ type: "interaction", interaction: { id: "unexpected", kind: "permission", title: "Run a tool", status: "pending" } });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, false);
  assert.equal(result.errorKey, "Context compaction cannot use tools.");
  assert.equal(events.some(event => event.stream === "interaction"), false);
  assert.equal(h.runner.hasActiveRun(), false);
  assert.deepEqual(h.stopped, [h.children[0]]);
});

test("a compaction timeout cannot stop an ordinary request in another conversation", async () => {
  const h = harness(), pool = createChatRunPool(h.deps);
  const normal = pool.runChat({ ...payload("grok"), mode: undefined, requestId: "ordinary", conversationId: "other-chat" });
  await until(() => h.children[0]?.payload);
  const compact = await pool.runChat(payload());
  assert.equal(compact.timedOut, true);
  assert.deepEqual(h.stopped, [h.children[1]]);
  h.children[0].finish({ ok: true, output: "Ordinary response is unaffected." });
  const response = await normal;
  assert.equal(response.ok, true);
  assert.equal(response.timedOut, undefined);
  assert.equal(response.output, "Ordinary response is unaffected.");
});

test("compact mode reaches the real Python engine and only the selected simulated CLI", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-compact-transport-"));
  const python = require('../src/main/engine').resolvePython();
  assert.ok(python, 'The YAAM Python environment is required for the engine integration test.');
  // The stub is installed like a CLI and reports what it received over loopback.
  const stub = path.join(directory, ".local", "bin", "fake_llm.py");
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "fixtures", "fake_llm.py"), stub);
  fs.chmodSync(stub, 0o755);
  const records = new Map();
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => { records.set(request.url.slice(1), JSON.parse(body)); response.end(); });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const driver = [
    "import sys",
    "from unittest.mock import patch",
    "from engine.chat import main",
    "def binary(name):",
    "    assert name == sys.argv[1], 'Unexpected provider CLI: ' + name",
    "    return sys.argv[2]",
    "with patch('engine.providers.resolve_binary', side_effect=binary):",
    "    raise SystemExit(main())",
  ].join("\n");
  try {
    for (const [provider, executable] of [["openai", "codex"], ["claude", "claude"], ["grok", "grok"]]) {
      const capture = `http://127.0.0.1:${server.address().port}/${provider}`;
      const runner = createChatRunner({ resolvePython: async () => python, compactionTimeoutMs: 5000,
        spawn: (binary, args, options) => {
          assert.deepEqual(args, ["-m", "engine.chat"]);
          return spawn(binary, ["-c", driver, executable, stub], { ...options, env: { ...options.env,
            HOME: directory, GROK_HOME: path.join(directory, "grok"), CODEX_HOME: path.join(directory, "codex"),
            YAAM_TEST_CAPTURE_URL: capture } });
        },
      });
      try {
        const prompt = "Riassumi soltanto: caffè ☕, decisioni e percorsi.\nDo not open data:image/png;base64,AAECAwQ=";
        const result = await runner.runChat({ ...payload(provider), prompt, cwd: directory,
          kb: [{ kind: "file", path: "must-not-read.txt" }],
          chatTargets: [{ id: "other", identifierLabel: "other" }] });
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.match(result.output, /Messaggio ricevuto: caffè/);
        const record = records.get(provider);
        assert.equal(record.prompt, prompt, "No ordinary KB, MCP or media instructions enter compaction.");
        assert.notEqual(record.cwd, directory, "Project instructions are isolated from the summary request.");
        if (provider === "openai") {
          const thread = record.protocol.find(event => event.method === "thread/start").params;
          const turn = record.protocol.find(event => event.method === "turn/start").params;
          assert.equal(thread.model, payload(provider).model);
          assert.equal(turn.effort, payload(provider).effort);
          assert.equal(thread.approvalPolicy, "never");
          assert.equal(thread.config["features.shell_tool"], false);
          assert.equal(thread.config.web_search, "disabled");
          assert.deepEqual(thread.dynamicTools, []);
        } else {
          const flag = provider === "claude" ? "--model" : "-m";
          assert.equal(record.args[record.args.indexOf(flag) + 1], payload(provider).model);
          assert.equal(record.args[record.args.indexOf("--effort") + 1], payload(provider).effort);
          if (provider === "claude") {
            assert.equal(record.args[record.args.indexOf("--tools") + 1], "");
            assert.ok(record.args.includes("--strict-mcp-config"));
            assert.deepEqual(record.mcp_config, { mcpServers: {} });
          } else {
            assert.equal(record.args[record.args.indexOf("--deny") + 1], "*");
            assert.ok(record.args.includes("--prompt-file"));
          }
        }
        assert.equal(fs.existsSync(path.join(directory, ".YAAM")), false);
        assert.equal(fs.existsSync(path.join(directory, "YAAM-data", "media")), false);
      } finally { await runner.stopChat(); }
    }
  } finally {
    server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
