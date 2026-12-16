import base64
import re
import shutil
from pathlib import Path
from urllib.parse import unquote, urlsplit

from engine.errors import EngineError

IMAGE_SUFFIX = {
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".svg",
    ".bmp",
    ".tif",
    ".tiff",
    ".heic",
    ".avif",
    ".ico",
}
VIDEO_SUFFIX = {".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v"}
AUDIO_SUFFIX = {".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac"}
OTHER_SUFFIX = {".pdf", ".json", ".csv", ".tsv", ".xml", ".zip", ".gz", ".tar", ".html", ".htm"}
MEDIA_SUFFIX = IMAGE_SUFFIX | VIDEO_SUFFIX | AUDIO_SUFFIX | OTHER_SUFFIX
DOC_SUFFIX = {".md", ".txt", ".markdown"}
_SIDECAR_PREFIXES = ("-img", "-vid", "-aud", "-file")
_EXT_ALT = "png|jpe?g|gif|webp|svg|bmp|tiff?|heic|avif|ico|mp4|webm|mov|mkv|avi|m4v|mp3|wav|ogg|m4a|aac|flac|pdf|json|csv|tsv|xml|zip|gz|tar|html?"
_DATA_URI = re.compile(
    r"data:(image|video|audio)/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)",
    re.I,
)
_MD_IMG = re.compile(r"!\[([^\]]*)\]\(([^)]+)\)")
_MD_LINK = re.compile(r"(?<!!)\[([^\]]*)\]\(([^)]+)\)")
_REL_FILE = re.compile(
    rf"(?i)(?<![A-Za-z0-9_./-])((?:images|videos|audio|files)[/\\][^\s\"'`<>]+?\.(?:{_EXT_ALT}))"
)
_ABS_FILE = re.compile(
    rf"(?i)((?:/Users/|/home/|/tmp/|/var/|/opt/|~/|[A-Za-z]:\\)[^\s\"'`)<>]{{1,400}}\.(?:{_EXT_ALT}))"
)
_MIME_EXT = {
    "png": ".png",
    "jpeg": ".jpg",
    "jpg": ".jpg",
    "gif": ".gif",
    "webp": ".webp",
    "svg+xml": ".svg",
    "bmp": ".bmp",
    "tiff": ".tiff",
    "mp4": ".mp4",
    "webm": ".webm",
    "quicktime": ".mov",
    "x-msvideo": ".avi",
    "vnd.avi": ".avi",
    "x-matroska": ".mkv",
    "matroska": ".mkv",
    "x-m4a": ".m4a",
    "x-wav": ".wav",
    "x-aac": ".aac",
    "x-flac": ".flac",
    "mpeg": ".mp3",
    "mp3": ".mp3",
    "wav": ".wav",
    "ogg": ".ogg",
    "aac": ".aac",
    "flac": ".flac",
    "pdf": ".pdf",
    "json": ".json",
    "csv": ".csv",
    "zip": ".zip",
    "html": ".html",
}


def is_media_path(text):
    lower = str(text).lower().split("?", 1)[0].split("#", 1)[0]
    return lower.endswith(tuple(MEDIA_SUFFIX))


def sidecar_kind(ext):
    ext = str(ext or "").lower()
    if ext in IMAGE_SUFFIX:
        return "img"
    if ext in VIDEO_SUFFIX:
        return "vid"
    if ext in AUDIO_SUFFIX:
        return "aud"
    return "file"


def is_sidecar_stem(stem, name=None):
    text = str(stem or "")
    if name:
        return any(text.startswith(f"{name}{prefix}") for prefix in _SIDECAR_PREFIXES)
    return any(prefix in text for prefix in _SIDECAR_PREFIXES)


def _decode_data_uri(uri):
    match = _DATA_URI.search(str(uri or ""))
    if not match:
        return None
    mime = match.group(2).lower()
    raw = re.sub(r"\s+", "", match.group(3))
    try:
        data = base64.b64decode(raw, validate=False)
    except (ValueError, TypeError):
        return None
    if not data:
        return None
    ext = ".m4a" if match.group(1).lower() == "audio" and mime == "mp4" else _MIME_EXT.get(mime)
    if ext is None:
        leaf = mime.split(".")[-1]
        ext = f".{leaf}" if leaf else ".bin"
    return {"bytes": data, "ext": ext}


