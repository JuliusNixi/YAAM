/* Real composer and workspace with offline hint transport, in a separate process. */
const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {pathToFileURL}=require('node:url');
const {renderContent,stopContentRenderer}=require('../src/main/content-renderer');
const root=process.env.YAAM_CHAT_UI_TMPDIR||os.tmpdir();
fs.mkdirSync(root,{recursive:true});
const scratch=fs.mkdtempSync(path.join(root,'YAAM-typing-ui-'));
app.setPath('userData',path.join(scratch,'profile'));
app.setPath('sessionData',path.join(scratch,'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
const rendererRoot=path.resolve(__dirname,'../src/renderer');
const base=fs.readFileSync(path.join(__dirname,'chat-ui.electron.cjs'),'utf8');
const mocks=base.slice(base.indexOf('function mocks() {'),base.indexOf('\nfunction page(script)'));
const failures=[];
const testFilter=process.env.YAAM_TYPING_TEST_FILTER?new RegExp(process.env.YAAM_TYPING_TEST_FILTER):null;
let win;
const page=script=>win.webContents.executeJavaScript(script,true);
async function test(name,run){if(testFilter&&!testFilter.test(name))return;try{await run();process.stdout.write(`PASS ${name}\n`);}catch(error){failures.push(name);process.stdout.write(`FAIL ${name}: ${error.stack}\n`);}}
function hintMocks(){
  const d=fixture.data;
  Object.assign(d,{hintStarts:[],hintRequests:[],hintStops:[],hintPending:[],hintSetupPending:[],
    settings:{theme:'light',connectors:{openai:'connected',claude:'connected',grok:'connected',qwen:'connected',antigravity:'connected'},typingHints:{enabled:false,provider:'claude',model:'hint-small',effort:'low'}}});
  YAAM.getSettingsSync=()=>d.settings;
  YAAM.onTypingHintsSettingsChanged=callback=>{fixture.hintSettingsChanged=callback;};
  YAAM.renderContent=payload=>window.YAAMRenderingFixture.renderContent(payload);
  YAAM.startTypingHints=async payload=>{d.hintStarts.push(structuredClone(payload));if(d.holdSetup)await new Promise(resolve=>d.hintSetupPending.push(resolve));return {ok:true,sessionId:payload.sessionId};};
  YAAM.requestTypingHint=payload=>{d.hintRequests.push(structuredClone(payload));return new Promise(resolve=>d.hintPending.push(resolve));};
  YAAM.stopTypingHints=async payload=>{d.hintStops.push(payload);return {ok:true};};
  const hintListeners=new Set();
  YAAM.onTypingHint=callback=>{hintListeners.add(callback);return()=>hintListeners.delete(callback);};
  fixture.hintUpdate=(request,text)=>{for(const callback of hintListeners)callback({sessionId:request.sessionId,predictionId:request.predictionId,draft:request.draft,text});};
  fixture.until=async(predicate,timeout=12000)=>{const deadline=performance.now()+timeout;while(!predicate()){if(performance.now()>deadline)throw new Error('Typing fixture timeout waiting for '+predicate);await new Promise(r=>setTimeout(r,10));}await fixture.settle();};
  fixture.wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  fixture.type=text=>{const i=document.getElementById('chat-input');i.focus();fixture.input(text);i.setSelectionRange(text.length,text.length);};
  fixture.hint=async text=>{d.hintPending.shift()({ok:true,text});await fixture.settle();};
  fixture.tab=(extra={})=>{const e=new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true,...extra});document.getElementById('chat-input').dispatchEvent(e);return e.defaultPrevented;};
  fixture.openHints=async(id,provider='openai')=>{
    d.chats[id]={id,title:id,provider,model:'gpt-5.4',effort:'medium',kb:[{name:'selected',path:'selected.txt'}],messages:[
      {role:'user',content:'Earlier user context',attachments:[{name:'report.txt',path:'/external/report.txt'}]},
      {role:'assistant',content:'Earlier final answer',answerText:'Earlier final answer',status:'complete',subagents:[
        {id:'child-fixture',title:'Inspect the report',status:'completed',taskSummary:'Check the report',resultSummary:'Found three sections'}]},
    ]};
    YAAMChat.show();await fixture.until(()=>document.querySelector(`[data-chat-id="${id}"] .chat-history-open`));
    fixture.click(`[data-chat-id="${id}"] .chat-history-open`);await fixture.until(()=>YAAMChat.active().chat.id===id&&!document.getElementById('chat-model').disabled);
    document.getElementById('chat-input').focus();
  };
}
async function main(){
  await app.whenReady();
  const preload=path.join(scratch,'rendering.cjs');
  fs.writeFileSync(preload,"const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('typing:render',payload),renderContent:payload=>ipcRenderer.invoke('typing:render-async',payload)});");
  ipcMain.on('typing:render',async(event,payload)=>{event.returnValue=await renderContent(payload);});
  ipcMain.handle('typing:render-async',(_event,payload)=>renderContent(payload));
  win=new BrowserWindow({show:false,width:1120,height:780,webPreferences:{preload,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_detail,callback)=>callback({cancel:true}));
  let html=fs.readFileSync(path.join(rendererRoot,'project.html'),'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g,'');
  if(process.env.YAAM_TYPING_BASELINE_DIR)for(const name of ['chat.js','chat-typing-hints.js'])
    html=html.replace(`src="js/${name}"`,`src="${pathToFileURL(path.join(process.env.YAAM_TYPING_BASELINE_DIR,name)).href}"`);
  html=html.replace('<head>',`<head><base href="${pathToFileURL(rendererRoot+path.sep).href}"><script>${mocks};mocks();(${hintMocks.toString()})();</script>`);
  const fixturePath=path.join(scratch,'fixture.html');fs.writeFileSync(fixturePath,html);await win.loadFile(fixturePath);
  await page(`(()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');})()`);
  await test('disabled by default: typing opens no process or requests',async()=>{
    const r=await page(`(async()=>{await fixture.openHints('hints-disabled');fixture.type('A normal draft');await fixture.wait(1150);return [fixture.data.hintStarts.length,fixture.data.hintRequests.length,fixture.data.calls.length];})()`);
    assert.deepEqual(r,[0,0,0]);
  });
  for(const provider of ['openai','claude','grok','qwen','antigravity'])for(const theme of ['light','dark']){
    await test(`${provider} ${theme}: single setup, idle followups, ghost and Tab without sending`,async()=>{
      const r=await page(`(async()=>{
        const d=fixture.data;d.settings.typingHints.enabled=false;fixture.hintSettingsChanged();await fixture.openHints(${JSON.stringify('hint-'+provider+'-'+theme)},${JSON.stringify(provider)});
        document.documentElement.setAttribute('data-theme',${JSON.stringify(theme)});fixture.type('Draft seed');
        const before=d.hintStarts.length,requests=d.hintRequests.length,calls=d.calls.length,messages=YAAMChat.active().chat.messages.length;
        d.settings.typingHints={enabled:true,provider:${JSON.stringify(provider==='claude'?'grok':'claude')},model:'hint-small',effort:'low'};fixture.hintSettingsChanged();await fixture.until(()=>d.hintStarts.length===before+1);
        const setup=d.hintStarts.at(-1);fixture.type('Ciao');await fixture.wait(150);const early=d.hintRequests.length-requests;
        fixture.type('Ciao come');await fixture.wait(150);const reset=d.hintRequests.length-requests;
        await fixture.until(()=>d.hintRequests.length===requests+1);await fixture.hint(' stai?');
        const input=document.getElementById('chat-input'),layer=document.getElementById('chat-typing-hints'),ghost={shown:!layer.hidden,text:layer.querySelector('.chat-typing-hint-text').textContent,value:input.value,color:getComputedStyle(layer.querySelector('.chat-typing-hint-text')).color};
        const accepted=fixture.tab();const value=input.value;document.execCommand('undo');const undoValue=input.value;document.execCommand('redo');input.setSelectionRange(input.value.length,input.value.length);input.dispatchEvent(new Event('input',{bubbles:true}));
        await fixture.until(()=>d.hintRequests.length===requests+2);await fixture.hint(' Oggi');
        const followups=d.hintRequests.slice(requests),starts=d.hintStarts.length-before;
        input.blur();return {setup,early,reset,ghost,accepted,value,undoValue,followups,starts,calls:d.calls.length-calls,messages:YAAMChat.active().chat.messages.length-messages};
      })()`);
      assert.equal(r.early,0);assert.equal(r.reset,0);assert.equal(r.starts,1);assert.equal(r.calls,0);assert.equal(r.messages,0);
      assert.match(r.setup.prompt,/Conversation history \(JSON\)/);assert.match(r.setup.prompt,/Earlier user context/);assert.match(r.setup.prompt,/Earlier final answer/);
      assert.match(r.setup.prompt,/Draft seed/);assert.doesNotMatch(r.setup.typingContextPrompt,/Draft seed/);
      assert.equal(r.setup.draft,'Draft seed');assert.equal(r.setup.input,'Draft seed');assert.equal(r.setup.subagentSummaries[0].result,'Found three sections');
      assert.deepEqual(r.followups.map(item=>item.draft),['Ciao come','Ciao come stai?']);
      assert.ok(r.followups.every(item=>item.sessionId===r.setup.sessionId&&item.prompt.includes('Earlier final answer')&&item.prompt.includes(item.draft)));
      assert.equal(r.ghost.shown,true);assert.equal(r.ghost.text,' stai?');assert.equal(r.ghost.value,'Ciao come');assert.equal(r.accepted,true);assert.equal(r.value,'Ciao come stai?');
      assert.equal(r.undoValue,'Ciao come');
    });
  }
  for (const theme of ['light','dark']) for (const [before,after,inserted,removed] of [
    ['parucchiere','parrucchiere','r',''],['ciaoù','ciao','','ù'],['becuse','because','a',''],
  ]) await test(`${theme}: ${before} correction is grey, Tab applies and Undo/Redo preserve the draft`,async()=>{
    const r=await page(`(async()=>{
      await fixture.openHints(${JSON.stringify('correction-'+theme+'-'+before.normalize('NFD').replace(/[^a-z]/g,''))});document.documentElement.setAttribute('data-theme',${JSON.stringify(theme)});
      const d=fixture.data,n=d.hintRequests.length;fixture.type(${JSON.stringify(before)});
      await fixture.until(()=>d.hintRequests.length===n+1);await fixture.hint(${JSON.stringify(JSON.stringify({continuation:'',corrections:[{old:before,new:after}]}))});
      const i=document.getElementById('chat-input'),layer=document.getElementById('chat-typing-hints');
      const shown=!layer.hidden,masked=getComputedStyle(i).webkitTextFillColor,edits=[...layer.querySelectorAll('.chat-typing-hint-insert,.chat-typing-hint-remove')].map(el=>({kind:el.className,text:el.textContent,color:getComputedStyle(el).color,decoration:getComputedStyle(el).textDecorationLine}));
      const source=i.value,accepted=fixture.tab(),value=i.value;document.execCommand('undo');const undone=i.value;document.execCommand('redo');const redone=i.value;i.blur();return {shown,masked,edits,source,accepted,value,undone,redone};
    })()`);
    assert.equal(r.shown,true);assert.match(r.masked,/rgba\(0, 0, 0, 0\)|transparent/);
    assert.equal(r.edits.filter(e=>e.kind.endsWith('insert')).map(e=>e.text).join(''),inserted);
    assert.equal(r.edits.filter(e=>e.kind.endsWith('remove')).map(e=>e.text).join(''),removed);
    for(const edit of r.edits){assert.match(edit.color,/0\.42|42%/);if(edit.kind.endsWith('remove'))assert.equal(edit.decoration,'line-through');}
    assert.equal(r.source,before);assert.equal(r.accepted,true);assert.equal(r.value,after);assert.equal(r.undone,before);assert.equal(r.redone,after);
  });
  await test('Tab applies one suggestion at a time in order and keeps the caret anchored',async()=>{
    const r=await page(`(async()=>{
      fixture.data.settings.typingHints.enabled=true;fixture.hintSettingsChanged();
      await fixture.openHints('hint-sequential');const d=fixture.data,n=d.hintRequests.length;
      const original='Quasto documentoo parla del romanticis';fixture.type(original);
      await fixture.until(()=>d.hintRequests.length===n+1);await fixture.hint(JSON.stringify({continuation:'mo',corrections:[{old:'documentoo',new:'documento'},{old:'Quasto',new:'Questo'}]}));
      const input=document.getElementById('chat-input'),layer=document.getElementById('chat-typing-hints'),states=[];
      for(let k=0;k<3;k++){const accepted=fixture.tab();states.push({accepted,value:input.value,caret:input.selectionStart,shown:!layer.hidden});}
      const noFourth=fixture.tab();document.execCommand('undo');const undo=input.value;input.blur();return {states,noFourth,undo};
    })()`);
    assert.deepEqual(r.states.map(s=>s.value),['Questo documentoo parla del romanticis','Questo documento parla del romanticis','Questo documento parla del romanticismo']);
    assert.deepEqual(r.states.map(s=>s.shown),[true,true,false]);
    assert.ok(r.states.every(s=>s.accepted));assert.equal(r.noFourth,false);
    assert.equal(r.states[0].caret,r.states[0].value.length);
    assert.equal(r.states[1].caret,r.states[1].value.length);
    assert.equal(r.states[2].caret,r.states[2].value.length-2);
    assert.equal(r.undo,'Questo documento parla del romanticis');
  });
  await test('idle termination stays dormant until typing and then starts a fresh session',async()=>{
    const r=await page(`(async()=>{
      const wrap=document.createElement('div'),input=document.createElement('textarea'),layer=document.createElement('div');wrap.append(input,layer);document.body.append(wrap);
      let callback;const starts=[],touches=[];const settings={typingHints:{enabled:true,provider:'qwen',model:'small',effort:'max',timeoutMinutes:0.25},connectors:{qwen:'connected'}};
      const controller=YAAMChatTypingHints.create({input,layer,delay:10,setup:()=>({prompt:'context'}),start:async p=>{starts.push(p);return {ok:true};},
        request:async()=>({ok:true,text:''}),stop:async()=>({ok:true}),activity:async p=>touches.push(p),subscribe:fn=>{callback=fn;}});
      input.focus();controller.update(true,settings);await fixture.until(()=>starts.length===1);
      callback({sessionId:starts[0].sessionId,sessionEnded:true});controller.update(true,settings);input.blur();input.focus();await fixture.wait(30);const dormant=starts.length;
      input.value='Nuova bozza';input.setSelectionRange(input.value.length,input.value.length);input.dispatchEvent(new Event('input',{bubbles:true}));await fixture.until(()=>starts.length===2);
      input.value+='!';input.dispatchEvent(new Event('input',{bubbles:true}));
      callback({sessionId:starts[1].sessionId,sessionEnded:true});controller.hide();controller.update(true,settings);await fixture.until(()=>starts.length===3);
      const result={dormant,starts:starts.length,different:starts[0].sessionId!==starts[1].sessionId,touches:touches.length};controller.destroy();wrap.remove();return result;
    })()`);
    assert.deepEqual(r,{dormant:1,starts:3,different:true,touches:1});
  });
  await test('partial word hints arrive after 4 seconds and compatible typing needs no extra CLI turn',async()=>{
    const r=await page(`(async()=>{
      await fixture.openHints('hint-partial-speed');const d=fixture.data,n=d.hintRequests.length,begin=performance.now();fixture.type('romantic');
      await fixture.until(()=>d.hintRequests.length===n+1);const elapsed=performance.now()-begin;
      fixture.type('romanticis');await fixture.hint('romanticismo');await fixture.wait(500);
      const layer=document.getElementById('chat-typing-hints'),ghost=layer.querySelector('.chat-typing-hint-text').textContent;
      const extra=d.hintRequests.length-n,accepted=fixture.tab(),value=document.getElementById('chat-input').value;document.getElementById('chat-input').blur();return {elapsed,extra,ghost,accepted,value};
    })()`);
    assert.ok(r.elapsed>=3900&&r.elapsed<5500,JSON.stringify(r));assert.equal(r.extra,1);assert.equal(r.ghost,'mo');assert.equal(r.accepted,true);assert.equal(r.value,'romanticismo');
  });
  await test('cached hints reappear immediately after undo without another request',async()=>{
    const r=await page(`(async()=>{
      await fixture.openHints('hint-cache');const d=fixture.data,n=d.hintRequests.length;fixture.type('Ciao');await fixture.until(()=>d.hintRequests.length===n+1);await fixture.hint(' mondo');fixture.tab();document.execCommand('undo');
      const shown=!document.getElementById('chat-typing-hints').hidden;await fixture.wait(500);document.getElementById('chat-input').blur();return {shown,requests:d.hintRequests.length-n};
    })()`);
    assert.equal(r.shown,true);assert.equal(r.requests,1);
  });
  await test('streamed structured answer renders before completion and rejects foreign or obsolete drafts',async()=>{
    const r=await page(`(async()=>{
      await fixture.openHints('hint-stream');const d=fixture.data,n=d.hintRequests.length;fixture.type('romanticis');await fixture.until(()=>d.hintRequests.length===n+1);
      const req=d.hintRequests.at(-1),text=JSON.stringify({continuation:'mo',corrections:[]});
      fixture.hintUpdate({...req,sessionId:'foreign'},text);const foreignHidden=document.getElementById('chat-typing-hints').hidden;
      fixture.hintUpdate(req,'{"continuation":');const invalidHidden=document.getElementById('chat-typing-hints').hidden;
      fixture.hintUpdate(req,text);const beforeFinal=!document.getElementById('chat-typing-hints').hidden,accepted=fixture.tab(),value=document.getElementById('chat-input').value;
      await fixture.hint(text);const noRepeat=document.getElementById('chat-typing-hints').hidden;document.getElementById('chat-input').blur();return {foreignHidden,invalidHidden,beforeFinal,accepted,value,noRepeat};
    })()`);
    assert.deepEqual(r,{foreignHidden:true,invalidHidden:true,beforeFinal:true,accepted:true,value:'romanticismo',noRepeat:true});
  });
  await test('a rejected final response retracts its earlier streamed prediction',async()=>{
    const r=await page(`(async()=>{
      const d=fixture.data;d.settings.typingHints.enabled=true;fixture.hintSettingsChanged();
      await fixture.openHints('hint-retracted-stream');const n=d.hintRequests.length;
      fixture.type('Controlla il');await fixture.until(()=>d.hintRequests.length===n+1);
      const req=d.hintRequests.at(-1);fixture.hintUpdate(req,JSON.stringify({continuation:' documento',corrections:[]}));
      const streamed=!document.getElementById('chat-typing-hints').hidden;await fixture.hint('');
      const hidden=document.getElementById('chat-typing-hints').hidden,accepted=fixture.tab();
      const value=document.getElementById('chat-input').value;document.getElementById('chat-input').blur();return {streamed,hidden,accepted,value};
    })()`);
    assert.deepEqual(r,{streamed:true,hidden:true,accepted:false,value:'Controlla il'});
  });
  await test('new chat context invalidates cached and in-flight hints without recreating the CLI',async()=>{
    const r=await page(`(async()=>{
      const wrap=document.createElement('div'),input=document.createElement('textarea'),layer=document.createElement('div');wrap.append(input,layer);document.body.append(wrap);
      const pending=[],requests=[];let starts=0;const untilCount=async count=>{for(let i=0;i<100&&requests.length!==count;i++)await fixture.wait(20);if(requests.length!==count)throw new Error(JSON.stringify({expected:count,requests:requests.length,starts,focused:document.activeElement===input,value:input.value,selection:[input.selectionStart,input.selectionEnd]}));};const controller=YAAMChatTypingHints.create({input,layer,delay:10,
        setup:()=>({prompt:'synthetic context'}),start:async p=>{starts++;return {ok:true,sessionId:p.sessionId};},
        request:p=>{requests.push(p);return new Promise(resolve=>pending.push(resolve));},stop:async()=>({ok:true})});
      input.value='Ciao';input.focus();input.setSelectionRange(4,4);controller.update(true,{typingHints:{enabled:true,provider:'claude',model:'small',effort:'low'},connectors:{claude:'connected'}});
      await untilCount(1);pending.shift()({ok:true,text:' mondo'});await fixture.settle();const initial=!layer.hidden;
      controller.contextChanged();const cacheHidden=layer.hidden;await untilCount(2);
      controller.contextChanged();await fixture.wait(30);pending.shift()({ok:true,text:' obsoleto'});await untilCount(3);const staleHidden=layer.hidden;
      pending.shift()({ok:true,text:' aggiornato'});await fixture.settle();const hint=layer.querySelector('.chat-typing-hint-text').textContent;
      controller.destroy();wrap.remove();return {initial,cacheHidden,staleHidden,hint,starts,requests:requests.length};
    })()`);
    assert.deepEqual(r,{initial:true,cacheHidden:true,staleHidden:true,hint:' aggiornato',starts:1,requests:3});
  });
  await test('context snapshots reject old same-draft streams and Tab even without a lifecycle notification',async()=>{
    const r=await page(`(async()=>{
      const wrap=document.createElement('div'),input=document.createElement('textarea'),layer=document.createElement('div');wrap.append(input,layer);document.body.append(wrap);
      const pending=[],requests=[];let context='first',listener;const controller=YAAMChatTypingHints.create({input,layer,delay:10,
        setup:()=>({prompt:'context'}),contextKey:()=>context,subscribe:fn=>{listener=fn;return()=>{};},
        start:async p=>({ok:true,sessionId:p.sessionId}),request:p=>{requests.push(p);return new Promise(resolve=>pending.push(resolve));},stop:async()=>({ok:true})});
      input.value='Stessa bozza';input.focus();input.setSelectionRange(input.value.length,input.value.length);
      controller.update(true,{typingHints:{enabled:true,provider:'claude',model:'small',effort:'low'},connectors:{claude:'connected'}});
      await fixture.until(()=>requests.length===1);const first=requests[0];
      listener({...first,text:' suggerita'});const initial=!layer.hidden;
      context='second';const tab=new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true});input.dispatchEvent(tab);
      const refused=!tab.defaultPrevented&&input.value==='Stessa bozza'&&layer.hidden;
      pending.shift()({ok:true,text:' obsoleta'});await fixture.until(()=>requests.length===2);
      listener({...first,text:' vecchio stream'});const staleHidden=layer.hidden;
      listener({...requests[1],predictionId:undefined,text:' senza id'});const unboundHidden=layer.hidden;
      listener({...requests[1],text:' aggiornata'});const hint=layer.querySelector('.chat-typing-hint-text').textContent;
      pending.shift()({ok:true,text:' aggiornata'});await fixture.settle();controller.destroy();wrap.remove();return {initial,refused,staleHidden,unboundHidden,hint};
    })()`);
    assert.deepEqual(r,{initial:true,refused:true,staleHidden:true,unboundHidden:true,hint:' aggiornata'});
  });
  await test('stale response discarded and only latest settled draft follows the inflight request',async()=>{
    const r=await page(`(async()=>{
      await fixture.openHints('hint-races');const d=fixture.data,n=d.hintRequests.length;fixture.type('Old request');await fixture.until(()=>d.hintRequests.length===n+1);
      fixture.type('Intermediate');await fixture.wait(1100);fixture.type('Newest request');await fixture.wait(1100);const concurrent=d.hintRequests.length-n;
      await fixture.hint(' obsolete');const staleHidden=document.getElementById('chat-typing-hints').hidden;await fixture.until(()=>d.hintRequests.length===n+2);
      await fixture.hint(' completion');return {concurrent,staleHidden,drafts:d.hintRequests.slice(n).map(item=>item.draft),value:document.getElementById('chat-input').value,ghost:document.querySelector('#chat-typing-hints .chat-typing-hint-text').textContent};
    })()`);
    assert.equal(r.concurrent,1);assert.equal(r.staleHidden,true);assert.deepEqual(r.drafts,['Old request','Newest request']);assert.equal(r.value,'Newest request');assert.equal(r.ghost,' completion');
  });
  await test('caret movement, selections, IME and menu completion do not accept ghost text',async()=>{
    const r=await page(`(async()=>{
      const d=fixture.data,i=document.getElementById('chat-input');i.setSelectionRange(2,2);i.dispatchEvent(new Event('click'));const caret=fixture.tab(),caretHidden=document.getElementById('chat-typing-hints').hidden;
      let n=d.hintRequests.length;fixture.type('Composing');i.dispatchEvent(new CompositionEvent('compositionstart'));await fixture.wait(1100);const duringIme=d.hintRequests.length-n;
      i.dispatchEvent(new CompositionEvent('compositionend'));await fixture.until(()=>d.hintRequests.length===n+1);await fixture.hint(' complete');const shiftTab=fixture.tab({shiftKey:true});
      const composeTab=fixture.tab({isComposing:true});i.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));const escape=document.getElementById('chat-typing-hints').hidden;
      n=d.hintRequests.length;fixture.type('/doc');await fixture.wait(1100);const slashRequests=d.hintRequests.length-n;const slashTab=fixture.tab();
      fixture.type('@rep');await fixture.wait(1100);const mentionRequests=d.hintRequests.length-n;const mentionTab=fixture.tab();
      const mentionValue=i.value;i.blur();return {caret,caretHidden,duringIme,shiftTab,composeTab,escape,slashRequests,slashTab,mentionRequests,mentionTab,mentionValue};
    })()`);
    assert.equal(r.caret,false);assert.equal(r.caretHidden,true);assert.equal(r.duringIme,0);assert.equal(r.shiftTab,false);assert.equal(r.composeTab,false);assert.equal(r.escape,true);
    assert.equal(r.slashRequests,0);assert.equal(r.slashTab,true);assert.equal(r.mentionRequests,0);assert.equal(r.mentionTab,true);assert.match(r.mentionValue,/@report.txt/);
  });
  await test('multiline ghost follows scroll and stays clipped to the textarea',async()=>{
    const r=await page(`(async()=>{
      const d=fixture.data,n=d.hintRequests.length;fixture.type(Array.from({length:16},(_,i)=>'Long line '+i+' words '.repeat(15)).join('\\n'));
      await fixture.until(()=>d.hintRequests.length===n+1);await fixture.hint(' continuation');const i=document.getElementById('chat-input'),layer=document.getElementById('chat-typing-hints');i.scrollTop=40;i.dispatchEvent(new Event('scroll'));
      const box=layer.getBoundingClientRect(),input=i.getBoundingClientRect(),style=getComputedStyle(layer);const result={shown:!layer.hidden,top:box.top-input.top,width:box.width,height:box.height,inputWidth:i.clientWidth,inputHeight:i.clientHeight,overflow:style.overflow,pointer:style.pointerEvents,transform:layer.firstChild.style.transform,scroll:i.scrollTop};i.blur();return result;
    })()`);
    assert.equal(r.shown,true);assert.ok(Math.abs(r.top)<1);assert.equal(r.width,r.inputWidth);assert.equal(r.height,r.inputHeight);assert.equal(r.overflow,'hidden');assert.equal(r.pointer,'none');assert.match(r.transform,new RegExp('-'+r.scroll+'px'));
  });
  await test('split pane focus keeps both setup sessions and closed pane alone is stopped',async()=>{
    const r=await page(`(async()=>{
      await fixture.openHints('hint-split-a');const d=fixture.data;
      d.chats['hint-split-b']={id:'hint-split-b',title:'hint-split-b',provider:'openai',model:'gpt-5.4',effort:'medium',messages:[]};YAAMChat.show();
      await fixture.until(()=>document.querySelector('[data-chat-id="hint-split-b"] .chat-history-open'));
      const a=YAAMChat.active().root,source=document.querySelector('[data-chat-id="hint-split-b"] .chat-history-open'),dataTransfer=new DataTransfer();
      const starts=d.hintStarts.length,stops=d.hintStops.length;source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer}));
      const box=a.getBoundingClientRect(),clientX=box.right-30,clientY=box.top+box.height/2;
      a.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer,clientX,clientY}));
      a.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer,clientX,clientY}));source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer}));
      await fixture.until(()=>YAAMChat.active().chat.id==='hint-split-b'&&d.hintStarts.length===starts+1);const b=YAAMChat.active().root;
      const bSession=d.hintStarts.at(-1).sessionId;
      for(let i=0;i<4;i++){a.querySelector('[data-chat-field="chat-input"]').focus();b.querySelector('[data-chat-field="chat-input"]').focus();}
      const afterFocus={starts:d.hintStarts.length-starts,stops:d.hintStops.length-stops};b.querySelector('.chat-pane-close').click();await fixture.settle();
      const closed=d.hintStops.slice(stops);return {afterFocus,closed,bSession};
    })()`);
    assert.deepEqual(r.afterFocus,{starts:1,stops:0});assert.equal(r.closed.length,1);assert.equal(r.closed[0].sessionId,r.bSession);
  });
  await test('hiding, changing global config, disconnecting and disabling release only hint sessions',async()=>{
    const r=await page(`(async()=>{
      const d=fixture.data,start=d.hintStarts.length,stops=d.hintStops.length;YAAMChat.hide();const first=d.hintStops.at(-1)?.sessionId;
      YAAMChat.show();await fixture.until(()=>d.hintStarts.length===start+1);const second=d.hintStarts.at(-1).sessionId;
      d.settings.typingHints.model='hint-other';fixture.hintSettingsChanged();await fixture.until(()=>d.hintStarts.length===start+2);
      d.settings.connectors[d.settings.typingHints.provider]='not connected';fixture.hintSettingsChanged();const afterDisconnect=d.hintStarts.length;
      fixture.type('Do not request');await fixture.wait(1100);const hidden=document.getElementById('chat-typing-hints').hidden;
      d.settings.connectors[d.settings.typingHints.provider]='connected';d.settings.typingHints.enabled=false;fixture.hintSettingsChanged();
      return {first,second,stops:d.hintStops.slice(stops),afterDisconnect,starts:d.hintStarts.length,calls:d.calls.length,hidden};
    })()`);
    assert.notEqual(r.first,r.second);assert.equal(r.stops.length,3);assert.equal(r.starts,r.afterDisconnect);assert.equal(r.hidden,true);assert.equal(r.calls,0);
  });
  await test('stop during setup uses preassigned session ID and late setup does not restart',async()=>{
    const r=await page(`(async()=>{
      const d=fixture.data;d.holdSetup=true;d.settings.typingHints.enabled=true;const n=d.hintStarts.length,requests=d.hintRequests.length;fixture.hintSettingsChanged();await fixture.until(()=>d.hintSetupPending.length===1);
      const id=d.hintStarts.at(-1).sessionId;YAAMChat.hide();const stopped=d.hintStops.at(-1).sessionId;d.hintSetupPending.shift()();await fixture.wait(1100);d.holdSetup=false;
      d.settings.typingHints.enabled=false;return {id,stopped,starts:d.hintStarts.length-n,requests:d.hintRequests.length-requests};
    })()`);
    assert.equal(r.id,r.stopped);assert.equal(r.starts,1);assert.equal(r.requests,0);
  });
  await test('each prediction matches Send context with compaction, quotes, selected scope and new child results',async()=>{
    const r=await page(`(async()=>{
      const d=fixture.data;d.settings.typingHints.enabled=false;fixture.hintSettingsChanged();
      d.chats['chat-hint-selected']={id:'chat-hint-selected',title:'Selected context',identifier:{custom:'cedar'},provider:'openai',messages:[]};
      d.chats['chat-hint-unselected']={id:'chat-hint-unselected',title:'Unselected context',identifier:{custom:'birch'},provider:'openai',messages:[]};
      await fixture.openHints('hint-complete-context');const pane=YAAMChat.active(),owner=pane.chat;
      owner.tasks=[{id:'task-context',text:'Verificare tutte le misurazioni.',done:false}];
      owner.compaction={through:1,summary:'The conversation concerns a polar research report.',sourcePath:'chats/hint-complete-context.json',references:{attachments:[{name:'report.txt',path:'/external/report.txt'}]}};
      owner.messages.push({role:'user',content:'Recent detail: use the spring observations.'});
      owner.correspondence=[{id:'old-mail',sourceId:'chat-hint-selected',targetId:owner.id,source:{id:'chat-hint-selected',identifierLabel:'cedar'},content:'Previously exchanged observation: sea ice.',status:'complete'}];
      fixture.click('#chat-attach');await fixture.settle();d.kb=[{name:'polar.md',path:'selected/polar.md',kind:'file'}];fixture.click('#chat-kb-add');
      pane.composeQuote('Compare the spring measurements.');fixture.type('Confronta @cedar i dati');document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      d.settings.typingHints.enabled=true;fixture.hintSettingsChanged();const n=d.hintRequests.length;
      await fixture.until(()=>d.hintRequests.length===n+1);const first=d.hintRequests.at(-1);await fixture.hint(' osservati');
      owner.messages[1].subagents[0].resultSummary='New child result: revised ice thickness.';
      pane.refreshBroadcast();const invalidated=document.getElementById('chat-typing-hints').hidden;
      await fixture.until(()=>d.hintRequests.length===n+2);const second=d.hintRequests.at(-1);await fixture.hint(' aggiornati');
      d.kb=[{name:'latest.md',path:'selected/latest.md',kind:'file'}];fixture.click('#chat-kb-add');document.getElementById('chat-input').blur();document.getElementById('chat-input').focus();
      await fixture.until(()=>d.hintRequests.length===n+3);const latest=d.hintRequests.at(-1);await fixture.hint(' recenti');
      const before=d.calls.length;fixture.click('#chat-send');await fixture.until(()=>d.calls.length===before+1);const sent=d.calls.at(-1);
      fixture.finish(d.requests.length-1);await fixture.settle();d.settings.typingHints.enabled=false;fixture.hintSettingsChanged();
      return {first,second,latest,sent,invalidated};
    })()`);
    assert.equal(r.invalidated,true);
    assert.equal(r.first.typingConversation[0].content,'Earlier user context');
    assert.deepEqual(r.first.tasks,[{id:'task-context',text:'Verificare tutte le misurazioni.',done:false}]);
    assert.equal(r.second.typingConversation[1].subagents[0].resultSummary,'New child result: revised ice thickness.');
    assert.match(r.first.prompt,/polar research report/);assert.match(r.first.prompt,/spring observations/);
    assert.match(r.first.prompt,/Previously exchanged observation: sea ice/);assert.match(r.first.prompt,/> Compare the spring measurements/);
    assert.match(r.first.prompt,/Confronta @cedar i dati/);assert.match(r.first.prompt,/\/external\/report.txt/);
    assert.match(r.first.typingContextPrompt,/> Compare the spring measurements/);assert.doesNotMatch(r.first.typingContextPrompt,/Confronta @cedar i dati/);
    assert.equal(r.second.subagentSummaries[0].result,'New child result: revised ice thickness.');
    assert.deepEqual(r.latest.kb,[{name:'latest.md',path:'selected/latest.md',kind:'file'}]);
    assert.deepEqual(r.latest.chatMentionTargets,['chat-hint-selected']);assert.deepEqual(r.latest.chatTargets.map(item=>item.id),['chat-hint-selected']);
    for(const key of ['prompt','subagentSummaries','attachments','kb','chatTargets','chatMentionTargets','input','sourceText'])
      assert.deepEqual(r.latest[key],r.sent[key],key);
  });
  await test('async context preparation cannot start after hiding or a configuration change',async()=>{
    const r=await page(`(async()=>{
      const wrap=document.createElement('div'),input=document.createElement('textarea'),layer=document.createElement('div');wrap.append(input,layer);document.body.append(wrap);
      const preparations=[],starts=[],stops=[],requests=[];let context=1;
      const controller=YAAMChatTypingHints.create({input,layer,delay:10,contextKey:()=>context,
        setup:()=>new Promise(resolve=>preparations.push(resolve)),followup:async()=>({}),
        start:async p=>{starts.push(p);return {ok:true,sessionId:p.sessionId};},
        request:async p=>{requests.push(p);return {ok:true,text:' next'};},stop:async p=>{stops.push(p);return {ok:true};}});
      const settings={typingHints:{enabled:true,provider:'antigravity',model:'gemini-3.8-flash-low',effort:'low'},connectors:{antigravity:'connected'}};
      input.value='Draft';input.focus();input.setSelectionRange(5,5);controller.update(true,settings);controller.hide();preparations.shift()({prompt:'hidden context'});await fixture.settle();const hiddenStarts=starts.length;
      controller.update(true,settings);controller.update(true,{...settings,typingHints:{...settings.typingHints,model:'changed-model'}});
      preparations.shift()({prompt:'old selection'});await fixture.settle();const oldStarts=starts.length;
      preparations.shift()({prompt:'new selection'});await fixture.until(()=>starts.length===1);const finalPrompt=starts[0].prompt;
      controller.destroy();wrap.remove();return {hiddenStarts,oldStarts,finalPrompt,starts:starts.length,stops:stops.length};
    })()`);
    assert.deepEqual(r,{hiddenStarts:0,oldStarts:0,finalPrompt:'new selection',starts:1,stops:3});
  });
  await test('failed background context retries on reactivation without an automatic restart loop',async()=>{
    const r=await page(`(async()=>{
      const d=fixture.data;d.settings.typingHints.enabled=false;fixture.hintSettingsChanged();await fixture.openHints('hint-context-retry');
      const original=YAAM.renderContent,starts=d.hintStarts.length;let calls=0;YAAM.renderContent=p=>{calls++;return calls===1?Promise.resolve({ok:false}):original(p);};
      d.settings.typingHints.enabled=true;fixture.hintSettingsChanged();await fixture.wait(500);const initial={calls,starts:d.hintStarts.length-starts};
      d.settings.typingHints.enabled=false;fixture.hintSettingsChanged();d.settings.typingHints.enabled=true;fixture.hintSettingsChanged();await fixture.until(()=>d.hintStarts.length===starts+1);
      d.settings.typingHints.enabled=false;fixture.hintSettingsChanged();document.getElementById('chat-input').blur();YAAM.renderContent=original;return {initial,calls,starts:d.hintStarts.length-starts};
    })()`);
    assert.deepEqual(r,{initial:{calls:1,starts:0},calls:2,starts:1});
  });
  await test('context or draft changes during async preparation discard outdated requests',async()=>{
    const r=await page(`(async()=>{
      const wrap=document.createElement('div'),input=document.createElement('textarea'),layer=document.createElement('div');wrap.append(input,layer);document.body.append(wrap);
      const setupPending=[],followups=[],requests=[],starts=[];let context=1;
      const controller=YAAMChatTypingHints.create({input,layer,delay:10,contextKey:()=>context,
        setup:()=>new Promise(resolve=>setupPending.push(resolve)),followup:()=>new Promise(resolve=>followups.push(resolve)),
        start:async p=>{starts.push(p);return {ok:true,sessionId:p.sessionId};},
        request:async p=>{requests.push(p);return {ok:true,text:' aggiornato'};},stop:async()=>({ok:true})});
      input.value='Prima';input.focus();input.setSelectionRange(5,5);controller.update(true,{typingHints:{enabled:true,provider:'antigravity',model:'gemini-3.8-flash-low',effort:'low'},connectors:{antigravity:'connected'}});
      context=2;setupPending.shift()({prompt:'old context'});await fixture.until(()=>setupPending.length===1);const oldStarts=starts.length;
      setupPending.shift()({prompt:'current context'});await fixture.until(()=>followups.length===1);
      context=3;controller.refreshContext();followups.shift()({prompt:'stale scope',attachments:[{path:'/removed'}]});await fixture.until(()=>followups.length===1);const staleRequests=requests.length;
      input.value='Nuova bozza';input.setSelectionRange(input.value.length,input.value.length);input.dispatchEvent(new Event('input',{bubbles:true}));
      followups.shift()({prompt:'stale draft'});await fixture.until(()=>followups.length===1);const wrongDraftRequests=requests.length;
      followups.shift()({prompt:'current draft',attachments:[{path:'/selected'}]});await fixture.until(()=>requests.length===1);
      const sent=requests[0];controller.destroy();wrap.remove();return {oldStarts,staleRequests,wrongDraftRequests,draft:sent.draft,prompt:sent.prompt,attachments:sent.attachments,starts:starts.length};
    })()`);
    assert.deepEqual(r,{oldStarts:0,staleRequests:0,wrongDraftRequests:0,draft:'Nuova bozza',prompt:'current draft',attachments:[{path:'/selected'}],starts:1});
  });
  await test('editing in the middle keeps the caret and applies left, inline and right hints in order',async()=>{
    const r=await page(`(async()=>{
      const wrap=document.createElement('div'),input=document.createElement('textarea'),layer=document.createElement('div');
      wrap.className='chat-input-wrap';input.className='chat-input';layer.className='chat-typing-hints';
      wrap.style.width='650px';wrap.append(input,layer);document.body.append(wrap);
      const requests=[],controller=YAAMChatTypingHints.create({input,layer,delay:25,setup:()=>({prompt:'history'}),
        start:async()=>({ok:true}),request:async p=>{requests.push(p);return {ok:true,text:JSON.stringify({continuation:'bre',
          corrections:[{old:'tabellla',new:'tabella'},{old:'faturato',new:'fatturato'}]})};},stop:async()=>({ok:true})});
      controller.update(true,{typingHints:{enabled:true,provider:'claude',model:'small',effort:'low'},connectors:{claude:'connected'}});
      input.focus();input.value='🌱 Il faturato di sette nella tabellla.';
      const pos=input.value.indexOf(' nella');
      input.setSelectionRange(pos,pos);document.execCommand('insertText',false,'m');
      await fixture.until(()=>!layer.hidden);
      const states=[],mirror=layer.textContent,original=input.value;
      for (let k=0;k<3;k++){
        const key=new KeyboardEvent('keydown',{key:'Tab',cancelable:true,bubbles:true});input.dispatchEvent(key);
        await fixture.settle();
        states.push({value:input.value,caret:input.selectionStart,accepted:key.defaultPrevented,shown:!layer.hidden});
      }
      document.execCommand('undo');const undo=input.value;
      controller.destroy();wrap.remove();return {requests,states,mirror,original,undo};
    })()`);
    assert.equal(r.requests.length,1);
    assert.equal(r.requests[0].caret,r.original.indexOf(' nella'));
    assert.equal(r.mirror,'🌱 Il fatturato di settembre nella tabellla.');
    assert.deepEqual(r.states.map(s=>s.value),['🌱 Il fatturato di settem nella tabellla.','🌱 Il fatturato di settembre nella tabellla.','🌱 Il fatturato di settembre nella tabella.']);
    assert.deepEqual(r.states.map(s=>s.shown),[true,true,false]);
    assert.ok(r.states.every(s=>s.accepted&&s.caret==='🌱 Il fatturato di settem'.length));
    assert.equal(r.undo,r.states[1].value);
  });
  await test('wrapped hints remain inside the field and Escape restores its original height',async()=>{
    const r=await page(`(async()=>{
      const wrap=document.createElement('div'),input=document.createElement('textarea'),layer=document.createElement('div');
      wrap.className='chat-input-wrap';input.className='chat-input';layer.className='chat-typing-hints';
      wrap.style.width='240px';input.style.height='56px';wrap.append(input,layer);document.body.append(wrap);
      const controller=YAAMChatTypingHints.create({input,layer,delay:10,setup:()=>({prompt:'history'}),
        start:async()=>({ok:true}),request:async()=>({ok:true,text:' di viaggio nello stesso documento di riepilogo'}),stop:async()=>({ok:true})});
      input.value='Raccogli tutte le spese';input.focus();const height=input.clientHeight;
      controller.update(true,{typingHints:{enabled:true,provider:'claude',model:'small',effort:'low'},connectors:{claude:'connected'}});
      await fixture.until(()=>!layer.hidden);
      const ghost=layer.querySelector('.chat-typing-hint-text'),box=layer.getBoundingClientRect();
      const visible=[...ghost.getClientRects()].every(r=>r.bottom<=box.bottom+1&&r.top>=box.top-1);
      const grown=input.clientHeight;
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
      const restored=input.clientHeight;controller.destroy();wrap.remove();return {visible,grown,height,restored};
    })()`);
    assert.ok(r.visible&&r.grown>r.height,JSON.stringify(r));
    assert.equal(r.restored,r.height);
  });
  await test('warm context reuse, failed setup recovery and cancellation of late results on caret movement',async()=>{
    const r=await page(`(async()=>{
      const wrap=document.createElement('div'),input=document.createElement('textarea'),layer=document.createElement('div');
      wrap.append(input,layer);document.body.append(wrap);
      const requests=[],pending=[];let starts=0,context=1,builds=0;
      const controller=YAAMChatTypingHints.create({input,layer,delay:20,contextKey:()=>context,
        setup:()=>({prompt:'history'}),followup:()=>{builds++;return {prompt:'new context '+context};},
        start:async()=>({ok:++starts>1,reuseContext:true}),stop:async()=>({ok:true}),
        request:p=>{requests.push(p);return new Promise(resolve=>pending.push(resolve));}});
      controller.update(true,{typingHints:{enabled:true,provider:'openai',model:'small',effort:'low'},connectors:{openai:'connected'}});
      await fixture.wait(90);const noLoop=starts;
      input.focus();input.value='Stessa bozza';input.dispatchEvent(new Event('input',{bubbles:true}));
      await fixture.until(()=>requests.length===1);
      input.setSelectionRange(3,3);input.dispatchEvent(new Event('click'));pending.shift()({ok:true,text:' obsoleta'});
      await fixture.settle();const hidden=layer.hidden;
      context++;controller.refreshContext();await fixture.until(()=>requests.length===2);
      pending.shift()({ok:true,text:'nuovo'});await fixture.until(()=>!layer.hidden);
      input.value='Altra bozza';input.dispatchEvent(new Event('input',{bubbles:true}));
      await fixture.until(()=>requests.length===3);pending.shift()({ok:true,text:' oggi'});await fixture.until(()=>!layer.hidden);
      controller.destroy();wrap.remove();return {noLoop,starts,hidden,builds,requests};
    })()`);
    assert.equal(r.noLoop,1);assert.equal(r.starts,2);assert.equal(r.hidden,true);assert.equal(r.builds,1);
    assert.equal(r.requests[0].reuseContext,true);assert.equal(r.requests[0].prompt,undefined);
    assert.equal(r.requests[1].prompt,'new context 2');assert.equal(r.requests[1].caret,3);
    assert.equal(r.requests[2].reuseContext,true);assert.equal(r.requests[2].prompt,undefined);
  });
  await test('large history keeps typing responsive and reuses prepared context',async()=>{
    const source=process.env.YAAM_TYPING_BENCHMARK_SOURCE?JSON.parse(fs.readFileSync(process.env.YAAM_TYPING_BENCHMARK_SOURCE,'utf8')):
      {messages:Array.from({length:100},(_,index)=>({role:'assistant',content:'Stored tool output '.repeat(1000),answerText:`Final answer ${index}`,status:'complete',subagents:[
        {id:`old-child-${index}`,title:'Inspect previous result',status:'failed',taskSummary:'Inspect a synthetic report',output:'Legacy diagnostic '.repeat(100)},
      ]}))};
    const r=await page(`(async()=>{
      const d=fixture.data;d.settings.typingHints.enabled=false;fixture.hintSettingsChanged();await fixture.openHints('hint-large-history');
      const owner=YAAMChat.active().chat,source=${JSON.stringify(source)};owner.messages=source.messages;owner.compaction=source.compaction;
      const originalSync=YAAM.renderContentSync,originalAsync=YAAM.renderContent;let syncCalls=0,asyncCalls=0;
      YAAM.renderContentSync=p=>{syncCalls++;return originalSync(p);};YAAM.renderContent=p=>{asyncCalls++;return originalAsync(p);};
      const requestsBefore=d.hintRequests.length;fixture.type('Controlla');const activation=performance.now();d.settings.typingHints={enabled:true,provider:'antigravity',model:'gemini-3.8-flash-low',effort:'low'};fixture.hintSettingsChanged();
      const activationMs=performance.now()-activation,typing=[];for(const character of ' i dati recenti'){
        const started=performance.now();const input=document.getElementById('chat-input');input.dispatchEvent(new KeyboardEvent('keydown',{key:character,bubbles:true}));fixture.type(input.value+character);typing.push(performance.now()-started);
      }
      const syncDuringTyping=syncCalls;await fixture.until(()=>d.hintRequests.length>requestsBefore);const first=d.hintRequests.at(-1);await fixture.hint(' verificati');
      const afterFirst=asyncCalls;fixture.type('Confronta ora');const n=d.hintRequests.length;await fixture.until(()=>d.hintRequests.length===n+1);await fixture.hint(' questi dati');
      const r={activationMs,maxKeyMs:Math.max(...typing),totalTypingMs:typing.reduce((a,b)=>a+b,0),syncDuringTyping,asyncCalls,afterFirst,promptChars:first.prompt.length,children:first.subagentSummaries.length};
      d.settings.typingHints.enabled=false;fixture.hintSettingsChanged();document.getElementById('chat-input').blur();YAAM.renderContentSync=originalSync;YAAM.renderContent=originalAsync;return r;
    })()`);
    process.stdout.write(`METRIC typing ${JSON.stringify(r)}\n`);
    if(!process.env.YAAM_TYPING_BASELINE_DIR){assert.equal(r.syncDuringTyping,0);assert.equal(r.asyncCalls,1);assert.equal(r.afterFirst,1);assert.ok(r.maxKeyMs<60,JSON.stringify(r));assert.ok(r.activationMs<120,JSON.stringify(r));}
  });
  assert.deepEqual(await page('fixture.data.errors'),[]);
  await stopContentRenderer();win.destroy();app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');stopContentRenderer();app.exit(1);});
