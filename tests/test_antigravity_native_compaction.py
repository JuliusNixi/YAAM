import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from engine.antigravity import AntigravityContextTracker, feed_context, _read_context
from engine.native_context_control import NativeContextControl


class AntigravityNativeCompactionTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "context.json"
        self.commands, self.replies, self.snapshots = [], [], []
        self.tracker = AntigravityContextTracker(on_snapshot=self.snapshots.append)
        self.state = {"session_id": "current", "agy_last_step": 8, "agy_context_tracker": self.tracker}
        self.session = SimpleNamespace(completed=True, scope=None, event=self.replies.append)
        self.control = NativeContextControl(SimpleNamespace(
            provider="antigravity", session=self.session, state=self.state,
            process=SimpleNamespace(send=self.commands.append)))

    def window(self, used, billed_output, *, session="current", percent=None):
        # AGY 1.5.24 reports a grid count and its share of capacity. The
        # separately metered request (9,345 input + 3,000 cache + 50 output)
        # can differ substantially from what the native /context panel shows.
        self.path.write_text(json.dumps({"conversation_id": session, "context_window": {
            "context_window_size": 1048576, "total_input_tokens": used, "total_output_tokens": billed_output,
            "used_percentage": used * 100 / 1048576 if percent is None else percent,
            "current_usage": {"input_tokens": 9345, "cache_read_input_tokens": 3000, "output_tokens": 50}}}))
        _read_context(self.path, self.tracker, self.state)

    def start(self, **fields):
        self.control.dispatch({"operation": "native_compact", "controlId": "compact", **fields})

    def step(self, kind, index, session="current", **meta):
        return {"event": "step_update", **meta, "step_update": {
            "conversation_id": session, "step_type": kind, "step_index": index, "state": "DONE"}}

    def result(self, **fields):
        self.control.event({"event": "result", "result": {
            "conversation_id": "current", "status": "SUCCESS", "response": "", **fields}})
        return self.replies[-1]["result"]

    def test_native_window_delivered_before_terminal_without_a_stream_usage_event(self):
        self.window(13380, 50)
        self.assertEqual(self.snapshots, [{"used": 13380, "usedKnown": True, "total": 1048576, "totalEstimated": False}])
        self.window(59000, 800, session="other")
        self.window(70000, 150, percent=90)
        self.assertEqual(len(self.snapshots), 1)

    def test_common_dispatch_waits_for_current_checkpoint_and_invalidates_usage(self):
        self.window(26599, 50)
        self.start()
        self.assertEqual(self.commands, [{"event": "user", "message": {"content": "/compact"}}])
        self.assertTrue(self.session.context_mutation_active)
        self.assertFalse(self.control.event(self.step("checkpoint", 10, session="another")))
        self.control.event(self.step("user_input", 9))
        self.control.event(self.step("checkpoint", 10))
        self.assertFalse(self.replies)
        result = self.result()
        self.assertTrue(result["compactionCompleted"])
        self.assertTrue(result["contextInvalidated"])
        self.assertEqual(result["context"]["compactions"], [
            {"id": "current:10", "provider": "antigravity", "trigger": "manual", "status": "completed"}])
        self.assertFalse(result["context"]["usedKnown"])
        self.assertFalse(self.session.context_mutation_active)
        self.window(26599, 100)  # Compaction billed output. The context count is still old.
        self.assertFalse(self.tracker.used_known)
        feed_context(self.tracker, self.step("agent_response", 12))
        self.window(26599, 100)
        self.assertFalse(self.tracker.used_known)
        self.window(23775, 150)
        self.assertEqual(self.snapshots[-1], {"used": 23775, "usedKnown": True, "total": 1048576, "totalEstimated": False})

    def test_plain_success_replayed_foreign_and_unrelated_checkpoints_fail(self):
        cases = [
            [],
            [self.step("user_input", 7), self.step("checkpoint", 8)],
            [self.step("user_input", 9), self.step("checkpoint", 10, session="other")],
            [self.step("user_input", 9), self.step("checkpoint", 10, historical=True)],
            [self.step("user_input", 9), self.step("checkpoint", 13)],
            [self.step("user_input", 9), self.step("checkpoint", 10), self.step("agent_response", 11)],
        ]
        self.window(26599, 50)
        for events in cases:
            with self.subTest(events=events):
                self.start()
                for event in events:
                    self.control.event(event)
                self.assertFalse(self.result()["ok"])
                self.assertTrue(self.tracker.used_known)

    def test_equal_occupancy_only_returns_after_another_measured_request(self):
        self.window(26599, 50)
        self.start()
        self.control.event(self.step("user_input", 9))
        checkpoint = self.step("checkpoint", 10)
        checkpoint["step_update"]["usage"] = {"output_tokens": 70}
        self.control.event(checkpoint)
        self.result()
        feed_context(self.tracker, self.step("agent_response", 12))
        self.window(26599, 120)
        self.assertFalse(self.tracker.used_known)
        self.window(26599, 135)
        self.assertEqual(self.tracker.snapshot(), {
            "used": 26599, "usedKnown": True, "total": 1048576, "totalEstimated": False})

    def test_session_errors_and_mismatched_tui_stop_cannot_acknowledge(self):
        for fields in ({"status": "ERROR", "error": "failed"}, {"compact_stop": False}, {"response": "Model prose"}):
            with self.subTest(fields=fields):
                self.start()
                self.control.event(self.step("user_input", 9))
                self.control.event(self.step("checkpoint", 10))
                self.assertFalse(self.result(**fields)["ok"])

    def test_refused_target_or_instructions_never_send_a_model_turn(self):
        for fields in ({"agentId": "another"}, {"compactInstructions": "also run a tool"}):
            self.start(**fields)
            self.assertFalse(self.replies[-1]["result"]["ok"])
        self.session.completed = False
        self.start()
        self.assertFalse(self.replies[-1]["result"]["ok"])
        self.assertFalse(self.commands)
