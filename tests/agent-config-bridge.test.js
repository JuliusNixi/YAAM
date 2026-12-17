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
const { parseProjectSettings } = require("../src/shared/project");
const engineSource = fs.readFileSync(path.join(paths.MAIN_DIR, "engine.js"), "utf8");
const mainSource = fs.readFileSync(path.join(paths.MAIN_DIR, "main.js"), "utf8");
const preloadSource = fs.readFileSync(paths.PRELOAD, "utf8");
const config = { name: "NewAgent", provider: "openai", model: "openai-a", effort: "high" };
const providerCatalog = require("../src/shared/provider-catalog");
const providers = [...providerCatalog.ids];
const catalog = provider => ({ ok: true, models: [
  { id: `${provider}-a`, label: `${provider} A`, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { id: `${provider}-b`, label: `${provider} B`, efforts: ["max"], defaultEffort: "max" },
], defaultModel: `${provider}-a`, efforts: ["low", "medium", "high"] });
const workflow = () => ({ agents: [
  { name: "Existing", type: "llm", provider: "", model: "", effort: "", role: "Unassigned", x: 0, y: 0 },
  { name: "Text", type: "text", textIndex: 1, text: "Data", x: 0, y: 100 },
], edges: [], startPoint: null, stopPoint: null });
const failure = { ok: false, options: [], errors: [{ key: "Could not configure agent.", vars: {} }] };
const pythonConfig = { name: "Python-owned name 🐬", provider: "Python-owned provider", model: "Python-owned model", effort: "Python-owned effort" };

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
        const response = { ok: true, options: [], config: pythonConfig, errors: [] };
        if (scenario === "validation") Object.assign(response, { ok: false, errors: [{ key: "Python business rule", vars: { field: "model" } }] });
        if (scenario === "bad-options") response.options = "bad";
        if (scenario === "missing-options") delete response.options;
        if (scenario === "bad-option-entry") response.options = [{ value: 1, label: "label" }];
        if (scenario === "bad-config") response.config = null;
        for (const field of ["name", "provider", "model", "effort"]) {
          if (scenario === `bad-${field}`) response.config = { ...pythonConfig, [field]: null };
          if (scenario === `missing-${field}`) { response.config = { ...pythonConfig }; delete response.config[field]; }
        }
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

test("Agent transport preserves raw inputs and leaves every creation rule to Python", async () => {
  const fixture = isolatedEngine();
  for (const [selected, selectedCatalog, selectedProviders] of [
    [config, catalog("openai"), providers], [undefined, undefined, undefined], [null, null, null],
    [{ name: " arbitrary 🐬 ", provider: "future", model: 7, effort: {} }, { future: true }, { future: true }],
  ]) {
    const result = await fixture.api.configureAgent({ custom: "workflow remains untouched" }, selected, selectedCatalog, selectedProviders);
    assert.equal(result.ok, true);
    assert.deepEqual(structuredClone(result.config), pythonConfig);
    const input = JSON.parse(fixture.children.at(-1).input);
    assert.deepEqual(input.workflow, { custom: "workflow remains untouched" });
    for (const [field, value] of [["config", selected], ["catalog", selectedCatalog], ["providers", selectedProviders]]) {
      assert.equal(Object.hasOwn(input, field), value !== undefined);
      if (value !== undefined) assert.deepEqual(input[field], value);
    }
  }
  for (const call of fixture.calls) {
    assert.deepEqual([...call.args], ["-m", "engine", "agent-config"]);
    assert.equal(call.options.cwd, paths.ENGINE_CWD);
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.env.PYTHONIOENCODING, "utf-8");
  }
  assert.equal(vm.runInContext("currentChild === active", fixture.context), true);
});

