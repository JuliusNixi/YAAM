"""The access a chat's user approved or revoked, kept for the whole chat.

The host derives a chat's grants from its user messages (attachments, typed
paths, + selections, @ chat tags; engine.chat_scope). This file adds what the
user decided later, in YAAM-data/chats/<chat-id>/access.json:

- grants the model asked for with request_file_access and the user approved,
  or that the user's own words in the chat already allowed (a quote the host
  found in one of the user's messages);
- grants the user removed from the chat's list (the x next to an entry).

A removal voids a derived grant given before it: attaching or typing the same
path in a later message grants it again. An approved grant is removed at once.
The engine writes this file under an exclusive lock; the model never can (the
file-access hook refuses its writes to it).
"""
from contextlib import contextmanager
import copy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import secrets
import time
import unicodedata

ACCESS_FILE = "access.json"
# Remember new external working files so the model can finish writing them.
# Renaming and deletion are checked independently.
CREATED_FILE = "access-created.txt"
LEVELS = ("read", "create", "write", "delete")
# The levels a user approves, and what each lets the model do with the path.
LEVEL_TEXT = {
    "read": "read",
    "create": "read and create files",
    "write": "read, create and change in place",
    "delete": "read, create, change in place, rename, move and delete",
}
MAX_CREATED = 20000


def now():
    return datetime.now(timezone.utc).isoformat()


def timestamp(value):
    """Seconds since the epoch of an ISO time, 0 for anything else."""
    if isinstance(value, (int, float)) and value > 0:
        return float(value)
    if not isinstance(value, str) or not value:
        return 0.0
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return 0.0
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def chat_folder(root, chat_id):
    from engine.project_layout import chat_dir
    return chat_dir(root, chat_id)


def access_path(root, chat_id):
    from engine.chat_rewind_permissions import permission_file
    return permission_file(root, chat_id, ACCESS_FILE)


def created_path(root, chat_id):
    from engine.chat_rewind_permissions import permission_file
    return permission_file(root, chat_id, CREATED_FILE)


def _clean_path(value):
    if not isinstance(value, str) or not value.startswith("/") or "\x00" in value or len(value) > 4096:
        return None
    return unicodedata.normalize("NFC", os.path.normpath(value))


def _clean_state(value):
    state = {"version": 1, "grants": [], "revoked": []}
    if not isinstance(value, dict):
        return state
    raw_revoked = value.get('revokedWrites')
    revoked_writes = [dict(path=path, revokedAt=item['revokedAt'])
                      for item in (raw_revoked if isinstance(raw_revoked, list) else []) if isinstance(item, dict)
                      and (path := _clean_path(item.get('path'))) and timestamp(item.get('revokedAt'))]
    if revoked_writes:
        state['revokedWrites'] = revoked_writes
    for item in value.get("grants") if isinstance(value.get("grants"), list) else ():
        if not isinstance(item, dict):
            continue
        path = _clean_path(item.get("path"))
        if path is None or item.get("access") not in LEVELS:
            continue
        grant = {"id": str(item.get("id") or "grant-" + secrets.token_hex(4))[:40], "path": path,
                 "access": item["access"], "grantedAt": str(item.get("grantedAt") or "")[:64]}
        if isinstance(item.get("reason"), str) and item["reason"].strip():
            grant["reason"] = " ".join(item["reason"].split())[:500]
        if isinstance(item.get("declared"), str) and item["declared"].strip():
            grant["declared"] = " ".join(item["declared"].split())[:500]
        state["grants"].append(grant)
    for item in value.get("revoked") if isinstance(value.get("revoked"), list) else ():
        if not isinstance(item, dict):
            continue
        record = {"revokedAt": str(item.get("revokedAt") or "")[:64]}
        path = _clean_path(item.get("path"))
        chat = item.get("chat")
        if path is not None:
            record["path"] = path
        elif isinstance(chat, str) and 0 < len(chat) <= 80 and chat.replace("-", "").replace("_", "").isalnum():
            record["chat"] = chat
        else:
            continue
        state["revoked"].append(record)
    return state


def checked_state(state):
    """Reject damaged authoritative decisions instead of silently dropping a revocation."""
    from engine.project_layout import CHAT_ID
    if (not isinstance(state, dict) or state.get("version", 1) != 1
            or any(not isinstance(state.get(key, []), list) for key in ("grants", "revoked", "revokedWrites"))):
        raise ValueError("Invalid chat access file.")
    for item in state.get("grants", ()):
        if not isinstance(item, dict) or not _clean_path(item.get("path")) or item.get("access") not in LEVELS:
            raise ValueError("Invalid saved approval.")
    for item in state.get("revoked", ()):
        if (not isinstance(item, dict) or not (_clean_path(item.get("path"))
                or isinstance(item.get("chat"), str) and CHAT_ID.fullmatch(item["chat"]))):
            raise ValueError("Invalid saved revocation.")
    for item in state.get("revokedWrites", ()):
        if not isinstance(item, dict) or not _clean_path(item.get("path")) or not timestamp(item.get("revokedAt")):
            raise ValueError("Invalid saved write revocation.")
    return _clean_state(state)


