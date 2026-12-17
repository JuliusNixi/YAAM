"""A transient native failure is repeated or resumed, never surfaced.

Real stdio peers stand in for agy. A failure that showed nothing repeats the
send: the first message of a process in a fresh process, a follow-up in its own
conversation. A failure after output (text, a tool call) resumes the same
native conversation with a continuation notice, in the live process or, once
the CLI has exited as it does after a model API failure, in a fresh process
started with --conversation. Settled failures, Stop, a closed session and
exhausted attempts keep their ordinary outcome.
"""
import contextlib
import io
import json
import os
import queue
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from engine import runtime
from engine.antigravity import RETRIES_EXHAUSTED, continuation_notice, run_antigravity_interactive
from engine.permission_rpc import JSONLineProcess
from engine.transient import native_error_report, transient_failure


ELIGIBILITY_503 = ("failed to send message: send failed; already reported to the user: "
                   "Eligibility check failed: UNAVAILABLE (code 503): The service is currently unavailable.")
ELIGIBILITY_403 = ("failed to send message: send failed; already reported to the user: "
                   "Eligibility check failed: PERMISSION_DENIED (code 403): Account ineligible.")
# Seen in the field: the CLI does not retry an INTERNAL 500 itself (attempt 1).
INTERNAL_500 = "API error (attempt 1): INTERNAL (code 500): Internal error encountered."
# Seen in the field after the CLI's own retries of a broken connection.
NETWORK_ISSUE = "There was a network issue connecting to the server, please try again."

