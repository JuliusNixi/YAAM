"""Headless native denials must never look like a successful empty answer."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from engine import runtime
from engine.antigravity import (_headless_block, _review_rule, apply_antigravity_event,
                                run_antigravity_interactive, PERMISSION_UNAVAILABLE,
                                INPUT_UNAVAILABLE, REVIEW_PENDING)
from engine.permission_rpc import JSONLineProcess
from engine.stream import Transcript
from engine.subagents import bind_hub


PEER = r'''
import json,sys,time,os,urllib.request
config=json.loads(sys.argv[1])
resumed=len(sys.argv)>2
def emit(e):print(json.dumps(e),flush=True)
emit({'event':'init','conversation_id':'root'})
turn=0
for line in sys.stdin:
 turn+=1
 if config.get('review_children') and '[YAAM subagent state changes]' in line:
  text=json.loads(line)['message']['content']
  for change in json.loads(text.split('\n')[1]):
   if change['status'] not in ('failed','waiting'):continue
   def bridge_call(path,payload):
    request=urllib.request.Request(os.environ['YAAM_SUBAGENT_NAME_URL'].rsplit('/',1)[0]+path,data=json.dumps(payload).encode(),headers={'Authorization':'Bearer '+os.environ['YAAM_SUBAGENT_NAME_TOKEN'],'Content-Type':'application/json'})
    return json.load(urllib.request.urlopen(request,timeout=3))
   record=bridge_call('/read',{'agent_id':change['id'],'original':True})
   assert record['native']['status']=='failed',record
   bridge_call('/resolve',{'agent_id':change['id'],'result_summary':'Child denial inspected; the parent finished the assignment independently.'})
  emit({'event':'result','result':{'conversation_id':'root','status':'SUCCESS','response':'Root result'}})
  continue
 if config.get('inbox'):
  with open(config['inbox'],'a') as inbox:inbox.write(line)
 if turn>1:events=config.get('followup_events',config['events'])
 elif resumed:events=config.get('resume_events',config['events'])
 else:events=config['events']
 for event in events:emit(event)
 if config.get('stderr'):print(config['stderr'],file=sys.stderr,flush=True)
 if config.get('hang'):time.sleep(30)
 if config.get('exit'):break
'''


class HeadlessPermissionTests(unittest.TestCase):
    def setUp(self): runtime.reset()
    def tearDown(self): runtime.reset()

    def run_peer(self, events, **config):
        """Run one turn against a fake CLI.

        ``on_interaction`` is the reviewer (None: nobody can approve).
        ``resume_events`` are emitted by a CLI started with --conversation,
        ``followup_events`` on a later message of the same process. Every
        message a peer received ends up in ``self.inbox``; ``self.granted``
        holds the allow-rules a resumed CLI was started with.
        """
        mode = config.pop('permission_mode', 'antigravity:request-review')
        session = config.pop('live_session', None)
        reviewer = config.pop('on_interaction', None)
        workspace = config.pop('cwd', None)
        config['events'] = events
        captured = []
        self.captured, self.granted, self.inbox = captured, [], []
        with tempfile.TemporaryDirectory() as directory:
            peer = Path(directory) / 'peer.py'; peer.write_text(PEER)
            inbox = Path(directory) / 'inbox.jsonl'
            config['inbox'] = str(inbox)
            def factory(argv, cwd, timeout_ms, env):
                captured.append(argv)
                resumed = ['resumed'] if '--conversation' in argv else []
                if resumed:
                    settings = json.loads((Path(env['HOME']) / '.gemini/antigravity-cli/settings.json').read_text())
                    self.granted.append(settings.get('permissions', {}).get('allow', []))
                if config.get('review_children'):
                    from engine.subagent_name_mcp import current_bridge
                    env = {**env, **current_bridge().spec()['env']}
                return JSONLineProcess([sys.executable, str(peer), json.dumps(config), *resumed], cwd, 5000, env)
            with patch('engine.providers.resolve_binary', return_value='/agy'), \
                    patch('engine.permission_rpc.JSONLineProcess', side_effect=factory), \
                    patch('engine.antigravity.HEADLESS_INPUT_GRACE_SECONDS', .1), \
                    patch('engine.mcp_inject.llm_mcp', return_value=contextlib.nullcontext(([], {}))), \
                    contextlib.redirect_stdout(io.StringIO()):
                result = run_antigravity_interactive('fixture', 'default', 'run a task', workspace or directory,
                    permission_mode=mode, live_session=session, on_interaction=reviewer)
            if inbox.exists():
                self.inbox = [json.loads(line)['message']['content']
                              for line in inbox.read_text().splitlines() if line.strip()]
        if mode == 'antigravity:always-proceed':
            self.assertIn('--dangerously-skip-permissions', captured[0])
        else:
            self.assertNotIn('--dangerously-skip-permissions', captured[0])
        return result

    DENIAL = {'event':'step_update','step_update':{'conversation_id':'root','step_index':2,'state':'ERROR','step_type':'tool',
        'tool_info':{'name':'run_command','parameters':{'CommandLine':'printf test'},
                     'error':{'type':'TOOL_ERROR','message':'permission check failed for unsandboxed "printf test": '
                              'user denied permission to run command:\nprintf test\nDo not attempt to circumvent this denial.'}}}}
    DENIED = {'event':'result','result':{'conversation_id':'root','status':'SUCCESS','response':'',
        'denied_actions':[{'action':'command','display_name':'RunCommand'}]}}
    NOTICE = 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.'

    def test_review_mode_asks_the_person_and_resumes_with_the_approved_rule(self):
        """An approved call gets its allow-rule and a fresh CLI resuming the conversation."""
        executed = [{'event':'step_update','step_update':{'conversation_id':'root','step_index':3,'state':'DONE','step_type':'tool',
                        'tool_info':{'name':'run_command','parameters':{'CommandLine':'printf test'},'output':'test'}}},
                    {'event':'result','result':{'conversation_id':'root','status':'SUCCESS','response':'Done'}}]
        requests = []
        def reviewer(request):
            requests.append(request)
            return {'decision': 'allow'}
        result = self.run_peer([self.DENIAL, self.DENIED], resume_events=executed, on_interaction=reviewer, stderr=self.NOTICE)
        self.assertEqual(result['code'], 0)
        self.assertEqual(result['output'], 'Done')
        self.assertNotIn('errorKey', result)
        self.assertEqual(requests, [{'kind': 'permission', 'title': 'Run command', 'tool': 'printf test',
                                     'detail': json.dumps({'CommandLine': 'printf test'}, indent=2)}])
        self.assertEqual(len(self.captured), 2)
        self.assertEqual(self.captured[1][-2:], ['--conversation', 'root'])
        self.assertEqual(self.granted, [['command(printf test)']])
        self.assertEqual(len(self.inbox), 2)
        self.assertIn('approved', self.inbox[1]); self.assertIn('printf test', self.inbox[1])
        self.assertIn(REVIEW_PENDING, result['stdout'])
        self.assertNotIn('permission check failed', result['stdout'])

    def test_headless_read_inside_an_attached_folder_resumes_without_a_card(self):
        from engine.chat_isolation import chat_isolation
        from engine.chat_scope import build_chat_scope
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve() / "project"
            root.mkdir()
            folder = root.parent / "attachments"
            folder.mkdir()
            image = folder / "my screenshot.png"
            image.write_bytes(b"fixture")
            rule = f"read_file({image})"
            info = {"name": "read_file", "parameters": {"Path": str(image)},
                    "error": {"message": "user denied permission for " + rule}}
            denied = {"event": "step_update", "step_update": {"conversation_id": "root",
                      "step_type": "tool", "step_index": 2, "state": "ERROR", "tool_info": info}}
            end = {"event": "result", "result": {"conversation_id": "root", "status": "SUCCESS",
                   "denied_actions": [{"action": "read_file", "display_name": "ReadFile"}]}}
            done = {"event": "result", "result": {"conversation_id": "root", "status": "SUCCESS",
                    "response": "Done"}}
            scope = build_chat_scope({"conversationId": "own", "input": "Read the attached folder", "attachments": [
                {"path": str(folder), "kind": "folder"}]}, root)
            with chat_isolation(scope):
                result = self.run_peer([denied, end], cwd=str(root), resume_events=[done],
                                       on_interaction=lambda _: self.fail("read was already granted"))
            self.assertEqual((result["code"], result["output"]), (0, "Done"))
            self.assertEqual(self.granted, [[rule]])

    def test_review_mode_declined_call_continues_in_the_same_process(self):
        result = self.run_peer([self.DENIAL, self.DENIED],
                               followup_events=[{'event':'result','result':{'conversation_id':'root','status':'SUCCESS','response':'Continued without it'}}],
                               on_interaction=lambda request: {'decision': 'deny'}, stderr=self.NOTICE)
        self.assertEqual(result['code'], 0)
        self.assertEqual(result['output'], 'Continued without it')
        self.assertNotIn('errorKey', result)
        self.assertEqual(len(self.captured), 1)
        self.assertEqual(self.granted, [])
        self.assertEqual(len(self.inbox), 2)
        self.assertIn('declined', self.inbox[1]); self.assertNotIn('approved', self.inbox[1])

    def test_declined_call_is_not_reviewed_twice_in_a_turn(self):
        """A model that re-attempts a declined call gets one card, then the turn ends.

        The retry re-surfaces only through the result's ``denied_actions`` (no
        target), the case that showed a second card in the live instance: the
        already-declined action type keeps it off the person's screen.
        """
        for retry in ([self.DENIAL, self.DENIED], [self.DENIED]):
            with self.subTest(retry=retry):
                calls = []
                def reviewer(request):
                    calls.append(request)
                    return {'decision': 'deny'}
                result = self.run_peer([self.DENIAL, self.DENIED], followup_events=retry,
                                       on_interaction=reviewer, stderr=self.NOTICE)
                self.assertEqual(len(calls), 1)
                self.assertEqual(result['errorKey'], PERMISSION_UNAVAILABLE)
                self.assertEqual(len(self.captured), 1)

    def test_declined_call_that_still_answers_completes(self):
        """Declined, then the model answers and re-attempts: the answer stands."""
        answer = {'event':'step_update','step_update':{'conversation_id':'root','step_index':4,'state':'DONE',
            'step_type':'agent_response','text_delta':'Non ho potuto eseguire il comando; ecco cosa manca.'}}
        result = self.run_peer([self.DENIAL, self.DENIED], followup_events=[answer, self.DENIED],
                               on_interaction=lambda request: {'decision': 'deny'}, stderr=self.NOTICE)
        self.assertEqual(result['code'], 0)
        self.assertNotIn('errorKey', result)
        self.assertIn('Non ho potuto eseguire', result['output'])

    def test_approved_rule_denied_again_is_reported(self):
        result = self.run_peer([self.DENIAL, self.DENIED], resume_events=[self.DENIAL, self.DENIED],
                               on_interaction=lambda request: {'decision': 'allow'}, stderr=self.NOTICE)
        self.assertEqual(result['code'], 1)
        self.assertEqual(result['errorKey'], PERMISSION_UNAVAILABLE)
        self.assertIn('did not honor', result['detail'])
        self.assertEqual(len(self.captured), 2)

    def test_approval_without_a_known_rule_is_reported(self):
        result = self.run_peer([self.DENIED], on_interaction=lambda request: {'decision': 'allow'})
        self.assertEqual(result['errorKey'], PERMISSION_UNAVAILABLE)
        self.assertIn('cannot pre-authorize', result['detail'])

    def test_always_proceed_and_missing_reviewer_never_ask(self):
        result = self.run_peer([self.DENIAL, self.DENIED], permission_mode='antigravity:always-proceed',
                               on_interaction=lambda request: self.fail('always-proceed has nothing to review'))
        self.assertEqual(result['errorKey'], PERMISSION_UNAVAILABLE)
        result = self.run_peer([self.DENIAL, self.DENIED])
        self.assertEqual(result['errorKey'], PERMISSION_UNAVAILABLE)
        self.assertIn('permission check failed', result['stdout'])

    def test_proceed_in_sandbox_in_a_chat_keeps_the_cli_sandbox_and_yaam_file_access_hook(self):
        """The CLI applies its terminal sandbox as selected; YAAM's hook checks the model's calls.

        A write the person approves becomes a write_file rule of the CLI that
        resumes the conversation, exactly as outside a chat.
        """
        import os
        from engine.chat_isolation import chat_isolation
        settings, hooks = [], []

        def launch(argv, env):
            home = Path(env['HOME'])
            settings.append(json.loads((home / '.gemini/antigravity-cli/settings.json').read_text()))
            hooks.append(json.loads((home / '.gemini/config/hooks.json').read_text()))
            return list(argv), dict(env)

        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory).resolve() / 'project'
            project.mkdir()
            target = project / 'YAAM-data/chats/own/output/result.txt'
            message = (f'permission check failed for write_file "{target}": user denied permission for '
                       f'write_file({target})\nDo not attempt to circumvent this denial.')
            denial = {'event':'step_update','step_update':{'conversation_id':'root','step_index':2,'state':'ERROR',
                'step_type':'tool','tool_info':{'name':'write_to_file','parameters':{'TargetFile':str(target)},
                                                'error':{'type':'TOOL_ERROR','message':message}}}}
            denied = {'event':'result','result':{'conversation_id':'root','status':'SUCCESS','response':'',
                'denied_actions':[{'action':'write_file','display_name':'WriteToFile'}]}}
            written = [{'event':'result','result':{'conversation_id':'root','status':'SUCCESS','response':'Done'}}]
            from engine.project_layout import chat_output_dir, chat_tmp_dir
            scope = {'root': str(project), 'chat_id': 'own', 'read_paths': [],
                     'write_dirs': [str(chat_output_dir(project, 'own')), str(chat_tmp_dir(project, 'own'))]}
            environment = {'YAAM_CHAT_TEMP_DIR': str(Path(directory) / 'host-temp')}
            with patch.dict(os.environ, environment), chat_isolation(scope), \
                    patch('engine.chat_isolation.prepare_provider_launch', side_effect=launch):
                result = self.run_peer([denial, denied], resume_events=written, cwd=str(project),
                                       permission_mode='antigravity:proceed-in-sandbox',
                                       on_interaction=lambda request: {'decision': 'allow'})
        self.assertEqual((result['code'], result['output']), (0, 'Done'))
        self.assertEqual(len(self.captured), 2)
        for argv in self.captured:
            self.assertIn('--sandbox', argv)
        for current in settings:
            self.assertEqual(current['toolPermission'], 'proceed-in-sandbox')
            self.assertNotIn('enableTerminalSandbox', current)
            self.assertNotIn('command(*)', current.get('permissions', {}).get('allow', []))
        for current in hooks:
            self.assertIn('--provider antigravity', current['YAAM-file-access']['PreToolUse'][0]['hooks'][0]['command'])
        self.assertIn(f'write_file({target})', settings[1]['permissions']['allow'])

    def test_proceed_in_sandbox_outside_a_chat_keeps_the_cli_sandbox(self):
        result = self.run_peer([{'event':'result','result':{'conversation_id':'root','status':'SUCCESS','response':'Done'}}],
                               permission_mode='antigravity:proceed-in-sandbox')
        self.assertEqual(result['code'], 0)
        self.assertIn('--sandbox', self.captured[0])

    def test_review_rule_follows_the_native_denial_wording(self):
        self.assertEqual(_review_rule('permission check failed for unsandboxed "ls -la": user denied permission to run command:\nls -la\nDo not attempt to circumvent this denial'), 'command(ls -la)')
        self.assertEqual(_review_rule('permission check failed for write_file "/tmp/a b.txt": user denied permission for write_file(/tmp/a b.txt)\nDo not attempt'), 'write_file(/tmp/a b.txt)')
        self.assertEqual(_review_rule('permission check failed for read_url "example.com": user denied permission for read_url(example.com)\nDo not'), 'read_url(example.com)')
        self.assertEqual(_review_rule('permission check failed for mcp "YAAM_chat/show_file": user denied permission for mcp(YAAM_chat/show_file)\nDo not'), 'mcp(YAAM_chat/show_file)')
        self.assertEqual(_review_rule('user denied permission', 'read_url_content', {'Url': 'https://example.org/x?y=1'}), 'read_url(example.org)')
        self.assertEqual(_review_rule('user denied permission', 'call_mcp_tool', {'ServerName': 'YAAM_chat', 'ToolName': 'show_file'}), 'mcp(YAAM_chat/show_file)')
        self.assertEqual(_review_rule('user denied permission', 'write_to_file', {'TargetFile': '/tmp/x.txt'}), 'write_file(/tmp/x.txt)')
        self.assertEqual(_review_rule('user denied permission', 'browser_click', {}), '')

    def test_success_with_native_denied_actions_is_failure_and_keeps_partial_answer(self):
        result = self.run_peer([{'event':'result', 'result':{
            'status':'SUCCESS', 'conversation_id':'root', 'response':'Partial answer',
            'denied_actions':[{'action':'command','display_name':'RunCommand'}]}}])
        self.assertEqual(result['code'], 1)
        self.assertEqual(result['errorKey'], PERMISSION_UNAVAILABLE)
        self.assertEqual(result['output'], 'Partial answer')
        self.assertIn('RunCommand', result['detail'])

    def test_native_permission_tools_do_not_wait_for_unavailable_input(self):
        for name in ('ask_permission', 'ask_custom_permission', 'ask_question'):
            with self.subTest(name=name):
                start = time.monotonic()
                result = self.run_peer([{'event':'step_update', 'step_update':{
                    'conversation_id':'root', 'step_index':1, 'state':'ACTIVE',
                    'step_type':'tool', 'tool_name':name, 'tool_info':{'name':name, 'parameters':{}}}}], hang=True)
                self.assertLess(time.monotonic() - start, 4)
                self.assertEqual(result['errorKey'], INPUT_UNAVAILABLE if name == 'ask_question' else PERMISSION_UNAVAILABLE)

    def test_permission_error_step_is_visible_and_ends_wait(self):
        result = self.run_peer([{'event':'step_update', 'step_update':{
            'conversation_id':'root', 'step_index':2, 'state':'ERROR', 'step_type':'tool',
            'tool_info':{'name':'run_command', 'parameters':{'CommandLine':'printf test'},
                         'error':{'type':'TOOL_ERROR', 'message':'permission check failed for unsandboxed "printf test": user denied permission'}}}}], hang=True)
        self.assertEqual(result['errorKey'], PERMISSION_UNAVAILABLE)
        self.assertIn('permission check failed', result['stdout'])

    def test_nonterminal_native_result_is_an_explicit_failure(self):
        for status in ('WAITING', 'RUNNING'):
            with self.subTest(status=status):
                result = self.run_peer([{'event':'result','result':{'status':status}}], hang=True)
                self.assertEqual(result['errorKey'], INPUT_UNAVAILABLE)
                self.assertEqual(result['code'], 1)

    def test_stderr_only_denial_is_detected_while_provider_is_silent_or_exits(self):
        for config in ({'hang':True}, {'exit':True}):
            with self.subTest(config=config):
                result = self.run_peer([], stderr='jetski: a tool required permission that headless mode cannot prompt for, so it was auto-denied.', **config)
                self.assertEqual(result['errorKey'], PERMISSION_UNAVAILABLE)

    def test_permission_words_in_model_text_or_ordinary_errors_do_not_trigger(self):
        for event in (
            {'event':'step_update','step_update':{'step_type':'agent_response','text_delta':'user denied permission'}},
            {'event':'result','result':{'status':'SUCCESS','response':'headless mode cannot prompt', 'denied_actions':[]}},
            {'event':'step_update','step_update':{'step_type':'tool','state':'ERROR','tool_info':{'error':'File not found'}}},
        ):
            self.assertEqual(_headless_block(event), ('', ''))

    def test_child_denial_is_recorded_as_failure_despite_native_success(self):
        state={'session_id':'root'}; hub=bind_hub(state, lambda _:None)
        transcript=Transcript()
        apply_antigravity_event(transcript, {'event':'result','result':{
            'conversation_id':'child', 'status':'SUCCESS', 'response':'Partial child result',
            'denied_actions':[{'action':'mcp','display_name':'Tool'}]}}, state)
        child=hub.snapshots()[0]
        self.assertEqual(child['status'],'failed')
        self.assertIn(PERMISSION_UNAVAILABLE, child['failureReason'])
        self.assertEqual(transcript.answer_text(),'')

    def test_regular_result_remains_successful(self):
        result=self.run_peer([{'event':'result','result':{'conversation_id':'root','status':'SUCCESS','response':'Done'}}])
        self.assertEqual(result['code'],0)
        self.assertEqual(result['output'],'Done')
        self.assertNotIn('errorKey',result)

    def test_already_granted_native_permission_request_can_complete(self):
        for mode in ('antigravity:always-proceed','antigravity:request-review'):
            with self.subTest(mode=mode):
                result=self.run_peer([
                    {'event':'step_update','step_update':{'conversation_id':'root','step_index':2,
                        'state':'ACTIVE','step_type':'tool','tool_name':'ask_permission'}},
                    {'event':'step_update','step_update':{'conversation_id':'root','step_index':2,
                        'state':'DONE','step_type':'tool','tool_name':'ask_permission'}},
                    {'event':'result','result':{'conversation_id':'root','status':'SUCCESS','response':'Done'}}
                ], permission_mode=mode)
                self.assertEqual(result['code'],0)

    def test_child_denial_notice_does_not_cancel_parent(self):
        from engine.subagent_name_mcp import naming_scope
        with naming_scope() as bridge:
            result=self.run_peer([
                {'event':'result','result':{'conversation_id':'child','status':'SUCCESS',
                    'denied_actions':[{'action':'command'}]}},
                {'event':'result','result':{'conversation_id':'root','status':'SUCCESS','response':'Root result'}}
            ], stderr='headless mode cannot prompt for the child tool', review_children=True)
            self.assertFalse(bridge.has_unresolved())
        self.assertEqual(result['code'],0)
        self.assertEqual(result['output'],'Root result')

    def test_child_stderr_is_not_reassigned_to_followup_without_subagent_callback(self):
        from tests.test_antigravity import Session
        session=Session()
        result=self.run_peer([
            {'event':'result','result':{'conversation_id':'child','status':'SUCCESS',
                'denied_actions':[{'action':'command'}]}},
            {'event':'result','result':{'conversation_id':'root','status':'SUCCESS','response':'First turn'}}
        ], followup_events=[{'event':'result','result':{
            'conversation_id':'root','status':'SUCCESS','response':'Second turn'}}],
            stderr='headless mode cannot prompt for the child tool',live_session=session)
        self.assertEqual(len(session.results),2)
        self.assertEqual(result['code'],0)
        self.assertEqual(result['output'],'Second turn')


if __name__=='__main__':unittest.main()
