"""pywebview document study window for YAAM_help_studying_docs."""
from __future__ import annotations

import base64
import hashlib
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
from engine.to_pdf import convert_to_pdf

PDF_MARK = b"%PDF-"
MAX_FILE_BYTES = 64 * 1024 * 1024
# Every page of a document is available; pictures and text are produced on
# demand, page by page, so the count itself is never capped. These bound one
# action=read answer (pictures, characters) and the text kept for one page.
MAX_READ_IMAGES = 40
MAX_IMAGE_DIM = 1100
JPEG_QUALITY = 72
MAX_TEXT_CHARS = 250_000
MAX_PAGE_TEXT = 12_000
# The laser trace picture posted to the host: a JPEG of one page and its strokes.
from engine.study_trace import LIMIT as MAX_EXPLAIN_BYTES, mime as trace_mime
EXPLAIN_TIMEOUT = 15

PAGE = """<!DOCTYPE html>
<html lang="__LANG__">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>__TITLE__</title>
  <style>__STYLE__
    html, body { height: 100%; overflow: hidden; }
    main { height: 100vh; padding: 0.85rem 1rem 1rem; gap: 0.65rem; }
    h1 { font-size: 0.95rem; overflow-wrap: anywhere; }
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
      background: transparent;
      border-radius: 0.4rem;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .tools button:hover:not(:disabled) { background: var(--fill); }
    .tools button:disabled { opacity: 0.35; cursor: default; }
    .tools button[aria-pressed="true"] { background: var(--fill); border-color: var(--bc); }
    .tools .glyph {
      width: 1.15rem;
      height: 1.15rem;
      background: currentColor;
      -webkit-mask: var(--icon) center / contain no-repeat;
      mask: var(--icon) center / contain no-repeat;
    }
    #previous .glyph { --icon: url(__ICON_BACK__); }
    #next .glyph { --icon: url(__ICON_FORWARD__); }
    #trace .glyph { --icon: url(__ICON_TRACE__); }
    .page-label { font-variant-numeric: tabular-nums; font-size: 0.85rem; color: var(--muted); }
    .trace-status { font-size: 0.8rem; color: var(--muted); margin-left: auto; overflow-wrap: anywhere; }
    .stage {
      flex: 1;
      min-height: 0;
      display: grid;
      place-items: center;
      overflow: auto;
      border: 1px solid var(--line);
      border-radius: 0.5rem;
      background: var(--b2);
      padding: 0.75rem;
    }
    .page-wrap { position: relative; display: inline-block; max-width: 100%; line-height: 0; }
    .page-wrap[hidden] { display: none; }
    .stage img {
      display: block;
      max-width: 100%;
      height: auto;
      background: #fff;
      box-shadow: 0 2px 12px rgb(0 0 0 / 0.12);
    }
    /* The laser trace lives only on this overlay: never on the document. */
    #trace-layer { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; touch-action: none; }
    .page-wrap.tracing #trace-layer { pointer-events: auto; cursor: crosshair; }
    .empty { color: var(--muted); }
  </style>
</head>
<body>
  <main>
    <h1 id="heading"></h1>
    <div class="tools">
      <!-- Back icon from https://img.icons8.com/ios/100/back.png -->
      <button type="button" id="previous" aria-label="[[text:Previous]]"><span class="glyph" aria-hidden="true"></span></button>
      <span class="page-label" id="label"></span>
      <!-- Forward icon from https://img.icons8.com/ios/100/forward.png -->
      <button type="button" id="next" aria-label="[[text:Next]]"><span class="glyph" aria-hidden="true"></span></button>
      <!-- Laser beam icon from https://img.icons8.com/ios/100/laser-beam.png -->
      <button type="button" id="trace" aria-label="[[text:Trace and explain]]" aria-pressed="false" title="[[text:Trace a part of the page: the chat explains it. The trace fades after a minute and never changes the document.]]" disabled><span class="glyph" aria-hidden="true"></span></button>
      <span class="trace-status" id="trace-status" aria-live="polite"></span>
    </div>
    <div class="stage">
      <div class="page-wrap" id="page-wrap" hidden><img id="view" alt=""><canvas id="trace-layer" aria-hidden="true"></canvas></div>
      <p class="empty" id="empty">[[text:Open a document from chat.]]</p>
    </div>
  </main>
  <script>
    let current = 1, pages = 0, ticking = false;
    const view = document.getElementById("view");
    const wrap = document.getElementById("page-wrap");
    const empty = document.getElementById("empty");
    const heading = document.getElementById("heading");
    const label = document.getElementById("label");
    const previous = document.getElementById("previous");
    const next = document.getElementById("next");
    const traceButton = document.getElementById("trace");
    const traceStatus = document.getElementById("trace-status");
    const layer = document.getElementById("trace-layer");
    const ctx = layer.getContext("2d");
    // Laser trace: visible for a minute, then a short fade. Tests shorten it.
    const TIMING = Object.assign({ visible: 60000, fade: 1500, settle: 1200 }, window.__YAAMTraceTiming || {});
    const traces = new Map();   // page -> strokes; points are fractions of the page picture
    let tracing = false, stroke = null, settleTimer = null, frame = null, explaining = false;
    let pending = [];           // strokes drawn since the last explanation request
    function paint(payload) {
      if (!payload || !payload.ok) return;
      current = payload.page || 1;
      pages = payload.pages || 0;
      heading.textContent = payload.name || "";
      label.textContent = pages ? [[js:Page {{page}} of {{pages}}]].replace(/\\{\\{(page|pages)\\}\\}|\\{(page|pages)\\}/g, (_, a, b) => (a || b) === "page" ? current : pages) : "";
      previous.disabled = current <= 1;
      next.disabled = current >= pages;
      traceButton.disabled = !payload.image;
      if (payload.image) {
        view.src = payload.image;
        wrap.hidden = false;
        empty.hidden = true;
      } else {
        view.removeAttribute("src");
        wrap.hidden = true;
        empty.hidden = false;
        setTracing(false);
      }
      resizeLayer();
      render();
    }
    async function show(page) {
      if (!window.pywebview || !window.pywebview.api) return;
      // A trace still settling belongs to the page on screen: finish it now,
      // with this page's picture, before another page replaces it.
      if (settleTimer) { clearTimeout(settleTimer); finishTrace(); }
      const raw = await window.pywebview.api.page(page);
      paint(JSON.parse(raw));
    }
    previous.addEventListener("click", () => { if (current > 1) show(current - 1); });
    next.addEventListener("click", () => { if (current < pages) show(current + 1); });
    document.addEventListener("keydown", (event) => {
      if (event.key === "ArrowLeft" && current > 1) { event.preventDefault(); show(current - 1); }
      if (event.key === "ArrowRight" && current < pages) { event.preventDefault(); show(current + 1); }
      if (event.key === "Escape" && tracing) { event.preventDefault(); setTracing(false); }
    });

    function setTracing(active) {
      tracing = Boolean(active) && !traceButton.disabled;
      traceButton.setAttribute("aria-pressed", String(tracing));
      wrap.classList.toggle("tracing", tracing);
      if (!tracing && stroke) { stroke = null; render(); }
      if (tracing && !traceStatus.textContent) traceStatus.textContent = [[js:Draw on the page; the chat explains the traced part.]];
      else if (!tracing && !explaining) traceStatus.textContent = "";
    }
    traceButton.addEventListener("click", () => setTracing(!tracing));

    function resizeLayer() {
      const box = view.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(box.width * scale)), height = Math.max(1, Math.round(box.height * scale));
      if (layer.width !== width || layer.height !== height) { layer.width = width; layer.height = height; }
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
    }
    view.addEventListener("load", () => { resizeLayer(); render(); });
    if (window.ResizeObserver) new ResizeObserver(() => { resizeLayer(); render(); }).observe(wrap);
    window.addEventListener("resize", () => { resizeLayer(); render(); });

    function pointFromEvent(event) {
      const box = view.getBoundingClientRect();
      if (!box.width || !box.height) return null;
      return { x: Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)),
               y: Math.max(0, Math.min(1, (event.clientY - box.top) / box.height)) };
    }
    function strokesFor(page) {
      if (!traces.has(page)) traces.set(page, []);
      return traces.get(page);
    }
    function alphaOf(item, now) {
      if (item.settledAt == null) return 1;
      const age = now - item.settledAt;
      if (age <= TIMING.visible) return 1;
      return Math.max(0, 1 - (age - TIMING.visible) / Math.max(1, TIMING.fade));
    }
    function paintStroke(target, item, width, height, alpha, lineWidth) {
      const points = item.points;
      if (points.length < 2 || alpha <= 0) return;
      target.save();
      target.lineCap = "round";
      target.lineJoin = "round";
      target.globalCompositeOperation = "source-over";
      for (const [factor, color, blur] of [[3.2, "rgba(255, 60, 60, " + (0.28 * alpha) + ")", 0], [1, "rgba(255, 32, 32, " + alpha + ")", lineWidth * 2.2]]) {
        target.lineWidth = lineWidth * factor;
        target.strokeStyle = color;
        target.shadowColor = blur ? "rgba(255, 0, 0, " + (0.9 * alpha) + ")" : "transparent";
        target.shadowBlur = blur;
        target.beginPath();
        target.moveTo(points[0].x * width, points[0].y * height);
        for (let index = 1; index < points.length; index += 1) target.lineTo(points[index].x * width, points[index].y * height);
        target.stroke();
      }
      target.restore();
    }
    function render() {
      const box = view.getBoundingClientRect();
      ctx.clearRect(0, 0, box.width || layer.width, box.height || layer.height);
      const now = performance.now();
      const items = strokesFor(current);
      let alive = false;
      for (const item of items) {
        const alpha = alphaOf(item, now);
        if (alpha > 0) { paintStroke(ctx, item, box.width, box.height, alpha, Math.max(2.5, box.width * 0.006)); alive = true; }
      }
      if (stroke) { paintStroke(ctx, stroke, box.width, box.height, 1, Math.max(2.5, box.width * 0.006)); alive = true; }
      const expired = items.filter(item => alphaOf(item, now) <= 0);
      for (const item of expired) items.splice(items.indexOf(item), 1);
      if (frame) cancelAnimationFrame(frame);
      frame = (alive || stroke || items.some(item => item.settledAt != null)) ? requestAnimationFrame(render) : null;
    }
    layer.addEventListener("pointerdown", (event) => {
      if (!tracing || event.button !== 0 && event.pointerType === "mouse") return;
      const point = pointFromEvent(event);
      if (!point) return;
      event.preventDefault();
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
      try { layer.setPointerCapture(event.pointerId); } catch (error) { /* capture is optional */ }
      stroke = { page: current, points: [point], settledAt: null };
      render();
    });
    layer.addEventListener("pointermove", (event) => {
      if (!stroke) return;
      const events = typeof event.getCoalescedEvents === "function" ? event.getCoalescedEvents() : [];
      for (const item of events.length ? events : [event]) {
        const point = pointFromEvent(item);
        if (point) stroke.points.push(point);
      }
      render();
    });
    function endStroke(event) {
      if (!stroke) return;
      const point = event && event.clientX != null ? pointFromEvent(event) : null;
      if (point) stroke.points.push(point);
      const done = stroke;
      stroke = null;
      if (done.points.length >= 2) {
        strokesFor(done.page).push(done);
        pending.push(done);
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(finishTrace, TIMING.settle);
      }
      render();
    }
    layer.addEventListener("pointerup", endStroke);
    layer.addEventListener("pointercancel", endStroke);
    layer.addEventListener("lostpointercapture", () => { if (stroke) endStroke(null); });

    function composePicture(page) {
      const width = view.naturalWidth || 1, height = view.naturalHeight || 1;
      const picture = document.createElement("canvas");
      picture.width = width;
      picture.height = height;
      const target = picture.getContext("2d");
      target.fillStyle = "#ffffff";
      target.fillRect(0, 0, width, height);
      target.drawImage(view, 0, 0, width, height);
      const now = performance.now();
      for (const item of strokesFor(page)) {
        const alpha = alphaOf(item, now);
        if (alpha > 0) paintStroke(target, item, width, height, 1, Math.max(3, width * 0.006));
      }
      const data = picture.toDataURL("image/jpeg", 0.9);
      const comma = data.indexOf(",");
      return { base64: comma >= 0 ? data.slice(comma + 1) : "", width, height };
    }
    function bounds(items) {
      let left = 1, top = 1, right = 0, bottom = 0;
      for (const item of items) for (const point of item.points) {
        left = Math.min(left, point.x); top = Math.min(top, point.y);
        right = Math.max(right, point.x); bottom = Math.max(bottom, point.y);
      }
      return right >= left ? { left, top, right, bottom } : null;
    }
    function finishTrace() {
      settleTimer = null;
      const page = current;
      const group = pending.filter(item => item.page === page);
      pending = pending.filter(item => item.page !== page);
      if (!group.length) return;
      const settledAt = performance.now();
      for (const item of group) item.settledAt = settledAt;
      render();
      // The picture is composed at once, while this page is on screen; the
      // request to the chat then runs on its own.
      const picture = composePicture(page);
      const meta = JSON.stringify({ strokes: group.length, bounds: bounds(group), width: picture.width, height: picture.height });
      void sendExplanation(page, picture.base64, meta);
    }
    async function sendExplanation(page, picture, meta) {
      if (!window.pywebview || !window.pywebview.api || typeof window.pywebview.api.explain !== "function") {
        traceStatus.textContent = [[js:The chat is not connected.]];
        return;
      }
      explaining = true;
      traceStatus.textContent = [[js:Asking the chat to explain the trace…]];
      try {
        const raw = await window.pywebview.api.explain(page, picture, meta);
        const reply = typeof raw === "string" ? JSON.parse(raw) : raw;
        traceStatus.textContent = reply && reply.ok ? [[js:The chat is explaining the traced part.]] : ((reply && reply.error) || [[js:Could not reach the chat.]]);
      } catch (error) {
        traceStatus.textContent = [[js:Could not reach the chat.]];
      }
      explaining = false;
    }
    async function pump() {
      if (ticking || !window.pywebview || !window.pywebview.api) return;
      ticking = true;
      try {
        const raw = await window.pywebview.api.pull();
        const commands = JSON.parse(raw || "[]");
        for (const command of commands) {
          if (command.op === "show" || command.op === "goto") await show(command.page || 1);
          else if (command.op === "title" && command.title) document.title = String(command.title);
          else if (command.op === "close") window.close();
          if (command.id != null) await window.pywebview.api.ack(command.id);
        }
      } catch (error) { /* keep polling */ }
      ticking = false;
    }
    window.addEventListener("pywebviewready", async () => {
      try {
        const raw = await window.pywebview.api.state();
        paint(JSON.parse(raw));
      } catch (error) { /* empty until a document is opened */ }
      setInterval(pump, 180);
    });
  </script>
</body>
</html>
"""


