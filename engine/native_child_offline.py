"""Host-only durable child checkpoints while no owning CLI is alive.

This metadata helper never launches a provider. The normal parent runtime
later supplies the native acknowledgement, behind a persistent tool barrier.
"""
import copy
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import time
import uuid

from engine import native_child_generations as generations


def private_json(path):
    path = Path(path)
    if path.resolve() != path:
        raise ValueError("Checkpoint metadata cannot follow symlinks.")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    for _ in range(4):
        with os.fdopen(os.open(path, flags), encoding="utf-8") as stream:
            info = os.fstat(stream.fileno())
            if info.st_nlink == 0:
                continue  # An atomic publisher replaced this inode after open.
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError("Checkpoint metadata must be a private regular file.")
            return json.load(stream)
    raise BlockingIOError("Checkpoint metadata changed repeatedly while opening it.")


class NativeRuntimeActive(ValueError):
    """The recorded owner still has the same OS process identity."""


def _runtime_stopped(journal):
    from engine.native_child_replacement import NativeChildReplacement
    owners = [journal.get("runtime") or {}]
    owners += [entry.get("transaction") or {} for entry in journal["children"].values()]
    for runtime in owners:
        pid = runtime.get("runtimePid")
        if not pid:
            continue
        if NativeChildReplacement._alive(pid):
            start = NativeChildReplacement._started_at(pid)
            if not start or not runtime.get("runtimeStart") or start == runtime["runtimeStart"]:
                raise NativeRuntimeActive("The native parent runtime is still alive; use its live checkpoint operation.")


def _codex_rollout(scope, identity):
    """Retain only this exact child's native rollout, never parent history."""
    from engine.project_layout import chat_tmp_dir
    parent = chat_tmp_dir(scope["root"], scope["chat_id"])
    try:
        metadata = private_json(parent / "provider-session.json")
    except FileNotFoundError:
        return None
    if metadata.get("provider") != "openai" or metadata.get("chatId") != scope["chat_id"] or metadata.get("root") != scope["root"]:
        raise ValueError("The retained Codex profile does not belong to this parent.")
    directory = str(metadata.get("directory") or "")
    if not directory.startswith("native-provider-") or Path(directory).name != directory:
        raise ValueError("Invalid retained Codex profile.")
    base = parent / directory
    if base.resolve() != base:
        raise ValueError("The retained Codex profile cannot be a symlink.")
    matches = list((base / "sessions").rglob("*" + identity + ".jsonl"))
    if len(matches) != 1:
        return None
    target = matches[0]
    if target.resolve() != target or not target.is_file() or target.stat().st_nlink != 1:
        raise ValueError("The native child rollout must be a private regular file.")
    value = target.read_text(encoding="utf-8")
    first = json.loads(value.splitlines()[0])
    if first.get("type") != "session_meta" or first.get("payload", {}).get("id") != identity:
        raise ValueError("The native child rollout has a different identity.")
    return value


