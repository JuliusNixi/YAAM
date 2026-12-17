import copy
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from engine import native_child_generations as generations
from engine import native_child_offline as offline
from engine.native_context_control import NativeContextControl
from engine.native_subagent_control import NativeSubagentControl
from engine.project_layout import chat_dir
from engine.subagents import SubagentHub
from engine.subagent_scope import native_context_checkpoint_boundary
from tests import test_native_child_replacement as fixtures


class OfflineChildTests(unittest.TestCase):
    fixture = fixtures.NativeChildReplacementTests.fixture
    hook = fixtures.NativeChildReplacementTests.hook
    native_checkpoint = fixtures.NativeChildReplacementTests.native_checkpoint
    commit = fixtures.NativeChildReplacementTests.commit

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="yaam-offline-child-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.events, self.followups = [], []

    def proposal(self, provider="claude"):
        owner, hub, child, snapshot = self.fixture(provider)
        parent_dir = chat_dir(self.root, owner.session.scope["chat_id"])
        parent_dir.mkdir(parents=True, exist_ok=True)
        (parent_dir / (owner.session.scope["chat_id"] + ".json")).write_text(json.dumps({"id": owner.session.scope["chat_id"]}))
        child_path = chat_dir(self.root, snapshot["childChatId"]) / (snapshot["childChatId"] + ".json")
        chat = json.loads(child_path.read_text())
        chat["compaction"] = {"summary": "OFFLINE SUMMARY", "through": 1}
        if provider == "antigravity":
            generations.update_journal(owner.session.scope, lambda journal: journal.update(definitions={
                "fixture-child": {"name": "fixture-child", "system_prompt": "Original child system prompt"}}))
        if provider == "openai":
            rollout = json.dumps({"type": "session_meta", "payload": {"id": child.id}}) + "\n"
            generations.update_journal(owner.session.scope, lambda journal: journal.update(codexRollouts={child.id: rollout}))
        return owner, hub, child, snapshot, chat, child_path

    def test_message_deletion_replaces_child_context_with_remaining_rows_and_survives_reload(self):
        from engine import chat_checkpoint, subagent_store
        from uuid import uuid4

        owner, hub, child, snapshot, chat, path = self.proposal()
        chat.pop("compaction")
        chat["messages"] = [dict(id="user-id", role="user", content="REMOVE_USER", subagentSeed="assignment"),
                            dict(id="reply-id", role="assistant", content="REMOVE_REPLY", subagentSeed="result")]
        path.write_text(json.dumps(chat))
        for marker in ("REMOVE_USER", "REMOVE_REPLY"):
            row = chat["messages"].pop(0)
            edit = dict(id=row["id"], seed=row["subagentSeed"], version=str(uuid4()))
            payload = dict(chat, messageEdit=edit, contextInvalidated=True)
            params = dict(directory=str(path.parent.parent), id=chat["id"], payload=payload)
            plan = chat_checkpoint.save(**params, nativeHost=True)
            self.assertEqual(plan["hostOperation"], "messageDeletion")
            self.assertNotIn(marker, plan["context"])
            self.assertIn(marker, path.read_text())
            receipt = chat_checkpoint.save(**params)
            self.assertTrue(receipt.get("nativePending"), receipt)
            chat = json.loads(path.read_text())
            self.assertNotIn(marker, path.read_text())
            self.assertEqual(chat["messageDeletionVersion"], edit["version"])
            pending, = offline.pending(str(self.root), owner.session.scope["chat_id"])
            self.assertEqual(pending["context"], plan["context"])
            restored = subagent_store.conversation(owner.session.scope, child.snapshot(), original=True)
            self.assertEqual(restored["messages"], chat["messages"])
        self.assertEqual(chat["messages"], [])
        self.assertNotIn("REMOVE_USER", pending["context"])
        self.assertNotIn("REMOVE_REPLY", pending["context"])

    def test_offline_prepare_blocks_old_identity_before_chat_write_and_abort_keeps_barrier(self):
        owner, hub, child, snapshot, chat, path = self.proposal()
        prepared = offline.prepare(self.root, chat, "EXACT OFFLINE CONTEXT")
        self.assertTrue(prepared["nativePending"])
        self.assertNotIn("contextReplaced", prepared)
        self.assertIn(child.id, generations.find(owner.session.scope, child.id)["retiredIds"])
        self.assertIsNotNone(native_context_checkpoint_boundary(owner.session.scope, {"agent_id": child.id}))
        offline.finish(self.root, "synthetic-parent", child.id, prepared["contextToken"], False)
        with self.assertRaisesRegex(ValueError, "not been saved"):
            offline.validate_item(owner, {"agentId": child.id, "offlineToken": prepared["contextToken"], "context": "EXACT OFFLINE CONTEXT"})
        self.assertIsNotNone(native_context_checkpoint_boundary(owner.session.scope, {"agent_id": "parent-native", "tool_name": "Read"}))

    def test_crash_after_chat_write_recovers_without_finish_and_keeps_original_record(self):
        for provider in ("claude", "qwen", "grok", "antigravity"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory(dir=self.root) as directory:
                outer = self.root
                self.root = Path(directory)
                self.events.clear(); self.followups.clear()
                owner, hub, child, snapshot, chat, path = self.proposal(provider)
                receipt = offline.prepare(self.root, chat, "EXACT OFFLINE CONTEXT")
                path.write_text(json.dumps(chat))  # Simulated crash before finish.
                hub.sessions.clear()
                owner.context = NativeContextControl(owner)
                owner.context.dispatch({"controlId": "transaction-first", "reason": "compaction", "agentId": child.id,
                    "context": "EXACT OFFLINE CONTEXT", "offlineToken": receipt["contextToken"], "holdUntilCommit": True})
                entry = generations.find(owner.session.scope, child.id)
                self.assertEqual(entry["phase"], "pending", self.events)
                new_id = {"claude": "a1234567890abcdef", "qwen": "general-purpose-call_offline", "grok": "11111111-1111-4111-8111-111111111111",
                    "antigravity": "22222222-2222-4222-8222-222222222222"}[provider]
                self.native_checkpoint(owner, hub, entry["transaction"], new_id)
                self.commit(owner)
                self.assertNotIn("offlineCheckpoint", generations.find(owner.session.scope, child.id))
                restored = hub.sessions[child.id]
                self.assertEqual(restored.title, child.title)
                self.assertEqual(restored.transcript.answer_text(), "ORIGINAL_RESULT")
                self.assertEqual(restored.creation_snapshot, snapshot)
                self.root = outer

    def test_still_live_native_runtime_cannot_be_reclassified_as_offline(self):
        owner, _, _, _, chat, _ = self.proposal()
        generations.update_journal(owner.session.scope, lambda journal: journal.update(runtime={"runtimePid": os.getpid(), "runtimeStart": "same"}))
        with patch("engine.native_child_replacement.NativeChildReplacement._started_at", return_value="same"):
            with self.assertRaisesRegex(ValueError, "still alive"):
                offline.prepare(self.root, chat, "EXACT")

    def test_native_definition_bootstrap_permits_only_exact_original_arguments(self):
        owner, _, child, _, chat, path = self.proposal("antigravity")
        offline.prepare(self.root, chat, "EXACT")
        definition = generations.find(owner.session.scope, child.id)["offlineCheckpoint"]["definition"]
        event = {"agent_id": "parent-native", "toolCall": {"name": "define_subagent", "args": definition}}
        self.assertIsNone(native_context_checkpoint_boundary(owner.session.scope, event))
        event["toolCall"]["args"] = {**definition, "system_prompt": "CHANGED"}
        self.assertIsNotNone(native_context_checkpoint_boundary(owner.session.scope, event))

    def test_codex_same_uuid_requires_resume_revert_and_exact_ack_before_activation(self):
        owner, hub, child, snapshot, chat, path = self.proposal("openai")
        receipt = offline.prepare(self.root, chat, "EXACT")
        path.write_text(json.dumps(chat))
        sent = []
        owner.process.send = sent.append
        owner.process.extra_env = {"CODEX_HOME": str(chat_dir(self.root, "synthetic-parent") / "tmp/codex-home")}
        owner.context = NativeContextControl(owner)
        with patch("engine.providers._with_ask_hint", side_effect=lambda text, **_: text):
            owner.context.dispatch({"controlId": "native", "reason": "compaction", "agentId": child.id,
                "context": "EXACT", "offlineToken": receipt["contextToken"], "holdUntilCommit": True})
        def reply(value):
            owner.context.event({"id": sent[-1]["id"], "result": value})
        self.assertEqual(sent[-1]["method"], "thread/resume")
        self.assertEqual(json.loads(Path(sent[-1]["params"]["path"]).read_text())["payload"]["id"], child.id)
        reply({"thread": {"id": child.id, "canAcceptDirectInput": True}})
        self.assertEqual(sent[-1]["method"], "thread/read")
        reply({"thread": {"id": child.id, "historyMode": "paginated", "status": {"type": "idle"}}})
        reply({"data": [{"id": "old-turn"}]})
        self.assertEqual(sent[-1]["method"], "thread/revert")
        reply({"thread": {"id": child.id}})
        self.assertEqual(sent[-1]["method"], "turn/start")
        exact = sent[-1]["params"]["input"][0]["text"]
        reply({"turn": {"id": "checkpoint"}})
        self.assertEqual(sent[-1]["method"], "turn/start")
        owner.context.event({"method": "item/completed", "params": {"threadId": child.id, "turnId": "checkpoint",
            "item": {"type": "userMessage", "content": [{"type": "text", "text": exact}]}}})
        reply({})
        owner.context.event({"method": "turn/completed", "params": {"threadId": child.id, "turn": {"id": "checkpoint", "status": "interrupted"}}})
        reply({"data": [{"id": "checkpoint", "items": [{"type": "userMessage", "content": [{"type": "text", "text": exact}]}]}]})
        self.assertTrue(self.events[-1]["result"]["contextReplaced"])
        self.assertIn("offlineCheckpoint", generations.find(owner.session.scope, child.id))
        with patch.object(offline, "capture_codex_rollouts"):
            owner.context.dispatch({"controlId": "release", "operation": "release", "contextToken": "native"})
        self.assertTrue(self.events[-1]["result"]["released"])
        entry = generations.find(owner.session.scope, child.id)
        self.assertEqual(entry["activeNativeId"], child.id)
        self.assertEqual(entry["generation"], 1)
        self.assertNotIn("offlineCheckpoint", entry)
        self.assertEqual(child.creation_snapshot, snapshot)

    def test_symlink_and_hardlink_native_metadata_cannot_be_authority(self):
        owner, _, _, snapshot, chat, _ = self.proposal()
        native = chat_dir(self.root, snapshot["childChatId"]) / "native.json"
        original = native.with_name("original.json")
        native.rename(original)
        native.symlink_to(original)
        with self.assertRaisesRegex(ValueError, "symlink"):
            offline.prepare(self.root, chat, "EXACT")
        native.unlink()
        os.link(original, native)
        with self.assertRaisesRegex(ValueError, "private regular"):
            offline.prepare(self.root, chat, "EXACT")

    def test_legacy_codex_input_refusal_never_reverts_and_keeps_durable_barrier(self):
        owner, hub, child, snapshot, chat, path = self.proposal("openai")
        receipt = offline.prepare(self.root, chat, "EXACT")
        path.write_text(json.dumps(chat))
        sent = []
        owner.process.send = sent.append
        owner.process.extra_env = {"CODEX_HOME": str(chat_dir(self.root, "synthetic-parent") / "tmp/codex-home")}
        owner.context = NativeContextControl(owner)
        owner.context.dispatch({"controlId": "legacy", "reason": "compaction", "agentId": child.id,
            "context": "EXACT", "offlineToken": receipt["contextToken"], "holdUntilCommit": True})
        owner.context.event({"id": sent[-1]["id"], "result": {"thread": {"id": child.id, "canAcceptDirectInput": False}}})
        self.assertEqual([item["method"] for item in sent], ["thread/resume"])
        self.assertFalse(self.events[-1]["result"]["ok"])
        self.assertFalse(self.events[-1]["result"].get("contextChanged"))
        self.assertIn("offlineCheckpoint", generations.find(owner.session.scope, child.id))
        self.assertIsNotNone(native_context_checkpoint_boundary(owner.session.scope,
            {"agent_id": "parent-native", "tool_name": "send_input", "tool_input": {"id": child.id}}))
        replies = []
        owner.session.complete_subagent_control = lambda item, result: replies.append(result)
        owner.dispatch({"controlId": "ordinary", "action": "message", "agentId": child.id, "content": "MUST WAIT"})
        self.assertFalse(replies[-1]["ok"])

    def test_truncated_native_utf8_keeps_last_valid_archive_and_never_breaks_close(self):
        owner, _, child, _, chat, _ = self.proposal("openai")
        home = chat_dir(self.root, "synthetic-parent") / "tmp/codex-home"
        rollout = home / "sessions" / ("rollout-" + child.id + ".jsonl")
        rollout.parent.mkdir(parents=True)
        valid = json.dumps({"type": "session_meta", "payload": {"id": child.id}}) + "\n"
        rollout.write_text(valid)
        with patch("engine.chat_isolation.provider_runtime_env", return_value={"CODEX_HOME": str(home)}):
            offline.capture_codex_rollouts(owner)
            for partial in (valid.encode() + b'{"text":"\xc3', valid.encode() + b'{"text":', b'[]\n'):
                rollout.write_bytes(partial)
                offline.capture_codex_rollouts(owner)
                owner.context.close()
                self.assertEqual(generations.load(owner.session.scope)["codexRollouts"][child.id], valid)

    def test_capture_waiting_for_archive_lock_cannot_restore_deleted_rollout(self):
        owner, _, child, _, _, _ = self.proposal("openai")
        home = chat_dir(self.root, "synthetic-parent") / "tmp/codex-home"
        rollout = home / "sessions" / ("rollout-" + child.id + ".jsonl")
        rollout.parent.mkdir(parents=True)
        rollout.write_text(json.dumps({"type": "session_meta", "payload": {"id": child.id}}) + "\n"
                           + json.dumps({"text": "DELETED_ROLLOUT_SENTINEL"}) + "\n")
        original_update = generations.update_journal
        def archive_then_resume_writer(scope, callback):
            def erase(journal):
                journal["codexRollouts"].pop(child.id, None)
                journal["deletedNativeIds"] = [child.id]
            original_update(scope, erase)
            return original_update(scope, callback)
        with patch("engine.chat_isolation.provider_runtime_env", return_value={"CODEX_HOME": str(home)}), \
                patch.object(generations, "update_journal", side_effect=archive_then_resume_writer):
            offline.capture_codex_rollouts(owner)
        self.assertNotIn(child.id, generations.load(owner.session.scope)["codexRollouts"])
        self.assertNotIn("DELETED_ROLLOUT_SENTINEL", generations.path(owner.session.scope).read_text())

    def test_deleted_native_session_cannot_recreate_storage_and_retired_aliases_stay_blocked(self):
        import shutil
        from engine.subagent_store import save_native
        from engine.subagent_scope import archived_native_ids
        owner, _, child, snapshot, _, _ = self.proposal("openai")
        scope = owner.session.scope
        parent = chat_dir(self.root, scope["chat_id"]) / (scope["chat_id"] + ".json")
        parent.write_text(json.dumps({"id": scope["chat_id"], "deletedSubagents": [child.id],
            "deletedSubagentContinuations": [snapshot["childChatId"]]}))
        generations.update_journal(scope, lambda value: value.update(deletedNativeIds=[child.id, "deleted-retired-native"]))
        shutil.rmtree(chat_dir(self.root, snapshot["childChatId"]))
        save_native(scope, child.snapshot(), child)
        self.assertFalse(chat_dir(self.root, snapshot["childChatId"]).exists())
        self.assertTrue({child.id, "deleted-retired-native"} <= archived_native_ids(scope))


if __name__ == "__main__":
    unittest.main()
