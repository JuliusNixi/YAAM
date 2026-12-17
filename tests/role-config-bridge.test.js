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
const presets = ["Unassigned", "Elucidate", "Document", "Implement or fix", "Review", "Deploy", "Test"];
const config = { role: "Dynamic", roleValue: "{{text_1_out}}", roleColor: "{{color_1_out}}" };
const custom = { role: "Custom", roleValue: "Ricercatore 🐬", roleColor: "#12AbCd" };
function connect(graph) {
  const names = ['__start__', ...graph.agents.map(node => node.name), '__stop__'];
  return { ...graph, startPoint: { x: 0, y: 0 }, stopPoint: { x: 0, y: 900 },
    edges: names.slice(1).map((name, index) => ({ from: { name: names[index], pin: 'bottom' }, to: { name, pin: 'top' } })) };
}
const workflow = () => connect({ agents: [
  { name: "Text", type: "text", textIndex: 1, text: "Ricercatore 🐬", x: 0, y: 100 },
  { name: "Color", type: "color", colorIndex: 1, value: "rgb(1, 2, 3)", x: 0, y: 200 },
  { name: "Number", type: "number", numberIndex: 1, value: "2", x: 0, y: 300 },
  { name: "Boolean", type: "boolean", booleanIndex: 1, value: "true", x: 0, y: 400 },
  { name: "Text2", type: "text", textIndex: 2, text: "Reviewer", x: 0, y: 500 },
  { name: "Color2", type: "color", colorIndex: 2, value: "#abcdef", x: 0, y: 600 },
  { name: "Writer", type: "llm", provider: "openai", ...config, x: 0, y: 700 },
], edges: [], startPoint: null, stopPoint: null });
const failure = { ok: false, options: [], textOptions: [], colorOptions: [], booleanOptions: [], timeoutOptions: [], errors: [{ key: "Could not configure agent role.", vars: {} }] };
const pythonConfig = { role: "Python-owned role", roleValue: "Python-owned name 🐬", roleColor: "Python-owned color" };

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
          ok: true, options: [{ value: "Python-owned role", label: "Python role 🐬" }],
          textOptions: [{ value: "Python text", label: "Python text label" }],
          colorOptions: [{ value: "Python color", label: "Python color label" }],
          booleanOptions: [{ value: "false", label: "false" }, { value: "true", label: "true" }],
          timeoutOptions: [{ value: "0", label: "0" }],
          config: pythonConfig, errors: [],
        };
        if (scenario === "validation") Object.assign(response, {
          ok: false, errors: [{ key: "Python business rule", vars: { field: "roleValue" } }],
        });
        for (const field of ["options", "textOptions", "colorOptions", "booleanOptions", "timeoutOptions"]) {
          if (scenario === `bad-${field}`) response[field] = "bad";
          if (scenario === `missing-${field}`) delete response[field];
          if (scenario === `bad-${field}-entry`) response[field] = [{ value: 1, label: "label" }];
          if (scenario === `bad-${field}-label`) response[field] = [{ value: "value", label: null }];
        }
        if (scenario === "bad-config") response.config = null;
        if (scenario === "bad-config-role") response.config = { ...pythonConfig, role: 2 };
        if (scenario === "bad-config-missing-role") response.config = { roleValue: "name", roleColor: "color" };
        if (scenario === "bad-config-name") response.config = { ...pythonConfig, roleValue: 2 };
        if (scenario === "bad-config-color") response.config = { ...pythonConfig, roleColor: null };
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

test("Role transport preserves omitted and null config/nodeName without duplicating Python business validation", async () => {
  const fixture = isolatedEngine();
  for (const selection of [undefined, null, { role: "future", roleValue: " arbitrary 🐬 ", roleColor: "other" }]) {
    for (const nodeName of [undefined, null, "Writer"]) {
      const result = await fixture.api.configureRole({ custom: "workflow remains untouched" }, selection, nodeName);
      assert.equal(result.ok, true);
      assert.deepEqual(structuredClone(result.config), pythonConfig);
      const input = JSON.parse(fixture.children.at(-1).input);
      assert.deepEqual(input.workflow, { custom: "workflow remains untouched" });
      assert.equal(Object.hasOwn(input, "config"), selection !== undefined);
      assert.equal(Object.hasOwn(input, "nodeName"), nodeName !== undefined);
      if (selection !== undefined) assert.deepEqual(input.config, selection);
      if (nodeName !== undefined) assert.equal(input.nodeName, nodeName);
    }
  }
  for (const call of fixture.calls) {
    assert.deepEqual([...call.args], ["-m", "engine", "role-config"]);
    assert.equal(call.options.cwd, paths.ENGINE_CWD);
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.env.PYTHONIOENCODING, "utf-8");
  }
  assert.equal(vm.runInContext("currentChild === active", fixture.context), true);
});

