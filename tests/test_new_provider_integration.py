"""Cross-layer contracts for the two installed CLI adapters (no remote calls)."""
import io
import json
import tempfile
import unittest
from contextlib import ExitStack, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from engine import runtime
from engine.agent_config import agent_config
from engine.chat import main as chat_main
from engine.chat_isolation import chat_isolation, path_is_readable
from engine.chat_scope import build_chat_scope
from engine.mcp_inject import llm_mcp
from engine.permission_modes import MODES, resolve_permission_mode
from engine.provider_registry import SUPPORTED_PROVIDERS
from engine.providers import run_llm_cli
from engine.roles import bind_dynamic_provider
from engine.scope_transport import load_scope_environment
from tests.mcp_inject_util import injected_servers


NEW = ("antigravity", "qwen")


class NewProviderIntegrationTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()

    def tearDown(self):
        runtime.reset()

    def test_native_permissions_and_cross_provider_rejection(self):
        for provider in NEW:
            for mode in MODES[provider]:
                with self.subTest(provider=provider, mode=mode):
                    self.assertEqual(resolve_permission_mode(provider, provider + ":" + mode)["mode"], mode)
                    with self.assertRaises(Exception):
                        resolve_permission_mode(provider, "claude:manual")
            self.assertTrue(resolve_permission_mode(provider, "ask")["value"].startswith(provider + ":"))

    def test_full_chat_prompt_and_history_use_identical_host_pipeline(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "YAAM-data/chats/own").mkdir(parents=True)
            original = root / "original.txt"
            original.write_text("fixture only")
            (root / "YAAM-data/chats/own/own.json").write_text(json.dumps({"id": "own", "messages": []}))
            prompts = []
            for provider in NEW:
                payload = {"provider": provider, "model": "fixture-model", "effort": "default",
                           "conversationId": "own", "requestId": "one", "cwd": str(root),
                           "input": "Continue the authorized task", "prompt": "Conversation history (JSON): []\nCurrent user message (JSON): " + json.dumps({
                               "role": "user", "content": "Continue the authorized task",
                               "attachments": [{"name": "original.txt", "path": str(original)}]}),
                           "attachments": [{"name": "original.txt", "path": str(original)}],
                           "kb": [], "permissionMode": "ask"}
                with ExitStack() as stack:
                    stack.enter_context(patch("sys.stdin", io.StringIO(json.dumps(payload) + "\n")))
                    stack.enter_context(patch("engine.chat.signal.signal"))
                    output = stack.enter_context(redirect_stdout(io.StringIO()))
                    def model(*args, **kwargs):
                        from engine.manage_chat_mcp import current_bridge
                        current_bridge().apply("__cite_sources", {"sources": []})
                        return {"code": 0, "stdout": "answer", "output": "answer", "stderr": ""}
                    runner = stack.enter_context(patch("engine.chat.run_llm_cli", side_effect=model))
                    self.assertEqual(chat_main(), 0)
                    request = runner.call_args
                    prompts.append(request.args[3])
                    self.assertIn("[YAAM file access]", prompts[-1])
                    self.assertIn(str(original), prompts[-1])
                    self.assertIn("Conversation history (JSON)", prompts[-1])
                    self.assertEqual(request.kwargs["permission_mode"], resolve_permission_mode(provider)["value"])
                    self.assertTrue(json.loads(output.getvalue().splitlines()[-1])["result"]["ok"])
            self.assertEqual(prompts[0], prompts[1])

    def test_workflow_hints_and_compaction_dispatch_to_same_adapter(self):
        for provider in NEW:
            target = f"engine.{provider}.run_{provider}_interactive"
            for mode in ("ordinary", "workflow", "compact", "typing"):
                with self.subTest(provider=provider, mode=mode), patch(target, return_value={"code": 0}) as runner:
                    live = object() if mode in ("ordinary", "typing") else None
                    run_llm_cli(provider, "fixture", "default", "shared prompt", Path.cwd(),
                                mcps=[{"server": "YAAM", "name": "YAAM_to_pdf"}],
                                compaction=mode == "compact", typing_hints=mode == "typing", live_session=live)
                    call = runner.call_args
                    self.assertEqual(call.args[:2], ("fixture", "default"))
                    self.assertEqual(call.kwargs["live_session"], live)
                    self.assertEqual(call.kwargs["compaction"], mode == "compact")
                    self.assertEqual(call.kwargs["typing_hints"], mode == "typing")
                    self.assertEqual(call.args[8], "auto" if mode == "workflow" else "ask")
                    if mode in ("typing", "compact"):
                        self.assertEqual(call.args[6], [])
                    if mode == "typing":
                        self.assertIn("YAAM typing hints", call.args[2])

    def test_mcp_catalogs_share_scope_tools_and_original_attachments(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            original = root / "source.pdf"
            original.write_bytes(b"%PDF-fixture")
            scope = build_chat_scope({"conversationId": "own", "input": "Use file", "attachments": [{"path": str(original)}]}, root)
            mcps = [{"server": "YAAM", "name": "YAAM_to_pdf"},
                    {"server": "YAAM_whiteboard", "name": "YAAM_whiteboard"},
                    {"server": "YAAM_help_studying_docs", "name": "YAAM_help_studying_docs"}]
            for provider in NEW:
                with self.subTest(provider=provider), chat_isolation(scope):
                    with llm_mcp(provider, mcps, chat_preview_root=root) as (argv, env):
                        servers = injected_servers(provider, argv, env)
                        self.assertEqual(set(servers), {"YAAM", "YAAM_file_preview_chat_sys", "YAAM_html_chat_render_sys", "YAAM_subagent_name_sys", "YAAM_references_sys",
                            "YAAM_conversation_isolation_sys", "YAAM_whiteboard", "YAAM_help_studying_docs"})
                        self.assertEqual(servers["YAAM"]["env"]["YAAM_MCP_TOOLS"], "YAAM_to_pdf")
                        supplied = load_scope_environment(servers["YAAM_file_preview_chat_sys"]["env"], required=True)
                        self.assertIn(str(original.resolve()), supplied["attachment_paths"])
                        config = Path(env["YAAM_MCP_CONFIG_FILE"] if provider == "antigravity" else argv[1])
                        self.assertTrue(config.is_file())
                    self.assertFalse(config.exists())

    def test_provider_history_remains_outside_scope(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scope = build_chat_scope({"conversationId": "own", "input": "hi"}, root)
            with chat_isolation(scope):
                for location in (".qwen/tmp/other/chat.json", ".qwen/sessions/other.json",
                                 ".gemini/antigravity-cli/conversations/other.json",
                                 ".gemini/antigravity/brain/other.txt"):
                    self.assertFalse(path_is_readable(Path.home() / location))

    def test_static_and_dynamic_workflow_provider_selections(self):
        self.assertTrue(set(NEW).issubset(SUPPORTED_PROVIDERS))
        for provider in NEW:
            catalog = {"ok": True, "models": [{"id": "native-model", "label": "Native", "efforts": ["default"]}], "efforts": ["default"]}
            config = {"name": "Review", "provider": provider, "model": "native-model", "effort": "default"}
            self.assertTrue(agent_config({"agents": []}, config, catalog, list(SUPPORTED_PROVIDERS))["ok"])
            node = {"provider": "Dynamic", "providerValue": "{{text_1_out}}", "model": "{{text_2_out}}", "effort": "{{text_3_out}}"}
            bind_dynamic_provider(node, {"text_1_out": provider.upper(), "text_2_out": "native-model", "text_3_out": "default"}, list_models=lambda _: catalog)
            self.assertEqual(node["provider"], provider)


if __name__ == "__main__":
    unittest.main()
