"""Transactional same-process AGY parent rewind with integral child generations.

The supported import is bounded explicitly, never summarized. All original
histories and creation snapshots are durable before retirement. A post-mutation
failure retains the global journal/tool/queue barrier for recovery.
"""
import copy
import json
from pathlib import Path
import time
import uuid

from engine import native_child_generations as generations
from engine.agy_parent_history import HistoryUnavailable, digest, read_native, read_durable, validate_rows
from engine.agy_subagent_schema import definition_name, scoped_checkpoint
from engine.native_child_replacement import active_native_id, _digest

MAX_CHILD_PROMPT_BYTES = 64 * 1024
MAX_SINGLE_TURN_TRANSACTION_BYTES = 192 * 1024
MAX_TRANSACTION_BYTES = 1024 * 1024
TIMEOUT = 165


def _verify_selection(snapshot, parent, native_model):
    model = snapshot.get("model") or ""
    if native_model == "inherit":
        matches = model in ("inherit", parent.get("model") or "")
    else:
        matches = model == native_model and model in ("flash_lite", "flash", "pro")
    if (not matches or snapshot.get("provider") != "antigravity"
            or (snapshot.get("effort") or "") != (parent.get("effort") or "")):
        raise ValueError("Native recovery requires the child's original provider, model and effort.")


def prepare(owner, item):
    process, scope = owner.process, getattr(owner.session, "scope", None)
    if getattr(process, "transport", None) != "tui":
        raise HistoryUnavailable("parent-transport", "this running stream-json session cannot rewind; restart it explicitly to use the native TUI transport")
    if not scope or not getattr(owner.session, "completed", False):
        raise ValueError("Wait for the scoped native parent to become idle before replacing its context.")
    process._read_receipts()
    parent = owner.state.get("session_id")
    if not parent or parent != process.native_id or process.latest.get(parent, {}).get("fullyIdle") is not True:
        raise ValueError("The current native parent has no confirmed fully idle receipt.")
    existing = generations.load(scope)
    if existing.get("parentReset"):
        raise ValueError("The previous parent context transaction requires recovery; its integral histories remain in the journal.")
    proposed = item.get("checkpointChat")
    if not isinstance(proposed, dict):
        raise ValueError("The complete proposed parent checkpointChat is required before retiring native children.")
    dismissed = proposed.get("dismissedSubagents") or []
    if not isinstance(dismissed, list):
        raise ValueError("The proposed dismissedSubagents must be an array.")
    excluded = {x if isinstance(x, str) else x.get("id") for x in dismissed if isinstance(x, (str, dict))}
    from engine.subagent_scope import find_native_snapshot
    from engine.subagent_store import archived
    from engine.project_layout import chat_dir
    root = chat_dir(scope["root"], scope["chat_id"])
    token = str(item["controlId"])
    unique = {id(c): c for c in owner.state["subagents"].sessions.values()}.values()
    children, retired, captured, omitted = [], [], set(), []
    total = len(item["context"].encode())
    single_turn_bytes = total
    for child in unique:
        native_id = active_native_id(child, "antigravity")
        if native_id not in process.origins or process.origins[native_id].get("parentId") != parent:
            if not getattr(child, "native_terminated", False):
                raise ValueError("A native child lacks its original creation receipt in this runtime.")
            continue
        latest = process.latest.get(native_id) or {}
        if child.status == "running" or latest.get("stage") != "Stop" or latest.get("fullyIdle") is not True:
            raise ValueError("Wait for every native child to become idle before parent replacement.")
        retired.append(native_id); captured.add(native_id)
        if excluded.intersection({child.id, native_id, *child.aliases}) or archived(scope, child.snapshot()):
            from engine.chat_scope import _subagent_conversation_id
            omitted.append({"logicalId": child.id, "nativeId": native_id,
                "childChatId": _subagent_conversation_id(scope["chat_id"], child.id),
                "aliases": sorted({child.id, native_id, *child.aliases})})
            continue
        snapshot = find_native_snapshot(scope, child.id)
        if not snapshot or snapshot.get("agentId") != child.id:
            raise ValueError("The original logical child creation snapshot is unavailable.")
        selected = owner.state.get("provider_identity") or {}
        origin = process.origins[native_id]
        native_model = origin.get("specification", {}).get("Model", "inherit")
        _verify_selection(snapshot, selected, native_model)
        definition = origin.get("definition")
        if not definition or definition_name(definition) != child.type or child.type in ("self", "research"):
            raise ValueError("The child's original private native definition is unavailable.")
        exported = process.prepare_child_history(native_id,
            chat_dir(scope["root"], snapshot["childChatId"]) / "tmp" / (".subagent-agy-history-" + digest((token + child.id).encode()) + ".tmp"), child.id, snapshot)
        size = len(exported.prompt.encode()) + len(json.dumps(definition).encode())
        if "Name" in definition:
            from engine.agy_checkpoint_blocks import capacity
            scoped = scoped_checkpoint(exported.prompt, snapshot, scope["root"])
            capacity(scoped)
            size = len(scoped.encode()) + len(json.dumps(definition).encode())
        else:
            if size > MAX_CHILD_PROMPT_BYTES:
                raise HistoryUnavailable("import-limit", f"integral child import exceeds the explicit {MAX_CHILD_PROMPT_BYTES}-byte supported limit; nothing was retired")
            single_turn_bytes += size
        total += size
        children.append({"logicalId": child.id, "nativeId": native_id, "history": exported.__dict__,
                         "snapshot": snapshot, "definition": definition, "nativeModel": native_model,
                         "logicalRecord": {"parentChatId": scope["chat_id"], **child.snapshot()}})
    unknown = {identity for identity, origin in process.origins.items() if origin.get("parentId") == parent and identity not in process._killed} - captured
    # A committed child-only checkpoint leaves its old native conversation
    # idle in this parent. It must also be retired before rewinding the parent.
    previous = {ident for entry in existing["children"].values() for ident in entry.get("retiredIds", [])}
    for identity in sorted(unknown & previous):
        latest = process.latest.get(identity, {})
        if latest.get("stage") != "Stop" or latest.get("fullyIdle") is not True:
            raise ValueError("Wait for the retired native generation to become idle before parent replacement.")
        retired.append(identity)
        unknown.remove(identity)
    if unknown:
        raise ValueError("A native child is not present in the host registry; no child was retired.")
    if single_turn_bytes > MAX_SINGLE_TURN_TRANSACTION_BYTES:
        raise HistoryUnavailable("import-limit", "parent checkpoint and legacy child imports exceed the single-turn transaction limit")
    if total > MAX_TRANSACTION_BYTES:
        raise HistoryUnavailable("import-limit", f"combined parent and child import exceeds the explicit {MAX_TRANSACTION_BYTES}-byte supported limit; nothing was retired")
    return {"token": token, "phase": "prepared-export", "oldParentId": parent, "newParentId": None,
            "children": children, "excludedChildren": omitted, "retiredIds": retired, "maintenance": None,
            "checkpoint": item["context"], "checkpointChat": copy.deepcopy(proposed), "runtimePid": process.proc.pid, "runtimeStart": owner.context.children._started_at(process.proc.pid), "createdAt": time.time()}


