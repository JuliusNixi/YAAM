"""Indirizzi e ricevute degli archivi figli usati dal rewind del proprietario."""
import hashlib
import json
import os
import re
import shutil
import stat
from pathlib import Path

from engine.chat_archive_paths import is_project_store, metadata_dir
from engine.chat_scope import _subagent_conversation_id as child_id
from engine.native_child_offline import private_json
from engine.project_layout import CHAT_ID
from engine.subagent_store import INDEX, INDEX_LOCK, read_index
from engine.storage_io import atomic_json, exclusive_lock

GENERATIONS = "native-child-generations.json"


def digest(value):
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(encoded.encode("ascii")).hexdigest()


def folder(directory, identity):
    if not isinstance(identity, str) or not CHAT_ID.fullmatch(identity):
        raise ValueError("Identità archivio non valida.")
    path = Path(directory).absolute() / identity
    if path.resolve() != path:
        raise ValueError("Collegamento simbolico nel percorso dell’archivio.")
    return path


def optional(path):
    try:
        return private_json(path)
    except FileNotFoundError:
        return None


def rows(messages):
    for message in messages:
        if isinstance(message, dict):
            yield from (row for row in message.get("subagents") or [] if isinstance(row, dict))


def identities(row):
    return [v for v in [row.get("id"), *(row.get("aliases") or [])]
            if isinstance(v, str) and v and v.rstrip("/") != "/root"]


def generation(home):
    value = optional(home / GENERATIONS)
    if value is None:
        return {}
    if (value.get("version") != 1 or value.get("parentChatId") != home.name
            or not isinstance(value.get("children"), dict)):
        raise ValueError("Registro delle generazioni non valido.")
    return value


def inventory(home, chat):
    """Segue solo indirizzi deterministici. Un alias ambiguo non seleziona cartelle."""
    owner = home.name
    index = read_index(home / INDEX)
    journal = generation(home)
    groups = {}
    def add(agent):
        linked = child_id(owner, agent)
        if linked:
            groups.setdefault(linked, set()).add(agent)
        return linked

    for agent, linked in index["agents"].items():
        if child_id(owner, agent) == linked and linked:
            add(agent)
    for agent, entry in journal.get("children", {}).items():
        if child_id(owner, agent) != entry.get("childChatId"):
            raise ValueError("Identità della generazione figlia non valida.")
        add(agent)
    for row in [*(chat.get("subagents") or []), *(chat.get("dismissedSubagents") or []),
                *rows(chat.get("messages") or [])]:
        if not isinstance(row, dict):
            continue
        keys = identities(row)
        linked = row.get("continuationId") or index["agents"].get(row.get("id"))
        primary = next((k for k in keys if linked and child_id(owner, k) == linked), row.get("id"))
        linked = add(primary)
        if linked:
            groups[linked].update(keys)
    for alias, linked in index["agents"].items():
        if linked in groups:
            groups[linked].add(alias)
    hints = [task.get("agentId") for task in chat.get("tasks") or [] if isinstance(task, dict)]
    hints.extend(k for k in chat.get("dismissedSubagents") or [] if isinstance(k, str))
    for agent in hints:
        linked = child_id(owner, agent)
        if linked and linked not in groups and folder(home.parent, linked).is_dir():
            add(agent)
    return groups, index, journal


