"""Transactional rewind against real, isolated project permission stores."""
import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from engine import chat_access, chat_management_store, chat_rewind_permissions as rewind
from engine.chat_isolation import path_is_readable
from engine.chat_scope import build_chat_scope
from engine.file_access import Policy
from engine.project_layout import chat_file, chats_dir
from engine.storage_io import atomic_json
from engine.subagent_scope import (capture_subagent_scope, delegate_subagent_access,
                                  persist_subagent_scope)


class PermissionRewindTests(unittest.TestCase):
    def setUp(self):
        project = tempfile.TemporaryDirectory(prefix="rewind-")
        self.addCleanup(project.cleanup)
        self.root = Path(project.name).resolve()
        self.id = "chat-test"
        self.path = chat_file(self.root, self.id)
        self.path.parent.mkdir(parents=True)
        self.before = {"id": self.id, "messages": [], "kb": [], "permissionMode": "ask"}
        self.save(self.before)

    def save(self, data):
        atomic_json(self.path, data)

    def target(self, name):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
        return str(path)

    def append(self, text="original", **fields):
        row = dict(role="user", content=text, **fields)
        token = rewind.capture_permissions(self.root, self.id, self.before, row, len(self.before["messages"]))
        self.before["messages"].append(row)
        self.save(self.before)
        return token

    def prepare(self, index=0, **replacement):
        edited = copy.deepcopy(self.before)
        edited["messageDeletionVersion"] = "next-" + self.before.get("messageDeletionVersion", "")
        edited["messages"] = edited["messages"][:index] + [dict(role="user", content="new", **replacement)]
        plan = rewind.prepare_permission_rewind(self.root, self.id, self.before, index, edited)
        return json.loads(json.dumps(plan)), edited

    def apply(self, plan, edited):
        rewind.apply_permission_rewind(self.root, self.id, plan, lambda: self.save(edited))
        self.before = edited

    def scope(self):
        return build_chat_scope({"conversationId": self.id}, self.root)

    def store(self):
        return self.root / "YAAM-data" / ".chat-metadata" / "permission-history" / self.id

    def test_exact_restore_reacquires_only_edited_row_and_prunes_suffix(self):
        keep = self.target("keep.txt")
        former = self.target("former.txt")
        changed = self.target("changed.txt")
        typed = self.target("typed.txt")
        base_kb = self.target("kb/base")
        late_kb = self.target("kb/late")
        folder = Path(self.target("selected/file")).parent
        self.before["kb"] = [{"kind": "file", "path": "base"}]
        self.append("prima")
        old_grant, = chat_access.grant(self.root, self.id, [keep], "write")
        chat_access.record_created(self.root, self.id, [keep])
        chat_access.revoke(self.root, self.id, chat="pre-revoked")
        expected = chat_access.load(self.root, self.id)
        token = self.append("discarded sentence @former:read " + typed, attachments=[{"path": former}],
                            chatTargets=[{"id": "former"}])
        chat_access.revoke(self.root, self.id, grant_id=old_grant["id"])
        chat_access.grant(self.root, self.id, [former], "delete", declared="discarded declaration")
        self.before["kb"] = [{"kind": "file", "path": "late"}]
        self.before["permissionMode"] = "auto"
        self.before["subagentScope"] = {"untrusted-grant": former}
        suffix = self.append("suffix")
        self.before["messages"].append({"role": "assistant", "content": "discarded answer"})
        self.save(self.before)
        chat_access.record_created(self.root, self.id, [former])
        chat_access.revoke(self.root, self.id, path=changed)
        stale = self.scope()
        plan, edited = self.prepare(1, attachments=[{"kind": "folder", "path": str(folder)}, {"path": changed}],
                                    promptText="Usa @fresh:read", chatTargets=[{"id": "fresh"}])
        self.assertNotIn(former, json.dumps([plan, edited]))
        self.assertNotIn("discarded", json.dumps([plan, edited]))
        self.assertEqual(edited["messages"][-1][rewind.ROW_FIELD], token)
        self.apply(plan, edited)
        self.assertEqual(chat_access.load(self.root, self.id), expected)
        self.assertEqual(chat_access.load_created(self.root, self.id), {keep})
        scope = self.scope()
        self.assertEqual(scope["read_chat_ids"], [self.id, "fresh"])
        self.assertEqual(scope["attachment_dirs"], [str(folder)])
        self.assertEqual(scope["attachment_paths"], [changed])
        self.assertEqual(scope["knowledge_base_paths"], [base_kb])
        self.assertEqual(edited["permissionMode"], "ask")
        for path in (typed, former, late_kb):
            self.assertFalse(path_is_readable(path, scope))
        self.assertFalse(path_is_readable(former, stale))
        with self.assertRaises(rewind.PermissionHistoryUnavailable):
            chat_access.effective_scope(stale)
        self.assertFalse((self.store() / "rows" / (suffix + ".json")).exists())
        self.assertFalse((self.path.parent / chat_access.ACCESS_FILE).exists())

    def test_repeated_rewind_after_row_moves_and_revoked_writes_survive(self):
        target = self.target("file")
        self.append("positional predecessor")
        grant, = chat_access.grant(self.root, self.id, [target], "write")
        chat_access.revoke(self.root, self.id, grant_id=grant["id"])
        expected = chat_access.load(self.root, self.id)
        token = self.append()
        del self.before["messages"][0]
        self.save(self.before)
        for _ in range(2):
            chat_access.grant(self.root, self.id, [target], "delete")
            plan, edited = self.prepare()
            self.apply(plan, edited)
            self.assertEqual(chat_access.load(self.root, self.id), expected)
            self.assertEqual(self.before["messages"][0][rewind.ROW_FIELD], token)
        self.assertFalse((self.store() / plan["previousBranch"]).exists())

    def mail(self, identity, path, target=None):
        file = self.root / "YAAM-data/.chat-metadata/.chat-messages.json"
        file.parent.mkdir(parents=True, exist_ok=True)
        data = json.loads(file.read_text()) if file.exists() else {"version": 1, "transfers": []}
        data["transfers"].append(dict(id=identity, sourceId="sender", targetId=target or self.id,
            createdAt="2026-01-01T10:00:00Z", status="processing", attachments=[dict(path=path, access="write")],
            chatPermissions=[dict(chatId="contact-" + identity, access="message")]))
        atomic_json(file, data)

    def test_mail_ownership_and_independent_conversations(self):
        early, late = self.target("early"), self.target("late")
        chats = chats_dir(self.root)
        def own(name, actor):
            chat_management_store.record_creation(chats, "chat", name, "same-date", actor)
        self.mail("prior", early)
        own("prior", self.id)
        self.append()
        self.mail("discard", late)
        self.mail("neighbour", late, "other")
        own("discard", self.id)
        own("neighbour", "other")
        folder = "folder-1234567890abcdef"
        chat_management_store.record_creation(chats, "folder", folder, "stamp", self.id)
        plan, edited = self.prepare()
        self.apply(plan, edited)
        self.mail("fresh", early)
        scope = self.scope()
        self.assertEqual(set(scope["message_chat_ids"]), {"contact-prior", "contact-fresh"})
        self.assertEqual({row["id"] for row in scope["reply_requests"]}, {"prior", "fresh"})
        self.assertFalse(Policy(scope).can_modify(late))
        self.assertTrue(Policy(scope).can_modify(early))
        ownership = chat_management_store.ownership(chats)
        self.assertEqual(ownership["chats"]["discard"], {"creatorChatId": self.id, "createdAt": ""})
        self.assertEqual(ownership["folders"][folder]["createdAt"], "")
        self.assertEqual(ownership["chats"]["neighbour"]["createdAt"], "same-date")
        own("fresh", self.id)
        self.assertEqual(chat_management_store.ownership(chats)["chats"]["fresh"]["createdAt"], "same-date")
        other = build_chat_scope({"conversationId": "other"}, self.root)
        self.assertTrue(Policy(other).can_modify(late))

    def test_restore_child_snapshot_including_tools_and_mcp(self):
        external = self.target("delegated")
        parent = self.scope()
        parent.pop("derived_scope")
        parent["tool_grants"] = ["Read"]
        snapshot = capture_subagent_scope(parent, "worker")
        child = snapshot["childChatId"]
        persist_subagent_scope(self.root, child, snapshot)
        self.id = child
        self.path = chat_file(self.root, child)
        self.before = {"id": child, "messages": [], "subagentOrigin": {"id": "worker", "chatId": "chat-test"}}
        self.save(self.before)
        self.append()
        chat_access.grant(self.root, "chat-test", [external], "write")
        parent["tool_grants"].append("Write")
        mcp = {"kind": "mcp", "server": "sample", "name": "sample_tool"}
        parent["mcp_servers"] = [mcp]
        delegate_subagent_access(parent, child, [external], access="write", tools=["Write"], mcp_servers=[mcp])
        self.assertTrue(Policy(self.scope()).can_modify(external))
        plan, edited = self.prepare()
        self.apply(plan, edited)
        scope = self.scope()
        self.assertFalse(Policy(scope).can_read(external))
        self.assertEqual(scope["tool_grants"], ["Read"])
        self.assertEqual(scope["mcp_servers"], [])
        delegate_subagent_access(parent, child, [external], access="read")
        self.assertTrue(Policy(self.scope()).can_read(external))
        self.assertFalse(Policy(self.scope()).can_modify(external))

    def test_legacy_and_invalid_checkpoint_fail_closed(self):
        self.before["messages"] = [{"role": "user", "content": "Legacy text."}]
        self.save(self.before)
        plan, edited = self.prepare()
        self.apply(plan, edited)
        self.assertEqual(self.scope()["read_chat_ids"], [self.id])
        del self.before["messages"][0][rewind.ROW_FIELD]
        self.save(self.before)
        with self.assertRaises(rewind.PermissionHistoryUnavailable):
            self.prepare()
        self.before["messages"][0][rewind.ROW_FIELD] = "../other"
        self.save(self.before)
        with self.assertRaises(ValueError):
            self.prepare()

    def test_legacy_with_revoke_cannot_guess_previous_grant(self):
        self.before["messages"] = [{"role": "user", "content": "ok"}]
        self.save(self.before)
        grant, = chat_access.grant(self.root, self.id, [self.target("file")], "write")
        chat_access.revoke(self.root, self.id, grant_id=grant["id"])
        with self.assertRaises(rewind.PermissionHistoryUnavailable):
            self.prepare()
        self.assertEqual(rewind.permission_generation(self.root, self.id), "")

    def test_failure_and_replay_preserve_new_generation_updates(self):
        self.append()
        plan, edited = self.prepare()
        target = self.target("later")
        chat_access.grant(self.root, self.id, [target], "write")
        def failed():
            raise OSError("transcript write failed")
        with self.assertRaisesRegex(OSError, "transcript"):
            rewind.apply_permission_rewind(self.root, self.id, plan, failed)
        self.assertTrue(Policy(self.scope()).can_modify(target))
        self.apply(plan, edited)
        self.assertFalse(Policy(self.scope()).can_modify(target))
        chat_access.grant(self.root, self.id, [target], "delete")
        rewind.apply_permission_rewind(self.root, self.id, plan, lambda: self.fail("duplicate transcript write"))
        self.assertTrue(Policy(self.scope()).can_delete(target))

    def test_racing_writer_after_commit_and_delayed_approval(self):
        self.append()
        plan, edited = self.prepare()
        path = self.target("race")
        started = threading.Event()
        wrote = threading.Event()
        def writer():
            started.set()
            chat_access.grant(self.root, self.id, [path], "read")
            wrote.set()
        with ThreadPoolExecutor(max_workers=1) as pool:
            futures = []
            def commit():
                futures.append(pool.submit(writer))
                self.assertTrue(started.wait(5))
                self.assertFalse(wrote.is_set())
                self.save(edited)
            rewind.apply_permission_rewind(self.root, self.id, plan, commit)
            futures[0].result(timeout=5)
        self.assertTrue(path_is_readable(path, self.scope()))
        with self.assertRaises(rewind.PermissionHistoryUnavailable):
            chat_access.grant(self.root, self.id, [path], "delete", expected_generation="")
        with self.assertRaises(rewind.PermissionHistoryUnavailable):
            chat_access.record_created(self.root, self.id, [path], expected_generation="")

    def test_conflicts_and_pruning(self):
        keep = self.append()
        plan, edited = self.prepare()
        discard = self.append("concurrent")
        with self.assertRaisesRegex(ValueError, "conflitto"):
            self.apply(plan, edited)
        ref = rewind.capture_permissions(self.root, self.id, self.before, {"role": "user"}, 2)
        self.assertEqual(rewind.prune_permission_checkpoints(self.root, self.id, [keep, discard]), 1)
        self.assertFalse((self.store() / "rows" / (ref + ".json")).exists())

    def test_unsafe_or_corrupt_sources_abort_capture(self):
        path = chat_access.access_path(self.root, self.id)
        path.write_text("{")
        with self.assertRaises(ValueError):
            self.append()
        path.unlink()
        path.symlink_to(self.path)
        with self.assertRaises(ValueError):
            self.append()
        self.assertEqual(self.before["messages"], [])

    def test_revoked_read_tag_does_not_restore_indirect_file_access(self):
        private_file = self.target("reference.txt")
        tagged = chat_file(self.root, "tagged")
        tagged.parent.mkdir()
        atomic_json(tagged, {"id": "tagged", "messages": [
            {"role": "user", "attachments": [{"path": private_file}]}]})
        self.append("Leggi @tagged:read", chatTargets=[{"id": "tagged"}])
        self.assertTrue(path_is_readable(private_file, self.scope()))
        chat_access.revoke(self.root, self.id, chat="tagged")
        self.append("Read @tagged:read", chatTargets=[{"id": "tagged"}], sentAt="2099-01-01")
        self.assertTrue(path_is_readable(private_file, self.scope()))
        plan, edited = self.prepare(1)
        self.apply(plan, edited)
        self.assertFalse(path_is_readable(private_file, self.scope()))

    def test_later_child_references_in_transcript_and_index_stay_inactive(self):
        from engine.subagent_scope import find_native_snapshot, indexed_child_ids
        parent = self.scope()
        self.append()
        snapshot = capture_subagent_scope(parent, "later-worker")
        child = snapshot["childChatId"]
        persist_subagent_scope(self.root, child, snapshot)
        atomic_json(chat_file(self.root, child), {"id": child, "subagentOrigin": {
            "id": "later-worker", "chatId": self.id}})
        atomic_json(self.path.parent / "subagent-index.json", {"version": 1, "agents": {"later-worker": child}})
        self.before["subagents"] = [{"id": "later-worker", "continuationId": child}]
        self.save(self.before)
        self.assertIn(child, self.scope()["read_chat_ids"])
        plan, edited = self.prepare()
        self.apply(plan, edited)
        scope = self.scope()
        self.assertNotIn(child, scope["read_chat_ids"])
        self.assertNotIn(child, indexed_child_ids(scope))
        self.assertIsNone(find_native_snapshot(scope, "later-worker"))
        self.assertFalse(path_is_readable(chat_file(self.root, child), scope))

    def test_external_files_created_by_a_surviving_child(self):
        snapshot = capture_subagent_scope(self.scope(), "worker")
        child = snapshot["childChatId"]
        persist_subagent_scope(self.root, child, snapshot)
        atomic_json(chat_file(self.root, child), {"id": child, "subagentOrigin": {
            "id": "worker", "chatId": self.id}})
        atomic_json(self.path.parent / "subagent-index.json", {"version": 1, "agents": {"worker": child}})
        first, later, fresh = (self.target(name) for name in ("first", "later", "fresh"))
        chat_access.record_created(self.root, child, [first])
        self.append()
        chat_access.record_created(self.root, child, [later])
        self.assertTrue(Policy(self.scope()).can_modify(later))
        plan, edited = self.prepare()
        self.apply(plan, edited)
        chat_access.record_created(self.root, child, [fresh])
        policy = Policy(self.scope())
        self.assertTrue(policy.can_modify(first))
        self.assertTrue(policy.can_modify(fresh))
        self.assertFalse(policy.can_read(later))
        self.assertEqual(chat_access.load_created(self.root, child), {first, later, fresh})

    def test_failed_stage_is_inactive_and_next_commit_removes_it(self):
        self.append()
        path = self.target("later")
        chat_access.grant(self.root, self.id, [path], "write")
        failed, _ = self.prepare()
        write = rewind._write
        def partial(destination, value):
            if destination.name == "excluded.json":
                raise OSError("disk full")
            return write(destination, value)
        with patch.object(rewind, "_write", side_effect=partial), self.assertRaisesRegex(OSError, "disk full"):
            rewind.apply_permission_rewind(self.root, self.id, failed, lambda: self.fail("premature commit"))
        self.assertTrue(Policy(self.scope()).can_modify(path))
        plan, edited = self.prepare()
        self.apply(plan, edited)
        self.assertFalse((self.store() / failed["branch"]).exists())
        self.assertFalse(path_is_readable(path, self.scope()))

    def test_missing_active_decisions_never_authorize_revoked_derived_paths(self):
        self.append()
        plan, edited = self.prepare()
        self.apply(plan, edited)
        chat_access.access_path(self.root, self.id).unlink()
        with self.assertRaises(FileNotFoundError):
            self.scope()
        with self.assertRaises(FileNotFoundError):
            self.append()

    def test_process_crash_on_either_side_of_transcript_rename(self):
        self.append()
        for after in (False, True):
            target = self.target("post-turn")
            chat_access.grant(self.root, self.id, [target], "write")
            plan, edited = self.prepare()
            script = """
import json, os, sys
from pathlib import Path
from engine import chat_rewind_permissions as rewind
from engine.project_layout import chat_file
from engine.storage_io import atomic_json
root, cid, plan, edited, after = json.load(sys.stdin)
def crash():
    if after:
        atomic_json(chat_file(root, cid), edited)
    os._exit(47)
rewind.apply_permission_rewind(root, cid, plan, crash)
"""
            result = subprocess.run([sys.executable, "-c", script], cwd=Path(__file__).resolve().parents[1],
                                    input=json.dumps([str(self.root), self.id, plan, edited, after]),
                                    text=True, timeout=15, capture_output=True)
            self.assertEqual(result.returncode, 47, result.stderr)
            self.assertEqual(Policy(self.scope()).can_modify(target), not after)
            self.apply(plan, edited)
            self.assertFalse(Policy(self.scope()).can_modify(target))


if __name__ == "__main__":
    unittest.main()
