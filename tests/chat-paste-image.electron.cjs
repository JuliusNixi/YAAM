/* Simulated native paste events in the real Chat renderer. ClipboardEvent,
 * DataTransfer and File are real browser objects; no OS clipboard is read or
 * changed. IPC, image storage and provider calls are isolated offline mocks.
 * Run: node_modules/.bin/electron tests/chat-paste-image.electron.cjs
 */
const {app,BrowserWindow,ipcMain}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {renderContent,stopContentRenderer}=require('../src/main/content-renderer');
const defaults=require('./flat-translations.cjs');
const renderer=path.resolve(__dirname,'../src/renderer'),scratch=fs.mkdtempSync(path.join(os.tmpdir(),'YAAM-chat-paste-'));
app.setPath('userData',path.join(scratch,'data'));app.setPath('sessionData',path.join(scratch,'sessions'));app.commandLine.appendSwitch('disable-background-networking');
const shared=fs.readFileSync(path.join(__dirname,'chat-ui.electron.cjs'),'utf8'),start=shared.indexOf('function mocks() {'),end=shared.indexOf('\nfunction page(script)',start);
assert.ok(start>=0&&end>start);let win,total=0;const failures=[];
const page=script=>win.webContents.executeJavaScript(script,true);
async function test(name,run){total++;try{await run();process.stdout.write(`PASS ${name}\n`);}catch(error){failures.push({name,error:error.message});process.stdout.write(`FAIL ${name}: ${error.stack}\n`);}}
function setup(italian){
  const getI18n=YAAM.getI18nSync;YAAM.getI18nSync=()=>{const value=getI18n();return{...value,translations:{...value.translations,...italian}};};
  const canvas=document.createElement('canvas');canvas.width=96;canvas.height=48;const ctx=canvas.getContext('2d');ctx.fillStyle='#367992';ctx.fillRect(0,0,96,48);fixture.png=canvas.toDataURL('image/png');fixture.pngBytes=Uint8Array.from(atob(fixture.png.split(',')[1]),value=>value.charCodeAt(0));
  fixture.storeInputs=[];fixture.storePending=[];fixture.holdStore=false;fixture.storeFailure=false;fixture.pasteEvents=[];fixture.nativePasteCalls=0;
  YAAM.storeChatPastedImage=async payload=>{const index=fixture.storeInputs.length;fixture.storeInputs.push({name:payload.name,bytes:[...payload.bytes],typed:payload.bytes instanceof Uint8Array});const result=fixture.storeFailure?{ok:false,errorKey:'Offline image storage failed.',detail:'Storage fixture rejected the image.'}:{ok:true,file:{name:payload.name||'Pasted image.png',path:'/offline/project/YAAM-data/.attachments/pasted-'+index+'.png'}};if(fixture.holdStore)return new Promise(resolve=>fixture.storePending.push({index,resolve:()=>resolve(result),file:result.file}));return result;};
  YAAM.loadOutputPreview=async()=>({ok:true,kind:'markup',html:'<img class="markdown-image" src="'+fixture.png+'">',d3:''});
  YAAM.loadDocumentPreview=async source=>({ok:true,kind:'image',src:fixture.png,name:source.split('/').at(-1)});
  fixture.image=(name='Delfino incollato.png')=>new File([fixture.pngBytes],name,{type:'image/png'});
  fixture.paste=(input,{files=[fixture.image()],text='',html='',filesOnly=false}={})=>{const clipboardData=new DataTransfer();for(const file of files)clipboardData.items.add(file);if(text)clipboardData.setData('text/plain',text);if(html)clipboardData.setData('text/html',html);if(filesOnly)Object.defineProperty(clipboardData,'items',{value:[]});const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData});input.focus({preventScroll:true});input.dispatchEvent(event);fixture.pasteEvents.push({prevented:event.defaultPrevented,pane:input.closest('.chat-pane')?.dataset.chatPaneId});if(!event.defaultPrevented&&text)document.execCommand('insertText',false,text);return event.defaultPrevented;};
  YAAM.pasteChatText=()=>{fixture.nativePasteCalls++;fixture.paste(document.activeElement,fixture.nextPaste||{});return{ok:true};};
  fixture.field=(root,id)=>root.querySelector('[data-chat-field="'+id+'"]');
  // Typing updates Send once per frame (chat.js); tests wait for that state before clicking.
  fixture.inputFor=(root,text)=>{const input=fixture.field(root,'chat-input');input.value=text;input.dispatchEvent(new Event('input',{bubbles:true}));return input;};
  fixture.filesFor=root=>[...fixture.field(root,'chat-attachments').querySelectorAll('.chat-chip-name')].map(node=>node.textContent);
  fixture.open=async id=>{YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));document.querySelector('[data-chat-id="'+id+'"] .chat-history-open').click();await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);return YAAMChat.active().root;};
  fixture.pasteDone=async root=>{await fixture.until(()=>!root.querySelector('.chat-paste-pending')&&fixture.filesFor(root).length>0);};
  fixture.split=async(id,target)=>{const source=document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'),dataTransfer=new DataTransfer(),r=target.getBoundingClientRect(),clientX=r.right-20,clientY=r.top+r.height/2;source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer}));target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer,clientX,clientY}));target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer,clientX,clientY}));source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer}));await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);return YAAMChat.active().root;};
  for(const id of ['paste-basic','paste-edit','paste-repeat','paste-text','paste-finder','paste-multiple','paste-failure','paste-stop','paste-queue','paste-a','paste-b','paste-delete','paste-flush'])fixture.data.chats[id]={id,title:id,provider:'openai',model:'gpt-5.4',effort:'high',permissionMode:'ask',messages:[],kb:[]};
}
async function main(){
  await app.whenReady();
  // The shared chat-ui mocks render Markdown through this test preload.
  const renderingPreload=path.join(scratch,'rendering-preload.cjs');
  fs.writeFileSync(renderingPreload,"const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('fixture:render-content',payload)});");
  ipcMain.on('fixture:render-content',async(event,payload)=>{event.returnValue=await renderContent(payload);});
  win=new BrowserWindow({width:1300,height:850,useContentSize:true,show:false,webPreferences:{preload:renderingPreload,contextIsolation:true,sandbox:true,backgroundThrottling:false,partition:'paste-image-'+Date.now()}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_d,cb)=>cb({cancel:true}));
  let html=fs.readFileSync(path.join(renderer,'project.html'),'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g,'');
  html=html.replace('<head>',`<head><base href="${pathToFileURL(renderer+path.sep).href}"><script>${shared.slice(start,end)};mocks();(${setup})(${JSON.stringify(defaults.it).replaceAll('<','\\u003c')});</script>`);
  const file=path.join(scratch,'fixture.html');fs.writeFileSync(file,html);await win.loadFile(file);
  await page(`(async()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');document.getElementById('nav-workflow').classList.remove('menu-active');document.getElementById('nav-chat').classList.add('menu-active');await fixture.open('paste-basic')})()`);

  await test('image paste blocks Send until it can replace the selection with the stored attachment tag',async()=>{
    const result=await page(`(async()=>{const root=YAAMChat.active().root,input=fixture.inputFor(root,'Guarda questo, grazie');input.setSelectionRange(7,13);fixture.holdStore=true;const calls=fixture.data.calls.length,prevented=fixture.paste(input,{text:'TESTO MISTO DA NON INSERIRE'});await fixture.until(()=>fixture.storePending.length===1);const pending={text:input.value,selection:[input.selectionStart,input.selectionEnd],loading:Boolean(root.querySelector('.chat-paste-pending')),disabled:fixture.field(root,'chat-send').disabled};input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));fixture.field(root,'chat-send').click();await fixture.settle();const blocked=fixture.data.calls.length===calls;fixture.storePending.shift().resolve();fixture.holdStore=false;await fixture.pasteDone(root);await fixture.until(()=>root.querySelector('.markdown-artifact-preview img')?.naturalWidth>0);return{prevented,pending,blocked,input:fixture.storeInputs[0],bytes:[...fixture.pngBytes],after:{text:input.value,selection:[input.selectionStart,input.selectionEnd],files:fixture.filesFor(root),disabled:fixture.field(root,'chat-send').disabled,calls:fixture.data.calls.length-calls}}})()`);
    assert.equal(result.prevented,true);assert.deepEqual(result.pending,{text:'Guarda questo, grazie',selection:[7,13],loading:true,disabled:true});assert.equal(result.blocked,true);assert.equal(result.input.typed,true);assert.deepEqual(result.input.bytes,result.bytes);assert.equal(result.input.name,'Delfino incollato.png');assert.deepEqual(result.after,{text:'Guarda @Delfino incollato.png, grazie',selection:Array(2).fill('Guarda @Delfino incollato.png'.length),files:['Delfino incollato.png'],disabled:false,calls:0});
  });
  await test('the context-menu Paste command uses the same image event and keeps thumbnail zoom/removal independent',async()=>{
    const result=await page(`(async()=>{const root=YAAMChat.active().root,input=fixture.inputFor(root,'Prima fine');fixture.nextPaste={files:[fixture.image('Immagine dal menu.png')],text:'TESTO NON INSERITO'};input.setSelectionRange(6,6);input.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:0,clientY:0}));document.querySelector('#chat-input-menu [data-chat-input-action="paste"]').click();await fixture.until(()=>fixture.filesFor(root).length===2&&!root.querySelector('.chat-paste-pending'));const chip=[...fixture.field(root,'chat-attachments').querySelectorAll('.chat-chip')].find(chip=>chip.querySelector('.chat-chip-name').textContent==='Immagine dal menu.png');await fixture.until(()=>chip.querySelector('img')?.naturalWidth>0);chip.querySelector('.chat-file-preview-open').click();await fixture.until(()=>document.querySelector('#document-preview[open] .document-preview-stage img')?.naturalWidth>0);const zoom={title:document.getElementById('document-preview-title').textContent,width:document.querySelector('.document-preview-stage img').naturalWidth};YAAMDocumentPreview.close();chip.querySelector('.chat-attachment-remove').click();await fixture.settle();return{native:fixture.nativePasteCalls,event:fixture.pasteEvents.at(-1),text:input.value,zoom,files:fixture.filesFor(root)}})()`);
    assert.equal(result.native,1);assert.deepEqual(result.event,{prevented:true,pane:'paste-basic'});assert.equal(result.text,'Prima @Immagine dal menu.png fine');assert.equal(result.zoom.title,'Immagine dal menu.png');assert.ok(result.zoom.width>0);assert.deepEqual(result.files,['Delfino incollato.png']);
  });
  await test('a delayed paste tracks edits before its caret and preserves a newer selection', async () => {
    const result = await page(`(async () => {
      const root = await fixture.open('paste-edit'), input = fixture.inputFor(root, 'Uno e due');
      input.setSelectionRange(4, 4);
      fixture.holdStore = true;
      fixture.paste(input, {files:[fixture.image('Foto.png')]});
      await fixture.until(() => fixture.storePending.length === 1);
      input.setSelectionRange(0, 0);
      document.execCommand('insertText', false, 'Prima: ');
      input.setSelectionRange(input.value.length - 3, input.value.length, 'backward');
      fixture.holdStore = false;
      fixture.storePending.shift().resolve();
      await fixture.pasteDone(root);
      const text = input.value, selected = text.slice(input.selectionStart, input.selectionEnd);
      const direction = input.selectionDirection;
      document.execCommand('undo');
      return {text, selected, direction, undone:input.value};
    })()`);
    assert.deepEqual(result, {text:'Prima: Uno @Foto.png e due', selected:'due', direction:'backward', undone:'Prima: Uno e due'});
  });

  await test('two pending screenshots at one caret precede later typing and keep distinct references', async () => {
    const result = await page(`(async () => {
      const root = await fixture.open('paste-repeat'), input = fixture.inputFor(root, '');
      fixture.holdStore = true;
      fixture.paste(input, {files:[fixture.image('image.png')]});
      fixture.paste(input, {files:[fixture.image('image.png')]});
      document.execCommand('insertText', false, 'testo');
      await fixture.until(() => fixture.storePending.length === 1);
      fixture.holdStore = false;
      fixture.storePending.shift().resolve();
      await fixture.pasteDone(root);
      const marks = [...root.querySelectorAll('.chat-input-mirror .chat-mention')];
      return {text:input.value, caret:input.selectionStart, files:fixture.filesFor(root), paths:marks.map(mark => mark.title)};
    })()`);
    assert.equal(result.text, '@image.png @image (2).png testo');
    assert.equal(result.caret, result.text.length);
    assert.deepEqual(result.files, ['image.png', 'image (2).png']);
    assert.equal(new Set(result.paths).size, 2);
  });

  await test('plain text and nonimage files preserve native insertion, selection replacement and undo',async()=>{
    const result=await page(`(async()=>{const root=await fixture.open('paste-text'),input=fixture.inputFor(root,'Prima vecchia dopo');input.setSelectionRange(6,13);const before=fixture.storeInputs.length,plain=fixture.paste(input,{files:[],text:'nuova'});await fixture.settle();const text=input.value;document.execCommand('undo');const undone=input.value;input.setSelectionRange(input.value.length,input.value.length);const nonimage=fixture.paste(input,{files:[new File(['Documento'],'Note.txt',{type:'text/plain'})],text:' testo semplice',html:'<b>testo semplice</b>'});await fixture.settle();return{plain,text,undone,nonimage,final:input.value,stores:fixture.storeInputs.length-before,files:fixture.filesFor(root)}})()`);
    assert.equal(result.plain,false);assert.equal(result.text,'Prima nuova dopo');assert.equal(result.undone,'Prima vecchia dopo');assert.equal(result.nonimage,false);assert.equal(result.final,'Prima vecchia dopo testo semplice');assert.equal(result.stores,0);assert.deepEqual(result.files,[]);
  });
  await test('files copied in Finder are attached at their original path, never stored as a copy',async()=>{
    const result=await page(`(async()=>{const root=await fixture.open('paste-finder'),input=fixture.inputFor(root,'Allegati dal Finder');const before=fixture.storeInputs.length;
      const original=YAAM.droppedChatFilePath;YAAM.droppedChatFilePath=file=>({'Finder.png':'/Users/test/Desktop/Finder.png','Nota.txt':'/Users/test/Documents/Nota.txt'})[file.name]||'';
      try{const prevented=fixture.paste(input,{files:[fixture.image('Finder.png'),new File(['Nota'],'Nota.txt',{type:'text/plain'})],text:'Finder.png'});
        await fixture.until(()=>fixture.filesFor(root).length===2);
        const paths=[...fixture.field(root,'chat-attachments').querySelectorAll('.chat-chip')].map(chip=>chip.title||chip.querySelector('[title]')?.title||'');
        return{prevented,files:fixture.filesFor(root),stores:fixture.storeInputs.length-before,text:input.value,paths};}
      finally{YAAM.droppedChatFilePath=original;}})()`);
    assert.equal(result.prevented,true);assert.deepEqual(result.files,['Finder.png','Nota.txt']);assert.equal(result.stores,0);assert.equal(result.text,'Allegati dal Finder @Finder.png ');
  });
  await test('multiple images and the FileList fallback insert their tags in clipboard order',async()=>{
    const result=await page(`(async()=>{const root=await fixture.open('paste-multiple'),input=fixture.inputFor(root,'Tre immagini');fixture.paste(input,{files:[fixture.image('Prima.png'),fixture.image('Seconda.png')]});await fixture.until(()=>fixture.filesFor(root).length===2&&!root.querySelector('.chat-paste-pending'));fixture.paste(input,{files:[fixture.image('Terza.png')],filesOnly:true});await fixture.until(()=>fixture.filesFor(root).length===3&&!root.querySelector('.chat-paste-pending'));return{files:fixture.filesFor(root),text:input.value,calls:fixture.data.calls.length}})()`);
    assert.deepEqual(result.files,['Prima.png','Seconda.png','Terza.png']);assert.equal(result.text,'Tre immagini @Prima.png @Seconda.png @Terza.png ');assert.equal(result.calls,0);
  });
  await test('failed image storage shows a separate error box and retains the draft',async()=>{
    const result=await page(`(async()=>{const root=await fixture.open('paste-failure'),input=fixture.inputFor(root,'Bozza dopo errore');fixture.storeFailure=true;fixture.paste(input);await fixture.until(()=>root.querySelector('.chat-error')&&!root.querySelector('.chat-paste-pending'));fixture.storeFailure=false;const error=root.querySelector('.chat-error');return{text:input.value,files:fixture.filesFor(root),error:error.textContent,inside:Boolean(error.closest('.chat-bubble')),sendDisabled:fixture.field(root,'chat-send').disabled,calls:fixture.data.calls.length}})()`);
    assert.equal(result.text,'Bozza dopo errore');assert.deepEqual(result.files,[]);assert.ok(result.error.includes('Offline image storage failed.'));assert.equal(result.inside,false);assert.equal(result.sendDisabled,false);assert.equal(result.calls,0);
  });
  await test('a partially failed paste inserts only stored images at the original selection', async () => {
    const result = await page(`(async () => {
      const root = YAAMChat.active().root, input = fixture.inputFor(root, 'Vedi qui.');
      input.setSelectionRange(5, 8);
      fixture.paste(input, {files:[
        fixture.image('Prima.png'), new File([], 'Vuota.png', {type:'image/png'}), fixture.image('Ultima.png'),
      ]});
      await fixture.pasteDone(root);
      return {text:input.value, files:fixture.filesFor(root)};
    })()`);
    assert.deepEqual(result, {text:'Vedi @Prima.png @Ultima.png.', files:['Prima.png', 'Ultima.png']});
  });
  await test('Stop stays usable while an image is being stored and no prompt is enqueued or sent automatically',async()=>{
    const result=await page(`(async()=>{const root=await fixture.open('paste-stop');fixture.inputFor(root,'Richiesta attiva');await fixture.until(()=>!fixture.field(root,'chat-send').disabled);const index=fixture.data.calls.length;fixture.field(root,'chat-send').click();await fixture.until(()=>fixture.data.calls.length===index+1);const input=fixture.inputFor(root,'Prossima richiesta');fixture.holdStore=true;fixture.paste(input);await fixture.until(()=>fixture.storePending.length===1);const during={stop:fixture.field(root,'chat-send').classList.contains('is-stop'),stopDisabled:fixture.field(root,'chat-send').disabled,enqueueDisabled:fixture.field(root,'chat-enqueue').disabled};input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));fixture.field(root,'chat-enqueue').click();fixture.field(root,'chat-send').click();await fixture.until(()=>!YAAMChat.active().isRunning);fixture.storePending.shift().resolve();fixture.holdStore=false;await fixture.pasteDone(root);return{during,calls:fixture.data.calls.length-index,aborted:fixture.data.aborts.includes(fixture.data.calls[index].requestId),queued:fixture.queued(),text:input.value}})()`);
    assert.deepEqual(result.during,{stop:true,stopDisabled:false,enqueueDisabled:true});assert.equal(result.calls,1);assert.equal(result.aborted,true);assert.deepEqual(result.queued,[]);assert.equal(result.text,'Prossima richiesta @Delfino incollato.png ');
  });
  await test('image-only prompts can queue, persist and send path references with no inline image bytes',async()=>{
    const result=await page(`(async()=>{const root=await fixture.open('paste-queue');fixture.inputFor(root,'Prima richiesta');await fixture.until(()=>!fixture.field(root,'chat-send').disabled);const index=fixture.data.calls.length;fixture.field(root,'chat-send').click();await fixture.until(()=>fixture.data.calls.length===index+1);const input=fixture.inputFor(root,'');fixture.paste(input,{files:[fixture.image('Solo immagine.png')]});await fixture.pasteDone(root);input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await fixture.until(()=>fixture.queued().length===1);await YAAMChat.active().flushPendingState({waitForTurn:false});const queued=fixture.queued(),storedQueue=JSON.parse(JSON.stringify(fixture.data.chats['paste-queue'].composerState.queue.pending));fixture.finish(index,'Prima conclusa');await fixture.until(()=>fixture.data.calls.length===index+2);const request=fixture.data.calls[index+1];fixture.finish(index+1,'Immagine ricevuta');await fixture.until(()=>!YAAMChat.active().isRunning);await YAAMChat.active().flushPendingState({waitForTurn:false});const saved=JSON.parse(JSON.stringify(fixture.data.chats['paste-queue']));await fixture.open('paste-text');await fixture.open('paste-queue');await fixture.until(()=>YAAMChat.active().root.querySelector('.chat-bubble-user .markdown-artifact-preview img')?.naturalWidth>0);return{queued,storedQueue,request,saved,thumbnail:YAAMChat.active().root.querySelectorAll('.chat-bubble-user .markdown-artifact-preview img').length}})()`);
    assert.ok(result.queued[0].includes('Solo immagine.png'));assert.equal(result.storedQueue.length,1);assert.equal(result.storedQueue[0].text,'@Solo immagine.png');assert.equal(result.storedQueue[0].attachments[0].name,'Solo immagine.png');assert.equal(result.thumbnail,1);assert.equal(result.saved.messages.filter(message=>message.role==='user').at(-1).content,'@Solo immagine.png');const sent=JSON.parse(result.request.prompt.split('Current user message (JSON):')[1]);assert.equal(sent.content,'`'+result.storedQueue[0].attachments[0].path+'`');for(const value of [result.storedQueue,result.request,result.saved])assert.doesNotMatch(JSON.stringify(value),/data:image|"bytes"/);
  });
  await test('a paste completed after its source pane is parked belongs only to that conversation',async()=>{
    const result=await page(`(async()=>{const a=await fixture.open('paste-a'),b=await fixture.split('paste-b',a),inputA=fixture.inputFor(a,'Bozza A'),inputB=fixture.inputFor(b,'Bozza B');fixture.holdStore=true;fixture.paste(inputA,{files:[fixture.image('Immagine A.png')]});await fixture.until(()=>fixture.storePending.length===1);inputB.focus();fixture.inputFor(b,'Bozza B modificata durante caricamento');a.querySelector('.chat-pane-close').click();await fixture.settle();const parked=!a.isConnected;fixture.storePending.shift().resolve();fixture.holdStore=false;await fixture.until(()=>fixture.filesFor(a).length===1);const isolated={a:fixture.filesFor(a),b:fixture.filesFor(b),draftB:inputB.value};await fixture.open('paste-a');await fixture.pasteDone(a);return{parked,isolated,reopened:fixture.filesFor(a),draftA:fixture.field(a,'chat-input').value}})()`);
    assert.equal(result.parked,true);assert.deepEqual(result.isolated,{a:['Immagine A.png'],b:[],draftB:'Bozza B modificata durante caricamento'});assert.deepEqual(result.reopened,['Immagine A.png']);assert.equal(result.draftA,'Bozza A @Immagine A.png ');
  });
  await test('failed chat deletion waits for pending image storage and retains the saved attachment with usable controls',async()=>{
    const result=await page(`(async()=>{const root=await fixture.open('paste-delete'),api=YAAMChat.active(),input=fixture.inputFor(root,'Bozza da conservare dopo eliminazione fallita');fixture.holdStore=true;fixture.paste(input,{files:[fixture.image('Immagine da preservare.png')]});await fixture.until(()=>fixture.storePending.length===1);const originalDelete=YAAM.deleteChat;let nativeDeletes=0;YAAM.deleteChat=async()=>{nativeDeletes++;return{ok:false,errorKey:'Could not delete the chat.',detail:'Deletion fixture rejected the request.'};};try{const deleting=api.deleteConversation();await fixture.settle();const pending={nativeDeletes,disabled:fixture.field(root,'chat-send').disabled,loading:Boolean(root.querySelector('.chat-paste-pending'))};fixture.storePending.shift().resolve();fixture.holdStore=false;const deletion=await deleting;await fixture.settle();return{pending,deletion,nativeDeletes,files:fixture.filesFor(root),text:input.value,loading:Boolean(root.querySelector('.chat-paste-pending')),sendDisabled:fixture.field(root,'chat-send').disabled,inputDisabled:input.disabled,saved:fixture.data.chats['paste-delete'].composerState.draft,errorOutside:[...root.querySelectorAll('.chat-error')].every(error=>!error.closest('.chat-bubble'))};}finally{YAAM.deleteChat=originalDelete;}})()`);
    assert.deepEqual(result.pending,{nativeDeletes:0,disabled:true,loading:true});assert.equal(result.deletion.ok,false);assert.equal(result.nativeDeletes,1);assert.deepEqual(result.files,['Immagine da preservare.png']);assert.equal(result.text,'Bozza da conservare dopo eliminazione fallita @Immagine da preservare.png ');assert.equal(result.loading,false);assert.equal(result.sendDisabled,false);assert.equal(result.inputDisabled,false);assert.equal(result.saved.attachments[0].name,'Immagine da preservare.png');assert.equal(result.errorOutside,true);assert.doesNotMatch(JSON.stringify(result.saved),/data:image|"bytes"/);
  });
  await test('closing-state flush waits for pending storage and persists the resulting draft attachment',async()=>{
    const result=await page(`(async()=>{const root=await fixture.open('paste-flush'),input=fixture.inputFor(root,'Ultima bozza');fixture.holdStore=true;fixture.paste(input,{files:[fixture.image('Immagine da salvare.png')]});await fixture.until(()=>fixture.storePending.length===1);fixture.flushDone=false;const flushing=YAAMChat.flushPendingState({closing:true}).then(()=>{fixture.flushDone=true;});await fixture.settle();const waited=!fixture.flushDone;fixture.storePending.shift().resolve();fixture.holdStore=false;await flushing;return{waited,done:fixture.flushDone,saved:fixture.data.chats['paste-flush'].composerState.draft}})()`);
    assert.equal(result.waited,true);assert.equal(result.done,true);assert.equal(result.saved.text,'Ultima bozza @Immagine da salvare.png ');assert.equal(result.saved.attachments[0].name,'Immagine da salvare.png');assert.doesNotMatch(JSON.stringify(result.saved),/data:image|"bytes"/);
  });
  await test('paste handling leaves no unhandled renderer errors',async()=>assert.deepEqual(await page('fixture.data.errors'),[]));
  process.stdout.write(`RESULT ${total-failures.length}/${total} tests passed\n`);win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');if(win&&!win.isDestroyed())win.destroy();stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1)});
