// Actual main runner -> Python chat pipeline -> synthetic native transport peers.
// TUI selection/argv are checked; its events are simulated over NDJSON, not a PTY.
// Only synthetic files/processes; provider accounts and the running app are untouched.
const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createChatRunner} = require('../src/main/chat-run');
const root = path.resolve(__dirname, '..');
const python = path.join(root, 'engine', '.venv', 'bin', 'python');
const driver = String.raw`
import contextlib,sys
from unittest.mock import patch
from tests.mcp_inject_util import OfflinePeer
from engine import antigravity_tui  # Load the real base class before patching it.
from engine.chat import main
from engine import qwen,antigravity
provider,mode=sys.argv[1:]
PEER=r'''
import json,os,sys,threading
provider,mode=sys.argv[1:]
turn=0
pending=None
sid='synthetic-single-session'
lock=threading.Lock()
def emit(v):
 with lock: print(json.dumps(v),flush=True)
def done(failed=False):
 text='answer-%d pid=%d'%(turn,os.getpid())
 if provider=='qwen':
  if not failed: emit({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':sid,'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':text}}}})
  emit({'jsonrpc':'2.0','id':pending,'result':{'stopReason':'cancelled' if failed else 'end_turn'}})
 else:
  emit({'event':'step_update','step_update':{'conversation_id':sid,'step_index':turn*10+1,'state':'DONE','step_type':'agent_response','text_delta':text}})
  emit({'event':'result','result':{'conversation_id':sid,'status':'SUCCESS','response':text}})
for line in sys.stdin:
 e=json.loads(line)
 if e.get('method')=='initialize':
  emit({'jsonrpc':'2.0','id':e['id'],'result':{'protocolVersion':1}})
 elif e.get('method')=='session/new':
  emit({'jsonrpc':'2.0','id':e['id'],'result':{'sessionId':sid,'modes':{'currentModeId':'default'}}})
 elif e.get('method')=='qwen/status/session/context_usage':
  emit({'jsonrpc':'2.0','id':e['id'],'result':{'sessionId':sid,'usage':{'totalTokens':100+turn,'contextWindowSize':1000000,'isEstimated':False}}})
 elif e.get('method')=='session/cancel':
  emit({'jsonrpc':'2.0','id':e['id'],'result':{}})
  done(True)
 elif e.get('type')=='control_request':
  request=e['request']; kind=request['subtype']
  body={'subtype':kind,'session_id':sid}
  if kind=='get_context_usage': body.update(totalTokens=100+turn,contextWindowSize=1000000,isEstimated=False)
  emit({'type':'control_response','response':{'request_id':e['request_id'],'subtype':'success','response':body}})
  if kind=='interrupt': done(True)
 elif e.get('method')=='session/prompt' or e.get('type')=='user' or e.get('event')=='user':
  if e.get('method')=='session/prompt':
   pending=e['id']
   assert e['params']['sessionId']==sid
   e={'message':{'content':e['params']['prompt'][0]['text']}}
  turn+=1
  if turn>1:
   assert 'follow-up only' in e['message']['content']
   assert 'FULL HISTORY' not in e['message']['content']
  if provider=='antigravity':emit({'event':'init','conversation_id':sid,'init':{}})
  if mode=='active' and turn==1:
   if provider=='qwen': emit({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':sid,'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'working'}}}})
   else:
    emit({'event':'step_update','step_update':{'conversation_id':sid,'step_index':0,'state':'RUNNING','step_type':'agent_response','text_delta':'working'}})
    threading.Timer(.4,done).start()
  else:done()
'''
launches=[]
def factory(argv,cwd,timeout_ms=0,extra_env=None,*,on_interaction=None,transport='json'):
 if provider=='qwen':
  assert transport=='json', (transport,argv)
  assert '--acp' in argv and '--input-format' not in argv
 else:
  assert transport=='tui', 'Scoped live Antigravity must select the TUI constructor: '+repr(argv)
  assert '--input-format' not in argv and '--output-format' not in argv, argv
  assert '--conversation' not in argv, 'This fixture must preserve the first native process'
  assert argv[argv.index('--model')+1]=='native-model', argv
  assert '--effort' not in argv, argv
  assert callable(on_interaction), 'TUI must receive the host interaction callback'
 launches.append(transport)
 process=OfflinePeer([sys.executable,'-u','-c',PEER,provider,mode],cwd,5000)
 if transport=='tui': process.transport='tui'
 return process
def tui_factory(argv,cwd,timeout_ms=0,extra_env=None,*,on_interaction=None):
 return factory(argv,cwd,timeout_ms,extra_env,on_interaction=on_interaction,transport='tui')
target='engine.qwen.JSONLineProcess' if provider=='qwen' else 'engine.permission_rpc.JSONLineProcess'
with patch('engine.providers.resolve_binary',return_value='/synthetic-cli'), \
     patch('engine.qwen.qwen_environment',return_value=contextlib.nullcontext(([],{}))), \
     patch('engine.antigravity.isolated_environment',side_effect=lambda *a,**k:contextlib.nullcontext({'HOME':'.'})), \
     patch('engine.mcp_inject.llm_mcp',return_value=contextlib.nullcontext(([],{}))), \
     patch('engine.antigravity_tui.AGYTUIProcess',side_effect=tui_factory), \
     patch(target,side_effect=factory):
 code=main()
 assert launches==(['tui'] if provider=='antigravity' else ['json']), launches
 raise SystemExit(code)
`;