def reopened_message(session):
    """Build only the unsent user turn; a renderer's full prompt is obsolete."""
    payload = session.payload
    source = payload.get("sourceText")
    if not isinstance(source, str) or not source.strip():
        raise ValueError("Parent recovery requires the new sourceText without reconstructed conversation history.")
    from engine.conversation_isolation_mcp import prompt_with_chat_scope
    from engine.chat import prompt_with_kb, prompt_with_chat_contacts
    from engine.chat_task_mcp import current_bridge, prompt_with_chat_tasks, tasks_for_request
    from engine.conversation_language import prompt_with_response_language
    from engine.prompt_media import normalize_prompt_media
    references = [{key: item[key] for key in ("name", "path", "kind") if key in item}
        for item in payload.get("attachments") or [] if isinstance(item, dict)]
    current = "Current user message (JSON):\n\n" + json.dumps({"role": "user", "content": source,
        **({"attachments": references} if references else {})}, ensure_ascii=False)
    message = prompt_with_chat_scope(current, session.scope)
    message = prompt_with_kb(message, payload.get("kb") or [])
    bridge = current_bridge()
    message = prompt_with_chat_tasks(message, bridge.snapshot() if bridge else tasks_for_request(payload, session.scope))
    message = prompt_with_chat_contacts(message, payload.get("chatTargets"), payload.get("chatMentionTargets"))
    return normalize_prompt_media(prompt_with_response_language(message), Path(payload.get("cwd") or Path.cwd()))


