"""Keep native tools and parent continuations alive after the first answer."""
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
from engine.background_tasks import BackgroundTasks, observe_background
from engine.live_chat import LiveChatSession
from engine.live_provider import next_idle
from engine.permission_rpc import JSONLineProcess, ProcessInterrupted
from engine.subagents import bind_hub


class Transport:
    def __init__(self):
        self.closed = threading.Event()
    def receive_message(self, timeout=0):
        return None


def shell_start():
    return {'type': 'assistant', 'message': {'content': [{'type': 'tool_use', 'id': 'call', 'name': 'Bash',
             'input': {'command': 'run-fixture', 'run_in_background': True}}]}}


def shell_receipt():
    return {'type': 'user', 'message': {'content': [{'type': 'tool_result', 'tool_use_id': 'call',
            'content': 'Command running in background with ID: b0wa6tqfb. Output is being written to: /private/fixture.output. You will be notified when it completes.'}]}}


def notification(status='completed'):
    return {'type': 'system', 'subtype': 'task_notification', 'task_id': 'b0wa6tqfb', 'status': status}


class BackgroundTaskTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
    def tearDown(self):
        runtime.reset()

    def test_claude_shell_receipt_holds_until_notification_and_parent_result(self):
        state, children = {}, []
        bind_hub(state, children.append)
        for event in (shell_start(), shell_receipt(), {'type': 'result'}):
            observe_background(state, 'claude', event)
        tracker = state['background_tasks']
        self.assertEqual(tracker.running, {'b0wa6tqfb'})
        observe_background(state, 'claude', notification())
        self.assertFalse(tracker.running)
        self.assertTrue(tracker.active(), 'notification must reach the model before closing')
        observe_background(state, 'claude', {'type': 'assistant', 'message': {'content': [{'type': 'text', 'text': 'Ricevuto.'}]}})
        self.assertTrue(tracker.active())
        observe_background(state, 'claude', {'type': 'result'})
        self.assertFalse(tracker.active())
        self.assertEqual(children, [])
        self.assertEqual(state['subagents'].sessions, {})

    def test_claude_native_shell_start_without_tool_receipt(self):
        tracker = BackgroundTasks('claude')
        tracker.feed({'type': 'system', 'subtype': 'task_started', 'task_id': 'native-shell', 'task_type': 'local_bash'}, {})
        tracker.feed({'type': 'result'}, {})
        self.assertTrue(tracker.active())
        tracker.feed({'type': 'system', 'subtype': 'task_updated', 'task_id': 'native-shell', 'patch': {'status': 'failed'}}, {})
        self.assertTrue(tracker.active())
        tracker.feed({'type': 'result', 'is_error': True}, {})
        self.assertFalse(tracker.active())

    def test_duplicate_start_or_receipt_never_revives_a_completed_shell(self):
        tracker = BackgroundTasks('claude')
        for event in (shell_start(), shell_receipt(), notification(), {'type': 'result'}, shell_start(), shell_receipt()):
            tracker.feed(event, {})
        self.assertFalse(tracker.running)
        tracker.feed({'type': 'result'}, {})
        self.assertFalse(tracker.active())

    def test_failed_or_foreground_shell_result_does_not_hold_idle(self):
        for failed in (False, True):
            tracker = BackgroundTasks('claude')
            tracker.feed(shell_start(), {})
            tracker.feed({'type': 'user', 'message': {'content': [{'type': 'tool_result', 'tool_use_id': 'call',
                          'is_error': failed, 'content': 'Exit code: 1' if failed else 'done'}]}}, {})
            tracker.feed({'type': 'result'}, {})
            self.assertFalse(tracker.active())

    def test_parent_prose_and_child_tool_output_do_not_invent_background_tasks(self):
        tracker = BackgroundTasks('claude')
        tracker.feed({'type': 'assistant', 'message': {'content': [{'type': 'text', 'text': 'Command running in background with ID: invented'}]}}, {})
        tracker.feed({**shell_start(), 'parent_tool_use_id': 'child'}, {})
        self.assertFalse(tracker.active())
        tracker.feed({'type': 'system', 'subtype': 'task_started', 'task_id': 'child', 'task_type': 'local_agent'}, {})
        self.assertFalse(tracker.active())

    def test_qwen_monitor_running_notifications_do_not_complete_task(self):
        tracker = BackgroundTasks('qwen')
        tracker.feed({'type': 'system', 'subtype': 'task_started', 'data': {'task_id': 'monitor', 'tool_use_id': 'call'}}, {})
        tracker.feed({'type': 'result'}, {})
        tracker.feed({'type': 'system', 'subtype': 'task_notification', 'data': {'task_id': 'monitor', 'status': 'running'}}, {})
        self.assertEqual(tracker.running, {'monitor'})
        tracker.feed({'type': 'result'}, {})
        self.assertTrue(tracker.active())
        tracker.feed({'type': 'system', 'subtype': 'task_notification', 'data': {'task_id': 'monitor', 'status': 'cancelled'}}, {})
        self.assertTrue(tracker.active())
        tracker.feed({'type': 'result'}, {})
        self.assertFalse(tracker.active())

    def test_grok_will_wake_controls_wait_for_parent_and_snapshots_do_not_drop_tasks(self):
        for wake in (False, True):
            tracker = BackgroundTasks('grok')
            state = {'thread_id': 'parent'}
            def emit(update):
                tracker.feed({'method': '_x.ai/session_notification', 'params': {'sessionId': 'parent', 'update': update}}, state)
            emit({'sessionUpdate': 'task_backgrounded', 'tool_call_id': 'call', 'task_id': 'shell'})
            tracker.feed({'id': 'prompt', 'result': {'stopReason': 'end_turn'}}, state)
            emit({'sessionUpdate': 'background_tasks', 'tasks': [], 'truncated': True})
            self.assertTrue(tracker.active())
            emit({'sessionUpdate': 'task_completed', 'task_snapshot': {'task_id': 'shell', 'status': 'completed'}, 'will_wake': wake})
            self.assertEqual(tracker.active(), wake)
            emit({'sessionUpdate': 'turn_completed', 'stop_reason': 'end_turn'})
            self.assertFalse(tracker.active())

    def test_parent_response_longer_than_idle_grace_keeps_pipe_until_result(self):
        clock, events, state = [0.0], [], {}
        for event in (shell_start(), shell_receipt(), {'type': 'result'}):
            observe_background(state, 'claude', event)
        session = LiveChatSession({'requestId': 'parent', 'idleTimeoutMs': 5000}, Transport(), events.append, None)
        schedule = [(60, notification()), (67, {'type': 'assistant'}), (80, {'type': 'result'})]
        class Process:
            _deadline = None
            def poll(self):
                if schedule and clock[0] >= schedule[0][0]:
                    return schedule.pop(0)[1]
        with patch('engine.live_chat.time.monotonic', side_effect=lambda: clock[0]), \
             patch('engine.live_chat.time.sleep', side_effect=lambda seconds: clock.__setitem__(0, clock[0] + seconds)):
            next_idle(session, {'code': 0}, Process(), on_event=lambda event: observe_background(state, 'claude', event), state=state)
        self.assertAlmostEqual(clock[0], 85, delta=.1)
        self.assertEqual([event.get('status') for event in events if event['type'] == 'session'], ['background', 'idle', 'closing'])

    def test_stop_and_eof_release_native_background_without_fabricating_completion(self):
        for stop in (False, True):
            events, state = [], {}
            observe_background(state, 'claude', shell_start())
            session = LiveChatSession({'requestId': 'parent'}, Transport(), events.append, None)
            class Process:
                _eof = not stop
            next_idle(session, {'code': 0}, Process(), on_tick=runtime.request_halt if stop else None, state=state)
            self.assertTrue(state['background_tasks'].running)
            runtime.reset()

    def test_configured_timeout_applies_while_native_work_is_outstanding(self):
        state = {}
        observe_background(state, 'claude', shell_start())
        session = LiveChatSession({'requestId': 'parent'}, Transport(), lambda _: None, None)
        class Process:
            _deadline = None
            timeout_ms = 1
            def check(self):
                if self._deadline is not None and time.monotonic() >= self._deadline:
                    raise ProcessInterrupted('Execution timed out.')
        with self.assertRaises(ProcessInterrupted):
            next_idle(session, {'code': 0}, Process(), state=state)


