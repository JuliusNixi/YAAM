"""Optional MCP for a per-chat YAAM whiteboard. Attach it from the knowledge base."""
from __future__ import annotations

import base64
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

from engine.i18n import translate
from engine.whiteboard import (
    HEIGHT,
    WIDTH,
    ZOOM_MAX,
    ZOOM_MIN,
    clamp_zoom,
    WhiteboardBusy,
    _parse_json,
    default_session_folder,
    normalize_strokes,
    put_commands,
    read_pid,
    start_whiteboard_process,
    stop_pid,
    window_alive,
)

READY_TIMEOUT = 20
COMMAND_TIMEOUT = 8


class WhiteboardError(ValueError):
    pass


def _coerce(value):
    if value is None:
        return None
    if isinstance(value, (list, dict)):
        return value
    return _parse_json(value)


def _looks_like_points(value):
    if not isinstance(value, list) or len(value) < 2:
        return False
    first = value[0]
    if isinstance(first, dict) and ("x" in first or "y" in first):
        return True
    return isinstance(first, (list, tuple)) and len(first) >= 2


def _strokes_from_args(strokes, points=None, color=None, width=None, tool=None,
                       x1=None, y1=None, x2=None, y2=None):
    raw = _coerce(strokes)
    if raw is None:
        raw = []
    if _looks_like_points(raw):
        raw = [{"points": raw}]
    elif isinstance(raw, dict):
        raw = [raw]
    elif not isinstance(raw, list):
        raw = []
    extra = _coerce(points)
    if extra is not None:
        raw = [*raw, {"tool": tool or "pen", "color": color, "width": width, "points": extra}]
    if None not in (x1, y1, x2, y2):
        raw = [*raw, {"tool": tool or "pen", "color": color, "width": width, "points": [[x1, y1], [x2, y2]]}]
    painted = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        stroke = dict(item)
        if color and not stroke.get("color"):
            stroke["color"] = color
        if width is not None and stroke.get("width") in (None, ""):
            stroke["width"] = width
        if tool and not stroke.get("tool"):
            stroke["tool"] = tool
        painted.append(stroke)
    return normalize_strokes(painted)


