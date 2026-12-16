"""Private child records, addressed by a verified parent/native identity pair."""
import json
from pathlib import Path

INDEX = "subagent-index.json"
INDEX_LOCK = "subagent-index.lock"


def read_index(path):
    from engine.native_child_offline import private_json
    try:
        value = private_json(path)
    except FileNotFoundError:
        return {"version": 1, "agents": {}}
    if (not isinstance(value, dict) or value.get("version") != 1
            or not isinstance(value.get("agents"), dict) or not isinstance(value.get("managed", {}), dict)):
        raise ValueError("Invalid saved subagent index.")
    return value


def child_id(scope, record):
    from engine.chat_scope import _subagent_conversation_id
    expected = _subagent_conversation_id(scope.get("chat_id"), record.get("id"))
    continuation = record.get("continuation")
    linked = record.get("continuationId") or (continuation.get("chatId") if isinstance(continuation, dict) else None)
    if linked:
        for identity in [record.get("id"), *record.get("aliases", [])]:
            if linked == _subagent_conversation_id(scope.get("chat_id"), identity):
                return linked
    return expected


def folder(scope, record):
    from engine.project_layout import chat_dir
    ident = child_id(scope, record)
    if not ident or not scope.get("root"):
        return None
    path = chat_dir(Path(scope["root"]), ident)
    if path.resolve() != path:
        raise ValueError("Subagent storage must not be a symlink.")
    return path


def atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.resolve() != path:
        raise ValueError("Subagent storage must not be a symlink.")
    from engine.storage_io import atomic_json as write_json
    write_json(path, value, ensure_ascii=False, indent=None)


def archive_marker(record):
    return bool(record.get("archived") or record.get("archivedAt") or record.get("hidden"))


def stable_ids(record):
    aliases = record.get("aliases")
    ids = {v for v in [record.get("id"), *(aliases if isinstance(aliases, list) else [])] if isinstance(v, str) and v}
    return {v for v in ids if not v.startswith("/")} or ids


def marked_ids(records):
    return {key for row in records if isinstance(row, dict) and archive_marker(row)
            for key in stable_ids(row)}


def archived(scope, record, parent=None):
    if archive_marker(record):
        return True
    if not scope or not scope.get("root") or not scope.get("chat_id"):
        return False
    from engine.chat_scope import _read_chat, _transcript_path
    if parent is None:
        parent = _read_chat(_transcript_path(Path(scope["root"]), scope["chat_id"]), scope["chat_id"])
    ids = {record.get("id"), *record.get("aliases", [])}
    stable = stable_ids(record)
    if stable.intersection(parent.get("deletedSubagents") or []):
        return True
    if child_id(scope, record) in (parent.get("deletedSubagentContinuations") or []):
        return True
    dismissed = parent.get("dismissedSubagents") or []
    if any((item in ids if isinstance(item, str) else isinstance(item, dict) and item.get("id") in ids)
           for item in dismissed):
        return True
    ident = child_id(scope, record)
    child = _read_chat(_transcript_path(Path(scope["root"]), ident), ident) if ident else {}
    return bool(archive_marker(child) or child.get("subagentArchived") or child.get("subagentArchivedAt")
                or (child.get("subagentOrigin") or {}).get("archived"))


def save_native(scope, record, session=None):
    path = folder(scope, record)
    if path is None:
        return
    from engine.project_layout import chat_dir
    from engine.storage_io import exclusive_lock
    parent = chat_dir(Path(scope["root"]), scope["chat_id"])
    if parent.resolve() != parent:
        raise ValueError("Subagent storage must not be a symlink.")
    from engine.chat_catalog import live_child_write
    with live_child_write(scope["root"], scope["chat_id"], path.name):
        parent.mkdir(parents=True, exist_ok=True)
        with exclusive_lock(parent / INDEX_LOCK):
            if archived(scope, record):
                return
            # The assignment seed already exists. Publish its address before the
            # first native snapshot so an interrupted write is recoverable.
            _index_child(parent / INDEX, record, path.name)
            _write_native(scope, record, session, path)


