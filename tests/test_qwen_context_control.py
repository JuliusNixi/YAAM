import json
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch

from engine.native_context_control import NativeContextControl
from engine.qwen_context_control import CLEAR_RECEIPT, _record_path


class QwenContextControlTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="YAAM-qwen-context-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.sent, self.events, self.identities = [], [], []
        self.owner = types.SimpleNamespace(provider="qwen", pending={}, state={"session_id": "before"},
            process=types.SimpleNamespace(send=self.sent.append),
            session=types.SimpleNamespace(completed=True, scope=None, event=self.events.append))
        def identity(new, old):
            self.assertEqual(self.owner.state["session_id"], old)
            self.owner.state["session_id"] = new
            self.identities.append((old, new))
        self.owner.state["qwen_context"] = {"runtime_dir": str(self.root), "cwd": str(self.root), "set_session": identity}
        self.control = NativeContextControl(self.owner)
        hint = patch("engine.providers._with_ask_hint", side_effect=lambda text, **_: text)
        hint.start(); self.addCleanup(hint.stop)

    def begin(self, **extra):
        self.control.dispatch({"controlId": "test", "context": "SUMMARY α\nexact", "reason": "compaction", **extra})

    def clear(self, **extra):
        self.control.event({"type": "result", "subtype": "success", "session_id": "after", "is_error": False,
            "duration_api_ms": 0, "num_turns": 0, "result": CLEAR_RECEIPT, **extra})

    def record(self, **extra):
        path = _record_path(self.control, "after")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"type": "user", "provenance": "real_user", "parentUuid": None,
            "sessionId": "after", "cwd": str(self.root), "message": {"role": "user", "parts": [{"text": "SUMMARY α\nexact"}]}, **extra}) + "\n")
        return path

    def finish(self, **extra):
        self.control.event({"type": "result", "session_id": "after", "is_error": False, **extra})

    def test_exact_persistence_terminal_and_host_commit_are_all_required(self):
        self.begin(holdUntilCommit=True)
        self.assertEqual(self.sent[-1]["message"]["content"], "/clear")
        self.clear()
        self.assertEqual(self.identities, [("before", "after")])
        self.assertEqual(self.sent[-1]["session_id"], "after")
        self.record(); self.control.pump()
        self.assertEqual(self.sent[-1]["request"]["subtype"], "interrupt")
        self.assertFalse(self.events)
        self.control.event({"type": "control_response", "response": {"subtype": "success", "request_id": self.sent[-1]["request_id"]}})
        self.assertFalse(self.events)
        self.finish()
        self.assertTrue(self.events[-1]["result"]["contextReplaced"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.dispatch({"operation": "release", "contextToken": "test", "controlId": "commit"})
        self.assertFalse(self.owner.session.context_mutation_active)

    def test_any_existing_child_blocks_reset_even_completed_or_archived(self):
        self.owner.state["subagents"] = types.SimpleNamespace(sessions={"child": object()}, has_running=lambda: False)
        self.begin()
        self.assertFalse(self.sent)
        self.assertIn("discards existing native children", self.events[-1]["result"]["detail"])

    def test_child_context_and_active_parent_are_rejected_without_mutation(self):
        self.begin(agentId="child")
        self.owner.session.completed = False
        self.begin()
        self.assertFalse(self.sent)
        self.assertTrue(all(not event["result"]["ok"] for event in self.events))

    def test_plain_model_text_or_stale_result_cannot_prove_clear(self):
        self.begin()
        self.clear(session_id="before")
        self.assertFalse(self.identities)
        self.assertFalse(self.events)
        self.clear(num_turns=1)
        self.assertFalse(self.identities)
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])

    def test_wrong_session_terminal_never_releases_barrier(self):
        self.begin(); self.clear(); self.record()
        self.finish(session_id="before")
        self.assertFalse(self.events)
        self.finish()
        self.assertTrue(self.events[-1]["result"]["contextReplaced"])

    def test_native_host_interrupt_terminal_counts_only_with_own_acknowledgement(self):
        self.begin(); self.clear(); self.record(); self.control.pump()
        interrupt = self.sent[-1]["request_id"]
        self.control.event({"type": "control_response", "response": {"subtype": "success", "request_id": interrupt}})
        self.finish(is_error=True, subtype="error_during_execution", error={"message": "Operation cancelled."})
        self.assertTrue(self.events[-1]["result"]["contextReplaced"])

    def test_unattributed_cancellation_does_not_count_as_success(self):
        self.begin(); self.clear(); self.record(); self.control.pump()
        self.finish(is_error=True, subtype="error_during_execution", error={"message": "Operation cancelled."})
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])

    def test_missing_or_inexact_checkpoint_fails_closed_after_terminal(self):
        for data in (None, {"provenance": "tool_result"}, {"parentUuid": "old"}, {"sessionId": "wrong"},
                     {"message": {"role": "user", "parts": [{"text": "different"}]}}):
            with self.subTest(data=data):
                self.owner.state["session_id"] = "before"
                self.control = NativeContextControl(self.owner)
                path = _record_path(self.control, "after")
                if path.exists():
                    path.unlink()
                self.begin(); self.clear()
                if data is not None:
                    self.record(**data)
                self.finish()
                self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
                self.assertTrue(self.owner.session.context_mutation_active)
                self.control.close()

    def test_symlink_or_existing_new_session_is_not_accepted(self):
        self.begin()
        path = _record_path(self.control, "after")
        path.parent.mkdir(parents=True)
        target = self.root / "unrelated"
        target.write_text("{}\n")
        path.symlink_to(target)
        self.clear()
        self.assertFalse(self.identities)
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])

    def test_tools_denied_child_notifications_pass_through(self):
        self.begin()
        self.assertFalse(self.control.event({"type": "system", "subtype": "task_notification"}))
        self.assertFalse(self.control.event({"type": "result", "parent_tool_use_id": "child"}))
        self.control.event({"type": "control_request", "request_id": "tool", "request": {"subtype": "can_use_tool"}})
        self.assertEqual(self.sent[-1]["response"]["response"]["behavior"], "deny")

    def test_timeout_interrupt_rejection_and_host_abort_keep_lock(self):
        self.begin(holdUntilCommit=True); self.clear(); self.record(); self.control.pump()
        item = self.control.checkpoints["/root"]
        self.control.event({"type": "control_response", "response": {"subtype": "error", "request_id": item["interruptId"]}})
        self.assertFalse(self.events)
        with patch("engine.native_context_control.time.monotonic", return_value=item["started"] + 26):
            self.control.pump()
        self.assertTrue(self.events[-1]["result"]["deliveryUncertain"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.finish()
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.control.close()
        self.assertFalse(self.owner.session.context_mutation_active)

    def test_failed_host_commit_and_duplicate_do_not_unlock(self):
        self.begin(holdUntilCommit=True); self.clear(); self.record(); self.finish()
        self.begin(controlId="duplicate")
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.dispatch({"operation": "abort", "contextToken": "test", "controlId": "abort"})
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.close()

    def test_native_identity_replacement_checks_expected_binding(self):
        from engine import chat_isolation
        state = {"native_parent_agent_id": "before"}
        token = chat_isolation._ACTIVE.set(state)
        try:
            with self.assertRaises(Exception):
                chat_isolation.bind_native_parent_identity("after")
            with self.assertRaises(Exception):
                chat_isolation.replace_native_parent_identity("wrong", "after")
            self.assertEqual(state["native_parent_agent_id"], "before")
            chat_isolation.replace_native_parent_identity("before", "after")
            self.assertEqual(state["native_parent_agent_id"], "after")
        finally:
            chat_isolation._ACTIVE.reset(token)


if __name__ == "__main__":
    unittest.main()
