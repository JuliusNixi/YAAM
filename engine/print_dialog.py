"""Isolated pywebview window displaying parsed LLM output and one acknowledgment."""
import json
import os
from pathlib import Path
import sys
import threading

from engine.ask_dialog import DIALOG_STYLE
from engine.paths import ENGINE_ROOT
from engine.i18n import ui_catalog

RENDERER = ENGINE_ROOT / "src" / "renderer"
OUTPUT_STYLE = """
    main { height: 100vh; }
    .question { flex: 1; min-height: 0; overflow: auto; overflow-wrap: anywhere; user-select: text; -webkit-user-select: text; }
    .send-wrap { flex-shrink: 0; }
    .markdown-body { font-size: 0.95rem; line-height: 1.5; }
    .markdown-body pre { overflow: auto; }
    .execution-fold { margin: 0.5rem 0; border: 1px solid var(--line, #8884); border-radius: 0.5rem; }
    .execution-fold > summary { cursor: pointer; padding: 0.4rem 0.6rem; font-weight: 500; }
    .execution-fold-body { padding: 0.4rem 0.6rem 0.7rem; }
    .chat-activity { margin: 0.5rem 0; }
    .markdown-image { max-width: 100%; height: auto; }
"""

PAGE = r"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>YAAM</title>
  <style>__STYLE__
    __OUTPUT_STYLE__
  </style>
</head>
<body>
  <main>
    <h1>YAAM</h1>
    <div class="question markdown-body" id="message" tabindex="0"></div>
    <div class="send-wrap"><button type="button" class="send" id="acknowledge"></button></div>
  </main>
  <script>
    const uiCatalog = __I18N__;
    document.documentElement.lang = uiCatalog.language;
    function t(key, vars = {}) {
      return (uiCatalog.translations[key] ?? key).replace(/\{\{(\w+)\}\}|\{(\w+)\}/g,
        (match, double, single) => Object.hasOwn(vars, double || single) ? String(vars[double || single]) : match);
    }
  </script>
  <script>__SCRIPTS__</script>
  <script>
    const payload = __PAYLOAD__;
    const host = document.getElementById("message");
    host.innerHTML = payload.html;
    const button = document.getElementById("acknowledge");
    button.textContent = t("OK");
    let sent = false;
    function acknowledge() {
      if (sent || !window.pywebview?.api) return;
      sent = true;
      button.disabled = true;
      window.pywebview.api.acknowledge();
    }
    button.addEventListener("click", acknowledge);
    document.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.isComposing && event.target === button) {
        event.preventDefault();
        acknowledge();
      }
    });
    window.addEventListener("pywebviewready", () => {
      button.focus();
      window.pywebview.api.ready();
    });
  </script>
