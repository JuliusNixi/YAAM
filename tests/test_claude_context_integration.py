"""Exercise the actual adapter and LiveChatSession with a stale child envelope."""
import contextlib
import io
import json
import queue
import sys
import tempfile
import threading
import types
import unittest
from unittest.mock import patch

from engine import runtime
from engine.live_chat import LiveChatSession
from engine.permission_clis import run_claude_interactive
from engine.permission_rpc import JSONLineProcess


PEER = r'''
import json,sys
turn=0
def emit(e): print(json.dumps(e),flush=True)
for line in sys.stdin:
 e=json.loads(line)
 if e.get('type')=='control_request':
  report = {'totalTokens': 1700 + turn, 'maxTokens': 400000, 'rawMaxTokens': 1000000} if e['request']['subtype']=='get_context_usage' else {}
  emit({'type':'control_response','response':{'subtype':'success','request_id':e['request_id'],'response':report}})
 elif e.get('type')=='user':
  turn+=1
  if turn>1: assert e['session_id']=='current-session',e
  emit({'type':'system','subtype':'init','session_id':'current-session'})
  emit({'type':'assistant','message':{'id':'a'+str(turn),'usage':{'input_tokens':2,'cache_read_input_tokens':2000,'output_tokens':20},'content':[{'type':'text','text':'answer-'+str(turn)}]}})
  emit({'type':'result','is_error':False,'result':'answer-'+str(turn),'session_id':'current-session','modelUsage':{'test':{'contextWindow':1000000}}})
  if turn==1:
   emit({'type':'system','subtype':'task_progress','task_id':'child','session_id':'before-clear'})
'''


class ClaudeContextIntegrationTests(unittest.TestCase):
    def test_late_child_lifecycle_cannot_restore_pre_checkpoint_parent_identity(self):
        runtime.reset()
        self.addCleanup(runtime.reset)
        with tempfile.TemporaryDirectory(prefix="YAAM-claude-context-") as root:
            events, commands, processes, snapshots = [], [], [], []
            messages = queue.Queue()
            def receive(timeout=0):
                try:
                    return messages.get(timeout=timeout)
                except queue.Empty:
                    return None
            interactions = types.SimpleNamespace(receive_message=receive, closed=threading.Event(),
                context_controls=queue.Queue(), subagent_controls=queue.Queue())
            payload = {"provider": "claude", "model": "test", "effort": "", "permissionMode": "claude:default",
                       "requestId": "first", "conversationId": "", "cwd": root, "idleTimeoutMs": 1000}
            # A child checkpoint is applied before the reconstructed user prompt.
            def send(event):
                events.append(event)
                if event.get("type") == "result":
                    if event.get("requestId") == "first":
                        messages.put({"type": "followup", "payload": {**payload, "requestId": "second",
                            "prompt": "Reconstructed conversation from YAAM."}})
                    else:
                        messages.put({"type": "close_session", "force": True})
            session = LiveChatSession({**payload, "checkpointMaintenance": True}, interactions, send, None)
            def factory(argv, cwd, timeout_ms=0, extra_env=None):
                process = JSONLineProcess([sys.executable, "-u", "-c", PEER], cwd, 5000)
                original = process.send
                def record(value):
                    commands.append(value)
                    original(value)
                process.send = record
                processes.append(process)
                return process
            with patch("engine.providers.resolve_binary", return_value="/synthetic-cli"), \
                 patch("engine.mcp_inject.llm_mcp", return_value=contextlib.nullcontext(([], {}))), \
                 patch("engine.permission_clis.JSONLineProcess", side_effect=factory), \
                 contextlib.redirect_stdout(io.StringIO()):
                result = run_claude_interactive("test", "", "First input.", root,
                    permission_mode="ask", live_session=session, on_context_snapshot=snapshots.append)
            self.assertEqual(result["code"], 0, result)
            self.assertEqual(len(processes), 1)
            self.assertEqual(processes[0].proc.poll(), 0)
            inputs = [value for value in commands if value.get("type") == "user"]
            self.assertEqual(len(inputs), 2)
            self.assertEqual(inputs[-1]["session_id"], "current-session")
            self.assertIn("Reconstructed conversation from YAAM.", json.dumps(inputs[-1]))
            self.assertEqual([e["requestId"] for e in events if e.get("type") == "result"], ["first", "second"])
            self.assertEqual([(s["used"], s["total"]) for s in snapshots],
                             [(1700, 400000), (2002, 400000), (1701, 400000),
                              (2002, 400000), (1702, 400000)])
            self.assertEqual(result["context"]["used"], 1702)


if __name__ == "__main__":
    unittest.main()
