import unittest
from unittest.mock import Mock

from engine.qwen_acp_parent_context import QwenACPContextError, replace_parent_context


def replay(text=None, **extra):
    return {"updates": [] if text is None else [{"sessionUpdate": "user_message_chunk",
        "content": {"type": "text", "text": text}, "_meta": {"qwen.session.recordId": "native-id",
        "qwenTranscript": {"sourceRecordIds": ["native-id"]}}}], **extra}


class QwenACPParentContextTests(unittest.TestCase):
    def call(self, rpc, **kwargs):
        return replace_parent_context(rpc, session_id="native-session", cwd="/private/probe",
            checkpoint="checkpoint\nexact", parent_idle=lambda: True, barrier_active=lambda: True, **kwargs)

    def successful_rpc(self):
        return Mock(side_effect=[{"success": True, "targetTurnIndex": 0, "apiTruncateIndex": 1,
            "filesChanged": [], "filesFailed": []}, replay(), {"stopReason": "end_turn"}, replay("checkpoint\nexact")])

    def test_exact_checkpoint_receipt_and_conversation_only_rewind(self):
        rpc = self.successful_rpc()
        receipt = self.call(rpc)
        self.assertEqual(receipt.record_id, "native-id")
        self.assertEqual(receipt.checkpoint, "checkpoint\nexact")
        self.assertEqual(rpc.call_args_list[0].args, ("rewindSession", {
            "sessionId": "native-session", "targetTurnIndex": 0, "rewindFiles": False}))

    def test_missing_barrier_and_busy_parent_fail_before_mutation(self):
        for barrier, idle in ((False, True), (True, False)):
            rpc = Mock()
            with self.assertRaises(QwenACPContextError) as caught:
                replace_parent_context(rpc, session_id="s", cwd="/probe", checkpoint="x",
                    parent_idle=lambda: idle, barrier_active=lambda: barrier)
            self.assertFalse(caught.exception.context_changed)
            rpc.assert_not_called()

    def test_lost_rewind_receipt_requires_recovery(self):
        with self.assertRaises(QwenACPContextError) as caught:
            self.call(Mock(side_effect=TimeoutError("receipt missing")))
        self.assertTrue(caught.exception.context_changed)

    def test_native_failure_never_submits_checkpoint(self):
        rpc = Mock(return_value={"success": False})
        with self.assertRaises(QwenACPContextError):
            self.call(rpc)
        self.assertEqual(rpc.call_count, 1)

    def test_partial_replay_cannot_prove_empty_history(self):
        rpc = self.successful_rpc()
        results = list(rpc.side_effect)
        results[1] = replay(partial=True)
        rpc.side_effect = results
        with self.assertRaises(QwenACPContextError):
            self.call(rpc)
        self.assertEqual(rpc.call_count, 2)

    def test_old_history_prevents_checkpoint(self):
        rpc = self.successful_rpc()
        results = list(rpc.side_effect)
        results[1] = replay("old context")
        rpc.side_effect = results
        with self.assertRaises(QwenACPContextError):
            self.call(rpc)
        self.assertEqual(rpc.call_count, 2)

    def test_old_assistant_or_tool_history_also_prevents_checkpoint(self):
        for kind in ("agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"):
            with self.subTest(kind=kind):
                rpc = self.successful_rpc()
                results = list(rpc.side_effect)
                results[1] = {"updates": [{"sessionUpdate": kind}]}
                rpc.side_effect = results
                with self.assertRaises(QwenACPContextError):
                    self.call(rpc)
                self.assertEqual(rpc.call_count, 2)

    def test_exact_text_attributed_record_and_single_input_are_required(self):
        altered = replay("checkpoint\nexact")
        altered["updates"][0]["_meta"]["qwenTranscript"]["sourceRecordIds"] = ["another-id"]
        duplicated = replay("checkpoint\nexact")
        duplicated["updates"] *= 2
        for invalid in (replay("checkpoint exact"), replay("prefix checkpoint\nexact"), altered, duplicated,
                        replay("checkpoint\nexact", replayError="truncated")):
            with self.subTest(invalid=invalid):
                rpc = self.successful_rpc()
                results = list(rpc.side_effect)
                results[-1] = invalid
                rpc.side_effect = results
                with self.assertRaises(QwenACPContextError) as caught:
                    self.call(rpc)
                self.assertTrue(caught.exception.context_changed)

    def test_barrier_loss_stops_protocol_and_reports_changed_context(self):
        rpc = self.successful_rpc()
        barrier = Mock(side_effect=[True, True, False])
        with self.assertRaises(QwenACPContextError) as caught:
            replace_parent_context(rpc, session_id="s", cwd="/probe", checkpoint="x",
                parent_idle=lambda: True, barrier_active=barrier)
        self.assertTrue(caught.exception.context_changed)
        self.assertEqual(rpc.call_count, 1)

    def test_cancelled_checkpoint_never_claims_success(self):
        rpc = self.successful_rpc()
        results = list(rpc.side_effect)
        results[2] = {"stopReason": "cancelled"}
        rpc.side_effect = results
        with self.assertRaises(QwenACPContextError):
            self.call(rpc)
        self.assertEqual(rpc.call_count, 3)

    def test_file_rewind_is_not_accepted(self):
        rpc = self.successful_rpc()
        results = list(rpc.side_effect)
        results[0]["filesChanged"] = ["unwanted.txt"]
        rpc.side_effect = results
        with self.assertRaises(QwenACPContextError):
            self.call(rpc)
        self.assertEqual(rpc.call_count, 1)


if __name__ == "__main__":
    unittest.main()
