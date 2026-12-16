import ast
import base64
import hashlib
import html
import json
import mimetypes
import os
import queue
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

from engine.errors import EngineError
from engine.media import _literal_spans, _local_path_candidates, is_media_path

_IMAGE_TOOLS = {
    "image_gen",
    "image_edit",
    "image_to_video",
    "reference_to_video",
    "video_gen",
    "generate_image",
    "generateimage",
    "dall-e",
    "dalle",
}
_IMAGE_ITEM_TYPES = {
    "image_generation",
    "image_generation_call",
    "image_view",
    "image",
    "image_url",
    "input_image",
    "output_image",
}
_OTHER_MEDIA_ITEM_TYPES = {"video", "video_url", "audio", "audio_url", "input_audio", "output_audio"}
_INLINE_IMAGE_MIMES = {"image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/avif", "image/bmp"}
_MAX_EMBED_BYTES = 12 * 1024 * 1024
_MAX_TRANSCRIPT_DATA_URI = 120000
_EXT_ALT = "png|jpe?g|gif|webp|svg|bmp|tiff?|heic|avif|ico|mp4|webm|mov|mkv|avi|m4v|mp3|wav|ogg|m4a|aac|flac|pdf|json|csv|zip|html?"
_REL_IMAGE = re.compile(
    rf"(?i)(?<![A-Za-z0-9_./-])((?:images|videos|audio|files)[/\\][^\s\"'`<>]+?\.(?:{_EXT_ALT}))"
)
_ABS_IMAGE = re.compile(
    rf"(?i)((?:/Users/|/home/|/tmp/|/var/|/opt/|~/|[A-Za-z]:\\)[^\s\"'`)<>]{{1,400}}\.(?:{_EXT_ALT}))"
)
_B64_DATA = re.compile(r"^[A-Za-z0-9+/]+=*$")
_DATA_URI = re.compile(r"data:(?:image|video|audio)/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+", re.I)
_CODEX_IMAGE_PLACEHOLDER = "image content will be provided separately"


def _image_key(src):
    compact = re.sub(r"\s+", "", str(src or ""))
    if not compact:
        return ""
    match = re.fullmatch(r"data:image/[a-z0-9.+-]+;base64,(.*)", compact, re.I)
    if match:
        try:
            raw = base64.b64decode(match.group(1), validate=False)
        except (ValueError, TypeError):
            raw = b""
        if raw:
            return hashlib.sha256(raw).hexdigest()
    return hashlib.sha256(compact.encode("utf-8")).hexdigest()


def _markdown_image_title(path):
    if not isinstance(path, str):
        return ""
    location = path.strip().replace("\r", " ").replace("\n", " ").replace('"', "")
    return f' "{location}"' if location else ""


_MARKDOWN_IMAGE = re.compile(r"!\[([^\]\n]*)\]\((?:<([^>\n]+)>|((?!<)[^()\n]*(?:\([^()\n]*\)[^()\n]*)*))\)")


def _shorten(text, limit=8000):
    text = str(text)
    if len(text) <= limit:
        return text
    return f"{text[:limit]}\n…"


def _dump(value):
    if value is None:
        return ""
    if isinstance(value, str):
        plain = _mcp_output(value)
        return value if plain is None else plain
    plain = _mcp_output(value)
    if plain is not None:
        return plain
    try:
        return json.dumps(value, ensure_ascii=False, indent=2)
    except TypeError:
        return str(value)


def _cli_error_text(value):
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (list, tuple)):
        return "\n".join(part for part in (_cli_error_text(item) for item in value) if part)
    if isinstance(value, dict):
        for key in ("message", "error", "detail", "result"):
            if key in value:
                text = _cli_error_text(value[key])
                if text:
                    # Native errors may use a short message and put the actual
                    # transport/HTTP diagnostic in additionalDetails. Keeping
                    # just message makes distinct failures indistinguishable.
                    details = _cli_error_text(value.get("additionalDetails") or value.get("additional_details"))
                    return text + "\n" + details if details and details != text else text
        return _dump(value).strip()
    return str(value).strip()


def _already_emitted(transcript, text):
    text = (text or "").strip()
    if not text:
        return True
    answer = (transcript.answer_text() or "").strip()
    body = transcript.text() or ""
    if text == answer or body.rstrip().endswith(text):
        return True
    return body.startswith(text) or f"\n{text}" in body


def _emit_cli_error(transcript, value):
    text = _cli_error_text(value)
    if text and not _already_emitted(transcript, text):
        transcript.log(text)


def _mcp_output(payload, parse_text_json=True):
    if isinstance(payload, str):
        if not parse_text_json:
            return payload
        text = payload.strip()
        if (text.startswith("{") and text.endswith("}")) or (text.startswith("[") and text.endswith("]")):
            try:
                nested = _mcp_output(json.loads(text), parse_text_json)
                return payload if nested is None else nested
            except json.JSONDecodeError:
                return payload
        return payload
    if isinstance(payload, list):
        parts = []
        for item in payload:
            piece = _mcp_output(item, parse_text_json)
            if piece is None:
                piece = _dump(item)
            if piece:
                parts.append(piece)
        return "\n".join(parts)
    if not isinstance(payload, dict):
        return None
    if str(payload.get("type") or "").strip().lower() == "text" and payload.get("text") is not None:
        return _mcp_output(payload.get("text"), parse_text_json)
    if payload.get("type") in _OTHER_MEDIA_ITEM_TYPES or payload.get("type") in ("file", "document"):
        # Audio/video is emitted as a downloadable resource, never as an image
        # and never as a megabyte-long base64 tool detail.
        hints = [str(payload[key]) for key in ("text", "caption", "output_hint", "name", "title") if payload.get(key)]
        return "\n".join(hints)
    if payload.get("type") in _IMAGE_ITEM_TYPES or "b64_json" in payload or "image_url" in payload:
        # Media is emitted separately, never dump a base64 blob into a tool fold.
        hints = [str(payload[key]) for key in ("text", "caption", "output_hint", "revised_prompt") if payload.get(key)]
        return "\n".join(hints)
    if payload.get("type") == "resource":
        resource = payload.get("resource") or {}
        if isinstance(resource, dict):
            return str(resource.get("text") or resource.get("uri") or "")
    if payload.get("type") == "resource_link":
        return str(payload.get("uri") or "")
    for key in ("OkayOutput", "ErrorOutput", "output"):
        if payload.get(key) is not None:
            nested = _mcp_output(payload[key], parse_text_json)
            return _dump(payload[key]) if nested is None else nested
    if "content" in payload:
        nested = _mcp_output(payload["content"], parse_text_json)
        parts = [nested] if nested else []
        structured = payload.get("structuredContent", payload.get("structured_content"))
        # MCP servers also serialize the structured result as text: show it once.
        if structured is not None and not _same_json(nested, structured):
            detail = _dump(structured)
            if detail and detail not in parts:
                parts.append(detail)
        if nested is not None or structured is not None:
            return "\n".join(parts)
    return None


def _same_json(text, value):
    if not isinstance(text, str):
        return False
    try:
        return json.loads(text) == value
    except (ValueError, RecursionError):
        return False


def _tool_detail(payload, parse_text_json=True):
    if payload is None:
        return ""
    plain = _mcp_output(payload, parse_text_json)
    if plain is not None:
        return plain
    if isinstance(payload, str):
        return payload
    if isinstance(payload, dict):
        for key in ("command", "path", "query", "pattern", "file_path", "filePath"):
            if payload.get(key):
                extra = {
                    k: v
                    for k, v in payload.items()
                    if k != key and v not in (None, "", [], {})
                }
                if extra:
                    return f"{payload[key]}\n{_dump(extra)}"
                return str(payload[key])
        return _dump(payload)
    return _dump(payload)


def _is_image_path(text):
    path = unquote(str(text)).lower().split("?", 1)[0].split("#", 1)[0]
    return path.endswith((".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp"))


def _image_mime(mime):
    return str(mime or "").lower() in _INLINE_IMAGE_MIMES


def _local_media_ref_readable(ref, cwd=None):
    from engine.chat_isolation import is_path_readable

    # Match the renderer's accepted local spellings before enforcing scope.
    text = html.unescape(str(ref or "")).strip()
    text = re.sub(r"^sandbox:(?=/(?!/))", "", text, flags=re.I)
    text = re.sub(r"^file://", "file://", text, flags=re.I)
    for path in _local_path_candidates(text):
        if not path.is_absolute() and cwd:
            path = Path(cwd) / path
        if not is_path_readable(path):
            return False
    return True


def _markdown_link_reference(source, start):
    """Read the renderer's inline link grammar; False means an incomplete link."""
    image = source.startswith("![", start)
    index = start + (2 if image else 1)
    label_start, depth = index, 1
    while index < len(source):
        char = source[index]
        if char == "\\":
            index += 2
            continue
        if char == "[":
            depth += 1
        elif char == "]":
            depth -= 1
            if not depth:
                break
        index += 1
    if index + 1 >= len(source):
        return False
    if source[index + 1] != "(":
        return None
    label_end = index
    index += 2
    while index < len(source) and source[index].isspace():
        index += 1
    if index >= len(source):
        return False
    target = ""
    if source.startswith("data:image/", index):
        comma = source.find(",", index)
        if comma < 0:
            return False
        end = comma + 1
        while end < len(source) and (source[end].isascii() and source[end].isalnum() or source[end] in "+/= \t\r\n"):
            end += 1
        target = re.sub(r"\s+", "", source[index:end])
        index = end
    elif source[index] == "<":
        end = source.find(">", index + 1)
        if end < 0:
            return False
        target = source[index + 1:end]
        index = end + 1
    else:
        depth = 0
        while index < len(source):
            char = source[index]
            if char == "\\" and index + 1 < len(source) and source[index + 1] in "()\\":
                target += source[index + 1]
                index += 2
                continue
            if char == "(":
                depth += 1
            elif char == ")":
                if not depth:
                    break
                depth -= 1
            if char.isspace():
                break
            target += char
            index += 1
    while index < len(source) and source[index].isspace():
        index += 1
    title = ""
    if index < len(source) and source[index] in "\"'":
        quote_char, title_start = source[index], index + 1
        index += 1
        while index < len(source):
            if source[index] == "\\":
                index += 2
                continue
            if source[index] == quote_char:
                break
            index += 1
        if index >= len(source):
            return False
        title = source[title_start:index]
        index += 1
        while index < len(source) and source[index].isspace():
            index += 1
    if index >= len(source):
        return False
    if source[index] != ")":
        return None
    return {"end": index + 1, "target": target, "title": title, "image": image,
            "label_start": label_start, "label_end": label_end}


def _markdown_link_readable(source, link, cwd=None, depth=0):
    if not _local_media_ref_readable(link["target"], cwd):
        return False
    if link["image"] and link["title"] and not _local_media_ref_readable(link["title"], cwd):
        return False
    if depth >= 16:
        return True
    # Nested labels can themselves contain images or clickable file references.
    index = link["label_start"]
    while index < link["label_end"]:
        if source[index] == "[" or source.startswith("![", index):
            nested = _markdown_link_reference(source, index)
            if nested and nested["end"] <= link["label_end"]:
                if not _markdown_link_readable(source, nested, cwd, depth + 1):
                    return False
                index = nested["end"]
                continue
        index += 1
    return True


def _data_uri_from_file(path, mime=None):
    from engine.chat_isolation import is_path_readable

    if not is_path_readable(path):
        return None
    try:
        if path.stat().st_size > _MAX_EMBED_BYTES:
            return None
        data = path.read_bytes()
    except OSError:
        return None
    if not data or len(data) > _MAX_EMBED_BYTES:
        return None
    mime = mime or mimetypes.guess_type(str(path))[0] or ""
    if not _image_mime(mime):
        return None
    return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"


