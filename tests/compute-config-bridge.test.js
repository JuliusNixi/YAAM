const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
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
const config = { left: "{{number_1_out}}", operator: "+", right: "{{number_2_out}}" };
function connect(graph) {
  const names = ['__start__', ...graph.agents.map(node => node.name), '__stop__'];
  return { ...graph, startPoint: { x: 0, y: 0 }, stopPoint: { x: 0, y: 900 },
    edges: names.slice(1).map((name, index) => ({ from: { name: names[index], pin: 'bottom' }, to: { name, pin: 'top' } })) };
}
const workflow = () => connect({ agents: [
  { name: "Writer", type: "llm", provider: "openai", x: 0, y: 0 },
  { name: "Text", type: "text", textIndex: 1, text: "42 🐬", x: 0, y: 100 },
  { name: "Number", type: "number", numberIndex: 1, value: "2", x: 0, y: 200 },
  { name: "Number2", type: "number", numberIndex: 2, value: "3", x: 0, y: 300 },
  { name: "Compute", type: "compute", computeIndex: 1, ...config, x: 0, y: 400 },
  { name: "Compute2", type: "compute", computeIndex: 2, ...config, left: "{{compute_1_out}}", x: 0, y: 500 },
], edges: [], startPoint: null, stopPoint: null });
const failure = { ok: false, options: [], operators: [], errors: [{ key: "Could not configure Compute expression.", vars: {} }] };
const pythonConfig = { left: "Python-owned left 🐬", operator: "Python-owned operator", right: "Python-owned right" };

function isolatedEngine(scenario = "success", { resolved = true } = {}) {
  const calls = [], children = [];
  const spawn = (binary, args, options) => {
    calls.push({ binary, args, options });
    if (scenario === "throw") throw Error("fixture spawn failure");
    const child = new EventEmitter();
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kills: [] });
    child.kill = signal => { child.kills.push(signal); queueMicrotask(() => child.emit("close", null, signal)); };
    let input = "";
    child.stdin = new Writable({ write(chunk, _encoding, done) { input += chunk; done(); }, final(done) {
      child.input = input; done();
      queueMicrotask(() => {
        if (scenario === "timeout" || scenario === "spawn-error") return;
        if (scenario === "stdin-error") { child.stdin.emit("error", Error("fixture EPIPE")); return; }
        const response = {
          ok: true, options: [{ value: "Python-owned value", label: "Python label 🐬" }],
          operators: ["Python-owned operator"], config: pythonConfig, errors: [],
        };
        if (scenario === "validation") Object.assign(response, {
          ok: false, errors: [{ key: "Python business rule", vars: { field: "left" } }],
        });
        if (scenario === "bad-options") response.options = "bad";
        if (scenario === "bad-option-entry") response.options = [{ value: 1, label: "label" }];
        if (scenario === "bad-operators") response.operators = "+";
        if (scenario === "bad-operator-entry") response.operators = [null];
        if (scenario === "bad-config") response.config = null;
        if (scenario === "bad-config-field") response.config = { ...pythonConfig, right: 2 };
        if (scenario === "bad-errors") response.errors = [{ key: "Error", vars: [] }];
        if (scenario === "success-with-errors") response.errors = [{ key: "Error", vars: {} }];
        if (scenario === "config-missing") delete response.config;
        child.stdout.end(scenario === "malformed" ? "invalid JSON" : JSON.stringify(response));
        child.stderr.end();
        child.exitCode = scenario === "nonzero-success" ? 2 : scenario === "validation" ? 1 : 0;
        child.emit("close", child.exitCode, scenario === "signal" ? "SIGTERM" : null);
      });
    } });
    children.push(child);
    if (scenario === "spawn-error" || !resolved) queueMicrotask(() => child.emit("error", Error("fixture ENOENT")));
    return child;
  };
  const active = { killed: false, exitCode: null, kill() { throw Error("Must not interrupt a workflow"); } };
  const context = vm.createContext({ module: { exports: {} }, process, Buffer, active,
    setTimeout: (callback, delay) => setTimeout(callback, scenario === "timeout" ? 15 : delay), clearTimeout,
    require(name) {
      if (name === "./engine-service") return require("../src/main/engine-service");
      if (name === "child_process") return { spawn, spawnSync: () => { throw Error("Configuration must never spawn synchronously"); } };
      if (name === "../shared/connectors") return { cliEnv: () => ({}) };
      if (name === "./paths") return paths;
      return require(name);
    },
  });
  vm.runInContext(engineSource, context);
  vm.runInContext(`currentChild = active; ${resolved ? 'resolvedPython = "fixture-python";' : ''}`, context);
  return { api: context.module.exports, calls, children, context };
}