# argv: scenario, counter file, input log, and the conversation id when the
# adapter started this peer with --conversation. Each process records its
# attempt number in the counter so a restarted peer knows it is a later process.
PEER = r'''
import json,os,sys
scenario,counter,log=sys.argv[1:4]
resume=sys.argv[4] if len(sys.argv)>4 else ''
attempt=(int(open(counter).read() or 0) if os.path.exists(counter) else 0)+1
open(counter,'w').write(str(attempt))
def emit(e): print(json.dumps(e),flush=True)
def fail(text,**extra): emit({'event':'result','result':{'conversation_id':'agy-session','status':'ERROR','error':text,**extra}})
def step(index,kind,state,**extra): emit({'event':'step_update','step_update':{'conversation_id':'agy-session','step_index':index,'step_type':kind,'state':state,**extra}})
def partial(turn):
    step(turn*10,'agent_response','ACTIVE',text_delta='partial answer')
    step(turn*10,'agent_response','DONE')
    step(turn*10+1,'tool','ACTIVE',tool_info={'name':'view_file','parameters':{'AbsolutePath':'/notes.txt'}})
    step(turn*10+1,'tool','DONE',tool_info={'name':'view_file','parameters':{'AbsolutePath':'/notes.txt'},'output':'notes'})
def api_exit(text,retryable=True):
    # The CLI ends its run after a model API failure: ERROR result, structured report, exit 3.
    fail(text)
    print('error: '+text,file=sys.stderr,flush=True)
    print('AGY_ERROR: '+json.dumps({'short_error':text,'status':'UNKNOWN','error_code':2,'code_kind':'grpc','retryable':retryable,'error_id':'x-1'}),file=sys.stderr,flush=True)
    sys.exit(3)
T503=%r
T403=%r
T500=%r
NETWORK=%r
if scenario=='stderr-eof' and attempt==1:
 print('Print mode: eligibility check failed: UNAVAILABLE (code 503): The service is currently unavailable.',file=sys.stderr,flush=True)
 sys.exit(1)
emit({'event':'init','conversation_id':'agy-session','init':{'model':'fixture-low'}})
turn=0
for line in sys.stdin:
 e=json.loads(line); turn+=1
 content=e['message']['content']
 with open(log,'a') as f: f.write(json.dumps({'attempt':attempt,'turn':turn,'content':content,'resume':resume})+'\n')
 if scenario=='first-fail-exit' and attempt==1: fail(T503); sys.exit(1)
 if scenario=='first-fail-alive' and attempt==1:
  fail(T503)
  continue
 if scenario=='always-fail': fail(T503); sys.exit(1)
 if scenario=='settled': fail(T403); sys.exit(1)
 if scenario=='followup-fail-once' and turn==2:
  fail(T503)
  continue
 if scenario=='followup-fail-dead' and turn==2: fail(T503); sys.exit(1)
 if scenario=='midturn-alive' and turn==1:
  partial(turn); fail(T500)
  continue
 if scenario=='midturn-exit' and attempt==1: partial(turn); api_exit(T500,retryable=False)
 if scenario=='midturn-network' and attempt==1:
  partial(turn); step(3,'error_message','DONE'); step(4,'error_message','DONE'); api_exit(NETWORK)
 if scenario=='midturn-crash' and attempt==1:
  partial(turn); print('rpc error: code = Unavailable desc = transport is closing',file=sys.stderr,flush=True); sys.exit(1)
 if scenario=='midturn-settled': partial(turn); fail(T403); sys.exit(1)
 if scenario=='midturn-exhausted': partial(turn); step(turn*10+2,'error_message','DONE'); api_exit(T500)
 if scenario in ('midturn-stale','midturn-resume-fails') and attempt==1: partial(turn); api_exit(NETWORK)
 if scenario=='midturn-stale' and attempt==2:
  # The resumed CLI completes the reply, then reports the failure it was interrupted by and exits 0.
  step(20,'user_input','DONE'); step(21,'system_message','DONE')
  step(22,'agent_response','ACTIVE',text_delta='continued answer'); step(22,'agent_response','DONE')
  fail(NETWORK,response='continued answer'); sys.exit(0)
 if scenario=='midturn-stale-followup' and attempt==1: partial(turn); api_exit(NETWORK)
 if scenario=='midturn-stale-followup' and attempt==2:
  # The stale verdict follows every later turn of the resumed conversation too.
  answer='continued answer' if turn==1 else 'PONG turn=%%d'%%turn
  step(turn*10+2,'agent_response','ACTIVE',text_delta=answer); step(turn*10+2,'agent_response','DONE')
  fail(NETWORK,response=answer)
  continue
 if scenario=='midturn-resume-fails' and attempt>=2:
  step(20,'user_input','DONE'); step(21,'agent_response','ACTIVE',text_delta='more text'); step(21,'agent_response','DONE')
  step(22,'error_message','DONE'); api_exit(T500)
 if scenario=='followup-midturn' and turn==2:
  partial(turn); fail(T500)
  continue
 if scenario=='budget-reset' and ((attempt<=3 and turn==1) or (attempt==4 and turn==2)):
  fail(T503)
  continue
 if content.startswith('[YAAM host notice'):
  answer='continued answer turn=%%d attempt=%%d pid=%%d'%%(turn,attempt,os.getpid())
 else:
  answer='answer-%%d attempt=%%d pid=%%d'%%(turn,attempt,os.getpid())
 step(turn*10+5,'agent_response','ACTIVE',text_delta=answer)
 step(turn*10+5,'agent_response','DONE',usage={'input_tokens':20,'cache_read_tokens':0,'output_tokens':5})
 emit({'event':'result','result':{'conversation_id':'agy-session','status':'SUCCESS','response':answer}})
''' % (ELIGIBILITY_503, ELIGIBILITY_403, INTERNAL_500, NETWORK_ISSUE)


class Session:
    """Host stand-in: records results, hands out queued follow-ups when idle."""
    def __init__(self, followups=()):
        self.results, self.accepted, self.rejected, self.followups = [], [], [], list(followups)
        self.closed = False
    def poll_followup(self): return None
    def reject_followup(self, item, error): self.rejected.append((item, error))
    def activate_followup(self, item, active=False): return item['message']
    def accepted_followup(self, item): self.accepted.append(item)
    def complete_turn(self, result): self.results.append(result)
    def wait_followup(self, timeout=5, on_idle=None):
        if on_idle:
            on_idle()
        return self.followups.pop(0) if self.followups else None


