"""Durable direct ownership and bounded history reads for the chat management MCP."""
import json
import os
import re
import stat
import unicodedata
from pathlib import Path

from engine.chat_archive_paths import metadata_dir
from engine.project_layout import CHAT_ID
from engine.storage_io import atomic_json, exclusive_lock

FILE_NAME = ".chat-management.json"
FOLDER_ID = re.compile(r"folder-[0-9a-f]{16}")


def _directory(directory):
    folder = Path(directory).absolute()
    if folder.is_symlink() or folder.parent.is_symlink():
        raise ValueError("Unsafe chats folder.")
    return folder


def _json_file(path):
    if path.is_symlink():
        raise ValueError("Unsafe chat management file.")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), encoding="utf-8") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Unsafe chat management file.")
        return json.load(stream)


def _raw_ownership(directory):
    try:
        data = _json_file(metadata_dir(_directory(directory)) / FILE_NAME)
    except FileNotFoundError:
        return {"version": 1, "chats": {}, "folders": {}}
    if (not isinstance(data, dict) or type(data.get("version")) is not int or data["version"] != 1
            or not all(isinstance(data.get(key), dict) for key in ("chats", "folders"))):
        raise ValueError("Invalid chat ownership.")
    return data


def ownership(directory):
    """Expose active creation rights while preserving the original creator boundary."""
    ledger = _raw_ownership(directory)
    from engine.chat_archive_paths import is_project_store
    directory = Path(directory).absolute()
    if is_project_store(directory):
        from engine.chat_rewind_permissions import exclusions
        hidden = {}
        for kind in ("chats", "folders"):
            for identity, item in ledger[kind].items():
                actor = item.get("creatorChatId") if isinstance(item, dict) else None
                if not actor:
                    continue
                if actor not in hidden:
                    records = exclusions(directory.parent.parent, actor).get("ownership", [])
                    hidden[actor] = {tuple(record) for record in records}
                if (kind, identity, item.get("createdAt")) in hidden[actor]:
                    item["createdAt"] = ""
    return ledger


def _valid(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def record_creation(directory, kind, id, createdAt, actor):
    pattern = {"chat": CHAT_ID, "folder": FOLDER_ID}.get(kind)
    if not pattern or not _valid(CHAT_ID, actor) or not _valid(pattern, id) or not isinstance(createdAt, str) or not createdAt:
        raise ValueError("The creating conversation is unavailable.")
    folder = _directory(directory)
    metadata = metadata_dir(folder, create=True)
    with exclusive_lock(metadata / ".chat-management.lock"):
        ledger = _raw_ownership(folder)
        ledger[kind + "s"][id] = {"creatorChatId": actor, "createdAt": createdAt}
        atomic_json(metadata / FILE_NAME, ledger)


def _transcript(directory, identity, *, allow_continuation=False):
    if not _valid(CHAT_ID, identity) or (not allow_continuation and identity.startswith("subchat-")):
        raise ValueError("Subagent conversations belong to their parent chat.")
    folder = _directory(directory) / identity
    if folder.is_symlink():
        raise ValueError("Unsafe chat file.")
    chat = _json_file(folder / (identity + ".json"))
    if not isinstance(chat, dict) or chat.get("id", identity) != identity or (not allow_continuation and chat.get("subagentOrigin")):
        raise ValueError("The target conversation changed. Refresh the chat list.")
    return chat


def identifier_label(value):
    if isinstance(value, str):
        return value
    if not isinstance(value, dict):
        return ""
    suffix = value.get("suffix")
    return value.get("custom") or (str(value.get("word") or "") + (str(suffix) if suffix not in (None, "", "1", 1) else ""))


def _owns(origin, actor, stamp):
    return bool(stamp and isinstance(origin, dict) and origin.get("createdAt") == stamp and origin.get("creatorChatId") == actor)


def resolve_owned(directory, actor, query):
    if not _valid(CHAT_ID, actor) or not isinstance(query, str):
        return None
    def fold(value):
        return unicodedata.normalize("NFKC", value).lower()
    matches = []
    for identity, origin in ownership(directory)["chats"].items():
        if identity == actor or not isinstance(origin, dict) or not origin.get("createdAt") or origin.get("creatorChatId") != actor:
            continue
        try:
            chat = _transcript(directory, identity)
        except (OSError, ValueError):
            continue
        if not _owns(origin, actor, chat.get("createdAt")) or chat.get("id") != identity:
            continue
        label = identifier_label(chat.get("identifier"))
        row = {"id": identity, "title": chat.get("title") or "", "identifierLabel": label}
        if identity == query:
            return row
        if label and fold(label) == fold(query):
            matches.append(row)
    return matches[0] if len(matches) == 1 else None


def messages(directory, actor, id, createdAt, *, readGranted=False, tagged=False, offset=0, limit=50, contentOffset=0):
    if any(type(i) is not int or not 0 <= i <= 2**53 - 1 for i in (offset, limit, contentOffset)) or not 1 <= limit <= 100:
        raise ValueError("Use a non-negative offset and a limit from 1 to 100.")
    if not _valid(CHAT_ID, actor) or not _valid(CHAT_ID, id):
        raise ValueError("The acting conversation is unavailable.")
    ledger = ownership(directory)["chats"]
    creator = ledger.get(actor)
    is_creator = isinstance(creator, dict) and creator.get("creatorChatId") == id
    if not _owns(ledger.get(id), actor, createdAt) and not (readGranted is True and (not is_creator or tagged is True)):
        raise ValueError("Ask the user for transcript access with @name:read.")
    chat = _transcript(directory, id)
    if (chat.get("createdAt") or "") != createdAt:
        raise ValueError("The target conversation changed. Refresh the chat list.")
    history = chat.get("messages")
    history = history if isinstance(history, list) else []
    entries, budget = [], 128 * 1024
    for index in range(offset, min(offset + limit, len(history))):
        if not budget:
            break
        message = history[index] if isinstance(history[index], dict) else {}
        full = (message.get("contextAnswer", message.get("answerText", message.get("content")))
                if message.get("messageVersions") else message.get("content"))
        full = full if isinstance(full, str) else ""
        start = contentOffset if index == offset else 0
        chunk = full[start:start + min(32768, budget)]
        end = start + len(chunk)
        entry = dict(index=index, role=str(message.get("role") or ""), content=chunk, contentOffset=start,
                     nextContentOffset=end if end < len(full) else None)
        if end < len(full):
            entry["truncated"] = True
        entries.append(entry)
        budget -= len(chunk)
    following = offset + len(entries)
    return dict(ok=True, id=id, entries=entries, total=len(history), nextOffset=following if following < len(history) else None)


# Returned records are metadata. These keys are transcript content or immutable
# identity that this MCP is not allowed to reveal or accept as a change.
_HIDDEN = {
    "messages", "composerState", "correspondence", "compaction", "kb", "tasks",
    "providerSession", "identifierColor", "readingPosition", "subagentOrigin",
    "YAAMCompactions", "actor_chat_id", "actor_project_root", "_authorization",
}


def public_result(value, includeChange=False):
    if isinstance(value, list):
        return [public_result(item, includeChange) for item in value]
    if isinstance(value, dict):
        return {key: public_result(item, includeChange) for key, item in value.items()
                if key not in _HIDDEN and (key != "change" or includeChange is True)}
    return value


METHODS = {"chat.publicResult": public_result, "chat.ownership": ownership, "chat.recordCreation": record_creation, "chat.resolveOwned": resolve_owned,
           "chat.messages": messages}