for (const provider of ['qwen', 'antigravity']) for (const mode of ['idle', 'active']) {
  test(`${provider}: complete live stack ${mode} preserves process and context`, {timeout:15000, skip:!fs.existsSync(python)}, async t => {
    const folder = fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMP || os.tmpdir(), 'YAAM-new-provider-stack-'));
    fs.mkdirSync(path.join(folder, 'chats'));
    fs.writeFileSync(path.join(folder, 'chats', 'current.json'), JSON.stringify({id:'current', messages:[]}));
    const children=[];
    const runner=createChatRunner({resolvePython:async()=>python,idleTimeoutMs:200,
      spawn:(bin,args,options)=>{const child=spawn(bin,['-u','-c',driver,provider,mode],options);children.push(child);return child;},
      terminateTree:async child=>{if(child.exitCode!=null||child.signalCode)return;const closed=once(child,'close');child.kill('SIGTERM');await closed;}});
    t.after(async()=>{await runner.stopChat();fs.rmSync(folder,{recursive:true,force:true});});
    const payload={provider,model:'native-model',effort:'default',permissionMode:'ask',requestId:'first',conversationId:'current',
      cwd:folder,prompt:'FULL HISTORY',sourceText:'initial message',liveSession:true};
    let signal;
    const working=new Promise(resolve=>{signal=resolve;});
    const chunks=[];
    const first=runner.runChat(payload,chunk=>{chunks.push(chunk);if(String(chunk.text||'').includes('working'))signal();});
    const followup={...payload,requestId:'second',sourceText:'follow-up only',followupPrompt:'follow-up only',activeRequestId:'first'};
    if(mode==='active') {
      await Promise.race([working, first.then(result => {
        assert.fail('The first response ended before the working event: ' + JSON.stringify(result));
      })]);
      const ack=await runner.followupChat(followup);
      if(provider==='qwen') {
        assert.equal(ack.accepted,true,JSON.stringify(ack));
        const result=await first;
        assert.equal(result.ok,true,JSON.stringify(result));
        assert.match(result.output,/answer-2/);
        assert.doesNotMatch(result.output,/Interrupted/);
      } else {
        assert.equal(ack.accepted,false,JSON.stringify(ack));
        const initial=await first;
        assert.equal(initial.ok,true,JSON.stringify(initial));
        // The rejected active delivery remains queued and is sent only once.
        const next=await runner.runChat({...followup,requestId:'queued-second'});
        assert.equal(next.ok,true,JSON.stringify(next));
        assert.match(next.output,/answer-2/);
        assert.equal(/pid=(\d+)/.exec(initial.output)[1],/pid=(\d+)/.exec(next.output)[1]);
      }
    } else {
      const initial=await first;
      assert.equal(initial.ok,true,JSON.stringify(initial));
      const next=await runner.runChat(followup);
      assert.equal(next.ok,true,JSON.stringify(next));
      assert.match(initial.output,/answer-1/);
      assert.match(next.output,/answer-2/);
      assert.equal(/pid=(\d+)/.exec(initial.output)[1],/pid=(\d+)/.exec(next.output)[1]);
    }
    assert.equal(children.length,1);
    if(children[0].exitCode==null)await once(children[0],'close');
    assert.equal(children[0].exitCode,0);
  });
}
