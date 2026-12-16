"""Fonti derivate del contesto, ripristinate al confine del turno.

L'host serializza capture con l'avvio del turno. Per il rewind ferma i writer del
ramo, acquisisce il lease runtime esclusivo e il lock del transcript, prepara il
piano e salva in un journal piano e nuovo documento. Prima di ammettere altri
turni completa commit e la pubblicazione del documento. Il recupero ripete commit
con gli stessi argomenti. Il modulo non acquisisce nuovamente questi lock.
"""
from collections import defaultdict, deque
from datetime import datetime
import os
import re
import time

from engine import chat_rewind_children as children
from engine.chat_archive_paths import is_project_store, metadata_dir
from engine.chat_management_store import ownership
from engine.chat_task_mcp import normalize_tasks
from engine.project_layout import FINDER_METADATA_NAME
from engine.storage_io import atomic_json, exclusive_lock

digest = children.digest


def _history_path(directory, identity):
    return metadata_dir(directory) / (".rewind-context-" + identity + ".json")


def _history(path, identity):
    value = children.optional(path)
    if value is None:
        return dict(version=1, chatId=identity, turns={}, states={})
    if (value.get("version") != 1 or value.get("chatId") != identity
            or not isinstance(value.get("turns"), dict) or not isinstance(value.get("states"), dict)):
        raise ValueError("Archivio dei checkpoint di turno non valido.")
    return value


def _entry(row):
    key = row.get("queueEntryId") or row.get("id")
    if not key and row.get("role") == "user":
        from engine.chat_history_merge import fingerprint
        return fingerprint(row)
    return key


def _home(directory, chat):
    if not isinstance(chat, dict) or not isinstance(chat.get("messages", []), list):
        raise ValueError("Documento della chat non valido.")
    return children.folder(directory, chat.get("id"))


def _native_tasks(home, chat):
    from engine.subagent_tasks import STATE_FILE, read_file
    path = home / STATE_FILE
    if path.is_symlink():
        raise ValueError("Sidecar dei task non sicuro.")
    state = read_file(path, home.name)
    if state:
        origin = chat.get("subagentOrigin") or {}
        if ((state.get("parentChatId"), state.get("agentId")) != (origin.get("chatId"), origin.get("id"))
                or children.child_id(origin.get("chatId"), origin.get("id")) != home.name):
            raise ValueError("I task appartengono a un altro ramo.")
    return state


def _transfers(directory, identity):
    from engine.mailbox import _load
    return [r for r in _load(directory)["transfers"] if identity in (r["sourceId"], r["targetId"])]


def _created_files(home):
    if is_project_store(home.parent):
        from engine.chat_access import load_created
        return {digest(p) for p in load_created(home.parent.parent.parent, home.name)
                if os.path.basename(p) != FINDER_METADATA_NAME}
    return set()


def _changed_files(home, since):
    # Una sola scansione al rewind. ctime rileva anche una copia con mtime retrodatato.
    paths = set()
    for name in ("output", "tmp", "media"):
        root = home / name
        if not root.is_symlink():
            for directory, folders, files in os.walk(root, followlinks=False):
                folders[:] = [f for f in folders if not f.startswith(("provider-", "native-provider-", "launch-"))]
                for f in files:
                    if f == FINDER_METADATA_NAME:
                        continue
                    path = os.path.join(directory, f)
                    try:
                        if since is None or os.lstat(path).st_ctime_ns >= since:
                            paths.add(digest(path))
                    except FileNotFoundError:
                        continue
    return paths


def _creations(directory, identity):
    return {k for k, v in ownership(directory)["chats"].items()
            if isinstance(v, dict) and v.get("creatorChatId") == identity}