def _local_path_candidates(src):
    """Prefer literal filesystem names; URL escaping belongs to file URLs.

    Markdown also permits escaped local destinations, so only fall back to a
    decoded spelling after checking the literal one. A real `%2F...` directory
    (used by Grok sessions) must never be decoded into different path segments.
    """
    text = str(src or "").strip().strip("\"'")
    if not text or text.startswith("data:") or text.startswith("http://") or text.startswith("https://"):
        return []
    if text.startswith("file://"):
        parsed = urlsplit(text)
        if parsed.netloc not in ("", "localhost"):
            return []
        return [Path(unquote(parsed.path)).expanduser()]
    paths = [Path(text).expanduser()]
    decoded = unquote(text)
    if decoded != text and not re.search(r"%(?:2f|5c)", text, re.I):
        paths.append(Path(decoded).expanduser())
    return paths


def _local_file_path(src, base_dir=None):
    for path in _local_path_candidates(src):
        if not path.is_absolute() and base_dir:
            path = Path(base_dir) / path
        try:
            path = path.resolve()
            if path.is_file() and path.suffix.lower() in MEDIA_SUFFIX:
                return path
        except OSError:
            continue
    return None


_local_image_path = _local_file_path


def resolve_write_path(raw, project_root):
    text = str(raw or "").strip()
    if not text:
        raise EngineError("No path configured.")
    if "{{" in text:
        raise EngineError("Could not write the file.")
    path = Path(text).expanduser()
    if not path.is_absolute():
        path = Path(project_root) / path
    try:
        return path.resolve()
    except OSError as error:
        raise EngineError("Could not write the file.") from error


def resolve_open_path(raw, project_root):
    text = str(raw or "").strip()
    if not text:
        raise EngineError("No path configured.")
    if "{{" in text:
        raise EngineError("Could not open the file.")
    path = Path(text).expanduser()
    if not path.is_absolute():
        path = Path(project_root) / path
    try:
        path = path.resolve()
    except OSError as error:
        raise EngineError("Could not open the file.") from error
    if not path.is_file():
        raise EngineError("Could not open the file.")
    return path


def _unique_path(folder, stem, ext, used):
    index = 1
    while True:
        name = f"{stem}{ext}" if index == 1 else f"{stem}-{index}{ext}"
        path = folder / name
        key = str(path)
        if key not in used and not path.exists():
            used.add(key)
            return path
        index += 1


def _covered(span, spans):
    start, end = span
    return any(a <= start and end <= b for a, b in spans)


def _literal_spans(source, partial=False):
    """Protect code and math examples when materializing actual media links."""
    spans = []
    opening = None
    offset = 0
    for line in source.splitlines(keepends=True):
        marker = re.match(r"^[ \t]{0,3}(`{3,}|~{3,})(.*)$", line.rstrip("\r\n"))
        if opening:
            start, char, length = opening
            if marker and marker[1][0] == char and len(marker[1]) >= length and not marker[2].strip():
                spans.append((start, offset + len(line)))
                opening = None
        elif marker and not (marker[1][0] == "`" and "`" in marker[2]):
            opening = (offset, marker[1][0], len(marker[1]))
        offset += len(line)
    if opening:
        spans.append((opening[0], len(source)))
    index = 0
    while index < len(source):
        match = re.search(r"(?<!`)`+(?!`)", source[index:])
        if not match:
            break
        start, end = index + match.start(), index + match.end()
        if _covered((start, end), spans):
            index = end
            continue
        fence = re.escape(source[start:end])
        closing = re.search(rf"(?<!`){fence}(?!`)", source[end:])
        if closing:
            finish = end + closing.end()
            spans.append((start, finish))
            index = finish
        else:
            if partial:
                spans.append((start, len(source)))
            index = end
    for pattern in (r"(?<!\\)\$\$.*?(?<!\\)\$\$", r"\\\[.*?\\\]", r"\\\(.*?\\\)", r"(?<![\\$])\$(?!\$)[^\n]*?(?<!\\)\$(?!\$)"):
        for match in re.finditer(pattern, source, re.S):
            if not _covered(match.span(), spans):
                spans.append(match.span())
    if partial:
        for opening, closing in ((r"\[", r"\]"), (r"\(", r"\)"), ("$$", "$$")):
            index = 0
            while True:
                start = source.find(opening, index)
                if start < 0:
                    break
                index = start + len(opening)
                if _covered((start, index), spans):
                    continue
                end = source.find(closing, index)
                if end < 0:
                    spans.append((start, len(source)))
                    break
                index = end + len(closing)
    return spans


