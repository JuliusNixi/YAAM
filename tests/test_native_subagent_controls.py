"""Native child control acknowledgements and the five-provider MCP contract."""
import contextlib
from pathlib import Path
import tempfile
from collections import deque
import unittest
from unittest.mock import patch

from engine.errors import EngineError
from engine.live_provider import has_pending_work, next_idle
from engine.mcp_inject import llm_mcp
from engine.native_subagent_control import NativeSubagentControl
from engine.provider_registry import SUPPORTED_PROVIDERS
from engine.subagent_capabilities import capability, provider_identity, require_native
from engine.subagent_name_mcp import naming_scope, SERVER, TOOL_NAMES
from engine.subagents import SubagentHub
from tests.mcp_inject_util import injected_servers


class Process:
    def __init__(self):
        self.sent = []
    def send(self, event):
        self.sent.append(event)


class Session:
    def __init__(self):
        self.results, self.controls = [], []
    def poll_subagent_control(self):
        return self.controls.pop(0) if self.controls else None
    def complete_subagent_control(self, item, result):
        self.results.append((item, result))


class NativeControlTests(unittest.TestCase):
    def setUp(self):
        self.hub = SubagentHub()
        self.child = self.hub.ensure("native-child", title="Verificare gli allegati")
        self.process, self.session = Process(), Session()
        self.state = {"subagents": self.hub}

    def control(self, provider, action="message", **fields):
        controller = NativeSubagentControl(provider, self.process, self.state, self.session)
        controller.dispatch({"controlId": "c1", "agentId": "native-child", "action": action,
                             "content": "Verifica anche il risultato", **fields})
        return controller

    def test_codex_same_child_message_is_acknowledged_only_after_native_reply(self):
        self.child.aliases.append("spawn-tool-id")
        self.hub.sessions["spawn-tool-id"] = self.child
        controller = self.control("openai", sender="parent")
        event = self.process.sent[0]
        self.assertEqual(event["method"], "turn/start")
        self.assertEqual(event["params"]["threadId"], "native-child")
        self.assertEqual(self.session.results, [])
        self.assertTrue(controller.event({"id": event["id"], "result": {"turn": {"id": "turn-child"}}}))
        self.assertTrue(self.session.results[0][1]["accepted"])
        self.assertEqual(self.child.snapshot()["messages"][-1]["sender"], "parent")
        self.assertEqual(self.child.snapshot()["status"], "running")

    def test_codex_stop_reads_real_turn_and_never_interrupts_parent(self):
        controller = self.control("openai", "stop")
        read = self.process.sent[-1]
        self.assertEqual(read["method"], "thread/read")
        controller.event({"id": read["id"], "result": {"thread": {"turns": [
            {"id": "old", "status": "completed"}, {"id": "active-child-turn", "status": "inProgress"}]}}})
        interrupt = self.process.sent[-1]
        self.assertEqual(interrupt["method"], "turn/interrupt")
        self.assertEqual(interrupt["params"], {"threadId": "native-child", "turnId": "active-child-turn"})
        self.assertEqual(self.session.results, [])
        controller.event({"id": interrupt["id"], "result": {}})
        self.assertTrue(self.session.results[-1][1]["accepted"])
        self.assertEqual(self.child.snapshot()["status"], "waiting")

    def test_native_rejection_does_not_report_success_or_change_child(self):
        controller = self.control("openai", "stop")
        controller.event({"id": self.process.sent[-1]["id"], "error": {"message": "Thread unavailable"}})
        self.assertFalse(self.session.results[-1][1]["accepted"])
        self.assertEqual(self.child.snapshot()["status"], "running")

    def test_native_context_read_preserves_completed_state_and_original_input(self):
        controller = NativeSubagentControl("openai", self.process, self.state, self.session)
        controller.read_child_context("native-child")
        self.hub.complete("native-child", output="YAAM_NATIVE_OK")
        self.child.resolution = {"summary": "Already verified", "source": "llm",
                                 "resolvedAt": "2026-10-04T16:00:00Z", "previousStatus": "completed"}
        request = self.process.sent[-1]
        self.assertEqual(request["method"], "thread/read")
        controller.event({"id": request["id"], "result": {"thread": {"turns": [{"items": [{"type": "userMessage", "id": "input-first", "content": [{"type": "text", "text": "Read the authorized task only"}]}]}]}}})
        self.assertEqual(self.child.input, "Read the authorized task only")
        self.assertEqual(self.child.messages[-1]["content"], self.child.input)
        self.assertEqual(self.child.snapshot()["status"], "completed")
        self.assertEqual(self.session.results, [])
        controller.read_child_context("native-child")
        self.assertEqual(len(self.process.sent), 1)

    def test_claude_stops_only_named_task_and_waits_for_control_ack(self):
        controller = self.control("claude", "stop")
        event = self.process.sent[0]
        self.assertEqual(event["request"], {"subtype": "stop_task", "task_id": "native-child"})
        self.assertEqual(self.session.results, [])
        controller.event({"type": "control_response", "response": {"request_id": event["request_id"], "subtype": "success"}})
        self.assertTrue(self.session.results[-1][1]["accepted"])

    def test_unavailable_host_actions_do_not_spawn_replacements_or_fake_delivery(self):
        for provider in ("qwen", "grok", "antigravity", "claude"):
            with self.subTest(provider=provider):
                self.control(provider)
                self.assertFalse(self.session.results[-1][1]["accepted"])
                self.assertIn("native subagent tool", self.session.results[-1][1]["error"])
        self.assertEqual(self.process.sent, [])

    def test_ui_command_uses_native_parent_and_acknowledges_only_observed_stop(self):
        self.session.subagent_notifications = deque()
        self.session.request_id, self.session.payload, self.session.scope = "parent", {}, None
        controller = self.control("qwen", "stop", sender="user")
        self.assertEqual(self.session.results, [])
        controller.pump()
        self.assertFalse(self.session.subagent_notifications, "do not interrupt a busy parent")
        self.state["_parent_idle"] = True
        controller.pump()
        self.assertEqual(len(self.session.subagent_notifications), 1)
        self.assertIn('"nativeAgentId": "native-child"', self.session.subagent_notifications[0]["message"])
        self.assertEqual(self.session.results, [])
        self.hub.stop("native-child")
        controller.pump()
        self.assertTrue(self.session.results[-1][1]["accepted"])
        self.assertTrue(self.session.results[-1][1]["viaNativeParent"])
        self.assertEqual(self.process.sent, [])

    def test_parent_tool_timeout_does_not_claim_delivery(self):
        self.session.subagent_notifications = deque()
        self.session.request_id, self.session.payload, self.session.scope = "parent", {}, None
        self.state["_parent_idle"] = True
        with patch('engine.native_subagent_control.time.monotonic', return_value=1):
            controller = self.control("antigravity", sender="user")
            controller.pump()
        with patch('engine.native_subagent_control.time.monotonic', return_value=32):
            controller.pump()
        self.assertFalse(self.session.results[-1][1]["accepted"])
        self.assertTrue(self.session.results[-1][1]["deliveryUncertain"])
        self.assertFalse(controller.pending)

    def test_native_input_replay_keeps_user_source_and_does_not_reopen_child(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker
        from engine.stream import Transcript
        controller = self.control("openai", sender="user")
        self.state["native_subagent_control"] = controller
        protocol = CodexProtocol(Transcript(), ContextTracker("openai", "model"), ".")
        protocol.thread_id, protocol.state = "parent", self.state
        event = {"threadId": "native-child", "item": {"id": "native-input", "type": "userMessage",
                 "clientUserMessageId": "c1", "content": [{"type": "text", "text": "Verifica anche il risultato"}]}}
        protocol.notification("item/completed", event)
        controller.event({"id": self.process.sent[0]["id"], "result": {"turn": {"id": "child-turn"}}})
        self.assertEqual(len(self.child.messages), 1)
        self.assertEqual(self.child.messages[0]["sender"], "user")
        protocol.notification("turn/completed", {"threadId": "native-child", "turn": {"status": "interrupted"}})
        protocol.notification("item/completed", event)
        self.assertEqual(self.child.snapshot()["status"], "waiting")
        self.assertEqual(len(self.child.messages), 1)

    def test_ui_delegation_refuses_authoritative_missing_native_tool(self):
        self.session.subagent_notifications = deque()
        controller = NativeSubagentControl('qwen', self.process, self.state, self.session)
        controller.event({"type": "system", "subtype": "init", "tools": ["read_file"]})
        controller.dispatch({"controlId": "c1", "agentId": "native-child", "action": "message", "content": "Continua", "sender": "user"})
        self.assertFalse(self.session.results[-1][1]["accepted"])
        self.assertIn("Subagents unavailable", self.session.results[-1][1]["error"])
        self.assertFalse(self.session.subagent_notifications)

    def test_cross_chat_and_archived_ids_are_denied_before_native_call(self):
        self.control("openai", agentId="another-chat")
        self.assertFalse(self.session.results[-1][1]["accepted"])
        self.assertEqual(self.process.sent, [])
        with naming_scope() as bridge:
            self.hub.name_bridge = bridge
            with patch.object(bridge, "find", side_effect=ValueError("Archived subagent")):
                self.control("openai")
        self.assertIn("Archived", self.session.results[-1][1]["error"])
        self.assertEqual(self.process.sent, [])

    def test_child_completion_waits_for_parent_resolution(self):
        self.hub.complete("native-child", output="Verificato")
        self.assertFalse(self.hub.has_running())
        self.assertTrue(has_pending_work(self.state))
        self.child.resolution = {"summary": "Risultato letto e verificato", "source": "llm",
                                 "resolvedAt": "2026-10-04T16:00:00Z", "previousStatus": "completed"}
        self.assertFalse(has_pending_work(self.state))

    def test_host_notifies_on_idle_entry_and_tick_without_model_polling(self):
        states = []
        session = Session()
        session.complete_turn = lambda result: None
        session.poll_subagent_notifications = lambda state: states.append(state)
        session.wait_followup = lambda timeout, on_idle: on_idle() and {"message": "Host review"}
        result = next_idle(session, {"code": 0}, object(), state=self.state)
        self.assertEqual(result["message"], "Host review")
        self.assertEqual(states, [self.state, self.state])


class ProviderCapabilityTests(unittest.TestCase):
    def test_snapshot_identity_includes_native_permission_value(self):
        with provider_identity("openai", "selected-model", "ultra", "auto") as selection:
            self.assertEqual(selection["permissionMode"], "openai:never:danger-full-access:user")
    def test_every_current_provider_is_native_regardless_of_model_vendor(self):
        for provider in SUPPORTED_PROVIDERS:
            for model in ("arbitrary-qwen", "arbitrary-claude", "arbitrary-gemini"):
                result = capability(provider, model, "low")
                self.assertEqual(result["mode"], "native")
                self.assertIsNone(result["available"])
                self.assertFalse(result["fallbackAllowed"])

    def test_missing_native_tool_blocks_without_raising_effort(self):
        with self.assertRaisesRegex(EngineError, "effort low"):
            require_native("claude", "configured-model", "low", tools=["Read"])
        self.assertTrue(require_native("claude", "configured-model", "low", tools=[{"name": "Agent"}])["available"])
        self.assertFalse(capability("qwen", "some-model", "max", tools=[])["available"])

    def test_system_mcp_cannot_be_deselected_for_any_provider(self):
        with tempfile.TemporaryDirectory() as temporary, patch("engine.mcp_inject.Path.home", return_value=Path(temporary)):
            for provider in SUPPORTED_PROVIDERS:
                with self.subTest(provider=provider), provider_identity(provider, "selected-model", "low"), llm_mcp(provider, []) as (argv, env):
                    self.assertIn(SERVER, injected_servers(provider, argv, env))
                    if provider == "claude":
                        self.assertEqual(env["CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH"], "1")
                        self.assertEqual(env["CLAUDE_CODE_SUBAGENT_MODEL_FORCE"], "1")
                        self.assertEqual(env["CLAUDE_CODE_SUBAGENT_MODEL"], "selected-model")
                        self.assertIn("--forward-subagent-text", argv)
                        for name in TOOL_NAMES:
                            self.assertIn("mcp__" + SERVER + "__" + name, argv)


class NativeReceiptTests(unittest.TestCase):
    setUp = NativeControlTests.setUp
    control = NativeControlTests.control
    def test_each_parser_records_successful_native_input_only_after_receipt(self):
        from engine.stream import Transcript, apply_claude_event, apply_grok_event
        from engine.qwen import apply_qwen_event
        from engine.antigravity import apply_event
        for provider in ("claude", "qwen", "grok", "antigravity"):
            with self.subTest(provider=provider):
                self.setUp()
                self.session.subagent_notifications = []
                self.session.request_id, self.session.payload, self.session.scope = "parent", {}, None
                self.state.update(thread_id="parent", session_id="parent", _parent_idle=True)
                controller = self.control(provider, sender="user")
                self.state["native_subagent_control"] = controller
                controller.pump()
                name = "SendMessage" if provider == "claude" else "send_message" if provider == "qwen" else "send_message_to_agent"
                args = {"agent_id": "native-child", "content": "Verifica anche il risultato"}
                if provider in ("claude", "qwen"):
                    parser = apply_claude_event if provider == "claude" else apply_qwen_event
                    before = {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "native-tool", "name": name, "input": args}]}}
                    after = {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "native-tool", "content": {"success": True}}]}}
                elif provider == "grok":
                    parser = apply_grok_event
                    before = {"type": "tool_call", "toolCallId": "native-tool", "toolName": name, "rawInput": args}
                    after = {"type": "tool_call_update", "toolCallId": "native-tool", "status": "completed", "rawOutput": {"success": True}}
                else:
                    parser = apply_event
                    before = {"event": "step_update", "step_update": {"conversation_id": "parent", "step_index": 1, "step_type": "tool", "state": "RUNNING", "tool_info": {"name": name, "parameters": args}}}
                    after = {"event": "step_update", "step_update": {**before["step_update"], "state": "DONE", "tool_info": {**before["step_update"]["tool_info"], "output": {"success": True}}}}
                transcript = Transcript()
                parser(transcript, before, state=self.state)
                controller.pump()
                self.assertFalse(self.child.messages)
                self.assertFalse(self.session.results)
                parser(transcript, after, state=self.state)
                controller.pump()
                self.assertTrue(self.session.results[-1][1]["accepted"])
                self.assertEqual(self.child.messages[-1]["sender"], "user")
                self.assertEqual(self.child.messages[-1]["content"], args["content"])
                self.hub.stop("native-child")
                parser(transcript, before, state=self.state)
                parser(transcript, after, state=self.state)
                self.assertEqual(self.child.snapshot()["status"], "waiting")
                self.assertEqual(len(self.child.messages), 1)

    def test_no_input_delivery_from_failed_missing_or_child_receipt(self):
        from engine.stream import Transcript, apply_claude_event
        for result in (None, {"isError": True}, [{"type": "text", "text": '{"success": false}'}]):
            for parent in ("", "another-child"):
                with self.subTest(result=result, parent=parent):
                    state = {"subagents": self.hub}
                    apply_claude_event(Transcript(), {"type": "assistant", "parent_tool_use_id": parent,
                        "message": {"content": [{"type": "tool_use", "id": "msg", "name": "SendMessage",
                        "input": {"to": "native-child", "message": "Hello"}}]}}, state)
                    apply_claude_event(Transcript(), {"type": "user", "parent_tool_use_id": parent,
                        "message": {"content": [{"type": "tool_result", "tool_use_id": "msg", "content": result}]}}, state)
                    self.assertFalse(self.child.messages)

    def test_native_stop_receipt_changes_waiting_and_eof_reports_unresolved(self):
        from engine.native_subagent_control import observe_native_tool_call, monitor_native_tool_result
        observe_native_tool_call(self.state, "stop", "TaskStop", {"task_id": "native-child"})
        monitor_native_tool_result(self.state, "stop", {"success": True})
        self.assertEqual(self.child.snapshot()["status"], "waiting")
        with self.assertRaisesRegex(EngineError, "closed with unresolved"):
            next_idle(None, {"code": 0}, type("Process", (), {"_eof": True})(), state=self.state)

    def test_standalone_parent_receives_automatic_review_on_same_process(self):
        with naming_scope() as bridge:
            hub = SubagentHub()
            hub.ensure("child", title="Controllare il risultato")
            hub.complete("child", output="Verificato")
            item = next_idle(None, {"code": 0}, object(), state={"subagents": hub})
            self.assertTrue(item["automatic"])
            self.assertIn('"status": "waiting"', item["message"])
            self.assertIn("read_subagent", item["message"])


if __name__ == "__main__":
    unittest.main()
