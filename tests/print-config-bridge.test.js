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
function connect(graph) {
  const names = ['__start__', ...graph.agents.map(node => node.name), '__stop__'];
  return { ...graph, startPoint: { x: 0, y: 0 }, stopPoint: { x: 0, y: 900 },
    edges: names.slice(1).map((name, index) => ({ from: { name: names[index], pin: 'bottom' }, to: { name, pin: 'top' } })) };
}
const workflow = () => connect({ agents: [
  { name: "Writer", type: "llm", provider: "openai", x: 0, y: 0 },
  { name: "Text", type: "text", textIndex: 1, text: "Caffè 🐬", x: 0, y: 100 },
  { name: "Print", type: "print", source: "{{text_1_out}}", x: 0, y: 200 },
], edges: [], startPoint: null, stopPoint: null });
const failure = { ok: false, options: [], errors: [{ key: "Could not configure Print.", vars: {} }] };

function isolatedEngine(scenario = "success", { resolved = true, response: suppliedResponse } = {}) {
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
        const response = suppliedResponse ?? (scenario === "success" ? { ok: true, options: [{ value: "python-owned-value", label: "Python label 🐬" }], source: "python-owned-value", errors: [] }
          : scenario === "validation" ? { ok: false, options: [], errors: [{ key: "Python business rule", vars: { field: "source" } }] }
          : scenario === "bad-shape" ? { ok: true, options: "bad", errors: [] }
          : { ok: true, options: [], errors: [] });
        child.stdout.end(scenario === "malformed" ? "invalid JSON" : JSON.stringify(response));
        child.stderr.end();
        child.exitCode = scenario === "nonzero-success" ? 2 : scenario === "validation" ? 1 : 0;
        child.emit("close", child.exitCode, null);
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

test("async Print transport keeps absent source distinct from null, preserves Python-owned values, and never interrupts execution", async () => {
  const fixture = isolatedEngine();
  for (const source of [undefined, null, "  arbitrary source 🐬  "]) {
    const result = await fixture.api.configurePrint({ custom: "workflow remains untouched" }, source);
    assert.equal(result.ok, true);
    assert.equal(result.source, "python-owned-value", "JS must not add source business validation");
    const input = JSON.parse(fixture.children.at(-1).input);
    assert.deepEqual(input.workflow, { custom: "workflow remains untouched" });
    assert.equal(Object.hasOwn(input, "source"), source !== undefined);
    if (source !== undefined) assert.equal(input.source, source);
  }
  for (const call of fixture.calls) {
    assert.deepEqual([...call.args], ["-m", "engine", "print-config"]);
    assert.equal(call.options.cwd, paths.ENGINE_CWD);
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.env.PYTHONIOENCODING, "utf-8");
  }
  assert.equal(vm.runInContext("currentChild === active", fixture.context), true);
});

test("Print transport passes independent source and async selections unchanged to Python", async () => {
  const response = { ok: true, options: [], source: "python-owned-source", errors: [],
    asyncOptions: [{ value: "python-owned-async", label: "Python async label 🐬" }], asyncPrint: "python-owned-async" };
  const fixture = isolatedEngine("success", { response });
  for (const source of [undefined, null, "  source 🐬  "]) {
    for (const asyncPrint of [undefined, null, "  async 🐬  ", true]) {
      const graph = { custom: "workflow remains untouched" };
      const result = await fixture.api.configurePrint(graph, source, asyncPrint);
      assert.deepEqual(structuredClone(result), response, "JS must not add async selection business rules");
      const input = JSON.parse(fixture.children.at(-1).input);
      assert.deepEqual(input.workflow, graph);
      for (const [key, value] of Object.entries({ source, asyncPrint })) {
        assert.equal(Object.hasOwn(input, key), value !== undefined, key);
        if (value !== undefined) assert.equal(input[key], value, key);
      }
    }
  }
  assert.equal(vm.runInContext("currentChild === active", fixture.context), true);
  assert.ok(fixture.children.every(child => child.kills.length === 0));
});

test("Print transport requires canonical async selections on validation and checks response field shapes", async () => {
  const complete = { ok: true, options: [], source: "source", errors: [], asyncOptions: [], asyncPrint: "false" };
  for (const key of ["asyncOptions", "asyncPrint"]) {
    const response = { ...complete };
    delete response[key];
    const result = await isolatedEngine("success", { response }).api.configurePrint(workflow(), "source", "true");
    assert.equal(result.ok, false, `async validation requires ${key}`);
  }
  const badShapes = [
    { asyncOptions: null }, { asyncOptions: {} }, { asyncOptions: "false" },
    { asyncOptions: [null] }, { asyncOptions: [{ value: false, label: "False" }] },
    { asyncOptions: [{ value: "false", label: 0 }] }, { asyncOptions: [{ value: "false" }] },
    { asyncPrint: null }, { asyncPrint: true }, { asyncPrint: {} },
  ];
  for (const malformed of badShapes) {
    for (const asyncPrint of [undefined, "true"]) {
      const fixture = isolatedEngine("success", { response: { ...complete, ...malformed } });
      const result = await fixture.api.configurePrint(workflow(), "source", asyncPrint);
      assert.equal(result.ok, false, JSON.stringify({ malformed, asyncPrint }));
      assert.ok(result.errors.length > 0);
      assert.equal(vm.runInContext("currentChild === active", fixture.context), true);
    }
  }
});

