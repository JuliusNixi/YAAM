"""Host-owned, immutable-at-birth permissions for one direct subagent.

The snapshot contains capabilities, never the parent's transcript. Later
parent turns do not affect it. Later selections and tags addressed to the
child acquire capabilities only through the direct parent's delegation.
"""
import copy
import json
from pathlib import Path
import time

SNAPSHOT_FILE = "subagent-scope.json"
_LISTS = ("read_chat_ids", "message_chat_ids", "read_paths", "attachment_paths", "attachment_dirs",
          "external_files", "external_dirs", "external_read_dirs",
          "knowledge_base_paths", "knowledge_base_dirs", "inherited_owned_paths", "mail_paths")

CHILD_RULES = (
    "[YAAM subagent boundary] You are a direct child. Never create subagents. "
    "Use only your assigned task and the context supplied at creation or explicitly "
    "sent to you later. Never read your parent's conversation or discover sibling "
    "or global chats. Other chats require an explicit @ authorization from your "
    "parent or the user in your own conversation, within permissions held by the parent. Do not send messages to your "
    "parent: report results or missing information in your ordinary output and "
    "wait; YAAM notifies the parent. Only your parent can mark you completed. "
    "Provider, model, effort, permission mode and MCP selections are inherited. "
    "Your inherited file and knowledge-base grants are a static creation snapshot; "
    "later parent attachments are unavailable unless explicitly delegated. "
    "Never ask the user for more file/chat/tool access, including native approvals or MCP elicitation. "
    "Write 'Necessito di xxx...' in ordinary output and enter waiting; YAAM notifies your parent. "
    "The parent may instruct you, explicitly delegate permissions it already holds, or ask the user "
    "and then delegate. You cannot elevate your own permissions. "
    "For a requested date/time and delay, call get_current_time and wait_seconds yourself on "
    "YAAM_conversation_isolation_sys; await the terminal delay result before the updated time. "
    "If asked to write a date before and after a wait, print the first returned date in ordinary "
    "chat text before calling wait_seconds, and print the second after its terminal result. "
    "A tool result alone or a retrospective summary does not replace the first writing step. "
    "Use ordinary chat output unless a file is explicitly requested. "
)


def snapshot_path(root, child_id):
    from engine.chat_scope import _chat_id
    if not _chat_id(child_id):
        raise ValueError("Invalid subagent conversation ID.")
    from engine.chat_rewind_permissions import permission_file
    return permission_file(root, child_id, SNAPSHOT_FILE)


def _inside(path, folder):
    path, folder = Path(path), Path(folder)
    return path == folder or folder in path.parents


