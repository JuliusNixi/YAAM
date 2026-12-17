"""Whiteboard window protocol, MCP injection and stroke helpers. No pywebview."""
import asyncio
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from engine.ask_dialog import DIALOG_STYLE
from engine.kb import mcps_from_kb_refs
from engine.mcp_inject import SYSTEM_SERVERS, llm_mcp
from engine.paths import ENGINE_ROOT, engine_python, whiteboard_server_command
from tests.mcp_inject_util import injected_servers
from engine.providers import WHITEBOARD_HINT, _mcp_hints
from engine.whiteboard import (
    HEIGHT,
    WIDTH,
    ZOOM_MAX,
    ZOOM_MIN,
    clamp_zoom,
    stepped_zoom,
    _Api,
    _html,
    _ready,
    default_session_folder,
    normalize_stroke,
    normalize_strokes,
    run_window,
    start_whiteboard_process,
    window_alive,
    write_pid,
)
from engine.whiteboard_mcp import Whiteboard, WhiteboardError, _requested_action, _strokes_from_args


class _ListEvent:
    def __init__(self):
        self.callbacks = []

    def __iadd__(self, callback):
        self.callbacks.append(callback)
        return self


class FakeWindow(threading.Thread):
    """In-process stand-in for the pywebview process: same file protocol, no GUI."""

    def __init__(self, folder):
        super().__init__(daemon=True)
        self.folder = Path(folder)
        self.stop = threading.Event()
        self.returncode = None
        self.stderr = io.BytesIO()
        self.strokes = []
        self.history = [[]]
        self.history_index = 0
        self.zoom = 1.0

    def poll(self):
        return self.returncode

    def terminate(self):
        self.stop.set()
        self.returncode = 0

    def kill(self):
        self.terminate()

    def wait(self, timeout=None):
        self.join(timeout)

    def run(self):
        api = _Api(self.folder)
        _ready(self.folder)
        while not self.stop.is_set():
            commands = json.loads(api.pull())
            for command in commands:
                op = command.get("op")
                if op == "draw":
                    self.strokes.extend(command.get("strokes") or [])
                    self.history = self.history[: self.history_index + 1]
                    self.history.append(json.loads(json.dumps(self.strokes)))
                    self.history_index = len(self.history) - 1
                elif op == "clear":
                    self.strokes = []
                    self.history = self.history[: self.history_index + 1]
                    self.history.append([])
                    self.history_index = len(self.history) - 1
                elif op == "replace":
                    self.strokes = list(command.get("strokes") or [])
                    self.history = self.history[: self.history_index + 1]
                    self.history.append(json.loads(json.dumps(self.strokes)))
                    self.history_index = len(self.history) - 1
                elif op == "undo" and self.history_index > 0:
                    self.history_index -= 1
                    self.strokes = json.loads(json.dumps(self.history[self.history_index]))
                elif op == "redo" and self.history_index < len(self.history) - 1:
                    self.history_index += 1
                    self.strokes = json.loads(json.dumps(self.history[self.history_index]))
                elif op == "zoom_in":
                    self.zoom = min(4, round(self.zoom * 1.25, 3))
                elif op == "zoom_out":
                    self.zoom = max(0.5, round(self.zoom / 1.25, 3))
                api.push(json.dumps({"strokes": self.strokes, "zoom": self.zoom}), "")
                if command.get("id") is not None:
                    api.ack(command["id"])
            time.sleep(0.02)


def fake_popen(argv, **_kwargs):
    folder = argv[argv.index("--session") + 1]
    proc = FakeWindow(folder)
    proc.start()
    return proc


def fake_start(folder, title):
    proc = FakeWindow(folder)
    proc.start()
    return proc


