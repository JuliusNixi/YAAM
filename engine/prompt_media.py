"""Keep binary media out of textual LLM conversation context.

The transcript remains untouched for display. Only the outbound prompt replaces
embedded media with persistent, content-addressed local file references. This is
deliberately shared by chat, workflow execution and workflow node tests.
"""

import base64
import binascii
import hashlib
import json
import os
import re
import stat
import tempfile
from pathlib import Path

from engine.errors import EngineError
from engine.media import _literal_spans

# The transcript engine embeds at most 12 MiB for a single media resource.
MAX_MEDIA_BYTES = 12 * 1024 * 1024
_HEADER = re.compile(
    r"data:((?:image|audio|video)(?:/|\\/)[a-z0-9.+-]+)"
    r"(?:;[a-z0-9.+_-]+=[a-z0-9.+_-]+)*;base64,",
    re.IGNORECASE,
)
# Include invalid non-delimiter characters so malformed media is rejected rather
# than silently decoding a valid prefix and leaking the rest into the prompt.
_PAYLOAD = re.compile(r'''[^\s"'`<>()\[\]{}\\]*''')
_WRAP_SPACE = re.compile(r"(?:\s|\\+[nrt]|\\+u00(?:0[9aAdD]|20))+")
_B64_TOKEN = re.compile(r"[A-Za-z0-9+/]+={0,2}\Z")
_JSON_ESCAPE = re.compile(
    r'\\u[dD][89aAbB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}'
    r'|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})'
)
_EXTENSIONS = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg",
    "image/gif": ".gif", "image/webp": ".webp", "image/svg+xml": ".svg",
    "image/bmp": ".bmp", "image/tiff": ".tiff", "image/heic": ".heic",
    "image/avif": ".avif", "image/x-icon": ".ico",
    "audio/mpeg": ".mp3", "audio/mp3": ".mp3", "audio/wav": ".wav",
    "audio/x-wav": ".wav", "audio/ogg": ".ogg", "audio/aac": ".aac",
    "audio/flac": ".flac", "audio/x-flac": ".flac", "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a", "audio/x-aac": ".aac", "audio/webm": ".webm",
    "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
    "video/x-matroska": ".mkv", "video/matroska": ".mkv", "video/x-msvideo": ".avi",
    "video/vnd.avi": ".avi", "video/avi": ".avi",
    "application/pdf": ".pdf", "application/json": ".json",
    "application/zip": ".zip", "application/octet-stream": ".bin",
    "text/plain": ".txt", "text/markdown": ".md", "text/csv": ".csv",
    "text/html": ".html", "application/xml": ".xml", "text/xml": ".xml",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "application/msword": ".doc", "application/vnd.ms-excel": ".xls",
    "application/vnd.ms-powerpoint": ".ppt",
}


def _cache_directory(project_dir):
    from engine.chat_isolation import current_scope
    from engine.project_layout import media_dir, unscoped_media_dir
    root = Path(project_dir).expanduser().resolve(strict=True)
    scope = current_scope()
    if scope and Path(scope["root"]) == root and scope.get("chat_id"):
        target = media_dir(root, scope["chat_id"])
    else:
        target = unscoped_media_dir(root)
    try:
        components = target.relative_to(root).parts
    except ValueError as error:
        raise EngineError("The project's media cache must stay inside the project.") from error
    folder = root
    for component in components:
        folder = folder / component
        folder.mkdir(mode=0o700, exist_ok=True)
        if not stat.S_ISDIR(folder.lstat().st_mode):
            raise EngineError("The project's media cache must be a real directory, not a symbolic link.")
    return folder


def _check_existing(path, content):
    """Verify a cache hit without following a symlink or reading a special file."""
    if path.is_symlink():
        raise EngineError("The project's media cache contains an unsafe file.")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    descriptor = os.open(path, flags)
    with os.fdopen(descriptor, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size != len(content):
            raise EngineError("The project's media cache contains an invalid file.")
        if source.read(len(content) + 1) != content:
            raise EngineError("The project's media cache contains an invalid file.")


def _store_media(folder, content, mime):
    name = hashlib.sha256(content).hexdigest() + _EXTENSIONS.get(mime, ".bin")
    destination = folder / name
    try:
        _check_existing(destination, content)
        return destination.as_uri()
    except FileNotFoundError:
        pass

    # Link a completely written private file into place. Unlike replace/rename,
    # link never overwrites an existing file, including a simultaneous cache hit.
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".media-", dir=folder, delete=False) as target:
            temporary = Path(target.name)
            target.write(content)
        try:
            os.link(temporary, destination, follow_symlinks=False)
        except FileExistsError:
            _check_existing(destination, content)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return destination.as_uri()


