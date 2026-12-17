/* Offline real-renderer follow-up tests. No provider or running app is touched. */
const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {pathToFileURL}=require('node:url');
const {renderContent,stopContentRenderer}=require('../src/main/content-renderer');
const root=process.env.YAAM_CHAT_UI_TMPDIR||os.tmpdir();
fs.mkdirSync(root,{recursive:true});
const scratch=fs.mkdtempSync(path.join(root,'YAAM-followup-ui-'));
app.setPath('userData',path.join(scratch,'profile'));
app.setPath('sessionData',path.join(scratch,'session'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
const rendererRoot=path.resolve(__dirname,'../src/renderer');
const base=fs.readFileSync(path.join(__dirname,'chat-ui.electron.cjs'),'utf8');
const mocks=base.slice(base.indexOf('function mocks() {'),base.indexOf('\nfunction page(script)'));
const failures=[];
let win;
const page=script=>win.webContents.executeJavaScript(script,true);
async function test(name,run){try{await run();process.stdout.write(`PASS ${name}\n`);}catch(error){failures.push({name,error:error.stack});process.stdout.write(`FAIL ${name}: ${error.stack}\n`);}}
function followupMocks(){
  const data=fixture.data,clone=value=>JSON.parse(JSON.stringify(value));
  Object.assign(data,{transfers:[],claims:[],settlements:[]});
  YAAM.listChatMessages=async id=>({ok:true,transfers:clone(data.transfers.filter(item=>!id||item.targetId===id||item.sourceId===id))});
  YAAM.claimChatMessage=async(id,targetId,requestId)=>{
    data.claims.push({id,targetId,requestId});const transfer=data.transfers.find(item=>item.id===id&&item.targetId===targetId);
    if(!transfer)return {ok:false};if(transfer.status!=='pending')return {ok:true,claimed:false,transfer:clone(transfer)};
    Object.assign(transfer,{status:'processing',requestId,revision:(transfer.revision||0)+1});return {ok:true,claimed:true,transfer:clone(transfer)};
  };
  YAAM.settleChatMessage=async(id,targetId,requestId,status)=>{
    data.settlements.push({id,targetId,requestId,status});const transfer=data.transfers.find(item=>item.id===id&&item.targetId===targetId&&item.requestId===requestId);
    if(!transfer)return {ok:false};Object.assign(transfer,{status,revision:(transfer.revision||0)+1});return {ok:true,transfer:clone(transfer)};
  };
  fixture.linkedReply=(content,requestId)=>{
    const id=YAAMChat.active().chat.id, other='sender-fixture';
    const source={id:other,identifierLabel:'Sender'}, target={id,identifierLabel:'Recipient'};
    const question={id:`question-${data.transfers.length}`,sourceId:id,targetId:other,source:target,target:source,
      content:'Request from the active turn',sourceRequestId:requestId,status:'complete',createdAt:new Date().toISOString(),revision:1};
    const reply={id:`reply-${data.transfers.length}`,sourceId:other,targetId:id,source,target,content,
      replyTo:question.id,requiresReply:false,status:'pending',createdAt:new Date().toISOString(),revision:0};
    data.transfers.push(question,reply);
    YAAMChat.active().receiveCorrespondence(clone([question,reply]));
    return reply;
  };
  YAAM.getSettingsSync=()=>({theme:'light',connectors:{openai:'connected',claude:'connected',grok:'connected'}});
  YAAM.listProviderModels=async provider=>({ok:true,defaultModel:`${provider}-test`,models:[{id:`${provider}-test`,label:provider,efforts:['medium']}],efforts:['medium']});
  fixture.open=async(provider,id)=>{
    fixture.data.chats[id]={id,title:id,provider,model:`${provider}-test`,effort:'medium',messages:[
      {role:'user',content:'Older reconstructed context'},
      {role:'assistant',content:'Older answer',answerText:'Older answer',status:'complete'},
    ]};
    YAAMChat.show();await fixture.until(()=>document.querySelector(`[data-chat-id="${id}"] .chat-history-open`));
    fixture.click(`[data-chat-id="${id}"] .chat-history-open`);await fixture.until(()=>!document.getElementById('chat-model').disabled);
  };
}
async function main(){
  await app.whenReady();
  const preload=path.join(scratch,'rendering.cjs');
  fs.writeFileSync(preload,"const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('followup:render',payload)});");
  ipcMain.on('followup:render',async(event,payload)=>{event.returnValue=await renderContent(payload);});
  win=new BrowserWindow({show:false,width:1120,height:780,webPreferences:{preload,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
  win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_detail,callback)=>callback({cancel:true}));
  let html=fs.readFileSync(path.join(rendererRoot,'project.html'),'utf8').replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g,'');
  html=html.replace('<head>',`<head><base href="${pathToFileURL(rendererRoot+path.sep).href}"><script>${mocks};mocks();(${followupMocks.toString()})();</script>`);
  const fixturePath=path.join(scratch,'fixture.html');fs.writeFileSync(fixturePath,html);await win.loadFile(fixturePath);
  await page(`(()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');})()`);
  for(const provider of ['openai','claude','grok'])for(const theme of ['light','dark']){
    await test(provider+' '+theme+': queued user input starts a separate request with reconstructed history',async()=>{
      const r=await page(`(async()=>{
        const id=${JSON.stringify('queue-'+provider+'-'+theme)};
        document.documentElement.setAttribute('data-theme',${JSON.stringify(theme)});
        await fixture.open(${JSON.stringify(provider)},id);
        const start=fixture.data.calls.length, followups=fixture.data.followups.length;
        fixture.enter('First user request');await fixture.until(()=>fixture.data.calls.length===start+1);
        fixture.enter('Second user request');await fixture.until(()=>fixture.queued().includes('Second user request'));
        const disabled=document.querySelector('.chat-queue-icon--send').parentElement.disabled;
        fixture.finish(start,'First final answer');await fixture.until(()=>fixture.data.calls.length===start+2);
        const next=fixture.data.calls[start+1];fixture.finish(start+1,'Second final answer');
        await fixture.until(()=>!YAAMChat.active().isRunning);
        return {disabled,next,followups:fixture.data.followups.length-followups,queue:fixture.queued()};
      })()`);
      assert.equal(r.disabled,false);
      assert.equal(r.followups,0);
      assert.deepEqual(r.queue,[]);
      for(const text of ['Older reconstructed context','First user request','First final answer','Second user request'])
        assert.ok(r.next.prompt.includes(text),text);
    });
  }
  await test('late subagent failure and idle compaction remain on the completed turn',async()=>{
    const r=await page(`(async()=>{
      await fixture.open('openai','followup-late-subagent');const start=fixture.data.calls.length;fixture.enter('Delegate checks');await fixture.until(()=>fixture.data.calls.length===start+1);
      fixture.subagent(start,{id:'late-agent',title:'Controllare regressioni',status:'running',taskSummary:'Run regression checks'});
      fixture.finish(start,'Parent final answer');await fixture.until(()=>!YAAMChat.active().isRunning);
      fixture.subagent(start,{id:'late-agent',title:'Controllare regressioni',status:'failed',taskSummary:'Run regression checks',failureReason:'Fixture process exited 7'});
      await fixture.until(()=>fixture.data.chats['followup-late-subagent'].messages.at(-1).subagents?.[0]?.failureReason==='Fixture process exited 7');
      fixture.context(start,{used:1200,total:10000,provider:'openai',compactions:[{id:'idle-compact',status:'started',provider:'openai',trigger:'auto'}]});
      await fixture.until(()=>document.querySelector('.chat-provider-compaction[data-status="started"]'));
      fixture.context(start,{used:450,total:10000,provider:'openai',compactions:[{id:'idle-compact',status:'completed',provider:'openai',trigger:'auto'}]});
      await fixture.until(()=>fixture.data.chats['followup-late-subagent'].messages.at(-1).context?.used===450);
      const previous=JSON.parse(JSON.stringify(fixture.data.chats['followup-late-subagent'].messages.at(-1)));
      fixture.enter('Continue after checks');await fixture.until(()=>fixture.data.calls.length===start+2);const next=fixture.data.calls.at(-1);
      fixture.finish(start+1,'Follow-up answer');await fixture.until(()=>!YAAMChat.active().isRunning);return {previous,next};
    })()`);
    assert.equal(r.previous.subagents[0].status,'failed');assert.equal(r.previous.subagents[0].failureReason,'Fixture process exited 7');
    assert.match(JSON.stringify(r.next.subagentSummaries),/Fixture process exited 7/);assert.equal(r.previous.content,'Parent final answer');
    assert.equal(r.previous.context.used,450);assert.equal(r.previous.context.compactions[0].status,'completed');
  });
  await test('uncertain delivery after a CLI crash pauses FIFO and explains the missing confirmation',async()=>{
    const r=await page(`(async()=>{
      await fixture.open('openai','followup-uncertain');const start=fixture.data.calls.length;
      fixture.enter('Original task');await fixture.until(()=>fixture.data.calls.length===start+1);fixture.data.followupResult={ok:false,deliveryUncertain:true,detail:'Engine exited before acknowledgement'};
      fixture.linkedReply('Possibly received follow-up',fixture.data.calls[start].requestId);
      await fixture.until(()=>document.getElementById('chat-queue-pause').getAttribute('aria-pressed')==='true');
      const detail=YAAMChat.active().root.querySelector('.chat-error')?.textContent || '';delete fixture.data.followupResult;fixture.finish(start,'Last captured output',{ok:false,detail:'Provider crashed'});
      await fixture.until(()=>!YAAMChat.active().isRunning);await fixture.settle();return {calls:fixture.data.calls.length-start,queue:fixture.queued(),paused:document.getElementById('chat-queue-pause').getAttribute('aria-pressed')==='true',detail};
    })()`);
    assert.equal(r.calls,1);assert.equal(r.paused,true);assert.equal(r.queue.length,1);assert.ok(r.queue[0].endsWith('Possibly received follow-up'));assert.match(r.detail,/could not be confirmed.*queue is paused/s);
  });
  for(const reject of [false,true])await test(`mail steering ${reject?'rejected then queued':'accepted'} is claimed and settled exactly once`,async()=>{
    const r=await page(`(async()=>{
      await fixture.open('grok',${JSON.stringify('followup-mail-'+reject)});const start=fixture.data.calls.length,errors=fixture.data.errors.length,followups=fixture.data.followups.length;
      fixture.enter('Main user work');await fixture.until(()=>fixture.data.calls.length===start+1);
      if(${reject})fixture.data.followupResult={ok:false,detail:'Synthetic pre-delivery rejection'};
      const mail=fixture.linkedReply('Answer from another chat',fixture.data.calls[start].requestId);
      await fixture.until(()=>${reject} ? YAAMChat.active().root.querySelector('.chat-error')?.textContent.includes('Synthetic pre-delivery rejection') : fixture.data.followups.length===followups+1&&fixture.queued().length===0);
      fixture.data.errors.splice(errors);delete fixture.data.followupResult;const before=fixture.data.calls.length-start;
      fixture.finish(start,'Integrated mailbox answer');
      if(${reject}){await fixture.until(()=>fixture.data.calls.length===start+2);fixture.finish(start+1,'Queued mailbox answer');}
      await fixture.until(()=>mail.status==='complete' && !YAAMChat.active().isRunning);return {before,claims:fixture.data.claims.filter(item=>item.id===mail.id),settlements:fixture.data.settlements.filter(item=>item.id===mail.id),mail,
        messages:fixture.data.chats[${JSON.stringify('followup-mail-'+reject)}].messages};
    })()`);
    assert.equal(r.before,1);assert.equal(r.claims.length,1);assert.equal(r.settlements.length,1);assert.equal(r.mail.requestId,r.settlements[0].requestId);
    const answer=r.messages.find(item=>reject ? item.inReplyToTransferId===r.mail.id : item.receivedReplyIds?.includes(r.mail.id));assert.ok(answer);assert.equal(answer.status,'complete');
  });
  await test('deleting an idle chat closes only its session',async()=>{
    const r=await page(`(async()=>{
      await fixture.open('claude','followup-delete-idle');const start=fixture.data.calls.length,closed=[];YAAM.closeChatSession=async id=>{closed.push(id);return {ok:true};};
      fixture.enter('Small task');await fixture.until(()=>fixture.data.calls.length===start+1);fixture.finish(start,'Done');await fixture.until(()=>!YAAMChat.active().isRunning);
      await YAAMChat.active().deleteConversation();await fixture.settle();delete YAAM.closeChatSession;return {closed,deleted:fixture.data.deletedChatIds.includes('followup-delete-idle')};
    })()`);
    assert.equal(r.deleted,true);assert.ok(r.closed.length>0);assert.ok(r.closed.every(id=>id==='followup-delete-idle'));
  });
  assert.deepEqual(await page('fixture.data.errors'),[]);
  await stopContentRenderer();win.destroy();app.exit(failures.length?1:0);
}
main().catch(error=>{process.stderr.write(error.stack+'\n');stopContentRenderer();app.exit(1);});
