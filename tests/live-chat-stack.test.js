// Actual main runner -> engine.chat -> native protocol transport -> synthetic
// CLI peers. No provider account/network or current application is touched.
const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createChatRunner} = require('../src/main/chat-run');
const root = path.resolve(__dirname,'..');
const python = path.join(root,'engine','.venv','bin','python');
const driver = String.raw`
import contextlib,sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(sys.argv[1])/'tests'))
from test_live_provider import PEER
from tests.mcp_inject_util import OfflinePeer
from engine.chat import main
provider,mode=sys.argv[2:]
def factory(argv,cwd,timeout_ms=0,extra_env=None):
    # The provider's own environment: Codex reads YAAM's hook from its CODEX_HOME.
    return OfflinePeer([sys.executable,'-u','-c',PEER,provider,mode],cwd,5000,extra_env)
target='engine.permission_rpc.JSONLineProcess' if provider=='openai' else 'engine.permission_clis.JSONLineProcess'
with patch('engine.providers.resolve_binary',return_value=str(Path(sys.argv[1])/'tests/fixtures/fake_llm.py')), \
     patch('engine.mcp_inject.llm_mcp',return_value=contextlib.nullcontext(([],{}))), \
     patch(target,side_effect=factory):
    raise SystemExit(main())
`;

for(const provider of ['claude','grok','openai']) for(const mode of ['idle','active-approval']) {
  test(`${provider}: complete main/engine/native stack respects the user-request boundary in ${mode}`, {timeout:15000,skip:!fs.existsSync(python)}, async t=>{
    const folder=fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMP || os.tmpdir(),'YAAM-live-stack-'));
    fs.mkdirSync(path.join(folder,'chats'));
    fs.writeFileSync(path.join(folder,'chats','current.json'),JSON.stringify({id:'current',messages:[]}));
    const processes=[];
    const runner=createChatRunner({resolvePython:async()=>python,idleTimeoutMs:200,
      spawn:(bin,args,options)=>{const child=spawn(bin,['-u','-c',driver,root,provider,mode],options);processes.push(child);return child;},
      terminateTree:async child=>{if(child.exitCode!=null||child.signalCode)return; const closed=once(child,'close');child.kill('SIGTERM');await closed;}});
    t.after(async()=>{await runner.stopChat();fs.rmSync(folder,{recursive:true,force:true});});
    const payload={provider,model:'synthetic-model',effort:'',permissionMode:'ask',requestId:'first',conversationId:'current',
      cwd:folder,prompt:'FULL HISTORY',sourceText:'initial message',liveSession:true};
    let approval;
    const approved=new Promise(resolve=>{approval=resolve;});
    const chunks=[];
    const first=runner.runChat(payload,chunk=>{chunks.push(chunk);if(chunk.stream==='interaction'&&chunk.interaction.status==='pending')approval(chunk.interaction.id);});
    const followup={...payload,requestId:'second',sourceText:'follow-up only',followupPrompt:'follow-up only',activeRequestId:'first'};
    if(mode==='idle') {
      const initial=await first;
      assert.equal(initial.ok,true,JSON.stringify(initial));
      const continued=await runner.runChat(followup);
      assert.equal(continued.ok,true,JSON.stringify(continued));
      assert.match(initial.output,/answer-1/);assert.match(continued.output,/answer-2/);
      assert.equal(/pid=(\d+)/.exec(initial.output)[1],/pid=(\d+)/.exec(continued.output)[1]);
    } else {
      const interactionId=await approved;
      const receipt=await runner.respondChatInteraction({requestId:'first', interactionId, decision:'deny'});
      assert.equal(receipt.ok,true,JSON.stringify(receipt));
      const result=await first;
      assert.equal(result.ok,true,JSON.stringify(result));
      assert.ok(chunks.some(chunk=>chunk.stream==='interaction'&&chunk.interaction.status==='resolved'));
      assert.ok(chunks.every(chunk=>chunk.requestId==='first'));
    }
    assert.equal(processes.length,1);
    for (const child of processes) {
      if(child.exitCode==null) await once(child,'close');
      assert.equal(child.exitCode,0);
    }
  });
}