def capture_subagent_scope(parent_scope, agent_id, *, provider="", model="", effort="",
                           permission_mode=None, mcp_servers=None):
    """Capture trusted host state once, before the native child starts working."""
    from engine.chat_access import effective_scope, load_created
    from engine.chat_scope import _subagent_conversation_id, _scoped_dirs, _transcript_path
    from engine.project_layout import chat_dir
    if not isinstance(parent_scope, dict) or parent_scope.get("subagent_parent_chat_id"):
        raise ValueError("A subagent cannot create another subagent.")
    parent = effective_scope(parent_scope)
    configuration = parent.get("subagent_parent_configuration") or {}
    provider = provider or configuration.get("provider") or ""
    model = model or configuration.get("model") or ""
    effort = effort or configuration.get("effort") or ""
    permission_mode = permission_mode if permission_mode is not None else configuration.get("permissionMode")
    parent_id, root = parent["chat_id"], Path(parent["root"])
    child_id = _subagent_conversation_id(parent_id, agent_id)
    if child_id is None:
        raise ValueError("Use the exact native subagent ID.")
    excluded_ids = {parent_id, *parent.get("subagent_continuation_chat_ids", [])}
    excluded_folders = [chat_dir(root, identity) for identity in excluded_ids]
    excluded_transcripts = {str(_transcript_path(root, identity)) for identity in excluded_ids}

    def transferable(path):
        return (str(path) not in excluded_transcripts
                and not any(_inside(path, folder) for folder in excluded_folders))

    scope = {key: copy.deepcopy(parent.get(key, [])) for key in _LISTS}
    scope["read_chat_ids"] = sorted({child_id, *(value for value in parent.get("read_chat_ids", [])
                                               if value not in excluded_ids and not value.startswith("subchat-"))})
    for key in _LISTS:
        if key not in ("read_chat_ids", "message_chat_ids"):
            scope[key] = [value for value in scope[key] if transferable(value)]
    scope["message_chat_ids"] = sorted(set(parent.get("message_chat_ids", [])) - excluded_ids
                                       - {value for value in parent.get("message_chat_ids", []) if value.startswith("subchat-")})
    scope["tool_grants"] = copy.deepcopy(parent.get("tool_grants"))
    from engine.kb import mcps_from_kb_refs
    scope["mcp_servers"] = mcps_from_kb_refs([*parent.get("mcp_servers", []), *(mcp_servers or [])])
    scope["inherited_approved"] = [copy.deepcopy(item) for item in parent.get("approved", [])
                                   if transferable(item["path"])]
    from engine.file_access import _forms
    scope["inherited_owned_paths"] = [value for value in load_created(root, parent_id)
                                      if transferable(value) and _forms(value)]
    granted_keys = {path for key in _LISTS if key not in ("read_chat_ids", "message_chat_ids") for path in scope[key]}
    granted_keys.update(item["path"] for item in scope["inherited_approved"])
    for identity in scope["message_chat_ids"]:
        granted_keys.update(("message:" + identity, "tag:" + identity))
    granted_keys.update("chat:" + identity for identity in scope["read_chat_ids"])
    output, tmp, media = _scoped_dirs(root, child_id)
    scope.update(root=str(root), chat_id=child_id, subagent_parent_chat_id=parent_id,
                 subagent_native_id=agent_id, subagent_scope_snapshot=True,
                 subagent_policy_version=1, enforce_native_subagent_scope=True,
                 write_dirs=[str(output), str(tmp)], output_dir=str(output),
                 temp_dir=str(tmp), media_dir=str(media),
                 granted_at={k: v for k, v in parent.get("granted_at", {}).items() if k in granted_keys})
    return {"version": 1, "parentChatId": parent_id, "agentId": agent_id, "childChatId": child_id,
            "createdAt": time.time(), "provider": provider, "model": model, "effort": effort,
            "permissionMode": copy.deepcopy(permission_mode), "mcpServers": copy.deepcopy(scope["mcp_servers"]), "scope": scope}


def load_subagent_scope(root, child_id):
    """Read an exact host snapshot; malformed identities never authorize anything."""
    from engine.chat_scope import _subagent_conversation_id
    from engine.chat_rewind_permissions import permission_generation, require_generation
    generation = permission_generation(root, child_id)
    path = snapshot_path(root, child_id)
    try:
        if path.resolve() != path or not path.is_file():
            return None
        value = json.loads(path.read_text(encoding="utf-8"))
        scope = value.get("scope")
        if (not isinstance(scope, dict) or value.get("version") != 1
                or value.get("childChatId") != child_id
                or _subagent_conversation_id(value.get("parentChatId"), value.get("agentId")) != child_id
                or scope.get("chat_id") != child_id or scope.get("root") != str(Path(root).resolve())
                or scope.get("subagent_parent_chat_id") != value.get("parentChatId")):
            return None
        if isinstance(scope.get("write_dirs"), list):
            scope["write_dirs"] = [p for p in scope["write_dirs"] if p != scope.get("media_dir")]
        if generation or "permission_generation" in scope:
            scope["permission_generation"] = generation
        require_generation(root, child_id, generation)
        return value
    except (OSError, ValueError, TypeError, AttributeError):
        return None


def persist_subagent_scope(root, child_id, snapshot):
    """Persist a creation snapshot exactly once. Never overwrite it on a later turn."""
    from engine.chat_access import _locked
    from engine.chat_scope import _subagent_conversation_id
    if (snapshot.get("childChatId") != child_id or snapshot.get("scope", {}).get("root") != str(Path(root).resolve())
            or _subagent_conversation_id(snapshot.get("parentChatId"), snapshot.get("agentId")) != child_id):
        raise ValueError("The subagent snapshot identity does not match.")
    from engine.chat_catalog import live_child_write
    with live_child_write(root, snapshot["parentChatId"], child_id), _locked(root, child_id):
        existing = load_subagent_scope(root, child_id)
        if existing:
            return existing
        path = snapshot_path(root, child_id)
        if path.exists() or path.is_symlink():
            raise ValueError("The existing subagent snapshot is invalid.")
        _save(path, snapshot)
    return copy.deepcopy(snapshot)


def _save(path, value):
    if path.resolve() != path:
        raise ValueError("Subagent scope storage cannot be a symbolic link.")
    path.parent.mkdir(parents=True, exist_ok=True)
    from engine.storage_io import atomic_json
    atomic_json(path, value, ensure_ascii=False)