class StudyDocsError(ValueError):
    pass


class StudyDocsBusy(Exception):
    pass


def _fitz():
    try:
        import pymupdf as fitz
        return fitz
    except ImportError:
        try:
            import fitz
            return fitz
        except ImportError as error:
            raise StudyDocsError(
                "Python package pymupdf is required. Install with: pip install pymupdf"
            ) from error


def _read_json(path, fallback):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return fallback
    if isinstance(fallback, dict):
        return data if isinstance(data, dict) else fallback
    if isinstance(fallback, list):
        return data if isinstance(data, list) else fallback
    return data


def _write_json(path, payload):
    path = Path(path)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(payload), encoding="utf-8")
    tmp.replace(path)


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
                raise TimeoutError("The study window inbox is busy.")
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
        raise StudyDocsBusy(str(error)) from error


def _ready(folder, error=None):
    payload = {"ok": False, "error": error} if error else {"ok": True, "ready": True}
    path = Path(folder) / "status.json"
    tmp = Path(folder) / "status.tmp"
    tmp.write_text(json.dumps(payload), encoding="utf-8")
    tmp.replace(path)


def bridge_file(folder):
    return Path(folder) / "bridge.json"


def write_bridge(folder, url, token, chat_id=""):
    """Record the host capability that lets the window ask the chat for an explanation."""
    path = bridge_file(folder)
    path.parent.mkdir(parents=True, exist_ok=True)
    _write_json(path, {"url": str(url), "token": str(token), "chatId": str(chat_id or "")})
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return path


