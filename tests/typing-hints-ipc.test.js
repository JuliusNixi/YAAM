const assert = require('node:assert/strict');
const {test} = require('node:test');
const {EventEmitter} = require('node:events');
const {pathToFileURL} = require('node:url');
const {registerTypingHintsIpc} = require('../src/main/typing-hints');

// In the desktop application preferences are loaded by the engine before the
// composer is shown. Start that same service before measuring inactivity.
test.before(() => require("../src/main/engine-service").call("service.describe"));

const deferred = () => { let resolve; const promise = new Promise(done => {resolve=done;}); return {promise,resolve}; };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function harness(options={}) {
  const handlers=new Map(), runners=[];
  const projectPage='/synthetic/project.html';
  let root='/synthetic/project';
  const settings={typingHints:{enabled:true,provider:'grok',model:'cheap',effort:'low'},connectors:{grok:'connected'}};
  const api=registerTypingHintsIpc({ipcMain:{handle:(key,fn)=>handlers.set(key,fn)},projectPage,getProjectRoot:()=>root,
    getSettings:()=>settings,listProviderModels:options.listProviderModels || (async()=>({ok:true,models:[{id:'cheap',efforts:['low']}]})),
    setupTimeoutMs:options.timeout || 1000,hintTimeoutMs:options.timeout || 1000,
    createRunner:()=>{
      const runner={runs:[],stops:0,replies:[],hasActiveRun:()=>true,
        runChat:async(payload,onChunk)=>{runner.runs.push(payload); return options.run ? options.run(payload,onChunk) : {ok:true,output:' continuiamo'};},
        stopChat:async()=>{runner.stops++;return options.stop ? options.stop() : {ok:true,stopped:true};},
        respondChatInteraction:async value=>{runner.replies.push(value);return {ok:true};}};
      runners.push(runner);return runner;
    }});
  const owner=id=>{const sender=new EventEmitter();Object.assign(sender,{id,mainFrame:{url:pathToFileURL(projectPage).href},isDestroyed:()=>false,
    send:()=>assert.fail('Hints must not publish ordinary chat events')});return {sender,senderFrame:sender.mainFrame};};
  const event=owner(1);
  const payload={sessionId:'hint-one',conversationId:'chat-one',provider:'openai',model:'chat-model',effort:'high',permissionMode:'auto',
    prompt:'Full ordinary context',sourceText:'draft',draft:'draft',attachments:[{path:'/attached.pdf'}],kb:[]};
  return {api,event,owner,payload,settings,runners,handlers,setRoot:value=>{root=value;},
    start:(p=payload,e=event)=>handlers.get('typing-hints:start')(e,p),
    request:(p={sessionId:payload.sessionId,draft:'new'},e=event)=>handlers.get('typing-hints:request')(e,p),
    stop:(p={sessionId:payload.sessionId},e=event)=>handlers.get('typing-hints:stop')(e,p)};
}

test('typing resets only its own inactivity deadline; results do not extend it',async()=>{
  const h=harness(), updates=[];
  h.settings.typingHints.timeoutMinutes=0.004;
  h.event.sender.send=(_channel,update)=>updates.push(update);
  await h.start();
  await h.start({...h.payload,sessionId:'hint-two',conversationId:'chat-two'});
  assert.equal(h.runners[0].runs[0].typingHintsTimeoutMinutes,0.004);
  await pause(140);
  await h.handlers.get('typing-hints:activity')(h.event,{sessionId:'hint-one'});
  await h.request({sessionId:'hint-two',draft:'a response does not count as typing'});
  await pause(140);
  assert.equal(h.runners[0].stops,0);
  assert.equal(h.runners[1].stops,1);
  assert.deepEqual(updates.map(x=>x.sessionId),['hint-two']);
  await pause(140);
  assert.equal(h.runners[0].stops,1);
  assert.deepEqual(updates.map(x=>x.sessionId),['hint-two','hint-one']);
  assert.equal((await h.request()).sessionEnded,true);
});

