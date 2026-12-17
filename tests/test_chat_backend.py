import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from engine import runtime
from engine.chat import main, prompt_with_kb
from engine.conversation_language import RESPONSE_LANGUAGE_HINT
from engine.providers import CHAT_PREVIEW_HINT, SUBAGENT_NAME_HINT, _mcp_hints, _with_ask_hint, run_llm_cli
from engine.stream import run_streaming_process

ROOT = Path(__file__).resolve().parents[1]
FAKE = ROOT / "tests" / "fixtures" / "fake_llm.py"


class ChatBackendTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()

    def test_large_prompts_reach_every_provider_without_argv_limits(self):
        prompt = "Cronologia precedente: caffè ☕\n" * 18000 + "ULTIMO MESSAGGIO"
        for provider in ("openai", "claude", "grok"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as directory:
                capture = Path(directory) / "capture.json"
                streamed = io.StringIO()
                with patch("engine.providers.resolve_binary", return_value=str(FAKE)), patch.dict(os.environ, {"YAAM_TEST_CAPTURE": str(capture)}), redirect_stdout(streamed):
                    result = run_llm_cli(provider, "fake-model", "high", prompt, directory, mcps=[{"kind": "mcp", "server": "YAAM", "name": "YAAM_to_pdf"}])
                recorded = json.loads(capture.read_text())
                self.assertEqual(result["code"], 0)
                self.assertTrue(recorded["prompt"].endswith(prompt))
                self.assertLess(sum(map(len, recorded["args"])), 20000)
                self.assertEqual(Path(recorded["cwd"]).resolve(), Path(directory).resolve())
                self.assertEqual(streamed.getvalue(), result["stdout"])
                self.assertIn("caffè ☕", result["output"])
                self.assertIn("```python", result["output"])
                if provider == "claude":
                    self.assertIn("YAAM", recorded["mcp_config"]["mcpServers"])
                    config = recorded["args"][recorded["args"].index("--mcp-config") + 1]
                    self.assertFalse(Path(config).exists())
                if provider == "grok":
                    self.assertIn("stdio", recorded["args"])
                    call = next(event for event in recorded["protocol"] if event.get("method") == "session/prompt")
                    self.assertTrue(call["params"]["prompt"][0]["text"].endswith(prompt))

    def test_chat_uses_shared_provider_and_preserves_transcript(self):
        payload = {"requestId": "abc", "provider": "claude", "model": "fixture-model", "effort": "high", "prompt": "USER prima\nASSISTANT dopo\nUSER ancora", "cwd": str(ROOT), "kb": [{"kind": "folder", "name": "MCP"}]}
        output = io.StringIO()
        with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), patch("engine.providers.resolve_binary", return_value=str(FAKE)):
            self.assertEqual(main(), 0)
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        result = events[-1]["result"]
        self.assertEqual(result["requestId"], "abc")
        self.assertEqual(result["generation"], {"provider": "claude", "model": "fixture-model", "effort": "high"})
        self.assertTrue(result["completedAt"])
        self.assertTrue(result["ok"])
        self.assertEqual("".join(event["text"] for event in events if event["type"] == "chunk"), result["stdout"])
        self.assertFalse(result["context"]["usedKnown"])
        self.assertTrue(result["context"]["totalEstimated"])

    def test_chat_emits_provider_context_separately_from_text(self):
        payload = {"requestId": "context-abc", "provider": "claude", "prompt": "hello", "cwd": str(ROOT)}
        output = io.StringIO()

        def provider(*args, on_context_snapshot=None, **kwargs):
            on_context_snapshot({"used": 0, "total": 500000, "usedKnown": False, "totalEstimated": False})
            print("caffè ☕", end="")
            context = {"used": 1350, "total": 500000, "usedKnown": True, "totalEstimated": False}
            on_context_snapshot(context)
            return {"code": 0, "stdout": "caffè ☕", "output": "caffè ☕", "stderr": "", "context": context}

        with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), patch("engine.chat.run_llm_cli", side_effect=provider):
            self.assertEqual(main(), 0)
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([event for event in events if event["type"] == "context"], [
            {"type": "context", "context": {"used": 0, "total": 500000, "usedKnown": False, "totalEstimated": False}},
            {"type": "context", "context": {"used": 1350, "total": 500000, "usedKnown": True, "totalEstimated": False}},
        ])
        result = events[-1]["result"]
        self.assertEqual(result["requestId"], "context-abc")
        self.assertEqual(result["context"], {"used": 1350, "total": 500000, "usedKnown": True, "totalEstimated": False})
        self.assertEqual("".join(event["text"] for event in events if event["type"] == "chunk"), "caffè ☕")

    def test_live_context_survives_a_provider_exception(self):
        payload = {"requestId": "context-error", "provider": "claude", "prompt": "hello", "cwd": str(ROOT)}
        output = io.StringIO()

        def provider(*args, on_context_snapshot=None, **kwargs):
            on_context_snapshot({"used": 1200, "total": 500000, "usedKnown": True, "totalEstimated": False})
            raise OSError("Provider stopped unexpectedly")

        with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), patch("engine.chat.run_llm_cli", side_effect=provider):
            self.assertEqual(main(), 1)
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(events[0], {"type": "context", "context": {"used": 1200, "total": 500000, "usedKnown": True, "totalEstimated": False}})
        self.assertFalse(events[-1]["result"]["ok"])
        self.assertEqual(events[-1]["result"]["requestId"], "context-error")

    def test_actual_provider_streams_preserve_context_provenance_through_chat_transport(self):
        for provider in ("openai", "claude", "grok"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as directory:
                payload = {"requestId": "context-" + provider, "provider": provider,
                           "model": "fixture-" + provider, "prompt": "context-provenance", "cwd": directory}
                output = io.StringIO()
                with patch.dict(os.environ, {"YAAM_CHAT_MESSAGE_URL": "", "YAAM_CHAT_MESSAGE_TOKEN": ""}), patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), patch("engine.providers.resolve_binary", return_value=str(FAKE)):
                    self.assertEqual(main(), 0)
                events = [json.loads(line) for line in output.getvalue().splitlines()]
                final = events[-1]["result"]["context"]
                live = [event["context"] for event in events if event["type"] == "context"]
                if provider == "openai":
                    self.assertEqual(final, {"used": 1050, "total": 500000,
                                             "usedKnown": True, "totalEstimated": False})
                    self.assertEqual(live[-1], final)
                else:
                    self.assertEqual(final, {"used": 1000 if provider == "claude" else 1050, "total": 500000,
                                             "usedKnown": True, "totalEstimated": False})
                    self.assertEqual(live[-1], final)
                    self.assertTrue(all(event["usedKnown"] for event in live))
                    self.assertTrue(live[0]["totalEstimated"])
                self.assertEqual("".join(event["text"] for event in events if event["type"] == "chunk"), events[-1]["result"]["stdout"])

    def test_legacy_workflow_context_callback_remains_available(self):
        calls = []
        with tempfile.TemporaryDirectory() as directory, patch("engine.providers.resolve_binary", return_value=str(FAKE)), redirect_stdout(io.StringIO()):
            result = run_llm_cli("grok", "fixture-grok", "", "context-provenance", directory,
                                 on_context=lambda used, total: calls.append((used, total)))
        self.assertEqual(calls[-1], (1050, 500000))
        self.assertEqual(result["context"]["usedKnown"], True)

    def test_kb_paths_support_absolute_attachments(self):
        text = prompt_with_kb("Prompt", [{"kind": "file", "path": "/tmp/document.pdf"}, {"kind": "file", "path": "note.md"}])
        self.assertIn("- file /tmp/document.pdf", text)
        self.assertIn("- file kb/note.md", text)
        self.assertNotIn("kb//tmp", text)

    def test_hints_include_mandatory_naming_and_only_selected_optional_tools(self):
        from engine.references_mcp import HINT as references_hint
        required = "\n\n".join((references_hint, SUBAGENT_NAME_HINT, RESPONSE_LANGUAGE_HINT))
        self.assertEqual(_mcp_hints(None), required)
        self.assertEqual(_mcp_hints([]), required)
        self.assertEqual(_mcp_hints([{"server": "external", "name": "YAAM_ask_user"}]), required)
        selected = _mcp_hints([{"server": "YAAM", "name": "YAAM_screenshot"}])
        self.assertIn("YAAM_screenshot", selected)
        self.assertNotIn("YAAM_ask_user", selected)
        self.assertNotIn("YAAM_whiteboard", selected)
        self.assertIn("YAAM_whiteboard", _mcp_hints([{"server": "YAAM_whiteboard", "name": "YAAM_whiteboard"}]))
        self.assertIn("YAAM_ask_user", _mcp_hints([{"server": "YAAM", "name": "ask_user"}]))
        self.assertIn("show_html", _mcp_hints([], preview=True))
        self.assertEqual(_mcp_hints([], preview=True), CHAT_PREVIEW_HINT + "\n\n" + required)

    def test_prompt_states_the_configured_model_and_reasoning_effort(self):
        from engine.providers import session_identity
        asked = _with_ask_hint("Quale modello?", [], model="glm-5.2", effort="default")
        self.assertIn(session_identity("glm-5.2", "default"), asked)
        self.assertIn("model glm-5.2", asked)
        self.assertIn("reasoning effort default", asked)
        self.assertLess(asked.index("reasoning effort default"), asked.index("Quale modello?"))
        self.assertNotIn("[YAAM session]", _with_ask_hint("Hello", []))
        self.assertNotIn("[YAAM session]", _with_ask_hint("Hello", [], system=False, model="gpt-6-astra", effort="ultra"))
        hidden = _with_ask_hint("Domanda", [], model="bad\nmodel", effort="xhigh")
        self.assertNotIn("bad", hidden)
        self.assertIn("reasoning effort xhigh", hidden)

    def test_empty_knowledge_base_injects_preview_mcp_not_whiteboard(self):
        for provider in ("openai", "claude", "grok"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as directory:
                capture = Path(directory) / "capture.json"
                with patch("engine.providers.resolve_binary", return_value=str(FAKE)), patch.dict(os.environ, {"YAAM_TEST_CAPTURE": str(capture)}), redirect_stdout(io.StringIO()):
                    run_llm_cli(provider, "", "", "Original prompt", directory, mcps=[])
                recorded = json.loads(capture.read_text())
                self.assertTrue(recorded["prompt"].endswith("Original prompt"))
                # Claude and Grok get the rules once, as system prompt or session rules.
                if provider == "openai":
                    self.assertIn("show_html", recorded["prompt"])
                else:
                    self.assertNotIn("show_html", recorded["prompt"])
                    if provider == "claude":
                        self.assertIn("show_html", recorded["args"][recorded["args"].index("--append-system-prompt") + 1])
                    else:
                        creation = next(event for event in recorded["protocol"] if event.get("method") == "session/new")
                        self.assertIn("show_html", json.dumps(creation["params"]))
                self.assertNotIn("YAAM_whiteboard", recorded["prompt"])
                self.assertNotIn("YAAM_ask_user", recorded["prompt"])
                if provider == "claude":
                    self.assertIn("--append-system-prompt", recorded["args"])
                    self.assertIn("YAAM_file_preview_chat_sys", recorded["mcp_config"]["mcpServers"])
                    self.assertIn("YAAM_html_chat_render_sys", recorded["mcp_config"]["mcpServers"])
                    self.assertNotIn("YAAM_whiteboard", recorded["mcp_config"]["mcpServers"])
                    self.assertNotIn("YAAM", recorded["mcp_config"]["mcpServers"])
                elif provider == "grok":
                    self.assertIn("stdio", recorded["args"])
                    creation = next(event for event in recorded["protocol"] if event.get("method") == "session/new")
                    for required in (CHAT_PREVIEW_HINT, SUBAGENT_NAME_HINT, RESPONSE_LANGUAGE_HINT):
                        self.assertIn(required, creation["params"]["_meta"]["rules"])
                else:
                    self.assertTrue(any("mcp_servers.YAAM_file_preview_chat_sys" in item for item in recorded["args"]))
                    self.assertFalse(any("mcp_servers.YAAM_whiteboard" in item for item in recorded["args"]))

    def test_full_duplex_large_input_does_not_deadlock_output(self):
        # The child fills stdout before reading stdin. A synchronous prompt write
        # would deadlock once both OS pipes fill.
        script = "import sys; sys.stdout.write('x'*300000+'\\n'); sys.stdout.flush(); data=sys.stdin.read(); print(len(data))"
        result = run_streaming_process([sys.executable, "-c", script], ROOT, 5000, stdin_text="y" * 800000)
        self.assertEqual(result["code"], 0)
        self.assertTrue(result["stdout"].endswith("800000\n"))


if __name__ == "__main__":
    unittest.main()
