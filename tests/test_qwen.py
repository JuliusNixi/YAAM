"""Qwen SDK peers: same pipe/session, native metadata and shared publications."""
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
from engine.permission_rpc import JSONLineProcess
from engine.qwen import QwenContextTracker, QwenSessionEvents, _child_final_answer, _efforts, apply_qwen_event, qwen_environment, run_qwen_interactive
from engine.stream import Transcript
from engine.subagents import SubagentHub


PEER = r'''
import json, os, pathlib, sys
mode = sys.argv[1]
if mode == 'settings':
 home = pathlib.Path(os.environ['QWEN_HOME'])
 settings = json.loads((home/'settings.json').read_text())
 assert settings['model']['name'] == 'test'
 pathlib.Path(os.environ['QWEN_RUNTIME_DIR']).mkdir(parents=True)
sid = 'qwen-single-session'
turn = 0
def emit(x): print(json.dumps(x), flush=True)
def done(error=False):
 text='answer-%d pid=%d' % (turn, os.getpid())
 if not error:
  emit({'type':'assistant','session_id':sid,'message':{'id':'a%d'%turn,'content':[{'type':'text','text':text}],'usage':{'input_tokens':100,'output_tokens':5,'cache_read_input_tokens':80}}})
 emit({'type':'result','session_id':sid,'is_error':error,'result':'Interrupted' if error else text,'usage':{'input_tokens':9000000}})
for line in sys.stdin:
 e=json.loads(line)
 if e.get('type')=='control_request':
  name=e['request']['subtype'];identity=e['request_id'];body={}
  if name=='initialize':body={'subtype':name,'session_id':sid}
  elif name=='get_context_usage':body={'subtype':name,'totalTokens':100+turn,'contextWindowSize':1000000,'isEstimated':False}
  if name=='interrupt' and mode in ('active-late-ack','active-late-reject'):done()
  denied=name=='interrupt' and mode=='active-late-reject'
  emit({'type':'control_response','response':{'subtype':'error' if denied else 'success','error':'rejected' if denied else None,'request_id':identity,'response':body}})
  if name=='interrupt' and not mode.startswith('active-late'):done(True)
 elif e.get('type')=='user':
  turn+=1
  assert e['session_id']==sid
  if turn>1:
   assert 'follow-up only' in e['message']['content']
   assert 'FULL HISTORY' not in e['message']['content']
  if not mode.startswith('active') or turn>1:done()
'''


class Live:
    def __init__(self, active=False):
        self.active = active
        self.polled = False
        self.completed = []
        self.accepted = []
        self.activations = []
        self.rejected = []
        self.idle_count = 0

    def poll_followup(self):
        if self.active and not self.polled:
            self.polled = True
            return {'id': 'next', 'message': 'follow-up only'}

    def activate_followup(self, item, active=False): self.activations.append(active)
    def accepted_followup(self, item): self.accepted.append(item)
    def reject_followup(self, item, error): self.rejected.append(error)
    def complete_turn(self, result): self.completed.append(result)
    def wait_followup(self, timeout, on_idle=None):
        self.idle_count += 1
        if not self.active and self.idle_count == 1:
            return {'id': 'next', 'message': 'follow-up only'}


class QwenTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=os.environ.get('YAAM_CHAT_TEMP_DIR'))
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        runtime.reset()

    def peer(self, mode, *, use_environment=False, **kwargs):
        peer = self.root / 'peer.py'
        peer.write_text(PEER)
        spawned = []
        def process(argv, cwd, timeout_ms, env):
            spawned.append(argv)
            return JSONLineProcess([sys.executable, '-u', str(peer), mode], cwd, timeout_ms, env)
        with patch('engine.qwen._binary', return_value='qwen'), \
             patch('engine.qwen.JSONLineProcess', side_effect=process), \
             (contextlib.nullcontext() if use_environment else
              patch('engine.qwen.qwen_environment', return_value=contextlib.nullcontext(([], {})))), \
             patch('engine.mcp_inject.llm_mcp', return_value=contextlib.nullcontext(([], {}))), \
             contextlib.redirect_stdout(io.StringIO()):
            result = run_qwen_interactive('test', 'default', 'FULL HISTORY', str(self.root), 5000, **kwargs)
        return result, spawned

    def test_idle_followup_preserves_pid_and_session(self):
        live = Live()
        result, spawned = self.peer('idle', live_session=live)
        self.assertEqual(result['code'], 0)
        self.assertEqual(len(spawned), 1)
        self.assertEqual(len(live.completed), 2)
        pids = [re.search(r'pid=(\d+)', item['output']).group(1) for item in live.completed]
        self.assertEqual(len(set(pids)), 1)
        self.assertEqual(live.activations, [False])
        self.assertEqual(len(live.accepted), 1)
        self.assertEqual(result['context']['used'], 102)

    def test_active_followup_interrupts_only_turn(self):
        live = Live(active=True)
        result, spawned = self.peer('active', live_session=live)
        self.assertEqual(result['code'], 0)
        self.assertEqual(len(spawned), 1)
        self.assertEqual(live.activations, [True])
        self.assertEqual(len(live.accepted), 1)
        self.assertNotIn('Interrupted', result['output'])
        self.assertEqual(len(live.completed), 1)

    def test_active_natural_completion_waits_for_interrupt_ack(self):
        live = Live(active=True)
        result, spawned = self.peer('active-late-ack', live_session=live)
        self.assertEqual(result['code'], 0)
        self.assertEqual(len(spawned), 1)
        self.assertEqual(len(live.accepted), 1)
        self.assertIn('answer-2', result['output'])

    def test_late_interrupt_rejection_never_delivers_followup(self):
        live = Live(active=True)
        result, spawned = self.peer('active-late-reject', live_session=live)
        self.assertEqual(result['code'], 0)
        self.assertEqual(len(spawned), 1)
        self.assertFalse(live.accepted)
        self.assertEqual(live.rejected, ['rejected'])
        self.assertNotIn('answer-2', result['output'])

    def test_text_only_uses_no_tool_budget_and_no_mcp(self):
        result, spawned = self.peer('idle', compaction=True)
        self.assertEqual(result['code'], 0)
        argv = spawned[0]
        self.assertEqual(argv[argv.index('--max-tool-calls') + 1], '0')
        self.assertIn('--system-prompt', argv)

    def test_text_only_protocol_reads_settings_and_finishes(self):
        from engine.chat_isolation import chat_isolation, prepare_provider_launch, provider_runtime_directory

        root = self.root.resolve()
        environment = {name: str(root / name.lower()) for name in (
            'HOME', 'QWEN_HOME', 'CODEX_HOME', 'GROK_HOME', 'CLAUDE_CONFIG_DIR')}
        scope = {'root': str(root), 'chat_id': 'own', 'read_paths': [], 'write_dirs': []}
        launches = []

        def synthetic_launch(argv, env):
            # The real launch preparation, then the synthetic stdio peer instead of a native CLI.
            prepared_argv, prepared = prepare_provider_launch(argv, env)
            self.assertEqual(prepared_argv, argv)
            self.assertTrue(Path(prepared['QWEN_HOME']).is_relative_to(provider_runtime_directory()))
            launches.append(prepared_argv)
            return argv, prepared

        with patch.dict(os.environ, environment), chat_isolation(scope), \
             patch('engine.chat_isolation.prepare_provider_launch', side_effect=synthetic_launch):
            for option in ('compaction', 'typing_hints'):
                with self.subTest(option=option):
                    result, spawned = self.peer('settings', use_environment=True, **{option: True})
                    self.assertEqual(result['code'], 0)
                    self.assertIn('answer-1', result['output'])
                    self.assertIn('--chat-recording=false', spawned[0])
                    self.assertIn('--safe-mode', spawned[0])
                    self.assertEqual(spawned[0][spawned[0].index('--max-tool-calls') + 1], '0')
        self.assertEqual(len(launches), 2)

    def test_context_uses_last_prompt_not_cumulative_bill_or_child(self):
        tracker = QwenContextTracker('test')
        tracker.feed({'type':'assistant','message':{'usage':{'input_tokens':100,'output_tokens':5,'cache_read_input_tokens':80}}})
        self.assertEqual(tracker.used, 105)
        tracker.feed({'type':'result','usage':{'input_tokens':9000000}})
        tracker.feed({'type':'assistant','parent_tool_use_id':'child','message':{'usage':{'input_tokens':12}}})
        self.assertEqual(tracker.used, 105)
        tracker.feed({'type':'control_response','response':{'response':{'subtype':'get_context_usage','totalTokens':0,'isEstimated':True,'contextWindowSize':1000000}}})
        self.assertEqual(tracker.used, 105)
        self.assertEqual(tracker.total, 1000000)
        tracker.feed({'type':'control_response','response':{'response':{'subtype':'get_context_usage','totalTokens':85,'isEstimated':False,'contextWindowSize':1000000}}})
        self.assertEqual(tracker.used, 85)
        self.assertFalse(tracker.compactions)

    def test_native_compaction_events_only(self):
        tracker = QwenContextTracker('test')
        tracker.feed({'type':'system','subtype':'compaction_started','uuid':'one'})
        tracker.feed({'type':'system','subtype':'chat_compressed','uuid':'two','data':{'originalTokenCount':500,'newTokenCount':100}})
        self.assertEqual(len(tracker.compactions), 1)
        self.assertEqual(tracker.compactions[0]['status'], 'completed')
        self.assertEqual(tracker.compactions[0]['afterTokens'], 100)

    def compression_record(self, **updates):
        return {'uuid':'compression-one','sessionId':'owned-session','type':'system',
                'subtype':'chat_compression','systemPayload':{'info':{
                    'compressionStatus':1,'originalTokenCount':98000,'newTokenCount':21000,
                    'triggerReason':'token_limit'},'compressedHistory':'private '*500000}, **updates}

    def test_recording_tail_is_bounded_metadata_only_and_no_fictitious_start(self):
        tracker = QwenContextTracker('test')
        tail = QwenSessionEvents(self.root / 'runtime', self.root, 'owned-session', tracker)
        tail.path.parent.mkdir(parents=True)
        tail.path.write_text(json.dumps(self.compression_record())+'\n')
        tail.poll()
        self.assertLessEqual(tail.offset, tail.POLL_LIMIT)
        self.assertLessEqual(len(tail.header), tail.HEADER_LIMIT)
        self.assertEqual(tracker.compactions, [{'id':'compression-one','provider':'qwen',
            'status':'completed','trigger':'auto','beforeTokens':98000,'afterTokens':21000}])
        self.assertNotIn('private', json.dumps(tracker.snapshot()))
        self.assertFalse(tracker.used_known)
        for _ in range(5): tail.poll()
        self.assertEqual(len(tracker.compactions), 1)

    def test_recording_tail_rejects_other_sessions_and_handles_partial_append(self):
        tracker = QwenContextTracker('test')
        tail = QwenSessionEvents(self.root / 'runtime', self.root, 'owned-session', tracker)
        tail.path.parent.mkdir(parents=True)
        invalid = self.compression_record(sessionId='different-session')
        invalid['systemPayload']['compressedHistory'] = []
        tail.path.write_text(json.dumps(invalid)+'\n')
        tail.poll()
        self.assertFalse(tracker.compactions)
        record = self.compression_record()
        record['systemPayload']['compressedHistory'] = []
        data = json.dumps(record)+'\n'
        with tail.path.open('a') as stream: stream.write(data[:100])
        tail.poll()
        self.assertFalse(tracker.compactions)
        with tail.path.open('a') as stream: stream.write(data[100:])
        tail.poll()
        self.assertEqual(len(tracker.compactions), 1)
        tail.path.write_text(data)
        tail.poll()
        self.assertEqual(len(tracker.compactions), 1)

    def test_recording_tail_does_not_follow_a_session_symlink_outside_own_runtime(self):
        tracker = QwenContextTracker('test')
        tail = QwenSessionEvents(self.root / 'runtime', self.root, 'owned-session', tracker)
        tail.path.parent.mkdir(parents=True)
        outside = self.root / 'unrelated.jsonl'
        outside.write_text(json.dumps(self.compression_record()))
        tail.path.symlink_to(outside)
        tail.poll()
        self.assertFalse(tracker.compactions)
        self.assertEqual(tail.offset, 0)

    def test_efforts_come_from_native_model_capabilities(self):
        self.assertEqual(_efforts({}), (['default'], 'default'))
        self.assertEqual(_efforts({'capabilities':{'reasoning':{'thinking':True,'toggleOnly':True}}}), (['none','default'],'default'))
        self.assertEqual(_efforts({'capabilities':{'reasoning':{'thinking':True,'efforts':['low','medium','xhigh'],'defaultEffort':'xhigh','canDisable':False}}}), (['default','low','medium','xhigh'],'xhigh'))

    def test_environment_never_copies_shared_history_or_memory(self):
        source = self.root / 'source'
        source.mkdir()
        (source / 'settings.json').write_text(json.dumps({'env':{'SECRET_KEY':'fake','UNRELATED':'omitted'},'modelProviders':{'openai':[{'id':'model','envKey':'SECRET_KEY','generationConfig':{'extra_body':{'reasoning_effort':'low'}}}]},'model':{'name':'model'},'hooks':{'PreCompact':['untrusted']},'security':{'auth':{'selectedType':'openai'}}}))
        (source / 'oauth_creds.json').write_text('{"token":"fake"}')
        (source / 'memory.md').write_text('private')
        (source / 'sessions').mkdir()
        with patch.dict(os.environ, {'QWEN_HOME':str(source)}):
            with qwen_environment(model='model', effort='high') as (_, env):
                home = Path(env['QWEN_HOME'])
                self.assertTrue(home.name.startswith('provider-qwen-'))
                self.assertFalse((home / 'memory.md').exists())
                self.assertFalse((home / 'sessions').exists())
                safe = json.loads((home / 'settings.json').read_text())
                self.assertNotIn('hooks', safe)
                self.assertEqual(safe['env'], {'SECRET_KEY':'fake'})
                self.assertEqual(safe['model']['reasoningEffort'], 'high')
                self.assertNotIn('reasoning_effort', safe['modelProviders']['openai'][0]['generationConfig']['extra_body'])
            self.assertFalse(home.exists())

    def test_text_only_home_is_inside_the_chat_runtime(self):
        from engine.chat_isolation import chat_isolation, current_scope, prepare_provider_launch, provider_runtime_directory
        from engine.project_layout import chat_tmp_dir

        root = self.root.resolve()
        source = root / 'qwen-settings'
        source.mkdir()
        (source / 'settings.json').write_text(json.dumps({
            'model': {'name': 'previous-model'},
            'modelProviders': {'openai': [{'id': 'deepseek-chat', 'envKey': 'FIXTURE_KEY'}]},
            'env': {'FIXTURE_KEY': 'synthetic-credential'},
        }))
        (source / 'oauth_creds.json').write_text('{"token":"synthetic-auth"}')
        environment = {'HOME': str(root / 'user'), 'QWEN_HOME': str(source),
                       'CODEX_HOME': str(root / 'user/.codex'),
                       'GROK_HOME': str(root / 'user/.grok'),
                       'CLAUDE_CONFIG_DIR': str(root / 'user/.claude')}
        scope = {'root': str(root), 'chat_id': 'own', 'read_paths': [], 'write_dirs': []}
        with patch.dict(os.environ, environment), chat_isolation(scope):
            with qwen_environment(True, model='deepseek-chat', effort='high') as (_, env):
                home = Path(env['QWEN_HOME'])
                runtime_dir = provider_runtime_directory()
                self.assertEqual(home.parent, runtime_dir)
                self.assertEqual(runtime_dir.parent, chat_tmp_dir(root, 'own'))
                self.assertEqual(current_scope()['write_dirs'], [])
                argv, launch_env = prepare_provider_launch(['qwen'], env)
                # The CLI starts as is, under its own permission mode.
                self.assertEqual(argv, ['qwen'])
                self.assertEqual(launch_env['QWEN_HOME'], str(home))
                safe = json.loads((home / 'settings.json').read_text())
                self.assertEqual(safe['model']['name'], 'deepseek-chat')
                self.assertEqual(safe['model']['reasoningEffort'], 'high')
                self.assertEqual(safe['env'], {'FIXTURE_KEY': 'synthetic-credential'})
                self.assertNotIn('hooks', safe, 'a text-only run has no tools to check')
                self.assertEqual(json.loads((home / 'oauth_creds.json').read_text()), {'token': 'synthetic-auth'})
            self.assertFalse(home.exists())
            self.assertTrue(runtime_dir.exists())
        self.assertFalse(runtime_dir.exists())

    def test_a_chat_turn_runs_yaam_file_access_hook_and_text_only_runs_keep_safe_mode(self):
        from engine.chat_isolation import chat_isolation
        from engine.qwen import _argv

        root = self.root.resolve()
        environment = {name: str(root / name.lower()) for name in (
            'HOME', 'QWEN_HOME', 'CODEX_HOME', 'GROK_HOME', 'CLAUDE_CONFIG_DIR')}
        scope = {'root': str(root), 'chat_id': 'own', 'read_paths': [],
                 'write_dirs': [str(root / 'YAAM-data/chats/own' / name) for name in ('output', 'tmp', 'media')]}
        with patch.dict(os.environ, environment), chat_isolation(scope), \
             patch('engine.qwen._binary', return_value='qwen'):
            with qwen_environment(False) as (_, env):
                settings = json.loads((Path(env['QWEN_HOME']) / 'settings.json').read_text())
                [group] = settings['hooks']['PreToolUse']
                self.assertEqual(group['matcher'], '*')
                self.assertIn('file_access_hook.py', group['hooks'][0]['command'])
                self.assertIn('--provider qwen', group['hooks'][0]['command'])
            # Safe mode would switch every hook off: only runs without tools keep it.
            self.assertNotIn('--safe-mode', _argv('m', 'default', hooks=True))
            self.assertIn('--safe-mode', _argv('m', 'plan'))

    def test_scoped_chat_and_typing_hints_also_use_the_owned_runtime(self):
        from engine.chat_isolation import chat_isolation, provider_runtime_directory

        root = self.root.resolve()
        scope = {'root': str(root), 'chat_id': 'own', 'read_paths': [],
                 'write_dirs': [str(root / 'YAAM-data/chats/own/tmp')]}
        environment = {name: str(root / name.lower()) for name in (
            'HOME', 'QWEN_HOME', 'CODEX_HOME', 'GROK_HOME', 'CLAUDE_CONFIG_DIR')}
        with patch.dict(os.environ, environment), chat_isolation(scope):
            for text_only in (False, True):
                with self.subTest(text_only=text_only):
                    with qwen_environment(text_only) as (_, env):
                        self.assertEqual(Path(env['QWEN_HOME']).parent, provider_runtime_directory())
                        self.assertTrue(Path(env['QWEN_RUNTIME_DIR']).is_relative_to(provider_runtime_directory()))

    def test_subagent_native_id_aliases_and_failure(self):
        out, state = Transcript(), {}
        hub = SubagentHub()
        state['subagents'] = hub
        hub.spawn('call-123', 'task', {'description':'Verificare anteprime','prompt':'Controllare il PDF'})
        apply_qwen_event(out, {'type':'system','subtype':'task_started','data':{'task_id':'agent-123','tool_use_id':'call-123','description':'Verificare anteprime'}}, state)
        apply_qwen_event(out, {'type':'assistant','parent_tool_use_id':'call-123','message':{'id':'a','content':[{'type':'text','text':'Verifica eseguita'}]}}, state)
        apply_qwen_event(out, {'type':'system','subtype':'task_notification','data':{'task_id':'agent-123','tool_use_id':'call-123','status':'failed','error':'File non disponibile'}}, state)
        rows = hub.snapshots()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['status'], 'failed')
        self.assertIn('File non disponibile', rows[0]['failureReason'])
        self.assertIn('agent-123', [rows[0]['id'], *rows[0].get('aliases', [])])
        self.assertNotIn('Verifica eseguita', out.answer_text())
        apply_qwen_event(out, {'type':'system','subtype':'task_started','data':{
            'task_id':'monitor-123','tool_use_id':'monitor-call','description':'Waiting for files'}}, state)
        self.assertEqual(len(hub.snapshots()), 1)

    def test_unexecuted_authenticated_call_is_one_localized_error(self):
        from unittest.mock import Mock
        from engine.native_mcp_routing import UNEXECUTED_FIELD, UNEXECUTED_KEYS
        from engine.qwen import _turn_result
        out, state = Transcript(), {}
        out.answer('Risposta completa.')
        reason = 'Call not executed: create_task. The model did not repeat it with the authentication YAAM requires.'
        apply_qwen_event(out, {'type':'result','session_id':'s','is_error':True,'subtype':'error_during_execution',
                               'error':{'message':reason},'result':reason,UNEXECUTED_FIELD:['create_task']}, state)
        # The host shows the localized error box; the transcript keeps no English copy.
        self.assertNotIn('not executed', out.text())
        io = Mock(cancelled=False); io.stderr_text.return_value = ''
        tracker = Mock(); tracker.snapshot.return_value = {}
        result = _turn_result(out, tracker, io, 1, reason, ['create_task'])
        self.assertEqual((result['errorKey'], result['vars']), (UNEXECUTED_KEYS[0], {'tools':'create_task'}))
        self.assertNotIn('detail', result)
        self.assertEqual((result['stderr'], result['output'], result['code']), ('', 'Risposta completa.', 1))
        other = _turn_result(out, tracker, io, 1, 'Real native error')
        self.assertEqual((other['errorKey'], other['detail']), ('Execution failed.', 'Real native error'))
        apply_qwen_event(out, {'type':'result','session_id':'s','is_error':True,'error':{'message':'Real native error'}}, state)
        self.assertIn('Real native error', out.text())

    def test_background_launch_is_a_receipt_not_a_completed_result(self):
        out, state = Transcript(), {'subagents':SubagentHub()}
        apply_qwen_event(out, {'type':'assistant','message':{'id':'launch','content':[{
            'type':'tool_use','id':'call-background','name':'agent','input':{
                'description':'Verificare una stringa','prompt':'Contare TEST','run_in_background':True}}]}}, state)
        receipt = ('Background agent launched successfully.\ntask_id: agent-background (internal ID)\n'
                   'The agent is working in the background. Its result arrives in a later turn.')
        apply_qwen_event(out, {'type':'user','message':{'content':[{'type':'tool_result',
            'tool_use_id':'call-background','content':receipt}]}}, state)
        record = state['subagents'].snapshots()[0]
        self.assertEqual(record['status'], 'running')
        self.assertFalse(record.get('answerText'))
        self.assertIn('agent-background', [record['id'], *record.get('aliases',[])])
        apply_qwen_event(out, {'type':'system','subtype':'task_notification','data':{
            'task_id':'agent-background','tool_use_id':'call-background','status':'completed'}}, state)
        record = state['subagents'].snapshots()[0]
        self.assertEqual(record['status'], 'waiting'); self.assertEqual(record['nativeStatus'], 'completed')
        self.assertFalse(record.get('answerText'))

    def child_transcript(self, records, *, session='qwen-current', child='agent-current'):
        runtime = self.root / 'private-runtime'
        project = re.sub(r'[^a-zA-Z0-9]', '-', str(self.root.resolve()))
        path = runtime / 'projects' / project / 'subagents' / session / f'agent-{child}.jsonl'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(''.join(json.dumps({'sessionId': session, 'agentId': child, 'isSidechain': True, **row}) + '\n'
                                for row in records))
        return path, {'QWEN_RUNTIME_DIR': str(runtime)}

    def test_terminal_notification_recovers_final_answer_omitted_by_native_sdk(self):
        path, env = self.child_transcript([
            {'type': 'user', 'message': {'parts': [{'text': 'Wait then greet'}]}},
            {'type': 'assistant', 'message': {'parts': [{'text': 'private reasoning', 'thought': True}, {'text': 'I will wait.'}]}},
            {'type': 'tool_result', 'message': {'parts': [{'text': 'process output'}]}},
            {'type': 'assistant', 'message': {'parts': [{'text': 'Ciao!'}]}},
        ])
        state = {'subagents': SubagentHub(), 'session_id': 'qwen-current'}
        state['subagents'].spawn('call-current', 'agent', {'prompt': 'Wait then greet'})
        out = Transcript()
        apply_qwen_event(out, {'type': 'system', 'subtype': 'task_started', 'data': {
            'task_id': 'agent-current', 'tool_use_id': 'call-current'}}, state, self.root, env)
        self.assertFalse(state['subagents'].snapshots()[0]['answerText'])
        apply_qwen_event(out, {'type': 'system', 'subtype': 'task_notification', 'data': {
            'task_id': 'agent-current', 'tool_use_id': 'call-current', 'status': 'completed'}}, state, self.root, env)
        record = state['subagents'].snapshots()[0]
        self.assertEqual(record['status'], 'waiting'); self.assertEqual(record['nativeStatus'], 'completed')
        self.assertEqual(record['answerText'], 'Ciao!')
        self.assertNotIn('private reasoning', record['output'])
        self.assertNotIn('process output', record['output'])
        self.assertEqual(out.answer_text(), '')

    def test_child_answer_requires_exact_session_child_and_non_symlink_file(self):
        path, env = self.child_transcript([
            {'type': 'assistant', 'agentId': 'other-agent', 'message': {'parts': [{'text': 'Other child'}]}},
            {'type': 'assistant', 'sessionId': 'other-session', 'message': {'parts': [{'text': 'Other session'}]}},
        ])
        self.assertEqual(_child_final_answer(env, self.root, 'qwen-current', 'agent-current'), '')
        other = path.with_name('agent-other.jsonl')
        path.rename(other)
        path.symlink_to(other)
        self.assertEqual(_child_final_answer(env, self.root, 'qwen-current', 'agent-current'), '')
        self.assertEqual(_child_final_answer(env, self.root, '../other', 'agent-current'), '')

    def test_child_answer_ignores_old_assignment_and_bounds_large_transcript(self):
        path, env = self.child_transcript([
            {'type': 'assistant', 'message': {'parts': [{'text': 'Old answer'}]}},
            {'type': 'user', 'message': {'parts': [{'text': 'New assignment'}]}},
            {'type': 'assistant', 'message': {'parts': [{'text': 'Reasoning', 'thought': True}]}},
        ])
        self.assertEqual(_child_final_answer(env, self.root, 'qwen-current', 'agent-current'), '')
        final = {'sessionId': 'qwen-current', 'agentId': 'agent-current', 'isSidechain': True,
                 'type': 'assistant', 'message': {'parts': [{'text': 'Final greeting'}]}}
        path.write_text('x' * 2097152 + '\n' + json.dumps(final) + '\n')
        self.assertEqual(_child_final_answer(env, self.root, 'qwen-current', 'agent-current'), 'Final greeting')

    def test_preview_uses_shared_parser_and_deduplication(self):
        file = self.root / 'document.pdf'
        file.write_bytes(b'%PDF-1.7\nfixture')
        out, state = Transcript(), {}
        call = {'type':'assistant','message':{'id':'a','content':[{'type':'tool_use','id':'file','name':'mcp__YAAM_chat__show_file','input':{'path':str(file)}}]}}
        metadata = {'YAAM_chat_preview':{'version':1,'path':str(file),'kind':'file'}}
        result = {'type':'user','message':{'content':[{'type':'tool_result','tool_use_id':'file','content':[{'type':'text','text':json.dumps(metadata)}]}]}}
        for event in (call,result,result):
            apply_qwen_event(out,event,state,cwd=str(self.root))
        self.assertEqual(out.answer_text().count(':codex-file-citation'), 1)

    def test_native_flattened_mcp_text_and_structured_content_publish_once(self):
        file = self.root / 'fixture.rtf'
        file.write_text('{\\rtf1 test}')
        out, state = Transcript(), {}
        metadata = {'YAAM_chat_preview':{'version':1,'path':str(file),'kind':'file'}}
        apply_qwen_event(out, {'type':'assistant','message':{'id':'a','content':[{
            'type':'tool_use','id':'file','name':'mcp__YAAM_chat__show_file','input':{'path':str(file)}}]}}, state, cwd=str(self.root))
        apply_qwen_event(out, {'type':'user','message':{'content':[{'type':'tool_result','tool_use_id':'file',
            'content':json.dumps(metadata,separators=(',',':'))+'\n'+json.dumps(metadata)}]}}, state, cwd=str(self.root))
        self.assertEqual(out.answer_text().count(':codex-file-citation'), 1)
        self.assertNotIn('YAAM_chat_preview', out.answer_text())

    def test_mcp_text_and_its_structured_copy_show_once(self):
        out, state = Transcript(), {}
        result = {'tasks': [], 'total': 0}
        apply_qwen_event(out, {'type':'assistant','message':{'id':'a','content':[{
            'type':'tool_use','id':'t','name':'mcp__YAAM_task_chat_sys__list_tasks','input':{}}]}}, state)
        apply_qwen_event(out, {'type':'user','message':{'content':[{'type':'tool_result','tool_use_id':'t',
            'content':json.dumps(result)+'\n'+json.dumps(result)}]}}, state)
        self.assertEqual(out.text().count('"total": 0'), 1)

    def test_block_type_transitions_without_message_start_do_not_duplicate(self):
        out, state = Transcript(), {}
        events = [
            {'type':'stream_event','event':{'type':'message_start','message':{'id':'thinking'}}},
            {'type':'stream_event','event':{'type':'content_block_start','index':0,'content_block':{'type':'thinking','thinking':''}}},
            {'type':'stream_event','event':{'type':'content_block_delta','index':0,'delta':{'type':'thinking_delta','thinking':'Inspecting'}}},
            {'type':'assistant','message':{'id':'thinking','content':[{'type':'thinking','thinking':'Inspecting'}]}},
            {'type':'stream_event','event':{'type':'content_block_start','index':0,'content_block':{'type':'text','text':''}}},
            {'type':'stream_event','event':{'type':'content_block_delta','index':0,'delta':{'type':'text_delta','text':'READY'}}},
            {'type':'assistant','message':{'id':'answer','content':[{'type':'text','text':'READY'}]}},
            {'type':'result','is_error':False,'result':'READY'},
        ]
        for event in events: apply_qwen_event(out,event,state)
        self.assertEqual(out.answer_text(), 'READY')


