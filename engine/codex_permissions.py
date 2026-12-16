"""Interactive Codex CLI transport for chat.

The app-server protocol is translated into the same exec events consumed by the
shared Transcript parser. Permission decisions never depend on generated prose.
Protocol shapes were checked against codex 0.154.0's generated JSON schema.
"""

import copy
import json
import math
import os
from pathlib import Path
import time

from engine.errors import EngineError


def _dump(value):
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2)


def _detail(*parts):
    return "\n\n".join(_dump(part) for part in parts if part not in (None, "", {}, []))


def _answers(reply, identity):
    values = (reply.get("answers") or {}).get(identity, [])
    if isinstance(values, str):
        values = [values]
    return [str(value) for value in values] if isinstance(values, list) else []


def _form_options(schema):
    options = schema.get("oneOf") or schema.get("anyOf")
    if isinstance(options, list):
        return [(str(option.get("title") or option.get("const")), option.get("const"))
                for option in options if isinstance(option, dict) and "const" in option]
    values = schema.get("enum") or []
    names = schema.get("enumNames") or []
    return [(str(names[index] if index < len(names) else value), value)
            for index, value in enumerate(values)]


def _form_questions(schema):
    questions = []
    for identity, field in (schema.get("properties") or {}).items():
        if not isinstance(field, dict):
            continue
        multiple = field.get("type") == "array"
        options = _form_options(field.get("items") or {}) if multiple else _form_options(field)
        if field.get("type") == "boolean":
            options = [("Yes", True), ("No", False)]
        questions.append({
            "id": identity, "header": str(field.get("title") or identity),
            "question": str(field.get("description") or field.get("title") or identity),
            "options": [{"label": label, "description": ""} for label, _ in options],
            "multiSelect": multiple,
            "isSecret": field.get("format") == "password",
        })
    return questions


def _form_content(schema, reply):
    """Convert GUI strings to native MCP form types; never invent required data."""
    content = {}
    required = schema.get("required") or []
    for identity, field in (schema.get("properties") or {}).items():
        if not isinstance(field, dict):
            raise ValueError("Unsupported form field: " + identity)
        values = _answers(reply, identity)
        if not values or values == [""]:
            if identity in required:
                raise ValueError("A response is required for: " + identity)
            continue
        kind = field.get("type", "string")
        options = _form_options(field.get("items") or {}) if kind == "array" else _form_options(field)
        def choice(value):
            for label, actual in options:
                if value == label or value == str(actual):
                    return actual
            if options:
                raise ValueError("Choose a listed option for: " + identity)
            return value
        if kind == "array":
            value = list(dict.fromkeys(choice(value) for value in values))
            if field.get("minItems") is not None and len(value) < field["minItems"]:
                raise ValueError("Select more options for: " + identity)
            if field.get("maxItems") is not None and len(value) > field["maxItems"]:
                raise ValueError("Select fewer options for: " + identity)
        elif kind == "boolean":
            normalized = values[0].lower()
            if normalized not in ("yes", "no", "true", "false", "1", "0"):
                raise ValueError("Answer Yes or No for: " + identity)
            value = normalized in ("yes", "true", "1")
        elif kind in ("integer", "number"):
            value = float(values[0])
            if not math.isfinite(value) or kind == "integer" and not value.is_integer():
                raise ValueError("Enter a valid number for: " + identity)
            if kind == "integer":
                value = int(value)
            if field.get("minimum") is not None and value < field["minimum"]:
                raise ValueError("The value is too small for: " + identity)
            if field.get("maximum") is not None and value > field["maximum"]:
                raise ValueError("The value is too large for: " + identity)
        elif kind == "string":
            value = choice(values[0])
            if field.get("minLength") is not None and len(value) < field["minLength"]:
                raise ValueError("The response is too short for: " + identity)
            if field.get("maxLength") is not None and len(value) > field["maxLength"]:
                raise ValueError("The response is too long for: " + identity)
        else:
            # Standard MCP forms use primitives. Rich openai/form extensions
            # are deliberately not advertised by this client.
            raise ValueError("Unsupported form field: " + identity)
        content[identity] = value
    return content