class StrokeTests(unittest.TestCase):
    def test_zoom_steps_stay_in_range(self):
        self.assertEqual(stepped_zoom(1, 1), 1.25)
        self.assertEqual(stepped_zoom(1.25, -1), 1)
        self.assertEqual(stepped_zoom(ZOOM_MAX, 1), ZOOM_MAX)
        self.assertEqual(stepped_zoom(ZOOM_MIN, -1), ZOOM_MIN)
        self.assertEqual(clamp_zoom(None), 1)

    def test_normalize_accepts_objects_pairs_json_and_single_stroke(self):
        stroke = normalize_stroke({
            "tool": "pen",
            "color": "#0af",
            "width": 99,
            "points": [{"x": -10, "y": 20}, [480, 320], {"x": "nope"}],
        })
        self.assertEqual(stroke["color"], "#00aaff")
        self.assertEqual(stroke["width"], 32)
        self.assertEqual(stroke["points"][0], {"x": 0, "y": 20})
        self.assertEqual(stroke["points"][1], {"x": 480, "y": 320})
        self.assertEqual(len(stroke["points"]), 2)
        self.assertEqual(normalize_stroke({"points": [[1, 1]]}), None)
        packed = json.dumps({"tool": "eraser", "points": [[0, 0], [5, 5]]})
        items = normalize_strokes(packed)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["tool"], "eraser")
        from_one = normalize_strokes({"points": [[1, 1], [2, 2]], "color": "#ffffff"})
        self.assertEqual(from_one[0]["color"], "#ffffff")

    def test_draw_args_fill_defaults_only_when_omitted(self):
        items = _strokes_from_args(
            json.dumps([
                {"points": [[0, 0], [10, 10]], "color": "#ff0000"},
                {"points": [[20, 20], [30, 30]]},
            ]),
            color="#00ff00",
            width=8,
            tool="pen",
        )
        self.assertEqual(items[0]["color"], "#ff0000")
        self.assertEqual(items[0]["width"], 8)
        self.assertEqual(items[1]["color"], "#00ff00")
        extra = _strokes_from_args(None, points=json.dumps([[1, 1], [2, 2]]), color="#abcabc", width=2, tool="eraser")
        self.assertEqual(extra[0]["tool"], "eraser")
        self.assertEqual(extra[0]["color"], "#abcabc")
        self.assertEqual(extra[0]["width"], 2)
        native = _strokes_from_args(
            [{"points": [[0, 0], [8, 8]], "color": "#0000ff"}],
            color="#ff0000",
            width=5,
        )
        self.assertEqual(native[0]["color"], "#0000ff")
        self.assertEqual(native[0]["width"], 5)
        from_points = _strokes_from_args(None, points=[[1, 1], [9, 9]], color="#112233", width=7, tool="pen")
        self.assertEqual(from_points[0]["points"][1], {"x": 9, "y": 9})
        self.assertEqual(from_points[0]["color"], "#112233")
        as_points = _strokes_from_args([[2, 2], [6, 6]], color="#abcdef")
        self.assertEqual(as_points[0]["color"], "#abcdef")
        line = _strokes_from_args(None, x1=10, y1=20, x2=30, y2=40, color="#010101", width=2)
        self.assertEqual(line[0]["points"], [{"x": 10, "y": 20}, {"x": 30, "y": 40}])

    def test_empty_action_does_not_open_unless_drawing(self):
        self.assertEqual(_requested_action(None), "")
        self.assertEqual(_requested_action(""), "")
        self.assertEqual(_requested_action("open"), "open")
        self.assertEqual(_requested_action("zoom-in"), "zoom_in")
        self.assertEqual(_requested_action("zoom+"), "zoom_in")
        self.assertEqual(_requested_action("zoom_out"), "zoom_out")
        self.assertEqual(_requested_action("zoom-"), "zoom_out")
        self.assertEqual(_requested_action(None, points=[[0, 0], [1, 1]]), "draw")
        self.assertEqual(_requested_action(None, x1=0, y1=0, x2=1, y2=1), "draw")
        self.assertIn("explicitly asks", WHITEBOARD_HINT)
        self.assertIn("Never call", WHITEBOARD_HINT)


