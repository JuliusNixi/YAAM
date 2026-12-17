"""Background child results must survive progress and YAAM metadata replies."""
import json
import unittest

from engine.qwen import apply_qwen_event
from engine.stream import Transcript, _tool_result, apply_claude_event, apply_grok_event
from engine.subagents import SubagentHub, normalize_subagents


class BackgroundDeliveryTests(unittest.TestCase):
    def grok_spawn(self):
        out, state = Transcript(), {"thread_id": "parent-session", "subagents": SubagentHub()}
        apply_grok_event(out, {"type": "tool_call", "toolCallId": "spawn-call", "toolName": "spawn_subagent",
                              "rawInput": {"description": "Attendere e salutare", "prompt": "Attend then respond", "background": True}}, state=state)
        return out, state

    def test_grok_progress_does_not_complete_child_before_background_receipt(self):
        out, state = self.grok_spawn()
        for status in ("pending", "in_progress"):
            apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "spawn-call", "status": status}, state=state)
            self.assertEqual(state["subagents"].snapshots()[0]["status"], "running")
        receipt = "Subagent started in background.\nsubagent_id: child-session"
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "spawn-call", "status": "completed",
                              "rawOutput": {"type": "Text", "text": receipt}}, state=state)
        self.assertEqual(state["subagents"].snapshots()[0]["status"], "running")
        # ACP can announce the finished spawn call separately from its result.
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "spawn-call", "status": "completed"}, state=state)
        self.assertEqual(state["subagents"].snapshots()[0]["status"], "running")

    def test_grok_foreground_terminal_spawn_completes_with_its_result(self):
        out, state = self.grok_spawn()
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "spawn-call", "status": "completed",
                              "rawOutput": {"session_id": "child-session", "text": "Ciao dopo l'attesa."}}, state=state)
        record = state["subagents"].snapshots()[0]
        self.assertEqual(record["status"], "waiting")
        self.assertEqual(record["answerText"], "Ciao dopo l'attesa.")

    def test_grok_auto_background_receipt_and_legacy_agent_id_keep_child_running(self):
        receipts = ("Subagent took longer than the foreground budget and was moved to the background "
                    "to keep the conversation responsive. It is still running.\nsubagent_id: child-session",
                    "Subagent started in background.\nAgent ID: child-session")
        for receipt in receipts:
            with self.subTest(receipt=receipt):
                out, state = self.grok_spawn()
                apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "spawn-call", "status": "completed",
                    "rawOutput": {"type": "Text", "text": receipt}}, state=state)
                record = state["subagents"].snapshots()[0]
                self.assertEqual(record["status"], "running")
                self.assertEqual(record["answerText"], "")
                self.assertIn("child-session", record["aliases"])

    def test_grok_native_lifecycle_finishes_only_the_known_child(self):
        out, state = self.grok_spawn()
        def native(kind, **kwargs):
            apply_grok_event(out, {"method": "_x.ai/session/update", "params": {
                "sessionId": "parent-session", "update": {"sessionUpdate": kind,
                    "subagent_id": "child-session", "parent_session_id": "parent-session", **kwargs}}}, state=state)
        native("subagent_spawned", child_session_id="native-child", subagent_type="general-purpose")
        apply_grok_event(out, {"type": "Text", "sessionId": "native-child", "text": "Ciao dopo l'attesa."}, state=state)
        native("subagent_progress", status="running")
        self.assertEqual(state["subagents"].snapshots()[0]["status"], "running")
        native("subagent_finished", status="completed")
        record = state["subagents"].snapshots()[0]
        self.assertEqual(record["status"], "waiting")
        self.assertEqual(record["answerText"], "Ciao dopo l'attesa.")
        self.assertEqual(out.answer_text(), "")
        native("subagent_finished", subagent_id="unrelated-child", status="completed")
        self.assertEqual(len(state["subagents"].snapshots()), 1)

    def test_grok_native_child_failure_preserves_its_diagnostic(self):
        out, state = self.grok_spawn()
        state["subagents"].alias("spawn-call", "child-session")
        apply_grok_event(out, {"method": "_x.ai/session/update", "params": {
            "sessionId": "parent-session", "update": {"sessionUpdate": "subagent_finished",
                "subagent_id": "child-session", "status": "failed", "error": "Provider cancelled the child."}}}, state=state)
        record = state["subagents"].snapshots()[0]
        self.assertEqual(record["status"], "failed")
        self.assertIn("Provider cancelled the child.", record["failureReason"])

    def test_YAAM_metadata_ack_is_never_a_child_answer(self):
        for name in ("mcp__YAAM_subagent_name_sys__report_subagent_name",
                     "YAAM_subagent_name_sys__report_subagent_name",
                     "YAAM_subagent_name_sys · report_subagent_name",
                     "YAAM_subagent_name_sys__resolve_subagent"):
            with self.subTest(name=name):
                out, state = self.grok_spawn()
                hub = state["subagents"]
                hub.alias("spawn-call", "child-session")
                payload = {"accepted": True, "matched": True, "agentId": "child-session", "title": "Attendere e salutare"}
                _tool_result(out, state, "report-call", name, payload, {})
                self.assertEqual(hub.snapshots()[0]["answerText"], "")
                self.assertIn("accepted", out.text())
                hub.complete("child-session", output="Ciao dopo l'attesa.")
                self.assertEqual(hub.snapshots()[0]["answerText"], "Ciao dopo l'attesa.")

    def test_qwen_completion_keeps_real_result_after_naming_ack(self):
        out, state = Transcript(), {"subagents": SubagentHub()}
        hub = state["subagents"]
        hub.spawn("spawn-call", "agent", {"description": "Attendere e salutare", "prompt": "Attend then respond"})
        hub.alias("spawn-call", "child-session")
        apply_qwen_event(out, {"type": "assistant", "message": {"id": "report", "content": [{
            "type": "tool_use", "id": "report-call", "name": "mcp__YAAM_subagent_name_sys__report_subagent_name",
            "input": {"agent_id": "child-session", "title": "Attendere e salutare"}}]}}, state)
        ack = json.dumps({"accepted": True, "agentId": "child-session", "title": "Attendere e salutare"})
        apply_qwen_event(out, {"type": "user", "message": {"content": [{"type": "tool_result",
            "tool_use_id": "report-call", "content": [{"type": "text", "text": ack}]}]}}, state)
        apply_qwen_event(out, {"type": "system", "subtype": "task_notification", "data": {
            "task_id": "child-session", "tool_use_id": "spawn-call", "status": "completed", "summary": "Ciao dopo l'attesa."}}, state)
        record = hub.snapshots()[0]
        self.assertEqual(record["status"], "waiting")
        self.assertEqual(record["answerText"], "Ciao dopo l'attesa.")

    def test_authoritative_final_answer_follows_a_distinct_progress_message(self):
        hub = SubagentHub()
        child = hub.spawn("child-session", "agent", {"description": "Attendere e salutare", "prompt": "Attend then respond"})
        child.transcript.answer("Attendo il risultato.")
        hub.complete(child.id, output="Ciao dopo l'attesa.")
        hub.complete(child.id, output="Ciao dopo l'attesa.")
        answer = hub.snapshots()[0]["answerText"]
        self.assertIn("Attendo il risultato.", answer)
        self.assertEqual(answer.count("Ciao dopo l'attesa."), 1)

    def test_claude_child_result_completes_without_changing_parent_answer(self):
        out, state = Transcript(), {"subagents": SubagentHub()}
        hub = state["subagents"]
        hub.spawn("spawn-call", "Agent", {"description": "Attendere e salutare", "prompt": "Attend then respond"})
        for parent, ident, text in ((None, "parent-message", "Il subagente attende."),
                                    ("spawn-call", "child-message", "Attendo il risultato.")):
            apply_claude_event(out, {"type": "assistant", "parent_tool_use_id": parent,
                "message": {"id": ident, "content": [{"type": "text", "text": text}]}}, state)
        apply_claude_event(out, {"type": "result", "parent_tool_use_id": "spawn-call",
            "is_error": False, "result": "Ciao dopo l'attesa."}, state)
        record = hub.snapshots()[0]
        self.assertEqual(record["status"], "waiting")
        self.assertIn("Ciao dopo l'attesa.", record["answerText"])
        self.assertNotIn("Il subagente attende.", record["answerText"])
        self.assertEqual(out.answer_text(), "Il subagente attende.")

    def test_legacy_metadata_answers_are_removed_without_inventing_a_result(self):
        from engine.subagent_memory import subagent_summaries
        ack = json.dumps({"accepted": True, "matched": True, "pending": False,
                          "agentId": "child-session", "title": "Attendere e salutare"})
        record = {"id": "spawn-call", "aliases": ["child-session"], "title": "Attendere e salutare",
                  "titleSource": "reported",
                  "status": "completed", "output": ack + "\n" + ack, "answerText": ack + "\n" + ack,
                  "resultSummary": "Attesa riuscita; invio del saluto rifiutato."}
        normalized = normalize_subagents([record])[0]
        self.assertEqual(normalized["output"], "")
        self.assertEqual(normalized["answerText"], "")
        self.assertEqual(normalized["resultSummary"], record["resultSummary"])
        self.assertEqual(record["output"], ack + "\n" + ack)
        self.assertEqual(subagent_summaries([record])[0]["result"], record["resultSummary"])
        self.assertEqual(subagent_summaries([{**record, "resultSummary": ""}])[0]["result"], "[No final result captured]")

    def test_legacy_json_with_real_content_or_another_identity_is_preserved(self):
        ack = json.dumps({"accepted": True, "matched": True, "pending": False,
                          "agentId": "child-session", "title": "Attendere e salutare"})
        for value in (ack + "\nCiao dopo l'attesa.", ack.replace("child-session", "unrelated-session"),
                      ack.replace("Attendere e salutare", "Altra attività"),
                      '{"accepted": true, "agentId": "child-session", "output": "Ciao"}'):
            with self.subTest(value=value):
                record = {"id": "child-session", "status": "completed", "titleSource": "reported",
                          "title": "Attendere e salutare", "output": value, "answerText": value}
                normalized = normalize_subagents([record])[0]
                self.assertEqual(normalized["output"], value)
                self.assertEqual(normalized["answerText"], value)


if __name__ == "__main__":
    unittest.main()
