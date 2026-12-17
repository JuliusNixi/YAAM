/* Offline test of real workflow key handlers and context-menu deletion.
 * Run: node_modules/.bin/electron tests/workflow-delete-shortcut.electron.cjs
 * Hidden Electron window, memory-only project, no providers or native dialogs.
 */
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const renderer = path.resolve(__dirname, '../src/renderer');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-workflow-delete-ui-'));
app.setPath('userData', path.join(scratch, 'data'));
app.setPath('sessionData', path.join(scratch, 'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const base = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const begin = base.indexOf('function mocks() {'), end = base.indexOf('\nfunction page(script)', begin);
assert.ok(begin >= 0 && end > begin);
const seed = {
  agents: [
    { type: 'text', name: 'TextA', x: 100, y: 160, text: 'Alpha', textIndex: 1 },
    { type: 'text', name: 'TextB', x: 330, y: 160, text: 'Beta', textIndex: 2 },
    { type: 'text', name: 'TextC', x: 560, y: 160, text: 'Gamma', textIndex: 3 },
    { type: 'shell', name: 'Shell', x: 790, y: 160, command: 'echo offline', shellIndex: 1 },
  ],
  startPoint: { x: 24, y: 160 }, stopPoint: { x: 1020, y: 160 },
  edges: [['__start__', 'TextA'], ['TextA', 'TextB'], ['TextB', 'TextC'], ['TextC', 'Shell'], ['Shell', '__stop__']]
    .map(([from,to]) => ({from:{name:from,pin:'right'},to:{name:to,pin:'left'}})),
  view: { x: 0, y: 0, zoom: 1 },
};
let win, total = 0, loadCount = 0;
const failures = [], allErrors = [];
const page = script => win.webContents.executeJavaScript(script, true);
function setup(translations, workflow) {
  fixture.errorDetails = [];
  fixture.confirms = []; fixture.confirmAnswers = []; fixture.confirmHolds = [];
  fixture.holdConfirm = false; fixture.savedProjects = []; fixture.dirtyCalls = [];
  window.addEventListener('error', event => fixture.errorDetails.push(event.message));
  window.addEventListener('unhandledrejection', event => fixture.errorDetails.push(event.reason?.stack || String(event.reason)));
  YAAM.getI18nSync = () => ({language:'it',translations:translations.it||{},languages:[]});
  YAAM.getProject = async () => ({ok:true,root:'/offline/delete-shortcut-project',workflow});
  YAAM.saveProject = async value => {fixture.savedProjects.push(JSON.parse(JSON.stringify(value)));return{ok:true};};
  YAAM.setProjectDirty = value => fixture.dirtyCalls.push(value);
  YAAM.listRuns = async () => ({ok:true,runs:[]});
  YAAM.listKnowledgeBase = async () => ({ok:true,resources:[]});
  YAAM.listShells = async () => ({ok:true,default:'fixture',shells:[{id:'fixture',name:'Offline shell'}]});
  YAAM.getUsage = async () => ({ok:true,providers:[]});
  YAAM.confirm = async (...args) => {
    fixture.confirms.push(args);
    if(fixture.holdConfirm) return new Promise(resolve=>fixture.confirmHolds.push(resolve));
    return fixture.confirmAnswers.length ? fixture.confirmAnswers.shift() : true;
  };
  YAAM.showWarning = async () => {};
  fixture.key = (options={}, target='canvas') => {
    const el = typeof target==='string' ? target==='body' ? document.body : target==='canvas' ? document.getElementById('workflow-canvas') : document.querySelector(target) : target;
    if(target==='body'||target==='canvas') document.activeElement?.blur?.();
    else el.focus?.();
    const event = new KeyboardEvent('keydown',{key:'Backspace',code:'Backspace',ctrlKey:true,bubbles:true,cancelable:true,...options});
    el.dispatchEvent(event);
    return event.defaultPrevented;
  };
  fixture.summary = () => {
    const workflow=fixture.workflow.collect();
    return{names:workflow.agents.map(node=>node.name),edges:workflow.edges.map(edge=>edge.from.name+'>'+edge.to.name),start:!!workflow.startPoint,stop:!!workflow.stopPoint,dirty:fixture.workflow.dirty()};
  };
}
async function loadFixture(workflowSeed=seed) {
  if(loadCount) allErrors.push(...await page('fixture.errorDetails'));
  const source = fs.readFileSync(path.join(renderer, 'js/workflow.js'), 'utf8');
  const hook = source.lastIndexOf('\n}'); assert.ok(hook > source.indexOf('function collectWorkflow'));
  const instrumented=source.slice(0,hook)+`\n  fixture.workflow={collect:collectWorkflow,find:findNodeByName,save:saveProjectShortcut,open:openSettingsFor,section:name=>document.getElementById("nav-"+name).click(),clear:clearSelection,dirty:()=>dirty,select:(names=[],connections=[])=>{clearSelection();for(const name of names)findNodeByName(name)?.classList.add('is-selected');selectedEdges=new Set(edges.filter(edge=>connections.includes(edge.fromName+'>'+edge.toName)));paintSelectedEdges();}};\n`+source.slice(hook);
  let html=fs.readFileSync(path.join(renderer,'project.html'),'utf8');
  html=html.replace('<script src="js/workflow.js"></script>',()=>'<script>'+instrumented+'</script>');
  html=html.replace('<head>',()=>`<head><base href="${pathToFileURL(renderer+path.sep).href}"><script>${base.slice(begin,end)};mocks();(${setup})(${JSON.stringify(defaults).replaceAll('<','\\u003c')},${JSON.stringify(workflowSeed).replaceAll('<','\\u003c')});</script>`);
  const filename=path.join(scratch,`fixture-${++loadCount}.html`);fs.writeFileSync(filename,html);
  await win.loadFile(filename);
  await page(`fixture.until(()=>fixture.workflow&&document.querySelectorAll('.workflow-node').length>=${workflowSeed.agents.length})`);
  assert.deepEqual(await page('fixture.errorDetails'),[],'workflow initialization');
  await page(`fixture.workflow.section('workflow');document.activeElement?.blur?.()`);
}
async function test(name,run,{reload=true}={}) {
  total++;
  try{if(reload)await loadFixture();await run();process.stdout.write(`PASS ${name}\n`);}
  catch(error){failures.push({name,message:error.message});process.stdout.write(`FAIL ${name}: ${error.stack}\n`);}
}
async function main() {
  await app.whenReady();
  win=new BrowserWindow({width:1360,height:900,useContentSize:true,show:false,webPreferences:{contextIsolation:true,sandbox:true,backgroundThrottling:false,partition:'delete-shortcut-'+Date.now()}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_request,done)=>done({cancel:true}));

  await test('Ctrl+Backspace on the canvas deletes the selected module and its incident edges',async()=>{
    const result=await page(`(async()=>{fixture.workflow.select(['TextB']);const prevented=fixture.key();await fixture.settle();return{prevented,summary:fixture.summary(),confirms:fixture.confirms,dirtyCalls:fixture.dirtyCalls}})()`);
    assert.equal(result.prevented,true);assert.deepEqual(result.summary.names,['TextA','TextC','Shell']);assert.deepEqual(result.summary.edges,['__start__>TextA','TextC>Shell','Shell>__stop__']);assert.equal(result.summary.dirty,true);assert.ok(result.dirtyCalls.includes(true));assert.deepEqual(result.confirms,[['Delete','Delete this text module?']]);
  });
  await test('Cmd+Backspace from the body deletes Shell and closes its settings',async()=>{
    const result=await page(`(async()=>{const node=fixture.workflow.find('Shell');await fixture.workflow.open(node);fixture.workflow.select(['Shell']);const prevented=fixture.key({ctrlKey:false,metaKey:true},'body');await fixture.settle();return{prevented,summary:fixture.summary(),panel:document.getElementById('shell-settings').checkVisibility(),confirms:fixture.confirms}})()`);
    assert.equal(result.prevented,true);assert.deepEqual(result.summary.names,['TextA','TextB','TextC']);assert.equal(result.summary.edges.length,3);assert.equal(result.panel,false);assert.deepEqual(result.confirms,[['Delete','Delete this shell module?']]);
  });
  await test('one selected edge is deleted without deleting either endpoint',async()=>{
    const result=await page(`(async()=>{fixture.workflow.select([],['TextA>TextB']);const prevented=fixture.key();await fixture.settle();return{prevented,summary:fixture.summary(),confirms:fixture.confirms}})()`);
    assert.equal(result.prevented,true);assert.deepEqual(result.summary.names,seed.agents.map(node=>node.name));assert.equal(result.summary.edges.length,4);assert.ok(!result.summary.edges.includes('TextA>TextB'));assert.deepEqual(result.confirms,[['Delete','Delete this connection?']]);
  });
  await test('multiple selected edges are deleted in a single confirmation',async()=>{
    const result=await page(`(async()=>{fixture.workflow.select([],['TextA>TextB','TextC>Shell']);fixture.key({ctrlKey:false,metaKey:true});await fixture.settle();return{summary:fixture.summary(),confirms:fixture.confirms}})()`);
    assert.equal(result.summary.names.length,4);assert.deepEqual(result.summary.edges,['__start__>TextA','TextB>TextC','Shell>__stop__']);assert.deepEqual(result.confirms,[['Delete','Delete these connections?']]);
  });
  await test('multiple modules and mixed node/edge selections use the existing selection deletion behavior',async()=>{
    const multiple=await page(`(async()=>{fixture.workflow.select(['TextA','TextB']);fixture.key();await fixture.settle();return{summary:fixture.summary(),confirms:fixture.confirms}})()`);
    assert.deepEqual(multiple.summary.names,['TextC','Shell']);assert.deepEqual(multiple.summary.edges,['TextC>Shell','Shell>__stop__']);assert.deepEqual(multiple.confirms,[['Delete','Delete these text modules?']]);
    await loadFixture();
    const mixed=await page(`(async()=>{fixture.workflow.select(['TextB'],['TextC>Shell']);fixture.key();await fixture.settle();return{summary:fixture.summary(),confirms:fixture.confirms}})()`);
    assert.deepEqual(mixed.summary.names,['TextA','TextC','Shell']);assert.deepEqual(mixed.summary.edges,['__start__>TextA','Shell>__stop__']);assert.deepEqual(mixed.confirms,[['Delete','Delete the selected items?']]);
  });
  await test('Cancel preserves nodes, edges, selection and the clean project state',async()=>{
    const result=await page(`(async()=>{fixture.workflow.select(['TextB'],['TextC>Shell']);fixture.confirmAnswers.push(false);const before=fixture.summary(),prevented=fixture.key();await fixture.settle();return{before,after:fixture.summary(),prevented,selected:fixture.workflow.find('TextB').classList.contains('is-selected'),confirms:fixture.confirms.length}})()`);
    assert.deepEqual(result.after,result.before);assert.equal(result.prevented,true);assert.equal(result.selected,true);assert.equal(result.confirms,1);assert.equal(result.after.dirty,false);
  });
  await test('holding or retriggering the shortcut while confirmation is pending never opens duplicate confirmations',async()=>{
    const result=await page(`(async()=>{fixture.workflow.select(['TextB']);fixture.holdConfirm=true;fixture.key();await fixture.until(()=>fixture.confirmHolds.length===1);fixture.workflow.select(['TextA']);for(let i=0;i<8;i++)fixture.key({repeat:i%2===0});const pending={count:fixture.confirms.length,summary:fixture.summary()};fixture.confirmHolds.shift()(true);await fixture.settle();fixture.key({repeat:true});await fixture.settle();return{pending,after:fixture.summary(),confirms:fixture.confirms.length}})()`);
    assert.equal(result.pending.count,1);assert.equal(result.pending.summary.names.length,4);assert.equal(result.confirms,1);assert.deepEqual(result.after.names,['TextA','TextC','Shell']);
  });
  await test('inputs, textarea, select and inherited contenteditable text keep normal editing behavior',async()=>{
    const result=await page(`(async()=>{fixture.workflow.select(['TextB']);const targets=[];for(const tag of ['input','textarea','select']){const el=document.createElement(tag);if(tag==='select')el.append(new Option('Option','one'));else el.value='Some text';document.getElementById('workflow-view').append(el);targets.push(el);}const editor=document.createElement('div');editor.contentEditable='true';editor.innerHTML='<span>Editable text</span>';document.getElementById('workflow-view').append(editor);targets.push(editor,editor.firstChild);const textbox=document.createElement('div');textbox.setAttribute('role','textbox');textbox.tabIndex=0;document.getElementById('workflow-view').append(textbox);targets.push(textbox);const prevented=[];for(const target of targets){prevented.push(fixture.key({},target));prevented.push(fixture.key({ctrlKey:false,metaKey:true},target));}targets[0].focus();const activeEditorEvent=new KeyboardEvent('keydown',{key:'Backspace',ctrlKey:true,bubbles:true,cancelable:true});document.getElementById('workflow-canvas').dispatchEvent(activeEditorEvent);prevented.push(activeEditorEvent.defaultPrevented);await fixture.settle();targets.filter(el=>el.parentElement).forEach(el=>el.remove());return{prevented,summary:fixture.summary(),confirms:fixture.confirms.length}})()`);
    assert.ok(result.prevented.every(value=>value===false));assert.equal(result.confirms,0);assert.equal(result.summary.names.length,4);assert.equal(result.summary.dirty,false);
  });
  await test('Chat, Knowledge Base and Usage pages do not delete a retained workflow selection',async()=>{
    const result=await page(`(async()=>{fixture.workflow.select(['TextB']);const prevented=[];for(const section of ['chat','kb','usage']){fixture.workflow.section(section);await fixture.settle();prevented.push(fixture.key({},'body'));prevented.push(fixture.key({ctrlKey:false,metaKey:true},'canvas'));}fixture.workflow.section('workflow');return{prevented,summary:fixture.summary(),confirms:fixture.confirms.length,runs:fixture.data.calls.length}})()`);
    assert.ok(result.prevented.every(value=>value===false));assert.equal(result.confirms,0);assert.equal(result.runs,0);assert.equal(result.summary.names.length,4);assert.equal(result.summary.dirty,false);
  });
  await test('open dialogs block deletion even when the event targets the canvas',async()=>{
    const result=await page(`(async()=>{fixture.workflow.select(['TextB']);const dialog=document.getElementById('run-dialog');dialog.showModal();const prevented=[fixture.key({},'body'),fixture.key({ctrlKey:false,metaKey:true},'canvas')];await fixture.settle();dialog.close();return{prevented,summary:fixture.summary(),confirms:fixture.confirms.length}})()`);
    assert.deepEqual(result.prevented,[false,false]);assert.equal(result.confirms,0);assert.equal(result.summary.names.length,4);
  });
  await test('plain Backspace, Alt, Shift, composing and repeated events cannot start deletion',async()=>{
    const result=await page(`(async()=>{fixture.workflow.select(['TextB']);const variants=[{ctrlKey:false},{altKey:true},{shiftKey:true},{isComposing:true},{repeat:true},{key:'Delete',code:'Delete'},{keyCode:229},{ctrlKey:false,metaKey:true,shiftKey:true}];const prevented=variants.map(options=>fixture.key(options));await fixture.settle();return{prevented,summary:fixture.summary(),confirms:fixture.confirms.length}})()`);
    assert.deepEqual(result.prevented,[false,false,false,false,true,false,false,false]);assert.equal(result.confirms,0);assert.equal(result.summary.names.length,4);assert.equal(result.summary.dirty,false);
  });
  await test('without a selection the shortcut leaves both the graph and default key behavior intact',async()=>{
    const result=await page(`(async()=>{fixture.workflow.clear();const prevented=[fixture.key(),fixture.key({ctrlKey:false,metaKey:true},'body')];await fixture.settle();return{prevented,summary:fixture.summary(),confirms:fixture.confirms.length}})()`);
    assert.deepEqual(result.prevented,[false,false]);assert.equal(result.confirms,0);assert.equal(result.summary.names.length,4);assert.equal(result.summary.dirty,false);
  });
  await test('shortcut deletion has the same result and confirmation as the Delete menu',async()=>{
    const menu=await page(`(async()=>{fixture.workflow.select(['TextB'],['TextC>Shell']);document.getElementById('delete-selection').click();await fixture.settle();return{summary:fixture.summary(),confirms:fixture.confirms}})()`);
    await loadFixture();
    const keyboard=await page(`(async()=>{fixture.workflow.select(['TextB'],['TextC>Shell']);fixture.key();await fixture.settle();return{summary:fixture.summary(),confirms:fixture.confirms}})()`);
    assert.deepEqual(keyboard,menu);
  });
  await test('saving and reopening the in-memory snapshot keeps deleted modules and incident edges absent',async()=>{
    const saved=await page(`(async()=>{fixture.workflow.select(['TextB']);fixture.key({ctrlKey:false,metaKey:true});await fixture.settle();const ok=await fixture.workflow.save();return{ok,workflow:fixture.savedProjects.at(-1),dirty:fixture.summary().dirty}})()`);
    assert.equal(saved.ok,true);assert.equal(saved.dirty,false);assert.ok(saved.workflow.agents.every(node=>node.name!=='TextB'));assert.ok(saved.workflow.edges.every(edge=>edge.from.name!=='TextB'&&edge.to.name!=='TextB'));
    await loadFixture(saved.workflow);
    const reopened=await page('fixture.summary()');assert.deepEqual(reopened.names,['TextA','TextC','Shell']);assert.deepEqual(reopened.edges,['__start__>TextA','TextC>Shell','Shell>__stop__']);assert.equal(reopened.dirty,false);
  });
  await test('no renderer errors, promise rejections or provider calls',async()=>{
    allErrors.push(...await page('fixture.errorDetails'));assert.deepEqual(allErrors,[]);assert.deepEqual(await page('fixture.data.calls'),[]);
  },{reload:false});
  process.stdout.write(JSON.stringify({total,passed:total-failures.length,failures},null,2)+'\n');
  win.destroy();app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');app.exit(1);});
