"""Host validation and durable boundaries for replacing a human chat turn."""
from collections import defaultdict, deque
from contextlib import ExitStack, contextmanager
import copy
import errno
import hashlib
import re
import shutil
import time

from engine import chat_archive_paths, chat_history_merge, chat_records
from engine.chat_management_store import _json_file
from engine.storage_io import atomic_json

STATE_FIELDS = ("messageDeletionVersion", "tasks", "tasksRevision", "subagents", "dismissedSubagents",
                "deletedSubagents", "deletedSubagentContinuations", "subagentDeletionVersion", "deletedMessageIds",
                "deletedMessageKeys", "deletedMessageCounts", "contextInvalidated", "nativeContextRecovery",
                "composerState", "subagentOrigin", "rewindState", "compaction", "providerSession", "YAAMCompactions", "kb", "knowledgeBase", "attachments", "permissionMode", "title", "titleEdited", "titleSummaryEntryId")


def human(row):
    return (isinstance(row, dict) and row.get("role") == "user" and row.get("sender") in (None, "", "user")
            and not any(row.get(k) for k in ("subagentSeed", "transfer", "transferId", "inReplyToTransferId",
                                              "sourceTransferId", "sourceChatId")))


def canonical(previous, payload, edit):
    rewind = edit.get("rewind")
    index = rewind.get("index") if isinstance(rewind, dict) else None
    original = rewind.get("original") if isinstance(rewind, dict) else None
    stored = previous.get("messages") or []
    supplied = payload.get("messages")
    if (type(index) is not int or not 0 <= index < len(stored) or not human(stored[index]) or not human(original)
            or not isinstance(supplied, list) or len(supplied) not in (index + 1, index + 2)
            or edit.get("previousVersion") != previous.get("messageDeletionVersion", "")
            or edit["version"] == edit["previousVersion"]):
        raise ValueError("The selected user message has changed. Reopen it before editing.")
    target = stored[index]
    for key in ("content", "queueEntryId", "sentAt", "promptText", "quotes", "attachments", "kb", "chatTargets", "composerMessage"):
        if original.get(key) != target.get(key):
            raise ValueError("The selected user message has changed. Reopen it before editing.")
    if original.get("id") and target.get("id") and original["id"] != target["id"]:
        raise ValueError("The selected user message has changed.")
    row = supplied[index]
    entry = row.get("queueEntryId") if human(row) else None
    if (not isinstance(entry, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,200}", entry)
            or any(isinstance(m, dict) and m.get("queueEntryId") == entry for m in stored)
            or not isinstance(row.get("content"), str)):
        raise ValueError("A replacement must be a fresh user message.")
    if len(supplied) > index + 1:
        pending = supplied[-1]
        if (not isinstance(pending, dict) or pending.get("role") != "assistant" or pending.get("content") != ""
                or pending.get("status") != "running" or pending.get("queueEntryId") != entry
                or set(pending) - {"role", "content", "status", "queueEntryId", "provider", "model", "effort"}):
            raise ValueError("Unexpected response after the replacement.")
    replacement = {key: value for key, value in row.items() if key in
                   ("role", "content", "queueEntryId", "sentAt", "promptText", "quotes", "attachments",
                    "kb", "chatTargets", "chatMentionRefs", "composerMessage", "id")}
    if replacement.get("id") and any(isinstance(m, dict) and m.get("id") == replacement["id"] for m in stored):
        raise ValueError("The replacement reuses a saved message identity.")
    return dict(payload, messages=[*copy.deepcopy(stored[:index]), replacement, *supplied[index + 1:]],
                contextInvalidated=True, compaction=None, providerSession=None, kb=replacement.get("kb", []))


def invalidate_derived(chat):
    chat["messageRewound"] = True
    chat["contextInvalidated"] = True
    for key in ("compaction", "YAAMCompactions", "chatEvents", "providerSession", "nativeContextRecovery", "readingPosition"):
        chat.pop(key, None)


def state(chat):
    return {key: chat.get(key) for key in STATE_FIELDS}


