"""The study window's laser trace: a picture of the page reaches the chat.

The window composes the page raster and the red strokes; the MCP server
records the host capability; the Python side posts the request to the host's
loopback endpoint and never touches the document or the session state.
"""
import base64
import importlib.util
import json
import os
import stat
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch

from engine.paths import study_docs_server_command
from engine.providers import STUDY_DOCS_HINT
from engine.study_docs import (
    MAX_EXPLAIN_BYTES, _Api, _html, bridge_file, explain_trace, read_bridge, write_bridge,
)
from engine.study_docs_mcp import INSTRUCTIONS, StudyDocs

HAS_PYMUPDF = importlib.util.find_spec("pymupdf") or importlib.util.find_spec("fitz")
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64 + b"\xff\xd9"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


class FakeHost:
    """A loopback endpoint standing in for the YAAM main process."""
    def __init__(self, status=200, reply=None):
        self.requests = []
        self.status, self.reply = status, reply if reply is not None else {"ok": True}
        host = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                host.requests.append({"path": self.path, "authorization": self.headers.get("Authorization"), "body": body})
                data = json.dumps(host.reply).encode("utf-8")
                self.send_response(host.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *_args):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}/explain"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class BridgeFileTests(unittest.TestCase):
    def test_bridge_round_trip_is_private_and_loopback_only(self):
        with tempfile.TemporaryDirectory() as raw:
            path = write_bridge(raw, "http://127.0.0.1:4321/explain", "tok", "chat-1")
            self.assertEqual(path, bridge_file(raw))
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(read_bridge(raw), {"url": "http://127.0.0.1:4321/explain", "token": "tok", "chatId": "chat-1"})
            write_bridge(raw, "http://evil.example/explain", "tok", "chat-1")
            self.assertIsNone(read_bridge(raw), "only the host's loopback endpoint is trusted")
            (Path(raw) / "bridge.json").unlink()
            self.assertIsNone(read_bridge(raw))

    def test_server_command_forwards_the_host_capability(self):
        with patch.dict(os.environ, {"YAAM_STUDY_DOCS_URL": "http://127.0.0.1:9/explain", "YAAM_STUDY_DOCS_TOKEN": "secret"}):
            env = study_docs_server_command()["env"]
        self.assertEqual(env["YAAM_STUDY_DOCS_URL"], "http://127.0.0.1:9/explain")
        self.assertEqual(env["YAAM_STUDY_DOCS_TOKEN"], "secret")

    def test_mcp_publishes_the_bridge_for_an_open_window(self):
        with tempfile.TemporaryDirectory() as raw:
            host = StudyDocs(raw)
            with patch.dict(os.environ, {"YAAM_STUDY_DOCS_URL": "http://127.0.0.1:9/explain",
                                         "YAAM_STUDY_DOCS_TOKEN": "secret", "YAAM_STUDY_DOCS_ID": "chat-9"}):
                host._publish_bridge()
            self.assertEqual(read_bridge(raw)["chatId"], "chat-9")
            with patch.dict(os.environ, {"YAAM_STUDY_DOCS_URL": "", "YAAM_STUDY_DOCS_TOKEN": ""}):
                host._publish_bridge()
            self.assertEqual(read_bridge(raw)["token"], "secret", "a turn without the capability keeps the last one")

    def test_window_page_has_the_laser_tool_and_the_hint_explains_it(self):
        html = _html("kiwi · Notes")
        self.assertIn('id="trace"', html)
        self.assertIn('id="trace-layer"', html)
        self.assertIn("visible: 60000", html)
        self.assertIn("fade: 1500", html)
        self.assertIn("pywebview.api.explain(", html)
        self.assertIn("laser-beam.png", html)
        self.assertIn("data:image/png;base64", html.split("#trace .glyph")[1][:200])
        self.assertIn("laser trace", STUDY_DOCS_HINT)
        self.assertIn("red trace", STUDY_DOCS_HINT)
        self.assertIn("laser trace", INSTRUCTIONS)


class ExplainTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)
        (self.folder / "state.json").write_text(json.dumps({"ok": True, "pages": 12, "name": "deck.pdf", "path": "/tmp/deck.pdf", "current": 3}))
        self.host = FakeHost()
        self.addCleanup(self.host.close)
        write_bridge(self.folder, self.host.url, "per-chat-token", "chat-7")

    def encoded(self, data=JPEG):
        return base64.b64encode(data).decode("ascii")

    def test_the_picture_reaches_the_host_with_the_chat_capability(self):
        reply = explain_trace(self.folder, 3, self.encoded(), json.dumps({"strokes": 2, "bounds": {"left": 0.1, "top": 0.2, "right": 0.5, "bottom": 0.6}}))
        self.assertEqual(reply, {"ok": True})
        self.assertEqual(len(self.host.requests), 1)
        request = self.host.requests[0]
        self.assertEqual(request["path"], "/explain")
        self.assertEqual(request["authorization"], "Bearer per-chat-token")
        body = request["body"]
        self.assertEqual((body["chatId"], body["page"], body["pages"], body["name"], body["path"]), ("chat-7", 3, 12, "deck.pdf", "/tmp/deck.pdf"))
        self.assertEqual(base64.b64decode(body["image"]), JPEG)
        self.assertEqual(body["meta"]["strokes"], 2)
        # Nothing of the document changed: the state keeps its page and no file was added.
        self.assertEqual(json.loads((self.folder / "state.json").read_text())["current"], 3)
        self.assertEqual(sorted(p.name for p in self.folder.iterdir()), ["bridge.json", "state.json"])

    def test_api_returns_json_and_accepts_png(self):
        api = _Api(self.folder)
        reply = json.loads(api.explain("2", self.encoded(PNG), None))
        self.assertEqual(reply, {"ok": True})
        self.assertEqual(self.host.requests[0]["body"]["page"], 2)
        self.assertEqual(self.host.requests[0]["body"]["meta"], {})

    def test_invalid_pictures_never_leave_the_window(self):
        for image in ("", "not base64!", self.encoded(b"plain text"), self.encoded(b"\xff\xd8\xff" + b"\x00" * (MAX_EXPLAIN_BYTES + 1))):
            with self.subTest(image=image[:20]):
                reply = explain_trace(self.folder, 1, image)
                self.assertFalse(reply["ok"]); self.assertTrue(reply["error"])
        self.assertEqual(self.host.requests, [])

    def test_missing_bridge_and_unreachable_host_are_reported(self):
        (self.folder / "bridge.json").unlink()
        reply = explain_trace(self.folder, 1, self.encoded())
        self.assertFalse(reply["ok"]); self.assertIn("not connected", reply["error"])
        closed = FakeHost()
        closed.close()
        write_bridge(self.folder, closed.url, "tok", "chat-7")
        reply = explain_trace(self.folder, 1, self.encoded())
        self.assertFalse(reply["ok"]); self.assertIn("not reachable", reply["error"])

    def test_host_refusals_keep_their_reason(self):
        refusing = FakeHost(status=409, reply={"ok": False, "error": "This chat no longer exists."})
        self.addCleanup(refusing.close)
        write_bridge(self.folder, refusing.url, "tok", "chat-7")
        reply = explain_trace(self.folder, 1, self.encoded())
        self.assertEqual(reply, {"ok": False, "error": "This chat no longer exists."})
        forbidden = FakeHost(status=403, reply={})
        self.addCleanup(forbidden.close)
        write_bridge(self.folder, forbidden.url, "tok", "chat-7")
        reply = explain_trace(self.folder, 1, self.encoded())
        self.assertFalse(reply["ok"]); self.assertIn("HTTP 403", reply["error"])


@unittest.skipUnless(HAS_PYMUPDF, "pymupdf is required to rasterize study pages")
class OpenPublishesBridgeTests(unittest.TestCase):
    def test_open_and_ensure_open_record_the_capability(self):
        import sys
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from test_study_docs import fake_start, make_pdf
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as raw:
            session = Path(raw) / "session"
            source = Path(raw) / "deck.pdf"
            source.write_bytes(make_pdf(["Slide A", "Slide B"]))
            host = StudyDocs(session)
            self.addCleanup(host.close)
            env = {"YAAM_STUDY_DOCS_URL": "http://127.0.0.1:9/explain", "YAAM_STUDY_DOCS_TOKEN": "first", "YAAM_STUDY_DOCS_ID": "chat-1"}
            with patch("engine.study_docs_mcp.start_study_docs_process", side_effect=fake_start), patch.dict(os.environ, env):
                host.open(str(source))
                self.assertEqual(read_bridge(session)["token"], "first")
                os.environ["YAAM_STUDY_DOCS_TOKEN"] = "second"
                self.assertIsNone(host.ensure_open())
                self.assertEqual(read_bridge(session)["token"], "second", "a later turn refreshes the capability")


if __name__ == "__main__":
    unittest.main()
