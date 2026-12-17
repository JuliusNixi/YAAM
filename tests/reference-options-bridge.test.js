const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const engine = require('../src/main/engine');
const paths = require('../src/main/paths');
const mainSource = fs.readFileSync(path.join(paths.MAIN_DIR, 'main.js'), 'utf8');
const preloadSource = fs.readFileSync(paths.PRELOAD, 'utf8');
const edge = (from, to) => ({ from: { name: from, pin: 'bottom' }, to: { name: to, pin: 'top' } });
const workflow = () => ({ startPoint: { x: 0, y: 0 }, stopPoint: { x: 0, y: 700 }, agents: [
  { name: 'Text', type: 'text', textIndex: 1, text: 'before', x: 0, y: 100 },
  { name: 'Number', type: 'number', numberIndex: 1, value: '3,14', x: 0, y: 200 },
  { name: 'Write', type: 'write', path: 'result.txt', source: '{{text_1_out}}', x: 0, y: 300 },
  { name: 'Later', type: 'text', textIndex: 2, text: 'later', x: 0, y: 400 },
  { name: 'Detached', type: 'number', numberIndex: 2, value: '99', x: 500, y: 100 },
], edges: [edge('__start__', 'Text'), edge('Text', 'Number'), edge('Number', 'Write'),
  edge('Write', 'Later'), edge('Later', '__stop__')] });

function bootstrap(t, overrides = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-reference-bridge-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const handlers = new Map(), calls = [], saved = [];
  const app = Object.assign(new EventEmitter(), { setName() {}, getPath: () => folder, whenReady: () => new Promise(() => {}) });
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) });
  const sender = { mainFrame: { url: pathToFileURL(paths.rendererFile('project.html')).href }, isDestroyed: () => false };
  const event = { sender, senderFrame: sender.mainFrame };
  const unused = new Proxy({}, { get: () => () => ({}) });
  const configured = { ...engine };
  for (const name of ['outputOptions', 'insertionOptions', 'configurePrint', 'configureCompute']) {
    configured[name] = async (...args) => { calls.push([name, ...structuredClone(args)]); return (overrides[name] || engine[name])(...args); };
  }
  const context = vm.createContext({ process, setTimeout, clearTimeout, require(name) {
    if (name === 'electron') return { protocol: { registerSchemesAsPrivileged() {} }, app, ipcMain, BrowserWindow: { fromWebContents: () => ({}) }, dialog: { showMessageBox: async () => {} } };
    if (['path', 'fs', 'fs/promises', 'node:url'].includes(name)) return require(name);
    if (name === './paths') return paths;
    if (name === './engine') return configured;
    if (name === './workflow-project-ipc') return require('../src/main/workflow-project-ipc');
    if (name === './engine-service') return require('./helpers/workflow-save-service.cjs')(saved);
    if (name === '../shared/i18n') return { ...unused, translateMessage: text => text, interpolate: text => text };
    return unused;
  } });
  vm.runInContext(mainSource, context);
  context.fixtureFolder = folder;
  vm.runInContext('projectRoot = fixtureFolder', context);
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = async (channel, ...args) => structuredClone(await handlers.get(channel)(event, ...structuredClone(args)));
  let api;
  vm.runInNewContext(preloadSource, { process: { platform: process.platform }, require: () => ({ ipcRenderer,
    contextBridge: { exposeInMainWorld(_name, exposed) { api = exposed; } } }) });
  return { api, context, handlers, calls, event, folder, saved };
}

test('all-output bridge lists only earlier producers and never falls back to the global catalog', async t => {
  const f = bootstrap(t), graph = workflow();
  const result = await f.api.outputOptions(graph, 'Write');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.options.map(item => item.value), ['{{text_1_out}}', '{{number_1_out}}']);
  for (const name of [undefined, null, '', 'Unknown', 'Detached']) {
    const invalid = await f.api.outputOptions(graph, name);
    assert.equal(invalid.ok, false, String(name));
    assert.deepEqual(invalid.options, []);
  }
  assert.deepEqual((await f.api.outputOptions(graph, 'Text')).options, []);
  assert.deepEqual(fs.readdirSync(f.folder), [], 'catalog queries cause no project writes');
});

