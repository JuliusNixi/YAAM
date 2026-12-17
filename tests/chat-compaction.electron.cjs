/* Offline integration of compaction with the real Chat renderer. No CLI,
 * application preload, user settings, real conversation or network is used.
 * Run: node_modules/.bin/electron tests/chat-compaction.electron.cjs
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const {renderContent,stopContentRenderer}=require('../src/main/content-renderer');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const italian = require('./flat-translations.cjs').it;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(),'YAAM-compaction-ui-'));
app.setPath('userData',path.join(scratch,'user-data'));app.setPath('sessionData',path.join(scratch,'session-data'));
app.commandLine.appendSwitch('disable-background-networking');app.commandLine.appendSwitch('disable-component-update');
const rendererRoot=path.resolve(__dirname,'../src/renderer');
const shared=fs.readFileSync(path.join(__dirname,'chat-ui.electron.cjs'),'utf8');
const from=shared.indexOf('function mocks() {'),to=shared.indexOf('\nfunction page(script)',from);
assert.ok(from>=0&&to>from,'offline mocks are available');
let win;const failures=[];let total=0;
function compactMocks(translations) {
  const data=fixture.data,clone=value=>JSON.parse(JSON.stringify(value));
  fixture.language='it';
  YAAM.getI18nSync=()=>({language:fixture.language,translations:fixture.language==='it'?translations:{},languages:[]});
  YAAM.getSettingsSync=()=>({theme:'light',connectors:{openai:'connected',claude:'connected',grok:'connected',qwen:'connected',antigravity:'connected'}});
  YAAM.listProviderModels=async provider=>({ok:true,defaultModel:`${provider}-compact`,models:['compact','selected'].map(name=>({id:`${provider}-${name}`,label:`${provider} ${name}`,efforts:['low','medium','high'],contextWindow:128000})),efforts:['low','medium','high']});
  const saveChat=YAAM.saveChat;
  data.pendingCompactionSaves=[];
  YAAM.saveChat=async chat=>{
    const snapshot=clone(chat);
    if(data.holdCompactionSave===chat.id&&chat.compaction?.reduction){
      await new Promise((resolve,reject)=>data.pendingCompactionSaves.push({resolve,reject}));
    }
    return saveChat(snapshot);
  };
  YAAM.abortChat=async requestId=>{
    data.aborts.push(requestId);const request=data.requests.findLast(item=>item.payload.requestId===requestId);
    request.resolve({ok:false,cancelled:true,stdout:request.stdout});return{ok:true,stopped:true};
  };
  fixture.seed=(id,provider='openai',{large=false,checkpoint=false}={})=>{
    const messages=[{role:'user',content:'Fatti già discussi: progetto, obiettivi e vincoli. '.repeat(30)},
      {role:'assistant',status:'complete',content:'Abbiamo concordato requisiti e prossime attività. '.repeat(30)}];
    if(large)messages.push({role:'user',content:'UNIQUE-LARGE-INPUT: '+'dettaglio '.repeat(8000)},
      {role:'assistant',status:'complete',content:'Risposta recente da mantenere nel riepilogo. '.repeat(15)});
    const chat={id,title:id,provider,model:`${provider}-compact`,effort:'high',permissionMode:'auto',messages,kb:[]};
    if(checkpoint)chat.compaction={summary:'Checkpoint originale da preservare.',through:2,sourcePath:`chats/${id}.json`};
    data.chats[id]=chat;return chat;
  };
  fixture.open=async id=>{
    YAAMChat.show();await fixture.until(()=>document.querySelector(`[data-chat-id="${id}"] .chat-history-open`));
    fixture.click(`[data-chat-id="${id}"] .chat-history-open`);
    await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);
    document.getElementById('chat-input').focus();
  };
  fixture.start=async()=>{
    const index=data.calls.length;fixture.click('#chat-YAAM-compact');await fixture.until(()=>data.calls.length===index+1);return index;
  };
  fixture.resolve=(index,result)=>data.requests[index].resolve(result);
  fixture.idle=async id=>{await fixture.until(()=>!YAAMChat.forConversation(id).isRunning);};
  fixture.compactState=id=>{
    const api=YAAMChat.forConversation(id),root=api.root,field=name=>root.querySelector(`[data-chat-field="${name}"]`),button=field('chat-YAAM-compact');
    return{running:api.isRunning,spinner:button.classList.contains('is-compacting'),busy:button.getAttribute('aria-busy'),draft:field('chat-input').value,
      status:field('chat-context-status').textContent,compaction:clone(api.chat.compaction||null),errors:[...root.querySelectorAll('.chat-error')].map(node=>({text:node.textContent,insideBubble:Boolean(node.closest('.chat-bubble'))})),
      bubbles:root.querySelectorAll('.chat-msg').length,messages:api.chat.messages.length,saves:data.saveInputs.filter(item=>item.id===id).length,
      feedback:[...root.querySelectorAll('.chat-compaction-feedback')].map(node=>{
        let precedingMessages=0;for(let previous=node.previousElementSibling;previous;previous=previous.previousElementSibling)if(previous.matches('.chat-msg'))precedingMessages++;
        return{title:node.querySelector('.chat-compaction-feedback-title').textContent,savings:node.querySelector('.chat-compaction-feedback-savings').textContent,
          details:node.querySelector('.chat-compaction-feedback-details').textContent,role:node.getAttribute('role'),unchanged:node.classList.contains('is-unchanged'),insideBubble:Boolean(node.closest('.chat-bubble')),precedingMessages};
      })};
  };
  fixture.split=async(id,target)=>{
    const source=document.querySelector(`[data-chat-id="${id}"] .chat-history-open`),dataTransfer=new DataTransfer(),rect=target.getBoundingClientRect(),clientX=rect.right-20,clientY=rect.top+rect.height/2;
    source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer}));target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer,clientX,clientY}));
    target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer,clientX,clientY}));source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer}));
    await fixture.until(()=>document.querySelector(`[data-chat-pane-id="${id}"]`)?.isConnected&&!document.getElementById('chat-model').disabled);
  };
}
function page(script){return win.webContents.executeJavaScript(script,true);}
async function test(name,run){total++;try{await run();process.stdout.write(`PASS ${name}\n`);}catch(error){failures.push({name,message:error.message});process.stdout.write(`FAIL ${name}: ${error.stack}\n`);}}
function assertIdle(state){assert.equal(state.running,false);assert.equal(state.spinner,false);assert.equal(state.busy,'false');}
async function main(){
  await app.whenReady();
  const preload=path.join(scratch,'rendering-preload.cjs');
  fs.writeFileSync(preload,"const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('fixture:render-content',payload)});");
  ipcMain.on('fixture:render-content',async(event,payload)=>{event.returnValue=await renderContent(payload);});
  win=new BrowserWindow({width:1100,height:760,useContentSize:true,show:false,webPreferences:{preload,nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false,partition:`compact-ui-${Date.now()}`}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_details,callback)=>callback({cancel:true}));
  let html=fs.readFileSync(path.join(rendererRoot,'project.html'),'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g,'');
  html=html.replace('<head>',`<head><base href="${pathToFileURL(rendererRoot+path.sep).href}"><script>${shared.slice(from,to)};mocks();(${compactMocks.toString()})(${JSON.stringify(italian).replaceAll('<','\\u003c')});</script>`);
  const file=path.join(scratch,'project-offline.html');fs.writeFileSync(file,html);await win.loadFile(file);
  await page(`(()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');YAAMChat.show()})()`);

  await test('removing a queued YAAM summary clears its immediate card and preserves the previous summary',async()=>{
    const result=await page(`(async()=>{
      const id='remove-queued-summary',saved=fixture.seed(id,'openai',{checkpoint:true});
      saved.compaction.reduction={beforeTokens:5000,afterTokens:2000,estimated:true};await fixture.open(id);
      const before=fixture.compactState(id),calls=fixture.data.calls.length;fixture.click('#chat-YAAM-compact');
      const queued=fixture.compactState(id),row=YAAMChat.active().root.querySelector('.chat-queue-item');
      row.querySelector('.chat-queue-icon--delete').closest('button').click();await fixture.settle();
      return{before,queued,after:fixture.compactState(id),calls:fixture.data.calls.length-calls};
    })()`);
    assert.equal(result.calls,0);assert.equal(result.queued.feedback.length,2);assert.equal(result.queued.feedback.at(-1).title,'Riassunto YAAM in coda');
    assert.deepEqual(result.after.feedback,result.before.feedback);assert.deepEqual(result.after.compaction,result.before.compaction);assertIdle(result.after);
  });

  for(const provider of ['openai','claude','grok'])await test(`${provider}: compact mode preserves the selected CLI model, effort, permissions and unsent draft`,async()=>{
    const result=await page(`(async()=>{
      const id='compact-${provider}';fixture.seed(id,${JSON.stringify(provider)});await fixture.open(id);fixture.input('Bozza non inviata ${provider}');
      const owner=YAAMChat.active().chat,original=JSON.stringify(owner.messages),before=fixture.compactState(id),summary='Sintesi ${provider}: progetto, vincoli e azioni concordate.',context=YAAMChatContext;
      const expected={beforeTokens:Math.ceil(context.promptSize(context.buildPrompt(owner.messages,{text:''},YAAMLlmOutput.answerText,owner.compaction))/4),
        afterTokens:Math.ceil(context.promptSize(context.buildPrompt(owner.messages,{text:''},YAAMLlmOutput.answerText,{summary,through:owner.messages.length,sourcePath:'YAAM-data/chats/'+id+'/'+id+'.json'}))/4),estimated:true};
      const index=await fixture.start(),request=fixture.data.calls[index],during=fixture.compactState(id);
      fixture.resolve(index,{ok:true,output:summary});await fixture.idle(id);
      return{before,during,after:fixture.compactState(id),request,expected,unchanged:JSON.stringify(owner.messages)===original};
    })()`);
    const migratedPermission={openai:'openai:never:danger-full-access:user',claude:'claude:bypassPermissions',grok:'grok:bypassPermissions:off'}[provider];
    assert.equal(result.request.mode,'compact');assert.equal(result.request.provider,provider);assert.equal(result.request.model,`${provider}-compact`);assert.equal(result.request.effort,'high');assert.equal(result.request.permissionMode,migratedPermission);assert.deepEqual(result.request.kb,[]);
    assert.equal(result.during.feedback.length,1);assert.equal(result.during.feedback[0].title,'Creazione riassunto YAAM…');assert.match(result.during.feedback[0].details,/manuale/);
    assert.equal(result.during.spinner,true);assert.match(result.during.status,/Creazione riassunto YAAM.*1\/1/);assert.equal(result.during.messages,result.before.messages);assert.equal(result.during.bubbles,result.before.bubbles);
    assertIdle(result.after);assert.equal(result.after.draft,`Bozza non inviata ${provider}`);assert.equal(result.after.compaction.through,2);assert.equal(result.after.saves-result.before.saves,1);assert.equal(result.unchanged,true);assert.deepEqual(result.after.errors,[]);
    assert.deepEqual(result.after.compaction.reduction,result.expected);
    const freed=result.expected.beforeTokens-result.expected.afterTokens;
    assert.ok(freed>0);assert.deepEqual(result.after.feedback,[{title:'Cronologia YAAM riassunta',savings:`≈ ${freed.toLocaleString('it')} token liberati`,
      details:`Prompt YAAM stimato: ${result.expected.beforeTokens.toLocaleString('it')} → ${result.expected.afterTokens.toLocaleString('it')} token`,role:'status',unchanged:false,insideBubble:false,precedingMessages:2}]);
  });

  for(const provider of ['openai','claude','grok','qwen','antigravity'])await test(`${provider}: manual compaction uses controls changed after the last message`,async()=>{
    const result=await page(`(async()=>{
      const id='changed-selection-${provider}',previous=${JSON.stringify(provider==='openai'?'claude':'openai')};
      fixture.seed(id,previous);await fixture.open(id);
      const old={provider:YAAMChat.active().chat.provider,model:YAAMChat.active().chat.model,effort:YAAMChat.active().chat.effort};
      fixture.click('#chat-provider-button');
      const label=${JSON.stringify({openai:'OpenAI',claude:'Claude',grok:'Grok',qwen:'Qwen',antigravity:'Google Antigravity'}[provider])};
      [...document.querySelectorAll('.chat-provider-option')].find(button=>button.textContent===label).click();
      await fixture.until(()=>!document.getElementById('chat-model').disabled);
      const select=document.getElementById('chat-model');select.value='${provider}-selected';select.dispatchEvent(new Event('change',{bubbles:true}));
      const slider=document.getElementById('chat-effort');slider.value='0';slider.dispatchEvent(new Event('input',{bubbles:true}));
      const start=await fixture.start(),request=fixture.data.calls[start];
      fixture.resolve(start,{ok:true,output:'Obiettivi e decisioni conservati.'});await fixture.idle(id);
      return{old,request,state:fixture.compactState(id)};
    })()`);
    assert.notEqual(result.old.provider,provider);
    assert.equal(result.request.mode,'compact');assert.equal(result.request.provider,provider);
    assert.equal(result.request.model,`${provider}-selected`);assert.equal(result.request.effort,'low');
    assert.equal(result.state.compaction.summary,'Obiettivi e decisioni conservati.');assertIdle(result.state);
  });

  for(const provider of ['openai','claude','grok'])await test(`${provider}: a reopened fully compacted chat can compact its saved summary again`,async()=>{
    const result=await page(`(async()=>{
      const id='recompact-${provider}',chat=fixture.seed(id,${JSON.stringify(provider)},{checkpoint:true});
      chat.compaction.summary='SINTESI SALVATA: preservare obiettivi e vincoli del progetto. '.repeat(35);
      const original=JSON.stringify(chat.messages);await fixture.open(id);fixture.input('Bozza da conservare');
      const available=!document.getElementById('chat-YAAM-compact').disabled;
      if(!available)return{available};
      const before=fixture.compactState(id),start=await fixture.start(),request=fixture.data.calls[start],during=fixture.compactState(id);
      fixture.resolve(start,{ok:true,output:'Conservare obiettivi e vincoli del progetto.'});await fixture.idle(id);
      return{available,before,during,request,after:fixture.compactState(id),unchanged:JSON.stringify(YAAMChat.active().chat.messages)===original};
    })()`);
    assert.equal(result.available,true,'an existing checkpoint must not disable the compaction button');
    assert.equal(result.request.mode,'compact');assert.equal(result.request.provider,provider);
    assert.ok(result.request.prompt.includes('SINTESI SALVATA'));assert.equal(result.request.prompt.includes('Fatti già discussi'),false);
    assert.equal(result.during.spinner,true);assert.match(result.during.status,/Creazione riassunto YAAM.*1\/1/);
    assertIdle(result.after);assert.equal(result.after.compaction.summary,'Conservare obiettivi e vincoli del progetto.');
    assert.equal(result.after.compaction.through,2);assert.equal(result.after.saves-result.before.saves,1);
    assert.equal(result.after.draft,'Bozza da conservare');assert.equal(result.unchanged,true);
  });

  await test('a repeated compaction that does not shorten the summary reports the outcome and keeps the checkpoint',async()=>{
    const result=await page(`(async()=>{
      const id='recompact-unchanged';fixture.seed(id,'openai',{checkpoint:true});await fixture.open(id);
      const available=!document.getElementById('chat-YAAM-compact').disabled;if(!available)return{available};
      const before=fixture.compactState(id),start=await fixture.start();
      fixture.resolve(start,{ok:true,output:before.compaction.summary});await fixture.idle(id);
      return{available,before,after:fixture.compactState(id),visible:!document.getElementById('chat-context-status').classList.contains('hidden')};
    })()`);
    assert.equal(result.available,true);assertIdle(result.after);assert.deepEqual(result.after.compaction,result.before.compaction);
    assert.equal(result.after.saves,result.before.saves+1);assert.equal(result.visible,true);assert.equal(result.after.status,'La cronologia YAAM è già riassunta');
    assert.equal(result.after.feedback.length,1);assert.equal(result.after.feedback[0].unchanged,true);assert.equal(result.after.feedback[0].title,'La cronologia YAAM è già riassunta');assert.equal(result.after.feedback[0].savings,'0 token liberati');
    assert.equal(result.after.compaction.reduction,undefined);
  });

  await test('large context is summarized sequentially with rolling progress, one final commit and summary reuse',async()=>{
    const result=await page(`(async()=>{
      const id='compact-large';fixture.seed(id,'openai',{large:true});await fixture.open(id);fixture.input('Bozza durante compattazione');
      const owner=YAAMChat.active().chat,original=JSON.stringify(owner.messages),plan=YAAMChatContext.buildCompactionPlan(owner.messages,owner.compaction,YAAMLlmOutput.answerText),before=fixture.compactState(id),start=await fixture.start(),steps=[];
      for(let step=0;step<plan.total;step++){
        await fixture.until(()=>fixture.data.calls.length===start+step+1);const request=fixture.data.calls[start+step],state=fixture.compactState(id);
        steps.push({request,state});fixture.resolve(start+step,{ok:true,output:step===plan.total-1?'SINTESI FINALE: obiettivi e vincoli confermati.':'SINTESI PARZIALE '+(step+1)});
      }
      await fixture.idle(id);const completed=fixture.compactState(id),unchanged=JSON.stringify(owner.messages)===original;
      const nextIndex=fixture.data.calls.length;fixture.enter('Continua usando il contesto.');await fixture.until(()=>fixture.data.calls.length===nextIndex+1);const next=fixture.data.calls[nextIndex];fixture.resolve(nextIndex,{ok:true,output:'Risposta normale'});await fixture.idle(id);
      return{total:plan.total,steps,before,completed,unchanged,next,afterNext:fixture.compactState(id)};
    })()`);
    assert.ok(result.total>1);assert.equal(new Set(result.steps.map(item=>item.request.requestId)).size,1);
    for(const [index,step]of result.steps.entries()){
      assert.equal(step.request.mode,'compact');assert.ok(step.request.prompt.length<=80000);assert.equal(step.state.saves,result.before.saves);assert.equal(step.state.compaction,null);
      assert.ok(step.state.status.includes(`(${index+1}/${result.total})`));if(index)assert.ok(step.request.prompt.includes(`SINTESI PARZIALE ${index}`));
    }
    assertIdle(result.completed);assert.equal(result.completed.saves-result.before.saves,1);assert.equal(result.completed.compaction.through,4);assert.equal(result.completed.draft,'Bozza durante compattazione');assert.equal(result.unchanged,true);
    assert.ok(result.next.prompt.includes('SINTESI FINALE'));assert.equal(result.next.prompt.includes('UNIQUE-LARGE-INPUT'),false);assert.ok(result.next.prompt.length<5000);assert.equal(result.next.mode,undefined);
    assert.equal(result.completed.feedback.length,1);assert.equal(result.afterNext.feedback.length,1);assert.equal(result.afterNext.feedback[0].precedingMessages,4);assert.equal(result.afterNext.messages,6);
    for(const label of ['token liberati','Contesto stimato','beforeTokens','afterTokens'])assert.equal(result.next.prompt.includes(label),false,label+' must not enter the provider context');
  });

  for(const scenario of ['failure','timeout','stop','history-edit'])await test(`${scenario} during a later step preserves the previous checkpoint and clears loading`,async()=>{
    const result=await page(`(async()=>{
      const scenario=${JSON.stringify(scenario)},id='compact-'+scenario;fixture.seed(id,'claude',{large:true,checkpoint:true}).compaction.reduction={beforeTokens:2500,afterTokens:600,estimated:true};await fixture.open(id);fixture.input('Bozza '+scenario);
      const original=JSON.stringify(YAAMChat.active().chat.messages),before=fixture.compactState(id),start=await fixture.start();fixture.resolve(start,{ok:true,output:'Sintesi parziale che non deve essere salvata.'});await fixture.until(()=>fixture.data.calls.length===start+2);
      const second=fixture.data.calls[start+1],partial=fixture.compactState(id),abortCount=fixture.data.aborts.length;
      if(scenario==='stop')fixture.click('#chat-send');
      else if(scenario==='history-edit')await YAAMChat.deleteMessage(document.querySelectorAll('.chat-bubble-assistant')[1]);
      else fixture.resolve(start+1,{ok:false,errorKey:scenario==='timeout'?'Context compaction timed out.':'Provider rejected this summary.',detail:scenario==='failure'?'Dettaglio errore provider':'',stderr:''});
      await fixture.idle(id);const after=fixture.compactState(id),unchanged=JSON.stringify(YAAMChat.active().chat.messages)===original;
      let retry=null;if(scenario==='failure'){const retryIndex=await fixture.start();retry={errors:fixture.compactState(id).errors.length};fixture.resolve(retryIndex,{ok:false,cancelled:true});await fixture.idle(id);}
      return{before,partial,after,unchanged,second,aborts:fixture.data.aborts.slice(abortCount),calls:fixture.data.calls.length-start-(retry?1:0),retry};
    })()`);
    assert.deepEqual(result.partial.compaction,result.before.compaction);assert.equal(result.partial.saves,result.before.saves);assertIdle(result.after);assert.deepEqual(result.after.compaction,result.before.compaction);assert.equal(result.after.draft,`Bozza ${scenario}`);assert.equal(result.calls,2);
    assert.deepEqual(result.after.feedback.filter(item=>item.savings),result.before.feedback,'failure or cancellation must not report new token savings');
    if(scenario!=='history-edit')assert.match(result.after.feedback.at(-1).title,/Riassunto YAAM (non riuscito|annullato)/);
    if(scenario==='history-edit'){assert.equal(result.after.messages,result.before.messages-1);assert.equal(result.aborts.length,1);}else assert.equal(result.unchanged,true);
    if(scenario==='stop'){assert.deepEqual(result.aborts,[result.second.requestId]);assert.match(result.after.status,/annullato/);assert.deepEqual(result.after.errors,[]);}
    if(['failure','timeout'].includes(scenario)){
      assert.equal(result.after.errors.length,0);assert.equal(result.after.feedback.at(-1).insideBubble,false);assert.equal(result.after.saves,result.before.saves+1);
      assert.ok(result.after.feedback.at(-1).details.includes(scenario==='timeout'?'Tempo massimo per la compattazione del contesto superato.':'Provider rejected this summary.'));
    }
    if(result.retry)assert.equal(result.retry.errors,0);
  });

  for(const scenario of ['stdout-fallback','empty','oversized'])await test(`${scenario} summary output is handled without corrupting the saved context`,async()=>{
    const result=await page(`(async()=>{
      const scenario=${JSON.stringify(scenario)},id='compact-output-'+scenario;fixture.seed(id,'grok');await fixture.open(id);fixture.input('Bozza output');const before=fixture.compactState(id),index=await fixture.start();
      fixture.resolve(index,scenario==='stdout-fallback'?{ok:true,output:'  ',stdout:'Sintesi recuperata dallo stream.'}:scenario==='empty'?{ok:true,output:' ',stdout:''}:{ok:true,output:'x'.repeat(YAAMChatContext.MAX_COMPACTION_SUMMARY_CHARS+1)});
      await fixture.idle(id);return{before,after:fixture.compactState(id)};
    })()`);
    assertIdle(result.after);assert.equal(result.after.draft,'Bozza output');assert.equal(result.after.messages,result.before.messages);
    if(scenario==='stdout-fallback'){assert.equal(result.after.compaction.summary,'Sintesi recuperata dallo stream.');assert.deepEqual(result.after.errors,[]);}
    else{assert.equal(result.after.compaction,null);assert.equal(result.after.saves,result.before.saves+1);assert.equal(result.after.errors.length,0);assert.equal(result.after.feedback[0].insideBubble,false);assert.ok(result.after.feedback[0].details.includes(scenario==='empty'?'sintesi del contesto vuota':'sintesi del contesto è troppo lunga'));assert.equal(result.after.feedback[0].title,'Riassunto YAAM non riuscito');}
  });

  for(const outcome of ['acknowledge','reject'])await test(`${outcome} delayed checkpoint persistence keeps the previous feedback until the save settles`,async()=>{
    const result=await page(`(async()=>{
      const id='delayed-save-${outcome}',saved=fixture.seed(id,'openai',{checkpoint:true});
      saved.compaction.summary='Checkpoint originale da preservare con obiettivi e vincoli. '.repeat(100);
      saved.compaction.reduction={beforeTokens:5000,afterTokens:2000,estimated:true};await fixture.open(id);fixture.input('Bozza durante salvataggio');
      const before=fixture.compactState(id);fixture.data.holdCompactionSave=id;const index=await fixture.start();
      fixture.resolve(index,{ok:true,output:'Obiettivi e vincoli confermati.'});await fixture.until(()=>fixture.data.pendingCompactionSaves.length===1);
      YAAMChat.forConversation(id).show({focus:false,resetDisclosures:true});await fixture.settle();
      const pending=fixture.compactState(id),persistedWhilePending=JSON.parse(JSON.stringify(fixture.data.chats[id].compaction));
      const deferred=fixture.data.pendingCompactionSaves.shift();fixture.data.holdCompactionSave=null;
      if(${JSON.stringify(outcome)}==='reject')deferred.reject(new Error('Offline storage rejected the checkpoint'));else deferred.resolve();
      await fixture.until(()=>${JSON.stringify(outcome)}==='reject'?fixture.compactState(id).errors.length===1:fixture.compactState(id).feedback[0]?.savings!==before.feedback[0].savings);
      await fixture.idle(id);return{before,pending,persistedWhilePending,after:fixture.compactState(id),persistedAfter:fixture.data.chats[id].compaction};
    })()`);
    assert.deepEqual(result.pending.feedback.filter(item=>item.savings),result.before.feedback);assert.equal(result.pending.feedback.at(-1).title,'Creazione riassunto YAAM…');assert.deepEqual(result.persistedWhilePending,result.before.compaction);
    assertIdle(result.after);assert.equal(result.after.draft,'Bozza durante salvataggio');
    if(outcome==='reject'){
      assert.deepEqual(result.after.compaction,result.before.compaction);assert.deepEqual(result.persistedAfter,result.before.compaction);assert.deepEqual(result.after.feedback,result.before.feedback);
      assert.equal(result.after.errors.length,1);assert.equal(result.after.errors[0].insideBubble,false);assert.ok(result.after.errors[0].text.includes('Offline storage rejected the checkpoint'));
    }else{
      assert.equal(result.after.compaction.summary,'Obiettivi e vincoli confermati.');assert.deepEqual(result.persistedAfter,result.after.compaction);
      assert.notDeepEqual(result.after.feedback,result.before.feedback);assert.equal(result.after.feedback.length,1);assert.equal(result.after.saves-result.before.saves,1);assert.deepEqual(result.after.errors,[]);
    }
  });

  for(const provider of ['openai','claude','grok'])await test(`${provider}: YAAM summaries retain exact file references, chat IDs and subagent outcomes`,async()=>{
    const result=await page(`(async()=>{
      const id='complete-context-${provider}',chat=fixture.seed(id,${JSON.stringify(provider)});
      chat.messages[0].attachments=[{name:'Dati originali',path:'/offline/fonti con spazi',kind:'folder'}];
      chat.messages[0].chatTargets=[{id:'chat-research-uuid',identifierLabel:'Ricerca'}];
      chat.messages[1].content+='\\n\\n:codex-file-citation{path="/offline/outputs/rapporto.pdf" purpose="output"}';
      chat.messages[1].subagents=[{id:'subagent-uuid',title:'Verificare le fonti',status:'completed',
        taskSummary:'Verificare le fonti fornite.',resultSummary:'Confermati due risultati.',
        output:'<<<YAAM_THINK>>>SECRET_THOUGHT<<<END_YAAM_THINK>>>'}];
      chat.correspondence=[{id:'transfer-uuid',sourceId:id,targetId:'chat-research-uuid',
        target:{id:'chat-research-uuid',identifierLabel:'Ricerca'},content:'Controllo delle fonti richiesto.',status:'complete'}];
      await fixture.open(id);const index=await fixture.start(),request=fixture.data.calls[index];
      fixture.resolve(index,{ok:true,output:'Fonti controllate, risultati confermati. File e allegati sono nei riferimenti conservati.'});
      await fixture.idle(id);const saved=JSON.parse(JSON.stringify(fixture.data.chats[id]));
      const nextIndex=fixture.data.calls.length;fixture.enter('Continua.');await fixture.until(()=>fixture.data.calls.length===nextIndex+1);
      const next=fixture.data.calls[nextIndex];fixture.resolve(nextIndex,{ok:true,output:'Continuazione.'});await fixture.idle(id);
      return{request,saved,next};
    })()`);
    assert.equal(result.request.mode,'compact');
    assert.match(result.request.prompt,/chat-research-uuid/);
    assert.match(result.request.prompt,/Controllo delle fonti richiesto/);
    assert.match(result.request.prompt,/Verificare le fonti/);
    assert.match(result.request.prompt,/Verificare le fonti fornite/);
    assert.match(result.request.prompt,/Confermati due risultati/);
    assert.doesNotMatch(result.request.prompt,/SECRET_THOUGHT|<<<YAAM_THINK>>>/);
    assert.equal(result.saved.compaction.references.attachments[0].path,'/offline/fonti con spazi');
    assert.equal(result.saved.compaction.references.generatedFiles[0].path,'/offline/outputs/rapporto.pdf');
    assert.equal(result.saved.compaction.references.chatTags[0].id,'chat-research-uuid');
    assert.match(result.next.prompt,/\/offline\/outputs\/rapporto.pdf/);
    assert.match(result.next.prompt,/\/offline\/fonti con spazi/);
    assert.equal(result.next.subagentSummaries[0].result,'Confermati due risultati.');
  });

  for(const provider of ['openai','claude','grok'])await test(`${provider}: subagents without final answers survive reopening, next turns and YAAM compaction`,async()=>{
    const result=await page(`(async()=>{
      const id='tool-only-memory-${provider}',clone=value=>JSON.parse(JSON.stringify(value));
      fixture.seed(id,${JSON.stringify(provider)});await fixture.open(id);
      const start=fixture.data.calls.length;fixture.enter('Controlla i file tramite subagenti.');
      await fixture.until(()=>fixture.data.calls.length===start+1);
      const thinking='<<<YAAM_THINK>>>PRIVATE_REASONING_DO_NOT_REPLAY<<<END_YAAM_THINK>>>',
        toolLog='<<<YAAM_TOOL:Exec>>>echo PRIVATE_COMMAND_DO_NOT_REPLAY<<<END_YAAM_TOOL>>>\\n'+
          '<<<YAAM_TOOL:Result · Exec>>>RAW_TOOL_LOG_DO_NOT_REPLAY\\nExit code: 0<<<END_YAAM_TOOL>>>\\n'+
          '<<<YAAM_TOOL:Read>>>'+JSON.stringify({file_path:'/offline/legacy-parser.py'})+'<<<END_YAAM_TOOL>>>\\n'+
          '<<<YAAM_TOOL:Result · Read>>>PRIVATE_FILE_CONTENT_DO_NOT_REPLAY<<<END_YAAM_TOOL>>>\\n'+
          '<<<YAAM_TOOL:Edit>>>'+JSON.stringify({file_path:'/offline/legacy-parser.py',old_string:'PRIVATE_OLD_SOURCE',new_string:'PRIVATE_NEW_SOURCE'})+'<<<END_YAAM_TOOL>>>\\n'+
          '<<<YAAM_TOOL:Result · Edit>>>PRIVATE_DIFF_DO_NOT_REPLAY<<<END_YAAM_TOOL>>>',
        activity='Attività acquisita: verificati i percorsi /offline/sorgente.py e /offline/report.txt; una verifica terminata con codice 0. Il risultato finale del task non è stato comunicato.';
      const children=[
        {id:'reported-'+id,title:'Verificare i percorsi',titleSource:'reported',taskSummary:'Controllare i percorsi allegati.',
          resultSummary:'Controllati i percorsi: sorgente e report sono presenti.',output:thinking},
        {id:'captured-'+id,title:'Analizzare il codice',titleSource:'reported',taskSummary:'Analizzare i due file senza modificarli.',
          activitySummary:activity,output:thinking+'\\n'+toolLog},
        {id:'legacy-'+id,title:'Eseguire il controllo',titleSource:'task',taskSummary:'Eseguire una verifica senza risposta finale.',
          output:thinking+'\\n'+toolLog},
        {id:'reasoning-'+id,title:'Esaminare i requisiti',titleSource:'reported',taskSummary:'Esaminare i requisiti; risultato non ancora comunicato.',output:thinking},
        {id:'cleared-'+id,title:'Riprendere il controllo',titleSource:'reported',taskSummary:'Nuovo incarico senza attività acquisita.',
          activitySummary:'',output:toolLog},
      ];
      for(const child of children){
        fixture.subagent(start,{id:child.id,title:child.title,titleSource:child.titleSource,status:'running',taskSummary:child.taskSummary});
        fixture.subagent(start,{...child,status:'completed',answerText:''});
      }
      fixture.finish(start,'Il lavoro dei subagenti è registrato.');await fixture.idle(id);await YAAMChat.flushPendingState();
      const saved=clone(fixture.data.chats[id]);
      // A fresh ID forces a new controller to read the serialized saved chat,
      // rather than merely reusing a warm pane and its live subagent objects.
      const reopenedId=id+'-reopened';fixture.data.chats[reopenedId]={...saved,id:reopenedId,title:reopenedId};await fixture.open(reopenedId);
      const labels=[...document.querySelectorAll('#chat-subagents .chat-subagent-label')].map(node=>node.textContent);
      const nextIndex=fixture.data.calls.length;fixture.enter('Prosegui usando il lavoro precedente.');
      await fixture.until(()=>fixture.data.calls.length===nextIndex+1);const next=clone(fixture.data.calls[nextIndex]);
      fixture.finish(nextIndex,'Memoria recuperata.');await fixture.idle(reopenedId);
      const compactIndex=await fixture.start(),compact=clone(fixture.data.calls[compactIndex]);
      const summary='Percorsi controllati dal subagente incaricato. Analisi e verifica hanno attività acquisita, ma nessun risultato finale comunicato. Esame requisiti senza risultato acquisito.';
      fixture.resolve(compactIndex,{ok:true,output:summary});await fixture.idle(reopenedId);
      const checkpoint=clone(fixture.data.chats[reopenedId].compaction);
      const afterIndex=fixture.data.calls.length;fixture.enter('Riprendi dopo la compattazione.');
      await fixture.until(()=>fixture.data.calls.length===afterIndex+1);const after=clone(fixture.data.calls[afterIndex]);
      fixture.finish(afterIndex,'Ripreso.');await fixture.idle(reopenedId);
      const plan=YAAMChatContext.buildCompactionPlan(YAAMChat.active().chat.messages,checkpoint,YAAMLlmOutput.answerText);
      return{saved,labels,next,compact,checkpoint,after,activity,summary,recompact:plan.chunks.flat().filter(item=>item.role==='subagent')};
    })()`);
    const id=`tool-only-memory-${provider}`,byId=records=>Object.fromEntries(records.map(record=>[record.id,record]));
    const persisted=byId(result.saved.messages.at(-1).subagents);
    assert.equal(persisted['reported-'+id].answerText||'','');
    assert.equal(persisted['reported-'+id].resultSummary,'Controllati i percorsi: sorgente e report sono presenti.');
    assert.equal(persisted['captured-'+id].activitySummary,result.activity);
    assert.equal(result.labels.length,5);
    assert.equal(result.next.provider,provider);assert.equal(result.compact.provider,provider);assert.equal(result.after.provider,provider);
    for(const memory of [result.next.subagentSummaries,result.after.subagentSummaries]){
      const records=byId(memory);assert.equal(memory.length,5);
      assert.equal(records['reported-'+id].task,'Controllare i percorsi allegati.');
      assert.equal(records['reported-'+id].result,'Controllati i percorsi: sorgente e report sono presenti.');
      assert.equal(records['captured-'+id].activity,result.activity);
      assert.equal(records['captured-'+id].result,undefined);
      assert.ok(records['legacy-'+id].activity,'tool-only legacy records retain observed activity');
      assert.match(records['legacy-'+id].activity,/\/offline\/legacy-parser\.py/);
      assert.match(records['legacy-'+id].activity,/File reads/);
      assert.match(records['legacy-'+id].activity,/File changes/);
      assert.equal(records['legacy-'+id].result,undefined);
      assert.equal(records['reasoning-'+id].task,'Esaminare i requisiti; risultato non ancora comunicato.');
      assert.equal(records['reasoning-'+id].activity,undefined);
      assert.equal(records['reasoning-'+id].result,undefined);
      assert.equal(records['cleared-'+id].activity,undefined,'explicitly empty current activity cannot revive an older transcript');
      assert.equal(records['cleared-'+id].result,undefined);
      assert.doesNotMatch(JSON.stringify(memory),/PRIVATE_|RAW_TOOL_LOG|<<<YAAM_/);
    }
    assert.equal(result.compact.mode,'compact');
    for(const item of result.recompact.map(item=>JSON.parse(item.content))) {
      assert.ok(item.id);assert.ok(item.status);assert.ok(item.task);
    }
    for(const phrase of ['Controllare i percorsi allegati.','Controllati i percorsi: sorgente e report sono presenti.',result.activity,'Eseguire una verifica senza risposta finale.'])assert.ok(result.compact.prompt.includes(phrase));
    assert.doesNotMatch(result.compact.prompt,/PRIVATE_|RAW_TOOL_LOG|<<<YAAM_/);
    assert.ok(result.checkpoint.summary.startsWith(result.summary));assert.equal(result.checkpoint.through,6);
    assert.equal(result.checkpoint.summary.split('[YAAM subagent ledger]').length,2);
    assert.equal(JSON.parse(result.checkpoint.summary.split('[YAAM subagent ledger]')[1]).length,5);
    assert.ok(result.after.prompt.includes(result.summary));
  });

  await test('rolling compaction persists the authoritative ledger once and clears newly archived children',async()=>{
    const result=await page(`(async()=>{
      const id='authoritative-ledger';fixture.seed(id,'openai');await fixture.open(id);
      const owner=YAAMChat.active().chat;
      owner.messages[0].content='Long user content. '.repeat(6000);
      owner.messages[1].subagents=[{id:'kept',title:'Verifica presente',taskSummary:'Verifica parser',status:'completed',resultSummary:'Parser verificato'},
        {id:'removed',title:'Verifica archiviata',status:'completed',archived:true,resultSummary:'Omitted archive result'}];
      const first=await fixture.start();const requests=[];
      let index=first;
      for(let step=0;step<10;step++){
        const request=fixture.data.calls[index];requests.push(request);
        fixture.resolve(index,{ok:true,output:'Sintesi '+step,subagentLedger:step===0?request.subagentSummaries:[]});
        await fixture.until(()=>!YAAMChat.active().isRunning||fixture.data.calls.length>index+1);
        if(!YAAMChat.active().isRunning)break;index++;
      }
      await fixture.idle(id);
      return{requests,checkpoint:fixture.data.chats[id].compaction};
    })()`);
    assert.ok(result.requests.length>1);
    assert.deepEqual(result.requests[0].subagentSummaries.map(item=>item.id),['kept']);
    assert.ok(result.requests.every(item=>item.compactionStep===true));
    assert.doesNotMatch(result.checkpoint.summary,/YAAM subagent ledger|Omitted archive result/);
  });

  await test('saved feedback survives a fresh renderer and controller including neutral outcomes',async()=>{
    const persisted=await page(`(async()=>{
      await fixture.open('compact-openai');
      if(fixture.data.errors.length)throw new Error(JSON.stringify(fixture.data.errors));
      return JSON.parse(JSON.stringify({success:fixture.data.chats['compact-openai'],unchanged:fixture.data.chats['recompact-unchanged'],feedback:fixture.compactState('compact-openai').feedback}));
    })()`);
    const restoredFile=path.join(scratch,'project-restored-feedback.html');
    const records={ [persisted.success.id]:persisted.success, [persisted.unchanged.id]:persisted.unchanged };
    const restoreScript=`<script>Object.assign(fixture.data.chats,${JSON.stringify(records).replaceAll('<','\\u003c')});</script>`;
    fs.writeFileSync(restoredFile,html.replace('</head>',restoreScript+'</head>'));await win.loadFile(restoredFile);
    const restored=await page(`(async()=>{
      document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');
      await fixture.open('compact-openai');const success=fixture.compactState('compact-openai');await fixture.open('recompact-unchanged');const neutral=fixture.compactState('recompact-unchanged');await fixture.open('compact-openai');
      return{success,neutral,calls:fixture.data.calls.length,messages:YAAMChat.active().chat.messages};
    })()`);
    assert.deepEqual(restored.success.compaction,persisted.success.compaction);assert.deepEqual(restored.success.feedback,persisted.feedback);
    assert.deepEqual(restored.messages,persisted.success.messages);assert.equal(restored.neutral.feedback[0].title,'La cronologia YAAM è già riassunta');assert.equal(restored.calls,0);
  });

  await test('feedback already visible in chat follows live interface language changes',async()=>{
    for(const language of ['en','it']){
      const result=await page(`(async()=>{fixture.language=${JSON.stringify(language)};window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();return fixture.compactState('compact-openai')})()`);
      const feedback=result.feedback[0],reduction=result.compaction.reduction,freed=reduction.beforeTokens-reduction.afterTokens;
      assert.equal(feedback.title,language==='it'?'Cronologia YAAM riassunta':'YAAM history summarized');
      assert.equal(feedback.savings,`≈ ${freed.toLocaleString(language)} ${language==='it'?'token liberati':'tokens freed'}`);
      assert.ok(feedback.details.startsWith(language==='it'?'Prompt YAAM stimato:':'Estimated YAAM prompt:'));
    }
  });

  await test('feedback wraps safely inside a 320px split panel in light and dark themes',async()=>{
    win.setContentSize(1000,760);
    await page(`(async()=>{
      const saved=JSON.parse(JSON.stringify(fixture.data.chats['compact-openai']));saved.id='feedback-layout';saved.title='Contesto della conversazione';
      delete saved.YAAMCompactions;saved.compaction.reduction={beforeTokens:1234567,afterTokens:45678,estimated:true};fixture.data.chats[saved.id]=saved;
      fixture.seed('feedback-neighbor','claude');await fixture.open('feedback-neighbor');await fixture.split('feedback-layout',YAAMChat.active().root);
    })()`);
    for(const theme of ['light','dark']){
      const metrics=await page(`(async()=>{
        document.documentElement.dataset.theme=${JSON.stringify(theme)};await fixture.settle();const root=YAAMChat.active().root,card=root.querySelector('.chat-compaction-feedback');
        card.scrollIntoView({block:'end',inline:'nearest'});await fixture.settle();
        const rect=node=>{const r=node.getBoundingClientRect();return{left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
        const thread=root.querySelector('[data-chat-field="chat-thread"]');return{pane:rect(root),card:rect(card),thread:rect(thread),viewport:{width:innerWidth,height:innerHeight},
          overflow:card.scrollWidth>card.clientWidth+1,children:[...card.querySelectorAll('.chat-compaction-feedback-title,.chat-compaction-feedback-savings,.chat-compaction-feedback-details')].map(rect),feedback:fixture.compactState('feedback-layout').feedback};
      })()`);
      assert.ok(Math.abs(metrics.pane.width-320)<1,`expected narrow split, got ${metrics.pane.width}`);assert.equal(metrics.overflow,false);
      assert.ok(metrics.card.left>=Math.max(metrics.thread.left,0)-1&&metrics.card.right<=Math.min(metrics.thread.right,metrics.viewport.width)+1);
      assert.ok(metrics.card.top>=metrics.thread.top-1&&metrics.card.bottom<=metrics.thread.bottom+1);
      for(const child of metrics.children)assert.ok(child.left>=metrics.card.left&&child.right<=metrics.card.right+1&&child.top>=metrics.card.top&&child.bottom<=metrics.card.bottom+1);
      assert.equal(metrics.feedback[0].savings,'≈ 1.188.889 token liberati');
      const screenshot=path.join(scratch,`YAAM-compaction-feedback-${theme}.png`);fs.writeFileSync(screenshot,(await win.webContents.capturePage()).toPNG());
    }
  });

  await test('compaction leaves no unhandled renderer errors',async()=>assert.deepEqual(await page('fixture.data.errors'),[]));
  process.stdout.write(`RESULT ${total-failures.length}/${total} tests passed\n`);win.destroy();await stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(failures.length?1:0);
}
main().catch(async error=>{process.stderr.write(`${error.stack}\n`);if(win&&!win.isDestroyed())win.destroy();await stopContentRenderer();fs.rmSync(scratch,{recursive:true,force:true});app.exit(1);});
