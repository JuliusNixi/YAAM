"""Offline file-boundary and real stdio protocol checks for Claude previews."""

import asyncio
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.chat_preview_mcp import (
    MAX_HTML_BYTES, PROJECT_ROOT_ENV, PreviewError, CHAT_PREVIEW_HINT, FILE_PREVIEW_HINT, HTML_RENDER_HINT,
    FILE_PREVIEW_SERVER, HTML_RENDER_SERVER, project_root_from_env, publish_file, publish_html, rendering_note,
)

REPOSITORY = Path(__file__).resolve().parents[1]


class ChatPreviewPublicationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="YAAM-chat-preview-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()

    def test_project_root_is_required_and_never_defaults_to_process_cwd(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(PreviewError):
                project_root_from_env()

    def test_project_root_must_be_an_existing_absolute_directory(self):
        file = self.root / "file.txt"
        file.write_text("example", encoding="utf-8")
        for value in (".", str(file), str(self.root / "missing")):
            with self.subTest(value=value), patch.dict(os.environ, {PROJECT_ROOT_ENV: value}):
                with self.assertRaises(PreviewError):
                    project_root_from_env()
        with patch.dict(os.environ, {PROJECT_ROOT_ENV: str(self.root)}):
            self.assertEqual(project_root_from_env(), self.root)

    def test_html_uses_unique_files_without_overwriting_and_returns_only_reference(self):
        source = '<!doctype html><html><body><h1>Delfino 🐬</h1></body></html>'
        first = publish_html(self.root, source, "Delfino")
        second = publish_html(self.root, source, "Delfino")
        meta = first["YAAM_chat_preview"]
        path = Path(meta["path"])
        self.assertEqual(path.parent, self.root / "YAAM-data" / "media" / "YAAM-previews")
        self.assertFalse((self.root / "outputs").exists())
        self.assertEqual(path.read_text(encoding="utf-8"), source)
        self.assertNotEqual(meta["path"], second["YAAM_chat_preview"]["path"])
        self.assertEqual(meta, {"version": 1, "path": str(path), "kind": "html", "title": "Delfino"})
        self.assertNotIn(source, json.dumps(first))

    def test_html_fragments_get_standalone_utf8_document_and_escaped_title(self):
        payload = publish_html(self.root, '<canvas id="chart"></canvas><script>window.ok = 1;</script>', '<Grafico> & "dati"')
        source = Path(payload["YAAM_chat_preview"]["path"]).read_text(encoding="utf-8")
        self.assertTrue(source.startswith("<!doctype html>"))
        self.assertIn('<meta charset="utf-8">', source)
        self.assertIn("<title>&lt;Grafico&gt; &amp; &quot;dati&quot;</title>", source)
        self.assertIn('<canvas id="chart"></canvas><script>window.ok = 1;</script>', source)

    def test_html_size_uses_encoded_bytes_including_fragment_wrapper(self):
        prefix = "<!doctype html>"
        exact = prefix + "a" * (MAX_HTML_BYTES - len(prefix))
        accepted = publish_html(self.root, exact)
        self.assertEqual(Path(accepted["YAAM_chat_preview"]["path"]).stat().st_size, MAX_HTML_BYTES)
        for source in (exact + "a", "🦭" * (MAX_HTML_BYTES // 4), "a" * MAX_HTML_BYTES):
            with self.subTest(length=len(source)), self.assertRaises(PreviewError):
                publish_html(self.root, source)
        self.assertEqual(len(list((self.root / "YAAM-data" / "media" / "YAAM-previews").iterdir())), 1)
        self.assertFalse((self.root / "outputs").exists())

    def test_invalid_html_does_not_create_files_or_output_directories(self):
        for source in ("", " \n ", None, 6, "<p>\0</p>", "<p>\ud800</p>"):
            with self.subTest(source=repr(source)), self.assertRaises(PreviewError):
                publish_html(self.root, source)
        self.assertFalse((self.root / "outputs").exists())
        self.assertFalse((self.root / "YAAM-data").exists())

    def test_titles_are_optional_whitespace_normalized_and_bounded(self):
        for title, expected in ((None, "HTML preview"), ("  ", "HTML preview"), (" A\n  B ", "A B"), ("x" * 200, "x" * 160)):
            with self.subTest(title=title):
                self.assertEqual(publish_html(self.root, "<p>Test</p>", title)["YAAM_chat_preview"]["title"], expected)
        with self.assertRaises(PreviewError):
            publish_html(self.root, "<p>Test</p>", 4)

    def test_file_supports_absolute_relative_spaces_unicode_and_file_types(self):
        for extension in ("html", "HTM", "png", "svg", "pdf", "doc", "docx", "xlsx", "csv", "mp3", "mp4", "txt"):
            target = self.root / f"prova delfino 🐬.{extension}"
            target.write_text("existing file", encoding="utf-8")
            for path in (str(target), target.name):
                with self.subTest(extension=extension, path=path):
                    with patch.object(Path, "read_bytes", side_effect=AssertionError("File must not be read")), \
                            patch.object(Path, "read_text", side_effect=AssertionError("File must not be read")):
                        metadata = publish_file(self.root, path)["YAAM_chat_preview"]
                    self.assertEqual(metadata["path"], str(target))
                    self.assertEqual(metadata["title"], target.name)
                    self.assertEqual(metadata["kind"], "html" if extension.lower() in ("html", "htm") else "file")

    def test_file_title_override_does_not_rename_file(self):
        target = self.root / "test.pdf"
        target.write_bytes(b"example")
        self.assertEqual(publish_file(self.root, target.name, " Documento ")["YAAM_chat_preview"]["title"], "Documento")
        self.assertEqual(target.read_bytes(), b"example")

    def test_missing_nonregular_and_invalid_paths_are_rejected(self):
        for value in ("", " ", None, 8, ".", "missing.pdf", "https://example.org/demo.html", "a\0.html", "line\nbreak.pdf", "a\x7f.pdf", "a" * 32769, "//server/share/file.pdf", "\\\\server\\share\\file.pdf"):
            with self.subTest(value=value), self.assertRaises(PreviewError):
                publish_file(self.root, value)

    def test_html_file_limits_match_live_preview_limit(self):
        target = self.root / "test.html"
        for size in (0, MAX_HTML_BYTES + 1):
            target.write_bytes(b"a" * size)
            with self.subTest(size=size), self.assertRaises(PreviewError):
                publish_file(self.root, target.name)
        target.write_bytes(b"a" * MAX_HTML_BYTES)
        self.assertEqual(publish_file(self.root, target.name)["YAAM_chat_preview"]["kind"], "html")

    def test_absolute_and_relative_paths_cannot_escape_project(self):
        with tempfile.TemporaryDirectory(prefix="YAAM-outside-") as outside:
            target = Path(outside).resolve() / "secret.pdf"
            target.write_bytes(b"private")
            for path in (str(target), os.path.relpath(target, self.root)):
                with self.subTest(path=path), self.assertRaises(PreviewError):
                    publish_file(self.root, path)
            self.assertEqual(target.read_bytes(), b"private")

    def _symlink(self, source, target, directory=False):
        try:
            source.symlink_to(target, target_is_directory=directory)
        except (OSError, NotImplementedError) as error:
            self.skipTest(f"Symlink creation not supported: {error}")

    def test_file_symlink_cannot_escape_project_but_internal_links_work(self):
        with tempfile.TemporaryDirectory(prefix="YAAM-outside-") as outside:
            target = Path(outside).resolve() / "secret.pdf"
            target.write_bytes(b"private")
            self._symlink(self.root / "external.pdf", target)
            with self.assertRaises(PreviewError):
                publish_file(self.root, "external.pdf")
        target = self.root / "inside.pdf"
        target.write_bytes(b"allowed")
        self._symlink(self.root / "alias.pdf", target)
        self.assertEqual(publish_file(self.root, "alias.pdf")["YAAM_chat_preview"]["path"], str(target))

    def test_html_write_cannot_follow_external_output_directory_symlink(self):
        with tempfile.TemporaryDirectory(prefix="YAAM-outside-") as outside:
            target = Path(outside).resolve()
            (self.root / "YAAM-data").mkdir()
            self._symlink(self.root / "YAAM-data" / "media", target, directory=True)
            with self.assertRaises(PreviewError):
                publish_html(self.root, "<p>Forbidden</p>")
            self.assertEqual(list(target.iterdir()), [])

    def test_html_write_cannot_follow_external_preview_directory_symlink(self):
        (self.root / "YAAM-data" / "media").mkdir(parents=True)
        with tempfile.TemporaryDirectory(prefix="YAAM-outside-") as outside:
            target = Path(outside).resolve()
            self._symlink(self.root / "YAAM-data" / "media" / "YAAM-previews", target, directory=True)
            with self.assertRaises(PreviewError):
                publish_html(self.root, "<p>Forbidden</p>")
            self.assertEqual(list(target.iterdir()), [])

    def test_file_preview_rules_require_native_preview_and_useful_files_only(self):
        self.assertEqual(CHAT_PREVIEW_HINT, FILE_PREVIEW_HINT + "\n\n" + HTML_RENDER_HINT)
        for text in ("show_file(path)", "native preview", "file card with Open and Save",
                     "Word, Excel, CSV/TSV, PowerPoint", "when the user asks", "configuration files on request",
                     "Pass the original path", "Do not convert", "explicitly authorizes that conversion",
                     "Show each file once", "not a request to show it"):
            self.assertIn(text, FILE_PREVIEW_HINT)
        # Access rules belong to the isolation MCP only.
        for text in ("@ tag", "attachment", "tmp"):
            self.assertNotIn(text, FILE_PREVIEW_HINT)
        note = rendering_note("report.docx", "file")
        self.assertIn("native .docx preview", note)
        fallback = rendering_note("model.step", "file")
        self.assertIn("file card", fallback)
        self.assertIn("do not describe the content as displayed", fallback)

    def test_html_rules_describe_complex_offline_pages_and_mermaid_routes(self):
        for text in ("show_html(html, title)", "Inline all CSS and JavaScript", "2 MiB", "offline",
                     "WebAssembly", "workers", "in-memory storage", "network", "d3 global",
                     "Mermaid loaded from a CDN", "use show_file instead", "Show each page once",
                     "call show_html again with its exact title: the new version replaces it"):
            self.assertIn(text, HTML_RENDER_HINT)
        self.assertIn("```mermaid", FILE_PREVIEW_HINT)
        self.assertIn("Mermaid (.mmd)", FILE_PREVIEW_HINT)
        self.assertLess(len(FILE_PREVIEW_HINT) + len(HTML_RENDER_HINT), 2000)

    def test_publications_state_how_YAAM_renders_them(self):
        (self.root / "flow.mmd").write_text("flowchart TD\nA-->B", encoding="utf-8")
        (self.root / "flow.mermaid").write_text("graph LR\nA-->B", encoding="utf-8")
        (self.root / "chart.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        (self.root / "model.step").write_text("ISO-10303-21;", encoding="utf-8")
        (self.root / "page.html").write_text("<p>Pagina</p>", encoding="utf-8")
        notes = {name: publish_file(self.root, name)["rendering"]
                 for name in ("flow.mmd", "flow.mermaid", "chart.png", "model.step", "page.html")}
        for name in ("flow.mmd", "flow.mermaid"):
            self.assertIn("rendered diagram", notes[name])
        self.assertIn("native .png preview", notes["chart.png"])
        self.assertIn(".step files", notes["model.step"])
        self.assertIn("file card", notes["model.step"])
        self.assertIn("isolated Chromium page", notes["page.html"])
        self.assertIn("Authorized local dependencies", notes["page.html"])
        self.assertIn("isolated, offline frame", publish_html(self.root, "<p>Grafico</p>")["rendering"])
        # Only a titled show_html page can be replaced by a later call.
        self.assertIn("with this title replaces this page", publish_html(self.root, "<p>Quiz</p>", "Quiz")["rendering"])
        for note in (publish_html(self.root, "<p>Grafico</p>")["rendering"], notes["page.html"]):
            self.assertNotIn("replaces", note)
        self.assertIn(".unknown files", rendering_note("archive", "file"))
        # The reserved metadata block stays exactly as the stream parser expects it.
        self.assertEqual(set(publish_file(self.root, "flow.mmd")["YAAM_chat_preview"]), {"version", "path", "kind", "title"})

    @unittest.skipUnless(hasattr(os, "mkfifo"), "Named pipes are POSIX-only")
    def test_file_rejects_named_pipe_without_opening_or_blocking(self):
        target = self.root / "pipe.pdf"
        os.mkfifo(target)
        with self.assertRaises(PreviewError):
            publish_file(self.root, target.name)


@unittest.skipUnless(importlib.util.find_spec("mcp"), "Run with engine/.venv/bin/python for MCP SDK checks")
class ChatPreviewStdioTests(unittest.TestCase):
    def test_real_stdio_initializes_lists_tools_and_publishes_exact_results(self):
        asyncio.run(self._exercise_stdio())

    async def _exercise_stdio(self):
        from contextlib import asynccontextmanager
        from mcp.client.session import ClientSession
        from mcp.client.stdio import StdioServerParameters, stdio_client

        @asynccontextmanager
        async def server(root, kind):
            env = dict(os.environ, **{PROJECT_ROOT_ENV: str(root), "PYTHONPATH": str(REPOSITORY)})
            parameters = StdioServerParameters(
                command=sys.executable, args=["-m", "engine.chat_preview_mcp", kind],
                cwd=str(REPOSITORY), env=env,
            )
            with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as stderr:
                async with stdio_client(parameters, errlog=stderr) as (reader, writer):
                    async with ClientSession(reader, writer, read_timeout_seconds=10) as session:
                        yield session, await session.initialize()

        with tempfile.TemporaryDirectory(prefix="YAAM-preview-stdio-") as directory:
            root = Path(directory).resolve()
            html = '<!doctype html><html><body><h1>Preview 🐬</h1></body></html>'
            async with server(root, "html") as (session, initialized):
                self.assertEqual(initialized.server_info.name, HTML_RENDER_SERVER)
                self.assertIn("[YAAM HTML render]", initialized.instructions)
                schemas = {tool.name: tool.input_schema for tool in (await session.list_tools()).tools}
                self.assertEqual(set(schemas), {"show_html"})
                self.assertEqual(schemas["show_html"]["required"], ["html"])
                created = await session.call_tool("show_html", {"html": html, "title": "Il delfino"})
                self.assertFalse(created.is_error)
                self.assertEqual(len(created.content), 1)
                self.assertEqual(json.loads(created.content[0].text), created.structured_content)
                metadata = created.structured_content["YAAM_chat_preview"]
                self.assertEqual(metadata["kind"], "html")
                self.assertEqual(metadata["title"], "Il delfino")
                self.assertEqual(Path(metadata["path"]).read_text(encoding="utf-8"), html)
                self.assertNotIn(html, created.content[0].text)
                denied = await session.call_tool("show_html", {"html": " "})
                self.assertTrue(denied.is_error)
                self.assertIsNone(denied.structured_content)
            async with server(root, "file") as (session, initialized):
                self.assertEqual(initialized.server_info.name, FILE_PREVIEW_SERVER)
                self.assertIn("[YAAM file preview]", initialized.instructions)
                schemas = {tool.name: tool.input_schema for tool in (await session.list_tools()).tools}
                self.assertEqual(set(schemas), {"show_file"})
                self.assertEqual(schemas["show_file"]["required"], ["path"])
                published = await session.call_tool("show_file", {"path": os.path.relpath(metadata["path"], root)})
                self.assertFalse(published.is_error)
                self.assertEqual(published.structured_content["YAAM_chat_preview"]["path"], metadata["path"])
                self.assertIn("isolated, offline frame", published.structured_content["rendering"])
                (root / "flow.mmd").write_text("flowchart TD\nA-->B", encoding="utf-8")
                drawn = await session.call_tool("show_file", {"path": "flow.mmd"})
                self.assertFalse(drawn.is_error)
                self.assertEqual(json.loads(drawn.content[0].text), drawn.structured_content)
                self.assertIn("rendered diagram", drawn.structured_content["rendering"])
                self.assertEqual(drawn.structured_content["YAAM_chat_preview"]["kind"], "file")
                file = root / "example.pdf"
                file.write_bytes(b"%PDF-1.4\n%%EOF")
                published_file = await session.call_tool("show_file", {"path": file.name})
                self.assertFalse(published_file.is_error)
                self.assertEqual(published_file.structured_content["YAAM_chat_preview"]["kind"], "file")
                self.assertEqual(json.loads(published_file.content[0].text), published_file.structured_content)
                for arguments in ({"path": str(REPOSITORY / "engine" / "chat_preview_mcp.py")}, {"path": "absent.pdf"}):
                    denied = await session.call_tool("show_file", arguments)
                    self.assertTrue(denied.is_error)
                    self.assertIsNone(denied.structured_content)
                    self.assertNotIn("YAAM_chat_preview", denied.content[0].text)
            self.assertFalse((root / "outputs").exists())
            self.assertEqual(len(list((root / "YAAM-data" / "media" / "YAAM-previews").iterdir())), 1)

    def test_real_stdio_refuses_to_start_without_host_selected_project(self):
        env = {key: value for key, value in os.environ.items() if key != PROJECT_ROOT_ENV}
        result = subprocess.run(
            [sys.executable, "-m", "engine.chat_preview_mcp"], cwd=str(REPOSITORY),
            env=env, input="", text=True, capture_output=True, timeout=10,
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertIn(PROJECT_ROOT_ENV, result.stderr)


if __name__ == "__main__":
    unittest.main()
