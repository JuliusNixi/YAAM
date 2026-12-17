"""Folder attachments grant bounded reads to the host and to the model's own tool calls."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.chat_isolation import chat_isolation, path_is_readable
from engine.chat_preview_mcp import publish_file
from engine.chat_scope import attachment_path_is_authorized, build_chat_scope
from engine.file_access import Policy, canonical


class AttachmentDirectoryIsolationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="YAAM-attached-directory-")
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name).resolve()
        self.root = self.base / "project"
        (self.root / "YAAM-data/chats/own").mkdir(parents=True)
        (self.root / "YAAM-data/chats/own/own.json").write_text(json.dumps({"id": "own", "messages": []}))
        self.memory = self.base / "provider/memories/shared.md"
        self.memory.parent.mkdir(parents=True)
        self.memory.write_text("synthetic private memory")
        private = patch("engine.chat_isolation._private_paths", return_value=(self.memory.parent,))
        private.start()
        self.addCleanup(private.stop)

    def file(self, relative):
        result = self.root / relative
        result.parent.mkdir(parents=True, exist_ok=True)
        result.write_text("synthetic attachment")
        return result

    def scope(self, directory, **extra):
        return build_chat_scope({"conversationId": "own", "input": "Read the attached folder",
                                 "attachments": [{"path": str(directory), "kind": "folder"}],
                                 **extra}, self.root)

    def assert_access(self, scope, target, expected):
        """The host's reads and the model's own reads (the file-access hook) agree."""
        self.assertEqual(path_is_readable(target, scope), expected, str(target))
        self.assertEqual(Policy(scope).can_read(canonical(target)), expected, f"hook: {target}")

    def test_selected_ordinary_folders_in_guarded_stores_are_readable_and_publishable(self):
        for branch in ("outputs/imported", "output/imported", "tmp/imported",
                       ".YAAM/media/imported", "YAAM-data/media/imported", "YAAM-data/.attachments/imported"):
            with self.subTest(branch=branch):
                target = self.file(branch + "/nested/document.txt")
                directory = self.root / branch
                scope = self.scope(directory)
                self.assert_access(scope, target, True)
                self.assertTrue(attachment_path_is_authorized(target, scope))
                with chat_isolation(scope):
                    self.assertEqual(publish_file(self.root, str(target))["YAAM_chat_preview"]["path"], str(target))
                # A granted folder takes new files; its files change only after approval.
                self.assertFalse(Policy(scope).can_modify(canonical(target)))
                self.assertTrue(Policy(scope).can_create(canonical(target.parent / "new.txt")))
                sibling = self.file(str(Path(branch).parent / "unselected/secret.txt"))
                self.assert_access(scope, sibling, False)

    def test_broad_attachments_exclude_all_private_namespaces(self):
        public = self.file("outputs/imported/document.txt")
        private = [self.file(relative) for relative in (
            "kb/unselected.txt", "chats/other.json", "YAAM-data/.attachments/not-selected.txt",
            "output/chats/other/secret.txt", "outputs/chats/other/secret.txt",
            "tmp/chats/other/secret.txt", ".YAAM/media/chats/other/secret.txt",
            "YAAM-data/chats/other/media/secret.txt", "YAAM-data/media/secret.txt")]
        for directory in (self.base, self.root, self.root / "outputs", self.root / "tmp"):
            with self.subTest(directory=directory):
                scope = self.scope(directory)
                for target in private + [self.memory]:
                    self.assert_access(scope, target, False)
                self.assert_access(scope, self.root / "YAAM-data/chats/own/own.json", True)
                self.assert_access(scope, self.root / "YAAM-data/chats/own/output/generated.txt", True)
                if directory != self.root / "tmp":
                    self.assert_access(scope, public, True)

    def test_explicit_chat_subfolder_is_allowed_without_granting_other_chat(self):
        target = self.file("YAAM-data/chats/own/output/attached/nested/file.txt")
        # A compact-mode scope has no writable fallback: the attachment must
        # itself confer this read permission after persistence.
        record = {"id": "own", "messages": [{"role": "user", "attachments": [
            {"path": str(target.parent.parent), "kind": "folder"}]}]}
        (self.root / "YAAM-data/chats/own/own.json").write_text(json.dumps(record))
        scope = build_chat_scope({"conversationId": "own", "mode": "compact"}, self.root)
        self.assert_access(scope, target, True)
        self.assert_access(scope, self.file("outputs/chats/other/secret.txt"), False)
        self.assert_access(scope, self.file("tmp/chats/own/provider-hidden/secret.txt"), False)

    def test_direct_private_folder_is_not_promoted_even_in_a_malformed_host_snapshot(self):
        for relative in ("outputs/chats/other/secret", "tmp/chats/own/provider-secret",
                         "chats/private", "outputs/chats"):
            target = self.file(relative + "/private.txt")
            scope = self.scope(self.root / "outputs")
            scope["write_dirs"] = []
            scope["attachment_dirs"] = [str(target.parent)]
            with self.subTest(relative=relative):
                self.assert_access(scope, target, False)

    def test_symlink_escape_and_replaced_selected_directory_do_not_grant_reads(self):
        target = self.file("outputs/selected/file.txt")
        other = self.file("outputs/other/file.txt")
        alias = target.parent / "escape.txt"
        alias.symlink_to(other)
        scope = self.scope(target.parent)
        self.assert_access(scope, target, True)
        self.assert_access(scope, alias, False)
        target.parent.rename(self.root / "outputs/previous-selected")
        target.parent.symlink_to(other.parent, target_is_directory=True)
        self.assert_access(scope, target, False)

    def test_relocated_private_store_is_excluded_without_enumeration(self):
        self.file("outputs/chats/other/private.txt")
        moved = self.base / "relocated-chat-outputs"
        (self.root / "outputs").rename(moved)
        (self.root / "outputs").symlink_to(moved, target_is_directory=True)
        # Avoid own writable dirs here: they deliberately reject relocated
        # stores. The attachment grant must not defeat that check either.
        scope = {"root": str(self.root), "chat_id": "own", "read_chat_ids": ["own"],
                 "read_paths": [], "write_dirs": [], "attachment_dirs": [str(self.base)]}
        target = moved / "chats/other/private.txt"
        self.assert_access(scope, target, False)
        scope["attachment_dirs"] = [str(target.parent)]
        self.assert_access(scope, target, False)


if __name__ == "__main__":
    unittest.main()