def bootstrap(context, initial_message=None):
    """Recover durable children on an ordinary new launch after the old PID died.

    No replacement runtime is launched here. The caller already owns the user's
    new session; its first native input remains behind the saved transaction.
    """
    from engine.native_child_replacement import NativeChildReplacement
    from engine.subagent_scope import find_native_snapshot
    proposal = generations.load(context.owner.session.scope).get("parentReset")
    if not proposal:
        return False
    message = reopened_message(context.owner.session)
    pid = proposal.get("runtimePid")
    if not isinstance(pid, int) or pid <= 0:
        raise ValueError("The interrupted parent transaction has no verifiable runtime owner.")
    if NativeChildReplacement._alive(pid):
        observed = NativeChildReplacement._started_at(pid)
        if not proposal.get("runtimeStart") or not observed or proposal["runtimeStart"] == observed:
            raise ValueError("The previous native parent is still alive; recovery cannot start a second owner.")
    for child in proposal["children"]:
        if digest(read_durable(child["history"]["durable_path"])) != child["history"]["durable_sha256"]:
            raise ValueError("An interrupted parent's original child history changed; recovery remains blocked.")
        if _digest(find_native_snapshot(context.owner.session.scope, child["logicalId"])) != _digest(child["snapshot"]):
            raise ValueError("An interrupted parent's original child scope changed; recovery remains blocked.")
        _verify_selection(child["snapshot"], context.owner.state.get("provider_identity") or {},
                          child.get("nativeModel", "inherit"))
    proposal = copy.deepcopy(proposal)
    proposal["oldParentId"] = proposal.get("newParentId") or proposal["oldParentId"]
    proposal.update(newParentId=None, runtimePid=context.owner.process.proc.pid,
        runtimeStart=NativeChildReplacement._started_at(context.owner.process.proc.pid),
        phase="reopening", maintenance=None)
    def retire_stopped(journal):
        journal["parentReset"] = proposal
        for child in proposal["children"]:
            entry = journal["children"][child["logicalId"]]
            tx = entry.get("transaction") or {}
            entry.update(phase=generations.RECOVERY,
                retiredIds=sorted({*entry["retiredIds"], *entry["activeIds"], *tx.get("oldIds", []), *tx.get("candidateIds", [])}))
            entry.pop("transaction", None)
    generations.update_journal(context.owner.session.scope, retire_stopped)
    context.children.parent_reset_records = {c["logicalId"]: c.get("logicalRecord") for c in proposal["children"] if c.get("logicalRecord")}
    for child in proposal["children"]:
        restored = context.children.restore_for_checkpoint(child["logicalId"])
        if restored is None:
            raise ValueError("The durable logical child could not be restored.")
    item = {"controlId": proposal["token"] + ":reopen", "threadId": proposal["oldParentId"],
        "started": time.monotonic(), "holdUntilCommit": True, "agyParentReplacement": True, "changed": True}
    context.agy_parent = {"item": item, "proposal": proposal, "phase": "checkpoint", "index": 0,
        "preparedChildren": [], "reopenedMessage": message}
    context.targets.add(proposal["oldParentId"])
    context._lock(proposal["oldParentId"], True)
    context.owner.process.begin_reopened_checkpoint(proposal["token"], proposal["checkpoint"], proposal["oldParentId"])
    return True


def start(context, item, proposal):
    if getattr(context, "agy_parent", None):
        raise ValueError("An Antigravity parent context transaction is already active.")
    state = {"item": {**item, "threadId": proposal["oldParentId"], "started": time.monotonic(),
              "holdUntilCommit": True, "agyParentReplacement": True, "changed": False},
             "proposal": proposal, "phase": "retiring", "index": 0, "preparedChildren": []}
    def begin(journal):
        if journal.get("parentReset"):
            raise ValueError("A previous parent transaction still owns its durable history.")
        journal["parentReset"] = proposal
        for child in proposal["children"]:
            logical = context.owner._child(child["logicalId"])
            journal["children"].setdefault(child["logicalId"], {
                "logicalId": child["logicalId"], "childChatId": child["snapshot"]["childChatId"],
                "provider": "antigravity", "phase": "active", "generation": 0,
                "activeNativeId": child["nativeId"], "activeIds": sorted({logical.id, *logical.aliases, child["nativeId"]}),
                "retiredIds": []})
    generations.update_journal(context.owner.session.scope, begin)
    context.agy_parent = state
    context.owner.state["agy_parent_retiring_ids"] = set(proposal["retiredIds"])
    context.targets.add(proposal["oldParentId"])
    context._lock(proposal["oldParentId"], True)
    _retire_next(context)


