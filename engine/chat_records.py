"""Atomic chat transcript commits and small edits for trusted application clients."""
from contextlib import nullcontext, suppress
from datetime import datetime, timezone
import math
import re
import stat
import secrets

from engine import chat_composer, chat_folders
from engine.chat_archive_paths import is_project_store, staging_dir
from engine.chat_folders import avatar_value, name_value, units
from engine.chat_management_store import _directory, _json_file
from engine.chat_scope import _subagent_conversation_id, first_user_message
from engine.errors import EngineError
from engine.permission_modes import DEFAULTS, resolve_permission_mode
from engine.project_layout import CHAT_DIRS, CHAT_FOLDER, CHAT_ID, FINDER_METADATA_NAME
from engine.storage_io import atomic_json, exclusive_lock

SAVE = "Could not save the chat."
FAILURES = {"reading": SAVE, "unread": SAVE, "pin": SAVE, "avatar": "Could not save the chat avatar.",
            "appearance": "Could not rename the chat.", "title_summary": SAVE, "selection": SAVE}
MAX_SAFE = 2**53 - 1


def fail(key, **fields):
    return dict(ok=False, errorKey=key, **fields)


def location(directory, identity, *, creating=False):
    if not isinstance(identity, str) or not CHAT_ID.fullmatch(identity):
        raise ValueError(SAVE)
    store = _directory(directory)
    if creating and is_project_store(store) and not CHAT_FOLDER.fullmatch(identity):
        raise ValueError(SAVE)
    folder = store / identity
    if folder.is_symlink():
        raise ValueError(SAVE)
    return folder / (identity + ".json")


def revision(file):
    try:
        info = file.lstat()
    except FileNotFoundError:
        return ""
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(SAVE)
    return ":".join(map(str, (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)))


def lock(file):
    scratch = file.parent / "tmp"
    if scratch.is_symlink():
        raise ValueError(SAVE)
    scratch.mkdir(exist_ok=True)
    return exclusive_lock(scratch / "transcript.lock")


def commit(directory, id, stage, expectedRevision, identifierPolicy=None):
    """Commit a private staged serialization only if the source version still exists."""
    try:
        file = location(directory, id, creating=True)
    except ValueError:
        return fail(SAVE)
    if not isinstance(expectedRevision, str) or not isinstance(stage, str) or not re.fullmatch(
            re.escape("." + file.name + ".") + r"[a-f0-9-]{36}\.tmp", stage):
        return fail(SAVE)
    prepared = staging_dir(file) / stage
    # Identifier changes across different transcripts share one allocation lock.
    # Existing checkpoints can run together while removal takes exclusive lifecycle access.
    from engine import chat_catalog
    with chat_catalog.lifecycle_lock(file.parent.parent, shared=True):
        if chat_catalog.deleted(file):
            return dict(fail(SAVE), deleted=True)
        with (chat_catalog.identifier_lock(file.parent.parent) if identifierPolicy else nullcontext()), lock(file):
            if not stat.S_ISREG(prepared.lstat().st_mode):
                return fail(SAVE)
            if revision(file) != expectedRevision:
                return dict(fail(SAVE), conflict=True)
            if identifierPolicy:
                identifier = identifierPolicy["identifier"]
                occupied = [r["identifier"] for r in chat_catalog.summaries(directory) if r["id"] != id]
                if chat_catalog.identifiers.conflicts(identifier, occupied, identifierPolicy["lists"]):
                    return dict(fail("This chat identifier is already in use."), identifierConflict=True)
            prepared.replace(file)
            return dict(ok=True, revision=revision(file))


def reading(value):
    def number(n):
        return type(n) in (int, float) and abs(n) <= MAX_SAFE and math.isfinite(n)
    if (not isinstance(value, dict) or type(value.get("version")) is not int or value["version"] != 1
            or type(value.get("atBottom")) is not bool or not number(value.get("scrollTop")) or value["scrollTop"] < 0):
        return None
    result = {key: value[key] for key in ("version", "scrollTop", "atBottom")}
    if "anchor" in value:
        anchor = value["anchor"]
        if not isinstance(anchor, dict) or type(anchor.get("index")) is not int or not 0 <= anchor["index"] <= MAX_SAFE:
            return None
        if not isinstance(anchor.get("key"), str) or units(anchor["key"]) > 128 or not number(anchor.get("offset")):
            return None
        result["anchor"] = {key: anchor[key] for key in ("index", "key", "offset")}
    return result


