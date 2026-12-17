const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const { pathToFileURL } = require("node:url");
const engine = require("../src/main/engine");
const paths = require("../src/main/paths");

const engineSource = fs.readFileSync(path.join(paths.MAIN_DIR, "engine.js"), "utf8");
const mainSource = fs.readFileSync(path.join(paths.MAIN_DIR, "main.js"), "utf8");
const preloadSource = fs.readFileSync(paths.PRELOAD, "utf8");
const claudeHelp = fs.readFileSync(path.join(__dirname, "fixtures/slash/claude-help.txt"), "utf8");
const grokHelp = fs.readFileSync(path.join(__dirname, "fixtures/slash/grok-help.txt"), "utf8");
const codexHelp = fs.readFileSync(path.join(__dirname, "fixtures/slash/codex-help.txt"), "utf8");

function isolatedEngine(response) {
  const calls = [];
  const spawn = (binary, args, options) => {
    calls.push({ binary, args, options });
    const child = new EventEmitter();
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kills: [] });
    child.kill = signal => { child.kills.push(signal); queueMicrotask(() => child.emit("close", null, signal)); };
    child.stdin = new Writable({ write(chunk, _encoding, done) { child.input = (child.input || "") + chunk; done(); }, final(done) {
      done();
      queueMicrotask(() => {
        child.stdout.end(JSON.stringify(response));
        child.stderr.end();
        child.exitCode = response.ok ? 0 : 1;
        child.emit("close", child.exitCode, null);
      });
    } });
    return child;
  };
  const context = vm.createContext({
    module: { exports: {} }, process, Buffer,
    setTimeout, clearTimeout,
    require(name) {
      if (name === "./engine-service") return require("../src/main/engine-service");
      if (name === "child_process") return { spawn, spawnSync: () => { throw Error("slash listing must be async"); } };
      if (name === "../shared/connectors") return { cliEnv: () => ({}) };
      if (name === "./paths") return paths;
      return require(name);
    },
  });
  vm.runInContext(engineSource, context);
  vm.runInContext('resolvedPython = "fixture-python";', context);
  return { api: context.module.exports, calls };
}

function bootstrap(t) {
  const handlers = new Map();
  const app = Object.assign(new EventEmitter(), { setName() {}, getPath: () => process.cwd(), whenReady: () => new Promise(() => {}) });
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) });
  const sender = { mainFrame: { url: pathToFileURL(paths.rendererFile("project.html")).href }, isDestroyed: () => false };
  const event = { sender, senderFrame: sender.mainFrame };
  const unused = new Proxy({}, { get: () => () => ({}) });
  const context = vm.createContext({ process, setTimeout, clearTimeout, require(name) {
    if (name === "electron") return { protocol: { registerSchemesAsPrivileged() {} }, app, ipcMain, BrowserWindow: { fromWebContents: () => ({}) }, dialog: { showMessageBox: async () => {} } };
    if (["path", "fs", "fs/promises", "node:url"].includes(name)) return require(name);
    if (name === "./paths") return paths;
    if (name === "./engine") return engine;
    return unused;
  } });
  vm.runInContext(mainSource, context);
  vm.runInContext("projectRoot = process.cwd()", context);
  t.after(() => {});
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = async (channel, ...args) => structuredClone(await handlers.get(channel)(event, ...structuredClone(args)));
  let api;
  vm.runInNewContext(preloadSource, { process: { platform: process.platform }, require: () => ({ ipcRenderer,
    contextBridge: { exposeInMainWorld(_name, exposed) { api = exposed; } } }) });
  return { api };
}

test("slash command transport accepts commands without Print-style options", async () => {
  const fixture = isolatedEngine({
    ok: true,
    commands: [{ name: "/doctor", usage: "/doctor", description: "Check installation health", parameters: [], aliases: [] }],
    errors: [],
  });
  const result = await fixture.api.slashCommands("claude");
  assert.equal(result.ok, true);
  assert.equal(result.commands[0].name, "/doctor");
  assert.deepEqual([...fixture.calls[0].args], ["-m", "engine", "slash-commands"]);
});

test("slash command transport rejects a Print-shaped payload without commands", async () => {
  const fixture = isolatedEngine({ ok: true, options: [], errors: [] });
  const result = await fixture.api.slashCommands("grok");
  assert.equal(result.ok, false);
  assert.equal(result.commands.length, 0);
  assert.equal(result.errors[0].key, "Could not load commands.");
});

test("engine slash-commands parses live-help probes for every provider", async () => {
  for (const [provider, probe] of [["claude", claudeHelp], ["openai", codexHelp], ["grok", grokHelp]]) {
    const result = await engine.slashCommands(provider, process.cwd(), "", probe);
    assert.equal(result.ok, true, JSON.stringify(result.errors || result));
    assert.ok(result.commands.length > 0, provider);
    assert.ok(result.commands.every(item => item.name.startsWith("/") && item.description && item.usage), provider);
    assert.ok(result.commands.some(item => item.name === "/doctor" || item.name === "/mcp"), provider);
  }
});

test("preload slashCommands forwards provider, cwd, query and help probe", async t => {
  const { api } = bootstrap(t);
  const result = await api.slashCommands("claude", process.cwd(), "/doc", claudeHelp);
  assert.equal(result.ok, true, JSON.stringify(result.errors || result));
  assert.deepEqual(result.commands.map(item => item.name), ["/doctor"]);
  assert.equal(result.commands[0].description.includes("health"), true);
});