def _retire_next(context):
    state = context.agy_parent
    remaining = [identity for identity in state["proposal"]["retiredIds"] if identity not in context.owner.process._killed]
    if remaining:
        state["phase"] = "retiring"
        arguments = {"Action": "kill", "ConversationIds": remaining[:1]}
        origin = getattr(context.owner.process, "origins", {}).get(remaining[0], {})
        if "Name" not in (origin.get("definition") or {}):
            arguments.update(toolAction="Retiring original child executions", toolSummary="Parent context transaction")
        _maintenance(context, "manage_subagents", arguments)
    else:
        _rewind(context)


def _journal(context, **changes):
    def mutate(journal):
        current = journal.get("parentReset")
        if not current or current["token"] != context.agy_parent["proposal"]["token"]:
            raise ValueError("The parent context transaction changed.")
        current.update(changes)
    generations.update_journal(context.owner.session.scope, mutate)
    context.agy_parent["proposal"].update(changes)


def _maintenance(context, tool, arguments):
    state = context.agy_parent
    _journal(context, maintenance={"tool": tool, "arguments": arguments, "callKey": None})
    state["awaitingRoot"] = True
    state["item"]["changed"] = True
    context.owner.session.completed = False
    context.owner.process.send({"event": "user", "message": {"content":
        "[YAAM native parent context maintenance]\n" + json.dumps({"nativeCreation": {"tool": tool, "arguments": arguments}}, ensure_ascii=False)
        + "\nCall exactly this native tool once with these exact arguments, then end this maintenance turn. Do not run other tools."}})


def _rewind(context):
    state = context.agy_parent
    state["phase"] = "checkpoint"
    _journal(context, phase="rewinding", maintenance=None)
    context.owner.process.begin_parent_reset(state["proposal"]["token"], state["proposal"]["checkpoint"], state["proposal"]["retiredIds"])
    state["item"]["changed"] = True


def fail(context, detail, control_id=None):
    state = getattr(context, "agy_parent", None)
    if not state:
        return
    if state["phase"] != "failed":
        state["resumePhase"] = state["phase"]
        state["phase"] = "failed"
    try:
        _journal(context, phase="failed", resumePhase=state["resumePhase"], error=str(detail))
    except OSError:
        # The existing durable parentReset still denies every ordinary tool.
        # Preserve the in-memory barrier even if the error itself cannot save.
        pass
    reply = {**state["item"], **({"controlId": control_id} if control_id else {})}
    context._reply(reply, ok=False, contextChanged=True, recoveryRequired=True, detail=str(detail))


def retry(context, item):
    """Resume the same live transaction from its durable originals, never old IDs."""
    state = context.agy_parent
    if state["phase"] != "failed":
        raise ValueError("The native parent context transaction is still pending commit or native completion.")
    saved = generations.load(context.owner.session.scope).get("parentReset")
    if not saved or saved.get("token") != state["proposal"]["token"]:
        raise ValueError("The durable native parent transaction changed; recovery remains blocked.")
    if item["context"] != saved["checkpoint"] or item.get("checkpointChat") != saved["checkpointChat"]:
        raise ValueError("Retry the exact saved parent checkpoint; its child histories must not change during recovery.")
    process = context.owner.process
    if process.proc.pid != saved["runtimePid"] or process._turn is not None or state.get("awaitingRoot"):
        raise ValueError("Wait for this transaction's native parent turn to finish before retrying.")
    from engine.subagent_scope import find_native_snapshot
    for child in saved["children"]:
        if digest(read_durable(child["history"]["durable_path"])) != child["history"]["durable_sha256"]:
            raise ValueError("An integral durable child history changed; recovery remains blocked.")
        if _digest(find_native_snapshot(context.owner.session.scope, child["logicalId"])) != _digest(child["snapshot"]):
            raise ValueError("A child's original creation snapshot changed; recovery remains blocked.")
    context.prepared.pop(state["item"]["controlId"], None)
    state["item"].update(controlId=item["controlId"], started=time.monotonic())
    state["phase"] = state["resumePhase"]
    _journal(context, phase=state["phase"], error=None)
    if state["phase"] == "prepared":
        _prepared(context)
    elif state["phase"] == "retiring":
        _retire_next(context)
    elif state["phase"] == "checkpoint":
        if process._reset and process._reset.get("phase") == "prepared":
            process.acknowledge_parent_checkpoint(saved["token"])
            state["phase"] = "definitions"
        elif process._reset:
            raise ValueError("Native rewind has no confirmed checkpoint boundary; this transaction remains blocked.")
        else:
            _rewind(context)
    elif state["phase"] == "definition-wait":
        child = saved["children"][state["index"]]
        if process.definitions.get((process.native_id, definition_name(child["definition"]))) == child["definition"]:
            state["phase"] = "creating"
        else:
            state["phase"] = "definitions"
    elif state["phase"] == "child-wait":
        current = context.children.current
        if not current or current["phase"] != "failed":
            raise ValueError("The child restoration still requires its native terminal receipt.")
        state["phase"] = "creating"
    context.owner.session.completed = True


