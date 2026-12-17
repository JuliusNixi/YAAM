/* Offline Color workflow integration with the real renderer and Python catalogs.
 * No user project, provider, native result window or OS clipboard is accessed.
 * Run: node_modules/.bin/electron tests/workflow-color.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const { configurePrint, configureCompute, configureShell, outputOptions, insertionOptions, configureTemplateRefs } = require('../src/main/engine');
const renderer = path.resolve(__dirname, '../src/renderer');
const screenshotRoot = process.env.YAAM_TEST_SCREENSHOTS || (process.platform === 'darwin' ? '/tmp' : os.tmpdir());
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-color-ui-'));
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
      { type: 'llm', name: 'Alpha', x: 80, y: 100, provider: 'openai', model: 'fixture', preamble: 'State {{color_7_out}}' },
      { type: 'text', name: 'Text', x: 80, y: 250, text: 'Color {{color_7_out}} Number {{number_1_out}} Text {{text_1_out}}', textIndex: 1 },
      { type: 'shell', name: 'Shell', x: 80, y: 380, command: 'echo {{color_7_out}}', shellIndex: 1 },
      { type: 'open', name: 'Open', x: 280, y: 100, path: '/offline/{{color_7_out}}.txt', openIndex: 1 },
      { type: 'evaluate', name: 'Evaluate', x: 280, y: 250, left: '{{color_7_out}}', operator: '==', right: '#AbC', evaluateIndex: 1 },
      { type: 'number', name: 'Number', x: 280, y: 380, value: '{{color_7_out}}', numberIndex: 1 },
      { type: 'compute', name: 'Compute', x: 280, y: 500, left: '{{number_1_out}}', operator: '+', right: '{{number_1_out}}', computeIndex: 4 },
      { type: 'boolean', name: 'BooleanSeed', x: 680, y: 380, value: '{{color_7_out}}', booleanIndex: 7 },
      { type: 'color', name: 'ColorSeed', x: 480, y: 380, value: '#AbC', colorIndex: 7 },
      { type: 'write', name: 'Write', x: 480, y: 100, path: '/offline/result.txt', source: '{{color_7_out}}' },
      { type: 'print', name: 'Print', x: 480, y: 250, source: '{{color_7_out}}' },
    ],
    startPoint: { x: 24, y: 500 }, stopPoint: { x: 730, y: 500 },
    edges: [
      { from: { name: '__start__', pin: 'right' }, to: { name: 'ColorSeed', pin: 'left' } },
      { from: { name: 'ColorSeed', pin: 'right' }, to: { name: 'Print', pin: 'left' } },
      { from: { name: 'Print', pin: 'right' }, to: { name: '__stop__', pin: 'left' } },
    ], view: { x: 0, y: 0, zoom: 1 },
  };
  fixture.seed.edges = ['__start__', 'ColorSeed', 'Alpha', 'Number', 'Compute', 'BooleanSeed', 'Text', 'Shell', 'Open', 'Evaluate', 'Write', 'Print', '__stop__'].slice(1).map((name,index)=>({from:{name:['__start__', 'ColorSeed', 'Alpha', 'Number', 'Compute', 'BooleanSeed', 'Text', 'Shell', 'Open', 'Evaluate', 'Write', 'Print', '__stop__'][index],pin:'bottom'},to:{name,pin:'top'}}));
  YAAM.outputOptions=(...args)=>fixtureReferences.outputs(...args);YAAM.insertionOptions=(...args)=>fixtureReferences.insertions(...args);YAAM.configureTemplateRefs=(...args)=>fixtureReferences.templateRefs(...args);
  fixture.atEnd=async kind=>{const select=document.getElementById(kind+'-create-connection');await fixture.until(()=>select.options.length&&!select.disabled);select.value=select.options[select.options.length-1].value;select.dispatchEvent(new Event('change',{bubbles:true}));await fixture.until(()=>!document.getElementById(kind+'-create-'+(kind==='print'?'source':'left')).disabled);};
  YAAM.getI18nSync = () => ({ language: fixture.language, translations: {
    ...(fixture.language === 'it' ? { Cancel: 'Annulla', Create: 'Crea', Settings: 'Impostazioni', Save: 'Salva', 'Saved.': 'Salvato.', Close: 'Chiudi', Add: 'Aggiungi', Text: 'Testo', Number: 'Numero', Usage: 'Utilizzo', 'LLM Agent': 'Agente LLM', 'Write file': 'Scrivi file', 'Open file': 'Apri file', 'Evaluate Expression': 'Valuta espressione', 'Use this tag in other modules to insert this text.': 'Usa questo tag negli altri moduli per inserire questo testo.', 'Loading...': 'Caricamento...', 'Output reference': 'Riferimento output', 'Test Execution': 'Esecuzione di prova' } : {}),
    ...(defaults[fixture.language] || {}),
  }, languages: [] });
  YAAM.getProject = async () => ({ ok: true, root: '/offline/color-project', workflow: await fixtureProject.load() || fixture.seed });
  YAAM.saveProject = async value => { fixture.projectSaves.push(JSON.parse(JSON.stringify(value))); await fixtureProject.save(value); return { ok: true }; };
  YAAM.listRuns = async () => ({ ok: true, runs: [] });
  YAAM.listKnowledgeBase = async () => ({ ok: true, resources: [] });
  YAAM.listShells = async () => ({ ok: true, default: 'fixture', shells: [{ id: 'fixture', name: 'Offline shell' }] });
  YAAM.listProviderModels = async () => ({ ok: true, models: [], efforts: [] });
  YAAM.getUsage = async () => ({ ok: true, providers: [] });
  YAAM.configurePrint = (...args) => fixtureAuthority.print(...args);
  YAAM.configureCompute = (...args) => fixtureAuthority.compute(...args);
  YAAM.configureShell = (...args) => fixtureAuthority.shell(...args);
  YAAM.setProjectDirty = () => {};
  YAAM.runNode = async name => { fixture.nodeRuns.push(name); return { ok: true, output: 'fixture' }; };
  YAAM.runWorkflow = async (id, color) => { fixture.workflowRuns.push({ id, color }); return { ok: true }; };
  YAAM.onEngineChunk = () => () => {};
  fixture.color = name => fixture.workflow.find(name || 'ColorSeed');
  fixture.value = value => { const field = document.getElementById('color-settings-value'); field.value = value; field.dispatchEvent(new Event('input', { bubbles: true })); };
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
  ipcMain.handle('fixture:shell-config', (_event, ...args) => configureShell(...args));
  ipcMain.handle('fixture:project-load', () => persistedProject);
  ipcMain.handle('fixture:project-save', (_event, value) => { persistedProject = value; return true; });
  const preload = path.join(scratch, 'preload.cjs');
  const editsPreload = require('./workflow-edit-fixture.cjs')(ipcMain);
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');${editsPreload}contextBridge.exposeInMainWorld('fixtureReferences',{outputs:(...args)=>ipcRenderer.invoke('fixture:outputs',...args),insertions:(...args)=>ipcRenderer.invoke('fixture:insertions',...args),templateRefs:(...args)=>ipcRenderer.invoke('fixture:template-refs',...args)});contextBridge.exposeInMainWorld('fixtureAuthority',{print:(...args)=>ipcRenderer.invoke('fixture:print-config',...args),compute:(...args)=>ipcRenderer.invoke('fixture:compute-config',...args),shell:(...args)=>ipcRenderer.invoke('fixture:shell-config',...args)});contextBridge.exposeInMainWorld('fixtureProject',{load:()=>ipcRenderer.invoke('fixture:project-load'),save:value=>ipcRenderer.invoke('fixture:project-save',value)});`);
  win = new BrowserWindow({ width: 1360, height: 900, useContentSize: true, show: false,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: 'color-workflow-' + Date.now() } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, done) => done({ cancel: true }));
  let html = fs.readFileSync(path.join(renderer, 'project.html'), 'utf8');
  html = html.replace('<script src="js/workflow.js"></script>', () => '<script>' + instrumented + '</script>');
  html = html.replace('<head>', () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${base.slice(start, end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll('<', '\\u003c')});</script>`);
  const filename = path.join(scratch, 'fixture.html'); fs.writeFileSync(filename, html); await win.loadFile(filename);
  await page('fixture.until(()=>fixture.workflow&&fixture.color())');
  assert.deepEqual(await page('fixture.errorDetails.length?fixture.errorDetails:fixture.data.errors'), [], 'workflow initialization');

  await test('Color loads its raw string, stable index, numeric position and one free text setting', async () => {
    const r = await page(`(()=>{fixture.workflow.open(fixture.color());const panel=document.getElementById('color-settings');return {stored:fixture.workflow.collect().agents.find(n=>n.name==='ColorSeed'),ref:document.getElementById('color-output-ref').textContent,inputs:[...panel.querySelectorAll('input,textarea,select')].map(e=>({id:e.id,type:e.type,value:e.value})),icon:getComputedStyle(panel.querySelector('.agent-color-icon')).maskImage,label:panel.querySelector('label').textContent.trim()}})()`);
    assert.deepEqual(r.stored, { type: 'color', name: 'ColorSeed', x: 480, y: 380, value: '#AbC', colorIndex: 7 });
    assert.equal(r.ref, '{{color_7_out}}'); assert.equal(r.label, 'Colore'); assert.match(r.icon, /paint\.png/);
    assert.deepEqual(r.inputs, [
      { id: 'color-settings-value', type: 'text', value: '#AbC' },
      { id: 'color-settings-picker', type: 'color', value: '#aabbcc' },
    ]);
    assert.equal(await page(`document.getElementById('color-settings-picker').closest('.color-settings-picker-wrap').classList.contains('is-unknown')`), false);
  });
  await test('Data creates empty Color immediately with unique names and indices', async () => {
    const r = await page(`(()=>{document.getElementById('color-settings-close').click();const menu=document.getElementById('add-color'),inside=!!menu.closest('#data-submenu');document.getElementById('workflow-canvas').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:100,clientY:650}));document.getElementById('add-menu-open').click();document.getElementById('data-menu-button').click();const visible=menu.checkVisibility(),colorMask=getComputedStyle(menu.querySelector('.menu-icon-color')).maskImage,numberMask=getComputedStyle(document.querySelector('#add-number .menu-icon-number')).maskImage;menu.click();menu.click();return{inside,visible,colorMask,numberMask,nodes:fixture.workflow.collect().agents.filter(n=>n.type==='color'),dialog:!!document.querySelector('dialog[open]')}})()`);
    assert.equal(r.inside, true); assert.equal(r.visible, true); assert.equal(r.dialog, false); assert.match(r.colorMask,/paint\.png/); assert.match(r.numberMask,/numbers\.png/);
    assert.deepEqual(r.nodes.map(n => [n.name, n.colorIndex, n.value]), [['ColorSeed',7,'#AbC'],['Color',1,''],['Color2',2,'']]);
  });
  await test('the color picker previews rgb/hex text and writes hex into the field', async () => {
    const r = await page(`(()=>{
      const field=document.getElementById('color-settings-value');
      const picker=document.getElementById('color-settings-picker');
      const wrap=picker.closest('.color-settings-picker-wrap');
      const swatch=wrap.querySelector('.color-settings-picker-swatch');
      const snap=()=>({value:field.value,picker:picker.value,unknown:wrap.classList.contains('is-unknown'),preview:getComputedStyle(swatch).backgroundColor,native:getComputedStyle(picker).opacity});
      fixture.workflow.open(fixture.color());
      const fromHex=snap();
      fixture.value('  RGB(255, 0, 127)  ');
      const fromRgb=snap();
      fixture.value('#AbC8');
      const fromShort=snap();
      fixture.value('{{color_7_out}}');
      const fromRef=snap();
      fixture.value('not a color');
      const fromInvalid=snap();
      picker.value='#12abef';
      picker.dispatchEvent(new Event('input',{bubbles:true}));
      return {fromHex,fromRgb,fromShort,fromRef,fromInvalid,picked:snap(),label:picker.getAttribute('aria-label')};
    })()`);
    assert.deepEqual(r.fromHex, { value: '#AbC', picker: '#aabbcc', unknown: false, preview: 'rgb(170, 187, 204)', native: '0' });
    assert.deepEqual(r.fromRgb, { value: '  RGB(255, 0, 127)  ', picker: '#ff007f', unknown: false, preview: 'rgb(255, 0, 127)', native: '0' });
    assert.deepEqual(r.fromShort, { value: '#AbC8', picker: '#aabbcc', unknown: false, preview: 'rgb(170, 187, 204)', native: '0' });
    assert.equal(r.fromRef.unknown, true);
    assert.equal(r.fromInvalid.unknown, true);
    assert.equal(r.fromRef.native, '0');
    assert.deepEqual(r.picked, { value: '#12abef', picker: '#12abef', unknown: false, preview: 'rgb(18, 171, 239)', native: '0' });
    assert.equal(r.label, 'Scegli un colore');
  });
  await test('Save preserves all literal forms, whitespace, unresolved references and empty values', async () => {
    const values = ['rgb(1,2,3)', '#AbC', '#AbC8', '#12aBcD', '#12aBcD90', '  RGB(255, 0, 127)  ', '{{text_1_out}}', 'not a color', ''];
    const r = await page(`(async()=>{const saved=[];fixture.workflow.open(fixture.color('Color'));for(const value of ${JSON.stringify(values)}){fixture.value(value);document.getElementById('color-settings-save').click();await fixture.until(()=>document.getElementById('color-settings-saved').classList.contains('is-visible'));const note=document.getElementById('color-settings-saved').classList.contains('is-visible');await fixture.workflow.save();document.getElementById('color-settings-close').click();fixture.workflow.open(fixture.color('Color'));saved.push({value:document.getElementById('color-settings-value').value,stored:fixture.projectSaves.at(-1).agents.find(n=>n.name==='Color').value,note});}return saved})()`);
    assert.deepEqual(r, values.map(value => ({ value, stored: value, note: true })));
  });
  await test('Color, Boolean, Number and Text settings accept every earlier output family', async () => {
    const r = await page(`(async()=>{
      const cases=[
        ['Text','text','Color {{color_7_out}} Agent {{Alpha_out}} Number {{number_1_out}} Compute {{compute_4_out}} Boolean {{boolean_7_out}}'],
        ['BooleanSeed','boolean','{{color_7_out}}'],
        ['Number','number','{{color_7_out}} {{Alpha_out}}'],
        ['Color','color','{{Alpha_out}} {{number_1_out}} {{compute_4_out}} {{boolean_7_out}} {{text_1_out}} {{shell_1_stdout}} {{open_file_1_path}} {{evaluate_1_out}}'],
      ];
      const out=[];
      for (const [name,kind,value] of cases){
        fixture.workflow.open(fixture.workflow.find(name));
        const field=document.getElementById(kind==='text'?'text-settings-text':kind+'-settings-value');
        const save=document.getElementById(kind+'-settings-save');
        const storedKey=kind==='text'?'text':'value';
        const previous=field.value;
        field.value=value; field.dispatchEvent(new Event('input',{bubbles:true}));
        save.click();
        await fixture.until(()=>fixture.workflow.find(name).dataset[storedKey]===value && document.getElementById(kind+'-settings-saved').classList.contains('is-visible'));
        out.push({name,stored:fixture.workflow.find(name).dataset[storedKey],value,note:document.getElementById(kind+'-settings-saved').classList.contains('is-visible')});
      }
      fixture.workflow.open(fixture.color());
      return out;
    })()`);
    assert.equal(r.length, 4);
    for (const row of r) {
      assert.equal(row.stored, row.value, row.name);
      assert.equal(row.note, true, row.name);
    }
  });
  await test('Save rejects forward output references in Color, Boolean, Number and Text', async () => {
    const r = await page(`(async()=>{
      const cases=[['ColorSeed','color','{{text_1_out}}'],['BooleanSeed','boolean','{{text_1_out}}'],['Number','number','{{text_1_out}}'],['Text','text','{{shell_1_stdout}}']];
      const out=[];
      for (const [name,kind,value] of cases){
        fixture.workflow.open(fixture.workflow.find(name));
        const field=document.getElementById(kind==='text'?'text-settings-text':kind+'-settings-value');
        const error=document.getElementById(kind+'-settings-error');
        const save=document.getElementById(kind+'-settings-save');
        const note=document.getElementById(kind+'-settings-saved');
        const storedKey=kind==='text'?'text':'value';
        const before=fixture.workflow.find(name).dataset[storedKey];
        const previous=field.value;
        field.value=value; field.dispatchEvent(new Event('input',{bubbles:true}));
        save.click();
        await fixture.until(()=>error.textContent);
        out.push({name,error:error.textContent,saved:note.classList.contains('is-visible'),stored:fixture.workflow.find(name).dataset[storedKey],before});
        field.value=previous; field.dispatchEvent(new Event('input',{bubbles:true}));
      }
      fixture.workflow.open(fixture.color());
      return out;
    })()`);
    assert.equal(r.length, 4);
    for (const row of r) {
      assert.equal(row.stored, row.before, row.name);
      assert.equal(row.saved, false, row.name);
      assert.match(row.error, /il modulo sorgente non è ancora stato eseguito/, row.name);
      assert.match(row.error, /\{\{(?:text_1_out|shell_1_stdout)\}\}/, row.name);
    }
  });
  await test('Save rejects output references that do not exist and does not color them', async () => {
    const r = await page(`(async()=>{
      fixture.workflow.open(fixture.color('Color'));
      const field=document.getElementById('color-settings-value');
      const error=document.getElementById('color-settings-error');
      const before=fixture.color('Color').dataset.value;
      field.value='{{color_100020102012010102_out}}'; field.dispatchEvent(new Event('input',{bubbles:true}));
      const highlight=!!field.closest('.out-ref-field').querySelector('[class*="out-ref-mark"]');
      document.getElementById('color-settings-save').click();
      await fixture.until(()=>error.textContent);
      return {error:error.textContent,saved:document.getElementById('color-settings-saved').classList.contains('is-visible'),stored:fixture.color('Color').dataset.value,before,highlight};
    })()`);
    assert.equal(r.stored, r.before);
    assert.equal(r.saved, false);
    assert.equal(r.highlight, false);
    assert.match(r.error, /sconosciuto/);
    assert.match(r.error, /\{\{color_100020102012010102_out\}\}/);
  });
  await test('selection changes, shortcut/direct saves and copy flush pending Color text', async () => {
    const r = await page(`(async()=>{await fixture.workflow.select(fixture.color());fixture.value('rgb(1, 2,3)');await fixture.workflow.select(fixture.workflow.find('Text'));const switched=fixture.color().dataset.value,closed=!document.getElementById('color-settings').checkVisibility();await fixture.workflow.select(fixture.color());fixture.value('#012345');await fixture.workflow.saveDirect();const direct=fixture.projectSaves.at(-1).agents.find(n=>n.name==='ColorSeed').value;fixture.value(' RGB(255,0, 127) ');await fixture.workflow.copy([fixture.color()]);await fixture.workflow.paste();const copied=fixture.selected().find(n=>n.dataset.type==='color');fixture.workflow.open(fixture.color());return{switched,closed,direct,copy:copied.dataset.value,index:copied.dataset.colorIndex}})()`);
    assert.deepEqual({ switched:r.switched, closed:r.closed, direct:r.direct, copy:r.copy }, { switched:'rgb(1, 2,3)', closed:true, direct:'#012345', copy:' RGB(255,0, 127) ' }); assert.notEqual(r.index, '7');
  });
  await test('copy remaps Color references across modules and upstream references inside copied Color values', async () => {
    const r = await page(`(async()=>{document.getElementById('color-settings-close').click();fixture.color().dataset.value='{{text_1_out}}';const names=['Print','Write','Alpha','Text','Shell','Open','Evaluate','Number','BooleanSeed','ColorSeed'];await fixture.workflow.copy(names.map(fixture.workflow.find));await fixture.workflow.paste();return fixture.workflow.collect().agents.filter(n=>fixture.selected().some(el=>el.dataset.name===n.name))})()`);
    const bool=r.find(n=>n.type==='color'), text=r.find(n=>n.type==='text'), tag=`{{color_${bool.colorIndex}_out}}`;
    assert.ok(bool&&text); assert.notEqual(bool.colorIndex,7); assert.equal(bool.value,`{{text_${text.textIndex}_out}}`);
    for (const [type,field] of [['print','source'],['write','source'],['llm','preamble'],['shell','command'],['open','path'],['evaluate','left'],['number','value'],['text','text'],['boolean','value']]) assert.ok(r.find(n=>n.type===type)[field].includes(tag), `${type}.${field} follows copied Color`);
    await page(`fixture.color().dataset.value=' RGB(255,0, 127) '`);
  });
  await test('Color input remaps every upstream output family when producers are copied together', async () => {
    const result = await page(`(async()=>{fixture.workflow.hideMenus();document.getElementById('color-settings-close').click();fixture.color().dataset.value='{{Alpha_out}} {{shell_1_stdout}} {{shell_1_stderr}} {{shell_1_exitcode}} {{text_1_out}} {{open_file_1_path}} {{open_file_1_stream}} {{evaluate_1_out}} {{number_1_out}} {{compute_4_out}} {{boolean_7_out}}';await fixture.workflow.copy(['Alpha','Shell','Text','Open','Evaluate','Number','Compute','BooleanSeed','ColorSeed'].map(fixture.workflow.find));await fixture.workflow.paste();return fixture.workflow.collect().agents.filter(n=>fixture.selected().some(el=>el.dataset.name===n.name))})()`);
    const color = result.find(n=>n.type==='color'), find = type=>result.find(n=>n.type===type);
    assert.equal(color.value,`{{${find('llm').name}_out}} {{shell_${find('shell').shellIndex}_stdout}} {{shell_${find('shell').shellIndex}_stderr}} {{shell_${find('shell').shellIndex}_exitcode}} {{text_${find('text').textIndex}_out}} {{open_file_${find('open').openIndex}_path}} {{open_file_${find('open').openIndex}_stream}} {{evaluate_${find('evaluate').evaluateIndex}_out}} {{number_${find('number').numberIndex}_out}} {{compute_${find('compute').computeIndex}_out}} {{boolean_${find('boolean').booleanIndex}_out}}`);
  });
  await test('settings state the complete engine conversion rules in Italian', async () => {
    const result = await page(`(()=>{fixture.workflow.open(fixture.color());const rules=document.getElementById('color-conversion-rules');return [...rules.querySelectorAll('[data-i18n]')].map(el=>({key:el.dataset.i18n,text:el.textContent}))})()`);
    assert.equal(result.length,6);
    for (const {key,text} of result) assert.equal(text,defaults.it[key],key);
    assert.ok(result.some(row=>row.key.includes('0 to 255')));
    assert.ok(result.some(row=>row.key.includes('#RRGGBBAA')));
    assert.ok(result.some(row=>row.key.includes('empty input')));
    assert.ok(result.some(row=>row.key.includes('original text')));
  });
  await test('Shell type lists system shells and earlier Text outputs with the Text color', async () => {
    const r = await page(`(async()=>{await fixture.workflow.open(fixture.workflow.find('Shell'));const kind=document.getElementById('shell-kind');const command=document.getElementById('shell-command');const timeout=document.getElementById('shell-timeout');await fixture.until(()=>kind.options.length&&!kind.hasAttribute('aria-busy')&&!command.hasAttribute('aria-busy')&&!timeout.hasAttribute('aria-busy'));return{catalog:[...kind.options].some(o=>o.value&&!o.value.startsWith('{{')),text:[...kind.options].some(o=>o.value==='{{text_1_out}}'&&o.classList.contains('text-output-option')),command:[...command.options].map(o=>({value:o.value,text:o.classList.contains('text-output-option')})),timeout:[...timeout.options].map(o=>({value:o.value,number:o.classList.contains('number-output-option')})),later:[...command.options].some(o=>o.value==='{{open_file_1_path}}')}})()`);
    assert.equal(r.catalog, true);
    assert.equal(r.text, true);
    assert.deepEqual(r.command, [{ value: '{{text_1_out}}', text: true }]);
    assert.deepEqual(r.timeout[0], { value: '0', number: false });
    assert.ok(r.timeout.some(item => item.value === '{{number_1_out}}' && item.number));
    assert.equal(r.later, false);
  });
  await test('Color appears in Write, stale Write rejection and Python Print catalogs; Compute stays numeric and Async print stays Boolean', async () => {
    const r = await page(`(async()=>{await fixture.workflow.open(fixture.workflow.find('Write'));const write=document.getElementById('write-settings-source');const current=write.value,available=[...write.options].some(o=>o.value==='{{color_7_out}}'&&o.classList.contains('color-output-option'));fixture.workflow.find('Write').dataset.source=' {{COLOR_999_OUT}} ';await fixture.workflow.open(fixture.workflow.find('Write'));const fallback=[...write.options].some(o=>o.value===' {{COLOR_999_OUT}} '),staleError=document.getElementById('write-settings-error').textContent;fixture.workflow.find('Write').dataset.source='{{color_7_out}}';await fixture.workflow.open(fixture.workflow.find('Print'));const print=[...document.getElementById('print-settings-source').options].some(o=>o.value==='{{color_7_out}}'&&o.classList.contains('color-output-option')),asyncValues=[...document.getElementById('print-settings-async').options].map(o=>o.value);await fixture.workflow.open(fixture.workflow.find('Compute'));const compute=[...document.getElementById('compute-settings-left').options].map(o=>o.value);return{current,available,fallback,staleError,print,compute,asyncValues}})()`);
    assert.equal(r.current,'{{color_7_out}}'); assert.equal(r.available,true); assert.equal(r.fallback,false); assert.ok(r.staleError); assert.equal(r.print,true);
    assert.ok(r.asyncValues.includes('true')); assert.ok(r.asyncValues.includes('false')); assert.ok(r.asyncValues.includes('{{boolean_7_out}}')); assert.ok(r.asyncValues.every(value=>value==='true'||value==='false'||/^\{\{boolean_/.test(value)));
    assert.ok(r.compute.length); assert.ok(r.compute.every(value=>/^\{\{(?:number|compute)_/.test(value)));
  });
  await test('Color markup is highlighted in every free text editor without changing Text and Number colors', async () => {
    const r = await page(`(async()=>{const editors=[['Alpha','agent-preamble'],['Text','text-settings-text'],['Number','number-settings-value'],['BooleanSeed','boolean-settings-value'],['ColorSeed','color-settings-value']];const results=[];for(const[name,id]of editors){await fixture.workflow.open(fixture.workflow.find(name));const field=document.getElementById(id);if(!field)throw Error('Missing '+id);field.value='{{color_7_out}} {{NUMBER_1_OUT}} {{text_1_out}} {{boolean_7_out}} {{color_99_out}} {{color_100020102012010102_out}}';field.dispatchEvent(new Event('input',{bubbles:true}));const wrap=field.closest('.out-ref-field');results.push({name,color:!!wrap.querySelector('.out-ref-mark-color'),number:!!wrap.querySelector('.out-ref-mark-number'),text:!!wrap.querySelector('.out-ref-mark-text'),boolean:!!wrap.querySelector('.out-ref-mark-boolean'),marks:[...wrap.querySelectorAll('[class*="out-ref-mark"]')].map(el=>el.textContent).sort()});}return results})()`);
    assert.equal(r.length,5); assert.ok(r.every(row=>row.color&&row.number&&row.text&&row.boolean));
    for (const row of r) {
      assert.deepEqual(row.marks, ['{{NUMBER_1_OUT}}', '{{boolean_7_out}}', '{{color_7_out}}', '{{text_1_out}}']);
    }
    await page(`document.getElementById('color-settings-close').click()`);
  });
  await test('Test Execution is visible disabled and direct helper cannot run Color or save first', async () => {
    const r = await page(`(async()=>{fixture.workflow.clear();const node=fixture.color();node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:500,clientY:350}));const button=document.getElementById('agent-test-execution'),state={visible:button.checkVisibility(),disabled:button.disabled},before=fixture.nodeRuns.length,saves=fixture.projectSaves.length;button.click();await fixture.workflow.test(node);const path=fixture.workflow.path();return{state,calls:fixture.nodeRuns.length-before,saves:fixture.projectSaves.length-saves,dialog:document.getElementById('execution-dialog').open,path:path.ok,included:path.nodes.some(n=>n.dataset.type==='color')}})()`);
    assert.deepEqual(r,{state:{visible:true,disabled:true},calls:0,saves:0,dialog:false,path:true,included:true});
  });
  await test('sidebar follows selection, closes on section change/deletion and preserves movement', async () => {
    const r = await page(`(async()=>{fixture.workflow.open(fixture.color());fixture.workflow.position(fixture.color(),540,410);await fixture.workflow.save();const pos=fixture.projectSaves.at(-1).agents.find(n=>n.name==='ColorSeed');document.getElementById('nav-usage').click();const sectionClosed=!document.getElementById('color-settings').checkVisibility();document.getElementById('nav-workflow').click();fixture.workflow.open(fixture.color('Color2'));const one=fixture.workflow.deleteMessage([fixture.color('Color2')]),many=fixture.workflow.deleteMessage([fixture.color('Color2'),fixture.color('Color')]);fixture.workflow.remove([fixture.color('Color2')]);return{x:pos.x,y:pos.y,sectionClosed,removed:!fixture.color('Color2'),closed:!document.getElementById('color-settings').checkVisibility(),one,many}})()`);
    assert.deepEqual(r,{x:540,y:410,sectionClosed:true,removed:true,closed:true,one:'Delete this color module?',many:'Delete these color modules?'});
  });
  await test('both themes render the sidebar, nested Data menu and output reference colors without overflow', async () => {
    win.setContentSize(1180,740);
    await page(`(()=>{for(const node of document.querySelectorAll('.workflow-node'))node.style.visibility=node===fixture.color()?'':'hidden';document.getElementById('workflow-edges').style.visibility='hidden';fixture.workflow.position(fixture.color(),190,235);fixture.workflow.clear();fixture.workflow.hideMenus();fixture.workflow.open(fixture.color());fixture.value('{{color_7_out}}');document.documentElement.style.setProperty('--settings-sidebar-width','320px')})()`);
    for (const theme of ['light','dark']) {
      await page(`(async()=>{document.documentElement.dataset.theme='${theme}';await fixture.capturePause()})()`);
      const colors = await page(`(async()=>{const panel=document.getElementById('color-settings'),ref=getComputedStyle(document.getElementById('color-output-ref')).color,icon=getComputedStyle(panel.querySelector('.agent-color-icon')).color,mark=getComputedStyle(panel.querySelector('.out-ref-mark-color')).backgroundColor,overflow=panel.scrollWidth>panel.clientWidth+1;await fixture.workflow.open(fixture.workflow.find('Write'));const write=getComputedStyle(document.getElementById('write-settings-source')).color;await fixture.workflow.open(fixture.workflow.find('Print'));const print=getComputedStyle(document.getElementById('print-settings-source')).color;await fixture.workflow.open(fixture.workflow.find('Number'));const number=getComputedStyle(document.getElementById('number-output-ref')).color;await fixture.workflow.open(fixture.workflow.find('Text'));const text=getComputedStyle(document.getElementById('text-output-ref')).color;await fixture.workflow.open(fixture.workflow.find('BooleanSeed'));const boolean=getComputedStyle(document.getElementById('boolean-output-ref')).color;fixture.workflow.open(fixture.color());fixture.value('{{color_7_out}}');return{ref,icon,mark,write,print,number,text,boolean,overflow}})()`);
      assert.match(colors.ref,/oklab/); assert.notEqual(colors.icon,colors.ref); assert.equal(colors.write,colors.ref); assert.equal(colors.print,colors.ref); assert.notEqual(colors.number,colors.ref); assert.notEqual(colors.text,colors.ref); assert.notEqual(colors.number,colors.text); assert.notEqual(colors.boolean,colors.ref); assert.equal(colors.overflow,false); assert.ok(colors.mark&&!colors.mark.endsWith('/ 0)'));
      await page('fixture.capturePause()'); fs.writeFileSync(path.join(screenshotRoot,`YAAM-workflow-color-sidebar-${theme}.png`),(await win.webContents.capturePage()).toPNG());
      await page(`(async()=>{document.getElementById('workflow-canvas').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:250,clientY:290}));document.getElementById('add-menu-open').click();document.getElementById('data-menu-button').click();await fixture.capturePause()})()`);
      assert.equal(await page(`document.getElementById('add-color').checkVisibility()`),true);
      fs.writeFileSync(path.join(screenshotRoot,`YAAM-workflow-color-menu-${theme}.png`),(await win.webContents.capturePage()).toPNG());
      await page(`fixture.workflow.hideMenus();fixture.workflow.open(fixture.workflow.find('Text'));document.getElementById('text-settings-text').value='{{color_7_out}}\\n{{number_1_out}}\\n{{text_1_out}}';document.getElementById('text-settings-text').dispatchEvent(new Event('input',{bubbles:true}))`);
      await page('fixture.capturePause()'); fs.writeFileSync(path.join(screenshotRoot,`YAAM-workflow-color-references-${theme}.png`),(await win.webContents.capturePage()).toPNG());
      await page(`fixture.workflow.open(fixture.color());fixture.value('{{color_7_out}}')`);
    }
    await page(`for(const node of document.querySelectorAll('.workflow-node'))node.style.visibility='';document.getElementById('workflow-edges').style.visibility=''`);
  });
  await test('project save and renderer reload retain Color values, indices, copies and edges', async () => {
    const saved = await page(`(async()=>{fixture.workflow.open(fixture.color());fixture.value(' RGB(255,0, 127) ');await fixture.workflow.save();return fixture.projectSaves.at(-1)})()`);
    await win.loadFile(filename); await page('fixture.until(()=>fixture.workflow&&fixture.color())');
    const loaded = await page('fixture.workflow.collect()');
    assert.deepEqual(loaded.agents.filter(n=>n.type==='color'),saved.agents.filter(n=>n.type==='color'));
    assert.deepEqual(loaded.edges,saved.edges); assert.equal(loaded.agents.find(n=>n.name==='ColorSeed').value,' RGB(255,0, 127) ');
    assert.equal(new Set(loaded.agents.filter(n=>n.type==='color').map(n=>n.colorIndex)).size,loaded.agents.filter(n=>n.type==='color').length);
  });
  await test('no renderer errors or unhandled rejections', async () => assert.deepEqual(await page('fixture.errorDetails.length?fixture.errorDetails:fixture.data.errors'),[]));
  process.stdout.write(JSON.stringify({total,passed:total-failures.length,failures},null,2)+'\n');
  win.destroy(); app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');app.exit(1);});