class CodexProtocol:
    """Native request/notification adapter, independent of process transport."""

    def __init__(self, transcript, tracker, cwd, extra_env=None, permission_mode="ask", on_interaction=None, compaction=False):
        self.transcript = transcript
        self.tracker = tracker
        self.cwd = cwd
        self.extra_env = extra_env
        self.on_interaction = on_interaction
        self.compaction = compaction
        self.items = {}
        self.approval_items = {}
        self.state = {"started": set(), "since": time.time()}
        self.thread_id = None
        self.turn_id = None
        self.retired_turn_ids = set()
        self.completed = False
        self.failure = None
        self.cancelled = False
        from engine.codex_assignment import CodexAssignmentCapture
        self.assignment_capture = CodexAssignmentCapture()
        from engine.codex_agent_status import CodexAgentStatus
        self.agent_status = CodexAgentStatus()

    def interact(self, request):
        # The native approval policy/reviewer decides which requests surface.
        # Any request that still reaches the client requires its actual reply,
        # including in full-access and automatic-review configurations.
        from engine.child_permission_requests import deny_native_interaction
        denied = deny_native_interaction(request)
        if denied:
            return denied
        if not callable(self.on_interaction):
            return {"decision": "deny"}
        reply = self.on_interaction(request)
        return reply if isinstance(reply, dict) else {"decision": "deny"}

    def request(self, method, params):
        if self.compaction:
            from engine.compaction import TOOL_ERROR
            raise EngineError(TOOL_ERROR)
        from engine.child_permission_requests import deny_native_interaction
        caller = dict(params)
        if not caller.get("threadId") and not caller.get("conversationId"):
            item_id = params.get("itemId") or params.get("callId")
            threads = {thread for thread, identity in self.approval_items if identity == item_id and thread}
            if len(threads) == 1:
                caller["threadId"] = next(iter(threads))
            elif len(threads) > 1:
                caller["agent_id"] = "ambiguous-native-permission"
        denied = deny_native_interaction({"tool": method, "detail": _detail(
            params.get("reason"), params.get("command"), params.get("fileChanges"), params.get("permissions"),
            params.get("message"))}, event=caller, parent_native_id=self.thread_id, require_identity=True)
        if denied:
            if method == "item/tool/requestUserInput":
                return {"answers": {}}
            if method == "mcpServer/elicitation/request":
                return {"action": "decline"}
            if method == "item/permissions/requestApproval":
                return {"permissions": {}, "scope": "turn"}
            if method in ("execCommandApproval", "applyPatchApproval"):
                return {"decision": {"denied": {"rejection": denied["message"]}}}
            if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
                return {"decision": "decline"}
        if method == "item/tool/requestUserInput":
            questions = [question for question in params.get("questions", []) if isinstance(question, dict)]
            reply = self.interact({"kind": "question", "title": "Question from the model", "detail": "", "questions": questions})
            return {"answers": {question["id"]: {"answers": _answers(reply, question["id"])}
                                for question in questions if isinstance(question.get("id"), str)}}
        if method == "mcpServer/elicitation/request":
            return self.elicitation(params)
        command = method in ("item/commandExecution/requestApproval", "execCommandApproval")
        files = method in ("item/fileChange/requestApproval", "applyPatchApproval")
        permissions = method == "item/permissions/requestApproval"
        if not (command or files or permissions):
            return None
        request_thread = params.get("threadId") or params.get("conversationId") or self.thread_id
        identity = params.get("itemId") or params.get("callId")
        item = self.approval_items.get((request_thread, identity)) or {}
        if not item and request_thread in (None, self.thread_id):
            item = self.items.get(identity, {})
        request = {
            "kind": "permission", "title": "Run command" if command else "Change files" if files else "Additional permissions",
            "tool": "Shell" if command else "Files" if files else "Permissions",
            "detail": _detail(params.get("reason"), params.get("command") or item.get("command"), params.get("cwd") or item.get("cwd"),
                              params.get("fileChanges") or item.get("changes"), params.get("grantRoot"),
                              params.get("permissions"), params.get("networkApprovalContext")),
        }
        allowed = self.interact(request).get("decision") == "allow"
        if permissions:
            requested = params.get("permissions")
            granted = {key: copy.deepcopy(value) for key, value in (requested or {}).items()
                       if key in ("fileSystem", "network")} if allowed and isinstance(requested, dict) else {}
            return {"permissions": granted, "scope": "turn"}
        if method in ("execCommandApproval", "applyPatchApproval"):
            return {"decision": "approved" if allowed else {"denied": {"rejection": "Denied by the user."}}}
        return {"decision": "accept" if allowed else "decline"}

    def elicitation(self, params):
        from engine.child_permission_requests import deny_native_interaction
        if deny_native_interaction({"tool": "MCP elicitation", "detail": params.get("message")},
                                   event=params, parent_native_id=self.thread_id):
            return {"action": "decline"}
        schema = params.get("requestedSchema") or {}
        meta = params.get("_meta") or params.get("meta") or {}
        if not isinstance(meta, dict):
            meta = {}
        if not isinstance(schema, dict):
            return {"action": "decline"}
        mode = params.get("mode", "form")
        is_permission = (mode == "form" and meta.get("codex_approval_kind") == "mcp_tool_call"
                         and not schema.get("properties") and not meta.get("codex_requires_user_input"))
        request = {
            "kind": "permission" if is_permission else "question",
            "title": "Tool permission" if is_permission else "Question from the model",
            "tool": str(meta.get("tool_name") or params.get("serverName") or "MCP"),
            "detail": _detail(params.get("message"), meta.get("tool_params"), params.get("url")),
        }
        if not is_permission:
            request["questions"] = _form_questions(schema)
            if not request["questions"]:
                request["questions"] = [{"id": "confirm", "header": "Confirm", "question": str(params.get("message") or "Continue?"),
                                          "options": [{"label": "Continue", "description": ""}, {"label": "Cancel", "description": ""}]}]
        while True:
            reply = self.interact(request)
            if reply.get("decision") == "deny" or _answers(reply, "confirm") == ["Cancel"]:
                return {"action": "decline"}
            if is_permission:
                return {"action": "accept", "content": {}}
            if mode == "url":
                # URL authentication is completed by the user, never by Auto.
                return {"action": "accept"} if _answers(reply, "confirm") == ["Continue"] else {"action": "decline"}
            try:
                content = _form_content(schema, reply)
            except (ValueError, TypeError) as error:
                request["detail"] = _detail(params.get("message"), str(error))
                if not callable(self.on_interaction):
                    return {"action": "decline"}
                continue
            if not schema.get("properties") and _answers(reply, "confirm") != ["Continue"]:
                return {"action": "decline"}
            return {"action": "accept", "content": content}

    def apply_item(self, phase, raw, event_state=None):
        from engine.stream import apply_codex_event
        if self.compaction:
            from engine.compaction import reject_tool_event
            reject_tool_event("openai", {"method": "item/started", "params": {"item": raw}})

        item = copy.deepcopy(raw)
        kind = item.get("type")
        if kind in ("subAgentActivity", "sub_agent_activity"):
            hub = self.state.get("subagents")
            if hub is not None:
                child = self.agent_status.activity(hub, self.thread_id, item)
                self.assignment_capture.activity(item, child)
                controller = self.state.get("native_subagent_control")
                if child is not None and controller is not None:
                    controller.read_child_context(child.id)
            return
        names = {"agentMessage": "agent_message", "commandExecution": "command_execution",
                 "fileChange": "file_change", "mcpToolCall": "mcp_tool_call", "dynamicToolCall": "dynamic_tool_call",
                 "webSearch": "web_search", "imageView": "image_view", "imageGeneration": "image_generation"}
        item["type"] = names.get(kind, kind)
        if kind == "reasoning":
            item["text"] = "\n\n".join(item.get("summary") or item.get("content") or [])
        elif kind == "commandExecution":
            item["aggregated_output"] = item.get("aggregatedOutput") or ""
            item["exit_code"] = item.get("exitCode")
        elif kind == "fileChange":
            for change in item.get("changes") or []:
                if isinstance(change, dict) and isinstance(change.get("kind"), dict):
                    change["kind"] = change["kind"].get("type", "update")
        elif kind == "dynamicToolCall":
            item["result"] = {"content": [
                {"type": "text", "text": content.get("text", "")} if content.get("type") == "inputText" else
                {"type": "image_url", "image_url": content.get("imageUrl")} if content.get("type") == "inputImage" else
                {"type": "audio_url", "url": content.get("audioUrl")}
                for content in item.get("contentItems") or [] if isinstance(content, dict)]}
        elif kind == "functionCallOutput":
            item.update(type="custom_tool_call", tool=item.get("name") or "Tool", result=item.get("output"))
        elif kind == "collabAgentToolCall":
            from engine.subagents import spawn_fields

            fields = spawn_fields("collabAgentToolCall", item)
            from engine.codex_assignment import v1_task_title
            explicit_title = v1_task_title(item.get("prompt"))
            if explicit_title:
                fields.update(title=explicit_title, title_source="task")
            operation = item.get("tool")
            spawning = not operation or operation in ("spawnAgent", "spawn_agent", "collabAgentToolCall")
            if spawning and event_state is None:
                hub = self.state.get("subagents")
                receivers = raw.get("receiverThreadIds")
                if (hub is not None and raw.get("senderThreadId") == self.thread_id
                        and isinstance(receivers, list) and len(receivers) == 1 and receivers[0] != self.thread_id):
                    # v1 announces the call before its receiver UUID exists.
                    # Canonicalize using this explicit native association, so
                    # child controls never send a tool-call ID as a thread ID.
                    child = hub.ensure(receivers[0], title=fields["title"], title_source=fields["title_source"], correlate_spawn=False)
                    hub.alias(child.id, raw.get("id"))
                else:
                    # Display the pending call, but do not create a phantom
                    # child keyed by the call ID while its UUID is unknown.
                    event_state = {key: value for key, value in self.state.items() if key != "subagents"}
            item.update(type="custom_tool_call", tool="collabAgentToolCall" if spawning else operation,
                        arguments={"title": fields["title"], "title_source": fields["title_source"], "subagent_type": fields["type"],
                                   "prompt": fields["input"]},
                        result={"agentsStates": item.get("agentsStates"),
                                "receiverThreadIds": item.get("receiverThreadIds")})
        elif kind == "plan":
            item.update(type="custom_tool_call", tool="Plan", result=item.get("text"))
        apply_codex_event(self.transcript, {"type": "item." + phase, "item": item},
                          event_state if event_state is not None else self.state,
                          cwd=self.cwd, extra_env=self.extra_env)
        if kind == "collabAgentToolCall" and phase == "completed":
            child = self.assignment_capture.collab(self.state.get("subagents"), self.thread_id, raw)
            controller = self.state.get("native_subagent_control")
            if child is not None:
                from engine.native_subagent_control import record_native_availability
                record_native_availability(self.state, True)
            if child is not None and controller is not None:
                controller.read_child_context(child.id)

    def _render_item_event(self, method, params, event_state=None):
        # Native item IDs are local to each thread. Apply snapshots and deltas
        # with the same decoder but keep their mutable accumulators separate.
        items = self.items if event_state is None else event_state.setdefault("native_items", {})
        if method in ("item/started", "item/completed"):
            raw = params.get("item")
            if isinstance(raw, dict):
                items[raw.get("id")] = copy.deepcopy(raw)
                self.apply_item(method.split("/")[1], raw, event_state)
        elif method in ("item/agentMessage/delta", "item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/plan/delta"):
            identity = params.get("itemId")
            kind = "reasoning" if "/reasoning/" in method else "plan" if "/plan/" in method else "agentMessage"
            item = items.setdefault(identity, {"id": identity, "type": kind})
            delta = params.get("delta") or ""
            if kind == "reasoning":
                field = "summary" if "summaryTextDelta" in method else "content"
                index = params.get("summaryIndex" if field == "summary" else "contentIndex", 0)
                if not isinstance(index, int) or not 0 <= index < 10000:
                    return
                pieces = item.setdefault(field, [])
                while len(pieces) <= index:
                    pieces.append("")
                pieces[index] += delta
            else:
                item["text"] = item.get("text", "") + delta
            self.apply_item("updated", item, event_state)
        elif method == "item/fileChange/patchUpdated":
            item = items.get(params.get("itemId"))
            if item is not None and isinstance(params.get("changes"), list):
                item["changes"] = copy.deepcopy(params["changes"])
        elif method == "turn/plan/updated":
            self.apply_item("updated", {"id": "turn-plan", "type": "todo_list", "items": [
                {"text": step.get("step", ""), "completed": step.get("status") == "completed"}
                for step in params.get("plan") or [] if isinstance(step, dict)]}, event_state)

    def _subagent_notification(self, thread_id, method, params):
        hub = self.state.get("subagents")
        if hub is None:
            return
        from engine.subagents import spawn_fields

        metadata = params.get("thread") if method == "thread/started" else None
        if isinstance(metadata, dict):
            source = metadata.get("source")
            subagent = source.get("subAgent") if isinstance(source, dict) else None
            spawn = subagent.get("thread_spawn") if isinstance(subagent, dict) else None
            fields = spawn_fields("", {**(spawn if isinstance(spawn, dict) else {}), **metadata})
            session = hub.ensure(thread_id, title=fields["title"], kind=fields["type"], prompt=fields["input"],
                                 title_source=fields["title_source"])
            path = (spawn or {}).get("agent_path") if isinstance(spawn, dict) else None
            path = path or metadata.get("agentPath")
            if isinstance(path, str) and path:
                session = hub.alias(session.id, path) or session
        else:
            session = hub.ensure(thread_id)
        session.feed_context("openai", {"method": method, "params": params})
        saved = self.transcript
        if hub.parent_transcript is None:
            hub.parent_transcript = saved
        self.transcript = session.transcript
        try:
            raw = params.get("item")
            if method in ("item/started", "item/completed") and isinstance(raw, dict) and raw.get("type") == "userMessage":
                from engine.codex_assignment import v1_task_title
                content = raw.get("content") or []
                task = "\n".join(part.get("text", "") for part in content
                                 if isinstance(part, dict) and part.get("type") in ("text", "inputText"))
                if task and method == "item/completed":
                    identity = raw.get("clientUserMessageId") or raw.get("id")
                    if identity and any(item.get("id") == identity for item in session.messages):
                        return
                    if not session.input and not getattr(session, "input_capture", None):
                        fields = spawn_fields("", {"message": task})
                        hub.ensure(thread_id, title=fields["title"], prompt=task,
                                   title_source=fields["title_source"])
                    controller = self.state.get("native_subagent_control")
                    source = controller.input_source(thread_id, task) if controller else None
                    if source is not None:
                        source["inputObserved"] = True
                        identity = source.get("controlId") or identity
                    sender = (source or {}).get("sender") or raw.get("sender") or "parent"
                    # Codex v1 delivers the spawn prompt again as the child's first
                    # userMessage. Use the same assignment ID in either arrival order.
                    first = session.event_state.setdefault("first_user_item", identity)
                    if (identity and identity == first and source is None and sender == "parent"
                            and v1_task_title(task) and task == session.original_input):
                        identity = "assignment:" + session.id
                    if not identity or not any(item.get("id") == identity for item in session.messages):
                        hub.record_input(thread_id, task, sender, message_id=identity,
                                         preserve_status=identity == "assignment:" + session.id)
                return
            if method == "turn/started":
                self.agent_status.turn_started(hub, session, params.get("turn") or {})
            elif method == "turn/completed":
                turn = params.get("turn") or {}
                if not self.agent_status.current_turn(session, turn):
                    return
                for item in turn.get("items") or []:
                    if isinstance(item, dict):
                        self.apply_item("completed", item, event_state=session.event_state)
                if turn.get("status") in ("interrupted", "cancelled"):
                    hub.stop(thread_id)
                elif turn.get("status") in ("completed", "failed"):
                    hub.complete(thread_id, failed=turn.get("status") == "failed", error=turn.get("error"),
                                 native_terminal=True)
            elif method == "error" and not params.get("willRetry"):
                hub.complete(thread_id, failed=True, error=params.get("error") or "Codex execution failed.")
            else:
                self._render_item_event(method, params, session.event_state)
        finally:
            self.transcript = saved
            hub.emit()

    def notification(self, method, params):
        thread_id = params.get("threadId") or (params.get("thread") or {}).get("id")
        if method == "rawResponseItem/completed":
            self.assignment_capture.observe(self.state.get("subagents"), self.thread_id, params)
            self.agent_status.observe(self.state.get("subagents"), self.thread_id, params)
            return
        # Retain exact proposals to correlate legacy native approval IDs.
        # Child approvals never enter the owning chat's user approval UI.
        if method in ("item/started", "item/completed"):
            raw = params.get("item")
            if isinstance(raw, dict) and raw.get("type") in ("fileChange", "commandExecution"):
                self.approval_items[(thread_id or self.thread_id, raw.get("id"))] = copy.deepcopy(raw)
        elif method == "item/fileChange/patchUpdated" and isinstance(params.get("changes"), list):
            item = self.approval_items.setdefault((thread_id or self.thread_id, params.get("itemId")), {})
            item["changes"] = copy.deepcopy(params["changes"])
        if self.thread_id and thread_id and thread_id != self.thread_id:
            # A subagent finishing must not finish the owning chat turn.
            self._subagent_notification(thread_id, method, params)
            return
        turn_id = params.get("turnId") or (params.get("turn") or {}).get("id")
        if turn_id and turn_id in self.retired_turn_ids:
            return
        if not self.compaction:
            from engine.background_tasks import observe_background
            observe_background(self.state, "openai", {"method": method, "params": params})
        self.tracker.feed({"method": method, "params": params})
        if method == "thread/started":
            self.thread_id = (params.get("thread") or {}).get("id") or self.thread_id
            self.state.update(thread_id=self.thread_id, codex_thread_id=self.thread_id)
        elif method == "turn/started":
            self.turn_id = (params.get("turn") or {}).get("id") or self.turn_id
        elif method == "turn/completed":
            turn = params.get("turn") or {}
            for item in turn.get("items") or []:
                if isinstance(item, dict):
                    self.apply_item("completed", item)
            self.completed = True
            self.cancelled = turn.get("status") == "interrupted"
            if turn.get("status") == "failed":
                self.failure = _detail((turn.get("error") or {}).get("message")) or "Codex execution failed."
        elif method == "error" and not params.get("willRetry"):
            error = params.get("error") or {}
            self.failure = _detail(error.get("message") if isinstance(error, dict) else error) or "Codex execution failed."
        else:
            self._render_item_event(method, params)