def _prepared(context):
    state = context.agy_parent
    state["phase"] = "prepared"
    _journal(context, phase="prepared", maintenance=None)
    context._reply(state["item"], ok=True, accepted=True, native=True, contextReplaced=True,
        threadId=state["proposal"]["newParentId"], previousThreadId=state["proposal"]["oldParentId"])


def consume(context, event):
    state = getattr(context, "agy_parent", None)
    if not state:
        return False
    owner, process = context.owner, context.owner.process
    try:
        if event.get("event") == "yaam_parent_context":
            if event.get("controlId") != state["proposal"]["token"]:
                raise ValueError("An unrelated parent checkpoint receipt arrived.")
            if event.get("phase") == "error":
                fail(context, event.get("detail") or "Native parent rewind failed.")
            elif event.get("phase") == "new_parent":
                from engine.chat_isolation import replace_native_parent_identity
                previous, new = event["previousId"], event["conversation_id"]
                if previous != state["proposal"]["oldParentId"] or new == previous:
                    raise ValueError("The native parent identity handoff is invalid.")
                if "reopenedMessage" in state:
                    from engine.chat_isolation import bind_native_parent_identity
                    bind_native_parent_identity(new)
                else:
                    replace_native_parent_identity(previous, new)
                owner.state.setdefault("retired_parent_ids", set()).add(previous)
                owner.state["session_id"] = new
                context.targets.add(new); context._lock(new, True)
                _journal(context, newParentId=new)
            elif event.get("phase") == "checkpoint_ready":
                process.acknowledge_parent_checkpoint(state["proposal"]["token"])
                owner.session.completed = True
                state["phase"] = "definitions"
                _journal(context, phase="restoring", maintenance=None)
            return True
        body = event.get("result") or event.get("step_update") or {}
        identity = body.get("conversation_id")
        if identity in {state["proposal"]["oldParentId"], state["proposal"].get("newParentId")}:
            # Native child metadata must still enter the existing host generation
            # correlator; parent maintenance text and tools remain private.
            if body.get("subagent_info"):
                from engine.antigravity import apply_event
                from engine.stream import Transcript
                apply_event(Transcript(writer=lambda _: None), event, owner.state, str(process.cwd), process.extra_env)
            if event.get("event") == "result":
                if body.get("status") != "SUCCESS":
                    raise ValueError(body.get("error") or "Native maintenance failed.")
                owner.session.completed = True
                state["awaitingRoot"] = False
                if state["phase"] == "retiring":
                    targets = (state["proposal"].get("maintenance") or {}).get("arguments", {}).get("ConversationIds", [])
                    if any(target not in process._killed for target in targets):
                        raise ValueError("No matching native retirement receipt for the requested child.")
                _journal(context, maintenance=None)
                if state["phase"] == "retiring": _retire_next(context)
                elif state["phase"] == "definition-wait": state["phase"] = "creating"
            return True
        return identity in state["proposal"]["retiredIds"]
    except (ValueError, OSError, EOFError) as error:
        fail(context, str(error))
        return True


def child_reply(context, item, result):
    state = context.agy_parent
    if not result.get("contextReplaced"):
        fail(context, result.get("detail") or "A native child restoration failed.")
        return
    child_state = context.children.current
    entry = context.children._entry()
    native_id = entry["transaction"]["newNativeId"]
    process = context.owner.process
    _path, _raw, rows = read_native(process._home, native_id)
    validate_rows(rows)
    origin = process.origins.get(native_id) or {}
    if origin.get("specification", {}).get("Prompt") != entry["transaction"]["prompt"]:
        raise ValueError("The native child did not receive its complete integral checkpoint.")
    state["preparedChildren"].append(child_state)
    context.children.current = None
    state["index"] += 1
    state["phase"] = "definitions"