// The fixture uses a five-second idle grace and a seven-second host watchdog.
// Both quiet intervals exceed them: this catches a false idle transition that
// fast unit fixtures can miss, without invoking a remote provider account.
const backgroundDriver = String.raw`
import contextlib,json,sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(sys.argv[1])/'tests'))
from test_background_tasks import PEER
from engine.background_tasks import observe_background
from tests.mcp_inject_util import OfflinePeer
from engine.chat import main
assert PEER.count('time.sleep(.12)') == 2
peer = PEER.replace('time.sleep(.12)', 'time.sleep(8)')
def report(kind, **fields):
    # engine.chat captures provider stdout as response chunks; fixture counters
    # must stay outside that capture so they cannot contaminate assistant text.
    print(json.dumps({'type':'fixture_background', 'kind':kind, **fields}), file=sys.__stdout__, flush=True)
class NativePeer(OfflinePeer):
    def __enter__(self):
        result = super().__enter__()
        report('native_started', pid=self.proc.pid)
        return result
    def send(self, value):
        if value.get('type') == 'user':
            report('native_user_input')
        return super().send(value)
def factory(argv,cwd,timeout_ms=0,extra_env=None):
    return NativePeer([sys.executable,'-u','-c',peer,'claude'],cwd,35000,extra_env)
def observe(state,provider,event):
    observe_background(state,provider,event)
    if event.get('subtype') == 'task_notification':
        report('task_notification_received')
with patch('engine.providers.resolve_binary',return_value='/synthetic-cli'), \
     patch('engine.mcp_inject.llm_mcp',return_value=contextlib.nullcontext(([],{}))), \
     patch('engine.background_tasks.observe_background',side_effect=observe), \
     patch('engine.permission_clis.JSONLineProcess',side_effect=factory):
    raise SystemExit(main())
`;

test('claude: full stack retains a background command and autonomous parent reply across real idle deadlines',
  {timeout:40000,skip:!fs.existsSync(python)}, async t => {
    const folder = fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMP || os.tmpdir(), 'YAAM-background-stack-'));
    fs.mkdirSync(path.join(folder, 'chats'));
    fs.writeFileSync(path.join(folder, 'chats', 'current.json'), JSON.stringify({id:'current',messages:[]}));
    const started = performance.now(), processes = [], observations = [], chunks = [], terminations = [];
    let engineClosed;
    const runner = createChatRunner({resolvePython:async()=>python,idleTimeoutMs:5000,
      spawn:(bin,args,options)=>{
        const child = spawn(bin,['-u','-c',backgroundDriver,root],options);
        processes.push(child);
        engineClosed = once(child,'close');
        let buffer = '';
        child.stdout.on('data',data=>{
          buffer += String(data);
          const lines = buffer.split('\n'); buffer = lines.pop();
          for(const line of lines) {
            let event; try { event=JSON.parse(line); } catch { continue; }
            if(event.type === 'fixture_background') observations.push({...event,at:performance.now()-started});
          }
        });
        return child;
      },
      terminateTree:async child=>{
        if(child.exitCode!=null||child.signalCode)return;
        terminations.push(performance.now()-started);
        const closed=once(child,'close');child.kill('SIGTERM');await closed;
      }});
    t.after(async()=>{await runner.stopChat();fs.rmSync(folder,{recursive:true,force:true});});
    const first = await runner.runChat({provider:'claude',model:'synthetic-model',effort:'',permissionMode:'ask',
      requestId:'background-command-owner',conversationId:'current',cwd:folder,
      prompt:'Avvia il comando e comunicami il risultato quando arriva.',sourceText:'Attendi la notifica.',liveSession:true},
      chunk=>chunks.push({...chunk,at:performance.now()-started}));
    const firstAt = performance.now()-started;
    assert.equal(first.ok,true,JSON.stringify(first));
    assert.match(first.output,/Attendo il comando\./);
    assert.doesNotMatch(first.output,/Notifica ricevuta/);
    assert.equal(processes[0].exitCode,null);
    const [code,signal] = await engineClosed;
    const closedAt = performance.now()-started;
    assert.equal(code,0,JSON.stringify({code,signal,first}));
    assert.equal(signal,null);
    assert.equal(processes.length,1,'the engine must not restart');
    assert.equal(observations.filter(event=>event.kind==='native_started').length,1,'one native CLI process');
    assert.equal(observations.filter(event=>event.kind==='native_user_input').length,1,'no follow-up or synthetic wake-up prompt');
    assert.equal(terminations.length,0,'the host watchdog must never stop background work');
    const notification = observations.find(event=>event.kind==='task_notification_received');
    const late = chunks.filter(chunk=>chunk.stream==='stdout'&&chunk.late);
    assert.ok(notification,JSON.stringify(observations));
    assert.ok(late.length,JSON.stringify(chunks));
    assert.ok(late.filter(chunk => chunk.answer).map(chunk => chunk.text).join("").includes("Notifica ricevuta e verificata."));
    assert.ok(late.every(chunk=>chunk.requestId==='background-command-owner'));
    assert.equal(late.map(chunk=>chunk.text).join('').split('Notifica ricevuta e verificata.').length-1,1);
    assert.equal(chunks.some(chunk=>chunk.stream==='subagent'),false);
    const lateAt = late.find(chunk=>chunk.text.includes('Notifica ricevuta e verificata.')).at;
    const idle = chunks.find(chunk=>chunk.stream==='session'&&chunk.status==='idle');
    assert.ok(notification.at-firstAt>=7500,JSON.stringify({firstAt,notification}));
    assert.ok(lateAt-notification.at>=7500,JSON.stringify({lateAt,notification}));
    assert.ok(idle&&idle.at>=lateAt,'idle starts only after the autonomous answer');
    assert.ok(closedAt-idle.at>=4900,JSON.stringify({closedAt,idle}));
    t.diagnostic(JSON.stringify({initialResponseMs:Math.round(firstAt),notificationMs:Math.round(notification.at),
      autonomousResponseMs:Math.round(lateAt),closedMs:Math.round(closedAt),
      idleAfterReplyMs:Math.round(closedAt-idle.at),engineProcesses:processes.length,
      nativeProcesses:observations.filter(event=>event.kind==='native_started').length}));
  });

