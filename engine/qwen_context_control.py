"""Qwen context replacement on the owning native process.

New live sessions use ACP rewind with exact native replay verification, keeping
the native session and child registry. Existing stream-json sessions retain the
verified /clear path, which refuses all existing children because Qwen /clear
discards their registry. Both paths hold tool/message barriers through commit.
"""
import json
import os
from pathlib import Path
import re
import stat
import uuid

from engine.errors import EngineError

CLEAR_RECEIPT = "Context cleared. Previous messages are no longer in context."


def prepare(owner):
    if not getattr(owner.session, "completed", False):
        raise ValueError("Wait for the current parent response before replacing its context.")
    if (owner.state.get("qwen_context") or {}).get("transport") == "acp":
        if not owner.state.get("session_id"):
            raise ValueError("The Qwen ACP parent has not initialized.")
        return "/root"
    hub = owner.state.get("subagents")
    if hub is not None and getattr(hub, "sessions", None):
        raise ValueError("Qwen /clear discards existing native children. Context replacement is unavailable after a child has been created.")
    from engine.background_tasks import has_background_tasks
    if has_background_tasks(owner.state):
        raise ValueError("Wait for Qwen background tasks before replacing the parent context.")
    metadata = owner.state.get("qwen_context") or {}
    if (not owner.state.get("session_id") or not callable(metadata.get("set_session"))
            or not metadata.get("runtime_dir") or not metadata.get("cwd")):
        raise ValueError("The Qwen parent context protocol has not initialized.")
    return "/root"


def _send(control, item, value):
    try:
        control.owner.process.send(value)
        return True
    except (OSError, EOFError) as error:
        control._reply(item, ok=False, detail=str(error), contextChanged=item.get("changed", False))
        return False


def _user(control, item, text, session_id):
    return _send(control, item, {"type": "user", "session_id": session_id, "parent_tool_use_id": None,
                                "message": {"role": "user", "content": text}})


def start(control, item):
    if (control.owner.state.get("qwen_context") or {}).get("transport") == "acp":
        from engine.qwen_acp_parent_context import start
        return start(control, item)
    item.update(phase="clear", oldSessionId=control.owner.state["session_id"])
    control.checkpoints[item["threadId"]] = item
    _user(control, item, "/clear", item["oldSessionId"])


