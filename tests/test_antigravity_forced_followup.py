"""A queued message sent now while Google Antigravity answers.

agy has no steering or interruption envelope. YAAM's cooperative Stop hook
(engine/antigravity_stop.py, installed in every private profile) ends the
running native turn at its next PostInvocation boundary; the message then
continues the same YAAM turn in the same native conversation, as Claude's
interrupt does. A real stdio peer stands in for agy and runs the production
hook at each of its invocation boundaries, as agy runs its hooks.
"""
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine import runtime
from engine.antigravity import FORCED_FOLLOWUP_PENDING, QUEUE_DURING_TURN, run_antigravity_interactive
from engine.permission_rpc import JSONLineProcess

PROJECT = Path(__file__).resolve().parents[1]
CONVERSATION = "5c1f0e2a-1b2c-4d3e-8f90-123456789abc"

# argv: scenario, input log. The first turn runs STEPS invocations, one tool
# step each, calling the PostInvocation hook after every invocation; a
# "terminate" verdict ends the turn there (Stop hook, then the result).
PEER = r'''
import json,os,sys,time
sys.path.insert(0,%r)
from engine.antigravity_stop import native_hook
scenario,log=sys.argv[1:3]
CID=%r
STEPS=40
stops=os.environ.get('YAAM_ANTIGRAVITY_STOP_DIR')
def emit(e): print(json.dumps(e),flush=True)
def step(index,kind,state,**extra): emit({'event':'step_update','step_update':{'conversation_id':CID,'step_index':index,'step_type':kind,'state':state,**extra}})
def hook(phase,**event):
    return native_hook(stops,phase,{'conversationId':CID,**event}) if stops else {}
emit({'event':'init','conversation_id':CID,'init':{'model':'fixture-low'}})
turn=0
for line in sys.stdin:
    e=json.loads(line); turn+=1
    content=e['message']['content']
    with open(log,'a') as f: f.write(json.dumps({'turn':turn,'content':content})+'\n')
    if turn==1 and scenario!='short':
        stopped=False
        for i in range(STEPS):
            step(i,'tool','ACTIVE',tool_info={'name':'run_command','parameters':{'CommandLine':'echo STEP-%%d'%%i}})
            step(i,'tool','DONE',tool_info={'name':'run_command','parameters':{'CommandLine':'echo STEP-%%d'%%i},'output':'STEP-%%d'%%i})
            if hook('post',invocationNum=i).get('terminationBehavior')=='terminate':
                hook('stop',fullyIdle=True,terminationReason='TERMINAL_CUSTOM_HOOK')
                stopped=True
                break
            time.sleep(0.05)
        with open(log,'a') as f: f.write(json.dumps({'turn':turn,'stoppedAfter':i,'stopped':stopped})+'\n')
        emit({'event':'result','result':{'conversation_id':CID,'status':'SUCCESS','response':''}})
        continue
    if turn==1:
        # Ends on its own, slowly enough for the follow-up to arrive first.
        time.sleep(0.4)
    answer='answer to: '+content.strip().splitlines()[-1]
    step(100+turn,'agent_response','ACTIVE',text_delta=answer)
    step(100+turn,'agent_response','DONE',usage={'input_tokens':20,'cache_read_tokens':0,'output_tokens':5})
    emit({'event':'result','result':{'conversation_id':CID,'status':'SUCCESS','response':answer}})
''' % (str(PROJECT), CONVERSATION)


class Session:
    """Host stand-in: hands out immediate follow-ups while the turn runs."""
    def __init__(self, immediate=(), after=0.15):
        self.results, self.accepted, self.rejected = [], [], []
        self.immediate = list(immediate)
        self.after = after
        self.started = None
        self.closed = False
    def poll_followup(self):
        import time
        now = time.monotonic()
        if self.started is None:
            self.started = now
        if self.immediate and now - self.started >= self.after:
            return self.immediate.pop(0)
        return None
    def reject_followup(self, item, error): self.rejected.append((item, str(error)))
    def activate_followup(self, item, active=False):
        item["active"] = active
        return item["message"]
    def accepted_followup(self, item): self.accepted.append(item)
    def complete_turn(self, result): self.results.append(result)
    def wait_followup(self, timeout=5, on_idle=None):
        if on_idle:
            on_idle()
        return None


def followup(identity, text):
    return {"requestId": identity, "message": text, "immediate": True}


class AntigravityForcedFollowupTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory(prefix="YAAM-agy-forced-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.peer = self.root / "peer.py"
        self.peer.write_text(PEER)
        self.log = self.root / "inputs.jsonl"
        self.stop_dirs = []

    def tearDown(self):
        runtime.reset()

    def inputs(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def contents(self):
        """The user messages agy received; the first one carries YAAM's tool hint before the text."""
        rows = [row["content"] for row in self.inputs() if "content" in row]
        if rows and rows[0].endswith("FIRST MESSAGE"):
            rows[0] = "FIRST MESSAGE"
        return rows

    def run_turn(self, scenario, session, *, keep_stop_hook=True):
        from engine import antigravity
        original = antigravity.isolated_environment

        @contextlib.contextmanager
        def environment(*args, **kwargs):
            with original(*args, **kwargs) as env:
                self.stop_dirs.append(env.get("YAAM_ANTIGRAVITY_STOP_DIR"))
                if not keep_stop_hook:
                    # A custom environment without YAAM's Stop hook.
                    env = {key: value for key, value in env.items() if key != "YAAM_ANTIGRAVITY_STOP_DIR"}
                yield env

        def factory(argv, cwd, timeout_ms, env):
            return JSONLineProcess([sys.executable, str(self.peer), scenario, str(self.log)], cwd, timeout_ms, env)
        shown = io.StringIO()
        with patch("engine.providers.resolve_binary", return_value="/agy"), \
                patch("engine.permission_rpc.JSONLineProcess", side_effect=factory), \
                patch("engine.mcp_inject.llm_mcp", return_value=contextlib.nullcontext(([], {}))), \
                patch("engine.antigravity.isolated_environment", environment), \
                contextlib.redirect_stdout(shown):
            result = run_antigravity_interactive("fixture-low", "low", "FIRST MESSAGE", str(self.root), 20000,
                                                 live_session=session)
        return result, shown.getvalue()

    def test_message_sent_now_ends_the_native_turn_at_its_next_step_and_continues_it(self):
        item = followup("now-1", "Reply with BANANA")
        session = Session([item])
        result, shown = self.run_turn("long", session)
        self.assertEqual(result["code"], 0, result)
        self.assertEqual(session.rejected, [])
        self.assertEqual(session.accepted, [item])
        self.assertTrue(item["active"])
        inputs = self.inputs()
        first = [row for row in inputs if row["turn"] == 1 and "stopped" in row][0]
        # Stopped at an invocation boundary well before the 40 planned steps.
        self.assertTrue(first["stopped"], inputs)
        self.assertLess(first["stoppedAfter"], 30, inputs)
        # The message went to the same native process, right after the stop.
        self.assertEqual(self.contents(), ["FIRST MESSAGE", "Reply with BANANA"])
        # One YAAM turn: the steps before the stop, then the answer to the message.
        self.assertIn("STEP-0", result["stdout"])
        self.assertIn("answer to: Reply with BANANA", result["output"])
        self.assertEqual(len(session.results), 1)
        # The Stop request is withdrawn once used.
        self.assertTrue(self.stop_dirs and self.stop_dirs[0])
        self.assertEqual(list(Path(self.stop_dirs[0]).glob("*.json")), [])

    def test_turn_that_ends_by_itself_first_still_delivers_the_message(self):
        item = followup("now-2", "Second question")
        session = Session([item], after=0.05)
        result, _shown = self.run_turn("short", session)
        self.assertEqual(result["code"], 0, result)
        self.assertEqual(session.accepted, [item])
        self.assertEqual(session.rejected, [])
        self.assertEqual(self.contents(), ["FIRST MESSAGE", "Second question"])
        self.assertIn("answer to: Second question", result["output"])
        self.assertEqual(list(Path(self.stop_dirs[0]).glob("*.json")), [])

    def test_a_second_message_waits_while_the_first_is_pending(self):
        first, second = followup("now-3", "First forced"), followup("now-4", "Second forced")
        session = Session([first, second])
        result, _shown = self.run_turn("long", session)
        self.assertEqual(result["code"], 0, result)
        self.assertEqual(session.accepted, [first])
        self.assertEqual(session.rejected, [(second, FORCED_FOLLOWUP_PENDING)])
        self.assertEqual(self.contents(), ["FIRST MESSAGE", "First forced"])

    def test_environment_without_the_stop_hook_keeps_the_message_queued(self):
        item = followup("now-5", "Not now")
        session = Session([item])
        result, _shown = self.run_turn("short", session, keep_stop_hook=False)
        self.assertEqual(result["code"], 0, result)
        self.assertEqual(session.accepted, [])
        self.assertEqual(session.rejected, [(item, QUEUE_DURING_TURN)])
        self.assertEqual(self.contents(), ["FIRST MESSAGE"])


if __name__ == "__main__":
    unittest.main()
