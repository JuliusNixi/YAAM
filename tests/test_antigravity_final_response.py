"""A successful native turn must deliver the answer before YAAM reports completion."""
import queue
import threading
import unittest
from types import SimpleNamespace

from engine import runtime
from engine.chat_task_mcp import TaskBridge
from engine.live_chat import LiveChatSession
from engine.live_provider import next_idle
from engine.antigravity import _note_root_step, apply_event
from engine.stream import Transcript


class FinalResponseTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.addCleanup(runtime.reset)
        self.events = []
        transport = SimpleNamespace(closed=threading.Event(), messages=queue.Queue())
        self.session = LiveChatSession(
            {"requestId": "one", "provider": "antigravity"}, transport, self.events.append, None)
        self.session.wait_followup = lambda **kwargs: None
        self.session.task_bridge = TaskBridge([], start_server=False)

    def idle(self, result=None, state=None):
        return next_idle(self.session, result or {
            "code": 0, "stdout": "tool output", "output": "", "contextAnswer": ""},
            object(), state=state or {})

    def test_completed_tasks_without_answer_continue_in_the_same_request(self):
        task = self.session.task_bridge.create("Verifica il risultato")["task"]
        self.session.task_bridge.complete(task["id"])
        item = self.idle()
        self.assertIsNotNone(item)
        self.assertTrue(item["automatic"])
        self.assertEqual(item["requestId"], "one")
        self.assertIn("[YAAM final response]", item["message"])
        self.assertFalse(self.session.completed)
        self.assertFalse(any(e["type"] == "result" for e in self.events))
        self.idle({"code": 0, "stdout": "Fatto.", "output": "Fatto.", "contextAnswer": "Fatto."})
        self.assertTrue(self.session.last_result["ok"])
        self.assertEqual(self.session.last_result["stdout"], "tool output\n\nFatto.")
        self.assertEqual(self.session.last_result["output"], "Fatto.")
        self.assertEqual(sum(e["type"] == "result" for e in self.events), 1)

    def test_progress_and_preview_do_not_replace_the_final_answer(self):
        for result in (
            {"code": 0, "output": "Controllo.", "contextAnswer": ""},
            {"code": 0, "output": "File preview", "contextAnswer": "File preview"},
        ):
            with self.subTest(result=result):
                self.assertIsNotNone(self.idle(result, {"root_answer_after_tools": False}))

    def test_repeated_silence_is_bounded_and_is_not_success(self):
        self.assertIsNotNone(self.idle())
        self.assertIsNotNone(self.idle())
        result = {"code": 0, "stdout": "tool output", "output": "", "contextAnswer": ""}
        self.assertIsNone(self.idle(result))
        self.session.finish(result)
        self.assertFalse(self.session.last_result["ok"])
        self.assertIn("final response", self.session.last_result["errorKey"])
        self.assertEqual(self.session.last_result["stdout"].count("tool output"), 3)

    def test_wait_for_user_still_needs_a_visible_question(self):
        self.session.task_bridge.wait_for_user("Serve una scelta")
        self.assertIsNotNone(self.idle())
        self.assertEqual(self.session.task_bridge.awaiting_user, "Serve una scelta")
        self.idle({"code": 0, "output": "Quale formato?", "contextAnswer": "Quale formato?"})
        self.assertTrue(self.session.last_result["ok"])

    def test_open_work_continues_before_requesting_a_report(self):
        self.session.task_bridge.create("Termina il lavoro")
        item = self.idle()
        self.assertIn("[YAAM open tasks]", item["message"])
        self.assertNotIn("[YAAM final response]", item["message"])

    def test_answer_already_delivered_is_not_requested_twice(self):
        self.assertIsNone(self.idle({"code": 0, "output": "Fatto.", "contextAnswer": "Fatto."}))
        self.assertTrue(self.session.last_result["ok"])

    def test_failures_cancellation_other_providers_and_maintenance_do_not_retry(self):
        for field, value in (("closed", True), ("typing_hints", True), ("context_mutation_active", True)):
            setattr(self.session, field, value)
            self.assertIsNone(self.session.response_continuation({"code": 0}, {}))
            setattr(self.session, field, False)
        for result in ({"code": 1}, {"code": -1}, {"code": 0, "cancelled": True}):
            self.assertIsNone(self.session.response_continuation(result, {}))
        self.session.payload["provider"] = "openai"
        self.assertIsNone(self.session.response_continuation({"code": 0}, {}))
        self.session.payload["provider"] = "antigravity"
        runtime.request_cancel()
        self.assertIsNone(self.session.response_continuation({"code": 0}, {}))

    def test_user_followup_and_running_child_take_precedence(self):
        self.session.interactions.messages.put({"type": "followup"})
        self.assertIsNone(self.session.response_continuation({"code": 0}, {}))
        self.session.interactions.messages.get_nowait()
        hub = SimpleNamespace(has_running=lambda: True)
        self.assertIsNone(self.session.response_continuation({"code": 0}, {"subagents": hub}))
        hub = SimpleNamespace(has_running=lambda: False, has_unresolved=lambda: True)
        self.assertIsNone(self.session.response_continuation({"code": 0}, {"subagents": hub}))

    def test_new_user_message_resets_only_its_reporting_budget(self):
        self.assertIsNotNone(self.idle())
        self.assertIsNotNone(self.idle())
        self.session.begin_user_message()
        self.assertIsNotNone(self.idle())


class NativeAnswerTrackingTests(unittest.TestCase):
    def test_tools_invalidate_progress_but_a_final_native_answer_survives_done(self):
        state = {}
        _note_root_step(state, {"step_type": "agent_response", "text_delta": "Controllo.", "state": "ACTIVE"})
        self.assertTrue(state["root_answer_after_tools"])
        _note_root_step(state, {"step_type": "tool", "state": "DONE"})
        self.assertFalse(state["root_answer_after_tools"])
        _note_root_step(state, {"step_type": "thinking", "text_delta": "done", "state": "DONE"})
        self.assertFalse(state["root_answer_after_tools"])
        _note_root_step(state, {"step_type": "agent_response", "text_delta": "Fatto.", "state": "ACTIVE"})
        _note_root_step(state, {"step_type": "agent_response", "state": "DONE"})
        self.assertTrue(state["root_answer_after_tools"])

    def test_result_only_answer_is_counted_but_repeated_progress_is_not(self):
        for previous, response, expected in (("", "Fatto.", True), ("Controllo.", "Controllo.", False),
                                             ("Controllo.", "Controllo.Fatto.", True), ("", "  ", False)):
            with self.subTest(previous=previous, response=response):
                state = {"session_id": "root", "streamed_answer": previous, "root_answer_after_tools": False}
                transcript = Transcript(writer=lambda _: None)
                apply_event(transcript, {"event": "result", "result": {
                    "conversation_id": "root", "status": "SUCCESS", "response": response}}, state)
                self.assertEqual(state["root_answer_after_tools"], expected)

    def test_task_completion_prompts_for_report_only_when_no_actionable_work_remains(self):
        bridge = TaskBridge([], start_server=False)
        one = bridge.create("Primo")["task"]
        two = bridge.create("Secondo")["task"]
        self.assertNotIn("nextStep", bridge.complete(one["id"]))
        self.assertIn("ordinary final", bridge.complete(two["id"])["nextStep"])


if __name__ == "__main__":
    unittest.main()
