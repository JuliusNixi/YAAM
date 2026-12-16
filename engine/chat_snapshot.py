"""Persistent fields of a streaming chat checkpoint, shared by application clients."""
from engine import chat_catalog, chat_composer, chat_folders, chat_identifiers, chat_records
from engine.permission_modes import DEFAULTS
import re
from uuid import uuid4


def timestamp(value):
    try:
        return chat_composer.iso(value) if isinstance(value, str) and 0 < len(value) <= 64 else ""
    except (OSError, TypeError, OverflowError, ValueError):
        return ""


def integer(n):
    return type(n) is int and 0 <= n <= 2**53 - 1


def reduction(raw):
    if isinstance(raw, dict) and raw.get("estimated") is True:
        before, after = raw.get("beforeTokens"), raw.get("afterTokens")
        if integer(before) and integer(after) and before >= after:
            return dict(beforeTokens=before, afterTokens=after, estimated=True)


def compactions(rows, count):
    result = []
    for row in rows if isinstance(rows, list) else ():
        if not isinstance(row, dict):
            continue
        identity, status, through = row.get("id"), row.get("status"), row.get("through")
        if (not isinstance(identity, str) or not 1 <= chat_folders.units(identity) <= 200 or
                status not in ("completed", "unchanged", "failed", "cancelled") or not integer(through) or through > count):
            continue
        date = timestamp(row.get("timestamp"))
        if not date:
            continue
        item = dict(id=identity, status=status, through=through, timestamp=date)
        if row.get("trigger") in ("manual", "auto"):
            item["trigger"] = row["trigger"]
        if status == "completed" and isinstance(row.get("summary"), str):
            item["summary"] = row["summary"]
        position = row.get("position")
        if isinstance(position, dict) and integer(position.get("offset")) and timestamp(position.get("at")):
            item["position"] = dict(offset=position["offset"], at=timestamp(position["at"]))
        if isinstance(row.get("detail"), str) and row["detail"]:
            item["detail"] = row["detail"].encode("utf-16-le", "surrogatepass")[:32000].decode("utf-16-le", "surrogatepass")
        if value := reduction(row.get("reduction")):
            item["reduction"] = value
        result.append(item)
    return result


def provider_session(value):
    if isinstance(value, dict):
        provider, model, identity = (value.get(k) for k in ("provider", "model", "sessionId"))
        if (isinstance(provider, str) and provider in DEFAULTS and isinstance(model, str) and 0 < chat_folders.units(model) <= 200
                and isinstance(identity, str) and re.fullmatch("[A-Za-z0-9_-]{1,200}", identity)):
            return dict(provider=provider, model=model, sessionId=identity)


def composer(previous, incoming, consumed):
    value = chat_composer.normalize(previous) or chat_composer.normalize(incoming)
    if not value:
        return None
    if consumed:
        consumed = set(consumed)
        value["queue"]["pending"] = [entry for entry in value["queue"]["pending"] if entry["id"] not in consumed]
        if "scheduled" in value:
            value["scheduled"] = [entry for entry in value["scheduled"] if entry["id"] not in consumed]
    if not value.get("scheduled"):
        value.pop("scheduled", None)
    if not value["queue"]["pending"]:
        value["queue"]["paused"] = False
    return value