class QwenLoginRenewalTests(unittest.TestCase):
    """A renewal made in a chat's private QWEN_HOME reaches the user's login file."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="YAAM-qwen-login-")
        self.addCleanup(temporary.cleanup)
        base = Path(temporary.name)
        self.user, self.chat = base / "user", base / "chat"
        self.user.mkdir()
        self.chat.mkdir()
        self.original = self.user / "oauth_creds.json"
        self.original.write_text('{"refresh_token": "first"}')
        self.private = self.chat / "oauth_creds.json"
        self.private.write_text(self.original.read_text())

    def publish(self):
        from engine.qwen import _fingerprint, publish_renewed_login
        launched = _fingerprint(self.original)
        return lambda: publish_renewed_login(self.original, self.private, launched)

    def test_a_renewal_in_the_chat_replaces_the_spent_token(self):
        publish = self.publish()
        self.private.write_text('{"refresh_token": "second"}')
        self.assertTrue(publish())
        self.assertEqual(self.original.read_text(), '{"refresh_token": "second"}')
        self.assertEqual(self.original.stat().st_mode & 0o777, 0o600)
        self.assertFalse((self.user / "oauth_creds.lock").exists())

    def test_nothing_changes_without_a_renewal(self):
        publish = self.publish()
        before = self.original.stat().st_mtime_ns
        self.assertFalse(publish())
        self.assertEqual(self.original.stat().st_mtime_ns, before)

    def test_a_newer_login_of_the_user_wins(self):
        publish = self.publish()
        self.private.write_text('{"refresh_token": "second"}')
        self.original.write_text('{"refresh_token": "signed-in-again"}')
        self.assertFalse(publish())
        self.assertEqual(self.original.read_text(), '{"refresh_token": "signed-in-again"}')

    def test_a_qwen_renewing_now_keeps_the_file(self):
        publish = self.publish()
        self.private.write_text('{"refresh_token": "second"}')
        (self.user / "oauth_creds.lock").write_text("qwen")
        self.assertFalse(publish())
        self.assertEqual(self.original.read_text(), '{"refresh_token": "first"}')
        self.assertTrue((self.user / "oauth_creds.lock").exists())

if __name__ == '__main__':
    unittest.main()
