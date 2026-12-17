"""A parent answer must not tear down native children still doing their task."""
import contextlib
import io
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from engine import runtime
from engine.live_chat import LiveChatSession
from engine.live_provider import next_idle
from engine.permission_rpc import JSONLineProcess
from engine.subagents import SubagentHub, finish_hub
from engine.subagent_name_mcp import naming_scope, current_bridge


class Transport:
    def __init__(self):
        self.closed = threading.Event()

    def receive_message(self, timeout=0):
        return None


class BackgroundSubagentTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.events = []
        self.transport = Transport()
        self.session = LiveChatSession({"requestId": "parent"}, self.transport, self.events.append, None)

    def tearDown(self):
        runtime.reset()

    def test_idle_grace_starts_when_the_delayed_child_is_verified(self):
        clock = [0.0]
        hub = SubagentHub()
        child = hub.ensure("child", prompt="Wait 60 seconds and say hello")
        observed = []
        class Process:
            _deadline = 1.0
            def poll(self):
                if clock[0] > 400:
                    raise AssertionError("Parent did not release the verified child within the idle period")
                observed.append(clock[0])
                if clock[0] >= 60 and child.status == "running":
                    hub.complete(child.id, output="Ciao!")
                if clock[0] >= 65 and child.status == "completed":
                    child.resolution = {"summary": "Il padre ha letto Ciao e verificato il completamento",
                                        "source": "llm", "resolvedAt": "2026-10-04T16:00:00Z", "previousStatus": "completed"}
                return None
        process = Process()
        def sleep(seconds):
            clock[0] += seconds
        with patch("engine.live_chat.time.monotonic", side_effect=lambda: clock[0]), \
             patch("engine.live_chat.time.sleep", side_effect=sleep):
            self.assertIsNone(next_idle(self.session, {"code": 0}, process, state={"subagents": hub}))
        expiry = 65 + self.session.idle_seconds
        self.assertGreaterEqual(clock[0], expiry)
        self.assertLess(clock[0], expiry + .05)
        self.assertIsNone(process._deadline)
        self.assertEqual(child.status, "completed")
        self.assertEqual(child.transcript.answer_text(), "Ciao!")
        self.assertGreater(len(observed), 3000)
        self.assertEqual([e.get("status") for e in self.events if e["type"] == "session"],
                         ["background", "idle", "closing"])
        self.assertEqual(sum(e["type"] == "result" for e in self.events), 1)
        self.assertEqual(self.events[1]["idleTimeoutMs"], 0)

    def test_resolved_native_child_still_keeps_session_alive(self):
        hub = SubagentHub()
        child = hub.ensure("child", prompt="Still working")
        child.resolution = {"summary": "Parent completed the assignment", "source": "llm",
                            "resolvedAt": "2026-10-04T16:00:00Z", "previousStatus": "running"}
        self.assertEqual(child.snapshot()["status"], "completed")
        self.assertTrue(hub.has_running())
        hub.complete("child")
        self.assertFalse(hub.has_running())

    def test_empty_spawn_wrapper_does_not_hold_native_session_forever(self):
        hub = SubagentHub()
        hub.spawn("empty-wrapper", "spawn_agent", {})
        self.assertFalse(hub.has_running())

    def test_stop_while_background_child_waits(self):
        hub = SubagentHub()
        hub.ensure("child", prompt="Wait")
        def stop():
            runtime.request_halt()
        self.assertIsNone(next_idle(self.session, {"code": 0}, object(), on_tick=stop,
                                    state={"subagents": hub}))
        finish_hub({"subagents": hub})
        self.assertEqual(hub.sessions["child"].status, "waiting")

    def test_provider_eof_does_not_wait_forever_for_running_child(self):
        hub = SubagentHub()
        hub.ensure("child", prompt="Wait")
        class Process:
            _eof = True
        from engine.errors import EngineError
        with self.assertRaisesRegex(EngineError, "new user message"):
            next_idle(self.session, {"code": 0}, Process(), state={"subagents": hub})

    def test_host_close_while_background_child_waits(self):
        hub = SubagentHub()
        hub.ensure("child", prompt="Wait")
        self.transport.closed.set()
        self.assertIsNone(next_idle(self.session, {"code": 0}, object(), state={"subagents": hub}))
        self.assertEqual(self.events[-1]["status"], "closing")


