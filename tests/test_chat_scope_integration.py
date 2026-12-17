"""Conversation boundary through prompt, provider transport and publications."""
import base64
import asyncio
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

from engine.chat import main, prompt_with_chat_scope
from engine.chat_isolation import chat_isolation, current_scope, prepare_provider_launch
from engine.chat_preview_mcp import PreviewError, publish_file, publish_html
from engine.chat_scope import build_chat_scope
from engine.mcp_inject import llm_mcp
from engine.prompt_media import normalize_prompt_media
from engine.providers import run_command
from engine.scope_transport import load_scope_environment
from tests.mcp_inject_util import injected_servers

ROOT = Path(__file__).resolve().parents[1]
FAKE = ROOT / "tests" / "fixtures" / "fake_llm.py"


class ChatScopeIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="YAAM-scope-integration-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.payload = {"conversationId": "chat-current", "input": "Hello", "sourceText": "Hello",
                        "prompt": "Hello", "cwd": str(self.root)}

    def test_scoped_media_and_previews_are_separate_and_unrelated_cards_are_denied(self):
        other = self.root / "outputs" / "chats" / "chat-other" / "image.png"
        other.parent.mkdir(parents=True)
        other.write_bytes(b"private image")
        scope = build_chat_scope(self.payload, self.root)
        with chat_isolation(scope):
            preview = publish_html(self.root, "<p>Current task</p>")
            self.assertEqual(Path(preview["YAAM_chat_preview"]["path"]).parent,
                             self.root / "YAAM-data" / "chats" / "chat-current" / "output" / "YAAM-previews")
            with self.assertRaises(PreviewError):
                publish_file(self.root, str(other))
            uri = normalize_prompt_media("data:image/png;base64," + base64.b64encode(b"image").decode(), self.root)
            self.assertIn("/YAAM-data/chats/chat-current/media/", uri)
            self.assertEqual(Path(preview["YAAM_chat_preview"]["path"]).read_text().count("Current task"), 1)
        self.assertIsNone(current_scope())

    def test_preview_tools_receive_same_scope_for_every_provider(self):
        scope = build_chat_scope(self.payload, self.root)
        with chat_isolation(scope), patch("engine.mcp_inject.Path.home", return_value=self.root):
            for provider in ("claude", "openai", "grok"):
                with self.subTest(provider=provider), llm_mcp(provider, [], chat_preview_root=self.root) as (argv, env):
                    spec = injected_servers(provider, argv, env)["YAAM_file_preview_chat_sys"]
                    actual = load_scope_environment(spec["env"], required=True)
                    self.assertEqual(actual["chat_id"], "chat-current")
                    self.assertEqual(actual["read_chat_ids"], ["chat-current"])
                    self.assertNotIn("chat-other", json.dumps(actual))

    def test_scope_prompt_separates_read_authorization_from_publication(self):
        text = prompt_with_chat_scope("CURRENT REQUEST", build_chat_scope(self.payload, self.root))
        self.assertIn("Other history chats need @name:read", text)
        self.assertNotIn("show_file(", text)
        self.assertIn("YAAM-data/chats/chat-current/output", text)
        self.assertTrue(text.endswith("CURRENT REQUEST"))

    def test_compaction_does_not_create_artifact_directories(self):
        scope = build_chat_scope({**self.payload, "mode": "compact"}, self.root)
        self.assertEqual(scope["write_dirs"], [])
        with chat_isolation(scope):
            self.assertFalse((self.root / ".YAAM").exists())
            self.assertFalse((self.root / "YAAM-data" / "chats" / "chat-current" / "media").exists())
            self.assertFalse((self.root / "outputs").exists())

    @unittest.skipUnless(sys.platform == "darwin" and importlib.util.find_spec("mcp"), "Scoped MCP stdio needs macOS and MCP SDK")
    def test_sandboxed_mcp_can_publish_own_html_but_cannot_publish_other_chat_files(self):
        asyncio.run(self._scoped_stdio())

    async def _scoped_stdio(self):
        from mcp.client.session import ClientSession
        from mcp.client.stdio import StdioServerParameters, stdio_client
        other = self.root / "outputs" / "chats" / "chat-other" / "private.pdf"
        other.parent.mkdir(parents=True)
        other.write_bytes(b"%PDF-1.4 private")
        scope = build_chat_scope(self.payload, self.root)

        async def call(kind, tool, arguments):
            # show_html and show_file are separate servers of the same module.
            argv, env = prepare_provider_launch([sys.executable, "-m", "engine.chat_preview_mcp", kind], {
                **os.environ, "PYTHONPATH": str(ROOT), "YAAM_CHAT_PROJECT_ROOT": str(self.root),
                "YAAM_CHAT_SCOPE_JSON": json.dumps(scope),
            })
            parameters = StdioServerParameters(command=argv[0], args=argv[1:], cwd=str(ROOT), env=env)
            with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as stderr:
                async with stdio_client(parameters, errlog=stderr) as (reader, writer):
                    async with ClientSession(reader, writer, read_timeout_seconds=10) as session:
                        await session.initialize()
                        return await session.call_tool(tool, arguments)

        with chat_isolation(scope):
            created = await call("html", "show_html", {"html": "<p>Scoped preview</p>"})
            self.assertFalse(created.is_error, created)
            location = Path(created.structured_content["YAAM_chat_preview"]["path"])
            self.assertTrue(location.is_relative_to(
                self.root / "YAAM-data" / "chats" / "chat-current" / "output"))
            self.assertFalse((self.root / "outputs" / "chats" / "chat-current").exists())
            denied = await call("file", "show_file", {"path": str(other)})
            self.assertTrue(denied.is_error)
            self.assertIsNone(denied.structured_content)

    def test_the_model_cannot_read_other_chat_transcripts_with_a_command(self):
        from engine.file_access_hook import Call, decide
        other = self.root / "YAAM-data" / "chats" / "chat-other" / "chat-other.json"
        other.parent.mkdir(parents=True)
        other.write_text("private context")
        with chat_isolation(build_chat_scope(self.payload, self.root)):
            scope = current_scope()
            for command in (f"cat {other}", f"cd {other.parent} && cat chat-other.json",
                            f"python3 -c \"print(open('{other}').read())\""):
                reason, _created = decide(scope, Call("Bash", {"command": command}, str(self.root)))
                self.assertIn("may not read", reason or "", command)

    def test_actual_chat_transport_runs_each_provider_with_the_scoped_prompt(self):
        work = self.root / "YAAM-data" / "chats" / "chat-current" / "tmp"
        work.mkdir(parents=True)
        fake = work / "fake_llm.py"
        shutil.copy(FAKE, fake)
        home = self.root / "home"
        home.mkdir()
        for provider in ("claude", "openai", "grok"):
            with self.subTest(provider=provider):
                capture = work / (provider + "-capture.json")
                payload = {**self.payload, "provider": provider, "permissionMode": "auto", "requestId": provider}
                output = io.StringIO()
                with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), \
                        patch("engine.providers.resolve_binary", return_value=str(fake)), \
                        patch("engine.chat.signal.signal"), \
                        patch.dict(os.environ, {"YAAM_TEST_CAPTURE": str(capture), "HOME": str(home),
                                                "CODEX_HOME": str(home / ".codex"), "GROK_HOME": str(home / ".grok"),
                                                "CLAUDE_CONFIG_DIR": str(home / ".claude")}):
                    code = main()
                events = [json.loads(line) for line in output.getvalue().splitlines()]
                # This offline peer returns prose without declaring its sources.
                from engine.references_mcp import MISSING_CALL
                self.assertEqual(code, 1, events[-1])
                self.assertEqual(events[-1]["result"]["errorKey"], MISSING_CALL)
                recorded = json.loads(capture.read_text())
                self.assertIn("[YAAM file access]", recorded["prompt"])
                self.assertIn("Read originals directly", recorded["prompt"])
                self.assertNotIn("chat-other", recorded["prompt"])
                if provider == "claude":
                    # Sessions persist inside the isolated provider home for
                    # follow-ups; shared automatic memory stays disabled, and
                    # YAAM's file-access hook checks every tool call.
                    settings = json.loads(recorded["args"][recorded["args"].index("--settings") + 1])
                    self.assertIs(settings["autoMemoryEnabled"], False)
                    [group] = settings["hooks"]["PreToolUse"]
                    self.assertIn("file_access_hook.py", group["hooks"][0]["command"])
                    self.assertIn("--provider claude", group["hooks"][0]["command"])
                self.assertIsNone(current_scope())
