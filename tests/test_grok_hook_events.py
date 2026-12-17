"""Grok hook telemetry must never become a tool result or a child's answer."""
import copy
import json
import tempfile
import unittest
from pathlib import Path

from engine.stream import Transcript, apply_grok_event
from engine.subagents import SubagentHub
from engine.subagent_store import child_id, save_native
from engine.transcript import answer_text, parse_transcript


def hook(kind="hook_run_started", session="child-session"):
    return {"sessionUpdate": kind, "event_name": "pre_tool_use",
            "tool_name": "run_terminal_command", "count": 1,
            "sessionId": session, "type": kind}


def wrapped(event, method):
    if method == "flat":
        return event
    if method == "flat-update":
        return {key: value for key, value in event.items() if key != "type"}
    return {"method": method, "params": {"sessionId": event["sessionId"],
            "update": {key: value for key, value in event.items() if key not in ("sessionId", "type")}}}


def legacy_output(event):
    raw = json.dumps(event, indent=2)
    transcript = Transcript()
    transcript.answer(raw)
    transcript.tool("Result · run_terminal_command", raw)
    transcript.tool("run_terminal_command", "date")
    transcript.tool("Result · run_terminal_command", "dom 4 ott 2026 01:16:34 CEST")
    transcript.answer("Prima lettura: **dom 4 ott 2026 01:16:34 CEST**")
    transcript.close()
    return transcript.text()


class GrokHookEventsTests(unittest.TestCase):
    def test_hook_metadata_is_ignored_before_routing_or_absorbing_results(self):
        for kind in ("hook_run_started", "hook_run_completed", "hook_execution", "hook_run_failed", "hook_future_notice"):
            for method in ("flat", "flat-update", "session/update", "_x.ai/session/update", "_x.ai/session_notification"):
                for session in ("parent-session", "child-session", "unknown-session"):
                    with self.subTest(kind=kind, method=method, session=session):
                        hub = SubagentHub()
                        child = hub.ensure("child-session", title="Verificare la data")
                        state = {"thread_id": "parent-session", "subagents": hub}
                        out = Transcript()
                        before = copy.deepcopy(child.snapshot())
                        apply_grok_event(out, wrapped(hook(kind, session), method), state=state)
                        self.assertEqual(out.text(), "")
                        self.assertEqual(out.answer_text(), "")
                        self.assertEqual(child.snapshot(), before)
                        self.assertEqual(set(hub.sessions), {"child-session"})
                        self.assertNotIn("tool_results", state)
                        self.assertNotIn("tool_calls", state)

    def test_hook_does_not_claim_a_parent_session(self):
        state = {}
        apply_grok_event(Transcript(), hook(session="unknown-session"), state=state)
        self.assertEqual(state, {})

    def test_child_commands_answers_and_saved_results_remain_intact(self):
        hub = SubagentHub()
        out, state = Transcript(), {"thread_id": "parent-session", "subagents": hub}
        child = hub.ensure("child-session", title="Verificare la data")
        apply_grok_event(out, hook(), state=state)
        self.assertEqual(child.status, "running")
        self.assertEqual(child.transcript.answer_text(), "")
        for event in (
            {"type": "tool_call", "toolCallId": "date-call", "toolName": "run_terminal_command", "rawInput": {"command": "date"}},
            {"type": "tool_call_update", "toolCallId": "date-call", "status": "completed", "rawOutput": {"type": "Bash", "output": list(b"date output"), "output_for_prompt": "dom 4 ott 2026 01:16:34 CEST", "exit_code": 0}},
            hook("hook_run_completed"),
            {"type": "Text", "text": "Prima lettura: **dom 4 ott 2026 01:16:34 CEST**"},
        ):
            apply_grok_event(out, {**event, "sessionId": "child-session"}, state=state)
        hub.complete("child-session")
        recorded = child.snapshot()
        self.assertNotIn("hook_", recorded["output"])
        self.assertEqual(recorded["answerText"], "Prima lettura: **dom 4 ott 2026 01:16:34 CEST**")
        self.assertEqual(answer_text(recorded["output"]), recorded["answerText"])
        self.assertEqual([chunk["type"] for chunk in parse_transcript(recorded["output"])], ["tool", "tool", "md"])
        self.assertEqual(out.text(), "")
        with tempfile.TemporaryDirectory(prefix="YAAM-grok-hook-") as folder:
            # macOS temporary paths may have symlinked ancestors (e.g. /var).
            root = Path(folder).resolve()
            scope = {"root": str(root), "chat_id": "parent-session"}
            save_native(scope, recorded, session=child)
            path = root / "YAAM-data" / "chats" / child_id(scope, recorded) / "native.json"
            saved = json.loads(path.read_text())
            self.assertEqual(saved["output"], recorded["output"])
            self.assertEqual(saved["answerText"], recorded["answerText"])

    def test_real_tool_failures_and_literal_hook_json_are_preserved(self):
        out, state = Transcript(), {}
        apply_grok_event(out, hook("hook_run_failed", "parent-session"), state=state)
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "denied-call", "toolName": "run_terminal_command",
                         "status": "failed", "rawOutput": {"type": "Bash", "output": list(b"Operation not permitted"), "output_for_prompt": "Operation not permitted", "exit_code": 1}}, state=state)
        raw = json.dumps(hook())
        apply_grok_event(out, {"type": "Text", "text": "Esempio di evento:\n```json\n" + raw + "\n```"}, state=state)
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "read-call", "toolName": "read_file", "status": "completed",
                         "rawOutput": {"content": [{"type": "text", "text": raw}]}}, state=state)
        self.assertIn("Error · run_terminal_command", out.text())
        self.assertIn("Operation not permitted", out.text())
        self.assertIn("Exit code: 1", out.text())
        self.assertIn(raw, out.answer_text())
        self.assertIn("Result · read_file", out.text())