test('timeout terminates pending setup and pending predictions; foreign activity cannot retain them',async()=>{
  for(const duringSetup of [true,false]) {
    const pending=deferred();let count=0;
    const h=harness({run:()=>duringSetup || ++count>1 ? pending.promise : {ok:true}});
    h.settings.typingHints.timeoutMinutes=0.001;
    h.event.sender.send=()=>{};
    let running;
    if(duringSetup) running=h.start(); else {await h.start();running=h.request();}
    const foreign=await h.handlers.get('typing-hints:activity')(h.owner(2),{sessionId:'hint-one'});
    assert.equal(foreign.ok,false);
    await pause(100);assert.equal(h.runners[0].stops,1);
    pending.resolve({ok:true,output:'late'});
    assert.equal((await running).ok,false);
  }
});

test('disabled defaults and disconnected/invalid selections never create a hint CLI',async()=>{
  const h=harness();h.settings.typingHints.enabled=false;assert.equal((await h.start()).ok,false);
  h.settings.typingHints.enabled=true;h.settings.connectors.grok='unknown';assert.equal((await h.start()).ok,false);
  h.settings.connectors.grok='connected';h.settings.typingHints.model='missing';assert.equal((await h.start()).ok,false);
  assert.equal(h.runners.length,0);
});
test('setup uses global settings independent of chat and follow-ups reuse the runner without publishing',async()=>{
  const h=harness();assert.equal((await h.start()).ok,true);
  const runner=h.runners[0],setup=runner.runs[0];
  assert.equal(setup.provider,'grok');assert.equal(setup.model,'cheap');assert.equal(setup.effort,'low');
  assert.equal(setup.prompt,h.payload.prompt);assert.deepEqual(setup.attachments,h.payload.attachments);
  assert.equal(setup.permissionMode,'ask');assert.equal(setup.idleTimeoutMs,0);assert.equal(setup.typingHints,true);
  assert.deepEqual(await h.request(),{ok:true,text:' continuiamo'});
  assert.deepEqual(await h.request({sessionId:'hint-one',draft:'another'}),{ok:true,text:' continuiamo'});
  assert.equal(h.runners.length,1);assert.equal(runner.runs.length,3);
  assert.equal(runner.runs[1].requireExistingSession,true);assert.equal(runner.runs[2].draftText,'another');
  assert.notEqual(runner.runs[1].requestId,runner.runs[2].requestId);
  await h.stop();assert.equal(runner.stops,1);
});
test('IPC ownership prevents cross-window requests and stops, navigation releases own sessions',async()=>{
  const h=harness();const foreign=h.owner(2);await h.start();
  assert.equal((await h.request(undefined,foreign)).ok,false);await h.stop(undefined,foreign);assert.equal(h.runners[0].stops,0);
  const frame={...h.event,senderFrame:{url:h.event.senderFrame.url}};assert.equal((await h.start({...h.payload,sessionId:'bad'},frame)).ok,false);
  h.event.sender.emit('did-start-navigation',{},'file:///other',false,true);
  await new Promise(setImmediate);assert.equal(h.runners[0].stops,1);assert.equal((await h.request()).ok,false);
});
test('a predictor catalog error is silent, leaves the connector alone and can recover on the next edit',async()=>{
  const notices=[];
  let online=false;
  const h=harness({listProviderModels:async (provider,options)=>{
    if(online)return {ok:true,models:[{id:'cheap',efforts:['low']}]};
    if(!options?.silent) {
      notices.push(provider);
      h.settings.connectors[provider]='not connected';
    }
    return {ok:false,errorKey:'Could not load models.'};
  }});
  assert.equal((await h.start()).ok,false);
  assert.deepEqual(notices,[]);
  assert.equal(h.runners.length,0);
  assert.equal(h.settings.connectors.grok,'connected');
  online=true;
  assert.equal((await h.start()).ok,true);
  await h.stop();
});
test('closing while catalog/setup is pending prevents an orphan CLI or stale completion',async()=>{
  const catalog=deferred();const h=harness({listProviderModels:()=>catalog.promise});
  const pending=h.start();await h.stop();catalog.resolve({ok:true,models:[{id:'cheap',efforts:['low']}]});
  assert.equal((await pending).ok,false);assert.equal(h.runners.length,0);
  const setup=deferred(), entered=deferred();
  const j=harness({run:()=>{entered.resolve();return setup.promise;}});const starting=j.start();
  await entered.promise;await j.stop();setup.resolve({ok:true,output:'READY'});
  assert.equal((await starting).ok,false);assert.ok(j.runners[0].stops>=1);
});
test('settings changes, provider disconnects, and project changes reject stale sessions',async()=>{
  for(const change of [h=>{h.settings.typingHints.enabled=false;},h=>{h.settings.connectors.grok='not connected';},h=>h.setRoot('/other')]) {
    const h=harness();await h.start();change(h);assert.equal((await h.request()).ok,false);assert.equal(h.runners[0].stops,1);
  }
});
test('in-flight prediction is serialized, and completion after close is discarded',async()=>{
  const result=deferred();let count=0;
  const h=harness({run:async()=>++count===1?{ok:true}:result.promise});await h.start();
  const first=h.request();assert.deepEqual(await h.request(),{ok:false,busy:true});
  await h.stop();result.resolve({ok:true,output:'late'});assert.equal((await first).ok,false);
});
test('unrequested interactions are denied privately and output failures end the session',async()=>{
  const h=harness({run:async(payload,onChunk)=>{onChunk({stream:'interaction',requestId:payload.requestId,
    interaction:{id:'approval',status:'pending'}});return {ok:true,output:'READY'};}});
  await h.start();assert.equal(h.runners[0].replies[0].decision,'deny');await h.stop();
  const j=harness({run:async()=>({ok:false,deliveryUncertain:true})});assert.equal((await j.start()).ok,false);assert.equal(j.runners[0].stops,1);
});
test('failed termination blocks a replacement session for the same conversation',async()=>{
  const h=harness({stop:async()=>({ok:false,detail:'cannot stop'})});await h.start();
  assert.equal((await h.start({...h.payload,sessionId:'second'})).ok,false);assert.equal(h.runners.length,1);
});
test('closing another chat or window cannot disable hints for unrelated panes',async()=>{
  for (const filter of [{conversationId:'chat-one'},{senderId:1}]) {
    const stopped=deferred(),h=harness({stop:()=>stopped.promise});await h.start();
    const closing=h.api.stopAll(filter);
    assert.equal((await h.start({...h.payload,sessionId:'blocked'})).ok,false);
    const other=h.owner(2);
    assert.equal((await h.start({...h.payload,sessionId:'other',conversationId:'chat-other'},other)).ok,true);
    assert.equal(h.runners.length,2);
    stopped.resolve({ok:true,stopped:true});await closing;await h.api.stopAll();
  }
});

