/* Offline Boolean workflow integration with the real renderer and Python catalogs.
 * No user project, provider, native result window or OS clipboard is accessed.
 * Run: node_modules/.bin/electron tests/workflow-boolean.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const { configurePrint, configureCompute, outputOptions, insertionOptions, configureTemplateRefs } = require('../src/main/engine');
const renderer = path.resolve(__dirname, '../src/renderer');
const screenshotRoot = process.env.YAAM_TEST_SCREENSHOTS || (process.platform === 'darwin' ? '/tmp' : os.tmpdir());
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-boolean-ui-'));
app.setPath('userData', path.join(scratch, 'data'));
app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const base = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const start = base.indexOf('function mocks() {'), end = base.indexOf('\nfunction page(script)', start);
assert.ok(start >= 0 && end > start);
const workflow = fs.readFileSync(path.join(renderer, 'js/workflow.js'), 'utf8');
const hook = workflow.lastIndexOf('\n}');
assert.ok(hook > workflow.indexOf('function collectWorkflow'));
const instrumented = workflow.slice(0, hook) + `\n  fixture.workflow={collect:collectWorkflow,find:findNodeByName,select:selectAgent,open:openSettingsFor,save:saveProjectShortcut,saveDirect:saveProject,copy:copyAgents,paste:pasteClipboard,remove:removeAgentNodes,position:setNodePosition,clear:clearSelection,path:workflowRunPath,runDialog:openRunDialog,test:testExecuteAgent,hideMenus,deleteMessage:deleteConfirmMessage};\n` + workflow.slice(hook);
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
  fixture.seed = {
    agents: [
      { type: 'llm', name: 'Alpha', x: 80, y: 100, provider: 'openai', model: 'fixture', preamble: 'State {{boolean_7_out}}' },
      { type: 'text', name: 'Text', x: 80, y: 250, text: 'Boolean {{boolean_7_out}} Number {{number_1_out}} Text {{text_1_out}}', textIndex: 1 },
      { type: 'shell', name: 'Shell', x: 80, y: 380, command: 'echo {{boolean_7_out}}', shellIndex: 1 },
      { type: 'open', name: 'Open', x: 280, y: 100, path: '/offline/{{boolean_7_out}}.txt', openIndex: 1 },
      { type: 'evaluate', name: 'Evaluate', x: 280, y: 250, left: '{{boolean_7_out}}', operator: '==', right: 'true', evaluateIndex: 1 },
      { type: 'number', name: 'Number', x: 280, y: 380, value: '{{boolean_7_out}}', numberIndex: 1 },
      { type: 'compute', name: 'Compute', x: 280, y: 500, left: '{{number_1_out}}', operator: '+', right: '{{number_1_out}}', computeIndex: 4 },
      { type: 'boolean', name: 'BooleanSeed', x: 480, y: 380, value: 'true', booleanIndex: 7 },
      { type: 'write', name: 'Write', x: 480, y: 100, path: '/offline/result.txt', source: '{{boolean_7_out}}' },
      { type: 'print', name: 'Print', x: 480, y: 250, source: '{{boolean_7_out}}' },
    ],
    startPoint: { x: 24, y: 500 }, stopPoint: { x: 730, y: 500 },
    edges: [
      { from: { name: '__start__', pin: 'right' }, to: { name: 'BooleanSeed', pin: 'left' } },
      { from: { name: 'BooleanSeed', pin: 'right' }, to: { name: 'Print', pin: 'left' } },
      { from: { name: 'Print', pin: 'right' }, to: { name: '__stop__', pin: 'left' } },
    ], view: { x: 0, y: 0, zoom: 1 },
  };
  fixture.seed.edges = ['__start__', 'BooleanSeed', 'Alpha', 'Number', 'Compute', 'Text', 'Shell', 'Open', 'Evaluate', 'Write', 'Print', '__stop__'].slice(1).map((name,index)=>({from:{name:['__start__', 'BooleanSeed', 'Alpha', 'Number', 'Compute', 'Text', 'Shell', 'Open', 'Evaluate', 'Write', 'Print', '__stop__'][index],pin:'bottom'},to:{name,pin:'top'}}));
  YAAM.outputOptions=(...args)=>fixtureReferences.outputs(...args);YAAM.insertionOptions=(...args)=>fixtureReferences.insertions(...args);YAAM.configureTemplateRefs=(...args)=>fixtureReferences.templateRefs(...args);
  fixture.atEnd=async kind=>{const select=document.getElementById(kind+'-create-connection');await fixture.until(()=>select.options.length&&!select.disabled);select.value=select.options[select.options.length-1].value;select.dispatchEvent(new Event('change',{bubbles:true}));await fixture.until(()=>!document.getElementById(kind+'-create-'+(kind==='print'?'source':'left')).disabled);};
  YAAM.getI18nSync = () => ({ language: fixture.language, translations: {
    ...(fixture.language === 'it' ? { Cancel: 'Annulla', Create: 'Crea', Settings: 'Impostazioni', Save: 'Salva', 'Saved.': 'Salvato.', Close: 'Chiudi', Add: 'Aggiungi', Text: 'Testo', Number: 'Numero', Usage: 'Utilizzo', 'LLM Agent': 'Agente LLM', 'Write file': 'Scrivi file', 'Open file': 'Apri file', 'Evaluate Expression': 'Valuta espressione', 'Use this tag in other modules to insert this text.': 'Usa questo tag negli altri moduli per inserire questo testo.', 'Loading...': 'Caricamento...', 'Output reference': 'Riferimento output', 'Test Execution': 'Esecuzione di prova' } : {}),
    ...(defaults[fixture.language] || {}),
  }, languages: [] });
  YAAM.getProject = async () => ({ ok: true, root: '/offline/boolean-project', workflow: await fixtureProject.load() || fixture.seed });
  YAAM.saveProject = async value => { fixture.projectSaves.push(JSON.parse(JSON.stringify(value))); await fixtureProject.save(value); return { ok: true }; };
  YAAM.listRuns = async () => ({ ok: true, runs: [] });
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
  fixture.boolean = name => fixture.workflow.find(name || 'BooleanSeed');
  fixture.value = value => { const field = document.getElementById('boolean-settings-value'); field.value = value; field.dispatchEvent(new Event('input', { bubbles: true })); };
  fixture.selected = () => [...document.querySelectorAll('.workflow-node.is-selected')];
  fixture.capturePause = () => new Promise(resolve => setTimeout(resolve, 350));
}
async function main() {
  await app.whenReady();
  ipcMain.handle('fixture:outputs',(_event,...args)=>outputOptions(...args));
  ipcMain.handle('fixture:insertions',(_event,...args)=>insertionOptions(...args));
  ipcMain.handle('fixture:template-refs',(_event,...args)=>configureTemplateRefs(...args));
  ipcMain.handle('fixture:print-config', (_event, ...args) => configurePrint(...args));
  ipcMain.handle('fixture:compute-config', (_event, ...args) => configureCompute(...args));
  ipcMain.handle('fixture:project-load', () => persistedProject);
  ipcMain.handle('fixture:project-save', (_event, value) => { persistedProject = value; return true; });
  const preload = path.join(scratch, 'preload.cjs');
  const editsPreload = require('./workflow-edit-fixture.cjs')(ipcMain);
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');${editsPreload}contextBridge.exposeInMainWorld('fixtureReferences',{outputs:(...args)=>ipcRenderer.invoke('fixture:outputs',...args),insertions:(...args)=>ipcRenderer.invoke('fixture:insertions',...args),templateRefs:(...args)=>ipcRenderer.invoke('fixture:template-refs',...args)});contextBridge.exposeInMainWorld('fixtureAuthority',{print:(...args)=>ipcRenderer.invoke('fixture:print-config',...args),compute:(...args)=>ipcRenderer.invoke('fixture:compute-config',...args)});contextBridge.exposeInMainWorld('fixtureProject',{load:()=>ipcRenderer.invoke('fixture:project-load'),save:value=>ipcRenderer.invoke('fixture:project-save',value)});`);
  win = new BrowserWindow({ width: 1360, height: 900, useContentSize: true, show: false,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: 'boolean-workflow-' + Date.now() } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, done) => done({ cancel: true }));
  let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8');
  html = html.replace('<script src="js/workflow.js"></script>', () => '<script>' + instrumented + '</script>');
  html = html.replace('<head>', () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${base.slice(start, end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll('<', '\\u003c')});</script>`);
  const filename = path.join(scratch, 'fixture.html'); fs.writeFileSync(filename, html); await win.loadFile(filename);
  await page('fixture.until(()=>fixture.workflow&&fixture.boolean())');
  assert.deepEqual(await page('fixture.errorDetails.length?fixture.errorDetails:fixture.data.errors'), [], 'workflow initialization');

  await test('Boolean loads its raw string, stable index, numeric position and one free text setting', async () => {
    const r = await page(`(()=>{fixture.workflow.open(fixture.boolean());const panel=document.getElementById('boolean-settings');return {stored:fixture.workflow.collect().agents.find(n=>n.name==='BooleanSeed'),ref:document.getElementById('boolean-output-ref').textContent,inputs:[...panel.querySelectorAll('input,textarea,select')].map(e=>({id:e.id,type:e.type,value:e.value})),icon:getComputedStyle(panel.querySelector('.agent-boolean-icon')).maskImage,label:panel.querySelector('label').textContent.trim()}})()`);
    assert.deepEqual(r.stored, { type: 'boolean', name: 'BooleanSeed', x: 480, y: 380, value: 'true', booleanIndex: 7 });
    assert.equal(r.ref, '{{boolean_7_out}}'); assert.equal(r.label, 'Booleano'); assert.match(r.icon, /boolean\.png/);
    assert.deepEqual(r.inputs, [{ id: 'boolean-settings-value', type: 'text', value: 'true' }]);
  });
  await test('Data creates empty Boolean immediately with unique names and indices', async () => {
    const r = await page(`(()=>{document.getElementById('boolean-settings-close').click();const menu=document.getElementById('add-boolean'),inside=!!menu.closest('#data-submenu');document.getElementById('workflow-canvas').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:650}));document.getElementById('add-menu-open').click();document.getElementById('data-menu-button').click();const visible=menu.checkVisibility(),booleanMask=getComputedStyle(menu.querySelector('.menu-icon-boolean')).maskImage,numberMask=getComputedStyle(document.querySelector('#add-number .menu-icon-number')).maskImage;menu.click();menu.click();return{inside,visible,booleanMask,numberMask,nodes:fixture.workflow.collect().agents.filter(n=>n.type==='boolean'),dialog:!!document.querySelector('dialog[open]')}})()`);
    assert.equal(r.inside, true); assert.equal(r.visible, true); assert.equal(r.dialog, false); assert.match(r.booleanMask,/boolean\.png/); assert.match(r.numberMask,/numbers\.png/);
    assert.deepEqual(r.nodes.map(n => [n.name, n.booleanIndex, n.value]), [['BooleanSeed',7,'true'],['Boolean',1,''],['Boolean2',2,'']]);
  });
  await test('Save preserves all literal forms, whitespace, unresolved references and empty values', async () => {
    const values = ['Yes', 'FALSE', '  true  ', '{{text_1_out}}', 'not a boolean', ''];
    const r = await page(`(async()=>{const saved=[];fixture.workflow.open(fixture.boolean('Boolean'));for(const value of ${JSON.stringify(values)}){fixture.value(value);document.getElementById('boolean-settings-save').click();await fixture.until(()=>document.getElementById('boolean-settings-saved').classList.contains('is-visible'));const note=document.getElementById('boolean-settings-saved').classList.contains('is-visible');await fixture.workflow.save();document.getElementById('boolean-settings-close').click();fixture.workflow.open(fixture.boolean('Boolean'));saved.push({value:document.getElementById('boolean-settings-value').value,stored:fixture.projectSaves.at(-1).agents.find(n=>n.name==='Boolean').value,note});}return saved})()`);
    assert.deepEqual(r, values.map(value => ({ value, stored: value, note: true })));
  });
  await test('Save rejects a forward Text output reference', async () => {
    const r = await page(`(async()=>{
      fixture.workflow.open(fixture.boolean());
      const before=fixture.boolean().dataset.value;
      fixture.value('{{text_1_out}}');
      document.getElementById('boolean-settings-save').click();
      await fixture.until(()=>document.getElementById('boolean-settings-error').textContent);
      return {error:document.getElementById('boolean-settings-error').textContent,saved:document.getElementById('boolean-settings-saved').classList.contains('is-visible'),stored:fixture.boolean().dataset.value,before};
    })()`);
    assert.equal(r.stored, r.before);
    assert.equal(r.saved, false);
    assert.match(r.error, /il modulo sorgente non è ancora stato eseguito/);
    assert.match(r.error, /\{\{text_1_out\}\}/);
  });
  await test('Save rejects a Boolean output reference that does not exist', async () => {
    const r = await page(`(async()=>{
      fixture.workflow.open(fixture.boolean('Boolean'));
      const field=document.getElementById('boolean-settings-value');
      const error=document.getElementById('boolean-settings-error');
      const before=fixture.boolean('Boolean').dataset.value;
      field.value='{{boolean_99_out}}'; field.dispatchEvent(new Event('input',{bubbles:true}));
      const highlight=!!field.closest('.out-ref-field').querySelector('[class*="out-ref-mark"]');
      document.getElementById('boolean-settings-save').click();
      await fixture.until(()=>error.textContent);
      return {error:error.textContent,saved:document.getElementById('boolean-settings-saved').classList.contains('is-visible'),stored:fixture.boolean('Boolean').dataset.value,before,highlight};
    })()`);
    assert.equal(r.stored, r.before);
    assert.equal(r.saved, false);
    assert.equal(r.highlight, false);
    assert.match(r.error, /sconosciuto/);
    assert.match(r.error, /\{\{boolean_99_out\}\}/);
  });
  await test('selection changes, shortcut/direct saves and copy flush pending Boolean text', async () => {
    const r = await page(`(async()=>{await fixture.workflow.select(fixture.boolean());fixture.value('Y');await fixture.workflow.select(fixture.workflow.find('Text'));const switched=fixture.boolean().dataset.value,closed=!document.getElementById('boolean-settings').checkVisibility();await fixture.workflow.select(fixture.boolean());fixture.value('N');await fixture.workflow.saveDirect();const direct=fixture.projectSaves.at(-1).agents.find(n=>n.name==='BooleanSeed').value;fixture.value('No');await fixture.workflow.copy([fixture.boolean()]);await fixture.workflow.paste();const copied=fixture.selected().find(n=>n.dataset.type==='boolean');fixture.workflow.open(fixture.boolean());return{switched,closed,direct,copy:copied.dataset.value,index:copied.dataset.booleanIndex}})()`);
    assert.deepEqual({ switched:r.switched, closed:r.closed, direct:r.direct, copy:r.copy }, { switched:'Y', closed:true, direct:'N', copy:'No' }); assert.notEqual(r.index, '7');
  });
  await test('copy remaps Boolean references across modules and upstream references inside copied Boolean values', async () => {
    const r = await page(`(async()=>{document.getElementById('boolean-settings-close').click();fixture.boolean().dataset.value='{{text_1_out}}';const names=['Print','Write','Alpha','Text','Shell','Open','Evaluate','Number','BooleanSeed'];await fixture.workflow.copy(names.map(fixture.workflow.find));await fixture.workflow.paste();return fixture.workflow.collect().agents.filter(n=>fixture.selected().some(el=>el.dataset.name===n.name))})()`);
    const bool=r.find(n=>n.type==='boolean'), text=r.find(n=>n.type==='text'), tag=`{{boolean_${bool.booleanIndex}_out}}`;
    assert.ok(bool&&text); assert.notEqual(bool.booleanIndex,7); assert.equal(bool.value,`{{text_${text.textIndex}_out}}`);
    for (const [type,field] of [['print','source'],['write','source'],['llm','preamble'],['shell','command'],['open','path'],['evaluate','left'],['number','value'],['text','text']]) assert.ok(r.find(n=>n.type===type)[field].includes(tag), `${type}.${field} follows copied Boolean`);
    await page(`fixture.boolean().dataset.value='No'`);
  });
  await test('Boolean appears in Write, stale Write rejection and Python Print catalogs; Compute stays numeric', async () => {
    const r = await page(`(async()=>{await fixture.workflow.open(fixture.workflow.find('Write'));const write=document.getElementById('write-settings-source');const current=write.value,available=[...write.options].some(o=>o.value==='{{boolean_7_out}}'&&o.classList.contains('boolean-output-option'));fixture.workflow.find('Write').dataset.source=' {{BOOLEAN_999_OUT}} ';await fixture.workflow.open(fixture.workflow.find('Write'));const fallback=[...write.options].some(o=>o.value===' {{BOOLEAN_999_OUT}} '),staleError=document.getElementById('write-settings-error').textContent;fixture.workflow.find('Write').dataset.source='{{boolean_7_out}}';await fixture.workflow.open(fixture.workflow.find('Print'));const print=[...document.getElementById('print-settings-source').options].some(o=>o.value==='{{boolean_7_out}}'&&o.classList.contains('boolean-output-option'));await fixture.workflow.open(fixture.workflow.find('Compute'));const compute=[...document.getElementById('compute-settings-left').options].map(o=>o.value);return{current,available,fallback,staleError,print,compute}})()`);
    assert.equal(r.current,'{{boolean_7_out}}'); assert.equal(r.available,true); assert.equal(r.fallback,false); assert.ok(r.staleError); assert.equal(r.print,true);
    assert.ok(r.compute.length); assert.ok(r.compute.every(value=>/^\{\{(?:number|compute)_/.test(value)));
  });
  await test('Boolean markup is highlighted in every free text editor without changing Text and Number colors', async () => {
    const r = await page(`(async()=>{const editors=[['Alpha','agent-preamble'],['Text','text-settings-text'],['Number','number-settings-value'],['BooleanSeed','boolean-settings-value']];const results=[];for(const[name,id]of editors){await fixture.workflow.open(fixture.workflow.find(name));const field=document.getElementById(id);if(!field)throw Error('Missing '+id);field.value='{{boolean_7_out}} {{NUMBER_1_OUT}} {{text_1_out}} {{boolean_99_out}} {{boolean_100020102012010102_out}}';field.dispatchEvent(new Event('input',{bubbles:true}));const wrap=field.closest('.out-ref-field');results.push({name,boolean:!!wrap.querySelector('.out-ref-mark-boolean'),number:!!wrap.querySelector('.out-ref-mark-number'),text:!!wrap.querySelector('.out-ref-mark-text'),marks:[...wrap.querySelectorAll('[class*="out-ref-mark"]')].map(el=>el.textContent).sort()});}return results})()`);
    assert.equal(r.length,4); assert.ok(r.every(row=>row.boolean&&row.number&&row.text));
    for (const row of r) {
      assert.deepEqual(row.marks, ['{{NUMBER_1_OUT}}', '{{boolean_7_out}}', '{{text_1_out}}']);
    }
    await page(`document.getElementById('boolean-settings-close').click()`);
  });
  await test('Test Execution is visible disabled and direct helper cannot run Boolean or save first', async () => {
    const r = await page(`(async()=>{fixture.workflow.clear();const node=fixture.boolean();node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:500,clientY:350}));const button=document.getElementById('agent-test-execution'),state={visible:button.checkVisibility(),disabled:button.disabled},before=fixture.nodeRuns.length,saves=fixture.projectSaves.length;button.click();await fixture.workflow.test(node);const path=fixture.workflow.path();return{state,calls:fixture.nodeRuns.length-before,saves:fixture.projectSaves.length-saves,dialog:document.getElementById('execution-dialog').open,path:path.ok,included:path.nodes.some(n=>n.dataset.type==='boolean')}})()`);
    assert.deepEqual(r,{state:{visible:true,disabled:true},calls:0,saves:0,dialog:false,path:true,included:true});
  });
  await test('sidebar follows selection, closes on section change/deletion and preserves movement', async () => {
    const r = await page(`(async()=>{fixture.workflow.open(fixture.boolean());fixture.workflow.position(fixture.boolean(),540,410);await fixture.workflow.save();const pos=fixture.projectSaves.at(-1).agents.find(n=>n.name==='BooleanSeed');document.getElementById('nav-usage').click();const sectionClosed=!document.getElementById('boolean-settings').checkVisibility();document.getElementById('nav-workflow').click();fixture.workflow.open(fixture.boolean('Boolean2'));const one=fixture.workflow.deleteMessage([fixture.boolean('Boolean2')]),many=fixture.workflow.deleteMessage([fixture.boolean('Boolean2'),fixture.boolean('Boolean')]);fixture.workflow.remove([fixture.boolean('Boolean2')]);return{x:pos.x,y:pos.y,sectionClosed,removed:!fixture.boolean('Boolean2'),closed:!document.getElementById('boolean-settings').checkVisibility(),one,many}})()`);
    assert.deepEqual(r,{x:540,y:410,sectionClosed:true,removed:true,closed:true,one:'Delete this boolean module?',many:'Delete these boolean modules?'});
  });
  await test('both themes render the sidebar, nested Data menu and output reference colors without overflow', async () => {
    win.setContentSize(1180,740);
    await page(`(()=>{for(const node of document.querySelectorAll('.workflow-node'))node.style.visibility=node===fixture.boolean()?'':'hidden';document.getElementById('workflow-edges').style.visibility='hidden';fixture.workflow.position(fixture.boolean(),190,235);fixture.workflow.clear();fixture.workflow.hideMenus();fixture.workflow.open(fixture.boolean());fixture.value('{{boolean_7_out}}');document.documentElement.style.setProperty('--settings-sidebar-width','320px')})()`);
    for (const theme of ['light','dark']) {
      await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await fixture.capturePause()})()`);
      const colors = await page(`(async()=>{const panel=document.getElementById('boolean-settings'),ref=getComputedStyle(document.getElementById('boolean-output-ref')).color,icon=getComputedStyle(panel.querySelector('.agent-boolean-icon')).color,mark=getComputedStyle(panel.querySelector('.out-ref-mark-boolean')).backgroundColor,overflow=panel.scrollWidth>panel.clientWidth+1;await fixture.workflow.open(fixture.workflow.find('Write'));const write=getComputedStyle(document.getElementById('write-settings-source')).color;await fixture.workflow.open(fixture.workflow.find('Print'));const print=getComputedStyle(document.getElementById('print-settings-source')).color;await fixture.workflow.open(fixture.workflow.find('Number'));const number=getComputedStyle(document.getElementById('number-output-ref')).color;await fixture.workflow.open(fixture.workflow.find('Text'));const text=getComputedStyle(document.getElementById('text-output-ref')).color;fixture.workflow.open(fixture.boolean());fixture.value('{{boolean_7_out}}');return{ref,icon,mark,write,print,number,text,overflow}})()`);
      assert.match(colors.ref,/oklab/); assert.notEqual(colors.icon,colors.ref); assert.equal(colors.write,colors.ref); assert.equal(colors.print,colors.ref); assert.notEqual(colors.number,colors.ref); assert.notEqual(colors.text,colors.ref); assert.notEqual(colors.number,colors.text); assert.equal(colors.overflow,false); assert.ok(colors.mark&&!colors.mark.endsWith('/ 0)'));
      await page('fixture.capturePause()'); fs.writeFileSync(path.join(screenshotRoot,`YAAM-workflow-boolean-sidebar-${theme}.png`),(await win.webContents.capturePage()).toPNG());
      await page(`(async()=>{document.getElementById('workflow-canvas').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:250,clientY:290}));document.getElementById('add-menu-open').click();document.getElementById('data-menu-button').click();await fixture.capturePause()})()`);
      assert.equal(await page(`document.getElementById('add-boolean').checkVisibility()`),true);
      fs.writeFileSync(path.join(screenshotRoot,`YAAM-workflow-boolean-menu-${theme}.png`),(await win.webContents.capturePage()).toPNG());
      await page(`fixture.workflow.hideMenus();fixture.workflow.open(fixture.workflow.find('Text'));document.getElementById('text-settings-text').value='{{boolean_7_out}}\\n{{number_1_out}}\\n{{text_1_out}}';document.getElementById('text-settings-text').dispatchEvent(new Event('input',{bubbles:true}))`);
      await page('fixture.capturePause()'); fs.writeFileSync(path.join(screenshotRoot,`YAAM-workflow-boolean-references-${theme}.png`),(await win.webContents.capturePage()).toPNG());
      await page(`fixture.workflow.open(fixture.boolean());fixture.value('{{boolean_7_out}}')`);
    }
    await page(`for(const node of document.querySelectorAll('.workflow-node'))node.style.visibility='';document.getElementById('workflow-edges').style.visibility=''`);
  });
  await test('project save and renderer reload retain Boolean values, indices, copies and edges', async () => {
    const saved = await page(`(async()=>{fixture.workflow.open(fixture.boolean());fixture.value('No');await fixture.workflow.save();return fixture.projectSaves.at(-1)})()`);
    await win.loadFile(filename); await page('fixture.until(()=>fixture.workflow&&fixture.boolean())');
    const loaded = await page('fixture.workflow.collect()');
    assert.deepEqual(loaded.agents.filter(n=>n.type==='boolean'),saved.agents.filter(n=>n.type==='boolean'));
    assert.deepEqual(loaded.edges,saved.edges); assert.equal(loaded.agents.find(n=>n.name==='BooleanSeed').value,'No');
    assert.equal(new Set(loaded.agents.filter(n=>n.type==='boolean').map(n=>n.booleanIndex)).size,loaded.agents.filter(n=>n.type==='boolean').length);
  });
  await test('no renderer errors or unhandled rejections', async () => assert.deepEqual(await page('fixture.errorDetails.length?fixture.errorDetails:fixture.data.errors'),[]));
  process.stdout.write(JSON.stringify({total,passed:total-failures.length,failures},null,2)+'\n');
  win.destroy(); app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');app.exit(1);});
