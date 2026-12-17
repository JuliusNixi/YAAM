/* Offline Custom/Dynamic role integration with the real renderer and Python catalogs.
 * No user project, provider, native result window or OS clipboard is accessed.
 * Run: node_modules/.bin/electron tests/workflow-roles.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const { configurePrint, configureCompute, configureRole, outputOptions, insertionOptions, configureTemplateRefs } = require('../src/main/engine');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');
const renderer = path.resolve(__dirname, '../src/renderer');
const screenshotRoot = process.env.YAAM_TEST_SCREENSHOTS || (process.platform === 'darwin' ? '/tmp' : os.tmpdir());
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-roles-ui-'));
app.setPath('userData', path.join(scratch, 'data'));
app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const base = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const start = base.indexOf('function mocks() {'), end = base.indexOf('\nfunction page(script)', start);
assert.ok(start >= 0 && end > start);
const workflow = fs.readFileSync(path.join(renderer, 'js/workflow.js'), 'utf8');
const hook = workflow.lastIndexOf('\n}');
assert.ok(hook > workflow.indexOf('function collectWorkflow'));
const instrumented = workflow.slice(0, hook) + `\n  fixture.workflow={collect:collectWorkflow,find:findNodeByName,select:selectAgent,open:openSettingsFor,save:saveProjectShortcut,saveDirect:saveProject,copy:copyAgents,paste:pasteClipboard,remove:removeAgentNodes,position:setNodePosition,clear:clearSelection,path:workflowRunPath,runDialog:openRunDialog,test:testExecuteAgent,hideMenus,deleteMessage:deleteConfirmMessage,saveAgent:saveAgentSettings,poll:pollWorkflowRuns,applyRoles:applyRunRoles,pausePolling:()=>{clearInterval(runPollTimer);runPollTimer=null;}};\n` + workflow.slice(hook);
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
function assertAgentName(appearance, name = appearance.name) {
  assert.equal(appearance.name, name);
  assert.equal(appearance.label, name);
  assert.equal(appearance.title, name);
}
async function clickWithMouse(selector) {
  const point = await page(`(()=>{const element=document.querySelector(${JSON.stringify(selector)});element.scrollIntoView({block:'nearest'});const rect=element.getBoundingClientRect();return{x:Math.round(rect.x+rect.width/2),y:Math.round(rect.y+rect.height/2)}})()`);
  win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
  win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
  await page('new Promise(requestAnimationFrame)');
  win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
  await page('new Promise(requestAnimationFrame)');
}
function setup(defaults) {
  document.addEventListener("DOMContentLoaded", () => document.getElementById("nav-workflow").click());
  YAAM.copyWorkflow = data => fixtureEdits.copy(data);
  YAAM.pasteWorkflow = data => fixtureEdits.paste(data);
  fixture.errorDetails = [];
  window.addEventListener('unhandledrejection', event => fixture.errorDetails.push(event.reason?.stack || String(event.reason)));
  fixture.language = 'it'; fixture.projectSaves = []; fixture.nodeRuns = []; fixture.workflowRuns = [];
  fixture.runs = []; fixture.holdRole = false; fixture.roleCalls = []; fixture.pendingRoles = [];
  fixture.seed = {
    agents: [
      { type:'llm', name:'Alpha', x:80,y:100,role:'Review',provider:'openai',model:'fixture',preamble:'Sei un agente di tipo Review.\nOriginal body',includeRole:true },
      { type:'llm', name:'Beta', x:80,y:250,role:'Test',provider:'openai',model:'fixture',preamble:'Beta body' },
      { type:'llm', name:'DynamicAgent', x:480,y:300,role:'Dynamic',roleValue:'{{text_1_out}}',roleColor:'{{color_1_out}}',provider:'openai',model:'fixture',preamble:'Dynamic body',includeRole:true },
      { type:'text',name:'RoleText',x:280,y:100,text:'Researcher',textIndex:1 },
      { type:'text',name:'OtherText',x:280,y:250,text:'Designer',textIndex:2 },
      { type:'color',name:'RoleColor',x:480,y:100,value:'#123456',colorIndex:1 },
      { type:'color',name:'OtherColor',x:680,y:100,value:'rgb(100, 150, 200)',colorIndex:2 },
      { type:'number',name:'Number',x:680,y:250,value:'42',numberIndex:1 },
    ],
    startPoint:{x:24,y:500},stopPoint:{x:730,y:500},edges:[],view:{x:0,y:0,zoom:1},
  };
  fixture.seed.edges = ['__start__', 'RoleText', 'OtherText', 'RoleColor', 'OtherColor', 'Number', 'Alpha', 'Beta', 'DynamicAgent', '__stop__'].slice(1).map((name,index)=>({from:{name:['__start__', 'RoleText', 'OtherText', 'RoleColor', 'OtherColor', 'Number', 'Alpha', 'Beta', 'DynamicAgent', '__stop__'][index],pin:'bottom'},to:{name,pin:'top'}}));
  YAAM.outputOptions=(...args)=>fixtureReferences.outputs(...args);YAAM.insertionOptions=(...args)=>fixtureReferences.insertions(...args);YAAM.configureTemplateRefs=(...args)=>fixtureReferences.templateRefs(...args);
  fixture.atEnd=async kind=>{const select=document.getElementById(kind+'-create-connection');await fixture.until(()=>select.options.length&&!select.disabled);select.value=select.options[select.options.length-1].value;select.dispatchEvent(new Event('change',{bubbles:true}));await fixture.until(()=>!document.getElementById(kind+'-create-'+(kind==='print'?'source':'left')).disabled);};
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
  YAAM.configurePrint = (...args) => fixtureAuthority.print(...args);
  YAAM.configureCompute = (...args) => fixtureAuthority.compute(...args);
  YAAM.setProjectDirty = () => {};
  YAAM.runNode = async name => { fixture.nodeRuns.push(name); return { ok: true, output: 'fixture' }; };
  YAAM.runWorkflow = async (id, color) => { fixture.workflowRuns.push({ id, color }); return { ok: true }; };
  YAAM.onEngineChunk = () => () => {};
  YAAM.configureRole = async (...args) => {
    fixture.roleCalls.push(JSON.parse(JSON.stringify(args)));
    const result = await fixtureAuthority.role(...args);
    if (fixture.holdRole) return new Promise(resolve => fixture.pendingRoles.push(() => resolve(result)));
    return result;
  };
  fixture.node = name => fixture.workflow.find(name || 'Alpha');
  fixture.field = (id, value) => {const el=document.getElementById(id);el.value=value;el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));};
  fixture.mode = role => document.querySelector('#agent-role-menu [data-role="'+role+'"]').click();
  fixture.custom = (value,color='#123456') => {fixture.mode('Custom');fixture.field('agent-role-value',value);fixture.field('agent-role-color',color);};
  fixture.appearance = name => {const node=fixture.node(name);return{name:node.dataset.name,label:node.querySelector('.agent-name').textContent,title:node.querySelector('.agent-name').title,color:getComputedStyle(node).borderColor,role:node.dataset.role,roleValue:node.dataset.roleValue,roleColor:node.dataset.roleColor};};
  fixture.selected = () => [...document.querySelectorAll('.workflow-node.is-selected')];
  fixture.release = () => {fixture.holdRole=false;for(const resolve of fixture.pendingRoles.splice(0))resolve();};

}
async function main() {
  await app.whenReady();
  ipcMain.handle('fixture:outputs',(_event,...args)=>outputOptions(...args));
  ipcMain.handle('fixture:insertions',(_event,...args)=>insertionOptions(...args));
  ipcMain.handle('fixture:template-refs',(_event,...args)=>configureTemplateRefs(...args));
  ipcMain.handle('fixture:print-config', (_event, ...args) => configurePrint(...args));
  ipcMain.handle('fixture:compute-config', (_event, ...args) => configureCompute(...args));
  ipcMain.handle('fixture:role-config', (_event, ...args) => configureRole(...args));
  ipcMain.handle('fixture:project-load', () => persistedProject);
  ipcMain.handle('fixture:project-save', (_event, value) => { persistedProject = value; return true; });
  // The shared chat-ui mocks render Markdown (execution output) through this channel.
  ipcMain.on('fixture:render-content', async (event, payload) => { event.returnValue = await renderContent(payload); });
  const preload = path.join(scratch, 'preload.cjs');
  const editsPreload = require('./workflow-edit-fixture.cjs')(ipcMain);
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');${editsPreload}contextBridge.exposeInMainWorld('fixtureReferences',{outputs:(...args)=>ipcRenderer.invoke('fixture:outputs',...args),insertions:(...args)=>ipcRenderer.invoke('fixture:insertions',...args),templateRefs:(...args)=>ipcRenderer.invoke('fixture:template-refs',...args)});contextBridge.exposeInMainWorld('fixtureAuthority',{print:(...args)=>ipcRenderer.invoke('fixture:print-config',...args),compute:(...args)=>ipcRenderer.invoke('fixture:compute-config',...args),role:(...args)=>ipcRenderer.invoke('fixture:role-config',...args)});contextBridge.exposeInMainWorld('fixtureProject',{load:()=>ipcRenderer.invoke('fixture:project-load'),save:value=>ipcRenderer.invoke('fixture:project-save',value)});contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('fixture:render-content',payload)});`);
  win = new BrowserWindow({ width: 1360, height: 900, useContentSize: true, show: false,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: 'roles-workflow-' + Date.now() } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, done) => done({ cancel: true }));
  let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8');
  html = html.replace('<script src="js/workflow.js"></script>', () => '<script>' + instrumented + '</script>');
  html = html.replace('<head>', () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${base.slice(start, end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll('<', '\\u003c')});</script>`);
  const filename = path.join(scratch, 'fixture.html'); fs.writeFileSync(filename, html); await win.loadFile(filename);
  await page('fixture.until(()=>fixture.workflow&&fixture.node())');
  assert.deepEqual(await page('fixture.errorDetails.length?fixture.errorDetails:fixture.data.errors'), [], 'workflow initialization');

  await test('presets remain unchanged; Custom and Dynamic are appended and translated', async () => {
    const r=await page(`(async()=>{fixture.workflow.open(fixture.node());await fixture.until(()=>!document.getElementById('agent-include-name').hasAttribute('aria-busy'));return {options:[...document.querySelectorAll('#agent-role-menu .agent-role-option')].map(o=>({value:o.dataset.role,text:o.textContent})),appearance:fixture.appearance(),custom:document.getElementById('agent-role-custom').checkVisibility(),dynamic:document.getElementById('agent-role-dynamic').checkVisibility(),include:{name:[...document.getElementById('agent-include-name').options].map(o=>o.value),role:[...document.getElementById('agent-include-role').options].map(o=>o.value),selected:[document.getElementById('agent-include-name').value,document.getElementById('agent-include-role').value]}}})()`);
    assert.deepEqual(r.options.map(o=>o.value),['Unassigned','Elucidate','Document','Implement or fix','Review','Deploy','Test','Custom','Dynamic']);
    assert.equal(r.options.at(-2).text,'Personalizzato'); assert.equal(r.options.at(-1).text,'Dinamico');
    assertAgentName(r.appearance,'Alpha'); assert.equal(r.appearance.color,'rgb(167, 139, 250)'); assert.equal(r.custom,false); assert.equal(r.dynamic,false);
    assert.deepEqual(r.include.name.slice(0,2),['false','true']); assert.deepEqual(r.include.role.slice(0,2),['false','true']);
    assert.deepEqual(r.include.selected,['false','true']);
  });
  await test('real mouse clicks select Custom and Dynamic without the outside-click handler dismissing their options', async () => {
    for (const [role, label, panel] of [['Custom', 'Personalizzato', 'custom'], ['Dynamic', 'Dinamico', 'dynamic']]) {
      await page(`fixture.workflow.open(fixture.node())`);
      await clickWithMouse('#agent-role-button');
      assert.equal(await page(`document.getElementById('agent-role-menu').checkVisibility()`), true);
      await clickWithMouse(`#agent-role-menu .agent-role-option[data-role="${role}"]`);
      const result = await page(`({role:document.getElementById('agent-role-light').dataset.role,label:document.getElementById('agent-role-label').textContent,visible:document.getElementById('agent-role-${panel}').checkVisibility(),menu:document.getElementById('agent-role-menu').checkVisibility()})`);
      assert.deepEqual(result, { role, label, visible: true, menu: false });
      if (role === 'Dynamic') await page(`fixture.until(()=>!document.getElementById('agent-role-text-source').hasAttribute('aria-busy'))`);
    }
    await page(`fixture.workflow.open(fixture.node())`);
  });
  await test('real mouse clicks toggle and dismiss the role menu and still select preset roles', async () => {
    await clickWithMouse('#agent-role-button');
    assert.equal(await page(`document.getElementById('agent-role-menu').checkVisibility()`), true);
    await clickWithMouse('#agent-role-button');
    assert.equal(await page(`document.getElementById('agent-role-menu').checkVisibility()`), false, 'second trigger click closes');
    await clickWithMouse('#agent-role-button');
    await clickWithMouse('#agent-settings-name');
    assert.equal(await page(`document.getElementById('agent-role-menu').checkVisibility()`), false, 'outside click closes');
    await clickWithMouse('#agent-role-button');
    await clickWithMouse('#agent-role-menu .agent-role-option[data-role="Deploy"]');
    assert.equal(await page(`document.getElementById('agent-role-light').dataset.role`), 'Deploy');
    assert.equal(await page(`document.getElementById('agent-role-menu').checkVisibility()`), false);
    await page(`fixture.workflow.open(fixture.node())`);
  });
  await test('Custom displays the user-assigned name and chosen color while preserving its role and raw prompt body', async()=>{
    const r=await page(`(async()=>{fixture.custom('Research scientist','#123456');const editor=document.getElementById('agent-preamble').value;const ok=await fixture.workflow.saveAgent();return {ok,editor,appearance:fixture.appearance(),saved:fixture.workflow.collect().agents.find(n=>n.name==='Alpha'),max:document.getElementById('agent-role-value').maxLength,picker:document.getElementById('agent-role-color').type}})()`);
    assert.equal(r.ok,true); assert.match(r.editor,/Research scientist/);assertAgentName(r.appearance,'Alpha');assert.equal(r.appearance.roleValue,'Research scientist');assert.equal(r.appearance.color,'rgb(18, 52, 86)');assert.equal(r.saved.preamble,'Original body');assert.equal(r.saved.includeRole,'true');assert.equal(r.max,-1);assert.equal(r.picker,'color');
  });
  await test('Python rejects blank, overlong and referenced Custom roles without partially committing other settings',async()=>{
    const r=await page(`(async()=>{const rows=[];for(const value of ['', ' ', 'x'.repeat(51),'{{text_1_out}}','prefix {{Alpha_out}}']){fixture.field('agent-role-value',value);fixture.field('agent-settings-name','Changed');const ok=await fixture.workflow.saveAgent();rows.push({ok,name:fixture.node().dataset.name,value:fixture.node().dataset.roleValue,error:document.getElementById('agent-role-error').textContent});}fixture.field('agent-settings-name','Alpha');return rows})()`);
    for(const item of r){assert.equal(item.ok,false);assert.equal(item.name,'Alpha');assert.equal(item.value,'Research scientist');assert.ok(item.error);}
  });
  await test('50 characters are accepted and leading prompt whitespace survives save/reopen and role edits',async()=>{
    const r=await page(`(async()=>{fixture.field('agent-role-value','a'.repeat(50));let ok=await fixture.workflow.saveAgent();fixture.node().dataset.preamble='\\n  Body {{text_1_out}}\\n';await fixture.workflow.open(fixture.node());fixture.field('agent-role-value','Writer');await fixture.workflow.saveAgent();await fixture.workflow.open(fixture.node());return {ok,body:fixture.node().dataset.preamble,editor:document.getElementById('agent-preamble').value}})()`);
    assert.equal(r.ok,true);assert.equal(r.body,'\n  Body {{text_1_out}}\n'.replaceAll('\\n','\n'));assert.match(r.editor,/Writer/);
  });
  await test('Save rejects output references from modules that run after this agent', async () => {
    const r = await page(`(async()=>{
      await fixture.workflow.open(fixture.node('Alpha'));
      await fixture.until(()=>!document.getElementById('agent-include-name').hasAttribute('aria-busy'));
      const before=fixture.node('Alpha').dataset.preamble;
      const field=document.getElementById('agent-preamble');
      field.value=(field.value||'')+' {{Beta_out}}';
      field.dispatchEvent(new Event('input',{bubbles:true}));
      const bad=await fixture.workflow.saveAgent();
      const error=document.getElementById('agent-settings-error').textContent;
      const stored=fixture.node('Alpha').dataset.preamble;
      field.value=before;
      field.dispatchEvent(new Event('input',{bubbles:true}));
      const good=await fixture.workflow.saveAgent();
      return {bad,error,stored,before,good};
    })()`);
    assert.equal(r.bad, false);
    assert.equal(r.stored, r.before);
    assert.match(r.error, /il modulo sorgente non è ancora stato eseguito/);
    assert.match(r.error, /\{\{Beta_out\}\}/);
    assert.equal(r.good, true);
  });
  await test('returning to a preset preserves the canvas name and removes Custom fields',async()=>{
    const r=await page(`(async()=>{fixture.mode('Deploy');const ok=await fixture.workflow.saveAgent();return{ok,appearance:fixture.appearance(),stored:fixture.workflow.collect().agents.find(n=>n.name==='Alpha')}})()`);
    assert.equal(r.ok,true);assertAgentName(r.appearance,'Alpha');assert.equal(r.appearance.color,'rgb(52, 211, 153)');assert.equal(Object.hasOwn(r.stored,'roleValue'),false);assert.equal(Object.hasOwn(r.stored,'roleColor'),false);assert.match(r.stored.preamble,/Deploy|Rilascio/);
  });
  await test('Dynamic exposes only mandatory typed Text/Color selectors with purple/orange options',async()=>{
    const r=await page(`(async()=>{fixture.mode('Dynamic');await fixture.until(()=>!document.getElementById('agent-role-text-source').hasAttribute('aria-busy'));const text=document.getElementById('agent-role-text-source'),color=document.getElementById('agent-role-color-source');const selected={text:text.value,color:color.value},options={text:[...text.options].map(o=>({value:o.value,class:o.className})),color:[...color.options].map(o=>({value:o.value,class:o.className}))};const ok=await fixture.workflow.saveAgent();return{ok,options,selected,appearance:fixture.appearance(),fields:[...document.getElementById('agent-role-dynamic').querySelectorAll('input,textarea,select')].map(el=>el.tagName),style:[getComputedStyle(text).color,getComputedStyle(color).color]}})()`);
    assert.equal(r.ok,true);assert.deepEqual(r.fields,['SELECT','SELECT']);assert.deepEqual(r.selected,{text:'{{text_1_out}}',color:'{{color_1_out}}'});for(const o of r.options.text){assert.match(o.value,/^\{\{text_\d+_out\}\}$/);assert.match(o.class,/text-output-option/);}for(const o of r.options.color){assert.match(o.value,/^\{\{color_\d+_out\}\}$/);assert.match(o.class,/color-output-option/);}assertAgentName(r.appearance,'Alpha');assert.equal(r.appearance.color,'rgb(252, 165, 165)');assert.notEqual(...r.style);
  });
  await test('missing Text or Color producers yields an immediate error and cannot save Dynamic',async()=>{
    const r=await page(`(async()=>{const results=[];for(const kind of ['text','color']){const removed=[...document.querySelectorAll('.workflow-node[data-type="'+kind+'"]')];removed.forEach(n=>n.remove());await fixture.workflow.open(fixture.node('Beta'));fixture.mode('Dynamic');await fixture.until(()=>!document.getElementById('agent-role-text-source').hasAttribute('aria-busy'));const immediate=document.getElementById('agent-role-error').textContent;const ok=await fixture.workflow.saveAgent();results.push({ok,immediate,role:fixture.node('Beta').dataset.role});removed.forEach(n=>document.getElementById('workflow-world').append(n));}return results})()`);
    for(const row of r){assert.equal(row.ok,false);assert.ok(row.immediate);assert.equal(row.role,'Test');}
  });
  await test('invalid selections never commit; Dynamic is preserved across save/reopen',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node());fixture.field('agent-role-text-source','');const bad=await fixture.workflow.saveAgent();fixture.field('agent-role-text-source','{{text_2_out}}');fixture.field('agent-role-color-source','{{color_2_out}}');const good=await fixture.workflow.save();await fixture.workflow.open(fixture.node());return{bad,good,selected:[document.getElementById('agent-role-text-source').value,document.getElementById('agent-role-color-source').value],stored:fixture.projectSaves.at(-1).agents.find(n=>n.name==='Alpha')}})()`);
    assert.equal(r.bad,false);assert.equal(r.good,true);assert.deepEqual(r.selected,['{{text_2_out}}','{{color_2_out}}']);assert.equal(r.stored.role,'Dynamic');assert.equal(r.stored.roleValue,'{{text_2_out}}');assert.equal(r.stored.roleColor,'{{color_2_out}}');assert.ok(!r.stored.preamble.includes('agente di tipo'));
  });
  await test('runtime colors update only matching Dynamic configs while canvas names and output names stay stable',async()=>{
    const r=await page(`(async()=>{const config={role:'Dynamic',roleValue:'{{text_2_out}}',roleColor:'{{color_2_out}}'};fixture.runs=[{status:'done',agents:{Alpha:{roleConfig:config,roleValue:'Historian',roleColor:'rgb(11, 22, 33)',roleResolvedAt:1000}}},{status:'done',agents:{Alpha:{roleConfig:config,roleValue:'Older',roleColor:'#ffffff',roleResolvedAt:900}}},{status:'done',agents:{Alpha:{roleConfig:{...config,roleValue:'{{text_1_out}}'},roleValue:'Stale',roleColor:'#ff0000',roleResolvedAt:3000}}}];await fixture.workflow.poll();const idle=fixture.appearance();fixture.runs.push({status:'running',nodes:['Alpha'],node_since:4,agents:{Alpha:{used:0,total:100}}});await fixture.workflow.poll();const pending=fixture.appearance();fixture.runs.at(-1).agents.Alpha={roleConfig:config,roleValue:'New result',roleColor:'#aabbcc',roleResolvedAt:4500};await fixture.workflow.poll();const live=fixture.appearance();fixture.runs.at(-1).nodes=[];await fixture.workflow.poll();const afterNode=fixture.appearance();fixture.runs.at(-1).status='done';await fixture.workflow.poll();const done=fixture.appearance();fixture.runs.at(-1).status='error';await fixture.workflow.poll();return{idle,pending,live,afterNode,done,failed:fixture.appearance(),stored:fixture.workflow.collect().agents.find(n=>n.name==='Alpha'),tag:document.getElementById('agent-output-ref').textContent}})()`);
    const dynamicPink='rgb(252, 165, 165)';
    for(const appearance of [r.idle,r.pending,r.live,r.afterNode,r.done,r.failed]) assertAgentName(appearance,'Alpha');
    assert.equal(r.idle.color,dynamicPink);assert.equal(r.pending.color,dynamicPink);
    assert.equal(r.live.color,'rgb(170, 187, 204)');assert.equal(r.afterNode.color,'rgb(170, 187, 204)');
    assert.equal(r.done.color,dynamicPink);assert.equal(r.failed.color,dynamicPink);
    assert.equal(r.stored.name,'Alpha');assert.equal(r.stored.roleValue,'{{text_2_out}}');assert.equal(r.tag,'{{Alpha_out}}');assert.equal(Object.hasOwn(r.stored,'roleResolvedAt'),false);
  });
  await test('copying Dynamic with producers remaps its refs and shows its new assigned name before execution',async()=>{
    const r=await page(`(async()=>{document.getElementById('agent-settings-close').click();await fixture.workflow.copy(['Alpha','OtherText','OtherColor'].map(fixture.node));await fixture.workflow.paste();const list=fixture.workflow.collect().agents.filter(n=>fixture.selected().some(el=>el.dataset.name===n.name));const agent=list.find(n=>n.type==='llm');return{list,appearance:fixture.appearance(agent.name)}})()`);
    const agent=r.list.find(n=>n.type==='llm'),text=r.list.find(n=>n.type==='text'),color=r.list.find(n=>n.type==='color');assert.equal(agent.roleValue,`{{text_${text.textIndex}_out}}`);assert.equal(agent.roleColor,`{{color_${color.colorIndex}_out}}`);assertAgentName(r.appearance,agent.name);assert.equal(r.appearance.color,'rgb(252, 165, 165)');assert.notEqual(text.textIndex,2);assert.notEqual(color.colorIndex,2);
  });
  await test('selection while validation runs commits the captured original node and never overwrites another panel',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node('Beta'));fixture.custom('Pending Beta','#345678');fixture.holdRole=true;const pending=fixture.workflow.saveAgent();await fixture.until(()=>fixture.pendingRoles.length===1);const opening=fixture.workflow.open(fixture.node());const name=document.getElementById('agent-settings-name').value;fixture.release();const ok=await pending;await opening;return{ok,name,visible:document.getElementById('agent-settings-name').value,beta:fixture.appearance('Beta'),alpha:fixture.appearance()}})()`);
    assert.equal(r.ok,true);assert.equal(r.name,'Alpha');assert.equal(r.visible,'Alpha');assertAgentName(r.beta,'Beta');assert.equal(r.beta.roleValue,'Pending Beta');assertAgentName(r.alpha,'Alpha');assert.equal(r.alpha.role,'Dynamic');
  });
  await test('a later settings request wins when validations return out of order',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node('Beta'));fixture.holdRole=true;fixture.field('agent-role-value','Old edit');const first=fixture.workflow.saveAgent();await fixture.until(()=>fixture.pendingRoles.length===1);fixture.field('agent-role-value','Newest edit');const second=fixture.workflow.saveAgent();await fixture.until(()=>fixture.pendingRoles.length===2);const old=fixture.pendingRoles.shift(),latest=fixture.pendingRoles.shift();fixture.holdRole=false;latest();await second;old();await first;return fixture.appearance('Beta')})()`);
    assertAgentName(r,'Beta');assert.equal(r.roleValue,'Newest edit');
  });
  await test('producer deletion during validation is rechecked by Python and rejects the whole save',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node());fixture.field('agent-settings-name','ShouldNotRename');fixture.holdRole=true;const pending=fixture.workflow.saveAgent();await fixture.until(()=>fixture.pendingRoles.length===1);const producer=fixture.node('OtherColor');producer.remove();fixture.release();const ok=await pending;document.getElementById('workflow-world').append(producer);return{ok,appearance:fixture.appearance(),error:document.getElementById('agent-role-error').textContent}})()`);
    assert.equal(r.ok,false);assert.equal(r.appearance.name,'Alpha');assert.ok(r.error);
  });
  await test('copy flushes an unsaved Custom role and preserves its raw body',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node('Beta'));fixture.field('agent-role-value','Copied role');await fixture.workflow.copy([fixture.node('Beta')]);await fixture.workflow.paste();const copied=fixture.selected().find(n=>n.dataset.type==='llm');return{appearance:fixture.appearance(copied.dataset.name),stored:fixture.workflow.collect().agents.find(n=>n.name===copied.dataset.name)}})()`);
    assertAgentName(r.appearance,r.stored.name);assert.equal(r.stored.roleValue,'Copied role');assert.equal(r.stored.preamble,'Beta body');
  });
  await test('English/Italian settings and narrow layout remain usable in both themes',async()=>{
    for(const theme of ['light','dark']){
      const r=await page(`(async()=>{document.documentElement.dataset.theme='${theme}';fixture.language='it';applyI18n();await fixture.workflow.open(fixture.node());document.getElementById('agent-settings').style.width='320px';document.getElementById('agent-settings').style.flexBasis='320px';await new Promise(r=>setTimeout(r,80));return {overflow:[...document.querySelectorAll('#agent-role-dynamic select')].some(e=>e.getBoundingClientRect().right>document.getElementById('agent-settings').getBoundingClientRect().right),labels:[...document.querySelectorAll('#agent-role-dynamic label')].map(e=>e.textContent),dynamic:document.getElementById('agent-role-label').textContent}})()`);
      assert.equal(r.overflow,false);assert.deepEqual(r.labels,['Output del ruolo','Output del colore']);assert.equal(r.dynamic,'Dinamico');
      fs.writeFileSync(path.join(screenshotRoot,`YAAM-workflow-roles-dynamic-${theme}.png`),(await win.webContents.capturePage()).toPNG());
      await page(`(async()=>{await fixture.workflow.open(fixture.node('Beta'));await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);})()`);
      fs.writeFileSync(path.join(screenshotRoot,`YAAM-workflow-roles-custom-${theme}.png`),(await win.webContents.capturePage()).toPNG());
    }
    const r=await page(`(()=>{fixture.language='en';applyI18n();fixture.workflow.open(fixture.node('Beta'));return{mode:document.getElementById('agent-role-label').textContent,label:document.querySelector('[for="agent-role-value"]').textContent}})()`);assert.equal(r.mode,'Custom');assert.equal(r.label,'Custom role');
  });
  await test('Custom literal preset names stay literal, Unicode uses code point limits and switching modes preserves raw body',async()=>{
    const r=await page(`(async()=>{fixture.language='it';applyI18n();await fixture.workflow.open(fixture.node('Beta'));await fixture.until(()=>!document.getElementById('agent-include-role').hasAttribute('aria-busy'));fixture.custom('Review');fixture.field('agent-include-role','true');let ok=await fixture.workflow.saveAgent();const literal=document.getElementById('agent-preamble').value;fixture.field('agent-role-value','😀'.repeat(50));const unicode=await fixture.workflow.saveAgent();fixture.field('agent-role-value','Reviewer');await fixture.workflow.saveAgent();fixture.mode('Dynamic');await fixture.until(()=>!document.getElementById('agent-role-text-source').hasAttribute('aria-busy'));await fixture.workflow.saveAgent();const dynamic=fixture.node('Beta').dataset.preamble;fixture.mode('Custom');fixture.field('agent-role-value','Copied role');await fixture.workflow.saveAgent();return{ok,literal,unicode,dynamic,custom:fixture.node('Beta').dataset.preamble}})()`);
    assert.equal(r.ok,true);assert.match(r.literal,/di tipo Review\./);assert.equal(r.unicode,true);assert.equal(r.dynamic,'Beta body');assert.equal(r.custom,'Beta body');
  });
  await test('existing Dynamic edits survive selection while its output catalog is still loading',async()=>{
    const r=await page(`(async()=>{fixture.holdRole=true;const opened=fixture.workflow.open(fixture.node());await fixture.until(()=>fixture.pendingRoles.length===1);fixture.field('agent-preamble',document.getElementById('agent-preamble').value+' updated');const saving=fixture.workflow.saveAgent();await fixture.until(()=>fixture.pendingRoles.length===2);const openingBeta=fixture.workflow.open(fixture.node('Beta'));fixture.release();await opened;await openingBeta;const ok=await saving;return{ok,body:fixture.node().dataset.preamble,shown:document.getElementById('agent-settings-name').value}})()`);
    assert.equal(r.ok,true);assert.ok(r.body.endsWith(' updated'));assert.equal(r.shown,'Beta');
  });
  await test('Saved feedback is not shown for newer unsaved edits during validation',async()=>{
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node('Beta'));fixture.field('agent-role-value','Saved snapshot');fixture.holdRole=true;document.getElementById('agent-settings-save').click();await fixture.until(()=>fixture.pendingRoles.length===1);fixture.field('agent-role-value','Still unsaved');fixture.release();await fixture.until(()=>fixture.node('Beta').dataset.roleValue==='Saved snapshot');await new Promise(r=>setTimeout(r,10));const feedback=document.getElementById('agent-settings-saved').classList.contains('is-visible');fixture.field('agent-role-value','Copied role');await fixture.workflow.saveAgent();return{feedback}})()`);
    assert.equal(r.feedback,false);
  });
  await test('renaming Custom and resolved Dynamic agents updates the displayed name, output tag and edges without changing role or color',async()=>{
    await page('fixture.workflow.pausePolling()');
    for(const [original,renamed] of [['Beta','CustomRenamed'],['Alpha','DynamicRenamed']]) {
      const r=await page(`(async()=>{
        const original=${JSON.stringify(original)},renamed=${JSON.stringify(renamed)};
        await fixture.workflow.open(fixture.node(original));
        const before=fixture.appearance(original),graphBefore=fixture.workflow.collect();
        fixture.field('agent-settings-name',renamed);
        const ok=await fixture.workflow.saveAgent();
        const after=fixture.appearance(renamed),graphAfter=fixture.workflow.collect(),tag=document.getElementById('agent-output-ref').textContent;
        await fixture.workflow.open(fixture.node(renamed));
        const reopened=fixture.appearance(renamed),field=document.getElementById('agent-settings-name').value;
        fixture.field('agent-settings-name',original);
        const restored=await fixture.workflow.saveAgent();
        return{ok,restored,before,after,reopened,field,tag,edgesBefore:graphBefore.edges,edgesAfter:graphAfter.edges,namesBefore:graphBefore.agents.map(n=>n.name),namesAfter:graphAfter.agents.map(n=>n.name),restoredAppearance:fixture.appearance(original)};
      })()`);
      assert.equal(r.ok,true);assert.equal(r.restored,true);
      assertAgentName(r.before,original);assertAgentName(r.after,renamed);assertAgentName(r.reopened,renamed);assertAgentName(r.restoredAppearance,original);
      assert.equal(r.field,renamed);assert.equal(r.tag,`{{${renamed}_out}}`);
      for(const appearance of [r.after,r.reopened,r.restoredAppearance]) {
        assert.equal(appearance.color,r.before.color);
        assert.equal(appearance.role,r.before.role);
        assert.equal(appearance.roleValue,r.before.roleValue);
        assert.equal(appearance.roleColor,r.before.roleColor);
      }
      assert.deepEqual(r.namesAfter,r.namesBefore.map(name=>name===original?renamed:name));
      assert.deepEqual(r.edgesAfter,r.edgesBefore.map(edge=>({
        from:{...edge.from,name:edge.from.name===original?renamed:edge.from.name},
        to:{...edge.to,name:edge.to.name===original?renamed:edge.to.name},
      })));
    }
  });
  await test('Test Execution of an agent with output references is blocked', async () => {
    const r = await page(`(async()=>{
      const before=fixture.nodeRuns.length;
      YAAM.runNode=async name=>{fixture.nodeRuns.push(name);return{ok:false,code:2,stdout:'',stderr:'YAAM-engine: Test Execution cannot use output references. Use only static values, or run the complete workflow.\\n'};};
      await fixture.workflow.test(fixture.node('DynamicAgent'));
      await fixture.until(()=>document.getElementById('execution-dialog').open && /non riuscita|fallita|failed/i.test(document.getElementById('execution-status').textContent));
      return {calls:fixture.nodeRuns.slice(before),status:document.getElementById('execution-status').textContent,output:document.getElementById('execution-output').textContent};
    })()`);
    assert.deepEqual(r.calls, ['DynamicAgent']);
    assert.match(r.status, /non riuscita|fallita|failed/i);
    assert.match(r.output, /riferimenti output|valori statici/);
  });
  await test('imported case-insensitive refs resolve visually without requiring a resave',async()=>{
    const r=await page(`(async()=>{fixture.node().dataset.roleValue=' {{TEXT_2_OUT}} ';fixture.node().dataset.roleColor=' {{COLOR_2_OUT}} ';fixture.runs=[{status:'running',nodes:['Other'],agents:{Alpha:{roleConfig:{role:'Dynamic',roleValue:'{{text_2_out}}',roleColor:'{{color_2_out}}'},roleValue:'Historian',roleColor:'#aabbcc',roleResolvedAt:5000}}}];await fixture.workflow.poll();const appearance=fixture.appearance();await fixture.workflow.open(fixture.node());return{appearance,fields:[document.getElementById('agent-role-text-source').value,document.getElementById('agent-role-color-source').value]}})()`);
    assertAgentName(r.appearance,'Alpha');assert.equal(r.appearance.color,'rgb(170, 187, 204)');assert.deepEqual(r.fields,['{{text_2_out}}','{{color_2_out}}']);
  });
  await test('saved Custom and Dynamic reopen with all fields and correct initial appearance',async()=>{
    await page(`(async()=>{fixture.language='it';await fixture.workflow.open(fixture.node('Beta'));await fixture.workflow.save();})()`);
    await Promise.all([new Promise(resolve=>win.webContents.once('did-finish-load',resolve)),win.reload()]); await page('fixture.until(()=>fixture.workflow&&fixture.node())');
    const r=await page(`(async()=>{await fixture.workflow.open(fixture.node());return{alpha:fixture.appearance(),beta:fixture.appearance('Beta'),fields:[document.getElementById('agent-role-text-source').value,document.getElementById('agent-role-color-source').value],body:fixture.node('Beta').dataset.preamble,errors:fixture.errorDetails}})()`);
    assertAgentName(r.alpha,'Alpha');assertAgentName(r.beta,'Beta');assert.equal(r.alpha.color,'rgb(252, 165, 165)');assert.equal(r.beta.roleValue,'Copied role');assert.deepEqual(r.fields,['{{text_2_out}}','{{color_2_out}}']);assert.equal(r.body,'Beta body');assert.deepEqual(r.errors,[]);
  });
  process.stdout.write(`RESULT ${total-failures.length}/${total} PASS\n`);
  if(failures.length) throw new Error(JSON.stringify(failures));
}
main().then(()=>{win?.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(0);}).catch(error=>{process.stderr.write(error.stack+'\n');win?.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1);});
