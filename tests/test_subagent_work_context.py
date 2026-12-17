"""Tool-only child work survives snapshots, MCP history and new provider turns."""
import io
import json
import os
import tempfile
import unittest

from tests.mcp_inject_util import declare_no_sources
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from engine import runtime
from engine.rendering import render_content, MAX_SOURCE
from engine.stream import Transcript, apply_claude_event, apply_grok_event
from engine.subagent_memory import history_for_request, subagent_summaries
from engine.subagent_name_mcp import naming_scope, _current
from engine.subagents import SubagentHub, MAX_TEXT
from tests.test_provider_parser import message


class SubagentWorkContextTests(unittest.TestCase):
    def tool_only_child(self, hub, ident="child"):
        child = hub.spawn(ident, "Agent", {"description": "Inspect parser", "prompt": "Review the parser file"})
        child.transcript.thinking("PRIVATE_REASONING")
        child.transcript.tool("Read", json.dumps({"file_path": "/project/parser.py"}))
        child.transcript.tool("Result · Read", "PRIVATE_FILE_CONTENTS")
        hub.complete(child.id)
        return child

    def test_tools_only_snapshot_and_saved_history_keep_activity_not_raw_logs(self):
        with naming_scope() as bridge, tempfile.TemporaryDirectory() as folder:
            child = self.tool_only_child(SubagentHub())
            bridge.report(child.id, "Inspect parser", "Review the parser file")
            record = child.snapshot()
            self.assertEqual(record["answerText"], "")
            self.assertIn("/project/parser.py", record["activitySummary"])
            for hidden in ("PRIVATE_REASONING", "PRIVATE_FILE_CONTENTS"):
                self.assertNotIn(hidden, record["activitySummary"])
            (Path(folder) / "YAAM-data/chats/own").mkdir(parents=True)
            (Path(folder) / "YAAM-data/chats/own/own.json").write_text(json.dumps({"id": "own", "messages": [
                {"role": "assistant", "content": "", "subagents": [record]}]}))
            memory = history_for_request({}, {"root": str(Path(folder).resolve()), "chat_id": "own"})
            self.assertEqual(memory[0]["activity"], record["activitySummary"])
            self.assertEqual(memory[0]["task"], "Review the parser file")
            self.assertEqual(memory[0]["result"], "[No final result captured]")
            self.assertEqual(subagent_summaries(memory), memory)
            self.assertEqual(bridge.summaries()["summaries"], memory)

    def test_reported_result_survives_without_visible_answer(self):
        with naming_scope() as bridge:
            child = self.tool_only_child(SubagentHub())
            bridge.report(child.id, "Inspect parser", "Review parser", "Checked /project/parser.py; no changes required.")
            record = bridge.summaries()["summaries"][0]
            self.assertIn("no changes required", record["result"])
            self.assertIn("/project/parser.py", record["activity"])
            self.assertEqual(child.snapshot()["answerText"], "")

    def test_snapshot_uses_full_transcript_before_display_cap_and_caches_terminal_work(self):
        from engine.subagent_activity import activity_summary
        hub = SubagentHub()
        child = hub.spawn("child", "Agent", {"prompt": "Inspect file"})
        child.transcript.thinking("x" * (MAX_TEXT + 20))
        child.transcript.tool("Read", '{"file_path":"/project/tail.py"}')
        with patch("engine.subagent_activity.activity_summary", wraps=activity_summary) as summarize:
            self.assertEqual(child.snapshot()["activitySummary"], "")
            summarize.assert_not_called()
            hub.complete(child.id)
            first = child.snapshot()
            self.assertNotIn("tail.py", first["output"])
            self.assertIn("/project/tail.py", first["activitySummary"])
            child.snapshot()
            self.assertEqual(summarize.call_count, 1)

    def test_resumed_reasoning_only_child_cannot_recover_previous_activity(self):
        hub = SubagentHub()
        child = self.tool_only_child(hub)
        child.transcript.answer("OLD_FINAL_RESULT")
        self.assertTrue(child.snapshot()["activitySummary"])
        hub.native_activity({"agentThreadId": child.id, "agentPath": "/root/review", "kind": "interacted"})
        child.transcript.thinking("NEW_PRIVATE_REASONING")
        hub.complete(child.id)
        raw = child.snapshot()
        self.assertEqual(raw["activitySummary"], "")
        self.assertIn("/project/parser.py", raw["output"])
        memory = subagent_summaries([raw])[0]
        self.assertNotIn("activity", memory)
        self.assertEqual(memory["result"], "[No final result captured]")
        # The renderer drops empty answerText when saving a completed child.
        # A later read from disk must not recover its previous answer either.
        raw.pop("answerText")
        restored = subagent_summaries([json.loads(json.dumps(raw))])[0]
        self.assertEqual(restored["result"], "[No final result captured]")
        self.assertNotIn("OLD_FINAL_RESULT", json.dumps(restored))

    def test_legacy_endpoint_only_returns_metadata_and_rejects_invalid_input(self):
        child = self.tool_only_child(SubagentHub())
        response = render_content({"op": "subagent_activity", "source": child.snapshot()["output"]})
        self.assertTrue(response["ok"])
        self.assertIn("/project/parser.py", response["value"])
        self.assertNotIn("PRIVATE", response["value"])
        for invalid in ({}, None, "x" * (MAX_SOURCE + 1)):
            with self.assertRaises(ValueError):
                render_content({"op": "subagent_activity", "source": invalid})

    def test_all_providers_keep_activity_available_only_through_explicit_reads(self):
        from engine.chat import main
        legacy = self.tool_only_child(SubagentHub()).snapshot()
        legacy.pop("activitySummary")
        history = subagent_summaries([legacy])
        for provider in ("claude", "grok", "openai"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as folder:
                payload = {"provider": provider, "conversationId": "own", "cwd": folder,
                           "prompt": "Continue", "subagentSummaries": history}
                def invoke(*args, **kwargs):
                    declare_no_sources()
                    self.assertNotIn("/project/parser.py", args[3])
                    self.assertIn(history[0]["title"], args[3])
                    self.assertNotIn("No final result captured", args[3])
                    self.assertNotIn("PRIVATE", args[3])
                    self.assertEqual(_current.get().summaries()["summaries"], history)
                    return {"code": 0, "stdout": "", "output": "", "stderr": ""}
                runtime.reset()
                with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(io.StringIO()), \
                     patch.dict(os.environ, {"YAAM_CHAT_MESSAGE_URL": "", "YAAM_CHAT_MESSAGE_TOKEN": ""}), \
                     patch("engine.chat.run_llm_cli", side_effect=invoke):
                    self.assertEqual(main(), 0)

    def test_all_providers_receive_unfinished_and_resolved_historical_tasks(self):
        from engine.chat import main
        pending = {"id": "stuck-native-id", "aliases": ["/root/parser"], "title": "Fix parser", "status": "running",
                   "taskSummary": "Fix /project/parser.py", "activitySummary": "Read /project/parser.py"}
        resolved = {"id": "failed-native-id", "status": "completed", "failureReason": "Worker process exited",
                    "resolution": {"source": "llm", "previousStatus": "failed", "resolvedAt": "2026-09-20T19:00:00Z",
                                   "summary": "Parent fixed /project/parser.py and verified regression."}}
        for provider in ("claude", "grok", "openai"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                (root / "YAAM-data/chats/own").mkdir(parents=True)
                (root / "YAAM-data/chats/own/own.json").write_text(json.dumps({"id": "own", "messages": [
                    {"role": "assistant", "content": "Previous turn", "subagents": [pending, resolved]}]}))
                payload = {"provider": provider, "conversationId": "own", "cwd": folder, "prompt": "Continue"}

                def invoke(*args, **kwargs):
                    declare_no_sources()
                    text = args[3]
                    self.assertIn("stuck-native-id", text)
                    self.assertIn("/root/parser", text)
                    self.assertIn('"needsReview": true', text)
                    self.assertNotIn("Parent fixed /project/parser.py", text)
                    self.assertNotIn("Worker process exited", text)
                    self.assertIn("not proof that an agent is still alive", text)
                    memory = _current.get().summaries()["summaries"]
                    # A fresh CLI cannot inherit a running process from a prior
                    # invocation. Preserve the unresolved assignment for review.
                    self.assertEqual(memory[0]["status"], "failed")
                    self.assertTrue(memory[0]["needsReview"])
                    self.assertNotIn("result", memory[0])
                    self.assertEqual(memory[1]["resolution"]["previousStatus"], "failed")
                    self.assertEqual(memory[1]["failureReason"], "Worker process exited")
                    return {"code": 0, "stdout": "", "output": "", "stderr": ""}

                runtime.reset()
                with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(io.StringIO()), \
                     patch.dict(os.environ, {"YAAM_CHAT_MESSAGE_URL": "", "YAAM_CHAT_MESSAGE_TOKEN": ""}), \
                     patch("engine.chat.run_llm_cli", side_effect=invoke):
                    self.assertEqual(main(), 0)

    def test_native_provider_child_tool_events_reach_activity_memory(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker
        for provider in ("claude", "grok", "openai"):
            with self.subTest(provider=provider):
                hub = SubagentHub()
                child = hub.spawn("child", "Agent", {"prompt": "Review the parser file"})
                out, state = Transcript(), {"subagents": hub, "thread_id": "parent"}
                if provider == "claude":
                    event = message("m1", {"type": "tool_use", "id": "read1", "name": "Read",
                                           "input": {"file_path": "/project/parser.py"}})
                    apply_claude_event(out, {**event, "parent_tool_use_id": "child"}, state)
                elif provider == "grok":
                    apply_grok_event(out, {"type": "tool_call", "sessionId": "child", "toolCallId": "read1",
                        "toolName": "read_file", "rawInput": {"path": "/project/parser.py"}}, state=state)
                else:
                    protocol = CodexProtocol(out, ContextTracker("openai", "test"), ".")
                    protocol.state["subagents"] = hub
                    protocol.thread_id = "parent"
                    protocol.notification("item/completed", {"threadId": "child", "item": {
                        "id": "read1", "type": "mcp_tool_call", "tool": "read_file",
                        "arguments": {"path": "/project/parser.py"}, "result": {"text": "PRIVATE_FILE_CONTENTS"}}})
                hub.complete(child.id)
                memory = subagent_summaries(hub.snapshots())
                self.assertEqual(len(memory), 1)
                self.assertIn("/project/parser.py", memory[0]["activity"])
                self.assertEqual(out.answer_text(), "")


if __name__ == "__main__":
    unittest.main()
