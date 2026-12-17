"""Study-docs MCP: convert, extract, current page. No pywebview."""
from contextlib import ExitStack
import importlib.util
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.kb import mcps_from_kb_refs
from engine.mcp_inject import llm_mcp
from engine.paths import engine_python, study_docs_server_command
from engine.providers import CHAT_PREVIEW_HINT, STUDY_DOCS_HINT, _mcp_hints
from engine.study_docs import (
    StudyDocsError,
    _html,
    default_session_folder,
    page_payload,
    prepare_document,
    resolve_source,
    visual_pdf,
    window_title,
)
from engine.study_docs_mcp import StudyDocs, _requested_action, perform
from tests.mcp_inject_util import injected_servers


HAS_PYMUPDF = importlib.util.find_spec("pymupdf") or importlib.util.find_spec("fitz")


def make_pdf(pages):
    try:
        import pymupdf as fitz
    except ImportError:
        import fitz
    doc = fitz.open()
    for text in pages:
        page = doc.new_page(width=300, height=200)
        page.insert_text((24, 48), text, fontsize=16)
    data = doc.tobytes()
    doc.close()
    return data


class FakeStudyWindow(threading.Thread):
    def __init__(self, folder):
        super().__init__(daemon=True)
        self.folder = Path(folder)
        self._stop_event = threading.Event()
        self.alive = True

    def run(self):
        from engine.study_docs import _Api
        (self.folder / "status.json").write_text(json.dumps({"ok": True, "ready": True}), encoding="utf-8")
        api = _Api(self.folder)
        while not self._stop_event.is_set():
            commands = json.loads(api.pull())
            for command in commands:
                if command.get("op") in ("show", "goto"):
                    page_payload(self.folder, command.get("page") or 1, persist=True)
                if command.get("id") is not None:
                    api.ack(command["id"])
            self._stop_event.wait(0.02)

    def poll(self):
        return None if self.alive and self.is_alive() else 0

    def terminate(self):
        self.alive = False
        self._stop_event.set()

    def kill(self):
        self.terminate()

    def wait(self, timeout=None):
        self.join(timeout)
        if self.is_alive():
            raise TimeoutError("The fake study window did not stop.")


def fake_start(folder, _title):
    proc = FakeStudyWindow(folder)
    proc.start()
    return proc


class FakeStudyWindowTests(unittest.TestCase):
    def test_close_joins_the_window_before_removing_its_session(self):
        with tempfile.TemporaryDirectory() as raw, ExitStack() as windows:
            folder = Path(raw) / "session"
            folder.mkdir()
            host = StudyDocs(folder)
            window = fake_start(folder, "fixture")
            host.process = window
            windows.callback(host.close)
            host.close()
            self.assertFalse(window.is_alive())
            self.assertFalse(folder.exists())

    def test_wait_reports_a_timeout_while_the_window_is_still_running(self):
        release = threading.Event()

        class BlockedWindow(FakeStudyWindow):
            def run(self):
                release.wait()

        with tempfile.TemporaryDirectory() as raw:
            window = BlockedWindow(raw)
            window.start()
            try:
                with self.assertRaises(TimeoutError):
                    window.wait(timeout=0)
                self.assertTrue(window.is_alive())
            finally:
                release.set()
                window.wait(timeout=2)
            self.assertFalse(window.is_alive())