def discard_provider_homes(file):
    homes = re.compile(r"native-provider-[a-zA-Z0-9_-]+|(?:YAAM-grok-home-|provider-(?:qwen-|antigravity-)?)[a-z0-9_]{8}")
    for base in (file.parent, file.parent / "tmp"):
        if base.is_symlink():
            raise ValueError("Unsafe provider cache directory.")
        for path in base.iterdir():
            if not homes.fullmatch(path.name):
                continue
            if path.is_symlink():
                path.unlink()
            elif path.is_dir():
                shutil.rmtree(path)


def discard_launch_files(directory, identity):
    from engine.project_layout import launch_prefix, launch_store
    store = launch_store(directory.parent.parent)
    if store.is_symlink() or not store.is_dir():
        return
    prefix = launch_prefix(identity)
    for path in store.glob(prefix + "*"):
        if re.fullmatch(r"[a-z0-9_]{8}", path.name[len(prefix):]):
            if path.is_symlink():
                path.unlink()
            elif path.is_dir():
                shutil.rmtree(path)


def key(row):
    return row.get("queueEntryId") or row.get("id") or chat_history_merge.fingerprint(row)


def _pending_turn(file, entry):
    # A live follow-up only becomes a transcript row after the native ACK.
    name = hashlib.sha256(entry.encode("utf-8")).hexdigest()
    directory = chat_archive_paths.metadata_dir(file.parent.parent) / "pending-turns" / file.stem
    if directory.resolve() != directory:
        raise ValueError("Unsafe turn checkpoint directory.")
    return directory / (name + ".json")


def _seal(file, previous, row, index):
    from engine import chat_rewind_context, chat_rewind_permissions
    root = file.parent.parent.parent.parent
    chat_rewind_context.capture_turn(file.parent.parent, previous, key(row))
    chat_rewind_permissions.capture_permissions(root, file.stem, previous, row, index)


def live_boundary(directory, id, entry, generation="", tasks=None, activeEntry=None):
    if not isinstance(entry, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,200}", entry):
        raise ValueError("Invalid live turn identity.")
    file = chat_records.location(directory, id)
    if not chat_archive_paths.is_project_store(file.parent.parent):
        return {"ok": True}
    with chat_records.lock(file):
        before = _json_file(file)
        if before.get("messageDeletionVersion", "") != generation or before.get("rewindCleanupPending"):
            raise ValueError("The conversation changed before live delivery.")
        rows = before.get("messages", [])
        if any(human(row) and row.get("queueEntryId") == entry for row in rows):
            return {"ok": True}
        marker = _pending_turn(file, entry)
        if marker.is_file():
            raise ValueError("This live message is already pending.")
        index = next((i for i, row in enumerate(rows) if isinstance(row, dict)
                      and row.get("role") == "assistant" and row.get("queueEntryId") == activeEntry), len(rows))
        probe = {"role": "user", "queueEntryId": entry}
        if isinstance(tasks, list):
            before = dict(before, tasks=tasks)
        _seal(file, before, probe, index)
        marker.parent.mkdir(parents=True, exist_ok=True)
        atomic_json(marker, {"generation": generation, "row": probe})
    return {"ok": True, "checkpoint": probe["permissionCheckpoint"]}


def cancel_live_boundary(directory, id, entry, checkpoint):
    from engine import chat_rewind_context
    if not isinstance(entry, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,200}", entry):
        raise ValueError("Invalid live turn identity.")
    file = chat_records.location(directory, id)
    if not file.is_file():
        return {"ok": True}
    with chat_records.lock(file):
        marker = _pending_turn(file, entry)
        if not marker.is_file():
            return {"ok": True}
        probe = _json_file(marker)["row"]
        if not isinstance(checkpoint, str) or not re.fullmatch(r"[a-f0-9]{32}", checkpoint) or probe.get("permissionCheckpoint") != checkpoint:
            return {"ok": True}
        # A committed row consumes its marker under this same lock.
        chat_rewind_context._purge_turns(file.parent, [entry])
        store = chat_archive_paths.metadata_dir(file.parent.parent) / "permission-history" / id / "rows"
        if store.resolve() != store:
            raise ValueError("Unsafe permission checkpoint directory.")
        (store / (checkpoint + ".json")).unlink(missing_ok=True)
        marker.unlink(missing_ok=True)
    return {"ok": True}