PEER = r'''
import json, os, sys, threading, time
provider = sys.argv[1]
sid = 'parent'
def emit(event): print(json.dumps(event), flush=True)
def grok(update): emit({'method':'x.ai/session_notification','params':{'sessionId':sid,'update':update}})
def end(identity='YAAM-prompt', late=False):
 text='Notifica ricevuta e verificata.' if late else 'Attendo il comando.'
 if provider in ('claude','qwen'):
  emit({'type':'assistant','message':{'id':'late' if late else 'first','content':[{'type':'text','text':text}]}})
  emit({'type':'result','session_id':sid,'is_error':False,'result':text})
 elif provider=='openai':
  emit({'method':'item/completed','params':{'threadId':sid,'item':{'id':'late' if late else 'first','type':'agentMessage','text':text}}})
  emit({'method':'turn/completed','params':{'threadId':sid,'turn':{'id':'late' if late else 'first','status':'completed'}}})
 elif provider=='grok':
  emit({'method':'session/update','params':{'sessionId':sid,'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':text}}}})
  if late:grok({'sessionUpdate':'turn_completed','prompt_id':'native-wake','stop_reason':'end_turn'})
  else:emit({'id':identity,'result':{'stopReason':'end_turn'}})
 else:emit({'event':'result','result':{'conversation_id':sid,'status':'SUCCESS','response':text}})
def complete():
 time.sleep(.12)
 if provider in ('claude','qwen'):emit({'type':'system','subtype':'task_notification','task_id':'shell','status':'completed'})
 elif provider=='openai':emit({'method':'item/completed','params':{'threadId':sid,'item':{'id':'shell','type':'commandExecution','status':'completed','exitCode':0,'aggregatedOutput':'PASS'}}})
 elif provider=='grok':grok({'sessionUpdate':'task_completed','task_snapshot':{'task_id':'shell','status':'completed'},'will_wake':True})
 else:emit({'event':'step_update','step_update':{'conversation_id':sid,'step_index':1,'step_type':'tool','state':'DONE','tool_info':{'name':'run_command','output':'PASS'}}})
 # Native notification and the awakened model response are distinct. This
 # delay is six times the configured idle grace; the response must survive.
 time.sleep(.12)
 end(late=True)
def start(identity=None):
 if provider in ('claude','qwen'):
  emit({'type':'system','subtype':'task_started','task_id':'shell',**({'task_type':'local_bash'} if provider=='claude' else {})})
 elif provider=='openai':emit({'method':'item/started','params':{'threadId':sid,'item':{'id':'shell','type':'commandExecution','status':'inProgress','command':'fixture'}}})
 elif provider=='grok':grok({'sessionUpdate':'task_backgrounded','tool_call_id':'call','task_id':'shell'})
 else:emit({'event':'step_update','step_update':{'conversation_id':sid,'step_index':1,'step_type':'tool','state':'RUNNING','tool_info':{'name':'run_command','parameters':{'CommandLine':'fixture'}}}})
 end(identity)
 threading.Thread(target=complete,daemon=True).start()
if provider=='antigravity':emit({'event':'init','conversation_id':sid})
for line in sys.stdin:
 event=json.loads(line); method=event.get('method'); identity=event.get('id')
 if provider in ('claude','qwen'):
  if event.get('type')=='control_request':emit({'type':'control_response','response':{'request_id':event['request_id'],'subtype':'success','response':{'session_id':sid}}})
  elif event.get('type')=='user':start()
 elif provider=='openai':
  if method in ('initialize','config/read'):emit({'id':identity,'result':{'config':{}}})
  elif method=='hooks/list':h=os.path.join(os.environ.get('CODEX_HOME',''),'hooks.json');emit({'id':identity,'result':{'data':[{'cwd':os.getcwd(),'hooks':[{'key':h+':pre_tool_use:0:0','sourcePath':h,'currentHash':'sha256:fake','trustStatus':'untrusted'}] if os.path.isfile(h) else []}]}})
  elif method=='config/batchWrite':emit({'id':identity,'result':{'status':'ok'}})
  elif method=='thread/start':emit({'id':identity,'result':{'thread':{'id':sid}}})
  elif method=='turn/start':
   emit({'id':identity,'result':{'turn':{'id':'first'}}})
   start()
 elif provider=='grok':
  if method=='initialize':emit({'id':identity,'result':{'protocolVersion':1}})
  elif method=='session/new':emit({'id':identity,'result':{'sessionId':sid}})
  elif method=='session/prompt':start(identity)
 elif event.get('event')=='user':start()
'''