def _permission_config(config):
    """Enable native questions without replacing existing MCP/app policies."""
    # config/read is already the app-server's effective configuration, including
    # provider credentials and tool-specific permissions. Omitting those tables
    # preserves them rather than rewriting every tool to prompt or approve.
    return {"features.default_mode_request_user_input": True}


def install_file_access_hook(extra_env):
    """Write YAAM's file-access hook into the chat's private CODEX_HOME; returns its hooks.json.

    Codex runs a hook only once its hash is trusted: the session trusts this
    file's hooks through the app server (trust_file_access_hook), no other.
    """
    from engine.chat_isolation import access_scope_file, provider_runtime_env
    scope_file = access_scope_file()
    if scope_file is None:
        return None
    home = provider_runtime_env(extra_env).get("CODEX_HOME")
    if not home:
        return None
    from engine.file_access_hook import codex_hooks
    path = Path(home) / "hooks.json"
    path.write_text(json.dumps(codex_hooks(scope_file)), encoding="utf-8")
    os.chmod(path, 0o600)
    return str(path.resolve())


def trust_edits(listing, hooks_file):
    """config/batchWrite edits that trust the hooks of *hooks_file* in a hooks/list result."""
    edits = []
    for entry in (listing or {}).get("data") or []:
        for hook in entry.get("hooks") or [] if isinstance(entry, dict) else []:
            if not isinstance(hook, dict) or not hook.get("key") or not hook.get("currentHash"):
                continue
            source = hook.get("sourcePath") or ""
            try:
                same = source and Path(source).resolve() == Path(hooks_file).resolve()
            except OSError:
                same = False
            if same and hook.get("trustStatus") != "trusted":
                edits.append({"keyPath": "hooks.state." + json.dumps(hook["key"]) + ".trusted_hash",
                              "mergeStrategy": "upsert", "value": hook["currentHash"]})
    return edits


