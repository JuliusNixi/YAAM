"""Public chat metadata and atomic identifier allocation for application clients."""
from contextlib import contextmanager
from functools import lru_cache
from threading import RLock
import re
import secrets
import shutil
import uuid

from engine import chat_composer, chat_folders, chat_identifiers as identifiers
from engine.chat_archive_paths import is_project_store
from engine.subagents import is_root_agent
from engine.chat_management_store import _directory, _json_file
from engine.chat_records import edit_fields, fail, location, lock, revision, _write
from engine.chat_scope import _subagent_conversation_id
from engine.project_layout import CHAT_FOLDER, CHAT_ID
from engine.storage_io import exclusive_lock, file_lock

COLORS = ("#d34f4f", "#c55e31", "#a57229", "#8d7c23", "#6c8421", "#3d8d23", "#238e3e", "#238b69",
          "#248791", "#2f81bc", "#5776d5", "#7d6bda", "#a25bd6", "#cd36cd", "#d04596", "#d24c6e")
COLOR = re.compile(r"#[a-fA-F0-9]{6}")
CREATE_ERROR = "Could not create the chat."
RENAME_ERROR = "Could not rename the chat."


_standalone_lock = RLock()


def lifecycle_lock(folder, *, shared=False):
    return file_lock(folder.parent / ".chat-lifecycle.lock", shared=shared) if is_project_store(folder) else _standalone_lock


def deleted(file):
    if not is_project_store(file.parent.parent):
        return False
    directory = file.parent.parent.parent / ".deleted-chats"
    if directory.is_symlink():
        raise ValueError("Unsafe chats folder.")
    return (directory / file.parent.name).exists()


@contextmanager
def live_child_write(root, parent, child):
    from engine.project_layout import chats_dir
    folder = chats_dir(root)
    folder.parent.mkdir(parents=True, exist_ok=True)
    with lifecycle_lock(folder, shared=True):
        if deleted(location(folder, parent)) or deleted(location(folder, child)):
            raise ValueError("The conversation was deleted.")
        yield


def identifier_lock(folder):
    # Project-wide lock outside the transcript directory, also shared by
    # independent Python processes. Embedded stores need no extra project files.
    if is_project_store(folder):
        return exclusive_lock(folder.parent / ".chat-identifiers.lock")
    return _standalone_lock


def color(value):
    return value.lower() if isinstance(value, str) and COLOR.fullmatch(value) else None


def chat_origin(chat, identity):
    raw = chat.get("subagentOrigin")
    if isinstance(raw, dict) and not is_root_agent(raw) and _subagent_conversation_id(raw.get("chatId"), raw.get("id")) == identity:
        return raw["chatId"]


def title(chat):
    if isinstance(chat.get("title"), str) and chat["title"]:
        return chat["title"]
    for item in chat["messages"] if isinstance(chat.get("messages"), list) else ():
        if isinstance(item, dict) and item.get("role") == "user":
            value = " ".join(chat_composer.CONTROLS.sub(" ", str(item.get("content") or "")).split())
            if not value and (item.get("attachments") or item.get("kb")):
                from engine.i18n import translate
                return translate("New chat")
            if value:
                if chat_folders.units(value) > 60:
                    value = value.encode("utf-16-le", "surrogatepass")[:114].decode("utf-16-le", "ignore") + "…"
                return value
            break
    return "Chat"


@lru_cache(maxsize=8192)
def _summary(file, stamp):
    """Cache metadata only. Atomic replacements and in-place edits change the key."""
    chat = _json_file(file)
    if not isinstance(chat, dict) or chat.get("id", file.stem) != file.stem:
        return None
    composer = chat_composer.normalize(chat.get("composerState"))
    selected = composer["draft"] if composer else chat
    result = {key: selected.get(key) if isinstance(selected.get(key), str) else "" for key in ("provider", "model", "effort")}
    return dict(result, id=file.stem, title=title(chat), createdAt=chat["createdAt"] if isinstance(chat.get("createdAt"), str) else "",
                pinned=chat.get("pinned") is True, avatar=chat_folders.avatar_value(chat.get("avatarEmoji")) or "",
                identifier=identifiers.normalized(chat.get("identifier")), origin=chat_origin(chat, file.stem))