def merge_snapshot_scope(scope):
    """Refresh capabilities from the host record, including explicit delegations."""
    from engine.chat_scope import _transcript_path
    result = copy.deepcopy(scope)
    snapshot = load_subagent_scope(scope["root"], scope["chat_id"])
    inherited = snapshot["scope"] if snapshot else {}
    for key in _LISTS:
        result[key] = list(inherited.get(key, []))
    result["read_chat_ids"] = sorted({scope["chat_id"], *result["read_chat_ids"]})
    own_path = _transcript_path(Path(scope["root"]), scope["chat_id"])
    if own_path:
        result["read_paths"] = sorted({str(own_path), *result["read_paths"]})
    grants = {item["path"]: item for item in inherited.get("inherited_approved", [])}
    result["inherited_approved"] = list(grants.values())
    result["granted_at"] = dict(inherited.get("granted_at", {}))
    result["mcp_servers"] = list(inherited.get("mcp_servers", (snapshot or {}).get("mcpServers", [])))
    result["tool_grants"] = copy.deepcopy(inherited.get("tool_grants")) if snapshot else []
    if not snapshot:
        return result
    result["subagent_parent_chat_id"] = snapshot["parentChatId"]
    result["subagent_native_id"] = snapshot["agentId"]
    result["subagent_scope_snapshot"] = True
    result["subagent_configuration"] = {key: copy.deepcopy(snapshot.get(key)) for key in
                                         ("provider", "model", "effort", "permissionMode", "mcpServers")}
    return result


