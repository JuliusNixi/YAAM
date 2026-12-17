"""Explicit attachment capabilities are shared across provider preview paths."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from engine.chat_isolation import chat_isolation, path_is_readable
from engine.chat_scope import attachment_path_is_authorized, build_chat_scope
from engine.conversation_isolation_mcp import scope_snapshot


class AttachmentScopeTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="YAAM-attachment-grants-")
        self.addCleanup(self.directory.cleanup)
        self.base = Path(self.directory.name).resolve()
        self.root = self.base / "project"
        (self.root / "chats").mkdir(parents=True)
        self.home = self.base / "home"
        self.home.mkdir()
        environment = patch.dict(os.environ, {
            "HOME": str(self.home), "CODEX_HOME": str(self.home / ".codex"),
            "CLAUDE_CONFIG_DIR": str(self.home / ".claude"), "GROK_HOME": str(self.home / ".grok"),
        })
        environment.start()
        self.addCleanup(environment.stop)

    def file(self, path):
        target = self.base / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("synthetic attachment", encoding="utf-8")
        return target

    def save(self, identity="own", messages=None):
        path = self.root / "YAAM-data/chats" / identity / (identity + ".json")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps({"id": identity, "messages": messages or []}), encoding="utf-8")

    def scope(self, **extra):
        return build_chat_scope({"conversationId": "own", "input": "Read attached", **extra}, self.root)

    def test_current_and_historical_files_are_explicit_without_at_tags(self):
        old = self.file("outside/old notes.pdf")
        current = self.file("outside/current.pdf")
        unselected = self.file("outside/unselected.pdf")
        self.save(messages=[{"role": "user", "content": "Read attached", "attachments": [{"path": str(old)}]}])
        for provider in ("openai", "claude", "grok"):
            with self.subTest(provider=provider):
                scope = self.scope(provider=provider, attachments=[{"path": str(current)}])
                self.assertCountEqual(scope["attachment_paths"], [str(old), str(current)])
                self.assertTrue(attachment_path_is_authorized(old, scope))
                self.assertTrue(attachment_path_is_authorized(current, scope))
                self.assertFalse(path_is_readable(unselected, scope))
                self.assertFalse(attachment_path_is_authorized(unselected, scope))
                snapshot = scope_snapshot(scope)
                self.assertCountEqual(snapshot["attachmentFiles"], [str(old), str(current)])

    def test_unsaved_current_prompt_attachments_and_folder_children(self):
        child = self.file("folder/nested/data.csv")
        sibling = self.file("folder-other/data.csv")
        request = {"role": "user", "content": "Use attached", "attachments": [
            {"kind": "folder", "path": str(self.base / "folder")}]}
        prompt = "Current user message (JSON):\n\n" + json.dumps(request)
        scope = self.scope(prompt=prompt)
        self.assertEqual(scope["attachment_dirs"], [str(self.base / "folder")])
        self.assertTrue(attachment_path_is_authorized(child, scope))
        self.assertFalse(attachment_path_is_authorized(sibling, scope))
        with chat_isolation(scope):
            self.assertTrue(attachment_path_is_authorized(child))

    def test_historical_folder_grant_is_retained_during_compaction(self):
        child = self.file("folder/nested/data.csv")
        self.save(messages=[{"role": "user", "content": "Read", "attachments": [
            {"kind": "folder", "path": str(self.base / "folder")}]}])
        scope = self.scope(mode="compact")
        self.assertTrue(attachment_path_is_authorized(child, scope))
        self.assertEqual(scope["write_dirs"], [])

    def test_assistant_transfer_tagged_chat_and_incidental_text_never_grant(self):
        target = self.file("outside/secret.pdf")
        attachment = {"path": str(target)}
        for record in [
            {"role": "assistant", "attachments": [attachment], "content": f"[File]({target})"},
            {"role": "assistant", "content": f"File: `{target}`"},
            {"role": "user", "attachments": [attachment], "transfer": True},
            {"role": "user", "attachments": [attachment], "sourceChatId": "other"},
        ]:
            with self.subTest(record=record):
                self.save(messages=[record])
                scope = self.scope()
                self.assertFalse(attachment_path_is_authorized(target, scope))
                self.assertFalse(path_is_readable(target, scope))
        # A path the user typed counts as an attachment.
        self.save(messages=[{"role": "user", "content": f"Example: {target}"}])
        self.assertTrue(attachment_path_is_authorized(target, self.scope()))
        self.save(messages=[])
        self.save("other", [{"role": "user", "content": "Read", "attachments": [attachment]}])
        scope = self.scope(input="Read @Other", chatTargets=[{"id": "other", "name": "Other"}],
                           chatMentionTargets=["other"])
        self.assertIn("other", scope["read_chat_ids"])
        self.assertFalse(attachment_path_is_authorized(target, scope))
        prompt = "Current user message (JSON):\n\n" + json.dumps({
            "role": "user", "attachments": [attachment]})
        scope = build_chat_scope({"conversationId": "own", "prompt": prompt}, self.root)
        self.assertFalse(attachment_path_is_authorized(target, scope))

    def test_file_snapshot_rejects_replacement_and_rebuilt_scope_rejects_alias(self):
        original = self.file("outside/original.pdf")
        replacement = self.file("outside/replacement.pdf")
        scope = self.scope(attachments=[{"path": str(original)}])
        self.assertEqual(scope["attachment_paths"], [str(original)])
        self.assertTrue(attachment_path_is_authorized(original, scope, resolved_path=original))
        self.assertFalse(attachment_path_is_authorized(original, scope, resolved_path=replacement))
        self.save(messages=[{"role": "user", "attachments": [{"path": str(original)}]}])
        original.unlink()
        original.symlink_to(replacement)
        self.assertFalse(attachment_path_is_authorized(original, scope))
        rebuilt = self.scope()
        self.assertEqual(rebuilt["attachment_paths"], [])
        self.assertFalse(attachment_path_is_authorized(original, rebuilt))

    def test_folder_symlink_escape_and_replacement_are_rejected(self):
        child = self.file("selected/data.csv")
        outside = self.file("outside/data.csv")
        alias = self.base / "selected/link.csv"
        alias.symlink_to(outside)
        directory = child.parent
        scope = self.scope(attachments=[{"kind": "folder", "path": str(directory)}])
        self.assertTrue(attachment_path_is_authorized(directory / "data.csv", scope))
        self.assertFalse(attachment_path_is_authorized(alias, scope))
        directory.rename(self.base / "previous-selected")
        directory.symlink_to(outside.parent, target_is_directory=True)
        self.assertFalse(attachment_path_is_authorized(directory / "data.csv", scope))
        rebuilt = self.scope(attachments=[{"kind": "folder", "path": str(directory)}])
        self.assertEqual(rebuilt["attachment_dirs"], [])

    def test_selected_alias_snapshot_survives_reopen_but_not_retargeting(self):
        original = self.file("outside/original.pdf")
        replacement = self.file("outside/replacement.pdf")
        alias = self.base / "documento selezionato.pdf"
        alias.symlink_to(original)
        attachment = {"path": str(alias), "realPath": str(original)}
        self.save(messages=[{"role": "user", "attachments": [attachment]}])
        scope = self.scope()
        self.assertEqual(scope["attachment_paths"], [str(original)])
        self.assertTrue(attachment_path_is_authorized(alias, scope))
        alias.unlink()
        alias.symlink_to(replacement)
        self.assertFalse(attachment_path_is_authorized(alias, scope))
        self.assertFalse(attachment_path_is_authorized(alias, self.scope()))

    def test_selected_directory_alias_allows_children_but_not_symlink_escape(self):
        child = self.file("original-directory/nested/notes.txt")
        unrelated = self.file("outside/secret.txt")
        directory = child.parent.parent
        alias = self.base / "selected-directory"
        alias.symlink_to(directory, target_is_directory=True)
        (directory / "escape.txt").symlink_to(unrelated)
        self.save(messages=[{"role": "user", "attachments": [
            {"path": str(alias), "realPath": str(directory), "kind": "folder"}]}])
        scope = self.scope()
        self.assertTrue(attachment_path_is_authorized(alias / "nested/notes.txt", scope))
        self.assertFalse(attachment_path_is_authorized(alias / "escape.txt", scope))
        self.assertFalse(attachment_path_is_authorized(unrelated, scope))

    def test_kb_needs_a_direct_selection_and_private_chat_and_memory_paths_stay_protected(self):
        kb = self.file("project/kb/unselected.pdf")
        other = self.file("project/chats/other.json")
        artifact = self.file("project/outputs/chats/other/private.pdf")
        session = self.file("project/tmp/chats/own/provider-hidden/secrets.txt")
        memory = self.file("home/.codex/memories/shared.md")
        scope = self.scope(attachments=[{"kind": "folder", "path": str(self.base)}])
        for target in (kb, other, artifact, session, memory):
            with self.subTest(target=target):
                self.assertFalse(attachment_path_is_authorized(target, scope))
        scope = self.scope(attachments=[{"path": str(item)} for item in (kb, other, artifact, session, memory)])
        self.assertEqual(scope["attachment_paths"], [str(kb)])
        self.assertTrue(attachment_path_is_authorized(kb, scope))
        for target in (self.file("project/kb/sibling.pdf"), other, artifact, session, memory):
            with self.subTest(direct=target):
                self.assertFalse(attachment_path_is_authorized(target, scope))

    def test_without_host_scope_external_publication_is_not_authorized(self):
        target = self.file("outside/file.pdf")
        self.assertFalse(attachment_path_is_authorized(target))
        self.assertFalse(attachment_path_is_authorized(target, {}))


if __name__ == "__main__":
    unittest.main()