class PageTests(unittest.TestCase):
    def test_page_uses_ask_user_style_and_pen_eraser_color_width(self):
        html = _html('Board <script>alert("x")</script>')
        self.assertIn(DIALOG_STYLE, html)
        self.assertIn("prefers-color-scheme: dark", html)
        self.assertNotIn("__STYLE__", html)
        self.assertNotIn("__TITLE__", html)
        self.assertNotIn("__ICON_PEN__", html)
        self.assertIn("id=\"pen\"", html)
        self.assertIn("id=\"eraser\"", html)
        self.assertIn("id=\"undo\"", html)
        self.assertIn("id=\"redo\"", html)
        self.assertIn("id=\"zoom-in\"", html)
        self.assertIn("id=\"zoom-out\"", html)
        self.assertIn("id=\"width\"", html)
        self.assertIn("aria-label=\"Pen\"", html)
        self.assertIn("aria-label=\"Eraser\"", html)
        self.assertIn("aria-label=\"Undo\"", html)
        self.assertIn("aria-label=\"Redo\"", html)
        self.assertIn("aria-label=\"Zoom in\"", html)
        self.assertIn("aria-label=\"Zoom out\"", html)
        self.assertIn("aria-label=\"Width\"", html)
        self.assertIn("aria-label=\"Color\"", html)
        self.assertNotIn(">Pen<", html)
        self.assertNotIn(">Eraser<", html)
        self.assertNotIn(">Zoom in<", html)
        self.assertNotIn(">Zoom out<", html)
        self.assertNotIn(">Width<", html)
        self.assertNotIn(">Color<", html)
        self.assertIn("data:image/png;base64,", html)
        self.assertIn('type="color"', html)
        self.assertIn("destination-out", html)
        self.assertIn("fillRect", html)
        self.assertIn("recordHistory", html)
        self.assertIn('command.op === "undo"', html)
        self.assertIn('command.op === "zoom_in"', html)
        self.assertIn('command.op === "zoom_out"', html)
        self.assertNotIn("__ICON_ZOOM_IN__", html)
        self.assertNotIn("__ICON_ZOOM_OUT__", html)
        self.assertNotIn("pointerleave", html)
        self.assertIn("must not close the window", html)
        self.assertIn("pywebview.api.ack", html)
        self.assertIn("width=\"960\"", html)
        self.assertIn("height=\"640\"", html)
        self.assertNotIn("<script>alert", html)
        self.assertIn("Board", html)

    def test_window_options_match_ask_user_library(self):
        window = types.SimpleNamespace(events=types.SimpleNamespace(shown=_ListEvent(), closed=_ListEvent()))
        webview = types.SimpleNamespace(create_window=Mock(return_value=window), start=Mock())
        with tempfile.TemporaryDirectory() as folder, patch.dict(sys.modules, {"webview": webview}), \
                patch("engine.whiteboard.os._exit") as exit_fn:
            run_window(folder, "Sketch")
            options = webview.create_window.call_args.kwargs
            self.assertIn(DIALOG_STYLE, options["html"])
            self.assertIn("id=\"pen\"", options["html"])
            self.assertEqual(options["width"], 1000)
            self.assertEqual(options["height"], 760)
            self.assertEqual(options["min_size"], (640, 480))
            self.assertFalse(options["text_select"])
            self.assertFalse(options["easy_drag"])
            self.assertEqual(webview.create_window.call_args.args[0], "Sketch")
            self.assertEqual(len(window.events.shown.callbacks), 1)
            self.assertEqual(len(window.events.closed.callbacks), 1)
            window.events.shown.callbacks[0]()
            status = json.loads((Path(folder) / "status.json").read_text())
            self.assertEqual(status, {"ok": True, "ready": True})
            webview.start.assert_called_once_with()
            exit_fn.assert_called()