def read_bridge(folder):
    data = _read_json(bridge_file(folder), {})
    url, token = str(data.get("url") or "").strip(), str(data.get("token") or "").strip()
    if not url.startswith("http://127.0.0.1:") or not token:
        return None
    return {"url": url, "token": token, "chatId": str(data.get("chatId") or "")}


def explain_trace(folder, page, image, meta=None):
    """Ask the owning chat to explain the traced part of *page*.

    The picture is the page raster plus the laser strokes, composed by the
    window; nothing is written to the document or the session state. The
    request goes to the host's per-chat capability recorded by the MCP server.
    """
    try:
        data = base64.b64decode(str(image or ""), validate=True)
    except (ValueError, TypeError):
        return {"ok": False, "error": "The picture of the trace is not valid."}
    if not data or len(data) > MAX_EXPLAIN_BYTES:
        return {"ok": False, "error": "The picture of the trace is empty or too large."}
    if not trace_mime(data, len(data)):
        return {"ok": False, "error": "The picture of the trace must be a JPEG or PNG."}
    bridge = read_bridge(folder)
    if bridge is None:
        return {"ok": False, "error": "The chat is not connected. Open the document from the chat again."}
    state = _read_json(Path(folder) / "state.json", {})
    try:
        number = max(1, int(page or 1))
    except (TypeError, ValueError):
        number = 1
    details = meta if isinstance(meta, dict) else _read_meta(meta)
    body = {
        "chatId": bridge["chatId"],
        "page": number,
        "pages": int(state.get("pages") or number),
        "name": str(state.get("name") or ""),
        "path": str(state.get("path") or ""),
        "image": base64.b64encode(data).decode("ascii"),
        "meta": details,
    }
    from urllib import error as urlerror, request as urlrequest
    request = urlrequest.Request(
        bridge["url"], data=json.dumps(body).encode("utf-8"), method="POST",
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + bridge["token"]},
    )
    try:
        with urlrequest.urlopen(request, timeout=EXPLAIN_TIMEOUT) as response:
            reply = json.loads(response.read().decode("utf-8") or "{}")
    except urlerror.HTTPError as failure:
        try:
            reply = json.loads(failure.read().decode("utf-8") or "{}")
        except (ValueError, OSError):
            reply = {}
        if not isinstance(reply, dict) or not reply.get("error"):
            reply = {"ok": False, "error": translate("The chat refused the request (HTTP {status}).", {"status": failure.code})}
    except (urlerror.URLError, OSError, ValueError):
        return {"ok": False, "error": "The chat is not reachable. Is the YAAM project still open?"}
    if not isinstance(reply, dict):
        return {"ok": False, "error": "The chat gave an unexpected answer."}
    return {"ok": bool(reply.get("ok")), **({} if reply.get("ok") else {"error": str(reply.get("error") or "Could not reach the chat.")})}


