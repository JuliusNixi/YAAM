"""Validate and journal removal of archived native continuations and their owned files."""
from contextlib import ExitStack, nullcontext
from hashlib import sha256
import json
import re
import shutil
from uuid import uuid4

from engine import chat_catalog, chat_records, chat_subagent_history as history, native_child_delete, provider_sessions
from engine.chat_archive_paths import metadata_dir
from engine.chat_management_store import _json_file
from engine.chat_scope import _subagent_conversation_id
from engine.storage_io import atomic_json, exclusive_lock
from engine.subagent_archive import archive_rows, archived_completed, keys, verified

ERROR = "Could not delete completed subagents."
CHANGED = "The subagent archive changed. Please try again."
BUSY = "A subagent conversation is still running."


def optional(file):
    try:
        return _json_file(file)
    except FileNotFoundError:
        return None


def prune_indexes(parent_file, children):
    from engine.subagent_store import INDEX, INDEX_LOCK, read_index
    directory = parent_file.parent
    with exclusive_lock(directory / INDEX_LOCK):
        index = read_index(directory / INDEX)
        removed = [key for key, linked in index["agents"].items() if linked in children]
        for key in removed:
            del index["agents"][key]
            index.get("managed", {}).pop(key, None)
        if removed:
            atomic_json(directory / INDEX, index)


def owned_folders(folder, child):
    if folder.name != "chats":
        return []
    def directory(path):
        if path.is_symlink() or path.exists() and not path.is_dir():
            raise ValueError("Unsafe subagent data directory.")
        return path.is_dir()
    home = folder / child
    result = []
    if directory(home):
        for name in ("output", "tmp"):
            directory(home / name)
        result.append(home)
    return result


def validate_journal(journal, parent):
    deleted = journal["deletedIds"]
    if (journal["parentId"] != parent or not isinstance(deleted, list) or
            not all(isinstance(v, str) and 0 < len(v) <= 200 for v in deleted) or
            not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", journal["deletionVersion"]) or
            not isinstance(journal["children"], list)):
        raise ValueError(ERROR)
    origins = {row["id"]: row for row in journal["children"]}
    for child, row in origins.items():
        if child != _subagent_conversation_id(row["parentId"], row["agentId"]):
            raise ValueError(ERROR)
        visited = set()
        while row["parentId"] != parent:
            if row["id"] in visited:
                raise ValueError(ERROR)
            visited.add(row["id"])
            row = origins[row["parentId"]]
        if row["agentId"] not in deleted:
            raise ValueError(ERROR)


def make_plan(file, parent, requested, busy, journal_file):
    folder, identity = file.parent.parent, file.stem
    journal = optional(journal_file)
    if journal is not None:
        validate_journal(journal, identity)
    journal = journal or {}
    deleted = list(journal.get("deletedIds", []))
    children, versions = {}, {}
    def descend(owner, item, siblings, seen):
        found = {}
        aliases = history.aliases(item)
        for alias in keys(item):
            child = _subagent_conversation_id(owner, alias)
            if not child or child in seen:
                continue
            seen.add(child)
            target = chat_records.location(folder, child)
            version = chat_records.revision(target)
            data = _json_file(target) if version else None
            if data is None:
                if any(alias in history.aliases(other) and not history.same(aliases, history.aliases(other), True) for other in siblings):
                    continue
            else:
                origin = history.origin(data.get("subagentOrigin"), child)
                if not origin or origin["chatId"] != owner or not history.same(aliases, history.aliases(origin), True):
                    continue
                alias = origin["id"]
            if child in busy:
                return None
            found[child] = dict(id=child, parentId=owner, agentId=alias)
            versions[child] = version
            if data:
                nested = archive_rows(data)
                if any(not verified(row) for row in nested):
                    return None
                for row in nested:
                    below = descend(child, row, nested, seen)
                    if below is None:
                        return None
                    found.update(below)
        return found

    rows = archive_rows(parent)
    hidden = {v for v in parent.get("dismissedSubagents") or [] if isinstance(v, str)}
    for row in rows:
        strong = history.stable(history.aliases(row))
        archived = bool(strong & hidden and archived_completed(row))
        if strong.intersection(deleted) and not archived:
            raise ValueError(CHANGED)
        if archived and strong.intersection(requested):
            selected = descend(identity, row, rows, set())
            if selected is not None:
                deleted.extend(keys(row))
                children.update(selected)
    for old in journal.get("children", []):
        child = old["id"]
        if child in busy:
            raise ValueError(BUSY)
        target = chat_records.location(folder, child)
        version = chat_records.revision(target)
        data = _json_file(target) if version else None
        if data is not None:
            origin = history.origin(data.get("subagentOrigin"), child)
            if not origin or origin["chatId"] != old["parentId"] or origin["id"] != old["agentId"] or any(not verified(row) for row in archive_rows(data)):
                raise ValueError(CHANGED)
        versions[child] = version
        children[child] = old
    folders = [path for child in children for path in owned_folders(folder, child)]
    deleted = list(dict.fromkeys(deleted))
    proof = [chat_records.revision(file), chat_records.revision(journal_file), deleted,
             sorted((child, versions[child]) for child in children)]
    token = sha256(json.dumps(proof, separators=(",", ":")).encode()).hexdigest()
    return token, deleted, children, folders, journal.get("deletionVersion")


