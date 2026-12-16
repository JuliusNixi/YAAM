"""Replace a resident Grok conversation using its native, conversation-only rewind.

The checkpoint is an ordinary cancelled prompt, verified through the provider's
active history API. Files, the process and the subagent coordinator are retained.
"""
import time
import uuid


def _send(control, item, method, params, phase):
    key = "YAAM-context-" + uuid.uuid4().hex
    control.pending[key] = (item, phase, time.monotonic())
    try:
        control.owner.process.send({"jsonrpc": "2.0", "id": key, "method": method, "params": params})
    except (OSError, EOFError) as error:
        control.pending.pop(key, None)
        control._reply(item, ok=False, detail=str(error))


def start(control, item):
    _send(control, item, "_x.ai/rewind/points", {"sessionId": item["threadId"]}, "grok-points")


def _checkpoint(control, item):
    control.checkpoints[item["threadId"]] = item
    item["promptId"] = "YAAM-checkpoint-" + uuid.uuid4().hex
    _send(control, item, "session/prompt", {"sessionId": item["threadId"],
        "prompt": [{"type": "text", "text": item["context"]}],
        "_meta": {"promptId": item["promptId"]}}, "grok-checkpoint")


def _verify(control, item):
    item.pop("verifyAfter", None)
    _send(control, item, "_x.ai/session/updates", {"sessionId": item["threadId"],
        "cwd": item["cwd"], "offset": 0, "limit": 1000}, "grok-verify")


def pump(control):
    for item in list(control.checkpoints.values()):
        if item.get("verifyAfter", float("inf")) <= time.monotonic():
            _verify(control, item)


def consume(control, event):
    pending = control.pending.pop(event.get("id"), None)
    if pending is None:
        params = event.get("params") or {}
        item = control.checkpoints.get(params.get("sessionId"))
        if item is None or not event.get("method"):
            return False
        if ("id" not in event and str((params.get("update") or {}).get("sessionUpdate", "")).startswith("subagent_")):
            # Grok attributes child lifecycle notifications to the parent's
            # sessionId. Keep processing them while the parent is checkpointed.
            return False
        if "id" in event:
            # Native host permission requests are denied independently of the
            # hook lock (which also covers auto-approved tools and MCP calls).
            response = ({"result": {"outcome": {"outcome": "cancelled"}}}
                        if event["method"] == "session/request_permission" else
                        {"error": {"code": -32600, "message": "Native context checkpoints cannot use tools."}})
            control.owner.process.send({"jsonrpc": "2.0", "id": event["id"], **response})
        elif ((params.get("update") or {}).get("sessionUpdate") in
              ("agent_message_chunk", "agent_thought_chunk", "tool_call") and
              (params.get("_meta") or {}).get("promptId") == item.get("promptId") and not item.get("cancelSent")):
            item["cancelSent"] = True
            # Queue-running precedes insertion into history. Wait until native
            # sampling has actually started; tools remain blocked throughout.
            control.owner.process.send({"jsonrpc": "2.0", "method": "session/cancel",
                                        "params": {"sessionId": item["threadId"]}})
        return True
    item, phase, _ = pending
    if event.get("error"):
        if phase == "grok-checkpoint":
            item["checkpointTerminated"] = True
        error = event["error"]
        control._reply(item, ok=False, detail=str(error.get("message") or error) if isinstance(error, dict) else str(error))
        return True
    result = event.get("result") or {}
    if phase == "grok-points":
        points = result.get("rewind_points")
        if not isinstance(points, list):
            control._reply(item, ok=False, detail="Grok did not expose a native rewind boundary.")
        elif not points and item.get("recovering"):
            _checkpoint(control, item)
        elif not any(p.get("prompt_index") == 0 for p in points if isinstance(p, dict)):
            control._reply(item, ok=False, detail="Grok did not expose the initial prompt boundary.")
        else:
            # A timeout/lost receipt may follow a successful mutation. Preserve
            # the recovery barrier even when its acknowledgement is uncertain.
            item["changed"] = True
            _send(control, item, "_x.ai/rewind/execute", {"sessionId": item["threadId"],
                "targetPromptIndex": 0, "mode": "conversation_only", "force": True}, "grok-reset")
    elif phase == "grok-reset":
        if (result.get("success") is not True or result.get("target_prompt_index") != 0 or
                result.get("mode") != "conversation_only" or result.get("reverted_files")):
            control._reply(item, ok=False, detail="Grok did not confirm a conversation-only rewind.")
        else:
            _send(control, item, "_x.ai/rewind/points", {"sessionId": item["threadId"]}, "grok-empty")
    elif phase == "grok-empty":
        if result.get("rewind_points") != []:
            control._reply(item, ok=False, detail="Grok retained prompt boundaries after the rewind.")
        else:
            _checkpoint(control, item)
    elif phase == "grok-checkpoint":
        item["checkpointTerminated"] = True
        if item.get("timedOut"):
            control._reply(item, ok=False, detail="The Grok checkpoint stopped after the operation timed out; retry the context update.")
        elif result.get("stopReason") not in ("cancelled", "end_turn"):
            control._reply(item, ok=False, detail="Grok did not confirm checkpoint termination.")
        else:
            item["verifyDeadline"] = time.monotonic() + 5
            _verify(control, item)
    elif phase == "grok-verify":
        prompts = []
        for entry in result.get("updates") or []:
            params = entry.get("params") or {}
            update = params.get("update") or {}
            if update.get("sessionUpdate") == "user_message_chunk":
                prompts.append((params.get("sessionId"), update.get("content")))
        if result.get("hasMore") is False and prompts == [(item["threadId"], {"type": "text", "text": item["context"]})]:
            control._reply(item, ok=True, accepted=True, native=True, contextReplaced=True, threadId=item["threadId"])
        elif time.monotonic() < item["verifyDeadline"]:
            # Grok acknowledges prompt termination before its async JSONL
            # writer necessarily flushes. Read only through its native API;
            # keep the host transaction locked until persisted history agrees.
            item["verifyAfter"] = time.monotonic() + 0.1
        else:
            control._reply(item, ok=False, detail="Grok did not retain exactly the new context checkpoint.")
    return True
