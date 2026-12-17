import queue
import tempfile
import types
import unittest
from unittest.mock import patch

from engine.native_context_control import NativeContextControl


class NativeContextControlTests(unittest.TestCase):
    def setUp(self):
        self.sent, self.events = [], []
        self.session = types.SimpleNamespace(completed=True, scope=None, event=self.events.append,
            interactions=types.SimpleNamespace(context_controls=queue.Queue()))
        self.child = types.SimpleNamespace(id="child", snapshot=lambda: {"nativeStatus": "completed"})
        self.owner = types.SimpleNamespace(provider="openai", session=self.session,
            state={"thread_id": "parent"}, process=types.SimpleNamespace(send=self.sent.append),
            _child=lambda ident: self.child if ident == "child" else (_ for _ in ()).throw(ValueError("Unknown child")))
        self.control = NativeContextControl(self.owner)
        self.hints = patch("engine.providers._with_ask_hint", side_effect=lambda text, **_: text)
        self.hints.start()
        self.addCleanup(self.hints.stop)

    def reply(self, result=None, error=None):
        request = self.sent[-1]
        self.assertTrue(self.control.event({"id": request["id"], **({"error": error} if error else {"result": result or {}})}))

    def begin(self, **changes):
        self.control.dispatch({"controlId": "control", "reason": "compaction", "context": "Exact summary", **changes})

    def read_paginated(self, target="parent"):
        self.reply({"thread": {"id": target, "historyMode": "paginated", "status": {"type": "idle"}}})
        self.assertEqual(self.sent[-1]["method"], "thread/turns/list")
        self.reply({"data": [{"id": "first"}]})
        self.assertEqual(self.sent[-1]["method"], "thread/revert")
        self.reply({"thread": {"id": target}})

    def finish_checkpoint(self, target="parent", exact=True):
        self.assertEqual(self.sent[-1]["method"], "turn/start")
        self.start_checkpoint(target)
        self.assertEqual(self.sent[-1]["method"], "turn/interrupt")
        self.reply({})
        self.assertTrue(self.control.event({"method": "turn/completed", "params": {
            "threadId": target, "turn": {"id": "checkpoint", "status": "interrupted"}}}))
        self.assertEqual(self.sent[-1]["method"], "thread/turns/list")
        self.reply({"data": [{"id": "checkpoint", "items": [{"type": "userMessage", "content": [
            {"type": "text", "text": "Exact summary" if exact else "Different"}]}]}]})

    def start_checkpoint(self, target="parent"):
        self.reply({"turn": {"id": "checkpoint"}})
        self.assertEqual(self.sent[-1]["method"], "turn/start", "ACK precedes durable input; do not interrupt yet")
        self.control.event({"method": "item/completed", "params": {"threadId": target, "turnId": "checkpoint",
            "item": {"type": "userMessage", "content": [{"type": "text", "text": "Exact summary"}]}}})

    def test_checkpoint_is_acknowledged_after_terminal_event_and_exact_input_verification(self):
        self.begin()
        self.read_paginated()
        self.assertFalse(self.events)
        self.assertTrue(self.session.context_mutation_active)
        self.finish_checkpoint()
        self.assertTrue(self.events[-1]["result"]["contextReplaced"])
        self.assertFalse(self.session.context_mutation_active)
        self.assertFalse(self.control.pending)

    def test_native_compact_waits_for_current_thread_and_completion_receipt(self):
        self.control.dispatch({"operation": "native_compact", "controlId": "compact"})
        self.assertEqual(self.sent[-1]["method"], "thread/compact/start")
        self.reply({})
        self.assertFalse(self.events)
        self.assertFalse(self.control.event({"method": "turn/completed", "params": {"threadId": "sibling"}}))
        self.assertFalse(self.control.event({"method": "thread/tokenUsage/updated", "params": {"threadId": "parent",
            "tokenUsage": {"last": {"totalTokens": 321}, "modelContextWindow": 258400}}}))
        self.control.event({"method": "item/completed", "params": {"threadId": "parent",
                            "item": {"id": "boundary", "type": "contextCompaction"}}})
        self.control.event({"method": "turn/completed", "params": {"threadId": "parent", "turn": {"status": "completed"}}})
        self.assertTrue(self.events[-1]["result"]["compactionCompleted"])
        self.assertEqual(self.events[-1]["result"]["context"]["used"], 321)
        self.assertEqual(self.events[-1]["result"]["context"]["total"], 258400)
        self.assertFalse(self.control.targets)

    def test_live_claude_compact_preserves_focus_and_matches_the_user_message(self):
        self.owner.provider = "claude"
        self.owner.state["claude_session_id"] = "parent"
        self.control.dispatch({"operation": "native_compact", "controlId": "compact", "compactInstructions": "l'architettura"})
        sent = self.sent[-1]
        self.assertEqual(sent["message"]["content"], "/compact l'architettura")
        event = {"type": "result", "session_id": "parent", "local_command": "compact",
                 "result": "Already compact.", "is_error": False}
        self.assertFalse(self.control.event({**event, "user_message_uuid": "another-request"}))
        self.assertTrue(self.control.event({**event, "user_message_uuid": sent["uuid"]}))
        self.assertEqual(self.events[-1]["result"]["providerNotice"], "Already compact.")
        self.assertFalse(self.events[-1]["result"]["compactionCompleted"])

    def test_native_commands_refuse_history_deleted_by_another_window(self):
        from engine.project_layout import chat_file
        with tempfile.TemporaryDirectory() as root:
            self.session.scope = {"root": root, "chat_id": "chat-test"}
            path = chat_file(root, "chat-test")
            path.parent.mkdir(parents=True)
            path.write_text('{"messageDeletionVersion":"new-generation"}', encoding="utf-8")
            for operation in ("claude_slash", "native_compact"):
                with self.subTest(operation=operation):
                    self.begin(operation=operation)
                    result = self.events[-1]["result"]
                    self.assertFalse(result["ok"])
                    self.assertIn("Conversation history changed", result["detail"])
                    self.assertFalse(self.sent)

    def test_child_replacement_targets_only_its_thread_and_hides_internal_lifecycle(self):
        self.begin(agentId="child")
        self.read_paginated("child")
        self.assertTrue(all(request["params"]["threadId"] == "child" for request in self.sent))
        self.assertFalse(self.control.event({"method": "turn/completed", "params": {"threadId": "sibling"}}))
        self.finish_checkpoint("child")
        self.assertEqual(self.events[-1]["result"]["threadId"], "child")

    def test_uncaptured_checkpoint_is_never_success(self):
        self.begin(); self.read_paginated(); self.finish_checkpoint(exact=False)
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertTrue(self.events[-1]["result"]["contextChanged"])

    def test_native_read_error_does_not_mutate_history(self):
        self.begin(); self.reply(error={"message": "Native rejection"})
        self.assertEqual(len(self.sent), 1)
        self.assertFalse(self.events[-1]["result"]["ok"])

    def test_explicit_native_input_denial_stops_before_history_or_mutation(self):
        self.begin(agentId="child")
        self.reply({"thread": {"id": "child", "historyMode": "paginated",
                               "status": {"type": "idle"}, "canAcceptDirectInput": False}})
        self.assertEqual([request["method"] for request in self.sent], ["thread/read"])
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertIs(self.events[-1]["result"]["contextChanged"], False)
        self.assertFalse(self.session.context_mutation_active)

    def test_unknown_native_input_capability_does_not_mean_denied(self):
        self.begin()
        self.reply({"thread": {"id": "parent", "historyMode": "paginated",
                               "status": {"type": "idle"}, "canAcceptDirectInput": None}})
        self.assertEqual(self.sent[-1]["method"], "thread/turns/list")
        self.assertFalse(self.events)

    def test_running_child_and_running_parent_are_not_rewound(self):
        self.child.snapshot = lambda: {"nativeStatus": "running"}
        self.begin(agentId="child")
        self.session.completed = False
        self.begin()
        self.assertFalse(self.sent)
        self.assertTrue(all(not event["result"]["ok"] for event in self.events))

    def test_unsupported_provider_does_not_claim_a_saved_native_summary(self):
        for provider in ("claude", "qwen", "grok", "antigravity"):
            self.owner.provider = provider
            self.begin()
        self.assertFalse(self.sent)
        self.assertEqual(len(self.events), 4)

    def test_agy_unscoped_parent_does_not_lock_or_retire(self):
        self.owner.provider = "antigravity"
        self.owner.process.transport = "tui"
        self.begin(checkpointChat={"dismissedSubagents": ["child"]})
        self.assertFalse(self.sent)
        self.assertFalse(self.control.pending)
        self.assertFalse(self.control.targets)
        self.assertFalse(getattr(self.session, "context_mutation_active", False))
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertFalse(self.events[-1]["result"].get("contextChanged", False))
        self.assertIn("scoped native parent", self.events[-1]["result"]["detail"])

    def test_absent_or_wrong_thread_identity_never_resets(self):
        self.begin(); self.reply({"thread": {"id": "other"}})
        self.assertEqual(len(self.sent), 1)
        self.assertFalse(self.events[-1]["result"]["ok"])

    def test_checkpoint_tool_requests_are_refused(self):
        self.begin(); self.read_paginated()
        self.assertTrue(self.control.event({"id": "tool-call", "method": "item/tool/call",
            "params": {"threadId": "parent"}}))
        self.assertEqual(self.sent[-1]["id"], "tool-call")
        self.assertIn("cannot use tools", self.sent[-1]["error"]["message"])

    def test_missing_native_history_boundary_is_explicit(self):
        self.begin()
        self.reply({"thread": {"id": "parent", "historyMode": "paginated"}})
        self.reply({"data": []})
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertNotIn("thread/revert", [request["method"] for request in self.sent])

    def test_unverified_legacy_threads_are_rejected_before_any_mutation(self):
        self.begin()
        self.reply({"thread": {"id": "parent", "turns": [{"id": "one"}, {"id": "two"}]}})
        self.assertEqual(len(self.sent), 1)
        self.assertFalse(self.events[-1]["result"]["ok"])

    def test_same_target_cannot_be_replaced_twice_concurrently(self):
        self.begin(); self.begin()
        self.assertEqual(len(self.sent), 1)
        self.assertFalse(self.events[-1]["result"]["ok"])

    def test_host_commit_barrier_prevents_followups_before_the_summary_is_durable(self):
        self.begin(holdUntilCommit=True)
        self.read_paginated(); self.finish_checkpoint()
        self.assertTrue(self.session.context_mutation_active)
        self.assertEqual(self.events[-1]["result"]["contextToken"], "control")
        self.control.dispatch({"operation": "release", "contextToken": "control", "controlId": "release"})
        self.assertFalse(self.session.context_mutation_active)
        self.assertTrue(self.events[-1]["result"]["released"])
        self.assertFalse(self.control.prepared)

    def test_unrelated_terminal_event_never_acknowledges_the_checkpoint(self):
        self.begin(); self.read_paginated()
        self.start_checkpoint()
        self.reply({})
        self.control.event({"method": "turn/completed", "params": {
            "threadId": "parent", "turn": {"id": "old-turn", "status": "completed"}}})
        self.assertFalse(self.events)
        self.assertTrue(self.session.context_mutation_active)

    def test_missing_terminal_notification_times_out_but_retains_tool_lock(self):
        self.begin(); self.read_paginated()
        self.start_checkpoint(); self.reply({})
        item = self.control.checkpoints["parent"]
        with patch("engine.native_context_control.time.monotonic", return_value=item["started"] + 26):
            self.control.pump()
        self.assertTrue(self.events[-1]["result"]["deliveryUncertain"])
        self.assertTrue(self.session.context_mutation_active)
        self.assertTrue(self.control.event({"id": "late-tool", "method": "item/tool/call", "params": {"threadId": "parent"}}))
        self.assertIn("cannot use tools", self.sent[-1]["error"]["message"])
        self.control.event({"method": "turn/completed", "params": {
            "threadId": "parent", "turn": {"id": "checkpoint", "status": "interrupted"}}})
        self.assertTrue(self.session.context_mutation_active)
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.control.close()
        self.assertFalse(self.session.context_mutation_active)

    def test_pending_native_message_is_not_rewound(self):
        self.owner.pending = {"message": object()}
        self.begin()
        self.assertFalse(self.sent)
        self.assertFalse(self.events[-1]["result"]["ok"])

    def test_rejected_checkpoint_interrupt_keeps_tools_locked_until_terminal(self):
        self.begin(); self.read_paginated()
        self.start_checkpoint()
        self.reply(error={"message": "Cannot interrupt"})
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertTrue(self.session.context_mutation_active)
        self.control.close()
        self.assertFalse(self.session.context_mutation_active)

    def test_reset_followed_by_rejected_checkpoint_pauses_until_repaired(self):
        self.begin(); self.read_paginated()
        self.reply(error={"message": "Start refused"})
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.assertTrue(self.session.context_mutation_active)
        self.begin()
        self.reply({"thread": {"id": "parent", "historyMode": "paginated", "status": {"type": "idle"}}})
        self.reply({"data": []})
        self.finish_checkpoint()
        self.assertTrue(self.events[-1]["result"]["ok"])
        self.assertFalse(self.session.context_mutation_active)

    def test_failed_host_commit_never_releases_followups(self):
        self.begin(holdUntilCommit=True); self.read_paginated(); self.finish_checkpoint()
        self.control.dispatch({"operation": "abort", "contextToken": "control", "controlId": "abort"})
        self.assertTrue(self.session.context_mutation_active)
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.control.close()
        self.assertFalse(self.session.context_mutation_active)


if __name__ == "__main__":
    unittest.main()
