"""Checkpoint privati dei permessi per la modifica di un turno utente.

Sotto il lock del record, chiamare capture_permissions prima dell'invio,
anche per i follow-up. Nella riga utente salvare solo il token opaco. Nei
salvataggi successivi recuperarlo dalla riga autorevole già associata.

prepare_permission_rewind verifica il prefisso e aggiorna la chat candidata.
Il journal del chiamante conserva la nuova chat e il piano JSON restituito.
Prima di apply_permission_rewind fermare il vecchio provider e le consegne
o deleghe già autorizzate e ancora in volo. Sotto il lock del record, la
callback commit pubblica la chat con una sostituzione atomica. Il recupero
può ripetere apply con lo stesso piano.

Ordine dei lock: transcript, accessi della chat, indice dei figli, accessi dei
figli, posta, proprietà. La callback non deve riacquisirli. Prima del rename
resta attivo il ramo precedente. Dopo il rename il selettore riconosce la
generazione pubblicata anche se il processo si arresta durante la pulizia.
"""
import copy
import hashlib
import json
import re
import secrets
from contextlib import ExitStack, contextmanager, nullcontext
from pathlib import Path

from engine.chat_archive_paths import metadata_dir
from engine.chat_management_store import _json_file
from engine.project_layout import CHAT_ID, chat_dir, chat_file, chats_dir
from engine.storage_io import atomic_json, exclusive_lock

ROW_FIELD = "permissionCheckpoint"
_TOKEN = re.compile(r"[0-9a-f]{32}\Z")
_CHAT_FIELDS = ("kb", "knowledgeBase", "attachments", "permissionMode")


class PermissionHistoryUnavailable(ValueError):
    """The host cannot establish an exact pre-turn permission boundary."""


def _safe(path):
    if path.resolve() != path:
        raise ValueError("Unsafe permission storage path.")
    return path


def _store(root, identity):
    if not isinstance(identity, str) or not CHAT_ID.fullmatch(identity):
        raise ValueError("Invalid conversation ID.")
    return _safe(metadata_dir(chats_dir(Path(root).resolve())) / "permission-history" / identity)


def _token(value):
    if not isinstance(value, str) or not _TOKEN.fullmatch(value):
        raise ValueError("Invalid permission checkpoint reference.")
    return value


