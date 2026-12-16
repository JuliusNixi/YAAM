"""Shared pywebview whiteboard for the YAAM_whiteboard MCP."""
from __future__ import annotations

import base64
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path

from engine.ask_dialog import DIALOG_STYLE
from engine.i18n import render_window_page, translate
from engine.paths import ENGINE_ROOT, engine_python

WIDTH = 960
HEIGHT = 640
MAX_STROKES = 4000
MAX_POINTS = 2000
ZOOM_MIN = 0.5
ZOOM_MAX = 4
ZOOM_STEP = 1.25
ZOOM_DEFAULT = 1

PAGE = """<!DOCTYPE html>
<html lang="__LANG__">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>__TITLE__</title>
  <style>__STYLE__
    html, body { height: 100%; overflow: hidden; }
    main { height: 100vh; padding: 0.85rem 1rem 1rem; gap: 0.65rem; }
    h1 { font-size: 0.95rem; }
    .tools {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.45rem 0.55rem;
    }
    .tools button {
      width: 2.15rem;
      height: 2.15rem;
      padding: 0;
      border: 1px solid var(--line);
      background: var(--fill);
      border-radius: 0.4rem;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .tools button[aria-pressed="true"] {
      background: var(--bc);
      color: var(--b1);
    }
    .tools button:disabled {
      opacity: 0.35;
      cursor: default;
    }
    .tools .glyph {
      width: 1.15rem;
      height: 1.15rem;
      background: currentColor;
      -webkit-mask: var(--icon) center / contain no-repeat;
      mask: var(--icon) center / contain no-repeat;
    }
    #undo .glyph { --icon: url(__ICON_UNDO__); }
    #redo .glyph { --icon: url(__ICON_REDO__); }
    #zoom-in .glyph { --icon: url(__ICON_ZOOM_IN__); }
    #zoom-out .glyph { --icon: url(__ICON_ZOOM_OUT__); }
    #pen .glyph { --icon: url(__ICON_PEN__); }
    #eraser .glyph { --icon: url(__ICON_ERASER__); }
    .width-control { display: flex; align-items: center; gap: 0.4rem; }
    .width-icon {
      width: 1.15rem;
      height: 1.15rem;
      flex-shrink: 0;
      background: currentColor;
      -webkit-mask: url(__ICON_WIDTH__) center / contain no-repeat;
      mask: url(__ICON_WIDTH__) center / contain no-repeat;
    }
    .tools input[type="range"] { width: 7rem; accent-color: var(--bc); }
    .width-value { min-width: 1.5rem; font-variant-numeric: tabular-nums; font-size: 0.85rem; }
    .swatch {
      position: relative;
      display: inline-block;
      width: 1.85rem;
      height: 1.55rem;
      border: 1px solid var(--line);
      border-radius: 0.35rem;
      overflow: hidden;
      background: #1f2937;
      vertical-align: middle;
    }
    .swatch input[type="color"] {
      position: absolute;
      inset: -50%;
      width: 200%;
      height: 200%;
      padding: 0;
      border: 0;
      cursor: pointer;
      background: transparent;
    }
    .swatch input[type="color"]::-webkit-color-swatch-wrapper { padding: 0; }
    .swatch input[type="color"]::-webkit-color-swatch { border: none; }
    .board-wrap {
      flex: 1;
      min-height: 0;
      border: 1px solid var(--line);
      border-radius: 0.5rem;
      background: #f8fafc;
      overflow: auto;
      --zoom: 1;
    }
    @media (prefers-color-scheme: dark) {
      .board-wrap { background: #0f172a; }
    }
    canvas {
      display: block;
      width: calc(100% * var(--zoom, 1));
      height: calc(100% * var(--zoom, 1));
      touch-action: none;
      cursor: crosshair;
    }
  </style>
</head>
<body>
  <main>
    <h1 id="title">__TITLE__</h1>
    <div class="tools">
      <!-- Undo/Redo from https://img.icons8.com/ios/100/undo.png and https://img.icons8.com/ios/100/redo.png -->
      <button type="button" id="undo" aria-label="[[text:Undo]]" disabled><span class="glyph" aria-hidden="true"></span></button>
      <button type="button" id="redo" aria-label="[[text:Redo]]" disabled><span class="glyph" aria-hidden="true"></span></button>
      <!-- Zoom in/out from https://img.icons8.com/ios/100/zoom-in.png and https://img.icons8.com/ios/100/zoom-out.png -->
      <button type="button" id="zoom-in" aria-label="[[text:Zoom in]]"><span class="glyph" aria-hidden="true"></span></button>
      <button type="button" id="zoom-out" aria-label="[[text:Zoom out]]"><span class="glyph" aria-hidden="true"></span></button>
      <!-- Pen from https://img.icons8.com/ios/100/pen.png -->
      <button type="button" id="pen" aria-pressed="true" aria-label="[[text:Pen]]"><span class="glyph" aria-hidden="true"></span></button>
      <!-- Eraser from https://img.icons8.com/ios/100/eraser.png -->
      <button type="button" id="eraser" aria-pressed="false" aria-label="[[text:Eraser]]"><span class="glyph" aria-hidden="true"></span></button>
      <!-- Line width from https://img.icons8.com/ios/100/line-width.png -->
      <label class="width-control">
        <span class="width-icon" aria-hidden="true"></span>
        <input id="width" type="range" min="1" max="32" value="3" aria-label="[[text:Width]]" />
        <span class="width-value" id="width-value">3</span>
      </label>
      <span class="swatch" id="swatch"><input id="color" type="color" value="#1f2937" aria-label="[[text:Color]]" /></span>
    </div>
    <div class="board-wrap"><canvas id="board" width="960" height="640"></canvas></div>
  </main>
  <script>
    const canvas = document.getElementById("board");
    const ctx = canvas.getContext("2d");
    const pen = document.getElementById("pen");
    const eraser = document.getElementById("eraser");
    const width = document.getElementById("width");
    const color = document.getElementById("color");
    const swatch = document.getElementById("swatch");
    const widthValue = document.getElementById("width-value");
    const undoBtn = document.getElementById("undo");
    const redoBtn = document.getElementById("redo");
    const zoomInBtn = document.getElementById("zoom-in");
    const zoomOutBtn = document.getElementById("zoom-out");
    const wrap = document.querySelector(".board-wrap");
    const ZOOM_MIN = 0.5;
    const ZOOM_MAX = 4;
    const ZOOM_STEP = 1.25;
    let tool = "pen";
    let strokes = [];
    let current = null;
    let drawing = false;
    let history = [[]];
    let historyIndex = 0;
    let zoom = 1;

    if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
      color.value = "#e2e8f0";
    }
    function syncSwatch() { swatch.style.background = color.value; }
    function syncWidth() { widthValue.textContent = String(width.value); }
    syncSwatch();
    syncWidth();
    color.addEventListener("input", syncSwatch);
    width.addEventListener("input", syncWidth);

    function setTool(next) {
      tool = next;
      pen.setAttribute("aria-pressed", String(next === "pen"));
      eraser.setAttribute("aria-pressed", String(next === "eraser"));
      canvas.style.cursor = next === "eraser" ? "cell" : "crosshair";
      color.disabled = next === "eraser";
      swatch.style.opacity = next === "eraser" ? "0.45" : "1";
    }
    pen.addEventListener("click", () => setTool("pen"));
    eraser.addEventListener("click", () => setTool("eraser"));

    function cloneStrokes(value) {
      return JSON.parse(JSON.stringify(value || []));
    }
    function syncHistory() {
      undoBtn.disabled = historyIndex <= 0;
      redoBtn.disabled = historyIndex >= history.length - 1;
    }
    function recordHistory() {
      history = history.slice(0, historyIndex + 1);
      history.push(cloneStrokes(strokes));
      if (history.length > 80) history = history.slice(-80);
      historyIndex = history.length - 1;
      syncHistory();
    }
    function restoreHistory(index) {
      if (index < 0 || index >= history.length) return false;
      historyIndex = index;
      strokes = cloneStrokes(history[historyIndex]);
      current = null;
      drawing = false;
      redraw();
      syncHistory();
      return true;
    }
    function undo() { return restoreHistory(historyIndex - 1); }
    function redo() { return restoreHistory(historyIndex + 1); }
    undoBtn.addEventListener("click", () => { if (undo()) commit(); });
    redoBtn.addEventListener("click", () => { if (redo()) commit(); });
    function clampZoom(value) {
      const next = Math.round(value * 1000) / 1000;
      return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next));
    }
    function syncZoom() {
      wrap.style.setProperty("--zoom", String(zoom));
      zoomInBtn.disabled = zoom >= ZOOM_MAX - 1e-6;
      zoomOutBtn.disabled = zoom <= ZOOM_MIN + 1e-6;
    }
    function zoomIn() {
      const next = clampZoom(zoom * ZOOM_STEP);
      if (next === zoom) return false;
      zoom = next;
      syncZoom();
      return true;
    }
    function zoomOut() {
      const next = clampZoom(zoom / ZOOM_STEP);
      if (next === zoom) return false;
      zoom = next;
      syncZoom();
      return true;
    }
    zoomInBtn.addEventListener("click", () => { if (zoomIn()) commit(); });
    zoomOutBtn.addEventListener("click", () => { if (zoomOut()) commit(); });
    window.addEventListener("keydown", (event) => {
      const key = event.key.toLowerCase();
      if (!(event.metaKey || event.ctrlKey)) return;
      if (key === "z") {
        event.preventDefault();
        if (event.shiftKey ? redo() : undo()) commit();
      } else if (key === "y") {
        event.preventDefault();
        if (redo()) commit();
      } else if (key === "=" || key === "+") {
        event.preventDefault();
        if (zoomIn()) commit();
      } else if (key === "-" || key === "_") {
        event.preventDefault();
        if (zoomOut()) commit();
      }
    });
    syncHistory();
    syncZoom();

    function pointFromEvent(event) {
      const box = canvas.getBoundingClientRect();
      const x = ((event.clientX - box.left) / box.width) * canvas.width;
      const y = ((event.clientY - box.top) / box.height) * canvas.height;
      return { x: Math.max(0, Math.min(canvas.width, x)), y: Math.max(0, Math.min(canvas.height, y)) };
    }

    function paintStroke(stroke) {
      const pts = stroke.points || [];
      if (pts.length < 2) return;
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = Number(stroke.width) || 3;
      if (stroke.tool === "eraser") {
        ctx.globalCompositeOperation = "destination-out";
        ctx.strokeStyle = "rgba(0,0,0,1)";
      } else {
        ctx.globalCompositeOperation = "source-over";
        ctx.strokeStyle = stroke.color || "#1f2937";
      }
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
      ctx.restore();
    }

    function redraw() {
      const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      ctx.save();
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = dark ? "#0f172a" : "#f8fafc";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.restore();
      for (const stroke of strokes) paintStroke(stroke);
      if (current) paintStroke(current);
    }

    function snapshot() {
      const data = canvas.toDataURL("image/png");
      const comma = data.indexOf(",");
      return comma >= 0 ? data.slice(comma + 1) : "";
    }

    function commit() {
      if (!window.pywebview || !window.pywebview.api) return Promise.resolve();
      return Promise.resolve(window.pywebview.api.push(JSON.stringify({
        width: canvas.width, height: canvas.height, strokes, zoom
      }), snapshot()));
    }

    function applyCommand(command) {
      if (!command || typeof command !== "object") return false;
      if (command.op === "draw" && Array.isArray(command.strokes)) {
        strokes = strokes.concat(command.strokes).slice(-4000);
        recordHistory();
        redraw();
        return true;
      }
      if (command.op === "clear") {
        strokes = [];
        current = null;
        recordHistory();
        redraw();
        return true;
      }
      if (command.op === "replace" && Array.isArray(command.strokes)) {
        strokes = command.strokes.slice(-4000);
        recordHistory();
        redraw();
        return true;
      }
      if (command.op === "undo") { undo(); return true; }
      if (command.op === "redo") { redo(); return true; }
      if (command.op === "zoom_in") { zoomIn(); return true; }
      if (command.op === "zoom_out") { zoomOut(); return true; }
      if (command.op === "title" && command.title) {
        document.getElementById("title").textContent = command.title;
        document.title = command.title;
        return true;
      }
      if (command.op === "snapshot") return true;
      return false;
    }

    canvas.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      drawing = true;
      const point = pointFromEvent(event);
      current = {
        tool,
        color: color.value || "#1f2937",
        width: Number(width.value) || 3,
        points: [point, point],
      };
      redraw();
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!drawing || !current) return;
      current.points.push(pointFromEvent(event));
      if (current.points.length > 2000) current.points = current.points.slice(-2000);
      redraw();
    });
    function endStroke() {
      if (!drawing) return;
      drawing = false;
      if (current && current.points.length >= 2) {
        strokes.push(current);
        recordHistory();
      }
      current = null;
      redraw();
      commit();
    }
    canvas.addEventListener("pointerup", endStroke);
    canvas.addEventListener("pointercancel", endStroke);

    let ticking = false;
    async function tick() {
      if (ticking || !window.pywebview || !window.pywebview.api) return;
      ticking = true;
      try {
        const raw = await window.pywebview.api.pull();
        const commands = JSON.parse(raw || "[]");
        for (const command of commands) {
          if (!applyCommand(command)) continue;
          await commit();
          if (command.id != null) await window.pywebview.api.ack(command.id);
        }
      } catch (error) {
        /* A failed handshake must not close the window. */
      } finally {
        ticking = false;
      }
    }
    window.addEventListener("pywebviewready", () => {
      commit();
      tick();
      setInterval(tick, 80);
    });
  </script>
</body>
</html>
"""