test("Agent transport rejects subprocess and shape failures without touching active executions", async () => {
  const scenarios = ["throw", "spawn-error", "stdin-error", "malformed", "bad-options", "missing-options", "bad-option-entry", "bad-config",
    ...["name", "provider", "model", "effort"].flatMap(field => [`bad-${field}`, `missing-${field}`]),
    "bad-errors", "success-with-errors", "config-missing", "nonzero-success", "signal", "timeout"];
  for (const scenario of scenarios) {
    const fixture = isolatedEngine(scenario);
    const result = await fixture.api.configureAgent(workflow(), config, catalog("openai"), providers);
    assert.equal(result.ok, false, scenario);
    assert.deepEqual([...result.options], [], scenario);
    assert.ok(result.errors[0].key, scenario);
    if (scenario === "timeout") {
      assert.equal(result.errors[0].key, "Agent configuration timed out.");
      assert.deepEqual(fixture.children[0].kills, ["SIGKILL"]);
    }
    assert.equal(vm.runInContext("currentChild === active", fixture.context), true, scenario);
  }
  const missing = isolatedEngine("spawn-error", { resolved: false });
  assert.equal((await missing.api.configureAgent(workflow(), config, catalog("openai"), providers)).errors[0].key, "Python 3 was not found.");
  assert.equal(missing.calls.length, 3);
  const invalid = isolatedEngine();
  const cycle = {}; cycle.self = cycle;
  for (const args of [[cycle, config, catalog("openai"), providers], [workflow(), cycle, {}, []], [workflow(), config, cycle, []], [workflow(), config, {}, cycle]]) {
    assert.equal((await invalid.api.configureAgent(...args)).ok, false);
  }
  assert.equal(invalid.calls.length, 0);
  const rejected = await isolatedEngine("validation").api.configureAgent(workflow(), config, catalog("openai"), providers);
  assert.equal(rejected.errors[0].key, "Python business rule");
  assert.equal(rejected.errors[0].vars.field, "model");
});

function bootstrap(t, { configure = engine.configureAgent, listModels = async provider => catalog(provider), connectors = Object.fromEntries(providers.map(provider => [provider, "connected"])) } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-agent-config-bridge-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const handlers = new Map(), calls = [], modelCalls = [], saved = [];
  const app = Object.assign(new EventEmitter(), { setName() {}, getPath: () => folder, whenReady: () => new Promise(() => {}) });
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) });
  const sender = { mainFrame: { url: pathToFileURL(paths.rendererFile("project.html")).href }, isDestroyed: () => false };
  const event = { sender, senderFrame: sender.mainFrame };
  const unused = new Proxy({}, { get: () => () => ({}) });
  const context = vm.createContext({ process, setTimeout, clearTimeout, require(name) {
    if (name === "electron") return { protocol: { registerSchemesAsPrivileged() {} }, app, ipcMain, BrowserWindow: { fromWebContents: () => ({}) }, dialog: { showMessageBox: async () => ({}) } };
    if (["path", "fs", "fs/promises", "node:url"].includes(name)) return require(name);
    if (name === "./paths") return paths;
    if (name === "../shared/provider-catalog") return providerCatalog;
    if (name === "./engine") return { ...engine, configureAgent: async (...args) => { calls.push(structuredClone(args)); return configure(...args); } };
    if (name === "../shared/connectors") return { ...unused, listProviderModels: async provider => { modelCalls.push(provider); return listModels(provider); } };
    if (name === "./workflow-project-ipc") return require("../src/main/workflow-project-ipc");
    if (name === "./engine-service") return require("./helpers/workflow-save-service.cjs")(saved);
    if (name === "../shared/i18n") return { ...unused, translateMessage: text => text, interpolate: text => text };
    return unused;
  } });
  vm.runInContext(mainSource, context);
  context.fixtureFolder = folder;
  context.fixtureSettings = { connectors: structuredClone(connectors) };
  vm.runInContext("projectRoot = fixtureFolder; generalSettings = fixtureSettings", context);
  const invoked = [];
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = async (channel, ...args) => {
    invoked.push([channel, ...structuredClone(args)]);
    return structuredClone(await handlers.get(channel)(event, ...structuredClone(args)));
  };
  let api;
  vm.runInNewContext(preloadSource, { process: { platform: process.platform }, require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld(_name, exposed) { api = exposed; } } }) });
  return { api, context, handlers, calls, modelCalls, event, invoked, folder, saved };
}

test("real main/preload/Python require a unique name and connected provider/model/effort from trusted catalogs", async t => {
  const fixture = bootstrap(t);
  const graph = workflow();
  for (const provider of providers) {
    const selected = { ...config, provider, model: `${provider}-a`, name: `Agent${provider}` };
    const result = await fixture.api.configureAgent(graph, selected);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.config, selected);
    const call = fixture.calls.at(-1);
    assert.deepEqual(call[2], catalog(provider));
    assert.deepEqual([...call[3]].sort(), providers.slice().sort());
  }
  const canonical = await fixture.api.configureAgent(graph, { ...config, name: "  NewAgent  " });
  assert.equal(canonical.ok, true, JSON.stringify(canonical));
  assert.deepEqual(canonical.config, config);
  assert.equal(fixture.invoked.at(-1)[0], "engine:configure-agent");
  assert.equal(fixture.invoked.at(-1).length, 3, "preload exposes only workflow and config");
  for (const invalid of [
    undefined, null, {}, ...["name", "provider", "model", "effort"].map(field => ({ ...config, [field]: "" })),
    { ...config, name: "Existing" }, { ...config, name: "Text" }, { ...config, name: "Has spaces" },
    { ...config, name: "x".repeat(51) }, { ...config, name: "{{text_1_out}}" }, { ...config, name: null },
    { ...config, provider: "unknown" }, { ...config, provider: null }, { ...config, model: "claude-a" },
    { ...config, model: "openai-b" }, { ...config, effort: "max" }, { ...config, effort: null },
  ]) {
    const rejected = await fixture.api.configureAgent(graph, invalid);
    assert.equal(rejected.ok, false, JSON.stringify(invalid));
    assert.equal(Object.hasOwn(rejected, "config"), false);
    assert.ok(rejected.errors.length);
  }
  assert.deepEqual(fs.readdirSync(fixture.folder), []);
});

