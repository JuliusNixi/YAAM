"""Atomic, project-local inter-chat delivery and recovery."""
import re
import uuid
from datetime import datetime, timezone

from engine.chat_archive_paths import metadata_dir
from engine.chat_management_store import _directory, _json_file, _transcript, ownership
from engine.project_layout import CHAT_ID
from engine.storage_io import atomic_json, exclusive_lock

FILE = ".chat-messages.json"
MAXIMUM = 2**53 - 1
ENTRY = re.compile(r"[A-Za-z0-9_-]{1,128}")
REQUEST = re.compile(r"[A-Za-z0-9_-]{1,256}")
INVALID = "Invalid chat message."
GONE = "The destination chat is no longer available."
PENDING = "This chat message is no longer pending."
ERRORS = {"send": "Could not send the chat message.", "list": "Could not load chat messages.",
          "activity": "Could not load chat messages.", "claim": "Could not receive the chat message.",
          "settle": "Could not update the chat message.", "recover": "Could not recover chat messages."}


class InvalidMessage(ValueError):
    pass


def _requires(condition, error=INVALID):
    if not condition:
        raise InvalidMessage(error)


def _id(value, pattern=CHAT_ID):
    return isinstance(value, str) and bool(pattern.fullmatch(value))


def _content(value):
    return isinstance(value, str) and value.strip() and "\0" not in value and len(value.encode("utf-8", "replace")) <= 65536


def _integer(value, minimum=0):
    return type(value) is int and minimum <= value <= MAXIMUM


def _time(value):
    if not isinstance(value, str) or len(value) > 64:
        raise ValueError(INVALID)
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)


def _iso(date):
    return date.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def envelope(record, detailed=True):
    def check(value, message):
        _requires(value, message if detailed else INVALID)

    files, chats, reply = record.get("attachments"), record.get("chatPermissions"), record.get("replyTo")
    files = [] if files is None else files
    chats = [] if chats is None else chats
    check(isinstance(files, list) and len(files) <= 50 and isinstance(chats, list) and len(chats) <= 50, "Invalid message permissions or reply ID.")
    check(reply is None or _id(reply, ENTRY), "Invalid message permissions or reply ID.")
    attachments = []
    for file in files:
        check(isinstance(file, dict) and file.get("kind") in ("file", "folder") and file.get("access") in ("read", "write", "delete"), "Invalid attachment permission.")
        check(all(isinstance(file.get(key), str) and len(file[key].encode("utf-16-le", "surrogatepass")) <= 8192 for key in ("path", "realPath", "name")), "Invalid attachment permission.")
        check(all(file[key].startswith("/") and "\0" not in file[key] for key in ("path", "realPath")), "Invalid attachment permission.")
        attachments.append({key: file[key] for key in ("path", "realPath", "access", "name", "kind")})
    permissions = []
    for grant in chats:
        check(isinstance(grant, dict) and _id(grant.get("chatId"), ENTRY) and not grant["chatId"].startswith("subchat-")
                  and grant.get("access") in ("read", "message"), "Invalid chat permission.")
        permissions.append({"chatId": grant["chatId"], "access": grant["access"]})
    return dict(attachments=attachments, chatPermissions=permissions, replyTo=reply)


def _input(record):
    _requires(isinstance(record, dict) and _id(record.get("sourceId")) and _id(record.get("targetId"))
              and record["sourceId"] != record["targetId"] and _id(record.get("sourceRequestId"), REQUEST)
              and _content(record.get("content")))
    result = {key: record[key] for key in ("sourceId", "targetId", "sourceRequestId", "content")}
    if "sourceQueueEntryId" in record:
        _requires(_id(record["sourceQueueEntryId"], ENTRY))
        result["sourceQueueEntryId"] = record["sourceQueueEntryId"]
    permissions = envelope(record, detailed=False)
    return dict(result, **permissions, requiresReply=permissions["replyTo"] is None)


