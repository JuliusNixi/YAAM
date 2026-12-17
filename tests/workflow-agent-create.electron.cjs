/* Offline agent creation integration with the real renderer and Python catalogs.
 * No user project, provider, native result window or OS clipboard is accessed.
 * Run: node_modules/.bin/electron tests/workflow-agent-create.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const { configurePrint, configureCompute, configureRole, configureAgent, configureTemplateRefs } = require('../src/main/engine');
const renderer = path.resolve(__dirname, '../src/renderer');
const scratch = fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), 'YAAM-agent-create-ui-'));
const screenshotRoot = scratch;
app.setPath('userData', path.join(scratch, 'data'));
app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const base = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const start = base.indexOf('function mocks() {'), end = base.indexOf('\nfunction page(script)', start);
assert.ok(start >= 0 && end > start);
const workflow = fs.readFileSync(path.join(renderer, 'js/workflow.js'), 'utf8');
const hook = workflow.lastIndexOf('\n}');
assert.ok(hook > workflow.indexOf('function collectWorkflow'));
const instrumented = workflow.slice(0, hook) + `\n  fixture.workflow={collect:collectWorkflow,find:findNodeByName,select:selectAgent,open:openSettingsFor,save:saveProjectShortcut,saveDirect:saveProject,copy:copyAgents,paste:pasteClipboard,remove:removeAgentNodes,position:setNodePosition,clear:clearSelection,path:workflowRunPath,runDialog:openRunDialog,test:testExecuteAgent,hideMenus,deleteMessage:deleteConfirmMessage,saveAgent:saveAgentSettings,poll:pollWorkflowRuns,applyRoles:applyRunRoles,create:confirmAgentCreate,add:addAgent,setSpawn:(x,y)=>{spawnX=x;spawnY=y;}};\n` + workflow.slice(hook);
let win, persistedProject = null, total = 0;
const failures = [];
const catalogs = {
  qwen:{ok:true,defaultModel:'q-default',models:[{id:'q-default',label:'Qwen native default',efforts:['default','none'],defaultEffort:'default'}],efforts:[]},
  antigravity:{ok:true,defaultModel:'a-high',models:[{id:'a-high',label:'Antigravity high',efforts:['high'],defaultEffort:'high'},{id:'a-default',label:'Antigravity native default',efforts:['default'],defaultEffort:'default'}],efforts:[]},
  openai:{ok:true,defaultModel:'o1',models:[{id:'o1',label:'OpenAI One',defaultEffort:'high',efforts:['low','high']},{id:'o2',label:'OpenAI Two',efforts:['xhigh']},{id:'oEmpty',efforts:[]},{id:'oGlobal'}],efforts:['minimal','medium']},
  claude:{ok:true,defaultModel:'c1',models:[{id:'c1',label:'Claude One',defaultEffort:'max',efforts:['medium','max']}],efforts:['medium','high']},
  grok:{ok:true,defaultModel:'g1',models:[{id:'g1',label:'Grok One',efforts:['low','high']}],efforts:['low','high']},
};
let providers=['openai','claude','grok'];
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
  fixture.connected=['openai','claude','grok'];fixture.runs=[];fixture.catalogCalls=[];fixture.heldCatalogs=[];fixture.holdCatalog=[];fixture.catalogFailure=null;fixture.catalogOverride=null;fixture.validationCalls=[];fixture.heldValidations=[];fixture.holdValidation=false;
  fixture.seed={agents:[
    {type:'llm',name:'LegacyBlank',x:50,y:70,role:'Unassigned',provider:'',model:'',effort:'',preamble:''},
    {type:'llm',name:'Configured',x:270,y:70,role:'Review',provider:'openai',model:'o1',effort:'high',preamble:'Existing prompt'},
    {type:'text',name:'Text',x:50,y:260,text:'Reviewer',textIndex:1},
    {type:'color',name:'Color',x:270,y:260,value:'#123456',colorIndex:1},
  ],edges:[],startPoint:null,stopPoint:null,view:{x:0,y:0,zoom:1}};
  YAAM.getI18nSync = () => ({ language: fixture.language, translations: {
    ...(fixture.language === 'it' ? { 'Agent name':'Nome agente',Model:'Modello',Effort:'Sforzo',Role:'Ruolo',Preamble:'Preambolo','Include name':'Includi nome','Include role':'Includi ruolo',Review: 'Revisione', 'You are an agent of type {role}.': 'Sei un agente di tipo {role}.', Cancel: 'Annulla', Create: 'Crea', Settings: 'Impostazioni', Save: 'Salva', 'Saved.': 'Salvato.', Close: 'Chiudi', Add: 'Aggiungi', Text: 'Testo', Number: 'Numero', Usage: 'Utilizzo', 'LLM Agent': 'Agente LLM', 'Write file': 'Scrivi file', 'Open file': 'Apri file', 'Evaluate Expression': 'Valuta espressione', 'Use this tag in other modules to insert this text.': 'Usa questo tag negli altri moduli per inserire questo testo.', 'Loading...': 'Caricamento...', 'Output reference': 'Riferimento output', 'Test Execution': 'Esecuzione di prova' } : {}),
    ...(defaults[fixture.language] || {}),
  }, languages: [] });
  YAAM.getProject = async () => ({ ok: true, root: '/offline/create-project', workflow: await fixtureProject.load() || fixture.seed });
  YAAM.saveProject = async value => { fixture.projectSaves.push(JSON.parse(JSON.stringify(value))); await fixtureProject.save(value); return { ok: true }; };
  YAAM.listRuns = async () => ({ ok: true, runs: fixture.runs });
  YAAM.listKnowledgeBase = async () => ({ ok: true, resources: [] });
  YAAM.listShells = async () => ({ ok: true, default: 'fixture', shells: [{ id: 'fixture', name: 'Offline shell' }] });
  YAAM.getSettingsSync=()=>({theme:fixture.theme||'light',connectors:Object.fromEntries(fixture.connected.map(provider=>[provider,'connected']))});
  YAAM.listProviderModels=async provider=>{
    fixture.catalogCalls.push(provider);
    if(fixture.catalogFailure==='throw')throw new Error('offline failure');
    if(fixture.catalogFailure)return{ok:false,errorKey:'Could not load models.'};
    const result=fixture.catalogOverride||await fixtureAuthority.catalog(provider);
    if(fixture.holdCatalog.includes(provider))return new Promise(resolve=>fixture.heldCatalogs.push({provider,resolve:()=>resolve(result)}));
    return result;
  };
  YAAM.configureAgent=async(...args)=>{
    fixture.validationCalls.push(JSON.parse(JSON.stringify(args)));
    const result=await fixtureAuthority.create(...args);
    if(fixture.holdValidation)return new Promise(resolve=>fixture.heldValidations.push(()=>resolve(result)));
    return result;
  };
  YAAM.getUsage = async () => ({ ok: true, providers: [] });
  YAAM.configurePrint = (...args) => fixtureAuthority.print(...args);
  YAAM.configureCompute = (...args) => fixtureAuthority.compute(...args);
  YAAM.setProjectDirty = () => {};
  YAAM.runNode = async name => { fixture.nodeRuns.push(name); return { ok: true, output: 'fixture' }; };
  YAAM.runWorkflow = async (id, color) => { fixture.workflowRuns.push({ id, color }); return { ok: true }; };
  YAAM.onEngineChunk = () => () => {};
  YAAM.configureRole=(...args)=>fixtureAuthority.role(...args);
  YAAM.configureTemplateRefs=(...args)=>fixtureAuthority.templates(...args);
  fixture.node=name=>fixture.workflow.find(name||'LegacyBlank');
  fixture.field=(id,value)=>{const el=document.getElementById(id);el.value=value;el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));};
  fixture.open=(name='NewAgent')=>{document.getElementById('add-llm-agent').click();fixture.field('agent-name-input',name);};
  fixture.provider=async value=>{fixture.field('agent-create-provider',value);await fixture.until(()=>!document.getElementById('agent-create-model').disabled||document.getElementById('agent-create-retry').checkVisibility());};
  fixture.state=()=>({open:document.getElementById('agent-name-dialog').open,name:document.getElementById('agent-name-input').value,provider:document.getElementById('agent-create-provider').value,model:document.getElementById('agent-create-model').value,effort:document.getElementById('agent-create-effort').value,disabled:document.getElementById('agent-name-confirm').disabled,status:document.getElementById('agent-create-status').textContent,error:document.getElementById('agent-name-error').textContent});
  fixture.close=()=>document.getElementById('agent-name-dialog').close();
  fixture.releaseValidation=()=>{fixture.holdValidation=false;for(const resolve of fixture.heldValidations.splice(0))resolve();};

}
async function main() {
  await app.whenReady();
  ipcMain.handle('fixture:print-config', (_event, ...args) => configurePrint(...args));
  ipcMain.handle('fixture:compute-config', (_event, ...args) => configureCompute(...args));
  ipcMain.handle('fixture:template-refs', (_event, ...args) => configureTemplateRefs(...args));
  ipcMain.handle('fixture:role-config', (_event, ...args) => configureRole(...args));
  ipcMain.handle('fixture:create-config',(_event,workflow,config)=>configureAgent(workflow,config,catalogs[config?.provider],providers));
  ipcMain.handle('fixture:catalog',(_event,provider)=>catalogs[provider]);
  ipcMain.handle('fixture:catalog-set',(_event,provider,value)=>{catalogs[provider]=value;return true;});
  ipcMain.handle('fixture:providers-set',(_event,value)=>{providers=value;return true;});
  ipcMain.handle('fixture:project-load', () => persistedProject);
  ipcMain.handle('fixture:project-save', (_event, value) => { persistedProject = value; return true; });
  const preload = path.join(scratch, 'preload.cjs');
  const editsPreload = require('./workflow-edit-fixture.cjs')(ipcMain);
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');${editsPreload}contextBridge.exposeInMainWorld('fixtureAuthority',{templates:(...args)=>ipcRenderer.invoke('fixture:template-refs',...args),print:(...args)=>ipcRenderer.invoke('fixture:print-config',...args),compute:(...args)=>ipcRenderer.invoke('fixture:compute-config',...args),role:(...args)=>ipcRenderer.invoke('fixture:role-config',...args),create:(...args)=>ipcRenderer.invoke('fixture:create-config',...args),catalog:provider=>ipcRenderer.invoke('fixture:catalog',provider),setCatalog:(provider,value)=>ipcRenderer.invoke('fixture:catalog-set',provider,value),setProviders:value=>ipcRenderer.invoke('fixture:providers-set',value)});contextBridge.exposeInMainWorld('fixtureProject',{load:()=>ipcRenderer.invoke('fixture:project-load'),save:value=>ipcRenderer.invoke('fixture:project-save',value)});`);
  win = new BrowserWindow({ width: 1360, height: 900, useContentSize: true, show: false,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: 'agent-create-workflow-' + Date.now() } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, done) => done({ cancel: true }));
  let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8');
  html = html.replace('<script src="js/workflow.js"></script>', () => '<script>' + instrumented + '</script>');
  html = html.replace('<head>', () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${base.slice(start, end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll('<', '\\u003c')});</script>`);
  const filename = path.join(scratch, 'fixture.html'); fs.writeFileSync(filename, html); await win.loadFile(filename);
  await page('fixture.until(()=>fixture.workflow&&fixture.node())');
  assert.deepEqual(await page('fixture.errorDetails.length?fixture.errorDetails:fixture.data.errors'), [], 'workflow initialization');

  await test('the creation dialog requires name plus three labelled selectors; a name alone cannot create',async()=>{
    const r=await page(`(async()=>{const calls=fixture.catalogCalls.length;fixture.open();await fixture.workflow.create();return{state:fixture.state(),fields:[...document.querySelectorAll('#agent-name-dialog input,#agent-name-dialog select')].map(el=>({id:el.id,required:el.required})),providers:[...document.getElementById('agent-create-provider').options].map(o=>o.value),catalogs:fixture.catalogCalls.length-calls,nodes:fixture.workflow.collect().agents.length,validations:fixture.validationCalls.length}})()`);
    assert.equal(r.state.open,true);assert.equal(r.state.provider,'');assert.equal(r.state.model,'');assert.equal(r.state.effort,'');assert.equal(r.state.disabled,true);assert.equal(r.nodes,4);assert.equal(r.validations,0);assert.equal(r.catalogs,0);assert.deepEqual(r.providers,['','openai','claude','grok']);assert.equal(r.fields.length,4);assert.ok(r.fields.every(f=>f.required));
  });
  await test('model defaults and effort lists follow each selected model exactly',async()=>{
    const r=await page(`(async()=>{await fixture.provider('openai');const defaults=fixture.state();fixture.field('agent-create-model','o2');const specific={state:fixture.state(),efforts:[...document.getElementById('agent-create-effort').options].map(o=>o.value)};fixture.field('agent-create-model','oEmpty');const empty={state:fixture.state(),efforts:[...document.getElementById('agent-create-effort').options].map(o=>o.value)};fixture.field('agent-create-model','oGlobal');const inherited={state:fixture.state(),efforts:[...document.getElementById('agent-create-effort').options].map(o=>o.value)};fixture.field('agent-create-model','o1');return{defaults,specific,empty,inherited}})()`);
    assert.equal(r.defaults.model,'o1');assert.equal(r.defaults.effort,'high');assert.equal(r.defaults.disabled,false);assert.deepEqual(r.specific.efforts,['','xhigh']);assert.equal(r.specific.state.effort,'xhigh');assert.equal(r.empty.state.disabled,true);assert.equal(r.empty.state.effort,'');assert.deepEqual(r.empty.efforts,['']);assert.ok(r.empty.state.status);assert.deepEqual(r.inherited.efforts,['','minimal','medium']);assert.equal(r.inherited.state.effort,'minimal');
  });
  await test('Python validates the complete selection before creating an immediately configured agent',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.create();const node=fixture.node('NewAgent');await fixture.workflow.open(node);return{state:fixture.state(),agent:fixture.workflow.collect().agents.find(n=>n.name==='NewAgent'),request:fixture.validationCalls.at(-1)[1],provider:document.getElementById('agent-provider').value}})()`);
    assert.equal(r.state.open,false);assert.deepEqual(r.request,{name:'NewAgent',provider:'openai',model:'o1',effort:'high'});for(const k of ['name','provider','model','effort'])assert.equal(r.agent[k],r.request[k]);assert.equal(r.provider,'openai');
  });
  await test('blank model/effort and invalid or duplicate names cannot submit',async()=>{
    const r=await page(`(async()=>{fixture.open('Other');await fixture.provider('openai');fixture.field('agent-create-effort','');await fixture.workflow.create();const blank=fixture.state();fixture.field('agent-create-model','');const model=fixture.state();fixture.field('agent-create-model','o1');const rows=[];for(const name of ['NewAgent','newagent','bad name','x'.repeat(51),'']){fixture.field('agent-name-input',name);rows.push(fixture.state());}return{blank,model,rows}})()`);
    assert.equal(r.blank.disabled,true);assert.equal(r.model.disabled,true);for(const row of r.rows)assert.equal(row.disabled,true);assert.ok(r.rows[0].error);assert.ok(r.rows[2].error);
  });
  await test('catalog failures clear stale selections, report errors, and offer retry',async()=>{
    const r=await page(`(async()=>{fixture.field('agent-name-input','RetryAgent');fixture.catalogFailure='throw';await fixture.provider('claude');const failed=fixture.state();fixture.catalogFailure=null;document.getElementById('agent-create-retry').click();await fixture.until(()=>!document.getElementById('agent-create-model').disabled);return{failed,retried:fixture.state()}})()`);
    assert.equal(r.failed.model,'');assert.equal(r.failed.effort,'');assert.equal(r.failed.disabled,true);assert.ok(r.failed.status);assert.equal(r.retried.model,'c1');assert.equal(r.retried.effort,'max');assert.equal(r.retried.disabled,false);
  });
  await test('empty catalogs and no connected providers remain explicit blocked states',async()=>{
    const r=await page(`(async()=>{fixture.catalogOverride={ok:true,models:[],efforts:[]};await fixture.provider('grok');const empty=fixture.state();fixture.catalogOverride=null;fixture.close();fixture.connected=[];await fixtureAuthority.setProviders([]);fixture.open('Offline');const offline=fixture.state();fixture.connected=['openai','claude','grok'];await fixtureAuthority.setProviders(fixture.connected);fixture.close();return{empty,offline}})()`);
    assert.equal(r.empty.disabled,true);assert.ok(r.empty.status);assert.equal(r.offline.disabled,true);assert.ok(r.offline.status);assert.equal(r.offline.provider,'');
  });
  await test('late metadata for a previous provider never overwrites the current provider',async()=>{
    const r=await page(`(async()=>{fixture.open('Reverse');fixture.holdCatalog=['openai','claude'];fixture.field('agent-create-provider','openai');await fixture.until(()=>fixture.heldCatalogs.length===1);fixture.field('agent-create-provider','claude');await fixture.until(()=>fixture.heldCatalogs.length===2);fixture.heldCatalogs.find(x=>x.provider==='claude').resolve();await fixture.until(()=>fixture.state().model==='c1');fixture.heldCatalogs.find(x=>x.provider==='openai').resolve();fixture.heldCatalogs=[];fixture.holdCatalog=[];await new Promise(requestAnimationFrame);return fixture.state()})()`);
    assert.equal(r.provider,'claude');assert.equal(r.model,'c1');assert.equal(r.effort,'max');
  });
  await test('cancel and immediate reopen invalidate pending metadata and preserve the new dialog',async()=>{
    const r=await page(`(async()=>{fixture.holdCatalog=['openai'];fixture.field('agent-create-provider','openai');await fixture.until(()=>fixture.heldCatalogs.length===1);fixture.close();fixture.open('Reopened');fixture.holdCatalog=[];await fixture.provider('grok');fixture.heldCatalogs.shift().resolve();await new Promise(requestAnimationFrame);return fixture.state()})()`);
    assert.equal(r.open,true);assert.equal(r.name,'Reopened');assert.equal(r.provider,'grok');assert.equal(r.model,'g1');assert.equal(r.disabled,false);
  });
  await test('pending validation suppresses duplicate submissions; cancel prevents creation',async()=>{
    const r=await page(`(async()=>{const before=fixture.validationCalls.length;fixture.holdValidation=true;const pending=fixture.workflow.create();await fixture.until(()=>fixture.heldValidations.length===1);await fixture.workflow.create();const during=fixture.state(),calls=fixture.validationCalls.length-before;fixture.close();fixture.releaseValidation();await pending;return{during,calls,exists:!!fixture.node('Reopened')}})()`);
    assert.equal(r.during.disabled,true);assert.equal(r.calls,1);assert.equal(r.exists,false);
  });
  await test('editing the form while validation runs invalidates its result and a fresh submit uses the new values',async()=>{
    const r=await page(`(async()=>{fixture.open('OldDraft');await fixture.provider('openai');fixture.holdValidation=true;const first=fixture.workflow.create();await fixture.until(()=>fixture.heldValidations.length===1);fixture.field('agent-name-input','NewDraft');fixture.field('agent-create-model','o2');fixture.releaseValidation();await first;const ignored=!fixture.node('OldDraft')&&!fixture.node('NewDraft');await fixture.workflow.create();return{ignored,node:fixture.workflow.collect().agents.find(n=>n.name==='NewDraft')}})()`);
    assert.equal(r.ignored,true);assert.equal(r.node.model,'o2');assert.equal(r.node.effort,'xhigh');
  });
  await test('creation keeps the canvas position captured when its dialog opened',async()=>{
    const r=await page(`(async()=>{fixture.workflow.setSpawn(144,288);fixture.open('Positioned');await fixture.provider('claude');fixture.holdValidation=true;const pending=fixture.workflow.create();await fixture.until(()=>fixture.heldValidations.length===1);fixture.workflow.setSpawn(800,600);fixture.releaseValidation();await pending;return fixture.workflow.collect().agents.find(n=>n.name==='Positioned')})()`);
    assert.equal(r.x,144);assert.equal(r.y,288);assert.equal(r.provider,'claude');assert.equal(r.model,'c1');assert.equal(r.effort,'max');
  });
  await test('a name added to the canvas during validation is rechecked by Python',async()=>{
    const r=await page(`(async()=>{fixture.open('RaceName');await fixture.provider('openai');fixture.holdValidation=true;const pending=fixture.workflow.create();await fixture.until(()=>fixture.heldValidations.length===1);fixture.workflow.add('RaceName',10,10);fixture.releaseValidation();await pending;return{count:fixture.workflow.collect().agents.filter(n=>n.name==='RaceName').length,state:fixture.state()}})()`);
    assert.equal(r.count,1);assert.equal(r.state.open,true);assert.ok(r.state.error);
  });
  await test('trusted backend metadata can reject a selection that became stale after display',async()=>{
    const r=await page(`(async()=>{fixture.close();fixture.open('StaleCatalog');await fixture.provider('openai');const original=await fixtureAuthority.catalog('openai');const changed=JSON.parse(JSON.stringify(original));changed.models.find(m=>m.id==='o1').efforts=['low'];await fixtureAuthority.setCatalog('openai',changed);await fixture.workflow.create();await fixtureAuthority.setCatalog('openai',original);return{exists:!!fixture.node('StaleCatalog'),state:fixture.state()}})()`);
    assert.equal(r.exists,false);assert.equal(r.state.open,true);assert.ok(r.state.error);
  });
  await test('creation and existing settings maintain independent metadata loading state',async()=>{
    const r=await page(`(async()=>{fixture.close();fixture.holdCatalog=['openai'];fixture.workflow.open(fixture.node('Configured'));await fixture.until(()=>fixture.heldCatalogs.length===1);fixture.open('Independent');await fixture.provider('claude');const before=fixture.state();fixture.holdCatalog=[];fixture.heldCatalogs.shift().resolve();await new Promise(requestAnimationFrame);return{before,after:fixture.state(),settings:document.getElementById('agent-model').value}})()`);
    assert.equal(r.before.provider,'claude');assert.equal(r.after.provider,'claude');assert.equal(r.after.model,'c1');assert.equal(r.after.effort,'max');assert.equal(r.settings,'o1');
  });
  await test('dialog translations and stacked fields fit both themes and a small window',async()=>{
    await win.setSize(1000,740);
    const backgrounds=[];
    for(const theme of ['light','dark']){
      const r=await page(`(async()=>{fixture.theme='${theme}';fixture.language='it';applyI18n();document.documentElement.dataset.theme='${theme}';fixture.close();fixture.open('Independent');await fixture.provider('claude');await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);const box=document.querySelector('#agent-name-dialog .modal-box');return{background:getComputedStyle(box).backgroundColor,heading:box.querySelector('h3').textContent,labels:[...box.querySelectorAll('label')].map(e=>e.textContent),overflow:[...box.querySelectorAll('input,select')].some(e=>e.getBoundingClientRect().right>box.getBoundingClientRect().right),create:document.getElementById('agent-name-confirm').checkVisibility()}})()`);
      assert.equal(r.heading,'Crea agente');assert.deepEqual(r.labels,['Nome agente','Provider','Modello','Sforzo']);backgrounds.push(r.background);assert.equal(r.overflow,false);assert.equal(r.create,true);
      fs.writeFileSync(path.join(screenshotRoot,`YAAM-workflow-agent-create-${theme}.png`),(await win.webContents.capturePage()).toPNG());
      await page(`(async()=>{fixture.close();fixture.open('');await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);})()`);
      fs.writeFileSync(path.join(screenshotRoot,`YAAM-workflow-agent-create-empty-${theme}.png`),(await win.webContents.capturePage()).toPNG());
    }
    assert.notEqual(...backgrounds);
    const r=await page(`(()=>{fixture.language='en';applyI18n();return document.querySelector('#agent-name-dialog h3').textContent})()`);assert.equal(r,'Create agent');
  });
  await test('save and reopen retain newly chosen configuration and preserve legacy blank agents',async()=>{
    await page(`(async()=>{fixture.close();await fixture.workflow.save();})()`);
    await Promise.all([new Promise(resolve=>win.webContents.once('did-finish-load',resolve)),win.reload()]);await page('fixture.until(()=>fixture.workflow&&fixture.node())');
    const r=await page(`(()=>{const agents=fixture.workflow.collect().agents;return{new:agents.find(n=>n.name==='Positioned'),old:agents.find(n=>n.name==='LegacyBlank'),errors:fixture.errorDetails}})()`);
    assert.equal(r.new.provider,'claude');assert.equal(r.new.model,'c1');assert.equal(r.new.effort,'max');assert.equal(r.old.provider,'');assert.equal(r.old.model,'');assert.equal(r.old.effort,'');assert.deepEqual(r.errors,[]);
  });
  for (const provider of ['antigravity','qwen']) {
    await test(`${provider}: creation, Python validation, settings and persistence use the native catalog`,async()=>{
      const r=await page(`(async()=>{
        const provider=${JSON.stringify(provider)};
        fixture.connected=['openai','claude','grok','antigravity','qwen'];await fixtureAuthority.setProviders(fixture.connected);
        fixture.close();fixture.open('New'+provider);await fixture.provider(provider);
        const defaults=fixture.state();
        const options=[...document.getElementById('agent-create-effort').options].map(o=>({value:o.value,label:o.textContent}));
        await fixture.workflow.create();const node=fixture.node('New'+provider);await fixture.workflow.open(node);
        await fixture.until(()=>document.getElementById('agent-model').value===defaults.model);
        const selection={provider:document.getElementById('agent-provider').value,model:document.getElementById('agent-model').value,
          effort:document.getElementById('agent-effort-value').textContent};
        await fixture.workflow.save();const saved=await fixtureProject.load();
        return{defaults,options,selection,agent:saved.agents.find(n=>n.name==='New'+provider)};
      })()`);
      assert.equal(r.defaults.disabled,false);assert.equal(r.agent.provider,provider);assert.equal(r.selection.provider,provider);
      assert.equal(r.agent.model,r.defaults.model);assert.equal(r.agent.effort,r.defaults.effort);
      if(provider==='qwen'){
        assert.equal(r.defaults.effort,'default');assert.equal(r.selection.effort,'Predefinito del provider');
        assert.ok(r.options.some(o=>o.value==='default'&&o.label==='Predefinito del provider'));
      }else assert.equal(r.defaults.effort,'high');
    });
  }
  process.stdout.write(`RESULT ${total-failures.length}/${total} PASS\n`);
  if(failures.length)throw new Error(JSON.stringify(failures));
}
main().then(()=>{win?.destroy();fs.rmSync(scratch,{recursive:true,force:true});app.exit(0);}).catch(error=>{process.stderr.write(error.stack+'\n');win?.destroy();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1);});