def pump(context):
    state = getattr(context, "agy_parent", None)
    if not state or state["phase"] in ("failed", "prepared"):
        return
    try:
        if time.monotonic() - state["item"]["started"] > TIMEOUT:
            raise ValueError("The native parent/children context transaction timed out; its original histories remain durable.")
        if state["phase"] == "definitions":
            if state["index"] == len(state["proposal"]["children"]):
                if "reopenedMessage" in state:
                    state["phase"] = "prepared"
                    _journal(context, phase="prepared", maintenance=None)
                    context.prepared[state["item"]["controlId"]] = state["item"]
                    context.owner.session.event({"type": "context_recovery_prepared", "result": {
                        "ok": True, "contextReplaced": True, "native": True,
                        "contextToken": state["item"]["controlId"], "journalToken": state["proposal"]["token"],
                        "threadId": state["proposal"]["newParentId"], "previousThreadId": state["proposal"]["oldParentId"],
                        "checkpoint": state["proposal"]["checkpoint"], "checkpointChat": state["proposal"]["checkpointChat"]}})
                else:
                    _prepared(context)
                return
            child = state["proposal"]["children"][state["index"]]
            state["phase"] = "definition-wait"
            _maintenance(context, "define_subagent", child["definition"])
        elif state["phase"] == "creating":
            child = state["proposal"]["children"][state["index"]]
            state["phase"] = "child-wait"
            context.children.start({"controlId": state["item"]["controlId"] + ":" + str(state["index"]),
                "reason": "parent-reset", "agentId": child["logicalId"], "context": child["history"]["prompt"],
                "parentResetToken": state["proposal"]["token"]})
    except (ValueError, OSError, EOFError) as error:
        fail(context, str(error))


def release(context, item):
    state = context.agy_parent
    if not state or state["phase"] != "prepared" or item.get("contextToken") != state["item"]["controlId"]:
        raise ValueError("Unknown prepared Antigravity parent checkpoint.")
    if item["operation"] == "abort":
        fail(context, "The host could not save the parent checkpoint.", item.get("controlId"))
        return False
    activations = []
    context.children.batch_activations = activations
    try:
        for child_state in state["preparedChildren"]:
            context.children.current = child_state
            context.children.commit({"contextToken": child_state["item"]["controlId"]})
        def activate_all(journal):
            for identity, callback in activations:
                journal["children"][identity] = callback(journal["children"][identity])
            for child in state["proposal"].get("excludedChildren", []):
                entry = journal["children"].setdefault(child["logicalId"], {
                    "logicalId": child["logicalId"], "childChatId": child["childChatId"],
                    "provider": "antigravity", "generation": 0, "activeNativeId": child["nativeId"],
                    "activeIds": [], "retiredIds": [], "phase": "active"})
                entry.update(phase="active", activeIds=[], retiredIds=sorted({*entry["retiredIds"],
                    *entry["activeIds"], *child["aliases"], child["nativeId"]}))
                entry.pop("transaction", None)
            journal.pop("parentReset", None)
        process = context.owner.process
        process.validate_parent_release(state["proposal"]["token"])
        generations.update_journal(context.owner.session.scope, activate_all)
        process.release_parent_reset(state["proposal"]["token"])
        for child in state["proposal"]["children"]:
            try:
                Path(child["history"]["durable_path"]).unlink(missing_ok=True)
            except OSError:
                pass  # Still private within this child's deletable subchat.
        context.owner.state.pop("agy_parent_retiring_ids", None)
        for identity in list(context.targets):
            context.targets.discard(identity); context._lock(identity, False)
        context.agy_parent = None
        if "reopenedMessage" in state:
            from engine.subagent_name_mcp import current_bridge
            session = context.owner.session
            message = state["reopenedMessage"]
            bridge = current_bridge() or getattr(context.owner.state.get("subagents"), "name_bridge", None)
            if bridge is not None:
                # Rebuild the held user turn and review inventory from the committed generations.
                bridge.deferred_request = None
                message = bridge.prepare_request(message, session.payload, include_inventory=True)
            session.completed = False
            process.send({"event": "user", "message": {"content": message}})
        return True
    except (ValueError, OSError) as error:
        fail(context, str(error), item.get("controlId"))
        return False
    finally:
        del context.children.batch_activations