test("Compute transport preserves omitted and null config/nodeName and leaves active execution untouched", async () => {
  const fixture = isolatedEngine();
  for (const selection of [undefined, null, { left: " arbitrary 🐬 ", operator: "future", right: "other" }]) {
    for (const nodeName of [undefined, null, "Compute2"]) {
      const result = await fixture.api.configureCompute({ custom: "workflow remains untouched" }, selection, nodeName);
      assert.equal(result.ok, true);
      assert.deepEqual(structuredClone(result.config), pythonConfig, "JS must not add operand/operator business validation");
      const input = JSON.parse(fixture.children.at(-1).input);
      assert.deepEqual(input.workflow, { custom: "workflow remains untouched" });
      assert.equal(Object.hasOwn(input, "config"), selection !== undefined);
      assert.equal(Object.hasOwn(input, "nodeName"), nodeName !== undefined);
      if (selection !== undefined) assert.deepEqual(input.config, selection);
      if (nodeName !== undefined) assert.equal(input.nodeName, nodeName);
    }
  }
  for (const call of fixture.calls) {
    assert.deepEqual([...call.args], ["-m", "engine", "compute-config"]);
    assert.equal(call.options.cwd, paths.ENGINE_CWD);
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.env.PYTHONIOENCODING, "utf-8");
  }
  assert.equal(vm.runInContext("currentChild === active", fixture.context), true);
});

test("Compute transport rejects startup, pipe, JSON, response-shape, exit and timeout failures", async () => {
  const scenarios = ["throw", "spawn-error", "stdin-error", "malformed", "bad-options", "bad-option-entry",
    "bad-operators", "bad-operator-entry", "bad-config", "bad-config-field", "bad-errors", "success-with-errors",
    "nonzero-success", "signal", "timeout"];
  for (const scenario of scenarios) {
    const fixture = isolatedEngine(scenario);
    const result = await fixture.api.configureCompute(workflow());
    assert.equal(result.ok, false, scenario);
    assert.deepEqual([...result.options], [], scenario);
    assert.deepEqual([...result.operators], [], scenario);
    assert.ok(result.errors[0].key, scenario);
    if (scenario === "timeout") {
      assert.equal(result.errors[0].key, "Compute expression configuration timed out.");
      assert.deepEqual(fixture.children[0].kills, ["SIGKILL"]);
    }
    assert.equal(vm.runInContext("currentChild === active", fixture.context), true, scenario);
  }
  const missing = isolatedEngine("spawn-error", { resolved: false });
  assert.equal((await missing.api.configureCompute(workflow())).errors[0].key, "Python 3 was not found.");
  assert.equal(missing.calls.length, 3, "Python probes are asynchronous, including missing installations");
  assert.equal((await isolatedEngine("config-missing").api.configureCompute(workflow(), config)).ok, false);
  assert.equal((await isolatedEngine("config-missing").api.configureCompute(workflow())).ok, true);
  const invalid = isolatedEngine();
  const cycle = {}; cycle.self = cycle;
  assert.equal((await invalid.api.configureCompute(cycle)).ok, false);
  assert.equal((await invalid.api.configureCompute(workflow(), cycle)).ok, false);
  assert.equal(invalid.calls.length, 0);
});

test("Compute Python validation errors preserve their structured keys and variables", async () => {
  const result = await isolatedEngine("validation").api.configureCompute(workflow(), null);
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].key, "Python business rule");
  assert.equal(result.errors[0].vars.field, "left");
});

function bootstrap(t, { configure = engine.configureCompute } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-compute-config-bridge-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const handlers = new Map(), calls = [], saved = [], dialogs = [];
  const app = Object.assign(new EventEmitter(), { setName() {}, getPath: () => folder, whenReady: () => new Promise(() => {}) });
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) });
  const sender = { mainFrame: { url: pathToFileURL(paths.rendererFile("project.html")).href }, isDestroyed: () => false };
  const event = { sender, senderFrame: sender.mainFrame };
  const unused = new Proxy({}, { get: () => () => ({}) });
  const context = vm.createContext({ process, setTimeout, clearTimeout, require(name) {
    if (name === "electron") return { protocol: { registerSchemesAsPrivileged() {} }, app, ipcMain, BrowserWindow: { fromWebContents: () => ({}) },
      dialog: { showMessageBox: async (_win, options) => dialogs.push(options) } };
    if (["path", "fs", "fs/promises", "node:url"].includes(name)) return require(name);
    if (name === "./paths") return paths;
    if (name === "./engine") return { ...engine, configureCompute: async (...args) => { calls.push(args); return configure(...args); } };
    if (name === "./workflow-project-ipc") return require("../src/main/workflow-project-ipc");
    if (name === "./engine-service") return require("./helpers/workflow-save-service.cjs")(saved);
    if (name === "../shared/i18n") return { ...unused, translateMessage: text => text, interpolate: text => text };
    return unused;
  } });
  vm.runInContext(mainSource, context);
  context.fixtureFolder = folder;
  vm.runInContext("projectRoot = fixtureFolder", context);
  const invoked = [];
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = async (channel, ...args) => {
    invoked.push([channel, ...structuredClone(args)]);
    return structuredClone(await handlers.get(channel)(event, ...structuredClone(args)));
  };
  let api;
  vm.runInNewContext(preloadSource, { process: { platform: process.platform }, require: () => ({ ipcRenderer,
    contextBridge: { exposeInMainWorld(_name, exposed) { api = exposed; } } }) });
  return { api, context, handlers, calls, event, invoked, folder, saved, dialogs };
}

