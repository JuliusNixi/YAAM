"""Durable host authority for fresh generations of one logical native child.

This file never calls a provider. Native hooks consult the journal before tools
run; only the owning engine writes identities observed on its native transport.
"""
import copy
import json
import os
from pathlib import Path
import stat

FILE = "native-child-generations.json"
PROVIDERS = {"claude", "qwen", "grok", "antigravity", "openai"}
PENDING = {"pending", "prepared", "failed"}
RECOVERY = "recovery"
OFFLINE = "offline"


def parent_scope(scope):
    if not isinstance(scope, dict) or not scope.get("root") or not scope.get("chat_id"):
        return None
    return {"root": scope["root"], "chat_id": scope.get("subagent_parent_chat_id") or scope["chat_id"]}


def path(scope):
    from engine.project_layout import chat_dir
    parent = parent_scope(scope)
    if parent is None:
        return None
    return chat_dir(Path(parent["root"]), parent["chat_id"]) / FILE


def load(scope):
    target = path(scope)
    empty = {"version": 1, "children": {}}
    if target is None:
        return empty
    if target.resolve() != target:
        raise ValueError("Native generation storage cannot be a symlink.")
    for attempt in range(8):
        try:
            descriptor = os.open(target, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        except FileNotFoundError:
            return empty
        with os.fdopen(descriptor, "r", encoding="utf-8") as stream:
            info = os.fstat(stream.fileno())
            if stat.S_ISREG(info.st_mode) and info.st_nlink == 0:
                # atomic_json replaced this inode after open. Reopen the
                # current private file; never mistake this race for a link.
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError("Native generation storage must be a private regular file.")
            value = json.load(stream)
        observed = target.lstat()
        if stat.S_ISLNK(observed.st_mode):
            raise ValueError("Native generation storage cannot be a symlink.")
        if (info.st_dev, info.st_ino) == (observed.st_dev, observed.st_ino):
            break
    else:
        raise ValueError("Native generation storage changed repeatedly during its read; retry the operation.")
    if (not isinstance(value, dict) or value.get("version") != 1 or not isinstance(value.get("children"), dict)
            or value.get("parentChatId") != parent_scope(scope)["chat_id"]):
        raise ValueError("Invalid native generation journal.")
    if "runtime" in value:
        runtime = value["runtime"]
        if not isinstance(runtime, dict) or type(runtime.get("runtimePid")) is not int or runtime["runtimePid"] <= 0:
            raise ValueError("Invalid native runtime ownership.")
    for key in ("definitions", "codexRollouts"):
        if key in value and not isinstance(value[key], dict):
            raise ValueError("Invalid native child recovery metadata.")
    for ident, child in value["children"].items():
        if (not isinstance(ident, str) or not ident or not isinstance(child, dict) or child.get("logicalId") != ident
                or child.get("provider") not in PROVIDERS
                or not isinstance(child.get("childChatId"), str) or not child["childChatId"]
                or not isinstance(child.get("activeNativeId"), str) or not child["activeNativeId"]
                or type(child.get("generation")) is not int or child["generation"] < 0
                or any(not isinstance(child.get(key), list) or any(not isinstance(v, str) or not v for v in child[key])
                    for key in ("retiredIds", "activeIds"))
                or child.get("phase") not in {"active", RECOVERY, OFFLINE, *PENDING}):
            raise ValueError("Invalid native generation record.")
        if child["phase"] == OFFLINE or "offlineCheckpoint" in child:
            checkpoint = child.get("offlineCheckpoint")
            if (not isinstance(checkpoint, dict)
                    or any(not isinstance(checkpoint.get(key), str) or not checkpoint[key] for key in ("token", "context"))
                    or not (isinstance(checkpoint.get("messageDeletionVersion"), str) and checkpoint["messageDeletionVersion"]
                            or isinstance(checkpoint.get("summary"), str) and type(checkpoint.get("through")) is int and checkpoint["through"] > 0)
                    or not isinstance(checkpoint.get("configuration"), dict)
                    or checkpoint["configuration"].get("provider") != child["provider"]):
                raise ValueError("Invalid offline native checkpoint.")
        if child["phase"] in PENDING:
            tx = child.get("transaction")
            if (not isinstance(tx, dict) or any(not isinstance(tx.get(key), str) or not tx[key]
                    for key in ("token", "nonce", "tool", "prompt", "snapshotHash"))
                    or not isinstance(tx.get("arguments"), dict)
                    or any(not isinstance(tx.get(key), list) or any(not isinstance(v, str) or not v for v in tx[key])
                        for key in ("oldIds", "candidateIds"))):
                raise ValueError("Invalid native generation transaction.")
    return value


def update_journal(scope, callback):
    from engine.chat_access import _locked
    from engine.subagent_store import atomic_json
    parent = parent_scope(scope)
    if parent is None:
        raise ValueError("A private parent scope is required.")
    with _locked(parent["root"], parent["chat_id"]):
        value = load(parent)
        callback(value)
        value["parentChatId"] = parent["chat_id"]
        atomic_json(path(parent), value)
        return copy.deepcopy(value)


def update(scope, identity, callback):
    from engine.chat_access import _locked
    from engine.subagent_store import atomic_json
    parent = parent_scope(scope)
    if parent is None:
        raise ValueError("A private parent scope is required for native replacement.")
    with _locked(parent["root"], parent["chat_id"]):
        value = load(parent)
        result = callback(copy.deepcopy(value["children"].get(identity)))
        if result is None:
            value["children"].pop(identity, None)
        else:
            value["children"][identity] = result
        value["parentChatId"] = parent["chat_id"]
        atomic_json(path(parent), value)
        return copy.deepcopy(result)


def find(scope, identity):
    if not identity:
        return None
    matches = [entry for entry in load(scope)["children"].values()
        if identity in {entry["logicalId"], entry.get("activeNativeId"), *entry.get("activeIds", []),
                        *entry.get("retiredIds", []), *(entry.get("transaction") or {}).get("candidateIds", [])}]
    if len(matches) > 1:
        raise ValueError("Ambiguous native generation identity.")
    return matches[0] if matches else None


def snapshot_for_alias(scope, identity):
    from engine.subagent_scope import load_subagent_scope
    entry = find(scope, identity)
    if entry is None:
        return None
    # Snapshot identity remains the ORIGINAL native/logical identity. Its
    # capabilities and own storage paths are never recalculated from a parent.
    snapshot = load_subagent_scope(scope["root"], entry["childChatId"])
    if snapshot is None or snapshot.get("agentId") != entry["logicalId"]:
        raise ValueError("Native generation creation snapshot is missing or changed.")
    return snapshot


def call(provider, event):
    from engine.file_access_hook import parse
    parsed = parse(provider, event)
    native = event.get("toolCall") or {}
    identity = (event.get("tool_use_id") or event.get("toolUseId") or event.get("tool_call_id")
        or event.get("toolCallId") or native.get("id") or native.get("toolCallId"))
    return parsed.tool, parsed.arguments, str(identity or "")


def expected_call(provider, kind, prompt, token, *, agy_definition=None):
    description = "YAAM checkpoint " + token
    if provider == "antigravity":
        specification = {"TypeName": kind, "Role": description, "Prompt": prompt}
        if "Name" in (agy_definition or {}):
            return "invoke_subagent", specification
        return "invoke_subagent", {"Subagents": [specification], "toolAction": "Saving child context",
            "toolSummary": "YAAM context checkpoint"}
    return {"claude": "Agent", "qwen": "agent", "grok": "spawn_subagent"}[provider], {
        "description": description, "prompt": prompt, "subagent_type": kind,
        "run_in_background": provider != "grok"}


def same_creation(tool, arguments, transaction):
    expected = transaction["arguments"]
    if tool.lower() != transaction["tool"].lower() or not isinstance(arguments, dict):
        return False
    if tool == "invoke_subagent" and "Subagents" in expected:
        # Descriptive labels do not change execution or checkpoint text.
        return (set(arguments) <= {"Subagents", "toolAction", "toolSummary"}
                and arguments.get("Subagents") == expected["Subagents"])
    return arguments == expected


def parent_maintenance(scope, event, *, authorize=False):
    """An exact host maintenance tool, bound to the native caller and step."""
    journal = load(scope)
    reset = journal.get("parentReset")
    if not reset:
        return None
    caller = next((event.get(k) for k in ("agent_id", "agentId", "subagent_id", "conversationId") if event.get(k)), None)
    parent = reset.get("newParentId") or reset["oldParentId"]
    name, arguments, _identity = call("antigravity", event)
    expected = reset.get("maintenance")
    if caller != parent or not isinstance(expected, dict) or name != expected.get("tool") or arguments != expected.get("arguments"):
        return False
    index = event.get("stepIdx")
    if type(index) is not int:
        return False
    key = caller + ":" + str(index)
    if expected.get("callKey") not in (None, key):
        return False
    if authorize:
        def bind(value):
            current = value.get("parentReset")
            if current != reset:
                raise ValueError("The parent maintenance journal changed before native authorization.")
            current["maintenance"]["callKey"] = key
        update_journal(scope, bind)
    return True


def boundary(scope, event, *, authorized_selection=None):
    """Fail closed for retired callers, old resume targets and pending tools."""
    journal = load(scope)
    maintenance = parent_maintenance(scope, event, authorize=True)
    if maintenance is False:
        return "The parent context transaction permits only its exact native maintenance call; all other tools remain paused."
    if not journal["children"]:
        return None
    caller = next((event.get(k) for k in ("agent_id", "agentId", "subagent_id") if event.get(k)), None)
    parent_id = scope.get("native_parent_agent_id")
    is_child = bool(scope.get("subagent_parent_chat_id")) or bool(caller and caller not in ("/root", parent_id))
    if is_child:
        identity = caller or scope.get("subagent_native_id")
        entry = find(scope, identity)
        if entry is not None:
            if identity in entry.get("retiredIds", []):
                return "This native child generation is retired. Use the current YAAM child generation."
            if entry["phase"] in PENDING or entry.get("offlineCheckpoint"):
                return "Native child context replacement is awaiting host commit; checkpoint tools are blocked."
        return None
    pending = [entry for entry in journal["children"].values()
               if entry["phase"] in ({"pending"} if journal.get("parentReset") else PENDING)]
    provider = pending[0]["provider"] if pending else next(iter(journal["children"].values()))["provider"]
    name, arguments, identity = call(provider, event)
    offline = [entry for entry in journal["children"].values() if entry.get("offlineCheckpoint")]
    retired = {ident for entry in journal["children"].values() for ident in entry.get("retiredIds", [])}
    controls = {"sendmessage", "send_message", "agent", "task", "spawn_subagent", "invoke_subagent",
                "taskstop", "stop_task", "terminate_agent", "kill_command_or_subagent", "manage_subagents"}
    if name.lower() in controls:
        targets = [arguments.get(key) for key in ("to", "recipient", "Recipient", "task_id", "agent_id",
            "resume", "resume_from", "subagent_id", "id", "session_id")]
        targets += arguments.get("ConversationIds", []) if isinstance(arguments.get("ConversationIds"), list) else []
        if any(isinstance(target, str) and target in retired for target in targets):
            return "The requested native child generation is retired; it cannot be resumed or messaged."
    if offline and not pending:
        # A newly opened parent first performs a host maintenance turn. AGY
        # may recreate only the exact original private definition; all user
        # work remains behind the durable checkpoint barrier.
        definitions = [entry["offlineCheckpoint"].get("definition") for entry in offline]
        if name == "define_subagent" and arguments in [item for item in definitions if item]:
            return None
        return "Saved child checkpoints must be applied natively before this parent can run tools."
    if not pending:
        return None
    if len(pending) != 1:
        return "Native child context replacement requires recovery before tools can run."
    entry = pending[0]
    transaction = entry.get("transaction") or {}
    if entry["phase"] != "pending" or not same_creation(name, arguments, transaction):
        return "Only the exact native child creation checkpoint is permitted during this context replacement."
    # Exact arguments plus a nonce-bound description are not enough to accept
    # multiple creates. Require the provider's hook identity for idempotence.
    single_use = provider == "antigravity" and not identity
    if single_use:
        # AGY omits the function-call ID. Admit only the first exact native
        # creation, never a second invocation with identical arguments.
        identity = "single-use:" + transaction["nonce"]
    if not identity:
        return "The native provider omitted the creation hook call identity; replacement was not authorized."
    def authorize(current):
        if not current or current["phase"] != "pending" or current["transaction"]["token"] != transaction["token"]:
            raise ValueError("The native replacement transaction changed.")
        tx = current["transaction"]
        if tx.get("authorizedCallId") and (single_use or tx["authorizedCallId"] != identity):
            raise ValueError("A native creation has already been authorized for this replacement.")
        tx["authorizedCallId"] = identity
        tx["authorizationMode"] = "single-use" if single_use else "native-hook-id"
        return current
    update(scope, entry["logicalId"], authorize)
    if authorized_selection is not None:
        # Ordinary creation policy rechecks the exact settings on the
        # journalled invocation, even on a later turn of the parent.
        spec = arguments.get("Subagents", [arguments])[0]
        authorized_selection[""] = {key.lower(): value for key, value in spec.items()
                                     if key.lower() in ("model", "effort")}
    return None
