"""Independent lifecycle regressions for native background activity."""
import unittest
from collections import deque

from engine.background_tasks import BackgroundTasks, begin_background_turn, has_background_tasks
from engine.codex_permissions import CodexProtocol
from engine.context import ContextTracker
from engine.stream import Transcript
from engine.live_provider import next_idle
from engine.subagents import bind_hub


class BackgroundActivityReviewTests(unittest.TestCase):
    def test_grok_background_launch_receipt_is_not_the_running_task_result(self):
        tracker = BackgroundTasks("grok")
        state = {"thread_id": "parent"}
        def update(kind, **fields):
            tracker.feed({"method": "_x.ai/session/update", "params": {
                "sessionId": "parent", "update": {"sessionUpdate": kind, **fields}}}, state)
        update("tool_call", toolCallId="launch", toolName="bash", status="in_progress")
        update("task_backgrounded", tool_call_id="launch", task_id="shell-task")
        update("tool_call_update", toolCallId="launch", status="completed")
        tracker.feed({"id": "first-prompt", "result": {"stopReason": "end_turn"}}, state)
        self.assertTrue(tracker.active(), "finishing the launch must retain the background shell")
        update("task_completed", task_snapshot={"task_id": "shell-task"}, will_wake=True)
        self.assertTrue(tracker.active(), "native completion still awaits the parent response")
        update("agent_message_chunk", content={"type": "text", "text": "Risultato ricevuto."})
        update("turn_completed")
        self.assertFalse(tracker.active())

    def test_codex_retired_turn_result_cannot_release_the_awakened_parent(self):
        protocol = CodexProtocol(Transcript(), ContextTracker("openai", "fixture"), None)
        protocol.thread_id = "root"
        protocol.state.update(thread_id="root", codex_thread_id="root")
        protocol.notification("turn/completed", {"threadId": "root", "turn": {
            "id": "old-turn", "status": "completed"}})
        protocol.retired_turn_ids.add("old-turn")
        protocol.completed = False
        protocol.notification("turn/started", {"threadId": "root", "turn": {"id": "new-turn"}})
        self.assertTrue(has_background_tasks(protocol.state))
        protocol.notification("turn/completed", {"threadId": "root", "turn": {
            "id": "old-turn", "status": "completed"}})
        self.assertFalse(protocol.completed)
        self.assertTrue(has_background_tasks(protocol.state), "a retired result is irrelevant to the active response")
        protocol.notification("turn/completed", {"threadId": "root", "turn": {
            "id": "new-turn", "status": "completed"}})
        self.assertFalse(has_background_tasks(protocol.state))

    def test_claude_shell_notification_before_initial_result_does_not_prove_delivery(self):
        tracker = BackgroundTasks("claude")
        state = {}
        tracker.feed({"type": "system", "subtype": "task_started", "task_id": "shell",
                      "task_type": "local_bash"}, state)
        tracker.feed({"type": "system", "subtype": "task_notification", "task_id": "shell",
                      "status": "completed"}, state)
        tracker.feed({"type": "result", "is_error": False, "result": "Ho avviato il comando."}, state)
        self.assertTrue(tracker.active(), "the initial result may precede the model's notification response")
        tracker.feed({"type": "assistant", "message": {"content": [
            {"type": "text", "text": "Ora ho ricevuto il risultato."}]}}, state)
        tracker.feed({"type": "result", "is_error": False, "result": "Risultato ricevuto."}, state)
        self.assertFalse(tracker.active())

    def test_antigravity_done_launch_with_background_command_id_retains_task(self):
        tracker = BackgroundTasks("antigravity")
        state = {"session_id": "parent"}
        tracker.feed({"event": "step_update", "step_update": {"conversation_id": "parent",
            "step_index": 7, "step_type": "tool", "state": "RUNNING",
            "tool_info": {"name": "run_command", "parameters": {"CommandLine": "fixture"}}}}, state)
        tracker.feed({"event": "step_update", "step_update": {"conversation_id": "parent",
            "step_index": 7, "step_type": "tool", "state": "DONE",
            "tool_info": {"name": "run_command", "output": "Background command ID: command-17\nOutput snapshot:\n"}}}, state)
        tracker.feed({"event": "result", "result": {"conversation_id": "parent",
            "status": "SUCCESS", "response": "Attendo il comando."}}, state)
        self.assertTrue(tracker.active(), "DONE is the launch result, not command-17 completion")

    def test_idle_drains_already_queued_notifications_even_after_native_process_exit(self):
        events = deque({"sequence": index} for index in range(70))
        observed = []
        class NativeProcess:
            def poll(self):
                return 0
        class Process:
            proc = NativeProcess()
            _eof = False
            def poll(self):
                if events:
                    return events.popleft()
                self._eof = True
                return None
        class Session:
            def set_background_activity(self, _active):
                pass
            def complete_turn(self, _result):
                pass
            def wait_followup(self, timeout, on_idle):
                for _ in range(5):
                    if on_idle() is False:
                        return None
                raise AssertionError("EOF was not observed")
        next_idle(Session(), {"code": 0}, Process(), on_event=observed.append, state={})
        self.assertEqual([event["sequence"] for event in observed], list(range(70)))

    def test_known_child_notification_retains_parent_response_without_inventing_children(self):
        for provider in ("claude", "qwen"):
            with self.subTest(provider=provider):
                state = {}
                hub = bind_hub(state, lambda _: None)
                hub.ensure("child", title="Verificare il risultato", prompt="Controlla il risultato")
                tracker = BackgroundTasks(provider)
                tracker.feed({"type": "result", "result": "Il figlio sta lavorando."}, state)
                hub.complete("child", output="Verificato.")
                tracker.feed({"type": "system", "subtype": "task_notification",
                              "task_id": "child", "status": "completed"}, state)
                self.assertTrue(tracker.active())
                self.assertFalse(hub.has_running())
                self.assertEqual(set(hub.sessions), {"child"})
                tracker.feed({"type": "assistant", "message": {"content": [
                    {"type": "text", "text": "Ricevuto il risultato del figlio."}]}}, state)
                tracker.feed({"type": "result", "is_error": False}, state)
                self.assertFalse(tracker.active())
                tracker.feed({"type": "system", "subtype": "task_notification",
                              "task_id": "unrelated-child", "status": "completed"}, state)
                self.assertFalse(tracker.active())
                self.assertEqual(set(hub.sessions), {"child"})

    def test_antigravity_child_metadata_does_not_invent_a_parent_generation(self):
        tracker = BackgroundTasks("antigravity")
        state = {"session_id": "parent"}
        tracker.feed({"event": "result", "result": {"conversation_id": "parent",
            "status": "SUCCESS", "response": "Il figlio sta lavorando."}}, state)
        tracker.feed({"event": "step_update", "step_update": {"conversation_id": "parent",
            "subagent_info": {"subagents": [{"conversation_id": "child", "status": "completed"}]}}}, state)
        self.assertFalse(tracker.active(), "child bookkeeping is not evidence of a new parent generation")

    def test_new_host_turn_preserves_notification_that_precedes_its_first_result(self):
        tracker = BackgroundTasks("claude")
        state = {"background_tasks": tracker}
        tracker.feed({"type": "result", "result": "Primo turno finito."}, state)
        begin_background_turn(state)
        tracker.feed({"type": "system", "subtype": "task_started", "task_id": "second-shell",
                      "task_type": "local_bash"}, state)
        tracker.feed({"type": "system", "subtype": "task_notification", "task_id": "second-shell",
                      "status": "completed"}, state)
        tracker.feed({"type": "result", "result": "Secondo comando avviato."}, state)
        self.assertTrue(tracker.active())
        tracker.feed({"type": "assistant", "message": {"content": [
            {"type": "text", "text": "Secondo risultato ricevuto."}]}}, state)
        tracker.feed({"type": "result", "result": "Secondo risultato ricevuto."}, state)
        self.assertFalse(tracker.active())

    def test_pre_result_notification_can_finish_with_silent_native_response(self):
        tracker = BackgroundTasks("claude")
        state = {}
        tracker.feed({"type": "system", "subtype": "task_started", "task_id": "shell",
                      "task_type": "local_bash"}, state)
        tracker.feed({"type": "system", "subtype": "task_notification", "task_id": "shell",
                      "status": "completed"}, state)
        tracker.feed({"type": "result", "uuid": "first-result", "result": "In attesa."}, state)
        self.assertTrue(tracker.active())
        tracker.feed({"type": "result", "uuid": "wake-result", "result": ""}, state)
        self.assertFalse(tracker.active(), "a separate native result settles even a silent awakened turn")

    def test_grok_rpc_and_native_terminal_for_same_prompt_are_not_a_silent_wake(self):
        state = {"thread_id": "parent"}
        rpc = {"id": "YAAM-prompt", "result": {"stopReason": "end_turn"}}
        native = {"method": "x.ai/session_notification", "params": {"sessionId": "parent", "update": {
            "sessionUpdate": "turn_completed", "prompt_id": "YAAM-prompt", "stop_reason": "end_turn"}}}
        for first, second in ((rpc, native), (native, rpc)):
            with self.subTest(first=first.get("method", "rpc")):
                tracker = BackgroundTasks("grok")
                for update in (
                    {"sessionUpdate": "task_backgrounded", "tool_call_id": "launch", "task_id": "shell"},
                    {"sessionUpdate": "task_completed", "task_snapshot": {"task_id": "shell"}, "will_wake": True},
                ):
                    tracker.feed({"method": "x.ai/session_notification", "params": {
                        "sessionId": "parent", "update": update}}, state)
                tracker.feed(first, state)
                self.assertTrue(tracker.active())
                tracker.feed(second, state)
                self.assertTrue(tracker.active(), "two envelopes for YAAM-prompt are still one result")
                tracker.feed(first, state)
                tracker.feed(second, state)
                self.assertTrue(tracker.active(), "duplicate terminal envelopes cannot consume the notification")
                tracker.feed({"method": "x.ai/session_notification", "params": {"sessionId": "parent", "update": {
                    "sessionUpdate": "turn_completed", "prompt_id": "native-wake", "stop_reason": "end_turn"}}}, state)
                self.assertFalse(tracker.active(), "a distinct native wake result releases the pending response")


if __name__ == "__main__":
    unittest.main()