def _color(value):
    text = str(value or "").strip()
    if text.startswith("#") and len(text) == 4 and all(ch in "0123456789abcdefABCDEF" for ch in text[1:]):
        return "#" + "".join(ch * 2 for ch in text[1:]).lower()
    if text.startswith("#") and len(text) == 7 and all(ch in "0123456789abcdefABCDEF" for ch in text[1:]):
        return text.lower()
    return "#1f2937"


def _number(value, default, lo, hi):
    try:
        number = float(value)
    except (TypeError, ValueError):
        number = default
    return max(lo, min(hi, number))


def clamp_zoom(value, default=ZOOM_DEFAULT):
    return round(_number(value, default, ZOOM_MIN, ZOOM_MAX), 3)


def stepped_zoom(current, direction):
    scale = ZOOM_STEP if direction > 0 else 1 / ZOOM_STEP
    return clamp_zoom(clamp_zoom(current) * scale)


def normalize_stroke(raw, ident=None):
    if not isinstance(raw, dict):
        return None
    points = []
    source = raw.get("points") if isinstance(raw.get("points"), list) else raw.get("path")
    if not isinstance(source, list):
        source = []
    for item in source:
        if isinstance(item, dict):
            x, y = item.get("x"), item.get("y")
        elif isinstance(item, (list, tuple)) and len(item) >= 2:
            x, y = item[0], item[1]
        else:
            continue
        try:
            px, py = float(x), float(y)
        except (TypeError, ValueError):
            continue
        points.append({
            "x": round(max(0, min(WIDTH, px)), 2),
            "y": round(max(0, min(HEIGHT, py)), 2),
        })
        if len(points) >= MAX_POINTS:
            break
    if len(points) < 2:
        return None
    tool = raw.get("tool") if raw.get("tool") in ("pen", "eraser") else "pen"
    return {
        "id": ident or str(raw.get("id") or ""),
        "tool": tool,
        "color": _color(raw.get("color")),
        "width": _number(raw.get("width"), 3, 1, 32),
        "points": points,
    }


