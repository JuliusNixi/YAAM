/* Isolated navigation work/latency and bounded subagent preloading checks. */
const {app,BrowserWindow,ipcMain}=require('electron');
const {renderContent,stopContentRenderer}=require('../src/main/content-renderer');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const renderer=path.resolve(__dirname,'../src/renderer');
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'YAAM-navigation-performance-'));
app.setPath('userData',path.join(scratch,'profile'));app.setPath('sessionData',path.join(scratch,'session'));
app.commandLine.appendSwitch('disable-background-networking');
const shared=fs.readFileSync(path.join(__dirname,'chat-ui.electron.cjs'),'utf8');
const mocks=shared.slice(shared.indexOf('function mocks() {'),shared.indexOf('\nfunction page(script)'));
let win,passed=0;const failures=[];
const page=script=>win.webContents.executeJavaScript(script,true);
async function test(name,run){try{await run();passed++;process.stdout.write('PASS '+name+'\n');}catch(error){failures.push(name);process.stdout.write('FAIL '+name+': '+error.stack+'\n');}}
function setup(){
  fixture.loads=[];fixture.metrics=[];fixture.collections=0;
  const load=YAAM.loadChat;YAAM.loadChat=async(id,options)=>{fixture.loads.push({id,prefetch:options?.prefetch===true,validation:!!options?.ifVersion});const result=await load(id,options),version=JSON.stringify(result.chat);return result.ok&&options?.ifVersion===version?{ok:true,unchanged:true,cacheVersion:version}:{...result,cacheVersion:version}};
  YAAM.listChats=async()=>({ok:true,chats:Object.values(fixture.data.chats).map(({id,title,provider,model,effort,permissionMode,createdAt,updatedAt,subagentOrigin})=>({id,title,provider,model,effort,permissionMode,createdAt,updatedAt,...(subagentOrigin?{subagentOrigin}:{})}))});
  fixture.make=(id,messages)=>fixture.data.chats[id]={id,title:id,provider:'openai',model:'gpt-5.4',effort:'high',permissionMode:'ask',messages,kb:[]};
  for(let i=0;i<300;i++)fixture.make('perf-history-'+i,[{role:'user',content:'Messaggio '+i},{role:'assistant',content:'Risposta '+i,status:'complete'}]);
  const agents=Array.from({length:100},(_,i)=>({id:'perf-agent-'+i,title:'Verifica '+i,titleSource:'reported',status:'completed',input:'Verifica '+i,output:'Risultato registrato. '.repeat(200)}));
  fixture.make('perf-parent',[{role:'user',content:'Controlla i risultati'},{role:'assistant',content:'I risultati dei subagenti.',status:'complete',subagents:agents}]);
  fixture.open=async id=>{document.querySelector('[data-chat-id="'+id+'"] .chat-history-open').click();await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled)};
}
async function main(){
  await app.whenReady();const preload=path.join(scratch,'preload.cjs');
  fs.writeFileSync(preload,"const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('perf:render',payload)});");
  ipcMain.on('perf:render',async(event,payload)=>{event.returnValue=await renderContent(payload)});
  win=new BrowserWindow({show:false,width:1250,height:900,webPreferences:{preload,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_d,cb)=>cb({cancel:true}));
  let html=fs.readFileSync(path.join(renderer,'project.html'),'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g,'');
  html=html.replace('<head>',`<head><base href="${pathToFileURL(renderer+path.sep).href}"><script>${mocks};mocks();(${setup})();</script>`);
  if(process.env.YAAM_NAV_SMALL)html=html.replace('i<300','i<30').replace('length:100','length:4');
  if(process.env.YAAM_NAV_PROFILE){
    let source=fs.readFileSync(path.join(renderer,'js/chat.js'),'utf8');
    const names=['updateModelButton','fillProviderList','renderPermissions','renderThread','renderLive','renderQueue','renderScheduled','renderAttachments','renderQuotes','renderSubagents','observeMinimap','ensureHydrateObserver','hydrateReadingWindow','scheduleThreadWindow','resizeInput','updateComposer','refreshTypingHints','focusInput'];
    const wrappers=names.filter(name=>source.includes('function '+name+'(')).map(name=>`{const original=${name};${name}=function(...args){const begin=performance.now();try{return original(...args)}finally{fixture.parts||={};fixture.parts['${name}']=(fixture.parts['${name}']||0)+performance.now()-begin}}}`).join('\n');
    source=source.replace('    api = {', wrappers+'\n    api = {');
    html=html.replace('<script src="js/chat.js"></script>',`<script>${source.replace(/<\/script/gi,'<\\/script')}</script>`);
  }
  if(process.env.YAAM_NAV_BASELINE)html=html.replace('</head>','<style>.chat-history-item{content-visibility:visible;contain-intrinsic-block-size:none}</style></head>');
  if(process.env.YAAM_NAV_BASELINE){for(const name of ['chat.js','chat-workspace.js']){const file=path.join(process.env.YAAM_NAV_BASELINE,name);html=html.replace(`<script src="js/${name}"></script>`,`<script>${fs.readFileSync(file,'utf8').replace(/<\/script/gi,'<\\/script')}</script>`);}}
  const hook=`<script>{const create=YAAMChatPane.create;YAAMChatPane.create=(options)=>{const api=create(options),show=api.show;api.show=(...args)=>{const begin=performance.now();try{return show(...args)}finally{fixture.metrics.push({id:api.id,ms:performance.now()-begin})}};return api};const archive=YAAMChatSubagents.archive;YAAMChatSubagents.archive=(...args)=>{fixture.collections++;return archive(...args)};}</script>`;
  const workspace=process.env.YAAM_NAV_BASELINE?'<script>'+fs.readFileSync(path.join(process.env.YAAM_NAV_BASELINE,'chat-workspace.js'),'utf8').replace(/<\/script/gi,'<\\/script')+'</script>':'<script src="js/chat-workspace.js"></script>';
  html=html.replace(workspace,hook+workspace);
  const file=path.join(scratch,'fixture.html');fs.writeFileSync(file,html);await win.loadFile(file);
  await page(`(async()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="perf-parent"]'))})()`);
  await test('retained navigation does not recollect child logs or rewrite unchanged history rows',async()=>{
    const r=await page(`(async()=>{await fixture.open('perf-parent');await fixture.open('perf-history-1');await fixture.open('perf-parent');await fixture.settle();const before=fixture.collections;let mutations=0;const observer=new MutationObserver(items=>mutations+=items.length);observer.observe(document.getElementById('chat-history-list'),{attributes:true,subtree:true,childList:true});fixture.metrics=[];fixture.parts={};const frames=[];for(let i=0;i<12;i++){const id=i%2?'perf-parent':'perf-history-1',begin=performance.now();document.querySelector('[data-chat-id="'+id+'"] .chat-history-open').click();await new Promise(requestAnimationFrame);frames.push(performance.now()-begin);await fixture.until(()=>YAAMChat.active()?.id===id)}observer.disconnect();return{collections:fixture.collections-before,mutations,metrics:fixture.metrics,parts:fixture.parts,frames}})()`);
    if(process.env.YAAM_NAV_PROFILE)process.stdout.write('PROFILE '+JSON.stringify(r.parts)+'\n');
    const times=r.metrics.map(x=>x.ms).sort((a,b)=>a-b),frames=r.frames.sort((a,b)=>a-b);
    process.stdout.write(`METRIC ${process.env.YAAM_NAV_SMALL?'30 history rows / 4 subagents':'300 history rows / 100 subagents'}: show median ${times[Math.floor(times.length/2)].toFixed(2)}ms max ${Math.max(...times).toFixed(2)}ms; click-to-frame median ${frames[6].toFixed(2)}ms; child collections ${r.collections}; sidebar mutations ${r.mutations}\n`);
    if(!process.env.YAAM_NAV_BASELINE){assert.equal(r.collections,0);assert.ok(r.mutations<300,'untouched history rows retain attributes and nodes');}
  });
  if(process.env.YAAM_NAV_BASELINE){win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(failures.length?1:0);return;}
  await test('recent visible continuations preload without saving, mounting, or running models',async()=>{
    const r=await page(`(async()=>{const parent=fixture.make('perf-warm-parent',[{role:'user',content:'Prepara test'},{role:'assistant',status:'complete',content:'Completato',subagents:Array.from({length:10},(_,i)=>({id:'warm-agent-'+i,title:'Incarico '+i,titleSource:'reported',status:'completed',input:'Test '+i,output:'Risultato '+i}))}]);parent.dismissedSubagents=['warm-agent-9'];const ids=[];for(const item of parent.messages[1].subagents){const id=await YAAMSubagentConversation.identityFor(parent,item);item.continuationId=id;ids.push(id);fixture.data.chats[id]=YAAMSubagentConversation.seed(parent,item,id,YAAMLlmOutput.answerText)}YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="perf-warm-parent"]'));await fixture.open(parent.id);await YAAMChat.flushPendingState();const saves=fixture.data.saveInputs.length,calls=fixture.data.calls.length;await new Promise(resolve=>setTimeout(resolve,1100));return{ids,loaded:fixture.loads.filter(x=>ids.includes(x.id)),controllers:ids.filter(id=>YAAMChat.forConversation(id)),saves:fixture.data.saveInputs.length-saves,calls:fixture.data.calls.length-calls}})()`);
    if(!process.env.YAAM_NAV_BASELINE){assert.equal(r.loaded.length,6);assert.deepEqual(r.loaded.map(x=>x.id).sort(),r.ids.slice(3,9).sort());assert.ok(r.loaded.every(x=>x.prefetch));}assert.deepEqual(r.controllers,[]);assert.equal(r.saves,0);assert.equal(r.calls,0);
  });
  await test('opening a preloaded saved child does not save its parent or reread its JSON',async()=>{
    const r=await page(`(async()=>{const parent=YAAMChat.active(),items=parent.chat.messages[1].subagents,item=items[8],id=item.continuationId;const saves=fixture.data.saveInputs.length,loads=fixture.loads.length;[...parent.root.querySelectorAll('.chat-subagent')].find(el=>el.textContent.includes('Incarico 8')).click();await fixture.until(()=>YAAMChat.active()?.id===id);await fixture.settle();return{id,loads:fixture.loads.slice(loads).filter(x=>x.id===id&&!x.validation).length,parentSaves:fixture.data.saveInputs.slice(saves).filter(x=>x.id===parent.id).length,text:document.getElementById('chat-thread').textContent}})()`);
    assert.ok(r.text.includes('Risultato 8'));if(!process.env.YAAM_NAV_BASELINE){assert.equal(r.loads,0);assert.equal(r.parentSaves,0);}
  });
  await test('in-place child resolution invalidates cached chips and saved continuations',async()=>{
    const r=await page(`(async()=>{await fixture.open('perf-warm-parent');const parent=YAAMChat.active(),item=parent.chat.messages[1].subagents[8];item.status='failed';item.failureReason='Errore aggiornato';parent.show();const failed=[...parent.root.querySelectorAll('.chat-subagent')].find(el=>el.textContent.includes('Incarico 8')).closest('.chat-subagent-entry')?.outerHTML||parent.root.querySelector('[data-chat-field="chat-subagents"]').innerHTML;[...parent.root.querySelectorAll('.chat-subagent')].find(el=>el.textContent.includes('Incarico 8')).click();await fixture.until(()=>YAAMChat.active()?.id===item.continuationId);return{failed,text:document.getElementById('chat-thread').textContent}})()`);
    assert.match(r.failed,/failed/);assert.ok(r.text.includes('Errore aggiornato'));
  });
  await test('a changed prefetched continuation retains external follow-ups',async()=>{
    const r=await page(`(async()=>{await fixture.open('perf-warm-parent');const parent=YAAMChat.active(),item=parent.chat.messages[1].subagents[7],id=item.continuationId;await new Promise(resolve=>setTimeout(resolve,750));fixture.data.chats[id].messages.push({role:'user',content:'External follow-up preserved'},{role:'assistant',status:'complete',content:'External response preserved'});[...parent.root.querySelectorAll('.chat-subagent')].find(el=>el.textContent.includes('Incarico 7')).click();await fixture.until(()=>YAAMChat.active()?.id===id);return{text:document.getElementById('chat-thread').textContent,messages:YAAMChat.active().chat.messages.map(x=>x.content)}})()`);
    assert.ok(r.text.includes('External follow-up preserved'));assert.ok(r.text.includes('External response preserved'));assert.equal(r.messages.length,4);
  });
  await test('a deleted prefetched continuation cannot restore its obsolete follow-ups',async()=>{
    const r=await page(`(async()=>{await fixture.open('perf-warm-parent');const parent=YAAMChat.active(),item=parent.chat.messages[1].subagents[6],id=item.continuationId;await new Promise(resolve=>setTimeout(resolve,750));delete fixture.data.chats[id];[...parent.root.querySelectorAll('.chat-subagent')].find(el=>el.textContent.includes('Incarico 6')).click();await fixture.until(()=>YAAMChat.active()?.id===id);await fixture.until(()=>fixture.data.chats[id]);return{text:document.getElementById('chat-thread').textContent,saved:fixture.data.chats[id].messages.length}})()`);
    assert.ok(r.text.includes('Risultato 6'));assert.equal(r.saved,2);
  });
  await test('retained textarea preserves sizing and attachment nodes then responds to a narrower pane',async()=>{
    const before=await page(`(async()=>{await fixture.open('perf-history-1');document.getElementById('chat-attach').click();await fixture.settle();const attachment=document.getElementById('chat-attachments').firstElementChild;fixture.input('Una bozza sufficientemente lunga da occupare più righe. '.repeat(10));await fixture.settle();const api=YAAMChat.active(),input=document.getElementById('chat-input');fixture.retainedInput=input;const height=input.offsetHeight,width=input.clientWidth;await fixture.open('perf-parent');await fixture.open('perf-history-1');await fixture.settle();return{height,width,after:input.offsetHeight,same:fixture.retainedInput===document.getElementById('chat-input'),sameAttachment:attachment===document.getElementById('chat-attachments').firstElementChild}})()`);
    assert.equal(before.same,true);assert.equal(before.sameAttachment,true);assert.equal(before.after,before.height);
    win.setSize(700,900);
    const after=await page(`(async()=>{await fixture.settle();await fixture.settle();const input=document.getElementById('chat-input');return{width:input.clientWidth,height:input.offsetHeight,max:parseFloat(getComputedStyle(input).maxHeight),value:input.value}})()`);
    assert.ok(after.width<before.width);assert.ok(after.height>0&&after.height<=after.max+2);assert.ok(after.value.includes('Una bozza'));
    win.setSize(1250,900);
  });
  await test('offscreen history rows remain focusable, selectable, translated and draggable into a split',async()=>{
    const r=await page(`(async()=>{const id='perf-history-29',select=()=>document.querySelector('[data-chat-id="'+id+'"]'),open=()=>select().querySelector('.chat-history-open');open().focus();open().scrollIntoView({block:'center'});await fixture.settle();const focused=document.activeElement===open(),height=select().getBoundingClientRect().height;document.getElementById('chat-history-select').click();select().querySelector('.chat-history-check').click();await fixture.settle();const selected=select().classList.contains('is-selected');document.getElementById('chat-history-select').click();const previous=YAAM.getI18nSync;YAAM.getI18nSync=()=>({...previous(),language:'en',translations:{}});window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();open().scrollIntoView({block:'center'});await fixture.settle();const translatedHeight=select().getBoundingClientRect().height,root=YAAMChat.active().root,bounds=root.getBoundingClientRect(),transfer=new DataTransfer();open().dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:transfer}));root.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer,clientX:bounds.right-4,clientY:bounds.top+bounds.height/2}));root.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer,clientX:bounds.right-4,clientY:bounds.top+bounds.height/2}));await fixture.until(()=>YAAMChat.active()?.id===id);const split=document.querySelectorAll('#chat-layout .chat-pane').length;document.querySelector('#chat-layout .chat-pane .chat-pane-close').click();YAAM.getI18nSync=previous;window.dispatchEvent(new Event('YAAM:language-changed'));return{focused,height,selected,translatedHeight,split}})()`);
    assert.equal(r.focused,true);assert.equal(r.selected,true);assert.ok(r.height>35&&r.translatedHeight>35);assert.equal(r.split,2);
  });
  await test('first opening a saved origin avoids rewriting the parent; a new live origin still saves before creation',async()=>{
    const r=await page(`(async()=>{
      const id='perf-first-open',messages=Array.from({length:60},(_,i)=>({role:i%2?'assistant':'user',status:'complete',content:'Messaggio '+i}));messages[0].content='x'.repeat(19*1024*1024);
      messages.at(-1).subagents=[{id:'first-unopened-agent',title:'Primo accesso',titleSource:'reported',status:'completed',input:'Controlla primo accesso',output:'Ciao dal figlio recente'}];
      fixture.make(id,messages);const originalSave=YAAM.saveChat;
      // Model the native IPC snapshot with structured cloning. The generic
      // fixture otherwise adds two artificial JSON stringify/parse cycles.
      YAAM.saveChat=async chat=>{if(chat.id!==id)return originalSave(chat);const captured=structuredClone(chat);fixture.data.saveInputs.push(captured);fixture.data.chats[id]=structuredClone(captured);return{ok:true,id,title:captured.title}};
      YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"]'));await fixture.open(id);await fixture.settle();const parent=YAAMChat.active(),save=parent.save;let originSaves=0;parent.save=async()=>{originSaves++;return save()};
      const before=performance.now();parent.root.querySelector('.chat-subagent').click();await new Promise(resolve=>{const frame=()=>YAAMChat.active()?.chat.subagentOrigin?.chatId===id?resolve():requestAnimationFrame(frame);requestAnimationFrame(frame)});const elapsed=performance.now()-before;await fixture.settle();const persistedOriginSaves=originSaves,child=YAAMChat.active().id;
      await fixture.open(id);const live={id:'brand-new-live-agent',title:'Nuovo incarico live',titleSource:'reported',status:'running',input:'Attendi e saluta',output:''};parent.chat.messages.at(-1).subagents.push(live);parent.show();const liveWasPersisted=parent.isSubagentPersisted(live);[...parent.root.querySelectorAll('.chat-subagent')].find(el=>el.textContent.includes('Nuovo incarico live')).click();await fixture.until(()=>YAAMChat.active()?.chat.subagentOrigin?.id===live.id);await fixture.settle();
      const snapshot=fixture.data.saveInputs.findLast(chat=>chat.id===id);parent.chat.messages[0].content='Changed only in memory';const snapshotIntact=snapshot.messages[0].content.length===19*1024*1024;YAAM.saveChat=originalSave;parent.save=save;
      return{elapsed,persistedOriginSaves,liveWasPersisted,liveOriginSaves:originSaves-persistedOriginSaves,child,snapshotIntact,bytes:snapshot.messages[0].content.length};
    })()`);
    assert.equal(r.persistedOriginSaves,0);assert.equal(r.liveWasPersisted,false);assert.equal(r.liveOriginSaves,1);assert.equal(r.snapshotIntact,true);assert.equal(r.bytes,19*1024*1024);
    process.stdout.write(`METRIC first unopened child / 19MiB parent: ${r.elapsed.toFixed(2)}ms (click-to-frame, synthetic native clone transport; saved origin avoids parent rewrite)\n`);
  });
  await test('background streaming still releases parked chat panes during navigation', async () => {
    const result = await page(`(async () => {
      const ids = Array.from({ length: 20 }, (_, i) => 'perf-history-' + (i + 2));
      const streaming = 'perf-history-0';
      await fixture.open(streaming);
      const index = fixture.data.requests.length;
      fixture.enter('Mantieni attiva la risposta');
      await fixture.until(() => fixture.data.requests.length > index);
      const timer = setInterval(() => fixture.emit(index, ' risposta'), 60);
      try {
        for (const id of ids) await fixture.open(id);
        // Allow two cleanup intervals while the background turn is still active.
        await new Promise(resolve => setTimeout(resolve, 1300));
        const parked = ids.slice(0, -1).filter(id => YAAMChat.forConversation(id));
        const running = YAAMChat.forConversation(streaming)?.isRunning;
        const evicted = ids.find(id => !YAAMChat.forConversation(id));
        if (evicted) await fixture.open(evicted);
        return { parked: parked.length, running, reopened: evicted && YAAMChat.active().chat.messages[0].content };
      } finally {
        clearInterval(timer);
        fixture.finish(index);
        await fixture.until(() => !YAAMChat.forConversation(streaming)?.isRunning);
      }
    })()`);
    assert.ok(result.parked <= 8, `retained ${result.parked} of 19 parked panes during streaming`);
    assert.equal(result.running, true);
    assert.match(result.reopened, /^Messaggio /);
  });
  await test('navigation leaves no unhandled renderer errors',async()=>assert.deepEqual(await page('fixture.data.errors'),[]));
  process.stdout.write(`RESULT ${passed}/${passed+failures.length} tests passed\n`);win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');stopContentRenderer();if(win&&!win.isDestroyed())win.destroy();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1)});
