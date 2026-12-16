"""Host deletion lease: serialize archive erasure with native journal writers."""
from contextlib import contextmanager
import copy
import json
from pathlib import Path
import sys

from engine import native_child_generations as generations
from engine.chat_archive_paths import metadata_dir
from engine.chat_access import _locked
from engine.native_child_offline import private_json
from engine.project_layout import CHAT_ID, chat_dir, chats_dir
from engine.subagent_store import atomic_json


def identities(entry):
    tx = entry.get("transaction") or {}
    return {value for value in [entry.get("logicalId"), entry.get("activeNativeId"),
        *entry.get("activeIds", []), *entry.get("retiredIds", []),
        *tx.get("oldIds", []), *tx.get("candidateIds", [])] if isinstance(value, str) and value}


def native_type(root, child_id):
    try:
        return private_json(chat_dir(root, child_id) / "native.json").get("type")
    except FileNotFoundError:
        return None


def plan(scope, child_ids, deleted_ids):
    journal = generations.load(scope)
    if journal.get("parentReset") or any(entry["phase"] in generations.PENDING for entry in journal["children"].values()):
        raise ValueError("A native parent or child context transaction is pending; finish or recover it before deleting the archive.")
    removed = {key: entry for key, entry in journal["children"].items() if entry["childChatId"] in child_ids}
    retained = {key: entry for key, entry in journal["children"].items() if key not in removed}
    protected = set().union(*(identities(entry) for entry in retained.values()))
    # UI aliases can be inferred from arbitrary child output. They are useful
    # for hiding stale cards but MUST NOT authorize physical native deletion.
    # The generation journal and primary native records are host authorities.
    erased = set().union(*(identities(entry) for entry in removed.values()))
    for child_id in child_ids:
        try:
            native = private_json(chat_dir(scope['root'], child_id) / 'native.json')
        except FileNotFoundError:
            continue
        if native.get('parentChatId') == scope['chat_id']:
            erased.update(value for value in (native.get('id'), native.get('nativeActiveId'))
                          if isinstance(value, str) and value)
    erased -= protected
    erased_types = {native_type(scope["root"], child_id) for child_id in child_ids}
    keep_ids = {entry["childChatId"] for entry in retained.values()}
    try:
        index = private_json(chat_dir(scope["root"], scope["chat_id"]) / "subagent-index.json")
        keep_ids.update(value for value in index.get("agents", {}).values()
                        if isinstance(value, str) and CHAT_ID.fullmatch(value) and value not in child_ids)
    except FileNotFoundError:
        pass
    kept_types = {native_type(scope["root"], child_id) for child_id in keep_ids}
    for entry in removed.values():
        definition = (entry.get("offlineCheckpoint") or {}).get("definition") or {}
        erased_types.add(definition.get("name"))
    for entry in retained.values():
        definition = (entry.get("offlineCheckpoint") or {}).get("definition") or {}
        kept_types.add(definition.get("name"))
    result = copy.deepcopy(journal)
    result["children"] = retained
    for identity in erased:
        result.get("codexRollouts", {}).pop(identity, None)
    # Definition names are identities, not transcripts. Shared definitions
    # belong to the surviving child too and must remain available to it.
    for name in erased_types - kept_types - {None, ""}:
        result.get("definitions", {}).pop(name, None)
    result["deletedNativeIds"] = sorted(set(result.get("deletedNativeIds", [])) | erased)
    result["parentChatId"] = scope["chat_id"]
    return result


@contextmanager
def deletion_lease(payload):
    root = Path(payload["root"]).resolve()
    parent = payload["parentId"]
    if not isinstance(parent, str) or not CHAT_ID.fullmatch(parent):
        raise ValueError("Invalid archive owner.")
    scope = {"root": str(root), "chat_id": parent}
    directory = chat_dir(root, parent)
    if directory.resolve() != directory or not directory.is_dir():
        raise ValueError("Unsafe archive owner directory.")
    children = payload.get("children")
    if not isinstance(children, list) or any(not isinstance(value, str) or not CHAT_ID.fullmatch(value) for value in children):
        raise ValueError("Invalid archive child identities.")
    deleted = payload.get("deletedIds")
    if not isinstance(deleted, list) or any(not isinstance(value, str) or not value or len(value) > 200 for value in deleted):
        raise ValueError("Invalid deleted native identities.")
    with _locked(root, parent):
        proposed = plan(scope, set(children), deleted)
        # Descendants are stopped by the host before this lease; reject their
        # unfinished durable context transactions before removing any folder.
        for child in children:
            if chat_dir(root, child).exists():
                plan({"root": str(root), "chat_id": child}, set(), [])
        def prune():
            deletion = private_json(metadata_dir(chats_dir(root)) / (".subagent-delete-" + parent + ".json"))
            if (deletion.get("parentId") != parent or not set(deleted) <= set(deletion.get("deletedIds") or [])
                    or not set(children) <= {item.get("id") for item in deletion.get("children", [])}):
                raise ValueError("The durable archive deletion proposal changed.")
            # Even a first capture that was waiting for this lock must observe the
            # identity tombstones; no deleted transcript is retained here.
            atomic_json(generations.path(scope), proposed)
            from engine.native_runtime_delete import cleanup_deferred, sweep
            pending = sweep(scope, proposed)
            atomic_json(generations.path(scope), proposed)
            # The journal owns deferred erasure of shared provider files. The
            # archive can commit its tombstones and remove the child folder now.
            failure = next((entry for entry in pending if not cleanup_deferred(entry)), None)
            if failure:
                return {"ok": False, "nativeCleanupPending": True,
                        "detail": "The archive was not fully deleted. " + failure["reason"]}
            return {"ok": True, "pruned": True}
        yield prune


def serve(stream, output):
    def reply(value):
        output.write(json.dumps(value) + "\n")
        output.flush()

    with deletion_lease(json.loads(stream.readline())) as prune:
        reply({"ok": True, "ready": True})
        if json.loads(stream.readline() or "null") != {"operation": "prune"}:
            return
        result = prune()
        reply(result)
        if result["ok"]:
            stream.readline()


def main():
    try:
        serve(sys.stdin, sys.stdout)
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(json.dumps({"ok": False, "detail": str(error)}), flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