test("Print transport fails closed for startup, broken pipes, malformed output, exit failures and timeout", async () => {
  const scenarios = ["throw", "spawn-error", "stdin-error", "malformed", "bad-shape", "nonzero-success", "timeout"];
  for (const scenario of scenarios) {
    const fixture = isolatedEngine(scenario);
    const result = await fixture.api.configurePrint(workflow());
    assert.equal(result.ok, false, scenario);
    assert.deepEqual([...result.options], [], scenario);
    assert.ok(result.errors[0].key, scenario);
    if (scenario === "timeout") {
      assert.equal(result.errors[0].key, "Print configuration timed out.");
      assert.deepEqual(fixture.children[0].kills, ["SIGKILL"]);
    }
  }
  const missing = isolatedEngine("spawn-error", { resolved: false });
  assert.equal((await missing.api.configurePrint(workflow())).errors[0].key, "Python 3 was not found.");
  assert.equal(missing.calls.length, 3, "Python probes are asynchronous, including missing installations");
  const incomplete = await isolatedEngine("source-missing").api.configurePrint(workflow(), "{{text_1_out}}");
  assert.equal(incomplete.ok, false, "a selection response without its canonical source cannot commit undefined");
  const invalid = isolatedEngine();
  const cycle = {}; cycle.self = cycle;
  assert.equal((await invalid.api.configurePrint(cycle)).ok, false);
  assert.equal(invalid.calls.length, 0);
});

test("Python validation failures remain structured and keep their original variables", async () => {
  const result = await isolatedEngine("validation").api.configurePrint(workflow(), null);
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].key, "Python business rule");
  assert.equal(result.errors[0].vars.field, "source");
});

function bootstrap(t, { configure = engine.configurePrint } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-print-config-bridge-"));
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
    if (name === "./engine") return { ...engine, configurePrint: async (...args) => { calls.push(args); return configure(...args); } };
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

test("real main/preload/Python list and validate Print sources without running providers or writing project files", async t => {
  const fixture = bootstrap(t);
  const graph = workflow();
  const created = await fixture.api.configurePrint(graph);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.deepEqual(created.options.map(item => item.value), ["{{Writer_out}}", "{{text_1_out}}"]);
  const listed = await fixture.api.configurePrint(graph, undefined, undefined, "Print");
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(listed.options.map(item => item.value), ["{{Writer_out}}", "{{text_1_out}}"]);
  assert.deepEqual(listed.asyncOptions.map(item => item.value), ["false", "true"]);
  assert.equal(listed.asyncPrint, "false");
  assert.equal(Object.hasOwn(listed, "source"), false);
  assert.deepEqual(fixture.invoked.at(-1).slice(2), [undefined, undefined, "Print"]);
  const selected = await fixture.api.configurePrint(graph, "  {{TEXT_1_OUT}}  ", undefined, "Print");
  assert.equal(selected.ok, true);
  assert.equal(selected.source, "{{text_1_out}}");
  assert.equal(selected.asyncPrint, "false");
  const none = await fixture.api.configurePrint(graph, null, undefined, "Print");
  assert.equal(none.ok, false);
  assert.equal(none.errors[0].key, "No output selected.");
  assert.equal(fixture.invoked.at(-1).length, 5);
  assert.equal(fixture.invoked.at(-1)[2], null);
  const missing = await fixture.api.configurePrint(graph, "{{Missing_out}}", undefined, "Print");
  assert.equal(missing.ok, false);
  assert.equal(missing.errors[0].key, "No output is available for this reference.");
  assert.equal((await fixture.api.configurePrint({ agents: [] })).ok, false);
  assert.deepEqual(fs.readdirSync(fixture.folder), []);
});

test("preload and main preserve omitted, null and explicit async Print selections", async t => {
  const fixture = bootstrap(t, { configure: async () => ({ ok: true, options: [], errors: [], asyncOptions: [], asyncPrint: "false" }) });
  for (const source of [undefined, null, "{{text_1_out}}"]) {
    for (const asyncPrint of [undefined, null, "  {{BOOLEAN_1_OUT}}  "]) {
      const graph = workflow();
      const result = await fixture.api.configurePrint(graph, source, asyncPrint);
      assert.equal(result.ok, true);
      const invoked = fixture.invoked.at(-1);
      assert.equal(invoked.length, asyncPrint !== undefined ? 4 : source !== undefined ? 3 : 2);
      assert.deepEqual(invoked[1], graph);
      assert.equal(invoked[2], source);
      assert.equal(invoked[3], asyncPrint);
      const forwarded = fixture.calls.at(-1);
      assert.deepEqual(forwarded[0], graph);
      assert.equal(forwarded[1], source);
      assert.equal(forwarded[2], asyncPrint);
    }
  }
  assert.deepEqual(fs.readdirSync(fixture.folder), []);
});

test("real main/preload/Python offer only Boolean async references and canonicalize selections", async t => {
  const fixture = bootstrap(t);
  let graph = workflow();
  graph.agents.splice(2, 0, { name: "Flag", type: "boolean", booleanIndex: 1, value: "true", x: 100, y: 100 });
  graph = connect(graph);
  const listed = await fixture.api.configurePrint(graph, undefined, undefined, "Print");
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(listed.asyncOptions.map(item => item.value), ["false", "true", "{{boolean_1_out}}"]);
  assert.ok(listed.asyncOptions.every(item => typeof item.label === "string" && item.label));
  assert.equal(listed.asyncPrint, "false");
  for (const [input, expected] of [["false", "false"], ["true", "true"], ["  {{BOOLEAN_1_OUT}}  ", "{{boolean_1_out}}"]]) {
    const selected = await fixture.api.configurePrint(graph, "{{text_1_out}}", input, "Print");
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.source, "{{text_1_out}}");
    assert.equal(selected.asyncPrint, expected);
  }
  const asyncOnly = await fixture.api.configurePrint(graph, undefined, "true", "Print");
  assert.equal(asyncOnly.ok, true, JSON.stringify(asyncOnly));
  assert.equal(Object.hasOwn(asyncOnly, "source"), false);
  assert.equal(asyncOnly.asyncPrint, "true");
  for (const asyncPrint of [null, true, false, 1, [], {}, "", "  ", "TRUE", "{{text_1_out}}", "{{boolean_2_out}}", "{{boolean_1_out}} suffix"]) {
    const result = await fixture.api.configurePrint(graph, "{{text_1_out}}", asyncPrint, "Print");
    assert.equal(result.ok, false, JSON.stringify(asyncPrint));
    assert.ok(result.errors.length > 0);
  }
  assert.deepEqual(fs.readdirSync(fixture.folder), []);
});