def load(root, chat_id):
    """The chat's decisions; a missing or damaged file means none."""
    path = access_path(root, chat_id)
    if path.parent != chat_folder(root, chat_id):
        from engine.chat_management_store import _json_file
        return checked_state(_json_file(path))
    try:
        if path.is_symlink():
            return _clean_state(None)
        return _clean_state(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError, TypeError):
        return _clean_state(None)


@contextmanager
def _locked(root, chat_id):
    """Exclusive access to the chat's file for one read-modify-write."""
    folder = chat_folder(root, chat_id)
    folder.mkdir(parents=True, exist_ok=True)
    lock = folder / (ACCESS_FILE + ".lock")
    from engine.storage_io import exclusive_lock
    with exclusive_lock(lock):
        yield


def _save(root, chat_id, state):
    path = access_path(root, chat_id)
    from engine.storage_io import atomic_json
    atomic_json(path, _clean_state(state), ensure_ascii=False)


def grant(root, chat_id, paths, access, reason="", declared="", *, expected_generation=None):
    """Record the user's approval; returns the new grant records.

    *declared* is the user's own words that allowed it in the chat, when the
    user did not have to confirm it again.
    """
    if access not in LEVELS:
        raise ValueError("Use access read, create, write or delete.")
    cleaned = []
    for value in paths:
        path = _clean_path(value)
        if path is None:
            raise ValueError("Use absolute paths.")
        if path not in cleaned:
            cleaned.append(path)
    if not cleaned:
        raise ValueError("Name at least one path.")
    stamp = now()
    records = [{"id": "grant-" + secrets.token_hex(6), "path": path, "access": access, "grantedAt": stamp,
                **({"reason": " ".join(reason.split())[:500]} if isinstance(reason, str) and reason.strip() else {}),
                **({"declared": " ".join(declared.split())[:500]}
                   if isinstance(declared, str) and declared.strip() else {})}
               for path in cleaned]
    with _locked(root, chat_id):
        if expected_generation is not None:
            from engine.chat_rewind_permissions import require_generation
            require_generation(root, chat_id, expected_generation)
        state = load(root, chat_id)
        # A concurrent approval may have granted more while the card was open.
        # Only a user revocation withdraws an existing capability.
        existing = {item["path"]: item for item in state["grants"]}
        for index, record in enumerate(records):
            previous = existing.get(record["path"])
            if previous and LEVELS.index(previous["access"]) >= LEVELS.index(access):
                records[index] = previous
            else:
                existing[record["path"]] = record
        state["grants"] = list(existing.values())
        _save(root, chat_id, state)
    return records


def revoke(root, chat_id, *, path=None, chat=None, grant_id=None):
    """Remove one entry of the chat's list: an approved grant, a derived path or a tagged chat."""
    with _locked(root, chat_id):
        state = load(root, chat_id)

        def remember(field, key, value):
            entries = [item for item in state.get(field, ()) if item.get(key) != value]
            state[field] = [*entries, {key: value, "revokedAt": now()}]

        if grant_id:
            before = len(state["grants"])
            for item in state['grants']:
                if item['id'] == grant_id and item['access'] in ('write', 'delete'):
                    remember("revokedWrites", "path", item["path"])
            state["grants"] = [item for item in state["grants"] if item["id"] != grant_id]
            if len(state["grants"]) == before:
                raise ValueError("Unknown grant.")
        elif chat:
            remember("revoked", "chat", chat)
        else:
            cleaned = _clean_path(path)
            if cleaned is None:
                raise ValueError("Use an absolute path.")
            remember("revoked", "path", cleaned)
        _save(root, chat_id, state)
    return state


def load_created(root, chat_id):
    """Paths this chat's model created inside folders it may only add to."""
    try:
        path = created_path(root, chat_id)
        if path.is_symlink():
            return set()
        with open(path, encoding="utf-8") as handle:
            return {line.rstrip("\n") for line in handle if line.startswith("/")}
    except OSError:
        return set()


def record_created(root, chat_id, paths, *, expected_generation=None):
    """Serialize ownership changes with capture and rewind."""
    lines = "".join(path + "\n" for path in paths if _clean_path(path) == path and "\n" not in path and "\r" not in path)
    if not lines:
        return
    with _locked(root, chat_id):
        if expected_generation is not None:
            from engine.chat_rewind_permissions import require_generation
            require_generation(root, chat_id, expected_generation)
        _append_created(root, chat_id, lines)


