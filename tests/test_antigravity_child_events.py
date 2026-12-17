"""Real hub/storage regressions for child event ordering in the TUI adapter."""
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from engine.antigravity import apply_event, poll_children
from engine.chat_scope import build_chat_scope
from engine.errors import EngineError
from engine.native_context_control import NativeContextControl
from engine.native_subagent_control import NativeSubagentControl
from engine import native_child_generations as generations
from engine.stream import Transcript
from engine.subagent_name_mcp import NameBridge
from engine.subagents import SubagentHub


ROOT = Path(__file__).resolve().parents[1]


class AntigravityChildEventsTests(unittest.TestCase):
    def setUp(self):
        cache = ROOT / ".cache/agy-child-event-unit-tests"
        cache.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=cache)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.scope = build_chat_scope({"conversationId": "synthetic-parent"}, self.root)
        self.scope["native_parent_agent_id"] = "parent-native"
        self.config = {"provider": "antigravity", "model": "fixture-model", "effort": "high"}
        self.bridge = NameBridge(scope=self.scope, config=self.config)
        self.addCleanup(self.close_bridge)
        self.published = []
        self.hub = SubagentHub(on_change=self.published.append)
        self.hub.name_bridge = self.bridge
        self.bridge.hubs.append(self.hub)
        self.process = SimpleNamespace(transport="tui", send=lambda _: None)
        self.state = {"session_id": "parent-native", "subagents": self.hub,
            "native_subagent_control": SimpleNamespace(process=self.process), "provider_identity": self.config}
        self.transcript = Transcript()

    def close_bridge(self):
        self.bridge.close()
        self.assertFalse(self.bridge.thread.is_alive())

    def apply(self, event):
        apply_event(self.transcript, event, self.state, self.root, {"HOME": str(self.root)})

    @staticmethod
    def step(identity, index, kind="agent_response", **values):
        return {"event": "step_update", "step_update": {"conversation_id": identity,
            "step_index": index, "step_type": kind, "state": "DONE", **values}}

    def spawn(self, identity="child", *, spec=None, index=1, log=None):
        spec = spec or {"TypeName": "fixture-child", "Role": "Verificare dati", "Prompt": "Compito esatto"}
        metadata = {"conversation_id": identity, "type_name": spec["TypeName"],
            "role": spec["Role"], "initial_prompt": spec["Prompt"], "status": "running"}
        if log:
            metadata["log_uri"] = log.as_uri()
        self.apply(self.step("parent-native", index, "tool",
            tool_info={"name": "invoke_subagent", "parameters": {"Subagents": [spec]}},
            subagent_info={"subagents": [metadata]}))
        return self.hub.sessions[identity]

    def native_log(self, identity="child", rows=()):
        path = self.root / ".gemini/antigravity-cli/brain" / identity / ".system_generated/logs/transcript.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))
        return path

    def snapshots(self):
        return {str(p): p.read_bytes() for p in self.root.rglob("subagent-scope.json")}

    def test_early_tool_answer_and_terminal_wait_for_exact_spawn_without_orphan(self):
        self.apply(self.step("child", 2, "tool", state="ACTIVE",
            tool_info={"name": "view_file", "parameters": {"AbsolutePath": "fixture.txt"}}))
        self.apply(self.step("child", 3, text_delta="Risultato"))
        self.apply({"event": "result", "result": {"conversation_id": "child",
            "status": "SUCCESS", "response": "", "fully_idle": True}})
        self.assertEqual(self.hub.sessions, {})
        self.assertEqual(self.published, [])
        self.assertEqual(self.snapshots(), {})
        child = self.spawn()
        self.assertEqual(child.original_input, "Compito esatto")
        self.assertEqual(child.title, "Verificare dati")
        self.assertEqual(child.transcript.answer_text(), "Risultato")
        self.assertEqual(child.status, "completed")
        self.assertTrue(child.native_terminal_confirmed)
        self.assertEqual(len(self.snapshots()), 1)
        self.assertEqual(self.state["antigravity_pending_child_bytes"], 0)
        self.assertEqual(self.state["antigravity_pending_children"], {})

    def test_early_replacement_events_never_persist_candidate_snapshot(self):
        original = self.spawn("original-native")
        original.status, original.native_terminal_confirmed = "completed", True
        self.hub.emit(force=True, session=original)
        before = self.snapshots()
        replies = []
        session = SimpleNamespace(scope=self.scope, completed=True, event=replies.append,
            request_id="parent-request", payload=self.config,
            queue_context_followup=lambda *_: None, drop_context_followups=lambda *_: None,
            context_mutation_active=False)
        owner = NativeSubagentControl("antigravity", self.process, self.state, session)
        self.state["native_subagent_control"] = owner
        owner.context = NativeContextControl(owner)
        owner.context.dispatch({"controlId": "replacement", "reason": "compaction", "agentId": original.id,
            "context": "EXACT_SUMMARY", "holdUntilCommit": True})
        tx = generations.find(self.scope, original.id)["transaction"]
        self.apply(self.step("new-native", 2, "tool", state="ACTIVE",
            tool_info={"name": "view_file", "parameters": {"AbsolutePath": "fixture.txt"}}))
        self.apply(self.step("new-native", 3, text_delta="PRIVATE_CHECKPOINT_ACK"))
        self.apply({"event": "result", "result": {"conversation_id": "new-native", "status": "SUCCESS", "response": ""}})
        self.assertNotIn("new-native", self.hub.sessions)
        candidate = self.spawn("new-native", spec=tx["arguments"]["Subagents"][0], index=2)
        self.assertEqual(candidate.replacement_token, "replacement")
        self.assertEqual(candidate.transcript.answer_text(), "PRIVATE_CHECKPOINT_ACK")
        self.assertTrue(candidate.native_terminal_confirmed)
        self.assertEqual(self.snapshots(), before)
        self.assertEqual(len(self.hub.snapshots()), 1)
        self.assertNotIn("PRIVATE_CHECKPOINT_ACK", json.dumps(self.published))

    def test_tui_and_polling_keep_one_answer_with_both_observer_orders(self):
        for poll_first in (True, False):
            with self.subTest(poll_first=poll_first):
                ident = "child-" + str(poll_first)
                log = self.native_log(ident, [{"step_index": 3, "type": "PLANNER_RESPONSE",
                    "status": "DONE", "content": "SAME_RESULT"}])
                child = self.spawn(ident, index=10 + int(poll_first), log=log)
                if poll_first:
                    poll_children(self.state, {"HOME": str(self.root)})
                    self.assertEqual(child.transcript.answer_text(), "")
                self.apply(self.step(ident, 3, text_delta="SAME_RESULT"))
                poll_children(self.state, {"HOME": str(self.root)})
                self.assertEqual(child.transcript.answer_text(), "SAME_RESULT")
                # Repeated text in a distinct native step is genuine content.
                self.apply(self.step(ident, 4, text_delta="SAME_RESULT"))
                self.assertEqual(child.transcript.answer_text(), "SAME_RESULTSAME_RESULT")

    def test_tool_log_fallback_is_deduplicated_by_step_in_either_order(self):
        for poll_first in (True, False):
            with self.subTest(poll_first=poll_first):
                ident = "tool-child-" + str(poll_first)
                log = self.native_log(ident, [{"step_index": 2, "type": "GENERIC", "status": "DONE",
                    "content": "Created At: earlier\nCompleted At: later\nEXACT_TOOL_RESULT"}])
                child = self.spawn(ident, index=20 + int(poll_first), log=log)
                self.apply(self.step(ident, 2, "tool", state="ACTIVE",
                    tool_info={"name": "view_file", "parameters": {}}))
                if poll_first:
                    poll_children(self.state, {"HOME": str(self.root)})
                self.apply(self.step(ident, 2, "tool", tool_info={"name": "view_file", "parameters": {},
                    "output": "EXACT_TOOL_RESULT"}))
                poll_children(self.state, {"HOME": str(self.root)})
                self.assertEqual(child.transcript.text().count("EXACT_TOOL_RESULT"), 1)

    def test_missing_post_tool_receipt_keeps_native_denial_without_early_completion(self):
        log = self.native_log(rows=[{"step_index": 2, "type": "GENERIC", "status": "ERROR",
            "content": "DENIED_BEFORE_POST_TOOL"}])
        child = self.spawn(log=log)
        lifecycle = self.root / "lifecycle.jsonl"
        lifecycle.write_text(json.dumps({"conversationId": child.id, "fullyIdle": True,
            "terminationReason": "NO_TOOL_CALL"}) + "\n")
        poll_children(self.state, {"HOME": str(self.root), "YAAM_ANTIGRAVITY_LIFECYCLE_FILE": str(lifecycle)})
        self.assertIn("DENIED_BEFORE_POST_TOOL", child.transcript.text())
        self.assertEqual(child.status, "running")
        self.apply({"event": "result", "result": {"conversation_id": child.id, "status": "SUCCESS", "response": ""}})
        self.assertEqual(child.status, "completed")

    def test_retired_generation_events_are_not_buffered_or_persisted(self):
        child = self.spawn()
        child.retired_native_ids = ["retired-native"]
        before = self.snapshots()
        self.apply(self.step("retired-native", 3, text_delta="STALE_OUTPUT"))
        self.apply({"event": "result", "result": {"conversation_id": "retired-native", "status": "SUCCESS"}})
        self.assertEqual(self.snapshots(), before)

    def test_waiting_permission_is_not_a_native_terminal_or_parent_failure(self):
        child = self.spawn()
        self.apply(self.step("child", 2, "tool", state="ERROR", tool_info={"name": "view_file",
            "parameters": {"AbsolutePath": "/private/schema.json"},
            "error": {"message": "user denied permission for read_file(/private/schema.json)"}}))
        self.apply({"event": "result", "result": {"conversation_id": "child", "status": "ERROR",
            "error": "The native child tool call requires authorization from its parent.",
            "waiting_for_parent": True, "fully_idle": False}})
        self.assertEqual(child.status, "running")
        self.assertFalse(getattr(child, "native_terminal_confirmed", False))
        self.assertIn("user denied permission", child.transcript.text())
        self.assertNotIn("_parent_failure", self.state)
        self.apply({"event": "result", "result": {"conversation_id": "child", "status": "SUCCESS",
            "fully_idle": True, "response": ""}})
        self.assertTrue(child.native_terminal_confirmed)
        self.assertNotIn("retired-native", self.hub.sessions)
        self.assertEqual(self.state.get("antigravity_pending_children", {}), {})
        self.assertNotIn("STALE_OUTPUT", child.transcript.text())

    def test_unbound_event_buffer_fails_explicitly_at_bound(self):
        for index in range(1024):
            self.apply(self.step("unbound-child", index, text_delta="early"))
        with self.assertRaisesRegex(EngineError, "pending spawn bound"):
            self.apply(self.step("unbound-child", 1024, text_delta="overflow"))
        self.assertEqual(self.hub.sessions, {})
        self.assertEqual(self.snapshots(), {})
        self.assertEqual(len(self.state["antigravity_pending_children"]["unbound-child"]), 1024)


if __name__ == "__main__":
    unittest.main()
