"""Storage prerequisites and remaining boundary for native child replacement.

These exercise existing host storage with synthetic children. They do not
implement a generation transaction or claim production compaction support.
"""
import copy
import json
from pathlib import Path
import tempfile
import unittest

from engine.chat_scope import build_chat_scope
from engine.chat_isolation import path_is_readable
from engine.project_layout import chat_file
from engine.subagent_scope import (capture_subagent_scope, find_native_snapshot,
    native_child_scope, native_context_checkpoint_boundary, persist_subagent_scope, snapshot_path)
from engine.subagent_store import child_id, ensure_conversation, save_native


class ChildReplacementStorageFeasibilityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="yaam-child-generation-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.original_file = self.root / "original-attachment.txt"
        self.later_file = self.root / "later-attachment.txt"
        self.original_file.write_text("Original fixture")
        self.later_file.write_text("Later fixture")
        self.parent_file = chat_file(self.root, "fixture-parent")
        self.parent_file.parent.mkdir(parents=True)
        self.parent_file.write_text(json.dumps({"id": "fixture-parent", "messages": [{"role": "user",
            "content": "Synthetic parent", "attachments": [{"path": str(self.original_file)}]}]}))
        self.parent = build_chat_scope({"conversationId": "fixture-parent"}, self.root)
        self.snapshot = capture_subagent_scope(self.parent, "native-original", provider="claude",
            model="selected-model", effort="selected-effort", permission_mode="ask",
            mcp_servers=[{"server": "fixture-server", "kind": "mcp"}])
        self.logical_id = self.snapshot["childChatId"]
        persist_subagent_scope(self.root, self.logical_id, self.snapshot)
        self.record = {"id": "native-original", "title": "Original logical child", "status": "waiting",
                       "nativeStatus": "completed", "input": "OLD_NATIVE_INPUT", "output": "OLD_NATIVE_OUTPUT"}
        ensure_conversation(self.parent, self.record, self.snapshot)
        save_native(self.parent, self.record)
        self.child_file = chat_file(self.root, self.logical_id)

    def bind_alias(self, identity="native-replacement"):
        self.record["aliases"] = [identity]
        save_native(self.parent, self.record)

    def test_alias_keeps_logical_folder_and_exact_creation_snapshot(self):
        before_snapshot = snapshot_path(self.root, self.logical_id).read_bytes()
        before_chat = self.child_file.read_bytes()
        self.bind_alias()
        self.assertEqual(child_id(self.parent, self.record), self.logical_id)
        self.assertEqual(find_native_snapshot(self.parent, "native-replacement"), self.snapshot)
        self.assertEqual(snapshot_path(self.root, self.logical_id).read_bytes(), before_snapshot)
        self.assertEqual(self.child_file.read_bytes(), before_chat)

    def test_alias_cannot_inherit_later_parent_grants(self):
        self.bind_alias()
        document = json.loads(self.parent_file.read_text())
        document["messages"].append({"role": "user", "content": "New synthetic grant",
                                      "attachments": [{"path": str(self.later_file)}]})
        self.parent_file.write_text(json.dumps(document))
        current_parent = build_chat_scope({"conversationId": "fixture-parent"}, self.root)
        replacement = native_child_scope(current_parent, {"agent_id": "native-replacement"})
        self.assertTrue(path_is_readable(self.later_file, current_parent))
        self.assertFalse(path_is_readable(self.later_file, replacement))
        self.assertTrue(path_is_readable(self.original_file, replacement))
        self.assertFalse(path_is_readable(self.parent_file, replacement))
        self.assertEqual(replacement["subagent_configuration"], {
            key: self.snapshot[key] for key in ("provider", "model", "effort", "permissionMode", "mcpServers")})

    def test_old_native_history_is_preserved_when_alias_is_added(self):
        self.bind_alias()
        original = json.loads((self.child_file.parent / "native.json").read_text())
        self.assertEqual(original["input"], "OLD_NATIVE_INPUT")
        self.assertEqual(original["output"], "OLD_NATIVE_OUTPUT")
        self.assertEqual(original["chatId"], self.logical_id)
        self.assertEqual(original["aliases"], ["native-replacement"])

    def test_alias_collision_denies_instead_of_stealing_another_snapshot(self):
        self.bind_alias()
        sibling = capture_subagent_scope(self.parent, "native-unrelated", provider="claude")
        persist_subagent_scope(self.root, sibling["childChatId"], sibling)
        unrelated = {"id": "native-unrelated", "aliases": ["native-replacement"], "status": "waiting"}
        ensure_conversation(self.parent, unrelated, sibling)
        save_native(self.parent, unrelated)
        self.assertIsNone(find_native_snapshot(self.parent, "native-replacement"))

    def test_current_aliases_do_not_retire_old_native_generation(self):
        self.bind_alias()
        # This records the remaining production gap, not a successful
        # replacement: both native IDs still resolve to the same permissions.
        old = native_child_scope(self.parent, {"agent_id": "native-original"})
        new = native_child_scope(self.parent, {"agent_id": "native-replacement"})
        self.assertEqual(old["chat_id"], new["chat_id"])
        self.assertEqual(old["subagent_native_id"], "native-original")
        self.assertEqual(new["subagent_native_id"], "native-original")

    def test_current_checkpoint_lock_blocks_both_generation_aliases(self):
        self.bind_alias()
        locked = copy.deepcopy(self.parent)
        locked["native_context_locked_ids"] = ["native-original"]
        self.assertIsNotNone(native_context_checkpoint_boundary(locked, {"agent_id": "native-original"}))
        self.assertIsNotNone(native_context_checkpoint_boundary(locked, {"agent_id": "native-replacement"}))
        # A generation gate must distinguish active/retired IDs: retaining
        # this existing canonical lock after commit would block the successor.


if __name__ == "__main__":
    unittest.main()
