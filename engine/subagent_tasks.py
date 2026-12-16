"""Authoritative child task state, independent of renderer transcript saves."""
import json
import sys
from pathlib import Path

STATE_FILE = "native-tasks.json"


def read_state(root, child_id):
    from engine.project_layout import chat_dir
    return read_file(chat_dir(root, child_id) / STATE_FILE, child_id)


def read_file(path, child_id):
    from engine.chat_task_mcp import normalize_tasks
    if not path.exists():
        return None
    if path.resolve() != path:
        raise ValueError("Child task state cannot be a symbolic link.")
    value = json.loads(path.read_text(encoding="utf-8"))
    if (not isinstance(value, dict) or value.get("version") != 1 or value.get("chatId") != child_id
            or type(value.get("revision")) is not int or value["revision"] < 1
            or not isinstance(value.get("tasks"), list)):
        raise ValueError("Invalid authoritative child task state.")
    return {**value, "tasks": normalize_tasks(value["tasks"])}


def apply(scope, action, arguments, on_change=None, pending=None):
    from engine.chat_access import _locked
    from engine.chat_scope import _read_chat, _transcript_path
    from engine.chat_task_mcp import TaskBridge
    from engine.project_layout import chat_dir
    from engine.subagent_store import archived, atomic_json
    parent, child, root = scope["subagent_parent_chat_id"], scope["chat_id"], scope["root"]
    with _locked(root, child):
        if archived({"root": root, "chat_id": parent},
                    {"id": scope["subagent_native_id"], "continuationId": child}):
            raise ValueError("The child task list has been archived.")
        document = _read_chat(_transcript_path(Path(root), child), child)
        if document.get("id") != child:
            raise ValueError("The child's task storage is unavailable.")
        previous = read_state(root, child)
        model = TaskBridge(previous["tasks"] if previous else document.get("tasks"), start_server=False)
        # The open tasks of earlier messages (FIFO) belong to a chat turn of this child;
        # a native child running inside its parent's turn has no messages of its own.
        model.pending = dict(pending or {})
        result = model.apply(action, arguments)
        if action != "list":
            state = {"version": 1, "chatId": child, "parentChatId": parent, "agentId": scope["subagent_native_id"],
                     "revision": (previous["revision"] if previous else 0) + 1, "tasks": model.snapshot()}
            # Only this file is canonical. A transcript save in another process
            # may finish later; it can never replace the task state with stale UI.
            atomic_json(chat_dir(root, child) / STATE_FILE, state)
            result["tasksRevision"] = state["revision"]
            if callable(on_change):
                on_change({"conversationId": child, "parentConversationId": parent,
                           "tasksRevision": state["revision"], "tasks": state["tasks"]})
        elif previous:
            result["tasksRevision"] = previous["revision"]
        return result


def clear_completed(root, child_id, wanted=None, on_change=None):
    """Empty the completed tasks of a subagent conversation, as its user asked (never the model)."""
    from engine.chat_access import _locked
    from engine.chat_scope import _read_chat, _subagent_conversation_id, _transcript_path
    from engine.chat_task_mcp import TaskBridge
    from engine.project_layout import chat_dir
    from engine.subagent_store import atomic_json
    with _locked(root, child_id):
        document = _read_chat(_transcript_path(Path(root), child_id), child_id)
        if document.get("id") != child_id:
            raise ValueError("The child's task storage is unavailable.")
        origin = document.get("subagentOrigin") if isinstance(document.get("subagentOrigin"), dict) else {}
        if document.get("subagentArchived") or origin.get("archived"):
            raise ValueError("The child task list has been archived.")
        previous = read_state(root, child_id)
        parent = previous["parentChatId"] if previous else origin.get("chatId")
        agent = previous["agentId"] if previous else origin.get("id")
        if _subagent_conversation_id(parent, agent) != child_id:
            raise ValueError("The child's task storage is unavailable.")
        model = TaskBridge(previous["tasks"] if previous else document.get("tasks"), start_server=False)
        result = model.clear_completed(None if wanted is None else sorted(wanted))
        if not result["cleared"]:
            return {**result, **({"tasksRevision": previous["revision"]} if previous else {})}
        state = {"version": 1, "chatId": child_id, "parentChatId": parent, "agentId": agent,
                 "revision": (previous["revision"] if previous else 0) + 1, "tasks": model.snapshot()}
        atomic_json(chat_dir(root, child_id) / STATE_FILE, state)
        result.update(tasks=state["tasks"], tasksRevision=state["revision"])
        if callable(on_change):
            on_change({"conversationId": child_id, "parentConversationId": parent,
                       "tasksRevision": state["revision"], "tasks": state["tasks"]})
        return result


def clear(root, chatId, taskIds):
    try:
        import re
        if (not isinstance(root, str) or not root or not isinstance(chatId, str)
                or not re.fullmatch(r"subchat-[a-f0-9]{40}", chatId) or not isinstance(taskIds, list)
                or not all(isinstance(value, str) for value in taskIds)):
            raise ValueError("Invalid request.")
        return {"ok": True, **clear_completed(Path(root), chatId, set(taskIds))}
    except (OSError, ValueError, TypeError, KeyError) as error:
        return {"ok": False, "error": str(error)}


def main():
    """CLI adapter for the same child task operation as the application service."""
    try:
        result = clear(**json.loads(sys.stdin.read() or "{}"))
    except (ValueError, TypeError) as error:
        result = {"ok": False, "error": str(error)}
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    sys.stdout.flush()
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