def _checkpoint(home, chat, previous):
    from engine.project_layout import TERMINAL_HISTORY
    terminals = {}
    if (home / TERMINAL_HISTORY).is_file():
        import sqlite3
        from engine.chat_terminal_history import checkpoint
        try:
            terminals = checkpoint(home)
        except (OSError, sqlite3.Error, ValueError):
            # Keep sending messages possible when a sidecar is unavailable.
            # Do not mistake a failed capture for an empty terminal history.
            terminals = None
    native = _native_tasks(home, chat)
    source = native if native else chat
    records = _transfers(home.parent, home.name)
    inventory = children.inventory(home, chat)
    journal = inventory[2]
    from engine.subagent_memory import MAX_RESULT, MAX_TASK, short_text
    detached = []
    for row in chat.get("subagents") or []:
        if not isinstance(row, dict) or not isinstance(row.get("id"),str):
            continue
        item = {k: row[k] for k in ("id", "aliases", "continuationId", "title", "titleSource", "type",
                "status", "nativeStatus", "archived", "hidden", "nativeGeneration", "nativeActiveId",
                "retiredNativeIds", "resolution", "selection") if k in row}
        for key, fallback, limit in (("taskSummary", "input", MAX_TASK), ("resultSummary", "answerText", MAX_RESULT),
                                     ("failureReason", "failureReason", MAX_RESULT), ("activitySummary", "activity", MAX_RESULT)):
            if text := short_text(row.get(key) or row.get(fallback), limit):
                item[key] = text
        detached.append(item)
    return dict(tasks=normalize_tasks(source.get("tasks")), terminals=terminals,
                children=children.fingerprints(home, inventory, previous.get("children", {})), detached=detached,
                mail={r["id"]: digest(r) for r in records},
                files=sorted(_created_files(home)),
                createdChats=sorted(_creations(home.parent, home.name)),
                definitions={k: digest(v) for k, v in journal.get("definitions", {}).items()})


def capture_turn(directory, chat, entry_id):
    """Primo snapshot per l'ID del turno. Chiamare prima dell'invio o del follow-up."""
    home = _home(directory, chat)
    if not isinstance(entry_id, str) or not 1 <= len(entry_id) <= 256:
        raise ValueError("ID del turno non valido.")
    metadata_dir(home.parent, create=True)
    path = _history_path(home.parent, home.name)
    # Lock distinto sia dal transcript sia da access.json. Solo l'host avvia i turni.
    with exclusive_lock(path.with_suffix(".lock")):
        history = _history(path, home.name)
        if entry_id in history["turns"]:
            return
        messages = chat.get("messages", [])
        position = next((i for i, row in enumerate(messages) if row.get("role") == "user"
                         and _entry(row) == entry_id), len(messages))
        stamp = time.time_ns()
        last = next(reversed(history["turns"].values()), None)
        state = _checkpoint(home, chat, history["states"][last["state"]] if last else {})
        key = digest(state)
        history["states"].setdefault(key, state)
        history["turns"][entry_id] = dict(position=position, state=key, timeNs=str(stamp))
        atomic_json(path, history, indent=None)


def _time(value):
    try:
        date = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return date if date.tzinfo else None
    except (AttributeError, ValueError):
        return None


def _legacy_tasks(chat, cutoff, prefix):
    # I risultati dei tool legacy possono attestare la presenza di un task poi
    # sparito. Non eseguire istruzioni o ricreare task dal testo di un transcript.
    current = normalize_tasks(chat.get("tasks"))
    known_ids = {row["id"] for row in current}
    for msg in prefix:
        content = msg.get("content")
        if msg.get("role") != "assistant" or not isinstance(content, str) or "task-" not in content:
            continue
        from engine.transcript import parse_transcript
        for chunk in parse_transcript(content):
            if chunk["type"] != "tool" or ("task" not in chunk.get("title", "").lower()
                    and '"tasks"' not in chunk["text"]):
                continue
            observed = set(re.findall(r'task-[a-fA-F0-9]{8,32}\b', chunk["text"]))
            if observed - known_ids:
                raise ValueError("Un task precedente è stato rimosso; manca il checkpoint al taglio.")
    retained = []
    for row in current:
        created, updated = (_time(row.get(k)) for k in ("createdAt", "updatedAt"))
        if cutoff and created and created > cutoff:
            continue
        if not (cutoff and created and updated and created <= updated < cutoff):
            raise ValueError("Manca il checkpoint precedente del task " + row["id"] +
                             ": la versione al taglio non è ricostruibile.")
        retained.append(row)
    return retained