def store_media_blob(data, mime, project_dir):
    """Persist a provider's inline binary resource without exposing base64 as text.

    Shared with prompt normalization, including its private, atomic cache. The
    declared MIME controls only a fixed extension mapping, never a filesystem
    path or a parser/command invocation.
    """
    mime = str(mime or "application/octet-stream").lower()
    if not re.fullmatch(r"[a-z0-9.+-]+/[a-z0-9.+-]+", mime):
        raise EngineError("An embedded file has an invalid media type.")
    if not isinstance(data, str):
        raise EngineError("An embedded file has invalid base64 content.")
    raw = re.sub(r"\s+", "", data)
    if len(raw) > (MAX_MEDIA_BYTES + 2) // 3 * 4:
        raise EngineError("An embedded file exceeds the 12 MiB limit.")
    try:
        content = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError) as error:
        raise EngineError("An embedded file has invalid base64 content.") from error
    if not content or len(content) > MAX_MEDIA_BYTES:
        raise EngineError("An embedded file is empty or exceeds the 12 MiB limit.")
    try:
        return _store_media(_cache_directory(project_dir), content, mime)
    except OSError as error:
        raise EngineError("Could not save an embedded file in the project's media cache.") from error


MAX_MEDIA_FILE_BYTES = 256 * 1024 * 1024
_COPY_CHUNK = 1024 * 1024
_FILE_EXTENSION = re.compile(r"\.[a-z0-9]{1,8}")