test('current ordinary context reaches predictions and refreshes only when context changes',async()=>{
  const h=harness();
  h.payload.typingContextPrompt='Saved conversation without the unsent draft';
  h.payload.historyVersion=2;
  h.payload.subagentSummaries=[{id:'child',status:'running'}];
  await h.start();const runner=h.runners[0];
  const first={sessionId:'hint-one',draft:'Adesso vorrei',predictionId:'prediction-1',
    prompt:'Saved conversation plus Adesso vorrei',typingContextPrompt:h.payload.typingContextPrompt,historyVersion:2};
  await h.request(first);
  await h.request({...first,draft:'Adesso vorrei migliorare',prompt:'Saved conversation plus a longer draft'});
  assert.equal(runner.stops,0,'typing alone preserves the warm native session');
  const next={...first,draft:'Il risultato',prompt:'Updated full history plus Il risultato',
    typingContextPrompt:'Updated full history and selected quote',historyVersion:3,
    subagentDeletionVersion:'deletion-2',subagentSummaries:[{id:'child',status:'completed',result:'Three sections'}],
    attachments:[],kb:[{kind:'file',path:'selected.md'}],chatTargets:[],chatMentionTargets:[],
    input:'Il risultato',sourceText:'> selected quote\n\nIl risultato'};
  await h.request(next);
  assert.equal(runner.stops,1);assert.equal(runner.runs.length,5);
  const setup=runner.runs[3],prediction=runner.runs[4];
  assert.equal(setup.requireExistingSession,undefined);
  assert.equal(prediction.requireExistingSession,true);
  for(const key of ['prompt','typingContextPrompt','input','sourceText','attachments','kb','chatTargets',
    'chatMentionTargets','subagentSummaries','historyVersion','subagentDeletionVersion']) {
    assert.deepEqual(setup[key],next[key],`setup ${key}`);
    assert.deepEqual(prediction[key],next[key],`prediction ${key}`);
  }
  assert.equal(prediction.draftText,next.draft);
  await h.stop();
});