def edit_fields(id, action, value, current=None):
    """Return a field patch, allowing injected disk adapters to use the same rules."""
    if action not in FAILURES:
        return fail(SAVE)
    patch, remove = {}, []
    current = current if isinstance(current, dict) else {}
    result = {"ok": True, "id": id}
    if action == "unread":
        if type(value) is not bool:
            return fail(SAVE)
        patch["unread"] = value
    elif action == "pin":
        if type(value) is not bool:
            return fail(SAVE)
        result["pinned"] = patch["pinned"] = value
    elif action == "reading":
        position = reading(value)
        if not position:
            return fail(SAVE)
        patch["readingPosition"] = position
    elif action == "avatar":
        avatar = avatar_value(value)
        if avatar is None:
            return fail(FAILURES[action])
        result["avatarEmoji"] = patch["avatarEmoji"] = avatar
    elif action == "title_summary":
        spec = value if isinstance(value, dict) else {}
        title = name_value(spec.get("title"))
        first = first_user_message(current)
        if (not title or not first or not spec.get("entry") or spec["entry"] != first.get("queueEntryId")
                or current.get("subagentOrigin")):
            return fail(SAVE)
        if current.get("titleEdited"):
            result.update(title=current["title"], applied=False)
        else:
            patch.update(title=title, titleEdited=True, titleSummaryEntryId=spec["entry"])
            result.update(title=title, applied=True)
    elif action == "appearance":
        spec = value if isinstance(value, dict) else {}
        title = name_value(spec.get("title"))
        if not title:
            return fail("Enter a chat title.", errorField="title")
        result["title"] = patch["title"] = title
        patch["titleEdited"] = True
        remove.append("titleSummaryEntryId")
        avatar = avatar_value(current.get("avatarEmoji")) or ""
        if "avatarEmoji" in spec:
            avatar = avatar_value(spec["avatarEmoji"])
            if avatar is None:
                return fail("Choose one emoji.")
            if avatar:
                patch["avatarEmoji"] = avatar
            else:
                remove.append("avatarEmoji")
        result["avatarEmoji"] = avatar
    elif action == "selection":
        spec = value if isinstance(value, dict) else {}
        provider, model, effort = (spec.get(key) for key in ("provider", "model", "effort"))
        if not isinstance(provider, str) or provider not in DEFAULTS:
            return fail("Unknown provider.")
        if not isinstance(model, str) or not model.strip() or units(model.strip()) > 200:
            return fail("Unknown model.")
        if not isinstance(effort, str) or units(effort) > 80 or re.search(r"[\x00-\x1f\x7f]", effort):
            return fail("Unknown effort.")
        origin = current.get("subagentOrigin")
        if isinstance(origin, dict) and _subagent_conversation_id(origin.get("chatId"), origin.get("id")) == id:
            return fail("Subagent settings are inherited from the parent.")
        model = model.strip()
        mode = current.get("permissionMode")
        try:
            valid = mode in ("ask", "auto") or resolve_permission_mode(provider, mode)["value"] == mode
        except (ValueError, RuntimeError, EngineError):
            valid = False
        changed = current.get("provider") != provider or current.get("model") != model
        if current.get("provider") != provider or not valid:
            mode = DEFAULTS[provider]
        selection = dict(provider=provider, model=model, effort=effort, permissionMode=mode)
        result.update(selection, sessionCleared=changed)
        patch.update(selection)
        if changed:
            remove.append("providerSession")
            patch["contextInvalidated"] = True
        if isinstance((current.get("composerState") or {}), dict) and isinstance((current.get("composerState") or {}).get("draft"), dict):
            patch["composerState"] = {**current["composerState"], "draft": {**current["composerState"]["draft"], **selection}}
    return dict(ok=True, patch=patch, remove=remove, result=result)


def change(directory, id, action, value=None):
    try:
        file = location(directory, id)
        if not file.parent.exists():
            initial = edit_fields(id, action, value)
            if not initial["ok"]:
                return initial
            return _missing(id, action)
        with lock(file):
            try:
                current = _json_file(file)
            except FileNotFoundError:
                initial = edit_fields(id, action, value)
                return initial if not initial["ok"] else _missing(id, action)
            if not isinstance(current, dict) or current.get("id", id) != id:
                return fail(FAILURES.get(action, SAVE))
            update = edit_fields(id, action, value, current)
            if not update["ok"]:
                return update
            patch, remove = update["patch"], update["remove"]
            if any(current.get(k) != v for k, v in patch.items()) or any(k in current for k in remove):
                current.update(patch)
                for key in remove:
                    current.pop(key, None)
                _write(file, id, current)
            return update["result"]
    except (OSError, ValueError, RuntimeError):
        return fail(FAILURES.get(action, SAVE))


