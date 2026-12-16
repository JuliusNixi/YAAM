"""The persisted portion of a chat's composer, including edited and scheduled entries."""
import json
import re
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

from engine import chat_quotes
from engine.chat_folders import WHITESPACE, units
from engine.errors import EngineError
from engine.permission_modes import resolve_permission_mode
from engine.project_layout import CHAT_ID

MAX_TEXT = 8 * 1024 * 1024
MAX_STATE = 32 * 1024 * 1024
MAX_ITEMS = 1024
ENTRY = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
CONTROLS = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]")


def string(value, limit, nonempty=False, path=False):
    if (not isinstance(value, str) or len(value) > limit or (not value.isascii() and units(value) > limit)
            or nonempty and not value.strip(WHITESPACE) or path and re.search(r"[\x00-\x1f\x7f]", value)):
        raise ValueError
    return value


def text(value):
    string(value, MAX_TEXT)
    if not value.isascii() and len(value.encode("utf-8", "surrogatepass")) > MAX_TEXT:
        raise ValueError
    return value


def array(values, convert):
    if not isinstance(values, list) or len(values) > MAX_ITEMS:
        raise ValueError
    return [convert(value) for value in values]


def quote(value):
    if isinstance(value, str):
        return text(value)
    canonical = chat_quotes.normalize(value)
    if not canonical:
        raise ValueError
    return canonical


def selection(value):
    provider = string(value["provider"], 128)
    mode = value["permissionMode"]
    if mode not in ("ask", "auto") and resolve_permission_mode(provider, mode)["value"] != mode:
        raise ValueError
    return dict(provider=provider, model=string(value["model"], 4096), effort=string(value["effort"], 128), permissionMode=mode)


def attachment(value):
    item = dict(path=string(value["path"], 32768, True, True), name=string(value["name"], 32768))
    if "realPath" in value:
        item["realPath"] = string(value["realPath"], 32768, True, True)
    if value.get("kind") == "folder":
        item["kind"] = "folder"
    return item


def knowledge(value):
    kind = value["kind"]
    if kind not in ("file", "folder", "mcp"):
        raise ValueError
    item = dict(kind=kind, name=string(value["name"], 32768, True))
    if "path" in value:
        item["path"] = string(value["path"], 32768, path=True)
    if "server" in value or kind == "mcp":
        item["server"] = string(value.get("server"), 4096, kind == "mcp")
    if "docType" in value:
        item["docType"] = string(value["docType"], 1024)
    return item


def draft(value):
    return dict(text=text(value["text"]), quotes=array(value["quotes"], quote), attachments=array(value["attachments"], attachment),
                kb=array(value["kb"], knowledge), **selection(value))


def target(value):
    identity = value["id"]
    label = string(value["identifierLabel"], 256, True)
    color = string(value.get("color", ""), 7)
    if not CHAT_ID.fullmatch(identity) or CONTROLS.search(label) or color and not re.fullmatch("#[a-fA-F0-9]{6}", color):
        raise ValueError
    return dict(id=identity, identifierLabel=label, title=string(value["title"], 120), color=color.lower())


def unique(items):
    if len({item["id"] for item in items}) != len(items):
        raise ValueError
    return items


def entry(value):
    if not ENTRY.fullmatch(value["id"]) or value.get("kind", "message") != "message":
        raise ValueError
    content = text(value["text"])
    files = array(value["attachments"], attachment)
    quotes = array(value.get("quotes", []), quote)
    kb = array(value["kb"], knowledge)
    if not (content.strip(WHITESPACE) or files or quotes):
        raise ValueError
    result = dict(id=value["id"], text=content, attachments=files, kb=kb, **selection(value))
    if "composerMessage" in value:
        original = value["composerMessage"]
        message = dict(text=text(original["text"]), attachmentPaths=array(original.get("attachmentPaths", []),
                           lambda path: string(path, 32768, True, True)))
        if "chatMentionRefs" in original:
            message["chatMentionRefs"] = [dict(target(ref), **({"deleted": True} if ref.get("deleted") else {}))
                                         for ref in array(original["chatMentionRefs"], lambda item: item)]
        result["composerMessage"] = message
    if "sentAt" in value:
        result["sentAt"] = iso(value["sentAt"])
    if "promptText" in value:
        result["promptText"] = text(value["promptText"])
    if "quotes" in value:
        result["quotes"] = quotes
    if "chatTargets" in value:
        result["chatTargets"] = unique(array(value["chatTargets"], target))
    return result


def iso(value):
    string(value, 64)
    try:
        date = datetime.fromisoformat(value)
    except ValueError:
        date = parsedate_to_datetime(value)
    # JS interprets unqualified dates as UTC and unqualified date-times as local.
    if len(value) == 10 and date.tzinfo is None:
        date = date.replace(tzinfo=timezone.utc)
    return date.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def scheduled(value):
    return dict(entry(value), sendAt=iso(value["sendAt"]))


def normalize(value=None):
    try:
        if not isinstance(value, dict) or type(value.get("version")) is not int or value["version"] != 1:
            return None
        queue = value["queue"]
        if type(queue["paused"]) is not bool:
            return None
        pending = unique(array(queue["pending"], entry))
        state = dict(version=1, draft=draft(value["draft"]), queue=dict(paused=queue["paused"], pending=pending))
        if queue.get("held") is True:
            state["queue"]["held"] = True
        if type(value.get("collapsed")) is bool:
            state["collapsed"] = value["collapsed"]
        ids = list(pending)
        if "edit" in value:
            edit = value["edit"]
            index = edit["index"]
            if type(index) is not int or not 0 <= index <= MAX_ITEMS:
                return None
            state["edit"] = dict(index=index, entry=entry(edit["entry"]), draft=draft(edit["draft"]))
            ids.append(state["edit"]["entry"])
        if "scheduled" in value:
            planned = array(value["scheduled"], scheduled)
            if planned:
                ids.extend(planned)
                state["scheduled"] = planned
        unique(ids)
        encoded = json.dumps(state, separators=(",", ":"), ensure_ascii=False)
        if len(encoded) > MAX_STATE or len(encoded.encode("utf-8", "backslashreplace")) > MAX_STATE:
            return None
        return state
    except (TypeError, ValueError, KeyError, AttributeError, OverflowError, OSError, EngineError):
        return None


def title(state):
    draft_value = state["draft"]
    sources = [draft_value["text"], *(q for q in draft_value["quotes"] if isinstance(q, str))]
    for item in [(state["queue"]["pending"] or [{}])[0], (state.get("edit") or {}).get("entry", {}),
                 (state.get("scheduled") or [{}])[0]]:
        sources.append(item.get("text", ""))
    cleaned = (" ".join(CONTROLS.sub(" ", source).split()) for source in sources)
    result = next((value for value in cleaned if value), "")
    if not result:
        from engine.i18n import translate
        return translate("New chat")
    if units(result) <= 60:
        return result
    return chat_quotes.utf16(result)[:114].decode("utf-16-le", "ignore") + "…"


def has_content(state):
    item = state["draft"]
    return bool(item["text"].strip(WHITESPACE) or item["attachments"] or item["kb"] or state["queue"]["pending"] or
                state.get("edit") or state.get("scheduled") or any(q.strip(WHITESPACE) if isinstance(q, str) else q for q in item["quotes"]))
