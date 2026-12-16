"""Chat folder indices shared by desktop, MCP and standalone clients."""
import hashlib
import json
import os
import re
import secrets
import stat
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

from engine.chat_archive_paths import metadata_dir
from engine.storage_io import atomic_json, exclusive_lock

FILE_NAME = "YAAM-chat-folders.index.json"
FOLDER_ID = re.compile(r"folder-[0-9a-f]{16}\Z")
CHAT_ID = re.compile(r"[A-Za-z0-9_-]{1,80}\Z")
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]")
WHITESPACE = "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
MAX_DEPTH = 32
MAX_FOLDERS = 500
LOAD_ERROR = "Could not load chats."
SAVE_ERROR = "Could not save the folder."
ERRORS = {"create": "Could not create the folder.", "rename": "Could not rename the folder.",
          "setAvatar": "Could not save the folder avatar.", "remove": "Could not delete the folder.",
          "setPinned": SAVE_ERROR, "setExpanded": SAVE_ERROR, "forgetChats": SAVE_ERROR,
          "list": LOAD_ERROR, "snapshot": LOAD_ERROR}


def valid(value, pattern):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def units(value):
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def name_value(value, *, legacy=False):
    if not legacy and isinstance(value, str) and re.search(r"[\u202a-\u202e\u2066-\u2069]", value):
        return None
    if isinstance(value, str) and not CONTROL.search(value):
        value = value.strip(WHITESPACE)
        if value and units(value) <= 120:
            return value
    return None


def avatar_value(value):
    if not isinstance(value, str) or units(value) > 64:
        return None
    value = value.strip(WHITESPACE)
    if not value:
        return ""
    if CONTROL.search(value):
        return None
    if hasattr(unicodedata, "iter_graphemes"):
        single = sum(1 for _ in unicodedata.iter_graphemes(value)) == 1
        emoji = any(unicodedata.extended_pictographic(c) or "\U0001f1e6" <= c <= "\U0001f1ff"
                    or c == "\u20e3" for c in value)
    else:
        import regex
        single = regex.fullmatch(r"\X", value)
        emoji = regex.search(r"[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]", value)
    return value if single and emoji else None


def timestamp(value):
    if not isinstance(value, str) or not value or len(value) > 40:
        return ""
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except (ValueError, OverflowError):
        return ""


def blank():
    return {"version": 1, "folders": [], "placements": {}}


def ancestors(index, identifier):
    seen = set()
    while identifier in index and identifier not in seen:
        seen.add(identifier)
        yield identifier
        identifier = index[identifier]["parentId"]


def normalize(raw):
    state = blank()
    if not isinstance(raw, dict):
        return {"state": state, "changed": True}
    incoming = raw.get("folders")
    placements = raw.get("placements")
    changed = type(raw.get("version")) is not int or raw["version"] != 1 or not isinstance(incoming, list) or not isinstance(placements, dict)
    index = {}
    for item in incoming if isinstance(incoming, list) else ():
        if not isinstance(item, dict) or not valid(item.get("id"), FOLDER_ID) or item["id"] in index:
            changed = True
            continue
        name = name_value(item.get("name"), legacy=True)
        date = timestamp(item.get("createdAt"))
        parent = item.get("parentId")
        if parent is None:
            parent = ""
        if name is None or not date or (parent != "" and not valid(parent, FOLDER_ID)):
            changed = True
            continue
        value = item.get("avatarEmoji")
        avatar = avatar_value(value if isinstance(value, str) else "")
        row = dict(id=item["id"], name=name, parentId=parent, createdAt=date,
                   avatarEmoji=avatar or "", expanded=item.get("expanded") is not False)
        if "pinned" in item:
            row["pinned"] = item["pinned"] is True
        if (any(item.get(k) != row[k] for k in ("name", "parentId", "createdAt"))
                or item.get("expanded") is not row["expanded"] or avatar is None
                or (value or "") != row["avatarEmoji"] or ("pinned" in item and type(item["pinned"]) is not bool)):
            changed = True
        index[row["id"]] = row
        state["folders"].append(row)
    for row in state["folders"]:
        if row["parentId"] and row["parentId"] not in index:
            row["parentId"] = ""
            changed = True
    for identifier in index:
        chain = list(ancestors(index, identifier))
        repeated = index[chain[-1]]["parentId"]
        if repeated:
            index[repeated]["parentId"] = ""
            changed = True
    for identifier, row in index.items():
        if sum(1 for _ in ancestors(index, identifier)) > MAX_DEPTH:
            row["parentId"] = ""
            changed = True
    for chat, folder in placements.items() if isinstance(placements, dict) else ():
        if valid(chat, CHAT_ID) and valid(folder, FOLDER_ID) and folder in index:
            state["placements"][chat] = folder
        else:
            changed = True
    return {"state": state, "changed": changed}