def remove(directory, id, requestedIds, busy=None, preview=False, expected=None):
    try:
        if not isinstance(requestedIds, list) or busy is not None and not isinstance(busy, list):
            raise ValueError(ERROR)
        file = chat_records.location(directory, id)
        folder = file.parent.parent
        if not file.is_file():
            raise ValueError(ERROR)
        journal = metadata_dir(folder) / (".subagent-delete-" + id + ".json")
        requested = {v for v in requestedIds if isinstance(v, str)}
        busy = set(busy or [])
        with chat_catalog.lifecycle_lock(folder), chat_records.lock(file):
            parent = _json_file(file)
            if parent.get("id", id) != id:
                raise ValueError(ERROR)
            token, deleted, children, folders, generation = make_plan(file, parent, requested, busy, journal)
            if expected is not None and expected != token:
                return dict(ok=False, conflict=True, errorKey=CHANGED)
            result = dict(ok=True, deletedIds=deleted, continuationIds=list(children))
            if preview:
                return dict(result, revision=token)
            if not deleted:
                return result
            root = folder.parent.parent
            if not chat_catalog.is_project_store(folder) and (file.parent / "native-child-generations.json").exists():
                raise ValueError("Migrate the native archive before deleting it.")
            lease = (native_child_delete.deletion_lease(dict(root=str(root), parentId=id, deletedIds=deleted, children=list(children)))
                     if chat_catalog.is_project_store(folder) else nullcontext(lambda: {"ok": True}))
            with ExitStack() as records:
                for child in sorted(children):
                    target = chat_records.location(folder, child)
                    if target.is_file():
                        records.enter_context(chat_records.lock(target))
                if make_plan(file, parent, requested, busy, journal)[0] != token:
                    return dict(ok=False, conflict=True, errorKey=CHANGED)
                with lease as prune:
                    generation = generation or str(uuid4())
                    metadata_dir(folder, create=True)
                    atomic_json(journal, dict(parentId=id, deletionVersion=generation, deletedIds=deleted, children=list(children.values())))
                    provider_sessions.invalidate(directory, id, generation)
                    pruned = prune()
                    if not pruned["ok"]:
                        return dict(pruned, errorKey=ERROR)
                    history.clean(parent, deleted)
                    parent.update(subagentDeletionVersion=generation, contextInvalidated=True,
                        deletedSubagentContinuations=list(dict.fromkeys([*(parent.get("deletedSubagentContinuations") or []), *children])))
                    parent.pop("compaction", None)
                    parent.pop("providerSession", None)
                    chat_records._write(file, id, parent)
                    prune_indexes(file, children)
                    # Publish the tombstones before releasing the child locks. A
                    # new child save sees the parent while its folder is removed.
                    records.close()
                    for path in dict.fromkeys(folders):
                        shutil.rmtree(path)
                    for child in children:
                        chat_records.location(folder, child).unlink(missing_ok=True)
                    journal.unlink()
            return dict(result, deletionVersion=generation)
    except (OSError, ValueError, TypeError, KeyError, RuntimeError) as error:
        return dict(ok=False, errorKey=ERROR, detail=str(error))
