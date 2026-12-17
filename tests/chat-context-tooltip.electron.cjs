const {renderContent,stopContentRenderer}=require('../src/main/content-renderer');
/* Real Chat renderer, offline IPC and temporary user data only.
 * Run: node_modules/.bin/electron tests/chat-context-tooltip.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const defaults = require('./flat-translations.cjs');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'YAAM-context-tooltip-'));
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
const rendererRoot = path.resolve(__dirname, '../src/renderer');
const shared = fs.readFileSync(path.join(__dirname, 'chat-ui.electron.cjs'), 'utf8');
const from = shared.indexOf('function mocks() {'), to = shared.indexOf('\nfunction page(script)', from);
assert.ok(from >= 0 && to > from, 'offline fixture is available');
let win;
const failures = [];
function tooltipMocks(italian) {
  fixture.language = 'it'; fixture.customTooltip = '';
  YAAM.getI18nSync = () => ({ language: fixture.language, languages: [], translations: fixture.language === 'it'
    ? { ...italian, ...(fixture.customTooltip ? { 'Compact provider context': fixture.customTooltip } : {}) } : {} });
  fixture.pane = id => document.querySelector(`[data-chat-pane-id="${id}"]`);
  fixture.field = (pane, name) => pane.querySelector(`[data-chat-field="${name}"]`);
  fixture.tip = pane => fixture.field(pane, 'chat-context-usage').dataset.tip.split('\n')[0];
  fixture.open = async id => {
    YAAMChat.show();await fixture.until(()=>document.querySelector(`[data-chat-id="${id}"] .chat-history-open`));
    fixture.click(`[data-chat-id="${id}"] .chat-history-open`);
    await fixture.until(()=>fixture.pane(id)?.isConnected&&!fixture.field(fixture.pane(id),'chat-model').disabled);
  };
  fixture.split = async (id, target) => {
    const source=document.querySelector(`[data-chat-id="${id}"] .chat-history-open`),dataTransfer=new DataTransfer();
    const rect=target.getBoundingClientRect(),clientX=rect.right-20,clientY=rect.top+rect.height/2;
    source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer}));
    target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer,clientX,clientY}));
    target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer,clientX,clientY}));
    source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer}));
    await fixture.until(()=>fixture.pane(id)?.isConnected&&!fixture.field(fixture.pane(id),'chat-model').disabled);
  };
  for (const id of ['tooltip-a','tooltip-b','tooltip-c']) fixture.data.chats[id]={id,title:id,provider:'openai',model:'gpt-5.4',effort:'high',permissionMode:'ask',providerSession:{provider:'openai',model:'gpt-5.4',sessionId:id+'-session'},kb:[],messages:[
    {role:'user',content:'Una conversazione da compattare.'},
    {role:'assistant',content:'Dettagli della conversazione.',status:'complete',context:{provider:'openai',model:'gpt-5.4',used:2400,usedKnown:true,total:128000,totalEstimated:false}},
  ]};
}
function page(code) { return win.webContents.executeJavaScript(code,true); }
async function test(name, run) {
  try { await run();process.stdout.write(`PASS ${name}\n`); }
  catch(error) { failures.push({name,message:error.message});process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}
async function main() {
  await app.whenReady();
  const preload=path.join(scratch,'rendering-preload.cjs');
  fs.writeFileSync(preload,"const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('fixture:render-content',payload)});");
  ipcMain.on('fixture:render-content',async(event,payload)=>{event.returnValue=await renderContent(payload);});

  win=new BrowserWindow({width:1600,height:850,useContentSize:true,show:false,webPreferences:{preload,nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false,partition:`context-tooltip-${Date.now()}`}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_details,callback)=>callback({cancel:true}));
  let html=fs.readFileSync(path.join(rendererRoot,'project.html'),'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g,'');
  html=html.replace('<head>',`<head><base href="${pathToFileURL(rendererRoot+path.sep).href}"><script>${shared.slice(from,to)};mocks();(${tooltipMocks.toString()})(${JSON.stringify(defaults.it).replaceAll('<','\\u003c')});</script>`);
  const file=path.join(scratch,'project-offline.html');fs.writeFileSync(file,html);await win.loadFile(file);
  await page(`(async()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');YAAMChat.show();await fixture.until(()=>!document.getElementById('chat-model').disabled)})()`);
  await test('an empty Chat shows a read-only context tooltip in Italian',async()=>{
    assert.equal(await page(`document.getElementById('chat-context-usage').dataset.tip.split('\\n')[0]`),'Contesto del provider · sola lettura');
  });
  await test('history-created and split panes translate their cloned context tooltips immediately',async()=>{
    const values=await page(`(async()=>{await fixture.open('tooltip-a');const first=fixture.tip(fixture.pane('tooltip-a'));await fixture.split('tooltip-b',fixture.pane('tooltip-a'));return [first,...[...document.querySelectorAll('#chat-view .chat-pane')].map(fixture.tip)]})()`);
    assert.deepEqual(values,['Compatta il contesto del provider','Compatta il contesto del provider','Compatta il contesto del provider']);
    const point=await page(`(()=>{const r=fixture.field(fixture.pane('tooltip-b'),'chat-context-usage').getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
    win.webContents.sendInputEvent({type:'mouseMove',...point});
    // A hidden window can paint the hover frame later than a visible one: wait for
    // the fade-in to finish instead of assuming a fixed delay.
    const tooltip=await page(`(async()=>{const button=fixture.field(fixture.pane('tooltip-b'),'chat-context-usage'),style=getComputedStyle(button,'::before'),deadline=Date.now()+3000;while(Number(style.opacity)<=0.99&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));return {content:style.content,opacity:Number(style.opacity)}})()`);
    assert.ok(tooltip.content.includes('Compatta il contesto del provider'));assert.ok(tooltip.opacity>0.99);
  });
  await test('language events refresh context tooltips in every visible panel',async()=>{
    for(const [language,expected] of [['en','Compact provider context'],['it','Compatta il contesto del provider']]) {
      const values=await page(`(async()=>{fixture.language=${JSON.stringify(language)};window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();return [...document.querySelectorAll('#chat-view .chat-pane')].map(fixture.tip)})()`);
      assert.deepEqual(values,[expected,expected]);
    }
  });
  await test('custom tooltip translations survive parked-pane reopening and new pane creation',async()=>{
    const result=await page(`(async()=>{
      fixture.pane('tooltip-b').querySelector('.chat-pane-close').click();await fixture.settle();fixture.customTooltip='Finestra del provider (informativa)';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();
      const before=fixture.tip(fixture.pane('tooltip-a'));await fixture.open('tooltip-b');const reopened=fixture.tip(fixture.pane('tooltip-b'));await fixture.split('tooltip-c',fixture.pane('tooltip-b'));
      return {before,reopened,all:[...document.querySelectorAll('#chat-view .chat-pane')].map(fixture.tip),calls:fixture.data.calls.length};
    })()`);
    assert.equal(result.before,'Finestra del provider (informativa)');assert.equal(result.reopened,result.before);assert.deepEqual(result.all,[result.before,result.before]);assert.equal(result.calls,0);
  });
  await test('tooltip rendering causes no application errors or conversation writes',async()=>{
    const result=await page(`({errors:fixture.data.errors,saves:fixture.data.saveInputs,calls:fixture.data.calls})`);
    assert.deepEqual(result,{errors:[],saves:[],calls:[]});
  });
  process.stdout.write(`RESULT ${5-failures.length}/5 tests passed\n`);
  win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(`${error.stack}\n`);if(win&&!win.isDestroyed())win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1);});