def _write_native(scope, record, session, path):
    # UI snapshots are bounded; disk keeps the complete native transcript.
    value = {**record, "parentChatId": scope["chat_id"], "chatId": child_id(scope, record)}
    if session is not None:
        value["output"] = session.transcript.text()
        value["answerText"] = session.transcript.answer_text()
        value["input"] = getattr(session, "original_input", session.input)
        if getattr(session, "original_assignment", None):
            value["originalAssignment"] = session.original_assignment
    else:
        # A parent may resolve a task from an earlier CLI session. Updating
        # its state must not replace complete native text with bounded memory.
        native_path = path / "native.json"
        if native_path.resolve() != native_path:
            raise ValueError("Subagent storage must not be a symlink.")
        if native_path.is_file():
            previous = json.loads(native_path.read_text(encoding="utf-8"))
            if previous.get("parentChatId") != scope["chat_id"]:
                raise ValueError("The native subagent record belongs to a different parent.")
        else:
            previous = _legacy_native(scope, record)
        for key in ("input", "output", "answerText", "messages", "inputCapture", "originalAssignment", "completedAt", "selection"):
            if key in previous:
                value[key] = previous[key]
    atomic_json(path / "native.json", value)


def _index_child(index_path, record, ident):
    index = read_index(index_path)
    identities = [record["id"], *record.get("aliases", [])]
    changed = False
    for identity in identities:
        if not isinstance(identity, str) or identity.rstrip("/") == "/root":
            continue
        old = index["agents"].get(identity)
        if identity not in index["agents"]:
            index["agents"][identity] = ident
            changed = True
        elif old is not None and old != ident:
            # Reused task paths are ambiguous; exact native UUIDs still work.
            index["agents"][identity] = None
            changed = True
    if changed:
        atomic_json(index_path, index)


def indexed_native_record(root, parent, agent, ident, index):
    from engine.native_child_offline import private_json
    from engine.project_layout import chat_dir
    directory = chat_dir(root, ident)
    native_path = directory / "native.json"
    try:
        record = private_json(native_path)
    except FileNotFoundError:
        seed_path = directory / (ident + ".json")
        try:
            seed = private_json(seed_path)
        except FileNotFoundError:
            return None
        origin = seed.get("subagentOrigin") or {}
        if seed.get("id") != ident or origin.get("chatId") != parent or origin.get("id") != agent:
            return None
        assignment = next((row for row in seed.get("messages", []) if isinstance(row, dict)
                           and row.get("subagentSeed") == "assignment" and row.get("sender") == "parent"), {})
        result = next((m for m in seed.get("messages", []) if isinstance(m, dict)
                       and m.get("subagentSeed") == "result"), {})
        native_path = seed_path
        record = {**origin, "parentChatId": parent, "chatId": ident, "status": origin.get("status", "running"),
                  "title": origin.get("title") or seed.get("title", ""), "input": assignment.get("content", ""),
                  "output": result.get("content", ""), "answerText": result.get("answerText", "")}
    if (record.get("parentChatId") == parent and record.get("chatId") == ident
            and index["agents"].get(record.get("id")) == ident
            and agent in [record.get("id"), *record.get("aliases", [])]):
        if ((record.get("nativeStatus") or record.get("status")) in ("complete", "completed")
                and not record.get("terminalAnswer") and record.get("answerText")):
            # Legacy native snapshots predate timestamped final receipts.
            # A denial written after even this snapshot is still current.
            record.update(terminalAnswer=record["answerText"], terminalAnswerAt=native_path.stat().st_mtime)
        return record


def indexed_records(scope):
    """Recover direct children even if the parent transcript checkpoint lagged."""
    from engine.chat_scope import _subagent_conversation_id
    from engine.project_layout import chat_dir
    from engine.managed_subagents import stored_children
    root, parent = Path(scope["root"]), scope["chat_id"]
    index = read_index(chat_dir(root, parent) / INDEX)
    records = [state["record"] for _, state in stored_children(scope, index)]
    for agent, ident in index["agents"].items():
        if agent in index.get("managed", {}) or not ident or ident != _subagent_conversation_id(parent, agent):
            continue
        record = indexed_native_record(root, parent, agent, ident, index)
        if record:
            records.append(record)
    return records


def managed_records_for_compaction(scope):
    # Read the managed index without opening a manager: opening it can recover
    # interrupted executions, while a parent summary must never mutate a child.
    from engine.managed_subagents import saved_state
    from engine.project_layout import chat_dir
    parent = chat_dir(scope["root"], scope["chat_id"])
    index = read_index(parent / INDEX)
    result = []
    for agent in index.get("managed", {}):
        ident = child_id(scope, {"id": agent})
        state = saved_state(parent, ident, agent, index)
        if state:
            result.append(state["record"])
    return result