def _read_meta(value):
    if isinstance(value, str) and value.strip():
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, dict) else {}
        except ValueError:
            return {}
    return {}


def default_session_folder():
    explicit = os.environ.get("YAAM_STUDY_DOCS_DIR")
    if explicit:
        return Path(explicit)
    owner = str(os.getuid()) if hasattr(os, "getuid") else os.environ.get("USERNAME", "user")
    root = Path(tempfile.gettempdir()) / f"YAAM-study-docs-{owner}"
    chat = str(os.environ.get("YAAM_STUDY_DOCS_ID") or os.environ.get("YAAM_WHITEBOARD_ID") or "").strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{1,80}", chat):
        return root / chat
    # Never share one unscoped folder across chats when the conversation id
    # did not propagate: each engine process keeps its own window.
    return root / f"pid-{os.getpid()}"


def window_title(path=None, title=None):
    src_name = Path(str(path or "")).name.strip()[:80] or translate("Document")
    provided = str(title).strip()[:80] if isinstance(title, str) and title.strip() else ""
    chat_label = str(
        os.environ.get("YAAM_STUDY_DOCS_TITLE") or os.environ.get("YAAM_WHITEBOARD_TITLE") or ""
    ).strip()[:80]
    if chat_label:
        heading = chat_label
        extra = provided or src_name
        if extra and extra not in heading:
            heading = f"{heading} · {extra}"
        return heading[:80]
    return (provided or src_name)[:80]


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


