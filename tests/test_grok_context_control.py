import types
import unittest
from unittest.mock import patch

from engine.native_context_control import NativeContextControl


class GrokContextControlTests(unittest.TestCase):
    def setUp(self):
        self.sent, self.events = [], []
        self.owner = types.SimpleNamespace(provider="grok", pending={}, state={"thread_id": "parent"},
            process=types.SimpleNamespace(send=self.sent.append, cwd="/test"),
            session=types.SimpleNamespace(completed=True, scope=None, event=self.events.append))
        self.control = NativeContextControl(self.owner)
        hint = patch("engine.providers._with_ask_hint", side_effect=lambda text, **_: text)
        hint.start()
        self.addCleanup(hint.stop)

    def begin(self, **extra):
        self.control.dispatch({"controlId": "test", "reason": "compaction", "context": "SUMMARY", **extra})

    def reply(self, result, **extra):
        self.control.event({"id": self.sent[-1]["id"], "result": result, **extra})

    def reset(self):
        self.reply({"rewind_points": [{"prompt_index": 0}]})
        self.assertEqual(self.sent[-1]["params"], {"sessionId": "parent", "targetPromptIndex": 0,
                                                 "mode": "conversation_only", "force": True})
        self.reply({"success": True, "mode": "conversation_only", "target_prompt_index": 0, "reverted_files": []})
        self.reply({"rewind_points": []})

    def finish(self, text="SUMMARY"):
        self.reply({"stopReason": "end_turn"})
        self.reply({"hasMore": False, "updates": [{"params": {"sessionId": "parent", "update": {
            "sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": text}}}}]})

    def test_two_resets_preserve_thread_and_hold_until_host_commit(self):
        for index in range(2):
            self.begin(holdUntilCommit=True)
            self.reset()
            self.assertEqual(self.sent[-1]["method"], "session/prompt")
            self.assertFalse(self.events and self.events[-1]["result"].get("contextReplaced") and index == 0)
            self.finish()
            self.assertTrue(self.events[-1]["result"]["contextReplaced"])
            self.assertTrue(self.owner.session.context_mutation_active)
            self.control.dispatch({"operation": "release", "contextToken": "test", "controlId": "commit"})
            self.assertFalse(self.owner.session.context_mutation_active)
            self.assertEqual(self.owner.state["thread_id"], "parent")

    def test_running_parent_child_or_direct_child_rejected_without_mutation(self):
        self.begin(agentId="child")
        self.owner.session.completed = False
        self.begin()
        self.owner.session.completed = True
        self.owner.state["subagents"] = types.SimpleNamespace(has_running=lambda: True)
        self.begin()
        self.assertFalse(self.sent)
        self.assertEqual(len(self.events), 3)

    def test_no_unsafe_reset_without_boundary(self):
        self.begin()
        self.reply({"rewind_points": [{"prompt_index": 3}]})
        self.assertEqual(len(self.sent), 1)
        self.assertFalse(self.events[-1]["result"].get("contextChanged"))

    def test_wrong_reset_mode_keeps_recovery_barrier(self):
        self.begin()
        self.reply({"rewind_points": [{"prompt_index": 0}]})
        self.reply({"success": True, "mode": "all", "target_prompt_index": 0})
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.assertFalse(any(m["method"] == "session/prompt" for m in self.sent))
        self.control.close()

    def test_cancel_waits_for_attributed_model_output_and_never_queue_running(self):
        self.begin(); self.reset()
        item = self.control.checkpoints["parent"]
        count = len(self.sent)
        self.control.event({"method": "_x.ai/queue/changed", "params": {
            "sessionId": "parent", "runningPromptId": item["promptId"]}})
        self.assertEqual(len(self.sent), count)
        for identity in ("wrong", item["promptId"], item["promptId"]):
            self.control.event({"method": "session/update", "params": {"sessionId": "parent",
                "_meta": {"promptId": identity}, "update": {"sessionUpdate": "agent_message_chunk"}}})
        self.assertEqual(len(self.sent), count + 1)
        self.assertEqual(self.sent[-1], {"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": "parent"}})
        self.control.close()

    def test_permissions_denied_and_unrelated_child_events_pass_through(self):
        self.begin(); self.reset()
        self.assertFalse(self.control.event({"method": "session/update", "params": {"sessionId": "child"}}))
        self.assertTrue(self.control.event({"id": 77, "method": "session/request_permission", "params": {"sessionId": "parent"}}))
        self.assertEqual(self.sent[-1]["result"]["outcome"]["outcome"], "cancelled")
        self.control.close()

    def test_child_lifecycle_under_parent_session_id_is_not_swallowed(self):
        self.begin(); self.reset()
        for kind in ("subagent_spawned", "subagent_finished"):
            self.assertFalse(self.control.event({"method": "_x.ai/session_notification", "params": {
                "sessionId": "parent", "update": {"sessionUpdate": kind,
                    "subagent_id": "child", "child_session_id": "child"}}}))
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.close()

    def test_asynchronous_persistence_is_verified_without_releasing_early(self):
        self.begin(); self.reset()
        self.finish(text="STALE")
        self.assertFalse(self.events)
        self.assertTrue(self.owner.session.context_mutation_active)
        item = self.control.checkpoints["parent"]
        with patch("engine.grok_context_control.time.monotonic", return_value=item["verifyAfter"] + .01):
            self.control.pump()
        self.reply({"hasMore": False, "updates": [{"params": {"sessionId": "parent", "update": {
            "sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "SUMMARY"}}}}]})
        self.assertTrue(self.events[-1]["result"]["contextReplaced"])

    def test_wrong_or_incomplete_persisted_history_never_commits(self):
        self.begin(); self.reset()
        self.reply({"stopReason": "cancelled"})
        item = self.control.checkpoints["parent"]
        with patch("engine.grok_context_control.time.monotonic", return_value=item["verifyDeadline"] + 1):
            self.reply({"hasMore": True, "updates": []})
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.control.close()

    def test_lost_reset_receipt_keeps_recovery_barrier(self):
        self.begin()
        self.reply({"rewind_points": [{"prompt_index": 0}]})
        item = next(iter(self.control.pending.values()))[0]
        with patch("engine.native_context_control.time.monotonic", return_value=item["started"] + 26):
            self.control.pump()
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.close()

    def test_failed_commit_does_not_unlock_mutated_context(self):
        self.begin(holdUntilCommit=True); self.reset(); self.finish()
        self.control.dispatch({"operation": "abort", "contextToken": "test", "controlId": "abort"})
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.close()


if __name__ == "__main__":
    unittest.main()