test("Role transport rejects subprocess, response-shape, exit and timeout failures without touching active workflows", async () => {
  const scenarios = ["throw", "spawn-error", "stdin-error", "malformed",
    ...["options", "textOptions", "colorOptions", "booleanOptions", "timeoutOptions"].flatMap(field => [`bad-${field}`, `missing-${field}`, `bad-${field}-entry`, `bad-${field}-label`]),
    "bad-config", "bad-config-role", "bad-config-missing-role", "bad-config-name", "bad-config-color",
    "bad-errors", "success-with-errors", "nonzero-success", "signal", "timeout"];
  for (const scenario of scenarios) {
    const fixture = isolatedEngine(scenario);
    const result = await fixture.api.configureRole(workflow());
    assert.equal(result.ok, false, scenario);
    for (const field of ["options", "textOptions", "colorOptions", "booleanOptions", "timeoutOptions"]) assert.deepEqual([...result[field]], [], scenario);
    assert.ok(result.errors[0].key, scenario);
    if (scenario === "timeout") {
      assert.equal(result.errors[0].key, "Agent role configuration timed out.");
      assert.deepEqual(fixture.children[0].kills, ["SIGKILL"]);
    }
    assert.equal(vm.runInContext("currentChild === active", fixture.context), true, scenario);
  }
  const missing = isolatedEngine("spawn-error", { resolved: false });
  assert.equal((await missing.api.configureRole(workflow())).errors[0].key, "Python 3 was not found.");
  assert.equal(missing.calls.length, 3, "missing Python installations use asynchronous probes");
  assert.equal((await isolatedEngine("config-missing").api.configureRole(workflow(), config)).ok, false);
  assert.equal((await isolatedEngine("config-missing").api.configureRole(workflow())).ok, true);
  const invalid = isolatedEngine();
  const cycle = {}; cycle.self = cycle;
  assert.equal((await invalid.api.configureRole(cycle)).ok, false);
  assert.equal((await invalid.api.configureRole(workflow(), cycle)).ok, false);
  assert.equal(invalid.calls.length, 0);
});

test("Role Python validation errors preserve structured keys and variables", async () => {
  const result = await isolatedEngine("validation").api.configureRole(workflow(), null);
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].key, "Python business rule");
  assert.equal(result.errors[0].vars.field, "roleValue");
});