test('native hint context periodically discards accumulated unaccepted guesses',async()=>{
  const h=harness();await h.start();const runner=h.runners[0];
  for(let index=0;index<24;index++) await h.request({sessionId:'hint-one',draft:`Draft ${index}`});
  assert.equal(runner.stops,0);
  await h.request({sessionId:'hint-one',draft:'Next draft'});
  assert.equal(runner.stops,1);
  assert.equal(runner.runs.at(-2).requireExistingSession,undefined);
  assert.equal(runner.runs.at(-1).draftText,'Next draft');
  await h.stop();
  const large=harness();await large.start();
  await large.request({sessionId:'hint-one',draft:'x'.repeat(40000)});
  await large.request({sessionId:'hint-one',draft:'y'.repeat(40000)});
  assert.equal(large.runners[0].stops,1,'long drafts also bound native accumulation');
  await large.stop();
});

test('the same global selection opens independent chat processes across project switches', async () => {
  const h = harness();
  h.settings.typingHints.timeoutMinutes = 7.5;
  for (const root of ['/synthetic/project','/synthetic/other']) {
    h.setRoot(root);
    for (const id of ['one', 'two']) {
      assert.equal((await h.start({...h.payload,conversationId:id,sessionId:'session-'+id})).ok,true);
      const {provider,model,effort,typingHintsTimeoutMinutes,cwd} = h.runners.at(-1).runs[0];
      assert.deepEqual([provider,model,effort,typingHintsTimeoutMinutes,cwd],['grok','cheap','low',7.5,root]);
    }
    await h.api.stopAll();
    assert.ok(h.runners.every(r=>r.stops===1));
  }
  assert.equal(new Set(h.runners).size,4);
});

test('warm drafts do not resend history and a changed snapshot still replaces the provider context', async () => {
  const h = harness(), large = 'existing history '.repeat(50000);
  const setup = await h.start({...h.payload,typingContextPrompt:large,typingConversation:[{role:'user',content:large}]});
  assert.ok(setup.reuseContext);
  const request = {sessionId:setup.sessionId, draft:'🌱 scriv ora', caret:8, reuseContext:true};
  await h.request(request);
  const runner = h.runners[0], turn = runner.runs.at(-1);
  assert.equal(turn.typingReuseContext,true);
  assert.equal(turn.typingCaret,8);
  assert.equal(turn.draftText,request.draft);
  assert.ok(JSON.stringify(turn).length<1200);
  await h.request({...request,typingContextPrompt:'replaced',typingConversation:[]});
  assert.equal(runner.stops,1);
  assert.equal(runner.runs.at(-2).typingContextPrompt,'replaced');
  assert.equal(runner.runs.at(-1).typingReuseContext,undefined);
  await h.request({...request,caret:request.draft.length});
  assert.equal(runner.runs.at(-1).typingCaret,undefined);
  await h.stop();
});

test('context refresh cannot restart after close or failed native termination',async()=>{
  const stopping=deferred(),h=harness({stop:()=>stopping.promise});await h.start();
  const prediction=h.request({sessionId:'hint-one',draft:'new',typingContextPrompt:'changed'});
  await new Promise(setImmediate);
  const closing=h.stop();stopping.resolve({ok:true,stopped:true});
  assert.equal((await prediction).ok,false);await closing;
  assert.equal(h.runners[0].runs.length,1);
  const j=harness({stop:async()=>({ok:false,detail:'blocked'})});await j.start();
  assert.equal((await j.request({sessionId:'hint-one',draft:'new',typingContextPrompt:'changed'})).ok,false);
  assert.equal(j.runners[0].runs.length,1);
});

test('private updates preserve prediction identity and never forward setup output',async()=>{
  const updates=[];
  const h=harness({run:async(payload,onChunk)=>{
    onChunk({stream:'typing-hint',requestId:payload.requestId,text:'{"continuation":"mo","corrections":[]}'});
    return {ok:true,output:''};
  }});
  h.event.sender.send=(channel,value)=>updates.push({channel,...value});
  await h.start();assert.equal(updates.length,0);
  await h.request({sessionId:'hint-one',draft:'romanticis',predictionId:'prediction-current'});
  assert.equal(updates.length,1);assert.equal(updates[0].predictionId,'prediction-current');
  assert.equal(updates[0].draft,'romanticis');
  await h.stop();
});
