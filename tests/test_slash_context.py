import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from engine.slash import parse_invocation
from engine.slash_context import execute_context_command


class SlashContextTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=os.environ.get('YAAM_CHAT_TEMP_DIR'))
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.output = self.root / 'YAAM-data/chats/own/output'
        self.chat = self.root / 'YAAM-data/chats/own/own.json'
        self.chat.parent.mkdir(parents=True)
        self.data = {'id': 'own', 'title': 'Our <project>', 'messages': [
            {'role': 'user', 'content': 'Prepare α <script>alert(1)</script>', 'attachments': [{'path': '/fixture/source.txt'}]},
            {'role': 'assistant', 'content': 'Decision: keep the cache; next task: verify latency.',
             'subagents': [{'id': 'child', 'result': 'Confirmed fixture result.'}]}]}
        self.chat.write_text(json.dumps(self.data))
        self.scope = {'root': str(self.root), 'chat_id': 'own', 'read_paths': [str(self.chat)],
                      'output_dir': str(self.output), 'write_dirs': [str(self.output)]}

    def execute(self, command, context=None):
        with patch('engine.chat_isolation.current_scope', return_value=self.scope):
            return execute_context_command('qwen', parse_invocation(command), self.root,
                context if context is not None else {'payload': {}})

    def saved(self, result):
        self.assertEqual(result['code'], 0, result)
        path = Path(result['output'].split(': ', 1)[1])
        self.assertTrue(path.is_relative_to(self.output))
        return path

    def test_all_four_exports_contain_current_history_and_html_is_inert(self):
        for format in ('json', 'jsonl', 'md', 'html'):
            with self.subTest(format=format):
                path = self.saved(self.execute('/export ' + format))
                text = path.read_text()
                self.assertIn('Decision: keep the cache', text)
                self.assertIn('α', text)
                if format == 'json':
                    self.assertEqual(json.loads(text), self.data)
                elif format == 'jsonl':
                    self.assertEqual([json.loads(line) for line in text.splitlines()], self.data['messages'])
                elif format == 'html':
                    self.assertNotIn('<script>', text)
                    self.assertIn('&lt;script&gt;', text)
                    self.assertIn('Content-Security-Policy', text)

    def test_default_export_is_html_and_relative_directory_is_scoped(self):
        path = self.saved(self.execute('/export "folder with spaces"'))
        self.assertEqual(path.suffix, '.html')
        self.assertEqual(path.parent, self.output / 'folder with spaces')

    def test_export_never_reads_an_ungranted_chat_or_follows_a_symlink(self):
        self.scope['read_paths'] = []
        self.assertNotEqual(self.execute('/export json')['code'], 0)
        self.scope['read_paths'] = [str(self.chat)]
        other = self.root / 'unrelated.json'
        other.write_text(json.dumps({'messages': [{'content': 'UNRELATED'}]}))
        self.chat.unlink()
        self.chat.symlink_to(other)
        self.assertNotEqual(self.execute('/export json')['code'], 0)
        self.assertFalse(self.output.exists())

    def test_export_rejects_outside_destination_traversal_and_symlinks(self):
        outside = self.root / 'outside'
        outside.mkdir()
        self.output.mkdir(parents=True)
        (self.output / 'link').symlink_to(outside, target_is_directory=True)
        for target in (str(outside), '../escape', 'link/nested'):
            with self.subTest(target=target):
                self.assertNotEqual(self.execute('/export json ' + target)['code'], 0)
        self.assertEqual(list(outside.iterdir()), [])

    def test_unsaved_current_messages_can_be_exported_without_reading_disk(self):
        context = {'payload': {'commandHistory': [{'role': 'user', 'content': 'Unsaved newest draft'}]}}
        path = self.saved(self.execute('/export json', context))
        self.assertEqual(json.loads(path.read_text())['messages'], context['payload']['commandHistory'])

    def test_summary_uses_current_prompt_model_effort_and_keeps_prose_private(self):
        context = {'model': 'selected-qwen', 'effort': 'high', 'permission_mode': 'ask',
                   'prompt': 'The current prepared conversation including new results.', 'timeout_ms': 45678}
        def respond(*args, **kwargs):
            self.assertEqual(args[:3], ('qwen', 'selected-qwen', 'high'))
            self.assertIn(context['prompt'], args[3])
            self.assertTrue(kwargs['compaction'])
            self.assertEqual(kwargs['timeout_ms'], 45678)
            print('PRIVATE_GENERATION')
            return {'code': 0, 'output': '# Project\nA confirmed decision.'}
        captured = io.StringIO()
        with patch('engine.providers.run_llm_cli', side_effect=respond), contextlib.redirect_stdout(captured):
            path = self.saved(self.execute('/summary', context))
        self.assertEqual(path.read_text(), '# Project\nA confirmed decision.\n')
        self.assertEqual(captured.getvalue(), '')

    def test_summary_preserves_existing_file_and_does_not_run_model_on_bad_path(self):
        self.output.mkdir(parents=True)
        existing = self.output / 'existing.md'
        existing.write_text('Keep existing user data')
        with patch('engine.providers.run_llm_cli') as model:
            result = self.execute('/summary existing.md', {'prompt': 'Context'})
            self.assertNotEqual(result['code'], 0)
            model.assert_not_called()
        self.assertEqual(existing.read_text(), 'Keep existing user data')

    def test_failed_or_empty_summary_does_not_create_an_output_file(self):
        for result in ({'code': 1, 'output': 'Provider unavailable'}, {'code': 0, 'output': ''}):
            with self.subTest(result=result), patch('engine.providers.run_llm_cli', return_value=result):
                self.assertNotEqual(self.execute('/summary', {'prompt': 'Context'})['code'], 0)
        self.assertFalse(self.output.exists())

    def test_export_directory_swap_between_validation_and_write_cannot_escape(self):
        from engine.slash_context import _serialize
        directory = self.output / 'chosen'
        directory.mkdir(parents=True)
        outside = self.root / 'outside'
        outside.mkdir()
        def swap(data, kind):
            directory.rmdir()
            directory.symlink_to(outside, target_is_directory=True)
            return _serialize(data, kind)
        with patch('engine.slash_context._serialize', side_effect=swap):
            result = self.execute('/export json chosen')
        self.assertNotEqual(result['code'], 0)
        self.assertEqual(list(outside.iterdir()), [])

    def test_summary_directory_swap_during_generation_cannot_escape(self):
        directory = self.output / 'chosen'
        directory.mkdir(parents=True)
        outside = self.root / 'outside'
        outside.mkdir()
        def swap(*args, **kwargs):
            directory.rmdir()
            directory.symlink_to(outside, target_is_directory=True)
            return {'code': 0, 'output': 'Do not write outside'}
        with patch('engine.providers.run_llm_cli', side_effect=swap):
            result = self.execute('/summary chosen/result.md', {'prompt': 'Context'})
        self.assertNotEqual(result['code'], 0)
        self.assertEqual(list(outside.iterdir()), [])

    def test_output_root_parent_swap_is_also_rejected(self):
        from engine.slash_context import _serialize
        self.output.mkdir(parents=True)
        outside = self.root / 'outside'
        (outside / 'own').mkdir(parents=True)
        parent = self.output.parent
        def swap(data, kind):
            parent.rename(parent.with_name('original-chats'))
            parent.symlink_to(outside, target_is_directory=True)
            return _serialize(data, kind)
        with patch('engine.slash_context._serialize', side_effect=swap):
            result = self.execute('/export json')
        self.assertNotEqual(result['code'], 0)
        self.assertEqual(list((outside / 'own').iterdir()), [])

    def test_source_parent_swap_cannot_export_a_different_chat(self):
        # Exercise the source handle independently of the destination check
        # above. Both paths normally share the same per-chat directory.
        self.output = self.root / 'authorized-output'
        self.scope.update(output_dir=str(self.output), write_dirs=[str(self.output)])
        original_open = os.open
        outside = self.root / 'unrelated'
        outside.mkdir()
        (outside / self.chat.name).write_text(json.dumps({'messages': [
            {'role': 'user', 'content': 'UNRELATED_SECRET'}]}))
        swapped = False
        def swap(path, flags, *args, **kwargs):
            nonlocal swapped
            if path == self.chat.name and kwargs.get('dir_fd') is not None and not swapped:
                swapped = True
                self.chat.parent.rename(self.root / 'original-chats')
                self.chat.parent.symlink_to(outside, target_is_directory=True)
            return original_open(path, flags, *args, **kwargs)
        with patch('engine.slash_context.os.open', side_effect=swap):
            path = self.saved(self.execute('/export json'))
        self.assertTrue(swapped)
        self.assertNotIn('UNRELATED_SECRET', path.read_text())
        self.assertEqual(json.loads(path.read_text()), self.data)

    def test_other_provider_or_command_is_not_intercepted(self):
        self.assertIsNone(execute_context_command('claude', parse_invocation('/export'), self.root, {}))
        self.assertIsNone(execute_context_command('qwen', parse_invocation('/status'), self.root, {}))

    def test_context_uses_current_matching_measurement_and_labels_prompt_estimate(self):
        context = {'model': 'selected', 'prompt': 'x' * 401, 'payload': {'commandContext': {
            'contextUsage': {'provider': 'qwen', 'model': 'selected', 'usedKnown': True,
                             'used': 1234, 'total': 98765, 'totalEstimated': False},
            'contextInvalidated': True}}}
        result = self.execute('/context', context)
        self.assertEqual(result['code'], 0, result)
        self.assertIn('Last recorded CLI usage (before conversation changes): 1,234 tokens', result['output'])
        self.assertIn('Recorded context capacity: 98,765 tokens', result['output'])
        self.assertIn('Prepared prompt: approximately 101 tokens', result['output'])
        self.assertIn('additional native tool and system overhead is not included', result['output'])
        self.assertIn('Stored messages: 2', result['output'])

    def test_context_does_not_borrow_measurement_from_another_provider_or_model(self):
        self.data['messages'][0]['context'] = {'provider': 'qwen', 'model': 'old',
                                             'usedKnown': True, 'used': 555, 'total': 999, 'totalEstimated': False}
        self.chat.write_text(json.dumps(self.data))
        context = {'model': 'selected', 'prompt': 'new context', 'payload': {'commandContext': {
            'contextUsage': {'provider': 'claude', 'model': 'selected', 'usedKnown': True, 'used': 777}}}}
        result = self.execute('/context', context)
        self.assertEqual(result['code'], 0, result)
        self.assertIn('no matching recorded measurement available', result['output'])
        self.assertNotIn('555', result['output'])
        self.assertNotIn('777', result['output'])
        self.assertNotIn('Recorded context capacity', result['output'])

    def test_context_detail_uses_current_history_without_presenting_estimates_as_native_counts(self):
        context = {'model': 'selected', 'payload': {'commandHistory': [
            {'role': 'user', 'content': 'x' * 9, 'attachments': [{'path': '/fixture/file'}]},
            {'role': 'assistant', 'content': [{'type': 'text', 'text': 'y' * 16}],
             'context': {'provider': 'qwen', 'model': 'selected', 'usedKnown': True, 'used': 200}}]}}
        result = self.execute('/context detail', context)
        self.assertEqual(result['code'], 0, result)
        self.assertIn('| 1 | user | 3 | 1 |', result['output'])
        self.assertIn('| 2 | assistant | 4 | 0 |', result['output'])
        self.assertIn('Last recorded CLI usage: 200 tokens', result['output'])
        self.assertIn('not native token accounting', result['output'])
        self.assertNotIn('Prepare α', result['output'])

    def test_tasks_prefers_live_summaries_and_omits_finished_records(self):
        context = {'payload': {'subagentSummaries': [
            {'id': 'active', 'status': 'running', 'title': 'Inspect fixture'},
            {'id': 'completed', 'status': 'completed', 'title': 'Finished fixture'},
            {'id': 'failed', 'status': 'failed', 'title': 'Failed fixture'},
            {'id': 'repeat', 'status': 'running', 'title': 'Stale status'},
            {'id': 'repeat', 'status': 'completed', 'title': 'Latest status'},
            {'id': 'resolved', 'status': 'completed', 'resolution': {'summary': 'verified'}}]}}
        result = self.execute('/tasks', context)
        self.assertEqual(result['code'], 0, result)
        self.assertIn('Inspect fixture · running · active', result['output'])
        self.assertNotIn('Finished fixture', result['output'])
        self.assertNotIn('Failed fixture', result['output'])
        self.assertNotIn('Stale status', result['output'])
        self.assertNotIn('child', result['output'])

    def test_empty_live_task_list_does_not_revive_tasks_from_disk(self):
        result = self.execute('/tasks', {'payload': {'subagentSummaries': []}})
        self.assertEqual(result['code'], 0, result)
        self.assertEqual(result['output'], 'No active subagent tasks in this YAAM conversation.')

    def test_read_only_context_commands_validate_arguments_and_current_chat_grant(self):
        for command in ('/context wrong', '/context detail extra', '/tasks wrong'):
            self.assertEqual(self.execute(command)['code'], 2, command)
        self.scope['read_paths'] = []
        for command in ('/context', '/tasks'):
            self.assertEqual(self.execute(command)['code'], 2, command)
        self.assertFalse(self.output.exists())


if __name__ == '__main__':
    unittest.main()