def delegate_subagent_access(parent_scope, child_id, paths=(), chat_ids=(), *, access="read",
                            chat_access="read", mcp_servers=(), tools=(), message_only_ids=(),
                            expected_child_generation=None):
    """A parent explicitly gives selected existing capabilities to its own child.

    Path delegation never elevates access. Chat delegation is explicit (the
    caller obtained an @ reference) and does not expose the parent's transcript.
    """
    from engine.chat_access import LEVELS, effective_scope, _locked, load_created
    from engine.chat_scope import _transcript_path, _existing_scoped_files, _provider_private_path
    from engine.file_access import Policy, canonical
    if access not in LEVELS:
        raise ValueError("Use access read, create, write or delete.")
    if chat_access not in ("read", "message"):
        raise ValueError("Use chat_access read or message.")
    if any(not isinstance(items, (list, tuple)) for items in (paths, chat_ids, mcp_servers, tools, message_only_ids)):
        raise ValueError("Delegations must be lists.")
    parent = effective_scope(parent_scope)
    if parent.get("subagent_parent_chat_id"):
        raise ValueError("A subagent cannot delegate permissions to another agent.")
    from engine.chat_rewind_permissions import permission_generation, require_generation
    if expected_child_generation is None:
        expected_child_generation = permission_generation(parent["root"], child_id)
    if child_id == parent["chat_id"]:
        raise ValueError("Choose a direct subagent of this parent.")
    policy = Policy(parent, load_created(parent["root"], parent["chat_id"]))
    normalized = []
    for value in paths:
        if not isinstance(value, str) or not Path(value).is_absolute() or "\0" in value:
            raise ValueError("Use absolute paths.")
        path = canonical(value)
        allowed = policy.can_read(path)
        if Path(path).is_dir():
            # Listing '/' or the project root is not a recursive file grant.
            allowed = allowed and (policy._own(path) or policy._created(path) or policy._folder(path)
                or policy._tree(path, policy.knowledge) or policy._tree(path, policy.approved["read"]) or policy._tagged(path))
        if access == "create":
            allowed = allowed and policy.is_external_folder(path) and policy.can_create(path)
        if access in ("write", "delete"):
            allowed = allowed and policy.can_modify(path)
        if access == "delete":
            allowed = allowed and policy.can_delete(path)
        # Conversation content uses explicit chat_ids, never a directory grant.
        from engine.project_layout import chat_dir
        if _inside(path, chat_dir(parent["root"], parent["chat_id"])):
            parts = Path(path).relative_to(chat_dir(parent["root"], parent["chat_id"])).parts
            allowed = allowed and bool(parts) and parts[0] in ("output", "tmp", "media")
        if not allowed or _provider_private_path(path, parent["root"]):
            raise ValueError("The parent cannot delegate access it does not hold: " + str(value))
        normalized.append(path)
    chat_grants = [(identity, chat_access) for identity in chat_ids]
    chat_grants.extend((identity, "message") for identity in message_only_ids)
    for identity, level in chat_grants:
        held = parent.get("read_chat_ids", []) if level == "read" else parent.get("message_chat_ids", [])
        if (not isinstance(identity, str) or identity == parent["chat_id"] or identity.startswith("subchat-")
                or identity not in held):
            raise ValueError("Only an explicitly authorized chat may be delegated.")
    from engine.kb import canonicalize_mcp, mcps_from_kb_refs
    held_mcps = mcps_from_kb_refs(parent.get("mcp_servers", []))
    selected_mcps = []
    for item in mcp_servers:
        selected = canonicalize_mcp(item) if isinstance(item, dict) else None
        if not selected or selected not in held_mcps:
            raise ValueError("The parent cannot delegate an MCP tool it does not hold.")
        selected_mcps.append(selected)
    if any(not isinstance(tool, str) or not tool or tool not in (parent.get("tool_grants") or []) for tool in tools):
        raise ValueError("The parent cannot delegate a tool it does not hold.")
    with _locked(parent["root"], parent["chat_id"]), _locked(parent["root"], child_id):
        from engine.chat_rewind_permissions import exclusions
        if child_id in exclusions(parent["root"], parent["chat_id"]).get("children", ()):
            raise ValueError("This subagent belongs to a discarded turn.")
        require_generation(parent["root"], parent["chat_id"], parent.get("permission_generation", ""))
        require_generation(parent["root"], child_id, expected_child_generation)
        snapshot = load_subagent_scope(parent["root"], child_id)
        if not snapshot or snapshot["parentChatId"] != parent["chat_id"]:
            raise ValueError("Choose a direct subagent of this parent.")
        from engine.subagent_store import archived
        if archived(parent, {"id": snapshot["agentId"], "continuationId": child_id}):
            raise ValueError("Archived subagents cannot receive delegated access.")
        child = snapshot["scope"]
        grants = {item["path"]: item for item in child.get("inherited_approved", [])}
        current = effective_scope(child) if normalized else {}
        active_grants = {item["path"] for item in current.get("approved", [])}
        for key in ("attachment_dirs", "external_dirs", "inherited_owned_paths"):
            child[key] = [p for p in child.get(key, []) if p not in normalized or p in current.get(key, [])]
        for path in normalized:
            # A new read grant must not restore a previously revoked write.
            previous = grants[path]["access"] if path in active_grants else "read"
            grants[path] = {"path": path, "access": max((previous, access), key=LEVELS.index)}
            child.setdefault("granted_at", {})[path] = time.time()
            if policy._tree(path, policy.knowledge) or path in parent.get("knowledge_base_paths", []):
                field = "knowledge_base_dirs" if Path(path).is_dir() else "knowledge_base_paths"
                child[field] = sorted({*child.get(field, []), path})
                if field == "knowledge_base_paths":
                    child["read_paths"] = sorted({*child.get("read_paths", []), path})
            elif _inside(path, policy.kb) or _inside(path, policy.codebase):
                # Preserve the user's selection separately from the permission level.
                field = "external_dirs" if Path(path).is_dir() else "external_files"
                child[field] = sorted({*child.get(field, []), path})
        child["inherited_approved"] = list(grants.values())
        for identity, level in chat_grants:
            child["message_chat_ids"] = sorted({*child.get("message_chat_ids", []), identity})
            child.setdefault("granted_at", {})["message:" + identity] = time.time()
            if level == "read":
                child["read_chat_ids"] = sorted({*child.get("read_chat_ids", []), identity})
                child["read_paths"] = sorted({*child.get("read_paths", []),
                                              str(_transcript_path(Path(parent["root"]), identity)),
                                              *_existing_scoped_files(Path(parent["root"]), identity)})
                child.setdefault("granted_at", {})["chat:" + identity] = time.time()
        child["mcp_servers"] = mcps_from_kb_refs([*child.get("mcp_servers", snapshot.get("mcpServers", [])), *selected_mcps])
        if tools:
            child["tool_grants"] = sorted(set(child.get("tool_grants") or []) | set(tools))
        _save(snapshot_path(parent["root"], child_id), snapshot)
    return snapshot