test("real main/preload/Python expose numeric choices and canonical Compute config without providers or writes", async t => {
  const fixture = bootstrap(t);
  const graph = workflow();
  assert.equal((await fixture.api.configureCompute(graph)).ok, false, "a consumer context is mandatory");
  const listed = await fixture.api.configureCompute(graph, undefined, "Compute2");
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(listed.options.map(item => item.value), ["{{number_1_out}}", "{{number_2_out}}", "{{compute_1_out}}"]);
  assert.deepEqual(listed.operators, ["+", "-", "*", "/", "^", "%", "{{text_1_out}}"]);
  assert.equal(Object.hasOwn(listed, "config"), false);
  assert.deepEqual(fixture.invoked.at(-1).slice(2), [undefined, "Compute2"]);
  const edited = await fixture.api.configureCompute(graph, undefined, "Compute2");
  assert.equal(edited.ok, true);
  assert.deepEqual(edited.options.map(item => item.value), ["{{number_1_out}}", "{{number_2_out}}", "{{compute_1_out}}"]);
  assert.deepEqual(fixture.invoked.at(-1).slice(2), [undefined, "Compute2"]);
  const selected = await fixture.api.configureCompute(graph, { left: "  {{NUMBER_1_OUT}}  ", operator: " % ", right: "{{COMPUTE_1_OUT}}" }, "Compute2");
  assert.equal(selected.ok, true, JSON.stringify(selected));
  assert.deepEqual(selected.config, { left: "{{number_1_out}}", operator: "%", right: "{{compute_1_out}}" });
  const fromText = await fixture.api.configureCompute(graph, { left: "{{number_1_out}}", operator: " {{TEXT_1_OUT}} ", right: "{{number_2_out}}" }, "Compute2");
  assert.equal(fromText.ok, true, JSON.stringify(fromText));
  assert.equal(fromText.config.operator, "{{text_1_out}}");
  const none = await fixture.api.configureCompute(graph, null);
  assert.equal(none.ok, false);
  assert.equal(fixture.invoked.at(-1).length, 3);
  assert.equal(fixture.invoked.at(-1)[2], null);
  for (const invalid of [
    { ...config, left: "{{compute_2_out}}" }, { ...config, left: "{{number_99_out}}" },
    { ...config, left: "2" }, { ...config, left: "{{text_1_out}}" }, { ...config, operator: "//" },
  ]) {
    const rejected = await fixture.api.configureCompute(graph, invalid, "Compute2");
    assert.equal(rejected.ok, false, JSON.stringify(invalid));
    assert.equal(Object.hasOwn(rejected, "config"), false);
    assert.ok(rejected.errors.length);
  }
  assert.equal((await fixture.api.configureCompute({ agents: [] })).ok, false);
  assert.deepEqual(fs.readdirSync(fixture.folder), []);
});

test("Compute IPC rejects untrusted frames, dead callers and missing projects before Python starts", async t => {
  const fixture = bootstrap(t, { configure: async () => { throw Error("Unexpected configuration call"); } });
  const handler = fixture.handlers.get("engine:configure-compute");
  const urls = ["https://example.com/", pathToFileURL(paths.rendererFile("index.html")).href, pathToFileURL(path.join(fixture.folder, "untrusted.html")).href];
  for (const url of urls) {
    const sender = { ...fixture.event.sender, mainFrame: { url } };
    assert.deepEqual(structuredClone(await handler({ sender, senderFrame: sender.mainFrame }, workflow())), failure);
  }
  assert.equal((await handler({ ...fixture.event, senderFrame: { ...fixture.event.senderFrame } }, workflow())).ok, false);
  const dead = { ...fixture.event.sender, isDestroyed: () => true };
  assert.equal((await handler({ sender: dead, senderFrame: dead.mainFrame }, workflow())).ok, false);
  vm.runInContext("projectRoot = null", fixture.context);
  assert.equal((await fixture.api.configureCompute(workflow())).ok, false);
  assert.equal(fixture.calls.length, 0);
});

test("saving invalid Compute operands delegates to Python before persistence", async t => {
  const fixture = bootstrap(t);
  for (const invalid of [{ ...config, left: "{{Missing_out}}" }, { ...config, left: "{{text_1_out}}" },
    { ...config, right: "{{compute_1_out}}" }, { ...config, operator: "eval" }]) {
    const graph = workflow();
    Object.assign(graph.agents.find(node => node.name === "Compute"), invalid);
    assert.equal((await fixture.api.saveProject(graph)).ok, false, JSON.stringify(invalid));
  }
  assert.equal(fixture.saved.length, 0);
  assert.equal(fixture.dialogs.length, 4);
  assert.deepEqual(fs.readdirSync(fixture.folder), []);
});
