"""Original user attachments remain previewable across the complete Python path."""
import asyncio
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.chat_isolation import chat_isolation
from engine.chat_preview_mcp import CHAT_PREVIEW_HINT, PreviewError, publish_file
from engine.chat_scope import build_chat_scope
from engine.rendering.artifacts import preview_file, source_path


REPOSITORY = Path(__file__).resolve().parents[1]


class ExternalAttachmentPreviewTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="YAAM-external-preview-")
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name).resolve()
        self.root = self.base / "project"
        (self.root / "YAAM-data/chats/own").mkdir(parents=True)
        self.attachment = self.base / "Documento originale è.txt"
        self.attachment.write_text("Testo autorizzato", encoding="utf-8")
        self.secret = self.base / "non-allegato.txt"
        self.secret.write_text("Non autorizzato", encoding="utf-8")
        self.save([{ "path": str(self.attachment), "name": self.attachment.name }])

    def save(self, attachments, **extra):
        record = {"id": "own", "messages": [
            {"role": "user", "content": "Leggi gli allegati", "attachments": attachments},
            {"role": "assistant", "content": "Ricevuti"},
        ], **extra}
        (self.root / "YAAM-data/chats/own/own.json").write_text(json.dumps(record), encoding="utf-8")

    def scope(self, **extra):
        return build_chat_scope({"conversationId": "own", **extra}, self.root)

    def request(self, source, op="artifact", conversation="own", scope_request=None, **options):
        payload = {"op": op, "root": str(self.root), "source": str(source),
                   "conversationId": conversation, "options": options}
        if scope_request is not None:
            payload["scopeRequest"] = scope_request
        result = subprocess.run([sys.executable, "-m", "engine.rendering"],
                                input=json.dumps(payload) + "\n", text=True,
                                capture_output=True, cwd=REPOSITORY, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_historical_attachment_publication_and_rendering_use_original_without_copy(self):
        with chat_isolation(self.scope()):
            publication = publish_file(self.root, str(self.attachment))["YAAM_chat_preview"]
            self.assertEqual(publication["path"], str(self.attachment))
            rendered = preview_file(str(self.root), publication["path"])
            self.assertTrue(rendered["ok"])
            self.assertIn("Testo autorizzato", rendered["html"])
        # Scope directories may be created, but no copy of the attachment is made.
        self.assertEqual(list(self.root.rglob("*.txt")), [])
        self.assertEqual(self.attachment.read_text(), "Testo autorizzato")

    def test_current_unsaved_attachment_needs_neither_tag_nor_extra_permission(self):
        payload = {"role": "user", "content": "Mostra questo", "attachments": [{"path": str(self.secret)}]}
        prompt = "Current user message (JSON):\n\n" + json.dumps(payload)
        with chat_isolation(self.scope(input="Mostra questo", prompt=prompt)):
            result = publish_file(self.root, str(self.secret))
            self.assertEqual(result["YAAM_chat_preview"]["path"], str(self.secret))

    def test_nonattachment_remains_denied_even_when_readable_by_os(self):
        with chat_isolation(self.scope()):
            with self.assertRaises(PreviewError):
                publish_file(self.root, str(self.secret))
            with self.assertRaisesRegex(ValueError, "Outside project"):
                source_path(str(self.root), str(self.secret))
        with self.assertRaises(PreviewError):
            publish_file(self.root, str(self.attachment))

    def test_folder_descendant_allowed_but_sibling_and_symlink_escape_denied(self):
        folder = self.base / "Allegato cartella"
        folder.mkdir()
        document = folder / "documento.txt"
        document.write_text("Documento nella cartella")
        (folder / "escape.txt").symlink_to(self.secret)
        self.save([{"path": str(folder), "kind": "folder"}])
        with chat_isolation(self.scope()):
            self.assertEqual(publish_file(self.root, str(document))["YAAM_chat_preview"]["path"], str(document))
            for denied in (folder, self.secret, folder / "escape.txt"):
                with self.subTest(path=denied), self.assertRaises(PreviewError):
                    publish_file(self.root, str(denied))

    def test_selected_project_folder_descendants_are_readable_and_previewable(self):
        for location in ("outputs/selected", "tmp/selected", "YAAM-data/.attachments/selected"):
            folder = self.root / location
            folder.mkdir(parents=True, exist_ok=True)
            child = folder / "documento.txt"
            child.write_text("Contenuto della cartella scelta", encoding="utf-8")
            self.save([{"path": str(folder), "kind": "folder"}])
            with self.subTest(location=location):
                with chat_isolation(self.scope()):
                    self.assertEqual(publish_file(self.root, str(child))["YAAM_chat_preview"]["path"], str(child))
                rendered = self.request(child)
                self.assertTrue(rendered["ok"], rendered)
                self.assertIn("Contenuto della cartella scelta", rendered["html"])

    def test_file_replaced_with_symlink_does_not_gain_access(self):
        scope = self.scope()
        self.attachment.unlink()
        self.attachment.symlink_to(self.secret)
        for current in (scope, self.scope()):
            with chat_isolation(current):
                with self.assertRaises(PreviewError):
                    publish_file(self.root, str(self.attachment))
        self.assertFalse(self.request(self.attachment)["ok"])

    def test_render_worker_checks_chat_scope_and_reopens_attachment(self):
        for op in ("artifact", "authorize_preview"):
            result = self.request(self.attachment, op)
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["path"], str(self.attachment))
            if op == "artifact":
                self.assertIn("Testo autorizzato", result["html"])
            for conversation in (None, "different", "../own"):
                self.assertFalse(self.request(self.attachment, op, conversation)["ok"])
            self.assertFalse(self.request(self.secret, op)["ok"])

    def test_preview_does_not_walk_tagged_chat_artifacts(self):
        from engine.rendering.__main__ import handle_request
        tagged = self.root / "YAAM-data/chats/tagged"
        scratch = tagged / "tmp"
        scratch.mkdir(parents=True)
        published = scratch / "report.txt"
        published.write_text("Published report", encoding="utf-8")
        self.save([], messages=[{"role": "user", "content": "@sample:read",
                                 "chatTargets": [{"id": "tagged", "identifierLabel": "sample"}],
                                 "attachments": [{"path": str(self.attachment)}]}])
        iterdir = Path.iterdir

        def guarded(directory):
            if directory == scratch:
                raise AssertionError("A single preview traversed another chat's scratch files")
            return iterdir(directory)

        with patch.object(Path, "iterdir", guarded):
            for source in (self.attachment, published):
                for op in ("artifact", "authorize_preview"):
                    result = handle_request({"op": op, "root": str(self.root),
                                             "conversationId": "own", "source": source.as_uri()})
                    self.assertTrue(result["ok"], result)
                    self.assertEqual(result["path"], str(source))
        self.save([])
        self.assertFalse(self.request(published)["ok"])

    def test_worker_does_not_accept_model_supplied_grants(self):
        result = self.request(self.secret, attachment_paths=[str(self.secret)],
                              scope={"attachment_paths": [str(self.secret)]})
        self.assertFalse(result["ok"])

    def test_live_user_selection_can_be_previewed_before_chat_save(self):
        self.save([])
        live = {"input": "Mostra l'allegato", "attachments": [{"path": str(self.attachment)}]}
        for op in ("artifact", "authorize_preview"):
            with self.subTest(op=op):
                self.assertFalse(self.request(self.attachment, op)["ok"])
                allowed = self.request(self.attachment, op, scope_request=live)
                self.assertTrue(allowed["ok"], allowed)
                self.assertEqual(allowed["path"], str(self.attachment))
                self.assertFalse(self.request(self.secret, op, scope_request=live)["ok"])
                # The live selection is not remembered by the rendering worker.
                self.assertFalse(self.request(self.attachment, op)["ok"])
                self.assertFalse(self.request(self.attachment, op, scopeRequest=live)["ok"])

    def test_authorized_file_alias_uses_original_path_through_publication_and_reopen(self):
        alias = self.base / "documento scelto.txt"
        alias.symlink_to(self.attachment)
        self.save([{"path": str(alias), "realPath": str(self.attachment)}])
        with chat_isolation(self.scope()):
            result = publish_file(self.root, str(alias))
            self.assertEqual(result["YAAM_chat_preview"]["path"], str(alias))
            rendered = preview_file(str(self.root), str(alias))
            self.assertTrue(rendered["ok"], rendered)
            self.assertIn("Testo autorizzato", rendered["html"])
        self.assertTrue(self.request(alias)["ok"])
        self.assertTrue(self.request(alias, "authorize_preview")["ok"])
        alias.unlink()
        alias.symlink_to(self.secret)
        self.assertFalse(self.request(alias)["ok"])
        with chat_isolation(self.scope()):
            with self.assertRaises(PreviewError):
                publish_file(self.root, str(alias))

    def test_external_paged_text_retains_authorization_and_missing_file_error(self):
        self.attachment.write_text("riga\n" * 20000)
        first = self.request(self.attachment)
        self.assertEqual(first["kind"], "text-page")
        page = first["textPage"]
        second = self.request(self.attachment, offset=page["nextOffset"], version=page["version"])
        self.assertEqual(second["kind"], "text-page")
        self.assertEqual(second["textPage"]["offset"], page["nextOffset"])
        self.attachment.unlink()
        missing = self.request(self.attachment)
        self.assertFalse(missing["ok"])
        self.assertEqual(missing["errorKey"], "File not found. It may have been deleted, renamed or moved.")

    def test_prompt_matches_external_attachment_behavior(self):
        from engine.conversation_isolation_mcp import HINT as FILE_ACCESS_HINT
        # Access belongs to the isolation rules; the preview rules only say how to show a file.
        self.assertIn("Pass the original path", CHAT_PREVIEW_HINT)
        self.assertIn("@file expands to its original path", FILE_ACCESS_HINT)
        self.assertNotIn("requires a regular file already inside the project", CHAT_PREVIEW_HINT)
        self.assertNotIn("@ tag", CHAT_PREVIEW_HINT)

    def test_real_mcp_stdio_accepts_original_and_denies_unattached_file(self):
        asyncio.run(self.exercise_stdio())

    async def exercise_stdio(self):
        from mcp.client.session import ClientSession
        from mcp.client.stdio import StdioServerParameters, stdio_client
        env = dict(os.environ, YAAM_CHAT_PROJECT_ROOT=str(self.root),
                   YAAM_CHAT_SCOPE_JSON=json.dumps(self.scope()), PYTHONPATH=str(REPOSITORY))
        params = StdioServerParameters(command=sys.executable,
            args=["-m", "engine.chat_preview_mcp"], cwd=str(REPOSITORY), env=env)
        with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as stderr:
            async with stdio_client(params, errlog=stderr) as (reader, writer):
                async with ClientSession(reader, writer, read_timeout_seconds=15) as session:
                    initialized = await session.initialize()
                    self.assertIn("[YAAM file preview]", initialized.instructions)
                    self.assertEqual([tool.name for tool in (await session.list_tools()).tools], ["show_file"])
                    result = await session.call_tool("show_file", {"path": str(self.attachment)})
                    self.assertFalse(result.is_error, result)
                    self.assertEqual(result.structured_content["YAAM_chat_preview"]["path"], str(self.attachment))
                    denied = await session.call_tool("show_file", {"path": str(self.secret)})
                    self.assertTrue(denied.is_error)


if __name__ == "__main__":
    unittest.main()
