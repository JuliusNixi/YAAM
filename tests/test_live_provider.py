"""Real stdio peers verify follow-ups reuse a single process and native session."""
import contextlib
import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine import runtime
from engine.codex_permissions import run_codex_interactive
from engine.permission_clis import run_claude_interactive, run_grok_interactive
from engine.permission_rpc import JSONLineProcess
from engine.chat import main as chat_main


PEER = r'''
import json, os, sys, urllib.request
provider, mode = sys.argv[1:3]
turn = 0
waiting = None
sid = "one-native-session"
def emit(value):
 print(json.dumps(value), flush=True)
def input_text(e):
 text='\n'.join(part.get('text','') for part in e['params'].get('input',[]))
 assert len(text)<=1048576, 'native input too large'
 if '[YAAM complete input]' in text:
  import hashlib
  ref=json.loads(text.rsplit('\n',1)[1])
  with open(ref['path'],'rb') as source: data=source.read()
  assert hashlib.sha256(data).hexdigest()==ref['sha256']
  text=data.decode('utf-8')
 return text
def done(identity):
 text = "answer-%d pid=%d" % (turn, os.getpid())
 if provider == "openai":
  emit({"method":"item/completed","params":{"threadId":sid,"item":{"id":"a%d"%turn,"type":"agentMessage","text":text}}})
  emit({"method":"turn/completed","params":{"threadId":sid,"turn":{"id":"t%d"%turn,"status":"completed"}}})
 elif provider == "claude":
  emit({"type":"assistant","message":{"id":"a%d"%turn,"content":[{"type":"text","text":text}]}})
  emit({"type":"result","is_error":False,"result":text,"session_id":sid})
 else:
  emit({"method":"session/update","params":{"sessionId":sid,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}}})
  emit({"id":identity,"result":{"stopReason":"end_turn"}})
for line in sys.stdin:
 e=json.loads(line); method=e.get("method"); identity=e.get("id")
 if mode == "active-approval" and (identity == 900 and "result" in e or
     e.get("type") == "control_response" and e["response"].get("request_id") == "native-approval"):
  done(waiting)
  continue
 if provider == "openai":
  if method=="initialize": emit({"id":identity,"result":{}})
  elif method=="config/read": emit({"id":identity,"result":{"config":{}}})
  elif method=='hooks/list':h=os.path.join(os.environ.get('CODEX_HOME',''),'hooks.json');emit({'id':identity,'result':{'data':[{'cwd':os.getcwd(),'hooks':[{'key':h+':pre_tool_use:0:0','sourcePath':h,'currentHash':'sha256:fake','trustStatus':'untrusted'}] if os.path.isfile(h) else []}]}})
  elif method=='config/batchWrite':emit({'id':identity,'result':{'status':'ok'}})
  elif method=="thread/start":
   # Only a scoped chat has a private rollout directory for native checkpoints.
   if len(sys.argv) > 3:
    assert e['params']['ephemeral'] is (sys.argv[3] == 'unscoped')
   emit({"id":identity,"result":{"thread":{"id":sid}}})
  elif method=="turn/start":
   assert e['params']['threadId']==sid
   turn+=1
   emit({"id":identity,"result":{"turn":{"id":"t%d"%turn}}})
   text=input_text(e)
   if '[YAAM subagent state changes]' in text:
    changes=json.loads(text.split('\n')[1])
    if any(row.get('status')=='waiting' for row in changes):
     def bridge_call(path,payload):
      request=urllib.request.Request(os.environ['YAAM_SUBAGENT_NAME_URL'].rsplit('/',1)[0]+path,data=json.dumps(payload).encode(),headers={'Authorization':'Bearer '+os.environ['YAAM_SUBAGENT_NAME_TOKEN'],'Content-Type':'application/json'})
      return json.load(urllib.request.urlopen(request,timeout=3))
     record=bridge_call('/read',{'agent_id':'child-session'})
     assert 'Child verified' in json.dumps(record),record
     bridge_call('/resolve',{'agent_id':'child-session','result_summary':'Read and verified child output in the same parent process.'})
    done(identity)
    continue
   if mode=='active-approval' and turn==1:
    emit({'id':900,'method':'item/commandExecution/requestApproval','params':{'threadId':sid,'itemId':'command','command':'synthetic command'}})
   elif not mode.startswith("active") or turn>1:
    if mode=='idle-child' and turn==1:
     emit({'method':'thread/started','params':{'thread':{'id':'child-session','source':{'subAgent':{'thread_spawn':{'agent_path':'/root/verify','message':'Verify the fixture'}}}}}})
    done(identity)
    if mode=='idle-child' and turn==1:
     emit({'method':'turn/completed','params':{'threadId':'child-session','turn':{'id':'child-turn','status':'completed','items':[{'id':'child-answer','type':'agentMessage','text':'Child verified'}]}}})
  elif method=="turn/steer":
   assert e['params']['threadId']==sid
   assert e['params']['expectedTurnId']=="t1"
   text=input_text(e)
   assert "follow-up only" in text
   assert "FULL HISTORY" not in text
   if mode in ('active-race', 'active-race-late'):
    if mode=='active-race': done(identity)
    emit({'id':identity,'error':{'code':-32600,'message':'no active turn'}})
    if mode=='active-race-late': done(identity)
   elif mode=='active-reject':
    emit({'id':identity,'error':{'code':-32600,'message':'Steering unavailable'}})
    done(identity)
   else:
    emit({"id":identity,"result":{"turnId":"t1"}})
    done(identity)
 elif provider == "claude":
  if e.get('type')=='control_request':
   denied=mode=='active-reject' and e['request']['subtype']=='interrupt'
   emit({"type":"control_response","response":{"request_id":e['request_id'],"subtype":"error" if denied else "success",'error':'Interrupt unavailable' if denied else None}})
   if denied: done(None)
   elif e['request']['subtype']=='interrupt':
    emit({"type":"result","is_error":True,"result":"Interrupted by user","session_id":sid})
  elif e.get('type')=='user':
   turn+=1
   if turn>1:
    assert e['session_id']==sid
    assert "follow-up only" in e['message']['content']
    assert "FULL HISTORY" not in e['message']['content']
   emit({"type":"system","subtype":"init","session_id":sid})
   if mode=='active-approval' and turn==1:
    emit({'type':'control_request','request_id':'native-approval','request':{'subtype':'can_use_tool','tool_name':'Bash','input':{'command':'synthetic command'}}})
   elif not mode.startswith('active') or turn>1: done(None)
 else:
  if method=='initialize': emit({'id':identity,'result':{'protocolVersion':1}})
  elif method=='session/new': emit({'id':identity,'result':{'sessionId':sid}})
  elif method=='session/prompt':
   assert e['params']['sessionId']==sid
   turn+=1
   if turn>1:
    assert "follow-up only" in e['params']['prompt'][0]['text']
    assert "FULL HISTORY" not in e['params']['prompt'][0]['text']
    if mode.startswith('active'):
     assert e['params']['_meta']['sendNow'] is True
     if mode=='active-reject':
      emit({'id':identity,'error':{'code':-32600,'message':'Send now unavailable'}})
      done(waiting)
      continue
     emit({'method':'_x.ai/queue/changed','params':{'sessionId':sid,'entries':[{'id':e['params']['_meta']['promptId']}], 'runningPromptId':waiting}})
     emit({'id':waiting,'result':{'stopReason':'cancelled'}})
   waiting=identity
   if mode=='active-approval' and turn==1:
    emit({'id':900,'method':'session/request_permission','params':{'sessionId':sid,'toolCall':{'title':'Synthetic command'},'options':[{'optionId':'reject','kind':'reject_once'}]}})
   elif not mode.startswith('active') or turn>1: done(identity)
'''


