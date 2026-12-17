/* Real workflow UI with memory-only project/engine APIs. No provider process,
 * user project, native print window or OS clipboard is used.
 * Run: node_modules/.bin/electron tests/workflow-print.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const screenshotRoot = process.env.YAAM_TEST_SCREENSHOTS || (process.platform === 'darwin' ? '/tmp' : os.tmpdir());
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const renderer = path.resolve(__dirname, '../src/renderer');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-print-ui-'));
app.setPath('userData', path.join(scratch, 'data')); app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const base = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const start = base.indexOf('function mocks() {'), end = base.indexOf('\nfunction page(script)', start);
assert.ok(start >= 0 && end > start);
const workflow = fs.readFileSync(path.join(renderer, 'js/workflow.js'), 'utf8');
const hook = workflow.lastIndexOf('\n}');
assert.ok(hook > workflow.indexOf('function collectWorkflow'));
const instrumented = workflow.slice(0, hook) + `\n  fixture.workflow={collect:collectWorkflow,find:findNodeByName,select:selectAgent,open:openSettingsFor,save:saveProjectShortcut,copy:copyAgents,paste:pasteClipboard,remove:removeAgentNodes,position:setNodePosition,clear:clearSelection,path:workflowRunPath,runDialog:openRunDialog,test:testExecuteAgent,setGraph:items=>{edges=items.map(edge=>({fromName:edge.from.name,fromPin:edge.from.pin,toName:edge.to.name,toPin:edge.to.pin}));renderEdges();}};\n` + workflow.slice(hook);
let win, total = 0; const failures = [];
const page = script => win.webContents.executeJavaScript(script, true);
const { configurePrint, outputOptions, insertionOptions } = require('../src/main/engine');
async function test(name, run) { total++; try { await run(); process.stdout.write(`PASS ${name}\n`); } catch (error) { failures.push({ name, message: error.message }); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); } }
function setup(defaults, storedWorkflow) {
  document.addEventListener("DOMContentLoaded", () => document.getElementById("nav-workflow").click());
  YAAM.copyWorkflow = data => fixtureEdits.copy(data);
  YAAM.pasteWorkflow = data => fixtureEdits.paste(data);
  fixture.errorDetails=[];
  window.addEventListener('unhandledrejection',event=>fixture.errorDetails.push(event.reason?.stack||String(event.reason)));
  fixture.language = 'it'; fixture.projectSaves = []; fixture.nodeRuns = []; fixture.workflowRuns = []; fixture.warnings = []; fixture.engineRequests = [];
  fixture.seed = {
    agents: [
      { type: 'llm', name: 'Alpha', x: 80, y: 100, provider: 'openai', model: 'gpt-5.4', effort: 'high', preamble: 'Fixture' },
      { type: 'text', name: 'Text', x: 80, y: 250, text: 'Messaggio da mostrare', textIndex: 1 },
      { type: 'shell', name: 'Shell', x: 80, y: 380, command: 'echo fixture', shellIndex: 1 },
      { type: 'open', name: 'Open', x: 280, y: 100, path: '/offline/file.txt', openIndex: 1 },
      { type: 'evaluate', name: 'Evaluate', x: 280, y: 250, left: '1', operator: '==', right: '1', evaluateIndex: 1 },
      { type: 'number', name: 'Number', x: 280, y: 380, value: '42', numberIndex: 1 },
      { type: 'write', name: 'Write', x: 480, y: 100, path: '/offline/result.txt', source: '{{text_1_out}}' },
      { type: 'print', name: 'PrintSeed', x: 480, y: 250, source: '{{text_1_out}}' },
      { type: 'boolean', name: 'Boolean', x: 280, y: 510, value: 'true', booleanIndex: 1 },
      { type: 'color', name: 'Color', x: 280, y: 640, value: '#123456', colorIndex: 1 },
      { type: 'compute', name: 'Compute', x: 480, y: 380, left: '{{number_1_out}}', operator: '+', right: '{{number_1_out}}', computeIndex: 1 },
    ],
    startPoint: { x: 24, y: 250 }, stopPoint: { x: 700, y: 250 },
    edges: [
      { from: { name: '__start__', pin: 'right' }, to: { name: 'Text', pin: 'left' } },
      { from: { name: 'Text', pin: 'right' }, to: { name: 'PrintSeed', pin: 'left' } },
      { from: { name: 'PrintSeed', pin: 'right' }, to: { name: '__stop__', pin: 'left' } },
    ], view: { x: 0, y: 0, zoom: 1 },
  };
  fixture.seed.edges = ['__start__', 'Alpha', 'Shell', 'Open', 'Evaluate', 'Number', 'Boolean', 'Color', 'Compute', 'Text', 'PrintSeed', 'Write', '__stop__'].slice(1).map((name,index)=>({from:{name:['__start__', 'Alpha', 'Shell', 'Open', 'Evaluate', 'Number', 'Boolean', 'Color', 'Compute', 'Text', 'PrintSeed', 'Write', '__stop__'][index],pin:'bottom'},to:{name,pin:'top'}}));
  fixture.seed = storedWorkflow || fixture.seed;
  YAAM.outputOptions=(...args)=>fixtureReferences.outputs(...args);YAAM.insertionOptions=(...args)=>fixtureReferences.insertions(...args);
  fixture.atEnd=async kind=>{const select=document.getElementById(kind+'-create-connection');await fixture.until(()=>select.options.length&&!select.disabled);select.value=select.options[select.options.length-1].value;select.dispatchEvent(new Event('change',{bubbles:true}));await fixture.until(()=>!document.getElementById(kind+'-create-'+(kind==='print'?'source':'left')).disabled);};
  YAAM.getI18nSync = () => ({ language: fixture.language, translations: { ...(fixture.language === 'it' ? { Cancel: 'Annulla', Create: 'Crea', Settings: 'Impostazioni', 'Loading...': 'Caricamento...' } : {}), ...(defaults[fixture.language] || {}) }, languages: [] });
  YAAM.getProject = async () => ({ ok: true, root: '/offline/print-project', workflow: JSON.parse(JSON.stringify(fixture.seed)) });
  YAAM.saveProject = async value => { fixture.projectSaves.push(JSON.parse(JSON.stringify(value))); return { ok: true }; };
  YAAM.listRuns = async () => ({ ok: true, runs: [] });
  YAAM.listKnowledgeBase = async () => ({ ok: true, resources: [] });
  YAAM.listShells = async () => ({ ok: true, default: 'fixture', shells: [{ id: 'fixture', name: 'Offline shell' }] });
  YAAM.getUsage = async () => ({ ok: true, providers: [] });
  YAAM.showWarning = async (...args) => fixture.warnings.push(args);
  fixture.configCalls = []; fixture.configHolds = []; fixture.holdConfig = false;
  YAAM.configurePrint = async (...args) => {
    const held = fixture.holdConfig; fixture.holdConfig = false;
    fixture.configCalls.push(JSON.parse(JSON.stringify(args)));
    const result = await window.printAuthority.configure(...args);
    if (held) return new Promise(resolve => fixture.configHolds.push(() => resolve(result)));
    return result;
  };
  YAAM.setProjectDirty = () => {};
  YAAM.runNode = async (name, timeout) => { fixture.nodeRuns.push({ name, timeout }); return new Promise(resolve => fixture.engineRequests.push(resolve)); };
  YAAM.runWorkflow = async (id, color) => { fixture.workflowRuns.push({ id, color }); return { ok: true }; };
  YAAM.onEngineChunk = () => () => {};
  fixture.print = name => fixture.workflow.find(name || 'PrintSeed');
  fixture.create = async (source, asyncPrint) => {
    document.getElementById('add-print').click();
    await fixture.until(()=>!document.getElementById('print-create-source').disabled && !document.getElementById('print-create-async').disabled);
    if (source) {
      const select = document.getElementById('print-create-source');
      select.value = source;
      if (select.value !== source) throw new Error('Missing create source ' + source);
    }
    if (asyncPrint) {
      const select = document.getElementById('print-create-async');
      select.value = asyncPrint;
      if (select.value !== asyncPrint) throw new Error('Missing create async ' + asyncPrint);
    }
    document.getElementById('print-create-confirm').click();
    await fixture.until(()=>!document.getElementById('print-create-dialog').open);
    const created = [...document.querySelectorAll('.workflow-node[data-type="print"]')].at(-1);
    if (!created) throw new Error('Print was not created');
    const current = fixture.workflow.collect().edges;
    const stop = current.find(edge => edge.to.name === '__stop__');
    if (!stop) return;
    fixture.workflow.setGraph([
      ...current.filter(edge => !(edge.from.name === stop.from.name && edge.to.name === '__stop__')),
      { from: { name: stop.from.name, pin: stop.from.pin }, to: { name: created.dataset.name, pin: 'top' } },
      { from: { name: created.dataset.name, pin: 'bottom' }, to: { name: '__stop__', pin: stop.to.pin } },
    ]);
  };
  fixture.source = value => { const control = document.getElementById('print-settings-source'); control.value = value; if (control.value !== value) throw new Error('Missing source ' + value); control.dispatchEvent(new Event('change', { bubbles: true })); };
  fixture.asyncPrint = value => { const control = document.getElementById('print-settings-async'); control.value = value; if (control.value !== value) throw new Error('Missing async print ' + value); control.dispatchEvent(new Event('change', { bubbles: true })); };
}
async function main() {
  await app.whenReady();
  ipcMain.handle('fixture:outputs',(_event,...args)=>outputOptions(...args));
  ipcMain.handle('fixture:insertions',(_event,...args)=>insertionOptions(...args));
  ipcMain.handle('fixture:print-config', (_event, ...args) => configurePrint(...args));
  const preload = path.join(scratch, 'preload.cjs');
  const editsPreload = require('./workflow-edit-fixture.cjs')(ipcMain);
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');${editsPreload}contextBridge.exposeInMainWorld('fixtureReferences',{outputs:(...args)=>ipcRenderer.invoke('fixture:outputs',...args),insertions:(...args)=>ipcRenderer.invoke('fixture:insertions',...args)});contextBridge.exposeInMainWorld('printAuthority',{configure:(...args)=>ipcRenderer.invoke('fixture:print-config',...args)});`);
  win = new BrowserWindow({ width: 1360, height: 900, useContentSize: true, show: false,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: 'print-workflow-' + Date.now() } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_d, done) => done({ cancel: true }));
  async function loadFixture(storedWorkflow) {
    let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8');
    html = html.replace('<script src="js/workflow.js"></script>', () => '<script>' + instrumented + '</script>');
    html = html.replace('<head>', () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${base.slice(start, end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll('<', '\\u003c')},${JSON.stringify(storedWorkflow || null).replaceAll('<', '\\u003c')});</script>`);
    const filename = path.join(scratch, 'fixture.html'); fs.writeFileSync(filename, html); await win.loadFile(filename);
    await page('fixture.until(()=>fixture.workflow&&fixture.print())');
  }
  await loadFixture();
  assert.deepEqual(await page('fixture.errorDetails.length?fixture.errorDetails:fixture.data.errors'), [], 'workflow initialization');
  await page('fixture.until(()=>fixture.workflow&&fixture.print())');

  await test('Python populates all output families without a blank or Print/Write output', async () => {
    const result = await page(`(async()=>{const node=fixture.print();await fixture.workflow.open(node);return{type:node.dataset.type,icon:!!node.querySelector('.agent-print-icon'),stored:fixture.workflow.collect().agents.find(item=>item.name==='PrintSeed'),options:[...document.getElementById('print-settings-source').options].map(o=>o.value),source:document.getElementById('print-settings-source').value,calls:fixture.configCalls.length}})()`);
    assert.equal(result.type,'print'); assert.equal(result.icon,true); assert.equal(result.source,'{{text_1_out}}'); assert.ok(result.calls>0);
    assert.deepEqual(result.options,['{{Alpha_out}}','{{text_1_out}}','{{shell_1_stdout}}','{{shell_1_stderr}}','{{shell_1_exitcode}}','{{number_1_out}}','{{boolean_1_out}}','{{color_1_out}}','{{compute_1_out}}']);
    assert.deepEqual(Object.keys(result.stored).sort(),['asyncPrint','name','source','type','x','y']);
    assert.equal(result.stored.asyncPrint,'false');
  });
  await test('LLM agent output options use the same color as the agent output reference', async () => {
    const result = await page(`(async()=>{
      await fixture.workflow.open(fixture.print());
      const select=document.getElementById('print-settings-source');
      const agent=[...select.options].find(o=>o.value==='{{Alpha_out}}');
      const text=[...select.options].find(o=>o.value==='{{text_1_out}}');
      select.value='{{Alpha_out}}';
      const agentColor=getComputedStyle(select).color;
      select.value='{{text_1_out}}';
      const textColor=getComputedStyle(select).color;
      await fixture.workflow.open(fixture.workflow.find('Alpha'));
      const refColor=getComputedStyle(document.getElementById('agent-output-ref')).color;
      await fixture.workflow.open(fixture.print());
      return {agentClass:agent.className,textClass:text.className,agentColor,textColor,refColor};
    })()`);
    assert.match(result.agentClass,/agent-output-option/);
    assert.match(result.textClass,/text-output-option/);
    assert.equal(result.agentColor, result.refColor);
    assert.notEqual(result.agentColor, result.textColor);
  });
  await test('async settings use Python options: false, true and Boolean references only, with legacy false', async () => {
    const result = await page(`(()=>{const select=document.getElementById('print-settings-async');return{selected:select.value,options:[...select.options].map(o=>({value:o.value,label:o.textContent,boolean:o.classList.contains('boolean-output-option')})),label:document.querySelector('[for="print-settings-async"]').textContent.trim(),help:document.querySelector('[data-i18n="When true, continue the workflow without waiting for OK."]').textContent.trim(),calls:fixture.configCalls.at(-1)}})()`);
    assert.equal(result.selected,'false');
    assert.deepEqual(result.options,[{value:'false',label:'false',boolean:false},{value:'true',label:'true',boolean:false},{value:'{{boolean_1_out}}',label:'{{boolean_1_out}}',boolean:true}]);
    assert.equal(result.label,'Stampa asincrona');assert.equal(result.help,'Se true, il workflow prosegue senza attendere OK.');assert.equal(result.calls[2],'false');
  });
  await test('creation opens a selector before adding; Cancel and Escape do not create', async () => {
    const result = await page(`(async()=>{const count=()=>document.querySelectorAll('.workflow-node[data-type="print"]').length;const before=count();document.getElementById('workflow-canvas').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:700,clientY:550}));document.getElementById('add-menu-open').click();document.getElementById('add-print').click();const opened=document.getElementById('print-create-dialog').open;await fixture.until(()=>!document.getElementById('print-create-source').disabled);const after=count();document.getElementById('print-create-cancel').click();await fixture.settle();document.getElementById('add-print').click();await fixture.until(()=>!document.getElementById('print-create-source').disabled);document.getElementById('print-create-dialog').dispatchEvent(new Event('cancel',{cancelable:true}));document.getElementById('print-create-dialog').close();await fixture.settle();return{before,after,ended:count(),opened}})()`);
    assert.equal(result.opened,true); assert.equal(result.before,result.after); assert.equal(result.before,result.ended);
  });
  await test('Create validates the chosen source and saves unique configured nodes', async () => {
    const result = await page(`(async()=>{await fixture.create('{{text_1_out}}');await fixture.create('{{number_1_out}}','true');await fixture.workflow.open(fixture.print('Print'));await fixture.workflow.save();return{names:[...document.querySelectorAll('.workflow-node[data-type="print"]')].map(n=>n.dataset.name),saved:fixture.projectSaves.at(-1).agents.filter(n=>n.type==='print'),validated:fixture.configCalls.some(args=>args[1]==='{{text_1_out}}')}})()`);
    assert.deepEqual(result.names,['PrintSeed','Print','Print2']); assert.equal(result.saved.find(n=>n.name==='Print').source,'{{text_1_out}}'); assert.equal(result.validated,true);
    assert.equal(result.saved.find(n=>n.name==='Print').asyncPrint,'false');
    assert.equal(result.saved.find(n=>n.name==='Print2').asyncPrint,'true');
    assert.equal(result.saved.find(n=>n.name==='Print2').source,'{{number_1_out}}');
  });
  await test('creation dialog lists async print next to the output selector', async () => {
    const result = await page(`(async()=>{document.getElementById('add-print').click();await fixture.until(()=>!document.getElementById('print-create-async').disabled);const result={options:[...document.getElementById('print-create-async').options].map(o=>({value:o.value,boolean:o.classList.contains('boolean-output-option')})),selected:document.getElementById('print-create-async').value,label:document.querySelector('[for="print-create-async"]').textContent.trim(),help:document.querySelector('#print-create-dialog [data-i18n="When true, continue the workflow without waiting for OK."]').textContent.trim()};document.getElementById('print-create-cancel').click();await fixture.settle();return result})()`);
    assert.deepEqual(result.options,[{value:'false',boolean:false},{value:'true',boolean:false},{value:'{{boolean_1_out}}',boolean:true}]);
    assert.equal(result.selected,'false');
    assert.equal(result.label,'Stampa asincrona');
    assert.equal(result.help,'Se true, il workflow prosegue senza attendere OK.');
  });
  await test('async true and Boolean references save and reopen with Python canonical values', async () => {
    const result = await page(`(async()=>{const node=fixture.print('Print');await fixture.workflow.open(node);fixture.asyncPrint('true');await fixture.until(()=>node.dataset.asyncPrint==='true');await fixture.workflow.save();fixture.roundTrips=[{workflow:fixture.projectSaves.at(-1),expected:'true'}];await fixture.workflow.open(node);const literal={selected:document.getElementById('print-settings-async').value,stored:fixture.projectSaves.at(-1).agents.find(n=>n.name==='Print').asyncPrint};node.dataset.asyncPrint='  {{BOOLEAN_1_OUT}}  ';await fixture.workflow.open(node);const selected=document.getElementById('print-settings-async').value;await fixture.workflow.save();fixture.roundTrips.push({workflow:fixture.projectSaves.at(-1),expected:'{{boolean_1_out}}'});await fixture.workflow.open(node);const reference={selected,reopened:document.getElementById('print-settings-async').value,stored:fixture.projectSaves.at(-1).agents.find(n=>n.name==='Print').asyncPrint};fixture.asyncPrint('false');await fixture.until(()=>node.dataset.asyncPrint==='false');return{literal,reference}})()`);
    assert.deepEqual(result.literal,{selected:'true',stored:'true'});assert.deepEqual(result.reference,{selected:'{{boolean_1_out}}',reopened:'{{boolean_1_out}}',stored:'{{boolean_1_out}}'});
  });
  await test('blank, deleted and non-Boolean async values cannot replace either saved setting', async () => {
    const result = await page(`(async()=>{const node=fixture.print('Print'),states=[];for(const value of ['', '{{boolean_999_out}}', '{{text_1_out}}']){node.dataset.asyncPrint=value;await fixture.workflow.open(node);const select=document.getElementById('print-settings-async');states.push({value:select.value,blank:[...select.options].some(o=>o.value===''),disabled:document.getElementById('print-settings-save').disabled,saved:await fixture.workflow.save()});}node.dataset.asyncPrint='false';await fixture.workflow.open(node);const before={source:node.dataset.source,asyncPrint:node.dataset.asyncPrint},select=document.getElementById('print-settings-async'),option=document.createElement('option');option.value='{{number_1_out}}';select.append(option);select.value=option.value;document.getElementById('print-settings-source').value='{{text_1_out}}';const saved=await fixture.workflow.save();const after={source:node.dataset.source,asyncPrint:node.dataset.asyncPrint};await fixture.workflow.open(node);return{states,before,after,saved}})()`);
    assert.deepEqual(result.states,Array(3).fill({value:'',blank:false,disabled:true,saved:false}));assert.equal(result.saved,false);assert.deepEqual(result.after,result.before);
  });
  await test('valid imported mixed-case and padded references use the Python canonical selection', async () => {
    const result = await page(`(async()=>{const node=fixture.print('Print');node.dataset.source='  {{TEXT_1_OUT}}  ';await fixture.workflow.open(node);const selected=document.getElementById('print-settings-source').value;const saved=await fixture.workflow.save();return{selected,saved,source:node.dataset.source}})()`);
    assert.equal(result.selected,'{{text_1_out}}'); assert.equal(result.saved,true); assert.equal(result.source,'{{text_1_out}}');
  });
  await test('a removed source is not silently replaced, and blank or forged settings cannot be committed', async () => {
    const result = await page(`(async()=>{const node=fixture.print('Print');node.dataset.source='{{Gone_out}}';await fixture.workflow.open(node);const select=document.getElementById('print-settings-source'),initial={value:select.value,blank:[...select.options].some(o=>o.value===''),disabled:document.getElementById('print-settings-save').disabled,error:document.getElementById('print-settings-error').textContent};const saved=await fixture.workflow.save();fixture.source('{{text_1_out}}');await fixture.until(()=>node.dataset.source==='{{text_1_out}}');const option=document.createElement('option');option.value='{{Forged_out}}';select.append(option);select.value=option.value;const invalid=await fixture.workflow.save();const preserved=node.dataset.source;await fixture.workflow.open(node);return{initial,saved,invalid,preserved}})()`);
    assert.equal(result.initial.value,''); assert.equal(result.initial.blank,false); assert.equal(result.initial.disabled,true); assert.ok(result.initial.error); assert.equal(result.saved,false); assert.equal(result.invalid,false); assert.equal(result.preserved,'{{text_1_out}}');
  });
  await test('pending settings save flushes the original node after selection moves and gives no stale Saved feedback', async () => {
    const result = await page(`(async()=>{const node=fixture.print('Print');await fixture.workflow.open(node);fixture.holdConfig=true;fixture.source('{{number_1_out}}');document.getElementById('print-settings-save').click();await fixture.until(()=>fixture.configHolds.length===1);fixture.workflow.select(fixture.workflow.find('Text'));let done=false;const saving=fixture.workflow.save().then(ok=>{done=true;return ok});await fixture.settle();const before={done,source:node.dataset.source,text:document.getElementById('text-settings').checkVisibility()};fixture.configHolds.shift()();const saved=await saving;await fixture.workflow.open(fixture.print('PrintSeed'));return{before,saved,source:node.dataset.source,note:document.getElementById('print-settings-saved').classList.contains('is-visible'),stored:fixture.projectSaves.at(-1).agents.find(n=>n.name==='Print').source}})()`);
    assert.equal(result.before.done,false); assert.equal(result.before.text,true); assert.equal(result.before.source,'{{text_1_out}}'); assert.equal(result.saved,true); assert.equal(result.source,'{{number_1_out}}'); assert.equal(result.stored,'{{number_1_out}}'); assert.equal(result.note,false);
  });
  await test('rapid source changes supersede old validation without blocking Ctrl+S', async () => {
    const result = await page(`(async()=>{const node=fixture.print('Print');await fixture.workflow.open(node);fixture.holdConfig=true;fixture.source('{{text_1_out}}');await fixture.until(()=>fixture.configHolds.length);fixture.source('{{number_1_out}}');const saving=fixture.workflow.save();fixture.configHolds.shift()();const saved=await saving;return{saved,source:node.dataset.source,stored:fixture.projectSaves.at(-1).agents.find(n=>n.name==='Print').source}})()`);
    assert.equal(result.saved,true); assert.equal(result.source,'{{number_1_out}}'); assert.equal(result.stored,result.source);
  });
  await test('async-only changes supersede an older validation for the same source and Save waits', async () => {
    const result = await page(`(async()=>{const node=fixture.print('Print');await fixture.workflow.open(node);fixture.holdConfig=true;fixture.asyncPrint('true');await fixture.until(()=>fixture.configHolds.length);fixture.asyncPrint('{{boolean_1_out}}');const saving=fixture.workflow.save();fixture.configHolds.shift()();const saved=await saving;const stored=fixture.projectSaves.at(-1).agents.find(n=>n.name==='Print');fixture.asyncPrint('false');await fixture.until(()=>node.dataset.asyncPrint==='false');return{saved,stored}})()`);
    assert.equal(result.saved,true);assert.equal(result.stored.asyncPrint,'{{boolean_1_out}}');assert.equal(result.stored.source,'{{number_1_out}}');
  });
  await test('pending async settings commit to the original node after its sidebar closes', async () => {
    const result = await page(`(async()=>{const node=fixture.print('Print');await fixture.workflow.open(node);fixture.holdConfig=true;fixture.asyncPrint('true');await fixture.until(()=>fixture.configHolds.length);fixture.workflow.select(fixture.workflow.find('Text'));let done=false;const saving=fixture.workflow.save().then(ok=>{done=true;return ok});await fixture.settle();const waited=!done;fixture.configHolds.shift()();const saved=await saving,stored=fixture.projectSaves.at(-1).agents.find(n=>n.name==='Print').asyncPrint;await fixture.workflow.open(node);fixture.asyncPrint('false');await fixture.until(()=>node.dataset.asyncPrint==='false');return{waited,saved,stored,note:document.getElementById('print-settings-saved').classList.contains('is-visible')}})()`);
    assert.equal(result.waited,true);assert.equal(result.saved,true);assert.equal(result.stored,'true');assert.equal(result.note,false);
  });
  await test('draft copies retarget Print references alongside each copied producer', async () => {
    const result = await page(`(async()=>{document.getElementById('print-settings-close').click();const node=fixture.print('PrintSeed');await fixture.workflow.copy([node]);await fixture.workflow.paste();const alone=[...document.querySelectorAll('.workflow-node.is-selected')].find(n=>n.dataset.type==='print').dataset.source;const pairs=[['Alpha','{{Alpha_out}}'],['Text','{{text_1_out}}'],['Shell','{{shell_1_stderr}}'],['Open','{{open_file_1_stream}}'],['Evaluate','{{evaluate_1_out}}'],['Number','{{number_1_out}}']],copies=[];for(const[name,source]of pairs){node.dataset.source=source;await fixture.workflow.copy([fixture.workflow.find(name),node]);await fixture.workflow.paste();const selected=[...document.querySelectorAll('.workflow-node.is-selected')],producer=selected.find(n=>n.dataset.type!=='print'),print=selected.find(n=>n.dataset.type==='print');copies.push({type:producer.dataset.type,name:producer.dataset.name,source:print.dataset.source,shell:producer.dataset.shellIndex,text:producer.dataset.textIndex,open:producer.dataset.openIndex,evaluate:producer.dataset.evaluateIndex,number:producer.dataset.numberIndex});}node.dataset.source='{{text_1_out}}';return{alone,copies}})()`);
    assert.equal(result.alone,'{{text_1_out}}'); for(const copy of result.copies){const expected=copy.type==='llm'?`{{${copy.name}_out}}`:copy.type==='shell'?`{{shell_${copy.shell}_stderr}}`:copy.type==='open'?`{{open_file_${copy.open}_stream}}`:`{{${copy.type}_${copy[copy.type]}_out}}`;assert.equal(copy.source,expected);}
  });
  await test('copy waits for the selected Print source and preserves invalid references as disconnected drafts', async () => {
    const result = await page(`(async()=>{const node=fixture.print('Print');await fixture.workflow.open(node);fixture.holdConfig=true;fixture.source('{{text_1_out}}');await fixture.until(()=>fixture.configHolds.length);const copying=fixture.workflow.copy([node]);const pasting=fixture.workflow.paste();fixture.configHolds.shift()();await copying;await pasting;const source=[...document.querySelectorAll('.workflow-node.is-selected')].find(n=>n.dataset.type==='print').dataset.source;document.getElementById('print-settings-close').click();node.dataset.source='{{Deleted_out}}';await fixture.workflow.copy([node]);const before=document.querySelectorAll('.workflow-node[data-type="print"]').length;await fixture.workflow.paste();const after=document.querySelectorAll('.workflow-node[data-type="print"]').length;node.dataset.source='{{text_1_out}}';return{source,before,after}})()`);
    assert.equal(result.source,'{{text_1_out}}'); assert.equal(result.after,result.before+1);
  });
  await test('copy preserves async references alone and remaps them with a copied Boolean producer', async () => {
    const result = await page(`(async()=>{document.getElementById('print-settings-close').click();const node=fixture.print('PrintSeed');node.dataset.asyncPrint='{{boolean_1_out}}';await fixture.workflow.copy([node]);await fixture.workflow.paste();const alone=[...document.querySelectorAll('.workflow-node.is-selected')].find(n=>n.dataset.type==='print').dataset.asyncPrint;await fixture.workflow.copy([fixture.workflow.find('Boolean'),node]);await fixture.workflow.paste();const selected=[...document.querySelectorAll('.workflow-node.is-selected')],producer=selected.find(n=>n.dataset.type==='boolean'),copy=selected.find(n=>n.dataset.type==='print');node.dataset.asyncPrint='false';return{alone,copied:copy.dataset.asyncPrint,expected:'{{boolean_'+producer.dataset.booleanIndex+'_out}}',source:copy.dataset.source}})()`);
    assert.equal(result.alone,'{{boolean_1_out}}');assert.equal(result.copied,result.expected);assert.equal(result.source,'{{text_1_out}}');
  });
  await test('copy and paste wait for a pending async choice and preserve an invalid reference as a draft', async () => {
    const result = await page(`(async()=>{const node=fixture.print('Print');await fixture.workflow.open(node);fixture.holdConfig=true;fixture.asyncPrint('true');await fixture.until(()=>fixture.configHolds.length);const copying=fixture.workflow.copy([node]),pasting=fixture.workflow.paste();fixture.configHolds.shift()();await copying;await pasting;const asyncPrint=[...document.querySelectorAll('.workflow-node.is-selected')].find(n=>n.dataset.type==='print').dataset.asyncPrint;document.getElementById('print-settings-close').click();node.dataset.asyncPrint='{{boolean_999_out}}';await fixture.workflow.copy([node]);const before=document.querySelectorAll('.workflow-node[data-type="print"]').length;await fixture.workflow.paste();const after=document.querySelectorAll('.workflow-node[data-type="print"]').length;node.dataset.asyncPrint='false';return{asyncPrint,before,after}})()`);
    assert.equal(result.asyncPrint,'true');assert.equal(result.after,result.before+1);
  });
  await test('paste marks the project dirty, preserves copied edges and saves disconnected drafts without global output choices', async () => {
    const result = await page(`(async()=>{document.getElementById('print-settings-close').click();const source=fixture.workflow.find('Text'),print=fixture.print('PrintSeed');print.dataset.source='{{text_1_out}}';await fixture.workflow.copy([source,print]);await fixture.workflow.paste();const dirty=document.title.endsWith('*');const selected=[...document.querySelectorAll('.workflow-node.is-selected')],producer=selected.find(n=>n.dataset.type==='text'),copy=selected.find(n=>n.dataset.type==='print');document.getElementById('print-settings-close').click();const saved=await fixture.workflow.save(),workflow=fixture.projectSaves.at(-1);await fixture.workflow.open(copy);return{dirty,saved,source:copy.dataset.source,expected:'{{text_'+producer.dataset.textIndex+'_out}}',edge:workflow.edges.some(e=>e.from.name===producer.dataset.name&&e.to.name===copy.dataset.name),stored:workflow.agents.some(n=>n.name===copy.dataset.name),options:[...document.getElementById('print-settings-source').options].map(o=>o.value),disabled:document.getElementById('print-settings-save').disabled,error:document.getElementById('print-settings-error').textContent}})()`);
    assert.equal(result.dirty,true);assert.equal(result.saved,true);assert.equal(result.source,result.expected);assert.equal(result.edge,true);assert.equal(result.stored,true);assert.deepEqual(result.options,[result.expected]);assert.equal(result.disabled,false);assert.equal(result.error,'');
  });
  await test('Print, Number and Text keep Test Execution visible but disabled while Shell remains testable', async () => {
    const result = await page(`(async()=>{const calls=fixture.nodeRuns.length,saves=fixture.projectSaves.length,states=[];for(const name of ['PrintSeed','Number','Text','PrintSeed']){const node=fixture.workflow.find(name);node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:500,clientY:350}));const item=document.getElementById('agent-test-execution');states.push({name,visible:item.checkVisibility(),disabled:item.disabled});item.click();await fixture.workflow.test(node);}fixture.workflow.find('Shell').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:500,clientY:350}));return{states,calls:fixture.nodeRuns.length-calls,saves:fixture.projectSaves.length-saves,dialog:document.getElementById('execution-dialog').open,shellDisabled:document.getElementById('agent-test-execution').disabled,shellVisible:document.getElementById('agent-test-execution').checkVisibility()}})()`);
    assert.deepEqual(result.states,[{name:'PrintSeed',visible:true,disabled:true},{name:'Number',visible:true,disabled:true},{name:'Text',visible:true,disabled:true},{name:'PrintSeed',visible:true,disabled:true}]);
    assert.equal(result.calls,0);assert.equal(result.saves,0);assert.equal(result.dialog,false);assert.equal(result.shellDisabled,false);assert.equal(result.shellVisible,true);
  });
  await test('Print Test Execution stays visible and disabled and direct invocation never calls the engine', async () => {
    const result = await page(`(async()=>{const node=fixture.print();node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:500,clientY:350}));const item=document.getElementById('agent-test-execution'),before=fixture.nodeRuns.length;await fixture.workflow.test(node);return{visible:item.checkVisibility(),disabled:item.disabled,calls:fixture.nodeRuns.length-before,dialog:document.getElementById('execution-dialog').open}})()`);
    assert.equal(result.visible,true); assert.equal(result.disabled,true); assert.equal(result.calls,0); assert.equal(result.dialog,false);
  });
  await test('Print still participates in full workflow execution and existing move/delete operations', async () => {
    const result = await page(`(async()=>{await fixture.workflow.open(fixture.print());const walk=fixture.workflow.path();const randoms=[0.1,0.2,0.3,0.7,0.5,0.4];let i=0;const orig=Math.random;Math.random=()=>randoms[i++%randoms.length];await fixture.workflow.runDialog();const first=document.getElementById('run-color-input').value;document.getElementById('run-dialog').close();await fixture.workflow.runDialog();const second=document.getElementById('run-color-input').value;document.getElementById('run-color-input').value='#abcdef';const changed=document.getElementById('run-color-input').value;Math.random=orig;const opened=document.getElementById('run-dialog').open;document.getElementById('run-dialog').close();const node=fixture.print('Print2');fixture.workflow.position(node,552,432);const stored=fixture.workflow.collect().agents.find(n=>n.name==='Print2');await fixture.workflow.open(node);fixture.workflow.remove([node]);return{walk,opened,stored,removed:!fixture.print('Print2'),panel:document.getElementById('print-settings').checkVisibility(),first,second,changed}})()`);
    assert.equal(result.walk.ok,true); assert.equal(result.opened,true); assert.equal(result.stored.x,552); assert.equal(result.stored.y,432); assert.equal(result.removed,true); assert.equal(result.panel,false);
    assert.match(result.first,/^#[0-9a-f]{6}$/); assert.match(result.second,/^#[0-9a-f]{6}$/);
    assert.notEqual(result.first,result.second); assert.notEqual(result.first,'#22c55e'); assert.notEqual(result.second,'#22c55e');
    assert.equal(result.changed,'#abcdef');
  });
  await test('modal and sidebar remain readable at narrow width with the monitor icon in both themes', async () => {
    win.setContentSize(1050,700);
    await page(`(async()=>{await fixture.workflow.open(fixture.print());document.documentElement.style.setProperty('--settings-sidebar-width','320px');document.getElementById('add-print').click();await fixture.until(()=>!document.getElementById('print-create-source').disabled);})()`);
    const result=await page(`(()=>{const dialog=document.querySelector('#print-create-dialog .modal-box'),r=dialog.getBoundingClientRect(),panel=document.getElementById('print-settings');return{left:r.left,right:r.right,bottom:r.bottom,overflow:dialog.scrollWidth>dialog.clientWidth+1,panelOverflow:panel.scrollWidth>panel.clientWidth+1,text:dialog.textContent,icon:getComputedStyle(document.querySelector('#print-create-title .agent-print-icon')).maskImage}})()`);
    assert.equal(result.overflow,false); assert.equal(result.panelOverflow,false); assert.ok(result.left>=0&&result.right<=1050&&result.bottom<=700); assert.match(result.text,/Stampa/); assert.match(result.icon,/print\.png/);
    for(const theme of ['light','dark']){await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await fixture.settle();await new Promise(r=>setTimeout(r,350));})()`);fs.writeFileSync(path.join(screenshotRoot,'YAAM-workflow-print-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());}
    await page(`document.getElementById('print-create-cancel').click()`);
  });
  await test('async Print sidebar and fuchsia Boolean reference stay readable in light and dark themes', async () => {
    await page(`(async()=>{await fixture.workflow.open(fixture.print());fixture.asyncPrint('{{boolean_1_out}}');await fixture.until(()=>fixture.print().dataset.asyncPrint==='{{boolean_1_out}}');})()`);
    for(const theme of ['light','dark']){
      await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await fixture.settle();await new Promise(r=>setTimeout(r,350));})()`);
      const result=await page(`(()=>{const panel=document.getElementById('print-settings'),select=document.getElementById('print-settings-async'),label=document.querySelector('[for="print-settings-async"]'),help=document.querySelector('[data-i18n="When true, continue the workflow without waiting for OK."]'),save=document.getElementById('print-settings-save'),r=select.getBoundingClientRect(),sample=document.createElement('span');sample.className='boolean-output-ref';document.body.append(sample);const color=getComputedStyle(sample).color;sample.remove();return{overflow:panel.scrollWidth>panel.clientWidth+1,visible:select.checkVisibility()&&label.checkVisibility()&&help.checkVisibility()&&save.checkVisibility(),left:r.left,right:r.right,bottom:save.getBoundingClientRect().bottom,color:getComputedStyle(select).color,expectedColor:color}})()`);
      assert.equal(result.overflow,false);assert.equal(result.visible,true);assert.ok(result.left>=0&&result.right<=1050&&result.bottom<=700);assert.equal(result.color,result.expectedColor);
      fs.writeFileSync(path.join(screenshotRoot,'YAAM-workflow-print-async-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());
    }
    await page(`(async()=>{fixture.asyncPrint('false');await fixture.until(()=>fixture.print().dataset.asyncPrint==='false');})()`);
  });
  await test('a Boolean producer removed during async validation prevents stale settings from saving', async () => {
    const result=await page(`(async()=>{const node=fixture.print('Print');await fixture.workflow.open(node);fixture.holdConfig=true;fixture.asyncPrint('{{boolean_1_out}}');await fixture.until(()=>fixture.configHolds.length);fixture.workflow.remove([fixture.workflow.find('Boolean')]);const saving=fixture.workflow.save();fixture.configHolds.shift()();const saved=await saving,asyncPrint=node.dataset.asyncPrint;await fixture.workflow.open(node);return{saved,asyncPrint,selected:document.getElementById('print-settings-async').value,options:[...document.getElementById('print-settings-async').options].map(o=>o.value)}})()`);
    assert.equal(result.saved,false);assert.equal(result.asyncPrint,'false');assert.equal(result.selected,'false');assert.ok(!result.options.includes('{{boolean_1_out}}'));
  });
  await test('zero producers and a producer removed during validation cannot create Print', async () => {
    const result = await page(`(async()=>{document.getElementById('print-settings-close').click();document.getElementById('add-print').click();await fixture.until(()=>!document.getElementById('print-create-source').disabled);document.getElementById('print-create-source').value='{{text_1_out}}';fixture.holdConfig=true;const before=document.querySelectorAll('.workflow-node[data-type="print"]').length;document.getElementById('print-create-confirm').click();await fixture.until(()=>fixture.configHolds.length);fixture.workflow.remove([...document.querySelectorAll('.workflow-node')].filter(n=>!['print','write','start','stop'].includes(n.dataset.type)));fixture.configHolds.shift()();await fixture.until(()=>!document.getElementById('print-create-error').classList.contains('hidden'));const after=document.querySelectorAll('.workflow-node[data-type="print"]').length,first=document.getElementById('print-create-error').textContent;document.getElementById('print-create-cancel').click();await fixture.settle();document.getElementById('add-print').click();await fixture.until(()=>!document.getElementById('print-create-error').classList.contains('hidden'));const empty={options:document.getElementById('print-create-source').options.length,disabled:document.getElementById('print-create-confirm').disabled,error:document.getElementById('print-create-error').textContent};document.getElementById('print-create-cancel').click();await fixture.workflow.copy([fixture.print()]);await fixture.workflow.paste();return{before,after,first,empty,last:document.querySelectorAll('.workflow-node[data-type="print"]').length}})()`);
    assert.equal(result.before,result.after); assert.equal(result.last,result.before+1); assert.equal(result.empty.options,0); assert.equal(result.empty.disabled,true); assert.match(result.empty.error,/output|modulo/i);
  });
  await test('no renderer errors or unhandled promise rejections', async()=>assert.deepEqual(await page('fixture.errorDetails'),[]));
  await test('saved literal and Boolean async settings survive a fresh renderer load', async()=>{
    const roundTrips=await page('fixture.roundTrips');
    for(const {workflow,expected} of roundTrips){
      await loadFixture(workflow);
      const result=await page(`(async()=>{const node=fixture.print('Print');await fixture.workflow.open(node);return{selected:document.getElementById('print-settings-async').value,stored:fixture.workflow.collect().agents.find(n=>n.name==='Print').asyncPrint,errors:fixture.errorDetails}})()`);
      assert.equal(result.selected,expected);assert.equal(result.stored,expected);assert.deepEqual(result.errors,[]);
    }
  });
  process.stdout.write(JSON.stringify({total,passed:total-failures.length,failures},null,2)+'\n');
  win.destroy(); app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');app.exit(1);});
