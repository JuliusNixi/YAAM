"""Save a chat from a trusted application client without staging files in the UI."""
from contextlib import nullcontext
from datetime import datetime, timezone
import hashlib
import json
import re
import secrets
import uuid

from engine import chat_catalog, chat_folders, chat_history_merge, chat_records, chat_rewind, chat_snapshot, chat_subagent_history, provider_sessions
from engine.chat_management_store import _json_file
from engine.chat_scope import first_user_message
from engine.errors import EngineError
from engine.permission_modes import resolve_permission_mode


def prepare(file, current, payload, stamp):
    id = file.stem
    previous = current or {}
    recovery = previous.get("nativeContextRecovery")
    if recovery and (payload.get("nativeContextRecovery") or {}).get("token") != recovery.get("token"):
        payload = dict(payload, compaction=previous.get("compaction"), nativeContextRecovery=recovery)
    current_origin = chat_subagent_history.origin(previous.get("subagentOrigin"), id, fallback_title=previous.get("title")) or {}
    child = chat_subagent_history.origin(payload.get("subagentOrigin"), id,
            fallback_title=current_origin.get("title") or payload.get("title")) or current_origin
    edit = payload.get("messageEdit")
    if edit is not None and (not isinstance(edit, dict) or not isinstance(edit.get("version"), str)
                             or not re.fullmatch(r"[a-fA-F0-9-]{36}", edit["version"])):
        return chat_records.fail(chat_records.SAVE)
    if edit and "previousVersion" in edit and edit["previousVersion"] != previous.get("messageDeletionVersion", ""):
        return dict(ok=False, conflict=True, errorKey=chat_records.SAVE)
    rewind = isinstance(edit, dict) and "rewind" in edit
    if previous.get("messageRewound") and not edit and payload.get("messageDeletionVersion") != previous.get("messageDeletionVersion"):
        return dict(ok=False, conflict=True, errorKey=chat_records.SAVE)
    if rewind:
        try:
            payload = chat_rewind.canonical(previous, payload, edit)
        except ValueError as error:
            return dict(ok=False, conflict=True, errorKey=chat_records.SAVE, detail=str(error))
    if child:
        parent_file = chat_records.location(file.parent.parent, child["chatId"])
        try:
            parent = _json_file(parent_file)
        except FileNotFoundError:
            parent = {}
        keys = chat_subagent_history.stable(chat_subagent_history.aliases(child))
        if keys.intersection(parent.get("deletedSubagents") or []) or id in (parent.get("deletedSubagentContinuations") or []):
            return dict(ok=True, id=id, deleted=True)
        dismissed = {v if isinstance(v,str) else v.get("id") for v in parent.get("dismissedSubagents") or [] if isinstance(v,(str,dict))}
        if current and (previous.get("subagentArchived") or keys.intersection(dismissed) or any(
                isinstance(item,dict) and (item.get("archived") or item.get("hidden")) and keys & chat_subagent_history.stable(chat_subagent_history.aliases(item))
                for msg in parent.get("messages") or [] if isinstance(msg,dict) for item in msg.get("subagents") or [])):
            return dict(ok=True,id=id,archived=True)
        if current_origin.get("type") == "managed" and current_origin.get("managedRevision", 0) > child.get("managedRevision", 0):
            # An engine turn committed after the renderer captured this view.
            # Keep the authoritative rows; a summary of the stale prefix must
            # be retried against the actual child transcript.
            if edit or (payload.get("compaction") and payload["compaction"] != previous.get("compaction")):
                return dict(ok=False, conflict=True, errorKey=chat_records.SAVE)
            child = current_origin
            payload = dict(payload, messages=previous.get("messages"), compaction=previous.get("compaction"))
    incoming = payload.get("messages")
    incoming = incoming if isinstance(incoming, list) else []
    merged = chat_history_merge.merge(previous.get("messages") or [], incoming,
                                      previous, payload.get("contextInvalidated"))
    messages = merged.pop("messages")
    # An edit commits directly under the transcript lock. A UI checkpoint
    # already in flight must not roll that revision back.
    edited = {row["queueEntryId"]: row for row in previous.get("messages") or []
              if isinstance(row, dict) and row.get("role") == "assistant"
              and row.get("queueEntryId") and row.get("messageVersions")}
    for row in messages if edited else ():
        prior = edited.get(row.get("queueEntryId")) if row.get("role") == "assistant" else None
        if prior and len(row.get("messageVersions") or []) < len(prior["messageVersions"]):
            for key in ("content", "messageVersions", "messageVersionTimes", "answerText", "contextAnswer"):
                if key in prior:
                    row[key] = prior[key]
                else:
                    row.pop(key, None)
        elif prior and prior.get("messageVersionTimes") and not row.get("messageVersionTimes"):
            # A renderer opened before timestamp support can still checkpoint this turn.
            if row.get("messageVersions", [])[:len(prior["messageVersions"])] == prior["messageVersions"]:
                row["messageVersionTimes"] = prior["messageVersionTimes"]

    user = any(isinstance(m, dict) and m.get("role") == "user" for m in messages)
    promoted = previous.get("draftOnly") and not previous.get("titleEdited") and user
    title = previous.get("title")
    previous_rows = previous.get("messages") or []
    removed_title_source = False
    if merged["historyChanged"]:
        first = first_user_message(previous)
        if first is not None and any(previous_rows[i] is first for i in merged["removed"]):
            removed_title_source = (bool(previous.get("titleSummaryEntryId")) and previous["titleSummaryEntryId"] == first.get("queueEntryId")
                                    or not previous.get("titleEdited") and title == chat_catalog.title({"messages": previous_rows}))
    if promoted or removed_title_source or not chat_folders.name_value(title):
        title = chat_catalog.title({"messages": messages})
    facts = dict(hasUser=user, removedTitleSource=removed_title_source, fallbackTitle=title, messageCount=len(messages), incomingCount=len(incoming),
                 previousHasMessages=any(isinstance(m, dict) and m.get("role") in ("user", "assistant")
                                         for m in previous.get("messages") or []),
                 consumed=[m["queueEntryId"] for m in messages if isinstance(m, dict) and isinstance(m.get("queueEntryId"), str)],
                 history=merged)
    compact = payload.get("compaction") if isinstance(payload.get("compaction"),dict) else {}
    old = previous.get("compaction") or {}
    same = compact.get("summary")==old.get("summary") and compact.get("through")==old.get("through")
    references = compact.get("references", old.get("references") if same else None)
    cursor = None
    if child and isinstance(compact.get("summary"),str) and chat_snapshot.integer(compact.get("through")) and 0 < compact["through"] <= len(messages):
        if same:
            cursor = old.get("nativeCursor")
        else:
            from engine.subagent_store import checkpoint_cursor
            cursor = checkpoint_cursor(file.parent.parent, id, messages[:compact["through"]], child["id"])
    chat = chat_snapshot.fields(id, current, payload, facts, stamp, child, references, cursor)
    chat["messages"] = messages
    if edit:
        chat["messageDeletionVersion"] = edit["version"]
        chat["contextInvalidated"] = True
        chat.pop("providerSession", None)
        seed = edit.get("seed")
        for key, value in (("deletedMessageIds", edit.get("id")), ("deletedMessageKeys",
                           "seed:" + seed if seed in ("assignment", "result") else None)):
            if isinstance(value, str) and value and value not in chat.get(key, ()):
                chat.setdefault(key, []).append(value)
    if rewind:
        if len(messages) != len(incoming):
            return dict(ok=False, conflict=True, errorKey=chat_records.SAVE)
        chat_rewind.invalidate_derived(chat)
    if chat.get("deletedSubagents"):
        chat_subagent_history.clean(chat,chat["deletedSubagents"])
    needs_id = not child and not chat.get("identifier") and user and not any(isinstance(m, dict) and m.get("role") == "user" for m in previous.get("messages") or [])
    return dict(ok=True, chat=chat, needsIdentifier=needs_id, invalidate=bool(edit or merged["historyChanged"]), newCheckpoint=bool(chat.get("compaction") and not same))


