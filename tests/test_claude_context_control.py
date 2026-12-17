import types
import unittest
from unittest.mock import patch

from engine.native_context_control import NativeContextControl
from engine.subagent_scope import native_context_checkpoint_boundary


class ClaudeContextControlTests(unittest.TestCase):
    def setUp(self):
        self.sent, self.events = [], []
        self.owner = types.SimpleNamespace(provider="claude", pending={},
            state={"claude_session_id": "before"}, process=types.SimpleNamespace(send=self.sent.append),
            session=types.SimpleNamespace(completed=True, scope=None, event=self.events.append))
        self.control = NativeContextControl(self.owner)
        hint = patch("engine.providers._with_ask_hint", side_effect=lambda text, **_: text)
        hint.start()
        self.addCleanup(hint.stop)

    def begin(self, **extra):
        self.control.dispatch({"controlId": "test", "context": "SUMMARY", "reason": "compaction", **extra})

    def compact(self):
        self.control.dispatch({"operation": "native_compact", "controlId": "compact",
                               "compactInstructions": "keep the tests"})
        return {"type": "result", "session_id": "before", "user_message_uuid": self.sent[-1]["uuid"],
                "local_command": "compact", "is_error": False, "result": ""}

    def test_compact_needs_attributed_local_receipt_and_fresh_manual_boundary(self):
        result = self.compact()
        boundary = {"type": "system", "session_id": "before", "subtype": "compact_boundary", "uuid": "boundary",
                    "compact_metadata": {"trigger": "manual", "pre_tokens": 2392, "post_tokens": 830}}
        for extra in ({"historical": True}, {"isReplay": True}, {"parent_tool_use_id": "child"},
                      {"session_id": "another"}, {"compact_metadata": {"trigger": "auto"}}):
            self.assertFalse(self.control.event({**boundary, **extra}))
        self.assertTrue(self.control.event(boundary))
        self.assertFalse(self.control.event({**result, "user_message_uuid": "another"}))
        self.assertFalse(self.events)
        self.control.event({**result, "local_command": "other"})
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertFalse(self.events[-1]["result"]["compactionCompleted"])

        result = self.compact()
        self.control.event(boundary)
        self.owner.state["claude_refresh_context"] = lambda: {"used": 3057, "total": 1000000}
        self.control.event(result)
        snapshot = self.events[-1]["result"]["context"]
        self.assertEqual((snapshot["used"], snapshot["total"]), (3057, 1000000))
        self.assertEqual(snapshot["compactions"][0]["afterTokens"], 830)

    def test_compact_native_failure_can_precede_a_successful_empty_result(self):
        result = self.compact()
        self.control.event({"type": "assistant", "session_id": "before", "local_command_run": {"command": "compact"},
                            "local_command_outcome": {"kind": "failed"},
                            "message": {"content": [{"type": "text", "text": "No messages to compact"}]}})
        self.control.event(result)
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertEqual(self.events[-1]["result"]["detail"], "No messages to compact")

    def test_compact_result_with_no_success_flag_or_error_detail_fails(self):
        for flag in (None, True):
            self.control.event({**self.compact(), "is_error": flag})
            self.assertFalse(self.events[-1]["result"]["ok"])

    def clear(self):
        clear_id = self.sent[-1]["uuid"]
        self.control.event({"type": "conversation_reset", "trigger": "clear", "session_id": "before",
                            "new_conversation_id": "intermediate"})
        self.control.event({"type": "result", "local_command": "clear", "session_id": "after", "is_error": False,
                            "user_message_uuid": clear_id})

    def echo(self, **extra):
        self.control.event({"type": "user", "uuid": self.sent[-1]["uuid"], "session_id": "after", "isReplay": True,
                            "message": {"role": "user", "content": "SUMMARY"}, **extra})

    def finish(self):
        self.control.event({"type": "result", "session_id": "after", "is_error": False,
                            "user_message_uuid": self.control.checkpoints['/root']["inputId"]})

    def test_success_requires_reset_exact_echo_and_terminal_with_host_commit(self):
        self.begin(holdUntilCommit=True)
        self.assertEqual(self.sent[-1]["message"]["content"], "/clear")
        self.clear()
        self.assertEqual(self.sent[-1]["session_id"], "after")
        self.assertEqual(self.sent[-1]["message"]["content"], "SUMMARY")
        self.echo()
        self.assertEqual(self.sent[-1]["request"]["subtype"], "interrupt")
        self.assertFalse(self.events)
        self.finish()
        self.assertTrue(self.events[-1]["result"]["contextReplaced"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.assertEqual(self.owner.state["claude_session_id"], "after")
        self.control.dispatch({"operation": "release", "contextToken": "test", "controlId": "commit"})
        self.assertFalse(self.owner.session.context_mutation_active)

    def test_child_reset_or_running_parent_or_child_are_rejected_before_mutation(self):
        self.begin(agentId="child")
        self.owner.session.completed = False
        self.begin()
        self.owner.session.completed = True
        self.owner.state["subagents"] = types.SimpleNamespace(has_running=lambda: True)
        self.begin()
        self.assertFalse(self.sent)
        self.assertTrue(all(not e["result"]["ok"] for e in self.events))

    def test_wrong_reset_identity_cannot_acknowledge(self):
        self.begin()
        self.control.event({"type": "conversation_reset", "trigger": "clear", "session_id": "other"})
        self.control.event({"type": "result", "local_command": "clear", "session_id": "after",
                            "user_message_uuid": self.sent[-1]["uuid"]})
        self.assertFalse(self.events[-1]["result"]["ok"])

    def test_wrong_echo_does_not_release_barrier(self):
        self.begin(); self.clear()
        self.echo(uuid="other")
        self.finish()
        self.assertFalse(self.events)
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.close()

    def test_child_events_pass_through_and_checkpoint_tools_are_denied(self):
        self.begin()
        self.assertFalse(self.control.event({"type": "result", "parent_tool_use_id": "child", "is_error": False}))
        self.assertTrue(self.control.event({"type": "control_request", "request_id": "tool", "request": {"subtype": "can_use_tool"}}))
        self.assertEqual(self.sent[-1]["response"]["response"]["behavior"], "deny")
        scope = {"native_context_locked_ids": ["/root"]}
        self.assertIsNotNone(native_context_checkpoint_boundary(scope, {"session_id": "new"}))
        with patch("engine.subagent_scope.find_native_snapshot", return_value=None):
            self.assertIsNone(native_context_checkpoint_boundary(scope, {"session_id": "new", "agent_id": "child"}))

    def test_failure_after_reset_retains_recovery_barrier(self):
        self.begin(); self.clear(); self.echo()
        self.control.event({"type": "result", "session_id": "after", "is_error": True,
                            "user_message_uuid": self.control.checkpoints['/root']["inputId"]})
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.close()

    def test_failed_host_commit_does_not_release(self):
        self.begin(holdUntilCommit=True); self.clear(); self.echo(); self.finish()
        self.control.dispatch({"operation": "abort", "contextToken": "test", "controlId": "abort"})
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.close()

    def test_unrelated_terminal_cannot_confirm_clear_or_checkpoint(self):
        self.begin()
        original_id = self.sent[-1]["uuid"]
        self.control.event({"type": "conversation_reset", "trigger": "clear", "session_id": "before"})
        self.control.event({"type": "result", "local_command": "clear", "session_id": "other",
                            "user_message_uuid": "unrelated"})
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.owner.state["claude_session_id"], "before")
        self.control.event({"type": "result", "local_command": "clear", "session_id": "after",
                            "user_message_uuids": [original_id], "is_error": False})
        self.echo()
        for event in ({"user_message_uuid": "old-turn"}, {}):
            self.control.event({"type": "result", "session_id": "after", "is_error": False, **event})
            self.assertFalse(self.events)
            self.assertTrue(self.owner.session.context_mutation_active)
        self.finish()
        self.assertTrue(self.events[-1]["result"]["contextReplaced"])

    def test_duplicate_input_echo_does_not_send_multiple_interrupts(self):
        self.begin(); self.clear()
        checkpoint = dict(self.sent[-1])
        self.echo()
        self.control.event({"type": "user", "uuid": checkpoint["uuid"], "session_id": "after", "isReplay": True,
                            "message": {"role": "user", "content": "SUMMARY"}})
        self.assertEqual(sum(item.get("type") == "control_request" for item in self.sent), 1)

    def test_top_level_child_lifecycle_is_not_swallowed(self):
        self.begin()
        for subtype in ("task_started", "task_updated", "task_notification"):
            self.assertFalse(self.control.event({"type": "system", "subtype": subtype,
                                                "task_id": "child", "session_id": "before"}))

    def test_checkpoint_control_response_uses_native_request_schema(self):
        self.begin()
        self.control.event({"type": "control_request", "request_id": "form", "request": {"subtype": "elicitation"}})
        self.assertEqual(self.sent[-1]["response"]["response"], {"action": "decline"})
        self.control.event({"type": "control_request", "request_id": "unknown", "request": {"subtype": "unknown"}})
        self.assertEqual(self.sent[-1]["response"]["subtype"], "error")

    def test_rejected_interrupt_and_timeout_keep_lock_until_attributed_terminal(self):
        self.begin(); self.clear(); self.echo()
        item = self.control.checkpoints["/root"]
        self.control.event({"type": "control_response", "response": {
            "subtype": "error", "request_id": item["interruptId"], "error": "Cannot interrupt"}})
        self.assertFalse(self.events)
        self.assertTrue(self.owner.session.context_mutation_active)
        with patch("engine.native_context_control.time.monotonic", return_value=item["started"]+26):
            self.control.pump()
        self.assertTrue(self.events[-1]["result"]["deliveryUncertain"])
        self.finish()
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.close()
        self.assertFalse(self.owner.session.context_mutation_active)

    def test_duplicate_operation_preserves_prepared_transaction_and_tool_lock(self):
        self.begin(holdUntilCommit=True); self.clear(); self.echo(); self.finish()
        self.begin(controlId="other")
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertIn("test", self.control.prepared)
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.dispatch({"operation": "release", "contextToken": "test", "controlId": "commit"})
        self.assertFalse(self.owner.session.context_mutation_active)

    def test_terminal_without_explicit_success_requires_recovery(self):
        self.begin(); self.clear(); self.echo()
        self.control.event({"type": "result", "session_id": "after",
                            "user_message_uuid": self.control.checkpoints["/root"]["inputId"]})
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.control.close()


if __name__ == "__main__":
    unittest.main()