def ensure_conversation(scope, record, snapshot):
    """Create storage at spawn, before anyone opens the child's Electron view."""
    from engine.project_layout import chat_file
    ident = snapshot["childChatId"]
    target = chat_file(Path(scope["root"]), ident)
    if target.exists():
        return
    selection = {key: snapshot.get(key) for key in ("provider", "model", "effort", "permissionMode")}
    assignment = next((row for row in record.get("messages", []) if row.get("id") == "assignment:" + record["id"]), {})
    sent_at = assignment.get("sentAt")
    if not sent_at and isinstance(assignment.get("timestamp"), (float, int)):
        from datetime import datetime, timezone
        sent_at = datetime.fromtimestamp(assignment["timestamp"], timezone.utc).isoformat()
    value = {"id": ident, "title": record.get("title", ""), **selection,
             "subagentOrigin": {"chatId": scope["chat_id"], "id": record["id"],
                                 **({"type": "managed", "title": record["title"]} if snapshot.get("execution") == "managed" else {}),
                                 "status": record.get("status", "running"), "nativeStatus": record.get("nativeStatus", "running")},
             "subagentScope": snapshot, "messages": [
                 {"id": "assignment:" + record["id"], "role": "user", "sender": "parent", "subagentSeed": "assignment",
                  **({"sentAt": sent_at} if sent_at else {}), "content": record.get("input", "")},
                 {"role": "assistant", "subagentSeed": "result", "provider": selection["provider"],
                  "model": selection["model"], "effort": selection["effort"],
                  "status": "running", "content": record.get("output", ""), "answerText": record.get("answerText", "")}],
             "tasks": []}
    from engine.chat_catalog import live_child_write
    with live_child_write(scope["root"], scope["chat_id"], ident):
        if not target.exists():
            atomic_json(target, value)


def _input_ids(messages, agent_id):
    ids = set()
    for message in messages:
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        ids.update(value for key in ("id", "messageId", "queueEntryId")
                   if isinstance(value := message.get(key), str) and value)
        if message.get("subagentSeed") == "assignment" and message.get("content"):
            ids.add("assignment:" + agent_id)
    return ids


def _native_messages(native):
    for index, message in enumerate(native.get("messages") or []):
        if isinstance(message, dict):
            # The renderer uses the same identity for legacy inputs without a provider ID.
            yield message if message.get("id") else dict(message, id=f"native-input-{message.get('timestamp') or 'legacy'}-{index}")


def checkpoint_cursor(directory, ident, covered, agent_id):
    """Attest only input and output actually represented in the compacted prefix."""
    from engine.chat_management_store import _json_file
    from engine.chat_records import location
    try:
        native = _json_file(location(directory, ident).with_name("native.json"))
    except FileNotFoundError:
        native = {}
    known = _input_ids(covered, agent_id)
    inputs = [m["id"] for m in _native_messages(native) if m["id"] in known]
    output = native.get("output") or ""
    boundary = 0
    for message in covered:
        if not isinstance(message, dict) or message.get("role") != "assistant" or message.get("status") == "running":
            continue
        content = message.get("content")
        if isinstance(content, str) and content and output.startswith(content):
            boundary = max(boundary, len(content))
        elif isinstance(content, str) and content and output.startswith(content, boundary):
            boundary += len(content)
    return {"outputChars": boundary, "inputIds": inputs}


def _legacy_native(scope, record):
    """Older parents can hold the only unabridged copy of the child's input and output."""
    from engine.chat_scope import _read_chat, _transcript_path
    identity = scope["chat_id"]
    parent = _read_chat(_transcript_path(Path(scope["root"]), identity), identity)
    keys = stable_ids(record)
    for turn in reversed(parent.get("messages") or []):
        if not isinstance(turn, dict) or turn.get("role") != "assistant":
            continue
        for child in reversed(turn.get("subagents") or []):
            if isinstance(child, dict) and keys & stable_ids(child):
                return {**record, **child}
    return record