def summaries(directory):
    folder = _directory(directory)
    if not folder.exists():
        return
    project = is_project_store(folder)
    for item in folder.iterdir():
        if (not CHAT_ID.fullmatch(item.name) or (project and not CHAT_FOLDER.fullmatch(item.name))
                or item.is_symlink() or not item.is_dir()):
            continue
        file = item / (item.name + ".json")
        try:
            stamp = revision(file)
            row = _summary(file, stamp) if stamp else None
        except (ValueError, FileNotFoundError, IsADirectoryError, UnicodeError):
            continue
        if row:
            yield row


def label(identifier, words, translated):
    if not identifier:
        return ""
    if "custom" in identifier:
        return identifier["custom"]
    word, suffix = identifier["word"], identifier["suffix"]
    index = words.get(word)
    if index is not None and index < len(translated) and translated[index]:
        word = translated[index]
    return word + ("" if suffix == "1" else suffix)


def catalog(directory, language="en", lists=None):
    folder_data = chat_folders.execute("list", directory)
    if not folder_data["ok"]:
        return folder_data
    packs = identifiers.bundled() if lists is None else lists
    words = {word: i for i, word in enumerate(packs.get("en", []))}
    translated = packs.get(language, [])
    placements = folder_data["placements"]
    chats = [dict({k: v for k, v in row.items() if k != "origin"}, folderId=placements.get(row["id"], ""),
                  identifier=label(row["identifier"], words, translated)) for row in summaries(directory) if not row["origin"]]
    folders = [dict(id=f["id"], name=f["name"], createdAt=f.get("createdAt", ""), parentId=f.get("parentId", ""),
                    avatar=f.get("avatarEmoji", ""), pinned=f.get("pinned") is True) for f in folder_data["folders"]]
    return dict(ok=True, chats=sorted(chats, key=lambda row: (identifiers.fold(row["title"]), row["id"])), placements=placements,
                folders=sorted(folders, key=lambda row: (identifiers.fold(row["name"]), row["id"])))


def repair_identities(directory, ids, lists, language="en"):
    """Reserve surviving names before assigning missing imported identities."""
    folder = _directory(directory)
    with lifecycle_lock(folder, shared=True), identifier_lock(folder):
        rows = sorted((r for r in summaries(directory) if not r["origin"]),
                      key=lambda r: (r["createdAt"], r["id"]))
        requested = set(ids)
        used = [r["identifier"] for r in rows if r["id"] not in requested and r["identifier"]]
        words = {word: i for i, word in enumerate(lists["en"])}
        translated = lists.get(language, [])
        def displayed(value):
            return identifiers.fold(label(value, words, translated))
        occupied = {displayed(v) for v in used}
        chosen = {}
        for row in rows:
            if row["id"] not in requested:
                continue
            current = row["identifier"]
            if current and 0 < len(displayed(current)) <= 50 and displayed(current) not in occupied and not identifiers.conflicts(current, used, lists):
                used.append(current)
                occupied.add(displayed(current))
                chosen[row["id"]] = current
            else:
                chosen[row["id"]] = None
        result = {}
        for identity, current in chosen.items():
            file = location(directory, identity)
            with lock(file):
                chat = _json_file(file)
                if current is None:
                    try:
                        current = identifiers.allocate(lists["en"], used, lists)
                    except identifiers.IdentifierExhausted:
                        # An imported project can exceed the base vocabulary.
                        current = {"custom": "Chat" + uuid.uuid4().hex}
                    used.append(current)
                hue = color(chat.get("identifierColor")) or secrets.choice(COLORS)
                if chat.get("identifier") != current or chat.get("identifierColor") != hue:
                    chat.update(identifier=current, identifierColor=hue)
                    _write(file, identity, chat)
                result[identity] = dict(identifier=current, identifierColor=hue)
        return dict(ok=True, identities=result)


def create_fields(id, spec, stamp):
    spec = spec if isinstance(spec, dict) else {}
    name = chat_folders.name_value(spec.get("title"))
    if not name:
        return fail("Enter a chat title.", errorField="title")
    selected = edit_fields(id, "selection", spec)
    if not selected["ok"]:
        return selected
    raw = spec.get("avatarEmoji")
    avatar = "" if raw is None else chat_folders.avatar_value(raw)
    if avatar is None:
        return fail("Choose one emoji.")
    fields = {k: selected["patch"][k] for k in ("provider", "model", "effort", "permissionMode")}
    result = dict(ok=True, id=id, title=name, pinned=False, createdAt=stamp, avatarEmoji=avatar, **fields)
    chat = dict(id=id, title=name, titleEdited=True, createdAt=stamp, updatedAt=stamp, pinned=False, messages=[], kb=[], **fields)
    if avatar:
        chat["avatarEmoji"] = avatar
    return dict(ok=True, chat=chat, result=result)


