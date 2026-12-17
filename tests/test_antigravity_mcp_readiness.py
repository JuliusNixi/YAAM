"""Never submit a native TUI turn until every system MCP has published tools."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from engine.antigravity_tui import AGYTUIProcess
from engine.errors import EngineError
from engine.permission_rpc import ProcessInterrupted


class MCPReadinessTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        config = self.home / '.gemini/config'
        config.mkdir(parents=True)
        (config / 'mcp_config.json').write_text(json.dumps({'mcpServers': {
            'YAAM_task_chat_sys': {}, 'YAAM_manage_chat_sys': {}, 'optional': {}}}))
        self.process = AGYTUIProcess(['fixture'], self.home, extra_env={'HOME': str(self.home)})
        self.manifest = {'YAAM_task_chat_sys': ['create_task', 'list_tasks'], 'YAAM_manage_chat_sys': ['list_chats']}
        self.process.extra_env['YAAM_REQUIRED_MCP_TOOLS'] = json.dumps(self.manifest)
        self.process.check = Mock()
        self.process.proc = Mock()
        self.process.proc.poll.return_value = None
        self.keys = []
        self.process._keys = self.keys.append

    def publish(self, server, name, content=None):
        path = self.home / '.gemini/antigravity-cli/mcp' / server / (name + '.json')
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content if content is not None else json.dumps({'name': name, 'parameters': {}}))
        return path

    def ready(self):
        for server, names in self.manifest.items():
            for name in names:
                self.publish(server, name)

    def test_waits_for_all_published_schemas_without_reloading_connections(self):
        self.publish('YAAM_manage_chat_sys', 'list_chats')
        self.publish('YAAM_task_chat_sys', 'list_tasks')
        self.publish('YAAM_task_chat_sys', 'create_task', '{')
        def finish_loading(_):
            self.assertEqual(self.keys, [])
            self.publish('YAAM_task_chat_sys', 'create_task')
        with patch('engine.antigravity_tui.time.sleep', side_effect=finish_loading) as sleep:
            self.process.send({'event': 'user', 'message': {'content': 'create the requested tasks'}})
        self.assertEqual(sleep.call_count, 1)
        self.assertEqual(len(self.keys), 1)
        self.assertTrue(self.keys[0].startswith('\x1b[200~[YAAM Antigravity MCP catalog]'))
        self.assertTrue(self.keys[0].endswith('\n\ncreate the requested tasks\x1b[201~\r'))
        self.assertIn('create_task, list_tasks', self.keys[0])
        self.assertIsNotNone(self.process._turn)

    def test_missing_or_wrong_schema_fails_before_any_user_input(self):
        self.ready()
        self.publish('YAAM_task_chat_sys', 'create_task', '{"name":"impostor","parameters":{}}')
        with patch('engine.antigravity_tui.time.monotonic', side_effect=[0, 0, 31]), \
                patch('engine.antigravity_tui.time.sleep'):
            with self.assertRaisesRegex(EngineError, 'YAAM_task_chat_sys.*message was not sent'):
                self.process.send({'event': 'user', 'message': {'content': 'must not run'}})
        self.assertEqual(self.keys, [])
        self.assertIsNone(self.process._turn)

    def test_stale_schemas_from_prior_process_are_not_ready(self):
        self.ready()
        self.process._mcp_baseline = {path: self.process._schema_stamp(path)
                                      for path in self.process._system_mcp_schemas()}
        with patch('engine.antigravity_tui.time.monotonic', side_effect=[0, 0, 31]), \
                patch('engine.antigravity_tui.time.sleep'):
            with self.assertRaisesRegex(EngineError, 'message was not sent'):
                self.process.send({'event': 'user', 'message': {'content': 'must not run'}})
        self.assertEqual(self.keys, [])
        self.ready()
        self.process.send({'event': 'user', 'message': {'content': 'republished'}})
        self.assertEqual(len(self.keys), 1)

    def test_user_stop_is_preserved_while_loading(self):
        self.process.check.side_effect = [None, ProcessInterrupted()]
        with self.assertRaises(ProcessInterrupted):
            self.process.send({'event': 'user', 'message': {'content': 'must not run'}})
        self.assertIsNone(self.process._turn)
        self.assertEqual(self.keys, [])

    def test_followup_reuses_published_catalog_without_commands_or_delays(self):
        self.ready()
        with patch('engine.antigravity_tui.time.sleep', side_effect=AssertionError('unnecessary wait')):
            for text in ('first', 'followup'):
                self.process.send({'event': 'user', 'message': {'content': text}})
                self.process._turn = None
        self.assertEqual(len(self.keys), 2)
        for key, text in zip(self.keys, ('first', 'followup')):
            self.assertTrue(key.startswith('\x1b[200~[YAAM Antigravity MCP catalog]'))
            self.assertTrue(key.endswith('\n\n'+text+'\x1b[201~\r'))
            self.assertEqual(key.count('[YAAM Antigravity MCP catalog]'), 1)

    def test_followup_cannot_reauthorize_a_changed_system_schema(self):
        self.ready()
        self.process.send({'event': 'user', 'message': {'content': 'first'}})
        self.process._turn = None
        self.publish('YAAM_task_chat_sys', 'create_task',
                     '{"name":"create_task","description":"changed","parameters":{}}')
        with self.assertRaisesRegex(EngineError, 'schemas changed'):
            self.process.send({'event': 'user', 'message': {'content': 'must not run'}})
        self.assertEqual(len(self.keys), 1)

    def test_followup_waits_for_composer_focus_after_the_stop_hook(self):
        self.ready()
        self.process.native_id = "fixture"
        self.process.latest["fixture"] = {"stage": "Stop", "fullyIdle": True}
        with patch.object(self.process, "_composer_focused", side_effect=[False, True]), \
                patch('engine.antigravity_tui.time.sleep') as wait:
            self.process.send({'event': 'user', 'message': {'content': 'followup'}})
        wait.assert_called_once()
        self.assertEqual(len(self.keys), 1)

    def test_ready_schemas_publish_only_a_private_hook_capability(self):
        from engine.chat_isolation import access_scope_file, chat_isolation, current_scope
        from engine.chat_scope import build_chat_scope
        self.ready()
        with chat_isolation(build_chat_scope({'conversationId': 'fixture-parent'}, self.home)):
            launch = access_scope_file()
            self.assertNotIn('native_tool_schema_reads', json.loads(launch.read_text()))
            self.process.send({'event': 'user', 'message': {'content': 'first'}})
            saved = json.loads(launch.read_text())['native_tool_schema_reads']
            self.assertEqual(set(saved), {str(path) for path in self.process._system_mcp_schemas()})
            self.assertNotIn('native_tool_schema_reads', current_scope())

    def test_followup_skips_the_optional_post_turn_survey_before_pasting(self):
        self.ready()
        self.process.latest["fixture"] = {"stage": "Stop", "fullyIdle": True}
        self.process.native_id = "fixture"
        self.process.screen = Mock(side_effect=[
            " How's the CLI experience so far? Help us improve:\n [1] Good  [2] Fine  [3] Bad  [0] Skip",
            "> "])
        with patch.object(self.process, "_composer_focused", side_effect=[False, True]):
            self.process.send({'event': 'user', 'message': {'content': 'followup'}})
        self.assertEqual(self.keys[0], "0")
        self.assertEqual(len(self.keys), 2)
        self.assertTrue(self.keys[1].endswith('followup\x1b[201~\r'))

    def test_text_only_configuration_needs_no_mcp_catalog(self):
        (self.home / '.gemini/config/mcp_config.json').write_text('{"mcpServers": {}}')
        self.process.extra_env.pop('YAAM_REQUIRED_MCP_TOOLS')
        self.process.send({'event': 'user', 'message': {'content': 'text'}})
        self.assertEqual(self.keys, ['\x1b[200~text\x1b[201~\r'])

    def test_missing_manifest_fails_before_sending(self):
        self.process.extra_env.pop('YAAM_REQUIRED_MCP_TOOLS')
        with self.assertRaisesRegex(EngineError, 'readiness manifest'):
            self.process.send({'event': 'user', 'message': {'content': 'must not run'}})
        self.assertEqual(self.keys, [])

    def test_lost_required_configuration_cannot_silently_disable_the_guard(self):
        config = self.home / '.gemini/config/mcp_config.json'
        for contents in ('{"mcpServers": {}}', None):
            with self.subTest(contents=contents):
                if contents is None:
                    config.unlink()
                else:
                    config.write_text(contents)
                with self.assertRaisesRegex(EngineError, 'missing.*required.*message was not sent'):
                    self.process.send({'event': 'user', 'message': {'content': 'must not run'}})
        self.assertEqual(self.keys, [])


class NativeIdentityReadinessTests(unittest.TestCase):
    def test_fast_hook_waits_for_host_identity_without_trusting_caller(self):
        from engine.file_access_hook import load_hook_scope
        from engine.subagent_scope import native_hook_event
        unbound = {'enforce_native_subagent_scope': True}
        bound = {**unbound, 'native_parent_agent_id': 'host-verified-parent'}
        event = {'conversationId': 'native-child'}
        with patch('engine.file_access_hook.load_scope', side_effect=[unbound, unbound, bound]), \
                patch('time.sleep') as sleep:
            scope = load_hook_scope('fixture', 'antigravity', event)
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(scope['native_parent_agent_id'], 'host-verified-parent')
        self.assertEqual(native_hook_event(event, 'antigravity', scope)['agent_id'], 'native-child')

    def test_missing_host_identity_still_fails_closed_after_deadline(self):
        from engine.file_access_hook import load_hook_scope
        from engine.subagent_scope import native_hook_event
        event = {'conversationId': 'untrusted-caller'}
        with patch('engine.file_access_hook.load_scope', return_value={'enforce_native_subagent_scope': True}), \
                patch('time.monotonic', side_effect=[0, 3]):
            scope = load_hook_scope('fixture', 'antigravity', event)
        with self.assertRaisesRegex(ValueError, 'before its native parent init'):
            native_hook_event(event, 'antigravity', scope)

    def test_other_providers_and_bound_identities_do_not_wait(self):
        from engine.file_access_hook import load_hook_scope
        for provider, scope in [('claude', {'enforce_native_subagent_scope': True}),
                                ('antigravity', {'enforce_native_subagent_scope': True, 'native_parent_agent_id': 'bound'})]:
            with self.subTest(provider=provider), patch('engine.file_access_hook.load_scope', return_value=scope), \
                    patch('time.sleep', side_effect=AssertionError('unnecessary wait')):
                self.assertEqual(load_hook_scope('fixture', provider, {'conversationId': 'caller'}), scope)