class CatalogTests(unittest.TestCase):
    def test_hint_and_injection_only_when_selected(self):
        self.assertNotIn("YAAM_help_studying_docs", _mcp_hints([]))
        self.assertIn("YAAM_help_studying_docs", _mcp_hints(
            [{"server": "YAAM_help_studying_docs", "name": "YAAM_help_studying_docs"}]
        ))
        self.assertIn("action=current", STUDY_DOCS_HINT)
        self.assertIn("action=read", STUDY_DOCS_HINT)
        self.assertIn("show_file", STUDY_DOCS_HINT)
        self.assertIn("Do not copy", STUDY_DOCS_HINT)
        self.assertIn("Python study GUI", STUDY_DOCS_HINT)
        self.assertIn("private", STUDY_DOCS_HINT)
        self.assertIn("Do not paste those pictures into the chat", STUDY_DOCS_HINT)
        self.assertIn("outside the project", STUDY_DOCS_HINT)
        # The study window rules stay in its own MCP; the preview only shows a file in the chat.
        self.assertIn("does not open the study GUI", STUDY_DOCS_HINT)
        self.assertIn("inline in this chat", CHAT_PREVIEW_HINT)
        self.assertIn("Pass the original path", CHAT_PREVIEW_HINT)
        self.assertNotIn("study", CHAT_PREVIEW_HINT)
        selected = mcps_from_kb_refs([{"kind": "folder", "name": "MCP"}])
        self.assertIn({"kind": "mcp", "server": "YAAM_help_studying_docs", "name": "YAAM_help_studying_docs"}, selected)
        mcps = [{"kind": "mcp", "server": "YAAM_help_studying_docs", "name": "YAAM_help_studying_docs"}]
        with tempfile.TemporaryDirectory() as folder, patch("engine.mcp_inject.Path.home", return_value=Path(folder)):
            for provider in ("openai", "claude", "grok"):
                with self.subTest(provider=provider):
                    with llm_mcp(provider, []) as (argv, env):
                        self.assertNotIn("YAAM_help_studying_docs", injected_servers(provider, argv, env))
                    with llm_mcp(provider, mcps) as (argv, env):
                        servers = injected_servers(provider, argv, env)
                        self.assertEqual(servers["YAAM_help_studying_docs"]["args"], ["-m", "engine.study_docs_mcp"])
                        self.assertEqual(servers["YAAM_help_studying_docs"]["command"], engine_python())
                        if provider == "openai":
                            joined = "\n".join(argv[1::2])
                            self.assertIn(
                                'mcp_servers.YAAM_help_studying_docs.default_tools_approval_mode="auto"',
                                joined,
                            )

    def test_empty_action_does_not_open(self):
        self.assertEqual(_requested_action(None), "")
        self.assertEqual(_requested_action(""), "")
        self.assertEqual(_requested_action("read"), "read")

    def test_server_command_copies_chat_id(self):
        with patch.dict(os.environ, {
            "YAAM_STUDY_DOCS_ID": "chat-study-1",
            "YAAM_STUDY_DOCS_TITLE": "kiwi · Notes",
        }):
            spec = study_docs_server_command()
            self.assertEqual(spec["env"]["YAAM_STUDY_DOCS_ID"], "chat-study-1")
            self.assertEqual(spec["env"]["YAAM_STUDY_DOCS_TITLE"], "kiwi · Notes")
            self.assertEqual(spec["args"], ["-m", "engine.study_docs_mcp"])

    def test_chat_ids_get_separate_session_folders(self):
        with patch.dict(os.environ, {"YAAM_STUDY_DOCS_ID": "chat-alpha"}, clear=False):
            os.environ.pop("YAAM_STUDY_DOCS_DIR", None)
            first = default_session_folder()
        with patch.dict(os.environ, {"YAAM_STUDY_DOCS_ID": "chat-beta"}, clear=False):
            os.environ.pop("YAAM_STUDY_DOCS_DIR", None)
            second = default_session_folder()
        self.assertNotEqual(first, second)
        self.assertEqual(first.name, "chat-alpha")
        self.assertEqual(second.name, "chat-beta")
        self.assertEqual(first.parent, second.parent)

    def test_missing_chat_id_does_not_share_a_global_folder(self):
        with patch.dict(os.environ, {
            "YAAM_STUDY_DOCS_ID": "",
            "YAAM_STUDY_DOCS_DIR": "",
            "YAAM_WHITEBOARD_ID": "",
        }):
            os.environ.pop("YAAM_STUDY_DOCS_ID", None)
            os.environ.pop("YAAM_STUDY_DOCS_DIR", None)
            os.environ.pop("YAAM_WHITEBOARD_ID", None)
            folder = default_session_folder()
        self.assertTrue(folder.name.startswith("pid-"))

    def test_window_title_includes_the_chat_identifier(self):
        with patch.dict(os.environ, {"YAAM_STUDY_DOCS_TITLE": "kiwi · Ciao!"}):
            heading = window_title("/tmp/slides.pdf")
        self.assertTrue(heading.startswith("kiwi"))
        self.assertNotIn("Study", heading)
        self.assertIn("slides.pdf", heading)

    def test_study_docs_images_are_not_copied_into_the_chat_answer(self):
        from engine.stream import Transcript, apply_claude_event, apply_codex_event
        pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ipcwAAAAASUVORK5CYII="
        body = {"ok": True, "pages": 2, "content": [{"page": 1, "text": "Slide one"}]}
        claude, claude_state = Transcript(), {}
        apply_claude_event(claude, {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "t1", "name": "mcp__YAAM_help_studying_docs__YAAM_help_studying_docs",
             "input": {"action": "read"}},
        ]}}, claude_state)
        apply_claude_event(claude, {"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": [
                {"type": "text", "text": json.dumps(body)},
                {"type": "image", "data": pixel, "mime_type": "image/jpeg"},
            ]},
        ]}}, claude_state)
        self.assertIn("Slide one", claude.text())
        self.assertEqual(claude.answer_text(), "")
        self.assertNotIn("data:image", claude.text())
        codex, codex_state = Transcript(), {}
        apply_codex_event(codex, {"type": "item.completed", "item": {
            "id": "t1", "type": "mcp_tool_call", "server": "YAAM_help_studying_docs",
            "tool": "YAAM_help_studying_docs",
            "result": {"content": [
                {"type": "text", "text": json.dumps(body)},
                {"type": "image", "mimeType": "image/jpeg", "data": pixel},
            ]},
        }}, codex_state)
        self.assertIn("Slide one", codex.text())
        self.assertEqual(codex.answer_text(), "")
        self.assertNotIn("data:image", codex.text())
        uri = f"data:image/jpeg;base64,{pixel}"
        apply_codex_event(codex, {"type": "item.completed", "item": {
            "id": "a1", "type": "agent_message",
            "text": f"Letto.\n\n![image]({uri})\n\n![image]([image content will be provided separately])\n\nFine.",
        }}, codex_state)
        apply_codex_event(codex, {"type": "item.completed", "item": {
            "id": "img1", "type": "image", "data": pixel, "mimeType": "image/jpeg",
        }}, codex_state)
        self.assertIn("Letto.", codex.answer_text())
        self.assertIn("Fine.", codex.answer_text())
        self.assertNotIn("data:image", codex.answer_text())
        self.assertNotIn("provided separately", codex.answer_text())

    def test_unrelated_generated_images_still_appear_in_chat(self):
        from engine.stream import Transcript, apply_codex_event
        pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ipcwAAAAASUVORK5CYII="
        out, state = Transcript(), {}
        apply_codex_event(out, {"type": "item.completed", "item": {
            "id": "img1", "type": "image", "data": pixel, "mimeType": "image/png",
        }}, state)
        self.assertIn("data:image", out.answer_text())

    def test_page_applies_a_title_command(self):
        html = _html("kiwi · Notes")
        self.assertIn("kiwi · Notes", html)
        self.assertNotIn("Study", html)
        self.assertIn('command.op === "title"', html)


