"""Host-only child permission denials, durable waiting state and parent notices.

No callback to the person is reachable here. Native caller metadata comes
from the protocol envelope, never tool arguments or assistant text.
"""
import copy
import json
import time

REQUEST_FILE = "permission-needed.json"


def load_request(scope):
    from engine.project_layout import chat_dir
    if not scope or not scope.get("root") or not scope.get("chat_id"):
        return None
    path = chat_dir(scope["root"], scope["chat_id"]) / REQUEST_FILE
    try:
        if path.resolve() != path or not path.is_file():
            return None
        value = json.loads(path.read_text(encoding="utf-8"))
        if (value.get("version") == 1 and value.get("chatId") == scope["chat_id"]
                and value.get("status") == "waiting" and isinstance(value.get("message"), str)):
            return value
    except (OSError, ValueError, TypeError, AttributeError):
        pass
    return None


def clear_request(scope):
    from engine.chat_access import _locked
    from engine.project_layout import chat_dir
    from engine.subagent_scope import _save
    with _locked(scope["root"], scope["chat_id"]):
        path = chat_dir(scope["root"], scope["chat_id"]) / REQUEST_FILE
        if load_request(scope):
            _save(path, {"version": 1, "chatId": scope["chat_id"], "status": "resumed"})


def deny_child_request(scope, request):
    """Return a native-safe denial and persist only this child's missing need."""
    if not scope or not scope.get("subagent_parent_chat_id"):
        return None
    from engine.chat_access import _locked
    from engine.project_layout import chat_dir
    from engine.subagent_scope import _save
    request = request if isinstance(request, dict) else {}
    detail = request.get("detail") or request.get("reason") or request.get("tool") or request.get("title") or "ulteriori autorizzazioni"
    detail = " ".join(str(detail).split())[:1500]
    message = "Necessito di {detail}.".format(detail=detail.rstrip("."))
    value = {"version": 1, "chatId": scope["chat_id"], "parentChatId": scope["subagent_parent_chat_id"],
             "agentId": scope.get("subagent_native_id"), "status": "waiting", "message": message,
             "createdAt": time.time()}
    with _locked(scope["root"], scope["chat_id"]):
        previous = load_request(scope)
        if not previous or previous["message"] != message:
            _save(chat_dir(scope["root"], scope["chat_id"]) / REQUEST_FILE, value)
    return {"decision": "deny", "granted": False, "answers": {}, "waitingForParent": True,
            "status": "waiting", "message": "{message} Riporta questa necessità nel tuo output e attendi il padre; YAAM lo notifica.".format(message=message)}


def deny_native_interaction(request, *, scope=None, event=None, parent_native_id=None, require_identity=False):
    """Resolve a trusted native child before any approval/elicitation callback."""
    from engine.chat_isolation import current_scope
    from engine.subagent_scope import native_child_scope
    scope = scope if scope is not None else current_scope()
    if not scope:
        return None
    caller = {}
    event = event if isinstance(event, dict) else {}
    if event.get("parent_tool_use_id"):
        caller["agent_id"] = event["parent_tool_use_id"]
    for key in ("agent_id", "agentId", "subagent_id"):
        if key in event and event[key] != parent_native_id:
            caller[key] = event[key]
    for key in ("threadId", "conversationId", "sessionId", "session_id"):
        identity = event.get(key)
        if identity and identity != parent_native_id:
            if identity == "/root" or caller.get("agent_id") not in (None, identity):
                return {"decision": "deny", "answers": {}, "message": "Identità nativa ambigua: richiesta utente bloccata."}
            caller.setdefault("agent_id", identity)
    if "/root" in caller.values() and parent_native_id != "/root":
        return {"decision": "deny", "answers": {}, "message": "Identità nativa non verificata: richiesta utente bloccata."}
    if require_identity and not caller and not any(event.get(key) == parent_native_id and parent_native_id
            for key in ("threadId", "conversationId", "sessionId", "session_id", "agent_id", "agentId")):
        from engine.subagent_name_mcp import current_bridge
        bridge = current_bridge()
        if scope.get("subagent_continuation_chat_ids") or bridge and bridge.records():
            return {"decision": "deny", "answers": {}, "message": "Richiesta nativa senza identità verificata su una connessione condivisa: nessun prompt utente."}
    try:
        resolved = native_child_scope(scope, caller)
    except (ValueError, TypeError):
        return {"decision": "deny", "answers": {}, "message": "Identità nativa non verificata: richiesta utente bloccata."}
    return deny_child_request(resolved, request)


def overlay_record(parent_scope, record):
    """Expose the need as ordinary child output without changing native liveness."""
    from engine.subagent_store import child_id
    identity = child_id(parent_scope, record)
    request = load_request({"root": parent_scope.get("root"), "chat_id": identity}) if identity else None
    result = copy.deepcopy(record)
    if request and not result.get("resolution"):
        from engine.subagent_resolution import incomplete_terminal
        # Keep the denial for review. A later native final answer can document
        # successful work using another route, without changing any grants.
        final, final_at = result.get("terminalAnswer"), result.get("terminalAnswerAt")
        denied_at = request.get("createdAt")
        if ((result.get("nativeStatus") or result.get("status")) in ("completed", "complete")
                and isinstance(final, str) and final.strip() and not incomplete_terminal(final)
                and isinstance(final_at, (float, int)) and isinstance(denied_at, (float, int))
                and final_at >= denied_at):
            result.pop("permissionRequest", None)
            result["previousPermissionRequest"] = request
            return result
        result.pop("previousPermissionRequest", None)
        result.update(status="waiting", permissionRequest=request)
        for key in ("output", "answerText"):
            if request["message"] not in str(result.get(key) or ""):
                result[key] = str(result.get(key) or "") + "\n\n" + request["message"]
    return result
