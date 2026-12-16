"""Archive a verified continuation under its parent's and children's record locks."""
from contextlib import ExitStack
from uuid import NAMESPACE_URL, uuid5

from engine import chat_catalog, chat_native_context, chat_records, chat_subagent_history, provider_sessions
from engine.chat_management_store import _json_file
from engine.chat_scope import _subagent_conversation_id
from engine.subagent_memory import normalize_resolution
from engine.subagents import is_housekeeping_progress, is_root_agent

ARCHIVE_ERROR = "Could not archive the subagent."
INCOMPLETE = "Only completed subagents can be archived."


def recover_rows(directory, id, knownIds, assignedIds, deletedIds, deletedContinuations):
    """Recover missing children by verified identity without scanning other chats."""
    from engine.subagent_store import INDEX, archived, indexed_native_record, read_index
    from engine.managed_subagents import saved_state
    from engine.subagents import MAX_TEXT
    file = chat_records.location(directory, id)
    if not chat_catalog.is_project_store(file.parent.parent) or id.startswith("subchat-"):
        return []
    try:
        index = read_index(file.parent / INDEX)
    except (OSError, ValueError):
        index = {"agents": {}}
    addresses = {agent: child if isinstance(child, str) else None for agent, child in index["agents"].items()}
    for agent in assignedIds:
        # Older parents may have only a task link. The child record must
        # independently confirm both identities before it can supply a row.
        addresses.setdefault(agent, _subagent_conversation_id(id, agent))
    excluded = set(knownIds) | set(deletedIds)
    skip = set(deletedContinuations) | {addresses.get(agent) for agent in excluded}
    addresses = {agent: child for agent, child in addresses.items() if child and child not in skip}
    if not addresses:
        return []
    root = file.parent.parent.parent.parent
    scope = {"root": str(root), "chat_id": id}
    result = []
    for agent, child in addresses.items():
        if child != _subagent_conversation_id(id, agent):
            continue
        try:
            state = saved_state(file.parent, child, agent, index)
            row = state["record"] if state else indexed_native_record(root, id, agent, child, {"agents": addresses})
        except (OSError, ValueError, TypeError, AttributeError, KeyError):
            continue
        if not row:
            continue
        if chat_subagent_history.stable(chat_subagent_history.aliases(row)) & excluded:
            continue
        item = {k: row[k] for k in ("id", "aliases", "type", "title", "titleSource", "status", "nativeStatus",
                "selection", "resolution", "inputCapture", "taskSummary", "resultSummary", "activitySummary",
                "failureReason", "managedRevision", "activeMessageId", "nativeGeneration", "nativeActiveId",
                "retiredNativeIds", "archived") if k in row}
        for key in ("input", "output", "answerText"):
            if isinstance(row.get(key), str):
                item[key] = row[key][:MAX_TEXT]
        if archived(scope, row, parent={}):
            item["archived"] = True
        if item.get("resolution") and not verified(row):
            item.pop("resolution")
        result.append(dict(item, continuationId=child))
    return result


def archive_rows(chat):
    history = [{"role": "assistant", "subagents": chat.get("subagents") or []}, *(chat.get("messages") or [])]
    entries = [(turn, row) for turn, message in enumerate(history)
               if isinstance(message, dict) and message.get("role") == "assistant"
               for row in message.get("subagents") or [] if isinstance(row, dict) and isinstance(row.get("id"), str)]
    root_ids = set().union(*(chat_subagent_history.aliases(row) for _, row in entries if is_root_agent(row)))
    return chat_native_context.merge_children([(turn, row) for turn, row in entries
        if not is_root_agent(row) and not root_ids.intersection(chat_subagent_history.aliases(row))
        and not is_housekeeping_progress(row)])


def keys(row):
    ordered = [row["id"], *(row.get("aliases") or [])]
    return list(dict.fromkeys([*ordered, *sorted(chat_subagent_history.aliases(row) - set(ordered))]))


def verified(row):
    value = row.get("resolution")
    if not isinstance(value, dict):
        return False
    # Old desktop records did not store previousStatus. The saved verification
    # and its evidence still have to pass the engine's resolution checks.
    if not value.get("previousStatus"):
        value = dict(value, previousStatus="waiting")
    return bool(normalize_resolution(value, row))


