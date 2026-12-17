"""Native generation transactions, retirement and immutable scope boundaries."""
import copy
from contextlib import contextmanager
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from engine.chat_scope import build_chat_scope
from engine.native_context_control import NativeContextControl
from engine.native_subagent_control import NativeSubagentControl
from engine.subagents import SubagentHub
from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope, native_child_scope, native_context_checkpoint_boundary
from engine.subagent_store import ensure_conversation, save_native
from engine import native_child_generations as generations


class NativeChildReplacementTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="yaam-replacement-transaction-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.events, self.followups = [], []

    def fixture(self, provider="claude"):
        scope = build_chat_scope({"conversationId": "synthetic-parent"}, self.root)
        scope["native_parent_agent_id"] = "parent-native"
        hub = SubagentHub()
        hub.name_bridge = None
        child = hub.spawn("original-native", "Agent", {"description": "User task", "prompt": "ORIGINAL_HISTORY",
            "subagent_type": "fixture-child" if provider == "antigravity" else "general-purpose"})
        child.status = "completed"
        child.native_terminal_confirmed = True
        child.transcript.answer("ORIGINAL_RESULT")
        snapshot = capture_subagent_scope(scope, child.id, provider=provider, model="original-model", effort="high",
            permission_mode="ask")
        persist_subagent_scope(self.root, snapshot["childChatId"], snapshot)
        child.creation_snapshot = copy.deepcopy(snapshot)
        child.creation_scope = copy.deepcopy(scope)
        ensure_conversation(scope, child.snapshot(), snapshot)
        save_native(scope, child.snapshot(), child)
        def queue(item, token):
            self.assertTrue(session.context_mutation_active)
            self.followups.append((token, item))
        def drop(token):
            self.followups[:] = [entry for entry in self.followups if entry[0] != token]
        session = SimpleNamespace(scope=scope, completed=True, event=self.events.append, request_id="parent-request",
            payload={"provider": provider}, queue_context_followup=queue, drop_context_followups=drop,
            context_mutation_active=False)
        owner = NativeSubagentControl(provider, SimpleNamespace(send=lambda _: None),
            {"subagents": hub, "provider_identity": {"provider": provider, "model": "original-model", "effort": "high"}}, session)
        owner.context = NativeContextControl(owner)
        return owner, hub, child, snapshot

    def begin(self, owner, token="transaction-first"):
        owner.context.dispatch({"controlId": token, "reason": "compaction", "agentId": "original-native",
            "context": "EXACT_YAAM_SUMMARY", "holdUntilCommit": True})
        self.assertEqual(len(self.followups), 1, self.events)
        return generations.load(owner.session.scope)["children"]["original-native"]["transaction"]

    def hook(self, owner, tx, *, identity="native-create-call", arguments=None, caller=None):
        arguments = copy.deepcopy(tx["arguments"] if arguments is None else arguments)
        event = {"tool_use_id": identity, "tool_name": tx["tool"], "tool_input": arguments,
                 "agent_id": caller or "parent-native"}
        if owner.provider == "grok":
            event.update(toolName=tx["tool"], toolInput=arguments)
        if owner.provider == "antigravity":
            event["toolCall"] = {"id": identity, "name": tx["tool"], "args": arguments}
        return event

    def native_checkpoint(self, owner, hub, tx, new_id="a1234567890abcdef", call_id="native-create-call"):
        self.assertIsNone(native_context_checkpoint_boundary(owner.session.scope, self.hook(owner, tx, identity=call_id)))
        if owner.provider == "antigravity":
            spec = tx["arguments"]["Subagents"][0]
            child = hub.ensure(new_id, title=spec["Role"], kind=spec["TypeName"], prompt=spec["Prompt"])
        else:
            child = hub.spawn(call_id, tx["tool"], copy.deepcopy(tx["arguments"]))
            hub.alias(child.id, new_id)
        child.status = "completed"
        child.native_terminal_confirmed = True
        child.transcript.answer("CHECKPOINT_ACK_NOT_A_TASK_RESULT")
        owner.context.pump()
        self.assertTrue(self.events[-1]["result"].get("contextReplaced"), self.events)
        return child

    def commit(self, owner, token="transaction-first"):
        owner.context.dispatch({"operation": "release", "controlId": "release-" + token, "contextToken": token})
        self.assertTrue(self.events[-1]["result"].get("released"), self.events)

    def test_claude_replacement_preserves_original_child_selection_after_parent_change(self):
        owner, hub, child, snapshot = self.fixture("claude")
        owner.state["provider_identity"].update(model="different-parent", effort="low")
        transaction = self.begin(owner)
        self.assertEqual(transaction["arguments"]["model"], snapshot["model"])
        self.assertEqual(transaction["arguments"]["effort"], snapshot["effort"])
        selected = {}
        self.assertIsNone(native_context_checkpoint_boundary(owner.session.scope, self.hook(owner, transaction),
                          authorized_selection=selected))
        self.assertEqual(selected, {"": {"model": "original-model", "effort": "high"}})
        self.native_checkpoint(owner, hub, transaction)
        self.commit(owner)
        self.assertEqual(child.creation_snapshot, snapshot)
        from engine.claude_context_control import child_resume_message
        target = generations.find(owner.session.scope, child.id)["activeNativeId"]
        content = child_resume_message(owner.session.scope, target, "Continue")
        self.assertIn("EXACT_YAAM_SUMMARY", content)
        self.assertNotIn("ORIGINAL_HISTORY", content)
        self.assertEqual(child_resume_message(owner.session.scope, target, content), content)
        self.assertEqual(child_resume_message(owner.session.scope, target, content, delivered=True), "Continue")
        self.assertEqual(child_resume_message(owner.session.scope, target, "Next message"), "Next message")

    def test_all_providers_replace_native_generation_keep_logical_history_and_static_snapshot(self):
        for provider in ("claude", "qwen", "grok", "antigravity"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory(dir=self.root) as directory:
                outer = self.root
                self.root = Path(directory)
                self.events.clear(); self.followups.clear()
                owner, hub, original, snapshot = self.fixture(provider)
                tx = self.begin(owner)
                new_id = {"claude": "a1234567890abcdef", "qwen": "general-purpose-call_new",
                    "grok": "11111111-1111-4111-8111-111111111111", "antigravity": "22222222-2222-4222-8222-222222222222"}[provider]
                candidate = self.native_checkpoint(owner, hub, tx, new_id)
                self.assertEqual(len(hub.snapshots()), 1)
                self.assertNotIn("CHECKPOINT_ACK", json.dumps(hub.snapshots()))
                self.assertIsNotNone(native_context_checkpoint_boundary(owner.session.scope, {"agent_id": new_id}))
                self.commit(owner)
                self.assertIs(hub.sessions[new_id], original)
                self.assertEqual(original.native_active_id, new_id)
                self.assertEqual(original.transcript.answer_text(), "ORIGINAL_RESULT")
                self.assertEqual(original.status, "completed")
                self.assertFalse(owner.session.context_mutation_active)
                self.assertIs(original.snapshot()["contextUpdating"], False)
                from engine.subagent_store import folder
                self.assertIs(json.loads((folder(owner.session.scope, original.snapshot()) / "native.json").read_text())["contextUpdating"], False)
                self.assertEqual(generations.snapshot_for_alias(owner.session.scope, new_id), snapshot)
                self.assertIsNone(native_context_checkpoint_boundary(owner.session.scope, {"agent_id": new_id}))
                self.assertIsNotNone(native_context_checkpoint_boundary(owner.session.scope, {"agent_id": "original-native"}))
                self.root = outer

    def test_checkpoint_prompt_mismatch_resume_or_duplicate_creation_is_denied(self):
        owner, hub, original, _ = self.fixture()
        tx = self.begin(owner)
        for arguments in ({**tx["arguments"], "prompt": "Changed summary"}, {**tx["arguments"], "resume": original.id}):
            self.assertIsNotNone(native_context_checkpoint_boundary(owner.session.scope, self.hook(owner, tx, arguments=arguments)))
        self.assertIsNone(native_context_checkpoint_boundary(owner.session.scope, self.hook(owner, tx)))
        self.assertIsNone(native_context_checkpoint_boundary(owner.session.scope, self.hook(owner, tx)))
        with self.assertRaisesRegex(ValueError, "already been authorized"):
            native_context_checkpoint_boundary(owner.session.scope, self.hook(owner, tx, identity="duplicate-new-call"))

    def test_unknown_identity_or_child_cannot_authorize_parent_creation(self):
        owner, hub, _, _ = self.fixture()
        tx = self.begin(owner)
        with self.assertRaises(ValueError):
            native_child_scope(owner.session.scope, {"agent_id": "unobserved-native"})
        self.assertIsNotNone(native_context_checkpoint_boundary(owner.session.scope, self.hook(owner, tx, caller="original-native")))
        self.assertNotIn("authorizedCallId", generations.load(owner.session.scope)["children"]["original-native"]["transaction"])

    def test_retired_generation_cannot_be_resumed_by_native_parent_tool(self):
        owner, hub, original, _ = self.fixture()
        tx = self.begin(owner)
        self.native_checkpoint(owner, hub, tx)
        self.commit(owner)
        for tool, arguments in (("SendMessage", {"to": original.id, "message": "Resume old memory"}),
                                ("Agent", {"resume": original.id, "prompt": "Resume old memory"})):
            self.assertIsNotNone(native_context_checkpoint_boundary(owner.session.scope,
                {"tool_name": tool, "tool_input": arguments, "agent_id": "parent-native"}))
        with self.assertRaisesRegex(ValueError, "retired"):
            native_child_scope(owner.session.scope, {"agent_id": original.id})
        self.assertTrue(owner.context.event({"type": "system", "subtype": "task_notification", "task_id": original.id}))

    def test_abort_requires_recovery_keeps_messages_blocked_and_drops_notice(self):
        owner, hub, original, _ = self.fixture()
        tx = self.begin(owner)
        self.native_checkpoint(owner, hub, tx)
        owner.context.dispatch({"operation": "abort", "controlId": "abort", "contextToken": "transaction-first"})
        self.assertEqual(self.events[-1]["controlId"], "abort")
        self.assertTrue(self.events[-1]["result"].get("recoveryRequired"))
        self.assertTrue(owner.session.context_mutation_active)
        self.assertFalse(self.followups)
        self.assertEqual(generations.load(owner.session.scope)["children"][original.id]["phase"], "failed")

    def test_timeout_keeps_uncertain_generation_locked(self):
        owner, _, _, _ = self.fixture()
        self.begin(owner)
        owner.context.children.current["item"]["started"] -= 180
        owner.context.pump()
        self.assertTrue(self.events[-1]["result"].get("recoveryRequired"))
        self.assertTrue(owner.session.context_mutation_active)
        self.assertFalse(self.followups)

    def test_authorized_timeout_tracks_late_child_without_publishing_or_retrying_uncertain_execution(self):
        owner, hub, _, _ = self.fixture()
        tx = self.begin(owner)
        self.assertIsNone(native_context_checkpoint_boundary(owner.session.scope, self.hook(owner, tx)))
        owner.context.children.current["item"]["started"] -= 180
        owner.context.pump()
        owner.context.dispatch({"controlId": "retry-too-early", "reason": "compaction", "agentId": "original-native", "context": "RETRY"})
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertIn("terminal identity", self.events[-1]["result"]["detail"])
        late = hub.spawn("native-create-call", tx["tool"], tx["arguments"])
        hub.alias(late.id, "a1234567890abcdef")
        self.assertEqual(len(hub.snapshots()), 1)
        self.assertTrue(getattr(late, "replacement_token", None))
        late.status = "completed"
        self.followups.clear()
        self.begin(owner, "retry-after-terminal")
        self.assertTrue(owner.session.context_mutation_active)

    def test_parent_and_child_context_transactions_cannot_overlap(self):
        owner, _, _, _ = self.fixture()
        owner.context.targets.add("/root")
        owner.context.dispatch({"controlId": "child-during-parent", "reason": "compaction", "agentId": "original-native",
            "context": "SUMMARY", "holdUntilCommit": True})
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertFalse(generations.load(owner.session.scope)["children"])
        owner.context.targets.clear()
        self.begin(owner)
        owner.context.dispatch({"controlId": "parent-during-child", "reason": "compaction", "context": "PARENT_SUMMARY"})
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertEqual(owner.context.targets, {"original-native"})

    def test_save_failure_and_replayed_commit_cannot_release_checkpoint(self):
        owner, hub, original, _ = self.fixture()
        tx = self.begin(owner)
        self.native_checkpoint(owner, hub, tx)
        with patch("engine.subagent_store.save_native", side_effect=OSError("synthetic disk failure")):
            owner.context.dispatch({"operation": "release", "controlId": "release-fails", "contextToken": "transaction-first"})
        self.assertTrue(self.events[-1]["result"].get("recoveryRequired"))
        self.assertTrue(owner.session.context_mutation_active)
        self.assertFalse(getattr(original, "native_generation", 0))
        self.assertIsNot(hub.sessions["a1234567890abcdef"], original)
        self.assertEqual(original.transcript.answer_text(), "ORIGINAL_RESULT")
        owner.context.dispatch({"operation": "release", "controlId": "replayed-release", "contextToken": "transaction-first"})
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertTrue(owner.session.context_mutation_active)

    def test_malformed_native_envelopes_and_non_live_runs_do_not_crash(self):
        owner, _, _, _ = self.fixture("grok")
        for event in (None, "text", {"data": "text"}, {"params": "text"}, {"params": {"update": "text"}},
                      {"step_update": "text"}, {"result": "text"}):
            self.assertFalse(owner.context.children.retired_event(event))
        owner.session = None
        self.assertFalse(owner.context.children.retired_event({"data": "text"}))

    def test_antigravity_missing_hook_id_is_strictly_single_use(self):
        owner, _, _, _ = self.fixture("antigravity")
        tx = self.begin(owner)
        event = self.hook(owner, tx)
        event.pop("tool_use_id")
        event["toolCall"].pop("id")
        self.assertIsNone(native_context_checkpoint_boundary(owner.session.scope, event))
        with self.assertRaisesRegex(ValueError, "already been authorized"):
            native_context_checkpoint_boundary(owner.session.scope, event)
        self.assertNotIn("Model", tx["arguments"]["Subagents"][0])

    def test_antigravity_tool_denial_is_not_a_terminal_checkpoint_failure(self):
        owner, hub, _, _ = self.fixture("antigravity")
        tx = self.begin(owner)
        self.assertIsNone(native_context_checkpoint_boundary(owner.session.scope, self.hook(owner, tx)))
        spec = tx["arguments"]["Subagents"][0]
        child = hub.ensure("22222222-2222-4222-8222-222222222222", title=spec["Role"], kind=spec["TypeName"], prompt=spec["Prompt"])
        hub.complete(child.id, failed=True, error="Checkpoint tool denied")
        owner.context.pump()
        self.assertEqual(owner.context.children.current["phase"], "pending")
        self.assertFalse(self.events)
        hub.complete(child.id, native_terminal=True)
        owner.context.pump()
        self.assertTrue(self.events[-1]["result"].get("contextReplaced"))

    def test_antigravity_original_tool_error_cannot_start_replacement_before_native_stop(self):
        owner, _, child, _ = self.fixture("antigravity")
        child.status, child.native_terminal_confirmed = "failed", False
        owner.context.dispatch({"controlId": "too-early", "reason": "compaction", "agentId": child.id, "context": "SUMMARY"})
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertFalse(generations.load(owner.session.scope)["children"])

    def test_antigravity_missing_private_definition_fails_before_locking_parent(self):
        owner, _, child, _ = self.fixture("antigravity")
        owner.process.extra_env = {"HOME": str(self.root / "private-home")}
        owner.process.cwd = str(self.root)
        owner.state["session_id"] = "11111111-1111-4111-8111-111111111111"
        owner.context.dispatch({"controlId": "missing-type", "reason": "compaction", "agentId": child.id, "context": "SUMMARY"})
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertIn("Create a private definition", self.events[-1]["result"]["detail"])
        self.assertFalse(owner.session.context_mutation_active)
        self.assertFalse(generations.load(owner.session.scope)["children"])

    def test_close_prepared_checkpoint_sends_one_revocation_and_retains_journal(self):
        owner, hub, _, _ = self.fixture()
        tx = self.begin(owner)
        self.native_checkpoint(owner, hub, tx)
        count = len(self.events)
        owner.context.close()
        self.assertEqual(len(self.events), count + 1)
        self.assertEqual(generations.find(owner.session.scope, "original-native")["phase"], "failed")

    def test_commit_publishes_only_after_releasing_child_snapshot_lock(self):
        from engine.chat_access import _locked
        owner, hub, _, snapshot = self.fixture()
        tx = self.begin(owner)
        self.native_checkpoint(owner, hub, tx)
        locked = set()
        @contextmanager
        def observed_lock(root, identity):
            with _locked(root, identity):
                locked.add(identity)
                try:
                    yield
                finally:
                    locked.remove(identity)
        published = []
        def observe(record):
            self.assertNotIn(snapshot["childChatId"], locked)
            published.append(record)
        hub.on_change = observe
        with patch("engine.chat_access._locked", observed_lock):
            self.commit(owner)
        self.assertTrue(published)

    def test_retired_resume_observation_never_mutates_original_task(self):
        owner, hub, original, _ = self.fixture("grok")
        tx = self.begin(owner)
        self.native_checkpoint(owner, hub, tx, "11111111-1111-4111-8111-111111111111")
        self.commit(owner)
        before = original.snapshot()
        rejected = hub.spawn("rejected-call", "spawn_subagent", {"resume_from": original.id,
            "description": "Must not alter task", "prompt": "RETIRED_ATTEMPT"})
        hub.complete(rejected.id, failed=True, error="Native hook denied retired target")
        hub.alias(rejected.id, original.id)
        self.assertIs(hub.sessions[original.id], original)
        self.assertEqual(original.snapshot(), before)
        self.assertEqual(len(hub.snapshots()), 1)
        self.assertTrue(owner.context.children.retired_event({"params": {"sessionId": original.id}}))

    def test_antigravity_retired_lifecycle_file_cannot_complete_new_execution(self):
        from engine.antigravity import poll_children
        owner, hub, original, _ = self.fixture("antigravity")
        tx = self.begin(owner)
        self.native_checkpoint(owner, hub, tx, "22222222-2222-4222-8222-222222222222")
        self.commit(owner)
        original.status = "running"
        lifecycle = self.root / "lifecycle.jsonl"
        lifecycle.write_text(json.dumps({"conversationId": original.id, "fullyIdle": True, "terminationReason": "NO_TOOL_CALL"}) + "\n")
        poll_children(owner.state, {"HOME": str(self.root), "YAAM_ANTIGRAVITY_LIFECYCLE_FILE": str(lifecycle)})
        self.assertEqual(original.status, "running")

    def test_claude_continuation_keeps_one_record_title_and_context_callback(self):
        from engine.subagents import claude_task_event
        owner, hub, original, _ = self.fixture()
        tx = self.begin(owner)
        candidate = self.native_checkpoint(owner, hub, tx)
        candidate.feed_context("claude", {"type": "result", "usage": {"input_tokens": 30, "output_tokens": 10}})
        self.commit(owner)
        changes = []
        hub.on_change = changes.append
        claude_task_event(owner.state, {"type": "system", "subtype": "task_started", "task_type": "local_agent",
            "task_id": original.native_active_id, "tool_use_id": "continuation-call", "description": "YAAM checkpoint internal"})
        original.context_tracker.on_snapshot({"used": 99})
        self.assertEqual(original.title, "User task")
        self.assertEqual({change["id"] for change in changes}, {original.id})
        self.assertEqual(original.context["used"], 99)
        self.assertEqual(len(hub.snapshots()), 1)

    def test_grok_resume_updates_active_identity_inside_same_generation(self):
        owner, hub, original, _ = self.fixture("grok")
        tx = self.begin(owner)
        self.native_checkpoint(owner, hub, tx, "11111111-1111-4111-8111-111111111111")
        self.commit(owner)
        original.grok_active_native_run = "22222222-2222-4222-8222-222222222222"
        hub.alias(original.id, original.grok_active_native_run)
        entry = generations.find(owner.session.scope, original.grok_active_native_run)
        self.assertEqual(entry["activeNativeId"], original.grok_active_native_run)
        self.assertEqual(entry["generation"], 1)

    def test_journal_symlink_hardlink_and_invalid_schema_are_rejected(self):
        owner, _, _, _ = self.fixture()
        self.begin(owner)
        path = generations.path(owner.session.scope)
        saved = path.read_text()
        twin = path.with_name("journal-hardlink")
        os.link(path, twin)
        with self.assertRaisesRegex(ValueError, "private regular file"):
            generations.load(owner.session.scope)
        twin.unlink()
        path.unlink()
        twin.write_text(saved)
        path.symlink_to(twin)
        with self.assertRaisesRegex(ValueError, "symlink"):
            generations.load(owner.session.scope)
        path.unlink()
        path.write_text("[]")
        with self.assertRaisesRegex(ValueError, "Invalid native generation journal"):
            generations.load(owner.session.scope)

    def test_restart_retires_uncertain_generations_allows_review_and_fresh_checkpoint(self):
        from engine.native_child_replacement import NativeChildReplacement
        root = self.root
        for phase in ("pending", "prepared", "failed"):
            with self.subTest(phase=phase), tempfile.TemporaryDirectory(dir=root) as directory:
                outer = root
                self.root = Path(directory)
                self.events.clear(); self.followups.clear()
                owner, hub, original, snapshot = self.fixture()
                tx = self.begin(owner)
                if phase in ("prepared", "failed"):
                    self.native_checkpoint(owner, hub, tx)
                if phase == "failed":
                    owner.context.children.fail("Synthetic failure")
                # A different runtime cannot unlock the still-live owner.
                owner2 = NativeSubagentControl("claude", SimpleNamespace(send=lambda _: None),
                    {"subagents": SubagentHub(), "provider_identity": owner.state["provider_identity"]}, owner.session)
                owner2.context = NativeContextControl(owner2)
                self.assertIsNotNone(native_context_checkpoint_boundary(owner.session.scope,
                    {"agent_id": "parent-native", "tool_name": "Read", "tool_input": {"path": "own-file"}}))
                # The original runtime has now been reaped. New host startup
                # permits review while every uncertain native identity retires.
                with patch.object(NativeChildReplacement, "_alive", return_value=False):
                    owner2.context = NativeContextControl(owner2)
                entry = generations.find(owner.session.scope, original.id)
                self.assertEqual(entry["phase"], generations.RECOVERY)
                self.assertIsNone(native_context_checkpoint_boundary(owner.session.scope,
                    {"agent_id": "parent-native", "tool_name": "Read", "tool_input": {"path": "own-file"}}))
                self.assertIsNotNone(native_context_checkpoint_boundary(owner.session.scope,
                    {"agent_id": "parent-native", "tool_name": "Agent", "tool_input": {"resume": original.id}}))
                self.followups.clear()
                tx2 = self.begin(owner2, "after-restart")
                restored = owner2.state["subagents"].sessions[original.id]
                self.assertEqual(restored.transcript.answer_text(), "ORIGINAL_RESULT")
                self.native_checkpoint(owner2, owner2.state["subagents"], tx2, "a9876543210abcdef", "new-runtime-call")
                self.commit(owner2, "after-restart")
                self.assertEqual(generations.snapshot_for_alias(owner.session.scope, restored.native_active_id), snapshot)
                self.assertEqual(restored.title, "User task")
                self.root = outer

    def test_reused_pid_is_not_mistaken_for_the_old_runtime(self):
        from engine.native_child_replacement import NativeChildReplacement
        owner, _, original, _ = self.fixture()
        tx = self.begin(owner)
        self.assertTrue(tx["runtimeStart"])
        owner2 = NativeSubagentControl("claude", SimpleNamespace(send=lambda _: None),
            {"subagents": SubagentHub(), "provider_identity": owner.state["provider_identity"]}, owner.session)
        with patch.object(NativeChildReplacement, "_alive", return_value=True), \
             patch.object(NativeChildReplacement, "_started_at", return_value="different OS process start"):
            owner2.context = NativeContextControl(owner2)
        entry = generations.find(owner.session.scope, original.id)
        self.assertEqual(entry["phase"], generations.RECOVERY)
        self.assertIn(original.id, entry["retiredIds"])

    def test_runtime_bound_before_launch_records_native_pid_at_checkpoint(self):
        owner, _, _, _ = self.fixture()
        owner.process.proc = SimpleNamespace(pid=987654)
        with patch.object(type(owner.context.children), "_started_at", return_value="native process start"):
            tx = self.begin(owner)
        self.assertEqual(tx["runtimePid"], 987654)
        self.assertEqual(tx["runtimeStart"], "native process start")


if __name__ == "__main__":
    unittest.main()
