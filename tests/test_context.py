import unittest

from engine.context import ContextTracker, usage_used, usage_window


class ContextTests(unittest.TestCase):
    def test_cached_codex_input_and_reasoning_are_subsets(self):
        self.assertEqual(usage_used({"input_tokens": 1200, "cached_input_tokens": 900,
                                     "output_tokens": 150, "reasoning_output_tokens": 100}), 1350)
        self.assertEqual(usage_used({"inputTokens": 1200, "cachedInputTokens": 900,
                                     "outputTokens": 150, "reasoningTokens": 100}), 1350)

    def test_claude_cache_fields_are_additional_input(self):
        self.assertEqual(usage_used({"input_tokens": 100, "cache_read_input_tokens": 900,
                                     "cache_creation_input_tokens": 200, "output_tokens": 150}), 1350)

    def test_total_usage_is_authoritative_when_supplied(self):
        self.assertEqual(usage_used({"total_tokens": 1350, "input_tokens": 1200,
                                     "cached_input_tokens": 900, "output_tokens": 150}), 1350)

    def test_nonfinite_or_invalid_usage_is_ignored(self):
        for value in (float("inf"), float("-inf"), float("nan"), True, -1, "100"):
            with self.subTest(value=value):
                self.assertIsNone(usage_used({"input_tokens": value}))
                self.assertIsNone(usage_window({"context_window_size": value}))
        tracker = ContextTracker("openai")
        tracker.observe_usage({"input_tokens": 100}, float("inf"))
        self.assertTrue(tracker.snapshot()["totalEstimated"])

    def test_last_request_usage_wins_over_cumulative_session_usage(self):
        calls = []
        tracker = ContextTracker("openai", on_context=lambda used, total: calls.append((used, total)))
        tracker.feed({"type": "event_msg", "payload": {"type": "token_count", "info": {
            "model_context_window": 272000,
            "last_token_usage": {"input_tokens": 1200, "cached_input_tokens": 900, "output_tokens": 150},
            "total_token_usage": {"total_tokens": 999999},
        }}})
        self.assertEqual(tracker.snapshot(), {"used": 1350, "total": 272000,
                                              "usedKnown": True, "totalEstimated": False})
        self.assertEqual(calls, [(1350, 272000)])

    def test_cumulative_usage_without_last_request_remains_unknown_for_estimation(self):
        tracker = ContextTracker("openai")
        tracker.feed({"info": {"model_context_window": 272000, "last_token_usage": {}, "total_token_usage": {"total_tokens": 1350}}})
        self.assertEqual(tracker.snapshot(), {"used": 0, "total": 272000,
                                              "usedKnown": False, "totalEstimated": False})

    def test_codex_exec_bill_does_not_impersonate_current_context(self):
        tracker = ContextTracker("openai", "gpt-6-astra")
        tracker.feed({"type": "turn.completed", "usage": {"input_tokens": 18395, "cached_input_tokens": 12000, "output_tokens": 300}})
        self.assertFalse(tracker.used_known)
        self.assertTrue(tracker.total_estimated)

    def test_codex_app_server_uses_last_request_and_real_window(self):
        tracker = ContextTracker("openai", "gpt-6-astra")
        tracker.feed({"method": "thread/tokenUsage/updated", "params": {"threadId": "root", "turnId": "turn-1", "tokenUsage": {
            "last": {"inputTokens": 1200, "cachedInputTokens": 900, "outputTokens": 150, "totalTokens": 1350},
            "total": {"totalTokens": 999999}, "modelContextWindow": 272000,
        }}})
        tracker.feed({"type": "turn.completed", "usage": {"input_tokens": 1000000, "output_tokens": 25000}})
        self.assertEqual(tracker.snapshot(), {"used": 1350, "total": 272000,
                                              "usedKnown": True, "totalEstimated": False})

    def test_grok_per_response_usage_wins_over_all_terminal_bills(self):
        tracker = ContextTracker("grok", "grok-4.6")
        tracker.feed({"type": "usage", "messageId": "resp-1", "usage": {
            "input_tokens": 100, "cache_read_input_tokens": 900,
            "cache_creation_input_tokens": 200, "output_tokens": 150, "reasoning_tokens": 100,
        }})
        self.assertEqual(tracker.used, 1350)
        for kind in ("end", "result", "turn_completed", "error"):
            tracker.feed({"type": kind, "usage": {"input_tokens": 1426634, "output_tokens": 1422, "total_tokens": 1428056},
                          "modelUsage": {"grok-4.6": {"contextWindow": 500000}}})
            self.assertEqual(tracker.snapshot(), {"used": 1350, "total": 500000,
                                                  "usedKnown": True, "totalEstimated": False})
        tracker.feed({"type": "usage", "messageId": "resp-2", "usage": {"input_tokens": 200, "output_tokens": 50}})
        self.assertEqual(tracker.used, 250, "each response replaces usage rather than adding session spend")

    def test_grok_real_compaction_notifications_update_only_the_same_stream(self):
        for method in ("session/update", "_x.ai/session/update"):
            with self.subTest(method=method):
                tracker = ContextTracker("grok", "grok-4.6")
                tracker.feed({"method": method, "params": {"sessionId": "current-session", "update": {
                    "sessionUpdate": "auto_compact_started", "tokens_used": 400073, "context_window": 500000, "percentage": 80,
                }}})
                self.assertEqual({k:v for k,v in tracker.snapshot().items() if k != "compactions"}, {"used": 400073, "total": 500000,
                                                      "usedKnown": True, "totalEstimated": False})
                tracker.feed({"method": method, "params": {"sessionId": "current-session", "update": {
                    "sessionUpdate": "auto_compact_completed", "tokens_before": 400073, "tokens_after": 9392, "elapsed_ms": 122448,
                }}})
                tracker.feed({"method": method, "params": {"sessionId": "current-session", "update": {
                    "sessionUpdate": "turn_completed", "usage": {"totalTokens": 1428056, "modelCalls": 4, "numTurns": 4},
                }}})
                self.assertEqual({k:v for k,v in tracker.snapshot().items() if k != "compactions"}, {"used": 9392, "total": 500000,
                                                      "usedKnown": True, "totalEstimated": False})

    def test_terminal_window_without_per_response_usage_preserves_unknown_used(self):
        for provider, kind in (("grok", "end"), ("claude", "result")):
            with self.subTest(provider=provider):
                tracker = ContextTracker(provider, "selected-model")
                tracker.feed({"type": kind, "usage": {"input_tokens": 1000000, "output_tokens": 30000},
                              "modelUsage": {"selected-model": {"contextWindow": 500000}}})
                self.assertEqual(tracker.snapshot(), {"used": 0, "total": 500000,
                                                      "usedKnown": False, "totalEstimated": False})

    def test_model_window_uses_exact_current_model_not_an_unrelated_subagent(self):
        tracker = ContextTracker("claude", "opus-alias")
        tracker.feed({"type": "assistant", "message": {"id": "root", "model": "claude-opus-4-6", "usage": {"input_tokens": 1200}}})
        tracker.feed({"type": "result", "modelUsage": {
            "claude-haiku-4-5": {"contextWindow": 200000},
            "claude-opus-4-6": {"contextWindow": 1000000},
        }})
        self.assertEqual(tracker.total, 1000000)
        self.assertFalse(tracker.total_estimated)
        self.assertIsNone(usage_window({"modelUsage": {"other-a": {"contextWindow": 1000000}, "other-b": {"contextWindow": 200000}}}, "absent"))
        self.assertEqual(usage_window({"modelUsage": {"resolved-alias": {"contextWindow": 500000}}}, "alias"), 500000)

    def test_full_snapshot_callback_preserves_provenance_without_duplicate_legacy_events(self):
        snapshots, legacy = [], []
        tracker = ContextTracker("grok", on_context=lambda used, total: legacy.append((used, total)), on_snapshot=snapshots.append)
        tracker.observe_usage(None, 500000)
        tracker.feed({"type": "usage", "usage": {"input_tokens": 1200, "output_tokens": 150}})
        tracker.feed({"type": "end", "usage": {"total_tokens": 999999}})
        self.assertEqual(snapshots, [
            {"used": 0, "total": 500000, "usedKnown": False, "totalEstimated": False},
            {"used": 1350, "total": 500000, "usedKnown": True, "totalEstimated": False},
        ])
        self.assertEqual(legacy, [])
        snapshots[0]["used"] = 999
        self.assertEqual(tracker.snapshot()["used"], 1350)

    def test_window_provenance_and_unknown_usage_are_distinct_from_zero(self):
        tracker = ContextTracker("claude")
        self.assertEqual(tracker.snapshot(), {"used": 0, "total": 200000,
                                              "usedKnown": False, "totalEstimated": True})
        tracker.feed({"context_window_size": 200000})
        self.assertEqual(tracker.snapshot(), {"used": 0, "total": 200000,
                                              "usedKnown": False, "totalEstimated": False})
        tracker.feed({"usage": {"input_tokens": 0, "output_tokens": 0}})
        self.assertTrue(tracker.used_known)
        self.assertEqual(tracker.used, 0)

    def test_claude_wrapped_message_usage_uses_shared_callback(self):
        calls = []
        tracker = ContextTracker("claude", on_context=lambda used, total: calls.append((used, total)))
        tracker.feed({"type": "stream_event", "event": {"type": "message_start", "message": {
            "usage": {"input_tokens": 100, "cache_read_input_tokens": 900, "output_tokens": 10},
        }}})
        self.assertEqual(calls, [(1000, 200000)])

    def test_claude_output_deltas_merge_inputs_and_final_bill_does_not_replace_context(self):
        tracker = ContextTracker("claude")
        tracker.feed({"type": "stream_event", "event": {"type": "message_start", "message": {
            "id": "step-1", "usage": {"input_tokens": 100, "cache_read_input_tokens": 900, "output_tokens": 1},
        }}})
        tracker.feed({"type": "stream_event", "event": {"type": "message_delta",
                      "usage": {"cache_read_input_tokens": None, "output_tokens": 80}}})
        self.assertEqual(tracker.used, 1000)
        tracker.feed({"type": "assistant", "message": {"id": "step-2", "usage": {"input_tokens": 200, "output_tokens": 50}}})
        self.assertEqual(tracker.used, 200)
        tracker.feed({"type": "result", "usage": {"input_tokens": 300, "cache_read_input_tokens": 900, "output_tokens": 130},
                      "modelUsage": {"claude": {"contextWindow": 200000}}})
        self.assertEqual(tracker.snapshot(), {"used": 200, "total": 200000,
                                              "usedKnown": True, "totalEstimated": False})

    def test_claude_subagent_counters_do_not_replace_root_context(self):
        tracker = ContextTracker("claude")
        tracker.feed({"type": "assistant", "message": {"id": "root", "usage": {"input_tokens": 200, "output_tokens": 50}}})
        tracker.feed({"type": "assistant", "parent_tool_use_id": "tool-agent",
                      "message": {"id": "child", "usage": {"input_tokens": 9000, "output_tokens": 500}}})
        tracker.feed({"type": "stream_event", "parent_tool_use_id": "tool-agent",
                      "event": {"type": "message_start", "message": {"id": "child-2", "usage": {"input_tokens": 99999}}}})
        self.assertEqual(tracker.used, 200)


if __name__ == "__main__":
    unittest.main()
