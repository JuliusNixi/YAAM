"""Original assignments must come from verified provider payloads, never summaries."""
import json
import tempfile
import unittest
from pathlib import Path

from engine.codex_permissions import CodexProtocol
from engine.context import ContextTracker
from engine.native_subagent_control import NativeSubagentControl
from engine.stream import Transcript
from engine.subagents import SubagentHub, spawn_fields
from engine.subagent_store import conversation, folder, save_native


class CodexAssignmentTests(unittest.TestCase):
    def setUp(self):
        self.protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
        self.protocol.thread_id = "parent"
        self.hub = self.protocol.state["subagents"] = SubagentHub()

    def raw(self, thread, item):
        self.protocol.notification("rawResponseItem/completed", {"threadId": thread, "item": item})

    def child(self, ident="child", task="task", call="spawn"):
        self.raw("parent", {"type": "function_call", "namespace": "collaboration", "name": "spawn_agent",
                            "call_id": call, "arguments": json.dumps({"task_name": task, "fork_turns": "none"})})
        self.protocol.notification("item/completed", {"threadId": "parent", "item": {
            "type": "subAgentActivity", "id": call, "agentThreadId": ident,
            "agentPath": "/root/" + task, "kind": "started"}})
        return self.hub.sessions[ident]

    def assignment(self, text="Read exact input.\n  Keep spaces.\n", task="task", encrypted=False):
        # Synthetic protocol fixture with the shape observed in the real smoke.
        return {"type": "agent_message", "id": "native-message-" + task, "author": "/root",
                "recipient": "/root/" + task, "content": [
                    {"type": "input_text", "text": "Message Type: NEW_TASK\nTask name: /root/" + task + "\nSender: /root\nPayload:\n"},
                    {"type": "encrypted_content", "encrypted_content": "synthetic-ciphertext"} if encrypted else
                    {"type": "input_text", "text": text}]}

    def test_readable_original_is_exact_once_and_keeps_terminal_resolution(self):
        child = self.child()
        self.hub.complete(child.id, output="Done")
        child.resolution = {"summary": "Verified", "source": "llm", "resolvedAt": "2026-10-04T16:00:00Z", "previousStatus": "completed"}
        original = self.assignment()
        self.raw(child.id, original)
        self.raw(child.id, original)
        self.assertEqual(child.original_input, original["content"][1]["text"])
        self.assertEqual(len(child.messages), 1)
        self.assertEqual(child.messages[0]["content"], child.original_input)
        self.assertEqual(child.snapshot()["status"], "completed")
        self.assertEqual(child.snapshot()["inputCapture"]["toolCallId"], "spawn")
        self.assertEqual(self.protocol.transcript.text(), "")

    def test_encrypted_original_stays_unavailable_even_after_a_followup_or_summary(self):
        child = self.child()
        child.task_summary = "A later summary is not the assignment"
        original = self.assignment(encrypted=True)
        self.raw(child.id, original)
        self.protocol.notification("item/completed", {"threadId": child.id, "item": {
            "type": "userMessage", "id": "followup", "content": [{"type": "text", "text": "Later input"}]}})
        self.assertEqual(child.input, "")
        self.assertEqual(child.original_input, "")
        self.assertEqual(child.messages[0]["content"], "Later input")
        self.assertEqual(child.snapshot()["inputCapture"]["availability"], "encrypted")
        self.assertEqual(child.original_assignment, original)
        self.assertNotIn("synthetic-ciphertext", json.dumps(child.snapshot()))
        self.assertEqual(spawn_fields("spawn_agent", {"taskSummary": child.task_summary})["input"], "")

    def test_no_partial_original_when_any_content_part_is_opaque(self):
        child = self.child()
        original = self.assignment(encrypted=True)
        original["content"].append({"type": "input_text", "text": "Only a readable suffix"})
        self.raw(child.id, original)
        self.assertEqual(child.input, "")
        self.assertFalse(child.messages)

    def test_exact_native_call_and_path_are_required_and_concurrent_children_do_not_swap(self):
        left = self.child("left", "left", "call-left")
        right = self.child("right", "right", "call-right")
        self.raw("right", self.assignment("Right original", "right"))
        self.raw("left", self.assignment("Wrong recipient", "right"))
        self.assertFalse(getattr(left, "input_capture", None))
        self.raw("left", self.assignment("Left original", "left"))
        self.assertEqual((left.input, right.input), ("Left original", "Right original"))
        self.assertEqual(left.input_capture["toolCallId"], "call-left")
        unknown = self.hub.ensure("unknown")
        self.hub.alias("unknown", "/root/task")
        self.raw("unknown", self.assignment())
        self.assertFalse(getattr(unknown, "input_capture", None))

    def test_parent_messages_developer_prompts_and_followup_envelopes_are_not_assignments(self):
        child = self.child()
        for item in (dict(self.assignment(), type="message", role="user"),
                     dict(self.assignment(), author="/root/sibling")):
            self.raw("child", item)
        followup = self.assignment()
        followup["content"][0]["text"] = followup["content"][0]["text"].replace("NEW_TASK", "MESSAGE")
        self.raw("child", followup)
        self.raw("parent", self.assignment())
        self.assertFalse(getattr(child, "input_capture", None))

    def test_original_envelope_persists_but_normal_reads_only_report_visibility(self):
        child = self.child()
        original = self.assignment(encrypted=True)
        self.raw(child.id, original)
        self.hub.complete(child.id, output="Confirmed output")
        with tempfile.TemporaryDirectory() as temporary:
            # Match build_chat_scope: macOS temporary roots may use /var aliases.
            scope = {"root": str(Path(temporary).resolve()), "chat_id": "own-parent"}
            record = child.snapshot()
            save_native(scope, record, child)
            self.assertEqual(conversation(scope, record)["inputCapture"]["availability"], "encrypted")
            value = conversation(scope, record, original=True)
            self.assertEqual(value["native"]["originalAssignment"], original)
            self.assertFalse(any(message.get("content") == child.task_summary and child.task_summary for message in value["messages"]))
            save_native(scope, {**record, "inputCapture": {"availability": "available"}})
            persisted = json.loads((folder(scope, record) / "native.json").read_text())
            self.assertEqual(persisted["inputCapture"]["availability"], "encrypted")
            self.assertEqual(persisted["originalAssignment"], original)

    def test_thread_read_followup_does_not_relabel_encrypted_initial_assignment(self):
        child = self.child()
        self.raw(child.id, self.assignment(encrypted=True))
        sent = []
        process = type("Process", (), {"send": lambda _self, event: sent.append(event)})()
        controller = NativeSubagentControl("openai", process, self.protocol.state, None)
        controller.read_child_context(child.id)
        controller.event({"id": sent[-1]["id"], "result": {"thread": {"turns": [{"items": [{
            "type": "userMessage", "id": "later", "content": [{"type": "text", "text": "Later parent message"}]}]}]}}})
        self.assertEqual(child.input, "")
        self.assertEqual(child.messages[0]["content"], "Later parent message")


if __name__ == "__main__":
    unittest.main()