def _data_uri_from_b64(data, mime="image/png"):
    text = re.sub(r"\s+", "", str(data or ""))
    if text.startswith("data:"):
        match = re.fullmatch(r"data:(image/[a-z0-9.+-]+);base64,(.*)", text, re.I)
        if not match:
            return None
        mime, text = match.groups()
    if not text or len(text) > (_MAX_EMBED_BYTES * 4 // 3 + 4) or not _B64_DATA.fullmatch(text):
        return None
    if not _image_mime(mime):
        return None
    try:
        decoded = base64.b64decode(text, validate=True)
    except (ValueError, TypeError):
        return None
    if not decoded or len(decoded) > _MAX_EMBED_BYTES:
        return None
    return f"data:{mime};base64,{text}"


def _encoded_cwd(cwd):
    if not cwd:
        return ""
    try:
        resolved = str(Path(cwd).resolve())
    except OSError:
        resolved = str(cwd)
    return quote(resolved, safe="")


def _codex_home(extra_env=None):
    from engine.chat_isolation import provider_runtime_env

    extra_env = provider_runtime_env(extra_env)
    env_home = None
    if extra_env and extra_env.get("CODEX_HOME"):
        env_home = extra_env.get("CODEX_HOME")
    return Path(env_home or os.environ.get("CODEX_HOME") or (Path.home() / ".codex"))


def _grok_homes(extra_env=None):
    from engine.chat_isolation import provider_runtime_env

    extra_env = provider_runtime_env(extra_env)
    homes = []
    if extra_env and extra_env.get("GROK_HOME"):
        homes.append(Path(extra_env["GROK_HOME"]))
    grok = os.environ.get("GROK_HOME")
    if grok:
        path = Path(grok)
        if path not in homes:
            homes.append(path)
    default = Path.home() / ".grok"
    if default not in homes:
        homes.append(default)
    return homes


def _antigravity_image_dir(extra_env=None, session_id=None):
    """Antigravity's generate_image reports no output path in its stream.

    The CLI saves the file under its private brain directory for the exact
    conversation. Only YAAM's isolated per-turn home (marked by its lifecycle
    hook file) is read, never the global CLI store or another conversation.
    """
    env = extra_env or {}
    home = env.get("HOME")
    if not home or not env.get("YAAM_ANTIGRAVITY_LIFECYCLE_FILE"):
        return None
    if not isinstance(session_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", session_id):
        return None
    root = Path(home) / ".gemini" / "antigravity-cli" / "brain"
    folder = root / session_id
    try:
        if folder.is_symlink() or not folder.is_dir() or folder.resolve().parent != root.resolve():
            return None
        return folder.resolve()
    except OSError:
        return None


def _named_generated_file(path, names):
    stem = path.stem
    return any(stem == name or stem.startswith(name + "_") or stem.startswith(name + "-") for name in names)


def _volatile_media_roots(extra_env=None):
    """Directories whose media does not outlive the turn.

    The host's temporary stores and per-turn provider homes (Codex, Grok,
    Antigravity) are deleted when the response completes; global provider
    caches are private stores rather than conversation artifacts.
    """
    env = dict(extra_env or {})
    candidates = [tempfile.gettempdir(), os.environ.get("YAAM_CHAT_TEMP_DIR"), env.get("YAAM_CHAT_TEMP_DIR")]
    # Read the homes from the environment only: resolving the isolated runtime
    # here could create it as a side effect, and it already lives under the
    # project's temporary store or the host temp directory.
    for key, default in (("CODEX_HOME", ".codex"), ("GROK_HOME", ".grok")):
        candidates.extend((env.get(key), os.environ.get(key), Path.home() / default))
    if env.get("HOME") and env.get("YAAM_ANTIGRAVITY_LIFECYCLE_FILE"):
        candidates.append(env["HOME"])
    roots = []
    for candidate in candidates:
        if not candidate:
            continue
        try:
            resolved = Path(candidate).expanduser().resolve()
        except (OSError, RuntimeError):
            continue
        if resolved not in roots:
            roots.append(resolved)
    return roots


def _is_volatile_media_path(resolved, cwd=None, extra_env=None):
    if cwd:
        try:
            root = Path(cwd).resolve()
        except (OSError, RuntimeError):
            root = None
        if root is not None and (resolved == root or root in resolved.parents):
            # Project files are durable except the temporary store, which also
            # holds the per-turn provider homes.
            from engine.project_layout import DATA_DIR_NAME
            try:
                chat_parts = resolved.relative_to(root / DATA_DIR_NAME / "chats").parts
            except ValueError:
                chat_parts = ()
            return len(chat_parts) >= 2 and chat_parts[1] == "tmp"
    return any(resolved == root or root in resolved.parents for root in _volatile_media_roots(extra_env))


def _materialize_data_uri(uri, media_context):
    """Keep an oversized inline image on disk in the project's media cache.

    Providers that return generated images only as base64 (MCP image tools,
    inline content blocks) would otherwise lose them: the transcript embeds
    only small data URIs and the renderer refuses large ones.
    """
    cwd = (media_context or {}).get("cwd")
    if not cwd:
        return None
    match = re.fullmatch(r"data:(image/[a-z0-9.+-]+);base64,(.*)", re.sub(r"\s+", "", str(uri or "")), re.I)
    if not match or not _image_mime(match.group(1)):
        return None
    try:
        from engine.prompt_media import store_media_blob
        stored = store_media_blob(match.group(2), match.group(1).lower(), cwd)
    except (EngineError, OSError):
        return None
    return str(Path(unquote(urlsplit(stored).path)))


def _persist_provider_media(location, media_context):
    """Copy volatile provider media into the project's cache; None keeps the original.

    Durable project files and user attachments are referenced where they are.
    Only files inside directories that vanish after the turn are copied, so a
    saved message can still load them later.
    """
    context = media_context or {}
    cwd = context.get("cwd")
    if not cwd or not location:
        return None
    from engine.chat_isolation import is_path_readable

    for candidate in _local_path_candidates(location):
        if not candidate.is_absolute():
            candidate = Path(cwd) / candidate
        try:
            if not candidate.is_file():
                continue
            resolved = candidate.resolve()
        except (OSError, RuntimeError):
            continue
        if not _is_volatile_media_path(resolved, cwd, context.get("extra_env")) or not is_path_readable(resolved):
            return None
        try:
            from engine.prompt_media import store_media_file
            return store_media_file(resolved, cwd)
        except (EngineError, OSError):
            return None
    return None


def _list_image_files(folder):
    from engine.chat_isolation import is_path_readable

    if not is_path_readable(folder):
        return []
    try:
        entries = list(Path(folder).iterdir())
    except OSError:
        return []
    files = []
    for item in entries:
        try:
            if is_path_readable(item) and item.is_file() and is_media_path(str(item)):
                files.append(item)
        except OSError:
            continue
    files.sort(key=lambda path: path.stat().st_mtime if path.exists() else 0)
    return files


def _codex_image_dir(extra_env=None, thread_id=None):
    # Thread IDs originate in the CLI event stream, never use them as paths.
    if not isinstance(thread_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", thread_id):
        return None
    root = _codex_home(extra_env) / "generated_images"
    folder = root / thread_id
    try:
        if folder.is_symlink() or not folder.is_dir() or folder.resolve().parent != root.resolve():
            return None
    except OSError:
        return None
    return folder.resolve()


def _provider_image_dirs(cwd=None, extra_env=None, thread_id=None):
    from engine.chat_isolation import is_path_readable

    dirs = []
    seen = set()

    def add(path):
        try:
            resolved = Path(path).resolve()
        except OSError:
            return
        if not is_path_readable(resolved) or not resolved.is_dir():
            return
        key = str(resolved)
        if key in seen:
            return
        seen.add(key)
        dirs.append(resolved)

    if cwd:
        root = Path(cwd)
        for sub in ("images", "videos", "audio", "files"):
            add(root / sub)
    codex_images = _codex_image_dir(extra_env, thread_id)
    if codex_images:
        add(codex_images)
    encoded = _encoded_cwd(cwd)
    for home in _grok_homes(extra_env):
        if encoded:
            session_root = home / "sessions" / encoded
            for sub in ("images", "videos", "audio"):
                add(session_root / sub)
            if isinstance(thread_id, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,200}", thread_id):
                current = session_root / str(thread_id)
                for sub in ("images", "videos", "audio"):
                    add(current / sub)
    return dirs


def _resolve_image(ref, cwd, extra_roots=None, extra_env=None, thread_id=None, mime=None):
    from engine.chat_isolation import is_path_readable

    text = str(ref or "").strip().strip("\"'")
    if not text or (mime and not _image_mime(mime)):
        return None, None
    if text.startswith("data:"):
        return _data_uri_from_b64(text), None
    if text.startswith("https://") or text.startswith("http://"):
        allowed = mime or not is_media_path(text) or _is_image_path(text)
        return (text, None) if allowed else (None, None)
    paths = _local_path_candidates(text)
    candidates = []
    roots = [Path(extra) for extra in extra_roots or []]
    if cwd:
        roots.append(Path(cwd))
    for path in paths:
        if path.is_absolute() or not cwd:
            candidates.append(path)
        if not path.is_absolute():
            name = path.name
            for root in roots:
                candidates.extend((root / path, root / "images" / name, root / "videos" / name, root / name))
            for folder in _provider_image_dirs(cwd, extra_env, thread_id):
                candidates.extend((folder / path, folder / name, folder / "images" / name, folder / "videos" / name))
    seen = set()
    for candidate in candidates:
        try:
            resolved = candidate.resolve()
        except OSError:
            continue
        key = str(resolved)
        if key in seen:
            continue
        seen.add(key)
        if not is_path_readable(resolved):
            continue
        if resolved.is_file() and (mime or _is_image_path(str(resolved))):
            uri = _data_uri_from_file(resolved, mime)
            return uri or str(resolved), str(resolved)
    return None, None


def _resolve_image_src(ref, cwd, extra_roots=None, extra_env=None, thread_id=None, mime=None):
    src, _location = _resolve_image(
        ref, cwd, extra_roots=extra_roots, extra_env=extra_env, thread_id=thread_id, mime=mime
    )
    return src


def _take_resolved_images(found, cwd, extra_roots=None, extra_env=None, thread_id=None):
    srcs = []
    locations = {}
    seen = set()
    for ref in found:
        target, mime = ref if isinstance(ref, tuple) else (ref, None)
        src, location = _resolve_image(
            target, cwd, extra_roots=extra_roots, extra_env=extra_env, thread_id=thread_id, mime=mime
        )
        if not src:
            continue
        if src in seen:
            if location and not locations.get(src):
                locations[src] = location
            continue
        seen.add(src)
        srcs.append(src)
        locations[src] = location
        if len(srcs) >= 8:
            break
    return [(src, locations[src]) for src in srcs]


def _paths_in_text(text):
    found = []
    cleaned = str(text)
    for start, end in sorted(_literal_spans(cleaned), reverse=True):
        cleaned = cleaned[:start] + " " * (end - start) + cleaned[end:]
    cleaned = _DATA_URI.sub(" ", cleaned)
    # Existing Markdown media already has a renderer; do not append it a second time.
    cleaned = re.sub(r"!\[[^\]\n]*\]\((?:<[^>]*>|[^)\n]*)\)", " ", cleaned)
    for match in _REL_IMAGE.finditer(cleaned):
        found.append(match.group(1))
    for match in _ABS_IMAGE.finditer(cleaned):
        found.append(match.group(1))
    return found


def _collect_image_refs(value, found, depth=0, *, parse_text_json=True):
    if depth > 10 or len(found) >= 16:
        return
    if isinstance(value, str):
        # Native command stdout is text, including paths, data URIs and JSON
        # copied from other conversations. Only real structured image blocks
        # below declare media when textual inference is disabled.
        if not parse_text_json:
            return
        text = value.strip()
        if not text:
            return
        if (text.startswith("{") and text.endswith("}")) or (
            text.startswith("[") and text.endswith("]")
        ):
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError:
                parsed = None
            if parsed is not None:
                _collect_image_refs(parsed, found, depth + 1, parse_text_json=parse_text_json)
                return
        if text.startswith("data:"):
            uri = _data_uri_from_b64(text)
            if uri:
                found.append(uri)
            return
        if text.startswith("http") and (
            _is_image_path(text) or "imgen" in text or "/image" in text
        ):
            found.append(text)
            return
        slash = text.replace("\\", "/")
        if len(text) < 20000 and (
            _is_image_path(text)
            or "/images/" in slash
        ):
            found.append(text)
        if len(text) < 20000:
            for path in _paths_in_text(text):
                found.append(path)
        return
    if isinstance(value, list):
        for item in value:
            _collect_image_refs(item, found, depth + 1, parse_text_json=parse_text_json)
        return
    if not isinstance(value, dict):
        return
    kind = str(value.get("type") or value.get("kind") or "").lower()
    if kind in _OTHER_MEDIA_ITEM_TYPES or kind in ("input_image", "image_view"):
        return
    if kind in ("resource", "resource_link"):
        resource = value.get("resource") if kind == "resource" else value
        if not isinstance(resource, dict):
            return
        mime = resource.get("mimeType") or resource.get("mime_type") or ""
        if mime and not _image_mime(mime):
            return
        if _image_mime(mime):
            uri = _data_uri_from_b64(resource.get("blob"), mime)
            if uri:
                found.append(uri)
                return
            target = resource.get("uri")
            if isinstance(target, str) and target:
                found.append((target, mime))
            return
        target = resource.get("uri")
        if isinstance(target, str) and _is_image_path(target):
            found.append(target)
        return
    blob = value.get("source") if isinstance(value.get("source"), dict) else {}
    declared_mime = (
        blob.get("media_type") or blob.get("mime_type") or blob.get("mimeType")
        or value.get("mimeType") or value.get("mime_type") or ""
    )
    if declared_mime and not _image_mime(declared_mime) and (
        kind in _IMAGE_ITEM_TYPES or "b64_json" in value or blob
    ):
        return
    if kind in _IMAGE_ITEM_TYPES or "b64_json" in value or str(blob.get("type") or "").lower() in (
        "base64",
        "url",
        "file",
    ):
        data = (
            blob.get("data")
            or value.get("data")
            or value.get("b64_json")
            or value.get("b64")
            or value.get("result")
        )
        mime = (
            blob.get("media_type")
            or blob.get("mime_type")
            or blob.get("mimeType")
            or value.get("mimeType")
            or value.get("mime_type")
            or "image/png"
        )
        url = blob.get("url") or value.get("url")
        if isinstance(url, dict):
            url = url.get("url")
        if isinstance(url, str) and url:
            found.append((url, mime))
        uri = _data_uri_from_b64(data, mime) if isinstance(data, str) else None
        if uri:
            found.append(uri)
        # Typed file/image sources remain valid even for tools whose textual
        # output cannot declare attachments (for example a native image read).
        if not parse_text_json:
            for source in (blob, value):
                for key in ("path", "file", "filename", "src", "uri", "absolute_path", "filePath", "file_path", "saved_path", "savedPath"):
                    target = source.get(key)
                    if isinstance(target, str) and target:
                        found.append((target, declared_mime or None))
    if kind == "resource" and isinstance(value.get("resource"), dict):
        resource = value["resource"]
        uri = _data_uri_from_b64(resource.get("blob"), resource.get("mimeType") or "")
        if uri:
            found.append(uri)
    explicit_url = value.get("image_url")
    if isinstance(explicit_url, dict):
        explicit_url = explicit_url.get("url")
    if isinstance(explicit_url, str):
        found.append(explicit_url)
    path_keys = {
        "url", "image_url", "path", "file", "filename", "output", "src", "uri",
        "image", "absolute_path", "filePath", "file_path", "saved_path", "savedPath",
        "result", "text",
    }
    for key, nested in value.items():
        if key in ("YAAM_chat_preview", "bdnf_chat_preview"):
            # Reserved metadata is only an artifact after the dedicated preview
            # tool result has passed its project/path validation below.
            continue
        if isinstance(nested, (dict, list)):
            _collect_image_refs(nested, found, depth + 1, parse_text_json=parse_text_json)
        elif isinstance(nested, str) and (
            key in path_keys or nested.startswith("{") or nested.startswith("[") or _is_image_path(nested)
        ):
            _collect_image_refs(nested, found, depth + 1, parse_text_json=parse_text_json)


def _resolved_images_from_payload(payload, cwd=None, extra_roots=None, extra_env=None, thread_id=None, parse_text_json=True, **_kwargs):
    found = []
    _collect_image_refs(payload, found, parse_text_json=parse_text_json)
    return _take_resolved_images(found, cwd, extra_roots, extra_env, thread_id)


def extract_images(payload, cwd=None, extra_roots=None, extra_env=None, thread_id=None, parse_text_json=True):
    return [src for src, _location in _resolved_images_from_payload(
        payload, cwd=cwd, extra_roots=extra_roots, extra_env=extra_env, thread_id=thread_id,
        parse_text_json=parse_text_json,
    )]


def _emit_images(transcript, images):
    emitted = 0
    for item in images or []:
        src, location = item if isinstance(item, tuple) else (item, None)
        if transcript.image(src, path=location):
            emitted += 1
    return emitted


def extract_files(payload, cwd=None, parse_text_json=True, **_kwargs):
    """Keep explicitly declared MCP/provider files, without inferring artifacts from prose."""
    from engine.chat_isolation import is_path_readable
    from engine.prompt_media import store_media_blob

    files = []
    seen = set()

    def add(target, label="File", mime=""):
        if not isinstance(target, str) or not target.strip():
            return
        text = target.strip()
        if re.search(r"[\x00-\x1f\x7f]", text):
            return
        if text.startswith("data:"):
            match = re.fullmatch(r"data:([a-z0-9.+-]+/[a-z0-9.+-]+);base64,(.*)", text, re.I | re.S)
            if match and not _image_mime(match[1]):
                blob(match[2], match[1], label)
            return
        parsed = urlsplit(text)
        if parsed.scheme in ("http", "https"):
            target = text
        elif parsed.scheme == "file":
            # A remote file host is a resource reference, not a local path to read.
            if parsed.netloc in ("", "localhost") and not is_path_readable(Path(unquote(parsed.path))):
                return
            target = text
        elif parsed.scheme:
            target = text
        elif cwd:
            path = Path(unquote(text)).expanduser()
            if not path.is_absolute():
                path = Path(cwd) / path
            if not is_path_readable(path):
                return
            try:
                target = path.resolve().as_uri()
            except OSError:
                target = text
        else:
            if not is_path_readable(Path(text).expanduser()):
                return
            target = text
        key = str(target)
        if key not in seen:
            seen.add(key)
            files.append((key, str(label or mime or "File")))

    def blob(data, mime, label):
        if not isinstance(data, str) or not data or _image_mime(mime):
            return
        if not cwd:
            files.append(("", f"{label}: embedded file requires a project directory."))
            return
        try:
            uri = store_media_blob(data, mime or "application/octet-stream", cwd)
        except EngineError as error:
            files.append(("", f"{label}: {error}"))
            return
        add(uri, label or mime, mime)

    def visit(value, depth=0):
        if depth > 10 or len(files) >= 16:
            return
        if isinstance(value, str):
            # Command stdout is text, even when it happens to contain a complete
            # JSON resource example or binary data URI. Actual resource objects
            # remain valid metadata regardless of their originating tool.
            if not parse_text_json:
                return
            text = value.strip()
            if text.startswith(("{", "[")):
                try:
                    visit(json.loads(text), depth + 1)
                    return
                except json.JSONDecodeError:
                    pass
            # Plain paths in shell output, prose, and code are not generated
            # attachments, even when the files happen to exist. Only a complete
            # binary data URI or structured resource metadata declares a file.
            if text.startswith("data:"):
                add(text)
            return
        if isinstance(value, list):
            for nested in value:
                visit(nested, depth + 1)
            return
        if not isinstance(value, dict):
            return
        kind = str(value.get("type") or value.get("kind") or "").lower()
        resource = value.get("resource") if kind == "resource" else value
        if not isinstance(resource, dict):
            resource = {}
        source = resource.get("source") if isinstance(resource.get("source"), dict) else {}
        mime = (source.get("media_type") or source.get("mimeType") or source.get("mime_type")
                or resource.get("mimeType") or resource.get("mime_type") or "")
        typed = kind in ("resource", "resource_link", "file", "document") or kind in _OTHER_MEDIA_ITEM_TYPES or kind in _IMAGE_ITEM_TYPES
        if typed:
            label = resource.get("title") or resource.get("name") or value.get("title") or value.get("name") or mime or "File"
            path_keys = ("uri", "url", "path", "file_path", "filePath", "absolute_path", "saved_path", "savedPath")
            target = next((source.get(key) for key in path_keys if source.get(key)), None)
            if target is None:
                target = next((resource.get(key) for key in path_keys if resource.get(key)), None)
            if isinstance(target, dict):
                target = target.get("url")
            image = _image_mime(mime) or (not mime and (kind in _IMAGE_ITEM_TYPES or isinstance(target, str) and _is_image_path(target)))
            if not image:
                data = source.get("data") or resource.get("blob") or resource.get("data")
                blob(data, mime, label)
                add(target, label, mime)
            elif isinstance(target, str) and target and urlsplit(target).scheme not in ("", "file", "http", "https", "data"):
                # MCP resources need their server to read custom URI schemes.
                add(target, label, mime)
            if kind in ("resource", "resource_link") or kind in _OTHER_MEDIA_ITEM_TYPES or kind in _IMAGE_ITEM_TYPES:
                return
        for key, nested in value.items():
            if key in ("YAAM_chat_preview", "bdnf_chat_preview"):
                continue
            if isinstance(nested, (dict, list)):
                visit(nested, depth + 1)
            elif isinstance(nested, str) and key in ("text", "result", "output", "uri", "url", "path", "file", "file_path", "filePath"):
                visit(nested, depth + 1)

    visit(payload)
    return files


def _emit_files(transcript, files):
    for target, label in files:
        if target:
            transcript.file(target, label)
        else:
            transcript.tool("File", label)


def _emit_payload_media(transcript, payload, kwargs):
    if not transcript.render_media:
        return
    _emit_images(transcript, _resolved_images_from_payload(payload, **kwargs))
    _emit_files(transcript, extract_files(payload, **kwargs))


def _mark_generated_media(state, payload, cwd=None, depth=0):
    if state is None:
        return
    state["generated_media"] = True
    if depth > 5:
        return
    if isinstance(payload, str) and payload.lstrip().startswith(("{", "[")):
        try:
            payload = json.loads(payload)
        except json.JSONDecodeError:
            return
    if isinstance(payload, list):
        for nested in payload[:16]:
            _mark_generated_media(state, nested, cwd, depth + 1)
        return
    if not isinstance(payload, dict):
        return
    for key in ("ImageName", "imageName", "image_name", "filename", "file_name"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            names = state.setdefault("generated_media_names", [])
            if value.strip() not in names and len(names) < 32:
                names.append(value.strip())
            break
    folder = payload.get("session_folder") or payload.get("sessionFolder")
    if isinstance(folder, str) and folder and folder not in ("images", "videos", "audio", "files"):
        root = Path(folder).expanduser()
        if not root.is_absolute() and cwd:
            root = Path(cwd) / root
        roots = state.setdefault("media_roots", [])
        for sub in ("images", "videos", "audio"):
            path = str(root / sub)
            if path not in roots and len(roots) < 12:
                roots.append(path)
    for key in ("content", "result", "output", "OkayOutput", "rawOutput", "data"):
        if key in payload:
            _mark_generated_media(state, payload[key], cwd, depth + 1)


def attach_generated_media(
    transcript, cwd=None, extra_env=None, state=None, extra_roots=None
):
    if not transcript.render_media:
        return 0
    state = state or {}
    thread_id = state.get("thread_id")
    if transcript.media_context is None:
        # Disk references need the project to keep volatile provider media.
        transcript.media_context = {"cwd": cwd, "extra_roots": extra_roots, "extra_env": extra_env, "thread_id": thread_id}
    since = float(state.get("since") or 0)
    emitted = 0
    project_root = None
    if cwd:
        try:
            project_root = Path(cwd).resolve()
        except OSError:
            project_root = None
    # Only scan media generated during this request, in its own project/thread.
    # Explicit file references are still resolved below, even without a timestamp.
    folders = _provider_image_dirs(cwd, extra_env, thread_id) if since and state.get("generated_media") else []
    if since and state.get("generated_media"):
        folders.extend(Path(root) for root in state.get("media_roots", []))
    # Codex exec can omit its built-in image generation call/result from --json,
    # while still saving the image under the ID emitted by thread.started. That
    # exact directory is authoritative; a tool signal is not required to read it.
    # Do not expand this fallback to other threads or the general project folders.
    if since:
        codex_images = _codex_image_dir(extra_env, state.get("codex_thread_id"))
        if codex_images and codex_images not in folders:
            folders.append(codex_images)
    # Antigravity's generate_image step carries no output path; the CLI saves
    # the file under the conversation's private brain directory. Publish only
    # the files named by this turn's image calls when those names are known.
    brain = _antigravity_image_dir(extra_env, state.get("session_id")) if since and state.get("generated_media") else None
    if brain and brain not in folders:
        folders.append(brain)
    names = [name for name in state.get("generated_media_names", []) if isinstance(name, str)]
    until = time.time()
    for folder in folders:
        if project_root and folder == project_root:
            continue
        for path in _list_image_files(folder):
            if folder == brain and names and not _named_generated_file(path, names):
                continue
            try:
                mtime = path.stat().st_mtime
            except OSError:
                continue
            if mtime < since or mtime > until or path.is_symlink():
                continue
            try:
                resolved = path.resolve()
            except OSError:
                continue
            file_key = str(resolved)
            if file_key in transcript._image_files:
                continue
            transcript._image_files.add(file_key)
            if not _is_image_path(str(resolved)):
                added = transcript.file(resolved.as_uri(), resolved.name)
            else:
                added = transcript.image(_data_uri_from_file(resolved), resolved.stem, str(resolved))
            if added:
                emitted += 1
    # Tool details and thinking may mention existing files without publishing
    # them. Only assistant answer paths participate in this fallback.
    text = transcript.answer_text()
    for marker in (*state.get("chat_preview_markers", ()),
                   *(_chat_preview_marker(path, kind) for path, kind in state.get("chat_previews", ()))):
        # Explicit preview cards have their own renderer. Do not rediscover a
        # raster file inside their path marker as a second base64 attachment.
        text = text.replace(marker, "")
    for ref in _paths_in_text(text):
        src, location = _resolve_image(
            ref, cwd, extra_roots=extra_roots, extra_env=extra_env, thread_id=thread_id
        )
        if src and transcript.image(src, path=location):
            emitted += 1
    # File attachments are emitted from their original structured resource
    # payloads. Re-parsing the complete transcript would promote tool listings
    # and quoted examples into separate answer attachments.
    return emitted


def _is_image_tool(name):
    text = str(name or "").lower().replace("-", "_")
    short = re.split(r"__|[·./\s]+", text)[-1]
    return (
        text in _IMAGE_TOOLS
        or short in _IMAGE_TOOLS
        or "image_gen" in text
        or "image_edit" in text
        or "image_to_video" in text
        or "reference_to_video" in text
        or "video_gen" in text
    )


def _is_media_inspection_tool(name):
    """Reading pixels for the model is not a request to publish them."""
    parts = _PREVIEW_TOOL_PARTS.split(str(name or "").strip().lower().replace("-", "_"))
    return parts[-2:] in (["yaam_rdp_client", "screen"], ["yaam_rdp_client_sys", "screen"]) or parts[-1] in {
        "read", "read_file", "read_image", "view_image", "inspect_image",
        "open_image", "image_view", "screenshot", "take_screenshot", "capture_screenshot",
    }


THINK_BEGIN = "<<<YAAM_THINK>>>\n"
THINK_END = "<<<END_YAAM_THINK>>>\n"
TOOL_BEGIN = "<<<YAAM_TOOL:"
TOOL_END = "<<<END_YAAM_TOOL>>>\n"


class Transcript:
    def __init__(self, writer=None, *, render_media=True):
        self.render_media = render_media
        self._answer_observer = None
        if not render_media:
            from engine.typing_hints import answer_observer
            self._answer_observer = answer_observer()
        self.chunks = []
        self.section = None
        self.writer = writer or (lambda text: None)
        self._image_keys = set()
        self._hidden_image_keys = set()
        self._image_files = set()
        self._file_keys = set()
        self.answers = []
        self._context_answer_start = 0
        self._context_answer_is_commentary = False
        self.media_context = None
        self._answer_raw_chunks = []
        self._answer_raw_length = 0
        self._answer_pending = []
        self._answer_pending_length = 0
        self._answer_card_pending = ""
        self._answer_card_prefix = ""
        self.last_tool_error = ""
        self.last_tool_error_position = -1
        self.last_tool_error_answer_length = 0

    def _filter_answer_cards(self, text):
        from engine.chat_isolation import current_scope

        if not self.render_media or current_scope() is None:
            return text
        source = self._answer_card_pending + text
        self._answer_card_pending = ""
        prefix = self._answer_card_prefix
        openings = ("\ue200visualize\ue202", ":codex-file-citation{")
        pieces, index = [], 0
        while index < len(source):
            starts = [source.find(char, index) for char in ("\ue200", ":", "[", "!", "`")]
            starts = [start for start in starts if start >= 0]
            if not starts:
                pieces.append(source[index:])
                index = len(source)
                break
            start = min(starts)
            pieces.append(source[index:start])
            tail = source[start:]
            if tail.startswith("[") or tail.startswith("![") or tail == "!":
                link = False if tail == "!" else _markdown_link_reference(source, start)
                if link is False:
                    if len(tail) <= _MAX_TRANSCRIPT_DATA_URI + 40000:
                        self._answer_card_pending = tail
                        index = start
                    else:
                        pieces.append("[File unavailable]")
                        index = len(source)
                    break
                if link:
                    allowed = _markdown_link_readable(source, link, (self.media_context or {}).get("cwd"))
                    pieces.append(source[start:link["end"]] if allowed else "[Image unavailable]" if link["image"] else "[File unavailable]")
                    index = link["end"]
                    continue
            if tail.startswith("`") and re.search(r"(?:^|\n)[^\n:`]{1,80}: $", prefix + source[:start]):
                fence = re.match(r"`+", tail)[0]
                closing = tail.find(fence, len(fence))
                if closing < 0 and "\n" not in tail and len(tail) <= 32768:
                    self._answer_card_pending = tail
                    index = start
                    break
                if closing >= 0:
                    target = tail[len(fence):closing]
                    if re.match(r"(?:/|[A-Za-z]:\\|file://)", target) and not _local_media_ref_readable(target, (self.media_context or {}).get("cwd")):
                        pieces.append("[File unavailable]")
                        index = start + closing + len(fence)
                        continue
            opening = next((item for item in openings if tail.startswith(item)), None)
            if opening is None:
                if any(item.startswith(tail) for item in openings):
                    self._answer_card_pending = tail
                    index = start
                    break
                pieces.append(source[start])
                index = start + 1
                continue
            if opening == openings[0]:
                end = source.find("\ue201", start + len(opening))
            else:
                end, quote_char, escaped = -1, "", False
                for position in range(start + len(opening), len(source)):
                    char = source[position]
                    if escaped:
                        escaped = False
                    elif quote_char and char == "\\":
                        escaped = True
                    elif char == quote_char:
                        quote_char = ""
                    elif not quote_char and char in ("\"", "'"):
                        quote_char = char
                    elif not quote_char and char == "}":
                        end = position
                        break
            if end < 0:
                if len(tail) <= 32768:
                    self._answer_card_pending = tail
                    index = start
                else:
                    pieces.append("[File unavailable]")
                    index = len(source)
                break
            raw = source[start:end + 1]
            target = None
            try:
                if opening == openings[0]:
                    payload = json.loads(source[start + len(opening):end])
                    target = payload.get("path") if isinstance(payload, dict) else None
                else:
                    path = re.search(r'''(?:^|\s)path\s*=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')''', source[start + len(opening):end])
                    if path:
                        target = ast.literal_eval(path[1].replace(r"\/", "/"))
            except (ValueError, SyntaxError):
                pass
            allowed = not isinstance(target, str) or _local_media_ref_readable(target, (self.media_context or {}).get("cwd"))
            pieces.append(raw if allowed else "[File unavailable]")
            index = end + 1
        self._answer_card_prefix = (prefix + source[:index])[-128:]
        return "".join(pieces)

    def emit(self, text, *, answer=False):
        if not text:
            return
        self.chunks.append(text)
        # Chat's stdout transport can tag model prose on the existing chunk.
        # Other transcript consumers keep their ordinary text writer.
        if answer and self.writer is _flush_write and hasattr(sys.stdout, "write_answer"):
            sys.stdout.write_answer(text)
        else:
            self.writer(text)

    def _close_thinking(self):
        if self.section == ("h", "Thinking"):
            if self.chunks and not self.chunks[-1].endswith("\n"):
                self.emit("\n")
            self.emit(THINK_END)
            self.section = None

    def _close_tool(self):
        if self.section and self.section[0] == "t":
            if self.chunks and not self.chunks[-1].endswith("\n"):
                self.emit("\n")
            self.emit(TOOL_END)
            self.section = None

    def heading(self, title, reuse=True):
        self._flush_answer()
        self._close_thinking()
        self._close_tool()
        key = ("h", title)
        if reuse and self.section == key:
            return
        pad = "\n\n" if self.chunks else ""
        self.emit(f"{pad}**{title}**\n\n")
        self.section = key

    def thinking(self, text):
        if not text:
            return
        self._flush_answer()
        if self.section != ("h", "Thinking"):
            self._close_thinking()
            self._close_tool()
            pad = "\n\n" if self.chunks else ""
            self.emit(f"{pad}{THINK_BEGIN}")
            self.section = ("h", "Thinking")
        self.emit(text)

    def answer(self, text):
        if not text:
            return
        text = self._filter_answer_cards(text)
        if not text:
            return
        if not self.render_media or not self.media_context:
            self._emit_answer(text)
            return
        if not self._answer_pending and (not self.section or self.section[0] != "a"):
            self._answer_raw_chunks = []
            self._answer_raw_length = 0
        self._answer_raw_chunks.append(text)
        self._answer_raw_length += len(text)
        if self._answer_pending and self._answer_pending[0].startswith("![") and ")" not in text and "\n" not in text and self._answer_pending_length + len(text) < 20000:
            self._answer_pending.append(text)
            self._answer_pending_length += len(text)
            return
        source = "".join(self._answer_pending) + text if self._answer_pending else text
        offset = self._answer_raw_length - len(source)
        self._answer_pending = []
        self._answer_pending_length = 0
        complete = list(_MARKDOWN_IMAGE.finditer(source)) if "![" in source else []
        last_complete = complete[-1].end() if complete else 0
        dangling = source.rfind("![", last_complete)
        if dangling < 0 and source.endswith("!"):
            dangling = len(source) - 1
        tail = source[dangling:] if dangling >= 0 else ""
        possible_image = tail == "!" or re.fullmatch(r"!\[[^\]\n]*(?:\](?:\([^\n]*)?)?", tail)
        if dangling >= 0 and possible_image and len(tail) < 20000 and "\n" not in tail:
            self._answer_pending = [source[dangling:]]
            self._answer_pending_length = len(source) - dangling
            source = source[:dangling]
        replacements = []
        protected = None
        raw_source = None
        for match in complete:
            target = (match.group(2) or match.group(3) or "").strip()
            if self._hidden_image_keys and _CODEX_IMAGE_PLACEHOLDER in target.lower():
                replacements.append((match.start(), match.end(), ""))
                continue
            if target.startswith(("data:", "https://", "http://")):
                if _image_key(target) in self._hidden_image_keys:
                    replacements.append((match.start(), match.end(), ""))
                continue
            if protected is None:
                raw_source = "".join(self._answer_raw_chunks)
                protected = _literal_spans(raw_source, partial=True)
            span = (offset + match.start(), offset + match.end())
            prefix = raw_source[:span[0]]
            if (len(prefix) - len(prefix.rstrip("\\"))) % 2:
                continue
            if any(start <= span[0] and span[1] <= end for start, end in protected):
                continue
            if not _local_media_ref_readable(target, self.media_context.get("cwd")):
                replacements.append((match.start(), match.end(), "[Image unavailable]"))
                continue
            resolved, location = _resolve_image(target, **self.media_context)
            if resolved and resolved.startswith("data:"):
                # Tools already emit their generated image immediately. A later
                # assistant link to the same local image must not show it twice.
                key = _image_key(resolved)
                if key in self._image_keys:
                    replacement = ""
                elif len(resolved) > _MAX_TRANSCRIPT_DATA_URI and location and _is_image_path(location):
                    # Large images stay on disk, like tool-generated ones. A
                    # provider's per-turn copy moves into the project first so
                    # the saved answer can still load it after this turn.
                    self._image_keys.add(key)
                    replacement = self._disk_image_reference(location, match.group(1))
                else:
                    replacement = f"![{match.group(1)}]({resolved}{_markdown_image_title(location)})"
                replacements.append((match.start(), match.end(), replacement))
        for start, end, replacement in reversed(replacements):
            source = source[:start] + replacement + source[end:]
        self._emit_answer(source)

    def _flush_answer(self):
        if self._answer_pending:
            pending = "".join(self._answer_pending)
            self._answer_pending = []
            self._answer_pending_length = 0
            self._emit_answer(pending)
        if self._answer_card_pending:
            pending = self._answer_card_pending
            self._answer_card_pending = ""
            self._emit_answer(pending)

    def _emit_answer(self, text):
        if not text:
            return
        self._close_thinking()
        self._close_tool()
        if self.section is None or self.section[0] != "a":
            pad = "\n\n" if self.chunks else ""
            self.emit(pad)
            if self.answers and not self.answers[-1].endswith("\n\n"):
                self.answers.append("\n\n")
            self.section = ("a", None)
        self.answers.append(text)
        self.emit(text, answer=True)
        if self._answer_observer is not None:
            self._answer_observer(text)

    def answer_text(self):
        return "".join(self.answers) + "".join(self._answer_pending)

    def context_answer_text(self):
        """Only the last assistant message after tool activity enters a new CLI."""
        if self._context_answer_is_commentary:
            return ""
        return ("".join(self.answers[self._context_answer_start:]) + "".join(self._answer_pending)).strip()

    def empty(self):
        """True while the turn has shown or buffered nothing: no text, thinking, tools or files."""
        return not (self.chunks or self.answers or self._answer_raw_chunks
                    or self._answer_pending or self._answer_card_pending)

    def tool(self, name, detail=""):
        self._flush_answer()
        self._context_answer_start = len(self.answers)
        self._close_thinking()
        self._close_tool()
        title = re.sub(r"[\r\n\x00-\x1f<>]", " ", str(name or "Tool")).strip() or "Tool"
        if re.match(r"^error(?:\s*[·:]|$)", title, re.I):
            from engine.subagent_memory import diagnostic_tail
            self.last_tool_error = diagnostic_tail(detail)
            self.last_tool_error_position = len(self.text())
            self.last_tool_error_answer_length = len(self.answer_text())
        pad = "\n\n" if self.chunks else ""
        self.emit(f"{pad}{TOOL_BEGIN}{title}>>>\n")
        self.section = ("t", title)
        body = _shorten(detail).strip() if detail else ""
        if body:
            longest = max((len(run) for run in re.findall(r"`+", body)), default=0)
            if "\n" in body or len(body) > 80:
                fence = "`" * max(3, longest + 1)
                self.emit(f"{fence}\n{body}\n{fence}\n")
            else:
                fence = "`" * max(1, longest + 1)
                space = " " if body.startswith("`") or body.endswith("`") else ""
                self.emit(f"{fence}{space}{body}{space}{fence}\n")

    def hide_image(self, src):
        key = _image_key(src)
        if not key:
            return
        self._hidden_image_keys.add(key)
        self._image_keys.add(key)

    def _remember_image_file(self, text):
        try:
            self._image_files.add(str(Path(text).expanduser().resolve()))
        except (OSError, RuntimeError):
            self._image_files.add(text)

    def _disk_image_reference(self, location, alt="image"):
        """Markdown for an image kept on disk; volatile provider copies move into the project."""
        text = str(location or "").strip()
        if not text or not _is_image_path(text) or text in self._file_keys:
            return ""
        self._file_keys.add(text)
        self._remember_image_file(text)
        durable = _persist_provider_media(text, self.media_context)
        if durable is not None:
            text = str(durable)
            self._file_keys.add(text)
            self._remember_image_file(text)
        label = re.sub(r"[\[\]\\\r\n]", " ", str(alt or "image")).strip() or "image"
        target = text.replace(">", "").replace("\r", "").replace("\n", "")
        return f"![{label}](<{target}>{_markdown_image_title(text)})"

    def _emit_disk_image(self, location, alt="image"):
        reference = self._disk_image_reference(location, alt)
        if not reference:
            return False
        if self.answers and not self.answers[-1].endswith("\n"):
            self.answer("\n\n")
        self.answer(reference + "\n\n")
        return True

    def image(self, src, alt="image", path=None):
        if not self.render_media:
            return False
        cwd = (self.media_context or {}).get("cwd")
        if not _local_media_ref_readable(src, cwd) or path and not _local_media_ref_readable(path, cwd):
            return False
        location = path.strip() if isinstance(path, str) and path.strip() else ""
        text = str(src or "")
        if not text and not (location and _is_image_path(location)):
            return False
        self._flush_answer()
        if text.startswith("data:") and not _data_uri_from_b64(text):
            return self._emit_disk_image(location, alt) if location else False
        if text and is_media_path(text) and not _is_image_path(text):
            return self.file(text, alt if alt != "image" else "File")
        key = _image_key(text or location)
        if not key or key in self._image_keys:
            return False
        for match in re.finditer(r"!\[[^\]\n]*\]\((?:<([^>]*)>|([^\s)]*))\)", self.answer_text()):
            if unquote(match.group(1) or match.group(2)) == unquote(text or location):
                self._image_keys.add(key)
                return False
        self._image_keys.add(key)
        oversized = (not text) or (text.startswith("data:") and len(text) > _MAX_TRANSCRIPT_DATA_URI)
        if oversized:
            if not location and text.startswith("data:"):
                location = _materialize_data_uri(text, self.media_context)
            return self._emit_disk_image(location, alt) if location else False
        label = re.sub(r"[\[\]\\\r\n]", " ", str(alt or "image")).strip() or "image"
        target = text if text.startswith("data:") else quote(text, safe=":/?#[]@!$&'*+,;=%")
        title = _markdown_image_title(path)
        if self.answers and not self.answers[-1].endswith("\n"):
            self.answer("\n\n")
        self.answer(f"![{label}]({target}{title})\n\n")
        return True

    def file(self, src, label="File"):
        if not self.render_media:
            return False
        if not _local_media_ref_readable(src, (self.media_context or {}).get("cwd")):
            return False
        text = str(src or "").strip()
        if not text or text in self._file_keys:
            return False
        self._file_keys.add(text)
        self._flush_answer()
        title = re.sub(r"[\[\]\\\r\n]", " ", str(label or "File")).strip() or "File"
        if self.answers and not self.answers[-1].endswith("\n"):
            self.answer("\n\n")
        if text.startswith(("https://", "http://")):
            target = quote(text, safe=":/?#[]@!$&'*+,;=%")
            self.answer(f"[{title}]({target})\n\n")
        else:
            durable = _persist_provider_media(text, self.media_context) if is_media_path(text) else None
            if durable is not None:
                text = durable.as_uri() if text.lower().startswith("file:") else str(durable)
                self._file_keys.add(text)
            # The renderer intentionally cannot open arbitrary local/MCP URIs.
            # Keep the entire reference visible and copyable, not just a label
            # whose href would be stripped from the Markdown link.
            longest = max((len(run) for run in re.findall(r"`+", text)), default=0)
            fence = "`" * max(1, longest + 1)
            self.answer(f"{title}: {fence}{text}{fence}\n\n")
        return True

    def log(self, text):
        if not text:
            return
        self._flush_answer()
        self._close_thinking()
        self._close_tool()
        pad = "\n" if self.chunks else ""
        self.emit(f"{pad}{text}")
        self.section = None

    def close(self):
        self._flush_answer()
        self._close_thinking()
        self._close_tool()

    def text(self):
        return "".join(self.chunks)


def normalize_markdown_images(text, cwd=None, extra_roots=None, extra_env=None, thread_id=None):
    """Materialize local Markdown images through the same streaming normalizer.

    Does not scan session caches or parse tool logs; code/math and fenced tool
    details remain literal. Callers may provide one explicitly observed session.
    """
    transcript = Transcript()
    transcript.media_context = {
        "cwd": cwd, "extra_roots": extra_roots, "extra_env": extra_env, "thread_id": thread_id,
    }
    transcript.answer(text if isinstance(text, str) else "")
    transcript.close()
    return transcript.answer_text()


def _flush_write(text):
    sys.stdout.write(text)
    sys.stdout.flush()


def run_streaming_process(argv, cwd, timeout_ms, on_stdout=None, on_stderr=None, extra_env=None, stdin_text=None):
    from engine.chat_isolation import prepare_provider_launch
    from engine.providers import _kill_process, cli_env

    env = cli_env()
    env["PYTHONUNBUFFERED"] = "1"
    if extra_env:
        env.update(extra_env)
    argv, env = prepare_provider_launch(argv, env)
    kwargs = {
        "cwd": str(cwd),
        "env": env,
        "stdin": subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "bufsize": 1,
    }
    if os.name == "posix":
        kwargs["start_new_session"] = True
    from engine.runtime import is_halted, register_proc, unregister_proc

    if is_halted():
        return {"code": -signal.SIGTERM, "stdout": "", "stderr": ""}
    proc = subprocess.Popen(argv, **kwargs)
    register_proc(proc)
    timeout_sec = timeout_ms / 1000.0 if timeout_ms and timeout_ms > 0 else None
    timed_out = threading.Event()
    stop_timer = threading.Event()

    def timer():
        if not timeout_sec:
            return
        if stop_timer.wait(timeout_sec):
            return
        timed_out.set()
        _kill_process(proc)

    def handle_signal(signum, frame):
        from engine.runtime import request_halt

        request_halt()

    previous_term = signal.getsignal(signal.SIGTERM)
    previous_int = signal.getsignal(signal.SIGINT)
    try:
        signal.signal(signal.SIGTERM, handle_signal)
        signal.signal(signal.SIGINT, handle_signal)
    except (ValueError, OSError):
        previous_term = None

    threading.Thread(target=timer, daemon=True).start()
    lines = queue.Queue()

    def reader(stream, kind):
        try:
            for line in iter(stream.readline, ""):
                lines.put((kind, line))
        except OSError:
            pass
        finally:
            stream.close()
            lines.put((kind, None))

    threading.Thread(target=reader, args=(proc.stdout, "out"), daemon=True).start()
    threading.Thread(target=reader, args=(proc.stderr, "err"), daemon=True).start()

    def writer():
        try:
            proc.stdin.write(stdin_text)
            proc.stdin.flush()
        except (BrokenPipeError, OSError, ValueError):
            pass
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass

    # Write concurrently with reads: a large prompt must never block output or
    # cancellation while a CLI starts its MCP servers.
    if stdin_text is not None:
        threading.Thread(target=writer, daemon=True).start()

    stdout_lines = []
    stderr_lines = []
    pending = {"out": True, "err": True}

    try:
        while pending:
            if timed_out.is_set():
                raise EngineError("Execution timed out.")
            if is_halted():
                _kill_process(proc)
                break
            try:
                kind, line = lines.get(timeout=0.2)
            except queue.Empty:
                if timed_out.is_set():
                    raise EngineError("Execution timed out.")
                if is_halted():
                    _kill_process(proc)
                    break
                continue
            if line is None:
                pending.pop(kind, None)
                continue
            if kind == "out":
                stdout_lines.append(line)
                if on_stdout:
                    on_stdout(line)
            else:
                stderr_lines.append(line)
                if on_stderr:
                    on_stderr(line)
        if timed_out.is_set():
            raise EngineError("Execution timed out.")
    finally:
        unregister_proc(proc)
        stop_timer.set()
        if previous_term is not None:
            try:
                signal.signal(signal.SIGTERM, previous_term)
                signal.signal(signal.SIGINT, previous_int)
            except (ValueError, OSError):
                pass
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            _kill_process(proc)
            proc.wait()

    return {
        "code": proc.returncode,
        "stdout": "".join(stdout_lines),
        "stderr": "".join(stderr_lines),
    }


def run_jsonl(argv, cwd, timeout_ms, on_event, extra_env=None, stdin_text=None):
    return run_streaming_process(
        argv, cwd, timeout_ms, on_stdout=on_event, extra_env=extra_env, stdin_text=stdin_text
    )


def parse_json_line(line):
    text = line.strip()
    if not text:
        return None
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return None
    if isinstance(data, dict):
        return data
    return None


def _first_value(mapping, *keys):
    for key in keys:
        if mapping.get(key) is not None:
            return mapping[key]
    return None


def _begin_answer_message(transcript, state, key):
    seen = state.setdefault("answer_messages", set())
    if key not in seen:
        seen.add(key)
        transcript._flush_answer()
        transcript._context_answer_start = len(transcript.answers)
        transcript._context_answer_is_commentary = False
        if transcript.section and transcript.section[0] == "a":
            transcript.section = None


def _block_text(block, field):
    chunks = block.pop(f"{field}_chunks", None)
    if chunks:
        block[field] = (block.get(field) or "") + "".join(chunks)
    return block.get(field) or ""


def _stream_answer(stream):
    return "".join(_block_text(block, "text") for block in stream.get("blocks", {}).values())


def _snapshot_text(transcript, block, field, text):
    """Reconcile a complete block with its streamed prefix, scoped to that block."""
    if not isinstance(text, str) or not text:
        return
    previous = _block_text(block, field)
    if text == previous or previous.startswith(text):
        return
    piece = text[len(previous):] if text.startswith(previous) else text
    if previous and not text.startswith(previous):
        # A provider can correct a snapshot. Preserve the complete correction rather
        # than silently discarding it; stdout is an append-only stream.
        piece = "\n\n" + piece
    block[field] = text
    if field == "thinking":
        transcript.thinking(piece)
    else:
        transcript.answer(piece)


def _public_tool_payload(name, payload):
    # Hook-inserted, single-use transport credentials are not task arguments.
    # Preserve the native envelope for routing/audit; omit them only in UI.
    if "yaam_" not in str(name).lower():
        return payload
    parts = _PREVIEW_TOOL_PARTS.split(str(name).strip().lower().replace("-", "_"))
    if parts[-2:] in (["yaam_rdp_client", "connect_desktop"], ["yaam_rdp_client_sys", "connect_desktop"]):
        return {}
    if isinstance(payload, str):
        if "_yaam_call_ticket" not in payload and "_yaam_challenge_ticket" not in payload:
            return payload
        try:
            parsed = json.loads(payload)
        except (ValueError, TypeError):
            return payload
        return _public_tool_payload(name, parsed)
    if isinstance(payload, dict):
        return {key: _public_tool_payload(name, value) if key in ("tool_input", "arguments", "input") else value
                for key, value in payload.items() if key not in ("_yaam_call_ticket", "_yaam_challenge_ticket")}
    return payload


def _tool_call(transcript, state, identity, name, payload, cwd=None):
    name = _resolve_tool_name(name, payload)
    calls = state.setdefault("tool_calls", {})
    from engine.subagents import is_spawn_tool, spawn_fields

    hub = state.get("subagents") if isinstance(state, dict) else None
    if identity in calls:
        if hub is not None and is_spawn_tool(name):
            fields = spawn_fields(name, payload)
            hub.ensure(identity, title=fields["title"], kind=fields["type"], prompt=fields["input"],
                       title_source=fields["title_source"])
        return
    calls[identity] = name
    if _is_image_tool(name):
        _mark_generated_media(state, payload, cwd)
    if hub is not None and is_spawn_tool(name):
        # SDK lifecycle notifications can precede the assistant tool snapshot.
        # A late copy of that same call enriches metadata; it is not a new run.
        hub.spawn(identity, name, payload, preserve_status=True)
    if _is_study_docs_tool(name):
        state["hide_study_images"] = True
    elif not _is_chat_preview_tool(name):
        state["hide_study_images"] = False
    transcript.tool(name, _tool_detail(_public_tool_payload(name, payload)))


def _codex_web_search(transcript, previous, item, completed=False):
    """Keep web snapshots that can arrive after an empty started event.

    Native web search differs from ordinary tool calls: its query/action can
    be populated only at completion, and standalone search may additionally
    expose opaque structured results. Do not treat URLs inside those results
    as generated attachments or silently discard unfamiliar result fields.
    """
    payload = {key: item[key] for key in ("query", "action")
               if item.get(key) not in (None, "", {}, [])}
    detail = _tool_detail(payload) if payload else ""
    seen = previous.setdefault("web_details", set())
    if detail and detail not in seen:
        seen.add(detail)
        transcript.tool("Web search", detail)

    # Unlike the generic MCP decoder, opaque web results must retain metadata
    # such as titles, source URLs, snippets, and provider-specific fields.
    results = item.get("results")
    if results is not None:
        # Web records are opaque evidence: MCP decoding would erase an empty
        # list or strip titles/URLs from records that happen to name an image.
        try:
            detail = results if isinstance(results, str) else json.dumps(results, ensure_ascii=False, indent=2)
        except TypeError:
            detail = str(results)
        seen_results = previous.setdefault("web_results", set())
        if detail and detail not in seen_results:
            seen_results.add(detail)
            transcript.tool("Result · Web search", detail)
    if completed and not seen and not previous.get("web_results"):
        # Keep evidence of a completed action even when the CLI exposed no
        # details. The shared renderer explains unavailable details on expand.
        transcript.tool("Web search")


def _is_shell_tool(name):
    # Match native tool names exactly, not qualified MCP names such as
    # mcp__server__shell or "server · Shell", which may declare real resources.
    return str(name or "").strip().lower() in {
        "shell", "bash", "bashoutput", "powershell", "terminal", "execute",
        "exec_command", "run_command", "run_shell_command", "shell_command", "run_terminal_command",
    }


_PREVIEW_TOOL_PARTS = re.compile(r"(?:__|[·./\s]+)+")
_GROK_MCP_WRAPPERS = {"use_tool", "usetool"}


def _is_grok_mcp_wrapper(name):
    return str(name or "").strip().lower().replace("-", "_") in _GROK_MCP_WRAPPERS


def _inner_mcp_tool_name(payload):
    """Grok MCP calls arrive as use_tool({tool_name, tool_input})."""
    if not isinstance(payload, dict):
        return ""
    for key in ("tool_name", "toolName"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip() and not _is_grok_mcp_wrapper(value):
            return value.strip()
    for key in ("rawInput", "arguments", "input", "tool_input", "params"):
        nested = _inner_mcp_tool_name(payload.get(key)) if key in payload else ""
        if nested:
            return nested
    return ""


def _resolve_tool_name(name, payload=None, stored=None):
    raw = str(name or "").strip() or "Tool"
    if not _is_grok_mcp_wrapper(raw):
        return raw
    inner = _inner_mcp_tool_name(payload)
    if inner:
        return inner
    if isinstance(stored, str) and stored.strip() and not _is_grok_mcp_wrapper(stored):
        return stored.strip()
    return raw


def _chat_preview_action(name):
    # Claude: mcp__YAAM_file_preview_chat_sys__show_file. Codex:
    # "YAAM_html_chat_render_sys · show_html". Grok: <server>__show_html, or
    # use_tool wrapping that name. A bare show_html is the same YAAM tool.
    # Saved chats still carry the former combined YAAM_chat server.
    parts = [part.lower().replace("-", "_") for part in _PREVIEW_TOOL_PARTS.split(str(name or "").strip()) if part]
    servers = {"yaam_chat", "bdnf_chat", "yaam_file_preview_chat_sys", "yaam_html_chat_render_sys"}
    if len(parts) >= 2 and parts[-2] in servers and parts[-1] in ("show_html", "show_file"):
        return parts[-1]
    if len(parts) == 1 and parts[0] in ("show_html", "show_file"):
        return parts[0]
    return ""


def _is_chat_preview_tool(name):
    return bool(_chat_preview_action(name))


def _is_study_docs_tool(name):
    parts = [part.lower().replace("-", "_") for part in _PREVIEW_TOOL_PARTS.split(str(name or "").strip()) if part]
    return bool({"yaam_help_studying_docs", "bdnf_help_studying_docs"} & set(parts))


def _is_subagent_metadata_tool(name):
    parts = [part.lower().replace("-", "_") for part in _PREVIEW_TOOL_PARTS.split(str(name or "").strip()) if part]
    return bool({"yaam_subagent_name_sys", "bdnf_subagent_name_sys"} & set(parts)) or parts in (["report_subagent_name"], ["get_subagent_summaries"], ["resolve_subagent"])


def _chat_previews(payload, name, cwd, is_error=False):
    """Read only the explicit, versioned result of YAAM's preview tools.

    Claude can flatten MCP results into content blocks, serialize the complete
    CallToolResult as JSON text, or preserve structured_content. The same
    bounded unwrapping handles each shape without treating tool prose as files.
    File contents never enter the transcript or the next prompt here.
    """
    from engine.chat_isolation import is_path_readable
    from engine.chat_scope import attachment_path_is_authorized

    if not _is_chat_preview_tool(name) or is_error or not cwd:
        return []
    try:
        lexical_root = Path(os.path.abspath(cwd))
        project = lexical_root.resolve(strict=True)
        if not project.is_dir():
            return []
    except (OSError, ValueError, RuntimeError):
        return []
    previews, seen = [], set()
    remaining = 128

    def add(metadata):
        if not isinstance(metadata, dict) or type(metadata.get("version")) is not int or metadata["version"] != 1:
            return
        kind, raw = metadata.get("kind"), metadata.get("path")
        if kind not in ("html", "file") or _chat_preview_action(name) == "show_html" and kind != "html":
            return
        if not isinstance(raw, str) or not raw or len(raw) > 32768 or raw != raw.strip() or re.search(r"[\x00-\x1f\x7f-\x9f]", raw):
            return
        if raw.startswith(("//", "\\\\")) or os.name == "nt" and ":" in os.path.splitdrive(raw)[1]:
            return
        try:
            candidate = Path(raw)
            if not candidate.is_absolute():
                return
            candidate = Path(os.path.abspath(candidate))
            target = candidate.resolve(strict=True)
            inside_project = (target.is_relative_to(project) and
                              (candidate.is_relative_to(lexical_root) or candidate.is_relative_to(project)))
            attachment = (_chat_preview_action(name) == "show_file" and
                          attachment_path_is_authorized(candidate, resolved_path=target))
            if not inside_project and not attachment:
                return
            if not is_path_readable(target) or not target.is_file():
                return
            if kind == "html" and target.suffix.lower() not in (".html", ".htm"):
                return
        except (OSError, ValueError, RuntimeError):
            return
        key = (str(target), kind)
        if key not in seen:
            seen.add(key)
            # Keep an explicitly attached file's original path, including an
            # authorized alias. Resolving it here loses the path selected by
            # the user and prevents the viewer from rechecking that alias.
            # Project artifacts retain their established canonical paths.
            preview = (str(candidate if attachment else target), kind)
            # An explicit show_html title identifies a page the model may
            # replace later in the same answer; untitled pages never replace.
            from engine.chat_preview_mcp import HTML_DEFAULT_TITLE
            title = " ".join(metadata.get("title").split())[:160] if isinstance(metadata.get("title"), str) else ""
            if _chat_preview_action(name) == "show_html" and title and title != HTML_DEFAULT_TITLE:
                preview += (title,)
            previews.append(preview)

    def visit(value, depth=0):
        nonlocal remaining
        if depth > 12 or remaining <= 0 or len(previews) >= 16:
            return
        remaining -= 1
        if isinstance(value, str):
            # Only complete small JSON values, never markers quoted in prose,
            # fenced examples, unbounded HTML, or a loose local path.
            if len(value) > 262144:
                return
            source = value.strip()
            if source.startswith(("{", "[")):
                try:
                    visit(json.loads(source), depth + 1)
                except (ValueError, RecursionError):
                    pass
        elif isinstance(value, list):
            for item in value[:128]:
                visit(item, depth + 1)
        elif isinstance(value, dict):
            if value.get("is_error") or value.get("isError"):
                return
            for key in ("YAAM_chat_preview", "bdnf_chat_preview"):
                if key in value:
                    add(value[key])
                    break
            for key in ("structuredContent", "structured_content", "content", "text", "result", "tool_result", "output", "OkayOutput"):
                if key in value:
                    visit(value[key], depth + 1)

    visit(payload)
    return previews


def _chat_preview_marker(path, kind, replaces=None):
    if kind == "html":
        # "replaces" names the earlier page of this answer that show_html
        # replaced (same explicit title): engine.transcript hides that page.
        value = {"path": path, **({"replaces": replaces} if replaces else {})}
        return "\ue200visualize\ue202" + json.dumps(value, ensure_ascii=True) + "\ue201"
    return ':codex-file-citation{path=' + json.dumps(path, ensure_ascii=True) + ' purpose="output"}'


def _emit_chat_previews(transcript, state, previews):
    """Publish each preview once: (path, kind), or (path, kind, title) for a titled show_html page."""
    from engine.chat_isolation import is_path_readable

    if not transcript.render_media:
        return
    seen = state.setdefault("chat_previews", set())
    targets = state.setdefault("chat_preview_targets", set())
    titled = state.setdefault("chat_preview_titles", {})
    hub = state.get("subagents") if isinstance(state, dict) else None
    parent = getattr(hub, "parent_transcript", None) if hub is not None else None
    for path, kind, *title in previews:
        title = title[0] if title else ""
        if not is_path_readable(path):
            continue
        key = (path, kind)
        try:
            canonical = (str(Path(path).resolve()), kind)
        except (OSError, ValueError, RuntimeError):
            continue
        if key in seen or canonical in targets:
            continue
        seen.add(key)
        targets.add(canonical)
        transcript._image_files.add(path)
        transcript._image_files.add(canonical[0])
        # A model that corrects a page it already showed calls show_html
        # again with the same title: one page, its latest version, remains.
        marker = _chat_preview_marker(path, kind, titled.get(title) if title and kind == "html" else None)
        if title and kind == "html":
            titled[title] = path
        state.setdefault("chat_preview_markers", []).append(marker)
        transcript._flush_answer()
        if transcript.answers and not transcript.answers[-1].endswith("\n"):
            transcript.answer("\n\n")
        transcript.answer(marker + "\n\n")
        if parent is not None and parent is not transcript and parent.render_media:
            parent._flush_answer()
            if parent.answers and not parent.answers[-1].endswith("\n"):
                parent.answer("\n\n")
            parent.answer(marker + "\n\n")


def _tool_result(transcript, state, identity, name, payload, kwargs, is_error=False, parse_file_text=None, finished=True,
                 preserve_subagent_failure=False):
    stored = (state.get("tool_calls") or {}).get(identity) if identity else None
    name = _resolve_tool_name(name, payload, stored=stored)
    if parse_file_text is None:
        parse_file_text = not _is_shell_tool(name)
    detail = _tool_detail(payload, parse_text_json=parse_file_text)
    preview_tool = _is_chat_preview_tool(name)
    study_docs = _is_study_docs_tool(name)
    inspection_tool = _is_media_inspection_tool(name)
    previews = _chat_previews(payload, name, kwargs.get("cwd"), is_error) if transcript.render_media else []
    # Dedicated preview results must not bypass validation via generic image or
    # file extraction (including failed results and serialized MCP envelopes).
    # Study-docs rasters are for the model and the study window, not the chat.
    # Still hash them so a later assistant data-URI or Codex image item is dropped.
    if study_docs and transcript.render_media:
        for src in extract_images(payload, **kwargs):
            transcript.hide_image(src)
    # Only generation tools declare images through text. Inspection tools keep
    # even structured image blocks private to the model. Publishing the same
    # resource later through a preview tool or an answer remains possible.
    parse_image_text = parse_file_text and _is_image_tool(name)
    private_media = preview_tool or study_docs or inspection_tool or not transcript.render_media
    attachments = [] if private_media else _resolved_images_from_payload(payload, parse_text_json=parse_image_text, **kwargs)
    images = [src for src, _location in attachments]
    files = [] if private_media else extract_files(payload, parse_text_json=parse_file_text, **kwargs)
    fingerprint = (identity, is_error, finished, detail, tuple(images), tuple(files), tuple(previews))
    seen = state.setdefault("tool_results", set())
    if fingerprint in seen:
        return
    seen.add(fingerprint)
    # A final update repeating the progress already shown adds no block.
    view = fingerprint[:2] + fingerprint[3:]
    shown = state.setdefault("tool_results_shown", set())
    repeated = view in shown
    shown.add(view)
    from engine.subagents import is_spawn_tool

    hub = state.get("subagents") if isinstance(state, dict) else None
    if hub is not None and is_spawn_tool(name):
        from engine.subagents import is_background_spawn_result

        spawn = str(name or "").lower().replace("-", "_")
        short = spawn.rsplit(".", 1)[-1].rsplit("__", 1)[-1]
        background = not is_error and (
            is_background_spawn_result(payload, detail)
            or short in ("collabagenttoolcall", "collab_agent_tool_call")
        )
        if background:
            state.setdefault("background_spawns", set()).add(identity)
        if identity in state.get("background_spawns", ()) and not detail and not is_error:
            background = True
        if not hub.is_retired_spawn(identity):
            hub.complete(identity, failed=is_error, output=None if background or is_error else detail,
                         payload=payload, finished=finished and not background,
                         error=detail or "Tool execution failed." if is_error else None,
                         preserve_failure=preserve_subagent_failure)
    elif hub is not None and not is_error and finished and not _is_subagent_metadata_tool(name):
        # Reports and resolutions contain agentId to acknowledge metadata. That
        # ID does not turn the ACK (or a summaries response) into a child reply.
        hub.absorb_result(payload, detail)
    if repeated:
        return
    if detail:
        transcript.tool(f"Error · {name}" if is_error else f"Result · {name}", detail)
    elif is_error:
        transcript.tool(f"Error · {name}", "Tool execution failed.")
    _emit_images(transcript, attachments)
    _emit_files(transcript, files)
    _emit_chat_previews(transcript, state, previews)


def _grok_session_roots(cwd, extra_env, thread_id):
    if not cwd or not isinstance(thread_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", thread_id):
        return []
    roots = []
    for home in _grok_homes(extra_env):
        parent = home / "sessions" / _encoded_cwd(cwd)
        candidate = parent / thread_id
        try:
            if candidate.is_dir() and not candidate.is_symlink() and candidate.resolve().parent == parent.resolve():
                roots.append(candidate.resolve())
        except OSError:
            continue
    return roots


def _remember_grok_image_session(state, payload, cwd, extra_env):
    """Infer a missing session ID only from this image tool's explicit output.

    The directory must belong to this exact project. Never list sibling sessions
    or borrow a basename from another project to repair a missing image.
    """
    if not cwd:
        return
    refs = []
    _collect_image_refs(payload, refs)
    for ref in refs:
        text = ref[0] if isinstance(ref, tuple) else ref
        for candidate in _local_path_candidates(text):
            if not candidate.is_absolute() or not _is_image_path(candidate):
                continue
            try:
                if not candidate.is_file() or candidate.is_symlink():
                    continue
                resolved = candidate.resolve()
                for home in _grok_homes(extra_env):
                    parent = (home / "sessions" / _encoded_cwd(cwd)).resolve()
                    if not resolved.is_relative_to(parent):
                        continue
                    parts = resolved.relative_to(parent).parts
                    if len(parts) < 3 or parts[1] != "images":
                        continue
                    thread_id = parts[0]
                    if state.get("thread_id") and state["thread_id"] != thread_id:
                        continue
                    if not _grok_session_roots(cwd, extra_env, thread_id):
                        continue
                    state["thread_id"] = thread_id
                    return
            except (OSError, ValueError):
                continue


def _grok_media_kwargs(state, cwd, extra_env, extra_roots):
    return {
        "cwd": cwd,
        "extra_roots": [*_grok_session_roots(cwd, extra_env, state.get("thread_id")), *(extra_roots or [])],
        "extra_env": extra_env,
        "thread_id": state.get("thread_id"),
    }


_GROK_EXIT_LINE = re.compile(r"\Aexit: -?\d+\n?")
_TERMINAL_CODES = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]")


def _grok_restated_call(event):
    """Grok restates a call (title, input, its description as content) before running it."""
    if event.get("status") is not None or event.get("rawOutput") is not None:
        return False
    raw = event.get("rawInput")
    description = raw.get("description") if isinstance(raw, dict) else None
    return isinstance(description, str) and _mcp_output(event.get("content")) == description


def _grok_shell_output(payload):
    """Grok's command result as (text the model read, non-zero exit), not terminal bytes."""
    if not isinstance(payload, dict) or not isinstance(payload.get("output"), list) or "exit_code" not in payload:
        return None
    text = payload.get("output_for_prompt")
    if isinstance(text, str):
        text = _GROK_EXIT_LINE.sub("", text, count=1)
    else:
        try:
            text = _TERMINAL_CODES.sub("", bytes(payload["output"]).decode("utf-8", "replace"))
        except (TypeError, ValueError):
            return None
    code = payload.get("exit_code")
    failed = isinstance(code, int) and not isinstance(code, bool) and code != 0
    if failed:
        text = f"{text.rstrip()}\n\nExit code: {code}".lstrip()
    return text, failed


def apply_grok_event(transcript, event, cwd=None, extra_env=None, extra_roots=None, state=None):
    if not isinstance(event, dict):
        return
    if state is None:
        state = getattr(transcript, "_grok_state", None)
        if state is None:
            state = transcript._grok_state = {}
    # Grok streaming-json uses flat events; ACP/session logs wrap the same
    # updates and identify the session in params.sessionId.
    params = event.get("params")
    if event.get("method") in ("session/update", "_x.ai/session/update", "_x.ai/session_notification") and isinstance(params, dict) and isinstance(params.get("update"), dict):
        event = {**params["update"], "sessionId": params.get("sessionId")}
        kind = event.get("sessionUpdate")
        if kind in ("agent_message_chunk", "agent_thought_chunk"):
            content = event.get("content") or {}
            event = {**event, "type": "text" if kind == "agent_message_chunk" else "thought", "data": content.get("text", "") if isinstance(content, dict) else ""}
        else:
            event["type"] = kind
    kind = event.get("type") or event.get("sessionUpdate")
    if str(kind or "").strip().lower().startswith("hook_"):
        # Hook lifecycle telemetry names the tool and session but contains no
        # tool result or assistant message. Filter it before child routing and
        # _tool_result: its generic fallback can otherwise absorb the JSON as
        # the child's official answer and even create a phantom child.
        return
    session_id = str(event.get("sessionId") or event.get("session_id") or "")
    parent_id = str(state.get("thread_id") or "")
    hub = state.get("subagents")
    if kind in ("subagent_spawned", "subagent_progress", "subagent_finished") and hub is not None:
        # Grok's ACP extension names the owning session in the envelope and
        # the child in snake_case fields. These are lifecycle events, unlike
        # the status of the tool call which merely launches background work.
        ident = str(event.get("subagent_id") or event.get("child_session_id") or "")
        owner = str(event.get("parent_session_id") or session_id or "")
        if not ident or ident == parent_id or owner and owner != parent_id and owner not in hub.sessions:
            return
        child = hub.sessions.get(ident)
        native_id = str(event.get("child_session_id") or "")
        if kind == "subagent_spawned" and event.get("resumed_from"):
            resumed = hub.sessions.get(str(event["resumed_from"]))
            if resumed is not None:
                child = hub.alias(resumed.id, ident) or resumed
        if child is None and native_id:
            child = hub.sessions.get(native_id)
        if child is None:
            if kind != "subagent_spawned":
                return
            child = hub.ensure(ident, title=str(event.get("description") or ""),
                               kind=str(event.get("subagent_type") or ""))
        child = hub.alias(child.id, ident) or child
        if native_id:
            child = hub.alias(child.id, native_id) or child
        runs = getattr(child, "grok_native_runs", set())
        active = getattr(child, "grok_active_native_run", None)
        if kind == "subagent_spawned":
            if ident in runs and active != ident:
                return  # A replay of an older run cannot replace its resume.
            child.grok_native_runs = runs | {ident}
            child.grok_active_native_run = ident
            if child.status != "running":
                # Lifecycle can precede (or replace) the spawn tool stream.
                # Preserve the snapshot but never expose the old result as
                # completion of the newly observed native run.
                child.result_answer_offset = len(child.transcript.answer_text())
                child.result_transcript_offset = len(child.transcript.text())
                child.status, child.native_failure = "running", False
                child.failure_reason = child.result_summary = ""
                child.resolution_reset = bool(child.resolution) or child.resolution_reset
                child.resolution = None
                if hub.name_bridge:
                    hub.name_bridge.clear_result_for(child)
        elif active and ident != active:
            return  # Retain old IDs as access aliases, not current run state.
        if kind == "subagent_finished":
            status = str(event.get("status") or "").lower()
            error = event.get("error")
            if status in ("cancelled", "canceled", "interrupted", "stopped") and not error:
                hub.stop(child.id)
            else:
                failed = bool(error) or status in ("failed", "error")
                hub.complete(child.id, failed=failed, payload=event, error=error or (status if failed else None))
        else:
            hub.emit(session=child, force=True)
        return
    child_session = bool(session_id and parent_id and session_id != parent_id)
    if child_session:
        from engine.subagents import active_transcript

        transcript = active_transcript(transcript, state, session_id)
        if hub is not None and session_id in hub.sessions:
            hub.sessions[session_id].feed_context("grok", event)
    if kind == "ImageGen":
        kind = "image_generation"
    kind_key = str(kind or "").strip().lower()
    thread = event.get("thread_id") or event.get("threadId") or event.get("session_id") or event.get("sessionId")
    if (
        not child_session
        and not parent_id
        and isinstance(thread, str)
        and re.fullmatch(r"[A-Za-z0-9_-]{1,200}", thread)
    ):
        state["thread_id"] = thread
    kwargs = _grok_media_kwargs(state, cwd, extra_env, extra_roots) if transcript.render_media else {}
    transcript.media_context = kwargs
    if kind_key in ("thought", "thinking"):
        payload = event.get("data")
        if payload is None:
            payload = event.get("text")
        transcript.thinking(_dump(payload))
        return
    if kind_key == "text":
        payload = event.get("data")
        if payload is None:
            payload = event.get("text")
        data = _dump(payload)
        transcript.answer(data)
        _emit_payload_media(transcript, data, kwargs)
        return
    identity = str(event.get("toolCallId") or event.get("tool_call_id") or event.get("id") or "")
    metadata = event.get("_meta") or {}
    tool_metadata = metadata.get("x.ai/tool", {}) if isinstance(metadata, dict) else {}
    tool_name = tool_metadata.get("name") if isinstance(tool_metadata, dict) else None
    name = event.get("tool_name") or event.get("toolName") or tool_name or event.get("title") or event.get("kind") or "Tool"
    if name in ("MCP", "mcp", "Result"):
        name = event.get("tool_name") or event.get("toolName") or state.get("tool_calls", {}).get(identity) or "Tool"
    if kind == "MCP" or (kind not in ("tool_call", "tool_call_update", "plan", "error") and event.get("tool_name")):
        if transcript.render_media and _is_image_tool(name):
            _mark_generated_media(state, event, cwd)
            _remember_grok_image_session(state, event, cwd, extra_env)
            kwargs.update(_grok_media_kwargs(state, cwd, extra_env, extra_roots))
        _tool_result(transcript, state, identity or name, name, event, kwargs, bool(event.get("is_error")), parse_file_text=True)
        return
    if kind == "tool_call":
        payload = _first_value(event, "rawInput", "content")
        if not child_session:
            from engine.native_subagent_control import observe_native_tool_call
            observe_native_tool_call(state, identity, name, payload)
        if event.get("kind") == "execute":
            state.setdefault("shell_tool_calls", set()).add(identity)
        _tool_call(transcript, state, identity or (name, _dump(payload)), name, payload, cwd)
        return
    if kind == "tool_call_update":
        if _grok_restated_call(event):
            return
        payload = _first_value(event, "rawOutput", "content")
        shell, exit_failed = _grok_shell_output(payload), False
        if shell is not None:
            if event.get("status") in ("pending", "in_progress"):
                # Partial terminal output: the final update carries all of it.
                return
            payload, exit_failed = shell
        name = event.get("toolName") or event.get("tool_name") or tool_name or state.get("tool_calls", {}).get(identity) or name
        if transcript.render_media and _is_image_tool(name):
            _mark_generated_media(state, event, cwd)
            _mark_generated_media(state, payload, cwd)
            _remember_grok_image_session(state, payload, cwd, extra_env)
            kwargs.update(_grok_media_kwargs(state, cwd, extra_env, extra_roots))
        failed = event.get("status") == "failed" or bool(event.get("is_error")) or exit_failed
        # ACP tool progress can contain no output, or only the current title.
        # Completing a spawn here makes a live child look idle to the host.
        finished = event.get("status") not in ("pending", "in_progress") and (payload is not None or failed)
        _tool_result(transcript, state, identity or name, name, payload, kwargs, failed,
                     parse_file_text=False if event.get("kind") == "execute" or identity in state.get("shell_tool_calls", set()) else None,
                     finished=finished)
        if not child_session:
            from engine.native_subagent_control import monitor_native_tool_result
            monitor_native_tool_result(state, identity, payload, is_error=failed, finished=finished)
        if transcript.render_media and _is_image_tool(name):
            attach_generated_media(transcript, cwd=cwd, extra_env=extra_env, state=state, extra_roots=extra_roots)
        return
    if kind in _IMAGE_ITEM_TYPES or kind in _OTHER_MEDIA_ITEM_TYPES:
        if kind in ("image_view", "input_image"):
            return
        if not transcript.render_media:
            return
        _mark_generated_media(state, event, cwd)
        _remember_grok_image_session(state, event, cwd, extra_env)
        kwargs.update(_grok_media_kwargs(state, cwd, extra_env, extra_roots))
        _emit_payload_media(transcript, event, kwargs)
        attach_generated_media(transcript, cwd=cwd, extra_env=extra_env, state=state, extra_roots=extra_roots)
        return
    if kind == "plan":
        lines = []
        for item in event.get("entries") or []:
            lines.append(f"- {item.get('content') or item.get('title') or _dump(item)}" if isinstance(item, dict) else f"- {item}")
        if lines:
            detail = "\n".join(lines)
            if detail != state.get("plan"):
                state["plan"] = detail
                transcript.tool("Plan", detail)
        return
    if kind == "error":
        error = event.get("message") or event.get("error") or event
        _emit_cli_error(transcript, error)
        hub = state.get("subagents")
        if child_session and hub is not None:
            hub.complete(session_id, failed=True, error=error)


def apply_claude_event(transcript, event, state, cwd=None, extra_env=None, extra_roots=None):
    if not isinstance(event, dict):
        return
    kind = event.get("type")
    parent = str(event.get("parent_tool_use_id") or "")
    from engine.subagents import claude_task_event, heartbeat_base, is_spawn_tool, spawn_fields
    parent = heartbeat_base(parent) or parent

    if parent and state.get("subagents") is not None and parent in state["subagents"].sessions:
        state["subagents"].sessions[parent].feed_context(state.get("native_context_provider", "claude"), event)

    if claude_task_event(state, event):
        return
    # Progress/transport envelopes without task metadata are not child output.
    # Their parent_tool_use_id alone must not manufacture an empty child that
    # will later appear failed merely because the root turn ended.
    if kind not in ("stream_event", "assistant", "user", "result", "error"):
        return
    hub = state.get("subagents")
    if parent and hub is not None:
        if hub.parent_transcript is None:
            hub.parent_transcript = transcript
        fields = spawn_fields("Agent", {"description": event.get("task_description"),
                                       "subagent_type": event.get("subagent_type")})
        # parent_tool_use_id is an exact relationship, never an arrival-order
        # hint. Correlating an unseen ID with the latest spawn merges siblings.
        child = hub.ensure(parent, title=fields["title"], kind=fields["type"],
                           title_source=fields["title_source"], correlate_spawn=False)
        transcript = child.transcript
    kwargs = {
        "cwd": cwd, "extra_roots": extra_roots, "extra_env": extra_env,
        "thread_id": state.get("thread_id"),
    }
    transcript.media_context = kwargs
    streams = state.setdefault("claude_streams", {})
    messages = state.setdefault("claude_messages", {})
    stream = streams.setdefault(parent, {"blocks": {}, "id": None, "consumed": False})

    def spawn_metadata(block):
        # A complete input can arrive in the start event or the last JSON
        # delta, before the assistant/tool-result envelope. Publish its task
        # immediately without waiting for the child to produce output, and
        # without treating a partial JSON string as a human-readable title.
        if hub is None or not block.get("id") or not is_spawn_tool(block.get("name")):
            return
        payload = block.get("input")
        if isinstance(payload, dict) and payload:
            hub.spawn(block["id"], block["name"], payload, preserve_status=True)

    def tool(block, index):
        identity = block.get("id") or (parent, stream.get("id"), index)
        if not parent:
            from engine.native_subagent_control import observe_native_tool_call
            observe_native_tool_call(state, identity, block.get("name"), block.get("input"))
        position = next((key for key, value in stream["blocks"].items()
                         if block.get("id") and value.get("id") == block["id"]), None)
        if position is None:
            position = index if not stream["blocks"].get(index) else max(stream["blocks"], default=-1) + 1
            stream["blocks"][position] = {key: block[key] for key in ("type", "id", "name") if key in block}
        tool_ids = stream.setdefault("snapshot_tool_ids", set())
        if identity not in tool_ids:
            tool_ids.add(identity)
            stream["snapshot_tool_epoch"] = stream.get("snapshot_tool_epoch", 0) + 1
        _tool_call(transcript, state, identity, block.get("name") or "Tool", block.get("input"), cwd)

    if kind == "stream_event":
        inner = event.get("event") or {}
        itype = inner.get("type")
        if itype == "message_start":
            message = inner.get("message") or {}
            stream = {"blocks": {}, "id": message.get("id"), "consumed": False}
            streams[parent] = stream
            if stream["id"]:
                messages[(parent, stream["id"])] = stream
            _begin_answer_message(transcript, state, (parent, stream["id"] or len(messages)))
            if not parent:
                state["claude_last_answer"] = ""
                state["claude_last_stream"] = stream
            return
        index = inner.get("index", 0)
        block = stream["blocks"].setdefault(index, {})
        if itype in ("content_block_start", "content_block_delta"):
            stream["last_block_index"] = index
            block["snapshot_pending"] = True
        if itype == "content_block_start":
            initial = inner.get("content_block") or {}
            block.update(initial)
            btype = block.get("type")
            if btype in ("text", "thinking"):
                initial_text = block.pop(btype, "")
                _snapshot_text(transcript, block, btype, initial_text)
            elif btype in ("tool_use", "server_tool_use"):
                block["input_json"] = ""
                spawn_metadata(block)
            else:
                _emit_payload_media(transcript, initial, kwargs)
        elif itype == "content_block_delta":
            delta = inner.get("delta") or {}
            dtype = delta.get("type")
            if dtype in ("text_delta", "thinking_delta"):
                field = "thinking" if dtype == "thinking_delta" else "text"
                value = delta.get(field) or ""
                if isinstance(value, str):
                    block.setdefault(f"{field}_chunks", []).append(value)
                    if field == "thinking":
                        transcript.thinking(value)
                    else:
                        transcript.answer(value)
            elif dtype == "input_json_delta":
                block["input_json"] = block.get("input_json", "") + (delta.get("partial_json") or "")
                if (hub is not None and is_spawn_tool(block.get("name"))
                        and block["input_json"].rstrip().endswith("}")):
                    try:
                        payload = json.loads(block["input_json"])
                    except json.JSONDecodeError:
                        pass
                    else:
                        block["input"] = payload
                        spawn_metadata(block)
        elif itype == "content_block_stop" and block.get("type") in ("tool_use", "server_tool_use"):
            if block.get("input_json"):
                try:
                    block["input"] = json.loads(block["input_json"])
                except json.JSONDecodeError:
                    block["input"] = block["input_json"]
            tool(block, index)
        if not parent:
            state["claude_last_stream"] = stream
        return
    if kind == "assistant":
        message = event.get("message") or {}
        message_id = message.get("id") or event.get("uuid")
        key = (parent, message_id)
        if message_id and key in messages:
            stream = messages[key]
        elif message_id and stream.get("id") not in (None, message_id) or stream.get("consumed"):
            stream = {"blocks": {}, "id": message_id, "consumed": False}
        consumed = stream.get("consumed")
        if message_id:
            messages[key] = stream
        boundary = key if message_id else (parent, id(stream))
        if any(b.get("text") or b.get("thinking") or b.get("text_chunks") or b.get("thinking_chunks") for b in stream["blocks"].values()):
            state.setdefault("answer_messages", set()).add(boundary)
        else:
            _begin_answer_message(transcript, state, boundary)
        content = message.get("content") or []
        seen_snapshots = stream.setdefault("snapshots", set())
        for index, block in enumerate(content):
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype in ("tool_use", "server_tool_use"):
                # Claude emits one assistant envelope per completed block, all
                # sharing the API message.id. Do not discard subsequent tools
                # (or their full arguments) after consuming the first block.
                tool(block, index)
                continue  # Tool arguments are model inputs, not publications.
            snapshot_key = (("position", index) if len(content) != 1 else
                            ("uuid", event["uuid"]) if event.get("uuid") else
                            ("single", stream.get("snapshot_tool_epoch", 0), stream.get("last_block_index")))
            fingerprint = (snapshot_key, _dump(block))
            if fingerprint in seen_snapshots:
                continue
            seen_snapshots.add(fingerprint)
            old = stream["blocks"].get(index, {})
            if btype in ("thinking", "text"):
                # A single-block envelope still corresponds to its native
                # stream index, which need not be zero (e.g. text after tools).
                candidates = [(position, candidate) for position, candidate in stream["blocks"].items()
                              if (candidate.get("type") == btype or candidate.get(btype)
                                  or candidate.get(f"{btype}_chunks"))
                              and (candidate.get("snapshot_pending") or not candidate.get("snapshot_key")
                                   or candidate.get("snapshot_key") == snapshot_key)]
                value = block.get(btype) or ""
                matching = [(position, candidate) for position, candidate in candidates
                            if (_block_text(candidate, btype) or "")
                            and value.startswith(_block_text(candidate, btype))]
                matched = max(matching, key=lambda item: (len(_block_text(item[1], btype)), item[0]), default=None)
                if len(content) == 1 and matched is not None:
                    index, old = matched
                elif len(content) == 1 and consumed:
                    index = max(stream["blocks"], default=-1) + 1
                    old = {}
                stream["blocks"].setdefault(index, old)
                old.setdefault("type", btype)
                old["snapshot_key"] = snapshot_key
                old["snapshot_pending"] = False
                _snapshot_text(transcript, old, btype, block.get(btype) or "")
                if btype == "thinking":
                    continue
            _emit_payload_media(transcript, block, kwargs)
        stream["consumed"] = True
        streams[parent] = stream
        if not parent:
            state["claude_last_answer"] = _stream_answer(stream)
            state["claude_last_stream"] = stream
        return
    if kind == "user":
        message = event.get("message") or {}
        blocks = message.get("content") or []
        result_count = sum(isinstance(block, dict) and block.get("type") == "tool_result" for block in blocks)
        for index, block in enumerate(blocks):
            if not isinstance(block, dict) or block.get("type") != "tool_result":
                continue
            identity = block.get("tool_use_id") or (event.get("uuid"), index)
            name = state.get("tool_calls", {}).get(identity) or "Tool"
            content = block.get("content")
            structured = event.get("tool_use_result") if result_count == 1 else None
            if (name == "Tool" and hub is not None and identity in hub.sessions
                    and isinstance(structured, dict) and structured.get("agentId")
                    and structured.get("status") in ("completed", "async_launched")
                    and isinstance(structured.get("prompt"), str)):
                # A native task_started can arrive without its assistant block
                # when resuming a stream. Recover only a known child whose
                # structured result matches the SDK AgentOutput contract.
                name = "Agent"
                state.setdefault("tool_calls", {})[identity] = name
            if isinstance(structured, dict) and is_spawn_tool(name):
                # This is the SDK AgentOutput, not model prose. It explicitly
                # distinguishes a launch receipt from the completed report.
                fields = spawn_fields(name, structured)
                if hub is not None:
                    hub.ensure(identity, title=fields["title"], kind=fields["type"], prompt=fields["input"],
                               title_source=fields["title_source"], correlate_spawn=False)
                content = structured
            if _is_image_tool(name):
                _mark_generated_media(state, content, cwd)
            payload = block if _is_chat_preview_tool(name) else content
            _tool_result(transcript, state, identity, name, payload, kwargs, bool(block.get("is_error")),
                         preserve_subagent_failure=True)
            if not parent:
                from engine.native_subagent_control import monitor_native_tool_result
                monitor_native_tool_result(state, identity, structured if structured is not None else content,
                                           is_error=bool(block.get("is_error")))
        return
    if kind == "result":
        if event.get("is_error"):
            error = event.get("result") or event.get("error") or event.get("errors") or "Execution failed."
            _emit_cli_error(transcript, error)
            hub = state.get("subagents")
            if parent and hub is not None:
                hub.complete(parent, failed=True, error=error)
        else:
            result = event.get("result")
            if not result and event.get("structured_output") is not None:
                result = _dump(event["structured_output"])
            hub = state.get("subagents")
            if parent and hub is not None:
                hub.complete(parent, output=result, preserve_failure=True)
            elif isinstance(result, str) and result:
                last_stream = state.get("claude_last_stream")
                last = _stream_answer(last_stream) if last_stream is not None else state.get("claude_last_answer") or ""
                if result != last:
                    _snapshot_text(transcript, {"text": last}, "text", result)
                    state["claude_last_answer"] = result
                    state.pop("claude_last_stream", None)
        attach_generated_media(transcript, cwd=cwd, extra_env=extra_env, state=state, extra_roots=extra_roots)
    elif kind == "error":
        error = event.get("message") or event.get("error") or event
        _emit_cli_error(transcript, error)
        hub = state.get("subagents")
        if parent and hub is not None:
            hub.complete(parent, failed=True, error=error)


def apply_codex_event(transcript, event, state, cwd=None, extra_env=None, extra_roots=None):
    if not isinstance(event, dict):
        return
    kind = event.get("type")
    if kind == "thread.started":
        state["thread_id"] = event.get("thread_id") or event.get("threadId") or state.get("thread_id")
        state["codex_thread_id"] = state.get("thread_id")
        return
    if kind in ("error", "turn.failed"):
        error = event.get("error")
        transcript.log(_dump(event.get("message") or (error.get("message") if isinstance(error, dict) else error) or event))
        return
    if kind not in ("item.started", "item.updated", "item.completed"):
        return
    item = event.get("item") or {}
    if not isinstance(item, dict):
        return
    item_type = item.get("type") or ""
    if item_type in ("subAgentActivity", "sub_agent_activity"):
        hub = state.get("subagents")
        if hub is not None:
            hub.native_activity(item, parent_thread_id=state.get("codex_thread_id") or state.get("thread_id"))
        return
    identity = item.get("id") or (item_type, _dump(item))
    kwargs = {
        "cwd": cwd, "extra_roots": extra_roots, "extra_env": extra_env,
        "thread_id": state.get("thread_id"),
    }
    transcript.media_context = kwargs
    snapshots = state.setdefault("codex_items", {})
    previous = snapshots.setdefault(identity, {})
    if previous.get("completed"):
        return
    if kind == "item.completed":
        previous["completed"] = True
    if item_type in ("reasoning", "agent_message", "assistant_message"):
        if item_type == "reasoning":
            _snapshot_text(transcript, previous, "thinking", item.get("text") or "")
        else:
            _begin_answer_message(transcript, state, ("codex", identity))
            if item.get("phase"):
                transcript._context_answer_is_commentary = item["phase"] == "commentary"
            _snapshot_text(transcript, previous, "text", item.get("text") or "")
            if kind == "item.completed":
                if state.get("hide_study_images"):
                    for src in extract_images(item, **kwargs):
                        transcript.hide_image(src)
                else:
                    _emit_payload_media(transcript, item, kwargs)
        return
    if item_type in _IMAGE_ITEM_TYPES or item_type in _OTHER_MEDIA_ITEM_TYPES:
        if item_type in ("image_view", "input_image"):
            if item.get("path"):
                transcript.tool("View image", item["path"])
            return
        if state.get("hide_study_images") and item_type in _IMAGE_ITEM_TYPES:
            for src in extract_images(item, **kwargs):
                transcript.hide_image(src)
            return
        _mark_generated_media(state, item, cwd)
        _emit_payload_media(transcript, item, kwargs)
        if kind == "item.completed":
            attach_generated_media(transcript, cwd=cwd, extra_env=extra_env, state=state, extra_roots=extra_roots)
        return
    if item_type == "command_execution":
        _tool_call(transcript, state, identity, "Shell", item.get("command") or "", cwd)
        if kind == "item.completed":
            output = item.get("aggregated_output") or ""
            failed = item.get("status") == "failed" or item.get("exit_code") not in (None, 0)
            if failed and item.get("exit_code") is not None:
                output += f"\nExit code: {item['exit_code']}"
            _tool_result(transcript, state, identity, "Shell", output, kwargs, failed, parse_file_text=False)
        return
    if item_type == "file_change":
        if kind != "item.completed":
            return
        lines = []
        for change in item.get("changes") or []:
            if isinstance(change, dict):
                path = change.get("path") or change.get("name") or ""
                action = change.get("kind") or change.get("type") or ""
                lines.append(f"{action} {path}".strip())
            else:
                lines.append(str(change))
        if lines:
            transcript.tool("Files", "\n".join(lines))
        if item.get("status") == "failed":
            transcript.tool("Error · Files", _dump(item.get("error") or "File changes failed."))
        _emit_payload_media(transcript, item, kwargs)
        return
    if item_type in ("mcp_tool_call", "dynamic_tool_call", "function_call", "custom_tool_call", "tool_call"):
        name = item.get("tool") or item.get("name") or "MCP"
        server = item.get("server")
        label = f"{server} · {name}" if server else name
        _tool_call(transcript, state, identity, label, _first_value(item, "arguments", "input"), cwd)
        if _is_image_tool(name):
            _mark_generated_media(state, item, cwd)
        if kind == "item.completed":
            result = _first_value(item, "result", "output")
            error = item.get("error")
            failed = bool(error) or item.get("status") == "failed"
            if error:
                _tool_result(transcript, state, (identity, "error"), label, error, kwargs, True, parse_file_text=True if item_type == "mcp_tool_call" else None)
            if result is not None or not error and failed:
                _tool_result(transcript, state, identity, label, result, kwargs, failed, parse_file_text=True if item_type == "mcp_tool_call" else None)
        return
    if item_type == "web_search":
        _codex_web_search(transcript, previous, item, kind == "item.completed")
        return
    if item_type == "todo_list":
        lines = []
        for todo in item.get("items") or []:
            if isinstance(todo, dict):
                mark = "x" if todo.get("completed") else " "
                lines.append(f"- [{mark}] {todo.get('text') or todo.get('content') or ''}")
            else:
                lines.append(f"- {todo}")
        detail = "\n".join(lines)
        if detail and detail != previous.get("plan"):
            previous["plan"] = detail
            transcript.tool("Plan", detail)
    elif item_type == "error":
        transcript.log(_dump(item.get("message") or item))