class ProtocolTests(unittest.TestCase):
    def setUp(self):
        self._dir = tempfile.mkdtemp(prefix="YAAM-whiteboard-test-")
        self.addCleanup(lambda: shutil.rmtree(self._dir, ignore_errors=True))
        self._previous = os.environ.get("YAAM_WHITEBOARD_DIR")
        os.environ["YAAM_WHITEBOARD_DIR"] = self._dir
        self.addCleanup(self._restore_session)

    def _restore_session(self):
        if self._previous is None:
            os.environ.pop("YAAM_WHITEBOARD_DIR", None)
        else:
            os.environ["YAAM_WHITEBOARD_DIR"] = self._previous

    def test_api_pulls_commands_and_acks_after_apply(self):
        with tempfile.TemporaryDirectory() as raw:
            folder = Path(raw)
            api = _Api(folder)
            (folder / "inbox.json").write_text(json.dumps([{"id": 7, "op": "snapshot"}]), encoding="utf-8")
            pulled = json.loads(api.pull())
            self.assertEqual(pulled[0]["id"], 7)
            self.assertEqual(json.loads((folder / "inbox.json").read_text()), [])
            self.assertFalse((folder / "ack.json").exists())
            api.ack(7)
            self.assertEqual(json.loads((folder / "ack.json").read_text()), {"id": 7, "ok": True})
            png = (
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5foAAAAASUVORK5CYII="
            )
            api.push(json.dumps({"strokes": [{"points": [[1, 1], [2, 2]], "color": "#ff00aa", "width": 4}]}), png)
            state = json.loads((folder / "state.json").read_text())
            self.assertEqual(state["width"], WIDTH)
            self.assertEqual(state["height"], HEIGHT)
            self.assertEqual(state["strokes"][0]["color"], "#ff00aa")
            self.assertTrue((folder / "snapshot.png").is_file())

    def test_host_open_draw_read_clear_without_gui(self):
        board = Whiteboard()
        self.addCleanup(board.close)
        with patch("engine.whiteboard_mcp.start_whiteboard_process", side_effect=fake_start):
            opened = board.open("Demo")
            self.assertTrue(opened["open"])
            blank = board.read()
            self.assertEqual(blank["strokeCount"], 0)
            self.assertNotIn("png", blank)
            drawn = board.draw([{"points": [[10, 10], [40, 80]], "color": "#112233", "width": 5}])
            self.assertEqual(drawn["strokeCount"], 1)
            self.assertEqual(drawn["strokes"][0]["color"], "#112233")
            again = board.draw({"tool": "eraser", "width": 12, "points": [[40, 80], [41, 81]]})
            self.assertEqual(again["strokeCount"], 2)
            self.assertEqual(again["strokes"][1]["tool"], "eraser")
            undone = board.undo()
            self.assertEqual(undone["strokeCount"], 1)
            self.assertEqual(undone["strokes"][0]["tool"], "pen")
            redone = board.redo()
            self.assertEqual(redone["strokeCount"], 2)
            self.assertEqual(redone["strokes"][1]["tool"], "eraser")
            closer = board.zoom_in()
            self.assertGreater(closer["zoom"], 1)
            farther = board.zoom_out()
            self.assertEqual(farther["zoom"], 1)
            cleared = board.clear()
            self.assertEqual(cleared["strokes"], [])
            board.undo()
            restored = board.read(image=False)
            self.assertEqual(restored["strokeCount"], 2)
            board.close()
            with self.assertRaises(WhiteboardError):
                board.read()

    def test_empty_snapshot_is_not_attached_until_there_are_strokes(self):
        board = Whiteboard()
        self.addCleanup(board.close)
        png = (
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
            b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\x0f\x00"
            b"\x00\x01\x01\x00\x05\x18\xd8N\x00\x00\x00\x00IEND\xaeB`\x82"
        )
        with patch("engine.whiteboard_mcp.start_whiteboard_process", side_effect=fake_start):
            board.open("Demo")
            (board.folder / "snapshot.png").write_bytes(png)
            blank = board.read()
            self.assertEqual(blank["strokeCount"], 0)
            self.assertNotIn("png", blank)
            board.draw([{"points": [[10, 10], [40, 80]], "color": "#112233", "width": 5}])
            (board.folder / "snapshot.png").write_bytes(png)
            shown = board.read()
            self.assertEqual(shown["strokeCount"], 1)
            self.assertEqual(shown["png"], png)

    def test_read_fails_when_the_window_process_has_exited(self):
        board = Whiteboard()
        self.addCleanup(board.close)
        with patch("engine.whiteboard_mcp.start_whiteboard_process", side_effect=fake_start):
            board.open("Demo")
            board.process.terminate()
            board.process.join(timeout=1)
            with self.assertRaises(WhiteboardError):
                board.read()

    def test_open_reuses_a_live_window_after_a_new_host(self):
        with tempfile.TemporaryDirectory() as raw:
            folder = Path(raw)
            launches = []

            def start(path, title):
                launches.append(title)
                proc = fake_start(path, title)
                write_pid(path, os.getpid())
                return proc

            with patch("engine.whiteboard_mcp.start_whiteboard_process", side_effect=start):
                first = Whiteboard(folder)
                self.addCleanup(first.close)
                first.open("Sketch")
                second = Whiteboard(folder)
                reused = second.open("Again")
                # The window thread writes into the folder until it stops.
                first.close()
            self.assertEqual(launches, ["Whiteboard · Sketch"])
            self.assertTrue(reused["open"])
            self.assertEqual(reused["title"], "Whiteboard · Again")

    def test_posix_launcher_reparents_the_gui_off_the_mcp_tree(self):
        if os.name == "nt":
            self.skipTest("POSIX session detach")
        with tempfile.TemporaryDirectory() as raw:
            folder = Path(raw)
            recorded = []

            def fake_run(argv, **kwargs):
                recorded.append((list(argv), kwargs))
                write_pid(folder, os.getpid())
                return subprocess_ok()

            with patch("engine.whiteboard.subprocess.run", side_effect=fake_run), \
                    patch("engine.whiteboard.subprocess.Popen") as popen:
                start_whiteboard_process(folder, "Board")
            popen.assert_not_called()
            self.assertEqual(len(recorded), 1)
            argv, kwargs = recorded[0]
            self.assertIn("-c", argv)
            self.assertIn("start_new_session=True", argv[argv.index("-c") + 1])
            self.assertTrue(kwargs.get("env", {}).get("PYTHONPATH", "").startswith(str(ENGINE_ROOT)))
            self.assertTrue(window_alive(folder))


