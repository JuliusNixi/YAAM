"""Native ACP transport presented to YAAM's existing Qwen event renderer.

The underlying process is the installed, unmodified qwen --acp. Permission
decisions retain the native options; tool arguments and MCP envelopes are never
rewritten here. Raw JSON-RPC is reserved for host context controls.
"""
from collections import deque
import json
import re
import uuid

from engine.errors import EngineError

# Qwen reports a PreToolUse denial twice: as this host message and as the
# tool's failed result, which is what the model receives. The message is an
# English diagnostic addressed to the model, not part of the answer.
HOOK_DENIAL = "✗ **PreToolUse blocked**: "


def acp_argv(argv):
    result, index = [], 0
    while index < len(argv):
        value = argv[index]
        if value in ("--input-format", "--output-format"):
            index += 2
            continue
        if value == "--include-partial-messages":
            index += 1
            continue
        result.append(value)
        index += 1
    return [*result, "--acp"]


class QwenACPProcess:
    def __init__(self, argv, cwd, timeout_ms, env, *, process_factory):
        from engine.mcp_inject import acp_mcp_servers
        self.mcp_servers = acp_mcp_servers("qwen", argv, env)
        self.inner = process_factory(acp_argv(argv), cwd, timeout_ms, env)
        self.session_id = ""
        self.pending = {}
        self.permissions = {}
        self.output = deque()
        self.tools = {}
        self.answer = ""
        self.segment = None
        self.native_mode = argv[argv.index("--approval-mode") + 1] if "--approval-mode" in argv else None

    def __getattr__(self, name):
        return getattr(self.inner, name)

    @property
    def _deadline(self):
        return self.inner._deadline

    @_deadline.setter
    def _deadline(self, value):
        self.inner._deadline = value

    def __enter__(self):
        self.inner.__enter__()
        return self

    def __exit__(self, *args):
        return self.inner.__exit__(*args)

    def _rpc(self, method, params, pending):
        identity = "YAAM-acp-" + uuid.uuid4().hex
        self.pending[identity] = pending
        self.inner.send({"jsonrpc": "2.0", "id": identity, "method": method, "params": params})

    def _control_response(self, identity, body=None, error=None):
        return {"type": "control_response", "response": {"request_id": identity,
            "subtype": "error" if error else "success", **({"error": error} if error else {"response": body or {}})}}

    def send(self, value):
        if value.get("jsonrpc") == "2.0":
            return self.inner.send(value)
        kind = value.get("type")
        if kind == "control_response":
            response = value.get("response") or {}
            permission = self.permissions.pop(response.get("request_id"), None)
            if permission is None:
                raise EngineError("Unknown Qwen ACP permission response.")
            body = response.get("response") or {}
            allowed = response.get("subtype") == "success" and body.get("behavior") == "allow"
            # ACP cannot rewrite tool inputs; the authenticated native hooks
            # already implement YAAM's MCP transport independently.
            options = permission.get("options", [])
            selected = next((o for o in options if o.get("kind") == "allow_once"
                and "switch" not in str(o.get("optionId", "")).lower()), None) if allowed else None
            outcome = {"outcome": "selected", "optionId": selected["optionId"]} if selected else {"outcome": "cancelled"}
            result = {"outcome": outcome}
            answers = (body.get("updatedInput") or {}).get("answers")
            if selected and permission.get("tool") == "ask_user_question" and isinstance(answers, dict):
                # Qwen indexes answers by the native zero-based position;
                # the shared host question UI returns keys by question text.
                result["answers"] = {str(index): answers[question["question"]]
                    for index, question in enumerate(permission.get("questions", []))
                    if isinstance(question, dict) and isinstance(answers.get(question.get("question")), str)}
            return self.inner.send({"jsonrpc": "2.0", "id": permission["id"], "result": result})
        if kind == "user":
            if not self.session_id or value.get("session_id") != self.session_id:
                raise EngineError("Qwen ACP input belongs to a different session.")
            self.answer = ""
            self.segment = None
            return self._rpc("session/prompt", {"sessionId": self.session_id,
                "prompt": [{"type": "text", "text": (value.get("message") or {}).get("content", "")}]}, ("prompt", None))
        if kind != "control_request":
            raise EngineError("Unsupported host message for Qwen ACP.")
        request = value.get("request") or {}
        subtype, identity = request.get("subtype"), value.get("request_id")
        if subtype == "initialize":
            return self._rpc("initialize", {"protocolVersion": 1,
                "clientInfo": {"name": "YAAM", "version": "1"}, "clientCapabilities": {
                    "fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}}, ("initialize", identity))
        if subtype == "interrupt":
            # Use the request form so the existing host waits for the native
            # acknowledgement instead of treating a written notification as one.
            return self._rpc("session/cancel", {"sessionId": self.session_id}, ("interrupt", identity))
        if subtype == "get_context_usage":
            return self._rpc("qwen/status/session/context_usage", {"sessionId": self.session_id,
                "detail": request.get("show_details") is True}, ("context", identity))
        self.output.append(self._control_response(identity, error="This control is unavailable in Qwen ACP: " + str(subtype)))

    def _assistant(self, content, identity=None, usage=None, parent=None):
        return {"type": "assistant", "session_id": self.session_id,
            **({"parent_tool_use_id": parent} if parent else {}), "message": {
            "id": identity or "acp-" + uuid.uuid4().hex, "role": "assistant", "content": content,
            **({"usage": usage} if usage else {})}}

    def _result(self, reason, error=None):
        failed = bool(error) or reason not in ("end_turn", "stop_sequence")
        # ACP already delivered the answer as chunks. A synthetic aggregate
        # here would replay earlier messages through the SDK renderer.
        return {"type": "result", "session_id": self.session_id, "subtype": "error_during_execution" if failed else "success",
            "is_error": failed, "result": "", **({"error": {"message": str(error or reason)}} if failed else {})}

    def _hook_denial(self, text):
        """Qwen's own denial notice for a tool call it announced and has not settled."""
        if not text.startswith(HOOK_DENIAL):
            return False
        rest = text[len(HOOK_DENIAL):]
        return any(saved.get("name") and not saved.get("done") and rest.startswith(saved["name"] + " - ")
                   for saved in self.tools.values())

    def _translate(self, event):
        pending = self.pending.pop(event.get("id"), None) if not event.get("method") else None
        if pending:
            phase, identity = pending
            error = event.get("error")
            if error:
                detail = error.get("message", str(error)) if isinstance(error, dict) else str(error)
                return [self._result("error", detail)] if phase == "prompt" else [self._control_response(identity, error=detail)]
            result = event.get("result") or {}
            if phase == "initialize":
                self._rpc("session/new", {"cwd": self.cwd, "mcpServers": self.mcp_servers}, ("new", identity))
                return []
            if phase == "new":
                self.session_id = result.get("sessionId") or ""
                if not self.session_id:
                    return [self._control_response(identity, error="Qwen ACP returned no session id.")]
                observed_mode = (result.get("modes") or {}).get("currentModeId")
                if self.native_mode and observed_mode != self.native_mode:
                    return [self._control_response(identity, error="Qwen ACP did not retain the selected permission mode.")]
                return [{"type": "system", "subtype": "init", "session_id": self.session_id,
                    "permission_mode": observed_mode}, self._control_response(identity, {"session_id": self.session_id})]
            if phase == "context":
                return [self._control_response(identity, {"subtype": "get_context_usage", **(result.get("usage") or {})})]
            if phase == "interrupt":
                return [self._control_response(identity, {"subtype": "interrupt"})]
            return [self._result(result.get("stopReason"))]
        method, params = event.get("method"), event.get("params") or {}
        if method == "session/request_permission":
            from engine.child_permission_requests import deny_native_interaction
            tool = params.get("toolCall") or {}
            from engine.permission_clis import _implicit_mcp_tool
            denied = None if _implicit_mcp_tool(tool) else deny_native_interaction({"tool": tool.get("title") or "Tool",
                "detail": str(tool.get("rawInput") or tool.get("content") or tool)},
                event=params, parent_native_id=self.session_id, require_identity=True)
            if denied:
                self.inner.send({"jsonrpc": "2.0", "id": event["id"], "result": {"outcome": {"outcome": "cancelled"}}})
                return []
            if params.get("sessionId") != self.session_id:
                self.inner.send({"jsonrpc": "2.0", "id": event["id"], "result": {"outcome": {"outcome": "cancelled"}}})
                return []
            call = params.get("toolCall") or {}
            identity = "acp-permission-" + uuid.uuid4().hex
            self.permissions[identity] = {"id": event["id"], "options": params.get("options", []),
                "tool": (call.get("_meta") or {}).get("toolName"),
                "questions": (call.get("rawInput") or {}).get("questions", [])}
            return [{"type": "control_request", "request_id": identity, "request": {"subtype": "can_use_tool",
                "tool_name": (call.get("_meta") or {}).get("toolName") or call.get("title", ""),
                "tool_use_id": call.get("toolCallId"), "input": call.get("rawInput") or {}}}]
        if method == "craft/drainMidTurnQueue" and "id" in event:
            self.inner.send({"jsonrpc": "2.0", "id": event["id"], "result": {"messages": []}})
            return []
        if method == "_qwencode/start_turn" and "id" in event:
            # YAAM already queues authenticated parent followups when a native
            # child finishes. ACP also offers autonomous notification turns;
            # defer those through the native admission protocol so they cannot
            # race the host's turn/permission/context transaction.
            self.inner.send({"jsonrpc": "2.0", "id": event["id"], "result": {"accepted": False}})
            return []
        if method == "_qwencode/end_turn":
            # Autonomous background/goal terminals do not belong to a host
            # prompt. Only the correlated session/prompt response can finish
            # that turn; projecting both would finalize it twice.
            return []
        if method != "session/update":
            if method and "id" in event:
                self.inner.send({"jsonrpc": "2.0", "id": event["id"], "error": {
                    "code": -32601, "message": "Unsupported Qwen ACP host request: " + method}})
                return []
            # Host context RPC receipts pass through without a lossy projection.
            return [event] if "id" in event and not method else []
        if params.get("sessionId") != self.session_id:
            return []
        update = params.get("update") or {}
        kind, metadata = update.get("sessionUpdate"), update.get("_meta") or {}
        parent = metadata.get("parentToolCallId")
        task = metadata.get("backgroundTask") or {}
        if (metadata.get("source") == "background_task_completed" and task.get("taskId")
                and task.get("status") in ("completed", "failed", "stopped", "cancelled")):
            return [{"type": "system", "subtype": "task_notification", "session_id": self.session_id, "data": {
                "task_id": task["taskId"], "tool_use_id": task.get("toolUseId"), "status": task["status"]}}]
        if kind in ("agent_message_chunk", "agent_thought_chunk"):
            content = update.get("content") or {}
            text = content.get("text") if content.get("type") == "text" else None
            if not text or metadata.get("source") in ("background_notification", "background_task_completed"):
                return []
            if kind == "agent_message_chunk" and self._hook_denial(text):
                return []
            # ACP renders native hook denials as message chunks as well as tool
            # results. Those diagnostics may carry an authentication challenge.
            from engine.native_mcp_routing import qwen_public_auth_content
            text = qwen_public_auth_content(text)
            if kind == "agent_message_chunk" and not parent:
                self.answer += text
            if self.segment is None or self.segment["kind"] != kind or self.segment.get("parent") != parent:
                self.segment = {"kind": kind, "parent": parent, "text": "", "id": "acp-" + uuid.uuid4().hex}
            self.segment["text"] += text
            return [self._assistant([{"type": "thinking", "thinking": self.segment["text"]}
                if kind == "agent_thought_chunk" else {"type": "text", "text": self.segment["text"]}], self.segment["id"], parent=parent)]
        if kind in ("tool_call", "tool_call_update"):
            self.segment = None
            identity = update.get("toolCallId")
            if not identity:
                return []
            saved = self.tools.setdefault(identity, {})
            if parent:
                saved["parent"] = parent
            parent = saved.get("parent")
            if metadata.get("toolName"):
                saved["name"] = metadata["toolName"]
            if isinstance(update.get("rawInput"), dict):
                saved["input"] = update["rawInput"]
            output = []
            if metadata.get("subagentSessionReady") is True:
                saved["ready_observed"] = True
            status = update.get("status")
            if not saved.get("emitted") and saved.get("name") and "input" in saved and status in ("in_progress", "completed", "failed"):
                saved["emitted"] = True
                output.append(self._assistant([{"type": "tool_use", "id": identity, "name": saved["name"], "input": saved["input"]}], parent=parent))
            # Readiness can be Qwen's first announcement of this call. Register
            # its assignment before binding the native alias; otherwise fast
            # child calls see no creation snapshot for their actual identity.
            if saved.get("ready_observed") and saved.get("emitted") and saved.get("name") == "agent" and not saved.get("ready"):
                saved["ready"] = True
                output.append({"type": "system", "subtype": "qwen_child_ready", "session_id": self.session_id,
                    "data": {"tool_use_id": identity, "subagent_type": saved.get("input", {}).get("subagent_type")}})
            if status in ("completed", "failed") and not saved.get("done"):
                saved["done"] = True
                text = "\n".join(str((row.get("content") or {}).get("text", "")) for row in update.get("content", [])
                                 if isinstance(row, dict) and row.get("type") == "content")
                if not text and update.get("rawOutput") is not None:
                    text = json.dumps(update["rawOutput"], ensure_ascii=False)
                output.append({"type": "user", "session_id": self.session_id,
                    **({"parent_tool_use_id": parent} if parent else {}), "message": {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": identity, "content": text, "is_error": status == "failed"}]}})
                if saved.get("name") == "agent" and status == "completed":
                    match = re.search(r"task_id:\s*([A-Za-z0-9_-]+)", text)
                    if match:
                        output.append({"type": "system", "subtype": "task_started", "session_id": self.session_id, "data": {
                            "task_id": match.group(1), "tool_use_id": identity,
                            "subagent_type": saved["input"].get("subagent_type"), "description": saved["input"].get("description")}})
            return output
        return []

    def receive(self, timeout=0.1):
        if self.output:
            return self.output.popleft()
        event = self.inner.receive(timeout)
        if event is None:
            return None
        self.output.extend(self._translate(event))
        return self.output.popleft() if self.output else None

    def poll(self):
        return self.receive(0)