def authoritative_tasks(file, id, current):
    if re.fullmatch("subchat-[a-f0-9]{40}", id):
        from engine.subagent_tasks import STATE_FILE, read_file
        state = read_file(file.parent / STATE_FILE, id)
        if state:
            if _subagent_conversation_id(state.get("parentChatId"), state.get("agentId")) != id:
                raise ValueError(SAVE)
            current["tasksRevision"] = state["revision"]
            if state["tasks"]:
                current["tasks"] = state["tasks"]
            else:
                current.pop("tasks", None)
    return current


def _write(file, id, current):
    atomic_json(file, authoritative_tasks(file, id, current), ensure_ascii=False)


def read(directory, id):
    """Return an authoritative document and its revision from the same locked read."""
    file = location(directory, id)
    if file.parent.is_dir():
        with lock(file):
            stamp = revision(file)
            if stamp:
                current = _json_file(file)
                if not isinstance(current, dict) or current.get("id", id) != id:
                    return fail(SAVE)
                return dict(ok=True, revision=stamp, chat=authoritative_tasks(file, id, current))
    return dict(ok=True, revision="", chat=None)


# Fail closed if a newer client stored other work on a draft. In particular
# draftOnly alone does not exclude assistant messages, tasks or correspondence.
_DRAFT_FIELDS = {"id", "title", "createdAt", "updatedAt", "draftOnly", "messages", "composerState",
                 "provider", "model", "effort", "permissionMode", "kb", "identifier", "identifierColor",
                 "unread", "readingPosition", "pinned", "titleEdited", "avatarEmoji"}


def _plain_draft(id, current):
    if (id.startswith("subchat-") or current.get("id") != id or current.get("messages") != []
            or current.keys() - _DRAFT_FIELDS or current.get("pinned") or current.get("titleEdited")
            or current.get("avatarEmoji")):
        return False
    identifier = current.get("identifier")
    if identifier is not None and (not isinstance(identifier, dict) or identifier.get("custom")):
        return False
    # Opening an already blank chat or changing its model is not an erasure.
    previous = chat_composer.normalize(current.get("composerState"))
    return previous is not None and chat_composer.has_content(previous)


def _can_remove_draft(file, id):
    # Keep explicit folder assignments and work stored outside the transcript
    # (e.g. terminal history). An unreadable index cannot confirm a plain draft.
    try:
        index, changed, _ = chat_folders.read_index(file.parent.parent)
        if changed or id in index["placements"]:
            return False
        allowed = CHAT_DIRS | {file.name, FINDER_METADATA_NAME}
        return all(item.name in allowed for item in file.parent.iterdir())
    except (OSError, ValueError):
        return False


def compose_fields(id, state, current=None, seed=None, now=None):
    if current and (current.get("rewindCleanupPending") or current.get("messageRewound") and
                    (not isinstance(seed, dict) or seed.get("messageDeletionVersion") != current.get("messageDeletionVersion"))):
        return dict(ok=False, conflict=True, errorKey=SAVE)
    state = chat_composer.normalize(state)
    if not state:
        return fail(SAVE)
    draft = state["draft"]
    selection = {key: draft[key] for key in ("provider", "model", "effort", "permissionMode", "kb")}
    if current is None:
        if not chat_composer.has_content(state):
            return dict(ok=True, result=dict(ok=True, id=id, missing=True), patch={})
        stamp = now or datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        created = stamp
        if isinstance(seed, dict) and isinstance(seed.get("createdAt"), str) and len(seed["createdAt"]) <= 40:
            try:
                created = chat_composer.iso(seed["createdAt"])
            except (OSError, TypeError, ValueError, OverflowError):
                pass
        title = chat_composer.title(state)
        document = dict(id=id, title=title, createdAt=created, updatedAt=stamp, draftOnly=True,
                        messages=[], composerState=state, **selection)
        return dict(ok=True, result=dict(ok=True, id=id, created=True, title=title), patch=document)
    origin = current.get("subagentOrigin")
    if isinstance(origin, dict) and _subagent_conversation_id(origin.get("chatId"), origin.get("id")) == id:
        if current.get("subagentArchived"):
            return dict(ok=True, result=dict(ok=True, id=id, archived=True), patch={})
        for key in ("provider", "model", "effort", "permissionMode"):
            if key in current:
                draft[key] = current[key]
                selection[key] = current[key]
    patch = {"composerState": state}
    if current.get("draftOnly") is True:
        if (isinstance(seed, dict) and seed.get("discardIfEmpty") is True
                and not chat_composer.has_content(state) and _plain_draft(id, current)):
            return dict(ok=True, result=dict(ok=True, id=id, discarded=True), patch={})
        patch.update(selection)
        if current.get("titleEdited") is not True:
            patch["title"] = chat_composer.title(state)
    result = dict(ok=True, id=id)
    if "title" in current or "title" in patch:
        result["title"] = patch.get("title", current.get("title"))
    return dict(ok=True, result=result, patch=patch)