def subprocess_ok():
    result = Mock()
    result.returncode = 0
    return result


class InjectionTests(unittest.TestCase):
    def test_hint_is_present_only_when_the_whiteboard_is_selected(self):
        # System hints are always present; the whiteboard hint only when selected.
        self.assertNotIn("YAAM_whiteboard", _mcp_hints(None))
        self.assertNotIn("YAAM_whiteboard", _mcp_hints([]))
        self.assertEqual(_mcp_hints([], system=False), "")
        self.assertNotIn("YAAM_whiteboard", _mcp_hints([{"server": "YAAM", "name": "YAAM_screenshot"}]))
        self.assertIn("YAAM_whiteboard", _mcp_hints([{"server": "YAAM_whiteboard", "name": "YAAM_whiteboard"}]))
        self.assertNotIn("YAAM_ask_user", _mcp_hints([]))
        self.assertIn("color picker", WHITEBOARD_HINT)
        self.assertIn("action=undo", WHITEBOARD_HINT)
        self.assertIn("action=redo", WHITEBOARD_HINT)
        self.assertIn("action=zoom_in", WHITEBOARD_HINT)
        self.assertIn("action=zoom_out", WHITEBOARD_HINT)
        self.assertIn("points=[[", WHITEBOARD_HINT)
        self.assertIn("JSON string", WHITEBOARD_HINT)

    def test_mcp_folder_selection_includes_whiteboard_as_an_ordinary_tool(self):
        selected = mcps_from_kb_refs([{"kind": "folder", "name": "MCP"}])
        self.assertIn({"kind": "mcp", "server": "YAAM_whiteboard", "name": "YAAM_whiteboard"}, selected)
        self.assertTrue(all(item.get("system") is None for item in selected))

    def test_whiteboard_is_injected_only_when_selected(self):
        spec = whiteboard_server_command()
        self.assertEqual(spec["command"], engine_python())
        self.assertEqual(spec["args"], ["-m", "engine.whiteboard_mcp"])
        self.assertEqual(spec["env"]["PYTHONPATH"], str(ENGINE_ROOT))
        mcps = [{"kind": "mcp", "server": "YAAM_whiteboard", "name": "YAAM_whiteboard"}]
        with tempfile.TemporaryDirectory() as folder, patch("engine.mcp_inject.Path.home", return_value=Path(folder)):
            for provider in ("openai", "claude", "grok"):
                with self.subTest(provider=provider):
                    with llm_mcp(provider, []) as (argv, env):
                        self.assertEqual(set(injected_servers(provider, argv, env)) - set(SYSTEM_SERVERS), set())
                    with llm_mcp(provider, mcps) as (argv, env):
                        servers = injected_servers(provider, argv, env)
                        self.assertEqual(set(servers) - set(SYSTEM_SERVERS), {"YAAM_whiteboard"})
                        self.assertEqual(servers["YAAM_whiteboard"]["args"], ["-m", "engine.whiteboard_mcp"])
                        if provider == "openai":
                            joined = "\n".join(argv[1::2])
                            self.assertIn('mcp_servers.YAAM_whiteboard.default_tools_approval_mode="auto"', joined)
                        self.assertTrue(argv or env)

    @unittest.skipUnless(importlib.util.find_spec("mcp"), "Run with engine/.venv/bin/python for MCP schema check")
    def test_tool_schema_accepts_native_arrays(self):
        from engine.whiteboard_mcp import create_server
        tool = create_server()._tool_manager.get_tool("YAAM_whiteboard")
        strokes = tool.parameters["properties"]["strokes"]
        points = tool.parameters["properties"]["points"]
        self.assertNotEqual(strokes.get("type"), "string")
        self.assertNotEqual(points.get("type"), "string")
        self.assertIn("x1", tool.parameters["properties"])
        dumped = json.dumps(tool.parameters)
        self.assertIn("array", dumped)

    def test_whiteboard_sits_beside_selected_YAAM_tools_and_preview(self):
        mcps = [
            {"kind": "mcp", "server": "YAAM", "name": "YAAM_to_pdf"},
            {"kind": "mcp", "server": "YAAM_whiteboard", "name": "YAAM_whiteboard"},
        ]
        with tempfile.TemporaryDirectory() as folder, patch("engine.mcp_inject.Path.home", return_value=Path(folder)):
            with llm_mcp("claude", mcps, chat_preview_root=folder) as (argv, _):
                servers = json.loads(Path(argv[1]).read_text())["mcpServers"]
                self.assertLessEqual({"YAAM_file_preview_chat_sys", "YAAM_html_chat_render_sys"}, set(servers))
                self.assertEqual(set(servers) - set(SYSTEM_SERVERS), {"YAAM", "YAAM_whiteboard"})
                self.assertEqual(servers["YAAM"]["env"]["YAAM_MCP_TOOLS"], "YAAM_to_pdf")

    def test_chat_ids_get_separate_session_folders_and_mcp_env(self):
        previous_dir = os.environ.pop("YAAM_WHITEBOARD_DIR", None)
        previous_id = os.environ.pop("YAAM_WHITEBOARD_ID", None)
        self.addCleanup(lambda: (
            os.environ.__setitem__("YAAM_WHITEBOARD_DIR", previous_dir) if previous_dir
            else os.environ.pop("YAAM_WHITEBOARD_DIR", None),
            os.environ.__setitem__("YAAM_WHITEBOARD_ID", previous_id) if previous_id
            else os.environ.pop("YAAM_WHITEBOARD_ID", None),
        ))
        os.environ["YAAM_WHITEBOARD_ID"] = "chat-alpha"
        first = default_session_folder()
        spec = whiteboard_server_command()
        self.assertEqual(spec["env"]["YAAM_WHITEBOARD_ID"], "chat-alpha")
        os.environ["YAAM_WHITEBOARD_ID"] = "chat-beta"
        second = default_session_folder()
        self.assertNotEqual(first, second)
        self.assertEqual(first.name, "chat-alpha")
        self.assertEqual(second.name, "chat-beta")
        self.assertEqual(first.parent, second.parent)

    def test_two_chats_draw_on_independent_boards(self):
        with tempfile.TemporaryDirectory() as raw:
            left = Path(raw) / "chat-one"
            right = Path(raw) / "chat-two"
            with patch("engine.whiteboard_mcp.start_whiteboard_process", side_effect=fake_start):
                a = Whiteboard(left)
                b = Whiteboard(right)
                self.addCleanup(a.close)
                self.addCleanup(b.close)
                a.open("One")
                b.open("Two")
                a.draw([{"points": [[0, 0], [10, 10]], "color": "#111111"}])
                b.draw([{"points": [[20, 20], [30, 30]], "color": "#eeeeee"}])
                self.assertEqual(a.read(image=False)["strokeCount"], 1)
                self.assertEqual(b.read(image=False)["strokeCount"], 1)
                self.assertEqual(a.read(image=False)["strokes"][0]["color"], "#111111")
                self.assertEqual(b.read(image=False)["strokes"][0]["color"], "#eeeeee")
                a.close()
                self.assertEqual(b.read(image=False)["strokeCount"], 1)
                b.close()


