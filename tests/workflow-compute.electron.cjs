/* Real workflow UI with memory-only project/engine APIs. No provider process,
 * user project, native result window or OS clipboard is used.
 * Run: node_modules/.bin/electron tests/workflow-compute.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const screenshotRoot = process.env.YAAM_TEST_SCREENSHOTS || (process.platform === 'darwin' ? '/tmp' : os.tmpdir());
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const renderer = path.resolve(__dirname, '../src/renderer');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-compute-ui-'));
app.setPath('userData', path.join(scratch, 'data')); app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const base = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const start = base.indexOf('function mocks() {'), end = base.indexOf('\nfunction page(script)', start);
assert.ok(start >= 0 && end > start);
const workflow = fs.readFileSync(path.join(renderer, 'js/workflow.js'), 'utf8');
const hook = workflow.lastIndexOf('\n}');
assert.ok(hook > workflow.indexOf('function collectWorkflow'));
const instrumented = workflow.slice(0, hook) + `\n  fixture.workflow={collect:collectWorkflow,find:findNodeByName,select:selectAgent,open:openSettingsFor,save:saveProjectShortcut,copy:copyAgents,paste:pasteClipboard,remove:removeAgentNodes,position:setNodePosition,clear:clearSelection,path:workflowRunPath,runDialog:openRunDialog,test:testExecuteAgent};\n` + workflow.slice(hook);
let win, total = 0; const failures = [];
const page = script => win.webContents.executeJavaScript(script, true);
const { configurePrint, configureCompute, outputOptions, insertionOptions } = require('../src/main/engine');
async function test(name, run) { total++; try { await run(); process.stdout.write(`PASS ${name}\n`); } catch (error) { failures.push({ name, message: error.message }); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); } }
function setup(defaults) {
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
      { type: 'number', name: 'Number2', x: 300, y: 500, value: '2', numberIndex: 2 },
      { type: 'compute', name: 'ComputeSeed', x: 480, y: 400, left: '{{number_1_out}}', operator: '*', right: '{{number_2_out}}', computeIndex: 7 },
      { type: 'compute', name: 'ComputeChain', x: 680, y: 400, left: '{{compute_7_out}}', operator: '^', right: '{{number_2_out}}', computeIndex: 9 },
      { type: 'write', name: 'Write', x: 480, y: 100, path: '/offline/result.txt', source: '{{text_1_out}}' },
      { type: 'print', name: 'PrintSeed', x: 480, y: 250, source: '{{text_1_out}}' },
    ],
    startPoint: { x: 24, y: 250 }, stopPoint: { x: 700, y: 250 },
    edges: [
      { from: { name: '__start__', pin: 'right' }, to: { name: 'Number', pin: 'left' } },
      { from: { name: 'Number', pin: 'right' }, to: { name: 'ComputeSeed', pin: 'left' } },
      { from: { name: 'ComputeSeed', pin: 'right' }, to: { name: 'ComputeChain', pin: 'left' } },
      { from: { name: 'ComputeChain', pin: 'right' }, to: { name: 'PrintSeed', pin: 'left' } },
      { from: { name: 'PrintSeed', pin: 'right' }, to: { name: '__stop__', pin: 'left' } },
    ], view: { x: 0, y: 0, zoom: 1 },
  };
  fixture.seed.edges = ['__start__', 'Alpha', 'Open', 'Evaluate', 'Number', 'Number2', 'ComputeSeed', 'ComputeChain', 'Text', 'Shell', 'Write', 'PrintSeed', '__stop__'].slice(1).map((name,index)=>({from:{name:['__start__', 'Alpha', 'Open', 'Evaluate', 'Number', 'Number2', 'ComputeSeed', 'ComputeChain', 'Text', 'Shell', 'Write', 'PrintSeed', '__stop__'][index],pin:'bottom'},to:{name,pin:'top'}}));
  YAAM.outputOptions=(...args)=>fixtureReferences.outputs(...args);YAAM.insertionOptions=(...args)=>fixtureReferences.insertions(...args);
  fixture.atEnd=async kind=>{const select=document.getElementById(kind+'-create-connection');await fixture.until(()=>select.options.length&&!select.disabled);select.value=select.options[select.options.length-1].value;select.dispatchEvent(new Event('change',{bubbles:true}));await fixture.until(()=>!document.getElementById(kind+'-create-'+(kind==='print'?'source':'left')).disabled);};
  YAAM.getI18nSync = () => ({ language: fixture.language, translations: { ...(fixture.language === 'it' ? { Cancel: 'Annulla', Create: 'Crea', Settings: 'Impostazioni', 'Loading...': 'Caricamento...', 'Left value':'Valore sinistro', Operator:'Operatore', 'Right value':'Valore destro', 'Output reference':'Riferimento output', 'Use this tag in other modules to insert this result.':'Usa questo tag negli altri moduli per inserire questo risultato.' } : {}), ...(defaults[fixture.language] || {}) }, languages: [] });
  YAAM.getProject = async () => ({ ok: true, root: '/offline/compute-project', workflow: JSON.parse(JSON.stringify(fixture.seed)) });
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
  fixture.computeCalls=[]; fixture.computeHolds=[]; fixture.holdCompute=false;
  YAAM.configureCompute=async(...args)=>{const hold=fixture.holdCompute;fixture.holdCompute=false;fixture.computeCalls.push(JSON.parse(JSON.stringify(args)));const result=await window.computeAuthority.configure(...args);if(hold)return new Promise(resolve=>fixture.computeHolds.push(()=>resolve(result)));return result;};
  YAAM.setProjectDirty = () => {};
  YAAM.runNode = async (name, timeout) => { fixture.nodeRuns.push({ name, timeout }); return new Promise(resolve => fixture.engineRequests.push(resolve)); };
  YAAM.runWorkflow = async (id, color) => { fixture.workflowRuns.push({ id, color }); return { ok: true }; };
  YAAM.onEngineChunk = () => () => {};
  fixture.compute=name=>fixture.workflow.find(name||'ComputeSeed');
  fixture.setCompute=(key,value)=>{const field=document.getElementById('compute-settings-'+key);field.value=value;if(field.value!==value)throw new Error('Missing Compute option '+value);field.dispatchEvent(new Event('change',{bubbles:true}));};
  fixture.createCompute=async config=>{document.getElementById('add-compute').click();await fixture.until(()=>!document.getElementById('compute-create-left').disabled);await fixture.atEnd('compute');for(const[key,value]of Object.entries(config))document.getElementById('compute-create-'+key).value=value;document.getElementById('compute-create-confirm').click();await fixture.until(()=>!document.getElementById('compute-create-dialog').open);};
  fixture.print = name => fixture.workflow.find(name || 'PrintSeed');
  fixture.create = async (source) => { document.getElementById('add-print').click(); await fixture.until(()=>!document.getElementById('print-create-source').disabled); if(source) document.getElementById('print-create-source').value=source; document.getElementById('print-create-confirm').click(); await fixture.until(()=>!document.getElementById('print-create-dialog').open); };
  fixture.source = value => { const control = document.getElementById('print-settings-source'); control.value = value; if (control.value !== value) throw new Error('Missing source ' + value); control.dispatchEvent(new Event('change', { bubbles: true })); };
}
async function main() {
  await app.whenReady();
  ipcMain.handle('fixture:outputs',(_event,...args)=>outputOptions(...args));
  ipcMain.handle('fixture:insertions',(_event,...args)=>insertionOptions(...args));
  ipcMain.handle('fixture:print-config', (_event, ...args) => configurePrint(...args));
  ipcMain.handle('fixture:compute-config', (_event, ...args) => configureCompute(...args));
  const preload = path.join(scratch, 'preload.cjs');
  const editsPreload = require('./workflow-edit-fixture.cjs')(ipcMain);
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');${editsPreload}contextBridge.exposeInMainWorld('fixtureReferences',{outputs:(...args)=>ipcRenderer.invoke('fixture:outputs',...args),insertions:(...args)=>ipcRenderer.invoke('fixture:insertions',...args)});contextBridge.exposeInMainWorld('printAuthority',{configure:(...args)=>ipcRenderer.invoke('fixture:print-config',...args)});contextBridge.exposeInMainWorld('computeAuthority',{configure:(...args)=>ipcRenderer.invoke('fixture:compute-config',...args)});`);
  win = new BrowserWindow({ width: 1360, height: 900, useContentSize: true, show: false,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: 'compute-workflow-' + Date.now() } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_d, done) => done({ cancel: true }));
  let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8');
  html = html.replace('<script src="js/workflow.js"></script>', () => '<script>' + instrumented + '</script>');
  html = html.replace('<head>', () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${base.slice(start, end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll('<', '\\u003c')});</script>`);
  const filename = path.join(scratch, 'fixture.html'); fs.writeFileSync(filename, html); await win.loadFile(filename);
  assert.deepEqual(await page('fixture.errorDetails.length?fixture.errorDetails:fixture.data.errors'), [], 'workflow initialization');
  await page('fixture.until(()=>fixture.workflow&&fixture.print())');

  await test('existing numeric chain restores and Python excludes self and nonnumeric producers',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.compute());return{stored:fixture.workflow.collect().agents.find(n=>n.name==='ComputeSeed'),options:[...document.getElementById('compute-settings-left').options].map(o=>o.value),ops:[...document.getElementById('compute-settings-operator').options].map(o=>o.value),value:document.getElementById('compute-settings-left').value,ref:document.getElementById('compute-output-ref').textContent,icon:!!fixture.compute().querySelector('.agent-compute-icon'),call:fixture.computeCalls.at(-1)}})()`);
    assert.equal(r.stored.computeIndex,7);assert.equal(r.stored.left,'{{number_1_out}}');assert.equal(r.stored.operator,'*');assert.equal(r.ref,'{{compute_7_out}}');assert.equal(r.icon,true);assert.equal(r.call[2],'ComputeSeed');assert.deepEqual(r.options,['{{number_1_out}}','{{number_2_out}}']);assert.deepEqual(r.ops,['+','-','*','/','^','%']);assert.equal(r.value,'{{number_1_out}}');assert.deepEqual(Object.keys(r.stored).sort(),['computeIndex','left','name','operator','right','type','x','y']);
  });
  await test('Compute operator offers earlier Text outputs and keeps static operators',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.compute());const seed=[...document.getElementById('compute-settings-operator').options].map(o=>o.value);const mark=document.getElementById('compute-settings-operator');document.getElementById('add-compute').click();await fixture.until(()=>!document.getElementById('compute-create-left').disabled);await fixture.atEnd('compute');const created=[...document.getElementById('compute-create-operator').options].map(o=>o.value),colored=[...document.getElementById('compute-create-operator').options].some(o=>o.value==='{{text_1_out}}'&&o.classList.contains('text-output-option'));document.getElementById('compute-create-cancel').click();return{seed,created,colored,seedMark:[...mark.options].some(o=>o.classList.contains('text-output-option'))}})()`);
    assert.deepEqual(r.seed,['+','-','*','/','^','%']);assert.equal(r.seedMark,false);assert.deepEqual(r.created,['+','-','*','/','^','%','{{text_1_out}}']);assert.equal(r.colored,true);
  });
  await test('creation is configured before insertion and cancel leaves the graph unchanged',async()=>{
    const r=await page(`(async()=>{const before=fixture.workflow.collect().agents.length;document.getElementById('add-compute').click();await fixture.until(()=>!document.getElementById('compute-create-left').disabled);const during=fixture.workflow.collect().agents.length,ops=[...document.getElementById('compute-create-left').options].map(o=>o.value),operators=[...document.getElementById('compute-create-operator').options].map(o=>o.value);document.getElementById('compute-create-cancel').click();await fixture.settle();return{before,during,after:fixture.workflow.collect().agents.length,ops,operators}})()`);assert.equal(r.before,r.during);assert.equal(r.before,r.after);assert.ok(r.ops.includes('{{number_1_out}}'));assert.ok(!r.ops.includes('{{compute_7_out}}'));assert.ok(!r.ops.includes(''));assert.deepEqual(r.operators,['+','-','*','/','^','%']);
  });
  await test('each arithmetic operator creates a validated node and chains previous outputs',async()=>{
    const r=await page(`(async()=>{let left='{{compute_9_out}}';const created=[];for(const operator of ['+','-','*','/','^','%']){const before=new Set(fixture.workflow.collect().agents.map(n=>n.name));await fixture.createCompute({left,operator,right:'{{number_2_out}}'});const node=fixture.workflow.collect().agents.find(n=>!before.has(n.name));created.push(node);left='{{compute_'+node.computeIndex+'_out}}';}await fixture.workflow.save();return{created,saved:fixture.projectSaves.at(-1).agents.filter(n=>n.type==='compute')}})()`);assert.equal(r.created.length,6);assert.deepEqual(r.created.map(n=>n.operator),['+','-','*','/','^','%']);assert.equal(r.created[0].left,'{{compute_9_out}}');for(let i=1;i<r.created.length;i++)assert.equal(r.created[i].left,`{{compute_${r.created[i-1].computeIndex}_out}}`);assert.equal(new Set(r.saved.map(n=>n.computeIndex)).size,r.saved.length);
  });
  await test('canonical settings preserve invalid input without committing blank, literal or self references',async()=>{
    const r=await page(`(async()=>{const node=fixture.compute();node.dataset.left='  {{NUMBER_1_OUT}}  ';await fixture.workflow.open(node);const canonical=document.getElementById('compute-settings-left').value;await fixture.workflow.save();const preserved=node.dataset.left;const field=document.getElementById('compute-settings-left');const results=[];for(const value of ['', '5', '{{compute_7_out}}']){const option=document.createElement('option');option.value=value;field.append(option);field.value=value;results.push(await fixture.workflow.save());option.remove();}await fixture.workflow.open(node);return{canonical,preserved,after:node.dataset.left,results,blank:[...field.options].some(o=>o.value==='')}})()`);assert.equal(r.canonical,'{{number_1_out}}');assert.equal(r.preserved,r.after);assert.deepEqual(r.results,[false,false,false]);assert.equal(r.blank,false);
  });
  await test('pending changes commit only their original node and Save waits after sidebar selection moves',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.compute());fixture.holdCompute=true;fixture.setCompute('operator','+');await fixture.until(()=>fixture.computeHolds.length);fixture.workflow.select(fixture.workflow.find('Text'));let done=false;const saving=fixture.workflow.save().then(ok=>{done=true;return ok});await fixture.settle();const before={done,operator:fixture.compute().dataset.operator,text:document.getElementById('text-settings').checkVisibility()};fixture.computeHolds.shift()();const saved=await saving;await fixture.workflow.open(fixture.compute('ComputeChain'));return{before,saved,operator:fixture.compute().dataset.operator,note:document.getElementById('compute-settings-saved').classList.contains('is-visible'),stored:fixture.projectSaves.at(-1).agents.find(n=>n.name==='ComputeSeed').operator}})()`);assert.equal(r.before.done,false);assert.equal(r.before.operator,'*');assert.equal(r.before.text,true);assert.equal(r.saved,true);assert.equal(r.operator,'+');assert.equal(r.stored,'+');assert.equal(r.note,false);
  });
  await test('superseded settings do not block save and switching during a catalog read cannot overwrite another panel',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.compute());fixture.holdCompute=true;fixture.setCompute('operator','-');await fixture.until(()=>fixture.computeHolds.length);fixture.setCompute('operator','%');const saving=fixture.workflow.save();fixture.computeHolds.shift()();const saved=await saving;fixture.holdCompute=true;const opening=fixture.workflow.open(fixture.compute());await fixture.until(()=>fixture.computeHolds.length);await fixture.workflow.open(fixture.compute('ComputeChain'));fixture.computeHolds.shift()();await opening;return{saved,operator:fixture.compute().dataset.operator,left:document.getElementById('compute-settings-left').value,ref:document.getElementById('compute-output-ref').textContent}})()`);assert.equal(r.saved,true);assert.equal(r.operator,'%');assert.equal(r.left,'{{compute_7_out}}');assert.equal(r.ref,'{{compute_9_out}}');
  });
  await test('reverse-order copies rebuild chains and remap Print and other copied templates',async()=>{
    const r=await page(`(async()=>{document.getElementById('compute-settings-close').click();fixture.print().dataset.source='{{compute_9_out}}';fixture.workflow.find('Text').dataset.text='Result {{compute_9_out}}';fixture.workflow.find('Shell').dataset.command='echo {{compute_7_out}}';fixture.workflow.find('Write').dataset.source='{{compute_9_out}}';await fixture.workflow.copy(['PrintSeed','Text','Shell','Write','ComputeChain','ComputeSeed','Number2','Number'].map(fixture.workflow.find));await fixture.workflow.paste();const selected=[...document.querySelectorAll('.workflow-node.is-selected')];const values=fixture.workflow.collect().agents.filter(n=>selected.some(el=>el.dataset.name===n.name));await fixture.workflow.save();return values;})()`);const first=r.find(n=>n.type==='compute'&&n.operator==='%'),second=r.find(n=>n.type==='compute'&&n.operator==='^');assert.ok(first&&second);assert.notEqual(first.computeIndex,7);assert.notEqual(second.computeIndex,9);assert.equal(second.left,`{{compute_${first.computeIndex}_out}}`);const nums=r.filter(n=>n.type==='number');assert.ok(nums.some(n=>first.left===`{{number_${n.numberIndex}_out}}`));assert.ok(nums.some(n=>first.right===`{{number_${n.numberIndex}_out}}`));assert.equal(r.find(n=>n.type==='print').source,`{{compute_${second.computeIndex}_out}}`);assert.equal(r.find(n=>n.type==='write').source,`{{compute_${second.computeIndex}_out}}`);assert.equal(r.find(n=>n.type==='text').text,`Result {{compute_${second.computeIndex}_out}}`);assert.equal(r.find(n=>n.type==='shell').command,`echo {{compute_${first.computeIndex}_out}}`);
  });
  await test('pending copy flushes its configuration and pasted drafts preserve their copied settings in Save',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.compute());fixture.holdCompute=true;fixture.setCompute('operator','*');await fixture.until(()=>fixture.computeHolds.length);const copying=fixture.workflow.copy([fixture.compute(),fixture.workflow.find('Number')]);const pasting=fixture.workflow.paste();fixture.computeHolds.shift()();await copying;await pasting;const copied=[...document.querySelectorAll('.workflow-node.is-selected')].find(n=>n.dataset.type==='compute');document.getElementById('compute-settings-close').click();await fixture.workflow.copy([fixture.compute(),fixture.workflow.find('Number')]);await fixture.workflow.paste();const selected=[...document.querySelectorAll('.workflow-node.is-selected')].find(n=>n.dataset.type==='compute');document.getElementById('compute-settings-close').click();const saved=await fixture.workflow.save();await fixture.workflow.open(selected);return{operator:copied.dataset.operator,saved,stored:fixture.projectSaves.at(-1).agents.some(n=>n.name===selected.dataset.name),options:document.getElementById('compute-settings-left').options.length,disabled:document.getElementById('compute-settings-save').disabled}})()`);assert.equal(r.operator,'*');assert.equal(r.saved,true);assert.equal(r.stored,true);assert.equal(r.options,0);assert.equal(r.disabled,true);
  });
  await test('Compute references appear in Write and Print and share the blue numeric rendering',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.compute());const color=getComputedStyle(document.getElementById('compute-output-ref')).color;await fixture.workflow.open(fixture.workflow.find('Number'));const number=getComputedStyle(document.getElementById('number-output-ref')).color;await fixture.workflow.open(fixture.workflow.find('Write'));const write=[...document.getElementById('write-settings-source').options].some(o=>o.value==='{{compute_7_out}}'&&o.classList.contains('number-output-option'));await fixture.workflow.open(fixture.print());const print=[...document.getElementById('print-settings-source').options].some(o=>o.value==='{{compute_7_out}}'&&o.classList.contains('number-output-option'));await fixture.workflow.open(fixture.workflow.find('Text'));return{color,number,write,print,highlight:!!document.querySelector('#text-settings .out-ref-mark-number')}})()`);assert.equal(r.color,r.number);assert.equal(r.write,true);assert.equal(r.print,true);assert.equal(r.highlight,true);
  });
  await test('Test Execution stays visible disabled while full workflow, moving and deletion include Compute',async()=>{
    const r=await page(`(async()=>{const node=fixture.compute();node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:500,clientY:350}));const menu=document.getElementById('agent-test-execution'),state={visible:menu.checkVisibility(),disabled:menu.disabled},before=fixture.nodeRuns.length;await fixture.workflow.test(node);const path=fixture.workflow.path();fixture.workflow.position(node,555,444);await fixture.workflow.save();const saved=fixture.projectSaves.at(-1).agents.find(n=>n.name==='ComputeSeed');await fixture.workflow.open(fixture.compute('Compute5'));fixture.workflow.remove([fixture.compute('Compute5')]);return{state,calls:fixture.nodeRuns.length-before,path:path.ok,contains:path.nodes.some(n=>n.dataset.type==='compute'),saved,removed:!fixture.compute('Compute5'),closed:!document.getElementById('compute-settings').checkVisibility()}})()`);assert.deepEqual(r.state,{visible:true,disabled:true});assert.equal(r.calls,0);assert.equal(r.path,true);assert.equal(r.contains,true);assert.equal(r.saved.x,555);assert.equal(r.saved.y,444);assert.equal(r.removed,true);assert.equal(r.closed,true);
  });
  await test('creation dialog and sidebar remain readable at narrow width in both themes',async()=>{
    win.setContentSize(1050,700);await page(`(async()=>{await fixture.workflow.open(fixture.compute());document.documentElement.style.setProperty('--settings-sidebar-width','320px');document.getElementById('add-compute').click();await fixture.until(()=>!document.getElementById('compute-create-left').disabled);})()`);const r=await page(`(()=>{const box=document.querySelector('#compute-create-dialog .modal-box'),panel=document.getElementById('compute-settings'),r=box.getBoundingClientRect();return{overflow:box.scrollWidth>box.clientWidth+1,panelOverflow:panel.scrollWidth>panel.clientWidth+1,left:r.left,right:r.right,bottom:r.bottom,text:box.textContent,icon:getComputedStyle(document.querySelector('#compute-create-title .agent-compute-icon')).maskImage}})()`);assert.equal(r.overflow,false);assert.equal(r.panelOverflow,false);assert.ok(r.left>=0&&r.right<=1050&&r.bottom<=700);assert.match(r.icon,/compute\.png/);assert.match(r.text,/Calcola espressione/);for(const theme of ['light','dark']){await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await new Promise(r=>setTimeout(r,400));})()`);fs.writeFileSync(path.join(screenshotRoot,'YAAM-workflow-compute-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());}await page(`document.getElementById('compute-create-cancel').click()`);
    await page(`(async()=>{for(const node of document.querySelectorAll('.workflow-node'))if(node!==fixture.compute())node.style.visibility='hidden';document.getElementById('workflow-edges').style.visibility='hidden';fixture.workflow.clear();fixture.workflow.position(fixture.compute(),160,200);await fixture.workflow.open(fixture.compute());await new Promise(r=>setTimeout(r,400));})()`);
    for(const theme of ['light','dark']){await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await new Promise(r=>setTimeout(r,400));})()`);fs.writeFileSync(path.join(screenshotRoot,'YAAM-workflow-compute-sidebar-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());}
    await page(`for(const node of document.querySelectorAll('.workflow-node'))node.style.visibility='';document.getElementById('workflow-edges').style.visibility=''`);
  });
  await test('a removed producer during validation and a graph without numeric outputs cannot create Compute',async()=>{
    const r=await page(`(async()=>{document.getElementById('compute-settings-close').click();document.getElementById('add-compute').click();await fixture.until(()=>!document.getElementById('compute-create-left').disabled);document.getElementById('compute-create-left').value='{{number_1_out}}';fixture.holdCompute=true;const before=document.querySelectorAll('.workflow-node[data-type="compute"]').length;document.getElementById('compute-create-confirm').click();await fixture.until(()=>fixture.computeHolds.length);fixture.workflow.remove([...document.querySelectorAll('.workflow-node')].filter(n=>['number','compute'].includes(n.dataset.type)));fixture.computeHolds.shift()();await fixture.until(()=>!document.getElementById('compute-create-error').classList.contains('hidden'));const after=document.querySelectorAll('.workflow-node[data-type="compute"]').length;document.getElementById('compute-create-cancel').click();await fixture.settle();document.getElementById('add-compute').click();await fixture.until(()=>!document.getElementById('compute-create-error').classList.contains('hidden'));const field=document.getElementById('compute-create-left');const result={before,after,options:field.options.length,disabled:document.getElementById('compute-create-confirm').disabled,error:document.getElementById('compute-create-error').textContent};document.getElementById('compute-create-cancel').click();return result})()`);assert.equal(r.after,0);assert.equal(r.options,0);assert.equal(r.disabled,true);assert.match(r.error,/Aggiungi un modulo Numero prima di creare Calcola espressione/);
  });
  await test('no renderer errors or unhandled rejections',async()=>assert.deepEqual(await page('fixture.errorDetails'),[]));
  process.stdout.write(JSON.stringify({total,passed:total-failures.length,failures},null,2)+'\n');win.destroy();app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');app.exit(1);});
