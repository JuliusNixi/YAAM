import unittest
import json
from unittest.mock import patch
from engine.context import ContextTracker


class ProviderCompactionTests(unittest.TestCase):
    def test_codex_catalog_reports_usable_default_separately_from_maximum(self):
        from engine.model_catalog import list_provider_models
        payload = {"models": [{"slug": "gpt-test", "context_window": 272000,
                               "effective_context_window_percent": 95, "max_context_window": 872000}]}
        with patch("engine.model_catalog.resolve_binary", return_value="codex"), \
                patch("engine.model_catalog._run", return_value=json.dumps(payload)):
            model = list_provider_models("openai")["models"][0]
        self.assertEqual(model["contextWindow"], 258400)
        self.assertEqual(model["nominalContextWindow"], 272000)
        self.assertEqual(model["maxContextWindow"], 872000)

    def test_codex_item_lifecycle_and_legacy_duplicate(self):
        snapshots = []
        tracker = ContextTracker("openai", on_snapshot=snapshots.append)
        tracker.observe_usage({"total_tokens": 230000}, 258400)
        for phase in ("started", "completed", "completed"):
            tracker.feed({"method": "item/" + phase, "params": {"item": {"id": "compact-1", "type": "contextCompaction"}}})
        tracker.feed({"method": "thread/compacted", "params": {"turnId": "turn-1"}})
        self.assertEqual(len(tracker.compactions), 1)
        self.assertEqual(tracker.compactions[0]["status"], "completed")
        self.assertNotIn("afterTokens", tracker.compactions[0])
        self.assertEqual(tracker.used, 230000, "missing post-compaction counts never become zero")
        tracker.observe_usage({"total_tokens": 15000}, 258400)
        self.assertEqual(tracker.total, 258400, "the live effective limit is not replaced by a model maximum")
        self.assertEqual(snapshots[1]["compactions"][0]["status"], "started", "snapshots are immutable")

    def test_claude_boundary_completes_status_notice_and_ignores_child(self):
        tracker = ContextTracker("claude")
        tracker.feed({"type": "system", "subtype": "status", "status": "compacting"})
        boundary = {"type": "system", "subtype": "compact_boundary", "uuid": "boundary-1",
                    "compact_metadata": {"trigger": "auto", "pre_tokens": 900000}}
        tracker.feed(boundary)
        tracker.feed(boundary)
        tracker.feed({**boundary, "uuid": "child-boundary", "parent_tool_use_id": "child-tool"})
        self.assertEqual(len(tracker.compactions), 1)
        self.assertEqual(tracker.compactions[0]["status"], "completed")
        self.assertEqual(tracker.compactions[0]["beforeTokens"], 900000)
        self.assertEqual(tracker.compactions[0]["trigger"], "auto")

    def test_grok_live_usage_and_compaction_exclude_other_sessions(self):
        tracker = ContextTracker("grok")
        tracker.session_id = "root"
        def feed(update, session="root"):
            tracker.feed({"method": "x.ai/session/update", "params": {"sessionId": session, "update": update}})
        feed({"sessionUpdate": "usage_update", "used": 400000, "size": 500000})
        feed({"sessionUpdate": "auto_compact_started", "tokens_used": 400000, "context_window": 500000})
        feed({"sessionUpdate": "auto_compact_completed", "tokens_before": 400000, "tokens_after": 5000})
        feed({"sessionUpdate": "usage_update", "used": 25, "size": 1000}, "child")
        feed({"sessionUpdate": "auto_compact_completed", "tokens_after": 25}, "child")
        self.assertEqual((tracker.used, tracker.total), (5000, 500000))
        self.assertEqual(len(tracker.compactions), 1)
        self.assertEqual(tracker.compactions[0]["afterTokens"], 5000)

    def test_a_decrease_without_an_event_is_never_invented_as_compaction(self):
        for provider in ("openai", "claude", "grok"):
            tracker = ContextTracker(provider)
            tracker.observe_usage({"total_tokens": 100000})
            tracker.observe_usage({"total_tokens": 1000})
            self.assertEqual(tracker.compactions, [])

    def test_grok_failed_and_cancelled_compaction_never_report_success(self):
        for status in ("failed", "cancelled"):
            tracker = ContextTracker("grok")
            tracker.feed({"type": "auto_compact_started", "tokens_used": 400000})
            tracker.feed({"type": "auto_compact_" + status})
            self.assertEqual(len(tracker.compactions), 1)
            self.assertEqual(tracker.compactions[0]["status"], status)
            self.assertEqual(tracker.used, 400000)


if __name__ == "__main__":
    unittest.main()
