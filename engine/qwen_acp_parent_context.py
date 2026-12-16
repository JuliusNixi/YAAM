"""Checkpoint protocol for a Qwen process started in native ACP mode.

This module does not attach to or replace stream-json processes. The caller owns
the ACP transport, the parent idle check and a tool/message barrier which must
remain held until the host commits the checkpoint (also after uncertain errors).
The Qwen context dispatcher selects this module only for ACP sessions.
"""
from dataclasses import dataclass
import re
import time
import uuid


class QwenACPContextError(RuntimeError):
    def __init__(self, message, *, context_changed=False):
        super().__init__(message)
        self.context_changed = context_changed


def _user_messages(readback):
    if not isinstance(readback, dict) or readback.get("partial") or readback.get("replayError"):
        raise ValueError("Qwen returned an incomplete history replay.")
    updates = readback.get("updates")
    if not isinstance(updates, list):
        raise ValueError("Qwen did not return a history replay.")
    messages = []
    for update in updates:
        if not isinstance(update, dict):
            raise ValueError("Qwen returned a malformed history update.")
        if update.get("sessionUpdate") != "user_message_chunk":
            continue
        content = update.get("content")
        if not isinstance(content, dict):
            raise ValueError("Qwen returned malformed checkpoint content.")
        if content.get("type") != "text" or not isinstance(content.get("text"), str):
            raise ValueError("Qwen returned a non-text checkpoint input.")
        metadata = update.get("_meta")
        if not isinstance(metadata, dict) or not isinstance(metadata.get("qwenTranscript"), dict):
            raise ValueError("Qwen checkpoint replay lacks valid native metadata.")
        record_id = metadata.get("qwen.session.recordId")
        source_ids = metadata["qwenTranscript"].get("sourceRecordIds")
        if not isinstance(record_id, str) or not record_id or source_ids != [record_id]:
            raise ValueError("Qwen checkpoint replay lacks an attributed native record.")
        messages.append((content["text"], record_id))
    return messages


@dataclass(frozen=True)
class QwenACPCheckpointReceipt:
    session_id: str
    record_id: str
    checkpoint: str
    context_changed: bool = True