test('insertion bridge offers only connections with an available output of the required type', async t => {
  const f = bootstrap(t), graph = workflow();
  const before = structuredClone(graph);
  const prints = await f.api.insertionOptions(graph, 'print', 'Print1');
  const computes = await f.api.insertionOptions(graph, 'compute', 'Compute1');
  assert.equal(prints.ok, true, JSON.stringify(prints));
  assert.equal(computes.ok, true, JSON.stringify(computes));
  assert.deepEqual(prints.options.map(item => JSON.parse(item.value)), graph.edges.slice(1));
  assert.deepEqual(computes.options.map(item => JSON.parse(item.value)), graph.edges.slice(2));
  assert.deepEqual(graph, before);
  assert.deepEqual(fs.readdirSync(f.folder), []);
});

test('Print and Compute prospective contexts cross preload/main/Python and reject future or disconnected selections', async t => {
  const f = bootstrap(t), graph = workflow();
  const printContext = { name: 'Print1', type: 'print', edge: graph.edges[2] };
  const valid = await f.api.configurePrint(graph, '{{TEXT_1_OUT}}', 'true', undefined, printContext);
  assert.equal(valid.ok, true, JSON.stringify(valid));
  assert.equal(valid.source, '{{text_1_out}}');
  assert.deepEqual(valid.context, printContext);
  assert.deepEqual(f.calls.at(-1).slice(2), ['{{TEXT_1_OUT}}', 'true', undefined, printContext]);
  for (const source of ['{{text_2_out}}', '{{number_2_out}}']) {
    assert.equal((await f.api.configurePrint(graph, source, 'false', undefined, printContext)).ok, false);
  }
  const computeContext = { ...printContext, name: 'Compute1', type: 'compute' };
  const config = { left: '{{NUMBER_1_OUT}}', operator: '%', right: '{{number_1_out}}' };
  const computed = await f.api.configureCompute(graph, config, undefined, computeContext);
  assert.equal(computed.ok, true, JSON.stringify(computed));
  assert.deepEqual(computed.context, computeContext);
  assert.deepEqual(computed.config, { ...config, left: '{{number_1_out}}' });
  assert.equal((await f.api.configureCompute(graph, { ...config, right: '{{number_2_out}}' }, undefined, computeContext)).ok, false);
  for (const context of [null, { ...printContext, type: 'shell' }, { ...printContext, name: 'Text' },
    { ...printContext, edge: edge('Detached', 'Write') }, { ...printContext, edge: graph.edges[0] }]) {
    assert.equal((await f.api.configurePrint(graph, '{{text_1_out}}', 'false', undefined, context)).ok, false, JSON.stringify(context));
  }
});

test('selector IPC rejects untrusted frames and discards responses after the project changes', async t => {
  let release;
  const f = bootstrap(t, { outputOptions: () => new Promise(resolve => { release = resolve; }) });
  for (const channel of ['engine:output-options', 'engine:insertion-options']) {
    const handler = f.handlers.get(channel);
    const foreign = { ...f.event.sender, mainFrame: { url: 'https://example.com/' } };
    assert.equal((await handler({ sender: foreign, senderFrame: foreign.mainFrame }, workflow(), 'Write')).ok, false);
    assert.equal((await handler({ ...f.event, senderFrame: { ...f.event.senderFrame } }, workflow(), 'Write')).ok, false);
    const dead = { ...f.event.sender, isDestroyed: () => true };
    assert.equal((await handler({ sender: dead, senderFrame: dead.mainFrame }, workflow(), 'Write')).ok, false);
  }
  assert.equal(f.calls.length, 0);
  const pending = f.api.outputOptions(workflow(), 'Write');
  assert.equal(typeof release, 'function');
  vm.runInContext('projectRoot = null', f.context);
  release({ ok: true, options: [{ value: 'stale', label: 'stale' }], errors: [] });
  assert.equal((await pending).ok, false);
});

test('draft persistence remains possible while strict Python validation blocks future and disconnected free-text references', async t => {
  const f = bootstrap(t);
  for (const ref of ['{{text_2_out}}', '{{number_2_out}}']) {
    const graph = workflow();
    graph.agents[0].text = `Invalid dependency: ${ref}`;
    const saved = await f.api.saveProject(graph);
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const checked = engine.validateWorkflow(graph);
    assert.equal(checked.ok, false, JSON.stringify(checked));
    assert.ok(checked.errors.some(item => item.vars?.ref === ref), JSON.stringify(checked));
  }
  assert.equal(f.saved.length, 2);
});