def _validate(item):
    _input(item)
    status = item.get("status")
    _requires(_id(item.get("id"), ENTRY) and status in ("pending", "processing", "complete", "cancelled"))
    _time(item.get("createdAt"))
    for side in ("source", "target"):
        _requires(isinstance(item.get(side), dict) and item[side].get("id") == item[side + "Id"])
    if "requestId" in item or status in ("processing", "complete"):
        _requires(_id(item.get("requestId"), REQUEST))
    _requires("ownerId" not in item or _integer(item["ownerId"]))
    _requires("revision" not in item or _integer(item["revision"], 1))
    for key in ("interrupted", "requiresReply"):
        _requires(key not in item or type(item[key]) is bool)


def _key(item):
    return item["sourceId"], item["sourceRequestId"], item["targetId"]


def _load(folder):
    try:
        data = _json_file(metadata_dir(folder) / FILE)
    except FileNotFoundError:
        return {"version": 1, "transfers": []}
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("transfers"), list):
        raise ValueError("Invalid chat message ledger")
    records = data["transfers"]
    for item in records:
        _validate(item)
    if len(set(i["id"] for i in records)) != len(records) or len(set(map(_key, records))) != len(records):
        raise ValueError("Duplicate chat message ledger entries")
    return data


def _snapshot(folder, identity, supplied, labels, *, allow_continuation=False):
    if supplied is None:
        try:
            chat = _transcript(folder, identity, allow_continuation=allow_continuation)
        except (OSError, ValueError):
            raise InvalidMessage(GONE) from None
    else:
        chat = supplied.get(identity)
    _requires(isinstance(chat, dict) and chat.get("id", identity) == identity, GONE)
    result = dict(id=identity, title=chat.get("title") if isinstance(chat.get("title"), str) else "")
    value = chat.get("identifier")
    label = ""
    if isinstance(value, dict):
        word, suffix = value.get("word"), value.get("suffix")
        if "custom" in value:
            if _id(value["custom"], re.compile(r"[A-Za-z0-9]{1,50}")):
                label = value["custom"]
                result["identifier"] = {"custom": label}
        elif _id(word, re.compile(r"[a-z]+")) and _id(suffix, re.compile(r"[1-9][0-9]*")):
            result["identifier"] = dict(word=word, suffix=suffix)
            label = (labels.get(word) or word) + (suffix if suffix != "1" else "")
    displayed = chat.get("identifierLabel")
    result["identifierLabel"] = displayed if isinstance(displayed, str) and displayed else label
    color = chat.get("identifierColor")
    if isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color):
        result["identifierColor"] = color.lower()
    return result


def _revision(record):
    count = record.get("revision", 0) + 1
    if not _integer(count, 1):
        raise ValueError("Chat message revision exhausted")
    record["revision"] = count


def _matching(records, **fields):
    return next((item for item in records if all(item.get(k) == v for k, v in fields.items())), None)


def _send(folder, records, data, identity, now, snapshots, labels):
    message = _input(data)
    existing = next((item for item in records if _key(item) == _key(message)), None)
    if not existing and message["replyTo"]:
        original = _matching(records, id=message["replyTo"], sourceId=message["targetId"], targetId=message["sourceId"])
        _requires(original and not original.get("replyTo") and original.get("requiresReply") is not False)
        existing = _matching(records, replyTo=original["id"])
    if existing:
        _requires(existing in _branch_view(folder, message["sourceId"], records), PENDING)
        _requires(message["content"] == existing["content"] and envelope(message, detailed=False) == envelope(existing, detailed=False))
        return {"ok": True, "transfer": existing, "duplicate": True}, False
    from engine import chat_catalog, chat_records
    for participant in (message["sourceId"], message["targetId"]):
        _requires(not chat_catalog.deleted(chat_records.location(folder, participant)), GONE)
    source = _snapshot(folder, message["sourceId"], snapshots, labels, allow_continuation=True)
    target = _snapshot(folder, message["targetId"], snapshots, labels)
    if message["chatPermissions"]:
        creator = ownership(folder)["chats"].get(target["id"], {}).get("creatorChatId")
        if any(item["chatId"] == creator for item in message["chatPermissions"]):
            return {"ok": False, "error": "Only the receiving chat's user can grant access to its creator with an @ tag."}, False
    transfer = dict(message, id=identity, createdAt=now, status="pending", revision=1, source=source, target=target)
    _requires(transfer in _branch_view(folder, message["sourceId"], [*records, transfer]), PENDING)
    if not _id(identity, ENTRY) or _matching(records, id=identity):
        raise ValueError("Invalid chat transfer identity")
    _validate(transfer)
    records.append(transfer)
    return {"ok": True, "transfer": transfer, "duplicate": False}, True


