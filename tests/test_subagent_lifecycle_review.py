"""Independent regression for resumed native agents and repeated receipts."""
import unittest

from engine.stream import Transcript, apply_claude_event
from engine.subagents import SubagentHub
from engine.subagent_name_mcp import naming_scope


class SubagentLifecycleReviewTests(unittest.TestCase):
    def setUp(self):
        self.hub = SubagentHub()
        self.state = {"subagents": self.hub}
        self.output = Transcript()

    def spawn(self, call, task, resume=None):
        payload = {"description": task, "prompt": task, "run_in_background": True}
        if resume:
            payload["resume"] = resume
        event = {"type": "assistant", "message": {"id": call, "content": [
            {"type": "tool_use", "id": call, "name": "Agent", "input": payload}]}}
        apply_claude_event(self.output, event, self.state)
        return event

    def receipt(self, call, task, status):
        result = {"status": status, "agentId": "child-native", "prompt": task,
                  "content": [{"type": "text", "text": "Prima verifica conclusa."}] if status == "completed" else []}
        event = {"type": "user", "tool_use_result": result, "message": {"content": [
            {"type": "tool_result", "tool_use_id": call, "content": "native receipt"}]}}
        apply_claude_event(self.output, event, self.state)
        return event

    def test_explicit_resume_remains_running_after_merging_the_previous_child_identity(self):
        self.spawn("call-first", "Prima verifica")
        self.receipt("call-first", "Prima verifica", "completed")
        self.assertFalse(self.hub.has_running())
        self.spawn("call-second", "Seconda verifica", resume="child-native")
        self.assertTrue(self.hub.has_running())
        self.receipt("call-second", "Seconda verifica", "async_launched")
        child = self.hub.sessions["child-native"]
        self.assertEqual(child.status, "running")
        self.assertTrue(self.hub.has_running(), "the new assignment must retain the owning CLI")
        self.assertEqual(len({id(value) for value in self.hub.sessions.values()}), 1)
        self.assertEqual(child.snapshot()["input"], "Seconda verifica")

    def test_resume_retains_spawn_identity_when_native_output_precedes_alias(self):
        self.spawn("call-first", "Prima verifica")
        native = self.hub.ensure("child-native", correlate_spawn=False)
        native.transcript.answer("Prima verifica conclusa.")
        self.receipt("call-first", "Prima verifica", "completed")
        self.assertIs(self.hub.sessions["call-first"], native)
        self.spawn("call-second", "Seconda verifica", resume="child-native")
        self.receipt("call-second", "Seconda verifica", "async_launched")
        # A new fingerprint for the old call must still be rejected after the
        # alias merge picked the preexisting native transcript as survivor.
        apply_claude_event(self.output, {"type": "user", "tool_use_result": {
            "status": "completed", "agentId": "child-native", "prompt": "Prima verifica",
            "content": [{"type": "text", "text": "Vecchia ricevuta arrivata tardi."}]},
            "message": {"content": [{"type": "tool_result", "tool_use_id": "call-first",
                                      "content": "late receipt"}]}}, self.state)
        self.assertEqual(native.status, "running")
        self.assertEqual(native.assignment_spawn_id, "call-second")
        self.assertIn("call-first", native.retired_spawn_ids)
        self.assertEqual(native.snapshot()["title"], "Seconda verifica")
        self.assertEqual(native.snapshot()["answerText"], "")
        self.assertTrue(self.hub.has_running())

    def test_repeated_old_spawn_and_receipt_do_not_reopen_the_completed_assignment(self):
        spawn = self.spawn("call-first", "Prima verifica")
        receipt = self.receipt("call-first", "Prima verifica", "completed")
        for event in (spawn, receipt, spawn, receipt):
            apply_claude_event(self.output, event, self.state)
        child = self.hub.sessions["child-native"]
        self.assertEqual(child.status, "completed")
        self.assertFalse(self.hub.has_running())
        self.assertEqual(child.snapshot()["answerText"].count("Prima verifica conclusa."), 1)

    def test_late_old_result_cannot_complete_or_rename_the_resumed_assignment(self):
        old_spawn = self.spawn("call-first", "Prima verifica")
        self.receipt("call-first", "Prima verifica", "async_launched")
        old_notification = {"type": "system", "subtype": "task_notification",
                            "task_id": "child-native", "tool_use_id": "call-first",
                            "status": "completed", "result": "Prima verifica conclusa."}
        apply_claude_event(self.output, old_notification, self.state)
        self.spawn("call-second", "Seconda verifica", resume="child-native")
        self.receipt("call-second", "Seconda verifica", "async_launched")
        # This old tool result was not seen before, so transcript deduplication
        # alone cannot protect the new native assignment.
        self.receipt("call-first", "Prima verifica", "completed")
        for event in (old_spawn, old_notification):
            apply_claude_event(self.output, event, self.state)
        child = self.hub.sessions["child-native"]
        self.assertEqual(child.status, "running")
        self.assertEqual(child.snapshot()["input"], "Seconda verifica")
        self.assertEqual(child.snapshot()["title"], "Seconda verifica")
        self.assertEqual(child.snapshot()["answerText"], "")
        self.assertTrue(self.hub.has_running())
        apply_claude_event(self.output, {**old_notification, "tool_use_id": "call-second",
                          "result": "Seconda verifica conclusa."}, self.state)
        self.assertFalse(self.hub.has_running())
        self.assertIn("Seconda verifica conclusa.", child.snapshot()["answerText"])

    def test_resume_clears_previous_resolution_and_report_before_new_native_work(self):
        with naming_scope() as bridge:
            self.hub = SubagentHub()
            self.state = {"subagents": self.hub}
            self.spawn("call-first", "Prima verifica")
            self.receipt("call-first", "Prima verifica", "completed")
            bridge.report("child-native", "Prima verifica confermata", "Primo incarico", "Primo risultato")
            bridge.read("child-native")
            bridge.resolve("child-native", "Prima verifica completata e controllata.")
            self.spawn("call-second", "Seconda verifica", resume="child-native")
            self.receipt("call-second", "Seconda verifica", "async_launched")
            snapshot = self.hub.snapshots()[0]
            self.assertEqual(snapshot["status"], "running")
            self.assertEqual(snapshot["title"], "Seconda verifica")
            self.assertEqual(snapshot["input"], "Seconda verifica")
            self.assertIsNone(snapshot["resolution"])
            self.assertNotIn("resultSummary", snapshot)
            self.assertEqual(snapshot["answerText"], "")
            self.assertTrue(self.hub.has_running())


if __name__ == "__main__":
    unittest.main()