def _verify_existing_file(path, size, digest):
    """Confirm a cache hit by size and content hash without following symlinks."""
    if path.is_symlink():
        raise EngineError("The project's media cache contains an unsafe file.")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    descriptor = os.open(path, flags)
    hasher = hashlib.sha256()
    with os.fdopen(descriptor, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size != size:
            raise EngineError("The project's media cache contains an invalid file.")
        for chunk in iter(lambda: source.read(_COPY_CHUNK), b""):
            hasher.update(chunk)
    if hasher.hexdigest() != digest:
        raise EngineError("The project's media cache contains an invalid file.")


def store_media_file(source, project_dir, mime=None):
    """Copy a media file that a provider saved on disk into the project's media cache.

    Per-turn provider homes and temporary directories are deleted when the
    response completes, so the conversation keeps its own content-addressed copy.
    Bytes are streamed, never held in memory or exposed as base64. The file name
    keeps the original stem for readability plus the content hash for uniqueness;
    an identical file is reused. Returns the path of the durable copy.
    """
    source = Path(source)
    try:
        if source.is_symlink() or not source.is_file():
            raise EngineError("The media file is not a regular file.")
        size = source.stat().st_size
    except OSError as error:
        raise EngineError("The media file is not a regular file.") from error
    if not size or size > MAX_MEDIA_FILE_BYTES:
        raise EngineError("The media file is empty or exceeds the 256 MiB limit.")
    suffix = source.suffix.lower()
    extension = _EXTENSIONS.get(str(mime or "").lower()) or (suffix if _FILE_EXTENSION.fullmatch(suffix) else ".bin")
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", source.stem).strip("._-")[:60] or "media"
    folder = _cache_directory(project_dir)
    hasher = hashlib.sha256()
    temporary = None
    copied = 0
    try:
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        descriptor = os.open(source, flags)
        with os.fdopen(descriptor, "rb") as reader, \
                tempfile.NamedTemporaryFile(prefix=".media-", dir=folder, delete=False) as target:
            temporary = Path(target.name)
            if not stat.S_ISREG(os.fstat(reader.fileno()).st_mode):
                raise EngineError("The media file is not a regular file.")
            for chunk in iter(lambda: reader.read(_COPY_CHUNK), b""):
                copied += len(chunk)
                if copied > MAX_MEDIA_FILE_BYTES:
                    raise EngineError("The media file is empty or exceeds the 256 MiB limit.")
                hasher.update(chunk)
                target.write(chunk)
        if not copied:
            raise EngineError("The media file is empty or exceeds the 256 MiB limit.")
        digest = hasher.hexdigest()
        destination = folder / f"{stem}-{digest[:16]}{extension}"
        try:
            os.link(temporary, destination, follow_symlinks=False)
        except FileExistsError:
            _verify_existing_file(destination, copied, digest)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return destination


def _payload_at(prompt, start):
    """Read one URI token, including JSON's optional escaped solidus form."""
    end = start
    while True:
        end = _PAYLOAD.match(prompt, end).end()
        if prompt.startswith(r"\/", end):
            end += 2
        else:
            break
    token_end = end
    end = start + len(prompt[start:end].rstrip(".,;:!?"))
    whitespace = _WRAP_SPACE.match(prompt, end) if end == token_end else None
    if whitespace:
        continuation = _PAYLOAD.match(prompt, whitespace.end())[0]
        if continuation and _B64_TOKEN.fullmatch(continuation):
            # URI whitespace is ambiguous with surrounding prose. Never decode
            # just the first line: it can be valid base64 for a truncated image.
            raise EngineError("An embedded media file contains wrapped base64 content. Attach the original file instead.")
    return prompt[start:end].replace(r"\/", "/"), end


def _protected_spans(prompt):
    raw_spans = _literal_spans(prompt)
    spans = []
    json_strings = []
    # Chat embeds each turn in a JSON string. Decode strings solely to find code
    # and math spans, then map their boundaries back to the original prompt. In
    # particular, a tilde fence after an escaped newline is otherwise invisible
    # to a Markdown scanner operating on the JSON serialization.
    decoder = json.JSONDecoder()
    cursor = 0
    while True:
        start = prompt.find('"', cursor)
        if start < 0:
            break
        try:
            value, end = decoder.raw_decode(prompt, start)
        except json.JSONDecodeError:
            cursor = start + 1
            continue
        cursor = end
        if not isinstance(value, str):
            continue
        json_strings.append((start, end))
        if not _HEADER.search(value):
            continue
        decoded_spans = _literal_spans(value)
        if not decoded_spans:
            continue
        raw = prompt[start + 1:end - 1]
        boundaries = sorted({point for span in decoded_spans for point in span})
        escapes = iter(_JSON_ESCAPE.finditer(raw))
        escaped = next(escapes, None)
        delta = 0
        offsets = {}
        for boundary in boundaries:
            while escaped and escaped.start() - delta < boundary:
                delta += len(escaped[0]) - len(json.loads('"' + escaped[0] + '"'))
                escaped = next(escapes, None)
            offsets[boundary] = start + 1 + boundary + delta
        spans.extend((offsets[a], offsets[b]) for a, b in decoded_spans)
    # An unmatched backtick in one JSON turn must not open a literal span that
    # closes in a later turn and hides actual media between the two messages.
    spans.extend(span for span in raw_spans if not any(a < span[0] < b for a, b in json_strings))
    return spans


def normalize_prompt_media(prompt, project_dir):
    """Replace inline binary media with short file URIs, preserving other text.

    Replacement URIs contain no quotes, backslashes or whitespace, so prompts
    containing JSON strings remain valid without parsing/reformatting the JSON.
    Media bytes are never discarded or truncated; malformed/oversized resources
    fail locally before any provider process is started.
    """
    if not isinstance(prompt, str) or not _HEADER.search(prompt):
        return prompt
    pieces = []
    cursor = 0
    folder = None
    protected = _protected_spans(prompt)
    while True:
        match = _HEADER.search(prompt, cursor)
        if match is None:
            pieces.append(prompt[cursor:])
            break
        if any(start <= match.start() < end for start, end in protected):
            pieces.append(prompt[cursor:match.end()])
            cursor = match.end()
            continue
        raw, end = _payload_at(prompt, match.end())
        if len(raw) > (MAX_MEDIA_BYTES + 2) // 3 * 4:
            raise EngineError("An embedded media file exceeds the 12 MiB limit. Attach it as a local file instead.")
        try:
            content = base64.b64decode(raw, validate=True)
        except (binascii.Error, ValueError) as error:
            raise EngineError("An embedded media file has invalid base64 content. Attach the original file instead.") from error
        if not content:
            raise EngineError("An embedded media file is empty. Attach the original file instead.")
        if len(content) > MAX_MEDIA_BYTES:
            raise EngineError("An embedded media file exceeds the 12 MiB limit. Attach it as a local file instead.")
        try:
            if folder is None:
                folder = _cache_directory(project_dir)
            uri = _store_media(folder, content, match[1].replace(r"\/", "/").lower())
        except OSError as error:
            raise EngineError("Could not save embedded media in the project's media cache.") from error
        pieces.extend((prompt[cursor:match.start()], uri))
        cursor = end
    return "".join(pieces)