def _target(records, data):
    _requires(_id(data.get("id"), ENTRY) and ("targetId" not in data or _id(data["targetId"])))
    record = _matching(records, id=data["id"])
    _requires(record and data.get("targetId", record["targetId"]) == record["targetId"], PENDING)
    return record


def _branch_view(folder, identity, records):
    from engine.chat_rewind_context import filter_mailbox, saved_rewind_state
    return filter_mailbox(identity, records, saved_rewind_state(folder, identity))


def _claim(folder, records, data):
    _requires(_id(data.get("requestId"), REQUEST) and ("ownerId" not in data or _integer(data["ownerId"])))
    record = _target(records, data)
    _requires(record in _branch_view(folder, record["targetId"], records), PENDING)
    changed = record["status"] == "pending"
    if changed:
        _snapshot(folder, record["targetId"], None, {}, allow_continuation=bool(record.get("replyTo")))
        _revision(record)
        record.update(status="processing", requestId=data["requestId"])
        if "ownerId" in data:
            record["ownerId"] = data["ownerId"]
    return {"ok": True, "transfer": record, "claimed": changed}, changed


def _settle(records, data, identity, now):
    status = data.get("status")
    _requires(status in ("complete", "cancelled") and ("requestId" not in data or _id(data["requestId"], REQUEST)))
    _requires("replyContent" not in data or _content(data["replyContent"]))
    record = _target(records, data)
    _requires(record.get("requestId") == data.get("requestId"), PENDING)
    if record["status"] in ("complete", "cancelled"):
        _requires(record["status"] == status, PENDING)
        return {"ok": True, "transfer": record, "settled": False}, False
    _requires(record["status"] != "pending" or status == "cancelled", PENDING)
    _revision(record)
    record["status"] = status
    result = {"ok": True, "transfer": record, "settled": True}
    if record.get("requiresReply") is not False and not record.get("replyTo"):
        response = _matching(records, replyTo=record["id"])
        if not response:
            content = data.get("replyContent") or ("The recipient stopped before completing this request." if status == "cancelled"
                                                   else "The recipient completed this request without a final text response.")
            response = dict(id=identity, sourceId=record["targetId"], targetId=record["sourceId"],
                            source=record["target"], target=record["source"], sourceRequestId="reply-" + record["id"],
                            sourceQueueEntryId="mail-" + record["id"], content=content, attachments=[], chatPermissions=[],
                            replyTo=record["id"], requiresReply=False, createdAt=now, status="pending", revision=1)
            if _matching(records, id=identity) or any(_key(r) == _key(response) for r in records):
                raise ValueError("Invalid automatic reply.")
            _validate(response)
            records.append(response)
        record["replyId"] = response["id"]
        result["reply"] = response
    return result, True


def _recover(records, data):
    _requires("ownerId" not in data or _integer(data["ownerId"]))
    count = 0
    for item in records:
        if item["status"] == "processing" and ("ownerId" not in data or item.get("ownerId") == data["ownerId"]):
            _revision(item)
            item.update(status="pending", interrupted=True)
            item.pop("requestId", None)
            item.pop("ownerId", None)
            count += 1
    return {"ok": True, "recovered": count}, bool(count)