def fields(id, current, payload, facts, now, origin=None, references=None, nativeCursor=None, cursorSource=None):
    exists = current is not None
    current = current or {}
    user = facts["hasUser"]
    promoted = current.get("draftOnly") is True and user and current.get("titleEdited") is not True
    title = current.get("title") if chat_folders.name_value(current.get("title")) else None
    selection = current if origin and exists else payload
    result = dict(id=id, title=origin["title"] if origin else facts["fallbackTitle"] if title is None or promoted or facts.get("removedTitleSource") else title,
                  createdAt=payload.get("createdAt") or now, updatedAt=now,
                  pinned=(current if exists else payload).get("pinned") is True,
                  permissionMode=selection.get("permissionMode") if origin and exists else payload.get("permissionMode") or "ask",
                  kb=payload["kb"] if isinstance(payload.get("kb"), list) else [])
    for key in ("provider", "model", "effort"):
        result[key] = str(selection.get(key) or "")
    if current.get("correspondence"):
        result["correspondence"] = current["correspondence"]
    if type(current.get("unread")) is bool:
        result["unread"] = current["unread"]
    if current.get("messageRewound"):
        result["messageRewound"] = True
        for field in ("knowledgeBase", "attachments"):
            if field in current:
                result[field] = current[field]
        if current.get("rewindState"):
            result["rewindState"] = current["rewindState"]
    if current.get("nativeContextRecovery"):
        result["nativeContextRecovery"] = current["nativeContextRecovery"]
    if origin or (current.get("titleEdited") is True and not facts.get("removedTitleSource")):
        result["titleEdited"] = True
        if current.get("titleSummaryEntryId"):
            result["titleSummaryEntryId"] = current["titleSummaryEntryId"]
    if origin:
        result["subagentOrigin"] = origin
        if origin.get("archived") is True:
            result["subagentArchived"] = True
        scope = current.get("subagentScope") or payload.get("subagentScope")
        if scope:
            result["subagentScope"] = scope
    if exists and "avatarEmoji" in current or not exists and chat_folders.avatar_value(payload.get("avatarEmoji")):
        result["avatarEmoji"] = chat_folders.avatar_value((current if exists else payload).get("avatarEmoji")) or ""
    last = timestamp(current.get("lastMessageAt")) or (
        timestamp(current.get("updatedAt")) if facts.get("previousHasMessages") else "") or timestamp(current.get("createdAt"))
    incoming = timestamp(payload.get("lastMessageAt"))
    last = max(last, incoming, now if not exists and facts["messageCount"] and not incoming else "")
    reply = max(timestamp(current.get("lastReplyAt")), timestamp(payload.get("lastReplyAt")), facts.get("previousReplyAt") or "")
    if reply:
        result["lastReplyAt"] = reply
    if last:
        result["lastMessageAt"] = last
    if not user and (not exists or current.get("draftOnly") is True):
        result["draftOnly"] = True
    if payload.get("contextInvalidated") is True:
        result["contextInvalidated"] = True
    if current.get("messageDeletionVersion"):
        result["messageDeletionVersion"] = current["messageDeletionVersion"]
    if identity := chat_identifiers.normalized(current.get("identifier")):
        result["identifier"] = identity
    if hue := chat_catalog.color(current.get("identifierColor")):
        result["identifierColor"] = hue
    if state := composer(current.get("composerState"), payload.get("composerState"), facts.get("consumed")):
        result["composerState"] = state
    if position := chat_records.reading(current.get("readingPosition")) or chat_records.reading(payload.get("readingPosition")):
        result["readingPosition"] = position
    dismissed = dict.fromkeys(item.strip() for src in (current, payload) for item in (src.get("dismissedSubagents") or [])
                              if isinstance(item, str) and item.strip() and chat_folders.units(item) <= 200)
    if dismissed:
        result["dismissedSubagents"] = list(dismissed)
    # Child conversations survive the removal of the parent reply that introduced them.
    from engine.chat_native_context import merge_children
    detached = [(i, row) for i, src in enumerate((current, payload))
                for row in src.get("subagents") or [] if isinstance(row, dict) and isinstance(row.get("id"), str)]
    if detached:
        result["subagents"] = merge_children(detached)
    if session := provider_session(payload.get("providerSession")):
        result["providerSession"] = session
    logs = list({row["id"]: row for source in (current, payload)
                 for row in compactions(source.get("YAAMCompactions"), facts["messageCount"])}.values())
    events = {}
    for source in (current, payload):
        for row in source.get("chatEvents") or []:
            if (isinstance(row, dict) and row.get("kind") == "error" and isinstance(row.get("id"), str)
                    and 0 < len(row["id"]) <= 200 and timestamp(row.get("timestamp"))
                    and integer(row.get("through")) and row["through"] <= facts["messageCount"]
                    and isinstance(row.get("error"), dict) and isinstance(row["error"].get("key"), str)):
                events[row["id"]] = dict(id=row["id"], kind="error", timestamp=timestamp(row["timestamp"]),
                    through=row["through"], error={k: v for k, v in row["error"].items()
                                                   if k in ("key", "detail") and isinstance(v, str)})
    if events:
        result["chatEvents"] = list(events.values())
    if logs:
        result["YAAMCompactions"] = logs
    if payload.get("tasks"):
        from engine.chat_task_mcp import normalize_tasks
        tasks = normalize_tasks(payload["tasks"])
        if tasks:
            result["tasks"] = tasks
    checkpoint = payload.get("compaction")
    if isinstance(checkpoint, dict) and isinstance(checkpoint.get("summary"), str) and integer(checkpoint.get("through")) and 0 < checkpoint["through"] <= facts["incomingCount"]:
        old = current.get("compaction") or {}
        same = old.get("summary") == checkpoint["summary"] and old.get("through") == checkpoint["through"]
        compact = dict(summary=checkpoint["summary"], through=checkpoint["through"], sourcePath=f"YAAM-data/chats/{id}/{id}.json")
        ids = checkpoint.get("correspondenceIds")
        if not isinstance(ids, list):
            ids = old.get("correspondenceIds") or [] if same else []
        ids = list(dict.fromkeys(i for i in ids if isinstance(i, str) and re.fullmatch("[A-Za-z0-9_-]{1,200}", i)))
        if ids:
            compact["correspondenceIds"] = ids
        from engine.chat_native_context import references as normalized_references
        refs = normalized_references(references)
        if refs:
            compact["references"] = refs
        if value := reduction(checkpoint.get("reduction", old.get("reduction") if same else None)):
            compact["reduction"] = value
        if origin and cursorSource and not same:
            from engine.subagent_store import checkpoint_cursor
            nativeCursor = checkpoint_cursor(cursorSource["directory"], id, cursorSource["covered"], origin["id"])
        if nativeCursor is not None:
            compact["nativeCursor"] = nativeCursor
        result["compaction"] = compact
        if not same and checkpoint.get("trigger") in ("manual", "auto") and not any(
                row.get("summary") == compact["summary"] and row["through"] == compact["through"] for row in logs):
            logs.append(dict(id=str(uuid4()), status="completed", timestamp=now, trigger=checkpoint["trigger"],
                             through=compact["through"], summary=compact["summary"]))
            result["YAAMCompactions"] = logs
    apply_deletions(result, current, payload, facts.get("history") or {})
    return result


