/* Offline Chat switching and retained-preview lifecycle regression tests.
 * Real renderer, isolated mocked IPC; no application preload, user data or CLI.
 * Run: node_modules/.bin/electron tests/chat-switching.electron.cjs
 */
const {app,BrowserWindow,ipcMain}=require('electron');
const {renderContent,stopContentRenderer}=require('../src/main/content-renderer');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const renderer=path.resolve(__dirname,'../src/renderer'),scratch=fs.mkdtempSync(path.join(os.tmpdir(),'YAAM-chat-switching-'));
app.setPath('userData',path.join(scratch,'data'));app.setPath('sessionData',path.join(scratch,'sessions'));app.commandLine.appendSwitch('disable-background-networking');
const shared=fs.readFileSync(path.join(__dirname,'chat-ui.electron.cjs'),'utf8');
const start=shared.indexOf('function mocks() {'),end=shared.indexOf('\nfunction page(script)',start);
assert.ok(start>=0&&end>start);let win,total=0;const failures=[];
const page=script=>win.webContents.executeJavaScript(script,true);
async function test(name,run){total++;try{await run();process.stdout.write(`PASS ${name}\n`);}catch(error){failures.push({name,error:error.message});process.stdout.write(`FAIL ${name}: ${error.stack}\n`);}}
function setup(){
  fixture.parses=[];fixture.loads=[];fixture.htmlLoads=[];fixture.pendingHtml=[];fixture.pendingThumb=[];fixture.thumbLoads=[];fixture.available=true;
  fixture.libraryResults=0;window.addEventListener('message',event=>{if(event.data?.type==='YAAM:mermaid:result')fixture.libraryResults++;});
  fixture.priority=[];fixture.heldLoads=new Set();fixture.pendingLoads=[];
  const load=YAAM.loadChat;
  const cacheVersion=id=>'offline-v1-'+id;
  YAAM.loadChat=async id=>{fixture.loads.push(id);const result={...await load(id),cacheVersion:cacheVersion(id)};if(fixture.heldLoads.has(id))return new Promise(resolve=>fixture.pendingLoads.push({id,resolve:(value=result)=>resolve(value)}));return result;};
  YAAM.listChats=async()=>({ok:true,chats:Object.values(fixture.data.chats).sort((a,b)=>{const rank=id=>{const index=fixture.priority.indexOf(id);return index<0?100:index;};return rank(a.id)-rank(b.id);}).map(chat=>({id:chat.id,title:chat.title,provider:chat.provider,model:chat.model,effort:chat.effort,cacheVersion:cacheVersion(chat.id),cacheBytes:JSON.stringify(chat).length}))});
  fixture.make=(id,messages)=>fixture.data.chats[id]={id,title:id,provider:'openai',model:'gpt-5.4',effort:'high',permissionMode:'ask',messages,kb:[]};
  fixture.mixed=label=>Array.from({length:40},(_,index)=>[{role:'user',content:label+' domanda '+index},{role:'assistant',status:'complete',content:'### '+label+' risposta '+index+'\n\n- Un elemento\n- Un altro elemento\n\n```java\nclass Example'+index+' { int square(int n) { return n * n; } }\n```\n\n$E=mc^2$\n\n<details><summary>Dettagli</summary>Contenuto da comprimere.</details>'}]).flat();
  fixture.make('switch-a',fixture.mixed('A'));fixture.make('switch-b',fixture.mixed('B'));
  fixture.make('switch-html',[{role:'assistant',status:'complete',content:'visualize{"path":"/offline/chart.html"}'}]);
  fixture.make('switch-mermaid',[{role:'assistant',status:'complete',content:[0,1,2].map(index=>'```mermaid\nflowchart TD\n A'+index+'[Inizio] --> B'+index+'[Fine]\n```').join('\n\n')}]);
  fixture.make('switch-image',[{role:'user',content:'Immagine conservata.',attachments:[{name:'Delfino.png',path:'/offline/delfino.png'}]}]);
  fixture.make('switch-preload',fixture.mixed('Preload'));
  fixture.htmlResult=()=>({ok:true,html:'<h2>Anteprima valida</h2><div style="height:230px">Contenuto HTML isolato</div>',d3:'',name:'chart.html'});
  fixture.holdHtml=true;
  const canvas=document.createElement('canvas');canvas.width=96;canvas.height=48;const ctx=canvas.getContext('2d');ctx.fillStyle='#367992';ctx.fillRect(0,0,96,48);fixture.png=canvas.toDataURL('image/png');
  fixture.holdThumb=true;
  fixture.missingAttachment={ok:false,errorKey:'File not found. It may have been deleted, renamed or moved.'};
  fixture.attachmentPixels={ok:true,kind:'markup',html:'<img class="markdown-image" src="'+fixture.png+'">',d3:''};
  YAAM.loadOutputPreview=async source=>{
    if(source==='/offline/delfino.png'){
      fixture.thumbLoads.push(source);
      if(fixture.holdThumb)return new Promise(resolve=>fixture.pendingThumb.push(resolve));
      return fixture.missingAttachment;
    }
    fixture.htmlLoads.push(source);
    if(fixture.holdHtml)return new Promise(resolve=>fixture.pendingHtml.push(resolve));
    return fixture.htmlResult();
  };
  fixture.holdInline=false;fixture.pendingInline=[];
  YAAM.previewChatImage=async source=>{if(fixture.holdInline===true||fixture.holdInline===source)return new Promise(resolve=>fixture.pendingInline.push(resolve));return fixture.available?{ok:true,src:fixture.png}:{ok:false};};
  const fetchOriginal=window.fetch.bind(window);window.fetch=(source,...args)=>{if(String(source).includes('/mermaid/dist/mermaid.min.js')&&!fixture.mermaidReleased)return new Promise(resolve=>{fixture.releaseMermaid=()=>{fixture.mermaidReleased=true;resolve(fetchOriginal(source,...args));};});return fetchOriginal(source,...args);};
  fixture.open=async id=>{const button=document.querySelector('[data-chat-id="'+id+'"] .chat-history-open');if(!button)throw Error('Missing history row '+id);button.click();await fixture.until(()=>YAAMChat.active()?.id===id&&(YAAMChat.active().isRunning||!document.getElementById('chat-model').disabled));};
  fixture.thread=()=>YAAMChat.active().root.querySelector('[data-chat-field="chat-thread"]');
}
async function main(){
  await app.whenReady();
  const renderingPreload=path.join(scratch,'rendering-preload.cjs');
  fs.writeFileSync(renderingPreload,`const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('fixture:render-content',payload)});`);
  ipcMain.on('fixture:render-content',async(event,payload)=>{event.returnValue=await renderContent(payload);});
  win=new BrowserWindow({width:1250,height:900,useContentSize:true,show:false,webPreferences:{preload:renderingPreload,contextIsolation:true,sandbox:true,backgroundThrottling:false,partition:'switching-'+Date.now()}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_d,cb)=>cb({cancel:true}));
  let html=fs.readFileSync(path.join(renderer,'project.html'),'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g,'');
  html=html.replace('<head>',`<head><base href="${pathToFileURL(renderer+path.sep).href}"><script>${shared.slice(start,end)};mocks();(${setup})();</script>`);
  const parserScript='<script src="js/llm-output.js"></script>';assert.equal(html.split(parserScript).length,2);
  html=html.replace(parserScript,parserScript+`<script>{const original=YAAMLlmOutput;window.YAAMLlmOutput={...original,formatHtml(...args){fixture.parses.push(args[0]);return original.formatHtml(...args);}};}</script>`);
  const file=path.join(scratch,'fixture.html');fs.writeFileSync(file,html);await win.loadFile(file);
  await page(`(async()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="switch-a"] .chat-history-open'))})()`);

  await test('first opening parses each assistant message once and raw preloading never creates hidden controllers',async()=>{
    const result=await page(`(async()=>{const before=fixture.parses.length;await fixture.open('switch-a');const first=fixture.parses.length-before;await fixture.until(()=>['switch-b','switch-html','switch-mermaid','switch-image'].every(id=>fixture.loads.includes(id)));return{first,messages:fixture.thread().querySelectorAll('.chat-msg').length,extra:fixture.parses.length-before-first,loaded:fixture.loads,controllers:['switch-b','switch-html','switch-mermaid','switch-image'].filter(id=>YAAMChat.forConversation(id)),calls:fixture.data.calls.length,saves:fixture.data.saveInputs.length}})()`);
    assert.ok(result.first<40,'older assistant turns stay unparsed until they approach the viewport');
    assert.ok(result.first>=8);assert.equal(result.messages,80);assert.equal(result.extra,0);assert.deepEqual(result.controllers,[]);assert.equal(result.calls,0);assert.equal(result.saves,0);
    for(const id of ['switch-a','switch-b','switch-html','switch-mermaid','switch-image'])assert.equal(result.loaded.filter(loaded=>loaded===id).length,1,id);
    assert.equal(result.loaded.includes('switch-preload'),true,'recent history neighbors are speculatively loaded');
  });
  await test('scrolling a long chat hydrates older deferred messages without creating a controller for them',async()=>{
    const result=await page(`(async()=>{await fixture.open('switch-a');const thread=fixture.thread();const before=fixture.parses.length;const deferred=thread.querySelectorAll('.chat-msg.is-deferred').length;thread.scrollTop=0;thread.dispatchEvent(new Event('scroll'));await fixture.until(()=>thread.querySelectorAll('.chat-msg.is-deferred').length<deferred||deferred===0);return{deferred,after:thread.querySelectorAll('.chat-msg.is-deferred').length,parses:fixture.parses.length-before,messages:thread.querySelectorAll('.chat-msg').length}})()`);
    assert.equal(result.messages,80);assert.ok(result.deferred>0);assert.ok(result.after<result.deferred);assert.ok(result.parses>0);
  });
  await test('warm switching preserves message nodes, reading anchor, draft/quotes and collapses disclosures without reparsing',async()=>{
    const result=await page(`(async()=>{await fixture.open('switch-b');await fixture.open('switch-a');fixture.input('Bozza A intatta');YAAMChat.active().composeQuote('Citazione A');const a=YAAMChat.active(),thread=fixture.thread(),nodes=[...thread.children];thread.querySelector('details').open=true;const anchor=thread.querySelectorAll('.chat-msg')[10];thread.scrollTop+=anchor.getBoundingClientRect().top-thread.getBoundingClientRect().top-10;thread.dispatchEvent(new Event('scroll'));await fixture.settle();await YAAMChat.flushReadingPositions();const offset=anchor.getBoundingClientRect().top-thread.getBoundingClientRect().top,before=fixture.parses.length,loads=fixture.loads.length,times=[];for(let index=0;index<8;index++){const begin=performance.now();await fixture.open(index%2?'switch-a':'switch-b');times.push(performance.now()-begin);}await fixture.settle();return{parses:fixture.parses.length-before,loads:fixture.loads.length-loads,same:nodes.every((node,index)=>thread.children[index]===node),draft:document.getElementById('chat-input').value,quotes:fixture.quotes(),allClosed:[...thread.querySelectorAll('details')].every(node=>!node.open),selection:a.selection,offsetBefore:offset,offsetAfter:anchor.getBoundingClientRect().top-thread.getBoundingClientRect().top,times}})()`);
    assert.equal(result.parses,0);assert.equal(result.loads,0);assert.equal(result.same,true);assert.equal(result.draft,'Bozza A intatta');assert.deepEqual(result.quotes,['"Citazione A"']);assert.equal(result.allClosed,true);assert.equal(result.selection.model,'gpt-5.4');assert.equal(result.selection.effort,'high');assert.ok(Math.abs(result.offsetBefore-result.offsetAfter)<3);const times=[...result.times].sort((a,b)=>a-b);process.stdout.write(`METRIC warm-switch median ${times[Math.floor(times.length/2)].toFixed(1)}ms (click to settled frames; no timing threshold)\n`);
  });
  await test('a retained HTML figure recovers after its first preview resolves while the pane is parked',async()=>{
    const result=await page(`(async()=>{await fixture.open('switch-html');await fixture.until(()=>fixture.pendingHtml.length===1);fixture.htmlFigure=fixture.thread().querySelector('.markdown-artifact-preview');const parses=fixture.parses.length;await fixture.open('switch-b');fixture.pendingHtml.shift()(fixture.htmlResult());await fixture.settle();const detachedFrames=fixture.htmlFigure.querySelectorAll('iframe').length;await fixture.open('switch-html');await fixture.until(()=>fixture.pendingHtml.length===1);fixture.pendingHtml.shift()(fixture.htmlResult());fixture.holdHtml=false;await fixture.until(()=>fixture.htmlFigure.querySelector('iframe')&&fixture.htmlFigure.getAttribute('aria-busy')==='false');return{same:fixture.htmlFigure===fixture.thread().querySelector('.markdown-artifact-preview'),parses:fixture.parses.length-parses,detachedFrames,calls:fixture.htmlLoads.length,ready:fixture.htmlFigure.querySelector('.markdown-preview-status').hidden}})()`);
    assert.equal(result.same,true);assert.equal(result.parses,0);assert.equal(result.detachedFrames,0);assert.equal(result.calls,2);assert.equal(result.ready,true);
  });
  await test('a previously hydrated HTML frame gets a working new browsing context after returning to its retained figure',async()=>{
    const result=await page(`(async()=>{const figure=fixture.htmlFigure,frame=figure.querySelector('iframe'),before=fixture.htmlLoads.length,parses=fixture.parses.length;await fixture.open('switch-b');await fixture.open('switch-html');await fixture.until(()=>fixture.htmlLoads.length===before+1&&figure.querySelector('iframe')&&figure.querySelector('iframe')!==frame&&figure.getAttribute('aria-busy')==='false');return{same:figure===fixture.thread().querySelector('.markdown-artifact-preview'),parses:fixture.parses.length-parses,frames:figure.querySelectorAll('iframe').length,sandbox:figure.querySelector('iframe').getAttribute('sandbox'),errors:figure.querySelectorAll('.is-error').length,height:parseFloat(figure.querySelector('iframe').style.getPropertyValue('--preview-frame-height'))}})()`);
    assert.equal(result.same,true);assert.equal(result.parses,0);assert.equal(result.frames,1);assert.equal(result.sandbox,'allow-scripts allow-forms');assert.equal(result.errors,0);assert.ok(result.height>=230);
  });
  await test('an HTML browsing context replaced by a synchronous DOM move is rehydrated exactly once',async()=>{
    const result=await page(`(async()=>{const figure=fixture.htmlFigure,parent=figure.parentNode,next=figure.nextSibling,frame=figure.querySelector('iframe'),before=fixture.htmlLoads.length;figure.remove();parent.insertBefore(figure,next);await fixture.until(()=>fixture.htmlLoads.length===before+1&&figure.querySelector('iframe')!==frame&&figure.getAttribute('aria-busy')==='false');return{frames:figure.querySelectorAll('iframe').length,calls:fixture.htmlLoads.length-before,errors:figure.querySelectorAll('.is-error').length}})()`);
    assert.deepEqual(result,{frames:1,calls:1,errors:0});
  });
  await test('pending Mermaid diagrams parked before the library or queue finishes become ready when reopened',async()=>{
    const result=await page(`(async()=>{await fixture.open('switch-mermaid');await fixture.until(()=>typeof fixture.releaseMermaid==='function');const figures=[...fixture.thread().querySelectorAll('.markdown-mermaid-preview')],parses=fixture.parses.length;await fixture.open('switch-b');fixture.releaseMermaid();await fixture.until(()=>fixture.libraryResults>=1);await fixture.settle();await fixture.open('switch-mermaid');await fixture.until(()=>figures.every(figure=>{const image=figure.querySelector('img');return figure.dataset.mermaidState==='ready'&&image?.complete&&image.naturalWidth>0}));return{same:figures.every((figure,index)=>fixture.thread().querySelectorAll('.markdown-mermaid-preview')[index]===figure),parses:fixture.parses.length-parses,count:figures.length,errors:fixture.thread().querySelectorAll('.markdown-preview-status.is-error').length}})()`);
    assert.equal(result.same,true);assert.equal(result.parses,0);assert.equal(result.count,3);assert.equal(result.errors,0);
  });
  await test('retained attachment previews keep their pixels during revalidation and settle when the source is missing',async()=>{
    const result=await page(`(async()=>{
      await fixture.open('switch-image');
      await fixture.until(()=>fixture.pendingThumb.length===1);
      const card=()=>fixture.thread().querySelector('.markdown-artifact-preview');
      const figure=card();
      fixture.pendingThumb.shift()(fixture.attachmentPixels);
      await fixture.until(()=>figure.querySelector('img')?.naturalWidth>0);
      const image=figure.querySelector('img'), parses=fixture.parses.length;
      await fixture.open('switch-b');
      await fixture.open('switch-image');
      await fixture.until(()=>fixture.pendingThumb.length===1);
      const whilePending={sameCard:card()===figure,sameImage:figure.querySelector('img')===image,visible:figure.checkVisibility(),loads:fixture.thumbLoads.length};
      fixture.holdThumb=false;
      fixture.pendingThumb.shift()(fixture.missingAttachment);
      await fixture.until(()=>figure.querySelector('.markdown-preview-status.is-error'));
      return {whilePending, imageRemoved:!figure.querySelector('img'), retry:!!figure.querySelector('[data-preview-retry]'),
        viewerError:figure.querySelector('.chat-file-preview-open')?.title,
        status:figure.querySelector('.markdown-preview-status.is-error').textContent,
        name:figure.querySelector('.chat-chip-name').textContent, parses:fixture.parses.length-parses,
        stored:JSON.stringify(fixture.data.chats['switch-image'])};
    })()`);
    assert.deepEqual(result.whilePending,{sameCard:true,sameImage:true,visible:true,loads:2});
    assert.equal(result.imageRemoved,true);assert.equal(result.name,'Delfino.png');
    // Compact thumbnails open in the viewer. Their inert stage cannot host a retry button.
    assert.equal(result.retry,false);
    assert.equal(result.status,'File not found. It may have been deleted, renamed or moved.');
    assert.equal(result.viewerError,result.status);
    assert.equal(result.parses,0);assert.doesNotMatch(result.stored,/data:image/);
  });
  await test('returning during a parked stream updates only its active bubble while old messages retain their nodes',async()=>{
    const result=await page(`(async()=>{await fixture.open('switch-a');const index=fixture.data.calls.length;fixture.enter('Risposta mentre cambio chat');await fixture.until(()=>fixture.data.calls.length===index+1);const nodes=[...fixture.thread().querySelectorAll('.chat-msg')].slice(-30);await fixture.open('switch-b');const other=fixture.thread().textContent;fixture.emit(index,'Risposta aggiornata nel pannello nascosto.');await fixture.settle();const unchanged=fixture.thread().textContent===other,parses=fixture.parses.length;await fixture.open('switch-a');const assistants=[...fixture.thread().querySelectorAll('.chat-bubble-assistant')];const during={same:nodes.every((node,i)=>[...fixture.thread().querySelectorAll('.chat-msg')].slice(-30)[i]===node),answer:assistants.at(-1).textContent,thinking:fixture.thread().querySelectorAll('.chat-thinking').length,parses:fixture.parses.length-parses,running:YAAMChat.active().isRunning};fixture.finish(index,'Risposta aggiornata nel pannello nascosto.');await fixture.until(()=>!YAAMChat.active().isRunning);return{unchanged,during,answer:[...fixture.thread().querySelectorAll('.chat-bubble-assistant')].at(-1).textContent,thinking:fixture.thread().querySelectorAll('.chat-thinking').length}})()`);
    assert.equal(result.unchanged,true);assert.equal(result.during.same,true);assert.equal(result.during.parses,1);assert.equal(result.during.thinking,1);assert.equal(result.during.running,true);assert.ok(result.during.answer.includes('Risposta aggiornata nel pannello nascosto.'));assert.ok(result.answer.includes('Risposta aggiornata nel pannello nascosto.'));assert.equal(result.thinking,0);
  });
  await test('a demand click shares an in-flight preload and restores its draft/queue only when opened, with the queue paused',async()=>{
    const result=await page(`(async()=>{const id='switch-preload-queue',chat=fixture.make(id,[{role:'user',content:'Cronologia con bozza e coda salvate.'}]),selection={provider:'openai',model:'gpt-5.4',effort:'high',permissionMode:'ask'};chat.composerState={version:1,draft:{text:'Bozza recuperata',quotes:[],attachments:[],kb:[],...selection},queue:{paused:false,pending:[{id:'cached-queue-entry',text:'MESSAGGIO IN CODA RECUPERATO',quotes:[],attachments:[],kb:[],...selection}]}};fixture.priority=[id];fixture.heldLoads.add(id);const calls=fixture.data.calls.length,saves=fixture.data.saveInputs.length,parses=fixture.parses.length;YAAMChat.show();await fixture.until(()=>fixture.pendingLoads.some(job=>job.id===id));const before={controller:Boolean(YAAMChat.forConversation(id)),calls:fixture.data.calls.length-calls,saves:fixture.data.saveInputs.length-saves,parses:fixture.parses.length-parses};document.querySelector('[data-chat-id="'+id+'"] .chat-history-open').click();await fixture.settle();const deduplicated=fixture.loads.filter(value=>value===id).length;fixture.pendingLoads.find(job=>job.id===id).resolve();await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);return{before,deduplicated,calls:fixture.data.calls.length-calls,draft:document.getElementById('chat-input').value,queued:fixture.queued(),paused:document.getElementById('chat-queue-pause').getAttribute('aria-pressed')==='true',provider:YAAMChat.active().selection}})()`);
    assert.deepEqual(result.before,{controller:false,calls:0,saves:0,parses:0});assert.equal(result.deduplicated,1);assert.equal(result.calls,0);assert.equal(result.draft,'Bozza recuperata');assert.deepEqual(result.queued,['MESSAGGIO IN CODA RECUPERATO']);assert.equal(result.paused,true);assert.equal(result.provider.model,'gpt-5.4');
  });
  await test('the latest click wins over a slow load and deleting an in-flight chat cannot resurrect it',async()=>{
    const result=await page(`(async()=>{const late='switch-late',deleted='switch-deleted';for(const id of [late,deleted]){fixture.make(id,[{role:'user',content:id}]);fixture.heldLoads.add(id);}YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+late+'"] .chat-history-open'));document.querySelector('[data-chat-id="'+late+'"] .chat-history-open').click();await fixture.until(()=>fixture.pendingLoads.some(job=>job.id===late));await fixture.open('switch-b');fixture.pendingLoads.find(job=>job.id===late).resolve();await fixture.settle();const latest=YAAMChat.active().id;document.querySelector('[data-chat-id="'+deleted+'"] .chat-history-open').click();await fixture.until(()=>fixture.pendingLoads.some(job=>job.id===deleted));document.querySelector('[data-chat-id="'+deleted+'"] .chat-history-delete').click();await fixture.until(()=>!document.querySelector('[data-chat-id="'+deleted+'"]'));fixture.pendingLoads.find(job=>job.id===deleted).resolve();await fixture.settle();return{latest,active:YAAMChat.active().id,resurrected:Boolean(YAAMChat.forConversation(deleted)),stored:Boolean(fixture.data.chats[deleted]),row:Boolean(document.querySelector('[data-chat-id="'+deleted+'"]'))}})()`);
    assert.deepEqual(result,{latest:'switch-b',active:'switch-b',resurrected:false,stored:false,row:false});
  });
  await test('history highlights the last click immediately and restores the open chat on failure', async () => {
    const result = await page(`(async () => {
      const first = 'switch-pending-first', last = 'switch-pending-last';
      for (const id of [first, last]) {
        fixture.make(id, []);
        fixture.heldLoads.add(id);
      }
      const row = id => document.querySelector('.chat-history-item[data-chat-id="' + id + '"]');
      const highlighted = () => [...document.querySelectorAll('.chat-history-item')]
        .filter(row => getComputedStyle(row).backgroundColor !== 'rgba(0, 0, 0, 0)')
        .map(row => row.dataset.chatId);
      YAAMChat.show();
      await fixture.until(() => row(first) && row(last));
      await fixture.open('switch-b');
      row(first).querySelector('.chat-history-open').click();
      const firstClick = highlighted();
      await fixture.until(() => fixture.pendingLoads.some(job => job.id === first));
      row(last).querySelector('.chat-history-open').click();
      const lastClick = highlighted();
      await fixture.until(() => fixture.pendingLoads.some(job => job.id === last));
      fixture.pendingLoads.find(job => job.id === first).resolve();
      await fixture.settle();
      const afterStale = highlighted(), stalePane = Boolean(YAAMChat.forConversation(first));
      fixture.pendingLoads.find(job => job.id === last).resolve({ ok: false });
      await fixture.until(() => YAAMChat.active().root.querySelector('.chat-error'));
      return { firstClick, lastClick, afterStale, stalePane, restored: highlighted(), active: YAAMChat.active().id };
    })()`);
    assert.deepEqual(result, {
      firstClick: ['switch-pending-first'], lastClick: ['switch-pending-last'],
      afterStale: ['switch-pending-last'], stalePane: false, restored: ['switch-b'], active: 'switch-b',
    });
  });
  await test('saved local Markdown images hydrate on initial insertion and keep working after a message rerender',async()=>{
    const result=await page(`(async()=>{
      fixture.available=true;
      const id='switch-inline',content='![Landscape](</offline/landscape one.png>)\\n\\n![Flow](file:///offline/flow.png)';
      fixture.make(id,[{role:'assistant',status:'complete',content}]);
      YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));await fixture.open(id);
      const images=()=>[...fixture.thread().querySelectorAll('img.markdown-image')];
      const ready=()=>images().length===2&&images().every(img=>img.complete&&img.naturalWidth===96&&!img.classList.contains('markdown-image-pending'));
      await fixture.until(ready);
      const first=images();
      // Completing a new streamed message rebuilds the thread.
      const index=fixture.data.calls.length;fixture.enter('Rerender');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.finish(index,'Done');await fixture.until(()=>!YAAMChat.active().isRunning);
      await YAAMChat.active().hydrateAll();await fixture.until(ready);
      images()[0].click();await fixture.until(()=>document.getElementById('chat-image-preview').open&&!document.getElementById('chat-image-preview-image').hidden);
      const zoom=document.getElementById('chat-image-preview-image').naturalWidth;document.getElementById('chat-image-preview-close').click();
      return {count:images().length,recreated:images()[0]!==first[0],paths:images().map(img=>img.getAttribute('data-YAAM-file')),zoom,stored:JSON.stringify(fixture.data.chats[id])};
    })()`);
    assert.equal(result.count,2);assert.equal(result.recreated,true);assert.deepEqual(result.paths,['/offline/landscape one.png','/offline/flow.png']);assert.equal(result.zoom,96);assert.doesNotMatch(result.stored,/data:image/);
  });
  await test('local images retry when their first decode finishes while the retained pane is detached',async()=>{
    const result=await page(`(async()=>{
      const id='switch-inline-pending';fixture.holdInline='/offline/pending.png';// Images of other retained panes may reload meanwhile.
      fixture.make(id,[{role:'assistant',status:'complete',content:'![Pending](/offline/pending.png)'}]);
      YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));await fixture.open(id);
      await fixture.until(()=>fixture.pendingInline.length===1);const img=fixture.thread().querySelector('img.markdown-image');
      await fixture.open('switch-b');fixture.pendingInline.shift()({ok:true,src:fixture.png});
      await fixture.until(()=>!img.dataset.YAAMHydrating);const detached=!img.isConnected;
      await fixture.open(id);await fixture.until(()=>fixture.pendingInline.length===1);fixture.pendingInline.shift()({ok:true,src:fixture.png});fixture.holdInline=false;
      await fixture.until(()=>img.complete&&img.naturalWidth===96&&!img.dataset.YAAMHydrating);
      return {detached,same:img===fixture.thread().querySelector('img.markdown-image'),pending:img.classList.contains('markdown-image-pending')};
    })()`);
    assert.deepEqual(result,{detached:true,same:true,pending:false});
  });
  await test('local images in older deferred messages hydrate when scrolling back into history',async()=>{
    const result=await page(`(async()=>{
      const id='switch-inline-history',messages=fixture.mixed('History');messages[1].content='![Older image](/offline/older.png)';
      fixture.make(id,messages);YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));await fixture.open(id);
      const thread=fixture.thread(),wrap=thread.querySelectorAll('.chat-msg')[1],deferred=wrap.classList.contains('is-deferred');
      thread.scrollTop=0;thread.dispatchEvent(new Event('scroll'));
      await fixture.until(()=>{const img=wrap.querySelector('img.markdown-image');return img?.complete&&img.naturalWidth===96});
      return {deferred,pending:wrap.querySelector('img').classList.contains('markdown-image-pending')};
    })()`);
    assert.deepEqual(result,{deferred:true,pending:false});
  });
  await test('switching and preview work produces no unhandled renderer errors',async()=>assert.deepEqual(await page('fixture.data.errors'),[]));
  await test('typing coalesces layout and does not scan the conversation or rebuild context',async()=>{
    const result=await page(`(async()=>{
      await fixture.open('switch-a');await fixture.settle();
      const chat=YAAMChat.active().chat,messages=chat.messages,flatMap=messages.flatMap,findLast=messages.findLast;
      let scans=0;messages.flatMap=function(...args){scans++;return flatMap.apply(this,args)};
      messages.findLast=function(...args){scans++;return findLast.apply(this,args)};
      const input=document.getElementById('chat-input'),samples=[];
      for(let index=0;index<200;index++){input.value='Una frase di prova '.repeat(20)+index;const start=performance.now();input.dispatchEvent(new Event('input',{bubbles:true}));samples.push(performance.now()-start)}
      await fixture.settle();delete messages.flatMap;delete messages.findLast;
      await YAAMChat.flushPendingState();samples.sort((a,b)=>a-b);
      return{scans,median:samples[100],p95:samples[190],saved:fixture.data.chats[chat.id].composerState.draft.text,input:input.value};
    })()`);
    assert.equal(result.scans,0);assert.equal(result.saved,result.input);
    process.stdout.write(`METRIC typing handler median ${result.median.toFixed(3)}ms p95 ${result.p95.toFixed(3)}ms (200 synthetic input events; no timing threshold)\n`);
  });
  await test('Chat Workflow switches retain history rows and parsed message nodes when metadata is unchanged',async()=>{
    const result=await page(`(async()=>{await YAAMChat.flushPendingState();YAAMChat.show();await fixture.settle();const history=document.getElementById('chat-history-list'),rows=[...history.children],messages=[...fixture.thread().children],parses=fixture.parses.length,samples=[];
      for(let index=0;index<6;index++){const start=performance.now();YAAMChat.hide();document.getElementById('chat-view').classList.add('hidden');document.getElementById('workflow-view').classList.remove('hidden');document.getElementById('workflow-view').classList.add('hidden');document.getElementById('chat-view').classList.remove('hidden');YAAMChat.show();await fixture.settle();samples.push(performance.now()-start)}
      return{sameRows:rows.every((row,index)=>history.children[index]===row),sameMessages:messages.every((message,index)=>fixture.thread().children[index]===message),parses:fixture.parses.length-parses,samples};})()`);
    assert.equal(result.sameRows,true);assert.equal(result.sameMessages,true);assert.equal(result.parses,0);
    result.samples.sort((a,b)=>a-b);process.stdout.write(`METRIC section-switch median ${result.samples[3].toFixed(1)}ms (settled frames included; no timing threshold)\n`);
  });
  await test('parked controller cache evicts older chats after saving drafts and reloads their complete history',async()=>{
    const result=await page(`(async()=>{const ids=Array.from({length:10},(_,index)=>'cache-pane-'+index);for(const id of ids)fixture.make(id,[{role:'user',content:'First '+id},{role:'assistant',content:'Answer '+id,status:'complete'}]);YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="cache-pane-9"]'));await fixture.open(ids[0]);fixture.input('Draft survives cache eviction');for(const id of ids.slice(1))await fixture.open(id);await fixture.until(()=>!YAAMChat.forConversation(ids[0]));const retained=ids.filter(id=>YAAMChat.forConversation(id)).length;await fixture.open(ids[0]);return{retained,draft:document.getElementById('chat-input').value,messages:YAAMChat.active().chat.messages.length,last:YAAMChat.active().chat.messages[1].content};})()`);
    // chat-workspace.js keeps at most 8 parked panes besides the visible one.
    assert.ok(result.retained<=9);assert.equal(result.draft,'Draft survives cache eviction');assert.equal(result.messages,2);assert.equal(result.last,'Answer cache-pane-0');
  });
  process.stdout.write(`RESULT ${total-failures.length}/${total} tests passed\n`);win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');if(win&&!win.isDestroyed())win.destroy();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1)});
