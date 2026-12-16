"""Local images referenced by a notebook or a Markdown document."""
import base64
import os
import re
import stat
from pathlib import Path
from urllib.parse import unquote

LIMIT = 10 * 1024 * 1024
MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
        ".webp": "image/webp", ".svg": "image/svg+xml", ".avif": "image/avif", ".bmp": "image/bmp"}
DOCUMENT = re.compile(r"(?:\.(?:ipynb|md|markdown|mdown|mkdn|mkd|mdx)|(?:^|/)readme)$", re.I)


def inside(root, relative):
    candidate = (root / relative).resolve(strict=True)
    if candidate == root or not candidate.is_relative_to(root):
        raise ValueError
    return candidate


def read(project, notebook, source):
    fail = {"ok": False, "errorKey": "Could not read the selected file."}
    if (not project or not isinstance(notebook, str) or not DOCUMENT.search(notebook) or Path(notebook).is_absolute()
            or re.search(r"[\\\x00-\x1f:]", notebook) or not isinstance(source, str) or len(source) > 8192):
        return fail
    try:
        url_path = re.split(r"[?#]", source.strip(), maxsplit=1)[0]
        if re.search(r"%(?![0-9a-fA-F]{2})", url_path):
            return fail
        relative = unquote(url_path, errors="strict")
        if (not relative or relative.startswith(("/", "\\", "~")) or re.search(r"[\\:\x00-\x1f\x7f]", relative)):
            return fail
        relative = re.sub(r"^(?:\./)+", "", relative)
        mime = MIME.get(Path(relative).suffix.lower())
        if not mime:
            return fail
        root = (Path(project) / "codebase").resolve(strict=True)
        if not inside(root, notebook).is_file():
            return fail
        candidates = [relative]
        if notebook.lower().endswith(".ipynb") and relative.startswith("files/"):
            candidates.append(relative[6:])
        for candidate in candidates:
            try:
                file = inside(root, Path(notebook).parent / candidate)
            except (ValueError, FileNotFoundError):
                continue
            flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
            with os.fdopen(os.open(file, flags), "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= LIMIT:
                    return fail
                data = stream.read(info.st_size + 1)
                if len(data) != info.st_size:
                    return fail
                return {"ok": True, "src": "data:" + mime + ";base64," + base64.b64encode(data).decode("ascii")}
    except (OSError, ValueError, RuntimeError):
        pass
    return fail