@unittest.skipUnless(HAS_PYMUPDF, "pymupdf is required to rasterize study pages")
class DocumentTests(unittest.TestCase):
    def test_prepare_reports_every_page_and_tracks_the_visible_one(self):
        with tempfile.TemporaryDirectory() as raw:
            folder = Path(raw)
            source = folder / "slides.pdf"
            source.write_bytes(make_pdf(["Pagina uno: delfini", "Pagina due: souvenir"]))
            state = prepare_document(str(source), folder)
            self.assertEqual(state["pages"], 2)
            self.assertEqual(state["current"], 1)
            self.assertEqual(state["name"], "slides.pdf")
            self.assertFalse(state["converted"])
            first = page_payload(folder, 1, persist=True, with_bytes=True)
            self.assertIn("delfini", first["text"])
            self.assertTrue(first["jpeg"].startswith(b"\xff\xd8"))
            second = page_payload(folder, 2, persist=True, with_bytes=True)
            self.assertIn("souvenir", second["text"])
            self.assertEqual(json.loads((folder / "state.json").read_text())["current"], 2)

    def test_a_new_document_drops_slides_drawn_for_the_previous_one(self):
        with tempfile.TemporaryDirectory() as raw:
            folder = Path(raw)
            first = folder / "gdr.pdf"
            second = folder / "practice.pdf"
            first.write_bytes(make_pdf(["Prerequisiti del corso", "Agenda di gdr"]))
            second.write_bytes(make_pdf([
                "Network Monitoring in Practice",
                "PoE Power over Ethernet",
                "Terza slide nuova",
            ]))
            prepare_document(str(first), folder)
            stale = page_payload(folder, 2, persist=True, with_bytes=True)
            self.assertIn("Agenda", stale["text"])
            stale_jpeg = stale["jpeg"]
            pages = folder / "pages"
            (pages / "0003.jpg").write_bytes(stale_jpeg)
            (pages / "0003.txt").write_text("vecchia pagina tre", encoding="utf-8")
            (pages / "0003.gen").write_text("stale", encoding="utf-8")
            state = prepare_document(str(second), folder)
            self.assertEqual(state["pages"], 3)
            self.assertFalse((pages / "0002.jpg").exists())
            self.assertFalse((pages / "0003.jpg").exists())
            self.assertFalse((pages / "0003.txt").exists(), "stale text of the previous document is dropped")
            visible = page_payload(folder, 2, persist=True, with_bytes=True)
            self.assertIn("PoE", visible["text"])
            self.assertNotIn("Agenda", visible["text"])
            self.assertNotEqual(visible["jpeg"], stale_jpeg)
            third = page_payload(folder, 3, persist=False, with_bytes=True)
            self.assertIn("Terza", third["text"])
            self.assertNotIn("vecchia", third["text"])
            kept = (pages / "0002.jpg").read_bytes()
            prepare_document(str(second), folder)
            self.assertEqual((pages / "0002.jpg").read_bytes(), kept)

    def test_long_documents_keep_every_page_and_produce_pages_on_demand(self):
        # 318 pages showed as 200 in the field: the count was capped and the
        # text of every page was extracted up front. Now the count is the
        # document's and pages are drawn and extracted only when asked for.
        with tempfile.TemporaryDirectory() as raw:
            folder = Path(raw)
            source = folder / "long.pdf"
            source.write_bytes(make_pdf([f"Slide {n} of the long deck" for n in range(1, 231)]))
            state = prepare_document(str(source), folder)
            self.assertEqual(state["pages"], 230)
            pages = folder / "pages"
            self.assertEqual(sorted(child.name for child in pages.iterdir()), ["0001.gen", "0001.jpg", "0001.txt"],
                             "only the first page is prepared up front")
            last = page_payload(folder, 230, persist=True, with_bytes=True)
            self.assertEqual((last["page"], last["pages"]), (230, 230))
            self.assertIn("Slide 230", last["text"])
            self.assertTrue(last["jpeg"].startswith(b"\xff\xd8"))
            self.assertEqual(json.loads((folder / "state.json").read_text())["current"], 230)
            beyond = page_payload(folder, 999, persist=False, with_bytes=False)
            self.assertEqual(beyond["page"], 230, "requests past the end clamp to the last page")
            self.assertEqual(page_payload(folder, 0, persist=False)["page"], 1)
            middle = page_payload(folder, 201, persist=False, with_bytes=True)
            self.assertIn("Slide 201", middle["text"])
            drawn = sorted(child.name for child in pages.iterdir() if child.suffix == ".jpg")
            self.assertEqual(drawn, ["0001.jpg", "0201.jpg", "0230.jpg"], "pages are drawn only when asked for")
            # A cached page is served again without the document.
            with patch("engine.study_docs.load_pdf", side_effect=AssertionError("must not reopen")):
                again = page_payload(folder, 201, persist=False, with_bytes=True)
            self.assertIn("Slide 201", again["text"])

    def test_non_pdf_uses_shared_to_pdf_converters(self):
        with tempfile.TemporaryDirectory() as raw:
            folder = Path(raw)
            source = folder / "notes.txt"
            source.write_text("Appunti della baia\n", encoding="utf-8")
            pdf = folder / "out.pdf"
            visual_pdf(str(source), pdf)
            self.assertTrue(pdf.is_file())
            self.assertGreater(pdf.stat().st_size, 8)
            self.assertIn(b"%PDF-", pdf.read_bytes()[:16])

    def test_missing_and_empty_files_are_rejected(self):
        with tempfile.TemporaryDirectory() as raw:
            folder = Path(raw)
            with self.assertRaises(StudyDocsError):
                resolve_source(str(folder / "missing.pdf"))
            empty = folder / "empty.pdf"
            empty.write_bytes(b"")
            with self.assertRaises(StudyDocsError):
                resolve_source(str(empty))

    def test_file_uri_paths_are_accepted(self):
        with tempfile.TemporaryDirectory() as raw:
            source = Path(raw) / "slides.pdf"
            source.write_bytes(make_pdf(["hello"]))
            resolved = resolve_source(source.as_uri())
            self.assertEqual(resolved, source.resolve())


