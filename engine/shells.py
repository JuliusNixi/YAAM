import os
import re
import shutil
from pathlib import Path

from engine.errors import EngineError

SHELL_ID = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")


def _executable(path):
    if not path:
        return None
    try:
        item = Path(path)
        if item.is_file() and os.access(item, os.X_OK):
            return str(item.resolve())
    except OSError:
        return None
    return None


def _resolve(candidates):
    for item in candidates:
        if not item:
            continue
        text = str(item)
        if os.path.sep in text or (os.name == "nt" and len(text) >= 2 and text[1] == ":"):
            found = _executable(text)
        else:
            found = shutil.which(text)
            if found:
                found = _executable(found) or found
        if found:
            return found
    return None


def _posix_catalog():
    return [
        ("zsh", "zsh", ["/bin/zsh", "/usr/bin/zsh", "/usr/local/bin/zsh", "/opt/homebrew/bin/zsh", "zsh"]),
        ("bash", "bash", ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash", "/opt/homebrew/bin/bash", "bash"]),
        ("sh", "sh", ["/bin/sh", "/usr/bin/sh", "sh"]),
    ]


def _windows_catalog():
    systemroot = os.environ.get("SystemRoot") or r"C:\Windows"
    comspec = os.environ.get("COMSPEC") or "cmd.exe"
    return [
        (
            "cmd",
            "cmd",
            [
                comspec,
                "cmd.exe",
                str(Path(systemroot) / "System32" / "cmd.exe"),
            ],
        ),
        (
            "powershell",
            "PowerShell",
            [
                "powershell.exe",
                str(
                    Path(systemroot)
                    / "System32"
                    / "WindowsPowerShell"
                    / "v1.0"
                    / "powershell.exe"
                ),
            ],
        ),
        ("pwsh", "PowerShell 7", ["pwsh.exe", "pwsh"]),
    ]


def list_shells():
    catalog = _windows_catalog() if os.name == "nt" else _posix_catalog()
    shells = []
    for sid, label, candidates in catalog:
        path = _resolve(candidates)
        if not path:
            continue
        shells.append({"id": sid, "name": label, "path": path})
    default = default_shell_id(shells)
    for item in shells:
        item["default"] = item["id"] == default
    return {"ok": True, "shells": shells, "default": default}


def default_shell_id(shells=None):
    available = shells if shells is not None else list_shells().get("shells") or []
    ids = [item["id"] for item in available if isinstance(item, dict)]
    if os.name == "nt":
        for sid in ("cmd", "powershell", "pwsh"):
            if sid in ids:
                return sid
        return ids[0] if ids else "cmd"
    env = os.environ.get("SHELL") or ""
    base = Path(env).name.lower() if env else ""
    if base in ids:
        return base
    for sid in ("zsh", "bash", "sh"):
        if sid in ids:
            return sid
    return ids[0] if ids else "sh"


def argv_for(shell_id, command):
    payload = list_shells()
    wanted = str(shell_id or "").strip() or payload.get("default")
    info = None
    for item in payload.get("shells") or []:
        if item.get("id") == wanted:
            info = item
            break
    if not info or not info.get("path"):
        raise EngineError("The selected shell was not found.")
    path = info["path"]
    sid = info["id"]
    if sid == "cmd":
        return [path, "/c", command]
    if sid in ("powershell", "pwsh"):
        return [path, "-NoProfile", "-NonInteractive", "-Command", command]
    return [path, "-c", command]
