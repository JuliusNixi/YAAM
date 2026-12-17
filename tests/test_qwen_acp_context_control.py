import types
import unittest
from unittest.mock import patch

from engine.native_context_control import NativeContextControl
from tests.test_qwen_acp_parent_context import replay


class QwenACPContextControlTests(unittest.TestCase):
    def setUp(self):
        self.sent, self.events = [], []
        self.owner = types.SimpleNamespace(provider="qwen", pending={}, state={"session_id": "same-native-parent",
            "qwen_context": {"transport": "acp", "cwd": "/probe"},
            "subagents": types.SimpleNamespace(sessions={"existing-child": object()}, has_running=lambda: True)},
            process=types.SimpleNamespace(send=self.sent.append),
            session=types.SimpleNamespace(completed=True, scope=None, event=self.events.append))
        self.control = NativeContextControl(self.owner)
        hint = patch("engine.providers._with_ask_hint", side_effect=lambda text, **_: text)
        hint.start(); self.addCleanup(hint.stop)
        self.addCleanup(self.control.close)

    def begin(self):
        self.control.dispatch({"controlId": "reset", "context": "exact α\ncheckpoint", "reason": "compaction", "holdUntilCommit": True})

    def receipt(self, result=None, error=None):
        request = self.sent[-1]
        self.assertTrue(self.control.event({"jsonrpc": "2.0", "id": request["id"],
            **({"error": error} if error else {"result": result})}))

    def rewind(self):
        self.receipt({"success": True, "targetTurnIndex": 0, "apiTruncateIndex": 1, "filesChanged": [], "filesFailed": []})
        self.receipt(replay())

    def test_running_child_survives_and_checkpoint_stays_locked_until_commit(self):
        self.begin()
        self.assertEqual(self.sent[-1]["params"], {"sessionId": "same-native-parent", "targetTurnIndex": 0, "rewindFiles": False})
        self.rewind()
        self.receipt({"stopReason": "end_turn"})
        self.receipt(replay("exact α\ncheckpoint"))
        self.assertTrue(self.events[-1]["result"]["contextReplaced"])
        self.assertEqual(self.events[-1]["result"]["nativeRecordId"], "native-id")
        self.assertTrue(self.owner.session.context_mutation_active)
        self.assertEqual(list(self.owner.state["subagents"].sessions), ["existing-child"])
        self.assertEqual(self.owner.state["session_id"], "same-native-parent")
        self.control.dispatch({"controlId": "commit", "operation": "release", "contextToken": "reset"})
        self.assertFalse(self.owner.session.context_mutation_active)

    def test_host_cancelled_checkpoint_requires_exact_native_replay(self):
        self.begin(); self.rewind()
        prompt_id = self.sent[-1]["id"]
        self.assertTrue(self.control.event({"type": "assistant", "message": {"content": "stop here"}}))
        self.assertEqual(self.sent[-1]["method"], "session/cancel")
        self.control.event({"id": prompt_id, "result": {"stopReason": "cancelled"}})
        self.receipt(replay("different"))
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.assertTrue(self.owner.session.context_mutation_active)

    def test_native_busy_receipt_proves_no_mutation_and_unlocks(self):
        self.begin()
        self.receipt(error={"code": -32602, "data": {"errorKind": "session_busy"}, "message": "busy"})
        self.assertFalse(self.events[-1]["result"].get("contextChanged", False))
        self.assertFalse(self.owner.session.context_mutation_active)

    def test_checkpoint_denies_tools_but_passes_child_terminals(self):
        self.begin()
        self.assertFalse(self.control.event({"type": "system", "subtype": "task_notification"}))
        self.assertTrue(self.control.event({"type": "control_request", "request_id": "permission"}))
        self.assertEqual(self.sent[-1]["response"]["response"]["behavior"], "deny")

    def test_busy_native_retry_cannot_unlock_a_previous_uncertain_mutation(self):
        self.begin()
        self.receipt(error={"code": -32603, "message": "receipt lost"})
        self.assertTrue(self.owner.session.context_mutation_active)
        self.begin()
        self.receipt(error={"code": -32602, "data": {"errorKind": "session_busy"}, "message": "busy"})
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.assertTrue(self.owner.session.context_mutation_active)

    def test_malformed_native_replay_enters_recovery_without_exceptions(self):
        variants = [[], "wrong", 7, None, True]
        for field in ("content", "_meta", "qwenTranscript"):
            for value in variants:
                with self.subTest(field=field, value=value):
                    self.control.close()
                    self.control = NativeContextControl(self.owner)
                    self.begin(); self.rewind()
                    self.receipt({"stopReason": "end_turn"})
                    malformed = replay("exact α\ncheckpoint")
                    chunk = malformed["updates"][0]
                    if field == "qwenTranscript":
                        chunk["_meta"][field] = value
                    else:
                        chunk[field] = value
                    self.receipt(malformed)
                    self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
                    self.assertTrue(self.owner.session.context_mutation_active)
                    self.assertFalse(self.control.pending)
        self.control.close()

    def test_malformed_rewind_receipt_and_error_metadata_fail_closed(self):
        for value in (["wrong"], "wrong", 3):
            with self.subTest(result=value):
                self.control.close()
                self.control = NativeContextControl(self.owner)
                self.begin(); self.receipt(value)
                self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
                self.assertTrue(self.owner.session.context_mutation_active)
        self.control.close()
        self.control = NativeContextControl(self.owner)
        self.begin(); self.receipt(error={"code": -32602, "data": ["session_busy"]})
        self.assertTrue(self.events[-1]["result"]["recoveryRequired"])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.control.close()


if __name__ == "__main__":
    unittest.main()