def _append_created(root, chat_id, lines):
    target = created_path(root, chat_id)
    try:
        if target.is_file() and target.stat().st_size > MAX_CREATED * 256:
            return
        descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0), 0o600)
    except OSError:
        return
    try:
        os.write(descriptor, lines.encode("utf-8"))
    finally:
        os.close(descriptor)


def _revocations(state):
    paths, chats = {}, {}
    for item in state["revoked"]:
        stamp = timestamp(item.get("revokedAt"))
        if "path" in item:
            paths[item["path"]] = max(paths.get(item["path"], 0.0), stamp)
        else:
            chats[item["chat"]] = max(chats.get(item["chat"], 0.0), stamp)
    return paths, chats


_DERIVED = ("attachment_paths", "attachment_dirs", "external_files", "external_dirs", "external_read_dirs",
            "knowledge_base_paths", "knowledge_base_dirs", "inherited_owned_paths")


def effective_scope(scope, state=None):
    """The host-derived *scope* with the user's later decisions applied.

    Idempotent: it starts again from the derived grants kept in the scope.
    """
    if not isinstance(scope, dict) or not scope.get("root") or not scope.get("chat_id"):
        return scope
    base = scope.get("derived_scope") or scope
    from engine.chat_rewind_permissions import require_generation
    expected = base.get("permission_generation", "")
    require_generation(scope["root"], scope["chat_id"], expected)
    if base.get("subagent_parent_chat_id") or base.get("subagent_scope_snapshot"):
        from engine.subagent_scope import merge_snapshot_scope
        base = merge_snapshot_scope(base)
    derived = base
    if not base.get('subagent_parent_chat_id'):
        from engine.chat_message_permissions import add_received_grants
        base = add_received_grants(base)
    result = copy.deepcopy(base)
    result.pop("derived_scope", None)
    state = load(scope["root"], scope["chat_id"]) if state is None else state
    paths, chats = _revocations(state)
    granted = base.get("granted_at") if isinstance(base.get("granted_at"), dict) else {}

    def active(value):
        stamp = paths.get(unicodedata.normalize("NFC", str(value)))
        return stamp is None or timestamp(granted.get(value)) > stamp

    removed = set()
    for key in _DERIVED:
        kept = [value for value in base.get(key, []) if active(value)]
        removed.update(value for value in base.get(key, []) if value not in kept)
        result[key] = kept
    own = scope["chat_id"]
    revoked_chats = [identity for identity in base.get("read_chat_ids", [])
                     if identity != own and identity in chats
                     and timestamp(granted.get("chat:" + identity)) <= chats[identity]]
    if revoked_chats:
        from engine.project_layout import chat_dir
        root = Path(scope["root"])
        folders = [str(chat_dir(root, identity)) for identity in revoked_chats]
        legacy = [str(root / "chats" / (identity + ".json")) for identity in revoked_chats]
        result["read_chat_ids"] = [identity for identity in base.get("read_chat_ids", []) if identity not in revoked_chats]
        sources = base.get("read_path_sources", {})
        revoked_ids = set(revoked_chats)
        result["read_paths"] = [value for value in base.get("read_paths", [])
                                if value not in legacy and not any(value == folder or value.startswith(folder + "/")
                                                                   for folder in folders)
                                and (value not in sources or not revoked_ids.issuperset(sources[value]))]
    if removed:
        result["read_paths"] = [value for value in result.get("read_paths", []) if value not in removed]
    inherited = [item for item in base.get("inherited_approved", [])
                 if isinstance(item, dict) and item.get("access") in LEVELS
                 and isinstance(item.get("path"), str) and active(item["path"])]
    grants = {item["path"]: {"path": item["path"], "access": item["access"]} for item in inherited}
    if not base.get("subagent_parent_chat_id"):
        grants.update({item["path"]: {"path": item["path"], "access": item["access"]} for item in state["grants"]})
    result["approved"] = list(grants.values())
    result["mail_paths"] = [path for path in base.get("mail_paths", []) if active(path)]
    result["revoked_chats"] = revoked_chats
    result['message_chat_ids'] = sorted({identity for identity in base.get('message_chat_ids', [])
        if identity != own and (identity not in chats or
            timestamp(granted.get('message:' + identity)) > chats[identity])}
        | {identity for identity in result.get('read_chat_ids', [])
           if identity != own and 'chat:' + identity in granted})
    result['tagged_chat_ids'] = [identity for identity in result['message_chat_ids']
                                if 'tag:' + identity in granted and (identity not in chats or
                                    granted['tag:' + identity] > chats[identity])]
    result['reply_requests'] = [item for item in base.get('reply_requests', [])
                               if item['sourceId'] not in chats or
                                   granted.get('reply:' + item['id'], 0) > chats[item['sourceId']]]
    result["derived_scope"] = derived
    require_generation(scope["root"], scope["chat_id"], expected)
    return result


