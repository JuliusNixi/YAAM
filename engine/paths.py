import os
import subprocess
from functools import lru_cache
from importlib.util import find_spec
import sys
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent
ENGINE_ROOT = ENGINE_DIR.parent


def engine_python():
    if os.name == "nt":
        venv = ENGINE_DIR / ".venv" / "Scripts" / "python.exe"
    else:
        venv = ENGINE_DIR / ".venv" / "bin" / "python"
    if venv.is_file():
        return str(venv)
    return sys.executable


@lru_cache(maxsize=4)
def audio_python(preferred):
    """Reuse an installed audio-capable YAAM runtime without importing model libraries."""
    modules = ("faster_whisper", "av", "mcp")
    executable = Path("Scripts/python.exe" if os.name == "nt" else "bin/python")
    candidates = (preferred, sys.executable, ENGINE_DIR / ".venv-audio" / executable,
                  ENGINE_DIR / ".venv-tests" / executable)
    for candidate in dict.fromkeys(map(str, candidates)):
        if candidate == sys.executable:
            if all(find_spec(name) for name in modules):
                return candidate
        elif Path(candidate).is_file():
            try:
                probe = subprocess.run([candidate, "-I", "-c",
                    f"from importlib.util import find_spec; raise SystemExit(not all(map(find_spec, {modules!r})))"],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
                if probe.returncode == 0:
                    return candidate
            except (OSError, subprocess.TimeoutExpired):
                continue
    return preferred


def mcp_server_command(tools=None):
    env = {
        "PYTHONPATH": str(ENGINE_ROOT),
        "PYTHONUNBUFFERED": "1",
    }
    names = []
    for item in tools or []:
        name = str(item).strip() if not isinstance(item, dict) else str(item.get("name") or "").strip()
        if name == "ask_user":
            name = "YAAM_ask_user"
        if name:
            names.append(name)
    if names:
        env["YAAM_MCP_TOOLS"] = ",".join(dict.fromkeys(names))
    python = engine_python()
    return {
        "command": audio_python(python) if "YAAM_audio_to_text" in names else python,
        "args": ["-m", "engine.ask_mcp"],
        "env": env,
    }


def whiteboard_server_command():
    env = {
        "PYTHONPATH": str(ENGINE_ROOT),
        "PYTHONUNBUFFERED": "1",
    }
    for key in ("YAAM_WHITEBOARD_ID", "YAAM_WHITEBOARD_TITLE", "YAAM_WHITEBOARD_DIR"):
        value = os.environ.get(key)
        if value:
            env[key] = value
    from engine.chat_isolation import current_scope
    scope = current_scope()
    if scope and scope.get("temp_dir"):
        env.setdefault("YAAM_WHITEBOARD_DIR", str(Path(scope["temp_dir"]) / "whiteboard"))
    return {
        "command": engine_python(),
        "args": ["-m", "engine.whiteboard_mcp"],
        "env": env,
    }


def study_docs_server_command():
    env = {
        "PYTHONPATH": str(ENGINE_ROOT),
        "PYTHONUNBUFFERED": "1",
    }
    for key in (
        "YAAM_STUDY_DOCS_ID",
        "YAAM_STUDY_DOCS_DIR",
        "YAAM_STUDY_DOCS_TITLE",
        "YAAM_STUDY_DOCS_URL",
        "YAAM_STUDY_DOCS_TOKEN",
        "YAAM_WHITEBOARD_ID",
        "YAAM_WHITEBOARD_TITLE",
    ):
        value = os.environ.get(key)
        if value:
            env[key] = value
    from engine.chat_isolation import current_scope
    scope = current_scope()
    if scope and scope.get("temp_dir"):
        env.setdefault("YAAM_STUDY_DOCS_DIR", str(Path(scope["temp_dir"]) / "study-docs"))
    return {
        "command": engine_python(),
        "args": ["-m", "engine.study_docs_mcp"],
        "env": env,
    }


def chat_preview_server_command(project_root, kind="file"):
    """YAAM_file_preview_chat_sys (kind "file") or YAAM_html_chat_render_sys ("html")."""
    root = Path(project_root).resolve(strict=True)
    if not root.is_dir():
        raise ValueError("The chat preview project must be a directory.")
    if kind not in ("file", "html"):
        raise ValueError("Choose the file or html preview server.")
    return {
        "command": engine_python(),
        "args": ["-m", "engine.chat_preview_mcp", kind],
        "env": {
            "PYTHONPATH": str(ENGINE_ROOT),
            "PYTHONUNBUFFERED": "1",
            "YAAM_CHAT_PROJECT_ROOT": str(root),
        },
    }
