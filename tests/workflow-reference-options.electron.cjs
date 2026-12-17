/* Offline flow-scoped reference integration with the real renderer and Python catalogs.
 * No user project, provider, native result window or OS clipboard is accessed.
 * Run: node_modules/.bin/electron tests/workflow-reference-options.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const { configurePrint, configureCompute, configureRole, outputOptions, insertionOptions, configureTemplateRefs, configureFilePath } = require('../src/main/engine');
const renderer = path.resolve(__dirname, '../src/renderer');
const screenshotRoot = process.env.YAAM_TEST_SCREENSHOTS || (process.platform === 'darwin' ? '/tmp' : os.tmpdir());
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-reference-ui-'));
app.setPath('userData', path.join(scratch, 'data'));
app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const base = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const start = base.indexOf('function mocks() {'), end = base.indexOf('\nfunction page(script)', start);
assert.ok(start >= 0 && end > start);
const workflow = fs.readFileSync(path.join(renderer, 'js/workflow.js'), 'utf8');
const hook = workflow.lastIndexOf('\n}');
assert.ok(hook > workflow.indexOf('function collectWorkflow'));
const instrumented = workflow.slice(0, hook) + `\n  fixture.workflow={collect:collectWorkflow,find:findNodeByName,select:selectAgent,open:openSettingsFor,save:saveProjectShortcut,saveDirect:saveProject,copy:copyAgents,paste:pasteClipboard,remove:removeAgentNodes,position:setNodePosition,clear:clearSelection,path:workflowRunPath,runDialog:openRunDialog,test:testExecuteAgent,hideMenus,deleteMessage:deleteConfirmMessage,saveAgent:saveAgentSettings,poll:pollWorkflowRuns,applyRoles:applyRunRoles,savePrint:savePrintSettings,saveCompute:saveComputeSettings,saveWrite:saveWriteSettings,openPrint:openPrintCreateDialog,confirmPrint:confirmPrintCreate,openCompute:openComputeCreateDialog,confirmCompute:confirmComputeCreate,setGraph:items=>{edges=items.map(edge=>({fromName:edge.from.name,fromPin:edge.from.pin,toName:edge.to.name,toPin:edge.to.pin}));renderEdges();},close:closeAllModuleSettings};\n` + workflow.slice(hook);
let win, persistedProject = null, total = 0;
const failures = [];
const page = async script => {
  const result = await win.webContents.executeJavaScript(`(async()=>{try{return await eval(${JSON.stringify(script)})}catch(error){return{__fixtureError:error.stack||String(error)}}})()`, true);
  if (result?.__fixtureError) throw new Error(result.__fixtureError);
  return result;
};
async function test(name, run) {
  total++;
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push({ name, message: error.message }); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}
function setup(defaults) {
  document.addEventListener("DOMContentLoaded", () => document.getElementById("nav-workflow").click());
  YAAM.copyWorkflow = data => fixtureEdits.copy(data);
  YAAM.pasteWorkflow = data => fixtureEdits.paste(data);
  fixture.errorDetails = [];
  window.addEventListener('unhandledrejection', event => fixture.errorDetails.push(event.reason?.stack || String(event.reason)));
  fixture.language = 'it'; fixture.projectSaves = []; fixture.nodeRuns = []; fixture.workflowRuns = [];
  fixture.runs=[];fixture.configCalls=[];fixture.holds=[];fixture.holdKind='';
  fixture.edge=(from,to,fromPin='bottom',toPin='top')=>({from:{name:from,pin:fromPin},to:{name:to,pin:toPin}});
  const sequence=['__start__','Text1','Number1','Color1','Boolean1','ComputeSeed','DynamicAgent','PrintSeed','WriteSeed','Text2','Number2','Color2','Boolean2','__stop__'];
  fixture.seed={agents:[
    ...[1,2,9].flatMap(index=>[
      {type:'text',name:'Text'+index,x:80,y:90+index*50,text:'Reviewer',textIndex:index},
      {type:'number',name:'Number'+index,x:260,y:90+index*50,value:'2',numberIndex:index},
      {type:'color',name:'Color'+index,x:440,y:90+index*50,value:'#123456',colorIndex:index},
      {type:'boolean',name:'Boolean'+index,x:620,y:90+index*50,value:'true',booleanIndex:index},
    ]),
    {type:'compute',name:'ComputeSeed',x:260,y:330,left:'{{number_1_out}}',operator:'+',right:'{{number_1_out}}',computeIndex:1},
    {type:'llm',name:'DynamicAgent',x:440,y:330,role:'Dynamic',roleValue:'{{text_1_out}}',roleColor:'{{color_1_out}}',provider:'openai',model:'fixture',preamble:'Body'},
    {type:'print',name:'PrintSeed',x:620,y:330,source:'{{compute_1_out}}',asyncPrint:'{{boolean_1_out}}'},
    {type:'write',name:'WriteSeed',x:80,y:400,path:'/offline/out.txt',source:'{{color_1_out}}'},
    {type:'parallel',name:'Parallel',x:800,y:140,ways:2},
    {type:'merge',name:'Merge',x:800,y:400,ways:2},
  ],startPoint:{x:24,y:30},stopPoint:{x:800,y:650},edges:sequence.slice(1).map((name,index)=>fixture.edge(sequence[index],name)),view:{x:0,y:0,zoom:1}};
  fixture.originalEdges=JSON.parse(JSON.stringify(fixture.seed.edges));
  YAAM.getI18nSync = () => ({ language: fixture.language, translations: {
    ...(fixture.language === 'it' ? { Review: 'Revisione', 'You are an agent of type {role}.': 'Sei un agente di tipo {role}.', Cancel: 'Annulla', Create: 'Crea', Settings: 'Impostazioni', Save: 'Salva', 'Saved.': 'Salvato.', Close: 'Chiudi', Add: 'Aggiungi', Text: 'Testo', Number: 'Numero', Usage: 'Utilizzo', 'LLM Agent': 'Agente LLM', 'Write file': 'Scrivi file', 'Open file': 'Apri file', 'Evaluate Expression': 'Valuta espressione', 'Use this tag in other modules to insert this text.': 'Usa questo tag negli altri moduli per inserire questo testo.', 'Loading...': 'Caricamento...', 'Output reference': 'Riferimento output', 'Test Execution': 'Esecuzione di prova' } : {}),
    ...(defaults[fixture.language] || {}),
  }, languages: [] });
  YAAM.getProject = async () => ({ ok: true, root: '/offline/role-project', workflow: await fixtureProject.load() || fixture.seed });
  YAAM.saveProject = async value => { fixture.projectSaves.push(JSON.parse(JSON.stringify(value))); await fixtureProject.save(value); return { ok: true }; };
  YAAM.listRuns = async () => ({ ok: true, runs: fixture.runs });
  YAAM.listKnowledgeBase = async () => ({ ok: true, resources: [] });
  YAAM.listShells = async () => ({ ok: true, default: 'fixture', shells: [{ id: 'fixture', name: 'Offline shell' }] });
  YAAM.listProviderModels = async () => ({ ok: true, models: [], efforts: [] });
  YAAM.getUsage = async () => ({ ok: true, providers: [] });
  YAAM.setProjectDirty = () => {};
  YAAM.runNode = async name => { fixture.nodeRuns.push(name); return { ok: true, output: 'fixture' }; };
  YAAM.runWorkflow = async (id, color) => { fixture.workflowRuns.push({ id, color }); return { ok: true }; };
  YAAM.onEngineChunk = () => () => {};
  fixture.authority=async(kind,args)=>{
    fixture.configCalls.push({kind,args:JSON.parse(JSON.stringify(args))});
    const hold=fixture.holdKind===kind;if(hold)fixture.holdKind='';
    const result=await fixtureAuthority[kind](...args);
    if(hold)return new Promise(resolve=>fixture.holds.push(()=>resolve(result)));
    return result;
  };
  YAAM.configurePrint=(...args)=>fixture.authority('print',args);
  YAAM.configureCompute=(...args)=>fixture.authority('compute',args);
  YAAM.configureRole=(...args)=>fixture.authority('role',args);
  YAAM.configureTemplateRefs=(...args)=>fixture.authority('template',args);
  YAAM.configureFilePath=(...args)=>fixture.authority('filepath',args);
  YAAM.outputOptions=(...args)=>fixture.authority('output',args);
  YAAM.insertionOptions=(...args)=>fixture.authority('insert',args);
  fixture.node=name=>fixture.workflow.find(name||'PrintSeed');
  fixture.field=(id,value)=>{const el=document.getElementById(id);if(el.tagName==='SELECT'&&value&&![...el.options].some(o=>o.value===value)){const option=document.createElement('option');option.value=value;option.textContent=value;el.append(option);}el.value=value;el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));};
  fixture.options=id=>[...document.getElementById(id).options].map(o=>o.value);
  fixture.idle=id=>fixture.until(()=>!document.getElementById(id).hasAttribute('aria-busy'));
  fixture.graph=items=>fixture.workflow.setGraph(items);
  fixture.reset=()=>{fixture.workflow.close();fixture.graph(fixture.originalEdges);};
  fixture.release=()=>{fixture.holdKind='';for(const release of fixture.holds.splice(0))release();};
  fixture.selected=()=>[...document.querySelectorAll('.workflow-node.is-selected')];

}
async function main() {
  await app.whenReady();
  ipcMain.handle('fixture:print-config', (_event, ...args) => configurePrint(...args));
  ipcMain.handle('fixture:compute-config', (_event, ...args) => configureCompute(...args));
  ipcMain.handle('fixture:role-config', (_event, ...args) => configureRole(...args));
  ipcMain.handle('fixture:output-config', (_event, ...args) => outputOptions(...args));
  ipcMain.handle('fixture:insert-config', (_event, ...args) => insertionOptions(...args));
  ipcMain.handle('fixture:template-config', (_event, ...args) => configureTemplateRefs(...args));
  ipcMain.handle('fixture:filepath-config', (_event, ...args) => configureFilePath(...args));
  ipcMain.handle('fixture:project-load', () => persistedProject);
  ipcMain.handle('fixture:project-save', (_event, value) => { persistedProject = value; return true; });
  const preload = path.join(scratch, 'preload.cjs');
  const editsPreload = require('./workflow-edit-fixture.cjs')(ipcMain);
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');${editsPreload}contextBridge.exposeInMainWorld('fixtureAuthority',{print:(...args)=>ipcRenderer.invoke('fixture:print-config',...args),compute:(...args)=>ipcRenderer.invoke('fixture:compute-config',...args),role:(...args)=>ipcRenderer.invoke('fixture:role-config',...args),output:(...args)=>ipcRenderer.invoke('fixture:output-config',...args),insert:(...args)=>ipcRenderer.invoke('fixture:insert-config',...args),template:(...args)=>ipcRenderer.invoke('fixture:template-config',...args),filepath:(...args)=>ipcRenderer.invoke('fixture:filepath-config',...args)});contextBridge.exposeInMainWorld('fixtureProject',{load:()=>ipcRenderer.invoke('fixture:project-load'),save:value=>ipcRenderer.invoke('fixture:project-save',value)});`);
  win = new BrowserWindow({ width: 1360, height: 900, useContentSize: true, show: false,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: 'reference-workflow-' + Date.now() } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, done) => done({ cancel: true }));
  let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8');
  html = html.replace('<script src="js/workflow.js"></script>', () => '<script>' + instrumented + '</script>');
  html = html.replace('<head>', () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${base.slice(start, end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll('<', '\\u003c')});</script>`);
  const filename = path.join(scratch, 'fixture.html'); fs.writeFileSync(filename, html); await win.loadFile(filename);
  await page('fixture.until(()=>fixture.workflow&&fixture.node())');
  assert.deepEqual(await page('fixture.errorDetails.length?fixture.errorDetails:fixture.data.errors'), [], 'workflow initialization');

  await test('Write lists only completed upstream outputs and never offers future/disconnected producers',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node('WriteSeed'));return{options:fixture.options('write-settings-source'),value:document.getElementById('write-settings-source').value,call:fixture.configCalls.at(-1)}})()`);
    assert.deepEqual(r.options,['{{text_1_out}}','{{number_1_out}}','{{color_1_out}}','{{boolean_1_out}}','{{compute_1_out}}','{{DynamicAgent_out}}']);assert.equal(r.value,'{{color_1_out}}');assert.equal(r.call.args[1],'WriteSeed');
  });
  await test('Print sources and Async print use the same consumer context with their respective type filters',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node());return{options:fixture.options('print-settings-source'),async:fixture.options('print-settings-async'),call:fixture.configCalls.at(-1)}})()`);
    assert.ok(r.options.includes('{{compute_1_out}}'));assert.ok(!r.options.some(x=>/_(2|9)_out/.test(x)));assert.deepEqual(r.async,['false','true','{{boolean_1_out}}']);assert.equal(r.call.args[3],'PrintSeed');
  });
  await test('Compute offers earlier numeric outputs but excludes itself, later values and disconnected values',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node('ComputeSeed'));return{left:fixture.options('compute-settings-left'),right:fixture.options('compute-settings-right'),operator:fixture.options('compute-settings-operator')}})()`);
    assert.deepEqual(r.left,['{{number_1_out}}']);assert.deepEqual(r.right,r.left);assert.deepEqual(r.operator,['+','-','*','/','^','%','{{text_1_out}}']);
  });
  await test('Dynamic role offers only guaranteed earlier Text and Color outputs',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node('DynamicAgent'));return{text:fixture.options('agent-role-text-source'),color:fixture.options('agent-role-color-source')}})()`);
    assert.deepEqual(r.text,['{{text_1_out}}']);assert.deepEqual(r.color,['{{color_1_out}}']);
  });
  await test('invalid stored references are never appended as fallback options in any selector',async()=>{
    const r=await page(`(async()=>{const rows=[];for(const [name,field,bad,id]of[['WriteSeed','source','{{text_9_out}}','write-settings-source'],['PrintSeed','source','{{text_2_out}}','print-settings-source'],['ComputeSeed','left','{{number_9_out}}','compute-settings-left'],['DynamicAgent','roleValue','{{text_9_out}}','agent-role-text-source']]){const node=fixture.node(name),old=node.dataset[field];node.dataset[field]=bad;await fixture.workflow.open(node);rows.push({value:document.getElementById(id).value,options:fixture.options(id)});node.dataset[field]=old;}return rows})()`);
    for(const row of r){assert.equal(row.value,'');assert.ok(!row.options.some(x=>/_9_out|_2_out/.test(x)));}
  });
  await test('disconnecting and reconnecting the flow refreshes an open sidebar while preserving its unsaved path',async()=>{
    // The path select is disabled while its options load: choose only once it is ready, as a user can.
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node('WriteSeed'));await fixture.idle('write-settings-path');fixture.field('write-settings-path','/offline/pending.txt');fixture.graph(fixture.originalEdges.filter(e=>e.from.name!=='ComputeSeed'));await fixture.idle('write-settings-source');await new Promise(requestAnimationFrame);await fixture.idle('write-settings-source');const broken={options:fixture.options('write-settings-source'),path:document.getElementById('write-settings-path').value,error:document.getElementById('write-settings-error').textContent};fixture.graph(fixture.originalEdges);await new Promise(requestAnimationFrame);await fixture.idle('write-settings-source');const restored=fixture.options('write-settings-source');const saved=await fixture.workflow.saveWrite();return{broken,restored,saved,path:fixture.node('WriteSeed').dataset.path}})()`);
    assert.deepEqual(r.broken.options,[]);assert.equal(r.broken.path,'/offline/pending.txt');assert.ok(r.broken.error);assert.ok(r.restored.includes('{{color_1_out}}'));assert.equal(r.saved,true);assert.equal(r.path,'/offline/pending.txt');
  });
  await test('parallel branches exclude sibling outputs before merge and include both sides after the barrier',async()=>{
    const r=await page(`(async()=>{fixture.reset();const e=fixture.edge;fixture.graph([e('__start__','Text1'),e('Text1','Parallel'),e('Parallel','Number1','out1'),e('Parallel','Color1','out2'),e('Number1','PrintSeed'),e('PrintSeed','Merge','bottom','in1'),e('Color1','Merge','bottom','in2'),e('Merge','WriteSeed'),e('WriteSeed','__stop__')]);await fixture.workflow.open(fixture.node());await fixture.idle('print-settings-source');const branch=fixture.options('print-settings-source');await fixture.workflow.open(fixture.node('WriteSeed'));await fixture.idle('write-settings-source');const merged=fixture.options('write-settings-source');fixture.reset();return{branch,merged}})()`);
    assert.deepEqual(r.branch,['{{text_1_out}}','{{number_1_out}}']);assert.ok(r.merged.includes('{{number_1_out}}'));assert.ok(r.merged.includes('{{color_1_out}}'));assert.ok(r.merged.includes('{{text_1_out}}'));assert.ok(!r.merged.some(x=>/_(2|9)_out/.test(x)));
  });
  await test('malformed or cyclic flow yields no unfiltered reference fallback',async()=>{
    const r=await page(`(async()=>{fixture.reset();fixture.graph([...fixture.originalEdges,fixture.edge('WriteSeed','Number1')]);await fixture.workflow.open(fixture.node('WriteSeed'));await fixture.idle('write-settings-source');const options=fixture.options('write-settings-source'),error=document.getElementById('write-settings-error').textContent;fixture.reset();return{options,error}})()`);
    assert.deepEqual(r.options,[]);assert.ok(r.error);
  });
  await test('late catalog responses cannot restore stale options after a graph edit',async()=>{
    const r=await page(`(async()=>{fixture.holdKind='output';const opening=fixture.workflow.open(fixture.node('WriteSeed'));await fixture.until(()=>fixture.holds.length===1);fixture.graph(fixture.originalEdges.filter(e=>e.from.name!=='ComputeSeed'));await new Promise(requestAnimationFrame);await fixture.idle('write-settings-source');const current=fixture.options('write-settings-source');fixture.release();await opening;const after=fixture.options('write-settings-source');fixture.reset();return{current,after}})()`);
    assert.deepEqual(r.current,[]);assert.deepEqual(r.after,[]);
  });
  await test('saving a now-unavailable source is rejected atomically without changing the path',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node('WriteSeed'));const old=fixture.node('WriteSeed').dataset.path;fixture.field('write-settings-path','/must-not-commit');fixture.holdKind='output';const saving=fixture.workflow.saveWrite();await fixture.until(()=>fixture.holds.length===1);fixture.graph(fixture.originalEdges.filter(e=>e.from.name!=='ComputeSeed'));fixture.release();const ok=await saving;const path=fixture.node('WriteSeed').dataset.path;fixture.reset();return{ok,old,path}})()`);
    assert.equal(r.ok,false);assert.equal(r.path,r.old);
  });
  await test('Print creation uses the output selector and does not splice a connection',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.openPrint();await fixture.idle('print-create-source');const connection=document.getElementById('print-create-connection');const options=fixture.options('print-create-source');const asyncOptions=fixture.options('print-create-async');document.getElementById('print-create-source').value='{{number_1_out}}';document.getElementById('print-create-async').value='true';const before=fixture.workflow.collect();await fixture.workflow.confirmPrint();const after=fixture.workflow.collect();const created=after.agents.find(n=>!before.agents.some(x=>x.name===n.name));return{hasConnection:!!connection,options,asyncOptions,created,edges:after.edges.length,beforeEdges:before.edges.length}})()`);
    assert.equal(r.hasConnection,false);
    assert.ok(r.options.includes('{{number_1_out}}'));
    assert.ok(r.options.includes('{{text_1_out}}'));
    assert.ok(r.options.includes('{{color_1_out}}'));
    assert.ok(r.options.includes('{{boolean_1_out}}'));
    assert.ok(r.options.includes('{{compute_1_out}}'));
    assert.ok(r.options.includes('{{DynamicAgent_out}}'));
    assert.ok(!r.options.some(x=>/open_file_|evaluate_/.test(x)));
    assert.ok(r.asyncOptions.includes('false'));
    assert.ok(r.asyncOptions.includes('true'));
    assert.ok(r.asyncOptions.includes('{{boolean_1_out}}'));
    assert.equal(r.created.type,'print');
    assert.equal(r.created.source,'{{number_1_out}}');
    assert.equal(r.created.asyncPrint,'true');
    assert.equal(r.edges,r.beforeEdges);
    await page('fixture.reset()');
  });
  await test('moving a module updates edge geometry without replacing SVG paths or refreshing catalogs',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node());await fixture.idle('print-settings-source');const node=fixture.node();const origin={x:Number(node.dataset.x),y:Number(node.dataset.y)};const layer=document.getElementById('workflow-edges');const before=[...layer.querySelectorAll('path.workflow-edge:not(.is-preview)')];const beforeD=before.map(p=>p.getAttribute('d'));const calls=fixture.configCalls.length;fixture.workflow.position(node,origin.x+48,origin.y+36);const after=[...layer.querySelectorAll('path.workflow-edge:not(.is-preview)')];const result={same:before.length===after.length&&before.length>0&&before.every((p,i)=>p===after[i]),changed:beforeD.some((d,i)=>d!==after[i].getAttribute('d')),catalogs:fixture.configCalls.length-calls};fixture.workflow.position(node,origin.x,origin.y);return result})()`);
    assert.equal(r.same,true);
    assert.equal(r.changed,true);
    assert.equal(r.catalogs,0);
    await page('fixture.reset()');
  });
  await test('Print settings of a wired module not on the Start path still list ancestor outputs',async()=>{
    const r=await page(`(async()=>{fixture.reset();const e=fixture.edge;fixture.graph([e('__start__','Color1'),e('Color1','Number1'),e('Text1','Boolean1'),e('Boolean1','ComputeSeed'),e('ComputeSeed','PrintSeed'),e('PrintSeed','__stop__')]);await fixture.workflow.open(fixture.node());await fixture.idle('print-settings-source');return{options:fixture.options('print-settings-source'),asyncOptions:fixture.options('print-settings-async'),source:document.getElementById('print-settings-source').value,asyncPrint:document.getElementById('print-settings-async').value,error:document.getElementById('print-settings-error').textContent,disabled:document.getElementById('print-settings-save').disabled}})()`);
    assert.deepEqual(r.options,['{{text_1_out}}','{{boolean_1_out}}','{{compute_1_out}}']);
    // Async print follows engine/refs.py selector_available_values (see
    // tests/test_print_config.py): off the Start path it also offers unique
    // Boolean producers that are not downstream of Print.
    assert.deepEqual(r.asyncOptions,['false','true','{{boolean_1_out}}','{{boolean_2_out}}','{{boolean_9_out}}']);
    assert.equal(r.source,'{{compute_1_out}}');
    assert.equal(r.asyncPrint,'{{boolean_1_out}}');
    assert.equal(r.error,'');
    assert.equal(r.disabled,false);
    await page('fixture.reset()');
  });
  await test('Compute creation offers only positions with available numeric inputs and rewires its selected edge',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.openCompute();const offered=fixture.options('compute-create-connection').map(JSON.parse);const option=[...document.getElementById('compute-create-connection').options].find(o=>JSON.parse(o.value).from.name==='Number1');fixture.field('compute-create-connection',option.value);await fixture.idle('compute-create-left');const choices=fixture.options('compute-create-left'),before=fixture.workflow.collect();await fixture.workflow.confirmCompute();const after=fixture.workflow.collect(),created=after.agents.find(n=>!before.agents.some(x=>x.name===n.name));return{offered,choices,created,edges:after.edges}})()`);
    assert.ok(!r.offered.some(e=>['__start__','Text1'].includes(e.from.name)));assert.deepEqual(r.choices,['{{number_1_out}}']);assert.equal(r.created.type,'compute');assert.equal(r.created.left,'{{number_1_out}}');assert.equal(r.created.right,'{{number_1_out}}');assert.ok(r.edges.some(e=>e.to.name===r.created.name&&e.from.name==='Number1'));
    await page('fixture.reset()');
  });
  await test('unwired flow still lists Print canvas outputs but Compute cannot insert',async()=>{
    const r=await page(`(async()=>{fixture.graph([]);await fixture.workflow.openCompute();await fixture.idle('compute-create-connection');const compute={options:fixture.options('compute-create-connection').filter(Boolean),disabled:document.getElementById('compute-create-confirm').disabled,error:document.getElementById('compute-create-error').textContent};document.getElementById('compute-create-dialog').close();await fixture.workflow.openPrint();await fixture.idle('print-create-source');const print={options:fixture.options('print-create-source'),disabled:document.getElementById('print-create-confirm').disabled,error:document.getElementById('print-create-error').textContent};document.getElementById('print-create-dialog').close();fixture.reset();return{compute,print}})()`);
    assert.deepEqual(r.compute.options,[]);assert.equal(r.compute.disabled,true);assert.ok(r.compute.error);
    assert.ok(r.print.options.includes('{{number_1_out}}'));assert.equal(r.print.disabled,false);assert.equal(r.print.error,'');
  });
  await test('a forged Print source cannot create a module',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.openPrint();await fixture.idle('print-create-source');const select=document.getElementById('print-create-source');const option=document.createElement('option');option.value='{{gone_1_out}}';select.append(option);select.value=option.value;select.dispatchEvent(new Event('change',{bubbles:true}));const count=fixture.workflow.collect().agents.length;fixture.holdKind='print';const creating=fixture.workflow.confirmPrint();await fixture.until(()=>fixture.holds.length===1);fixture.release();await creating;await new Promise(requestAnimationFrame);const after=fixture.workflow.collect().agents.length;const error=document.getElementById('print-create-error').textContent;document.getElementById('print-create-dialog').close();fixture.reset();return{count,after,error,open:document.getElementById('print-create-dialog').open}})()`);
    assert.equal(r.after,r.count);assert.ok(r.error);
  });
  await test('copy/paste keeps remapped draft references while unconnected copied consumers offer no references',async()=>{
    const r=await page(`(async()=>{fixture.reset();await fixture.workflow.copy(['Number1','ComputeSeed','PrintSeed'].map(fixture.node));await fixture.workflow.paste();const copied=fixture.workflow.collect().agents.filter(n=>fixture.selected().some(el=>el.dataset.name===n.name));const number=copied.find(n=>n.type==='number'),compute=copied.find(n=>n.type==='compute'),print=copied.find(n=>n.type==='print');await fixture.workflow.open(fixture.node(compute.name));const options=fixture.options('compute-settings-left');return{number,compute,print,options}})()`);
    assert.equal(r.compute.left,`{{number_${r.number.numberIndex}_out}}`);assert.equal(r.print.source,`{{compute_${r.compute.computeIndex}_out}}`);assert.deepEqual(r.options,[]);
  });
  await test('Dynamic selectors refresh when a previously disconnected producer moves onto the execution path',async()=>{
    const r=await page(`(async()=>{fixture.reset();await fixture.workflow.open(fixture.node('DynamicAgent'));const redirected=fixture.originalEdges.filter(e=>e.from.name!=='__start__'&&e.from.name!=='Text1');redirected.push(fixture.edge('__start__','Text9'),fixture.edge('Text9','Number1'));fixture.graph(redirected);await new Promise(requestAnimationFrame);await fixture.idle('agent-role-text-source');const text=fixture.options('agent-role-text-source'),color=fixture.options('agent-role-color-source'),selected=document.getElementById('agent-role-text-source').value;const saved=await fixture.workflow.saveAgent();fixture.reset();return{text,color,selected,saved}})()`);
    assert.deepEqual(r.text,['{{text_9_out}}']);assert.deepEqual(r.color,['{{color_1_out}}']);assert.equal(r.selected,'');assert.equal(r.saved,false);
  });
  await test('canceling a pending creation catalog and reopening does not inherit old output selections',async()=>{
    const r=await page(`(async()=>{fixture.reset();await fixture.workflow.openPrint();fixture.holdKind='print';fixture.graph([...fixture.originalEdges].reverse());await fixture.until(()=>fixture.holds.length===1);document.getElementById('print-create-dialog').close();await fixture.workflow.openPrint();fixture.release();await new Promise(requestAnimationFrame);await fixture.idle('print-create-source');const result={options:fixture.options('print-create-source'),selected:document.getElementById('print-create-source').value,disabled:document.getElementById('print-create-confirm').disabled};document.getElementById('print-create-dialog').close();fixture.reset();return result})()`);
    assert.ok(r.options.includes('{{number_1_out}}'));assert.ok(r.options.includes('{{text_1_out}}'));assert.ok(r.selected);assert.equal(r.disabled,false);
  });
  await test('Custom roles remain editable without any connected flow',async()=>{
    const r=await page(`(async()=>{fixture.workflow.close();fixture.graph([]);await fixture.workflow.open(fixture.node('DynamicAgent'));document.querySelector('#agent-role-menu [data-role="Custom"]').click();fixture.field('agent-role-value','Offline reviewer');fixture.field('agent-role-color','#123456');const ok=await fixture.workflow.saveAgent();fixture.reset();return{ok,role:fixture.node('DynamicAgent').dataset.role}})()`);
    assert.equal(r.ok,true);assert.equal(r.role,'Custom');
  });
  await test('reference selectors retain type colors and compact layout in both themes',async()=>{
    for(const theme of ['light','dark']){
      await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await fixture.workflow.open(fixture.node());document.getElementById('print-settings').style.width='320px';await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);})()`);
      const r=await page(`(()=>{const select=document.getElementById('print-settings-source');return{number:[...select.options].some(o=>o.value==='{{number_1_out}}'&&o.classList.contains('number-output-option')),color:[...select.options].some(o=>o.value==='{{color_1_out}}'&&o.classList.contains('color-output-option')),overflow:select.getBoundingClientRect().right>document.getElementById('print-settings').getBoundingClientRect().right}})()`);
      assert.equal(r.number,true);assert.equal(r.color,true);assert.equal(r.overflow,false);fs.writeFileSync(path.join(screenshotRoot,`YAAM-workflow-reference-${theme}.png`),(await win.webContents.capturePage()).toPNG());
    }
  });
  assert.deepEqual(await page('fixture.errorDetails'),[]);
  process.stdout.write(`RESULT ${total-failures.length}/${total} PASS\n`);if(failures.length)throw new Error(JSON.stringify(failures));
}
main().then(()=>{win?.destroy();fs.rmSync(scratch,{recursive:true,force:true});app.exit(0);}).catch(error=>{process.stderr.write(error.stack+'\n');win?.destroy();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1);});
