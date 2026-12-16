"""Claude stream-json envelopes and receipts shared by live and resumed /compact."""
from engine.claude_context_control import matches_input
from engine.errors import EngineError


def compact_input(item, instructions):
    return {"type": "user", "uuid": item["inputId"], "session_id": item["nativeSession"],
            "parent_tool_use_id": None, "message": {"role": "user", "content":
            "/compact" + (" " + instructions if instructions else "")}}


def observe_command(item, event):
    """Return (consumed, result). Publish a boundary only after the command receipt."""
    if (event.get("session_id") != item["nativeSession"] or event.get("parent_tool_use_id")
            or event.get("historical") or event.get("isReplay")):
        return False, None
    kind = event.get("type")
    if kind == "system":
        if event.get("subtype") == "status" and event.get("status") == "compacting":
            return True, None
        if event.get("subtype") == "compact_boundary" and (event.get("compact_metadata") or {}).get("trigger") == "manual":
            item["boundary"] = event
            return True, None
    if kind == "assistant" and (event.get("local_command_run") or {}).get("command") == "compact":
        blocks = (event.get("message") or {}).get("content")
        if isinstance(blocks, list):
            item["notice"] = "\n".join(b["text"] for b in blocks if isinstance(b, dict)
                                      and b.get("type") == "text" and isinstance(b.get("text"), str))
        if (event.get("local_command_outcome") or {}).get("kind") == "failed":
            item["commandFailed"] = True
            item["commandError"] = item.get("notice")
        return True, None
    if kind != "result" or not matches_input(event, item["inputId"]):
        return False, None
    if event.get("is_error") is not False or item.get("commandFailed"):
        raise EngineError(str(item.get("commandError") or event.get("result") or event.get("errors")
                              or "Claude could not compact this conversation."))
    if event.get("local_command") != "compact" or event.get("subtype", "success") != "success":
        raise EngineError("Claude did not confirm the requested /compact command.")
    tracker = item["tracker"]
    tracker.feed(event)  # model window only: result.usage is the cumulative session bill
    if "boundary" in item:
        tracker.feed(item["boundary"])
    return True, {"compactionCompleted": "boundary" in item,
                  "providerNotice": str(item.get("notice") or event.get("result") or "")}