test("Agent IPC ignores renderer-supplied catalogs and validates each creation against fresh model and effort availability", async t => {
  let latestCatalog = catalog("openai");
  const fixture = bootstrap(t, {
    connectors: { openai: "connected", claude: "not connected", grok: "not connected" },
    listModels: async () => structuredClone(latestCatalog),
  });
  const graph = workflow();
  const listed = await fixture.api.listProviderModels("openai");
  assert.equal(listed.ok, true);
  assert.deepEqual(fixture.modelCalls, ["openai"]);
  listed.models[0].id = "forged-model";
  const forged = { ok: true, models: [{ id: "forged-model", efforts: ["unlimited"] }] };
  const handler = fixture.handlers.get("engine:configure-agent");
  const rejected = await handler(fixture.event, graph, { ...config, model: "forged-model", effort: "unlimited", catalog: forged, providers }, forged, providers);
  assert.equal(rejected.ok, false);
  assert.deepEqual(fixture.calls.at(-1)[2], catalog("openai"));
  assert.deepEqual(fixture.calls.at(-1)[3], ["openai"]);
  assert.deepEqual(fixture.modelCalls, ["openai", "openai"], "creation fetches its own catalog after the form's model listing");
  assert.equal((await fixture.api.configureAgent(graph, { ...config, provider: "claude", model: "claude-a", catalog: catalog("claude"), providers })).ok, false);
  assert.equal(fixture.modelCalls.length, 2, "disconnected providers are not queried");
  const valid = await fixture.api.configureAgent(graph, config);
  assert.equal(valid.ok, true);
  assert.equal(fixture.modelCalls.length, 3);

  latestCatalog = { ...catalog("openai"), models: [catalog("openai").models[1]] };
  assert.equal((await fixture.api.configureAgent(graph, config)).ok, false, "a model removed since the form loaded cannot be created");
  assert.deepEqual(fixture.calls.at(-1)[2], latestCatalog);
  assert.equal(fixture.modelCalls.length, 4);

  latestCatalog = { ...catalog("openai"), models: [{ ...catalog("openai").models[0], efforts: ["medium"] }] };
  assert.equal((await fixture.api.configureAgent(graph, config)).ok, false, "an effort removed since the form loaded cannot be created");
  assert.deepEqual(fixture.calls.at(-1)[2], latestCatalog);
  assert.equal(fixture.modelCalls.length, 5);
  assert.equal((await fixture.api.configureAgent(graph, { ...config, effort: "medium" })).ok, true);
  assert.equal(fixture.modelCalls.length, 6, "even immediately repeated creation attempts use a fresh connector result");
  assert.ok(fixture.modelCalls.every(provider => provider === "openai"));
});

test("Agent IPC rejects untrusted frames, dead callers and missing projects before querying connectors or Python", async t => {
  const fixture = bootstrap(t, { configure: async () => { throw Error("Unexpected Python call"); }, listModels: async () => { throw Error("Unexpected catalog call"); } });
  const handler = fixture.handlers.get("engine:configure-agent");
  const urls = ["https://example.com/", pathToFileURL(paths.rendererFile("index.html")).href, pathToFileURL(path.join(fixture.folder, "untrusted.html")).href];
  for (const url of urls) {
    const sender = { ...fixture.event.sender, mainFrame: { url } };
    assert.deepEqual(structuredClone(await handler({ sender, senderFrame: sender.mainFrame }, workflow(), config)), failure);
  }
  assert.equal((await handler({ ...fixture.event, senderFrame: { ...fixture.event.senderFrame } }, workflow(), config)).ok, false);
  const dead = { ...fixture.event.sender, isDestroyed: () => true };
  assert.equal((await handler({ sender: dead, senderFrame: dead.mainFrame }, workflow(), config)).ok, false);
  vm.runInContext("projectRoot = null", fixture.context);
  assert.equal((await fixture.api.configureAgent(workflow(), config)).ok, false);
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.modelCalls.length, 0);
});