function bootstrap(t, { configure = engine.configureRole } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-role-config-bridge-"));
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
    if (name === "./engine") return { ...engine, configureRole: async (...args) => { calls.push(args); return configure(...args); } };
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

test("real main/preload/Python expose only typed role selectors and canonicalize Custom and Dynamic settings", async t => {
  const fixture = bootstrap(t);
  const graph = workflow();
  const listed = await fixture.api.configureRole(graph, undefined, "Writer");
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(listed.options.map(item => item.value), [...presets, "Custom", "Dynamic"]);
  assert.deepEqual(listed.textOptions.map(item => item.value), ["{{text_1_out}}", "{{text_2_out}}"]);
  assert.deepEqual(listed.colorOptions.map(item => item.value), ["{{color_1_out}}", "{{color_2_out}}"]);
  assert.deepEqual(listed.booleanOptions.map(item => item.value), ["false", "true", "{{boolean_1_out}}"]);
  assert.deepEqual(listed.timeoutOptions.map(item => item.value), ["0", "{{number_1_out}}"]);
  assert.equal(Object.hasOwn(listed, "config"), false);
  assert.deepEqual(fixture.invoked[0].slice(2), [undefined, "Writer"]);
  const edited = await fixture.api.configureRole(graph, undefined, "Writer");
  assert.equal(edited.ok, true);
  assert.deepEqual(fixture.invoked.at(-1).slice(2), [undefined, "Writer"]);
  const selected = await fixture.api.configureRole(graph, { role: "Dynamic", roleValue: "  {{TEXT_1_OUT}}  ", roleColor: "{{COLOR_1_OUT}}" }, "Writer");
  assert.equal(selected.ok, true, JSON.stringify(selected));
  assert.deepEqual(selected.config, config);
  const selectedCustom = await fixture.api.configureRole(graph, { ...custom, roleValue: `  ${custom.roleValue}  ` }, "Writer");
  assert.equal(selectedCustom.ok, true, JSON.stringify(selectedCustom));
  assert.deepEqual(selectedCustom.config, custom);
  for (const role of presets) {
    const result = await fixture.api.configureRole(graph, { role });
    assert.equal(result.ok, true);
    assert.deepEqual(result.config, { role, roleValue: "", roleColor: "" });
  }
  const timeoutSelected = await fixture.api.configureRole(graph, {
    role: "Review", timeout: "  {{NUMBER_1_OUT}}  ",
  }, "Writer");
  assert.equal(timeoutSelected.ok, true, JSON.stringify(timeoutSelected));
  assert.equal(timeoutSelected.config.timeout, "{{number_1_out}}");
  assert.equal((await fixture.api.configureRole(graph, { role: "Review", timeout: "{{text_1_out}}" }, "Writer")).ok, false);
  const includeFlags = await fixture.api.configureRole(graph, {
    role: "Review", includeName: "  {{BOOLEAN_1_OUT}}  ", includeRole: false,
  }, "Writer");
  assert.equal(includeFlags.ok, true, JSON.stringify(includeFlags));
  assert.equal(includeFlags.config.includeName, "{{boolean_1_out}}");
  assert.equal(includeFlags.config.includeRole, "false");
  for (const invalid of [
    { role: "Review", includeName: "", includeRole: "false" },
    { role: "Review", includeName: "TRUE", includeRole: "false" },
    { role: "Review", includeName: "{{text_1_out}}", includeRole: "false" },
    { role: "Review", includeName: "{{boolean_2_out}}", includeRole: "false" },
    { role: "Review", includeName: "false", includeRole: "{{boolean_1_out}} suffix" },
  ]) {
    const rejected = await fixture.api.configureRole(graph, invalid, "Writer");
    assert.equal(rejected.ok, false, JSON.stringify(invalid));
  }
  const none = await fixture.api.configureRole(graph, null);
  assert.equal(none.ok, false);
  assert.equal(fixture.invoked.at(-1).length, 3);
  assert.equal(fixture.invoked.at(-1)[2], null);
  for (const invalid of [
    { ...config, roleValue: "" }, { ...config, roleColor: "" },
    { ...config, roleValue: "Free-form role" }, { ...config, roleColor: "#123456" },
    { ...config, roleValue: "{{number_1_out}}" }, { ...config, roleColor: "{{text_1_out}}" },
    { ...config, roleValue: "{{text_99_out}}" }, { ...config, roleColor: "{{color_99_out}}" },
    { ...custom, roleValue: "{{text_1_out}}" }, { ...custom, roleValue: "x".repeat(51) },
    { ...custom, roleValue: "" }, { ...custom, roleColor: "{{color_1_out}}" },
  ]) {
    const rejected = await fixture.api.configureRole(graph, invalid, "Writer");
    assert.equal(rejected.ok, false, JSON.stringify(invalid));
    assert.equal(Object.hasOwn(rejected, "config"), false);
    assert.ok(rejected.errors.length);
  }
  for (const absent of [[], graph.agents.filter(node => node.type !== "text"), graph.agents.filter(node => node.type !== "color")]) {
    const rejected = await fixture.api.configureRole({ ...graph, agents: absent }, config);
    assert.equal(rejected.ok, false, JSON.stringify(absent));
    assert.ok(rejected.errors.length);
  }
  assert.equal((await fixture.api.configureRole({ agents: [] }, custom)).ok, true, "Custom roles need no typed producers");
  assert.equal((await fixture.api.configureRole({ agents: [] })).ok, false, "reference catalog requires its consumer");
  assert.deepEqual(fs.readdirSync(fixture.folder), []);
});

test("Role IPC rejects untrusted frames, dead callers and missing projects before Python starts", async t => {
  const fixture = bootstrap(t, { configure: async () => { throw Error("Unexpected configuration call"); } });
  const handler = fixture.handlers.get("engine:configure-role");
  const urls = ["https://example.com/", pathToFileURL(paths.rendererFile("index.html")).href, pathToFileURL(path.join(fixture.folder, "untrusted.html")).href];
  for (const url of urls) {
    const sender = { ...fixture.event.sender, mainFrame: { url } };
    assert.deepEqual(structuredClone(await handler({ sender, senderFrame: sender.mainFrame }, workflow())), failure);
  }
  assert.equal((await handler({ ...fixture.event, senderFrame: { ...fixture.event.senderFrame } }, workflow())).ok, false);
  const dead = { ...fixture.event.sender, isDestroyed: () => true };
  assert.equal((await handler({ sender: dead, senderFrame: dead.mainFrame }, workflow())).ok, false);
  vm.runInContext("projectRoot = null", fixture.context);
  assert.equal((await fixture.api.configureRole(workflow())).ok, false);
  assert.equal(fixture.calls.length, 0);
});

test("saving invalid Custom or Dynamic settings delegates to Python before persistence", async t => {
  const fixture = bootstrap(t);
  const invalidConfigs = [
    { ...config, roleValue: "{{Missing_out}}" }, { ...config, roleValue: "{{color_1_out}}" },
    { ...config, roleColor: "{{text_1_out}}" }, { ...config, roleColor: "#123456" },
    { ...custom, roleValue: "{{text_1_out}}" }, { ...custom, roleValue: "x".repeat(51) },
    { ...custom, roleValue: null }, { ...custom, roleColor: "not a color" },
  ];
  for (const invalid of invalidConfigs) {
    const graph = workflow();
    Object.assign(graph.agents.find(node => node.name === "Writer"), invalid);
    assert.equal((await fixture.api.saveProject(graph)).ok, false, JSON.stringify(invalid));
  }
  const noProducers = { ...workflow(), agents: [workflow().agents.find(node => node.name === "Writer")] };
  assert.equal((await fixture.api.saveProject(noProducers)).ok, false);
  assert.equal(fixture.saved.length, 0);
  assert.equal(fixture.dialogs.length, invalidConfigs.length + 1);
  assert.deepEqual(fs.readdirSync(fixture.folder), []);
});
