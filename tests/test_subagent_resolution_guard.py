"""The church failure must stay reviewable instead of authorizing archive."""
import copy
import json
import unittest
from pathlib import Path

from engine.subagent_memory import normalize_resolution, subagent_summaries
from engine.subagent_name_mcp import naming_scope
from engine.subagent_resolution import resolution_summary_allowed
from engine.subagents import SubagentHub

CASES = json.loads((Path(__file__).parent / "fixtures/subagent-resolution-cases.json").read_text())
EVIDENCE_CASES = json.loads((Path(__file__).parent / "fixtures/subagent-resolution-evidence-cases.json").read_text())
FAILURE = "The tool had already completed; its output was discarded."


class SubagentResolutionGuardTests(unittest.TestCase):
    def test_terminal_child_evidence_survives_saved_history_and_compaction(self):
        from engine.subagent_state import public_status
        for case in EVIDENCE_CASES:
            with self.subTest(case=case):
                resolution = {"summary": case["summary"], "source": "llm", "resolvedAt": "2026-10-05T09:00:00Z",
                              "previousStatus": "waiting"}
                child = {"id": "timed-child", "status": "completed", "nativeStatus": "completed",
                         "answerText": case["output"], "resolution": resolution}
                before = copy.deepcopy(child)
                self.assertEqual(bool(normalize_resolution(resolution, child)), case["allowed"])
                self.assertEqual(public_status(child), "completed" if case["allowed"] else "waiting")
                summary = subagent_summaries([child])[0]
                self.assertEqual(summary.get("needsReview", False), not case["allowed"])
                self.assertEqual(child, before)
                with naming_scope(history=[{**child, "status": "waiting", "resolution": None}]) as bridge:
                    bridge.read(child["id"])
                    if case["allowed"]:
                        self.assertTrue(bridge.resolve(child["id"], case["summary"])["accepted"])
                    else:
                        with self.assertRaises(ValueError):
                            bridge.resolve(child["id"], case["summary"])
                        self.assertTrue(bridge.has_unresolved())

    def test_shared_cases_cover_failed_work_and_verified_resolution_elsewhere(self):
        for case in CASES:
            with self.subTest(summary=case["summary"]):
                self.assertEqual(resolution_summary_allowed(case["summary"]), case["allowed"])

    def test_failed_resolutions_are_rejected_before_state_events_or_reports_change(self):
        events = []
        record = {"id": "church-child", "title": "Aspettatore e Salutatore", "status": "failed",
                  "nativeStatus": "failed", "failureReason": FAILURE, "output": FAILURE}
        with naming_scope(history=[record], on_resolution=events.append) as bridge:
            before = copy.deepcopy(bridge.history)
            for case in CASES:
                if case["allowed"]:
                    continue
                with self.subTest(summary=case["summary"]), self.assertRaises(ValueError):
                    bridge.resolve(record["id"], case["summary"])
                self.assertEqual(bridge.history, before)
                self.assertEqual(events, [])
                self.assertTrue(bridge.has_unresolved())
                self.assertTrue(bridge.summaries()["summaries"][0]["needsReview"])
            self.assertEqual(bridge.reports, {})
            self.assertEqual(bridge.names, {})
            # Reporting an observed failure is useful metadata, but cannot
            # resolve the assignment or make it archiveable.
            self.assertTrue(bridge.report(record["id"], record["title"], result_summary=CASES[0]["summary"])["accepted"])
            self.assertTrue(bridge.has_unresolved())
            self.assertTrue(bridge.summaries()["summaries"][0]["needsReview"])
            self.assertEqual(bridge.history[0]["failureReason"], FAILURE)
            self.assertEqual(events, [])

    def test_old_false_completion_is_not_restored_by_history_or_compaction(self):
        for case in (case for case in CASES if not case["allowed"]):
            with self.subTest(summary=case["summary"]):
                false_resolution = {"summary": case["summary"], "source": "llm",
                                    "resolvedAt": "2026-10-03T23:17:01Z", "previousStatus": "failed"}
                original = {"id": "failed-child", "title": "Aspettatore e Salutatore", "status": "completed",
                            "nativeStatus": "failed", "resolution": false_resolution, "failureReason": FAILURE}
                before = copy.deepcopy(original)
                self.assertIsNone(normalize_resolution(false_resolution))
                summary = subagent_summaries([original])[0]
                self.assertEqual(summary["status"], "failed")
                self.assertTrue(summary["needsReview"])
                self.assertEqual(summary["failureReason"], FAILURE)
                self.assertNotIn("resolution", summary)
                self.assertEqual(subagent_summaries([summary]), [summary])
                self.assertEqual(original, before, "Original diagnostic evidence remains intact")
                with naming_scope(history=[original]) as bridge:
                    self.assertTrue(bridge.has_unresolved())

    def test_same_native_child_can_continue_and_be_resolved_after_real_completion(self):
        from engine.qwen import apply_qwen_event
        from engine.stream import Transcript
        with naming_scope() as bridge:
            hub = SubagentHub()
            child = hub.spawn("church-child", "agent", {"description": "Aspettatore e Salutatore", "prompt": "date; wait; date"})
            apply_qwen_event(Transcript(), {"type": "system", "subtype": "task_notification", "data": {
                "task_id": child.id, "tool_use_id": child.id, "status": "failed", "error": FAILURE}}, {"subagents": hub})
            self.assertEqual(child.status, "failed")
            with self.assertRaises(ValueError):
                bridge.resolve(child.id, CASES[0]["summary"])
            continued = hub.spawn(child.id, "agent", {"resume": child.id, "prompt": "Complete the interrupted wait."})
            self.assertIs(continued, child)
            self.assertEqual(child.status, "running")
            hub.complete(child.id, output="Both timestamps recorded, foreground wait finished.")
            bridge.read(child.id)
            result = bridge.resolve(child.id, "Parent verified both timestamps and the completed wait.")
            self.assertTrue(result["accepted"])
            self.assertFalse(bridge.has_unresolved())
            self.assertEqual(len(hub.snapshots()), 1, "No substitute spawn")

    def test_live_snapshot_does_not_restore_an_old_false_resolution(self):
        hub = SubagentHub()
        child = hub.spawn("child", "agent", {"description": "Verifica", "prompt": "Check"})
        hub.complete(child.id, failed=True, error=FAILURE)
        child.resolution = {"summary": CASES[0]["summary"], "source": "llm",
                            "resolvedAt": "2026-10-03T23:17:01Z", "previousStatus": "failed"}
        snapshot = child.snapshot()
        self.assertEqual(snapshot["status"], "failed")
        self.assertEqual(snapshot["nativeStatus"], "failed")
        self.assertIsNone(snapshot["resolution"])
        self.assertEqual(snapshot["failureReason"], FAILURE)

    def test_pending_suffix_cannot_be_hidden_beyond_display_truncation(self):
        summary = "Verified implementation. " + "Test evidence. " * 150 + "Task still incomplete."
        self.assertGreater(len(summary), 1600)
        with naming_scope(history=[{"id": "child", "status": "failed"}]) as bridge:
            with self.assertRaises(ValueError):
                bridge.resolve("child", summary)

    def test_truncation_cannot_discard_the_reason_a_failed_assignment_was_resolved(self):
        summary = "Child failed. " + "Diagnostic detail. " * 100 + "Parent completed and verified the assignment elsewhere."
        self.assertTrue(resolution_summary_allowed(summary))
        raw = {"source": "llm", "summary": summary, "resolvedAt": "2026-10-04T16:00:00Z", "previousStatus": "failed"}
        self.assertIsNone(normalize_resolution(raw))
        with naming_scope(history=[{"id": "child", "status": "failed"}]) as bridge:
            with self.assertRaises(ValueError):
                bridge.resolve("child", summary)
            self.assertTrue(bridge.has_unresolved())


if __name__ == "__main__":
    unittest.main()