def prepare(root, chat, context, reason="compaction"):
    from engine.subagent_scope import load_subagent_scope
    from engine.project_layout import chat_dir
    origin = chat.get("subagentOrigin") or {}
    scope = {"root": str(Path(root).resolve()), "chat_id": origin.get("chatId")}
    if not scope["chat_id"] or not isinstance(context, str) or not context.strip():
        raise ValueError("An exact child context checkpoint is required.")
    snapshot = load_subagent_scope(scope["root"], chat.get("id"))
    if not snapshot or snapshot["agentId"] != origin.get("id") or snapshot["parentChatId"] != scope["chat_id"]:
        raise ValueError("The child's original creation snapshot is unavailable.")
    native = private_json(chat_dir(scope["root"], chat["id"]) / "native.json")
    if native.get("id") != origin["id"] or native.get("parentChatId") != scope["chat_id"]:
        raise ValueError("The native child record has a different owner.")
    provider = snapshot["provider"]
    if provider not in generations.PROVIDERS:
        raise ValueError("This provider cannot apply an offline native child checkpoint.")
    for key in ("provider", "model", "effort"):
        if str(snapshot.get(key) or "") != str(chat.get(key) or ""):
            raise ValueError("Offline compaction must preserve the child's original configuration.")
    parent = private_json(chat_dir(scope["root"], scope["chat_id"]) / (scope["chat_id"] + ".json"))
    if chat.get("subagentArchived") or origin.get("archived") or origin["id"] in (parent.get("dismissedSubagents") or []):
        raise ValueError("Archived children cannot replace their context.")
    compaction = chat.get("compaction") or {}
    if reason == "messageDeletion" and chat.get("messageDeletionVersion"):
        boundary = {"messageDeletionVersion": chat["messageDeletionVersion"]}
    elif reason == "compaction" and isinstance(compaction.get("summary"), str) and type(compaction.get("through")) is int:
        boundary = {"summary": compaction["summary"], "through": compaction["through"]}
    else:
        raise ValueError("A saved history boundary is required.")
    token = uuid.uuid4().hex
    result = {}
    def mutate(journal):
        _runtime_stopped(journal)
        previous = journal["children"].get(origin["id"]) or {}
        ids = sorted({origin["id"], *native.get("aliases", []), *previous.get("activeIds", []),
                      *((previous.get("transaction") or {}).get("candidateIds", []))})
        active = previous.get("activeNativeId") or native.get("nativeActiveId") or origin["id"]
        pending = {"token": token, "context": context, **boundary,
            "saved": False, "createdAt": time.time(), "configuration": {key: copy.deepcopy(snapshot.get(key))
                for key in ("provider", "model", "effort", "permissionMode", "mcpServers")}}
        if provider == "antigravity":
            definition = (journal.get("definitions") or {}).get(native.get("type"))
            if not definition:
                raise ValueError("The original Antigravity definition was not retained; open the parent and recreate its native definition before retrying.")
            pending["definition"] = definition
        if provider == "openai":
            rollout = ((previous.get("offlineCheckpoint") or {}).get("codexRollout")
                       or (journal.get("codexRollouts") or {}).get(active) or _codex_rollout(scope, active))
            if not rollout:
                raise ValueError("The exact native Codex child rollout was not retained. Its context cannot be restored safely offline.")
            pending["codexRollout"] = rollout
        journal["children"][origin["id"]] = {"logicalId": origin["id"], "childChatId": chat["id"], "provider": provider,
            "phase": generations.OFFLINE, "generation": previous.get("generation", 0), "activeNativeId": active,
            "activeIds": ids, "retiredIds": sorted({*previous.get("retiredIds", []), *(ids if provider != "openai" else [])}),
            "offlineCheckpoint": pending}
        result.update(ok=True, inactive=True, nativePending=True, contextToken=token)
    generations.update_journal(scope, mutate)
    return result


def finish(root, parent_id, identity, token, committed):
    scope = {"root": str(Path(root).resolve()), "chat_id": parent_id}
    def mutate(entry):
        checkpoint = (entry or {}).get("offlineCheckpoint")
        if not checkpoint or checkpoint.get("token") != token:
            raise ValueError("The offline checkpoint transaction changed.")
        # Failed disk writes retain the barrier and exact proposal for retry.
        # On a crash after the chat write, bootstrap attests the same boundary.
        checkpoint["saved"] = bool(committed)
        return entry
    generations.update(scope, identity, mutate)
    return {"ok": True, "nativePending": True}


def _matches_boundary(chat, checkpoint):
    if "messageDeletionVersion" in checkpoint:
        return chat.get("messageDeletionVersion") == checkpoint["messageDeletionVersion"]
    return all((chat.get("compaction") or {}).get(key) == checkpoint[key] for key in ("summary", "through"))


def validate_item(owner, item):
    """Attest durable host state before accepting a postponed native mutation."""
    entry = generations.find(owner.session.scope, item.get("agentId"))
    checkpoint = (entry or {}).get("offlineCheckpoint")
    if not checkpoint:
        if item.get("offlineToken"):
            raise ValueError("The saved offline checkpoint is unavailable.")
        return None
    if checkpoint.get("token") != item.get("offlineToken") or checkpoint["context"] != item.get("context"):
        raise ValueError("Apply the exact saved offline checkpoint before further work.")
    from engine.project_layout import chat_dir
    saved = private_json(chat_dir(owner.session.scope["root"], entry["childChatId"]) / (entry["childChatId"] + ".json"))
    if not _matches_boundary(saved, checkpoint):
        raise ValueError("The offline checkpoint has not been saved; retry that save before resuming.")
    from engine.subagent_scope import load_subagent_scope
    snapshot = load_subagent_scope(owner.session.scope["root"], entry["childChatId"])
    if (not snapshot or snapshot.get("provider") != owner.provider
            or any(snapshot.get(key) != checkpoint["configuration"].get(key)
                   for key in ("provider", "model", "effort"))):
        raise ValueError("The original child provider, model and effort are required.")
    return entry


