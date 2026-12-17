// Isolated real renderer, offline provider/IPC fixtures; no running YAAM is touched.
const {app,BrowserWindow,ipcMain}=require('electron');
const {renderContent,stopContentRenderer}=require('../src/main/content-renderer');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const renderer=path.resolve(__dirname,'../src/renderer');
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'YAAM-session-settings-'));
app.setPath('userData',path.join(scratch,'data'));
app.setPath('sessionData',path.join(scratch,'sessions'));
app.commandLine.appendSwitch('disable-background-networking');
const shared=fs.readFileSync(path.join(__dirname,'chat-ui.electron.cjs'),'utf8');
const from=shared.indexOf('function mocks() {'),to=shared.indexOf('\nfunction page(script)',from);
let win,total=0;
const failures=[];
const page=script=>win.webContents.executeJavaScript(script,true);
async function test(name,run){total++;try{await run();console.log('PASS '+name);}catch(error){failures.push(name);console.error('FAIL '+name,error);}}
function setup(){
  fixture.errors=[];
  addEventListener('error',event=>fixture.errors.push(event.message));
  addEventListener('unhandledrejection',event=>fixture.errors.push(String(event.reason)));
  YAAM.getSettingsSync=()=>({theme:'light',connectors:Object.fromEntries(['openai','claude','grok','antigravity','qwen'].map(p=>[p,'connected']))});
  YAAM.listProviderModels=async provider=>({ok:true,defaultModel:provider+'-a',models:['a','b'].map(id=>({id:provider+'-'+id,efforts:['low','high']})),efforts:['low','high']});
  fixture.field=id=>YAAMChat.active().root.querySelector('[data-chat-field="'+id+'"]');
  fixture.locked=()=>['chat-model','chat-effort'].map(id=>fixture.field(id).disabled);
  fixture.open=async(id,provider='openai')=>{
    fixture.data.chats[id]||={id,title:id,provider,model:provider+'-a',effort:'high',permissionMode:'ask',messages:[]};
    YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
    document.querySelector('[data-chat-id="'+id+'"] .chat-history-open').click();
    await fixture.until(()=>YAAMChat.active()?.id===id&&fixture.field('chat-model').value===provider+'-a');
  };
  fixture.send=async text=>{const i=fixture.data.calls.length;fixture.enter(text);await fixture.until(()=>fixture.data.calls.length===i+1);fixture.session(i,'open');return i;};
  fixture.done=async i=>{fixture.finish(i,'FINAL_'+i,{contextAnswer:'FINAL_'+i});fixture.session(i,'idle');await fixture.until(()=>!YAAMChat.active().isRunning);};
  fixture.change=(id,value,type='change')=>{const node=fixture.field(id);node.value=value;node.dispatchEvent(new Event(type,{bubbles:true}));};
}
async function main(){
  await app.whenReady();
  const preload=path.join(scratch,'preload.cjs');
  fs.writeFileSync(preload,"const{contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:p=>ipcRenderer.sendSync('fixture:render',p)});");
  ipcMain.on('fixture:render',async(event,payload)=>{event.returnValue=await renderContent(payload);});
  win=new BrowserWindow({show:false,width:1200,height:850,webPreferences:{preload,contextIsolation:true,sandbox:true,backgroundThrottling:false,partition:'settings-'+Date.now()}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_d,cb)=>cb({cancel:true}));
  let html=fs.readFileSync(path.join(renderer,'project.html'),'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g,'');
  html=html.replace('<head>',`<head><base href="${pathToFileURL(renderer+path.sep).href}"><script>${shared.slice(from,to)};mocks();(${setup})();</script>`);
  const filename=path.join(scratch,'fixture.html');fs.writeFileSync(filename,html);await win.loadFile(filename);
  await page(`(async()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');await fixture.open('initial')})()`);
  for(const provider of ['openai','claude','grok','antigravity','qwen'])await test(provider+': settings remain readable while controls lock through idle and unlock on process exit',async()=>{
    const r=await page(`(async()=>{
      await fixture.open('lock-${provider}','${provider}');const before=fixture.locked(),selection=YAAMChat.active().selection;
      fixture.field('chat-provider-button').click();const i=await fixture.send('FIRST_${provider}');
      const button=fixture.field('chat-provider-button'),menu=fixture.field('chat-provider-menu');
      const open=()=>menu.matches(':popover-open')&&button.getAttribute('aria-expanded')==='true';
      if(open())fixture.field('chat-provider-close').click();
      button.click();await fixture.settle();
      const active=fixture.locked(),readable={buttonEnabled:!button.disabled,open:open(),focused:document.activeElement===menu,
        provider:fixture.field('chat-provider-list').querySelector('[aria-pressed="true"]')?.dataset.provider,
        model:fixture.field('chat-model').value,effort:fixture.field('chat-effort').getAttribute('aria-valuetext'),
        visible:fixture.field('chat-model').checkVisibility()&&fixture.field('chat-effort').checkVisibility(),
        providersLocked:[...fixture.field('chat-provider-list').querySelectorAll('button')].every(node=>node.disabled)};
      for(const option of fixture.field('chat-provider-list').querySelectorAll('button'))option.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}));
      fixture.change('chat-model','${provider}-b');fixture.change('chat-effort','0','input');
      fixture.change('chat-permission-mode',fixture.field('chat-permission-mode').options[1].value);
      YAAMChat.active().applySelection({provider:'claude',model:'claude-b',effort:'low'});
      fixture.emit(i,'Risposta in corso');fixture.session(i,'open');await fixture.settle();const openDuringResponse=open();
      const unchanged=YAAMChat.active().selection;await fixture.done(i);const idle=fixture.locked();
      menu.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));await fixture.settle();
      const escaped=!open()&&document.activeElement===button;
      button.click();await fixture.settle();const idleReadable=open();
      fixture.session(i,'closed');await fixture.settle();
      const unlockedOpen=open(),providersUnlocked=[...fixture.field('chat-provider-list').querySelectorAll('button')].every(node=>!node.disabled);
      fixture.field('chat-provider-close').click();await fixture.settle();
      return{before,active,idle,readable,openDuringResponse,escaped,idleReadable,unlockedOpen,providersUnlocked,
        closed:!open()&&document.activeElement===button,selection,unchanged,after:fixture.locked()};
    })()`);
    assert.ok(r.before.every(v=>!v));assert.ok(r.active.every(Boolean));assert.ok(r.idle.every(Boolean));
    assert.deepEqual(r.readable,{buttonEnabled:true,open:true,focused:true,provider,model:provider+'-a',effort:'high',visible:true,providersLocked:true});
    for(const key of ['openDuringResponse','escaped','idleReadable','unlockedOpen','providersUnlocked','closed'])assert.equal(r[key],true,key);
    assert.deepEqual(r.unchanged,r.selection);assert.ok(r.after.every(v=>!v));
  });
  for(const provider of ['openai','claude','grok','antigravity','qwen'])await test(provider+': permission and both compaction controls stay locked through idle, including dispatched events',async()=>{
    const r=await page(`(async()=>{
      await fixture.open('idle-controls-${provider}','${provider}');
      const locks=()=>['chat-permission-mode','chat-context-usage','chat-YAAM-compact'].map(id=>fixture.field(id).disabled);
      const i=await fixture.send('Check idle controls');const active=locks();await fixture.done(i);const idle=locks();
      const initial=YAAMChat.active().selection.permissionMode;
      fixture.field('chat-permission-button').click();await fixture.settle();
      const menuOpen=fixture.field('chat-permission-menu').matches(':popover-open');
      const readOnly=fixture.field('chat-permission-mode').nextElementSibling.checkVisibility();
      fixture.change('chat-permission-mode',fixture.field('chat-permission-mode').options[1].value);
      const unchanged=YAAMChat.active().selection.permissionMode;
      for(const id of ['chat-context-usage','chat-YAAM-compact']){
        const button=fixture.field(id);button.disabled=false;button.dispatchEvent(new MouseEvent('click',{bubbles:true}));
      }
      await fixture.settle();const noRequest=fixture.data.calls.length===i+1;
      fixture.session(i,'idle');await fixture.settle();const retained=locks();
      fixture.session(i,'closed');await fixture.settle();
      fixture.field('chat-permission-close').click();
      return{active,idle,retained,initial,unchanged,menuOpen,readOnly,noRequest,
        permissionsUnlocked:!fixture.field('chat-permission-mode').disabled,summaryUnlocked:!fixture.field('chat-YAAM-compact').disabled};
    })()`);
    assert.ok(r.active.every(Boolean));assert.ok(r.idle.every(Boolean));assert.ok(r.retained.every(Boolean));
    assert.equal(r.initial,r.unchanged);
    for(const key of ['menuOpen','readOnly','noRequest','permissionsUnlocked','summaryUnlocked'])assert.equal(r[key],true,key);
  });
  await test('session survives retention expiry, switching chats and six queued follow-ups',async()=>{
    const r=await page(`(async()=>{
      await fixture.open('retained');const first=await fixture.send('retain');await fixture.done(first);
      const now=Date.now;Date.now=()=>now()+301000;const unload=YAAMChat.active().canUnload;Date.now=now;
      await fixture.open('other');const other=fixture.locked();await fixture.open('retained');const restored=fixture.locked();
      for(let n=0;n<6;n++){const i=await fixture.send('followup '+n);await fixture.done(i);}
      const last=fixture.data.calls.length-1;fixture.session(first,'closed');const stale=fixture.locked();
      fixture.session(last,'closed');return{unload,other,restored,stale,closed:fixture.locked()};
    })()`);
    assert.equal(r.unload,false);assert.ok(r.other.every(v=>!v));assert.ok(r.restored.every(Boolean));assert.ok(r.stale.every(Boolean));assert.ok(r.closed.every(v=>!v));
  });
  await test('queued user input keeps its chosen configuration in the new request',async()=>{
    const r=await page(`(async()=>{
      await fixture.open('separate');const i=await fixture.send('Active message');
      fixture.enter('Next message');await fixture.until(()=>fixture.queued().includes('Next message'));
      const active=fixture.locked();
      fixture.finish(i,'Initial final');fixture.session(i,'closed');
      await fixture.until(()=>fixture.data.calls.length===i+2);
      const next=fixture.data.calls[i+1];await fixture.done(i+1);fixture.session(i+1,'closed');
      return {active,next,initial:fixture.data.calls[i],closed:fixture.locked()};
    })()`);
    assert.notEqual(r.next.requestId,r.initial.requestId);
    for(const key of ['provider','model','effort','permissionMode'])assert.equal(r.next[key],r.initial[key]);
    assert.ok(r.active.every(Boolean));assert.ok(r.closed.every(v=>!v));
  });
  for(const change of ['provider','model','effort','permissions'])await test(change+': next request reconstructs checkpoint and later finals',async()=>{
    const r=await page(`(async()=>{
      const id='change-${change}';await fixture.open(id);
      const chat=YAAMChat.active().chat;
      chat.messages.push({role:'user',content:'OLD_USER',attachments:[{name:'source.txt',path:'/selected/source.txt'}],chatTargets:[{id:'tagged',identifierLabel:'Blue'}],kb:[{kind:'mcp',server:'selected-server',name:'Selected'}]},
        {role:'assistant',content:'OLD_FINAL'},
        {role:'user',content:'LATER_USER'},
        {role:'assistant',status:'complete',content:'TOOLS_AND_INTERMEDIATE',contextAnswer:'LATER_FINAL'});
      chat.compaction={through:2,summary:'CHECKPOINT'};chat.tasks=[{id:'task-kept',text:'CONSERVA_TASK',done:true}];
      const i=await fixture.send('BEFORE_CHANGE');await fixture.done(i);fixture.session(i,'closed');
      if('${change}'==='provider'){fixture.field('chat-provider-button').click();fixture.field('chat-provider-list').querySelector('[data-provider="claude"]').click();await fixture.until(()=>fixture.field('chat-model').value==='claude-a'&&!fixture.field('chat-model').disabled);}
      if('${change}'==='model')fixture.change('chat-model','openai-b');
      if('${change}'==='effort')fixture.change('chat-effort','0','input');
      if('${change}'==='permissions')fixture.change('chat-permission-mode','never');
      const selection=YAAMChat.active().selection,j=await fixture.send('AFTER_CHANGE');const call=fixture.data.calls[j];await fixture.done(j);fixture.session(j,'closed');return{selection,call};
    })()`);
    assert.equal(r.call.provider,r.selection.provider);assert.equal(r.call.model,r.selection.model);assert.equal(r.call.effort,r.selection.effort);assert.equal(r.call.permissionMode,r.selection.permissionMode);
    const expected={provider:['provider','claude'],model:['model','openai-b'],effort:['effort','low'],permissions:['permissionMode','openai:never:read-only:user']}[change];
    assert.equal(r.call[expected[0]],expected[1]);
    for(const marker of ['CHECKPOINT','LATER_USER','LATER_FINAL','BEFORE_CHANGE','FINAL_','AFTER_CHANGE','/selected/source.txt','Blue','selected-server'])assert.ok(r.call.prompt.includes(marker),marker);
    assert.doesNotMatch(r.call.prompt,/OLD_USER|OLD_FINAL|TOOLS_AND_INTERMEDIATE/);assert.equal(r.call.tasks[0].text,'CONSERVA_TASK');
  });
  await test('renderer reports no application errors',async()=>assert.deepEqual(await page('fixture.errors'),[]));
  console.log(`${total-failures.length}/${total} checks passed`);
  process.exitCode=failures.length?1:0;
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  win?.destroy();await stopContentRenderer();app.exit(process.exitCode || 0);
});