def native_hook_event(event, provider=None, scope=None):
    """Normalize only host envelope metadata from documented provider hooks."""
    event = dict(event)
    if provider == "grok" and event.get("subagentType", event.get("subagent_type")) is not None:
        identity = event.get("sessionId", event.get("session_id"))
        if not isinstance(identity, str) or not identity:
            raise ValueError("The Grok child hook has no native session identity.")
        if any(event.get(key) not in (None, identity) for key in ("agent_id", "agentId", "subagent_id")):
            raise ValueError("The native hook caller identity is invalid or ambiguous.")
        event["agent_id"] = identity
    if provider == "antigravity" and "conversationId" in event:
        identity = event.get("conversationId")
        if not isinstance(identity, str) or not identity or not (scope or {}).get("native_parent_agent_id"):
            raise ValueError("The Antigravity hook caller cannot be resolved before its native parent init.")
        if any(event.get(key) not in (None, identity) for key in ("agent_id", "agentId", "subagent_id")):
            raise ValueError("The native hook caller identity is invalid or ambiguous.")
        event["agent_id"] = identity
    return event


def native_child_scope(scope, event):
    """Route a native child's hook to its own snapshot, never to the parent's.

    Providers which share a hook must identify the calling child. Unknown
    child identities fail closed until the host has captured their snapshot.
    """
    from engine.chat_scope import _subagent_conversation_id
    identities = [event[key] for key in ("agent_id", "agentId", "subagent_id") if key in event and event[key] is not None]
    if any(not isinstance(value, str) or not value.strip() for value in identities) or len(set(identities)) > 1:
        raise ValueError("The native hook caller identity is invalid or ambiguous.")
    identity = identities[0] if identities else None
    if scope.get("subagent_parent_chat_id"):
        if identity and identity not in ("/root", scope.get("subagent_native_id"), scope.get("native_parent_agent_id")):
            raise ValueError("A child-scoped launch cannot route another native agent.")
        return scope
    if identity in ("/root", scope.get("native_parent_agent_id")):
        return scope
    if not identity:
        return scope
    from engine.native_child_generations import find as generation_for
    generation = generation_for(scope, identity)
    if generation and identity in generation.get("retiredIds", []):
        raise ValueError("This native child generation is retired.")
    snapshot = find_native_snapshot(scope, identity)
    if not snapshot:
        raise ValueError("The native child has no isolated creation snapshot yet.")
    if snapshot.get("execution") == "managed":
        raise ValueError("This managed child can act only on its own engine connection.")
    from engine.chat_scope import build_chat_scope
    result = build_chat_scope({"conversationId": snapshot["childChatId"]}, scope["root"])
    if generation and generation.get("phase") == "active":
        result["subagent_native_id"] = generation["activeNativeId"]
        if isinstance(result.get("derived_scope"), dict):
            result["derived_scope"]["subagent_native_id"] = generation["activeNativeId"]
    result["native_parent_bridge"] = True
    if isinstance(result.get("derived_scope"), dict):
        result["derived_scope"]["native_parent_bridge"] = True
    return result


def native_context_checkpoint_boundary(scope, event, *, authorized_selection=None):
    """Tool denial during a host-owned native context checkpoint.

    Identity comes from the provider envelope. Arguments (including task IDs)
    cannot select or escape a checkpoint. Resolve known aliases through the
    same verified snapshot index used by normal child routing.
    """
    from engine.native_child_generations import boundary
    generation_boundary = boundary(scope, event, authorized_selection=authorized_selection)
    if generation_boundary:
        return generation_boundary
    from engine.native_child_generations import parent_maintenance
    if parent_maintenance(scope, event) is True:
        return None
    locked = scope.get("native_context_locked_ids")
    if not isinstance(locked, list) or not locked:
        return None
    if "/root" in locked and not any(event.get(key) not in (None, "", "/root")
            for key in ("agent_id", "agentId", "subagent_id")):
        return "Native context checkpoints cannot use tools."
    identities = {event[key] for key in ("agent_id", "agentId", "subagent_id", "session_id", "sessionId", "conversationId")
                  if isinstance(event.get(key), str) and event[key]}
    if identities.intersection(locked):
        return "Native context checkpoints cannot use tools."
    if not scope.get("subagent_parent_chat_id"):
        for identity in identities - {"/root", scope.get("native_parent_agent_id")}:
            snapshot = find_native_snapshot(scope, identity)
            if snapshot and snapshot.get("agentId") in locked:
                return "Native context checkpoints cannot use tools."
    elif scope.get("subagent_native_id") in locked:
        return "Native context checkpoints cannot use tools."
    return None


