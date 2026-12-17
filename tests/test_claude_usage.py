import types
import unittest
from unittest.mock import patch

from engine.claude_usage import ClaudeUsage
from engine.context import ContextTracker


class ClaudeUsageTests(unittest.TestCase):
    def setUp(self):
        self.tracker = ContextTracker("claude")
        self.meter = ClaudeUsage(self.tracker)
        self.process = types.SimpleNamespace(send=lambda _: None)

    def reply(self, **data):
        return {"type": "control_response", "response": {"subtype": "success",
                "request_id": self.meter.request_id, "response": data}}

    def test_slow_initial_measurement_only_updates_window_after_streamed_input(self):
        self.meter.request(self.process, initial=True)
        self.tracker.feed({"type": "assistant", "message": {"usage": {"input_tokens": 4000}}})
        report = self.reply(totalTokens=100, maxTokens=400000, rawMaxTokens=1000000)
        self.assertFalse(self.meter.consume({"type": "control_response", "response": {"request_id": "unrelated"}}))
        self.assertTrue(self.meter.consume(report))
        self.assertEqual((self.tracker.used, self.tracker.total), (4000, 400000))

    def test_late_reply_to_the_final_read_updates_idle_session(self):
        self.process.receive = lambda: None
        with patch("engine.claude_usage.time.monotonic", side_effect=[0, 0, 0, 4]):
            self.assertIsNone(self.meter.refresh(self.process, self.fail))
        self.assertTrue(self.meter.consume(self.reply(totalTokens=3199, maxTokens=1000000)))
        self.assertEqual(self.tracker.used, 3199)
        self.assertFalse(self.tracker.total_estimated)

    def test_malformed_measurements_and_synthetic_messages_preserve_context(self):
        self.tracker.observe_usage({"total_tokens": 4000}, 400000)
        for used, window in ((False, 1000000), (-1, 1000000), (12, 0)):
            self.meter.request(self.process)
            self.meter.consume(self.reply(totalTokens=used, maxTokens=window))
        self.tracker.feed({"type": "assistant", "message": {"model": "<synthetic>", "usage": {"input_tokens": 0}}})
        self.assertEqual((self.tracker.used, self.tracker.total), (4000, 400000))