def _parse_json(value):
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return None
    return value


def normalize_strokes(raw):
    raw = _parse_json(raw) if isinstance(raw, str) else raw
    if isinstance(raw, dict):
        raw = [raw]
    if not isinstance(raw, list):
        return []
    strokes = []
    for index, item in enumerate(raw):
        stroke = normalize_stroke(item, ident=str(index + 1))
        if stroke:
            strokes.append(stroke)
        if len(strokes) >= MAX_STROKES:
            break
    return strokes


def _icon_uri(name):
    path = ENGINE_ROOT / "src" / "assets" / "icons" / name
    return "data:image/png;base64," + base64.b64encode(path.read_bytes()).decode("ascii")


def _html(title):
    text = str(title or "").strip()[:80] or translate("Whiteboard")
    icons = (
        ("__ICON_PEN__", "pen.png"),
        ("__ICON_ERASER__", "eraser.png"),
        ("__ICON_WIDTH__", "line-width.png"),
        ("__ICON_UNDO__", "undo.png"),
        ("__ICON_REDO__", "redo.png"),
        ("__ICON_ZOOM_IN__", "zoom-in.png"),
        ("__ICON_ZOOM_OUT__", "zoom-out.png"),
    )
    return render_window_page(PAGE, text, DIALOG_STYLE, icons, _icon_uri)


