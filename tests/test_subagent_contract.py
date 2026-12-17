"""End-to-end host contracts using separate temporary YAAM data roots."""
import json
import queue
import tempfile
import threading
import unittest
from pathlib import Path

from engine import runtime
from engine.chat_scope import build_chat_scope
from engine.chat_isolation import chat_isolation
from engine.live_chat import LiveChatSession
from engine.subagent_memory import history_for_request, subagent_summaries
from engine.subagent_name_mcp import naming_scope, NameBridge
from engine.subagents import SubagentHub
from engine.subagent_store import child_id, conversation, atomic_json
from engine.project_layout import chat_file, chat_dir


class Transport:
    def __init__(self):
        self.closed = threading.Event()
        self.messages = queue.Queue()
        self.subagent_controls = queue.Queue()

    def receive_message(self, timeout=0):
        try:
            return self.messages.get(timeout=timeout)
        except queue.Empty:
            return None


class SubagentContractTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        # Use the same canonical root as build_chat_scope and private storage.
        self.root = Path(self.temp.name).resolve()
        self.payload = {"conversationId": "parent", "cwd": str(self.root), "provider": "openai",
                        "model": "test-model", "effort": "high", "prompt": "Verify parser", "requestId": "turn"}
        self.scope = build_chat_scope(self.payload, self.root)
        self.addCleanup(runtime.reset)

    def test_parent_sees_new_child_artifacts_and_can_share_a_later_tag_by_name(self):
        from engine.chat_access import record_created
        from engine.chat_isolation import path_is_readable
        from engine.file_access import Policy
        with chat_isolation(self.scope), naming_scope(scope=self.scope) as bridge:
            hub = SubagentHub()
            child = hub.spawn("worker", "Agent", {"description": "Check records", "prompt": "Count records"})
            identity = child_id(self.scope, child.snapshot())
            output = chat_dir(self.root, identity) / "output" / "count.txt"
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text("1")
            created = self.root / "created-by-worker.txt"
            created.write_text("1")
            record_created(self.root, identity, [str(created)])
            for path in (output, created):
                self.assertTrue(path_is_readable(path, self.scope))
                self.assertTrue(Policy(self.scope).can_modify(str(path)))
            contact = {"id": "global", "identifierLabel": "sole"}
            followup = build_chat_scope({"conversationId": "parent", "sourceText": "Read @sole",
                "chatTargets": [contact], "chatMentionTargets": ["global"]}, self.root)
            bridge.permission_context = lambda: (followup, [])
            self.assertNotIn("global", build_chat_scope({"conversationId": identity}, self.root)["message_chat_ids"])
            hub.record_input(child.id, "Contact @sole", sender="parent", message_id="send")
            scope = build_chat_scope({"conversationId": identity}, self.root)
            self.assertIn("global", scope["message_chat_ids"])
            self.assertNotIn("global", scope["read_chat_ids"])
            hub.record_input(child.id, "Read @sole", sender="parent", message_id="read")
            scope = build_chat_scope({"conversationId": identity}, self.root)
            self.assertIn("global", scope["read_chat_ids"])
            self.assertNotIn("parent", scope["read_chat_ids"])

    def test_native_completion_waits_for_explicit_parent_verification(self):
        with chat_isolation(self.scope), naming_scope(scope=self.scope, config=self.payload) as bridge:
            hub = SubagentHub()
            child = hub.spawn("native-child", "Agent", {"description": "Verificare parser", "prompt": "Check parser"})
            self.assertEqual(child.snapshot()["status"], "running")
            with self.assertRaisesRegex(ValueError, "Stop or finish"):
                bridge.resolve(child.id, "No longer needed")
            hub.complete(child.id, output="Tests passed")
            self.assertEqual(child.snapshot()["status"], "waiting")
            self.assertEqual(child.snapshot()["nativeStatus"], "completed")
            self.assertTrue(hub.has_unresolved())
            self.assertTrue(bridge.has_unresolved())
            self.assertEqual(bridge.read(child.id)["messages"][-1]["content"], "Tests passed")
            bridge.resolve(child.id, "Read the output and verified that the parser test passed.")
            self.assertEqual(child.snapshot()["status"], "completed")
            self.assertFalse(bridge.has_unresolved())

    def test_host_notifies_each_transition_once_and_wakes_same_session(self):
        events = []
        with chat_isolation(self.scope), naming_scope(scope=self.scope) as bridge:
            hub = SubagentHub()
            child = hub.spawn("native-child", "Agent", {"description": "Verificare parser", "prompt": "Check"})
            session = LiveChatSession(self.payload, Transport(), events.append, self.scope)
            session.poll_subagent_notifications({"subagents": hub})
            item = session.poll_followup(idle=True)
            self.assertTrue(item["automatic"])
            self.assertEqual(item["requestId"], "turn")
            self.assertIn("running", item["message"])
            session.poll_subagent_notifications({"subagents": hub})
            self.assertIsNone(session.poll_followup(idle=True))
            hub.stop(child.id)
            session.poll_subagent_notifications({"subagents": hub})
            self.assertIn("waiting", session.poll_followup(idle=True)["message"])
            self.assertEqual(len([event for event in events if event["type"] == "subagent_notification"]), 2)

    def test_snapshot_and_complete_transcript_exist_before_opening_ui(self):
        with chat_isolation(self.scope), naming_scope(scope=self.scope, config=self.payload) as bridge:
            hub = SubagentHub()
            child = hub.spawn("native-child", "Agent", {"description": "Verificare dati", "prompt": "Check"})
            child.transcript.answer("x" * 250000)
            hub.complete(child.id)
            ident = child_id(self.scope, child.snapshot())
            self.assertTrue(chat_file(self.root, ident).is_file())
            self.assertTrue((chat_dir(self.root, ident) / "subagent-scope.json").is_file())
            original = bridge.read(child.id, original=True)
            self.assertEqual(len(original["native"]["output"]), 250000)

    def test_child_compaction_is_default_originals_remain_explicit(self):
        with chat_isolation(self.scope), naming_scope(scope=self.scope) as bridge:
            hub = SubagentHub()
            child = hub.spawn("native-child", "Agent", {"description": "Verificare parser", "prompt": "Check"})
            hub.complete(child.id, output="Native result")
            ident = child_id(self.scope, child.snapshot())
            path = chat_file(self.root, ident)
            saved = json.loads(path.read_text())
            saved["messages"].append({"role": "user", "content": "Extra detail", "sender": "user"})
            saved["compaction"] = {"summary": "Parser checked", "through": 2}
            atomic_json(path, saved)
            compacted = bridge.read(child.id)
            self.assertEqual(compacted["summary"], "Parser checked")
            self.assertEqual([item["content"] for item in compacted["messages"]], ["Extra detail"])
            self.assertEqual(len(bridge.read(child.id, original=True)["messages"]), 3)

    def test_reopened_child_reads_only_uncovered_native_progress_and_complete_originals(self):
        from engine import chat_checkpoint
        from engine.project_layout import chats_dir
        from engine.subagent_name_mcp import _bridge_request, URL_ENV, TOKEN_ENV

        with naming_scope(scope=self.scope, config={**self.payload, "permissionMode": "ask"}):
            hub = SubagentHub()
            assignment = "A" * 200010
            child = hub.spawn("native-worker", "Agent", {"description": "Verifica testo", "prompt": assignment})
            child.transcript.answer("Prima 🧪")
            hub.complete(child.id)
            record = child.snapshot()
            target = chat_file(self.root, child_id(self.scope, record))
            saved = json.loads(target.read_text())
            saved["messages"][1].update(content=child.transcript.text(), status="complete")
            hub.record_input(child.id, "Diretto al figlio", "user", message_id="direct")
            saved["messages"].append({"role": "user", "queueEntryId": "direct", "content": "Diretto al figlio"})
            saved["compaction"] = {"through": 3, "summary": "Verifica iniziale"}
            hub.record_input(child.id, "Arrivato durante la sintesi", "user", message_id="late")
            child.transcript.answer("Seconda verifica")
            hub.complete(child.id)
            atomic_json(chat_file(self.root, "parent"), {"id": "parent", "messages": [
                {"role": "assistant", "subagents": [child.snapshot()]}]})
        parent_path = chat_file(self.root, "parent")
        parent_before = parent_path.read_bytes()
        prepare = chat_checkpoint.save(chats_dir(self.root), saved["id"], saved, nativeHost=True)
        self.assertEqual(prepare.get("hostOperation"), "compaction", prepare.get("errorKey") or prepare.get("detail"))
        receipt = chat_checkpoint.save(chats_dir(self.root), saved["id"], saved, nativeHost=True,
                                      expectedRevision=prepare["revision"], acknowledged=prepare["acknowledgement"])
        self.assertTrue(receipt["ok"], receipt)
        self.assertEqual(parent_path.read_bytes(), parent_before)
        # Reopen the MCP with only bounded metadata and a stale message projection.
        memory = subagent_summaries([record])[0]
        with naming_scope(scope=self.scope, history=[{**memory, "messages": []}]) as reopened:
            env = reopened.spec()["env"]
            def page(**kwargs):
                return _bridge_request(env[URL_ENV], env[TOKEN_ENV], {"agent_id": child.id, **kwargs}, "/read")
            compact = page(limit=1)
            self.assertEqual(compact["summary"], "Verifica iniziale")
            self.assertEqual(compact["messages"][0]["content"], "Arrivato durante la sintesi")
            self.assertEqual(compact["messages"][0]["sender"], "user")
            tail = page(offset=compact["nextOffset"])
            self.assertEqual(tail["messages"][0]["content"].strip(), "Seconda verifica")
            self.assertIsNone(tail["nextOffset"])
            original = page(original=True)
            self.assertEqual([m["content"] for m in original["messages"] if m["role"] == "user"],
                             [assignment, "Diretto al figlio", "Arrivato durante la sintesi"])
            self.assertEqual(original["native"]["nativeStatus"], "completed")
            self.assertEqual(original["native"]["status"], "waiting")
            # A UI checkpoint can subsequently persist the same native input and cumulative reply.
            current = json.loads(target.read_text())
            current["messages"].extend([
                {"role": "user", "id": "ui-message", "queueEntryId": "late", "content": "Arrivato durante la sintesi"},
                {"role": "assistant", "queueEntryId": "late", "content": original["native"]["output"],
                 "answerText": original["native"]["answerText"]}])
            atomic_json(target, current)
            recent = page()["messages"]
            self.assertEqual([item["role"] for item in recent], ["user", "assistant"])
            self.assertEqual(recent[-1]["content"].strip(), "Seconda verifica")
            self.assertNotIn("Prima", recent[-1]["answerText"])
            self.assertEqual(page(original=True)["messages"][1]["content"], "Prima 🧪")

    def test_originals_from_legacy_parent_keep_user_inputs(self):
        record = {"id": "legacy", "status": "completed", "input": "Incarico originale",
                  "taskSummary": "Incarico breve", "answerText": "Risposta integrale",
                  "messages": [{"id": "user-input", "role": "user", "sender": "user", "content": "Precisazione"}]}
        atomic_json(chat_file(self.root, "parent"), {"id": "parent", "messages": [
            {"role": "assistant", "subagents": [record]}]})
        with naming_scope(scope=self.scope, history=history_for_request({}, self.scope)) as bridge:
            self.assertEqual(bridge.read("legacy", original=True)["native"]["input"], "Incarico originale")
            bridge.resolve("legacy", "Risposta integrale letta e verificata.")
            original = bridge.read("legacy", original=True)
        self.assertEqual(original["native"]["input"], "Incarico originale")
        self.assertEqual(original["messages"][-1]["content"], "Precisazione")

    def test_concurrent_child_writes_preserve_every_index_entry_and_private_record(self):
        from concurrent.futures import ThreadPoolExecutor
        from engine.subagent_store import save_native
        records = [{"id": f"worker-{i}", "aliases": ["/root/check"], "status": "waiting",
                    "nativeStatus": "completed", "output": f"Result {i}"} for i in range(8)]
        with ThreadPoolExecutor(max_workers=len(records)) as pool:
            list(pool.map(lambda row: save_native(self.scope, row), records))
        index = json.loads((chat_dir(self.root, "parent") / "subagent-index.json").read_text())["agents"]
        self.assertIsNone(index.pop("/root/check"))
        self.assertEqual(set(index), {row["id"] for row in records})
        for row in records:
            expected = child_id(self.scope, row)
            self.assertEqual(index[row["id"]], expected)
            saved = json.loads((chat_dir(self.root, expected) / "native.json").read_text())
            self.assertEqual((saved["chatId"], saved["output"], saved["status"]), (expected, row["output"], "waiting"))

    def test_archived_children_disappear_from_all_parent_tools(self):
        with chat_isolation(self.scope), naming_scope(scope=self.scope) as bridge:
            hub = SubagentHub()
            child = hub.spawn("native-child", "Agent", {"description": "Verificare parser", "prompt": "Check"})
            hub.complete(child.id, output="Done")
            bridge.read(child.id)
            bridge.resolve(child.id, "Verified")
            parent = {"id": "parent", "messages": [{"role": "assistant", "subagents": [child.snapshot()]}],
                      "dismissedSubagents": [child.id]}
            atomic_json(chat_file(self.root, "parent"), parent)
            self.assertEqual(bridge.summaries()["total"], 0)
            self.assertEqual(history_for_request({"subagentSummaries": [child.snapshot()]}, self.scope), [])
            for action in (lambda: bridge.read(child.id), lambda: bridge.resolve(child.id, "Verified again")):
                with self.assertRaises(ValueError):
                    action()

    def test_compacted_reads_include_native_work_completed_after_the_summary(self):
        with chat_isolation(self.scope), naming_scope(scope=self.scope) as bridge:
            hub = SubagentHub()
            child = hub.spawn("native-child", "Agent", {"description": "Verificare parser", "prompt": "Check"})
            hub.complete(child.id, output="Prima verifica ✓")
            path = chat_file(self.root, child_id(self.scope, child.snapshot()))
            saved = json.loads(path.read_text())
            saved["compaction"] = {"summary": "Prima verifica riuscita", "through": 2,
                                   "nativeCursor": {"outputChars": len(child.transcript.text()),
                                                    "inputIds": [item["id"] for item in child.messages]}}
            atomic_json(path, saved)
            hub.record_input(child.id, "Verifica anche il secondo caso", sender="user", message_id="second-case")
            child.transcript.answer("Seconda verifica riuscita")
            hub.complete(child.id)
            compacted = bridge.read(child.id)
            self.assertEqual(compacted["summary"], "Prima verifica riuscita")
            self.assertEqual(len(compacted["messages"]), 2)
            self.assertEqual(compacted["messages"][0]["sender"], "user")
            self.assertIn("Seconda verifica riuscita", compacted["messages"][1]["content"])
            self.assertNotIn("Prima verifica", compacted["messages"][1]["content"])

    def test_hydrating_original_native_input_does_not_reopen_a_verified_child(self):
        with naming_scope(scope=self.scope) as bridge:
            hub = SubagentHub()
            child = hub.spawn("native-child", "Agent", {"description": "Verificare parser", "prompt": ""})
            hub.complete(child.id, output="Tests passed")
            bridge.read(child.id)
            bridge.resolve(child.id, "Verified")
            hub.record_input(child.id, "Original native assignment", message_id="original", preserve_status=True)
            self.assertEqual(child.snapshot()["status"], "completed")
            self.assertEqual(child.messages[-1]["content"], "Original native assignment")

    def test_resolving_a_past_session_persists_child_state_without_truncating_output(self):
        with naming_scope(scope=self.scope) as bridge:
            hub = SubagentHub()
            child = hub.spawn("native-child", "Agent", {"description": "Verificare dati", "prompt": "Check"})
            child.transcript.answer("x" * 250000)
            hub.complete(child.id)
            record = child.snapshot()
        with naming_scope(scope=self.scope, history=[record]) as resumed:
            resumed.read(child.id)
            resumed.resolve(child.id, "Read the completed work and verified it.")
            native = json.loads((chat_dir(self.root, child_id(self.scope, record)) / "native.json").read_text())
            self.assertEqual(native["status"], "completed")
            self.assertEqual(native["resolution"]["source"], "llm")
            self.assertEqual(len(native["output"]), 250000)

    def test_child_bridge_cannot_read_manage_or_complete_siblings(self):
        bridge = NameBridge(scope={"subagent_parent_chat_id": "parent"})
        self.addCleanup(bridge.close)
        for action in (lambda: bridge.summaries(), lambda: bridge.report("child", "Verificare parser"),
                       lambda: bridge.resolve("child", "Done"), lambda: bridge.read("sibling")):
            with self.assertRaisesRegex(ValueError, "child cannot"):
                action()

    def test_only_four_public_states_and_unverified_return_requires_review(self):
        cases = {"running": "running", "pending": "running", "failed": "failed", "error": "failed",
                 "completed": "waiting", "cancelled": "waiting", "paused": "waiting", "blocked": "waiting"}
        for native, status in cases.items():
            summary = subagent_summaries([{"id": "native-child", "status": native}])[0]
            self.assertEqual(summary["status"], status)
            self.assertEqual(summary["nativeStatus"], native)
            self.assertTrue(summary["needsReview"])

    def test_early_native_identity_gets_scope_before_its_named_ui_event(self):
        events = []
        with naming_scope(scope=self.scope) as bridge:
            hub = SubagentHub(events.append)
            child = hub.ensure("native-child")
            hub.emit(session=child, force=True)
            self.assertEqual(events, [])
            self.assertTrue((chat_dir(self.root, child_id(self.scope, child.snapshot())) / "subagent-scope.json").is_file())
            hub.native_activity({"agentThreadId": "native-child", "agentPath": "/root/verifica_parser", "kind": "started"})
            self.assertTrue(events)
            self.assertTrue(all(item["title"] != "Subagent" for item in events))

    def test_followup_scope_keeps_the_native_parent_identity(self):
        from engine.live_chat import merge_scope
        from engine.chat_isolation import current_scope, update_live_scope
        from engine.subagent_scope import native_child_scope
        scope = dict(self.scope)
        scope["native_parent_agent_id"] = "parent-native-uuid"
        if isinstance(scope.get("derived_scope"), dict):
            scope["derived_scope"] = {**scope["derived_scope"], "native_parent_agent_id": "parent-native-uuid"}
        with chat_isolation(scope):
            refreshed = build_chat_scope({**self.payload, "requestId": "followup", "prompt": "Continue"}, self.root)
            merged = merge_scope(current_scope(), refreshed)
            update_live_scope(merged)
            observed = current_scope()
            self.assertEqual(observed["native_parent_agent_id"], "parent-native-uuid")
            self.assertEqual(native_child_scope(observed, {"agent_id": "parent-native-uuid"}), observed)

    def test_native_compaction_stays_in_the_child_for_qwen_and_antigravity(self):
        events = {
            "qwen": {"type": "system", "subtype": "chat_compressed", "uuid": "qwen-compact",
                     "parent_tool_use_id": "spawn-child", "data": {"originalTokenCount": 3000, "newTokenCount": 800}},
            "antigravity": {"event": "step_update", "step_update": {
                "step_type": "context_compaction", "state": "DONE", "conversation_id": "native-child",
                "step_index": 4, "before_tokens": 3000, "after_tokens": 800}},
        }
        from engine.context import ContextTracker
        for provider, event in events.items():
            with self.subTest(provider=provider), naming_scope(scope=self.scope, config=self.payload):
                parent_context = ContextTracker(provider)
                initial = parent_context.snapshot()
                hub = SubagentHub()
                child = hub.spawn("native-child", "Agent", {"description": "Verificare contesto", "prompt": "Check"})
                child.feed_context(provider, event)
                compact = child.snapshot()["context"]["compactions"][0]
                self.assertEqual(compact["provider"], provider)
                self.assertEqual(compact["status"], "completed")
                self.assertEqual(compact["beforeTokens"], 3000)
                self.assertEqual(compact["afterTokens"], 800)
                self.assertEqual(parent_context.snapshot(), initial)


if __name__ == "__main__":
    unittest.main()