def forbidden_child_conversation_path(scope, path):
    """A broad inherited folder grant must never reopen other conversations."""
    if not scope.get("subagent_parent_chat_id"):
        return False
    from engine.file_access import canonical, key, within
    from engine.project_layout import chat_dir
    root = Path(scope["root"])
    path = canonical(path)
    parent = scope["subagent_parent_chat_id"]
    allowed = {scope["chat_id"], *scope.get("read_chat_ids", [])} - {parent}
    store = canonical(chat_dir(root, scope["chat_id"]).parent)
    if (key(Path(path).parent.parent) == key(store)
            and key(Path(path).name) in (SNAPSHOT_FILE, "subagent-index.json", "native-tasks.json", "permission-needed.json")):
        return True
    if within(path, canonical(Path(store).parent / ".chat-metadata")):
        return True
    if within(path, store):
        parts = Path(path).relative_to(store).parts
        if not parts:
            return True
        if parts[0] == parent:
            # Explicit delegation can share an artifact, never parent history
            # or runtime. The ordinary policy still checks the artifact grant.
            from engine.chat_scope import _provider_private_path
            if len(parts) < 2 or parts[1] not in ("output", "tmp", "media") or _provider_private_path(path, root):
                return True
            parent_folder = canonical(chat_dir(root, parent))
            grants = [item.get("path") for item in scope.get("approved", []) if isinstance(item, dict)]
            grants += [value for key in ("read_paths", "attachment_paths", "attachment_dirs", "external_files", "external_dirs")
                       for value in scope.get(key, [])]
            return not any(isinstance(value, str) and within(value, parent_folder)
                           and within(path, canonical(value)) for value in grants)
        return parts[0] not in allowed
    return any(within(path, canonical(root / folder)) for folder in
               ("chats", "outputs/chats", "output/chats", "tmp/chats", ".YAAM/media/chats"))


def find_native_snapshot(parent_scope, agent_id):
    """Resolve an observed native alias using only this parent's saved children."""
    snapshot = _find_native_snapshot(parent_scope, agent_id)
    if snapshot:
        from engine.chat_rewind_permissions import exclusions
        blocked = exclusions(parent_scope["root"], parent_scope["chat_id"]).get("children", ())
        if snapshot["childChatId"] in blocked:
            return None
    return snapshot


def _find_native_snapshot(parent_scope, agent_id):
    from engine.chat_scope import _subagent_conversation_id, _read_chat, _transcript_path, _items
    from engine.subagent_store import archived
    if not isinstance(agent_id, str) or not agent_id:
        return None
    from engine.native_child_generations import snapshot_for_alias
    generation_snapshot = snapshot_for_alias(parent_scope, agent_id)
    if generation_snapshot:
        return None if archived(parent_scope, {"id": generation_snapshot["agentId"],
            "continuationId": generation_snapshot["childChatId"]}) else generation_snapshot
    parent_id, root = parent_scope["chat_id"], parent_scope["root"]
    from engine.project_layout import chat_dir
    index = chat_dir(root, parent_id) / "subagent-index.json"
    try:
        if index.resolve() == index and index.is_file():
            document = json.loads(index.read_text(encoding="utf-8"))
            agents = document.get("agents") if document.get("version") == 1 else None
            if isinstance(agents, dict) and agent_id in agents:
                linked = agents[agent_id]
                # A null entry is an explicit collision tombstone, not a
                # cache miss. Never resurrect it through an older transcript.
                if not isinstance(linked, str) or not linked:
                    return None
                snapshot = load_subagent_scope(root, linked)
                if snapshot and snapshot["parentChatId"] == parent_id:
                    aliases = [identity for identity, target in agents.items() if target == linked]
                    return None if archived(parent_scope, {"id": snapshot["agentId"],
                        "aliases": aliases, "continuationId": linked}) else snapshot
                return None
    except (OSError, ValueError, TypeError, AttributeError):
        pass
    child_id = _subagent_conversation_id(parent_id, agent_id)
    snapshot = load_subagent_scope(root, child_id) if child_id else None
    if snapshot:
        return None if archived(parent_scope, {"id": agent_id, "continuationId": child_id}) else snapshot
    own = _read_chat(_transcript_path(Path(root), parent_id), parent_id)
    matches = {}
    for message in _items(own.get("messages")):
        for child in _items(message.get("subagents")):
            identities = [child.get("id"), *child.get("aliases", [])]
            if agent_id not in identities:
                continue
            if archived(parent_scope, child):
                return None
            for identity in identities:
                ident = _subagent_conversation_id(parent_id, identity)
                snapshot = load_subagent_scope(root, ident) if ident else None
                if snapshot and snapshot["parentChatId"] == parent_id:
                    matches[snapshot["childChatId"]] = snapshot
    return next(iter(matches.values())) if len(matches) == 1 else None