PEER = r'''
import json, os, pathlib, re, sys, threading, time, urllib.request
provider, delay = sys.argv[1], float(sys.argv[2])
sid, child = 'synthetic-parent', 'synthetic-child'
event_count = 0
def emit(event):
 global event_count
 if event.get('type')=='result':
  event_count+=1
  event['uuid']='result-'+str(event_count)
 if event.get('method')=='turn/completed' and event.get('params',{}).get('threadId')==sid:
  event_count+=1
  event['params']['turn']['id']='parent-result-'+str(event_count)
 print(json.dumps(event), flush=True)
def child_end():
 time.sleep(delay)
 if provider == 'openai':
  emit({'method':'turn/completed','params':{'threadId':child,'turn':{'id':'child-turn','status':'completed','items':[{'id':'child-answer','type':'agentMessage','text':'Ciao!'}]}}})
 elif provider in ('claude', 'qwen'):
  if provider == 'qwen':
   project=re.sub(r'[^a-zA-Z0-9]', '-', str(pathlib.Path.cwd().resolve()))
   file=pathlib.Path(os.environ['QWEN_RUNTIME_DIR'])/'projects'/project/'subagents'/sid/('agent-'+child+'.jsonl')
   file.parent.mkdir(parents=True,exist_ok=True)
   file.write_text(json.dumps({'sessionId':sid,'agentId':child,'isSidechain':True,'type':'assistant','message':{'parts':[{'text':'Ciao!'}]}})+'\n')
   emit({'type':'system','subtype':'task_notification','data':{'task_id':child,'tool_use_id':child,'status':'completed'}})
   # Qwen delivers this native notification by starting a new parent turn.
   emit({'type':'assistant','message':{'id':'notification-response','content':[{'type':'text','text':'Ho ricevuto il risultato.'}]}})
   emit({'type':'result','session_id':sid,'is_error':False,'result':'Ho ricevuto il risultato.'})
  else:
   emit({'type':'assistant','parent_tool_use_id':child,'message':{'id':'child-answer','content':[{'type':'text','text':'Ciao!'}]}})
   emit({'type':'user','message':{'content':[{'type':'tool_result','tool_use_id':child,'content':'Ciao!'}]}})
   emit({'type':'system','subtype':'task_notification','task_id':child,'tool_use_id':child,'status':'completed','result':'Ciao!'})
 elif provider == 'grok':
  emit({'method':'session/update','params':{'sessionId':child,'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'Ciao!'}}}})
  emit({'method':'session/update','params':{'sessionId':sid,'update':{'sessionUpdate':'tool_call_update','toolCallId':child,'toolName':'spawn_subagent','status':'completed','rawOutput':{'session_id':child,'text':'Ciao!'}}}})
 else:
  emit({'event':'result','result':{'conversation_id':child,'status':'SUCCESS','response':'Ciao!'}})
def answer(identity=None, text=''):
 if '[YAAM subagent state changes]' in text:
  changes=json.loads(text.split('\n')[1])
  if any(row.get('status')=='waiting' for row in changes):
   def bridge_call(path,payload):
    request=urllib.request.Request(os.environ['YAAM_SUBAGENT_NAME_URL'].rsplit('/',1)[0]+path,data=json.dumps(payload).encode(),headers={'Authorization':'Bearer '+os.environ['YAAM_SUBAGENT_NAME_TOKEN'],'Content-Type':'application/json'})
    return json.load(urllib.request.urlopen(request,timeout=3))
   record=bridge_call('/read',{'agent_id':child})
   assert 'Ciao!' in json.dumps(record),record
   bridge_call('/resolve',{'agent_id':child,'result_summary':'Il padre ha letto Ciao e verificato il risultato completo.'})
  if provider=='openai':emit({'method':'turn/completed','params':{'threadId':sid,'turn':{'id':'review-turn','status':'completed'}}})
  elif provider in ('claude','qwen'):
   emit({'type':'assistant','message':{'id':'review-'+str(event_count),'content':[{'type':'text','text':'Parent verified'}]}})
   emit({'type':'result','session_id':sid,'is_error':False,'result':'Parent verified'})
  elif provider=='grok':emit({'id':identity,'result':{'stopReason':'end_turn'}})
  else:emit({'event':'result','result':{'conversation_id':sid,'status':'SUCCESS','response':'Parent verified'}})
  return
 if provider == 'openai':
  emit({'method':'thread/started','params':{'thread':{'id':child,'source':{'subAgent':{'thread_spawn':{'agent_path':'/root/saluta','message':'Wait then say hello'}}}}}})
  emit({'method':'item/completed','params':{'threadId':sid,'item':{'id':'parent-answer','type':'agentMessage','text':'Started child'}}})
  emit({'method':'turn/completed','params':{'threadId':sid,'turn':{'id':'parent-turn','status':'completed'}}})
 elif provider in ('claude','qwen'):
  emit({'type':'assistant','message':{'id':'spawn','content':[{'type':'tool_use','id':child,'name':'Agent','input':{'description':'Say hello later','prompt':'Wait then say hello','run_in_background':True}}]}})
  emit({'type':'assistant','message':{'id':'parent-answer','content':[{'type':'text','text':'Started child'}]}})
  emit({'type':'result','session_id':sid,'is_error':False,'result':'Started child'})
 elif provider == 'grok':
  emit({'method':'session/update','params':{'sessionId':sid,'update':{'sessionUpdate':'tool_call','toolCallId':child,'toolName':'spawn_subagent','rawInput':{'description':'Say hello later','prompt':'Wait then say hello'}}}})
  emit({'method':'session/update','params':{'sessionId':sid,'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'Started child'}}}})
  emit({'id':identity,'result':{'stopReason':'end_turn'}})
 else:
  emit({'event':'step_update','step_update':{'conversation_id':sid,'subagent_info':{'subagents':[{'conversation_id':child,'role':'Say hello later','prompt':'Wait then say hello'}]}}})
  emit({'event':'result','result':{'conversation_id':sid,'status':'SUCCESS','response':'Started child'}})
 threading.Thread(target=child_end, daemon=True).start()
if provider == 'antigravity':
 emit({'event':'init','conversation_id':sid})
for line in sys.stdin:
 event=json.loads(line); method=event.get('method'); identity=event.get('id')
 if provider == 'openai':
  if method in ('initialize','config/read'):emit({'id':identity,'result':{'config':{}}})
  elif method=='hooks/list':h=os.path.join(os.environ.get('CODEX_HOME',''),'hooks.json');emit({'id':identity,'result':{'data':[{'cwd':os.getcwd(),'hooks':[{'key':h+':pre_tool_use:0:0','sourcePath':h,'currentHash':'sha256:fake','trustStatus':'untrusted'}] if os.path.isfile(h) else []}]}})
  elif method=='config/batchWrite':emit({'id':identity,'result':{'status':'ok'}})
  elif method=='thread/start':emit({'id':identity,'result':{'thread':{'id':sid}}})
  elif method=='turn/start':
   emit({'id':identity,'result':{'turn':{'id':'parent-turn'}}})
   answer(text='\n'.join(p.get('text','') for p in event['params'].get('input',[])))
 elif provider in ('claude','qwen'):
  if event.get('type')=='control_request':
   body={'session_id':sid} if event['request']['subtype']=='initialize' else {'totalTokens':100,'contextWindowSize':1000000,'isEstimated':False}
   emit({'type':'control_response','response':{'request_id':event['request_id'],'subtype':'success','response':body}})
  elif event.get('type')=='user':answer(text=event['message']['content'])
 elif provider=='grok':
  if method=='initialize':emit({'id':identity,'result':{'protocolVersion':1}})
  elif method=='session/new':emit({'id':identity,'result':{'sessionId':sid}})
  elif method=='session/prompt':answer(identity,text='\n'.join(p.get('text','') for p in event['params'].get('prompt',[])))
 elif event.get('event')=='user':answer(text=event['message']['content'])
'''


class NativeBackgroundTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()

    def tearDown(self):
        runtime.reset()

    def test_claude_native_task_started_reaches_idle_before_delayed_child_completion(self):
        # A native task_started populates the transport's pending set as well
        # as the hub. Neither may stop next_idle from owning background work;
        # this peer deliberately emits no second parent result after the child.
        needle = "elif provider in ('claude','qwen'):\n  emit"
        addition = ("elif provider in ('claude','qwen'):\n"
                    "  if provider == 'claude':emit({'type':'system','subtype':'task_started',"
                    "'task_id':child,'tool_use_id':child,'task_type':'local_agent',"
                    "'description':'Say hello later'})\n  emit")
        self.assertIn(needle, PEER)
        with patch(__name__ + '.PEER', PEER.replace(needle, addition, 1)), \
                patch.dict(os.environ, {'YAAM_BACKGROUND_TEST_PROVIDER': 'claude'}):
            self.test_all_provider_adapters_keep_native_pipe_until_delayed_child_result()

    def test_all_provider_adapters_keep_native_pipe_until_delayed_child_result(self):
        from engine.antigravity import run_antigravity_interactive
        from engine.codex_permissions import run_codex_interactive
        from engine.permission_clis import run_claude_interactive, run_grok_interactive
        from engine.qwen import run_qwen_interactive
        adapters = {'openai': run_codex_interactive, 'claude': run_claude_interactive,
                    'grok': run_grok_interactive, 'qwen': run_qwen_interactive,
                    'antigravity': run_antigravity_interactive}
        selected = os.environ.get('YAAM_BACKGROUND_TEST_PROVIDER')
        delay = float(os.environ.get('YAAM_BACKGROUND_TEST_DELAY', '0.18'))
        for provider, run in adapters.items():
            if selected and selected != provider:
                continue
            with self.subTest(provider=provider), tempfile.TemporaryDirectory(dir=os.environ.get('YAAM_CHAT_TEMP_DIR')) as temporary, naming_scope() as bridge:
                events, children, processes = [], [], []
                session = LiveChatSession({'requestId': 'parent', 'idleTimeoutMs': 20}, Transport(), events.append, None)
                def factory(argv, cwd, timeout_ms=0, extra_env=None):
                    process = JSONLineProcess([sys.executable, '-u', '-c', PEER, provider, str(delay)], cwd, 10000,
                                              {**(extra_env or {}), **bridge.spec()['env']})
                    processes.append(process)
                    return process
                target = {'openai': 'engine.permission_rpc.JSONLineProcess',
                          'antigravity': 'engine.permission_rpc.JSONLineProcess',
                          'qwen': 'engine.qwen.JSONLineProcess'}.get(provider, 'engine.permission_clis.JSONLineProcess')
                with patch('engine.providers.resolve_binary', return_value=str(Path(__file__).resolve().parent / "fixtures/fake_llm.py")), \
                     patch('engine.qwen._binary', return_value='/synthetic-provider'), \
                     patch('engine.mcp_inject.llm_mcp', return_value=contextlib.nullcontext(([], {}))), \
                     patch('engine.qwen.qwen_environment', return_value=contextlib.nullcontext(([], {'QWEN_RUNTIME_DIR': str(Path(temporary) / 'qwen-runtime')}))), \
                     patch('engine.antigravity.isolated_environment', return_value=contextlib.nullcontext({'HOME': temporary})), \
                     patch(target, side_effect=factory), contextlib.redirect_stdout(io.StringIO()):
                    started = time.monotonic()
                    guard = threading.Timer(delay + 3, session.interactions.closed.set)
                    guard.start()
                    try:
                        result = run('synthetic-model', '', 'Start a child', temporary,
                                     on_subagent=children.append, live_session=session, permission_mode='ask')
                    finally:
                        guard.cancel()
                self.assertEqual(result['code'], 0, result)
                self.assertGreaterEqual(time.monotonic() - started, delay)
                self.assertEqual(len(processes), 1)
                self.assertIsNotNone(processes[0].proc.poll())
                completed = [child for child in children if child['status'] == 'completed']
                self.assertTrue(completed, children)
                self.assertEqual(completed[-1]['answerText'], 'Ciao!')
                self.assertTrue(completed[-1].get('resolution'))
                self.assertFalse(bridge.has_unresolved())
                self.assertNotIn('failed', [child['status'] for child in children])
                statuses = [e.get('status') for e in events if e['type'] == 'session']
                self.assertIn('background', statuses)
                self.assertEqual(statuses[-1], 'closing')
                result_events = [e for e in events if e['type'] == 'result']
                self.assertGreaterEqual(len(result_events), 2)
                self.assertNotIn('Ciao!', result_events[0]['result']['output'])


if __name__ == '__main__':
    unittest.main()
