import unittest

from engine.stream import Transcript, _tool_call


class NativeMCPDisplayTests(unittest.TestCase):
    def test_transport_ticket_is_hidden_without_altering_native_arguments(self):
        payload = {"text": "Task visible", "_yaam_call_ticket": "opaque-ticket"}
        transcript = Transcript()
        _tool_call(transcript, {}, "call", "mcp__YAAM_task_chat_sys__create_task", payload)
        self.assertIn("Task visible", transcript.text())
        self.assertNotIn("opaque-ticket", transcript.text())
        self.assertNotIn("_yaam_call_ticket", transcript.text())
        self.assertEqual(payload["_yaam_call_ticket"], "opaque-ticket")

    def test_wrapped_grok_arguments_hide_only_the_transport_credential(self):
        transcript = Transcript()
        _tool_call(transcript, {}, "call", "use_tool", {
            "tool_name": "mcp__YAAM_task_chat_sys__create_task",
            "tool_input": '{"text":"Grok task", "_yaam_call_ticket":"opaque-ticket"}'})
        self.assertIn("Grok task", transcript.text())
        self.assertNotIn("opaque-ticket", transcript.text())

    def test_challenge_field_hidden_and_error_preserved_without_capability(self):
        from engine.qwen import apply_qwen_event
        payload={"text":"Visible task","_yaam_challenge_ticket":"yq1."+"a"*64+"."+"b"*64}
        transcript,state=Transcript(),{}
        _tool_call(transcript,state,"call","mcp__YAAM_task_chat_sys__create_task",payload)
        apply_qwen_event(transcript,{"type":"user","message":{"content":[{"type":"tool_result",
            "tool_use_id":"call","is_error":True,"content":"Real denial; YAAM_AUTH_CHALLENGE="+payload["_yaam_challenge_ticket"]}]}},state)
        self.assertIn("Visible task",transcript.text())
        self.assertIn("Real denial",transcript.text())
        self.assertNotIn("_yaam_challenge_ticket",transcript.text())
        self.assertNotIn(payload["_yaam_challenge_ticket"],transcript.text())


if __name__ == "__main__":
    unittest.main()
