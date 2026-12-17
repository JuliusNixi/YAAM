const {renderContent,stopContentRenderer}=require('../src/main/content-renderer');
/* Real Knowledge Base explorer, picker and Chat renderer with offline IPC.
 * Extract only the self-contained picker block; never load the workflow engine,
 * application preload, provider processes or user files.
 * Run: node_modules/.bin/electron tests/kb-system-picker.electron.cjs
 */
const {app,BrowserWindow,ipcMain}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {mcpFolder,SYSTEM_MCPS}=require('../src/shared/kb');
const defaults=require('./flat-translations.cjs');
const renderer=path.resolve(__dirname,'../src/renderer');
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'YAAM-system-picker-'));
app.setPath('userData',path.join(scratch,'data'));app.setPath('sessionData',path.join(scratch,'sessions'));app.commandLine.appendSwitch('disable-background-networking');
const shared=fs.readFileSync(path.join(__dirname,'chat-ui.electron.cjs'),'utf8');
const mocksStart=shared.indexOf('function mocks() {'),mocksEnd=shared.indexOf('\nfunction page(script)',mocksStart);
const workflow=fs.readFileSync(path.join(renderer,'js/workflow.js'),'utf8');
const pickerStart=workflow.indexOf('  const agentKbList = document.getElementById("agent-kb-list");');
const pickerEnd=workflow.indexOf('\n  function saveAgentSettings()',pickerStart);
assert.ok(mocksStart>=0&&mocksEnd>mocksStart,'shared offline mocks remain available');
assert.ok(pickerStart>=0&&pickerEnd>pickerStart,'self-contained workflow picker block remains available');
const pickerSource=workflow.slice(pickerStart,pickerEnd);
assert.match(pickerSource,/async function openKbPicker\(/);
assert.equal(pickerSource.includes('function saveAgentSettings'),false);
const resources=[{kind:'file',name:'Analisi.md',path:'Analisi.md'},{kind:'file',name:'Appunti.md',path:'Appunti.md'},mcpFolder()];
let win,total=0;const failures=[];
const page=script=>win.webContents.executeJavaScript(script,true);
async function test(name,run){total++;try{await run();process.stdout.write(`PASS ${name}\n`);}catch(error){failures.push({name,error:error.message});process.stdout.write(`FAIL ${name}: ${error.stack}\n`);}}
function setup(resources,italian){
  fixture.language='it';fixture.resources=resources;fixture.catalogCalls=0;
  YAAM.getI18nSync=()=>({language:fixture.language,translations:fixture.language==='it'?italian:{},languages:[]});
  YAAM.listKnowledgeBase=async()=>{fixture.catalogCalls++;return{ok:true,resources:JSON.parse(JSON.stringify(resources))};};
  fixture.data.chats['system-picker-chat']={id:'system-picker-chat',title:'Chat con strumenti di sistema',provider:'openai',model:'gpt-5.4',effort:'high',permissionMode:'ask',messages:[{role:'user',content:'Una chat per verificare gli strumenti di sistema.'}],kb:[]};
  fixture.picker=()=>document.getElementById('kb-pick-dialog');
  fixture.systemRows=()=>[...document.querySelectorAll('#kb-pick-list [data-kb-system="true"]')];
  fixture.pickerRows=()=>[...document.querySelectorAll('#kb-pick-list [data-kb-id]')];
  fixture.selection=()=>fixture.pickerRows().filter(row=>row.classList.contains('is-selected')).map(row=>row.dataset.kbId);
  fixture.systemState=()=>fixture.systemRows().map(row=>({id:row.dataset.kbId,label:row.querySelector('.kb-explorer-label').textContent,selected:row.classList.contains('is-selected'),disabled:row.getAttribute('aria-disabled'),checked:row.querySelector('input').checked,checkboxDisabled:row.querySelector('input').disabled,title:row.title,type:row.querySelector('.kb-explorer-type').textContent}));
  fixture.systemCount=resources.find(item=>item.name==='MCP').children.filter(item=>item.system).length;
  fixture.openChatPicker=async()=>{document.getElementById('chat-kb-add').click();await fixture.until(()=>fixture.picker().open&&fixture.systemRows().length===fixture.systemCount);};
  fixture.row=id=>document.querySelector('#kb-pick-list [data-kb-id="'+id+'"]');
  fixture.toggleAll=checked=>{const all=document.getElementById('kb-pick-all');all.checked=checked;all.dispatchEvent(new Event('change',{bubbles:true}));};
}
const systemIds=SYSTEM_MCPS.map(item=>`mcp:${item.server}/${item.name}`);
const whiteboardId='mcp:YAAM_whiteboard/YAAM_whiteboard';
function assertLocked(rows,selected=true){assert.deepEqual(rows.map(row=>row.id),systemIds);for(const row of rows){const on=typeof selected==='function'?selected(row.id):selected;assert.equal(row.selected,on);assert.equal(row.checked,on);assert.equal(row.disabled,'true');assert.equal(row.checkboxDisabled,true);}}
async function main(){
  await app.whenReady();
  const preload=path.join(scratch,'rendering-preload.cjs');
  fs.writeFileSync(preload,"const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('fixture:render-content',payload)});");
  ipcMain.on('fixture:render-content',async(event,payload)=>{event.returnValue=await renderContent(payload);});
win=new BrowserWindow({width:1100,height:800,useContentSize:true,show:false,webPreferences:{preload,contextIsolation:true,sandbox:true,backgroundThrottling:false,partition:'system-picker-'+Date.now()}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_d,cb)=>cb({cancel:true}));
  let html=fs.readFileSync(path.join(renderer,'project.html'),'utf8');
  const workflowScript='<script src="js/workflow.js"></script>';
  assert.equal(html.split(workflowScript).length,2,'workflow script has a unique injection point');
  html=html.replace(workflowScript,`<script>(()=>{let pendingKb=[];${pickerSource}\nwindow.YAAMKbPicker={open:openKbPicker};})();</script>`);
  html=html.replace('<head>',`<head><base href="${pathToFileURL(renderer+path.sep).href}"><script>${shared.slice(mocksStart,mocksEnd)};mocks();(${setup})(${JSON.stringify(resources).replaceAll('<','\\u003c')},${JSON.stringify(defaults.it).replaceAll('<','\\u003c')});</script>`);
  const file=path.join(scratch,'fixture.html');fs.writeFileSync(file,html);await win.loadFile(file);
  await page(`(async()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');document.getElementById('nav-workflow').classList.remove('menu-active');document.getElementById('nav-chat').classList.add('menu-active');YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="system-picker-chat"] .chat-history-open'));fixture.click('[data-chat-id="system-picker-chat"] .chat-history-open');await fixture.until(()=>YAAMChat.active()?.id==='system-picker-chat'&&!document.getElementById('chat-model').disabled)})()`);

  await test('the actual Chat + opens all canonical system tools selected and locked',async()=>{
    const rows=await page(`(async()=>{await fixture.openChatPicker();return fixture.systemState()})()`);assertLocked(rows);
    assert.deepEqual(rows.map(row=>row.label),SYSTEM_MCPS.map(item=>item.label));
    for(const [index,row]of rows.entries()){assert.equal(row.type,'MCP di sistema');assert.ok(row.title.includes(defaults.it[SYSTEM_MCPS[index].description]));assert.ok(row.title.includes(defaults.it['Automatically managed by the chat. Cannot be deselected.']));}
    assert.deepEqual(await page('fixture.selection()'),systemIds);
  });
  await test('the optional remote desktop starts unselected and can be added and removed',async()=>{
    const rdp = await page(`(() => {
      const row = fixture.row('mcp:YAAM_RDP_client/YAAM_RDP_client');
      const initial = row.classList.contains('is-selected');
      row.click();
      const selected = row.classList.contains('is-selected');
      row.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
      return { initial, selected, cleared: !row.classList.contains('is-selected'), label: row.querySelector('.kb-explorer-type').textContent };
    })()`);
    assert.deepEqual(rdp, { initial: false, selected: true, cleared: true, label: 'MCP' });
  });
  await test('mouse, modifier clicks, disabled checkbox and keyboard leave the system selection unchanged',async()=>{
    const result=await page(`(()=>{const snapshots=[];for(const row of fixture.systemRows()){for(const modifiers of [{},{ctrlKey:true},{metaKey:true}]){row.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,...modifiers}));snapshots.push(fixture.systemState());}row.querySelector('input').click();for(const key of ['Enter',' ']){row.focus();row.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));row.dispatchEvent(new KeyboardEvent('keyup',{key,bubbles:true,cancelable:true}));}snapshots.push(fixture.systemState());}return snapshots})()`);
    for(const rows of result)assertLocked(rows);
  });
  await test('ordinary selection, Ctrl multi-select, select all and clear all preserve locked tools',async()=>{
    const result=await page(`(()=>{fixture.row('file:Analisi.md').click();const ordinary={ids:fixture.selection(),system:fixture.systemState()};fixture.row('file:Appunti.md').dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true}));const multiple={ids:fixture.selection(),system:fixture.systemState()};fixture.toggleAll(true);const all={ids:fixture.selection(),system:fixture.systemState(),checked:document.getElementById('kb-pick-all').checked,total:fixture.pickerRows().length};fixture.toggleAll(false);const cleared={ids:fixture.selection(),system:fixture.systemState(),checked:document.getElementById('kb-pick-all').checked};return{ordinary,multiple,all,cleared}})()`);
    for(const state of Object.values(result))assertLocked(state.system);assert.deepEqual(result.ordinary.ids,['file:Analisi.md',...systemIds]);assert.deepEqual(result.multiple.ids,['file:Analisi.md','file:Appunti.md',...systemIds]);assert.equal(result.all.ids.length,result.all.total);assert.equal(result.all.checked,true);assert.deepEqual(result.cleared.ids,systemIds);assert.equal(result.cleared.checked,false);
  });
  await test('YAAM_print is visible, selectable and deselectable as an ordinary Chat MCP',async()=>{
    const result=await page(`(()=>{const row=fixture.row('mcp:YAAM/YAAM_print');const initial={label:row.querySelector('.kb-explorer-label').textContent,disabled:row.getAttribute('aria-disabled'),lockedControls:row.querySelectorAll('input:disabled,.kb-system-lock').length,system:row.dataset.kbSystem};row.click();const selected=fixture.selection();row.dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true}));const deselected=fixture.selection();fixture.toggleAll(false);return{initial,selected,deselected,system:fixture.systemState()}})()`);
    assert.equal(result.initial.label,'YAAM_print');assert.notEqual(result.initial.disabled,'true');assert.equal(result.initial.lockedControls,0);assert.notEqual(result.initial.system,'true');assert.ok(result.selected.includes('mcp:YAAM/YAAM_print'));assert.ok(!result.deselected.includes('mcp:YAAM/YAAM_print'));assertLocked(result.system);
  });
  await test('cancel/reopen preserves locks and confirming sends and saves only manual KB references',async()=>{
    const result=await page(`(async()=>{fixture.row('file:Analisi.md').click();document.getElementById('kb-pick-cancel').click();await fixture.openChatPicker();const canceled={ids:fixture.selection(),system:fixture.systemState()};fixture.row('file:Analisi.md').click();fixture.row('file:Appunti.md').dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true}));document.getElementById('kb-pick-confirm').click();await fixture.settle();const chips=[...document.querySelectorAll('#chat-kb-list .chat-kb-item-name')].map(n=>n.textContent);await fixture.openChatPicker();const reopened={ids:fixture.selection(),system:fixture.systemState()};document.getElementById('kb-pick-cancel').click();fixture.input('Usa soltanto i riferimenti selezionati.');await fixture.settle();const index=fixture.data.calls.length;fixture.click('#chat-send');await fixture.until(()=>fixture.data.calls.length===index+1);const request=fixture.data.calls[index];fixture.finish(index,'Riferimenti ricevuti.');await fixture.until(()=>!YAAMChat.active().isRunning);return{canceled,reopened,chips,request,saved:fixture.data.chats['system-picker-chat']}})()`);
    assertLocked(result.canceled.system);assert.deepEqual(result.canceled.ids,systemIds);assertLocked(result.reopened.system);assert.deepEqual(result.reopened.ids,['file:Analisi.md','file:Appunti.md',...systemIds]);
    const expected=['Analisi.md','Appunti.md'].map(name=>({kind:'file',name,path:name}));assert.deepEqual(result.request.kb,expected);assert.deepEqual(result.saved.kb,expected);assert.equal(result.chips.length,2);for(const item of result.request.kb)assert.notEqual(item.kind,'mcp');
  });
  await test('confirming and removing RDP updates the provider request even with previous desktop turns', async () => {
    const selections = await page(`(async () => {
      const id = 'mcp:YAAM_RDP_client/YAAM_RDP_client';
      const selections = [];
      for (const enable of [true, false]) {
        await fixture.openChatPicker();
        const row = fixture.row(id);
        if (row.classList.contains('is-selected') === enable) throw new Error('Unexpected initial RDP selection');
        row.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
        document.getElementById('kb-pick-confirm').click();
        fixture.input(enable ? 'Usa il desktop.' : 'Continua senza desktop.');
        await fixture.settle();
        const index = fixture.data.calls.length;
        fixture.click('#chat-send');
        await fixture.until(() => fixture.data.calls.length === index + 1);
        const request = fixture.data.calls[index];
        selections.push(request.kb.some(item => item.server === 'YAAM_RDP_client'));
        fixture.finish(index, 'Ricevuto.');
        await fixture.until(() => !YAAMChat.active().isRunning);
      }
      return selections;
    })()`);
    assert.deepEqual(selections, [true, false]);
  });
  await test('the workflow picker keeps chat-only system tools unselected and the always-on whiteboard locked',async()=>{
    const result=await page(`(async()=>{fixture.workflowConfirmed=null;await YAAMKbPicker.open(fixture.resources[2].children.filter(item=>item.system),items=>fixture.workflowConfirmed=items);const initial=fixture.systemState();fixture.toggleAll(true);const all=fixture.systemState();document.getElementById('kb-pick-confirm').click();return{initial,all,confirmed:fixture.workflowConfirmed}})()`);
    const alwaysOn=id=>id===whiteboardId;
    assertLocked(result.initial,alwaysOn);assertLocked(result.all,alwaysOn);assert.ok(result.confirmed.length>0);assert.ok(result.confirmed.some(item=>item.kind==='mcp'&&item.server==='YAAM'&&item.name==='YAAM_print'));assert.ok(result.confirmed.every(item=>!systemIds.includes(item.kind==='mcp'?'mcp:'+item.server+'/'+item.name:'')));
  });
  await test('browse labels retain the system suffix and descriptions follow Italian/English live language changes',async()=>{
    await page(`(()=>{const holder=document.createElement('div');holder.id='kb-system-browse-fixture';holder.className='kb-explorer';document.body.append(holder);renderKbExplorer(holder,{resources:fixture.resources,mode:'browse'})})()`);
    for(const language of ['en','it']){
      const result=await page(`(async()=>{fixture.language=${JSON.stringify(language)};window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();return [...document.querySelectorAll('#kb-system-browse-fixture [data-kb-system]')].map(row=>({label:row.querySelector('.kb-explorer-label').textContent,title:row.title,type:row.querySelector('.kb-explorer-type').textContent,checkboxes:row.querySelectorAll('input').length}))})()`);
      assert.deepEqual(result.map(row=>row.label),SYSTEM_MCPS.map(item=>item.label));for(const [index,row]of result.entries()){assert.ok(row.title.includes(language==='it'?defaults.it[SYSTEM_MCPS[index].description]:SYSTEM_MCPS[index].description));assert.equal(row.type,language==='it'?'MCP di sistema':'System MCP');assert.equal(row.checkboxes,0);}
    }
    await page(`document.getElementById('kb-system-browse-fixture').remove()`);
  });
  await test('the localized picker fits a narrow viewport in light and dark themes',async()=>{
    win.setContentSize(480,680);await page(`fixture.openChatPicker()`);
    for(const theme of ['light','dark']){
      const metrics=await page(`(async()=>{document.documentElement.dataset.theme=${JSON.stringify(theme)};fixture.systemRows().at(-1).scrollIntoView({block:'end'});await fixture.settle();await Promise.all(fixture.picker().getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{})));const box=fixture.picker().querySelector('.modal-box'),rect=node=>{const r=node.getBoundingClientRect();return{left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width}},rows=fixture.systemRows();return{box:rect(box),viewport:{width:innerWidth,height:innerHeight},overflow:box.scrollWidth>box.clientWidth+1,system:fixture.systemState(),checks:rows.map(row=>({rect:rect(row.querySelector('input')),visible:row.querySelector('input').checkVisibility()}))}})()`);
      assertLocked(metrics.system);assert.equal(metrics.overflow,false);assert.ok(metrics.box.left>=0&&metrics.box.right<=metrics.viewport.width+1&&metrics.box.top>=0&&metrics.box.bottom<=metrics.viewport.height+1);for(const item of metrics.checks){assert.equal(item.visible,true);assert.ok(item.rect.left>=metrics.box.left&&item.rect.right<=metrics.box.right);}
      const screenshot=path.join(scratch,`YAAM-kb-system-picker-${theme}.png`);fs.writeFileSync(screenshot,(await win.webContents.capturePage()).toPNG());process.stdout.write(`SCREENSHOT ${screenshot}\n`);
    }
    await page(`document.getElementById('kb-pick-cancel').click()`);
  });
  await test('the isolated picker produces no unhandled renderer errors',async()=>assert.deepEqual(await page('fixture.data.errors'),[]));
  process.stdout.write(`RESULT ${total-failures.length}/${total} tests passed\n`);win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');if(win&&!win.isDestroyed())win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1)});