def _payload_for_src(src, base_dir=None):
    text = str(src or "").strip()
    if text.startswith("data:"):
        return _decode_data_uri(text)
    local = _local_file_path(text, base_dir)
    if local:
        return {"src_path": local, "ext": local.suffix.lower() or ".bin"}
    return None


def _collect_media(source, base_dir=None):
    items = []
    source = source if isinstance(source, str) else ""
    covered = _literal_spans(source)
    for match in _MD_IMG.finditer(source):
        if _covered(match.span(), covered):
            continue
        payload = _payload_for_src(match.group(2), base_dir)
        if payload:
            items.append(("md", match, payload))
            covered.append(match.span())
    for match in _MD_LINK.finditer(source):
        if _covered(match.span(), covered):
            continue
        payload = _payload_for_src(match.group(2), base_dir)
        if payload:
            items.append(("link", match, payload))
            covered.append(match.span())
    for match in _DATA_URI.finditer(source):
        if _covered(match.span(), covered):
            continue
        decoded = _decode_data_uri(match.group(0))
        if decoded:
            items.append(("bare", match, decoded))
            covered.append(match.span())
    for matcher in (_REL_FILE, _ABS_FILE):
        for match in matcher.finditer(source):
            if _covered(match.span(), covered):
                continue
            payload = _payload_for_src(match.group(1), base_dir)
            if payload:
                items.append(("bare", match, payload))
                covered.append(match.span())
    return items


def _text_without_media(text, items=None):
    if items:
        spans = sorted((item[1].span() for item in items), reverse=True)
        out = text if isinstance(text, str) else ""
        for start, end in spans:
            out = out[:start] + out[end:]
        return out.strip()
    stripped = _MD_IMG.sub("", text if isinstance(text, str) else "")
    stripped = _MD_LINK.sub("", stripped)
    stripped = _DATA_URI.sub("", stripped)
    return stripped.strip()


def _write_payload(path, payload):
    src = payload.get("src_path")
    if src:
        shutil.copyfile(src, path)
        return
    path.write_bytes(payload["bytes"])


def _prepare_dest(dest, attachments, leftover):
    dest = Path(dest)
    suffix = dest.suffix.lower()
    binary = len(attachments) == 1 and not leftover
    if not suffix:
        if binary:
            dest = dest.with_suffix(attachments[0][2]["ext"])
        else:
            dest = dest.with_suffix(".md")
        suffix = dest.suffix.lower()
        binary = binary and suffix in MEDIA_SUFFIX and suffix not in DOC_SUFFIX
    elif suffix in MEDIA_SUFFIX and suffix not in DOC_SUFFIX:
        binary = binary
    else:
        binary = False
    return dest, binary


def _rewrite_ref(kind, match, rel):
    if kind == "md":
        return f"![{match.group(1)}]({rel})"
    if kind == "link":
        return f"[{match.group(1)}]({rel})"
    return f"[{rel}]({rel})"


def write_output_file(dest, text, base_dir=None):
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    source = text if isinstance(text, str) else ""
    attachments = _collect_media(source, base_dir)
    leftover = _text_without_media(source, attachments)
    dest, binary = _prepare_dest(dest, attachments, leftover)
    if binary:
        _write_payload(dest, attachments[0][2])
        return [dest]
    if not attachments:
        dest.write_text(source, encoding="utf-8")
        return [dest]
    used = {str(dest.resolve())}
    rewritten = source
    written = []
    stem = dest.stem or "file"
    folder = dest.parent
    for kind, match, payload in attachments:
        prefix = sidecar_kind(payload["ext"])
        file_path = _unique_path(folder, f"{stem}-{prefix}", payload["ext"], used)
        _write_payload(file_path, payload)
        written.append(file_path)
        rewritten = rewritten.replace(match.group(0), _rewrite_ref(kind, match, file_path.name), 1)
    dest.write_text(rewritten, encoding="utf-8")
    return [dest, *written]


def flatten_media_to_paths(text, folder):
    folder = Path(folder)
    out = text if isinstance(text, str) else ""
    protected = _literal_spans(out)

    def replace_src(match):
        if _covered(match.span(), protected):
            return match.group(0)
        src = match.group(2).strip().strip("\"'")
        if src.startswith("data:"):
            return ""
        local = _local_file_path(src, folder)
        if local:
            return str(local)
        return match.group(0)

    out = _MD_IMG.sub(replace_src, out)
    protected = _literal_spans(out)
    out = _MD_LINK.sub(replace_src, out)
    protected = _literal_spans(out)
    return _DATA_URI.sub(lambda match: match.group(0) if _covered(match.span(), protected) else "", out)