@unittest.skipUnless(HAS_PYMUPDF, "pymupdf is required to rasterize study pages")
class HostTests(unittest.TestCase):
    def test_open_read_and_current_page_with_a_fake_window(self):
        with tempfile.TemporaryDirectory() as raw, ExitStack() as windows:
            os.environ["YAAM_STUDY_DOCS_DIR"] = str(Path(raw) / "session")
            self.addCleanup(lambda: os.environ.pop("YAAM_STUDY_DOCS_DIR", None))
            source = Path(raw) / "deck.pdf"
            source.write_bytes(make_pdf(["Slide A chart", "Slide B photo"]))
            host = StudyDocs()
            windows.callback(host.close)
            with patch("engine.study_docs_mcp.start_study_docs_process", side_effect=fake_start):
                opened = host.open(str(source))
                self.assertEqual(opened["pages"], 2)
                self.assertEqual(opened["current"], 1)
                entire = host.read_all()
                self.assertEqual(len(entire["content"]), 2)
                self.assertIn("chart", entire["content"][0]["text"])
                self.assertIn("photo", entire["content"][1]["text"])
                self.assertEqual(len(entire["images"]), 2)
                host.goto(2)
                visible = host.current()
                self.assertEqual(visible["page"], 2)
                self.assertIn("photo", visible["text"])
                self.assertTrue(visible["jpeg"].startswith(b"\xff\xd8"))

    def test_read_covers_every_page_of_a_long_document_and_continues_in_parts(self):
        with tempfile.TemporaryDirectory() as raw, ExitStack() as windows:
            os.environ["YAAM_STUDY_DOCS_DIR"] = str(Path(raw) / "session")
            self.addCleanup(lambda: os.environ.pop("YAAM_STUDY_DOCS_DIR", None))
            source = Path(raw) / "long.pdf"
            source.write_bytes(make_pdf([f"Slide {n} text" for n in range(1, 231)]))
            host = StudyDocs()
            windows.callback(host.close)
            with patch("engine.study_docs_mcp.start_study_docs_process", side_effect=fake_start):
                opened = host.open(str(source))
                self.assertEqual((opened["pages"], opened["current"]), (230, 1))
                entire = host.read_all()
                self.assertEqual([item["page"] for item in entire["content"]], list(range(1, 231)))
                self.assertIn("Slide 230", entire["content"][-1]["text"])
                self.assertEqual((entire["firstPage"], entire["lastPage"], entire["textTruncated"]), (1, 230, False))
                self.assertNotIn("nextPage", entire)
                self.assertEqual((entire["imagesIncluded"], entire["imagesOmitted"]), (40, 190))
                self.assertEqual([page for page, _ in entire["images"]], list(range(1, 41)))
                drawn = sorted(child.name for child in (Path(raw) / "session" / "pages").iterdir() if child.suffix == ".jpg")
                self.assertEqual(len(drawn), 40, "pictures beyond the answer's budget are not drawn")
                self.assertEqual(host.goto(230)["page"], 230)
                self.assertEqual(host.current()["page"], 230)
                # A tiny text budget splits the reading into parts that never skip a page.
                with patch("engine.study_docs_mcp.MAX_TEXT_CHARS", 130):
                    part = perform("read", docs=host)
                    self.assertTrue(part["textTruncated"])
                    self.assertEqual(part["firstPage"], 1)
                    self.assertEqual(part["nextPage"], part["lastPage"] + 1)
                    self.assertIn(f"page={part['nextPage']}", part["note"])
                    covered = [item["page"] for item in part["content"]]
                    while part["textTruncated"]:
                        part = perform("read", page=part["nextPage"], docs=host)
                        self.assertEqual(part["firstPage"], covered[-1] + 1)
                        covered.extend(item["page"] for item in part["content"])
                    self.assertEqual(covered, list(range(1, 231)))
                    self.assertEqual(part["lastPage"], 230)
                tail = perform("read", page=229, docs=host)
                self.assertEqual([item["page"] for item in tail["content"]], [229, 230])
                self.assertEqual((tail["imagesIncluded"], tail["imagesOmitted"]), (2, 0))

    def test_read_with_path_opens_the_window(self):
        with tempfile.TemporaryDirectory() as raw, ExitStack() as windows:
            os.environ["YAAM_STUDY_DOCS_DIR"] = str(Path(raw) / "session")
            self.addCleanup(lambda: os.environ.pop("YAAM_STUDY_DOCS_DIR", None))
            source = Path(raw) / "deck.pdf"
            source.write_bytes(make_pdf(["Slide A chart", "Slide B photo"]))
            host = StudyDocs()
            windows.callback(host.close)
            with patch("engine.study_docs_mcp.start_study_docs_process", side_effect=fake_start):
                with self.assertRaises(StudyDocsError):
                    perform("", path=str(source), docs=host)
                self.assertFalse(host._alive())
                entire = perform("read", path=str(source), docs=host)
                self.assertEqual(len(entire["content"]), 2)
                self.assertIn("chart", entire["content"][0]["text"])
                self.assertTrue(host._alive())

    def test_open_succeeds_before_the_gui_acks_show(self):
        class SilentWindow(FakeStudyWindow):
            def run(self):
                (self.folder / "status.json").write_text(
                    json.dumps({"ok": True, "ready": True}), encoding="utf-8"
                )
                self._stop_event.wait()

        def silent_start(folder, _title):
            proc = SilentWindow(folder)
            proc.start()
            return proc

        with tempfile.TemporaryDirectory() as raw, ExitStack() as windows:
            os.environ["YAAM_STUDY_DOCS_DIR"] = str(Path(raw) / "session")
            self.addCleanup(lambda: os.environ.pop("YAAM_STUDY_DOCS_DIR", None))
            source = Path(raw) / "deck.pdf"
            source.write_bytes(make_pdf(["Only page"]))
            host = StudyDocs()
            windows.callback(host.close)
            session = Path(os.environ["YAAM_STUDY_DOCS_DIR"])
            session.mkdir(parents=True, exist_ok=True)
            (session / "status.json").write_text(json.dumps({"ok": True, "ready": True}), encoding="utf-8")
            (session / "window.pid").write_text("999999999", encoding="utf-8")
            with patch("engine.study_docs_mcp.start_study_docs_process", side_effect=silent_start):
                opened = host.open(str(source))
            self.assertTrue(opened["ok"])
            self.assertTrue(host._alive())

    def test_two_chats_open_independent_study_windows(self):
        with tempfile.TemporaryDirectory() as raw, ExitStack() as windows:
            left = Path(raw) / "chat-one"
            right = Path(raw) / "chat-two"
            src_a = Path(raw) / "alpha.pdf"
            src_b = Path(raw) / "beta.pdf"
            src_a.write_bytes(make_pdf(["alpha only"]))
            src_b.write_bytes(make_pdf(["beta one", "beta two"]))
            a = StudyDocs(left)
            b = StudyDocs(right)
            windows.callback(a.close)
            windows.callback(b.close)
            with patch("engine.study_docs_mcp.start_study_docs_process", side_effect=fake_start):
                a.open(str(src_a))
                b.open(str(src_b))
                self.assertEqual(a.current()["pages"], 1)
                self.assertEqual(b.current()["pages"], 2)
                self.assertIn("alpha", a.current()["text"])
                b.goto(2)
                self.assertEqual(a.current()["page"], 1)
                self.assertEqual(b.current()["page"], 2)
                self.assertIn("beta two", b.current()["text"])
                a.close()
                self.assertEqual(b.current()["page"], 2)
                self.assertTrue(b._alive())

    def test_open_replaces_the_visible_document_without_keeping_old_slides(self):
        with tempfile.TemporaryDirectory() as raw, ExitStack() as windows:
            os.environ["YAAM_STUDY_DOCS_DIR"] = str(Path(raw) / "session")
            self.addCleanup(lambda: os.environ.pop("YAAM_STUDY_DOCS_DIR", None))
            first = Path(raw) / "gdr.pdf"
            second = Path(raw) / "practice.pdf"
            first.write_bytes(make_pdf(["Prerequisiti del corso", "Agenda di gdr"]))
            second.write_bytes(make_pdf(["Network Monitoring in Practice", "PoE Power over Ethernet"]))
            host = StudyDocs()
            windows.callback(host.close)
            with patch("engine.study_docs_mcp.start_study_docs_process", side_effect=fake_start):
                host.open(str(first))
                host.goto(2)
                stale = host.current()
                self.assertIn("Agenda", stale["text"])
                opened = host.open(str(second))
                self.assertEqual(opened["pages"], 2)
                self.assertEqual(opened["current"], 1)
                self.assertIn("Network", host.current()["text"])
                host.goto(2)
                visible = host.current()
                self.assertEqual(visible["page"], 2)
                self.assertIn("PoE", visible["text"])
                self.assertNotIn("Agenda", visible["text"])
                self.assertNotEqual(visible["jpeg"], stale["jpeg"])