def _run_codex_interactive(model, effort, message, cwd, timeout_ms=0, on_context=None, mcps=None,
                           on_context_snapshot=None, permission_mode="ask", on_interaction=None, chat_messages=False, compaction=False, on_subagent=None, live_session=None, typing_hints=False):
    from contextlib import nullcontext
    from engine.compaction import codex_compaction_config
    from engine.context import ContextTracker
    from engine.codex_input import CodexInput
    from engine.mcp_inject import llm_mcp
    from engine.codex_catalog import native_catalog
    from engine.permission_rpc import JSONLineProcess, ProcessInterrupted
    from engine.permission_modes import resolve_permission_mode
    from engine.providers import resolve_binary, _with_ask_hint, _strip_permission_warnings
    from engine.stream import Transcript, _flush_write, attach_generated_media

    text_only = compaction or typing_hints
    binary = resolve_binary("codex")
    if not binary:
        raise EngineError("The codex CLI was not found.")
    permissions = {"mode": "never", "sandbox": "read-only", "reviewer": "user"} if text_only else resolve_permission_mode("openai", permission_mode)
    policy, sandbox, reviewer = permissions["mode"], permissions["sandbox"], permissions["reviewer"]
    transcript = Transcript(writer=_flush_write, render_media=not text_only)
    tracker = ContextTracker("openai", model, on_context, on_context_snapshot)
    from engine.live_provider import activate, accepted, rejected, next_idle, reset_deadline, flush_subagents
    if compaction:
        live_session = None
    turn_finished = False
    with (nullcontext(([], {})) if text_only else llm_mcp("openai", mcps, chat_preview_root=cwd, chat_messages=chat_messages)) as (extra_argv, extra_env), native_catalog(binary, model, cwd, extra_env, enabled=not text_only) as (catalog_argv, catalog_info):
        protocol = CodexProtocol(transcript, tracker, cwd, extra_env, permission_mode, on_interaction, text_only)
        from engine.subagents import bind_hub
        bind_hub(protocol.state, None if text_only else on_subagent, lifecycle=not text_only)
        argv = [binary, "app-server", "--listen", "stdio://", *extra_argv, *catalog_argv,
                "-c", "approvals_reviewer=" + json.dumps(reviewer)]
        if model:
            argv.extend(["-c", "model=" + json.dumps(model)])
        if effort:
            argv.extend(["-c", "model_reasoning_effort=" + json.dumps(effort)])
        if catalog_info:
            protocol.state["native_protocol"] = {**catalog_info, "configuredModel": model, "configuredEffort": effort}
        from engine.chat_isolation import current_scope
        for option in ("features.memories=false", "memories.use_memories=false", "memories.generate_memories=false"):
            argv.extend(["-c", option])
        if not text_only:
            argv.extend(["-c", "features.default_mode_request_user_input=true"])
        hooks_file = None if text_only else install_file_access_hook(extra_env)
        with CodexInput(cwd, tools_enabled=not text_only) as inputs, JSONLineProcess(argv, cwd, timeout_ms, extra_env=extra_env) as process:
            from engine.native_subagent_control import bind_native_controls, pump_native_controls, consume_native_control_event
            if not text_only:
                bind_native_controls(protocol.state, process, "openai", live_session)
            if callable(on_interaction):
                protocol.on_interaction = lambda request: process.interact(on_interaction, request)
            pending = {1: "initialize"}
            followups = {}
            next_rpc = 10
            retry_followup = None
            def start_turn(text, identity, item=None):
                bounded_text = inputs.prepare(text)
                from engine.background_tasks import begin_background_turn
                begin_background_turn(protocol.state)
                params = {"threadId": protocol.thread_id, "input": [{"type": "text", "text": bounded_text}],
                          "approvalPolicy": policy, "approvalsReviewer": reviewer}
                if model:
                    params["model"] = model
                if effort:
                    params["effort"] = effort
                pending[identity] = "turn/start"
                if item is not None:
                    followups[identity] = (item, text)
                if protocol.turn_id:
                    protocol.retired_turn_ids.add(protocol.turn_id)
                protocol.completed = False
                protocol.turn_id = None
                protocol.failure = None
                protocol.cancelled = False
                process.send({"id": identity, "method": "turn/start", "params": params})
                reset_deadline(process)

            def turn_result():
                return {"code": -1 if protocol.cancelled else 1 if protocol.failure else 0,
                        "stdout": transcript.text(), "stderr": _detail(protocol.failure, _strip_permission_warnings(process.stderr_text())),
                        "output": transcript.answer_text(), "contextAnswer": transcript.context_answer_text(),
                        "context": tracker.snapshot(), "cancelled": protocol.cancelled}
            def idle_event(event):
                method = event.get("method")
                if not method:
                    return
                params = event.get("params") or {}
                if "id" in event:
                    reply = protocol.request(method, params)
                    process.send({"id": event["id"], "result": reply} if reply is not None else
                                 {"id": event["id"], "error": {"code": -32601, "message": "Unsupported client request: " + method}})
                else:
                    protocol.notification(method, params)
            process.send({"id": 1, "method": "initialize", "params": {
                "clientInfo": {"name": "YAAM", "title": "YAAM", "version": "1.0.0"},
                "capabilities": {"experimentalApi": True}}})
            try:
                while True:
                    if protocol.completed and not followups:
                        if retry_followup is not None:
                            item, text = retry_followup
                            retry_followup = None
                            next_rpc += 1
                            start_turn(text, next_rpc, item)
                            continue
                        if not text_only:
                            attach_generated_media(transcript, cwd=cwd, extra_env=extra_env, state=protocol.state)
                        flush_subagents(protocol.state)
                        transcript.close()
                        turn_finished = True
                        item = next_idle(live_session, turn_result(), process, idle_event, state=protocol.state)
                        if item is None:
                            break
                        text = activate(live_session, item, cwd, active=False)
                        transcript = Transcript(writer=_flush_write, render_media=not text_only)
                        protocol.transcript = transcript
                        protocol.items = {}
                        protocol.state = {"started": set(), "since": time.time(), "thread_id": protocol.thread_id,
                                          "codex_thread_id": protocol.thread_id,
                                          **{key: protocol.state[key] for key in ("subagents", "background_tasks", "native_subagent_control", "native_subagents_available", "provider_identity", "native_protocol", "native_control_tool_inputs", "native_control_tool_receipts", "_parent_failure") if key in protocol.state}}
                        next_rpc += 1
                        start_turn(text, next_rpc, item)
                        turn_finished = False
                        continue
                    if live_session is not None and protocol.turn_id and not protocol.completed and not followups:
                        item = live_session.poll_followup()
                        if item is not None:
                            try:
                                text = activate(live_session, item, cwd, active=True)
                                bounded_text = inputs.prepare(text)
                                next_rpc += 1
                                pending[next_rpc] = "turn/steer"
                                followups[next_rpc] = (item, text)
                                process.send({"id": next_rpc, "method": "turn/steer", "params": {
                                    "threadId": protocol.thread_id, "expectedTurnId": protocol.turn_id,
                                    "input": [{"type": "text", "text": bounded_text}]}})
                            except (ValueError, EngineError) as exc:
                                rejected(live_session, item, exc)
                    pump_native_controls(protocol.state)
                    event = process.receive()
                    if event is None:
                        continue
                    if consume_native_control_event(protocol.state, event):
                        continue
                    method = event.get("method")
                    if method:
                        params = event.get("params") or {}
                        if "id" in event:
                            reply = protocol.request(method, params)
                            process.send({"id": event["id"], "result": reply} if reply is not None else
                                         {"id": event["id"], "error": {"code": -32601, "message": "Unsupported client request: " + method}})
                        else:
                            protocol.notification(method, params)
                        continue
                    identity = event.get("id")
                    operation = pending.pop(identity, None)
                    if not operation:
                        continue
                    followup = followups.pop(identity, None)
                    if event.get("error"):
                        if followup is not None:
                            detail = str(event["error"].get("message") or event["error"])
                            # A completed turn can race turn/steer. The failed
                            # RPC did not consume input: start it on this thread.
                            if operation == "turn/steer" and (protocol.completed or
                                    any(phrase in detail.lower() for phrase in ("no active turn", "not active", "turn mismatch", "expected turn"))):
                                retry_followup = followup
                                if "no active turn" in detail.lower() or "not active" in detail.lower():
                                    protocol.completed = True
                                continue
                            rejected(live_session, followup[0], detail)
                            if operation == "turn/start":
                                protocol.completed = True
                                protocol.failure = detail
                            continue
                        raise EngineError(operation + ": " + str(event["error"].get("message") or event["error"]))
                    if followup is not None:
                        accepted(live_session, followup[0])
                    result = event.get("result") or {}
                    if operation == "initialize":
                        process.send({"method": "initialized"})
                        if hooks_file:
                            # YAAM's file-access hook runs only once Codex trusts it.
                            pending[5] = "hooks/list"
                            process.send({"id": 5, "method": "hooks/list", "params": {"cwds": [str(cwd)]}})
                        else:
                            pending[2] = "config/read"
                            process.send({"id": 2, "method": "config/read", "params": {"cwd": str(cwd), "includeLayers": False}})
                    elif operation == "hooks/list":
                        edits = trust_edits(result, hooks_file)
                        if not edits and not any(hook.get("sourcePath") and Path(hook["sourcePath"]).resolve() == Path(hooks_file).resolve()
                                                 for entry in result.get("data") or [] for hook in entry.get("hooks") or []):
                            raise EngineError("Codex did not load YAAM's file-access hook.")
                        pending[6] = "config/batchWrite"
                        process.send({"id": 6, "method": "config/batchWrite", "params": {
                            "edits": edits, "reloadUserConfig": True}})
                    elif operation == "config/batchWrite":
                        pending[2] = "config/read"
                        process.send({"id": 2, "method": "config/read", "params": {"cwd": str(cwd), "includeLayers": False}})
                    elif operation == "config/read":
                        # Codex needs a rollout for paginated history and child checkpoints.
                        # Scoped chat rollouts live in YAAM's private, per-launch CODEX_HOME.
                        paginated_chat = not text_only and bool(current_scope())
                        params = {"cwd": str(cwd), "ephemeral": not paginated_chat, "approvalPolicy": policy,
                                  "approvalsReviewer": reviewer, "sandbox": sandbox,
                                  "config": codex_compaction_config(result.get("config") or {}) if compaction else _permission_config(result.get("config") or {})}
                        if typing_hints:
                            from engine.typing_hints import codex_config
                            params["config"] = codex_config(result.get("config") or {})
                        if text_only:
                            params["dynamicTools"] = []
                        else:
                            # NEW_TASK is a raw agent_message, not a userMessage.
                            params["experimentalRawEvents"] = True
                            params["historyMode"] = "paginated"
                        if model:
                            params["model"] = model
                        pending[3] = "thread/start"
                        process.send({"id": 3, "method": "thread/start", "params": params})
                    elif operation == "thread/start":
                        expected_sandbox = {"read-only": "readOnly", "workspace-write": "workspaceWrite",
                                            "danger-full-access": "dangerFullAccess"}[sandbox]
                        actual_sandbox = (result.get("sandbox") or {}).get("type")
                        for field, selected, applied in (
                                ("approvalPolicy", policy, result.get("approvalPolicy")),
                                ("approvalsReviewer", reviewer, result.get("approvalsReviewer")),
                                ("sandbox", expected_sandbox, actual_sandbox)):
                            if applied is not None and applied != selected:
                                raise EngineError(f"Codex: {field} = {applied} (requested {selected}).")
                        protocol.thread_id = (result.get("thread") or {}).get("id")
                        if not protocol.thread_id:
                            raise EngineError("Codex did not return a thread identifier.")
                        protocol.state.update(thread_id=protocol.thread_id, codex_thread_id=protocol.thread_id)
                        scope = current_scope()
                        if scope is not None and not scope.get("subagent_parent_chat_id"):
                            from engine.chat_isolation import update_live_scope
                            scope["native_parent_agent_id"] = protocol.thread_id
                            if isinstance(scope.get("derived_scope"), dict):
                                scope["derived_scope"]["native_parent_agent_id"] = protocol.thread_id
                            update_live_scope(scope)
                            if live_session is not None and getattr(live_session, "scope", None):
                                live_session.scope["native_parent_agent_id"] = protocol.thread_id
                                if isinstance(live_session.scope.get("derived_scope"), dict):
                                    live_session.scope["derived_scope"]["native_parent_agent_id"] = protocol.thread_id
                        from engine.codex_assignment import V1_TASK_HINT
                        initial = V1_TASK_HINT + "\n\n" + message if catalog_info else message
                        if typing_hints and live_session is not None:
                            from engine.typing_hints import first_prediction
                            text, item = first_prediction(live_session, process, initial, idle_event, protocol.state)
                            start_turn(text, 4, item)
                        else:
                            start_turn(_with_ask_hint(initial, mcps, system=not text_only, preview=not text_only, model=model, effort=effort), 4)
                    elif operation == "turn/start":
                        protocol.turn_id = (result.get("turn") or {}).get("id")
            except ProcessInterrupted:
                if process.timed_out:
                    raise EngineError("Execution timed out.")
                protocol.cancelled = True
            except EOFError:
                if not protocol.completed:
                    raise EngineError(protocol.failure or _strip_permission_warnings(process.stderr_text()) or "The Codex CLI closed before completing its response.")
            finally:
                from engine.native_subagent_control import close_native_controls
                close_native_controls(protocol.state)
                if protocol.cancelled and protocol.turn_id:
                    try:
                        process.send({"id": 5, "method": "turn/interrupt", "params": {"threadId": protocol.thread_id, "turnId": protocol.turn_id}})
                    except (OSError, EOFError, ProcessInterrupted):
                        pass
                if not text_only:
                    if not turn_finished:
                        attach_generated_media(transcript, cwd=cwd, extra_env=extra_env, state=protocol.state)
                    from engine.subagents import finish_hub
                    finish_hub(protocol.state)
                    if protocol.completed and not protocol.cancelled and hasattr(process, "finish"):
                        process.finish()
                transcript.close()
            stderr = _strip_permission_warnings(process.stderr_text())
        session = None
        # YAAM owns reconstruction. A private runtime is not a global resume token.
    from engine.live_provider import retained_parent_result
    return retained_parent_result({"code": -1 if protocol.cancelled else 1 if protocol.failure else 0,
            "stdout": transcript.text(), "stderr": _detail(protocol.failure, stderr),
            "output": transcript.answer_text(), "context": tracker.snapshot(), "cancelled": protocol.cancelled,
            "contextAnswer": transcript.context_answer_text(),
            **({"nativeProtocol": protocol.state["native_protocol"]} if "native_protocol" in protocol.state else {}),
            **({"providerSession": session} if session else {})}, protocol.state, live_session)


def run_codex_interactive(model, effort, message, cwd, timeout_ms=0, on_context=None, mcps=None,
                          on_context_snapshot=None, permission_mode="ask", on_interaction=None, chat_messages=False, compaction=False, on_subagent=None, live_session=None, typing_hints=False):
    from contextlib import nullcontext
    import os
    import tempfile
    from engine.permission_rpc import ProcessInterrupted
    from engine.runtime import is_cancelled

    try:
        context = tempfile.TemporaryDirectory(prefix="YAAM-compact-codex-", dir=os.environ.get("YAAM_CHAT_TEMP_DIR")) if compaction or typing_hints else nullcontext(cwd)
        with context as directory:
            return _run_codex_interactive(model, effort, message, directory, timeout_ms, on_context, mcps,
                                          on_context_snapshot, permission_mode, on_interaction, chat_messages=chat_messages, compaction=compaction,
                                          on_subagent=on_subagent, live_session=live_session, typing_hints=typing_hints)
    except ProcessInterrupted as error:
        # Cover Stop racing process creation or the very first handshake write.
        if not is_cancelled():
            raise EngineError(str(error)) from error
        return {"code": -1, "stdout": "", "stderr": "", "output": "", "cancelled": True}