def _read_json(path, fallback):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return fallback
    if isinstance(fallback, list):
        return data if isinstance(data, list) else fallback
    if isinstance(fallback, dict):
        return data if isinstance(data, dict) else fallback
    return data


def _write_json(path, payload):
    path = Path(path)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(payload), encoding="utf-8")
    tmp.replace(path)


class WhiteboardBusy(Exception):
    pass


@contextmanager
def inbox_lock(folder):
    lock = Path(folder) / "inbox.lock"
    deadline = time.time() + 2
    handle = None
    while True:
        try:
            handle = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            break
        except FileExistsError:
            if time.time() > deadline:
                raise TimeoutError("The whiteboard inbox is busy.")
            time.sleep(0.01)
    try:
        yield
    finally:
        if handle is not None:
            os.close(handle)
        try:
            lock.unlink()
        except OSError:
            pass


def put_commands(folder, commands):
    path = Path(folder) / "inbox.json"
    try:
        with inbox_lock(folder):
            existing = _read_json(path, [])
            _write_json(path, existing + list(commands))
    except TimeoutError as error:
        raise WhiteboardBusy(str(error)) from error


class _Api:
    def __init__(self, folder):
        self.folder = Path(folder)

    def pull(self):
        path = self.folder / "inbox.json"
        try:
            with inbox_lock(self.folder):
                commands = _read_json(path, [])
                _write_json(path, [])
        except TimeoutError:
            return "[]"
        return json.dumps(commands)

    def ack(self, ident):
        try:
            marker = int(ident)
        except (TypeError, ValueError):
            marker = ident
        _write_json(self.folder / "ack.json", {"id": marker, "ok": True})
        return True

    def push(self, state, png):
        try:
            payload = json.loads(state) if isinstance(state, str) else state
        except json.JSONDecodeError:
            payload = {}
        strokes = normalize_strokes(payload.get("strokes") if isinstance(payload, dict) else [])
        zoom = _number(payload.get("zoom") if isinstance(payload, dict) else None, ZOOM_DEFAULT, ZOOM_MIN, ZOOM_MAX)
        body = {
            "width": WIDTH,
            "height": HEIGHT,
            "strokes": strokes,
            "zoom": zoom,
        }
        _write_json(self.folder / "state.json", body)
        if isinstance(png, str) and png:
            try:
                (self.folder / "snapshot.png").write_bytes(base64.b64decode(png, validate=False))
            except (OSError, ValueError):
                pass
        return True


