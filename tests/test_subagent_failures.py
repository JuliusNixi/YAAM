"""Subagent failure diagnostics survive the next provider turn without logs."""
import io
import json
import os
import tempfile
import unittest

from tests.mcp_inject_util import declare_no_sources
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from engine.stream import Transcript, apply_claude_event, apply_grok_event
from engine.subagent_memory import MAX_FAILURE, UNKNOWN_FAILURE_REASON, LAST_OUTPUT_PREFIX, diagnostic_tail, failure_reason, history_for_request, subagent_summaries
from engine.subagent_name_mcp import naming_scope, _bridge_request, URL_ENV, TOKEN_ENV
from engine.subagents import MAX_TEXT, SubagentHub
from tests.test_provider_parser import message


class FailureMemoryTests(unittest.TestCase):
    def test_failure_tail_excludes_reasoning_calls_and_successful_results(self):
        transcript = Transcript()
        transcript.thinking("PRIVATE REASONING")
        transcript.tool("Shell", "PRIVATE COMMAND")
        transcript.tool("Result · Shell", "PRIVATE SUCCESSFUL RESULT")
        transcript.tool("Error · Shell", "```text\n" + "setup output\n" * 20 + "PermissionError: /project/output.pdf\n```")
        transcript.close()
        record = {"id": "failed", "status": "failed", "output": transcript.text(),
                  "resultSummary": "Must not report success"}
        summary = subagent_summaries([record])[0]
        self.assertEqual(summary["status"], "failed")
        self.assertNotIn("result", summary)
        self.assertTrue(summary["failureReason"].endswith("PermissionError: /project/output.pdf"))
        self.assertLessEqual(len(summary["failureReason"]), MAX_FAILURE)
        self.assertNotIn("PRIVATE", json.dumps(summary))
        self.assertEqual(subagent_summaries([summary]), [summary])

    def test_unknown_failure_uses_labelled_output_tail_and_keeps_label(self):
        reason = failure_reason({"answerText": "Earlier progress. " * 2000 + "Last visible progress."})
        self.assertTrue(reason.startswith("Last captured output (failure cause not independently confirmed): "))
        self.assertTrue(reason.endswith("Last visible progress."))
        self.assertLessEqual(len(reason), MAX_FAILURE)
        self.assertEqual(failure_reason({}), "[Failure reason not captured by the provider]")

    def test_saved_placeholder_does_not_hide_later_diagnostic(self):
        transcript = Transcript()
        transcript.thinking("PRIVATE REASONING")
        transcript.tool("Error · Shell", "PermissionError: /project/report.pdf")
        transcript.close()
        for earlier in (UNKNOWN_FAILURE_REASON, LAST_OUTPUT_PREFIX + "Preparing report."):
            with self.subTest(earlier=earlier):
                record = {"id": "child", "status": "failed", "failureReason": earlier,
                          "output": transcript.text()}
                summary = subagent_summaries([record])[0]
                self.assertEqual(summary["failureReason"], "PermissionError: /project/report.pdf")
                self.assertEqual(subagent_summaries([summary]), [summary])
                self.assertNotIn("PRIVATE", json.dumps(summary))

    def test_unknown_live_failure_can_recover_late_output(self):
        hub = SubagentHub()
        child = hub.ensure("child", title="Read report")
        hub.complete(child.id, failed=True, error=UNKNOWN_FAILURE_REASON)
        child.transcript.tool("Error · Shell", "Progress\n" * 20000 + "Timeout: /project/report.pdf")
        self.assertNotIn("Timeout: /project/report.pdf", child.snapshot()["output"])
        self.assertTrue(child.snapshot()["failureReason"].endswith("Timeout: /project/report.pdf"))

    def test_explicit_failure_wins_over_unrelated_tool_failure(self):
        transcript = Transcript()
        transcript.tool("Error · Shell", "File missing during a previous attempt")
        self.assertEqual(failure_reason({"failureReason": "Provider rate limit exceeded",
                                         "output": transcript.text()}), "Provider rate limit exceeded")

    def test_short_diagnostic_keeps_literal_backticks_without_outer_formatting(self):
        for reason in ("Unknown `field`", "Unknown ``field``"):
            with self.subTest(reason=reason):
                transcript = Transcript()
                transcript.tool("Error · Tool", reason)
                self.assertEqual(failure_reason({"output": transcript.text()}), reason)

    def test_recovered_tool_error_is_not_reported_as_terminal_failure_cause(self):
        hub = SubagentHub()
        child = hub.ensure("child", title="Check report")
        child.transcript.tool("Error · Shell", "Earlier grep exited 1: no matches")
        child.transcript.answer("Checks complete; report verified.")
        hub.complete(child.id, failed=True)
        expected = LAST_OUTPUT_PREFIX + "Checks complete; report verified."
        self.assertEqual(child.snapshot()["failureReason"], expected)
        # Old records contain no failureReason or answerText, only the transcript.
        self.assertEqual(failure_reason({"output": child.transcript.text()}), expected)
        self.assertEqual(subagent_summaries([child.snapshot()])[0]["failureReason"], expected)

    def test_failure_snapshot_captures_tail_after_ui_transcript_limit(self):
        hub = SubagentHub()
        child = hub.spawn("child", "Agent", {"description": "Read the report"})
        for _ in range(30):
            child.transcript.tool("Shell", "private command\n" * 1000)
        child.transcript.log("FileNotFoundError: /project/report.pdf")
        hub.complete(child.id, failed=True)
        saved = json.loads(json.dumps(child.snapshot()))
        self.assertNotIn("FileNotFoundError", saved["output"])
        self.assertIn("FileNotFoundError", saved["failureReason"])
        self.assertNotIn("private command", saved["failureReason"])
        self.assertIn("/project/report.pdf", subagent_summaries([saved])[0]["failureReason"])

    def test_parent_termination_reason_and_latest_output_remain_visible(self):
        hub = SubagentHub()
        child = hub.spawn("child", "Agent", {"description": "Read the report"})
        child.transcript.answer("Still working. " * 4000 + "Last progress.")
        hub.finish()
        reason = child.snapshot()["failureReason"]
        self.assertTrue(reason.startswith("Parent turn ended before this subagent reported completion."))
        self.assertTrue(reason.endswith("Last progress."))
        self.assertLessEqual(len(reason), MAX_FAILURE)

    def test_resumed_child_clears_old_error_and_transcript_offset(self):
        hub = SubagentHub()
        child = hub.native_activity({"agentThreadId": "child", "kind": "started"})
        hub.complete(child.id, failed=True, error="Old failure")
        hub.native_activity({"agentThreadId": "child", "kind": "interacted"})
        self.assertNotIn("failureReason", child.snapshot())
        child.transcript.thinking("New private reasoning")
        hub.complete(child.id, failed=True)
        self.assertNotIn("Old failure", child.snapshot()["failureReason"])
        self.assertNotIn("New private reasoning", child.snapshot()["failureReason"])

    def test_disk_fallback_and_mcp_include_failed_records(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "YAAM-data/chats/own").mkdir(parents=True)
            record = {"id": "child", "status": "failed", "failureReason": "Quota exceeded: retry later."}
            (root / "YAAM-data/chats/own/own.json").write_text(json.dumps({"id": "own", "messages": [{"subagents": [record]}]}))
            history = history_for_request({}, {"root": str(root.resolve()), "chat_id": "own"})
            with naming_scope(history) as bridge:
                env = bridge.spec()["env"]
                result = _bridge_request(env[URL_ENV], env[TOKEN_ENV], {"offset": 0, "limit": 50}, "/summaries")
            self.assertEqual(result["summaries"][0]["failureReason"], record["failureReason"])

    def test_all_three_providers_retrieve_failure_reason_explicitly(self):
        from engine.chat import main
        from engine import runtime
        from engine.subagent_name_mcp import _current
        for provider in ("claude", "grok", "openai"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as folder:
                payload = {"provider": provider, "conversationId": "current", "cwd": folder, "prompt": "Continue",
                           "subagentSummaries": [{"id": "child", "status": "failed", "task": "Read report",
                                                  "failureReason": "FileNotFoundError: /project/report.pdf"}]}
                def invoke(*args, **kwargs):
                    declare_no_sources()
                    self.assertIn('"status": "failed"', args[3])
                    self.assertNotIn("FileNotFoundError: /project/report.pdf", args[3])
                    self.assertIn("read_subagent", args[3])
                    self.assertEqual(_current.get().summaries()["summaries"][0]["failureReason"],
                                     payload["subagentSummaries"][0]["failureReason"])
                    return {"code": 0, "stdout": "", "output": "", "stderr": ""}
                runtime.reset()
                with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(io.StringIO()), \
                     patch.dict(os.environ, {"YAAM_CHAT_MESSAGE_URL": "", "YAAM_CHAT_MESSAGE_TOKEN": ""}), \
                     patch("engine.chat.run_llm_cli", side_effect=invoke):
                    self.assertEqual(main(), 0)


class ProviderFailureTests(unittest.TestCase):
    def test_claude_spawn_error_is_a_failure_not_an_assistant_answer(self):
        root, state = Transcript(), {"subagents": SubagentHub()}
        apply_claude_event(root, message("root", {"type": "tool_use", "id": "child", "name": "Task",
            "input": {"description": "Read report"}}), state)
        apply_claude_event(root, {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "child",
            "content": "Connection reset while loading report", "is_error": True}]}}, state)
        record = state["subagents"].sessions["child"].snapshot()
        self.assertEqual(record["status"], "failed")
        self.assertEqual(record["failureReason"], "Connection reset while loading report")
        self.assertEqual(record["answerText"], "")

    def test_claude_child_result_error_and_grok_child_error_are_captured(self):
        for provider in ("claude", "grok"):
            with self.subTest(provider=provider):
                root, state = Transcript(), {"thread_id": "parent", "subagents": SubagentHub()}
                state["subagents"].ensure("child", title="Read report")
                if provider == "claude":
                    apply_claude_event(root, {"type": "result", "parent_tool_use_id": "child", "is_error": True,
                                             "errors": ["Transport disconnected"]}, state)
                else:
                    apply_grok_event(root, {"type": "error", "sessionId": "child", "error": {"message": "Transport disconnected"}}, state=state)
                record = state["subagents"].sessions["child"].snapshot()
                self.assertEqual(record["status"], "failed")
                self.assertEqual(record["failureReason"], "Transport disconnected")
                self.assertEqual(root.text(), "")

    def test_grok_failed_spawn_update_retains_final_diagnostic(self):
        root, state = Transcript(), {"thread_id": "parent", "subagents": SubagentHub()}
        apply_grok_event(root, {"type": "tool_call", "toolCallId": "spawn", "toolName": "spawn_subagent",
                               "rawInput": {"description": "Read report"}}, state=state)
        apply_grok_event(root, {"type": "tool_call_update", "toolCallId": "spawn", "toolName": "spawn_subagent",
                               "status": "failed", "rawOutput": {"text": "Timeout: report unavailable"}}, state=state)
        self.assertIn("Timeout: report unavailable", state["subagents"].sessions["spawn"].snapshot()["failureReason"])

    def test_codex_error_notification_and_terminal_error_preserve_reason(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker
        protocol = CodexProtocol(Transcript(), ContextTracker("openai", "test"), ".")
        hub = protocol.state["subagents"] = SubagentHub()
        protocol.thread_id = "parent"
        protocol.notification("error", {"threadId": "child", "error": {"message": "Temporary disconnect"}, "willRetry": True})
        self.assertEqual(hub.sessions["child"].status, "running")
        protocol.notification("error", {"threadId": "child", "error": {"message": "Rate limit exceeded"}, "willRetry": False})
        self.assertEqual(hub.sessions["child"].snapshot()["failureReason"], "Rate limit exceeded")
        protocol.notification("turn/completed", {"threadId": "child", "turn": {"status": "failed", "error": {"message": "Provider exhausted retries"}}})
        self.assertEqual(hub.sessions["child"].snapshot()["failureReason"], "Provider exhausted retries")
        hub.native_activity({"agentThreadId": "child", "kind": "completed"})
        self.assertEqual(hub.sessions["child"].status, "failed")
        self.assertFalse(protocol.completed)
        self.assertEqual(protocol.transcript.text(), "")

    def test_provider_error_retains_additional_diagnostic_details(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker
        error = {"message": "Execution failed", "additionalDetails": "HTTP 429: account quota exhausted"}
        for provider in ("claude", "grok", "openai"):
            with self.subTest(provider=provider):
                root, hub = Transcript(), SubagentHub()
                state = {"thread_id": "parent", "subagents": hub}
                hub.ensure("child", title="Read report")
                if provider == "claude":
                    apply_claude_event(root, {"type": "error", "parent_tool_use_id": "child", "error": error}, state)
                elif provider == "grok":
                    apply_grok_event(root, {"type": "error", "sessionId": "child", "error": error}, state=state)
                else:
                    protocol = CodexProtocol(root, ContextTracker("openai", "test"), ".")
                    protocol.thread_id = "parent"
                    protocol.state["subagents"] = hub
                    protocol.notification("turn/completed", {"threadId": "child", "turn": {"status": "failed", "error": error}})
                record = hub.sessions["child"].snapshot()
                self.assertEqual(record["failureReason"], "Execution failed HTTP 429: account quota exhausted")
                self.assertEqual(subagent_summaries([record])[0]["failureReason"], record["failureReason"])
                self.assertEqual(root.text(), "")

    def test_codex_wait_reply_failure_without_child_stream_is_captured(self):
        hub = SubagentHub()
        hub.ensure("child", title="Read report")
        hub.absorb_result({"agentsStates": {"child": {"status": "errored", "message": "Child connection closed"}}})
        record = hub.sessions["child"].snapshot()
        self.assertEqual(record["status"], "failed")
        self.assertEqual(record["failureReason"], "Child connection closed")

    def test_explicit_child_error_wins_over_successful_spawn_tool(self):
        hub = SubagentHub()
        child = hub.spawn("spawn", "Agent", {"description": "Read report"})
        hub.complete(child.id, payload={"receiverThreadIds": ["child-id"], "agentsStates": {
            "child-id": {"status": "errored", "error": "Child connection closed"}}})
        self.assertEqual(child.status, "failed")
        self.assertEqual(child.snapshot()["failureReason"], "Child connection closed")

    def test_tool_error_tail_is_captured_before_log_truncation(self):
        hub = SubagentHub()
        child = hub.spawn("child", "Agent", {"description": "Read report"})
        child.transcript.tool("Error · Shell", "Progress\n" * 20000 + "PermissionError: report unavailable")
        hub.complete(child.id, failed=True)
        self.assertNotIn("PermissionError", child.snapshot()["output"])
        self.assertTrue(child.snapshot()["failureReason"].endswith("PermissionError: report unavailable"))


if __name__ == "__main__":
    unittest.main()