def list_grants(root, chat_id):
    """Every entry of the chat's access list, newest first, for the UI.

    A path the chat uses without its grant (its own folder) is
    left out: removing it would change nothing. A path attached and typed is
    one entry, as one removal voids both.
    """
    from engine.chat_scope import build_chat_scope
    from engine.file_access import Policy, canonical, within
    root = Path(root).resolve()
    base = build_chat_scope({"conversationId": chat_id}, root)
    state = load(root, chat_id)
    scope = effective_scope(base, state)
    granted = base.get("granted_at") or {}
    policy = Policy(scope)
    entries, derived = [], {}

    def add(path, source, access, kind):
        target = canonical(path)
        if access == "create" and (within(target, policy.kb) or within(target, policy.codebase)):
            access = "read"
        if (any(within(target, folder) for folder in policy.own)
                or access == "read" and within(target, policy.chat_folder)):
            return
        entry = derived.get(path)
        if entry is None:
            derived[path] = {"path": path, "source": source, "access": access, "kind": kind,
                             "grantedAt": granted.get(path) or 0}
            entries.append(derived[path])
        elif access == "create":
            entry["access"] = "create"

    for path in scope.get("attachment_dirs", []):
        add(path, "attachment", "create", "folder")
    for path in scope.get("attachment_paths", []):
        add(path, "attachment", "read", "file")
    for path in scope.get("external_dirs", []):
        add(path, "typed", "create", "folder")
    for path in scope.get("external_files", []):
        add(path, "typed", "read", "file")
    for path in scope.get("external_read_dirs", []):
        add(path, "named", "read", "folder")
    for path in scope.get("knowledge_base_dirs", []):
        add(path, "knowledge", "read", "folder")
    for path in scope.get("knowledge_base_paths", []):
        add(path, "knowledge", "read", "file")
    for identity in scope.get("read_chat_ids", []):
        if identity != chat_id:
            entries.append({"chat": identity, "source": "chat" if 'chat:' + identity in granted else 'message',
                            "access": "read", "kind": "chat",
                            "grantedAt": scope.get('granted_at', {}).get("chat:" + identity) or 0})
    for identity in scope.get('message_chat_ids', []):
        if identity != chat_id and identity not in scope.get('read_chat_ids', []):
            entries.append({'chat': identity, 'source': 'message', 'access': 'message', 'kind': 'chat',
                            'grantedAt': scope.get('granted_at', {}).get('message:' + identity) or 0})
    for item in scope.get('approved', []):
        if any(row['path'] == item['path'] for row in state['grants']):
            continue
        entries.append({'path': item['path'], 'source': 'message', 'access': item['access'],
                        'kind': 'folder' if os.path.isdir(item['path']) else 'file',
                        'grantedAt': scope.get('granted_at', {}).get(item['path']) or 0})
    for item in state["grants"]:
        entries.append({"id": item["id"], "path": item["path"],
                        "source": "declared" if item.get("declared") else "request", "access": item["access"],
                        "kind": "folder" if os.path.isdir(item["path"]) else "file",
                        "grantedAt": timestamp(item.get("grantedAt")),
                        **({"reason": item["reason"]} if item.get("reason") else {}),
                        **({"declared": item["declared"]} if item.get("declared") else {})})
    entries.sort(key=lambda entry: -float(entry.get("grantedAt") or 0))
    return entries


def main(argv=None):
    """Host commands of the chat's access list: list and revoke, JSON on stdout."""
    import argparse
    parser = argparse.ArgumentParser(prog="engine.chat_access")
    parser.add_argument("action", choices=("list", "revoke"))
    parser.add_argument("--root", required=True)
    parser.add_argument("--chat", required=True)
    parser.add_argument("--path")
    parser.add_argument("--revoke-chat")
    parser.add_argument("--grant")
    args = parser.parse_args(argv)
    from engine.chat_scope import _chat_id
    if _chat_id(args.chat) is None:
        raise SystemExit("Invalid chat ID.")
    root = Path(args.root).resolve()
    try:
        if args.action == "revoke":
            revoke(root, args.chat, path=args.path, chat=args.revoke_chat, grant_id=args.grant)
        print(json.dumps({"ok": True, "entries": list_grants(root, args.chat)}, ensure_ascii=False))
    except (OSError, ValueError) as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