def peer_argv(argv, peer, scenario, counter, log):
    """The adapter's argv mapped onto the peer: a resumed CLI learns its conversation id."""
    extra = [argv[argv.index('--conversation') + 1]] if '--conversation' in argv else []
    return [sys.executable, str(peer), scenario, str(counter), str(log), *extra]


class AntigravityRetryTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory(prefix='YAAM-agy-retry-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.peer = self.root / 'peer.py'
        self.peer.write_text(PEER)
        self.counter = self.root / 'attempts'
        self.log = self.root / 'inputs.jsonl'

    def tearDown(self): runtime.reset()

    def inputs(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def reset_peer(self):
        self.counter.unlink(missing_ok=True); self.log.unlink(missing_ok=True)

    def run_turn(self, scenario, session=None, delays=(0.05, 0.05, 0.05), timeout_ms=8000):
        processes = []
        def factory(argv, cwd, timeout_ms, env):
            processes.append(argv)
            return JSONLineProcess(peer_argv(argv, self.peer, scenario, self.counter, self.log), cwd, timeout_ms, env)
        shown = io.StringIO()
        with patch('engine.providers.resolve_binary', return_value='/agy'), \
                patch('engine.permission_rpc.JSONLineProcess', side_effect=factory), \
                patch('engine.mcp_inject.llm_mcp', return_value=contextlib.nullcontext(([], {}))), \
                patch('engine.antigravity.TRANSIENT_RETRY_DELAYS', delays), \
                contextlib.redirect_stdout(shown):
            result = run_antigravity_interactive('fixture-low', 'low', 'FULL HISTORY', str(self.root), timeout_ms,
                                                 live_session=session)
        return result, processes, shown.getvalue()

    def assert_resumed(self, processes, count):
        """Every process after the first resumes the same native conversation."""
        self.assertEqual(len(processes), count)
        for argv in processes[1:]:
            self.assertEqual(argv[-2:], ['--conversation', 'agy-session'], argv)
        self.assertNotIn('--conversation', processes[0])

    def run_to_close(self, scenario):
        from engine.live_chat import LiveChatSession
        events = []
        transport = SimpleNamespace(closed=threading.Event(), messages=queue.Queue(), receive_message=lambda timeout: None)
        session = LiveChatSession({"provider": "antigravity", "requestId": "retry"}, transport, events.append, None)
        result, processes, shown = self.run_turn(scenario, session)
        session.finish(result)  # engine.chat publishes terminal failures here.
        return result, processes, shown, [e["result"] for e in events if e["type"] == "result"]

    def assert_continuous(self, result, shown, error_text):
        """The partial output stays, the continuation follows it, the failure is never shown."""
        for text in (result['stdout'], shown):
            self.assertLess(text.index('partial answer'), text.index('continued answer'), text)
            self.assertEqual(text.count('partial answer'), 1, text)
            self.assertIn('<<<YAAM_TOOL:view_file>>>', text)
            self.assertNotIn(error_text, text); self.assertNotIn('AGY_ERROR', text)
        self.assertIn('partial answer', result['output']); self.assertIn('continued answer', result['output'])
        self.assertNotIn('detail', result); self.assertNotIn('errorKey', result)

    def test_login_picker_before_first_send_rechecks_auth_and_retries_only_once(self):
        from engine.antigravity_login import SignInRequired
        from engine.errors import EngineError
        original = JSONLineProcess.__enter__
        for authenticated, persistent in ((False, True), (True, True), (True, False)):
            with self.subTest(authenticated=authenticated, persistent=persistent):
                attempts = []
                def start(process):
                    attempts.append(process)
                    if len(attempts) == 1 or persistent:
                        raise SignInRequired("Login required")
                    return original(process)
                with patch.object(JSONLineProcess, "__enter__", start), patch(
                        "engine.antigravity.connection_status", return_value={"ok": authenticated}) as status:
                    if persistent:
                        with self.assertRaisesRegex(EngineError, "Login required"):
                            self.run_turn("success")
                    else:
                        result, _, _ = self.run_turn("success")
                        self.assertEqual(result["code"], 0)
                    self.assertEqual(len(attempts), 2 if authenticated else 1)
                    self.assertEqual(len(self.inputs()), 0 if persistent else 1)
                    status.assert_called_once_with()

    def test_first_message_failure_restarts_the_process_and_hides_the_failure(self):
        for scenario in ('first-fail-exit', 'first-fail-alive', 'stderr-eof'):
            with self.subTest(scenario=scenario):
                self.reset_peer()
                session = Session()
                result, processes, shown = self.run_turn(scenario, session)
                self.assertEqual(result['code'], 0, result)
                self.assertIn('answer-1 attempt=2', result['output'])
                self.assertEqual(len(processes), 2, 'a fresh process repeats the eligibility verdict')
                self.assertNotIn('--conversation', processes[1], 'nothing shown: the message is repeated, not resumed')
                self.assertEqual([r['code'] for r in session.results], [0], 'the failed attempt is never announced')
                self.assertNotIn('code 503', shown); self.assertNotIn('code 503', result['stdout'])
                self.assertNotIn('detail', result); self.assertNotIn('errorKey', result)
                # The first message carries the YAAM tool hints ahead of the history.
                sent = [(item['attempt'], item['content'].endswith('FULL HISTORY')) for item in self.inputs()]
                self.assertEqual(sent, [(1, True), (2, True)] if scenario != 'stderr-eof' else [(2, True)])

    def test_settled_failure_is_reported_at_once(self):
        result, processes, _ = self.run_turn('settled', Session())
        self.assertEqual(result['code'], 1); self.assertEqual(len(processes), 1)
        self.assertEqual(result['errorKey'], 'Execution failed.'); self.assertIn('PERMISSION_DENIED', result['detail'])

    def test_failure_after_visible_output_resumes_the_turn_where_it_stopped(self):
        # alive: the CLI stayed up after the ERROR result; exit: it ended with
        # the structured report (exit 3), as it does after a model API failure,
        # with the INTERNAL 500 it never retries itself; network: its own retries
        # (error steps) preceded the report; crash: no result at all, only stderr.
        for scenario, count, error_text in (('midturn-alive', 1, 'code 500'), ('midturn-exit', 2, 'code 500'),
                                            ('midturn-network', 2, 'network issue'), ('midturn-crash', 2, 'transport is closing')):
            with self.subTest(scenario=scenario):
                self.reset_peer()
                session = Session()
                result, processes, shown = self.run_turn(scenario, session)
                self.assertEqual(result['code'], 0, result)
                self.assert_resumed(processes, count)
                self.assert_continuous(result, shown, error_text)
                self.assertEqual([r['code'] for r in session.results], [0], 'the interrupted attempt is never announced')
                inputs = self.inputs()
                self.assertEqual([item['content'].endswith('FULL HISTORY') for item in inputs], [True, False])
                notice = inputs[1]['content']
                self.assertTrue(notice.startswith('[YAAM host notice'), notice)
                self.assertIn('Resume the same turn', notice); self.assertIn(error_text, notice)
                self.assertEqual(inputs[1]['resume'], 'agy-session' if count == 2 else '')
                self.assertEqual(inputs[1]['attempt'], count)

    def test_settled_failure_after_visible_output_is_reported_at_once(self):
        result, processes, shown = self.run_turn('midturn-settled', Session())
        self.assertEqual(result['code'], 1); self.assertEqual(len(processes), 1)
        self.assertIn('partial answer', result['output']); self.assertIn('PERMISSION_DENIED', result['detail'])
        self.assertEqual(result['errorKey'], 'Execution failed.'); self.assertIn('partial answer', shown)
        self.assertEqual(len(self.inputs()), 1, 'no continuation notice for a settled failure')

    def test_exhausted_attempts_name_the_retries(self):
        result, processes, _, results = self.run_to_close('always-fail')
        self.assertEqual(result['code'], 1); self.assertEqual(len(processes), 4)
        self.assertEqual(result['errorKey'], RETRIES_EXHAUSTED); self.assertEqual(result['vars'], {'count': 3})
        self.assertIn('UNAVAILABLE (code 503)', result['detail'])
        self.assertEqual([r.get('errorKey') for r in results], [RETRIES_EXHAUSTED], 'only the final failure is announced')
        self.assertEqual(results[0]['vars'], {'count': 3})
        self.assertEqual(len(self.inputs()), 4)

    def test_exhausted_resumes_keep_the_partial_output_and_name_the_retries(self):
        for scenario in ('midturn-exhausted', 'midturn-resume-fails'):
            with self.subTest(scenario=scenario):
                self.reset_peer()
                result, processes, shown, results = self.run_to_close(scenario)
                self.assertEqual(result['code'], 1); self.assert_resumed(processes, 4)
                self.assertEqual(result['errorKey'], RETRIES_EXHAUSTED); self.assertEqual(result['vars'], {'count': 3})
                self.assertIn('INTERNAL (code 500)', result['detail'])
                self.assertIn('partial answer', result['output']); self.assertIn('partial answer', shown)
                self.assertEqual([r.get('errorKey') for r in results], [RETRIES_EXHAUSTED])
                self.assertEqual(len(self.inputs()), 4)
                self.assertEqual([item['content'].startswith('[YAAM host notice') for item in self.inputs()], [False, True, True, True])

    def test_stale_verdict_of_a_resumed_conversation_is_a_completed_turn(self):
        # The real CLI ended a resumed turn with the failure it had been
        # interrupted by, after a complete reply and with exit code 0.
        session = Session()
        result, processes, shown = self.run_turn('midturn-stale', session)
        self.assertEqual(result['code'], 0, result); self.assert_resumed(processes, 2)
        self.assert_continuous(result, shown, 'network issue')
        self.assertEqual([r['code'] for r in session.results], [0])
        self.assertEqual(len(self.inputs()), 2, 'a completed reply is not resumed again')

    def test_stale_verdict_follows_every_later_turn_of_the_resumed_conversation(self):
        session = Session(followups=[{'message': 'follow-up only', 'requestId': 'next'}, {'message': 'again', 'requestId': 'third'}])
        result, processes, shown = self.run_turn('midturn-stale-followup', session)
        self.assertEqual(result['code'], 0, result); self.assert_resumed(processes, 2)
        self.assertEqual([(r['code'], r.get('errorKey')) for r in session.results], [(0, None), (0, None), (0, None)])
        self.assertIn('continued answer', session.results[0]['output'])
        self.assertIn('PONG turn=2', session.results[1]['output']); self.assertIn('PONG turn=3', session.results[2]['output'])
        self.assertNotIn('network issue', shown); self.assertNotIn('network issue', ''.join(r['stdout'] for r in session.results))
        sent = self.inputs()
        self.assertTrue(sent[0]['content'].endswith('FULL HISTORY'))
        self.assertEqual([item['content'][:12] for item in sent[1:]], ['[YAAM host n', 'follow-up on', 'again'])

    def test_followup_failure_is_repeated_in_the_same_process(self):
        session = Session(followups=[{'message': 'follow-up only', 'requestId': 'next'}])
        result, processes, shown = self.run_turn('followup-fail-once', session)
        self.assertEqual(result['code'], 0, result); self.assertEqual(len(processes), 1)
        self.assertEqual([r['code'] for r in session.results], [0, 0])
        self.assertIn('answer-1', session.results[0]['output']); self.assertIn('answer-3', session.results[1]['output'])
        self.assertEqual(session.results[0]['output'].split('pid=')[1], session.results[1]['output'].split('pid=')[1])
        self.assertEqual([item['content'].endswith('FULL HISTORY') for item in self.inputs()][:1], [True])
        self.assertEqual([item['content'] for item in self.inputs()][1:], ['follow-up only', 'follow-up only'])
        self.assertEqual(len(session.accepted), 1); self.assertNotIn('code 503', shown)

    def test_followup_failure_with_dead_process_resumes_the_conversation(self):
        session = Session(followups=[{'message': 'follow-up only', 'requestId': 'next'}])
        result, processes, shown = self.run_turn('followup-fail-dead', session)
        self.assert_resumed(processes, 2)
        self.assertEqual(result['code'], 0, result)
        self.assertEqual([r['code'] for r in session.results], [0, 0])
        self.assertIn('answer-1 attempt=1', session.results[0]['output'])
        self.assertIn('answer-1 attempt=2', session.results[1]['output'], 'the follow-up itself is repeated in the resumed conversation')
        self.assertEqual([(item['attempt'], item['content'], item['resume']) for item in self.inputs()][1:],
                         [(1, 'follow-up only', ''), (2, 'follow-up only', 'agy-session')])
        self.assertNotIn('code 503', shown); self.assertNotIn('detail', result)

    def test_followup_interrupted_after_output_is_resumed_in_the_same_process(self):
        session = Session(followups=[{'message': 'follow-up only', 'requestId': 'next'}])
        result, processes, shown = self.run_turn('followup-midturn', session)
        self.assertEqual(result['code'], 0, result); self.assertEqual(len(processes), 1)
        self.assertEqual([r['code'] for r in session.results], [0, 0])
        self.assertIn('answer-1', session.results[0]['output'])
        continued = session.results[1]['output']
        self.assertLess(continued.index('partial answer'), continued.index('continued answer'))
        self.assertNotIn('partial answer', session.results[0]['output'])
        self.assertEqual([item['content'][:16] for item in self.inputs()][1:], ['follow-up only', '[YAAM host notic'])
        self.assertNotIn('500', shown); self.assertNotIn('detail', result)

    def test_each_turn_gets_its_own_attempts(self):
        # The first message spends every attempt (three fresh processes); the
        # follow-up, failing once in the fourth process, still gets its own.
        session = Session(followups=[{'message': 'follow-up only', 'requestId': 'next'}])
        result, processes, _ = self.run_turn('budget-reset', session)
        self.assertEqual(result['code'], 0, result); self.assertEqual(len(processes), 4)
        self.assertEqual([r['code'] for r in session.results], [0, 0])
        self.assertEqual([(item['attempt'], item['turn']) for item in self.inputs()], [(1, 1), (2, 1), (3, 1), (4, 1), (4, 2), (4, 3)])
        self.assertIn('answer-1 attempt=4', session.results[0]['output']); self.assertIn('answer-3 attempt=4', session.results[1]['output'])
        self.assertNotIn('errorKey', session.results[1])

    def test_stop_during_the_pause_returns_cancelled_without_a_new_process(self):
        for scenario in ('always-fail', 'midturn-exhausted'):
            with self.subTest(scenario=scenario):
                self.reset_peer(); runtime.reset()
                timer = threading.Timer(0.3, runtime.request_halt)
                timer.start()
                self.addCleanup(timer.cancel)
                started = time.monotonic()
                result, processes, _ = self.run_turn(scenario, Session(), delays=(3.0,))
                self.assertLess(time.monotonic() - started, 2.0)
                self.assertTrue(result['cancelled']); self.assertEqual(result['code'], -1)
                self.assertEqual(len(processes), 1); self.assertNotIn('detail', result)

    def test_closed_session_during_the_pause_reports_the_failure(self):
        for scenario, count in (('always-fail', 1), ('midturn-alive', 1), ('midturn-exit', 1)):
            with self.subTest(scenario=scenario):
                self.reset_peer()
                session = Session()
                original = session.poll_followup
                def closing():
                    session.closed = True
                    return original()
                session.poll_followup = closing
                result, processes, _ = self.run_turn(scenario, session, delays=(3.0,))
                self.assertEqual(len(processes), count, 'a closed session never gets a resumed process')
                self.assertEqual(result['code'], 1)
                self.assertEqual(result['errorKey'], 'Execution failed.')
                self.assertIn('503' if scenario == 'always-fail' else '500', result['detail'])
                self.assertEqual(len(self.inputs()), 1, 'no repeated send for a closed session')

    def test_text_only_turns_never_repeat(self):
        processes = []
        def factory(argv, cwd, timeout_ms, env):
            processes.append(argv)
            return JSONLineProcess([sys.executable, str(self.peer), 'always-fail', str(self.counter), str(self.log)], cwd, timeout_ms, env)
        with patch('engine.providers.resolve_binary', return_value='/agy'), \
                patch('engine.permission_rpc.JSONLineProcess', side_effect=factory), \
                patch('engine.antigravity.TRANSIENT_RETRY_DELAYS', (0.05,)), contextlib.redirect_stdout(io.StringIO()):
            result = run_antigravity_interactive('fixture-low', 'low', 'summarize', str(self.root), 8000, compaction=True)
        self.assertEqual(result['code'], 1); self.assertEqual(len(processes), 1)

    def test_continuation_notice_names_the_failure_and_the_host(self):
        notice = continuation_notice('  API error (attempt 1):\n INTERNAL (code 500): Internal error encountered.  ')
        self.assertTrue(notice.startswith('[YAAM host notice, not written by the user]'))
        self.assertIn('API error (attempt 1): INTERNAL (code 500): Internal error encountered.', notice)
        self.assertIn('do not repeat tool calls that already completed', notice)
        self.assertLess(len(continuation_notice('x' * 5000)), 1500)
        self.assertIn('unknown', continuation_notice(''))

    def test_transient_classifier(self):
        for text in (ELIGIBILITY_503, 'rpc error: code = Unavailable desc = transport is closing',
                     'HTTP 503 Service Unavailable', 'DEADLINE_EXCEEDED (code 504)', 'RESOURCE_EXHAUSTED (code 429): too many requests',
                     'dial tcp: i/o timeout', 'Get https://x: TLS handshake timeout', 'connection reset by peer',
                     'INTERNAL (code 500): internal error', 'Unable to verify account eligibility.', 'Print mode: auth timed out',
                     INTERNAL_500, NETWORK_ISSUE,
                     'error: odd wording\nAGY_ERROR: {"short_error":"request failed: unexpected EOF","status":"UNKNOWN","retryable":true,"error_id":"a-1"}'):
            self.assertTrue(transient_failure(text), text)
        for text in ('', ELIGIBILITY_403, 'UNAUTHENTICATED (code 401): not logged in', 'INVALID_ARGUMENT (code 400): bad model',
                     'RESOURCE_EXHAUSTED (code 429): quota exceeded for the day', 'internal error: bad arithmetic',
                     'Account ineligible: region out of scope', 'token expired, run agy login', 'Antigravity CLI ended before completing the response.',
                     'AGY_ERROR: {"short_error":"odd","retryable":false}',
                     'PERMISSION_DENIED (code 403): nope\nAGY_ERROR: {"short_error":"nope","retryable":true}'):
            self.assertFalse(transient_failure(text), text)
        report = native_error_report('error: x\nAGY_ERROR: {"short_error":"x","retryable":true,"error_id":"1"}\nAGY_ERROR: not json\n')
        self.assertEqual(report['retryable'], True)
        self.assertTrue(transient_failure('Something new', report))
        self.assertFalse(transient_failure('quota exceeded', report), 'settled wording wins over the report')
        self.assertEqual(native_error_report('no report here'), {})


if __name__ == '__main__':
    unittest.main()
