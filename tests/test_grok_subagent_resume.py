"""Grok native resume runs share one host child and static file grants."""
import copy
import json
from pathlib import Path
import tempfile
import unittest

from engine.chat_isolation import chat_isolation, path_is_readable
from engine.chat_scope import build_chat_scope
from engine.file_access_hook import Call, decide
from engine.project_layout import chat_file, chat_dir
from engine.stream import Transcript, apply_grok_event
from engine.subagent_name_mcp import naming_scope
from engine.subagent_scope import (capture_subagent_scope, find_native_snapshot,
    load_subagent_scope, native_child_scope, persist_subagent_scope)
from engine.subagent_store import atomic_json
from engine.subagents import SubagentHub


class GrokSubagentResumeTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="yaam-grok-resume-")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.first = self.root / "birth.txt"
        self.later = self.root / "later.txt"
        self.first.write_text("birth")
        self.later.write_text("later")
        self.config = {"provider": "grok", "model": "fixture", "effort": "high",
                       "permissionMode": "grok:default:configured", "conversationId": "parent"}
        self.scope = build_chat_scope({**self.config, "sourceText": str(self.first)}, self.root)
        self.fresh = build_chat_scope({**self.config, "sourceText": str(self.first)+" "+str(self.later)}, self.root)

    def notify(self, hub, native, source=None, kind="subagent_spawned"):
        update = {"sessionUpdate": kind, "subagent_id": native, "child_session_id": native,
                  "parent_session_id": "parent-native", "description": "Verify parser",
                  "subagent_type": "general-purpose", "status": "completed", "output": "done"}
        if source:
            update["resumed_from"] = source
        apply_grok_event(Transcript(), {"method": "_x.ai/session_notification",
            "params": {"sessionId": "parent-native", "update": update}},
            state={"thread_id": "parent-native", "subagents": hub})

    def initial(self, hub):
        child = hub.spawn("spawn-first", "spawn_subagent", {"description": "Verify parser", "prompt": "first"})
        self.notify(hub, "native-first")
        self.notify(hub, "native-first", kind="subagent_finished")
        return child

    def test_two_resumes_keep_one_record_snapshot_old_aliases_and_assignments(self):
        with naming_scope(scope=self.scope, config=self.config) as bridge:
            with chat_isolation(self.scope):
                hub = SubagentHub()
                child = self.initial(hub)
                original = copy.deepcopy(child.creation_snapshot)
            with chat_isolation(self.fresh):
                source = "native-first"
                for number in (2, 3):
                    call, native = f"spawn-{number}", f"native-{number}"
                    self.assertIsNone(decide(self.fresh, Call("spawn_subagent", {
                        "description": "Verify parser again", "resume_from": source}, str(self.root)))[0])
                    resumed = hub.spawn(call, "spawn_subagent", {"description": "Verify parser again",
                        "prompt": f"assignment-{number}", "resume_from": source})
                    self.assertIs(resumed, child)
                    self.notify(hub, native, source)
                    self.assertIs(hub.sessions[native], child)
                    self.notify(hub, native, kind="subagent_finished")
                    source = native
                self.assertEqual(len(bridge.records()), 1)
                self.assertEqual(len(child.messages), 3)
                self.assertEqual(child.creation_snapshot, original)
                self.assertEqual(load_subagent_scope(self.root, original["childChatId"]), original)
                for identity in ("spawn-first", "native-first", "spawn-2", "native-2", "spawn-3", "native-3"):
                    resolved = find_native_snapshot(self.fresh, identity)
                    self.assertEqual(resolved, original, identity)
                    scope = native_child_scope(self.fresh, {"agent_id": identity})
                    self.assertTrue(path_is_readable(self.first, scope), identity)
                    self.assertFalse(path_is_readable(self.later, scope), identity)

    def test_native_resume_notification_reuses_snapshot_without_spawn_call_event(self):
        with naming_scope(scope=self.scope, config=self.config):
            with chat_isolation(self.scope):
                hub = SubagentHub()
                child = self.initial(hub)
                snapshot = copy.deepcopy(child.creation_snapshot)
            with chat_isolation(self.fresh):
                self.notify(hub, "native-resumed", "native-first")
                self.assertIs(hub.sessions["native-resumed"], child)
                self.assertTrue(hub.has_running())
                self.assertEqual(find_native_snapshot(self.fresh, "native-resumed"), snapshot)
                self.assertFalse(path_is_readable(self.later, native_child_scope(self.fresh, {"agent_id": "native-resumed"})))

    def test_late_previous_run_lifecycle_cannot_complete_or_replace_resumed_run(self):
        with naming_scope(scope=self.scope, config=self.config), chat_isolation(self.scope):
            hub = SubagentHub()
            child = self.initial(hub)
            hub.spawn("spawn-second", "spawn_subagent", {"description": "Verify again",
                "prompt": "second", "resume_from": "native-first"})
            self.notify(hub, "native-second", "native-first")
            self.notify(hub, "native-first", kind="subagent_finished")
            self.notify(hub, "native-first")
            self.assertEqual(child.grok_active_native_run, "native-second")
            self.assertTrue(hub.has_running())
            self.notify(hub, "native-second", kind="subagent_finished")
            self.assertFalse(hub.has_running())
            self.assertEqual(len(hub.snapshots()), 1)

    def test_archived_original_or_previous_alias_blocks_every_resume_alias(self):
        with naming_scope(scope=self.scope, config=self.config):
            with chat_isolation(self.scope):
                hub = SubagentHub()
                child = self.initial(hub)
                hub.spawn("spawn-second", "spawn_subagent", {"description": "Verify again",
                    "prompt": "second", "resume_from": "native-first"})
                self.notify(hub, "native-second", "native-first")
                for dismissed in (child.id, "native-first", "native-second"):
                    atomic_json(chat_file(self.root, "parent"), {"id": "parent", "dismissedSubagents": [dismissed]})
                    for target in (child.id, "native-first", "native-second"):
                        self.assertIsNone(find_native_snapshot(self.fresh, target), (dismissed, target))
                        self.assertIsNotNone(decide(self.fresh, Call("spawn_subagent", {
                            "description": "Verify again", "resume_from": target}, str(self.root)))[0])

    def test_ambiguous_index_never_falls_back_to_stale_record_or_direct_snapshot(self):
        snapshot = capture_subagent_scope(self.scope, "native-first")
        persist_subagent_scope(self.root, snapshot["childChatId"], snapshot)
        atomic_json(chat_file(self.root, "parent"), {"id": "parent", "messages": [{"role": "assistant",
            "subagents": [{"id": "native-first", "aliases": ["reused-alias"]}]}]})
        atomic_json(chat_dir(self.root, "parent") / "subagent-index.json", {
            "version": 1, "agents": {"native-first": None, "reused-alias": None}})
        for target in ("native-first", "reused-alias"):
            self.assertIsNone(find_native_snapshot(self.fresh, target))
            self.assertIsNotNone(decide(self.fresh, Call("spawn_subagent", {
                "description": "Verify again", "resume_from": target}, str(self.root)))[0])

    def test_ambiguous_saved_alias_without_index_is_denied(self):
        for ident in ("native-first", "native-second"):
            snapshot = capture_subagent_scope(self.scope, ident)
            persist_subagent_scope(self.root, snapshot["childChatId"], snapshot)
        atomic_json(chat_file(self.root, "parent"), {"id": "parent", "messages": [{"role": "assistant",
            "subagents": [{"id": ident, "aliases": ["reused-alias"]} for ident in ("native-first", "native-second")]}]})
        self.assertIsNone(find_native_snapshot(self.fresh, "reused-alias"))

    def test_unknown_or_malformed_resume_target_cannot_get_a_new_birth_snapshot(self):
        for target in ("other-child", "", None, ["other-child"]):
            self.assertIsNotNone(decide(self.fresh, Call("spawn_subagent", {
                "description": "Verify again", "resume_from": target}, str(self.root)))[0])


if __name__ == "__main__":
    unittest.main()