def resolve_source(raw):
    text = str(raw or "").strip()
    if not text or len(text) > 32768 or "\0" in text:
        raise StudyDocsError("Pass a local file path.")
    if text.lower().startswith("file:"):
        from urllib.parse import unquote, urlparse
        from urllib.request import url2pathname
        parsed = urlparse(text)
        converted = url2pathname(unquote(parsed.path))
        if not converted:
            raise StudyDocsError("Pass a local file path.")
        text = converted
    path = Path(text).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path
    try:
        path = path.resolve()
    except OSError as error:
        raise StudyDocsError("Could not read the file.") from error
    if not path.is_file():
        raise StudyDocsError(f"File not found: {path}")
    size = path.stat().st_size
    if size <= 0 or size > MAX_FILE_BYTES:
        raise StudyDocsError("The document is empty or larger than 64 MiB.")
    return path


def _looks_like_pdf(path):
    try:
        with path.open("rb") as handle:
            return PDF_MARK in handle.read(1024)
    except OSError:
        return False


def visual_pdf(source, dest):
    """Turn a document into a visual PDF, using the same converters as YAAM_to_pdf."""
    src = resolve_source(source)
    dst = Path(dest)
    dst.parent.mkdir(parents=True, exist_ok=True)
    if _looks_like_pdf(src):
        if src.resolve() != dst.resolve():
            dst.write_bytes(src.read_bytes())
        return dst
    try:
        return convert_to_pdf(str(src), str(dst), visual=True)
    except Exception as error:
        raise StudyDocsError(f"Could not open the document as pages: {error}") from error


