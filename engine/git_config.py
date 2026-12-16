"""The user's global git configuration, found the way git itself finds it.

A provider that runs with a private HOME (Antigravity) would start git without
the user's name, email and settings: GIT_CONFIG_GLOBAL points it back to them.
"""
import os
from pathlib import Path


def _is_file(path):
    try:
        return path.is_file()
    except OSError:
        return False


def _locations():
    """The global configuration files git reads, in its order."""
    home = Path.home()
    xdg = Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config") / "git"
    configured = os.environ.get("GIT_CONFIG_GLOBAL")
    sources = [Path(configured).expanduser()] if configured else [xdg / "config", home / ".gitconfig"]
    return [path for path in sources if path.is_absolute()]


def global_config():
    """The file to name in GIT_CONFIG_GLOBAL for a process whose HOME is not the user's."""
    # Git reads ~/.gitconfig after the XDG file: it is the main one when both exist.
    return next((path for path in reversed(_locations()) if _is_file(path)), None)