def _mail_ids(messages):
    result = set()
    for row in messages:
        for key in ("inReplyToTransferIds", "receivedReplyIds"):
            result.update(x for x in row.get(key) or [] if isinstance(x, str))
        if isinstance(row.get("inReplyToTransferId"), str):
            result.add(row["inReplyToTransferId"])
        key = _entry(row)
        if isinstance(key, str) and key.startswith("mail-"):
            result.add(key[5:])
    return result


def _reference_files(messages):
    from engine.chat_native_context import references
    refs = references(messages=messages)
    return {digest(os.path.normpath(item["path"])) for field in ("attachments", "generatedFiles", "knowledgeBase")
            for item in refs.get(field, []) if item.get("path")}


def _branch_state(home, chat, count, saved, tail_entry, since):
    prefix, tail = chat["messages"][:count], chat["messages"][count:]
    old = chat.get("rewindState") or {}
    mail = _transfers(home.parent, home.name)
    mail_ids = ({r["id"] for r in mail if digest(r) == saved["mail"].get(r["id"])}
                if saved is not None else _mail_ids(prefix) - _mail_ids(tail))
    removed_entries = {v for m in tail if isinstance(v := _entry(m), str)}
    if tail_entry:
        removed_entries.add(tail_entry)
    keep_files = _reference_files(prefix)
    if saved is not None:
        keep_files.update(saved["files"])
    changed = _changed_files(home, since) | _created_files(home)
    hidden_files = (changed - keep_files) | (_reference_files(tail) - _reference_files(prefix))
    return dict(version=1, chatId=home.name,
                hiddenTransferIds=sorted(set(old.get("hiddenTransferIds", [])) | {r["id"] for r in mail} - mail_ids),
                removedEntryIds=sorted(set(old.get("removedEntryIds", [])) | removed_entries),
                hiddenFileHashes=sorted(set(old.get("hiddenFileHashes", [])) | hidden_files),
                hiddenCreatedChatIds=sorted(set(old.get("hiddenCreatedChatIds", []))
                    | _creations(home.parent, home.name) - set((saved or {}).get("createdChats", []))))


def _verified_child_origin(home, chat):
    origin = chat.get("subagentOrigin")
    if origin is not None and (not isinstance(origin, dict) or
            children.child_id(origin.get("chatId"), origin.get("id")) != home.name):
        raise ValueError("Origine del ramo attivo non verificata.")
    return origin