test('claude: a paused queue retains the native process and resumes on the same CLI',
  {timeout:30000,skip:!fs.existsSync(python)}, async t => {
    const folder=fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMP || os.tmpdir(),'YAAM-live-hold-'));
    fs.mkdirSync(path.join(folder,'chats'));
    fs.writeFileSync(path.join(folder,'chats','current.json'),JSON.stringify({id:'current',messages:[]}));
    const processes=[],terminations=[];
    const runner=createChatRunner({resolvePython:async()=>python,idleTimeoutMs:200,
      spawn:(bin,args,options)=>{const child=spawn(bin,['-u','-c',driver,root,'claude','idle'],options);processes.push(child);return child;},
      terminateTree:async child=>{terminations.push(child.pid);if(child.exitCode!=null||child.signalCode)return; const closed=once(child,'close');child.kill('SIGTERM');await closed;}});
    t.after(async()=>{await runner.stopChat();fs.rmSync(folder,{recursive:true,force:true});});
    const payload={provider:'claude',model:'synthetic-model',effort:'',permissionMode:'ask',requestId:'first',conversationId:'current',
      cwd:folder,prompt:'FULL HISTORY',sourceText:'initial message',liveSession:true};
    const first=await runner.runChat(payload);
    assert.equal(first.ok,true,JSON.stringify(first));
    assert.equal(runner.holdChatSession('current',true).ok,true);
    await new Promise(resolve=>setTimeout(resolve,400));
    assert.equal(processes[0].exitCode,null);
    assert.equal(runner.holdChatSession('current',false).ok,true);
    const continued=await runner.runChat({...payload,requestId:'second',prompt:'FULL HISTORY plus the new question',
      sourceText:'second',followupPrompt:'follow-up only'});
    assert.equal(continued.ok,true,JSON.stringify(continued));
    assert.equal(first.output.split('pid=')[1],continued.output.split('pid=')[1]);
    assert.equal(processes.length,1);
    if(processes[0].exitCode==null) await once(processes[0],'close');
    assert.equal(processes[0].exitCode,0);
    assert.equal(terminations.length,0);
  });