def forget_chats(folder, removed):
    # The surviving participant keeps its copy of the correspondence.
    # A delivery can no longer run when either endpoint has been removed.
    from engine import chat_catalog, chat_records
    removed = set(removed)
    with exclusive_lock(folder.parent / ("." + folder.name + "-mail.lock")):
        ledger = _load(folder)
        kept, update = [], set()
        changed = False
        for row in ledger["transfers"]:
            endpoints = {row["sourceId"], row["targetId"]}
            if endpoints & removed:
                surviving = {key for key in endpoints - removed if not chat_catalog.deleted(chat_records.location(folder, key))}
                if not surviving:
                    changed = True
                    continue
                if row["status"] in ("processing", "pending"):
                    row["status"] = "cancelled"
                    row.pop("ownerId", None)
                    _revision(row)
                    changed = True
                update.update(surviving)
            kept.append(row)
        if changed:
            ledger["transfers"] = kept
            atomic_json(metadata_dir(folder, create=True) / FILE, ledger)
    project_transcripts(folder, kept, update)


def project_transcripts(folder, records, participants):
    from engine import chat_records
    from engine.chat_rewind_context import filter_mailbox
    grouped = {identity: [] for identity in participants}
    for record in records:
        for side in (record["sourceId"], record["targetId"]):
            if side in grouped:
                grouped[side].append(record)
    for identity, rows in grouped.items():
        file = chat_records.location(folder, identity)
        if not file.is_file():
            continue
        with chat_records.lock(file):
            chat = _json_file(file)
            _requires(chat.get("id", identity) == identity)
            view = filter_mailbox(identity, rows, chat.get("rewindState"))
            if view != chat.get("correspondence", []):
                chat["correspondence"] = view
                chat_records._write(file, identity, chat)


def execute(action, directory, data=None, now=None, identity=None, snapshots=None, labels=None):
    fallback = ERRORS[action]
    try:
        if not directory:
            raise ValueError
        folder = _directory(directory)
        params = {} if data is None else data
        if action in ("list", "activity"):
            records = _load(folder)["transfers"]
            if action == "list":
                if "id" in params:
                    _requires(_id(params["id"]))
                    records = _branch_view(folder, params["id"], records)
                return {"ok": True, "transfers": records}
            latest = {}
            for item in records:
                stamp = _iso(_time(item["createdAt"]))
                for key in (item["sourceId"], item["targetId"]):
                    latest[key] = max(stamp, latest.get(key, ""))
            return {"ok": True, "chats": [dict(id=k, lastMessageAt=v) for k, v in latest.items()]}
        _requires(isinstance(params, dict))
        from engine.chat_catalog import lifecycle_lock
        with lifecycle_lock(folder):
            with exclusive_lock(folder.parent / ("." + folder.name + "-mail.lock")):
                ledger = _load(folder)
                records = ledger["transfers"]
                if action in ("send", "settle"):
                    now = now or _iso(datetime.now(timezone.utc))
                    identity = identity or str(uuid.uuid4())
                if action == "send":
                    result, changed = _send(folder, records, params, identity, now, snapshots, labels or {})
                elif action == "claim":
                    result, changed = _claim(folder, records, params)
                elif action == "settle":
                    record = _target(records, params)
                    _requires(record in _branch_view(folder, record["targetId"], records), PENDING)
                    result, changed = _settle(records, params, identity, now)
                else:
                    result, changed = _recover(records, params)
                if changed:
                    atomic_json(metadata_dir(folder, create=True) / FILE, ledger)
            # A duplicate send or startup recovery also repairs a projection
            # interrupted after the atomic delivery ledger commit.
            if result.get("ok"):
                affected = records if action == "recover" else [result["transfer"]]
                project_transcripts(folder, records, {row[side] for row in affected for side in ("sourceId", "targetId")})
            return result
    except InvalidMessage as error:
        return {"ok": False, "errorKey": str(error)}
    except (ValueError, OSError, TypeError, KeyError, AttributeError, OverflowError):
        return {"ok": False, "errorKey": fallback}


def _method(action):
    return lambda **params: execute(action, **params)


METHODS = {"mail." + action: _method(action) for action in ERRORS}
