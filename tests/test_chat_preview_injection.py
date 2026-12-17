import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.mcp_inject import llm_mcp
from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope
from engine.paths import ENGINE_ROOT, engine_python
from engine.scope_transport import load_scope_environment
from tests.mcp_inject_util import injected_servers
from engine.chat_preview_mcp import FILE_PREVIEW_SERVER as FILE, HTML_RENDER_SERVER as HTML


class ChatPreviewInjectionTests(unittest.TestCase):
    def test_preview_only_config_is_temporary_and_uses_fixed_project_root(self):
        with tempfile.TemporaryDirectory(prefix="YAAM preview # ") as folder:
            with llm_mcp("claude", [], chat_preview_root=folder) as (argv, env):
                self.assertEqual(argv[0], "--mcp-config")
                config = Path(argv[1])
                payload = json.loads(config.read_text())
                self.assertEqual(set(payload["mcpServers"]), {FILE, HTML, "YAAM_subagent_name_sys", "YAAM_references_sys"})
                self.assertEqual(payload["mcpServers"][HTML]["args"], ["-m", "engine.chat_preview_mcp", "html"])
                spec = payload["mcpServers"][FILE]
                self.assertEqual(spec["command"], engine_python())
                self.assertEqual(spec["args"], ["-m", "engine.chat_preview_mcp", "file"])
                self.assertEqual(spec["env"]["YAAM_CHAT_PROJECT_ROOT"], str(Path(folder).resolve()))
                self.assertEqual(spec["env"]["PYTHONPATH"], str(ENGINE_ROOT))
                # The host credential must be cleared when this test itself
                # inherits a live YAAM environment; it must never reach a CLI.
                cli_env = dict(env)
                self.assertEqual(cli_env.pop("YAAM_CHAT_CHILD_MESSAGE_TOKEN", ""), "")
                self.assertEqual(cli_env, {"MCP_CONNECT_TIMEOUT_MS": "30000",
                                       "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH": "1",
                                       "CLAUDE_CODE_SUBAGENT_MODEL_FORCE": "1"})
                self.assertTrue(spec["alwaysLoad"])
                self.assertEqual(spec["env"]["PYTHONDONTWRITEBYTECODE"], "1")
                self.assertFalse((Path(folder) / ".mcp.json").exists())
            self.assertFalse(config.exists())

    def test_existing_YAAM_tools_are_preserved_alongside_previews(self):
        mcps = [{"kind": "mcp", "server": "YAAM", "name": "YAAM_to_pdf"}]
        before = json.dumps(mcps)
        with tempfile.TemporaryDirectory() as folder:
            with llm_mcp("claude", mcps, chat_preview_root=folder) as (argv, _):
                servers = json.loads(Path(argv[1]).read_text())["mcpServers"]
                self.assertEqual(set(servers), {"YAAM", FILE, HTML, "YAAM_subagent_name_sys", "YAAM_references_sys"})
                self.assertEqual(servers["YAAM"]["env"]["YAAM_MCP_TOOLS"], "YAAM_to_pdf")
                self.assertEqual(servers["YAAM"]["args"], ["-m", "engine.ask_mcp"])
        self.assertEqual(json.dumps(mcps), before)

    def test_preview_mcp_is_injected_for_every_provider_when_a_project_root_is_given(self):
        with tempfile.TemporaryDirectory() as folder, patch("engine.mcp_inject.Path.home", return_value=Path(folder)):
            with llm_mcp("claude", []) as (argv, env):
                self.assertEqual(set(injected_servers("claude", argv, env)), {"YAAM_subagent_name_sys", "YAAM_references_sys"})
            for provider in ("claude", "grok", "openai"):
                with llm_mcp(provider, [], chat_preview_root=folder) as (argv, env):
                    servers = injected_servers(provider, argv, env)
                    self.assertEqual(set(servers), {FILE, HTML, "YAAM_subagent_name_sys", "YAAM_references_sys"})
                    self.assertEqual(servers[FILE]["args"], ["-m", "engine.chat_preview_mcp", "file"])
                    self.assertEqual(servers[HTML]["args"], ["-m", "engine.chat_preview_mcp", "html"])

    def test_concurrent_chat_configs_keep_distinct_project_roots(self):
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            with llm_mcp("claude", chat_preview_root=first) as (a, _):
                with llm_mcp("claude", chat_preview_root=second) as (b, _):
                    self.assertNotEqual(a[1], b[1])
                    roots = [json.loads(Path(args[1]).read_text())["mcpServers"][FILE]["env"]["YAAM_CHAT_PROJECT_ROOT"] for args in (a, b)]
                    self.assertEqual(roots, [str(Path(first).resolve()), str(Path(second).resolve())])
                self.assertTrue(Path(a[1]).exists())
            self.assertFalse(Path(a[1]).exists())
            self.assertFalse(Path(b[1]).exists())

    def test_config_is_cleaned_when_provider_fails(self):
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaisesRegex(RuntimeError, "provider failed"):
                with llm_mcp("claude", chat_preview_root=folder) as (argv, _):
                    config = Path(argv[1])
                    raise RuntimeError("provider failed")
            self.assertFalse(config.exists())

    def test_all_provider_preview_servers_receive_current_and_historical_attachment_scope(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            root = base / "project"
            (root / "YAAM-data/chats/own").mkdir(parents=True)
            old, current = base / "old.pdf", base / "current.pdf"
            for path in (old, current):
                path.write_bytes(b"%PDF-1.7")
            (root / "YAAM-data/chats/own/own.json").write_text(json.dumps({"id": "own", "messages": [
                {"role": "user", "content": "Use this file", "attachments": [{"path": str(old)}]}
            ]}), encoding="utf-8")
            with patch("engine.chat_isolation._private_paths", return_value=()), \
                    patch("engine.mcp_inject.Path.home", return_value=base):
                scope = build_chat_scope({"conversationId": "own", "input": "Use my attached file",
                                          "attachments": [{"path": str(current)}]}, root)
                with chat_isolation(scope):
                    for provider in ("claude", "grok", "openai"):
                        with self.subTest(provider=provider), llm_mcp(provider, [], chat_preview_root=root) as (argv, env):
                            preview = injected_servers(provider, argv, env)[FILE]
                            injected = load_scope_environment(preview["env"], required=True)
                            self.assertEqual(injected, scope)
                            self.assertCountEqual(injected["attachment_paths"], [str(old.resolve()), str(current.resolve())])
                            self.assertEqual(preview["args"], ["-m", "engine.chat_preview_mcp", "file"])


if __name__ == "__main__":
    unittest.main()