class Whiteboard:
    def __init__(self, folder=None):
        self.folder = Path(folder) if folder else None
        self.process = None
        self._id = 0

    def _session(self):
        if self.folder is None:
            self.folder = default_session_folder()
        self.folder.mkdir(parents=True, exist_ok=True)
        return self.folder

    def _alive(self):
        if self.process is not None:
            poll = getattr(self.process, "poll", None)
            if callable(poll):
                return poll() is None
        return window_alive(self.folder) if self.folder else False

    def close(self):
        process = self.process
        self.process = None
        folder = self.folder
        pid = read_pid(folder) if folder else None
        if process is not None:
            try:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=1.5)
                    except Exception:
                        kill = getattr(process, "kill", None)
                        if callable(kill):
                            kill()
                            try:
                                process.wait(timeout=1)
                            except Exception:
                                pass
            except OSError:
                pass
        if pid and process is None:
            stop_pid(pid)
        if folder:
            shutil.rmtree(folder, ignore_errors=True)
        self.folder = None

    def open(self, title=None):
        provided = str(title).strip()[:80] if isinstance(title, str) and title.strip() else ""
        env_title = str(os.environ.get("YAAM_WHITEBOARD_TITLE") or "").strip()[:80]
        label = translate("Whiteboard")
        heading = provided or env_title or label
        if not heading.casefold().startswith(label.casefold()):
            heading = translate("Whiteboard · {title}", {"title": heading})[:80]
        folder = self._session()
        if self._alive():
            try:
                self._command("title", title=heading)
            except WhiteboardError:
                pass
            return {"ok": True, "open": True, "width": WIDTH, "height": HEIGHT, "title": heading}
        try:
            handle = start_whiteboard_process(folder, heading)
        except (OSError, subprocess.SubprocessError) as error:
            self.close()
            raise WhiteboardError(f"Could not open the whiteboard: {error}") from error
        if handle is not None:
            self.process = handle
        deadline = time.time() + READY_TIMEOUT
        status = {}
        while time.time() < deadline:
            if self.process is not None and self.process.poll() is not None and not window_alive(folder):
                self.close()
                raise WhiteboardError("The whiteboard window closed.")
            try:
                status = json.loads((folder / "status.json").read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                status = {}
            if isinstance(status, dict) and status.get("ok") is True:
                return {"ok": True, "open": True, "width": WIDTH, "height": HEIGHT, "title": heading}
            if isinstance(status, dict) and status.get("error"):
                detail = str(status.get("error"))
                self.close()
                raise WhiteboardError(detail)
            time.sleep(0.05)
        self.close()
        raise WhiteboardError("The whiteboard window did not become ready.")

    def _command(self, op, **payload):
        if not self._alive() or not self.folder:
            raise WhiteboardError("Open the whiteboard first with action=open.")
        self._id += 1
        command = {"id": self._id, "op": op, **payload}
        ack = self.folder / "ack.json"
        try:
            ack.unlink(missing_ok=True)
        except OSError:
            pass
        try:
            put_commands(self.folder, [command])
        except WhiteboardBusy as error:
            raise WhiteboardError(str(error)) from error
        deadline = time.time() + COMMAND_TIMEOUT
        while time.time() < deadline:
            if not self._alive():
                raise WhiteboardError("The whiteboard window was closed.")
            try:
                data = json.loads(ack.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                data = None
            if isinstance(data, dict) and data.get("id") == self._id:
                return True
            time.sleep(0.04)
        raise WhiteboardError("The whiteboard did not apply the command.")

    def draw(self, strokes):
        self.open()
        items = normalize_strokes(strokes)
        if not items:
            raise WhiteboardError("Pass one or more strokes with at least two points each.")
        self._command("draw", strokes=items)
        return self.read(image=True)

    def clear(self):
        self.open()
        self._command("clear")
        return {"ok": True, "cleared": True, "width": WIDTH, "height": HEIGHT, "strokes": []}

    def undo(self):
        self.open()
        self._command("undo")
        return self.read(image=True)

    def redo(self):
        self.open()
        self._command("redo")
        return self.read(image=True)

    def zoom_in(self):
        self.open()
        self._command("zoom_in")
        return self.read(image=True)

    def zoom_out(self):
        self.open()
        self._command("zoom_out")
        return self.read(image=True)

    def read(self, image=True):
        if not self._alive() or not self.folder:
            raise WhiteboardError("Open the whiteboard first with action=open.")
        self._command("snapshot")
        if not self._alive():
            raise WhiteboardError("The whiteboard window was closed.")
        try:
            state = json.loads((self.folder / "state.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            state = {}
        strokes = normalize_strokes(state.get("strokes") if isinstance(state, dict) else [])
        result = {
            "ok": True,
            "open": True,
            "width": WIDTH,
            "height": HEIGHT,
            "zoom": clamp_zoom(state.get("zoom") if isinstance(state, dict) else None),
            "zoomMin": ZOOM_MIN,
            "zoomMax": ZOOM_MAX,
            "strokes": strokes,
            "strokeCount": len(strokes),
        }
        png = self.folder / "snapshot.png"
        # An empty 960x640 snapshot is a huge blank gap in chat; the model
        # still sees width/height and strokeCount from the JSON body.
        if image and strokes and png.is_file():
            result["png"] = png.read_bytes()
        return result


BOARD = Whiteboard()


def _requested_action(action, strokes=None, points=None, x1=None, y1=None, x2=None, y2=None):
    op = str(action or "").strip().lower()
    if op in ("zoom+", "zoom_in", "zoom-in", "zoomin"):
        return "zoom_in"
    if op in ("zoom-", "zoom_out", "zoom-out", "zoomout"):
        return "zoom_out"
    if op:
        return op
    if strokes is not None or points is not None or None not in (x1, y1, x2, y2):
        return "draw"
    return ""


def _result(payload, png=None, error=False):
    from mcp_types import CallToolResult, ImageContent, TextContent

    body = dict(payload)
    body.pop("png", None)
    content = [TextContent(type="text", text=json.dumps(body, ensure_ascii=False))]
    if png:
        content.append(ImageContent(
            type="image",
            data=base64.b64encode(png).decode("ascii"),
            mime_type="image/png",
        ))
    return CallToolResult(content=content, is_error=error, structured_content=body)


def create_server():
    from mcp.server import MCPServer
    from mcp_types import ToolAnnotations

    server = MCPServer("YAAM_whiteboard", instructions=(
        "Use this tool only when the human explicitly asks to open, draw on, "
        "or look at this chat's whiteboard. Do not open it for PDFs, files, "
        "questions, or other unrelated work. Canvas 960x640. "
        "Prefer action=draw with a points array — pass a real array, not a JSON string. "
        "Example: action=draw, points=[[20,20],[400,80],[700,200]], color=#111111, width=4. "
        "A straight line: action=draw, x1=20, y1=20, x2=700, y2=200, color=#c41e3a, width=6. "
        "Call action=read to see the board instead of guessing. "
        "action=zoom_in / action=zoom_out magnify the shared window (same as the lens buttons). "
        "Closing this board does not close other chats' whiteboards."
    ))

    @server.tool(annotations=ToolAnnotations(
        read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False,
    ))
    def YAAM_whiteboard(
        action: str | None = None,
        title: str | None = None,
        strokes: list | dict | str | None = None,
        points: list | str | None = None,
        color: str | None = None,
        width: float | None = None,
        tool: str | None = None,
        x1: float | None = None,
        y1: float | None = None,
        x2: float | None = None,
        y2: float | None = None,
    ):
        """Use only when the human explicitly asks for this chat's whiteboard.

        Do not open it for PDFs, files, questions, or other unrelated tasks.
        The human sees the same window and can draw too. Canvas 960x640, origin
        top-left. Pass arrays as arrays, not as JSON strings.

        Preferred draw: action=draw, points=[[x,y],[x,y],...], color=#rrggbb, width=1-32.
        Straight line: action=draw, x1, y1, x2, y2, color, width.
        Several strokes: action=draw, strokes=[{tool, color, width, points}, ...].

        Args:
            action: open, draw, read, clear, undo, redo, zoom_in, zoom_out or close.
                Required unless points/strokes/x1-y2 are already a draw. Never default to opening.
            title: Optional window title for action=open.
            strokes: Array of strokes (or one stroke object). Each stroke is
                {tool: "pen"|"eraser", color: "#rrggbb", width: 1-32,
                points: [[x, y], ...] or [{x, y}, ...]}.
            points: One stroke as an array of [x, y] points. Use with color, width, tool.
            color: Pen color #rrggbb. Default #1f2937.
            width: Stroke width 1-32. Default 3.
            tool: pen or eraser. Default pen.
            x1: Line start x when drawing a straight line with y1, x2, y2.
            y1: Line start y.
            x2: Line end x.
            y2: Line end y.
        """
        try:
            op = _requested_action(action, strokes, points, x1, y1, x2, y2)
            if not op:
                raise WhiteboardError(
                    "Use this tool only when the human explicitly asks for the whiteboard. "
                    "Pass action=open, draw, read, clear, undo, redo, zoom_in, zoom_out or close."
                )
            if op in ("open", "show"):
                result = BOARD.open(title)
                return _result(result)
            if op == "close":
                BOARD.close()
                return _result({"ok": True, "open": False})
            if op == "clear":
                return _result(BOARD.clear())
            if op in ("read", "state"):
                result = BOARD.read(image=True)
                png = result.get("png")
                return _result(result, png=png)
            if op == "draw":
                items = _strokes_from_args(strokes, points, color, width, tool, x1, y1, x2, y2)
                result = BOARD.draw(items)
                png = result.get("png")
                return _result(result, png=png)
            if op == "undo":
                result = BOARD.undo()
                return _result(result, png=result.get("png"))
            if op == "redo":
                result = BOARD.redo()
                return _result(result, png=result.get("png"))
            if op == "zoom_in":
                result = BOARD.zoom_in()
                return _result(result, png=result.get("png"))
            if op == "zoom_out":
                result = BOARD.zoom_out()
                return _result(result, png=result.get("png"))
            raise WhiteboardError("Unknown action. Use open, draw, read, clear, undo, redo, zoom_in, zoom_out or close.")
        except WhiteboardError as error:
            return _result({"ok": False, "error": str(error)}, error=True)

    return server


def main():
    try:
        server = create_server()
    except ImportError as error:
        sys.stderr.write("Python package mcp is required. Install with: pip install 'mcp>=2,<3'\n")
        raise SystemExit(1) from error
    server.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
