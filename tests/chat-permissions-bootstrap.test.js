const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn, execFileSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { createChatRunPool } = require("../src/main/chat-run");
const chatRunIpc = require("../src/main/chat-run-ipc");
const paths = require("../src/main/paths");

const mainFile = path.join(paths.MAIN_DIR, "main.js");
const mainSource = fs.readFileSync(mainFile, "utf8");
const preloadSource = fs.readFileSync(paths.PRELOAD, "utf8");
const engineFixture = path.join(__dirname, "fixtures", "fake_chat_engine.py");
const python = execFileSync(process.platform === "win32" ? "where" : "which", ["python3"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
const ignoredModules = new Set([
  "./project-lock", "./app-icon", "./app-processes", "./chat-identifier", "./chat-native-context", "./html-preview-protocol", "./notebook-kernels", "./subagent-task-state",
  "./menu", "./engine-service", "./engine", "../shared/kb", "../shared/shells", "../shared/project",
  "../shared/general-settings", "../shared/connectors", "./chat-code-runner",
  "./chat-code-ipc", "./chat-media", "./chat-image-preview", "./chat-pasted-image", "./output-links",
  "./output-files", "./open-html-in-browser", "./output-preview", "./chat-history-repair", "./chat-storage", "../shared/i18n", "../shared/chat-wordlists",
  "./desktop-identity", "./chat-rdp", "./rdp-profile", "./kb-tree", "./kb-import", "../shared/kb-file-types", "./skill-search",
  "./typing-hints", "../shared/typing-hints-settings", "./codebase-ipc", "./terminals", "./terminal-ipc", "./git", "./git-ipc",
  "./chat-notifications", "./macos-notifier", "./study-docs-bridge", "./preview-file-watch", "./content-renderer", "./chat-folders",
  "./chat-storage-worker", "../shared/chat-avatar", "./chat-import-files", "./chat-manage-dispatch", "./chat-manage",
  "./chat-quote-preview", "./chat-subagent-search", "./app-update", "./startup-stats",
]);

function bootstrap(t, { omitPermissionHandler = false } = {}) {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-permission-bootstrap-"));
  const handlers = new Map(), runs = [], children = [], temporary = [];
  const runner = createChatRunPool({
    resolvePython: async () => python,
    spawn: (binary, _args, options) => {
      const child = spawn(binary, [engineFixture], options);
      children.push(child);
      temporary.push(options.env.YAAM_CHAT_TEMP_DIR);
      return child;
    },
  });
  t.after(async () => {
    try {
      assert.equal((await runner.stopChat()).ok, true);
      await Promise.allSettled(runs);
      assert.ok(children.every((child) => child.exitCode !== null || child.signalCode !== null), "fixture processes must exit");
      assert.ok(temporary.every((directory) => !fs.existsSync(directory)), "native run directories must be removed");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  // Run the application's real bootstrap, including its actual runner import and
  // IPC registration. Only unrelated factories and the Electron host are inert;
  // never start a window, read user settings, or invoke a real provider CLI.
  const app = Object.assign(new EventEmitter(), { setName() {}, getPath: () => projectRoot, whenReady: () => new Promise(() => {}) });
  const ipcMain = Object.assign(new EventEmitter(), { handle(name, handler) {
    assert.equal(handlers.has(name), false, `duplicate IPC handler: ${name}`);
    handlers.set(name, handler);
  } });
  const unused = new Proxy({}, { get: () => () => ({}) });
  const context = vm.createContext({
    process: { platform: process.platform, env: {} }, setTimeout, clearTimeout,
    require(name) {
      if (name === "../shared/app-version") return require("../src/shared/app-version");
      if (name === "../shared/provider-catalog") return require("../src/shared/provider-catalog");
      if (name === "electron") return { protocol: { registerSchemesAsPrivileged() {} }, app, ipcMain };
      if (name === "path") return path;
      if (name === "os" || name === "node:url" || name === "node:crypto") return require(name);
      if (name === "fs" || name === "fs/promises" || name === "node:fs/promises") return unused;
      if (name === "../shared/project-layout") return require("../src/shared/project-layout");
      if (name === "./paths") return paths;
      if (name === "./chat-run") return runner;
      if (name === "./chat-mailbox") return require("../src/main/chat-mailbox");
      if (name === "./chat-mailbox-ipc") return require("../src/main/chat-mailbox-ipc");
      if (name === "./workflow-project-ipc") return require("../src/main/workflow-project-ipc");
      if (name === "./chat-history-search") return require("../src/main/chat-history-search");
      if (name === "./chat-clock") return require("../src/main/chat-clock");
      if (name === "./chat-terminals") return require("../src/main/chat-terminals");
      if (name === "./chat-run-ipc") return chatRunIpc;
      assert.ok(ignoredModules.has(name), `unexpected main dependency: ${name}`);
      return unused;
    },
  });
  let source = mainSource;
  if (omitPermissionHandler) {
    // Negative control: reproduce the original incomplete runner in memory only.
    // A mock respondChatInteraction API would conceal this bootstrap regression.
    assert.equal((source.match(/runner: chatRunner/g) || []).length, 1);
    source = source.replace("runner: chatRunner", "runner: { runChat: chatRunner.runChat, stopChat: chatRunner.stopChat }");
  }
  vm.runInContext(source, context, { filename: mainFile });
  // Set only the fixture's already-open project state; all chat calls below go
  // through the unmodified preload and handlers registered by main.js.
  context.fixtureProjectRoot = projectRoot;
  vm.runInContext(`projectRoot = fixtureProjectRoot;
    generalSettings = { connectors: { claude: "connected", grok: "connected", openai: "connected" } };`, context);

  function client(id, { subframe = false } = {}) {
    const ipcRenderer = new EventEmitter();
    const sender = Object.assign(new EventEmitter(), {
      id, mainFrame: { url: pathToFileURL(paths.rendererFile("project.html")).href },
      isDestroyed: () => false,
      send: (channel, chunk) => ipcRenderer.emit(channel, {}, structuredClone(chunk)),
    });
    const event = { sender, senderFrame: subframe ? { ...sender.mainFrame } : sender.mainFrame };
    ipcRenderer.invoke = (channel, ...args) => Promise.resolve().then(() => {
      assert.ok(handlers.has(channel), `missing real main handler: ${channel}`);
      return handlers.get(channel)(event, ...structuredClone(args));
    }).then((value) => structuredClone(value));
    let api;
    vm.runInNewContext(preloadSource, { process: { platform: process.platform }, require(name) {
      assert.equal(name, "electron");
      return { ipcRenderer, contextBridge: { exposeInMainWorld(name, bridge) {
        assert.equal(name, "YAAM");
        api = bridge;
      } } };
    } }, { filename: paths.PRELOAD });
    return api;
  }

  async function permission(api, provider, requestId, conversationId = requestId) {
    let resolvePending;
    const pending = new Promise((resolve) => { resolvePending = resolve; });
    const turn = { chunks: [], finished: false };
    const unsubscribe = api.onChatChunk((chunk) => {
      if (chunk.requestId !== requestId) return;
      turn.chunks.push(chunk);
      if (chunk.interaction?.status === "pending") resolvePending(chunk.interaction);
    });
    turn.result = api.runChat({ provider, requestId, conversationId, prompt: "permission", permissionMode: "ask" })
      .then((result) => { turn.finished = true; return result; }).finally(unsubscribe);
    runs.push(turn.result);
    let timeout;
    try {
      turn.interaction = await Promise.race([
        pending,
        turn.result.then((result) => { throw new Error(`engine finished before requesting permission: ${JSON.stringify(result)}`); }),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("permission event did not arrive through preload")), 4000); }),
      ]);
    } finally { clearTimeout(timeout); }
    turn.reply = (decision, extra = {}) => api.respondChatInteraction({ requestId, interactionId: turn.interaction.id, decision, ...extra });
    return turn;
  }
  return { client, permission };
}

test("real main/preload bootstrap delivers allow and deny to the native chat pool for all CLI providers", { timeout: 15000 }, async (t) => {
  const fixture = bootstrap(t), api = fixture.client(1);
  for (const provider of ["claude", "grok", "openai"]) {
    for (const decision of ["allow", "deny"]) {
      const turn = await fixture.permission(api, provider, `${provider}-${decision}`);
      assert.equal(turn.interaction.kind, "permission");
      assert.equal(turn.interaction.detail, "notes.txt");
      assert.equal(turn.finished, false, "the engine must wait for the user's reply");
      assert.equal((await turn.reply(decision)).ok, true);
      const result = await turn.result;
      assert.equal(result.ok, true, result.detail || result.stderr);
      assert.equal(result.requestId, `${provider}-${decision}`);
      assert.equal(JSON.parse(result.stdout).decision, decision, "the real child process must receive the chosen answer");
      assert.deepEqual(turn.chunks.filter((chunk) => chunk.interaction).map((chunk) => chunk.interaction.status), ["pending", "resolved"]);
      assert.equal((await turn.reply(decision)).ok, false, "a finished permission cannot be authorized twice");
    }
  }
});

test("the original incomplete main runner rejects permission clicks even though execution and Stop work", { timeout: 10000 }, async (t) => {
  const fixture = bootstrap(t, { omitPermissionHandler: true }), api = fixture.client(1);
  const turn = await fixture.permission(api, "claude", "old-wiring");
  await assert.rejects(turn.reply("allow"), /respondChatInteraction is not a function/);
  assert.equal(turn.finished, false);
  assert.equal((await api.abortChat("old-wiring")).stopped, true);
  assert.equal((await turn.result).cancelled, true);
});

test("bootstrap permission responses and Stop remain isolated between chats, windows and preview frames", { timeout: 15000 }, async (t) => {
  const fixture = bootstrap(t), first = fixture.client(1), second = fixture.client(2);
  const unowned = fixture.client(3), preview = fixture.client(1, { subframe: true });
  assert.equal((await preview.chatTerminal("chat-owner", "rename_terminal", {
    terminal_id: "term-" + "0".repeat(24), title: "Test",
  })).ok, false, "an embedded preview cannot rename a shared terminal");
  const [grok, claude, openai] = await Promise.all([
    fixture.permission(first, "grok", "same-request", "same-chat"),
    fixture.permission(first, "claude", "other-request", "other-chat"),
    fixture.permission(second, "openai", "same-request", "same-chat"),
  ]);
  const forged = { requestId: "same-request", interactionId: grok.interaction.id, decision: "allow", senderId: 1 };
  assert.equal((await unowned.respondChatInteraction(forged)).ok, false);
  assert.equal((await preview.respondChatInteraction(forged)).ok, false);
  assert.equal((await grok.reply("allow")).ok, true);
  assert.equal(JSON.parse((await grok.result).stdout).decision, "allow");
  assert.equal(claude.finished, false);
  assert.equal(openai.finished, false, "equal request IDs in another window must not share an approval");
  assert.equal((await first.abortChat("other-request")).stopped, true);
  assert.equal((await claude.result).cancelled, true);
  assert.equal((await claude.reply("allow")).ok, false, "a late click cannot revive a stopped process");
  assert.equal(openai.finished, false, "Stop must leave the other window's provider waiting");
  assert.deepEqual(openai.chunks.filter((chunk) => chunk.interaction).map((chunk) => chunk.interaction.status), ["pending"]);
  assert.equal((await openai.reply("deny")).ok, true);
  assert.equal(JSON.parse((await openai.result).stdout).decision, "deny");
});