def seal_added(file, previous, chat, dispatch_entry=None):
    if not chat_archive_paths.is_project_store(file.parent.parent):
        return []
    previous = previous or {"id": file.stem, "messages": []}
    by_key = defaultdict(deque)
    for row in previous.get("messages", []):
        if human(row):
            by_key[key(row)].append(row)
    previous_count = len(previous.get("messages", []))
    single_append = len(chat["messages"]) == previous_count + 1
    consumed = []
    for index, row in enumerate(chat["messages"]):
        if not human(row):
            continue
        old = by_key[key(row)]
        if old:
            source = old.popleft()
        else:
            marker = _pending_turn(file, key(row))
            try:
                pending = _json_file(marker)
            except FileNotFoundError:
                pending = {}
            if pending.get("generation") == previous.get("messageDeletionVersion", "") and pending.get("row"):
                source = pending["row"]
                consumed.append(marker)
            else:
                # A bulk import cannot attest historical turn boundaries. For a
                # normal dispatch use the current task panel before execution.
                if dispatch_entry == row.get("queueEntryId") and dispatch_entry:
                    _seal(file, dict(previous, tasks=chat.get("tasks", [])), row, index)
                elif index >= previous_count and single_append:
                    _seal(file, previous, row, index)
                else:
                    row.pop("permissionCheckpoint", None)
                continue
        if "permissionCheckpoint" in source:
            row["permissionCheckpoint"] = source["permissionCheckpoint"]
        else:
            row.pop("permissionCheckpoint", None)
    return consumed


def _journal(file):
    return chat_archive_paths.metadata_dir(file.parent.parent, create=True) / (file.stem + "-rewind.json")


def related_sessions(directory, id, candidates):
    """Only stop live continuations with a verified chain to the edited chat."""
    from engine.chat_catalog import chat_origin
    store = chat_records.location(directory, id).parent.parent
    parents = {}
    related = []
    for candidate in candidates:
        current = candidate
        seen = set()
        while current != id and current not in seen and isinstance(current, str) and re.fullmatch(r"subchat-[0-9a-f]{40}", current):
            seen.add(current)
            if current not in parents:
                try:
                    saved = _json_file(chat_records.location(store, current))
                except FileNotFoundError:
                    saved = {}
                parents[current] = chat_origin(saved, current) if saved.get("id", current) == current else None
            current = parents[current]
        if current == id and candidate != id:
            related.append(candidate)
    return related


@contextmanager
def retirement_lease(file, rewind):
    if not rewind or not file.is_file() or file.stem.startswith("subchat-") or not chat_archive_paths.is_project_store(file.parent.parent):
        yield
        return
    from engine.native_runtime_lease import lease
    scope = {"root": str(file.parent.parent.parent.parent), "chat_id": file.stem}
    # Short-lived preview and engine shutdown contexts can still be releasing
    # their shared lease after the desktop has acknowledged the stop.
    deadline = time.monotonic() + 4
    with ExitStack() as stack:
        while True:
            try:
                stack.enter_context(lease(scope, exclusive=True))
                break
            except OSError as error:
                if error.errno not in (errno.EAGAIN, errno.EWOULDBLOCK) and getattr(error, "winerror", None) != 33:
                    raise
                if time.monotonic() >= deadline:
                    raise ValueError("A process still owns this conversation. Finish the active session before editing.") from error
                time.sleep(0.05)
        yield


def prepare_permissions(file, before, chat, index):
    from engine import chat_rewind_permissions
    directory = file.parent.parent
    if not chat_archive_paths.is_project_store(directory):
        return None
    # Compare against the canonical prefix before redacting any native summaries.
    boundary = dict(chat, messages=[*before["messages"][:index], chat["messages"][index]])
    plan = chat_rewind_permissions.prepare_permission_rewind(directory.parent.parent, file.stem, before, index, boundary)
    for field in ("kb", "knowledgeBase", "attachments", "permissionMode"):
        if field in boundary:
            chat[field] = boundary[field]
        else:
            chat.pop(field, None)
    chat.pop("subagentScope", None)
    return plan


def commit(file, chat, plan, index, permission_plan):
    from engine import chat_rewind_permissions
    root = file.parent.parent.parent.parent
    atomic_json(_journal(file), {"version": chat["messageDeletionVersion"], "index": index,
                                 "plan": plan, "permissions": permission_plan})
    chat["rewindCleanupPending"] = True
    # Until this rename occurs, the old transcript and permission branch win.
    # Bypass authoritative_tasks here: the child sidecar is replaced in finish_pending.
    def publish():
        atomic_json(file, chat, ensure_ascii=False)
    if permission_plan:
        chat_rewind_permissions.apply_permission_rewind(root, file.stem, permission_plan, publish)
    else:
        publish()
    finish_pending(file, chat)