def record_runtime(owner):
    from engine.native_child_replacement import NativeChildReplacement
    scope = getattr(owner.session, "scope", None)
    pid = getattr(getattr(owner.process, "proc", None), "pid", None)
    if not scope or not pid or getattr(owner, "journal_runtime_pid", None) == pid:
        return
    runtime = {"runtimePid": pid, "runtimeStart": NativeChildReplacement._started_at(pid)}
    generations.update_journal(scope, lambda journal: journal.update(runtime=runtime))
    owner.journal_runtime_pid = pid


def capture_codex_rollouts(owner):
    if owner.provider != "openai" or not getattr(owner.session, "scope", None):
        return
    from engine.chat_isolation import provider_runtime_env
    from engine.subagent_scope import find_native_snapshot
    home = provider_runtime_env(getattr(owner.process, "extra_env", None)).get("CODEX_HOME")
    hub = owner.state.get("subagents")
    if not home or hub is None:
        return
    captured = {}
    fingerprints = dict(getattr(owner, "offline_rollout_hashes", {}))
    for child in set(hub.sessions.values()):
        if not find_native_snapshot(owner.session.scope, child.id):
            continue
        paths = list((Path(home) / "sessions").rglob("*" + child.id + ".jsonl"))
        stage = getattr(owner, "offline_rollout_paths", {}).get(child.id)
        if stage:
            paths = [Path(stage)]
        if len(paths) != 1:
            continue
        path = paths[0]
        try:
            if path.resolve() != path or not path.is_file() or path.stat().st_nlink != 1:
                continue
            value = path.read_text(encoding="utf-8")
            if not value.endswith("\n"):
                continue  # Native persistence may still be appending a record.
            rows = [json.loads(line) for line in value.splitlines()]
            metadata = rows[0]
        except (OSError, UnicodeError, ValueError, IndexError):
            continue
        if (isinstance(metadata, dict) and metadata.get("type") == "session_meta"
                and isinstance(metadata.get("payload"), dict) and metadata["payload"].get("id") == child.id):
            fingerprint = hashlib.sha256(value.encode()).hexdigest()
            if fingerprints.get(child.id) != fingerprint:
                captured[child.id] = value
                fingerprints[child.id] = fingerprint
    if captured:
        def retain(journal):
            # Capture runs outside the journal lock. Archive deletion may
            # finish while this writer waits: never restore a removed copy.
            deleted = set(journal.get("deletedNativeIds", []))
            current = {identity: value for identity, value in captured.items()
                       if identity not in deleted and find_native_snapshot(owner.session.scope, identity)}
            if current:
                journal.setdefault("codexRollouts", {}).update(current)
        generations.update_journal(owner.session.scope, retain)
        owner.offline_rollout_hashes = fingerprints


def restore_record(owner, entry):
    # Reuse the original record loader without constructing a replacement
    # coordinator or changing its routing for Codex's same-UUID operation.
    from engine.native_child_replacement import NativeChildReplacement
    loader = object.__new__(NativeChildReplacement)
    loader.owner = owner
    child = loader.restore_for_checkpoint(entry["logicalId"])
    if child is None:
        raise ValueError("The original child record is unavailable.")
    return child