def compose(directory, id, state, seed=None, now=None, *, words=None, lists=None, clientVocabulary=False):
    try:
        file = location(directory, id, creating=True)
        from engine import chat_catalog
        if not file.parent.parent.exists():
            initial = compose_fields(id, state, seed=seed, now=now)
            if not initial.get("patch"):
                return initial.get("result", initial)
            file.parent.parent.mkdir(parents=True, exist_ok=True)
        discard = isinstance(seed, dict) and seed.get("discardIfEmpty") is True
        with chat_catalog.lifecycle_lock(file.parent.parent, shared=not discard):
            if chat_catalog.deleted(file):
                return dict(ok=True, id=id, deleted=True)
            if not file.parent.exists():
                initial = compose_fields(id, state, seed=seed, now=now)
                if not initial.get("patch"):
                    return initial.get("result", initial)
                file.parent.mkdir(parents=True, exist_ok=True)
            for allocate in ((False, True) if file.is_file() else (True,)):
                with (chat_catalog.identifier_lock(file.parent.parent) if allocate else nullcontext()), lock(file):
                    try:
                        current = _json_file(file)
                        if not isinstance(current, dict) or current.get("id", id) != id:
                            return fail(SAVE)
                    except FileNotFoundError:
                        current = None
                    origin = (current or {}).get("subagentOrigin")
                    if isinstance(origin, dict) and _subagent_conversation_id(origin.get("chatId"), origin.get("id")) == id:
                        try:
                            parent = _json_file(location(directory, origin["chatId"]))
                        except FileNotFoundError:
                            parent = {}
                        ids = set([origin["id"], *origin.get("aliases", [])])
                        for item in parent.get("dismissedSubagents") or []:
                            other = {item} if isinstance(item, str) else {item.get("id"), *item.get("aliases", [])}
                            if any(v and not v.startswith("/") for v in ids & other) or ids == other:
                                return dict(ok=True, id=id, archived=True)
                    update = compose_fields(id, state, current, seed, now)
                    if not update["ok"]:
                        return update
                    if update["result"].get("discarded"):
                        if _can_remove_draft(file, id):
                            file.unlink()
                            break
                        update = compose_fields(id, state, current, now=now)
                    current = current or {}
                    if (update["patch"] and not origin and not current.get("identifier")
                            and (update["result"].get("created") or current.get("draftOnly"))):
                        if clientVocabulary and words is None:
                            return dict(ok=False, needsVocabulary=True)
                        if not allocate:
                            continue
                        packs = chat_catalog.identifiers.bundled() if lists is None else lists
                        used = [row["identifier"] for row in chat_catalog.summaries(file.parent.parent) if row["id"] != id]
                        try:
                            identity = chat_catalog.identifiers.allocate(words if words is not None else packs["en"], used, packs)
                        except chat_catalog.identifiers.IdentifierExhausted:
                            return fail(chat_catalog.identifiers.EXHAUSTED, identifierExhausted=True)
                        update["patch"].update(identifier=identity, identifierColor=secrets.choice(chat_catalog.COLORS))
                    if any(current.get(key) != val for key, val in update["patch"].items()):
                        current.update(update["patch"])
                        _write(file, id, current)
                    return update["result"]
            # Only a discarded draft reaches here. No deletion marker: undo or
            # continued typing in the same pane can save a new draft immediately.
            # Never recursively remove user files or an incoming pasted image.
            scratch = file.parent / "tmp"
            with suppress(OSError):
                (scratch / "transcript.lock").unlink()
                scratch.rmdir()
                file.parent.rmdir()
            return update["result"]
    except (OSError, ValueError, RuntimeError, TypeError):
        return fail(SAVE)


def _missing(id, action):
    if action == "reading":
        return dict(ok=True, id=id, missing=True)
    return fail("Could not find that chat." if action == "selection" else FAILURES.get(action, SAVE))


METHODS = {"records.read": read, "composer.normalize": chat_composer.normalize, "records.compose": compose, "records.composeFields": compose_fields,
           "records.change": change, "records.fields": edit_fields, "records.commit": commit}
