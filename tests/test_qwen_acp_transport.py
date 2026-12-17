import unittest
from unittest.mock import Mock

from engine.qwen_acp_transport import QwenACPProcess, acp_argv


class QwenACPTransportTests(unittest.TestCase):
    def setUp(self):
        self.native = Mock(cwd="/probe")
        self.process = QwenACPProcess(["qwen", "--approval-mode", "plan"], "/probe", 0, {}, process_factory=lambda *_: self.native)
        self.process.session_id = "parent"

    def permission(self, name="write_file", options=None, session="parent"):
        events = self.process._translate({"jsonrpc": "2.0", "id": 7, "method": "session/request_permission", "params": {
            "sessionId": session, "options": options or [{"kind": "allow_once", "optionId": "once"}],
            "toolCall": {"toolCallId": "native-tool", "rawInput": {"file_path": "a", "questions": [{"question": "choice"}]}, "_meta": {"toolName": name}}}})
        return events

    def test_native_argv_retains_permissions_model_hooks_and_mcp(self):
        args = ["qwen", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages",
            "--approval-mode", "plan", "--model", "same-model", "--mcp-config", "/private/mcp.json"]
        self.assertEqual(acp_argv(args), ["qwen", "--approval-mode", "plan", "--model", "same-model",
            "--mcp-config", "/private/mcp.json", "--acp"])

    def test_permission_never_selects_mode_change(self):
        events = self.permission(options=[{"kind": "allow_once", "optionId": "proceed_and_switch_to_default"}])
        self.process.send({"type": "control_response", "response": {"subtype": "success",
            "request_id": events[0]["request_id"], "response": {"behavior": "allow"}}})
        self.assertEqual(self.native.send.call_args.args[0]["result"]["outcome"], {"outcome": "cancelled"})

    def test_question_answers_use_native_acp_answer_field(self):
        event = self.permission("ask_user_question")[0]
        self.process.send({"type": "control_response", "response": {"subtype": "success", "request_id": event["request_id"],
            "response": {"behavior": "allow", "updatedInput": {"answers": {"choice": "yes"}}}}})
        self.assertEqual(self.native.send.call_args.args[0]["result"]["answers"], {"0": "yes"})

    def test_wrong_session_permission_and_unknown_requests_fail_closed(self):
        self.assertEqual(self.permission(session="other"), [])
        self.assertEqual(self.native.send.call_args.args[0]["result"]["outcome"], {"outcome": "cancelled"})
        self.process._translate({"jsonrpc": "2.0", "id": 9, "method": "unknown/host/action"})
        self.assertEqual(self.native.send.call_args.args[0]["error"]["code"], -32601)

    def test_empty_tool_arguments_still_publish_native_tool_identity(self):
        output = self.process._translate({"method": "session/update", "params": {"sessionId": "parent", "update": {
            "sessionUpdate": "tool_call_update", "toolCallId": "native-tool", "status": "in_progress",
            "rawInput": {}, "_meta": {"toolName": "mcp__YAAM_task_chat_sys__list_tasks"}}}})
        self.assertEqual(output[0]["message"]["content"][0]["input"], {})
        self.assertEqual(output[0]["message"]["content"][0]["id"], "native-tool")

    def test_readiness_first_registers_assignment_before_binding_native_child(self):
        update = {"sessionUpdate": "tool_call_update", "toolCallId": "spawn", "status": "in_progress",
            "rawInput": {"subagent_type": "general-purpose", "description": "Clock"},
            "_meta": {"toolName": "agent", "subagentSessionReady": True}}
        event = {"method": "session/update", "params": {"sessionId": "parent", "update": update}}
        output = self.process._translate(event)
        self.assertEqual(output[0]["message"]["content"][0]["type"], "tool_use")
        self.assertEqual(output[1]["subtype"], "qwen_child_ready")
        self.assertEqual(output[1]["data"]["tool_use_id"], "spawn")
        self.assertEqual(self.process._translate(event), [])

    def test_pending_readiness_is_retained_until_native_arguments_are_registered(self):
        self.process._translate({"method": "session/update", "params": {"sessionId": "parent", "update": {
            "sessionUpdate": "tool_call", "toolCallId": "spawn", "status": "pending",
            "_meta": {"toolName": "agent", "subagentSessionReady": True}}}})
        output = self.process._translate({"method": "session/update", "params": {"sessionId": "parent", "update": {
            "sessionUpdate": "tool_call_update", "toolCallId": "spawn", "status": "in_progress",
            "rawInput": {"subagent_type": "general-purpose"}}}})
        self.assertEqual([row["type"] for row in output], ["assistant", "system"])
        self.assertEqual(output[-1]["subtype"], "qwen_child_ready")

    def test_raw_context_rpc_receipt_is_not_projected_or_acknowledged_early(self):
        request = {"jsonrpc": "2.0", "id": "context", "method": "rewindSession", "params": {"sessionId": "parent"}}
        self.process.send(request)
        self.native.send.assert_called_once_with(request)
        self.assertFalse(self.process.output)
        response = {"jsonrpc": "2.0", "id": "context", "result": {"success": True}}
        self.assertEqual(self.process._translate(response), [response])

    def test_interrupt_waits_for_native_receipt(self):
        self.process.send({"type": "control_request", "request_id": "interrupt", "request": {"subtype": "interrupt"}})
        native_request = self.native.send.call_args.args[0]
        self.assertEqual(native_request["method"], "session/cancel")
        self.assertFalse(self.process.output)
        response = self.process._translate({"jsonrpc": "2.0", "id": native_request["id"], "result": {}})
        self.assertEqual(response[0]["response"]["request_id"], "interrupt")

    def test_autonomous_turn_admission_is_deferred_and_cannot_finalize_user_prompt(self):
        self.process.send({"type": "user", "session_id": "parent", "message": {"content": "user turn"}})
        prompt_id = self.native.send.call_args.args[0]["id"]
        self.assertEqual(self.process._translate({"id": 91, "method": "_qwencode/start_turn",
            "params": {"sessionId": "parent", "source": "background_notification"}}), [])
        self.assertEqual(self.native.send.call_args.args[0]["result"], {"accepted": False})
        terminal = {"method": "_qwencode/end_turn", "params": {"sessionId": "parent", "reason": "end_turn"}}
        self.assertEqual(self.process._translate(terminal), [])
        actual = self.process._translate({"id": prompt_id, "result": {"stopReason": "end_turn"}})
        self.assertEqual(len(actual), 1)
        self.assertEqual(actual[0]["type"], "result")
        self.assertEqual(self.process._translate(terminal), [])
        self.assertFalse(any(row.get("type") == "result" for row in self.process._translate(
            {"id": prompt_id, "result": {"stopReason": "end_turn"}})))

    def test_only_native_task_completion_source_publishes_lifecycle_terminal(self):
        for source, count in (("background_task_completed", 1), ("background_notification_response", 0)):
            events = self.process._translate({"method": "session/update", "params": {"sessionId": "parent", "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "answer"},
                "_meta": {"source": source, "backgroundTask": {"taskId": "child", "status": "completed"}}}}})
            self.assertEqual(sum(row.get("subtype") == "task_notification" for row in events), count)

    def test_hook_diagnostic_does_not_publish_authentication_capabilities(self):
        token = "yq1." + "a" * 64 + "." + "b" * 64
        events = self.process._translate({"method": "session/update", "params": {"sessionId": "parent", "update": {
            "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": token + " _yaam_challenge_ticket"}}}})
        self.assertNotIn(token, str(events))
        self.assertNotIn("_yaam_challenge_ticket", str(events))
        self.assertNotIn(token, self.process.answer)

    def test_native_hook_denial_notice_stays_out_of_the_answer(self):
        from engine.qwen import apply_qwen_event
        from engine.stream import Transcript
        def update(value):
            return self.process._translate({"method": "session/update", "params": {"sessionId": "parent", "update": value}})
        reason = "YAAM blocked this: this chat may not read ~/kb/Secret.md."
        output = update({"sessionUpdate": "tool_call", "toolCallId": "call-1", "status": "pending", "rawInput": {},
                         "_meta": {"toolName": "read_file"}})
        output += update({"sessionUpdate": "tool_call_update", "toolCallId": "call-1", "status": "in_progress",
                          "rawInput": {"absolute_path": "/private/kb/Secret.md"}, "_meta": {"toolName": "read_file"}})
        # Qwen sends the denial as a host message and as the tool's result.
        self.assertEqual(update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text",
            "text": "✗ **PreToolUse blocked**: read_file - " + reason}}), [])
        output += update({"sessionUpdate": "tool_call_update", "toolCallId": "call-1", "status": "failed",
                          "content": [{"type": "content", "content": {"type": "text", "text": reason}}]})
        # Once settled, or for a tool that was never announced, it is model text.
        quoted = "✗ **PreToolUse blocked**: read_file - quoted by the model. "
        unknown = "✗ **PreToolUse blocked**: other_tool - not a pending call."
        for text in (quoted, unknown):
            output += update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}})
        transcript, state = Transcript(), {}
        for event in output + [self.process._result("end_turn")]:
            apply_qwen_event(transcript, event, state)
        self.assertEqual(transcript.answer_text(), quoted + unknown)
        self.assertEqual(self.process.answer, quoted + unknown)
        error = transcript.text().split("<<<YAAM_TOOL:Error · read_file>>>", 1)[1].split("<<<END_YAAM_TOOL>>>", 1)[0]
        self.assertIn(reason, error)
        self.assertEqual(transcript.text().count("PreToolUse blocked"), 2)

    def test_native_mode_mismatch_fails_initialization(self):
        self.process.pending["new"] = ("new", "host-init")
        response = self.process._translate({"id": "new", "result": {"sessionId": "parent", "modes": {"currentModeId": "yolo"}}})
        self.assertEqual(response[0]["response"]["subtype"], "error")
        self.assertFalse(any(row.get("subtype") == "init" for row in response))

    def test_stream_chunks_render_once_without_fragment_boundaries_or_final_replay(self):
        from engine.qwen import apply_qwen_event
        from engine.stream import Transcript
        transcript, state = Transcript(), {}
        output = []
        for text in ("Hel", "lo", " world"):
            output.extend(self.process._translate({"method": "session/update", "params": {"sessionId": "parent", "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}}}))
        output.append(self.process._result("end_turn"))
        for event in output:
            apply_qwen_event(transcript, event, state)
        self.assertEqual(transcript.answer_text(), "Hello world")
        self.assertEqual(len({row["message"]["id"] for row in output if row["type"] == "assistant"}), 1)

    def test_denied_tool_does_not_select_native_approval_option(self):
        event = self.permission()[0]
        self.process.send({"type": "control_response", "response": {"subtype": "success", "request_id": event["request_id"],
            "response": {"behavior": "deny"}}})
        self.assertEqual(self.native.send.call_args.args[0]["result"], {"outcome": {"outcome": "cancelled"}})


if __name__ == "__main__":
    unittest.main()