def replace_parent_context(rpc, *, session_id, cwd, checkpoint, parent_idle, barrier_active):
    """Rewind and persist an exact input, leaving the caller's barrier held.

``rpc`` must match responses by JSON-RPC id, raise on native errors/timeouts,
and process unsolicited ACP events. While this operation runs it must reject
permission requests, and native PreToolUse guards must deny even tools the
provider auto-approves. ``barrier_active`` must attest that combined host/native
barrier; this helper cannot infer it from a model promise or a boolean payload.
No response here authorizes release before the host's durable commit.
"""
    if not isinstance(session_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", session_id):
        raise QwenACPContextError("Invalid native Qwen session id.")
    if not isinstance(checkpoint, str) or not checkpoint or len(checkpoint.encode("utf-8")) > 8 * 1024 * 1024:
        raise QwenACPContextError("The checkpoint must be nonempty UTF-8 text of at most 8 MiB.")
    if not callable(parent_idle) or not parent_idle():
        raise QwenACPContextError("Wait until the Qwen parent is idle.")
    if not callable(barrier_active) or not barrier_active():
        raise QwenACPContextError("The parent tool/message barrier is not active.")
    changed = False

    def guarded_rpc(method, params):
        if not barrier_active():
            raise ValueError("The parent tool/message barrier was released during replacement.")
        return rpc(method, params)

    try:
        # A lost receipt can mean rewind succeeded. Report uncertainty as a
        # changed context rather than inviting an unsafe automatic retry.
        changed = True
        rewind = guarded_rpc("rewindSession", {"sessionId": session_id, "targetTurnIndex": 0, "rewindFiles": False})
        if (not isinstance(rewind, dict) or rewind.get("success") is not True
                or rewind.get("targetTurnIndex") != 0
                or type(rewind.get("apiTruncateIndex")) is not int
                or rewind.get("apiTruncateIndex") < 0
                or rewind.get("filesChanged") != [] or rewind.get("filesFailed") != []):
            raise ValueError("Qwen did not confirm a conversation-only rewind to the first turn.")
        params = {"sessionId": session_id, "cwd": str(cwd)}
        emptied = guarded_rpc("qwen/session/loadUpdates", params)
        if _user_messages(emptied) or any(update.get("sessionUpdate") in (
                "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update")
                for update in emptied["updates"]):
            raise ValueError("Qwen retained user history after the rewind.")
        terminal = guarded_rpc("session/prompt", {"sessionId": session_id,
            "prompt": [{"type": "text", "text": checkpoint}]})
        if not isinstance(terminal, dict) or terminal.get("stopReason") != "end_turn":
            raise ValueError("Qwen did not finish the checkpoint turn.")
        messages = _user_messages(guarded_rpc("qwen/session/loadUpdates", params))
        if len(messages) != 1 or messages[0][0] != checkpoint:
            raise ValueError("Qwen did not persist exactly the requested checkpoint as its only user input.")
        return QwenACPCheckpointReceipt(session_id, messages[0][1], checkpoint)
    except Exception as error:
        raise QwenACPContextError(str(error), context_changed=changed) from error


def _send(control, item, method, params, phase):
    identity = "YAAM-qwen-context-" + uuid.uuid4().hex
    control.pending[identity] = (item, phase, time.monotonic())
    try:
        control.owner.process.send({"jsonrpc": "2.0", "id": identity, "method": method, "params": params})
    except (OSError, EOFError) as error:
        control.pending.pop(identity, None)
        control._reply(item, ok=False, detail=str(error))


def start(control, item):
    item.update(nativeSessionId=control.owner.state["session_id"], changed=True)
    control.checkpoints[item["threadId"]] = item
    _send(control, item, "rewindSession", {"sessionId": item["nativeSessionId"],
        "targetTurnIndex": 0, "rewindFiles": False}, "acp-rewind")


def consume(control, event):
    pending = control.pending.pop(event.get("id"), None)
    item = control.checkpoints.get("/root")
    if pending is None:
        if item is None or event.get("parent_tool_use_id") or event.get("agent_id"):
            return False
        if event.get("type") == "system" and str(event.get("subtype", "")).startswith("task_"):
            return False
        if event.get("type") == "control_request":
            control.owner.process.send({"type": "control_response", "response": {"subtype": "success",
                "request_id": event.get("request_id"), "response": {"behavior": "deny", "message": "Context checkpoint tools are blocked."}}})
            return True
        if item.get("phase") == "checkpoint" and event.get("type") in ("assistant", "stream_event") and not item.get("cancelSent"):
            item["cancelSent"] = True
            control.owner.process.send({"jsonrpc": "2.0", "method": "session/cancel",
                "params": {"sessionId": item["nativeSessionId"]}})
        return event.get("type") in ("assistant", "stream_event", "user", "result", "system")
    item, phase, _ = pending
    if event.get("error"):
        error = event["error"]
        if phase == "acp-rewind" and isinstance(error, dict) and error.get("code") == -32602 and isinstance(error.get("data"), dict) and error["data"].get("errorKind") == "session_busy":
            # The native handler rejects this at entry, before any mutation.
            item["changed"] = bool(item.get("recovering"))
        if phase == "acp-checkpoint":
            item["checkpointTerminated"] = True
        control._reply(item, ok=False, detail=str(event["error"]))
        return True
    result = event.get("result")
    params = {"sessionId": item["nativeSessionId"], "cwd": control.owner.state["qwen_context"]["cwd"]}
    try:
        if not isinstance(result, dict):
            raise ValueError("Qwen returned a malformed context receipt.")
        if phase == "acp-rewind":
            if (result.get("success") is not True or result.get("targetTurnIndex") != 0
                    or type(result.get("apiTruncateIndex")) is not int or result["apiTruncateIndex"] < 0
                    or result.get("filesChanged") != [] or result.get("filesFailed") != []):
                raise ValueError("Qwen did not confirm a conversation-only rewind.")
            item["checkpointTerminated"] = True
            _send(control, item, "qwen/session/loadUpdates", params, "acp-empty")
        elif phase == "acp-empty":
            if _user_messages(result) or any(update.get("sessionUpdate") in (
                    "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update") for update in result["updates"]):
                raise ValueError("Qwen retained conversation history after rewind.")
            item.update(phase="checkpoint", checkpointTerminated=False)
            _send(control, item, "session/prompt", {"sessionId": item["nativeSessionId"],
                "prompt": [{"type": "text", "text": item["context"]}]}, "acp-checkpoint")
        elif phase == "acp-checkpoint":
            item["checkpointTerminated"] = True
            if item.get("timedOut") or result.get("stopReason") not in ("end_turn", "cancelled"):
                raise ValueError("Qwen did not terminate the checkpoint successfully.")
            if result.get("stopReason") == "cancelled" and not item.get("cancelSent"):
                raise ValueError("The Qwen checkpoint was cancelled outside its host transaction.")
            _send(control, item, "qwen/session/loadUpdates", params, "acp-verify")
        elif phase == "acp-verify":
            messages = _user_messages(result)
            if len(messages) != 1 or messages[0][0] != item["context"]:
                raise ValueError("Qwen did not persist exactly the requested checkpoint.")
            control._reply(item, ok=True, accepted=True, native=True, contextReplaced=True,
                threadId=item["nativeSessionId"], nativeRecordId=messages[0][1])
    except (TypeError, ValueError, KeyError) as error:
        control._reply(item, ok=False, detail=str(error))
    return True
