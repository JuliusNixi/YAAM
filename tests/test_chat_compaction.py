"""Dedicated compaction mode against offline native-protocol peers."""
import io
import json
import os
import sys
import tempfile
import unittest
from collections import deque
from contextlib import nullcontext, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from engine import runtime
from engine.chat import main
from engine.compaction import COMPACTION_TIMEOUT_MS, TOOL_ERROR, codex_compaction_config
from engine.errors import EngineError
from engine.providers import run_llm_cli
from engine.permission_rpc import JSONLineProcess

SUMMARY = "Decisione: mantenere il file /tmp/summary-image.png e ![foto](/tmp/summary-image.png)."


class CompactPeer:
    def __init__(self, provider, tool=False):
        self.provider, self.tool = provider, tool
        self.events, self.sent = deque(), []
        self.timed_out = self.cancelled = self.closed = False

    def factory(self, argv, cwd, timeout_ms=0, extra_env=None):
        self.argv, self.cwd, self.timeout = argv, cwd, timeout_ms
        self.env = extra_env or {}
        return self

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.closed = True

    def stderr_text(self):
        return ""

    def send(self, event):
        self.sent.append(event)
        if self.provider == "claude":
            if event.get("type") == "control_request":
                self.events.append({"type": "control_response", "response": {"request_id": "YAAM-initialize", "subtype": "success"}})
            elif event.get("type") == "user":
                if self.tool:
                    self.events.append({"type": "control_request", "request_id": "unwanted", "request": {"subtype": "can_use_tool", "tool_name": "Write", "input": {"file_path": "/not-written"}}})
                else:
                    # A stray delegated-task notification must not leave a
                    # summarization run waiting after its final result.
                    self.events.extend([
                        {"type": "system", "subtype": "task_started", "task_id": "unused", "task_type": "local_agent"},
                        {"type": "assistant", "message": {"id": "answer", "content": [{"type": "thinking", "thinking": "Private thought"}, {"type": "text", "text": SUMMARY}]}},
                        {"type": "result", "is_error": False, "result": SUMMARY},
                    ])
            return
        operation = event.get("method")
        if operation == "initialize":
            self.events.append({"id": event["id"], "result": {}})
        elif operation == "config/read":
            self.events.append({"id": event["id"], "result": {"config": {
                "agents": {"enabled": True}, "features": {"multi_agent": True, "multi_agent_v2": True},
                "mcp_servers": {"configured": {"command": "must-not-run", "enabled": True, "startup_timeout_sec": None}},
                "apps": {"_default": {"enabled": True}, "external": {"enabled": True}},
            }}})
        elif operation == "thread/start":
            self.events.append({"id": event["id"], "result": {"thread": {"id": "compact-thread"}}})
        elif operation == "turn/start":
            self.events.append({"id": event["id"], "result": {"turn": {"id": "compact-turn"}}})
            if self.tool:
                self.events.append({"id": "unwanted", "method": "item/commandExecution/requestApproval", "params": {"command": "must-not-run"}})
            else:
                self.events.extend([
                    {"method": "item/agentMessage/delta", "params": {"itemId": "answer", "delta": SUMMARY}},
                    {"method": "turn/completed", "params": {"turn": {"id": "compact-turn", "status": "completed"}}},
                ])

    def receive(self):
        if not self.events:
            raise AssertionError("Compaction did not finish at the final summary")
        return self.events.popleft()


class ChatCompactionTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()

    def tearDown(self):
        runtime.reset()

    def run_peer(self, provider, tool=False):
        peer = CompactPeer(provider, tool)
        target = "engine.permission_clis.JSONLineProcess" if provider == "claude" else "engine.permission_rpc.JSONLineProcess"
        with tempfile.TemporaryDirectory() as directory, \
                patch("engine.providers.resolve_binary", return_value="/fake-provider"), \
                patch(target, side_effect=peer.factory), \
                patch("engine.mcp_inject.llm_mcp", side_effect=AssertionError("Compaction must not inject MCP")), \
                patch("engine.prompt_media.normalize_prompt_media", side_effect=AssertionError("Compaction must not materialize media")), \
                patch("engine.stream._list_image_files", side_effect=AssertionError("Compaction must not discover media")), \
                patch("engine.stream.extract_images", side_effect=AssertionError("Compaction must not extract media")), \
                patch("engine.stream._resolve_image", side_effect=AssertionError("Compaction must not load images")), \
                patch("engine.stream._resolve_image_src", side_effect=AssertionError("Compaction must not load images")), \
                redirect_stdout(io.StringIO()):
            result = run_llm_cli(provider, "selected-model", "xhigh", "Facts only", directory,
                permission_mode="auto", mcps=[{"server": "YAAM", "name": "YAAM_to_pdf"}],
                on_interaction=lambda _: self.fail("Compaction must not ask the user"), chat_messages=True, compaction=True)
        return peer, result

    def test_claude_preserves_selection_and_returns_plain_summary_without_tools_media_or_pending_tasks(self):
        peer, result = self.run_peer("claude")
        self.assertEqual(result["code"], 0)
        self.assertEqual(result["output"], SUMMARY)
        self.assertNotIn("Private thought", result["output"])
        self.assertEqual(peer.timeout, COMPACTION_TIMEOUT_MS)
        self.assertTrue(peer.closed)
        for flag, value in (("--model", "selected-model"), ("--effort", "xhigh"), ("--tools", ""), ("--max-turns", "1"), ("--setting-sources", "")):
            self.assertEqual(peer.argv[peer.argv.index(flag) + 1], value)
        self.assertIn("--strict-mcp-config", peer.argv)
        self.assertEqual(json.loads(peer.argv[peer.argv.index("--mcp-config") + 1]), {"mcpServers": {}})
        self.assertTrue(json.loads(peer.argv[peer.argv.index("--settings") + 1])["disableAllHooks"])
        self.assertFalse(Path(peer.cwd).exists(), "the isolated instruction-free cwd is cleaned")

    def test_openai_preserves_selection_and_disables_existing_capabilities_without_reading_images(self):
        peer, result = self.run_peer("openai")
        self.assertEqual(result["code"], 0)
        self.assertEqual(result["output"], SUMMARY)
        self.assertEqual(peer.timeout, COMPACTION_TIMEOUT_MS)
        thread = next(event["params"] for event in peer.sent if event.get("method") == "thread/start")
        turn = next(event["params"] for event in peer.sent if event.get("method") == "turn/start")
        self.assertEqual((turn["model"], turn["effort"]), ("selected-model", "xhigh"))
        self.assertEqual(thread["approvalPolicy"], "never")
        self.assertEqual(thread["sandbox"], "read-only")
        self.assertEqual(thread["dynamicTools"], [])
        config = thread["config"]
        self.assertFalse(config["mcp_servers"]["configured"]["enabled"])
        self.assertNotIn("startup_timeout_sec", config["mcp_servers"]["configured"])
        self.assertFalse(config["apps"]["_default"]["enabled"])
        self.assertFalse(config["apps"]["external"]["enabled"])
        self.assertFalse(config["features.shell_tool"])
        self.assertFalse(config["features.unified_exec"])
        self.assertFalse(config["agents.enabled"], "the model catalog must not re-enable native delegation")
        self.assertFalse(config["features.multi_agent"])
        self.assertFalse(config["features.multi_agent_v2"])
        self.assertEqual(config["web_search"], "disabled")
        self.assertFalse(Path(peer.cwd).exists())

    def test_both_protocols_fail_closed_without_waiting_for_tool_approval_even_in_auto(self):
        for provider in ("claude", "openai"):
            with self.subTest(provider=provider), self.assertRaisesRegex(EngineError, TOOL_ERROR):
                self.run_peer(provider, tool=True)

    def test_new_provider_compaction_preserves_selected_model_and_effort_on_native_protocol(self):
        class Peer(CompactPeer):
            def finish(self):
                pass

            def send(self, event):
                self.sent.append(event)
                if self.provider == "antigravity":
                    self.events.append({"event": "result", "result": {
                        "status": "SUCCESS", "response": SUMMARY, "conversation_id": "compact-session"}})
                elif event.get("type") == "control_request":
                    body = {"session_id": "compact-session", "effort_status": {"applied": True}}
                    self.events.append({"type": "control_response", "response": {
                        "request_id": event["request_id"], "subtype": "success", "response": body}})
                elif event.get("type") == "user":
                    self.events.append({"type": "result", "is_error": False, "result": SUMMARY})

        for provider in ("qwen", "antigravity"):
            peer = Peer(provider)
            target = "engine.qwen.JSONLineProcess" if provider == "qwen" else "engine.permission_rpc.JSONLineProcess"
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as directory, \
                    patch("engine.providers.resolve_binary", return_value="/fake-provider"), \
                    patch("engine.qwen._binary", return_value="/fake-qwen"), \
                    patch(target, side_effect=peer.factory), \
                    patch("engine.qwen.qwen_environment", return_value=nullcontext(([], {}))) as environment, \
                    patch("engine.antigravity.isolated_environment", return_value=nullcontext({"HOME": directory})), \
                    patch("engine.mcp_inject.llm_mcp", side_effect=AssertionError("Compaction must not inject MCP")), \
                    redirect_stdout(io.StringIO()):
                result = run_llm_cli(provider, "currently-selected-low", "low", "Facts only", directory,
                                     permission_mode="ask", compaction=True)
            self.assertEqual(result["code"], 0)
            self.assertEqual(result["output"], SUMMARY)
            self.assertEqual(peer.argv[peer.argv.index("--model") + 1], "currently-selected-low")
            self.assertEqual(peer.timeout, COMPACTION_TIMEOUT_MS)
            if provider == "qwen":
                initialize = next(event for event in peer.sent if event.get("request", {}).get("subtype") == "initialize")
                self.assertEqual(initialize["request"]["effort"], "low")
                self.assertEqual(environment.call_args.kwargs, {"model": "currently-selected-low", "effort": "low"})
            else:
                self.assertEqual(peer.argv[peer.argv.index("--effort") + 1], "low")

    def test_cli_timeout_kills_the_offline_peer_instead_of_waiting_forever(self):
        for provider in ("claude", "openai"):
            target = "engine.permission_clis.JSONLineProcess" if provider == "claude" else "engine.permission_rpc.JSONLineProcess"
            processes = []
            def factory(_argv, cwd, timeout_ms=0, extra_env=None):
                process = JSONLineProcess([sys.executable, "-c", "import time; time.sleep(30)"], cwd, timeout_ms, extra_env)
                processes.append(process)
                return process
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as directory, \
                    patch("engine.providers.resolve_binary", return_value="/fake-provider"), patch(target, side_effect=factory), \
                    redirect_stdout(io.StringIO()), self.assertRaisesRegex(EngineError, "Execution timed out"):
                run_llm_cli(provider, "selected", "high", "Summarize", directory, timeout_ms=40, compaction=True)
            self.assertTrue(processes[0].timed_out)
            self.assertIsNotNone(processes[0].proc.poll())

    def test_engine_mode_suppresses_kb_contacts_and_interactions_and_translates_timeout(self):
        payload = {"mode": "compact", "provider": "claude", "model": "chosen", "effort": "high", "prompt": "Only facts",
                   "requestId": "compact-id", "kb": [{"kind": "file", "path": "unused"}], "chatTargets": [{"id": "unused"}]}
        for timed_out in (False, True):
            output = io.StringIO()
            def provider(*args, **kwargs):
                self.assertEqual(args[:4], ("claude", "chosen", "high", "Only facts"))
                self.assertTrue(kwargs["compaction"])
                self.assertFalse(kwargs["chat_messages"])
                self.assertIsNone(kwargs["on_interaction"])
                self.assertEqual(kwargs["mcps"], [])
                if timed_out:
                    raise EngineError("Execution timed out.")
                return {"code": 0, "output": SUMMARY, "stdout": SUMMARY, "stderr": ""}
            with self.subTest(timed_out=timed_out), patch("sys.stdin", io.StringIO(json.dumps(payload))), \
                    patch("engine.chat.run_llm_cli", side_effect=provider), redirect_stdout(output), \
                    patch.dict(os.environ, {"YAAM_CHAT_MESSAGE_URL": "inherited", "YAAM_CHAT_MESSAGE_TOKEN": "inherited"}):
                self.assertEqual(main(), int(timed_out))
            result = json.loads(output.getvalue().splitlines()[-1])["result"]
            self.assertFalse(result["cancelled"])
            self.assertEqual(result["ok"], not timed_out)
            if timed_out:
                self.assertTrue(result["timedOut"])
                self.assertEqual(result["errorKey"], "Context compaction timed out.")

    def test_config_override_does_not_mutate_original_credentials_or_settings(self):
        original = {"mcp_servers": {"company.files": {"enabled": True, "env": {"TOKEN": "offline-fixture"}, "args": None}},
                    "apps": {"_default": {"enabled": True}}}
        before = json.dumps(original)
        result = codex_compaction_config(original)
        self.assertEqual(json.dumps(original), before)
        self.assertFalse(result["mcp_servers"]["company.files"]["enabled"])
        self.assertEqual(result["mcp_servers"]["company.files"]["env"]["TOKEN"], "offline-fixture")

    def test_native_compaction_cancellation_survives_an_active_engine_runtime(self):
        payload = {"mode": "compact", "provider": "grok", "prompt": "Fixture facts only", "requestId": "native-cancelled"}
        for code in (0, 130):
            output = io.StringIO()
            with self.subTest(code=code), patch("sys.stdin", io.StringIO(json.dumps(payload))), \
                    patch("engine.chat.run_llm_cli", return_value={"code": code, "cancelled": True, "output": "", "stderr": ""}), \
                    patch("engine.chat.runtime.is_halted", return_value=False), redirect_stdout(output):
                self.assertEqual(main(), 1)
            result = json.loads(output.getvalue().splitlines()[-1])["result"]
            self.assertTrue(result["cancelled"])
            self.assertFalse(result["ok"])
            self.assertEqual(result["requestId"], "native-cancelled")


if __name__ == "__main__":
    unittest.main()
