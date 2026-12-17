import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.chat_scope import build_chat_scope


class ChatScopeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve() / "project"
        self.root.mkdir(parents=True)

    def save_chat(self, identity, messages=(), **extra):
        path = self.root / "YAAM-data/chats" / identity / (identity + ".json")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"id": identity, "messages": list(messages), **extra}), encoding="utf-8")
        return path

    def file(self, relative):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("fixture", encoding="utf-8")
        return path

    def scope(self, **extra):
        return build_chat_scope({"conversationId": "own", "input": "Continue", **extra}, self.root)

    def contact(self, identity="other", name="Delfino"):
        return {"id": identity, "name": name, "identifierLabel": name}

    def test_missing_id_preserves_legacy_execution_invalid_ids_fail_closed(self):
        self.assertIsNone(build_chat_scope({}, self.root))
        for identity in ("../other", "one/two", "a.json", " own ", 3, "x" * 81):
            with self.subTest(identity=identity), self.assertRaises(ValueError):
                build_chat_scope({"conversationId": identity}, self.root)

    def test_scope_includes_only_own_transcript_and_derived_write_directories(self):
        own = self.save_chat("own")
        other = self.save_chat("other")
        scope = self.scope()
        self.assertEqual(scope["read_chat_ids"], ["own"])
        self.assertEqual(scope["read_paths"], [str(own)])
        self.assertNotIn(str(other), scope["read_paths"])
        self.assertEqual(scope["write_dirs"], [str(self.root / "YAAM-data/chats/own/output"),
            str(self.root / "YAAM-data/chats/own/tmp")])
        self.assertEqual(scope["temp_dir"], str(self.root / "YAAM-data/chats/own/tmp"))
        self.assertFalse((self.root / "outputs").exists(), "scope derivation must not write to the project")

    def test_current_tag_requires_selected_id_metadata_and_raw_user_mention(self):
        contact = self.contact()
        for source in ("Leggi @Delfino", "Read @delfino.", "Use (@other:read)", "Use @chat:other:read!"):
            with self.subTest(source=source):
                scope = self.scope(sourceText=source, chatTargets=[contact], chatMentionTargets=["other"])
                self.assertEqual(scope["read_chat_ids"], ["other", "own"])
        for extra in (
            {"chatTargets": [contact], "chatMentionTargets": ["other"]},
            {"input": "Use @Delfino", "chatTargets": [contact]},
            {"input": "Use @Delfino", "chatMentionTargets": ["other"]},
            {"input": "Use @Delfino", "chatTargets": [contact], "chatMentionTargets": ["unknown"]},
            {"input": "Use @Delfino", "sourceText": "Continue", "chatTargets": [contact], "chatMentionTargets": ["other"]},
        ):
            with self.subTest(extra=extra):
                self.assertEqual(self.scope(**extra)["read_chat_ids"], ["own"])

    def test_messaging_tag_and_read_marker_are_independent(self):
        contact = self.contact()
        self.save_chat("other")
        for text in ("Scrivi a @Delfino", "Chiedi a @Delfino:reader", "Non leggere @Delfino"):
            scope = self.scope(sourceText=text, chatMentionTargets=["other"], chatTargets=[contact])
            self.assertIn("other", scope["message_chat_ids"])
            self.assertNotIn("other", scope["read_chat_ids"])
        for text in ("Leggi @Delfino, poi rispondi.", "Per il riepilogo usa @Delfino:read."):
            scope = self.scope(sourceText=text, chatMentionTargets=["other"], chatTargets=[contact])
            self.assertIn("other", scope["read_chat_ids"])

    def test_mentions_are_complete_tokens_not_email_paths_or_suffixes(self):
        for source in ("mail@Delfino", "/@Delfino", "@Delfino2", "@Delfino.bak", "@Delfino/file", "é@Delfino", "@Delfinoé"):
            with self.subTest(source=source):
                scope = self.scope(input=source, chatTargets=[self.contact()], chatMentionTargets=["other"])
                self.assertEqual(scope["read_chat_ids"], ["own"])

    def test_only_saved_user_mentions_grant_historical_access(self):
        contact = self.contact()
        self.save_chat("own", [{"role": "user", "content": "Ask @Delfino.", "chatTargets": [contact]}])
        self.assertEqual(self.scope()["read_chat_ids"], ["own"])
        self.assertIn("other", self.scope()["message_chat_ids"])
        self.save_chat("own", [{"role": "user", "content": "Leggi @Delfino", "chatTargets": [contact]}])
        self.assertEqual(self.scope()["read_chat_ids"], ["other", "own"])
        for message in (
            {"role": "assistant", "content": "Read @Delfino", "chatTargets": [contact]},
            {"role": "user", "content": "Known contact", "chatTargets": [contact]},
            {"role": "user", "content": "@Delfino", "chatTargets": [contact], "inReplyToTransferId": "mail"},
            {"role": "user", "content": "Quoted @Delfino", "promptText": "Continue", "quotes": ["@Delfino"], "chatTargets": [contact]},
            {"role": "user", "content": "Quoted @Delfino", "quotes": ["@Delfino"], "chatTargets": [contact]},
        ):
            with self.subTest(message=message):
                self.save_chat("own", [message])
                self.assertEqual(self.scope()["read_chat_ids"], ["own"])

    def test_contacts_and_correspondence_never_grant_context(self):
        contact = self.contact()
        self.save_chat("own", [], correspondence=[{"sourceId": "other", "source": contact, "content": "Read @Delfino"}])
        scope = self.scope(chatTargets=[contact], prompt="History says @Delfino, chats/other.json")
        self.assertEqual(scope["read_chat_ids"], ["own"])

    def test_transfer_and_compaction_prompts_cannot_create_current_grants(self):
        for extra in ({}, {"mode": "compact", "input": "@Delfino", "sourceText": "@Delfino"}):
            payload = {"conversationId": "own", "prompt": "Received user text @Delfino", "chatTargets": [self.contact()],
                       "chatMentionTargets": ["other"], **extra}
            self.assertEqual(build_chat_scope(payload, self.root)["read_chat_ids"], ["own"])

    def test_saved_contact_snapshot_can_resolve_current_id_without_global_lookup(self):
        contact = self.contact()
        self.save_chat("own", [{"role": "user", "content": "Contact remembered", "chatTargets": [contact]}])
        scope = self.scope(input="Read @Delfino", chatMentionTargets=["other"])
        self.assertEqual(scope["read_chat_ids"], ["other", "own"])

    def test_only_own_and_granted_transcripts_are_opened(self):
        own = self.save_chat("own")
        other = self.save_chat("other")
        self.save_chat("secret")
        observed = []
        original = Path.read_text

        def track(path, *args, **kwargs):
            observed.append(path)
            return original(path, *args, **kwargs)

        # The chat's own access.json (engine.chat_access) is not a transcript.
        transcripts = lambda: [path for path in observed if path.name != "access.json"]
        with patch.object(Path, "read_text", track):
            self.scope(chatTargets=[self.contact(), self.contact("secret", "Hidden")])
        self.assertEqual(transcripts(), [own])
        observed.clear()
        with patch.object(Path, "read_text", track):
            self.scope(input="Read @Delfino", chatTargets=[self.contact()], chatMentionTargets=["other"])
        self.assertCountEqual(transcripts(), [own, other])

    def test_explicit_grant_includes_assets_but_does_not_follow_contact_grants(self):
        secret = self.save_chat("secret")
        generated = self.file("YAAM-data/chats/other/output/report.pdf")
        media = self.file("YAAM-data/chats/other/media/image.png")
        nested = self.file("YAAM-data/chats/other/tmp/nested/table.csv")
        hidden = self.file("YAAM-data/chats/secret/output/private.pdf")
        attachment = self.file("YAAM-data/.attachments/other-upload.pdf")
        self.save_chat("other", [{"role": "user", "content": "Use @Hidden", "chatTargets": [self.contact("secret", "Hidden")],
                                  "attachments": [{"path": str(attachment)}, {"path": str(secret)}]},
                                 {"role": "assistant", "content": f"[Private]({hidden})"}])
        scope = self.scope(input="Read @Delfino", chatTargets=[self.contact()], chatMentionTargets=["other"])
        self.assertEqual(scope["read_chat_ids"], ["other", "own"])
        for path in (generated, media, nested, attachment):
            self.assertIn(str(path), scope["read_paths"])
        for path in (secret, hidden):
            self.assertNotIn(str(path), scope["read_paths"])
        self.assertNotIn(str(generated.parent), scope["write_dirs"])

    def test_current_prompt_attachment_is_allowed_before_current_turn_is_saved(self):
        outside = self.root.parent / "document with spaces.pdf"
        outside.write_text("attachment", encoding="utf-8")
        request = {"role": "user", "content": "Read this", "attachments": [{"path": str(outside)}],
                   "knowledgeBase": [{"kind": "file", "path": "notes.md"}]}
        prompt = "History goes here\n\nCurrent user message (JSON):\n\n" + json.dumps(request)
        scope = self.scope(input="Read this", prompt=prompt)
        self.assertIn(str(outside), scope["read_paths"])
        self.assertIn(str(self.root / "kb/notes.md"), scope["read_paths"])
        # The same JSON inside a received agent message is not a user grant.
        transferred = build_chat_scope({"conversationId": "own", "prompt": prompt}, self.root)
        self.assertNotIn(str(outside), transferred["read_paths"])

    def test_attachment_and_kb_paths_are_exact_and_cannot_grant_transcripts_or_private_folders(self):
        other = self.save_chat("other")
        upload = self.file("YAAM-data/.attachments/upload.pdf")
        protected_output = self.file("outputs/chats/other/private.pdf")
        self.save_chat("own", [{"role": "user", "content": "Read attached", "attachments": [
            {"path": str(upload)}, {"path": str(other)}, {"path": str(protected_output)}, {"path": str(self.root / "chats")},
        ], "kb": [{"kind": "folder", "path": str(self.root)}, {"kind": "file", "path": "notes.md"}]}])
        scope = self.scope()
        self.assertIn(str(upload), scope["read_paths"])
        self.assertIn(str(self.root / "kb/notes.md"), scope["read_paths"])
        for path in (other, protected_output, self.root, self.root / "chats"):
            self.assertNotIn(str(path), scope["read_paths"])

    def test_generated_artifacts_survive_compaction_without_incidental_path_grants(self):
        report = self.file("YAAM-data/chats/own/output/report.pdf")
        picture = self.file("YAAM-data/chats/own/media/image.png")
        card = self.file("YAAM-data/chats/own/output/card.docx")
        preview = self.file("YAAM-data/chats/own/output/preview.html")
        incidental = self.file("YAAM-data/chats/own/output/not-generated.json")
        legacy = self.file("outputs/legacy-report.pdf")
        outside = self.file("../elsewhere/secret.pdf").resolve()
        other = self.save_chat("other")
        content = (f"[Report](<{report}>)\n![Image]({picture.as_uri()})\n"
                   f':codex-file-citation{{path={json.dumps(str(card))} purpose="output"}}\n'
                   + "\ue200visualize\ue202" + json.dumps({"path": str(preview)}) + "\ue201\n"
                   + f"Incidental path {incidental}\nOther context [Private]({other})\n"
                   + f"[Legacy]({legacy})\nFile: `{outside}`\n")
        self.save_chat("own", [{"role": "assistant", "content": content}], compaction={"through": 1, "summary": "Summary"})
        scope = self.scope(mode="compact")
        for path in (report, picture, card, preview):
            self.assertIn(str(path), scope["read_paths"])
        # A path the model wrote grants nothing outside a readable chat's folders.
        for path in (incidental, other, legacy, outside):
            self.assertNotIn(str(path), scope["read_paths"])

    def test_generated_file_rows_work_but_quotes_code_and_tool_logs_do_not_grant_paths(self):
        allowed = self.file("YAAM-data/chats/own/output/allowed.pdf")
        hidden = self.file("YAAM-data/chats/own/output/hidden.pdf")
        project = self.file("outputs/project-level.pdf")
        content = (f"File: `{allowed.as_uri()}`\n> [Quoted]({hidden})\n"
                   f"```md\n[Example]({hidden})\n```\n`[Inline]({hidden})`\n"
                   f"<<<YAAM_TOOL:Result · Shell>>>\nFile: `{hidden.as_uri()}`\n<<<END_YAAM_TOOL>>>\n"
                   f"File: `{project}`\n")
        self.save_chat("own", [{"role": "assistant", "content": content}])
        scope = self.scope()
        self.assertIn(str(allowed), scope["read_paths"])
        self.assertNotIn(str(hidden), scope["read_paths"])
        self.assertNotIn(str(project), scope["read_paths"])

    def test_symlinks_cannot_promote_unselected_transcripts_or_artifacts(self):
        other = self.save_chat("other", [{"role": "user", "content": "@Hidden", "chatTargets": [self.contact("secret", "Hidden")]}])
        self.save_chat("secret")
        (self.root / "YAAM-data/chats/own").mkdir(parents=True, exist_ok=True)
        (self.root / "YAAM-data/chats/own/own.json").symlink_to(other)
        scope = self.scope()
        self.assertEqual(scope["read_chat_ids"], ["own"])
        self.assertNotIn(str(other), scope["read_paths"])
        self.assertNotIn(str(self.root / "YAAM-data/chats/own/own.json"), scope["read_paths"])
        (self.root / "YAAM-data/chats/own/own.json").unlink()
        alias = self.root / "outputs/aliased.json"
        alias.parent.mkdir()
        alias.symlink_to(other)
        self.save_chat("own", [{"role": "user", "content": "Read attached", "attachments": [{"path": str(alias)}]}])
        self.assertNotIn(str(other), self.scope()["read_paths"])

    def test_granted_chat_directory_enumeration_skips_symlinks(self):
        secret = self.file("outputs/chats/secret/private.pdf")
        directory = self.root / "outputs/chats/other"
        directory.mkdir()
        (directory / "file.pdf").symlink_to(secret)
        (directory / "directory").symlink_to(secret.parent, target_is_directory=True)
        scope = self.scope(input="@Delfino", chatTargets=[self.contact()], chatMentionTargets=["other"])
        self.assertNotIn(str(secret), scope["read_paths"])
        self.assertFalse(any("/other/file.pdf" in path or "/other/directory/" in path for path in scope["read_paths"]))

    def test_scoped_write_directory_symlink_fails_closed(self):
        foreign = self.file("YAAM-data/chats/other/output/private.pdf").parent
        own_output = self.root / "YAAM-data/chats/own/output"
        own_output.parent.mkdir(parents=True)
        own_output.symlink_to(foreign, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "symbolic links"):
            self.scope()

    def test_symlinked_chat_store_cannot_be_granted_through_an_attachment(self):
        other = self.save_chat("other")
        external = self.root.parent / "external-chats"
        (self.root / "YAAM-data/chats").rename(external)
        (self.root / "YAAM-data/chats").symlink_to(external, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "symbolic links"):
            self.scope(attachments=[{"path": str(other)}])

    def test_malformed_or_mismatched_stored_transcript_does_not_grant_reads(self):
        own = self.save_chat("own")
        for content in ("{broken", json.dumps({"id": "other", "messages": [{"role": "user", "content": "@Delfino",
                        "chatTargets": [self.contact()]}]})):
            with self.subTest(content=content):
                own.write_text(content, encoding="utf-8")
                self.assertEqual(self.scope()["read_chat_ids"], ["own"])

    def test_kb_allows_only_own_explicit_current_and_historical_selections(self):
        historical = self.file("kb/history.md")
        current = self.file("kb/current.md")
        nested = self.file("kb/selected/nested/detail.md")
        hidden = self.file("kb/other/hidden.md")
        self.save_chat("own", [{"role": "user", "content": "Use this knowledge",
                                "kb": [{"kind": "file", "path": "history.md"}]}])
        scope = self.scope(kb=[{"kind": "file", "path": "current.md"},
                               {"kind": "folder", "path": "selected"}])
        self.assertCountEqual(scope["knowledge_base_paths"], [str(historical), str(current)])
        self.assertEqual(scope["knowledge_base_dirs"], [str(self.root / "kb/selected")])
        self.assertNotIn(str(nested), scope["read_paths"], "folder contents are not eagerly enumerated")
        from engine.chat_isolation import path_is_readable
        for path in (historical, current, nested, nested.parent):
            self.assertTrue(path_is_readable(path, scope), path)
        for path in (hidden, hidden.parent, self.root / "kb"):
            self.assertFalse(path_is_readable(path, scope), path)

    def test_picker_folder_write_approval_is_local_and_revocable(self):
        from engine import chat_access
        from engine.file_access_hook import Call, decide
        from engine.live_scope import LiveScopeBridge, access_requests
        inside = self.file("kb/notes/MCP/nested.txt")
        outside = self.file("kb/other/nested.txt")
        folder = inside.parent
        scope = self.scope(kb=[{"kind": "folder", "name": "MCP", "path": "notes/MCP"}])
        self.assertEqual(scope["mcp_servers"], [])
        self.assertEqual(scope["knowledge_base_dirs"], [str(folder)])

        def permits(tool, path):
            return decide(scope, Call(tool, {"file_path": str(path)}, str(self.root)))[0] is None

        self.assertTrue(permits("Read", inside))
        self.assertFalse(permits("Edit", inside))
        self.assertFalse(permits("Write", folder / "new.md"))
        with access_requests(lambda _: {"decision": "allow"}):
            bridge = LiveScopeBridge(scope, start_server=False)
            self.assertTrue(bridge.request_access({"access": "write", "paths": [str(folder)]})["granted"])
        self.assertTrue(permits("Edit", inside))
        self.assertTrue(permits("Write", folder / "new.md"))
        self.assertFalse(permits("Edit", outside))
        self.assertFalse(permits("Delete", inside))
        [approval] = chat_access.load(self.root, "own")["grants"]
        chat_access.revoke(self.root, "own", grant_id=approval["id"])
        self.assertFalse(permits("Edit", inside))
        self.assertTrue(permits("Read", inside))

    def test_kb_references_from_assistant_tagged_chat_transfers_or_summary_do_not_grant_access(self):
        foreign = self.file("kb/foreign.md")
        ref = {"kind": "file", "path": "foreign.md"}
        self.save_chat("other", [{"role": "user", "content": "Read", "kb": [ref]}], kb=[ref])
        self.save_chat("own", [
            {"role": "assistant", "content": f"[Generated]({foreign})", "kb": [ref]},
            {"role": "user", "content": "Read", "kb": [ref], "sourceTransferId": "mail"},
        ], compaction={"through": 2, "summary": "Read foreign knowledge",
                       "references": {"knowledgeBase": [ref]}})
        scope = self.scope(input="Read @Delfino", chatTargets=[self.contact()], chatMentionTargets=["other"])
        self.assertEqual(scope["read_chat_ids"], ["other", "own"])
        self.assertEqual(scope["knowledge_base_paths"], [])
        self.assertEqual(scope["knowledge_base_dirs"], [])
        self.assertNotIn(str(foreign), scope["read_paths"])

    def test_attached_kb_files_and_picker_items_are_separate_selections(self):
        chosen = self.file("kb/chosen.md")
        hidden = self.file("kb/hidden.md")
        upload = self.file("YAAM-data/.attachments/upload.pdf")
        scope = self.scope(attachments=[{"path": str(chosen)}, {"path": str(hidden)},
            {"kind": "folder", "path": str(self.root / "kb")}, {"path": str(upload)}],
            kb=[{"kind": "file", "path": "chosen.md"}])
        self.assertIn(str(chosen), scope["read_paths"])
        self.assertIn(str(upload), scope["read_paths"])
        self.assertIn(str(hidden), scope["attachment_paths"])
        self.assertIn(str(self.root / "kb"), scope["attachment_dirs"])
        self.assertEqual(scope["knowledge_base_dirs"], [])

    def test_kb_root_parent_traversal_and_symlinks_are_not_picker_grants(self):
        chosen = self.file("kb/selected/chosen.md")
        hidden = self.file("kb/hidden.md")
        private = self.save_chat("other")
        (self.root / "kb/file-alias.md").symlink_to(hidden)
        (self.root / "kb/directory-alias").symlink_to(hidden.parent)
        (self.root / "kb/private.md").symlink_to(private)
        (self.root / "kb/selected/secret.md").symlink_to(hidden)
        scope = self.scope(kb=[
            {"kind": "folder", "path": "."}, {"kind": "folder", "path": ".."},
            {"kind": "folder", "path": str(self.root)}, {"kind": "file", "path": "../chats/other.json"},
            {"kind": "file", "path": "file-alias.md"}, {"kind": "folder", "path": "directory-alias"},
            {"kind": "file", "path": "private.md"}, {"kind": "folder", "path": "selected"},
            {"kind": "folder", "name": "MCP"},
        ])
        self.assertEqual(scope["knowledge_base_paths"], [])
        self.assertEqual(scope["knowledge_base_dirs"], [str(chosen.parent)])
        from engine.chat_isolation import path_is_readable
        self.assertTrue(path_is_readable(chosen, scope))
        self.assertFalse(path_is_readable(self.root / "kb/selected/secret.md", scope))
        self.assertFalse(path_is_readable(private, scope))

    def test_symlinked_kb_root_cannot_broaden_old_selections(self):
        hidden = self.file("kb/hidden.md")
        moved = self.root.parent / "moved-knowledge"
        hidden.parent.rename(moved)
        hidden.parent.symlink_to(moved, target_is_directory=True)
        scope = self.scope(kb=[{"kind": "file", "path": "hidden.md"}])
        self.assertEqual(scope["knowledge_base_paths"], [])
        from engine.chat_isolation import path_is_readable
        self.assertFalse(path_is_readable(moved / "hidden.md", scope))

    def test_compaction_keeps_only_previously_selected_kb(self):
        selected = self.file("kb/selected.md")
        injected = self.file("kb/injected.md")
        self.save_chat("own", [{"role": "user", "content": "Read selected",
                                "kb": [{"kind": "file", "path": "selected.md"}]}])
        scope = self.scope(mode="compact", kb=[{"kind": "file", "path": "injected.md"}])
        self.assertEqual(scope["knowledge_base_paths"], [str(selected)])
        self.assertNotIn(str(injected), scope["read_paths"])

    def test_codebase_accepts_attachments_but_not_picker_items(self):
        chosen = self.file("codebase/src/main.py")
        hidden = self.file("codebase/src/hidden.py")
        from engine.chat_isolation import path_is_readable
        from engine.file_access import Policy, canonical
        scope = self.scope(attachments=[{"path": str(chosen)}, {"kind": "folder", "path": str(self.root)}],
                           kb=[{"kind": "file", "path": "codebase/src/hidden.py"}])
        self.assertEqual(scope["knowledge_base_paths"], [])
        self.assertIn(str(chosen), scope["attachment_paths"])
        self.assertTrue(path_is_readable(chosen, scope))
        self.assertFalse(path_is_readable(hidden, scope))
        policy = Policy(scope)
        self.assertTrue(policy.can_read(canonical(chosen)))
        self.assertFalse(policy.can_read(canonical(hidden)))
        self.assertFalse(policy.can_write(canonical(chosen)))
        self.assertFalse(policy.can_write(canonical(hidden)))

    def test_project_store_selections_reads_and_in_place_consent(self):
        import shutil
        from engine.file_access_hook import Call, decide
        from engine.live_scope import access_requests, LiveScopeBridge, read_selected_path
        kb = self.file("kb/Manuali/dati binari.xls")
        code = self.file("codebase/src/app.py")
        other = self.file("codebase/altro/app.py")
        payload = {"conversationId": "own", "input": "Consulta 'kb/Manuali/dati binari.xls' e `codebase/src/`."}
        scope = build_chat_scope(payload, self.root)
        self.assertEqual(read_selected_path(scope, str(kb))["text"], "fixture")
        self.assertEqual(read_selected_path(scope, str(code))["text"], "fixture")
        with self.assertRaises(ValueError):
            read_selected_path(scope, str(other))
        def check(tool, **params):
            return decide(scope, Call(tool, params, str(self.root)))[0]
        def bridge(sentence):
            return access_requests(lambda _: {"decision": "deny"}, [sentence])

        for area in ("temp_dir", "output_dir"):
            folder = Path(scope[area])
            folder.mkdir(parents=True, exist_ok=True)
            target = folder / code.name
            self.assertIsNone(check("Bash", command=f'cp "{code}" "{target}"'))
            shutil.copy2(code, target)
            self.assertIsNone(check("Edit", file_path=str(target)))
            target.write_text("changed")
            self.assertEqual(code.read_text(), "fixture")
        self.assertIsNotNone(check("Edit", file_path=str(code)))
        self.assertIsNotNone(check("Write", file_path=str(code.parent / "new.py")))
        self.assertIsNotNone(check("Write", file_path="kb/new.bin"))
        self.assertIsNotNone(check("Write", file_path="codebase/src/new.py"))
        link = kb.with_name("alias")
        link.symlink_to(target)
        self.assertIsNotNone(check("Delete", file_path=str(link)))
        with self.assertRaises(ValueError):
            read_selected_path(scope, str(link))
        with bridge(""):
            self.assertFalse(LiveScopeBridge(scope, start_server=False).request_access(
                {"paths": [str(link)], "access": "write"})["granted"])
        self.assertIsNotNone(check("Bash", command=f'chmod -R u+w "{self.root}"'))
        for source in (kb, code):
            self.assertIsNotNone(check("Bash", command=f'mv "{source}" "{scope["output_dir"]}"'))

        for sentence, allowed in (("Puoi modificare `codebase/src/`.", False),
                                  ("Puoi modificare `codebase/altro/` inplace.", False),
                                  ("Puoi modificare `codebase/src/` inplace.", True)):
            with bridge(sentence):
                live = LiveScopeBridge(scope, start_server=False)
                self.assertEqual(live.request_access({"access": "write", "paths": [str(code.parent)],
                                                     "user_quote": sentence})["granted"], allowed)
        self.assertIsNone(check("Edit", file_path=str(code)))
        self.assertIsNone(check("Write", file_path=str(code.parent / "new.py")))
        self.assertIsNotNone(check("Edit", file_path=str(other)))
        with bridge("Puoi modificare tutto inplace."):
            live = LiveScopeBridge(scope, start_server=False)
            for level in ("write", "delete"):
                self.assertFalse(live.request_access({"access": level, "paths": [str(kb)]})["granted"])
        with bridge(f"Puoi modificare `{kb}` inplace."):
            self.assertTrue(LiveScopeBridge(scope, start_server=False).request_access(
                {"access": "write", "paths": [str(kb)]})["declared"])
        self.assertIsNone(check("Edit", file_path=str(kb)))
        self.assertIsNotNone(check("Bash", command=f'rm "{kb}"'))

    def test_project_folder_attachment_includes_only_its_subtree_and_is_read_only(self):
        from engine.chat_isolation import path_is_readable
        from engine.file_access import Policy
        for store in ("kb", "codebase"):
            chosen = self.file(f"{store}/selected/nested/file.unknown")
            hidden = self.file(f"{store}/sibling/file")
            selected = chosen.parent.parent
            scope = self.scope(attachments=[{"kind": "folder", "path": str(selected)}])
            policy = Policy(scope, created=[str(selected)])
            self.assertTrue(path_is_readable(chosen, scope))
            self.assertTrue(policy.can_read_tree(str(selected)))
            self.assertFalse(policy.can_modify(str(chosen)))
            self.assertFalse(policy.can_create(str(selected / "new")))
            self.assertFalse(policy.can_delete(str(chosen)))
            self.assertFalse(path_is_readable(hidden, scope))
            alias = selected / "alias"
            alias.symlink_to(hidden)
            self.assertFalse(path_is_readable(alias, scope))

    def test_chat_picker_lists_arbitrary_kb_files_without_traversing_codebase(self):
        from engine.knowledge import kb_tree
        from engine.chat_isolation import path_is_readable
        fixture = self.file("kb/codebase/manual.bin")
        self.file("codebase/private.bin")
        with patch("engine.knowledge.code_tree", side_effect=AssertionError("unexpected scan")):
            resources = kb_tree(self.root, includeCode=True, chatPicker=True)
        folder = next(item for item in resources if item.get("name") == "codebase")
        self.assertEqual(folder["path"], "kb/codebase")
        self.assertEqual(folder["children"][0]["name"], "manual.bin")
        self.assertTrue(path_is_readable(fixture, self.scope(kb=folder["children"])))

    def test_cited_or_attached_external_path_is_readable_and_changed_only_after_approval(self):
        folder = Path(tempfile.mkdtemp(prefix="yaam-external-")).resolve()
        self.addCleanup(lambda: __import__("shutil").rmtree(folder, ignore_errors=True))
        cited, attached, sibling = folder / "cited-report.txt", folder / "attached-notes.txt", folder / "unmentioned.txt"
        for path in (cited, attached, sibling):
            path.write_text("outside", encoding="utf-8")
        from engine.chat_isolation import path_is_readable
        from engine.file_access import Policy, canonical
        scope = self.scope(input=f"Update {cited}", attachments=[{"path": str(attached)}])
        self.assertEqual(scope["external_files"], [str(cited.resolve())])
        self.assertIn(str(attached.resolve()), scope["attachment_paths"])
        self.assertNotIn(str(sibling.resolve()), scope["external_files"])
        policy = Policy(scope)
        for path in (cited, attached):
            self.assertTrue(path_is_readable(path, scope), path)
            self.assertTrue(policy.can_read(canonical(path)), path)
            # A change in place needs the user's approval (request_file_access).
            self.assertFalse(policy.can_modify(canonical(path)), path)
            self.assertTrue(Policy({**scope, "approved": [{"path": str(path.resolve()), "access": "write"}]})
                            .can_modify(canonical(path)), path)
        self.assertFalse(path_is_readable(sibling, scope))
        self.assertFalse(policy.can_read(canonical(sibling)))
        self.assertFalse(policy.can_write(canonical(sibling)))

    def test_named_home_folders_and_vague_files_do_not_grant_access_without_paths(self):
        home = self.root.parent / "home"
        downloads = home / "Downloads"
        documents = home / "Documents"
        desktop = home / "Desktop"
        for directory in (downloads, documents, desktop):
            directory.mkdir(parents=True)
        report = downloads / "relazione.txt"
        report.write_text("report", encoding="utf-8")
        secret = desktop / "secret.txt"
        secret.write_text("secret", encoding="utf-8")
        from engine.chat_isolation import path_is_readable
        with patch("engine.chat_scope.Path.home", return_value=home):
            named = self.scope(input="Leggi la relazione scaricata in Downloads e riassumila")
            prose = self.scope(input="nella cartella Documenti c'è il bilancio")
            vague = self.scope(input="Leggi file di relazione e riassumilo")
            fenced = self.scope(input="```\nLeggi in Downloads\n```")
        self.assertEqual(named["external_read_dirs"], [])
        self.assertEqual(named["external_dirs"], [])
        self.assertEqual(prose["external_read_dirs"], [])
        self.assertEqual(vague["external_files"], [])
        self.assertEqual(vague["external_dirs"], [])
        self.assertEqual(vague["external_read_dirs"], [])
        self.assertEqual(fenced["external_read_dirs"], [])
        self.assertFalse(path_is_readable(report, named))
        self.assertFalse(path_is_readable(secret, named))

    def test_denied_examples_do_not_create_a_typed_path_grant(self):
        allowed = self.file("work/read.txt")
        denied = self.file("private/notes.txt")
        for text in (f'Leggi "{allowed}", non leggere "{denied}".',
                     f'"cat {allowed}" è ammesso, "cat {denied}", no (non hai accesso).',
                     f'Read "{allowed}". Do not open "{denied}".'):
            with self.subTest(text=text):
                scope = self.scope(input=text)
                self.assertIn(str(allowed), scope["external_files"])
                self.assertNotIn(str(denied), scope["external_files"])

    def test_an_attachment_and_a_named_folder_are_read_but_not_changed(self):
        attached = Path("/tmp/yaam-attached-note.txt").resolve()
        downloads = Path("/tmp/yaam-named-downloads").resolve()
        report = downloads / "relazione.txt"
        secret = Path("/tmp/yaam-other/secret.txt").resolve()
        scope = self.scope()
        scope["attachment_paths"] = [str(attached)]
        scope["external_read_dirs"] = [str(downloads)]
        from engine.chat_isolation import path_is_readable
        from engine.file_access import Policy
        self.assertTrue(path_is_readable(attached, scope))
        self.assertTrue(path_is_readable(report, scope))
        self.assertFalse(path_is_readable(secret, scope))
        policy = Policy(scope)
        self.assertTrue(policy.can_read(str(attached)))
        self.assertFalse(policy.can_modify(str(attached)))
        self.assertTrue(policy.can_read(str(report)))
        self.assertFalse(policy.can_create(str(downloads / "new.txt")), "a folder named in prose is read only")
        self.assertFalse(policy.can_read(str(secret)))

    def test_citing_codebase_grants_a_read_and_other_chats_still_require_a_tag(self):
        code = self.file("codebase/app.py")
        other = self.save_chat("other")
        scope = self.scope(input=f"Read {code} and {other}")
        from engine.chat_isolation import path_is_readable
        self.assertEqual(scope["external_files"], [str(code)])
        self.assertIn(str(code), scope["read_paths"])
        self.assertTrue(path_is_readable(code, scope))
        self.assertFalse(path_is_readable(other, scope))
        self.assertEqual(scope["read_chat_ids"], ["own"])


if __name__ == "__main__":
    unittest.main()