def archived_completed(row):
    # Historical archives may predate the parent's resolution record.
    return bool(verified(row) or row.get("status") in ("waiting", "completed")
                and row.get("nativeStatus", row.get("status")) in ("completed", "complete"))


def _managed_ready(parent, target, identity):
    from engine.managed_subagents import saved_state
    managed = saved_state(parent, target.stem, identity)
    return not managed or (not managed["active"] and not managed["pending"]
                           and managed["record"].get("nativeStatus") != "running" and verified(managed["record"]))


def archive(directory, id, agentId, preview=False, nativeHost=False, expectedRevision=None, acknowledged=None):
    file = chat_records.location(directory, id)
    if not isinstance(agentId, str) or not file.is_file():
        return chat_records.fail(ARCHIVE_ERROR)
    with chat_catalog.lifecycle_lock(file.parent.parent), chat_records.lock(file):
        revision = chat_records.revision(file)
        if expectedRevision is not None and revision != expectedRevision:
            return dict(ok=False, conflict=True, errorKey=ARCHIVE_ERROR)
        parent = _json_file(file)
        if not isinstance(parent, dict) or parent.get("id", id) != id or parent.get("subagentOrigin"):
            return chat_records.fail(ARCHIVE_ERROR)
        item = next((r for r in archive_rows(parent) if agentId in chat_subagent_history.aliases(r)), None)
        if not item or not verified(item):
            return chat_records.fail(INCOMPLETE)
        # A stale renderer can still show the previous resolution while the
        # managed child processes new work. Check before proposing a change
        # to the parent CLI, and again with the child locked at commit time.
        linked = _subagent_conversation_id(id, item["id"])
        if linked and not _managed_ready(file.parent, chat_records.location(directory, linked), item["id"]):
            return chat_records.fail(INCOMPLETE)
        aliases = keys(item)
        continuations = [child for alias in aliases if (child := _subagent_conversation_id(id, alias))]
        dismissed = list(dict.fromkeys([*(v for v in parent.get("dismissedSubagents") or [] if isinstance(v, str)),
                                        *(k for k in aliases if k in chat_subagent_history.stable(set(aliases)))]))
        generation = str(uuid5(NAMESPACE_URL, str(file.absolute()) + ":" + revision + ":" + item["id"]))
        parent.update(dismissedSubagents=dismissed, subagentDeletionVersion=generation, contextInvalidated=True)
        parent.pop("providerSession", None)
        parent.pop("compaction", None)
        fields = dict(dismissedSubagents=dismissed, continuationIds=continuations, generation=generation)
        if chat_catalog.is_project_store(file.parent.parent) and not nativeHost:
            from engine import native_child_generations, native_child_offline
            journal = native_child_generations.load({"root": str(file.parent.parent.parent.parent), "chat_id": id})
            try:
                native_child_offline._runtime_stopped(journal)
            except ValueError:
                nativeHost = True
        if preview or nativeHost and acknowledged is None:
            proposal = dict(ok=bool(preview), revision=revision, **fields)
            if nativeHost:
                proposal.update(hostOperation="archive", chat=parent, context=chat_native_context.build(parent))
            return proposal
        if nativeHost and (acknowledged != generation or expectedRevision != revision):
            return dict(ok=False, conflict=True, errorKey=ARCHIVE_ERROR)
        with ExitStack() as children:
            owned = []
            for child in sorted(continuations):
                target = chat_records.location(directory, child)
                if not target.is_file():
                    continue
                children.enter_context(chat_records.lock(target))
                record = _json_file(target)
                origin = record.get("subagentOrigin") if isinstance(record, dict) else None
                if not chat_subagent_history.origin(origin, child) or origin["chatId"] != id:
                    continue
                if not _managed_ready(file.parent, target, origin["id"]):
                    return chat_records.fail(INCOMPLETE)
                owned.append((target, record))
            provider_sessions.invalidate(directory, id, generation)
            chat_records._write(file, id, parent)
            try:
                for target, record in owned:
                    record["subagentArchived"] = True
                    record["subagentOrigin"]["archived"] = True
                    chat_records._write(target, target.stem, record)
            except (OSError, ValueError) as error:
                return dict(ok=False, saved=True, errorKey=ARCHIVE_ERROR, detail=str(error), **fields)
        return dict(ok=True, **fields)