def save(directory, id, payload, expectedRevision=None, words=None, lists=None, clientVocabulary=False, nativeHost=False, acknowledged=None):
    if not isinstance(payload, dict) or payload.get("id", id) != id:
        return chat_records.fail(chat_records.SAVE)
    if acknowledged is not None and (not isinstance(acknowledged,str) or not isinstance(expectedRevision,str)):
        return chat_records.fail(chat_records.SAVE)
    mode = payload.get("permissionMode", "ask")
    try:
        if mode not in ("ask", "auto") and resolve_permission_mode(payload.get("provider"), mode)["value"] != mode:
            return chat_records.fail("Unknown permission mode.")
    except (EngineError, ValueError, TypeError):
        return chat_records.fail("Unknown permission mode.")
    try:
        file = chat_records.location(directory, id, creating=True)
    except ValueError:
        return chat_records.fail(chat_records.SAVE)
    folder = file.parent.parent
    folder.mkdir(parents=True, exist_ok=True)
    edit = payload.get("messageEdit")
    rewind = isinstance(edit, dict) and "rewind" in edit
    with chat_rewind.retirement_lease(file, rewind), chat_catalog.lifecycle_lock(folder, shared=not rewind):
        exists = file.is_file()
        if chat_catalog.deleted(file):
            return dict(ok=True, id=id, deleted=True)
        file.parent.mkdir(mode=0o700, exist_ok=True)
        for name in ("output", "tmp"):
            child = file.parent / name
            if child.is_symlink():
                raise ValueError(chat_records.SAVE)
            child.mkdir(mode=0o700, exist_ok=True)
        # Never take the project identifier lock while holding a record lock.
        # Only first saves and drafts receiving their first user message need a second pass.
        for allocate in ((False, True) if exists else (True,)):
            guard = chat_catalog.identifier_lock(folder) if allocate else nullcontext()
            with guard, chat_records.lock(file):
                version = chat_records.revision(file)
                if expectedRevision is not None and version != expectedRevision:
                    return dict(ok=False, conflict=True, errorKey=chat_records.SAVE)
                if not version and chat_catalog.deleted(file):
                    return dict(ok=True, id=id, deleted=True)
                current = _json_file(file) if version else None
                if version and (not isinstance(current, dict) or current.get("id", id) != id):
                    return chat_records.fail(chat_records.SAVE)
                if current and current.get("rewindCleanupPending"):
                    if not rewind:
                        return dict(ok=False, conflict=True, errorKey=chat_records.SAVE, detail="Reload the chat to finish its pending rewind.")
                    chat_rewind.finish_pending(file, current)
                    version = chat_records.revision(file)
                if rewind and current and current.get("messageDeletionVersion") == edit.get("version"):
                    return dict(ok=True, id=id, title=current.get("title"), rewindState=chat_rewind.state(current),
                                messageDeletionVersion=current["messageDeletionVersion"], revision=version)
                stamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
                prepared = prepare(file, current, payload, stamp)
                if "chat" not in prepared:
                    return prepared
                reason = "compaction" if prepared["newCheckpoint"] else None
                if payload.get("messageEdit") and prepared["chat"].get("subagentOrigin"):
                    reason = "messageDeletion"
                if acknowledged is not None and not reason:
                    return dict(ok=False,conflict=True,errorKey=chat_records.SAVE)
                chat = prepared["chat"]
                if prepared["needsIdentifier"]:
                    if clientVocabulary and words is None:
                        return dict(ok=False, needsVocabulary=True)
                    if not allocate:
                        continue
                    packs = chat_catalog.identifiers.bundled() if lists is None else lists
                    occupied = [r["identifier"] for r in chat_catalog.summaries(folder) if r["id"] != id]
                    try:
                        chat["identifier"] = chat_catalog.identifiers.allocate(packs["en"] if words is None else words, occupied, packs)
                    except chat_catalog.identifiers.IdentifierExhausted:
                        return chat_records.fail(chat_catalog.identifiers.EXHAUSTED, identifierExhausted=True)
                    chat.setdefault("identifierColor", secrets.choice(chat_catalog.COLORS))
                plan = None
                if rewind:
                    from engine import chat_rewind_context
                    index = edit["rewind"]["index"]
                    plan = chat_rewind_context.prepare(folder, current, index)
                    for key in plan["remove"]:
                        chat.pop(key, None)
                    chat.update(plan["patch"])
                    permission_plan = chat_rewind.prepare_permissions(file, current, chat, index)
                    if chat.get("deletedSubagents"):
                        chat_subagent_history.clean(chat, chat["deletedSubagents"])
                transaction = None
                if reason:
                    from engine import chat_native_context, native_child_offline, native_child_generations
                    native_chat = dict(chat, messages=chat["messages"][:index]) if rewind else chat
                    if chat_catalog.is_project_store(folder):
                        root = str(folder.parent.parent)
                        origin = chat.get("subagentOrigin")
                        from engine.managed_subagents import saved_state
                        managed = saved_state(chat_records.location(folder, origin["chatId"]).parent,
                                              file.stem, origin["id"]) if origin else None
                        if managed:
                            # This turn's payload and this checkpoint commit
                            # take the same child transcript lock. The next
                            # engine starts from the newly committed summary.
                            if managed["active"] or managed["record"]["nativeStatus"] == "running":
                                return dict(ok=False, detail="Wait for the managed child to stop before changing its conversation history.")
                            nativeHost = False
                        elif origin and not nativeHost:
                            result = native_child_offline.prepare(root,chat,chat_native_context.build(native_chat), reason=reason)
                            if not result.get("ok"):
                                return result
                            if result.get("contextToken"):
                                transaction = (root,origin["chatId"],origin["id"],result["contextToken"])
                        elif not nativeHost:
                            journal = native_child_generations.load({"root":root,"chat_id":id})
                            try:
                                native_child_offline._runtime_stopped(journal)
                            except ValueError:
                                nativeHost = True
                    if nativeHost:
                        context = chat_native_context.build(native_chat)
                        scope = json.dumps([str(file.absolute()),version,reason,payload.get("messageEdit"),chat.get("compaction"),context],sort_keys=True,separators=(",",":"))
                        receipt = hashlib.sha256(scope.encode("utf-8","surrogatepass")).hexdigest()
                        if acknowledged is None:
                            return dict(ok=False,hostOperation=reason,revision=version,acknowledgement=receipt,chat=chat,context=context)
                        if expectedRevision != version or not secrets.compare_digest(receipt,acknowledged):
                            return dict(ok=False,conflict=True,errorKey=chat_records.SAVE)
                    chat.pop("providerSession",None)
                    chat["contextInvalidated"] = True
                try:
                    if prepared["invalidate"] and not rewind:
                        provider_sessions.invalidate(directory, id, chat["messageDeletionVersion"])
                    if prepared["newCheckpoint"]:
                        provider_sessions.invalidate(directory,id,str(uuid.uuid4()))
                    if rewind:
                        chat_rewind.commit(file, chat, plan, index, permission_plan)
                    else:
                        consumed = chat_rewind.seal_added(file, current, chat, payload.get("preDispatchEntry"))
                        chat_records._write(file, id, chat)
                        for marker in consumed:
                            marker.unlink(missing_ok=True)
                except Exception:
                    saved = rewind and _json_file(file).get("messageDeletionVersion") == edit["version"]
                    if transaction:
                        native_child_offline.finish(*transaction, saved)
                    if saved:
                        return dict(ok=False, saved=True, id=id, detail="Reload the chat to finish its pending rewind.")
                    raise
                if transaction:
                    try:
                        native_child_offline.finish(*transaction,True)
                    except (OSError,ValueError) as error:
                        return dict(ok=False,saved=True,id=id,title=chat["title"],detail=str(error))
                result = {key: chat[key] for key in ("id", "title", "identifier", "identifierColor") if key in chat}
                if (current or {}).get("titleSummaryEntryId") and not chat.get("titleEdited"):
                    result["titleEdited"] = False
                if (prepared["invalidate"] and "messageDeletionVersion" in payload and
                        payload["messageDeletionVersion"] == (current or {}).get("messageDeletionVersion", "")):
                    result["messageDeletionVersion"] = chat["messageDeletionVersion"]
                if rewind:
                    result.update(messageDeletionVersion=chat["messageDeletionVersion"], rewindState=chat_rewind.state(chat))
                if transaction:
                    result["nativePending"] = True
                return dict(ok=True, revision=chat_records.revision(file), **result)