def prepare(directory, chat, keep_count):
    """Legge lo stato senza scrivere. keep_count conta le righe trattenute."""
    home = _home(directory, chat)
    messages = chat["messages"]
    if type(keep_count) is not int or not 0 <= keep_count < len(messages):
        raise ValueError("Il taglio deve rimuovere almeno una riga.")
    prefix, tail = messages[:keep_count], messages[keep_count:]
    boundary = tail[0] if tail[0].get("role") == "user" else next(
        (row for row in reversed(prefix) if row.get("role") == "user"), {})
    entry = _entry(boundary)
    history = _history(_history_path(home.parent, home.name), home.name)
    marker = history["turns"].get(entry)
    saved = history["states"][marker["state"]] if marker else None
    if marker and digest(saved) != marker["state"]:
        raise ValueError("Il checkpoint del turno è danneggiato.")
    from engine.project_layout import TERMINAL_HISTORY
    if (home / TERMINAL_HISTORY).is_file():
        if saved is not None and saved.get("terminals", {}) is None:
            raise ValueError("Cronologia del terminale non disponibile al momento del turno.")
        # Fail before touching the transcript or its other sidecars.
        from engine.chat_terminal_history import checkpoint
        checkpoint(home)
    cutoff = _time(boundary.get("sentAt"))
    task_state = _native_tasks(home, chat)
    tasks = saved["tasks"] if saved is not None else _legacy_tasks(task_state or chat, cutoff, prefix)
    inventory = children.inventory(home, chat)
    groups, _, journal = inventory
    if journal.get("parentReset"):
        raise ValueError("Ripristino del runtime padre ancora in corso.")
    before = {k for row in children.rows(prefix) for k in children.identities(row)}
    after = {k for row in children.rows(tail) for k in children.identities(row)}
    since = int(marker["timeNs"]) if marker else int(cutoff.timestamp() * 1e9) if cutoff else None
    born = {k: children.birth_ns(home.parent / k) for k in groups}
    restore = {}
    if saved is None:
        # Senza ricevuta non distruggere un figlio di età ignota indicizzato da solo.
        removed = {k for k, ids in groups.items() if not ids & before and
                   (ids & after or keep_count == 0 or since and born[k] and born[k] >= since)}
        uncertain = {k for k in set(groups) - removed if groups[k] & after or
                     any(s and (not cutoff or s[3] / 1e9 >= cutoff.timestamp())
                         for s in (children.stamp(home.parent / k / file)
                                   for file in ("native.json", k + ".json", "native-tasks.json")))}
    else:
        present = children.fingerprints(home, inventory, saved["children"])
        removed = set(groups) - set(saved["children"])
        uncertain = set()
        for linked in set(groups) & set(saved["children"]):
            old, now = saved["children"][linked], present[linked]
            if not isinstance(old, dict) or old["content"] != now["content"]:
                uncertain.add(linked)
            elif old["statuses"] != now["statuses"]:
                restore[linked] = {k: old[k] for k in ("content", "agentId", "statuses")}
        # Un arco d'indice pubblicato in ritardo non è una ricevuta di creazione.
        uncertain.update(k for k in removed if born[k] and born[k] < since)
    receipts = children.unindexed_receipts(home.parent)
    for linked, (agent, birth) in receipts.get(home.name, {}).items():
        if linked in groups:
            continue
        if since is not None and birth is not None and birth < since:
            continue
        if birth is None or since is None:
            raise ValueError("Il figlio orfano ha un confine temporale non verificabile: " + linked)
        groups[linked] = {agent}
        removed.add(linked)
    if uncertain:
        raise ValueError("Il figlio preesistente è cambiato e richiede il ripristino del suo archivio "
                         "al confine del turno: " + ", ".join(sorted(uncertain)))
    blocked = removed
    safe_aliases = {a for k in set(groups) - blocked for a in groups[k]}
    retired = {a for k in removed for a in groups[k]} - safe_aliases
    state = _branch_state(home, chat, keep_count, saved, entry, since)
    removed_tree = children.tree(home.parent, home.name, groups, removed, receipts)
    patch = dict(tasks=normalize_tasks(tasks), rewindState=state)
    if retired or removed:
        patch["deletedSubagents"] = sorted(set(chat.get("deletedSubagents", [])) | retired)
        patch["deletedSubagentContinuations"] = sorted(set(chat.get("deletedSubagentContinuations", []))
                                                      | {row["id"] for row in removed_tree})
    if saved and saved["detached"]:
        patch["subagents"] = saved["detached"]
    elif saved is None and keep_count:
        retained_rows = {row.get("id"): row for row in children.rows(prefix)}
        for row in chat.get("subagents") or []:
            if not isinstance(row, dict) or row.get("id") in retired:
                continue
            if row.get("id") not in retained_rows:
                raise ValueError("Manca il checkpoint del figlio scollegato: " + str(row.get("id")))
            # La riga completa resta già nel prefisso. Non copiare due volte il suo output.
    if chat.get("dismissedSubagents"):
        patch["dismissedSubagents"] = [v for v in chat["dismissedSubagents"]
                                      if isinstance(v, str) and v not in retired]
    origin = _verified_child_origin(home, chat)
    if origin:
        patch["tasksRevision"] = max((task_state or {}).get("revision", 0), chat.get("tasksRevision", 0)) + 1
        clean = {k: origin[k] for k in ("chatId", "id", "type", "title", "selection", "archived",
                                          "nativeGeneration", "nativeActiveId", "retiredNativeIds") if k in origin}
        clean.update(status="waiting", nativeStatus="waiting")
        if origin.get("type") == "managed":
            parent = children.folder(home.parent, origin["chatId"])
            from engine.managed_subagents import saved_state
            managed = saved_state(parent, home.name, origin["id"])
            if managed:
                clean["managedRevision"] = max(origin.get("managedRevision", 0), managed["record"].get("managedRevision", 0)) + 1
        patch["subagentOrigin"] = clean
    remove = ["composerState", "subagents", "subagentSummaries", "correspondence", "nativeContextRecovery"]
    retained_entries = {_entry(row) for row in prefix if row.get("role") == "user"}
    prune_entries = {k for k, v in history["turns"].items() if v["position"] >= keep_count and k not in retained_entries}
    prune_entries.update(_entry(row) for row in tail if row.get("role") == "user")
    return dict(version=1, directory=str(home.parent), chatId=home.name, keepCount=keep_count,
                patch=patch, remove=remove, taskSource="checkpoint" if saved is not None else "legacy",
                terminalCursors=saved.get("terminals", {}) if saved is not None else None,
                children=removed_tree, restoreChildStatuses=restore,
                blockedChildren=sorted(blocked), blockedAliases=sorted(retired),
                definitions=(saved or {}).get("definitions", {}),
                pruneTurns=sorted(k for k in prune_entries if isinstance(k,str)))