def _page_paths(folder, number):
    stem = Path(folder) / "pages" / f"{int(number):04d}"
    return stem.with_suffix(".jpg"), stem.with_suffix(".txt")


def _source_stamp(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    st = path.stat()
    return {
        "path": str(path),
        "size": st.st_size,
        "mtime_ns": st.st_mtime_ns,
        "sha256": digest.hexdigest(),
    }


def _same_document(previous, stamp):
    if not isinstance(previous, dict) or not stamp.get("sha256"):
        return False
    return (
        previous.get("path") == stamp["path"]
        and previous.get("size") == stamp["size"]
        and previous.get("mtime_ns") == stamp["mtime_ns"]
        and previous.get("sha256") == stamp["sha256"]
    )


def _clear_rendered_pages(folder):
    pages_dir = Path(folder) / "pages"
    if pages_dir.is_dir():
        for child in pages_dir.iterdir():
            if child.is_file() or child.is_symlink():
                child.unlink()
    pages_dir.mkdir(parents=True, exist_ok=True)


def _rendered_page_matches(image, stamp):
    marker = Path(image).with_suffix(".gen")
    if not stamp or not Path(image).is_file() or not marker.is_file():
        return False
    try:
        return marker.read_text(encoding="utf-8") == stamp
    except OSError:
        return False


def _mark_rendered_page(image, stamp):
    if stamp:
        Path(image).with_suffix(".gen").write_text(stamp, encoding="utf-8")


def extract_page_text(pdf, index):
    page = pdf.load_page(index)
    text = page.get_text("text") or ""
    return " ".join(text.split()) if text.strip() else ""


def raster_page(pdf, index, dest, max_dim=MAX_IMAGE_DIM):
    page = pdf.load_page(index)
    rect = page.rect
    longest = max(rect.width, rect.height, 1)
    scale = min(max_dim / longest, 2.0)
    pix = page.get_pixmap(matrix=_fitz().Matrix(scale, scale), alpha=False)
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    data = pix.tobytes("jpeg")
    dest.write_bytes(data)
    return dest


def load_pdf(path):
    fitz = _fitz()
    doc = fitz.open(path)
    if doc.page_count < 1:
        doc.close()
        raise StudyDocsError("The document has no pages.")
    return doc


@contextmanager
def open_document(folder):
    """The session's PDF, opened once for a run over many pages."""
    state = _read_json(Path(folder) / "state.json", {})
    pdf = load_pdf(state.get("pdf") or Path(folder) / "document.pdf")
    try:
        yield pdf
    finally:
        pdf.close()


def _store_page_text(pdf, number, text_path):
    """Extract and cache the text of page *number* (1-based); an empty page is cached too."""
    text = extract_page_text(pdf, int(number) - 1)[:MAX_PAGE_TEXT]
    text_path = Path(text_path)
    text_path.parent.mkdir(parents=True, exist_ok=True)
    text_path.write_text(text, encoding="utf-8")
    return text


def prepare_document(source, folder):
    folder = Path(folder)
    src = resolve_source(source)
    stamp = _source_stamp(src)
    previous = _read_json(folder / "state.json", {})
    # Slides are drawn once per page number. A different file must not reuse them.
    if not _same_document(previous, stamp):
        _clear_rendered_pages(folder)
    else:
        (folder / "pages").mkdir(parents=True, exist_ok=True)
    pdf_path = folder / "document.pdf"
    visual_pdf(src, pdf_path)
    pdf = load_pdf(pdf_path)
    try:
        # Every page counts. The first one is ready at once; the others are
        # drawn and extracted when the window or the chat asks for them, so a
        # document of hundreds of pages opens quickly and shows all of them.
        count = pdf.page_count
        image, text_path = _page_paths(folder, 1)
        _store_page_text(pdf, 1, text_path)
        raster_page(pdf, 0, image)
        _mark_rendered_page(image, stamp["sha256"])
    finally:
        pdf.close()
    state = {
        "ok": True,
        "path": str(src),
        "name": src.name,
        "pdf": str(pdf_path),
        "pages": count,
        "current": 1,
        "converted": src.suffix.lower() != ".pdf",
        "size": stamp["size"],
        "mtime_ns": stamp["mtime_ns"],
        "sha256": stamp["sha256"],
    }
    _write_json(folder / "state.json", state)
    return state


def ensure_page_image(folder, number, *, want_image=True, pdf=None):
    """Page *number* of the session, clamped to the document: its picture (drawn
    on demand unless *want_image* is false) and its text (extracted on demand).

    *pdf* is an already open document handle for a run over many pages.
    """
    folder = Path(folder)
    state = _read_json(folder / "state.json", {})
    pages = int(state.get("pages") or 0)
    page = max(1, min(int(number or 1), pages or 1))
    image, text_path = _page_paths(folder, page)
    stamp = str(state.get("sha256") or "")
    need_image = want_image and not _rendered_page_matches(image, stamp)
    need_text = not text_path.is_file()
    if need_image or need_text:
        doc = pdf if pdf is not None else load_pdf(state.get("pdf") or folder / "document.pdf")
        try:
            if need_image:
                raster_page(doc, page - 1, image)
                _mark_rendered_page(image, stamp)
            if need_text:
                _store_page_text(doc, page, text_path)
        finally:
            if pdf is None:
                doc.close()
    text = text_path.read_text(encoding="utf-8") if text_path.is_file() else ""
    return page, image, text, pages, state


def page_payload(folder, number, *, persist=True, with_bytes=False):
    page, image, text, pages, state = ensure_page_image(folder, number)
    if persist:
        state = dict(state)
        state["current"] = page
        _write_json(folder / "state.json", state)
    data = image.read_bytes()
    result = {
        "ok": True,
        "page": page,
        "pages": pages,
        "name": state.get("name") or translate("Document"),
        "path": state.get("path") or "",
        "text": text,
        "image": "data:image/jpeg;base64," + base64.b64encode(data).decode("ascii"),
    }
    if with_bytes:
        result["jpeg"] = data
    return result


def start_study_docs_process(folder, title):
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    heading = str(title or "").strip()[:80] or window_title()
    env = os.environ.copy()
    pythonpath = str(ENGINE_ROOT)
    if env.get("PYTHONPATH"):
        pythonpath = pythonpath + os.pathsep + env["PYTHONPATH"]
    env["PYTHONPATH"] = pythonpath
    argv = [engine_python(), "-m", "engine.study_docs", "--session", str(folder), "--title", heading]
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


class _Api:
    def __init__(self, folder):
        self.folder = Path(folder)

    def state(self):
        data = _read_json(self.folder / "state.json", {})
        page = int(data.get("current") or 1)
        try:
            return json.dumps(page_payload(self.folder, page, persist=False))
        except Exception:
            return json.dumps({"ok": True, "page": 1, "pages": 0, "name": ""})

    def page(self, number):
        try:
            return json.dumps(page_payload(self.folder, number, persist=True))
        except Exception as error:
            return json.dumps({"ok": False, "error": str(error)})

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

    def explain(self, page, image, meta=None):
        """The laser trace is finished: ask the chat to explain the traced part."""
        try:
            reply = explain_trace(self.folder, page, image, meta)
            if reply.get("error"):
                reply["error"] = translate(reply["error"])
            return json.dumps(reply)
        except Exception as error:  # the GUI must keep running whatever the host answers
            return json.dumps({"ok": False, "error": str(error)[:400] or translate("Could not reach the chat.")})


def _icon_uri(name):
    path = ENGINE_ROOT / "src" / "assets" / "icons" / name
    return "data:image/png;base64," + base64.b64encode(path.read_bytes()).decode("ascii")


def _html(title):
    text = str(title or "").strip()[:80]
    icons = (("__ICON_BACK__", "back.png"), ("__ICON_FORWARD__", "forward.png"), ("__ICON_TRACE__", "laser-beam.png"))
    return render_window_page(PAGE, text, DIALOG_STYLE, icons, _icon_uri)


def run_window(folder, title=""):
    try:
        import webview
    except ImportError as error:
        _ready(folder, "Python package pywebview is required. Install with: pip install pywebview")
        raise SystemExit(1) from error
    api = _Api(folder)
    heading = str(title or "").strip()[:80] or window_title()
    window = webview.create_window(
        heading,
        html=_html(heading),
        js_api=api,
        width=960,
        height=760,
        min_size=(520, 420),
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
        raise SystemExit("study_docs requires --session DIR")
    folder = Path(arguments[1])
    folder.mkdir(parents=True, exist_ok=True)
    _write_json(folder / "inbox.json", [])
    title = ""
    if len(arguments) >= 4 and arguments[2] == "--title":
        title = arguments[3]
    run_window(folder, title)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