def _record_path(control, identity):
    if not isinstance(identity, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", identity):
        raise ValueError("Qwen returned an invalid session identifier.")
    metadata = control.owner.state["qwen_context"]
    runtime = Path(metadata["runtime_dir"])
    project = re.sub(r"[^a-zA-Z0-9]", "-", str(Path(metadata["cwd"]).resolve()))
    path = runtime / "projects" / project / "chats" / (identity + ".jsonl")
    if runtime.resolve() != runtime or path.resolve() != path:
        raise ValueError("The Qwen checkpoint recording path was replaced by a symlink.")
    return path


def _persisted(control, item):
    """Only the first record of this new private session can be our input."""
    path = _record_path(control, item["nativeSessionId"])
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    except FileNotFoundError:
        return False
    with os.fdopen(descriptor, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("The Qwen checkpoint recording is not a regular file.")
        # JSON escaping can enlarge the host's at-most-8MiB checkpoint.
        line = stream.readline(len(item["context"].encode("utf-8")) * 6 + 65536)
    if not line.endswith(b"\n"):
        return False  # The native writer may still be completing the record.
    row = json.loads(line)
    if not isinstance(row, dict):
        raise ValueError("The Qwen checkpoint recording is malformed.")
    observed = (row.get("sessionId") == item["nativeSessionId"] and row.get("type") == "user"
                and row.get("provenance") == "real_user" and row.get("parentUuid") is None
                and row.get("cwd") == control.owner.state["qwen_context"]["cwd"]
                and row.get("message") == {"role": "user", "parts": [{"text": item["context"]}]})
    if not observed:
        raise ValueError("Qwen did not retain the exact first context checkpoint.")
    return True


def _verify(control, item, *, terminal=False):
    try:
        if not _persisted(control, item):
            if terminal:
                raise ValueError("Qwen stopped without persisting the context checkpoint.")
            return
        item["inputObserved"] = True
        if terminal:
            if item.get("timedOut") or item.get("terminalError") or item.get("verificationError"):
                raise ValueError("Qwen did not finish the context checkpoint successfully.")
            control._reply(item, ok=True, accepted=True, native=True, contextReplaced=True,
                           threadId=item["nativeSessionId"], previousThreadId=item["oldSessionId"])
        elif not item.get("interruptId"):
            item["interruptId"] = "YAAM-context-stop-" + uuid.uuid4().hex
            _send(control, item, {"type": "control_request", "request_id": item["interruptId"],
                                 "request": {"subtype": "interrupt"}})
    except (OSError, ValueError, EngineError) as error:
        if terminal:
            control._reply(item, ok=False, contextChanged=True, detail=str(error))
        else:
            # A bad recording is not proof that the native turn stopped.
            item["verificationError"] = str(error)
            if not item.get("interruptId"):
                item["interruptId"] = "YAAM-context-stop-" + uuid.uuid4().hex
                _send(control, item, {"type": "control_request", "request_id": item["interruptId"],
                                     "request": {"subtype": "interrupt"}})


def pump(control):
    if (control.owner.state.get("qwen_context") or {}).get("transport") == "acp":
        return
    item = control.checkpoints.get("/root")
    if item is not None and item.get("phase") == "checkpoint" and not item.get("inputObserved"):
        _verify(control, item)


def consume(control, event):
    if (control.owner.state.get("qwen_context") or {}).get("transport") == "acp":
        from engine.qwen_acp_parent_context import consume
        return consume(control, event)
    item = control.checkpoints.get("/root")
    if item is None or event.get("parent_tool_use_id") or event.get("agent_id"):
        return False
    kind = event.get("type")
    if kind == "system" and str(event.get("subtype", "")).startswith("task_"):
        return False
    if kind == "control_request":
        subtype = (event.get("request") or {}).get("subtype")
        response = {"subtype": "success", "request_id": event.get("request_id")}
        if subtype == "can_use_tool":
            response["response"] = {"behavior": "deny", "message": "Native context checkpoints cannot use tools."}
        else:
            response.update(subtype="error", error="Native context checkpoints cannot handle this control request.")
        _send(control, item, {"type": "control_response", "response": response})
        return True
    if kind == "control_response":
        response = event.get("response") or {}
        if response.get("request_id") != item.get("interruptId"):
            return False
        item["interruptReply"] = response.get("subtype")
        return True  # Never release a barrier on an interrupt receipt alone.
    if kind == "result" and item["phase"] == "clear":
        new_id = event.get("session_id")
        if new_id == item["oldSessionId"] and event.get("is_error") is not True:
            return True  # An old turn's delayed terminal cannot prove a clear.
        item["checkpointTerminated"] = True
        item["changed"] = bool(new_id and new_id != item["oldSessionId"]) or item.get("changed", False)
        if (event.get("is_error") is not False or event.get("subtype") != "success"
                or event.get("num_turns") != 0 or event.get("duration_api_ms") != 0
                or event.get("result") != CLEAR_RECEIPT or not new_id or new_id == item["oldSessionId"]):
            control._reply(item, ok=False, detail="Qwen did not confirm a new empty conversation.")
            return True
        try:
            path = _record_path(control, new_id)
            if path.exists():
                raise ValueError("The new Qwen session recording already exists; refusing an ambiguous checkpoint.")
            control.owner.state["qwen_context"]["set_session"](new_id, item["oldSessionId"])
        except (OSError, ValueError, EngineError) as error:
            control._reply(item, ok=False, detail=str(error))
            return True
        item.update(phase="checkpoint", nativeSessionId=new_id, checkpointTerminated=False)
        _user(control, item, item["context"], new_id)
        return True
    if kind == "result" and item["phase"] == "checkpoint":
        if event.get("session_id") != item["nativeSessionId"]:
            return True
        cancelled_by_host = (item.get("inputObserved") and item.get("interruptId")
            and item.get("interruptReply") == "success" and event.get("subtype") == "error_during_execution"
            and event.get("is_error") is True and event.get("error") == {"message": "Operation cancelled."})
        item.update(checkpointTerminated=True,
                    terminalError=event.get("is_error") is not False and not cancelled_by_host)
        _verify(control, item, terminal=True)
        return True
    return kind in ("system", "assistant", "stream_event", "result", "user", "message_lifecycle")