def create(directory, spec, lists=None, words=None):
    from datetime import datetime, timezone
    id = "chat-" + str(uuid.uuid4())
    stamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    new = create_fields(id, spec, stamp)
    if not new["ok"]:
        return new
    try:
        file = location(directory, id, creating=True)
        folder = file.parent.parent
        folder.mkdir(parents=True, exist_ok=True)
        lists = identifiers.bundled() if lists is None else lists
        with identifier_lock(folder):
            chosen = identifiers.allocate(lists["en"] if words is None else words, [r["identifier"] for r in summaries(folder)], lists)
            file.parent.mkdir(mode=0o700)
            try:
                (file.parent / "output").mkdir()
                (file.parent / "tmp").mkdir()
                _write(file, id, dict(new["chat"], identifier=chosen, identifierColor=secrets.choice(COLORS)))
            except Exception:
                shutil.rmtree(file.parent)
                raise
        return dict(new["result"], identifier=chosen)
    except identifiers.IdentifierExhausted:
        return fail(identifiers.EXHAUSTED, identifierExhausted=True)
    except (OSError, ValueError, RuntimeError, KeyError):
        return fail(CREATE_ERROR)


def rename(directory, id, title, changes=None, lists=None, explicit=True):
    name = chat_folders.name_value(title)
    if not name:
        return fail("Enter a chat title.", errorField="title")
    if not explicit and not isinstance(changes, dict):
        return fail(RENAME_ERROR)
    changes = changes or {}
    if not isinstance(changes, dict):
        return fail(RENAME_ERROR)
    custom = identifiers.normalized({"custom": changes.get("identifier")})
    hue = color(changes.get("identifierColor"))
    if "identifier" in changes and not custom:
        return fail("Use 1–50 letters (A–Z) or numbers for the chat identifier.", errorField="identifier")
    if "identifierColor" in changes and not hue:
        return fail("Choose a valid identifier color.", errorField="identifierColor")
    try:
        file = location(directory, id)
        with identifier_lock(file.parent.parent), lock(file):
            chat = _json_file(file)
            if not isinstance(chat, dict) or chat.get("id", id) != id:
                return fail(RENAME_ERROR)
            if custom:
                others = [r["identifier"] for r in summaries(directory) if r["id"] != id]
                if identifiers.conflicts(custom, others, identifiers.bundled() if lists is None else lists):
                    return fail("This chat identifier is already in use.", errorField="identifier")
                chat["identifier"] = custom
            if explicit or chat.get("title") != name:
                chat["titleEdited"] = True
                chat.pop("titleSummaryEntryId", None)
            chat["title"] = name
            identifier = identifiers.normalized(chat.get("identifier"))
            hue = hue or color(chat.get("identifierColor"))
            if custom and not hue:
                hue = secrets.choice(COLORS)
            if hue:
                chat["identifierColor"] = hue
            _write(file, id, chat)
            result = dict(ok=True, id=id, title=name)
            if not explicit:
                result["titleEdited"] = chat.get("titleEdited") is True
            if identifier:
                result["identifier"] = identifier
            if hue:
                result["identifierColor"] = hue
            return result
    except (OSError, ValueError, RuntimeError):
        return fail(RENAME_ERROR)


def remove(directory, id, createdAt=None):
    """Remove only the requested chat, its validated continuations and their own media."""
    error = "Could not delete the chat."
    try:
        file = location(directory, id)
        folder = file.parent.parent
        if not folder.exists():
            return dict(ok=True, removedIds=[id])
        with lifecycle_lock(folder):
            from engine.chat_deletion import remove_tree
            return remove_tree(folder, id, createdAt)
    except (OSError, ValueError, RuntimeError, KeyError, TypeError):
        return fail(error)


METHODS = {"records.catalog": catalog, "records.repairIdentities": repair_identities, "records.create": create,
           "records.createFields": create_fields, "records.rename": rename, "records.remove": remove}