def _write(path, value):
    _safe(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    atomic_json(path, value, ensure_ascii=False, indent=None)


def _optional_json(path, default=None):
    try:
        return _json_file(_safe(path))
    except FileNotFoundError:
        return default


def _selector(root, identity):
    return _optional_json(_store(root, identity) / "current.json")


def _generation(root, identity, selector):
    if selector is None:
        return ""
    if not isinstance(selector, dict) or selector.get("version") != 1:
        raise ValueError("Invalid permission history selector.")
    active = selector.get("active")
    if active != "":
        _token(active)
    if "pending" in selector:
        pending = _token(selector["pending"])
        saved = _json_file(_safe(chat_file(Path(root).absolute(), identity)))
        if saved.get("id", identity) != identity:
            raise ValueError("Permission history identity mismatch.")
        version = saved.get("messageDeletionVersion", "")
        if version == selector["after"]:
            return pending
        if version != selector["before"]:
            raise PermissionHistoryUnavailable("Cannot resolve interrupted permission rewind.")
    return active


def permission_generation(root, chat_id):
    return _generation(root, chat_id, _selector(root, chat_id))


def require_generation(root, chat_id, expected):
    if expected != permission_generation(root, chat_id):
        raise PermissionHistoryUnavailable("Conversation permissions changed. Start a fresh turn.")


def permission_file(root, chat_id, name):
    """Route mutable per-chat sidecars through the atomically selected branch."""
    branch = permission_generation(root, chat_id)
    if branch:
        return _safe(_store(root, chat_id) / branch / name)
    return chat_dir(root, chat_id) / name


def exclusions(root, chat_id):
    branch = permission_generation(root, chat_id)
    if not branch:
        return {}
    result = _json_file(_safe(_store(root, chat_id) / branch / "excluded.json"))
    if not isinstance(result, dict) or not all(isinstance(result.get(k), list) for k in ("mail", "ownership", "children")):
        raise ValueError("Invalid permission exclusions.")
    return result


def _children(root, identity, chat):
    from engine.chat_scope import _items, _subagent_conversation_id
    from engine.subagent_store import child_id, read_index, INDEX
    scope = {"root": str(root), "chat_id": identity}
    indexed = read_index(chat_dir(root, identity) / INDEX)["agents"]
    ids = {value for alias, value in indexed.items() if value and value == _subagent_conversation_id(identity, alias)}
    for row in [chat, *_items(chat.get("messages"))]:
        for child in _items(row.get("subagents")):
            linked = child_id(scope, child)
            if linked:
                ids.add(linked)
    return ids


def _owned_key(identity, path):
    return hashlib.sha256((identity + "\0" + path).encode("utf-8", "surrogatepass")).hexdigest()


def child_owned_paths(root, child, hidden):
    """A parent's derived ownership of external paths created by its surviving child."""
    from engine.chat_access import load_created
    paths = load_created(root, child)
    if hidden:
        return {p for p in paths if _owned_key(child, p) not in hidden}
    return paths


def _sources(root, identity, chat):
    from engine.chat_message_permissions import received_mail
    from engine.chat_management_store import _raw_ownership
    excluded = exclusions(root, identity)
    mail = {row["id"] for row in received_mail(root, identity, strict=True)}
    ownership = _raw_ownership(chats_dir(root))
    owned = {(kind, ident, item["createdAt"])
             for kind in ("chats", "folders")
             for ident, item in ownership[kind].items()
             if item["creatorChatId"] == identity}
    children = _children(root, identity, chat) - set(excluded.get("children", ()))
    hidden_paths = set(excluded.get("childOwned", ()))
    paths = {_owned_key(child, p) for child in children
             for p in child_owned_paths(root, child, hidden_paths)}
    return dict(mail=sorted(mail - set(excluded.get("mail", ()))),
                ownership=sorted(map(list, owned - {tuple(row) for row in excluded.get("ownership", ())})),
                children=sorted(children), childOwned=sorted(paths))


def _capture(root, identity, before):
    from engine import chat_access, subagent_scope
    active = permission_generation(root, identity)
    access = _safe(chat_access.access_path(root, identity))
    state = _json_file(access) if active else _optional_json(access, {"version": 1, "grants": [], "revoked": []})
    chat_access.checked_state(state)
    child_path = _safe(subagent_scope.snapshot_path(root, identity))
    child = None
    if child_path.exists():
        child = subagent_scope.load_subagent_scope(root, identity)
        if child is None:
            raise ValueError("Invalid child permission snapshot.")
    try:
        created = _safe(chat_access.created_path(root, identity)).read_text(encoding="utf-8")
    except FileNotFoundError:
        if active:
            raise
        created = ""
    if any(not line.startswith("/") for line in created.splitlines()):
        raise ValueError("Invalid created-file ownership ledger.")
    return dict(access=state, created=created, child=child, sources=_sources(root, identity, before),
                fields={key: copy.deepcopy(before[key]) for key in _CHAT_FIELDS if key in before})



def _settle(root, identity):
    selector = _selector(root, identity)
    if selector and "pending" in selector:
        active = _generation(root, identity, selector)
        _write(_store(root, identity) / "current.json", dict(version=1, active=active))


@contextmanager
def _transaction(root, chat_id, chat=None):
    from engine.chat_access import _locked
    from engine.subagent_store import INDEX_LOCK
    folder = _safe(chat_dir(root, chat_id))
    metadata = metadata_dir(chats_dir(root), create=True)
    index_lock = nullcontext() if chat_id.startswith("subchat-") else exclusive_lock(folder / INDEX_LOCK)
    with _locked(root, chat_id), index_lock, ExitStack() as locks:
        if chat and not chat_id.startswith("subchat-"):
            for child in sorted(_children(root, chat_id, chat)):
                if _safe(chat_dir(root, child)).is_dir():
                    locks.enter_context(_locked(root, child))
        locks.enter_context(exclusive_lock(folder.parent.parent / ("." + folder.parent.name + "-mail.lock")))
        locks.enter_context(exclusive_lock(metadata / ".chat-management.lock"))
        _settle(root, chat_id)
        yield


def _digest(record):
    encoded = json.dumps(record, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(encoded.encode("ascii")).hexdigest()


def _seal(store, chat_id, snapshot):
    token = secrets.token_hex(16)
    _write(store / "rows" / (token + ".json"), dict(version=1, chat=chat_id, snapshot=snapshot))
    return token


def _snapshot(store, identity, token):
    record = _json_file(_safe(store / "rows" / (_token(token) + ".json")))
    if record.get("version") != 1 or record.get("chat") != identity:
        raise ValueError("Invalid permission checkpoint.")
    return record["snapshot"]


def capture_permissions(root, chat_id, before, row, index):
    """Acquisisce il confine prima del primo invio. Salvataggi e retry riusano il token."""
    root = Path(root).resolve()
    store = _store(root, chat_id)
    if (row.get("role") != "user" or type(index) is not int or index < 0
            or before.get("id", chat_id) != chat_id):
        raise ValueError("Invalid pre-turn permission checkpoint.")
    with _transaction(root, chat_id, before):
        snapshot = _capture(root, chat_id, before)
        token = _seal(store, chat_id, snapshot)
    row[ROW_FIELD] = token
    return token


def _legacy_snapshot(root, identity, before):
    snapshot = _capture(root, identity, before)
    from engine.chat_access import access_path, created_path
    # Even an empty existing decisions file can be the result of a revocation.
    if (access_path(root, identity).exists() or created_path(root, identity).exists()
            or snapshot["child"] or any(snapshot["sources"].values())
            or permission_generation(root, identity) or before.get("subagentScope")
            or any(before.get(key) for key in ("kb", "knowledgeBase", "attachments"))
            or before.get("permissionMode", "ask") != "ask"):
        raise PermissionHistoryUnavailable("Manca un checkpoint per ricostruire i permessi di questo turno legacy.")
    return snapshot


def prepare_permission_rewind(root, chat_id, before, index, edited):
    """Valida il prefisso prima della pulizia del contesto e restituisce il piano JSON."""
    root = Path(root).resolve()
    store = _store(root, chat_id)
    if (before.get("id", chat_id) != chat_id or edited.get("id") != chat_id or type(index) is not int
            or not 0 <= index < len(before["messages"]) or before["messages"][index].get("role") != "user"):
        raise ValueError("Invalid permission rewind target.")
    old_version = before.get("messageDeletionVersion", "")
    new_version = edited.get("messageDeletionVersion")
    if not isinstance(new_version, str) or not new_version or old_version == new_version:
        raise ValueError("Rewind needs a fresh transcript generation.")
    rows = edited["messages"]
    if (rows[:index] != before["messages"][:index] or len(rows) not in (index, index + 1)
            or len(rows) > index and rows[index].get("role") != "user"):
        raise ValueError("Expected the retained prefix and a freshly composed user row.")
    with _transaction(root, chat_id, before):
        disk = _json_file(_safe(chat_file(root, chat_id)))
        if disk != before:
            raise ValueError("Conversation changed before permission rewind.")
        token = before["messages"][index].get(ROW_FIELD)
        if token is None:
            snapshot = _legacy_snapshot(root, chat_id, before)
            token = _seal(store, chat_id, snapshot)
        else:
            snapshot = _snapshot(store, chat_id, token)
        prior = permission_generation(root, chat_id)
    for key in _CHAT_FIELDS:
        if key in snapshot["fields"]:
            edited[key] = copy.deepcopy(snapshot["fields"][key])
        else:
            edited.pop(key, None)
    edited.pop("subagentScope", None)
    if len(rows) > index:
        rows[index][ROW_FIELD] = token
    kept = {row.get(ROW_FIELD) for row in rows if isinstance(row, dict)}
    obsolete = {row[ROW_FIELD] for row in before["messages"][index:] if isinstance(row, dict) and ROW_FIELD in row}
    if token not in kept:
        obsolete.add(token)
    return dict(version=1, chatId=chat_id, checkpoint=token, branch=secrets.token_hex(16),
                previousBranch=prior, beforeVersion=old_version, afterVersion=new_version,
                beforeDigest=_digest(before), obsolete=sorted(_token(t) for t in obsolete - kept))


def _stage(root, identity, store, before, plan):
    from engine import chat_access, subagent_scope
    snapshot = _snapshot(store, identity, plan["checkpoint"])
    current = _sources(root, identity, before)
    hidden = exclusions(root, identity)
    for key in ("mail", "children", "childOwned"):
        hidden[key] = sorted((set(hidden.get(key, ())) | set(current[key])) - set(snapshot["sources"].get(key, ())))
    receipts = {tuple(row) for row in hidden.get("ownership", []) + current["ownership"]}
    hidden["ownership"] = sorted(map(list, receipts - {tuple(row) for row in snapshot["sources"]["ownership"]}))

    directory = _safe(store / plan["branch"])
    directory.mkdir(mode=0o700, exist_ok=True)
    _write(directory / chat_access.ACCESS_FILE, snapshot["access"])
    _safe(directory / chat_access.CREATED_FILE).write_text(snapshot["created"], encoding="utf-8")
    if snapshot["child"] is not None:
        _write(directory / subagent_scope.SNAPSHOT_FILE, snapshot["child"])
    _write(directory / "excluded.json", hidden)
    _write(store / "current.json", dict(version=1, active=plan["previousBranch"], pending=plan["branch"],
                                         before=plan["beforeVersion"], after=plan["afterVersion"]))


def _cleanup(root, identity, store, plan):
    from engine import chat_access, subagent_scope
    names = [chat_access.ACCESS_FILE, chat_access.CREATED_FILE, subagent_scope.SNAPSHOT_FILE]
    if not plan["previousBranch"]:
        for name in names:
            _safe(chat_dir(root, identity) / name).unlink(missing_ok=True)
    for ref in plan["obsolete"]:
        _safe(store / "rows" / (_token(ref) + ".json")).unlink(missing_ok=True)
    # A process can die before publishing the pending selector. Such staging
    # directories are unreachable. A replay stages from its sealed row again.
    for candidate in store.iterdir():
        if candidate.name != plan["branch"] and _TOKEN.fullmatch(candidate.name):
            _safe(candidate)
            for name in [*names, "excluded.json"]:
                _safe(candidate / name).unlink(missing_ok=True)
            candidate.rmdir()


def apply_permission_rewind(root, chat_id, plan, commit):
    """Pubblica sotto il lock del record. Il recupero può ripetere ogni passo interrotto."""
    root = Path(root).resolve()
    store = _store(root, chat_id)
    if (plan.get("version") != 1 or plan.get("chatId") != chat_id or not callable(commit)
            or not plan.get("afterVersion") or plan["afterVersion"] == plan["beforeVersion"]):
        raise ValueError("Invalid permission rewind plan.")
    branch = _token(plan["branch"])
    prior = plan["previousBranch"]
    if prior:
        _token(prior)
    if branch == prior:
        raise ValueError("Invalid permission rewind generation.")
    # The caller already holds the record lock through the callback.
    disk = _json_file(_safe(chat_file(root, chat_id)))
    with _transaction(root, chat_id, disk):
        active = permission_generation(root, chat_id)
        if active != branch:
            if active != prior or _digest(disk) != plan["beforeDigest"]:
                raise ValueError("Il rewind dei permessi è in conflitto con la conversazione salvata.")
            _stage(root, chat_id, store, disk, plan)
            try:
                commit()
            finally:
                _settle(root, chat_id)
            active = permission_generation(root, chat_id)
        if active != branch:
            raise ValueError("The permission rewind transcript was not committed.")
        _cleanup(root, chat_id, store, plan)


def prune_permission_checkpoints(root, chat_id, keep):
    """Conserva i token di righe, invii in volo e journal, sotto il lock del record."""
    root = Path(root).resolve()
    store = _store(root, chat_id)
    kept = {_token(value) for value in keep}
    with _transaction(root, chat_id):
        directory = _safe(store / "rows")
        removed = 0
        if directory.is_dir():
            for path in directory.glob("*.json"):
                if _TOKEN.fullmatch(path.stem) and path.stem not in kept:
                    _safe(path).unlink()
                    removed += 1
        return removed
