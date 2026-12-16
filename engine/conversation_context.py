"""Durable conversation metadata for fresh native processes (never tool history)."""
import json
import os
from pathlib import Path

from engine.project_layout import FINDER_METADATA_NAME


def chat_creation_records(root):
    """Read the host's direct chat ownership records, including pre-existing projects."""
    from engine.project_layout import chats_dir
    from engine.chat_archive_paths import metadata_dir
    directory = chats_dir(root)
    ledger = metadata_dir(directory) / ".chat-management.json"
    if ledger.resolve() != ledger:
        raise ValueError("Unsafe chat ownership file.")
    from engine.chat_management_store import ownership
    return ownership(directory)["chats"]


def owned_chats(scope, excluded=()):
    """Describe direct creations that the conversation can read through the MCP."""
    from engine.chat_management_store import identifier_label
    from engine.chat_scope import _chat_id, _read_chat, _transcript_path
    root, actor = Path(scope["root"]), scope["chat_id"]
    if scope.get("subagent_parent_chat_id"):
        return []
    try:
        records = chat_creation_records(root)
    except (OSError, ValueError, RuntimeError):
        return []
    result = []
    for identity, origin in records.items():
        if (identity in excluded or not _chat_id(identity) or identity == actor
                or not isinstance(origin, dict) or origin.get("creatorChatId") != actor):
            continue
        chat = _read_chat(_transcript_path(root, identity), identity)
        if not chat or not origin.get("createdAt") or chat.get("createdAt") != origin["createdAt"] or chat.get("subagentOrigin"):
            continue
        label = identifier_label(chat.get("identifier"))
        result.append({"id": identity, "tag": "@" + (label or identity), "title": chat.get("title", ""),
                       "owned": True, "readable": True})
    return result


def generated_files(scope, folders=("output_dir", "temp_dir", "media_dir")):
    """List paths, never contents, in this chat's artifact folders and creation ledger."""
    from engine.chat_access import load_created
    from engine.file_access import Policy
    created = load_created(scope["root"], scope["chat_id"])
    policy = Policy(scope, created)
    paths = set(created)
    for key in folders:
        directory = Path(scope[key])
        if directory.is_symlink():
            continue
        for folder, directories, files in os.walk(directory, followlinks=False):
            directories[:] = sorted(name for name in directories if not name.startswith(
                ("provider-", "native-provider-", "launch-")) and not (Path(folder) / name).is_symlink())
            for name in files:
                if name.startswith(("provider-session", "access-", "chat-message-contacts")):
                    continue
                paths.add(str(Path(folder) / name))
    return sorted(value for value in paths if Path(value).name != FINDER_METADATA_NAME
                  and not Path(value).is_symlink() and Path(value).is_file()
                  and policy.can_read(value))


def artifact_versions(scope):
    """Fingerprint published artifacts and registered creations without opening their contents."""
    versions = {}
    if not scope or not all(scope.get(k) for k in ("root", "chat_id", "output_dir", "media_dir")):
        return versions
    for name in generated_files(scope, ("output_dir", "media_dir")):
        try:
            info = Path(name).stat()
        except OSError:
            continue
        versions[name] = (info.st_ino, info.st_size, info.st_mtime_ns)
    return versions


def attach_turn_files(result, scope, before):
    if before is not None:
        files = [dict(path=p, name=Path(p).name) for p, stamp in artifact_versions(scope).items()
                 if before.get(p) != stamp]
        if files:
            result["generatedFiles"] = files


def prompt_with_durable_state(prompt, scope):
    if not scope:
        return prompt
    from engine.chat_rewind_context import filter_durable_state, saved_rewind_state
    from engine.project_layout import chats_dir
    identity = scope["chat_id"]
    rewind = saved_rewind_state(chats_dir(scope["root"]), identity)
    state = {"generatedFiles": generated_files(scope),
             "createdChats": owned_chats(scope, set((rewind or {}).get("hiddenCreatedChatIds", []))),
             "chatPermissions": {"read": [item for item in scope.get("read_chat_ids", []) if item != identity],
                                 "message": scope.get("message_chat_ids", []),
                                 "pendingReplies": scope.get("reply_requests", [])}}
    state = filter_durable_state(identity, state, rewind)
    return prompt + ("\n\n[YAAM durable conversation state]\n"
        "File paths are references, not a request to display their contents. You can read messages, send messages "
        "and change metadata in chats you created directly. Every deletion needs explicit user authorization. "
        "Use read_chat_messages to read a created chat. Explicit grants remain subject to user revocation.\n"
        + json.dumps(state, ensure_ascii=False))