def _ready(folder, error=None):
    payload = {"ok": False, "error": error} if error else {"ok": True, "ready": True}
    path = Path(folder) / "status.json"
    tmp = Path(folder) / "status.tmp"
    tmp.write_text(json.dumps(payload), encoding="utf-8")
    tmp.replace(path)


def default_session_folder():
    explicit = os.environ.get("YAAM_WHITEBOARD_DIR")
    if explicit:
        return Path(explicit)
    owner = str(os.getuid()) if hasattr(os, "getuid") else os.environ.get("USERNAME", "user")
    root = Path(tempfile.gettempdir()) / f"YAAM-whiteboard-{owner}"
    chat = str(os.environ.get("YAAM_WHITEBOARD_ID") or "").strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{1,80}", chat):
        return root / chat
    return root


def read_pid(folder):
    try:
        pid = int((Path(folder) / "window.pid").read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None
    return pid if pid > 0 else None


def pid_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def window_alive(folder):
    return pid_alive(read_pid(folder))


def write_pid(folder, pid):
    Path(folder).mkdir(parents=True, exist_ok=True)
    (Path(folder) / "window.pid").write_text(str(int(pid)), encoding="utf-8")


def stop_pid(pid):
    if not pid_alive(pid):
        return
    term = getattr(signal, "SIGTERM", 15)
    kill = getattr(signal, "SIGKILL", 9)
    try:
        os.kill(pid, term)
    except OSError:
        return
    deadline = time.time() + 1.5
    while time.time() < deadline:
        if not pid_alive(pid):
            return
        time.sleep(0.05)
    try:
        os.kill(pid, kill)
    except OSError:
        pass


def start_whiteboard_process(folder, title):
    """Start the GUI so it is not a descendant of this MCP/CLI process.

    Chat Stop walks the engine's child tree. A window that stays parented
    there is killed when the turn ends, which closes a board that should
    remain for the next message.
    """
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    heading = str(title or "")[:80] or translate("Whiteboard")
    env = os.environ.copy()
    pythonpath = str(ENGINE_ROOT)
    if env.get("PYTHONPATH"):
        pythonpath = pythonpath + os.pathsep + env["PYTHONPATH"]
    env["PYTHONPATH"] = pythonpath
    argv = [engine_python(), "-m", "engine.whiteboard", "--session", str(folder), "--title", heading]
    log_path = folder / "window.log"
    pid_path = folder / "window.pid"
    if os.name == "nt":
        flags = subprocess.CREATE_NEW_PROCESS_GROUP
        if hasattr(subprocess, "DETACHED_PROCESS"):
            flags |= subprocess.DETACHED_PROCESS
        log = open(log_path, "ab", buffering=0)
        proc = subprocess.Popen(
            argv, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
            cwd=str(ENGINE_ROOT), env=env, close_fds=True, creationflags=flags,
        )
        write_pid(folder, proc.pid)
        return None
    helper = (
        "import subprocess, sys\n"
        "log = open(sys.argv[1], 'ab', buffering=0)\n"
        "proc = subprocess.Popen(\n"
        "    sys.argv[4:], stdin=subprocess.DEVNULL, stdout=log, stderr=log,\n"
        "    cwd=sys.argv[3], start_new_session=True, close_fds=True)\n"
        "open(sys.argv[2], 'w', encoding='utf-8').write(str(proc.pid))\n"
    )
    subprocess.run(
        [engine_python(), "-c", helper, str(log_path), str(pid_path), str(ENGINE_ROOT), *argv],
        check=True, timeout=8, env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    return None


def run_window(folder, title=None):
    try:
        import webview
    except ImportError as error:
        _ready(folder, "Python package pywebview is required. Install with: pip install pywebview")
        raise SystemExit(1) from error
    api = _Api(folder)
    heading = str(title or "")[:80] or translate("Whiteboard")
    window = webview.create_window(
        heading,
        html=_html(heading),
        js_api=api,
        width=1000,
        height=760,
        min_size=(640, 480),
        text_select=False,
        easy_drag=False,
    )
    window.events.shown += lambda: _ready(folder)
    window.events.closed += lambda: os._exit(0)
    webview.start()
    os._exit(0)


def main(argv=None):
    arguments = list(sys.argv[1:] if argv is None else argv)
    if len(arguments) < 2 or arguments[0] != "--session":
        raise SystemExit("whiteboard requires --session DIR")
    folder = Path(arguments[1])
    folder.mkdir(parents=True, exist_ok=True)
    _write_json(folder / "inbox.json", [])
    title = None
    if len(arguments) >= 4 and arguments[2] == "--title":
        title = arguments[3]
    run_window(folder, title)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