def apply_child_user_grants(parent_scope, agent_id, message):
    """Route explicit selections from the child composer through the parent's ceiling."""
    from engine.chat_scope import _cited_external_grants, _collect_attachment_grants, _collect_kb_refs, _has_mention, _items
    from engine.chat_access import effective_scope
    from engine.file_access import Policy
    from engine.kb import mcps_from_kb_refs
    if not isinstance(message, dict) or message.get("sender", "user") != "user":
        raise ValueError("Only a direct user message may add child user grants.")
    if parent_scope.get("subagent_parent_chat_id"):
        raise ValueError("A child cannot grant access to another agent.")
    snapshot = find_native_snapshot(parent_scope, agent_id)
    if not snapshot:
        raise ValueError("Choose a direct subagent of this parent.")
    from engine.subagent_store import archived
    if archived(parent_scope, {"id": snapshot["agentId"], "continuationId": snapshot["childChatId"]}):
        raise ValueError("Archived subagents cannot receive new user messages.")
    child = effective_scope(snapshot["scope"])
    root = Path(parent_scope["root"])
    allowed = set(child["read_chat_ids"])
    files, directories = set(), set()
    _collect_attachment_grants(message, root, allowed, files, directories)
    _collect_kb_refs(message, root, allowed, files, directories)
    source = message.get("sourceText", message.get("content", ""))
    cited_files, cited_dirs, _ = _cited_external_grants(source, root, allowed)
    files.update(cited_files)
    directories.update(cited_dirs)
    policy = Policy(child)
    paths = sorted(path for path in files | directories if not policy.can_read(path))
    mcps = [item for item in mcps_from_kb_refs(message.get("kb", message.get("knowledgeBase", [])))
            if item not in child.get("mcp_servers", [])]
    read, send = [], []
    for contact in _items(message.get("chatTargets")):
        identity = contact.get("id") or contact.get("chatId")
        if _has_mention(source, contact, read=True):
            if identity not in child["read_chat_ids"]:
                read.append(identity)
        elif _has_mention(source, contact) and identity not in child["message_chat_ids"]:
            send.append(identity)
    if not (paths or read or send or mcps):
        return snapshot
    return delegate_subagent_access(parent_scope, snapshot["childChatId"], paths, read,
                                    message_only_ids=send, mcp_servers=mcps,
                                    expected_child_generation=child.get("permission_generation", ""))


def delegate_parent_mentions(parent_scope, child_id, content):
    """A confirmed parent input may share literal tags for contacts it holds."""
    from engine.chat_access import effective_scope
    from engine.chat_scope import _has_mention
    if "@" not in content:
        return
    parent = effective_scope(parent_scope)
    read, send = [], []
    contacts = parent.get("chat_tag_contacts", {})
    for identity in parent.get("message_chat_ids", []):
        if identity == parent["chat_id"] or identity.startswith("subchat-"):
            continue
        contact = contacts.get(identity, {"id": identity})
        if identity in parent.get("read_chat_ids", []) and _has_mention(content, contact, read=True):
            read.append(identity)
        elif _has_mention(content, contact):
            send.append(identity)
    if read or send:
        delegate_subagent_access(parent, child_id, chat_ids=read, message_only_ids=send)


def indexed_child_ids(scope):
    """Direct children already observed by this run, before a renderer save."""
    from engine.project_layout import chat_dir
    from engine.chat_scope import _chat_id
    from engine.subagent_store import INDEX, archived, read_index
    parent = chat_dir(scope["root"], scope["chat_id"])
    try:
        candidates = {v for v in read_index(parent / INDEX)["agents"].values() if _chat_id(v)}
    except (ValueError, OSError, RuntimeError):
        return set()
    from engine.chat_rewind_permissions import exclusions
    candidates.difference_update(exclusions(scope["root"], scope["chat_id"]).get("children", ()))
    children = set()
    for identity in candidates:
        if not identity or not identity.startswith("subchat-"):
            continue
        snapshot = load_subagent_scope(scope["root"], identity)
        if snapshot and snapshot["parentChatId"] == scope["chat_id"] and not archived(scope, {
                "id": snapshot["agentId"], "continuationId": identity}):
            children.add(identity)
    return children