def stamp(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("Il sidecar del ramo deve essere un file regolare.")
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def birth_ns(target):
    """Un vecchio archivio riscoperto nel suffisso può essere anteriore al turno."""
    try:
        info = target.lstat()
    except FileNotFoundError:
        return None
    birth = getattr(info, "st_birthtime_ns", None)
    if birth is not None:
        return birth
    snapshot = optional(target / "subagent-scope.json") or {}
    created = snapshot.get("createdAt")
    return int(created * 1e9) if type(created) in (float, int) else None


_STATUS = ("status", "nativeStatus")


def _status_record(value):
    return {k: value[k] for k in _STATUS if k in value}


def _omit(value, keys):
    return {k: v for k, v in value.items() if k not in keys}


def _checkpoint_child(target, index, journal, agent):
    """Esclude dal confronto solo metadati senza prosa e versioni dei writer."""
    data = optional(target / (target.name + ".json")) or {}
    origin = data.get("subagentOrigin") or {}
    native = optional(target / "native.json") or {}
    if data and (origin.get("id") != agent or child_id(origin.get("chatId"), agent) != target.name):
        raise ValueError("Origine del figlio non verificata.")
    if native and (child_id(native.get("parentChatId"), agent) != target.name or agent not in identities(native)):
        raise ValueError("Ricevuta nativa non verificata.")
    tasks = optional(target / "native-tasks.json") or {}
    managed = index.get("managed", {}).get(agent) or {}
    record = managed.get("record") or {}
    mutable = (*_STATUS, "managedRevision", "completedAt", "updatedAt")
    signature = digest([_omit(data, ("subagentOrigin", "updatedAt", "readingPosition", "pinned", "avatarEmoji")),
                        _omit(origin, mutable), _omit(native, mutable), _omit(tasks, ("revision",)),
                        _omit(managed, ("record",)), _omit(record, mutable), journal.get("children", {}).get(agent)])
    return dict(content=signature, statuses=dict(origin=_status_record(origin), native=_status_record(native),
                                                 managed=_status_record(record)), agentId=agent)


def fingerprints(home, inventory_state, previous):
    groups, index, journal = inventory_state
    result = {}
    for linked, keys in groups.items():
        target = folder(home.parent, linked)
        version = digest([
            sorted(keys), [stamp(target / name) for name in (linked + ".json", "native.json", "native-tasks.json")],
            [index.get("managed", {}).get(k) for k in sorted(keys)],
            [journal.get("children", {}).get(k) for k in sorted(keys)]])
        known = previous.get(linked)
        if isinstance(known, dict) and known.get("revision") == version:
            result[linked] = known
        else:
            agent = next(k for k in keys if child_id(home.name, k) == linked)
            result[linked] = dict(revision=version, **_checkpoint_child(target, index, journal, agent))
    return result


def restore_statuses(home, snapshots):
    """Ripristina transizioni di solo stato mantenendo monotone le revisioni."""
    if not snapshots:
        return
    with exclusive_lock(home / INDEX_LOCK):
        index = read_index(home / INDEX)
        journal = generation(home)
        modified = False
        for linked, snapshot in snapshots.items():
            agent = snapshot["agentId"]
            if linked != child_id(home.name, agent):
                raise ValueError("Figlio da ripristinare non verificato.")
            target = folder(home.parent, linked)
            current = _checkpoint_child(target, index, journal, agent)
            if current["content"] != snapshot["content"]:
                raise ValueError("Storia del figlio cambiata durante il rewind: " + linked)
            for name, old in snapshot["statuses"].items():
                if current["statuses"][name] == old:
                    continue
                if name == "managed":
                    record = index["managed"][agent]["record"]
                    modified = True
                else:
                    path = target / (linked + ".json" if name == "origin" else "native.json")
                    document = private_json(path)
                    record = document["subagentOrigin"] if name == "origin" else document
                for k in _STATUS:
                    record.pop(k, None)
                record.update(old)
                if name != "managed":
                    atomic_json(path, document)
        if modified:
            atomic_json(home / INDEX, index)


def proof(target, parent, agent):
    """Per distruggere una directory serve riscontro interno al figlio."""
    if target.name != child_id(parent, agent):
        raise ValueError("Indirizzo del figlio non verificato.")
    transcript = optional(target / (target.name + ".json"))
    native = optional(target / "native.json")
    scope = optional(target / "subagent-scope.json")
    checks = []
    if transcript is not None:
        origin = transcript.get("subagentOrigin") or {}
        checks.append(transcript.get("id", target.name) == target.name and
                      origin.get("chatId") == parent and origin.get("id") == agent)
    if native is not None:
        checks.append(native.get("parentChatId") == parent and native.get("chatId", target.name) == target.name
                      and agent in identities(native))
    if scope is not None:
        checks.append((scope.get("parentChatId"), scope.get("agentId"), scope.get("childChatId")) ==
                      (parent, agent, target.name))
    if not checks or not all(checks):
        raise ValueError("Proprietà della cartella figlia non verificabile.")
    return transcript or {}


def unindexed_receipts(directory):
    """Un crash fra persist_subagent_scope ed ensure_conversation può lasciare solo lo scope."""
    links = {}
    with os.scandir(directory) as entries:
        for entry in entries:
            if not re.fullmatch(r"subchat-[0-9a-f]{40}", entry.name) or not entry.is_dir(follow_symlinks=False):
                continue
            try:
                receipt = optional(Path(entry.path) / "subagent-scope.json")
            except (ValueError, UnicodeError):
                continue
            if not isinstance(receipt, dict) or receipt.get("version") != 1:
                continue
            owner, agent = receipt.get("parentChatId"), receipt.get("agentId")
            scope = receipt.get("scope")
            if (not isinstance(scope, dict) or entry.name != child_id(owner, agent)
                    or receipt.get("childChatId") != entry.name or scope.get("chat_id") != entry.name
                    or scope.get("subagent_parent_chat_id") != owner
                    or is_project_store(directory) and scope.get("root") != str(directory.parent.parent)):
                continue
            stamp = receipt.get("createdAt")
            ns = int(stamp * 1e9) if type(stamp) in (float, int) and 0 < stamp < 1e11 else None
            links.setdefault(owner, {})[entry.name] = (agent, ns)
    return links


def tree(directory, owner, groups, removed, receipts):
    pending = [(owner, linked, groups[linked]) for linked in sorted(removed)]
    result = {}
    while pending:
        parent, linked, keys = pending.pop()
        if linked in result:
            raise ValueError("Collegamento ciclico o duplicato tra archivi.")
        agent = next(k for k in keys if child_id(parent, k) == linked)
        target = folder(directory, linked)
        receipt = dict(parentId=parent, agentId=agent, id=linked, inode=None)
        result[linked] = receipt
        if not target.exists():
            continue
        data = proof(target, parent, agent)
        info = target.stat()
        receipt["inode"] = [str(info.st_dev), str(info.st_ino)]
        nested, _, _ = inventory(target, data)
        for child, (agent, _) in receipts.get(linked, {}).items():
            nested.setdefault(child, {agent})
        pending.extend((linked, child, keys) for child, keys in sorted(nested.items()))
    return list(result.values())


def preflight(directory, owner, plan):
    receipts = {r["id"]: r for r in plan["children"]}
    orphans = unindexed_receipts(directory) if receipts else {}
    for child, receipt in receipts.items():
        parent, agent = receipt["parentId"], receipt["agentId"]
        if child_id(parent, agent) != child:
            raise ValueError("Indirizzo figlio non valido.")
        seen = {child}
        while parent != owner:
            if parent in seen or parent not in receipts:
                raise ValueError("Il figlio non appartiene al ramo.")
            seen.add(parent)
            parent = receipts[parent]["parentId"]
        target = folder(directory, child)
        if target.exists():
            info = target.stat()
            if receipt["inode"] != [str(info.st_dev), str(info.st_ino)]:
                raise ValueError("La directory figlia è cambiata dopo la preparazione.")
            data = proof(target, receipt["parentId"], agent)
            nested, _, _ = inventory(target, data)
            if (set(nested) | set(orphans.get(child, {}))) - {
                    k for k, row in receipts.items() if row["parentId"] == child}:
                raise ValueError("Il ramo ha acquisito altri discendenti.")


def remove_rewind_trash(metadata, owner, row):
    trash = metadata / (".rewind-trash-" + digest([owner, row]))
    if trash.is_symlink():
        raise ValueError("Area di rimozione non sicura.")
    if trash.exists():
        info = trash.stat()
        if row["inode"] != [str(info.st_dev), str(info.st_ino)] or not stat.S_ISDIR(info.st_mode):
            raise ValueError("La directory di recupero è cambiata.")
        shutil.rmtree(trash)


def erase(directory, owner, plan, history_path):
    """Il rename conserva la ricevuta inode anche dopo un'interruzione di rmtree."""
    metadata = metadata_dir(directory, create=True)
    for row in plan["children"]:
        target = folder(directory, row["id"])
        trash = metadata / (".rewind-trash-" + digest([owner, row]))
        if is_project_store(directory):
            markers = directory.parent / ".deleted-chats"
            if markers.is_symlink():
                raise ValueError("Registro delle chat eliminate non sicuro.")
            markers.mkdir(mode=0o700, exist_ok=True)
            marker = markers / row["id"]
            if marker.is_symlink():
                raise ValueError("Ricevuta di eliminazione non sicura.")
            if not marker.exists():
                marker.touch(mode=0o600, exist_ok=False)
        if trash.is_symlink():
            raise ValueError("Area di rimozione non sicura.")
        if target.exists():
            if trash.exists():
                raise ValueError("Intestazione di rimozione duplicata.")
            target.rename(trash)
        remove_rewind_trash(metadata, owner, row)
        history = history_path(directory, row["id"])
        history.unlink(missing_ok=True)
        history.with_suffix(".lock").unlink(missing_ok=True)


def prune_index(home, linked, blocked_keys):
    """Rimuove solo collegamenti del proprietario. Il chiamante ha fermato i runtime."""
    index_path = home / INDEX
    if index_path.exists():
        with exclusive_lock(home / INDEX_LOCK):
            index = read_index(index_path)
            keys = {k for k, v in index["agents"].items() if v in linked or k in blocked_keys}
            if keys:
                for key in keys:
                    index["agents"].pop(key, None)
                    index.get("managed", {}).pop(key, None)
                atomic_json(index_path, index)


def prune_generations(home, linked, blocked_keys, definition_hashes):
    """Sotto access.json.lock, condiviso con i writer del registro nativo."""
    journal = generation(home)
    if not journal:
        return
    original = digest(journal)
    from engine.native_child_delete import identities as native_ids
    retired = set(journal.get("deletedNativeIds", []))
    for key, entry in list(journal["children"].items()):
        if entry["childChatId"] in linked:
            retired.update(native_ids(entry))
            del journal["children"][key]
    active = set().union(*(native_ids(e) for e in journal["children"].values()))
    if retired:
        journal["deletedNativeIds"] = sorted(retired - active)
    for key in (retired | blocked_keys) - active:
        journal.get("codexRollouts", {}).pop(key, None)
    for key, value in list(journal.get("definitions", {}).items()):
        if definition_hashes.get(key) != digest(value):
            del journal["definitions"][key]
    if digest(journal) != original:
        atomic_json(home / GENERATIONS, journal)
