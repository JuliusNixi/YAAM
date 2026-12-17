import json
import unittest

from engine.codex_permissions import CodexProtocol
from engine.context import ContextTracker
from engine.stream import Transcript
from engine.subagent_name_mcp import naming_scope
from engine.subagents import SubagentHub


class CodexAgentStatusTests(unittest.TestCase):
    def setUp(self):
        self.scope = naming_scope()
        self.bridge = self.scope.__enter__()
        self.addCleanup(self.scope.__exit__, None, None, None)
        self.protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
        self.protocol.thread_id = "parent"
        self.hub = self.protocol.state["subagents"] = SubagentHub()
        self.activity("spawn", "started")
        self.child = self.hub.sessions["child-uuid"]

    def activity(self, ident, kind, phase="completed"):
        self.protocol.notification("item/" + phase, {"threadId": "parent", "item": {
            "type": "subAgentActivity", "id": ident, "kind": kind,
            "agentThreadId": "child-uuid", "agentPath": "/root/verifica_stato"}})

    def raw(self, item, thread="parent"):
        self.protocol.notification("rawResponseItem/completed", {"threadId": thread, "item": item})

    def call(self, name, ident="call", args=None, namespace="collaboration", thread="parent"):
        self.raw({"type": "function_call", "call_id": ident, "namespace": namespace,
                  "name": name, "arguments": json.dumps(args or {})}, thread)

    def result(self, payload, ident="call", thread="parent"):
        self.raw({"type": "function_call_output", "call_id": ident, "output": json.dumps(payload)}, thread)

    def assert_guarded(self):
        self.assertEqual(self.child.status, "running")
        with self.assertRaisesRegex(ValueError, "before reporting"):
            self.bridge.report(self.child.id, "Verificare lo stato", result_summary="Risultato verificato")
        with self.assertRaisesRegex(ValueError, "before resolving"):
            self.bridge.resolve(self.child.id, "Risultato verificato")

    def assert_resolvable(self):
        self.assertEqual(self.child.status, "completed")
        self.assertTrue(self.child.native_terminal_confirmed)
        self.assertTrue(self.bridge.report(self.child.id, "Verificare lo stato", result_summary="Risultato verificato")["accepted"])
        self.bridge.read(self.child.id)
        self.assertTrue(self.bridge.resolve(self.child.id, "Risultato verificato")["accepted"])

    def test_list_terminal_receipt_reaches_live_mcp_bridge(self):
        self.assert_guarded()
        self.call("list_agents")
        self.result({"agents": [{"task_name": "/root/verifica_stato", "status": "completed"}]})
        self.assert_resolvable()
        self.assertFalse(self.protocol.completed)

    def test_observed_list_agent_name_and_completed_tag_reach_bridge(self):
        self.hub.alias(self.child.id, "/root/input_codex_verificabile")
        self.assert_guarded()
        self.call("list_agents")
        # Exact shape reported by the native collaboration.list_agents call.
        self.result({"agents": [{"agent_name": "/root/input_codex_verificabile",
                                  "agent_status": {"completed": "testo finale"}}]})
        self.assert_resolvable()
        self.assertNotIn("testo finale", self.child.transcript.text())

    def test_observed_list_running_string_reopens_terminal_child(self):
        self.hub.alias(self.child.id, "/root/input_codex_verificabile")
        self.activity("finish", "completed")
        self.assert_resolvable()
        self.call("list_agents")
        self.result({"agents": [{"agent_name": "/root/input_codex_verificabile", "agent_status": "running"}]})
        self.assert_guarded()
        self.assertFalse(self.child.native_terminal_confirmed)

    def test_interrupt_tagged_previous_completed_reaches_bridge(self):
        self.call("interrupt_agent", args={"target": "/root/verifica_stato"})
        self.activity("call", "interacted", "started")
        self.result({"previous_status": {"completed": "testo finale"}})
        self.activity("call", "interacted")
        self.assert_resolvable()
        self.assertNotIn("testo finale", self.child.transcript.text())

    def test_tagged_receipts_cannot_finish_newer_followup(self):
        for tool in ("list_agents", "interrupt_agent"):
            with self.subTest(tool=tool):
                self.call(tool, "old-" + tool, {"target": self.child.id})
                self.call("followup_task", "new-" + tool, {"target": self.child.id, "message": "new task"})
                self.activity("new-" + tool, "interacted")
                payload = ({"agents": [{"agent_name": "/root/verifica_stato",
                                        "agent_status": {"completed": "old result"}}]}
                           if tool == "list_agents" else {"previous_status": {"completed": "old result"}})
                self.result(payload, "old-" + tool)
                self.assert_guarded()

    def test_tagged_status_ignores_text_and_rejects_malformed_or_ambiguous_tags(self):
        invalid = ({"running": "completed"}, {"message": "completed"},
                   {"completed": "result", "running": None}, {"completed": {"status": "completed"}},
                   {"completed": False}, {"completed": 1}, ["completed"], "completed: result")
        for index, status in enumerate(invalid):
            for tool in ("list_agents", "interrupt_agent"):
                with self.subTest(status=status, tool=tool):
                    ident = tool + str(index)
                    self.call(tool, ident, {"target": self.child.id})
                    payload = ({"agents": [{"agent_name": "/root/verifica_stato", "agent_status": status}]}
                               if tool == "list_agents" else {"previous_status": status})
                    self.result(payload, ident)
                    self.assert_guarded()

    def test_observed_records_keep_identity_and_status_conflict_guards(self):
        other = self.hub.ensure("other-child", correlate_spawn=False)
        self.hub.alias(self.child.id, "old-uuid")
        self.child.retired_native_ids = ["old-uuid"]
        conflicts = ({"agent_name": "unknown"}, {"id": other.id}, {"id": "old-uuid"},
                     {"status": "running"}, {"agent_status": "invalid", "status": "completed"})
        for index, fields in enumerate(conflicts):
            with self.subTest(fields=fields):
                self.call("list_agents", str(index))
                self.result({"agents": [{"agent_name": "/root/verifica_stato",
                                          "agent_status": {"completed": "result"}, **fields}]}, str(index))
                self.assert_guarded()

    def test_failure_tag_cannot_become_success_from_its_text(self):
        self.call("list_agents")
        self.result({"agents": [{"agent_name": "/root/verifica_stato", "agent_status": {"failed": "completed"}}]})
        self.assertEqual(self.child.status, "failed")
        self.assertTrue(self.child.native_terminal_confirmed)

    def test_interrupt_previous_completed_proves_terminal_without_stop_ack(self):
        self.call("interrupt_agent", args={"target": "/root/verifica_stato"})
        self.activity("call", "interacted", "started")
        self.result({"previous_status": "completed"})
        self.activity("call", "interacted")
        self.assert_resolvable()

    def test_interrupt_previous_running_or_unknown_cannot_bypass_guard(self):
        for index, status in enumerate(("running", "idle", "", None)):
            with self.subTest(status=status):
                self.call("interrupt_agent", str(index), {"target": self.child.id})
                self.result({"previous_status": status}, str(index))
                self.assert_guarded()

    def test_duplicate_and_read_only_interactions_keep_terminal_result(self):
        self.activity("finished", "completed", "started")
        self.assert_resolvable()
        for ident, kind in (("spawn", "started"), ("read-only", "interacted"), ("finished", "completed")):
            self.activity(ident, kind)
        self.assertEqual(self.child.status, "completed")
        self.assertEqual(self.child.snapshot()["status"], "completed")
        self.assertEqual(self.child.snapshot()["resultSummary"], "Risultato verificato")

    def test_followup_reopens_once_and_old_list_result_cannot_finish_it(self):
        self.activity("finish-old", "completed")
        self.assert_resolvable()
        self.call("list_agents", "old-list")
        self.call("followup_task", "followup", {"target": self.child.id, "message": "new task"})
        self.activity("followup", "interacted", "started")
        self.assert_guarded()
        self.assertFalse(self.child.native_terminal_confirmed)
        self.result({"agents": [{"id": self.child.id, "status": "completed"}]}, "old-list")
        self.assert_guarded()
        self.activity("finish-new", "completed")
        self.activity("followup", "interacted")
        self.assert_resolvable()

    def test_turn_completion_is_native_terminal_and_old_turn_is_ignored(self):
        for ident in ("turn-old", "turn-new"):
            self.protocol.notification("turn/started", {"threadId": self.child.id, "turn": {"id": ident}})
        self.protocol.notification("turn/completed", {"threadId": self.child.id,
            "turn": {"id": "turn-old", "status": "completed"}})
        self.assert_guarded()
        self.protocol.notification("turn/completed", {"threadId": self.child.id,
            "turn": {"id": "turn-new", "status": "completed"}})
        self.activity("late-spawn", "started")
        self.assert_resolvable()
        self.assertFalse(self.protocol.completed)

    def test_unmatched_foreign_and_generated_receipts_do_not_authorize_resolution(self):
        terminal = {"agents": [{"agent_name": "/root/verifica_stato", "agent_status": {"completed": "result"}}]}
        self.result(terminal)
        self.call("list_agents", "mcp", namespace="mcp__foreign")
        self.result(terminal, "mcp")
        self.call("list_agents", "child", thread=self.child.id)
        self.result(terminal, "child")
        self.call("list_agents", "wrong-output")
        self.result(terminal, "wrong-output", self.child.id)
        self.protocol.notification("item/completed", {"threadId": self.child.id, "item": {
            "type": "agentMessage", "id": "prose", "text": json.dumps(terminal)}})
        self.assert_guarded()

    def test_unknown_alias_conflicts_and_errors_do_not_finish_children(self):
        other = self.hub.ensure("other-child", correlate_spawn=False)
        for index, payload in enumerate((
                {"agents": [{"id": "unknown", "status": "completed"}]},
                {"agents": [{"id": self.child.id, "task_name": other.id, "status": "completed"}]},
                {"agents": [{"id": self.child.id, "status": "completed"}], "isError": True})):
            self.call("list_agents", str(index))
            self.result(payload, str(index))
            self.assert_guarded()

    def test_unknown_turn_status_is_not_success(self):
        self.protocol.notification("turn/completed", {"threadId": self.child.id, "turn": {"status": "inProgress"}})
        self.assert_guarded()

    def test_delayed_running_list_cannot_reopen_a_newer_completion(self):
        self.call("list_agents")
        self.activity("finish", "completed")
        self.result({"agents": [{"id": self.child.id, "status": "running"}]})
        self.assert_resolvable()

    def test_replayed_terminal_receipt_cannot_finish_later_followup(self):
        self.call("interrupt_agent", args={"target": self.child.id})
        self.result({"previous_status": "completed"})
        self.call("followup_task", "new", {"target": self.child.id, "message": "new task"})
        self.activity("new", "interacted")
        self.result({"previous_status": "completed"})
        self.assert_guarded()

    def test_late_followup_activity_cannot_reopen_its_completed_turn(self):
        self.call("followup_task", "new", {"target": self.child.id, "message": "new task"})
        self.protocol.notification("turn/started", {"threadId": self.child.id, "turn": {"id": "new-turn"}})
        self.protocol.notification("turn/completed", {"threadId": self.child.id,
            "turn": {"id": "new-turn", "status": "completed"}})
        self.activity("new", "interacted")
        self.assert_resolvable()

    def test_retired_native_id_cannot_finish_current_generation(self):
        self.hub.alias(self.child.id, "old-uuid")
        self.child.retired_native_ids = ["old-uuid"]
        self.call("list_agents")
        self.result({"agents": [{"id": "old-uuid", "task_name": "/root/verifica_stato", "status": "completed"}]})
        self.call("interrupt_agent", "old", {"target": "old-uuid"})
        self.result({"previous_status": "completed"}, "old")
        self.assert_guarded()


if __name__ == "__main__":
    unittest.main()