def error_key(action, kind=None):
    if action == "move":
        return "Could not move the folder." if kind == "folder" else "Could not move the chat."
    return ERRORS[action]


def mutate(state, action, id=None, name=None, parentId="", kind=None, now=None, value=None, ids=None):
    """Mutate a private snapshot. Only a successful call may be committed."""
    index = {f["id"]: f for f in state["folders"]}
    placements = state["placements"]
    row = index.get(id) if valid(id, FOLDER_ID) else None
    parent = parentId or ""
    failure = error_key(action, kind)
    result = {"ok": True, "changed": False, "state": state}
    if action in ("rename", "create"):
        name = name_value(name)
        if name is None:
            return {"ok": False, "errorKey": "Enter a folder name."}
    if action in ("create", "move") and parent and (not valid(parent, FOLDER_ID) or parent not in index):
        return {"ok": False, "errorKey": failure}
    if action == "create":
        id = id if id is not None else "folder-" + secrets.token_hex(8)
        if row or not valid(id, FOLDER_ID) or id in index or len(index) >= MAX_FOLDERS:
            return {"ok": False, "errorKey": failure}
        if sum(1 for _ in ancestors(index, parent)) >= MAX_DEPTH:
            return {"ok": False, "errorKey": "This folder is nested too deeply."}
        row = dict(id=id, name=name, parentId=parent, avatarEmoji="", expanded=True, pinned=False,
                   createdAt=timestamp(now) or timestamp(datetime.now(timezone.utc).isoformat()))
        state["folders"].append(row)
        result.update(changed=True, folder=row)
    elif action == "forgetChats":
        for chat in ids if isinstance(ids, list) else ():
            if valid(chat, CHAT_ID) and chat in placements:
                del placements[chat]
                result["changed"] = True
    elif action == "move" and kind == "chat":
        if not valid(id, CHAT_ID):
            return {"ok": False, "errorKey": failure}
        result.update(changed=placements.get(id, "") != parent, parentId=parent)
        if parent:
            placements[id] = parent
        else:
            placements.pop(id, None)
    elif not row:
        return {"ok": False, "errorKey": failure}
    elif action == "move" and kind == "folder":
        if id in ancestors(index, parent):
            return {"ok": False, "errorKey": "A folder cannot contain itself."}
        if row["parentId"] != parent:
            children = {}
            for item in index.values():
                children.setdefault(item["parentId"], []).append(item["id"])
            level, height = [id], 0
            while level:
                height += 1
                level = [child for node in level for child in children.get(node, ())]
            if height + sum(1 for _ in ancestors(index, parent)) > MAX_DEPTH:
                return {"ok": False, "errorKey": "This folder is nested too deeply."}
            row["parentId"] = parent
            result["changed"] = True
        result["parentId"] = parent
    elif action == "remove":
        parent = row["parentId"]
        state["folders"].remove(row)
        for item in state["folders"]:
            if item["parentId"] == id:
                item["parentId"] = parent
        for chat, folder in list(placements.items()):
            if folder == id:
                if parent:
                    placements[chat] = parent
                else:
                    del placements[chat]
        result["changed"] = True
    elif action in ("rename", "setAvatar", "setPinned", "setExpanded"):
        field = {"rename": "name", "setAvatar": "avatarEmoji", "setPinned": "pinned", "setExpanded": "expanded"}[action]
        if action == "rename":
            value = name
        elif action == "setAvatar":
            value = avatar_value(value)
            if value is None:
                return {"ok": False, "errorKey": "Choose one emoji."}
        elif type(value) is not bool:
            return {"ok": False, "errorKey": failure}
        result["changed"] = row.get(field, False) != value
        if result["changed"]:
            row[field] = value
        if action in ("rename", "setAvatar"):
            result["folder"] = row
        if action != "rename":
            result[field] = value
    else:
        return {"ok": False, "errorKey": failure}
    if parent and result["changed"] and action in ("create", "move"):
        index[parent]["expanded"] = True
    return result