test("Print IPC rejects untrusted/dead callers and missing projects before starting Python", async t => {
  const fixture = bootstrap(t, { configure: async () => { throw Error("Unexpected configuration call"); } });
  const handler = fixture.handlers.get("engine:configure-print");
  const urls = ["https://example.com/", pathToFileURL(paths.rendererFile("index.html")).href, pathToFileURL(path.join(fixture.folder, "untrusted.html")).href];
  for (const url of urls) {
    const sender = { ...fixture.event.sender, mainFrame: { url } };
    assert.deepEqual(structuredClone(await handler({ sender, senderFrame: sender.mainFrame }, workflow(), "{{text_1_out}}", "true")), failure);
  }
  assert.equal((await handler({ ...fixture.event, senderFrame: { ...fixture.event.senderFrame } }, workflow(), "{{text_1_out}}", "true")).ok, false);
  const dead = { ...fixture.event.sender, isDestroyed: () => true };
  assert.equal((await handler({ sender: dead, senderFrame: dead.mainFrame }, workflow(), "{{text_1_out}}", "true")).ok, false);
  vm.runInContext("projectRoot = null", fixture.context);
  assert.equal((await fixture.api.configurePrint(workflow(), "{{text_1_out}}", "true")).ok, false);
  assert.equal(fixture.calls.length, 0);
});

test("project save validates raw async Print selections in Python before persistence", async t => {
  const fixture = bootstrap(t);
  const invalidSelections = ["", "  ", null, true, false, 1, [], {}, "TRUE", "{{text_1_out}}", "{{boolean_2_out}}", "{{boolean_1_out}} suffix"];
  for (const asyncPrint of invalidSelections) {
    const graph = workflow();
    graph.agents.splice(2, 0, { name: "Flag", type: "boolean", booleanIndex: 1, value: "true", x: 100, y: 100 });
    graph.agents.at(-1).asyncPrint = asyncPrint;
    const result = await fixture.api.saveProject(graph);
    assert.equal(result.ok, false, JSON.stringify(asyncPrint));
  }
  assert.equal(fixture.saved.length, 0);
  assert.equal(fixture.dialogs.length, invalidSelections.length);
  assert.deepEqual(fs.readdirSync(fixture.folder), []);
});

test("project save delegates invalid Print references to Python before any persistence", async t => {
  const fixture = bootstrap(t);
  for (const producers of [true, false]) {
    for (const source of [undefined, "", "{{Missing_out}}"] ) {
      const graph = workflow();
      const print = graph.agents.at(-1);
      if (source === undefined) delete print.source;
      else print.source = source;
      if (!producers) graph.agents = [print];
      const result = await fixture.api.saveProject(graph);
      assert.equal(result.ok, false, `${producers ? "with" : "without"} producers / ${source}`);
    }
  }
  assert.equal(fixture.saved.length, 0);
  assert.equal(fixture.dialogs.length, 6);
  assert.deepEqual(fs.readdirSync(fixture.folder), []);
});
