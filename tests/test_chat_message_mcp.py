"""Offline MCP injection, private transport and real stdio protocol checks."""
import asyncio
import importlib.util
import json
import os
import sys
import tempfile
import threading
import tomllib
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from engine.chat import prompt_with_chat_contacts
from engine.chat_message_mcp import (bridge_from_env, send_message, ChatMessageError,
                                     URL_ENV, TOKEN_ENV, TARGETS_ENV, MAX_MESSAGE_BYTES)
from engine.mcp_inject import llm_mcp
from tests.mcp_inject_util import injected_servers

ROOT = Path(__file__).resolve().parents[1]
TOKEN = "a" * 64
CONTACTS = [{"id": "destination", "identifierLabel": "Delfino", "title": "A contact"}]
ENV = {URL_ENV: "http://127.0.0.1:12345/send", TOKEN_ENV: TOKEN}


class ChatMessageInjectionTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="YAAM-chat-message-test-")
        self.addCleanup(temporary.cleanup)
        self.contacts_file = Path(temporary.name) / "contacts.json"
        self.contacts_file.write_text(json.dumps(CONTACTS), encoding="utf-8")
        self.env = {**ENV, TARGETS_ENV: str(self.contacts_file)}

    def test_all_three_cli_configs_inject_only_known_contacts_and_preserve_preview_and_existing_tools(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, self.env):
            home = Path(folder)
            (home / ".grok").mkdir()
            original = 'model = "existing"\n'
            config = home / ".grok" / "config.toml"
            config.write_text(original)
            with patch("engine.mcp_inject.Path.home", return_value=home):
                for provider in ("openai", "claude", "grok"):
                    with self.subTest(provider=provider):
                        options = {"chat_messages": True}
                        if provider == "claude":
                            options["chat_preview_root"] = folder
                        mcps = [{"server": "YAAM", "name": "YAAM_to_pdf"}]
                        with llm_mcp(provider, mcps, **options) as (argv, env):
                            temporary = None
                            if provider == "claude":
                                temporary = Path(argv[1])
                                servers = json.loads(temporary.read_text())["mcpServers"]
                                self.assertIn("YAAM_file_preview_chat_sys", servers)
                            elif provider == "grok":
                                temporary = Path(env["GROK_HOME"])
                                servers = tomllib.loads((temporary / "config.toml").read_text())["mcp_servers"]
                            else:
                                servers = tomllib.loads("\n".join(argv[1::2]))["mcp_servers"]
                                self.assertEqual(servers["YAAM_send_chat_message_sys"]["default_tools_approval_mode"], "approve")
                                self.assertEqual(servers["YAAM"]["default_tools_approval_mode"], "auto", "workflow setting is unchanged")
                            self.assertEqual(servers["YAAM"]["env"]["YAAM_MCP_TOOLS"], "YAAM_to_pdf")
                            self.assertNotIn("YAAM_whiteboard", servers)
                            spec = servers["YAAM_send_chat_message_sys"]
                            self.assertEqual(spec["args"], ["-m", "engine.chat_message_mcp"])
                            self.assertEqual(spec["env"][TOKEN_ENV], TOKEN)
                            self.assertEqual(json.loads(Path(spec["env"][TARGETS_ENV]).read_text()), CONTACTS)
                            self.assertNotIn("Delfino", json.dumps(spec["env"]))
                        if temporary:
                            self.assertFalse(temporary.exists())
            self.assertEqual(config.read_text(), original)

    def test_chat_capability_is_available_with_no_contacts_but_never_injected_into_workflows(self):
        self.contacts_file.write_text("[]", encoding="utf-8")
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, self.env), \
                patch("engine.mcp_inject.Path.home", return_value=Path(folder)):
            for provider in ("openai", "claude", "grok"):
                with self.subTest(provider=provider):
                    with llm_mcp(provider, []) as (argv, env):
                        servers = injected_servers(provider, argv, env)
                        self.assertEqual(set(servers), {"YAAM_subagent_name_sys", "YAAM_references_sys"})
                    with llm_mcp(provider, [], chat_messages=True) as (argv, env):
                        self.assertTrue(argv or env)
                        self.assertEqual(set(injected_servers(provider, argv, env)), {"YAAM_send_chat_message_sys", "YAAM_subagent_name_sys", "YAAM_references_sys"})
            with patch.dict(os.environ, {URL_ENV: "", TOKEN_ENV: ""}):
                for provider in ("openai", "claude", "grok"):
                    with llm_mcp(provider, [], chat_messages=True) as (argv, env):
                        servers = injected_servers(provider, argv, env)
                        self.assertEqual(set(servers), {"YAAM_subagent_name_sys", "YAAM_references_sys"})
                        self.assertNotIn("YAAM_send_chat_message_sys", servers)

    def test_prompt_separates_known_contacts_from_current_requests_without_disclosing_other_chats(self):
        prompt = prompt_with_chat_contacts("Prepare the findings for @Delfino", CONTACTS, ["destination", "unknown"])
        self.assertIn('"id": "destination"', prompt)
        self.assertTrue(prompt.endswith('["destination"]'))
        self.assertNotIn("unknown", prompt)
        self.assertIn("message YOU compose", prompt)
        self.assertIn("not that the recipient has answered", prompt)
        self.assertIn("avoid automatic acknowledgements", prompt)

    def test_capability_requires_fixed_loopback_http_endpoint_and_host_token(self):
        for url in ("https://127.0.0.1:123/send", "http://localhost:123/send", "http://example.org/send",
                    "http://127.0.0.1:123/send?x=1", "http://127.0.0.1:123/send#x", "http://u:p@127.0.0.1:123/send"):
            with self.subTest(url=url), patch.dict(os.environ, {**self.env, URL_ENV: url}), self.assertRaises(ChatMessageError):
                bridge_from_env()
        with patch.dict(os.environ, self.env):
            self.assertEqual(bridge_from_env(), (ENV[URL_ENV], TOKEN, CONTACTS))


class ChatMessageTransportTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="YAAM-chat-message-http-")
        self.addCleanup(temporary.cleanup)
        contacts_file = Path(temporary.name) / "contacts.json"
        contacts_file.write_text(json.dumps(CONTACTS), encoding="utf-8")
        self.env = {**ENV, TARGETS_ENV: str(contacts_file)}
        self.calls = []
        calls = self.calls

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if self.path != "/send" or self.headers.get("Authorization") != f"Bearer {TOKEN}":
                    self.send_response(403)
                    payload = {"ok": False, "error": "Unauthorized"}
                elif body["targetId"] not in ("Delfino", "destination"):
                    self.send_response(400)
                    payload = {"ok": False, "error": "Unknown contact"}
                else:
                    calls.append(body)
                    self.send_response(200)
                    payload = {"ok": True, "transfer": {"id": "durable-delivery", "targetId": "destination", "content": body["content"]}}
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(payload).encode())

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}/send"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def test_delivery_waits_for_host_ack_and_does_not_echo_the_message_in_tool_results(self):
        content = "A useful message: caffè 🐬\nWith context"
        with patch.dict(os.environ, {"http_proxy": "http://127.0.0.1:1", "HTTP_PROXY": "http://127.0.0.1:1"}):
            result = send_message(self.url, TOKEN, "Delfino", content)
        self.assertEqual(self.calls, [{"targetId": "Delfino", "content": content}])
        self.assertEqual(result, {"sent": True, "deliveryId": "durable-delivery", "targetId": "destination", "status": "queued"})
        self.assertNotIn(content, json.dumps(result))
        with self.assertRaisesRegex(ChatMessageError, "Unknown contact"):
            send_message(self.url, TOKEN, "unintroduced", "message")
        self.assertEqual(len(self.calls), 1)

    def test_invalid_and_oversized_utf8_is_rejected_before_http(self):
        for text in ("", " ", "\0", "\ud800", "🐬" * (MAX_MESSAGE_BYTES // 4 + 1)):
            with self.subTest(text=repr(text[:20])), self.assertRaises(ChatMessageError):
                send_message(self.url, TOKEN, "destination", text)
        self.assertEqual(self.calls, [])

    @unittest.skipUnless(importlib.util.find_spec("mcp"), "Run with engine/.venv/bin/python for MCP stdio check")
    def test_real_stdio_initializes_lists_send_tool_and_returns_committed_delivery_or_error(self):
        asyncio.run(self.exercise_stdio())

    async def exercise_stdio(self):
        from mcp.client.session import ClientSession
        from mcp.client.stdio import StdioServerParameters, stdio_client
        parameters = StdioServerParameters(command=sys.executable, args=["-m", "engine.chat_message_mcp"], cwd=str(ROOT),
            env={**os.environ, **self.env, URL_ENV: self.url, "PYTHONPATH": str(ROOT)})
        with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as stderr:
            async with stdio_client(parameters, errlog=stderr) as (reader, writer):
                async with ClientSession(reader, writer, read_timeout_seconds=10) as session:
                    initialized = await session.initialize()
                    self.assertEqual(initialized.server_info.name, "YAAM_send_chat_message_sys")
                    self.assertIn("Delfino", initialized.instructions)
                    self.assertNotIn(TOKEN, initialized.instructions)
                    available = await session.list_tools()
                    self.assertEqual([tool.name for tool in available.tools], ["send_chat_message"])
                    self.assertEqual(available.tools[0].input_schema["required"], ["target_id", "content"])
                    self.assertFalse(available.tools[0].annotations.read_only_hint)
                    sent = await session.call_tool("send_chat_message", {"target_id": "Delfino", "content": "Send a useful finding"})
                    self.assertFalse(sent.is_error)
                    self.assertEqual(sent.structured_content["deliveryId"], "durable-delivery")
                    self.assertEqual(json.loads(sent.content[0].text), sent.structured_content)
                    denied = await session.call_tool("send_chat_message", {"target_id": "unknown", "content": "Not allowed"})
                    self.assertTrue(denied.is_error)
                    self.assertIsNone(denied.structured_content)
                    self.assertEqual(len(self.calls), 1)


if __name__ == "__main__":
    unittest.main()