def resume_codex(context, item, entry):
    import re
    from engine.chat_isolation import provider_runtime_env
    owner = context.owner
    rollout = entry["offlineCheckpoint"].get("codexRollout")
    if not isinstance(rollout, str) or not rollout:
        raise ValueError("The exact native child rollout is missing.")
    metadata = json.loads(rollout.splitlines()[0])
    if metadata.get("type") != "session_meta" or metadata.get("payload", {}).get("id") != item["threadId"]:
        raise ValueError("The retained child rollout changed identity.")
    paths = getattr(owner, "offline_rollout_paths", {})
    path = paths.get(item["threadId"])
    if path is None:
        home = provider_runtime_env(getattr(owner.process, "extra_env", None)).get("CODEX_HOME")
        if not home:
            raise ValueError("The current isolated Codex profile is unavailable.")
        from engine.project_layout import chat_tmp_dir
        if not Path(home).is_relative_to(chat_tmp_dir(owner.session.scope["root"], owner.session.scope["chat_id"])):
            raise ValueError("The native checkpoint requires this parent's isolated Codex profile.")
        stamp = str(metadata.get("payload", {}).get("timestamp") or "")
        if not re.match(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}", stamp):
            stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime())
        directory = Path(home) / "sessions" / stamp[:4] / stamp[5:7] / stamp[8:10]
        if directory.resolve() != directory:
            raise ValueError("The isolated native profile cannot follow symlinks.")
        directory.mkdir(parents=True, exist_ok=True)
        path = str(directory / ("rollout-" + stamp[:19].replace(":", "-") + "-" + item["threadId"] + ".jsonl"))
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(rollout)
        paths[item["threadId"]] = path
    owner.offline_rollout_paths = paths
    # Native resume loads only the exact child, without running a model turn.
    # The subsequent native revert and exact-input verification are mandatory.
    context._send(item, "thread/resume", {"threadId": item["threadId"], "path": path,
        "excludeTurns": True}, "offline-resume")


def commit_codex(owner, item):
    if not item.get("offlineToken"):
        return
    entry = generations.find(owner.session.scope, item["agentId"])
    if not entry or (entry.get("offlineCheckpoint") or {}).get("token") != item["offlineToken"]:
        raise ValueError("The offline native checkpoint changed before release.")
    child = owner._child(item["agentId"])
    from engine.subagent_store import save_native
    generation = entry["generation"] + 1
    staged = {**child.snapshot(), "nativeActiveId": child.id, "nativeGeneration": generation,
              "contextUpdating": False, "retiredNativeIds": entry["retiredIds"]}
    save_native(owner.session.scope, staged, child)
    capture_codex_rollouts(owner)
    def activate(value):
        value.update(phase="active", generation=generation)
        value["lastCheckpoint"] = {"token": item["controlId"], "offlineToken": item["offlineToken"], "nativeId": child.id}
        value.pop("offlineCheckpoint", None)
        return value
    generations.update(owner.session.scope, child.id, activate)
    child.native_active_id, child.native_generation = child.id, generation
    child.context_replacement_pending = False
    owner.state["subagents"].emit(session=child, force=True)


def pending(root, parentId):
    from engine.project_layout import CHAT_ID, chat_file
    if not isinstance(parentId, str) or not CHAT_ID.fullmatch(parentId):
        return []
    scope = {"root": str(Path(root).resolve()), "chat_id": parentId}
    journal = generations.load(scope)
    entries = []
    for entry in journal["children"].values():
        item = entry.get("offlineCheckpoint")
        if item is None:
            continue
        child_id = entry.get("childChatId")
        if (not isinstance(child_id, str) or not CHAT_ID.fullmatch(child_id) or not entry.get("logicalId")
                or not isinstance(item, dict) or not isinstance(item.get("token"), str) or not isinstance(item.get("context"), str)):
            raise ValueError("Invalid offline checkpoint.")
        child = private_json(chat_file(Path(scope["root"]), child_id))
        if not _matches_boundary(child, item):
            raise ValueError("An offline child checkpoint was not saved completely. Retry its compaction save before resuming the parent.")
        record = dict(agentId=entry["logicalId"], childChatId=child_id, token=item["token"], context=item["context"])
        record.update({k:item[k] for k in ("configuration","definition") if k in item})
        entries.append(record)
    return entries


def command(**payload):
    try:
        if payload["action"] == "prepare":
            result = prepare(payload["root"], payload["chat"], payload["context"], reason=payload.get("reason", "compaction"))
        elif payload["action"] == "finish":
            result = finish(payload["root"], payload["parentId"], payload["agentId"], payload["token"], payload["committed"])
        else:
            raise ValueError("Unknown offline checkpoint operation.")
    except (ValueError, OSError, KeyError) as error:
        result = {"ok": False, "detail": str(error)}
    return result


def main():
    print(json.dumps(command(**json.load(sys.stdin))))


if __name__ == "__main__":
    main()
