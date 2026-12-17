"""AGY must never advertise permanent termination as a resumable Stop."""
from collections import deque
import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest

from engine.antigravity import apply_event, poll_children
from engine.native_subagent_control import NativeSubagentControl
from engine.stream import Transcript
from engine.subagents import SubagentHub


class Process:
    def __init__(self):
        self.sent = []

    def send(self, event):
        self.sent.append(event)


class Session:
    def __init__(self):
        self.results = []
        self.subagent_notifications = deque()
        self.request_id, self.payload, self.scope = "parent", {}, None

    def complete_subagent_control(self, item, result):
        self.results.append((item, result))


class AntigravityNativeStopTests(unittest.TestCase):
    def setUp(self):
        self.hub = SubagentHub()
        self.child = self.hub.ensure("native-child", title="Verifica assegnata", prompt="Original task")
        self.state = {"subagents": self.hub, "session_id": "parent", "_parent_idle": True}
        self.process, self.session = Process(), Session()
        self.control = NativeSubagentControl("antigravity", self.process, self.state, self.session)
        self.state["native_subagent_control"] = self.control
        self.transcript = Transcript(writer=lambda _: None)

    def dispatch(self, action="stop", **fields):
        self.control.dispatch({"controlId": "stop-1", "agentId": self.child.id,
                               "action": action, "sender": "user", **fields})

    def event(self, event):
        with contextlib.redirect_stdout(io.StringIO()):
            apply_event(self.transcript, event, self.state)

    def native_tool(self, name="terminate_agent", state="DONE", output="Subagent terminated", **fields):
        self.event({"event": "step_update", "step_update": {
            "conversation_id": "parent", "step_index": 1, "step_type": "tool", "state": state,
            "tool_info": {"name": name, "parameters": {"ConversationId": self.child.id},
                          "output": output, **fields}}})

    def metadata(self, status):
        self.event({"event": "step_update", "step_update": {
            "conversation_id": "parent", "step_index": 2,
            "subagent_info": {"subagents": [{"conversation_id": self.child.id, "status": status}]}}})

    def test_current_manage_subagents_receipt_is_permanent_and_requires_complete_ack(self):
        params = {"Action": "kill", "ConversationIds": [self.child.id]}
        receipt = "Successfully killed 1 subagent(s) and their descendants.\nKilled roles: Verifica assegnata"
        self.native_tool("manage_subagents", state="ACTIVE", output=receipt, parameters=params)
        self.assertFalse(getattr(self.child, "native_terminated", False))
        self.native_tool("manage_subagents", output=receipt, parameters=params)
        self.assertTrue(self.child.native_terminated)
        self.assertEqual(self.child.snapshot()["status"], "failed")
        self.dispatch("message", content="Resume")
        self.assertFalse(self.session.results[-1][1]["accepted"])

    def test_current_send_message_alias_records_real_recipient_and_message(self):
        from engine.subagent_capabilities import capability
        self.assertIn('send_message', capability('antigravity')['tools']['message'])
        self.native_tool('send_message', parameters={'Recipient': self.child.id, 'Message': 'Resume current UUID'},
                         output='Message sent successfully')
        self.assertIn('Resume current UUID', json.dumps(self.child.messages))
        self.assertEqual(self.child.id, 'native-child')

    def test_manage_subagents_list_failed_partial_and_mcp_receipts_do_not_terminate(self):
        for params, output, error in (
            ({"Action": "list"}, "Successfully killed 1 subagent(s) and their descendants.", None),
            ({"Action": "kill", "ConversationIds": [self.child.id]}, "", {"message": "Denied"}),
            ({"Action": "kill", "ConversationIds": [self.child.id, "other"]},
             "Successfully killed 1 subagent(s) and their descendants.", None),
        ):
            self.native_tool("manage_subagents", output=output, parameters=params, error=error)
            self.assertFalse(getattr(self.child, "native_terminated", False))
        self.native_tool("custom__manage_subagents", parameters={"Action": "kill", "ConversationIds": [self.child.id]},
            output="Successfully killed 1 subagent(s) and their descendants.")
        self.assertFalse(getattr(self.child, "native_terminated", False))

    def test_running_stop_refuses_immediately_without_native_writes_or_parent_request(self):
        before = self.child.snapshot()
        for sender in ("user", "parent"):
            with self.subTest(sender=sender):
                self.dispatch(sender=sender)
                self.control.pump()
                result = self.session.results[-1][1]
                self.assertFalse(result["accepted"])
                self.assertTrue(result["unsupported"])
                self.assertIn("permanently kills", result["error"])
                self.assertEqual(self.child.snapshot(), before)
                self.assertFalse(self.control.pending)
                self.assertFalse(self.process.sent)
                self.assertFalse(self.session.subagent_notifications)

    def test_idle_stop_is_noop_and_preserves_resolution_and_original_task(self):
        self.hub.complete(self.child.id, output="Finished answer")
        self.child.resolution = {"summary": "Verified result", "source": "llm", "resolvedAt": "2026-10-04T16:00:00Z", "previousStatus": "completed"}
        before = self.child.snapshot()
        self.dispatch()
        self.assertTrue(self.session.results[-1][1]["alreadyStopped"])
        self.assertEqual(self.child.snapshot(), before)
        self.assertFalse(self.process.sent)
        self.assertFalse(self.session.subagent_notifications)

    def test_failed_stop_leaves_same_native_child_available_for_real_message(self):
        self.dispatch()
        self.dispatch("message", content="Continue exact task", controlId="message-2")
        self.control.pump()
        self.assertEqual(len(self.session.subagent_notifications), 1)
        request = self.session.subagent_notifications[0]["message"]
        self.assertIn('"nativeAgentId": "native-child"', request)
        self.native_tool("send_message_to_agent", output={"success": True},
                         parameters={"ConversationId": self.child.id, "Message": "Continue exact task"})
        self.control.pump()
        self.assertTrue(self.session.results[-1][1]["accepted"])
        self.assertIs(self.hub.sessions["native-child"], self.child)
        self.assertEqual(self.child.input, "Original task")
        self.assertEqual(self.child.messages[-1]["content"], "Continue exact task")
        self.assertEqual(self.child.messages[-1]["sender"], "user")
        self.assertFalse(self.process.sent)

    def test_native_termination_receipt_is_permanent_failure_and_rejects_resume(self):
        self.native_tool(state="ACTIVE", output=None)
        self.assertEqual(self.child.status, "running")
        self.native_tool()
        self.assertEqual(self.child.snapshot()["status"], "failed")
        self.assertIn("permanently terminated", self.child.snapshot()["failureReason"])
        self.assertEqual(self.child.input, "Original task")
        self.dispatch("message", content="Resume")
        self.assertFalse(self.session.results[-1][1]["accepted"])
        self.assertIn("cannot be resumed", self.session.results[-1][1]["error"])
        self.assertFalse(self.session.subagent_notifications)

    def test_failed_or_absent_native_receipt_does_not_mark_terminated(self):
        for output in (None, {"success": False}, {"error": "No such child"}):
            with self.subTest(output=output):
                self.native_tool(output=output)
                self.assertFalse(getattr(self.child, "native_terminated", False))
                self.assertEqual(self.child.status, "running")
        self.native_tool(error={"message": "Denied"})
        self.assertEqual(self.child.status, "running")

    def test_killed_metadata_cannot_be_reopened_by_stale_completion(self):
        self.metadata("Killed")
        self.assertTrue(self.child.native_terminated)
        self.metadata("completed")
        self.event({"event": "result", "result": {
            "conversation_id": self.child.id, "status": "SUCCESS", "response": "Late response"}})
        self.assertEqual(self.child.snapshot()["status"], "failed")
        self.assertIn("cannot be resumed", self.child.snapshot()["failureReason"])
        self.dispatch()
        self.assertFalse(self.session.results[-1][1]["accepted"])

    def test_cancelled_metadata_does_not_claim_confirmed_resumable_stop(self):
        for status in ("cancelled", "canceled"):
            with self.subTest(status=status):
                self.metadata(status)
                self.assertEqual(self.child.snapshot()["status"], "failed")
                self.assertIn("resumability was not confirmed", self.child.snapshot()["failureReason"])

    def test_lifecycle_killed_is_permanent_and_late_idle_does_not_clear_it(self):
        with tempfile.TemporaryDirectory() as directory:
            private = Path(directory).resolve()
            lifecycle = private / "lifecycle.jsonl"
            environment = {"HOME": str(private), "YAAM_ANTIGRAVITY_LIFECYCLE_FILE": str(lifecycle)}
            lifecycle.write_text(json.dumps({"conversationId": self.child.id, "terminationReason": "killed"}) + "\n")
            poll_children(self.state, environment)
            with lifecycle.open("a") as stream:
                stream.write(json.dumps({"conversationId": self.child.id, "terminationReason": "model_stop", "fullyIdle": True}) + "\n")
            poll_children(self.state, environment)
            self.assertTrue(self.child.native_terminated)
            self.assertEqual(self.child.snapshot()["status"], "failed")

    def test_mcp_name_collision_never_becomes_native_termination(self):
        self.native_tool(name="custom__terminate_agent")
        self.assertEqual(self.child.status, "running")
        self.assertFalse(getattr(self.child, "native_terminated", False))


if __name__ == "__main__":
    unittest.main()