def archived_child_folders(scope):
    """Live archive revocation also applies to an already-running parent's hooks."""
    if scope.get("subagent_parent_chat_id") or not scope.get("chat_id") or not scope.get("root"):
        return []
    from engine.chat_scope import _read_chat, _transcript_path, _subagent_conversation_id, _items
    from engine.project_layout import chat_dir
    from engine.subagent_store import archived
    root, identity = Path(scope["root"]), scope["chat_id"]
    own = _read_chat(_transcript_path(root, identity), identity)
    from engine.chat_rewind_permissions import exclusions
    result = [chat_dir(root, ident) for ident in exclusions(root, identity).get("children", ())]
    for message in _items(own.get("messages")):
        for child in _items(message.get("subagents")):
            if archived(scope, child):
                child_id = child.get("continuationId") or _subagent_conversation_id(identity, child.get("id"))
                if child_id:
                    result.append(chat_dir(root, child_id))
    return result


def archived_native_ids(scope):
    """All aliases of this parent's archived children; no global discovery."""
    if scope.get("subagent_parent_chat_id") or not scope.get("chat_id") or not scope.get("root"):
        return set()
    from engine.chat_scope import _read_chat, _transcript_path, _items
    from engine.subagent_store import archived
    own = _read_chat(_transcript_path(Path(scope["root"]), scope["chat_id"]), scope["chat_id"])
    result = set()
    from engine.native_child_generations import load as load_generations
    journal = load_generations(scope)
    removed = journal.get("deletedNativeIds") or []
    for entry in [*(own.get("dismissedSubagents") or []), *(own.get("deletedSubagents") or []), *removed]:
        identity = entry if isinstance(entry, str) else entry.get("id") if isinstance(entry, dict) else None
        if identity:
            result.add(identity)
    for message in _items(own.get("messages")):
        for child in _items(message.get("subagents")):
            if archived(scope, child):
                result.update(value for value in [child.get("id"), child.get("continuationId"), *child.get("aliases", [])]
                              if isinstance(value, str) and value)
    # The UI may still hold the logical ID from the original generation.
    # Native copies of every replacement belong to that same archived child.
    for child in journal["children"].values():
        if archived(scope, {"id": child["logicalId"], "continuationId": child["childChatId"]}):
            transaction = child.get("transaction") or {}
            result.update([child["logicalId"], child["activeNativeId"], *child["activeIds"], *child["retiredIds"],
                           *transaction.get("oldIds", []), *transaction.get("candidateIds", [])])
    return result


def valid_message_source(projectRoot, parentId, source, targetId):
    """Recheck the native sender after the host has authenticated the child bridge."""
    from engine.chat_management_store import _json_file
    from engine.chat_scope import _subagent_conversation_id
    from engine.project_layout import CHAT_ID, chat_file

    if (not isinstance(source, dict) or not all(isinstance(v,str) and CHAT_ID.fullmatch(v) for v in (parentId, targetId))
            or source.get("parentChatId") != parentId or source.get("authorizedTargetId") != targetId):
        return False
    agent = source.get("agentId")
    child_id = _subagent_conversation_id(parentId, agent)
    if not child_id or source.get("chatId") != child_id or targetId in (parentId,child_id) or targetId.startswith("subchat-"):
        return False
    root = Path(projectRoot).absolute()
    def read(path):
        if path.resolve(strict=True) != path:
            raise ValueError("Invalid native child path.")
        return _json_file(path)
    try:
        child_path = chat_file(root,child_id)
        from engine.chat_rewind_permissions import exclusions
        if child_id in exclusions(root, parentId).get("children", ()):
            return False
        snapshot = load_subagent_scope(root, child_id)
        if snapshot is None:
            return False
        scope = snapshot.get("scope") or {}
        if (snapshot.get("version") != 1 or snapshot.get("childChatId") != child_id or snapshot.get("parentChatId") != parentId
                or snapshot.get("agentId") != agent or scope.get("root") != str(root)
                or scope.get("chat_id") != child_id or scope.get("subagent_parent_chat_id") != parentId):
            return False
        from engine.chat_access import effective_scope
        if targetId not in effective_scope(scope).get("message_chat_ids", []):
            return False
        child, parent, target = (read(path) for path in (child_path,chat_file(root,parentId),chat_file(root,targetId)))
        origin = child.get("subagentOrigin") or {}
        if (child.get("id") != child_id or parent.get("id") != parentId or target.get("id") != targetId or target.get("subagentOrigin")
                or child.get("archived") or child.get("archivedAt") or child.get("subagentArchived") or origin.get("archived")):
            return False
        aliases = {agent, *origin.get("aliases", [])}
        return not any((v.get("id") if isinstance(v,dict) else v) in aliases for key in ("dismissedSubagents","deletedSubagents")
                       for v in parent.get(key) or [])
    except (OSError, ValueError, TypeError, AttributeError, RuntimeError):
        return False