def _purge_turns(home, entries):
    path = _history_path(home.parent, home.name)
    if not path.exists():
        return
    with exclusive_lock(path.with_suffix(".lock")):
        history = _history(path, home.name)
        if not set(entries).intersection(history["turns"]):
            return
        for key in entries:
            history["turns"].pop(key, None)
        used = {v["state"] for v in history["turns"].values()}
        history["states"] = {k: v for k, v in history["states"].items() if k in used}
        atomic_json(path, history, indent=None)


def _child_sidecars(home, chat):
    origin = _verified_child_origin(home, chat)
    if not origin:
        return
    from engine.chat_rewind_parent_view import mark
    mark(home, origin["chatId"], origin["id"])
    owner = children.folder(home.parent, origin["chatId"])
    native_path = home / "native.json"
    native = children.optional(native_path)
    if native is not None and (native.get("parentChatId") != owner.name
            or native.get("chatId", home.name) != home.name or origin["id"] not in children.identities(native)):
        raise ValueError("Ricevuta nativa di un altro ramo.")
    users = [{k: row[k] for k in ("id", "role", "content", "sender", "sentAt") if k in row}
             for row in chat["messages"] if row.get("role") == "user"]
    answer = next((row.get("answerText", row.get("content", "")) for row in reversed(chat["messages"])
                   if row.get("role") == "assistant"), "")
    from engine.transcript import answer_text
    answer = answer_text(answer)
    record = dict(id=origin["id"], continuationId=home.name, title=origin.get("title", ""),
                  type=origin.get("type", ""), status="waiting", nativeStatus="waiting",
                  input=users[0].get("content", "") if users else "", messages=users, output=answer, answerText=answer)
    with exclusive_lock(owner / children.INDEX_LOCK):
        if native is not None:
            clean = {k: native[k] for k in ("selection", "provider", "nativeGeneration", "nativeActiveId",
                     "retiredNativeIds", "aliases") if k in native}
            clean.update(record, parentChatId=owner.name, chatId=home.name)
            if clean != native:
                atomic_json(native_path, clean)
        if origin.get("type") == "managed":
            from engine.managed_subagents import saved_state
            index = children.read_index(owner / children.INDEX)
            managed = saved_state(owner, home.name, origin["id"], index)
            if managed:
                record.update(execution="managed", selection=managed["record"]["selection"],
                              managedRevision=origin["managedRevision"])
                clean = dict(record=record, pending=[], active=None, paused=True)
                if clean != managed:
                    index["managed"][origin["id"]] = clean
                    atomic_json(owner / children.INDEX, index)