def finish_pending(file, chat):
    from engine import chat_rewind_context, provider_sessions
    journal = _journal(file)
    record = _json_file(journal)
    if record.get("version") != chat.get("messageDeletionVersion"):
        raise ValueError("The pending rewind does not match the saved conversation.")
    index = record["index"]
    row = chat["messages"][index]
    directory = file.parent.parent
    if record.get("permissions"):
        from engine import chat_rewind_permissions
        # The transcript is already committed. Replay any permission cleanup
        # interrupted after the atomic rename and before the selector settled.
        chat_rewind_permissions.apply_permission_rewind(directory.parent.parent, file.stem,
                                                       record["permissions"], lambda: None)
    if chat_archive_paths.is_project_store(directory) and record["plan"]["children"]:
        # Even a late composer save without subagentOrigin must see the
        # deletion before attempting to recreate a child directory.
        from engine.project_layout import CHAT_FOLDER
        markers = directory.parent / ".deleted-chats"
        if markers.resolve() != markers:
            raise ValueError("Unsafe deleted chat directory.")
        markers.mkdir(mode=0o700, exist_ok=True)
        for child in record["plan"]["children"]:
            identity = child["id"]
            if not CHAT_FOLDER.fullmatch(identity) or not identity.startswith("subchat-"):
                raise ValueError("Invalid deleted child identity.")
            marker = markers / identity
            if marker.is_symlink():
                raise ValueError("Unsafe deleted chat marker.")
            marker.touch(mode=0o600, exist_ok=True)
    chat_rewind_context.commit(directory, chat, record["plan"])
    if chat_archive_paths.is_project_store(directory):
        provider_sessions.invalidate(directory, file.stem, record["version"])
        discard_provider_homes(file)
        if not chat.get("subagentOrigin"):
            discard_launch_files(directory, file.stem)
        markers = _pending_turn(file, key(row)).parent
        if markers.exists():
            shutil.rmtree(markers)
        chat_rewind_permissions.prune_permission_checkpoints(directory.parent.parent, file.stem, [
            m["permissionCheckpoint"] for m in chat["messages"] if isinstance(m, dict) and m.get("permissionCheckpoint")])
        for child in record["plan"]["children"]:
            forget_private(directory, child["id"])
    chat_rewind_context.capture_turn(directory, dict(chat, messages=chat["messages"][:index]), key(row))
    chat.pop("rewindCleanupPending", None)
    chat_records._write(file, file.stem, chat)
    journal.unlink(missing_ok=True)


def recover(directory, id):
    from engine import chat_catalog
    file = chat_records.location(directory, id)
    if not file.is_file():
        return {"ok": False}
    with retirement_lease(file, True), chat_catalog.lifecycle_lock(file.parent.parent), chat_records.lock(file):
        chat = _json_file(file)
        if chat.get("rewindCleanupPending"):
            finish_pending(file, chat)
    return {"ok": True}


def forget_private(directory, identity):
    # The caller has already verified the identity's ownership and deleted its archive.
    from engine.project_layout import CHAT_ID
    if not CHAT_ID.fullmatch(identity):
        raise ValueError("Invalid archive identity.")
    if chat_archive_paths.is_project_store(directory):
        discard_launch_files(directory, identity)
    base = chat_archive_paths.metadata_dir(directory)
    for name in ("permission-history", "pending-turns"):
        target = base / name / identity
        if target.resolve() != target:
            raise ValueError("Unsafe turn checkpoint directory.")
        if target.is_dir():
            shutil.rmtree(target)
    if (base / (identity + "-rewind.json")).is_file():
        from engine import chat_rewind_children
        record = _json_file(base / (identity + "-rewind.json"))
        for row in record.get("plan", {}).get("children", []):
            chat_rewind_children.remove_rewind_trash(base, identity, row)
    for name in (identity + "-rewind.json", ".rewind-context-" + identity + ".json", ".rewind-context-" + identity + ".lock"):
        (base / name).unlink(missing_ok=True)