class LegacyGrokHookTests(unittest.TestCase):
    def test_only_the_proven_duplicate_hook_is_removed_from_saved_output(self):
        source = legacy_output(hook())
        chunks = parse_transcript(source)
        self.assertEqual([chunk["type"] for chunk in chunks], ["tool", "tool", "md"])
        self.assertEqual(answer_text(source), "Prima lettura: **dom 4 ott 2026 01:16:34 CEST**")
        self.assertNotIn("hook_run_started", "".join(chunk["text"] for chunk in chunks))

    def test_unpaired_json_code_and_different_tool_results_remain_literal(self):
        raw = json.dumps(hook(), indent=2)
        for body in (raw, "Esempio:\n" + raw, "```json\n" + raw + "\n```", "> " + raw.replace("\n", "\n> ")):
            with self.subTest(body=body):
                source = body + "\n\n<<<YAAM_TOOL:Result · read_file>>>\n```\n" + raw + "\n```\n<<<END_YAAM_TOOL>>>"
                self.assertEqual(answer_text(source), body)
                self.assertEqual(len(parse_transcript(source)), 2)

    def test_different_sessions_extra_fields_and_incomplete_results_are_preserved(self):
        raw = json.dumps(hook(), indent=2)
        for result in (hook(session="different-session"), {**hook(), "output": "Real tool output"}):
            with self.subTest(result=result):
                source = raw + "\n\n<<<YAAM_TOOL:Result · run_terminal_command>>>\n```\n" + json.dumps(result) + "\n```\n<<<END_YAAM_TOOL>>>"
                self.assertEqual(answer_text(source), raw)
                self.assertEqual(len(parse_transcript(source)), 2)
        source = raw + "\n\n<<<YAAM_TOOL:Result · run_terminal_command>>>\n```\n" + raw + "\n```"
        self.assertEqual(answer_text(source), raw)
        self.assertEqual(len(parse_transcript(source)), 2)
        self.assertFalse(parse_transcript(source)[1]["complete"])


if __name__ == "__main__":
    unittest.main()