def read_index(directory):
    path = metadata_dir(directory) / FILE_NAME
    try:
        info = path.lstat()
    except FileNotFoundError:
        return blank(), False, ""
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("Unsafe chat folder index.")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Unsafe chat folder index.")
        data = stream.read()
    parsed = normalize(json.loads(data))
    return parsed["state"], parsed["changed"], hashlib.sha256(data).hexdigest()


def chat_exists(directory, identifier):
    # Check placed chats only. An empty tree must never scan a large catalog.
    nested = directory / identifier
    return not nested.is_symlink() and nested.is_dir() and regular(nested / (identifier + ".json"))


def regular(path):
    return not path.is_symlink() and path.is_file()


def execute(action, directory, revision=None, **params):
    failure = error_key(action, params.get("kind"))
    fallback = {"ok": False, "errorKey": failure}
    if action == "list":
        fallback.update(folders=[], placements={})
    if not isinstance(directory, str) or not directory:
        return fallback
    directory = Path(directory)
    try:
        if directory.is_symlink() or directory.parent.is_symlink():
            return fallback
        if action in ("list", "snapshot"):
            # Atomic replacement permits read-only clients to observe a complete
            # revision. Re-read under the writer lock before committing a repair.
            try:
                state, changed, digest = read_index(directory)
            except (OSError, ValueError):
                return {**fallback, "errorKey": LOAD_ERROR}
            if action == "snapshot":
                return {"ok": True, "state": state, "revision": digest}
            if not changed and all(chat_exists(directory, id) for id in state["placements"]):
                return {"ok": True, "folders": state["folders"], "placements": state["placements"]}
        directory.mkdir(parents=True, exist_ok=True)
        with exclusive_lock(directory.parent / ("." + directory.name + "-folders.lock")):
            try:
                state, changed, digest = read_index(directory)
            except (OSError, ValueError):
                return {**fallback, "errorKey": LOAD_ERROR}
            if revision is not None and revision != digest:
                return {"ok": False, "conflict": True}
            if action == "list":
                placements = state["placements"]
                for identifier in list(placements):
                    if not chat_exists(directory, identifier):
                        del placements[identifier]
                        changed = True
                result = {"ok": True, "folders": state["folders"], "placements": placements}
            else:
                result = mutate(state, action, **params)
                if not result["ok"]:
                    return result
                changed = result.pop("changed") or changed
                result.pop("state")
            if changed:
                atomic_json(metadata_dir(directory, create=True) / FILE_NAME, state)
            return result
    except (OSError, ValueError):
        return fallback


def method(action):
    def handle(**params):
        return execute(action, **params)
    return handle


METHODS = {"folders." + action: method(action) for action in (*ERRORS, "move")}
def transform(state, action, **params):
    return mutate(normalize(state)["state"], action, **params)


METHODS.update({"folders.normalize": normalize, "folders.transform": transform})