</body>
</html>
"""


def _renderer_scripts():
    import re
    files = [
        RENDERER.parent / "shared" / "preview-style.js",
        RENDERER / "js" / "output-preview.js",
    ]
    parts = ['''const engineReady = new Promise(resolve => addEventListener('pywebviewready', resolve, {once:true}));
window.YAAM = {loadOutputPreview:async(source, options) => {await engineReady; return pywebview.api.preview(source, options || {});}};''']
    for path in files:
        try:
            parts.append(path.read_text(encoding="utf-8"))
        except OSError:
            continue
    return re.sub(r"</script", r"<\\/script", "\n".join(parts), flags=re.I)


def _page_html():
    style = DIALOG_STYLE
    # Reuse the installed presentation CSS; there is no Markdown implementation
    # or Office/PDF parser inside this page.
    css = RENDERER / "styles.css"
    if css.is_file():
        style += css.read_text(encoding="utf-8")
    katex = ENGINE_ROOT / "node_modules/katex/dist/katex.min.css"
    if katex.is_file():
        import base64
        import re
        source = katex.read_text(encoding="utf-8")
        def font(match):
            path = katex.parent / match.group(1)
            if path.is_file():
                return 'url(data:font/woff2;base64,' + base64.b64encode(path.read_bytes()).decode('ascii') + ')'
            return match.group(0)
        style += re.sub(r'url\((fonts/[^)]+)\)', font, source)
    return (PAGE.replace("__STYLE__", style).replace("__OUTPUT_STYLE__", OUTPUT_STYLE)
            .replace("__SCRIPTS__", _renderer_scripts()))

_sent = threading.Event()
_ready = threading.Event()
_async_session = None
_status_lock = threading.Lock()


def _write_status(result):
    """Publish one complete startup result, never a partially written file."""
    if _async_session is None:
        return
    with _status_lock:
        if _ready.is_set():
            return
        status = _async_session / "status.json"
        temporary = _async_session / "status.tmp"
        temporary.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        temporary.replace(status)
        _ready.set()


def _finish(acknowledged):
    if _sent.is_set():
        return
    _sent.set()
    result = {"ok": True, "acknowledged": bool(acknowledged)}
    if not acknowledged:
        result["cancelled"] = True
    try:
        if _async_session is None:
            sys.stdout.write(json.dumps(result) + "\n")
            sys.stdout.flush()
        elif not _ready.is_set():
            _write_status({"ok": False, "error": "The message window closed before it was ready."})
    finally:
        # Match ask_dialog: leave the GUI process without a lingering native loop.
        os._exit(0)


class _Api:
    def __init__(self, project_root=None):
        self.project_root = str(project_root or os.environ.get("YAAM_CHAT_PROJECT_ROOT") or Path.cwd())

    def preview(self, source, options=None):
        from engine.rendering.artifacts import preview_file
        try:
            return preview_file(self.project_root, source, options)
        except Exception:
            return {"ok": False, "errorKey": "Could not load the preview."}

    def ready(self):
        _write_status({"ok": True, "ready": True})

    def acknowledge(self):
        _finish(True)


def render_page(message, chunks=None):
    from engine.transcript import parse_transcript
    if not isinstance(chunks, list):
        chunks = parse_transcript(message)
    from engine.rendering import render_output
    catalog = ui_catalog()
    rendered = render_output(message, chunks=chunks, groupActivity=True, labels=catalog["translations"])
    payload = json.dumps({"message": message, "chunks": chunks, "html": rendered}, ensure_ascii=False).replace("<", "\\u003c")
    labels = json.dumps(catalog, ensure_ascii=False).replace("<", "\\u003c")
    return _page_html().replace("__I18N__", labels).replace("__PAYLOAD__", payload)


def run_dialog(message, chunks=None, project_root=None):
    import webview
    window = webview.create_window(
        "YAAM", html=render_page(message, chunks), js_api=_Api(project_root),
        width=720, height=640, min_size=(420, 360), text_select=True, easy_drag=False,
    )
    window.events.closed += lambda: _finish(False)
    webview.start()
    return {"ok": True, "acknowledged": False, "cancelled": True}


def main(argv=None):
    global _async_session
    arguments = [] if argv is None else argv
    _async_session = None
    _ready.clear()
    _sent.clear()
    try:
        if arguments:
            if len(arguments) != 2 or arguments[0] != "--async-session":
                raise ValueError("Invalid message window arguments.")
            _async_session = Path(arguments[1])
            payload_path = _async_session / "payload.json"
            with payload_path.open(encoding="utf-8") as handle:
                payload = json.load(handle)
            payload_path.unlink()
        else:
            payload = json.load(sys.stdin)
        if not isinstance(payload, dict) or not isinstance(payload.get("message"), str):
            raise ValueError("The message must be text.")
        chunks = payload.get("chunks") if isinstance(payload.get("chunks"), list) else None
        result = run_dialog(payload["message"], chunks, project_root=payload.get("project_root"))
    except ImportError:
        result = {"ok": False, "acknowledged": False,
                  "error": "Python package pywebview is required. Install with: pip install pywebview"}
    except Exception as error:
        result = {"ok": False, "acknowledged": False, "error": str(error)}
    if _async_session is None:
        sys.stdout.write(json.dumps(result) + "\n")
        sys.stdout.flush()
    else:
        if result.get("ok"):
            result = {"ok": False, "error": "The message window closed before it was ready."}
        error = result.get("error")
        if isinstance(error, str):
            result["error"] = error[:8192]
        _write_status(result)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
