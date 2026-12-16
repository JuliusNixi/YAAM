"""Native /clear checkpoint on the existing Claude process.

The conversation ID may change; native child identities and the CLI stay alive.
Only host commands enter here. A reset receipt, exact input echo, and terminal
result are all required. A summary prompt alone never counts as a reset.
"""
import hashlib
import uuid


def child_resume_message(scope, target, message, *, delivered=False):
    """Claude can omit the initial Agent prompt when SendMessage resumes its transcript."""
    if not scope or scope.get("subagent_parent_chat_id") or not isinstance(target, str) or not isinstance(message, str):
        return message
    from engine import native_child_generations as generations
    entry = generations.find(scope, target)
    if not entry or entry.get("provider") != "claude" or entry.get("phase") != "active" or entry.get("activeNativeId") != target:
        return message
    checkpoint = entry.get("lastCheckpoint") or {}
    token = checkpoint.get("token")
    if not token or checkpoint.get("nativeId") != target:
        return message
    header = "[YAAM child checkpoint " + token + "]\n"
    if delivered:
        if not checkpoint.get("delivered"):
            def acknowledge(current):
                if current and (current.get("lastCheckpoint") or {}).get("token") == token:
                    current["lastCheckpoint"]["delivered"] = True
                return current
            generations.update(scope, entry["logicalId"], acknowledge)
        if not message.startswith(header):
            return message
    elif checkpoint.get("delivered"):
        return message
    from engine.native_child_offline import private_json
    from engine.project_layout import chat_dir
    name = "native-checkpoint-" + hashlib.sha256(token.encode()).hexdigest() + ".json"
    audit = private_json(chat_dir(scope["root"], entry["childChatId"]) / name)
    if audit.get("token") != token or audit.get("nativeId") != target or audit.get("generation") != entry["generation"]:
        raise ValueError("The saved Claude child checkpoint does not match its current generation.")
    context = audit["input"]
    size = checkpoint.get("contextCharacters")
    if isinstance(size, int) and 0 < size <= len(context):
        context = context[-size:]
    prefix = header + context + "\n\n[YAAM child message]\n"
    if delivered:
        return message.removeprefix(prefix)
    return message if message.startswith(prefix) else prefix + message


def matches_input(event, input_id):
    """Only the result attributed by Claude to our exact host input can commit."""
    identities = event.get("user_message_uuids")
    return (event.get("user_message_uuid") == input_id or
            isinstance(identities, list) and input_id in identities)


def _send(control, item, value):
    try:
        control.owner.process.send(value)
    except (OSError, EOFError) as error:
        control._reply(item, ok=False, detail=str(error), contextChanged=item.get("changed", False))


def start(control, item):
    item.update(phase="clear", oldSessionId=control.owner.state["claude_session_id"],
                inputId=str(uuid.uuid4()))
    control.checkpoints[item["threadId"]] = item
    _send(control, item, {"type": "user", "uuid": item["inputId"],
        "session_id": item["oldSessionId"], "parent_tool_use_id": None,
        "message": {"role": "user", "content": "/clear"}})


def consume(control, event):
    item = control.checkpoints.get("/root")
    if item is None or event.get("parent_tool_use_id"):
        return False
    kind = event.get("type")
    if kind == "system" and str(event.get("subtype", "")).startswith("task_"):
        return False  # Claude's child lifecycle envelopes are also top-level.
    if kind == "control_request":
        subtype = (event.get("request") or {}).get("subtype")
        response = {"subtype": "success", "request_id": event.get("request_id")}
        if subtype == "can_use_tool":
            response["response"] = {"behavior": "deny", "message": "Native context checkpoints cannot use tools."}
        elif subtype == "elicitation":
            response["response"] = {"action": "decline"}
        else:
            response.update(subtype="error", error="Native context checkpoints cannot handle this control request.")
        _send(control, item, {"type": "control_response", "response": response})
        return True
    if kind == "conversation_reset" and event.get("trigger") == "clear":
        if event.get("session_id") == item["oldSessionId"]:
            item.update(changed=True, resetObserved=True)
        return True
    if kind == "control_response":
        reply = event.get("response") or {}
        if reply.get("request_id") != item.get("interruptId"):
            return False
        # An interrupt receipt is not a terminal event. Even a rejected
        # interrupt must leave the barrier in place until the result arrives.
        item["interruptReply"] = reply.get("subtype")
        return True
    if kind == "result" and item["phase"] == "clear" and event.get("local_command") == "clear":
        if not matches_input(event, item["inputId"]):
            return True
        new_id = event.get("session_id")
        if new_id and new_id != item["oldSessionId"]:
            item["changed"] = True
        if (event.get("is_error") is not False or not item.get("resetObserved") or not new_id
                or new_id == item["oldSessionId"]):
            control._reply(item, ok=False, detail="Claude did not confirm a new empty conversation.")
            return True
        control.owner.state["claude_session_id"] = new_id
        item.update(phase="checkpoint", nativeSessionId=new_id, inputId=str(uuid.uuid4()))
        _send(control, item, {"type": "user", "uuid": item["inputId"], "session_id": new_id,
            "parent_tool_use_id": None, "message": {"role": "user", "content": item["context"]}})
        return True
    if kind == "user" and item["phase"] == "checkpoint":
        if (not item.get("inputObserved") and event.get("isReplay") and event.get("uuid") == item["inputId"]
                and event.get("session_id") == item["nativeSessionId"]
                and (event.get("message") or {}).get("content") == item["context"]):
            item["inputObserved"] = True
            item["interruptId"] = "YAAM-context-stop-" + uuid.uuid4().hex
            _send(control, item, {"type": "control_request", "request_id": item["interruptId"],
                                 "request": {"subtype": "interrupt"}})
        return True
    if kind == "result" and item["phase"] == "checkpoint" and item.get("inputObserved"):
        if event.get("session_id") != item["nativeSessionId"] or not matches_input(event, item["inputId"]):
            return True
        item["checkpointTerminated"] = True
        if item.get("timedOut") or event.get("is_error") is not False:
            control._reply(item, ok=False, contextChanged=True,
                           detail="Claude did not finish the context checkpoint successfully.")
        else:
            control._reply(item, ok=True, accepted=True, native=True, contextReplaced=True,
                           threadId=item["nativeSessionId"], previousThreadId=item["oldSessionId"])
        return True
    # Hide the internal checkpoint from the displayed user conversation. Child
    # envelopes above are left to the normal parser and preserve their history.
    return kind in ("system", "assistant", "stream_event", "result", "user", "message_lifecycle")
