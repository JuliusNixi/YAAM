"""Exact excerpt capability; never a grant to a source chat or its files."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat

MAX_SOURCE = 16 * 1024 * 1024
MAX_TEXT = 1024 * 1024
MAX_DESCRIPTOR = 16384
MAX_PAGE = 8000
FIELDS = ("content", "answerText", "contextAnswer", "promptText")
_SPACE = re.compile(r"[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+\Z")


def utf16(value):
    return value.encode("utf-16-le", errors="surrogatepass")


def normalize(value):
    if (not isinstance(value, dict) or type(value.get("version")) is not int or value["version"] != 1
            or not isinstance(value.get("chatId"), str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", value["chatId"])
            or not isinstance(value.get("messageId"), str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,200}", value["messageId"])
            or value.get("field") not in FIELDS or not isinstance(value.get("digest"), str)
            or not re.fullmatch(r"sha256:[0-9a-f]{64}", value["digest"])
            or not isinstance(value.get("parts"), list) or not 0 < len(value["parts"]) <= 1024):
        return None
    parts, end, length, separators = [], -1, 0, 0
    for part in value["parts"]:
        if not isinstance(part, dict):
            return None
        if "separator" in part:
            separator = part["separator"]
            if ("start" in part or "end" in part or not isinstance(separator, str) or not _SPACE.fullmatch(separator)
                    or len(utf16(separator)) // 2 > 256 or (parts and "separator" in parts[-1])):
                return None
            size = len(utf16(separator)) // 2
            length += size
            separators += size
            parts.append({"separator": separator})
        else:
            start, stop = part.get("start"), part.get("end")
            if type(start) is not int or type(stop) is not int or start < 0 or stop <= start or start < end or stop > MAX_SOURCE:
                return None
            length += stop - start
            if parts and parts[-1].get("end") == start:
                parts[-1]["end"] = stop
            else:
                parts.append({"start": start, "end": stop})
            end = stop
        if length > MAX_TEXT or separators > 4096:
            return None
    if end < 0:
        return None
    result = {"version": 1, "chatId": value["chatId"], "messageId": value["messageId"],
              "field": value["field"], "parts": parts, "digest": value["digest"]}
    size = len(utf16(json.dumps(result, ensure_ascii=False, separators=(",", ":")))) // 2
    return result if size <= MAX_DESCRIPTOR else None


def resolve(ref, chat):
    ref = normalize(ref)
    if not ref or not isinstance(chat, dict) or chat.get("id") != ref["chatId"]:
        return None
    if ref["messageId"] in (chat.get("deletedMessageIds") or []):
        return None
    messages = chat.get("messages")
    found = [item for item in messages if isinstance(item, dict) and item.get("id") == ref["messageId"]] if isinstance(messages, list) else []
    if len(found) != 1 or found[0].get("role") not in ("user", "assistant") or found[0].get("deleted") is True:
        return None
    source = found[0].get(ref["field"])
    if not isinstance(source, str):
        return None
    encoded = utf16(source)
    if len(encoded) // 2 > MAX_SOURCE:
        return None
    chunks = []
    for part in ref["parts"]:
        if "separator" in part:
            chunks.append(utf16(part["separator"]))
        else:
            if part["end"] * 2 > len(encoded):
                return None
            chunks.append(encoded[part["start"] * 2:part["end"] * 2])
    text = b"".join(chunks)
    if "sha256:" + hashlib.sha256(text).hexdigest() != ref["digest"]:
        return None
    return text.decode("utf-16-le", errors="surrogatepass")


def _read_chat(root, identity):
    """Read the named transcript without following a redirected namespace."""
    from engine.project_layout import chat_file
    path = chat_file(root, identity)
    if path.resolve() != path:
        raise ValueError("The quote source cannot be a symbolic link.")
    try:
        handle = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    except FileNotFoundError as error:
        raise ValueError("The quote conversation is no longer available.") from error
    with os.fdopen(handle, "r", encoding="utf-8") as source:
        opened, current = os.fstat(source.fileno()), path.stat(follow_symlinks=False)
        if not stat.S_ISREG(opened.st_mode) or (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino) or path.resolve() != path:
            raise ValueError("The quote source changed while opening it.")
        chat = json.load(source)
    if not isinstance(chat, dict) or chat.get("id", identity) != identity:
        raise ValueError("Invalid quote conversation.")
    return {**chat, "id": identity}


def registered_quotes(chat):
    """Only explicit quote slots, never arbitrary nested objects or model text."""
    messages = chat.get("messages", [])
    slots = [item for item in messages if isinstance(item, dict) and item.get("role") == "user"] if isinstance(messages, list) else []
    state = chat.get("composerState")
    if isinstance(state, dict) and isinstance(state.get("queue"), dict):
        pending = state["queue"].get("pending", [])
        slots += [item for item in pending if isinstance(item, dict)] if isinstance(pending, list) else []
    for slot in slots:
        for value in slot.get("quotes", []) if isinstance(slot.get("quotes"), list) else []:
            ref = normalize(value)
            if ref:
                yield ref
    compaction = chat.get("compaction")
    refs = compaction.get("references", {}) if isinstance(compaction, dict) else {}
    for value in refs.get("quotes", []) if isinstance(refs, dict) and isinstance(refs.get("quotes"), list) else []:
        ref = normalize(value)
        if ref:
            yield ref


def read_quote(scope, ref, offset=0, limit=MAX_PAGE):
    ref = normalize(ref)
    if not ref:
        raise ValueError("Invalid quote descriptor.")
    if scope.get("subagent_parent_chat_id") and ref["chatId"] != scope["chat_id"] and (
            ref["chatId"] == scope["subagent_parent_chat_id"] or ref["chatId"].startswith("subchat-")
            or ref["chatId"] not in scope.get("read_chat_ids", [])):
        raise ValueError("This source is not authorized for the subagent.")
    if type(offset) is not int or offset < 0 or type(limit) is not int or limit < 1:
        raise ValueError("Use a nonnegative UTF-16 offset and a positive limit.")
    own = _read_chat(Path(scope["root"]), scope["chat_id"])
    registered = any(item == ref for item in registered_quotes(own))
    # The host parsed only Current user message JSON, never tool-written
    # descriptors. A deletion changes this generation, revoking unsaved turns.
    transient = (ref in scope.get("allowedQuotes", []) and scope.get("quoteGeneration", "") == own.get("subagentDeletionVersion", "")
                 and scope.get("quoteHistoryGeneration", "") == own.get("messageDeletionVersion", ""))
    if not registered and not transient:
        raise ValueError("This exact quote is not authorized in the current conversation.")
    source = own if ref["chatId"] == scope["chat_id"] else _read_chat(Path(scope["root"]), ref["chatId"])
    text = resolve(ref, source)
    if text is None:
        raise ValueError("The quoted message is missing or its text changed; the quote is unavailable.")
    encoded = utf16(text)
    total = len(encoded) // 2
    if offset > total:
        raise ValueError("Quote offset is past the end.")
    def unit(index):
        return int.from_bytes(encoded[index * 2:index * 2 + 2], "little")
    if 0 < offset < total and 0xD800 <= unit(offset - 1) <= 0xDBFF and 0xDC00 <= unit(offset) <= 0xDFFF:
        raise ValueError("Quote offset splits a UTF-16 surrogate pair.")
    end = min(total, offset + min(limit, MAX_PAGE))
    if end < total and 0xD800 <= unit(end - 1) <= 0xDBFF and 0xDC00 <= unit(end) <= 0xDFFF:
        end -= 1
    if end == offset and offset < total:
        raise ValueError("The limit is too small for the next character.")
    return {"ref": ref, "text": encoded[offset * 2:end * 2].decode("utf-16-le", errors="surrogatepass"),
            "offset": offset, "totalChars": total, "nextOffset": end if end < total else None}
