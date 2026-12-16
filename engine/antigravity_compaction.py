"""Pass bare /compact to the live AGY parent and correlate its native checkpoint."""
import time

from engine.context import ContextTracker
from engine.errors import EngineError
from engine.live_provider import has_pending_work


def start(control, request):
    owner = control.owner
    if request.get("agentId") or request.get("compactInstructions"):
        raise ValueError("This operation accepts bare /compact in the Antigravity parent conversation.")
    if not getattr(owner.session, "completed", False) or control.targets or has_pending_work(owner.state):
        raise ValueError("Wait for the current response and subagents before compacting.")
    identity = owner.state.get("session_id")
    if not identity:
        raise ValueError("No native provider session is available for this chat.")
    item = {**request, "threadId": identity, "started": time.monotonic(),
            "lastStep": owner.state.get("agy_last_step", -1)}
    tracker = owner.state.get("agy_context_tracker")
    item["previousWindow"] = tracker.last_window if tracker else None
    control.targets.add(identity)
    control._lock(identity, True)
    control.checkpoints[identity] = item
    try:
        if getattr(owner.process, "transport", None) == "tui":
            owner.process.send_compact(identity)
        else:
            owner.process.send({"event": "user", "message": {"content": "/compact"}})
    except (ValueError, OSError, EOFError, EngineError) as error:
        control._reply(item, ok=False, detail=str(error))


def consume(control, item, event):
    kind = event.get("event")
    body = event.get(kind) if kind in ("step_update", "result") else None
    if (event.get("historical") or event.get("isReplay") or not isinstance(body, dict)
            or body.get("conversation_id") != item["threadId"]):
        return False
    if kind == "step_update":
        step = body.get("step_index")
        if type(step) is int and step > item["lastStep"] and body.get("state") == "DONE":
            if body.get("step_type") == "user_input":
                item["inputStep"] = step
                item.pop("checkpointStep", None)
            elif body.get("step_type") == "checkpoint" and item.get("inputStep") == step - 1:
                item["checkpointStep"] = step
                usage = body.get("usage")
                item["checkpointOutput"] = usage.get("output_tokens") if isinstance(usage, dict) else None
            elif body.get("step_type") in ("agent_response", "model_response", "tool"):
                item["ordinaryTurn"] = True
        return True
    checkpoint = item.get("checkpointStep")
    if (body.get("status") != "SUCCESS" or body.get("error") or checkpoint is None
            or body.get("compact_stop") is False or item.get("ordinaryTurn") or body.get("response")):
        control._reply(item, ok=False, detail=str(body.get("error") or
            "Antigravity did not confirm a checkpoint for /compact."))
        return True
    tracker = control.owner.state.get("agy_context_tracker")
    report = ContextTracker("antigravity")
    if tracker:
        tracker.compacted(item["previousWindow"], item.get("checkpointOutput"))
        report.observe_usage(None, tracker.total if not tracker.total_estimated else None)
    report._compact("completed", f"{item['threadId']}:{checkpoint}", trigger="manual")
    control.owner.state["agy_last_step"] = checkpoint
    control._reply(item, ok=True, nativeCompaction=True, compactionCompleted=True, contextInvalidated=True,
                   context={**report.snapshot(), "contextInvalidated": True})
    return True
