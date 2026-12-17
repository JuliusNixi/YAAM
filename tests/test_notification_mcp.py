import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from engine.notification_mcp import (SERVER, HINT, URL_ENV, TOKEN_ENV, notification_scope, current_bridge,
                                     validate_body, create_server)
from engine.manage_chat_mcp import _bridge_request
from engine.mcp_inject import llm_mcp
from tests.mcp_inject_util import injected_servers


class NotificationsTests(unittest.TestCase):
    def test_authenticated_transport_binds_identity_and_returns_actual_host_result(self):
        seen = []
        def host(action, fields):
            seen.append((action, fields))
            return {"shown": False, "reason": "never"}
        with notification_scope('chat-current', host) as bridge:
            bridge.context = lambda: ({'chat_id': 'chat-current', 'root': '/test/project'}, [])
            spec = bridge.spec()['env']
            result = _bridge_request(spec[URL_ENV], spec[TOKEN_ENV], {
                'action': 'send_notification', 'body': ' Avviso ', 'actor_chat_id': 'chat-forged',
                'title': 'Forged', 'actor_project_root': '/forged'})
            self.assertEqual(result, {'shown': False, 'reason': 'never'})
            self.assertEqual(seen, [('__notify_chat', {'body': 'Avviso', 'actor_chat_id': 'chat-current',
                                                       'actor_project_root': '/test/project'})])
            with self.assertRaises(OSError):
                _bridge_request(spec[URL_ENV], 'f'*64, {'action': 'send_notification', 'body': 'no'})
            for body in ('', ' '*5, None, 'x'*2001, 'bad\0value'):
                with self.assertRaises(ValueError):
                    bridge.apply('send_notification', {'body': body})
            with self.assertRaises(ValueError):
                bridge.apply('create_chat', {})
        self.assertIsNone(current_bridge())

    def test_native_child_uses_parent_chat_without_model_selected_identity(self):
        seen = []
        with notification_scope('chat-parent', lambda action, fields: seen.append(fields) or {'shown': True}) as bridge:
            result = bridge.apply('send_notification', {'body': 'Pronto', 'actor_chat_id': 'chat-other'},
                                  scope={'chat_id': 'chat-child', 'subagent_parent_chat_id': 'chat-parent', 'root': '/p'})
            self.assertTrue(result['shown'])
            self.assertEqual(seen[0]['actor_chat_id'], 'chat-parent')
            with self.assertRaises(ValueError):
                bridge.apply('send_notification', {'body': 'No'}, scope={
                    'chat_id': 'chat-foreign', 'subagent_parent_chat_id': 'chat-other', 'root': '/p'})

    def test_injected_and_allowed_for_every_provider_without_selection(self):
        with tempfile.TemporaryDirectory() as folder, patch('engine.mcp_inject.Path.home', return_value=Path(folder)):
            for provider in ('openai', 'claude', 'qwen', 'antigravity', 'grok'):
                with self.subTest(provider=provider), notification_scope('chat-current', lambda *_: {}) as bridge:
                    with llm_mcp(provider, []) as (argv, env):
                        servers = injected_servers(provider, argv, env)
                        self.assertIn(SERVER, servers)
                        self.assertEqual(servers[SERVER]['args'], ['-m', 'engine.notification_mcp'])
                        if provider in ('claude', 'qwen'):
                            self.assertIn('mcp__'+SERVER+'__send_notification', argv)

    def test_schema_and_prompt(self):
        import asyncio
        tools = asyncio.run(create_server().list_tools())
        self.assertEqual([tool.name for tool in tools], ['send_notification'])
        self.assertEqual(tools[0].input_schema['required'], ['body'])
        self.assertIn('Never', HINT)
        self.assertIn('do not duplicate', HINT)
        from engine.providers import _with_ask_hint
        with notification_scope('chat-current', lambda *_: {}):
            self.assertIn(HINT, _with_ask_hint('Notify me', []))