def load_materialized_output(folder, name):
    folder = Path(folder)
    for ext in (".md", ".txt", ".markdown"):
        doc = folder / f"{name}{ext}"
        if doc.is_file():
            try:
                return flatten_media_to_paths(doc.read_text(encoding="utf-8"), folder)
            except OSError:
                return ""
    for ext in sorted(MEDIA_SUFFIX):
        media = folder / f"{name}{ext}"
        if media.is_file():
            try:
                return str(media.resolve())
            except OSError:
                return ""
    return ""


def list_stem_files(folder, name):
    folder = Path(folder)
    if not folder.is_dir() or not name:
        return []
    files = []
    try:
        entries = list(folder.iterdir())
    except OSError:
        return []
    for path in entries:
        if not path.is_file():
            continue
        if path.stem == name or is_sidecar_stem(path.stem, name):
            files.append(path)
    files.sort(key=lambda path: (path.stem != name, path.name))
    return files


def snapshot_stem_files(folder, name):
    files = []
    for path in list_stem_files(folder, name):
        try:
            data = path.read_bytes()
            resolved = str(path.resolve())
        except OSError as error:
            raise EngineError("No output is available for this reference.") from error
        files.append(
            {
                "name": path.name,
                "stem": path.stem,
                "suffix": path.suffix,
                "data": bytes(data),
                "primary": path.stem == name,
                "resolved": resolved,
            }
        )
    return files


def publish_memory_files(files, dest):
    items = [item for item in (files or []) if isinstance(item, dict)]
    if not items:
        raise EngineError("No output is available for this reference.")
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    primary = next((item for item in items if item.get("primary")), items[0])
    sidecars = [item for item in items if item is not primary]
    primary_suffix = primary.get("suffix") or ".txt"
    primary_data = bytes(primary.get("data") or b"")
    if not sidecars:
        target = dest if dest.suffix else dest.with_suffix(primary_suffix)
        target.write_bytes(primary_data)
        return [target]
    doc_dest = dest if dest.suffix else dest.with_suffix(primary_suffix or ".md")
    used = {str(doc_dest.resolve())}
    rewritten_names = {}
    written = []
    for src in sidecars:
        suffix = src.get("suffix") or ""
        copied = _unique_path(
            doc_dest.parent,
            f"{doc_dest.stem}-{sidecar_kind(suffix)}",
            suffix,
            used,
        )
        copied.write_bytes(bytes(src.get("data") or b""))
        written.append(copied)
        name = src.get("name") or copied.name
        rewritten_names[name] = copied.name
        resolved = src.get("resolved")
        if isinstance(resolved, str) and resolved:
            rewritten_names[resolved] = copied.name
    if str(primary_suffix).lower() in {".md", ".txt", ".markdown"}:
        text = primary_data.decode("utf-8")

        def mapped(src):
            text_src = str(src or "").strip().strip("\"'")
            if text_src in rewritten_names:
                return rewritten_names[text_src]
            leaf = Path(text_src).name
            return rewritten_names.get(leaf)

        def replace_img(match):
            rel = mapped(match.group(2))
            if not rel:
                return match.group(0)
            return f"![{match.group(1)}]({rel})"

        def replace_link(match):
            rel = mapped(match.group(2))
            if not rel:
                return match.group(0)
            return f"[{match.group(1)}]({rel})"

        text = _MD_IMG.sub(replace_img, text)
        text = _MD_LINK.sub(replace_link, text)
        doc_dest.write_text(text, encoding="utf-8")
    else:
        doc_dest.write_bytes(primary_data)
    return [doc_dest, *written]


def publish_stem_files(folder, name, dest):
    files = snapshot_stem_files(folder, name)
    if not files:
        raise EngineError("No output is available for this reference.")
    return publish_memory_files(files, dest)


def clear_stem_outputs(folder, name):
    folder = Path(folder)
    if not folder.is_dir():
        return
    try:
        entries = list(folder.iterdir())
    except OSError:
        return
    for path in entries:
        if not path.is_file():
            continue
        stem = path.stem
        if stem == name or is_sidecar_stem(stem, name):
            try:
                path.unlink()
            except OSError:
                continue
