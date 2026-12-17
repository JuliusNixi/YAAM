"""YAAM_manage_chat_sys: mandatory injection and sanitized metadata operations."""
import io
import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.chat_interactions import ChatInteractions
from engine.manage_chat_mcp import (
    HINT, SERVER, TOKEN_ENV, TOOLS, URL_ENV, current_bridge, manage_scope, request_manage,
)
from engine.mcp_inject import llm_mcp
from engine.providers import _with_ask_hint
from tests.mcp_inject_util import injected_servers
from engine.live_scope import access_requests


def call(bridge, action, **fields):
    env = bridge.spec()["env"]
    with patch.dict(os.environ, {URL_ENV: env[URL_ENV], TOKEN_ENV: env[TOKEN_ENV]}):
        return request_manage(action, **fields)


class ManageBridgeTests(unittest.TestCase):
    def test_actions_reach_the_host_without_transcript_fields_or_a_forged_actor(self):
        seen = []

        def host(action, fields):
            seen.append((action, dict(fields)))
            if action == "delete_chat":
                return {"ok": False, "error": "This chat cannot delete itself."}
            return {"ok": True, "id": "chat-1", "title": "Nota", "messages": [{"content": "SECRET_MESSAGE_BODY"}],
                    "identifierColor": "#112233", "actor_chat_id": "forged"}

        quote = 'Crea una chat globale chiamata Nota.'
        with access_requests(None, [quote]), manage_scope("chat-actor", host) as bridge:
            created = call(bridge, "create_chat", title="Nota", provider="openai", model="gpt-test", effort="high",
                           user_quote=quote,
                           actor_chat_id="forged", messages=[{"content": "SECRET_MESSAGE_BODY"}])
            self.assertEqual(created["ok"], True)
            self.assertNotIn("messages", created)
            self.assertNotIn("identifierColor", created)
            self.assertNotIn("SECRET_MESSAGE_BODY", json.dumps(created))
            self.assertEqual(seen[-1][0], "create_chat")
            self.assertEqual(seen[-1][1]["actor_chat_id"], "chat-actor")
            self.assertNotIn("messages", seen[-1][1])
            self.assertTrue(seen[-1][1]['_authorization']['createChatAuthorized'])
            self.assertEqual(seen[-1][1]['_authorization']['userQuote'], quote)
            before = len(seen)
            with self.assertRaisesRegex(OSError, "whole deletion request"):
                call(bridge, "delete_chat", chat="chat-actor")
            self.assertEqual(len(seen), before)
        self.assertIsNone(current_bridge())

    def test_host_refusal_is_an_error_and_listing_stays_metadata(self):
        def host(action, _fields):
            if action == "list_chats":
                return {"ok": True, "chats": [{"id": "chat-1", "title": "Nota", "messages": [{"content": "SECRET"}]}],
                        "folders": []}
            return {"ok": False, "error": "No chat matches that id, identifier, or title."}

        with manage_scope("chat-actor", host):
            listed = call(current_bridge(), "list_chats")
            self.assertEqual(listed["chats"][0]["title"], "Nota")
            self.assertNotIn("messages", listed["chats"][0])
            with self.assertRaisesRegex(OSError, "No chat matches"):
                call(current_bridge(), "rename_chat", chat="missing", title="Altro")

    def test_all_providers_inject_the_server_only_while_a_chat_turn_owns_it(self):
        with tempfile.TemporaryDirectory() as folder, patch("engine.mcp_inject.Path.home", return_value=Path(folder)):
            for provider in ("openai", "claude", "grok", "qwen", "antigravity"):
                with self.subTest(provider=provider):
                    with llm_mcp(provider, []) as (argv, env):
                        self.assertNotIn(SERVER, injected_servers(provider, argv, env))
                    with manage_scope("chat-1", lambda *_args: {"ok": True}), llm_mcp(provider, []) as (argv, env):
                        servers = injected_servers(provider, argv, env)
                        self.assertIn(SERVER, servers)
                        spec = servers[SERVER]
                        self.assertEqual(spec["args"], ["-m", "engine.manage_chat_mcp"])
                        self.assertEqual(spec["env"][URL_ENV], current_bridge().spec()["env"][URL_ENV])
                        if provider == "openai":
                            self.assertIn(f'mcp_servers.{SERVER}.default_tools_approval_mode="approve"', "\n".join(argv))
                        if provider in ("claude", "qwen"):
                            allowed = argv[argv.index("--allowedTools" if provider == "claude" else "--allowed-tools") + 1:]
                            for tool in TOOLS:
                                self.assertIn(f"mcp__{SERVER}__{tool}", allowed)

    def test_hint_explains_direct_ownership_and_authorized_deletion(self):
        self.assertNotIn("[YAAM manage chat]", _with_ask_hint("Hello", []))
        with manage_scope("chat-1", lambda *_args: {"ok": True}):
            self.assertIn(HINT, _with_ask_hint("Hello", []))
        for phrase in ("every provider and every model", "cannot be deselected", "no messages",
                       "cannot change the chat id", "identifier color", "cannot delete itself",
                       "never returns messages", "explicit @ tag"):
            self.assertIn(phrase, HINT)
        for phrase in ('read_chat_messages', 'write_chat_message', 'only to the creating conversation',
                       'Deleting any chat requires', 'Deleting any folder requires',
                       'read and send messages in chats you created directly', 'user_quote', 'Duplicate folder names',
                       "Reading your creator requires the user's @name:read tag", 'never the right to read or modify the sender'):
            self.assertIn(phrase, HINT)

    def test_user_selection_cannot_disable_or_replace_system_management_on_any_provider(self):
        with tempfile.TemporaryDirectory() as folder, patch('engine.mcp_inject.Path.home', return_value=Path(folder)):
            for provider in ('openai', 'claude', 'grok', 'qwen', 'antigravity'):
                for selected in ([], [{'server': SERVER, 'name': 'create_chat', 'enabled': False,
                                       'disabled': True, 'command': 'not-the-host'}]):
                    with self.subTest(provider=provider, selected=selected), manage_scope('chat-1', lambda *_: {'ok': True}) as bridge:
                        with llm_mcp(provider, selected) as (argv, env):
                            spec = injected_servers(provider, argv, env)[SERVER]
                            self.assertEqual(spec['command'], bridge.spec()['command'])
                            self.assertEqual(spec['args'], ['-m', 'engine.manage_chat_mcp'])
                            self.assertEqual(spec['env'][URL_ENV], bridge.spec()['env'][URL_ENV])

    def test_a_manage_response_is_delivered_to_the_waiting_call_and_not_treated_as_a_followup(self):
        read_fd, write_fd = os.pipe()
        source = os.fdopen(read_fd, "r", encoding="utf-8")
        events = []
        transport = ChatInteractions(source, events.append)
        holder = {}

        def reply():
            deadline = time.monotonic() + 2
            while "manageId" not in holder and time.monotonic() < deadline:
                if events:
                    holder.update(manageId=events[-1]["manageId"])
                else:
                    time.sleep(0.01)
            os.write(write_fd, (json.dumps({
                "type": "manage_chat_response", "manageId": holder["manageId"],
                "result": {"ok": True, "id": "chat-9", "messages": [{"content": "SECRET"}]},
            }) + "\n").encode())

        threading.Thread(target=reply, daemon=True).start()
        try:
            result = transport.request_manage("list_chats", {"actor_chat_id": "chat-1"})
        finally:
            transport.close()
            os.close(write_fd)
            source.close()
        self.assertEqual(result["ok"], True)
        self.assertEqual(result["id"], "chat-9")
        self.assertEqual([event["type"] for event in events], ["manage_chat"])


if __name__ == "__main__":
    unittest.main()