def apply_deletions(chat, current, payload, history):
    """Keep stale renderer checkpoints from reviving removed turns or native context."""
    for key in ("deletedMessageIds", "deletedMessageKeys", "deletedMessageCounts"):
        if history.get(key):
            chat[key] = history[key]
    version = current.get("subagentDeletionVersion")
    if version:
        chat["subagentDeletionVersion"] = version
    if current.get("deletedSubagents"):
        chat["deletedSubagents"] = current["deletedSubagents"]
        chat["deletedSubagentContinuations"] = current.get("deletedSubagentContinuations") or []
    if (version or current.get("deletedSubagents")) and payload.get("subagentDeletionVersion") != version:
        chat.pop("compaction", None)
        chat.pop("providerSession", None)
        chat["contextInvalidated"] = True
    changed = history.get("historyChanged") is True
    stale = history.get("staleDeletedHistory") is True
    if changed:
        chat["messageDeletionVersion"] = str(uuid4())
    if ("messageDeletionVersion" in payload and current.get("messageDeletionVersion") and
            payload["messageDeletionVersion"] != current["messageDeletionVersion"] and not payload.get("messageEdit")):
        stale = True
    if changed or stale:
        through = (current.get("compaction") or {}).get("through") or (payload.get("compaction") or {}).get("through") or 0
        if stale or integer(through) and any(i < through for i in history.get("removed", ())):
            chat.pop("compaction", None)
        chat.pop("providerSession", None)
        chat.pop("YAAMCompactions", None)
        chat["contextInvalidated"] = True