def conversation(scope, record, *, original=False):
    """Prefer the child's compaction; original reads are explicit and pageable."""
    if archived(scope, record):
        raise ValueError("Archived subagents are available only in the user's archive.")
    path = folder(scope, record)
    child = {}
    native = record
    if path is not None:
        from engine.chat_scope import _read_chat, _transcript_path
        ident = child_id(scope, record)
        child = _read_chat(_transcript_path(Path(scope["root"]), ident), ident)
        from engine.managed_subagents import saved_state
        managed = saved_state(path.parent / scope["chat_id"], ident, record.get("id"))
        if managed:
            messages = [dict(m) for m in child.get("messages") or []]
            active = managed.get("active")
            if active:
                for message in messages:
                    if message.get("role") == "assistant" and (
                            active.get("initial") and message.get("subagentSeed") == "result"
                            or message.get("id") == active["id"] + "-reply"
                            or message.get("queueEntryId") == active["id"]):
                        message.update(content=record.get("output") or message.get("content", ""))
                        break
            known = _input_ids(messages, record["id"])
            queued = [dict(role="user", status="queued", **entry) for entry in managed["pending"]
                      if not entry.get("initial") and entry.get("id") not in known]
            compact = child.get("compaction") or {}
            through = compact.get("through")
            if (not original and type(through) is int and 0 < through <= len(messages)
                    and isinstance(compact.get("summary"), str) and compact["summary"].strip()):
                return {"chatId": ident, "compacted": True, "originalAvailable": True,
                        "summary": compact["summary"], "messages": messages[through:] + queued}
            return {"chatId": ident, "compacted": False, "messages": messages + queued}
        if child.get("messageDeletionVersion"):
            # Native audit records can still hold the original assignment and replies.
            # The edited conversation is authoritative, including an empty transcript.
            messages = child.get("messages") or []
            compact = child.get("compaction") or {}
            through = compact.get("through")
            if not original and type(through) is int and 0 < through <= len(messages) and compact.get("summary"):
                return dict(chatId=ident, compacted=True, originalAvailable=True, summary=compact["summary"], messages=messages[through:])
            return dict(chatId=ident, compacted=False, messages=messages)
        native_path = path / "native.json"
        if native_path.is_file() and native_path.resolve() == native_path:
            candidate = json.loads(native_path.read_text(encoding="utf-8"))
            if candidate.get("parentChatId") == scope["chat_id"] and candidate.get("chatId", ident) == ident:
                native = {**record, **candidate}
        elif original or not child.get("compaction"):
            native = _legacy_native(scope, record)
    compact = child.get("compaction") or {}
    messages = child.get("messages") or []
    through = compact.get("through")
    valid = (type(through) is int and 0 < through <= len(messages)
             and isinstance(compact.get("summary"), str) and compact["summary"].strip())
    inputs = list(_native_messages(native))
    if valid and not original:
        recent = [dict(item) for item in messages[through:] if isinstance(item, dict)]
        cursor = compact.get("nativeCursor") or {}
        known = _input_ids(messages, record["id"])
        known.update(cursor.get("inputIds") or [])
        for item in inputs:
            if item["id"] not in known:
                recent.append(dict(item))
                known.add(item["id"])
        boundary = cursor.get("outputChars")
        output = native.get("output") or ""
        if type(boundary) is int and 0 <= boundary <= len(output):
            # A renderer-native reply contains the cumulative transcript. Keep just
            # its new segment even when several such replies followed the checkpoint.
            end = boundary
            for item in recent:
                content = item.get("content")
                if (item.get("role") == "assistant" and (item.get("nativeReply") or item.get("queueEntryId"))
                        and isinstance(content, str) and len(content) >= end and output.startswith(content)):
                    item["content"] = content[end:]
                    for key in ("answerText", "contextAnswer"):
                        if key in item:
                            from engine.transcript import answer_text
                            item[key] = answer_text(item["content"])
                    end = len(content)
            delta = output[end:]
            if delta and not any(delta == str(item.get("content") or "") for item in recent if item.get("role") == "assistant"):
                recent.append({"role": "assistant", "content": delta, "nativeContinuation": True})
        return {"compacted": True, "summary": compact["summary"], "messages": recent,
                **({"inputCapture": native["inputCapture"]} if native.get("inputCapture") else {}),
                "originalAvailable": True, "chatId": child_id(scope, record)}
    output = native.get("output") or ""
    answer = native.get("answerText") or native.get("result") or ""
    assignment = next((m for m in inputs if m.get("role") == "user" and m.get("sender") == "parent"
                       and m["id"].startswith("assignment:")), {})
    first_input = assignment.get("content") or native.get("input") or ""
    if answer and answer not in output:
        output = answer if answer.startswith(output) else output + "\n\n" + answer
    if not messages:
        messages = ([{"role": "user", "sender": "parent", "subagentSeed": "assignment", "content": first_input},
                     {"role": "assistant", "content": output}])
    else:
        messages = [dict(item) for item in messages if isinstance(item, dict)]
        later_answers = any(m.get("role") == "assistant" and not m.get("subagentSeed") and m.get("content") for m in messages)
        for item in messages:
            if item.get("subagentSeed") == "result" and not later_answers:
                item["content"] = output or item.get("content", "")
            elif item.get("subagentSeed") == "assignment" and first_input:
                item["content"] = first_input
    known = _input_ids(messages, record["id"])
    if assignment and any(m.get("subagentSeed") == "assignment" for m in messages):
        known.add(assignment["id"])
    for item in inputs:
        if item["id"] not in known:
            messages.append(dict(item))
            known.add(item["id"])
    return {"compacted": False, "messages": messages, "native": native if original else None,
            **({"inputCapture": native["inputCapture"]} if native.get("inputCapture") else {}),
            "chatId": child_id(scope, record)}
