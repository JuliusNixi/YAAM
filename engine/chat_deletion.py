"""Remove the files owned by a conversation and its verified descendants."""
from collections import defaultdict
from contextlib import ExitStack
from pathlib import Path
import json
import re
import shutil

from engine import chat_rewind_children as children
from engine.chat_archive_paths import is_project_store, metadata_dir
from engine.chat_management_store import _json_file
from engine.chat_scope import _subagent_conversation_id as child_id
from engine.storage_io import atomic_json

PNG = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\.png")


def optional(file):
    try:
        return _json_file(file)
    except FileNotFoundError:
        return {}


def legacy_images(document, directory, *, attachments_only=False):
    """Only clipboard copies inside YAAM's former project-wide attachment store."""
    found = set()
    stack = [(document, False)]
    while stack:
        item, is_path = stack.pop()
        if isinstance(item, list):
            stack.extend((entry, is_path) for entry in item)
        elif isinstance(item, dict):
            stack.extend((value, key in ('path', 'realPath', 'attachmentPaths')) for key, value in item.items())
        elif isinstance(item, str) and (is_path or not attachments_only) and item.endswith(".png") and len(item) < 32768:
            path = Path(item)
            if path.parent == directory and PNG.fullmatch(path.name):
                found.add(path.name)
    return found


def plan(folder, owner, images):
    by_parent = defaultdict(dict)
    for home in folder.iterdir():
        if not re.fullmatch(r"subchat-[0-9a-f]{40}", home.name) or home.is_symlink() or not home.is_dir():
            continue
        for filename, origin_field, parent_key, agent_key in (
                ("subagent-scope.json", None, "parentChatId", "agentId"),
                ("native.json", None, "parentChatId", "id"),
                (home.name + ".json", "subagentOrigin", "chatId", "id")):
            try:
                doc = optional(home / filename)
            except (ValueError, UnicodeError):
                continue
            origin = doc.get(origin_field) if origin_field and isinstance(doc, dict) else doc
            if isinstance(origin, dict) and home.name == child_id(origin.get(parent_key), origin.get(agent_key)):
                by_parent[origin[parent_key]][home.name] = origin[agent_key]
                break
    edges, candidates, visited, pending = [], set(), {owner}, [owner]
    while pending:
        parent = pending.pop()
        home = folder / parent
        if home.is_symlink():
            raise ValueError("Unsafe chat directory.")
        if is_project_store(folder):
            journal = optional(metadata_dir(folder) / (".subagent-delete-" + parent + ".json"))
            if journal:
                from engine.subagent_removal import validate_journal
                validate_journal(journal, parent)
                for edge in journal["children"]:
                    by_parent[edge["parentId"]][edge["id"]] = edge["agentId"]
        try:
            doc = optional(home / (parent + ".json"))
        except (json.JSONDecodeError, UnicodeError):
            doc = {}
        if not isinstance(doc, dict):
            doc = {}
        if images.is_dir():
            candidates.update(legacy_images(doc, images, attachments_only=True))
        groups, _, _ = children.inventory(home, doc)
        known = dict(by_parent[parent])
        for linked, aliases in groups.items():
            if (folder / linked).is_dir() or linked in by_parent:
                known[linked] = next(k for k in aliases if child_id(parent, k) == linked)
        for linked, agent in known.items():
            if (folder / linked).is_symlink():
                raise ValueError("Unsafe subagent folder.")
            if linked not in visited:
                visited.add(linked)
                edges.append([parent, agent])
                pending.append(linked)
    return dict(owner=owner, children=edges, images=sorted(candidates))


def remove_tree(folder, owner, expected):
    with ExitStack() as leases:
        return _remove(folder, owner, expected, leases)


def _remove(folder, owner, expected, leases):
    from engine import chat_folders, chat_records
    from engine.chat_rewind import forget_private
    project = is_project_store(folder)
    images = folder.parent / ".attachments"
    file = chat_records.location(folder, owner)
    marker = folder.parent / ".deleted-chats" / owner
    if project and (marker.parent.is_symlink() or marker.is_symlink() or images.is_symlink()):
        raise ValueError("Unsafe chat deletion path.")
    journal = metadata_dir(folder) / (".chat-delete-" + owner + ".json")
    pending = (optional(journal) or None) if project else None
    if pending is None:
        if expected is not None and _json_file(file).get("createdAt", "") != expected:
            return chat_records.fail("The target conversation changed. Refresh the chat list.")
        pending = plan(folder, owner, images)
    order = [owner]
    if pending["owner"] != owner:
        raise ValueError("Invalid deletion record.")
    for parent, agent in pending["children"]:
        linked = child_id(parent, agent)
        if not linked or parent not in order or linked in order:
            raise ValueError("Invalid deletion record.")
        order.append(linked)
    targets = [chat_records.location(folder, identity).parent for identity in order]
    if project:
        from engine.native_runtime_lease import lease
        for target in targets:
            if target.is_dir():
                leases.enter_context(lease({"root": folder.parent.parent, "chat_id": target.name}, exclusive=True))
        marker.parent.mkdir(mode=0o700, exist_ok=True)
        metadata_dir(folder, create=True)
        atomic_json(journal, pending)
        for identity in order:
            receipt = marker.parent / identity
            if receipt.is_symlink():
                raise ValueError("Unsafe deletion marker.")
            receipt.touch(mode=0o600, exist_ok=True)
        remaining = set(pending["images"])
        if any(not PNG.fullmatch(name) for name in remaining):
            raise ValueError("Invalid attachment name.")
        if remaining:
            for home in folder.iterdir():
                if home.name in order or home.is_symlink() or not home.is_dir():
                    continue
                try:
                    survivor = optional(home / (home.name + ".json"))
                except (ValueError, UnicodeError):
                    # An unreadable transcript might still reference a shared clipboard image.
                    remaining.clear()
                    break
                remaining.difference_update(legacy_images(survivor, images))
            for name in remaining:
                (images / name).unlink(missing_ok=True)
        from engine.mailbox import forget_chats
        forget_chats(folder, order)
        from engine import chat_management_store as management
        from engine.storage_io import exclusive_lock
        meta = metadata_dir(folder, create=True)
        with exclusive_lock(meta / ".chat-management.lock"):
            ownership = management._raw_ownership(folder)
            removed = set(order)
            changed = False
            for kind in ("chats", "folders"):
                for key, record in list(ownership[kind].items()):
                    if (kind == "chats" and key in removed) or record.get("creatorChatId") in removed:
                        ownership[kind].pop(key)
                        changed = True
            if changed:
                atomic_json(meta / management.FILE_NAME, ownership)
        if not chat_folders.execute("forgetChats", str(folder), ids=order)["ok"]:
            raise ValueError("Could not update chat folders.")
    for target in reversed(targets):
        if project:
            forget_private(folder, target.name)
            meta = metadata_dir(folder)
            (meta / (".subagent-delete-" + target.name + ".json")).unlink(missing_ok=True)
            prefix = "." + target.name + ".json"
            for stage in meta.glob(prefix + "*"):
                suffix = stage.name[len(prefix):]
                if re.fullmatch(r"[a-z0-9_]{8}|\.[a-f0-9-]{36}\.tmp", suffix):
                    stage.unlink(missing_ok=True)
        if target.exists():
            shutil.rmtree(target)
    if project:
        # Keep only the empty ID tombstone to reject late writes after restart.
        journal.unlink()
    return dict(ok=True, removedIds=order)
