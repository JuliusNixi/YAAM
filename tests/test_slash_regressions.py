"""Regression tests for real non-Git, TTY and argument failures reported in YAAM."""
import io
import json
import unittest
from pathlib import Path
from unittest.mock import patch
from engine.errors import EngineError
from engine.slash import _entry, execute_slash, missing_parameters, parse_invocation, plain_terminal_output, valued_flags_from_help
from engine.chat import main


class SlashRegressionTests(unittest.TestCase):
    def test_codex_help_on_the_help_command_uses_clap_syntax(self):
        with patch("engine.slash.resolve_binary", return_value="/bin/codex"), \
                patch("engine.slash.run_streaming_process", return_value={"code": 0, "stdout": "Usage: codex help"}) as run:
            execute_slash("openai", "/help --help")
        self.assertEqual(run.call_args.args[0], ["/bin/codex", "help", "help"])

    def test_optional_nested_hints_are_not_required_arguments(self):
        for hint in ('[<model> [prompt]]', '[<source> <target>]', '[<directory>] [<other-directory>]'):
            entry = _entry('sample', 'test', hint)
            self.assertTrue(all(p['optional'] for p in entry['parameters']), entry)
            self.assertEqual(missing_parameters(entry, []), [])

    def test_unmatched_quotes_do_not_change_the_command(self):
        with self.assertRaisesRegex(EngineError, 'quotation'):
            parse_invocation('/mcp add "bad name')

    def test_boolean_flags_do_not_consume_required_positionals(self):
        spec = {'parameters': [{'name': 'SESSION', 'optional': False}],
                'valued_flags': valued_flags_from_help('  -o, --output <PATH>\n      --json\n')}
        self.assertEqual(missing_parameters(spec, ['--json', 'session-id']), [])
        self.assertEqual(missing_parameters(spec, ['-o', 'result.txt']), ['<SESSION>'])
        self.assertEqual(missing_parameters(spec, ['-o', 'result.txt', 'session-id']), [])

    def test_codex_exec_works_outside_git_and_preserves_selection(self):
        with patch('engine.slash.resolve_binary', return_value='/bin/codex'), \
             patch('engine.slash.command_help', return_value='Usage: codex exec [OPTIONS] [PROMPT]'), \
             patch('engine.slash.run_streaming_process', return_value={'code': 0, 'stdout': 'ciao', 'stderr': ''}) as run:
            result = execute_slash('openai', '/exec "ciao dal test"', cwd='/tmp/non-git',
                                   request_context={'model': 'selected-model', 'effort': 'low'})
        args = run.call_args.args[0]
        self.assertIn('--skip-git-repo-check', args)
        self.assertEqual(args[args.index('--model') + 1], 'selected-model')
        self.assertIn('model_reasoning_effort=low', args)
        self.assertEqual(args[-1], 'ciao dal test')
        self.assertEqual(result['output'], 'ciao')

    def test_explicit_exec_flags_are_not_duplicated(self):
        for prompt in ('/exec --model custom --skip-git-repo-check ciao',
                       '/exec -m custom ciao', '/exec --model=custom ciao'):
            with self.subTest(prompt=prompt), patch('engine.slash.resolve_binary', return_value='/bin/codex'), \
                 patch('engine.slash.command_help', return_value=''), \
                 patch('engine.slash.run_streaming_process', return_value={'code': 0, 'stdout': 'ciao', 'stderr': ''}) as run:
                execute_slash('openai', prompt, request_context={'model': 'default'})
                args = run.call_args.args[0]
                self.assertEqual(args.count('--skip-git-repo-check'), 1)
                self.assertNotIn('default', args)

    def test_plain_exec_uses_the_normal_chat_approval_and_context_transport(self):
        payload = {'requestId': 'exec-regression', 'provider': 'openai', 'model': 'selected-model',
                   'effort': 'low', 'permissionMode': 'openai:on-request:read-only:user',
                   'prompt': 'Current conversation and attachments', 'input': '/exec ciao',
                   'cwd': str(Path(__file__).resolve().parents[1])}
        output = io.StringIO()
        with patch('engine.slash.list_commands', return_value={'commands': [_entry('exec', 'Execute', '[PROMPT]')]}), \
             patch('engine.slash.execute_slash') as raw, \
             patch('engine.chat.run_llm_cli', return_value={'code': 0, 'output': 'ciao', 'stdout': 'ciao', 'stderr': ''}) as run, \
             patch('sys.stdin', io.StringIO(json.dumps(payload))), patch('sys.stdout', output):
            self.assertEqual(main(), 0)
        raw.assert_not_called()
        self.assertEqual(run.call_args.args[:3], ('openai', 'selected-model', 'low'))
        self.assertIn('Current conversation and attachments', run.call_args.args[3])
        self.assertIn('ciao', run.call_args.args[3])
        self.assertEqual(run.call_args.kwargs['permission_mode'], payload['permissionMode'])
        self.assertTrue(callable(run.call_args.kwargs['on_interaction']))

    def test_exec_subcommands_remain_native_operations(self):
        for command in ('help', 'review', 'resume session-id', 'fork session-id'):
            payload = {'requestId': 'exec-subcommand', 'provider': 'openai', 'model': 'chosen',
                       'prompt': 'context', 'input': '/exec ' + command, 'cwd': str(Path(__file__).resolve().parents[1])}
            with self.subTest(command=command), \
                 patch('engine.slash.list_commands', return_value={'commands': [_entry('exec', 'Execute', '[PROMPT]')]}), \
                 patch('engine.slash.execute_slash', return_value={'code': 0, 'stdout': 'native', 'stderr': '', 'output': 'native'}) as raw, \
                 patch('engine.chat.run_llm_cli') as run, \
                 patch('sys.stdin', io.StringIO(json.dumps(payload))), patch('sys.stdout', io.StringIO()):
                self.assertEqual(main(), 0)
                raw.assert_called_once()
                run.assert_not_called()

    def test_adapters_receive_current_selection_and_permission_handler(self):
        handler = lambda request: {'decision': 'deny'}
        for provider in ('qwen', 'antigravity'):
            with self.subTest(provider=provider), patch('engine.slash.adapter') as select:
                select.return_value.execute_slash.return_value = {'code': 0, 'output': 'report'}
                execute_slash(provider, '/help', request_context={'model': 'chosen', 'effort': 'low',
                    'permission_mode': 'ask', 'on_interaction': handler, 'payload': {'notForwarded': True}})
                kwargs = select.return_value.execute_slash.call_args.kwargs
                self.assertEqual(kwargs['model'], 'chosen')
                self.assertEqual(kwargs['effort'], 'low')
                self.assertIs(kwargs['on_interaction'], handler)
                self.assertNotIn('payload', kwargs)

    def test_native_help_can_be_requested_without_required_positionals(self):
        with patch('engine.slash.resolve_binary', return_value='/bin/codex'), \
             patch('engine.slash.command_help', return_value='Usage: codex apply [OPTIONS] <TASK_ID>'), \
             patch('engine.slash.run_streaming_process', return_value={'code': 0, 'stdout': 'Usage', 'stderr': ''}) as run:
            result = execute_slash('openai', '/apply --help')
        self.assertEqual(result['code'], 0)
        run.assert_called_once()

    def test_cli_terminal_control_sequences_never_reach_chat_output(self):
        text = '\x1b[31mERROR\x1b[0m\n\x1b]0;title\x07Report\r\n\x1b[?25h'
        self.assertEqual(plain_terminal_output(text), 'ERROR\nReport\n')
        with patch('engine.slash.resolve_binary', return_value='/bin/claude'), \
             patch('engine.slash.command_help', return_value=''), \
             patch('engine.slash.run_streaming_process', return_value={'code': 0, 'stdout': text, 'stderr': ''}):
            self.assertEqual(execute_slash('claude', '/logs fixture')['output'], 'ERROR\nReport')


if __name__ == '__main__':
    unittest.main()