class Host:
    def __init__(self, mode):
        self.mode = mode
        self.item = {"message": "follow-up only", "requestId": "second"}
        self.polled = False
        self.completed = []
        self.activated = []
        self.accepted = []
        self.rejected = []
        self.waits = []

    def poll_followup(self):
        if self.mode.startswith("active") and not self.polled:
            self.polled = True
            return self.item

    def wait_followup(self, timeout, on_idle=None):
        self.waits.append(timeout)
        if on_idle:
            on_idle()
        if self.mode == "idle" and len(self.completed) == 1:
            return self.item

    def complete_turn(self, result):
        self.completed.append(result)

    def activate_followup(self, item, active=False):
        self.activated.append((item, active))

    def accepted_followup(self, item):
        self.accepted.append(item)

    def reject_followup(self, item, error):
        self.rejected.append((item, error))


class LiveProviderTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()

    def tearDown(self):
        runtime.reset()

    def run_provider(self, provider, mode, *, initial="initial context", followup=None):
        host = Host(mode)
        if followup is not None:
            host.item["message"] = followup
        processes = []
        commands = []
        def factory(argv, cwd, timeout_ms=0, extra_env=None):
            process = JSONLineProcess([sys.executable, '-u', '-c', PEER, provider, mode, 'unscoped'], cwd, 5000)
            send = process.send
            def record(event):
                commands.append(event)
                send(event)
            process.send = record
            processes.append(process)
            return process
        fn = {'openai': run_codex_interactive, 'claude': run_claude_interactive, 'grok': run_grok_interactive}[provider]
        target = 'engine.permission_rpc.JSONLineProcess' if provider == 'openai' else 'engine.permission_clis.JSONLineProcess'
        with tempfile.TemporaryDirectory(prefix='YAAM-live-provider-') as directory, \
             patch('engine.providers.resolve_binary', return_value=str(Path(__file__).resolve().parent / "fixtures/fake_llm.py")), \
             patch('engine.mcp_inject.llm_mcp', return_value=contextlib.nullcontext(([], {}))), \
             patch(target, side_effect=factory), contextlib.redirect_stdout(io.StringIO()):
            result = fn('synthetic-model', '', initial, directory,
                        permission_mode='ask', live_session=host)
        return host, result, processes, commands

    def test_codex_long_initial_and_followup_inputs_keep_one_process_even_during_steer_races(self):
        from engine.codex_input import MAX_INPUT_CHARS
        initial = "Testo iniziale 🛋️\r\n" * 100_000
        followup = "follow-up only\n" + "caffè 🛋️\n" * 150_000 + "Richiesta finale."
        for mode in ("idle", "active", "active-race", "active-race-late"):
            with self.subTest(mode=mode):
                host, result, processes, commands = self.run_provider('openai', mode, initial=initial, followup=followup)
                self.assertEqual(len(processes), 1)
                self.assertEqual(result["code"], 0)
                self.assertEqual(host.accepted, [host.item])
                self.assertFalse(host.rejected)
                self.assertTrue(all(row["code"] == 0 for row in host.completed))
                self.assertEqual(sum(row.get("method") == "thread/start" for row in commands), 1)
                for row in commands:
                    if row.get("method") not in ("turn/start", "turn/steer"):
                        continue
                    text = row["params"]["input"][0]["text"]
                    self.assertLess(len(text), MAX_INPUT_CHARS)
                    self.assertIn("[YAAM complete input]", text)
                    info = json.loads(text.rsplit("\n", 1)[1])
                    self.assertGreater(info["characters"], MAX_INPUT_CHARS)
                    self.assertFalse(Path(info["path"]).exists())
                self.assertIsNotNone(processes[0].proc.poll())

    def test_idle_followups_keep_pid_native_session_and_independent_responses(self):
        for provider in ('claude', 'grok', 'openai'):
            with self.subTest(provider=provider):
                host, result, processes, commands = self.run_provider(provider, 'idle')
                self.assertEqual(len(processes), 1)
                self.assertIsNotNone(processes[0].proc.poll(), 'owned peer must exit after idle expiration')
                self.assertEqual(len(host.completed), 2)
                self.assertEqual([r['code'] for r in host.completed], [0, 0])
                self.assertIn('answer-1', host.completed[0]['output'])
                self.assertNotIn('answer-1', host.completed[1]['output'])
                self.assertIn('answer-2', host.completed[1]['output'])
                self.assertEqual(re.findall(r'pid=(\d+)', host.completed[0]['output']),
                                 re.findall(r'pid=(\d+)', host.completed[1]['output']))
                self.assertEqual(host.waits, [300.0, 300.0])
                self.assertEqual(host.activated, [(host.item, False)])
                self.assertEqual(host.accepted, [host.item])
                self.assertFalse(host.rejected)

    def test_immediate_followup_preserves_process_response_and_success(self):
        for provider in ('claude', 'grok', 'openai'):
            with self.subTest(provider=provider):
                host, result, processes, commands = self.run_provider(provider, 'active')
                self.assertEqual(len(processes), 1)
                self.assertEqual(len(host.completed), 1)
                self.assertEqual(host.completed[0]['code'], 0)
                self.assertFalse(host.completed[0]['cancelled'])
                self.assertNotIn('Interrupted by user', host.completed[0]['stdout'])
                self.assertEqual(host.activated, [(host.item, True)])
                self.assertEqual(host.accepted, [host.item])
                self.assertFalse(host.rejected)
                self.assertEqual(sum(e.get('method') in ('thread/start', 'session/new') for e in commands),
                                 0 if provider == 'claude' else 1)

    def test_native_followup_rejection_is_never_acknowledged_as_accepted(self):
        for provider in ('claude', 'grok', 'openai'):
            with self.subTest(provider=provider):
                host, result, processes, commands = self.run_provider(provider, 'active-reject')
                self.assertEqual(len(processes), 1)
                self.assertEqual(host.accepted, [])
                self.assertEqual(len(host.rejected), 1)
                self.assertIn('unavailable', host.rejected[0][1])
                self.assertEqual(len(host.completed), 1)
                self.assertEqual(host.completed[0]['code'], 0)

    def test_codex_finished_turn_race_starts_followup_on_the_same_thread(self):
        for mode in ('active-race', 'active-race-late'):
            with self.subTest(mode=mode):
                host, result, processes, commands = self.run_provider('openai', mode)
                self.assertEqual(len(processes), 1)
                self.assertEqual(sum(e.get('method') == 'thread/start' for e in commands), 1)
                self.assertEqual(sum(e.get('method') == 'turn/start' for e in commands), 2)
                self.assertEqual(host.accepted, [host.item])
                self.assertFalse(host.rejected)
                self.assertEqual(len(host.completed), 1)
                self.assertIn('answer-1', host.completed[0]['output'])
                self.assertIn('answer-2', host.completed[0]['output'])

    def test_chat_completes_one_request_including_approvals_and_child_review(self):
        for provider in ('claude', 'grok', 'openai'):
            for mode in (('idle', 'active-approval', 'idle-child') if provider == 'openai' else ('idle', 'active-approval')):
                with self.subTest(provider=provider, mode=mode), tempfile.TemporaryDirectory(prefix='YAAM-live-stack-') as directory:
                    processes, events, sent = [], [], []
                    root = Path(directory).resolve()
                    (root / "YAAM-data/chats/current").mkdir(parents=True)
                    (root / 'YAAM-data/chats/current/current.json').write_text('{"id":"current","messages":[]}')
                    payload = {'provider': provider, 'model': 'synthetic-model', 'effort': '',
                               'permissionMode': 'ask', 'requestId': 'first', 'conversationId': 'current',
                               'cwd': str(root), 'liveSession': True, 'idleTimeoutMs': 20,
                               'prompt': 'FULL HISTORY', 'sourceText': 'initial message'}
                    # main canonicalizes the selection before comparing live settings.
                    from engine.permission_modes import resolve_permission_mode
                    payload['permissionMode'] = resolve_permission_mode(provider, 'ask')['value']
                    read_fd, write_fd = os.pipe()
                    os.write(write_fd, (json.dumps(payload) + '\n').encode())
                    class Output(io.StringIO):
                        def write(self, value):
                            count = super().write(value)
                            event = json.loads(value)
                            events.append(event)
                            if event.get("type") == "interaction" and event["interaction"].get("status") == "pending":
                                reply = dict(type="interaction_response", interactionId=event["interaction"]["id"], decision="deny")
                                os.write(write_fd, (json.dumps(reply) + '\n').encode())
                            return count
                    def factory(argv, cwd, timeout_ms=0, extra_env=None):
                        from engine.subagent_name_mcp import current_bridge
                        bridge = current_bridge()
                        if mode == 'idle-child':
                            # This fixture replaces llm_mcp with an empty transport.
                            # Model the child's own declaration independently of the parent.
                            from engine.references_mcp import ReplyReferences
                            from engine.subagent_store import child_id
                            receipt = ReplyReferences()
                            receipt.record([])
                            bridge.child_references[child_id(bridge.scope, {"id": "child-session"})] = receipt
                        process = JSONLineProcess([sys.executable, '-u', '-c', PEER, provider, mode, 'scoped'], cwd, 5000,
                                                  bridge.spec()['env'] if bridge else None)
                        send = process.send
                        def record(event):
                            if event.get("type") == "user" or event.get("method") in ("session/prompt", "turn/start", "turn/steer"):
                                from tests.mcp_inject_util import declare_no_sources
                                declare_no_sources()
                            sent.append(event)
                            send(event)
                        process.send = record
                        processes.append(process)
                        return process
                    target = 'engine.permission_rpc.JSONLineProcess' if provider == 'openai' else 'engine.permission_clis.JSONLineProcess'
                    try:
                        with os.fdopen(read_fd) as source, patch('sys.stdin', source), contextlib.redirect_stdout(Output()), \
                             patch('engine.chat.signal.signal'), patch('engine.providers.resolve_binary', return_value=str(Path(__file__).resolve().parent / "fixtures/fake_llm.py")), \
                             patch('engine.mcp_inject.llm_mcp', return_value=contextlib.nullcontext(([], {}))), \
                             patch(target, side_effect=factory):
                            self.assertEqual(chat_main(), 0)
                    finally:
                        os.close(write_fd)
                    self.assertEqual(len(processes), 1)
                    self.assertIsNotNone(processes[0].proc.poll())
                    completed = [e for e in events if e.get('type') == 'result']
                    self.assertTrue(completed)
                    self.assertTrue(all(e["requestId"] == "first" and e["result"]["ok"] for e in completed), completed)
                    self.assertTrue(any(e.get("status") == "idle" and e.get("idleTimeoutMs") == 20 for e in events))
                    self.assertFalse(any(e.get("type") == "followup_ack" for e in events))
                    self.assertEqual(events[-1]['status'], 'closed')
                    if mode == 'active-approval':
                        resolved = [e for e in events if e.get('type') == 'interaction' and e['interaction']['status'] == 'resolved']
                        self.assertEqual(len(resolved), 1)
                        if provider == 'openai':
                            self.assertTrue(any(e.get('id') == 900 and e.get('result') == {'decision': 'decline'} for e in sent))
                        elif provider == 'claude':
                            self.assertTrue(any(e.get('response', {}).get('request_id') == 'native-approval' and
                                                e['response'].get('response', {}).get('behavior') == 'deny' for e in sent))
                        else:
                            self.assertTrue(any(e.get('id') == 900 and e.get('result', {}).get('outcome', {}).get('optionId') == 'reject' for e in sent))
                    if mode == 'idle-child':
                        children = [e for e in events if e.get('type') == 'subagent' and e['subagent']['id'] == 'child-session']
                        self.assertTrue(children, events)
                        finished = [e for e in children if e['subagent']['status'] == 'completed']
                        self.assertTrue(finished, children)
                        self.assertTrue(finished[0]['subagent'].get('resolution'))
                        waiting = [e for e in children if e['subagent']['status'] == 'waiting']
                        self.assertTrue(waiting)
                        self.assertNotIn('failed', [e['subagent']['status'] for e in children])


if __name__ == '__main__':
    unittest.main()