def commit(directory, new_chat, plan):
    """Richiede il lease runtime e il lock transcript esterni. Idempotente sul piano."""
    home = _home(directory, new_chat)
    if (plan.get("version") != 1 or plan.get("directory") != str(home.parent)
            or plan.get("chatId") != home.name or new_chat.get("rewindState") != plan["patch"]["rewindState"]):
        raise ValueError("Piano di rewind estraneo al documento.")
    children.preflight(home.parent, home.name, plan)
    children.restore_statuses(home, plan["restoreChildStatuses"])
    _child_sidecars(home, new_chat)
    removed = set(plan["blockedChildren"])
    aliases = set(plan["blockedAliases"])
    children.prune_index(home, removed, aliases)
    # Generazioni native e task dei figli condividono access.json.lock. Una sola
    # acquisizione, terminata prima della fase permessi del chiamante.
    if (home / children.GENERATIONS).exists() or new_chat.get("subagentOrigin"):
        with exclusive_lock(home / "access.json.lock"):
            origin = new_chat.get("subagentOrigin")
            if origin:
                state = _native_tasks(home, new_chat) or dict(version=1, revision=0, chatId=home.name,
                    parentChatId=origin["chatId"], agentId=origin["id"], tasks=[])
                revision = plan["patch"]["tasksRevision"]
                tasks = plan["patch"]["tasks"]
                if state["revision"] > revision or (state["revision"] == revision and state["tasks"] != tasks):
                    raise ValueError("La lista task è cambiata durante il rewind.")
                if state["revision"] != revision:
                    atomic_json(home / "native-tasks.json", {**state, "tasks": tasks, "revision": revision})
            children.prune_generations(home, removed, aliases, plan["definitions"])
    from engine.project_layout import TERMINAL_HISTORY
    if (home / TERMINAL_HISTORY).is_file():
        from engine.chat_terminal_history import rewind
        rewind(home, plan.get("terminalCursors"), plan["patch"]["rewindState"]["removedEntryIds"])
    _purge_turns(home, plan["pruneTurns"])
    if plan["children"]:
        children.erase(home.parent, home.name, plan, _history_path)


def filter_mailbox(chat_id, transfers, rewind_state):
    """Proiezione per un partecipante. Include il blocco transitivo delle risposte tardive."""
    records = [r for r in transfers if chat_id in (r.get("sourceId"), r.get("targetId"))]
    if not rewind_state:
        return records
    if rewind_state.get("chatId") != chat_id:
        raise ValueError("Stato mailbox di un altro ramo.")
    hidden = set(rewind_state["hiddenTransferIds"])
    removed = set(rewind_state["removedEntryIds"])
    replies = defaultdict(list)
    for row in records:
        if row.get("replyTo"):
            replies[row["replyTo"]].append(row["id"])
        if row.get("sourceId") == chat_id and row.get("sourceQueueEntryId") in removed:
            hidden.add(row["id"])
    queue = deque(hidden)
    while queue:
        for reply in replies.get(queue.popleft(), []):
            if reply not in hidden:
                hidden.add(reply)
                queue.append(reply)
    return [r for r in records if r["id"] not in hidden]


def saved_rewind_state(directory, chat_id):
    home = children.folder(directory, chat_id)
    from engine.chat_management_store import _json_file
    try:
        chat = _json_file(home / (chat_id + ".json"))
    except FileNotFoundError:
        return None
    if not isinstance(chat, dict) or chat.get("id", chat_id) != chat_id:
        raise ValueError("Identità del transcript non verificata.")
    return chat.get("rewindState")


def filter_durable_state(chat_id, state, rewind_state):
    if not rewind_state:
        return state
    if rewind_state.get("chatId") != chat_id:
        raise ValueError("Inventario di un altro ramo.")
    hidden_files = set(rewind_state["hiddenFileHashes"])
    hidden_chats = set(rewind_state["hiddenCreatedChatIds"])
    result = {**state, "generatedFiles": [p for p in state["generatedFiles"] if digest(p) not in hidden_files],
              "createdChats": [r for r in state["createdChats"] if r["id"] not in hidden_chats]}
    if "chatPermissions" in state:
        permissions = state["chatPermissions"]
        hidden_mail = set(rewind_state["hiddenTransferIds"])
        result["chatPermissions"] = {**permissions, "pendingReplies": [
            row for row in permissions.get("pendingReplies", []) if row.get("id") not in hidden_mail]}
    return result
