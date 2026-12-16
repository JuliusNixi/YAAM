"""Project settings and preparation of source files for the interactive terminal."""
import json
import os
import tempfile
import secrets
from pathlib import Path

from engine.codebase import confined
from engine.project_layout import EDITOR_FILES, editor_dir
from engine.storage_io import atomic_json

FILES = set(EDITOR_FILES)
INVALID = "Choose an existing executable using its absolute path."
LANGUAGES = {"python": (".py", "Choose a Python file in the codebase.", "Choose a Python interpreter before running this file.",
                        "Could not save Python interpreter settings."),
             "node": ((".js", ".mjs", ".cjs"), "Choose a JavaScript file in the codebase.", "Choose a Node.js interpreter before running this file.",
                      "Could not save Node.js interpreter settings."),
             "c": (".c", "Choose a C file in the codebase.", "Choose a C compiler before running this file.",
                   "Could not save C compiler settings.")}



def _path(project, name):
    if name not in FILES:
        raise ValueError("Invalid settings file.")
    folder = editor_dir(project)
    file = folder / name
    if folder.parent.is_symlink() or folder.is_symlink() or file.is_symlink() or file.exists() and not file.is_file():
        raise ValueError("Invalid settings file.")
    return file


def load(project, name):
    return json.loads(_path(project, name).read_text(encoding="utf-8"))


def save(project, name, data):
    try:
        file = _path(project, name)
        atomic_json(file, data)
        return {"ok": True}
    except (ValueError, OSError):
        return {"ok": False}


def executable(value=None):
    if not isinstance(value, str) or len(value) > 4096 or "\0" in value:
        raise ValueError(INVALID)
    path = Path(value)
    if not path.is_absolute() or not path.is_file() or not os.access(path, os.X_OK):
        raise ValueError(INVALID)
    return {"executable": value}


def load_tool(project, language):
    if language not in LANGUAGES:
        raise ValueError("Unknown toolchain.")
    try:
        config = load(project, language + "-settings.json")
    except (OSError, ValueError):
        config = None
    value = config.get("executable") if isinstance(config, dict) else None
    return {"executable": value if isinstance(value, str) else ""}


def save_tool(project, language, value=None):
    config = executable(value)
    fallback = LANGUAGES[language][3]
    if save(project, language + "-settings.json", config)["ok"]:
        return {"ok": True, "config": config}
    return {"ok": False, "errorKey": fallback}


def prepare(project, language, relative=None):
    extension, invalid_file, missing_tool, _ = LANGUAGES[language]
    try:
        if not project or not isinstance(relative, str) or not relative.lower().endswith(extension):
            raise ValueError
        source = confined(Path(project) / "codebase", relative)
        if not source.is_file():
            raise ValueError
    except (ValueError, OSError, RuntimeError):
        raise ValueError(invalid_file) from None
    tool = load_tool(project, language)["executable"]
    if not tool:
        raise ValueError(missing_tool)
    result = dict(executable(tool), cwd=str(source.parent))
    if language == "python":
        return dict(result, args=["-u", str(source)])
    if language == "node":
        return dict(result, args=["--", str(source)])
    directory = tempfile.mkdtemp(prefix="YAAM-c-run-")
    ticket = secrets.token_hex(32)
    (Path(directory) / ".owner").write_text(ticket, encoding="ascii")
    program = str(Path(directory) / ("program.exe" if os.name == "nt" else "program"))
    return dict(result, args=["-x", "c", str(source), "-o", program], directory=directory, program=program, ticket=ticket)


def release(directory, ticket):
    import shutil
    path = Path(directory)
    if (path.parent.resolve() != Path(tempfile.gettempdir()).resolve() or path.is_symlink()
            or not path.name.startswith("YAAM-c-run-") or not isinstance(ticket, str) or len(ticket) != 64):
        return
    marker = path / ".owner"
    if marker.is_file() and not marker.is_symlink() and secrets.compare_digest(marker.read_text(encoding="ascii"), ticket):
        shutil.rmtree(path)


METHODS = {"settings.read": load, "settings.write": save, "toolchain.validate": executable,
           "toolchain.load": load_tool, "toolchain.save": save_tool, "toolchain.prepare": prepare,
           "toolchain.release": release}