class PageTests(unittest.TestCase):
    def test_page_uses_ask_user_style(self):
        from engine.ask_dialog import DIALOG_STYLE
        html = _html('kiwi <script>alert("x")</script>')
        self.assertIn(DIALOG_STYLE, html)
        self.assertIn("prefers-color-scheme: dark", html)
        self.assertIn("id=\"previous\"", html)
        self.assertIn("id=\"next\"", html)
        self.assertIn('aria-label="Previous"', html)
        self.assertIn('aria-label="Next"', html)
        self.assertNotIn(">Previous<", html)
        self.assertNotIn(">Next<", html)
        self.assertIn("data:image/png;base64,", html)
        self.assertIn("id=\"view\"", html)
        self.assertNotIn("__STYLE__", html)
        self.assertNotIn("__ICON_BACK__", html)
        self.assertNotIn("<script>alert", html)
        self.assertIn("kiwi", html)
        self.assertNotIn("Study", html)


@unittest.skipUnless(importlib.util.find_spec("mcp"), "Run with engine/.venv/bin/python for MCP schema check")
class SchemaTests(unittest.TestCase):
    def test_tool_requires_an_explicit_action(self):
        from engine.study_docs_mcp import create_server
        tool = create_server()._tool_manager.get_tool("YAAM_help_studying_docs")
        self.assertIn("action", tool.parameters["properties"])
        self.assertIn("path", tool.parameters["properties"])
        self.assertNotEqual(tool.parameters.get("required"), ["path"])


if __name__ == "__main__":
    unittest.main()
