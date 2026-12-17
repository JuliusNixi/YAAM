"""Slash turns preserve chat selection and use the native permission exchange."""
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
from engine.errors import EngineError
from engine.qwen import _native_bug_report_url, _preserve_insight_report, execute_slash


PEER = r'''
import json, os, pathlib, sys
argv = sys.argv
settings = json.loads((pathlib.Path(os.environ['QWEN_HOME']) / 'settings.json').read_text())
model = argv[argv.index('--model') + 1] if '--model' in argv else settings['model']['name']
permission = argv[argv.index('--approval-mode') + 1]
assert '--safe-mode' in argv
assert settings['model']['name'] == model
assert settings['model'].get('reasoningEffort') == 'high'
request_text = ''
def emit(value): print(json.dumps(value), flush=True)
for line in sys.stdin:
 event = json.loads(line)
 if event.get('type') == 'control_request':
  subtype=event['request']['subtype']
  body={'subtype':subtype}
  if subtype=='initialize':
   assert event['request']['effort']=='high'
   body.update(session_id='slash-fixture',effort_status={'applied':True})
  if subtype=='get_context_usage':body.update(totalTokens=30,contextWindowSize=5000,isEstimated=False)
  emit({'type':'control_response','response':{'subtype':'success','request_id':event['request_id'],'response':body}})
 elif event.get('type')=='user':
  request_text=event['message']['content']
  if request_text in ('/insight','/doctor cpu-profile --duration 1','/bug fixture'):
   if request_text=='/bug fixture':
    assert os.environ['CI']=='1' and os.environ['BROWSER']==''
    print('Browser launch is not available in this environment. Please open this URL manually: https://github.com/QwenLM/qwen-code/issues/new?title=fixture&info=native-evidence',file=sys.stderr,flush=True)
    text='Command executed successfully.'
   else:
    if request_text=='/insight':
     report=pathlib.Path(os.environ['QWEN_RUNTIME_DIR'])/'insights'/'insight-fixture.html'
     body='<html>fixture report</html>'
     label='Insight report generated at: '
    else:
     assert os.environ['HOME']==os.environ['QWEN_HOME']
     report=pathlib.Path(os.environ['HOME'])/'.qwen'/'cpu-profiles'/'qwen-code-cpu-fixture.cpuprofile'
     body='{"nodes":[],"samples":[1]}'
     label='CPU profile written: '
    report.parent.mkdir(parents=True)
    report.write_text(body)
    text=label+str(report)
   emit({'type':'stream_event','event':{'type':'message_start','message':{'id':'report','content':[]}}})
   emit({'type':'stream_event','event':{'type':'content_block_start','index':0,'content_block':{'type':'text','text':''}}})
   for part in (text[:23],text[23:]):emit({'type':'stream_event','event':{'type':'content_block_delta','index':0,'delta':{'type':'text_delta','text':part}}})
   emit({'type':'stream_event','event':{'type':'message_stop'}})
   emit({'type':'assistant','session_id':'slash-fixture','message':{'id':'report','content':[{'type':'text','text':text}]}})
   emit({'type':'result','session_id':'slash-fixture','is_error':False,'result':text})
   continue
  assert request_text=='/batch inspect sample.txt', request_text
  emit({'type':'control_request','request_id':'allow-fixture','request':{'subtype':'can_use_tool','tool_name':'run_shell_command','input':{'command':'read fixture'},'description':'Read only the test fixture'}})
 elif event.get('type')=='control_response':
  decision=event['response']['response']['behavior']
  text=f'{model} high {permission}: {decision} {request_text}'
  emit({'type':'assistant','session_id':'slash-fixture','message':{'id':'answer','content':[{'type':'text','text':text}]}})
  emit({'type':'result','session_id':'slash-fixture','is_error':False,'result':text})
'''


class QwenSlashTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=os.environ.get('YAAM_CHAT_TEMP_DIR'))
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.home = self.root / 'settings'
        self.home.mkdir()
        (self.home / 'settings.json').write_text(json.dumps({'model': {'name': 'global-default'}}))
        self.peer = self.root / 'qwen-peer'
        self.peer.write_text('#!' + sys.executable + '\n' + PEER)
        self.peer.chmod(0o700)
        runtime.reset()

    def execute(self, decision, permission_mode='ask'):
        interactions = []
        def interact(value):
            interactions.append(value)
            return {'decision': decision}
        with patch.dict(os.environ, {'QWEN_HOME': str(self.home)}), \
                patch('engine.qwen._binary', return_value=str(self.peer)), \
                patch('engine.mcp_inject.llm_mcp', return_value=contextlib.nullcontext(([], {}))), \
                contextlib.redirect_stdout(io.StringIO()):
            result = execute_slash('/batch inspect sample.txt', self.root, 5000,
                model='selected-model', effort='high', permission_mode=permission_mode,
                on_interaction=interact)
        return result, interactions

    def test_slash_preserves_model_effort_and_reaches_permission_ui(self):
        result, interactions = self.execute('allow')
        self.assertEqual(result['code'], 0)
        self.assertEqual(result['output'], 'selected-model high default: allow /batch inspect sample.txt')
        self.assertEqual(len(interactions), 1)
        self.assertEqual(interactions[0]['kind'], 'permission')
        self.assertEqual(interactions[0]['tool'], 'run_shell_command')
        self.assertEqual(result['context']['used'], 30)
        self.assertTrue(result['slash'])

    def test_slash_decline_is_sent_to_native_tool_without_replaying_turn(self):
        result, interactions = self.execute('deny')
        self.assertEqual(result['code'], 0)
        self.assertIn(': deny /batch inspect sample.txt', result['output'])
        self.assertEqual(len(interactions), 1)

    def test_invalid_non_slash_input_never_launches_provider(self):
        with patch('engine.qwen.run_qwen_interactive') as start:
            with self.assertRaises(EngineError):
                execute_slash('ordinary chat message', self.root)
        start.assert_not_called()

    def test_insight_report_survives_runtime_cleanup_without_duplicate_copies(self):
        runtime_dir = self.root / 'runtime'
        report = runtime_dir / 'insights' / 'insight-2026-09-21.html'
        report.parent.mkdir(parents=True)
        report.write_text('<html>Only this fixture report</html>')
        output = self.root / 'outputs'
        scope = {'root': str(self.root), 'output_dir': str(output), 'write_dirs': [str(output)]}
        retained = {}
        event = {'type': 'assistant', 'message': {'content': [{'type': 'text',
            'text': 'Insight report generated at: ' + str(report)}]}}
        with patch('engine.chat_isolation.current_scope', return_value=scope):
            first = _preserve_insight_report(event, {'QWEN_RUNTIME_DIR': str(runtime_dir)}, retained)
            second = _preserve_insight_report({'type': 'result', 'result': str(report)},
                                             {'QWEN_RUNTIME_DIR': str(runtime_dir)}, retained)
        report.unlink()
        saved = Path(second['result'])
        self.assertTrue(saved.is_relative_to(output))
        self.assertEqual(saved.read_text(), '<html>Only this fixture report</html>')
        self.assertIn(str(saved), first['message']['content'][0]['text'])
        self.assertEqual(len(list(output.iterdir())), 1)

    def test_streamed_insight_path_is_replaced_once_before_it_reaches_ui(self):
        output = self.root / 'outputs'
        captured = io.StringIO()
        with patch.dict(os.environ, {'QWEN_HOME': str(self.home)}), \
                patch('engine.qwen._binary', return_value=str(self.peer)), \
                patch('engine.mcp_inject.llm_mcp', return_value=contextlib.nullcontext(([], {}))), \
                patch('engine.chat_isolation.current_scope', return_value={
                    'root': str(self.root), 'output_dir': str(output), 'write_dirs': [str(output)]}), \
                contextlib.redirect_stdout(captured):
            result = execute_slash('/insight', self.root, 5000, model='selected-model', effort='high')
        self.assertEqual(result['code'], 0)
        self.assertEqual(result['output'].count('Insight report generated at:'), 1)
        self.assertNotIn('/runtime/insights/', captured.getvalue())
        saved = Path(result['output'].split(': ', 1)[1])
        self.assertEqual(saved.read_text(), '<html>fixture report</html>')
        self.assertEqual(len(list(output.iterdir())), 1)

    def test_cpu_profile_is_scoped_and_survives_native_home_cleanup(self):
        output = self.root / 'outputs'
        captured = io.StringIO()
        with patch.dict(os.environ, {'QWEN_HOME': str(self.home)}), \
                patch('engine.qwen._binary', return_value=str(self.peer)), \
                patch('engine.mcp_inject.llm_mcp', return_value=contextlib.nullcontext(([], {}))), \
                patch('engine.chat_isolation.current_scope', return_value={
                    'root': str(self.root), 'output_dir': str(output), 'write_dirs': [str(output)]}), \
                contextlib.redirect_stdout(captured):
            result = execute_slash('/doctor cpu-profile --duration 1', self.root, 5000,
                                   model='selected-model', effort='high')
        self.assertEqual(result['code'], 0)
        self.assertEqual(result['output'].count('CPU profile written:'), 1)
        self.assertNotIn('/.qwen/cpu-profiles/', captured.getvalue())
        saved = Path(result['output'].split(': ', 1)[1])
        self.assertEqual(json.loads(saved.read_text()), {'nodes': [], 'samples': [1]})
        self.assertEqual(saved.suffix, '.cpuprofile')

    def test_bug_uses_native_generated_url_and_does_not_show_generic_ack(self):
        captured = io.StringIO()
        with patch.dict(os.environ, {'QWEN_HOME': str(self.home)}), \
                patch('engine.qwen._binary', return_value=str(self.peer)), \
                patch('engine.mcp_inject.llm_mcp', return_value=contextlib.nullcontext(([], {}))), \
                contextlib.redirect_stdout(captured):
            result = execute_slash('/bug fixture', self.root, 5000, model='selected-model', effort='high')
        self.assertEqual(result['code'], 0)
        self.assertIn('title=fixture&info=native-evidence', result['output'])
        self.assertEqual(result['output'].count('https://github.com/'), 1)
        self.assertNotIn('Command executed successfully', captured.getvalue())

    def test_bug_url_is_never_invented_from_unrelated_logs(self):
        self.assertEqual(_native_bug_report_url('Command executed successfully.'), '')
        self.assertEqual(_native_bug_report_url('Random https://github.com/QwenLM/qwen-code/issues/new?title=not-a-native-form'), '')
        self.assertEqual(_native_bug_report_url('Browser launch is not available in this environment. Please open this URL manually: https://example.com/other'), '')

    def test_insight_cannot_copy_symlinks_or_unrelated_private_files(self):
        runtime_dir = self.root / 'runtime'
        report = runtime_dir / 'insights' / 'insight-2026-09-21.html'
        report.parent.mkdir(parents=True)
        other = self.root / 'unrelated.html'
        other.write_text('unrelated')
        report.symlink_to(other)
        output = self.root / 'outputs'
        scope = {'root': str(self.root), 'output_dir': str(output), 'write_dirs': [str(output)]}
        for source in (report, runtime_dir / 'settings.json', other):
            with self.subTest(source=source), patch('engine.chat_isolation.current_scope', return_value=scope):
                event = {'type': 'result', 'result': str(source)}
                self.assertEqual(_preserve_insight_report(event,
                    {'QWEN_RUNTIME_DIR': str(runtime_dir)}, {}), event)
        self.assertFalse(output.exists())

    def test_insight_requires_chat_output_write_grant(self):
        runtime_dir = self.root / 'runtime'
        report = runtime_dir / 'insights' / 'insight-2026-09-21.html'
        report.parent.mkdir(parents=True)
        report.write_text('<html>fixture</html>')
        output = self.root / 'outputs'
        with patch('engine.chat_isolation.current_scope', return_value={
                'root': str(self.root), 'output_dir': str(output), 'write_dirs': []}):
            event = {'type': 'result', 'result': str(report)}
            self.assertEqual(_preserve_insight_report(event,
                {'QWEN_RUNTIME_DIR': str(runtime_dir)}, {}), event)
        self.assertFalse(output.exists())


if __name__ == '__main__':
    unittest.main()