class StdioTests(unittest.TestCase):
    @unittest.skipUnless(importlib.util.find_spec("mcp"), "Run with engine/.venv/bin/python for MCP stdio check")
    def test_stdio_lists_tool_and_close_does_not_open_a_window(self):
        asyncio.run(self.exercise_stdio())

    async def exercise_stdio(self):
        from mcp.client.session import ClientSession
        from mcp.client.stdio import StdioServerParameters, stdio_client

        root = Path(__file__).resolve().parents[1]
        parameters = StdioServerParameters(
            command=sys.executable,
            args=["-m", "engine.whiteboard_mcp"],
            cwd=str(root),
            env={**os.environ, "PYTHONPATH": str(root)},
        )
        with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as stderr:
            async with stdio_client(parameters, errlog=stderr) as (reader, writer):
                async with ClientSession(reader, writer, read_timeout_seconds=10) as session:
                    initialized = await session.initialize()
                    self.assertEqual(initialized.server_info.name, "YAAM_whiteboard")
                    self.assertIn("whiteboard", initialized.instructions.lower())
                    self.assertIn("points", initialized.instructions.lower())
                    available = await session.list_tools()
                    self.assertEqual([tool.name for tool in available.tools], ["YAAM_whiteboard"])
                    closed = await session.call_tool("YAAM_whiteboard", {"action": "close"})
                    self.assertFalse(closed.is_error)
                    self.assertEqual(json.loads(closed.content[0].text)["open"], False)
                    unknown = await session.call_tool("YAAM_whiteboard", {"action": "explode"})
                    self.assertTrue(unknown.is_error)


if __name__ == "__main__":
    unittest.main()
