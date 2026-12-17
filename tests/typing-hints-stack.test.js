// The actual IPC -> runner -> Python engine -> five native adapters, with
// synthetic CLI processes only. No provider account or running app is used.
const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {EventEmitter,once} = require('node:events');
const {pathToFileURL} = require('node:url');
const {createChatRunner} = require('../src/main/chat-run');
const {registerTypingHintsIpc} = require('../src/main/typing-hints');
const root = path.resolve(__dirname,'..');
const python = path.join(root,'engine','.venv','bin','python');
const driver=String.raw`
import contextlib,sys,os,json
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(sys.argv[1])/'tests'))
from test_typing_hints import PEER
from engine.permission_rpc import JSONLineProcess
from engine.chat import main
provider,mode=sys.argv[2:]
os.environ['GROK_HOME']=str(Path.cwd()/'synthetic-grok')
def factory(argv,cwd,timeout_ms=0,extra_env=None):
    process = JSONLineProcess([sys.executable,'-u','-c',PEER,provider,mode],cwd,15000)
    original_send = process.send
    def send(event):
        with (Path.cwd()/'sent.jsonl').open('a') as trace:
            trace.write(json.dumps({'enginePid':os.getpid(),'event':event})+'\n')
        original_send(event)
    process.send = send
    return process
target='engine.permission_rpc.JSONLineProcess' if provider in ('openai','antigravity') else 'engine.qwen.JSONLineProcess' if provider=='qwen' else 'engine.permission_clis.JSONLineProcess'
with patch('engine.providers.resolve_binary',return_value='/synthetic-cli'), \
     patch('engine.qwen.qwen_environment',return_value=contextlib.nullcontext(([],{}))), \
     patch('engine.antigravity.isolated_environment',side_effect=lambda *a,**k:contextlib.nullcontext({'HOME':str(Path.cwd())})), \
     patch('engine.mcp_inject.llm_mcp',side_effect=AssertionError('Hints cannot launch MCPs')), \
     patch('engine.provider_sessions.try_save_provider_session',side_effect=AssertionError('Must not save hint sessions')), \
     patch(target,side_effect=factory):
    raise SystemExit(main())
`;
for(const provider of ['claude','grok','openai','qwen','antigravity']) for(const mode of ['text','structured','timeout']) {
  test(`${provider} ${mode}: persistent hints and private updates before final result`,{timeout:25000},async t=>{
    const folder=fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMP || os.tmpdir(),'YAAM-hint-stack-'));
    fs.mkdirSync(path.join(folder,'chats'));
    fs.writeFileSync(path.join(folder,'chats','current.json'),JSON.stringify({id:'current',messages:[]}));
    const handlers=new Map(),processes=[],updates=[];
    const settings={typingHints:{enabled:true,provider,model:'hint-model',effort:'low'},connectors:{[provider]:'connected'}};
    if(mode==='timeout') settings.typingHints.timeoutMinutes=0.04;
    const page=path.join(root,'src','renderer','project.html');
    const sender=Object.assign(new EventEmitter(),{id:1,mainFrame:{url:pathToFileURL(page).href},isDestroyed:()=>false,
      send:(channel,update)=>{assert.equal(channel,'typing-hints:update');updates.push({time:Date.now(),...update});}});
    const event={sender,senderFrame:sender.mainFrame};
    const ipc=registerTypingHintsIpc({ipcMain:{handle:(key,handler)=>handlers.set(key,handler)},projectPage:page,
      getProjectRoot:()=>folder,getSettings:()=>settings,
      listProviderModels:async()=>({ok:true,models:[{id:'hint-model',efforts:['low']}]}),
      createRunner:()=>createChatRunner({resolvePython:async()=>python,
        spawn:(bin,args,options)=>{const child=spawn(bin,['-u','-c',driver,root,provider,mode],options);processes.push(child);return child;},
        terminateTree:async child=>{if(child.exitCode!=null||child.signalCode)return;const closed=once(child,'close');child.kill('SIGTERM');await closed;}})});
    t.after(async()=>{await ipc.stopAll();fs.rmSync(folder,{recursive:true,force:true});});
    // The test clock starts at the last edit. Simulate typing through a
    // potentially slow cold start so a busy CI machine does not turn the
    // native process shutdown test into an unrelated setup-expiry test.
    const type=()=>handlers.get('typing-hints:activity')(event,{sessionId:'hints-one'});
    const typing=mode==='timeout' ? setInterval(type,400) : null;
    t.after(()=>clearInterval(typing));
    const start=await handlers.get('typing-hints:start')(event,{sessionId:'hints-one',conversationId:'current',
      provider:'different-chat-provider',model:'different-chat-model',prompt:'FULL HISTORY',sourceText:'initial draft',draft:'initial draft'});
    assert.equal(start.ok,true,JSON.stringify(start));
    const tracePath=path.join(folder,'sent.jsonl');
    assert.ok(!fs.existsSync(tracePath) || !fs.readFileSync(tracePath,'utf8').includes('FULL HISTORY'),
      'opening the chat initializes the process without submitting a turn');
    const first=await handlers.get('typing-hints:request')(event,{sessionId:'hints-one',draft:'my unsent draft',reuseContext:true});
    assert.equal(first.ok,true,JSON.stringify(first));
    if(mode==='timeout') {
      const nativePid=Number(JSON.parse(first.text).continuation.match(/pid=(\d+)/)[1]);
      assert.notEqual(nativePid,processes[0].pid);
      // A real input event extends the host deadline. Neither setup completion
      // nor a prediction result can do so; actual native children must exit.
      clearInterval(typing);
      const lastTypedAt=Date.now();
      assert.equal((await type()).ok,true);
      await new Promise(resolve=>setTimeout(resolve,2700));
      const expired=updates.filter(x=>x.sessionEnded);
      assert.equal(expired.length,1,'renderer notified of idle expiry exactly once');
      assert.ok(expired[0].time-lastTypedAt>=2400,'expired only after the configured inactivity interval');
      // The expiry event precedes the asynchronous process-tree shutdown.
      // Keep the notification deadline and check both PIDs after close.
      const engine=processes[0];
      if(engine.exitCode===null && engine.signalCode===null)
        await once(engine,'close',{signal:AbortSignal.timeout(5000)});
      assert.ok(engine.exitCode!==null || engine.signalCode!==null,'engine stopped');
      assert.throws(()=>process.kill(nativePid,0),{code:'ESRCH'},'native CLI stopped');
      assert.equal((await handlers.get('typing-hints:request')(event,{sessionId:'hints-one',draft:'late'})).sessionEnded,true);
      return;
    }
    if(mode==='text') {assert.match(JSON.parse(first.text).continuation,/^ more words pid=\d+$/);assert.equal(updates.length,1);}
    else {
      assert.equal(JSON.parse(first.text).continuation,'mo');assert.equal(updates.length,1);
      assert.equal(updates[0].sessionId,'hints-one');assert.equal(updates[0].draft,'my unsent draft');
      assert.equal(updates[0].text,first.text);assert.ok(Date.now()-updates[0].time>=140,'JSON update arrives before native result');
    }
    await new Promise(resolve=>setTimeout(resolve,mode==='text'?5500:10));
    assert.equal(processes[0].exitCode,null,'hints remain idle until explicit close');
    const next=await handlers.get('typing-hints:request')(event,{sessionId:'hints-one',draft:'a different draft'});
    assert.equal(next.ok,true,JSON.stringify(next));assert.equal(next.text,first.text,'same native provider PID');
    assert.equal(processes.length,1,'same engine process');
    if(mode==='structured') {
      const refreshed=await handlers.get('typing-hints:request')(event,{
        sessionId:'hints-one',predictionId:'fresh-context-prediction',draft:'a different draft',
        prompt:'FULL HISTORY replacement plus current draft',
        typingContextPrompt:'FULL HISTORY CURRENT_TOPIC_ORCHIDS; previous topic superseded; QUOTED_REQUIREMENT',
        subagentSummaries:[{id:'child-context',title:'Inspect current topic',status:'completed',result:'SUBAGENT_RESULT_READY'}],
        attachments:[{name:'current.txt',path:path.join(folder,'current.txt')}],
        kb:[{kind:'file',name:'selected-context',path:'selected-context.txt'}],historyVersion:7,
        input:'a different draft',sourceText:'a different draft',
      });
      assert.equal(refreshed.ok,true,JSON.stringify(refreshed));
      assert.equal(processes.length,2,'new native session for changed context, same renderer session');
      assert.ok(processes[0].exitCode!==null || processes[0].signalCode!==null);
      assert.equal(updates.at(-1).predictionId,'fresh-context-prediction');
      const warm=await handlers.get('typing-hints:request')(event,{sessionId:'hints-one',draft:'follow through',reuseContext:true});
      assert.equal(warm.ok,true,JSON.stringify(warm));
      assert.equal(processes.length,2,'unchanged context stays on the replacement process');
      const trace=fs.readFileSync(tracePath,'utf8').trim().split('\n').map(JSON.parse);
      const serialized=trace.map(line=>JSON.stringify(line.event));
      const setupIndex=serialized.findIndex(line=>line.includes('CURRENT_TOPIC_ORCHIDS'));
      assert.ok(setupIndex>=0,'replacement conversation reaches the provider');
      for(const marker of ['QUOTED_REQUIREMENT','SUBAGENT_RESULT_READY','selected-context.txt','current.txt'])
        assert.ok(serialized[setupIndex].includes(marker),marker);
      assert.ok(!serialized[setupIndex].includes('[YAAM chat messaging]'),'no operational messaging policy');
      assert.ok(serialized[setupIndex].includes('a different draft'),'first draft and history share one turn');
      const followup=serialized.slice(setupIndex+1).find(line=>line.includes('unsent draft'));
      assert.ok(followup?.includes('follow through'));
      assert.ok(!followup.includes('CURRENT_TOPIC_ORCHIDS'),'warm requests do not duplicate the full snapshot');
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder,'chats','current.json'),'utf8')),{id:'current',messages:[]});
    await handlers.get('typing-hints:stop')(event,{sessionId:'hints-one'});
    assert.ok(processes[0].exitCode!==null || processes[0].signalCode!==null);
  });
}