class NativeBackgroundToolTests(unittest.TestCase):
    def setUp(self): runtime.reset()
    def tearDown(self): runtime.reset()

    def test_five_native_transports_keep_background_command_and_awakened_parent(self):
        from engine.antigravity import run_antigravity_interactive
        from engine.codex_permissions import run_codex_interactive
        from engine.permission_clis import run_claude_interactive, run_grok_interactive
        from engine.qwen import run_qwen_interactive
        adapters={'openai':run_codex_interactive,'claude':run_claude_interactive,'grok':run_grok_interactive,
                  'qwen':run_qwen_interactive,'antigravity':run_antigravity_interactive}
        for provider, run in adapters.items():
            with self.subTest(provider=provider), tempfile.TemporaryDirectory(dir=os.environ.get('YAAM_CHAT_TEMP_DIR')) as temporary:
                events, children, processes = [], [], []
                session=LiveChatSession({'requestId':'parent','idleTimeoutMs':20},Transport(),events.append,None)
                def factory(argv,cwd,timeout_ms=0,extra_env=None):
                    process=JSONLineProcess([sys.executable,'-u','-c',PEER,provider],cwd,2000,extra_env)
                    processes.append(process)
                    return process
                target={'openai':'engine.permission_rpc.JSONLineProcess','antigravity':'engine.permission_rpc.JSONLineProcess',
                        'qwen':'engine.qwen.JSONLineProcess'}.get(provider,'engine.permission_clis.JSONLineProcess')
                output=io.StringIO()
                with patch('engine.providers.resolve_binary',return_value=str(Path(__file__).resolve().parent / "fixtures/fake_llm.py")), \
                     patch('engine.qwen._binary',return_value='/synthetic'), \
                     patch('engine.mcp_inject.llm_mcp',return_value=contextlib.nullcontext(([],{}))), \
                     patch('engine.qwen.qwen_environment',return_value=contextlib.nullcontext(([],{'QWEN_RUNTIME_DIR':str(Path(temporary)/'qwen')}))), \
                     patch('engine.antigravity.isolated_environment',return_value=contextlib.nullcontext({'HOME':temporary})), \
                     patch(target,side_effect=factory), contextlib.redirect_stdout(output):
                    result=run('synthetic','','Run a background command',temporary,on_subagent=children.append,live_session=session)
                self.assertEqual(result['code'],0,result)
                self.assertIn('Notifica ricevuta e verificata.',output.getvalue())
                self.assertEqual(children,[], 'shell tasks must not be rendered as subagents')
                self.assertEqual(len(processes),1)
                self.assertEqual([e.get('status') for e in events if e['type']=='session'],['background','idle','closing'])
                self.assertEqual(len([e for e in events if e['type']=='result']),1)
                self.assertNotIn('Notifica ricevuta',events[0]['result']['output'])


if __name__=='__main__': unittest.main()