test("Agent creation rejects project changes and provider disconnection while its catalog is loading", async t => {
  for (const change of ["project", "disconnect", "destroyed"]) {
    let release, requested;
    const started = new Promise(resolve => { requested = resolve; });
    const fixture = bootstrap(t, { listModels: async () => { requested(); return new Promise(resolve => { release = resolve; }); } });
    const pending = fixture.api.configureAgent(workflow(), config);
    await started;
    if (change === "project") vm.runInContext("projectRoot += '-different-project'", fixture.context);
    else if (change === "disconnect") vm.runInContext("generalSettings.connectors.openai = 'not connected'", fixture.context);
    else fixture.event.sender.isDestroyed = () => true;
    release(catalog("openai"));
    const rejected = await pending;
    assert.equal(rejected.ok, false, change);
    assert.equal(Object.hasOwn(rejected, "config"), false, change);
    if (change === "disconnect") {
      assert.equal(fixture.calls.length, 1);
      assert.equal(fixture.calls[0][3].includes("openai"), false, "Python receives the current connection state");
    } else assert.equal(fixture.calls.length, 0, "stale ownership cannot reach Python");
  }
});

test("Agent creation discards stale Python success and revalidates changed connections with a bounded retry", async t => {
  for (const change of ["project", "disconnect"]) {
    let release, requested, count = 0;
    const started = new Promise(resolve => { requested = resolve; });
    const fixture = bootstrap(t, { configure: async (...args) => {
      if (++count === 1) { requested(); return new Promise(resolve => { release = resolve; }); }
      return engine.configureAgent(...args);
    } });
    const pending = fixture.api.configureAgent(workflow(), config);
    await started;
    if (change === "project") vm.runInContext("projectRoot += '-changed-during-validation'", fixture.context);
    else vm.runInContext("generalSettings.connectors.openai = 'not connected'", fixture.context);
    release({ ok: true, options: [], config, errors: [] });
    const rejected = await pending;
    assert.equal(rejected.ok, false, change);
    assert.equal(Object.hasOwn(rejected, "config"), false, change);
    assert.equal(count, change === "disconnect" ? 2 : 1);
    if (change === "disconnect") assert.equal(fixture.calls[1][3].includes("openai"), false);
  }
  let unstable;
  unstable = bootstrap(t, { configure: async () => {
    vm.runInContext("generalSettings.connectors.claude = generalSettings.connectors.claude === 'connected' ? 'not connected' : 'connected'", unstable.context);
    return { ok: true, options: [], config, errors: [] };
  } });
  assert.equal((await unstable.api.configureAgent(workflow(), config)).ok, false);
  assert.equal(unstable.calls.length, 3, "continuously changing connections cannot cause an endless validation loop");
});

test("Agent creation reports unavailable catalogs and never accepts an effort absent from the selected model", async t => {
  for (const result of [{ ok: false, errorKey: "Could not load models." }, { ok: true, models: [] },
    { ok: true, models: [{ id: "openai-a", efforts: [] }], efforts: ["high"] },
    { ok: true, models: [{ id: "openai-a", efforts: ["medium"] }, { id: "other-model", efforts: ["high"] }] }]) {
    const fixture = bootstrap(t, { listModels: async () => result });
    const rejected = await fixture.api.configureAgent(workflow(), config);
    assert.equal(rejected.ok, false, JSON.stringify(result));
    assert.ok(rejected.errors.length);
    assert.equal(Object.hasOwn(rejected, "config"), false);
  }
  const failed = bootstrap(t, { listModels: async () => { throw Error("fixture catalog unavailable"); } });
  assert.equal((await failed.api.configureAgent(workflow(), config)).ok, false);
});

test("creation requirements leave old projects with an unconfigured agent readable and saveable", async t => {
  const fixture = bootstrap(t);
  const graph = workflow();
  const parsed = parseProjectSettings(JSON.stringify({ workflow: graph }));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data.workflow, graph);
  assert.equal(engine.validateWorkflow(parsed.data.workflow).ok, true);
  assert.equal((await fixture.api.saveProject(parsed.data.workflow)).ok, true);
  assert.equal(fixture.saved.length, 1);
  assert.deepEqual(structuredClone(fixture.saved[0]), graph);
  assert.equal((await fixture.api.configureAgent(graph, { name: "Legacy", provider: "", model: "", effort: "" })).ok, false);
});
