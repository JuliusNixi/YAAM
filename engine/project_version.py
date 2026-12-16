"""Record the creating release and compare project versions by SemVer precedence."""
import json
import re
from pathlib import Path

from engine.preferences import version_of

_NUMBER = r"(?:0|[1-9][0-9]*)"
_IDENTIFIERS = r"[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*"
_VERSION = re.compile(rf"({_NUMBER})\.({_NUMBER})\.({_NUMBER})(?:-({_IDENTIFIERS}))?(?:\+{_IDENTIFIERS})?")


def version_key(value):
    match = _VERSION.fullmatch(value) if isinstance(value, str) and len(value) <= 64 else None
    if not match:
        raise ValueError("Invalid YAAM version.")
    major, minor, patch, pre = match.groups()
    identifiers = []
    for part in pre.split(".") if pre else ():
        if part.isdigit() and len(part) > 1 and part.startswith("0"):
            raise ValueError("Invalid YAAM version.")
        identifiers.append((0, int(part)) if part.isdigit() else (1, part))
    return int(major), int(minor), int(patch), pre is None, identifiers


def current_version(version=None):
    # Electron supplies the release loaded from general settings at startup.
    # A standalone engine may run before the first launch of the desktop app.
    if version is None:
        path = Path.home() / ".YAAM" / "YAAM-general-settings.json"
        try:
            version = read_version(path)
        except FileNotFoundError:
            version = version_of(None)
    version_key(version)
    return version


def read_version(path):
    document = json.loads(path.read_text(encoding="utf-8"))
    version = document.get("version") if isinstance(document, dict) else None
    version_key(version)
    return version
