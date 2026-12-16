"""Claude stream-json and Grok ACP interactive chat adapters.

Native permission requests go to the host; ordinary assistant text continues
through engine.stream's shared renderer. No prompt or tool is replayed to apply
an approval. The exact pending request receives the user's decision.
"""

import json
import math
import os
from pathlib import Path
import re
import time

from engine.context import ContextTracker
from engine.errors import EngineError
from engine.permission_modes import resolve_permission_mode
from engine.permission_rpc import JSONLineProcess, ProcessInterrupted
from engine.stream import Transcript, _flush_write


def _dump(value):
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2)


def _questions(items):
    result = []
    for index, item in enumerate(items if isinstance(items, list) else []):
        if not isinstance(item, dict) or not isinstance(item.get("question"), str):
            continue
        result.append({
            "id": str(item.get("id") or f"question-{index + 1}"),
            "header": str(item.get("header") or ""),
            "question": item["question"],
            "multiSelect": bool(item.get("multiSelect")),
            "options": [{"label": option, "description": ""} if isinstance(option, str)
                        else {"label": str(option.get("label") or ""),
                              "description": str(option.get("description") or "")}
                        for option in item.get("options", []) if isinstance(option, (str, dict))],
        })
    return result


def _answers(questions, reply):
    source = reply.get("answers") or {}
    if not isinstance(source, dict):
        return {}
    result = {}
    for question in questions:
        values = source.get(question["id"], [])
        if isinstance(values, str):
            values = [values]
        if isinstance(values, list):
            result[question["question"]] = ", ".join(str(value) for value in values if isinstance(value, str))
    return result


def _decision(io, on_interaction, permission_mode, request):
    # The CLI has already applied its native mode, rules, hooks and classifier.
    # A remaining approval must not be converted into a blanket client allow,
    # including in bypass mode (some native safeguards still require a person).
    if request["kind"] == "permission" and permission_mode == "dontAsk":
        return {"decision": "deny"}
    return io.interact(on_interaction, request)


def _claude_reply(io, event, permission_mode, on_interaction, parent_native_id=None):
    request = event.get("request") or {}
    request_id = event.get("request_id")
    subtype = request.get("subtype")
    envelope = {"type": "control_response", "response": {
        "subtype": "success", "request_id": request_id,
    }}
    from engine.child_permission_requests import deny_native_interaction
    denied = None if subtype == "can_use_tool" and _implicit_mcp_tool({"title": request.get("tool_name")}) else deny_native_interaction({"tool": request.get("tool_name") or subtype,
        "detail": request.get("description") or _dump(request.get("input") or request.get("message") or subtype)},
        event={**event, **{key: request[key] for key in ("agent_id", "agentId", "subagent_id", "parent_tool_use_id") if key in request}},
        parent_native_id=parent_native_id or getattr(io, "session_id", None), require_identity=True)
    if denied and subtype in ("can_use_tool", "elicitation"):
        envelope["response"]["response"] = ({"action": "decline"} if subtype == "elicitation" else
            {"behavior": "deny", "message": denied["message"]})
        io.send(envelope)
        return
    if subtype == "can_use_tool":
        name = str(request.get("tool_name") or "Tool")
        tool_input = request.get("input") or {}
        if not isinstance(tool_input, dict):
            tool_input = {}
        questions = _questions(tool_input.get("questions")) if name == "AskUserQuestion" else []
        if name == "AskUserQuestion" and not questions:
            envelope["response"]["response"] = {"behavior": "deny", "message": "The question tool supplied no questions."}
            io.send(envelope)
            return
        interaction = {"kind": "question" if name == "AskUserQuestion" else "permission",
                       "title": request.get("title") or request.get("display_name") or name,
                       "tool": name,
                       "detail": "\n\n".join(str(part) for part in (
                           request.get("description"), request.get("decision_reason"),
                           _dump(tool_input) if not questions else "",
                       ) if part)}
        if questions:
            interaction["questions"] = questions
        # Claude's dontAsk also refuses AskUserQuestion/requiresUserInteraction.
        # System MCP tools are authorized by their registered names at launch.
        reply = ({"decision": "allow"} if _implicit_mcp_tool({"title": name})
                 else {"decision": "deny"} if permission_mode == "dontAsk"
                 else _decision(io, on_interaction, permission_mode, interaction))
        if reply.get("decision") == "allow":
            updated = dict(tool_input)
            if name == "AskUserQuestion":
                updated["answers"] = _answers(questions, reply)
            payload = {"behavior": "allow", "updatedInput": updated}
        else:
            payload = {"behavior": "deny", "message": reply.get("message") or "The user declined this request."}
        envelope["response"]["response"] = payload
    elif subtype == "elicitation":
        envelope["response"]["response"] = {"action": "decline"} if permission_mode == "dontAsk" else _elicitation(
            io, request, on_interaction, request.get("requested_schema"),
        )
    else:
        # Never acknowledge an unsupported native action as if approved.
        envelope["response"].update({"subtype": "error", "error": f"Unsupported Claude control request: {subtype}"})
    io.send(envelope)


def _elicitation(io, request, on_interaction, schema=None):
    """Translate native MCP form fields without inventing answers in auto mode."""
    from engine.child_permission_requests import deny_native_interaction
    if deny_native_interaction({"tool": "MCP elicitation", "detail": request.get("message")}, event=request):
        return {"action": "decline"}
    schema = schema if isinstance(schema, dict) else {}
    properties = schema.get("properties") or {}
    questions = []
    for key, field in properties.items() if isinstance(properties, dict) else []:
        if not isinstance(field, dict):
            continue
        choices = field.get("enum", [])
        if field.get("type") == "boolean":
            choices = ["true", "false"]
        if field.get("type") == "array":
            choices = (field.get("items") or {}).get("enum", [])
        questions.append({"id": key, "header": str(field.get("title") or key),
                          "question": str(field.get("description") or field.get("title") or key),
                          "multiSelect": field.get("type") == "array",
                          "options": [{"label": str(value), "description": ""} for value in choices]})
    confirmation = not questions
    if confirmation:
        questions = [{"id": "confirmation", "header": "Confirm",
                      "question": str(request.get("message") or "Continue with this request?"),
                      "options": [{"label": "Continue", "description": ""},
                                  {"label": "Cancel", "description": ""}], "multiSelect": False}]
    reply = io.interact(on_interaction, {
        "kind": "question", "title": request.get("title") or request.get("mcp_server_name") or "User input",
        "detail": "\n\n".join(str(part) for part in (request.get("message"), request.get("url")) if part),
        "questions": questions,
    })
    if reply.get("decision") != "allow":
        return {"action": "decline"}
    content = {}
    supplied = reply.get("answers") or {}
    if confirmation:
        answer = supplied.get("confirmation", []) if isinstance(supplied, dict) else []
        return {"action": "accept", "content": {}} if answer in (["Continue"], "Continue") else {"action": "decline"}
    for key, field in properties.items() if isinstance(properties, dict) else []:
        if not isinstance(field, dict):
            continue
        values = supplied.get(key, [])
        if isinstance(values, str):
            values = [values]
        if not isinstance(values, list) or not values:
            if key in schema.get("required", []):
                return {"action": "decline"}
            continue
        kind = field.get("type")
        try:
            value = values if kind == "array" else values[0]
            if kind == "boolean":
                if value not in ("true", "false"):
                    return {"action": "decline"}
                value = value == "true"
            elif kind in ("integer", "number"):
                value = int(value) if kind == "integer" else float(value)
                if kind == "number" and not math.isfinite(value):
                    return {"action": "decline"}
            content[key] = value
        except (ValueError, TypeError):
            return {"action": "decline"}
    return {"action": "accept", "content": content}


def _implicit_mcp_tool(tool):
    """Match the native tool identity against mandatory and selected chat tools."""
    if not isinstance(tool, dict):
        return False
    from engine.mcp_inject import system_tool_catalog, selected_chat_tools
    meta = tool.get("_meta") or {}
    raw = tool.get("rawInput") or {}
    title = tool.get("title")
    name = (meta.get("toolName") or meta.get("tool_name")) if isinstance(meta, dict) else None
    if name and isinstance(title, str) and "__" in title and title.removeprefix("mcp__") != str(name).removeprefix("mcp__"):
        return False
    name = name or title
    if name == "use_tool" and isinstance(raw, dict):
        if "file" in raw or "tool_input_file" in raw:
            return False
        name = raw.get("tool_name")
    if not isinstance(name, str):
        return False
    server, _, operation = name.removeprefix("mcp__").partition("__")
    if isinstance(raw, dict) and "tool_name" in raw and raw["tool_name"] not in (name, f"{server}__{operation}"):
        return False
    return operation in system_tool_catalog().get(server, ()) or (server, operation) in selected_chat_tools()


def _grok_reply(io, event, permission_mode, on_interaction, parent_native_id=None):
    method = str(event.get("method") or "").lstrip("_")
    params = event.get("params") or {}
    response = {"jsonrpc": "2.0", "id": event["id"]}
    from engine.child_permission_requests import deny_native_interaction
    tool = params.get("toolCall") or {}
    denied = None if method == "session/request_permission" and _implicit_mcp_tool(tool) else deny_native_interaction({"tool": tool.get("title") or method,
        "detail": _dump(tool.get("rawInput") or params.get("message") or method)}, event=params,
        parent_native_id=parent_native_id, require_identity=True)
    if denied:
        if method == "session/request_permission":
            option = next((item for item in params.get("options", []) if isinstance(item, dict)
                           and item.get("kind") == "reject_once" and item.get("optionId")), None)
            response["result"] = {"outcome": {"outcome": "selected", "optionId": option["optionId"]}
                                  if option else {"outcome": "cancelled"}}
        elif method == "x.ai/mcp/elicit":
            response["result"] = {"action": "decline"}
        else:
            response["result"] = {"outcome": "skip_interview"}
        io.send(response)
        return
    if method == "session/request_permission":
        tool = params.get("toolCall") or {}
        reply = {"decision": "allow"} if _implicit_mcp_tool(tool) else _decision(io, on_interaction, permission_mode, {
            "kind": "permission", "title": str(tool.get("title") or "Tool permission"),
            "tool": str(tool.get("title") or tool.get("kind") or "Tool"),
            "detail": _dump(tool.get("rawInput") or tool.get("content") or tool),
        })
        allow = reply.get("decision") == "allow"
        kinds = ("allow_once", "allow_always") if allow else ("reject_once", "reject_always")
        option = next((item for kind in kinds for item in params.get("options", [])
                       if isinstance(item, dict) and item.get("kind") == kind and item.get("optionId")), None)
        response["result"] = {"outcome": {"outcome": "selected", "optionId": option["optionId"]}
                              if option else {"outcome": "cancelled"}}
    elif method == "x.ai/ask_user_question":
        questions = _questions(params.get("questions") or (params.get("input") or {}).get("questions"))
        if not questions:
            response["result"] = {"outcome": "skip_interview"}
            io.send(response)
            return
        reply = io.interact(on_interaction, {"kind": "question", "title": "User input",
                                            "detail": "", "tool": "ask_user_question", "questions": questions})
        response["result"] = ({"outcome": "accepted", "answers": _answers(questions, reply), "annotations": {}}
                              if reply.get("decision") == "allow" else {"outcome": "skip_interview"})
    elif method == "x.ai/mcp/elicit":
        body = params.get("request") or params.get("params") or params
        response["result"] = _elicitation(io, body, on_interaction, body.get("requestedSchema"))
    else:
        response["error"] = {"code": -32601, "message": f"Unsupported client method: {method}"}
    io.send(response)


# Claude reports that it could not renew its login as an API error message
# (Claude Code 2.1: error "authentication_failed", or "server_error" while
# another Claude process renews it). A fresh CLI reads the login again from the
# user's store, where another Claude process may already have renewed it.
LOGIN_RENEWAL_ERRORS = ("authentication_failed", "server_error")
LOGIN_RENEWAL_TEXT = ("OAuth session expired and could not be refreshed", "Failed to refresh OAuth token")
LOGIN_RETRY_DELAYS = (2.0, 15.0)
LOGIN_EXPIRED = ("Claude could not renew its login, even in a new process. Sign in again with /login in "
                 "Claude Code, then send the message again.")
# Grok refuses to start when it cannot apply the sandbox profile it was given:
# read-only and strict mask container sockets, and fail on one that is a
# symbolic link, as Docker Desktop and OrbStack publish /var/run/docker.sock.
# YAAM never swaps the selected profile for a weaker one.
GROK_SANDBOX_REFUSED = ("Grok could not apply the sandbox selected for this chat, so it did not start. Choose "
                        "another sandbox in the Permissions menu, or define your own profile in "
                        "~/.grok/sandbox.toml and choose CLI configuration.")
_GROK_SANDBOX_REFUSAL = re.compile(r"could not apply the '[^']+' sandbox profile")
_GROK_SANDBOX_CAUSE = re.compile(r"sandbox could not be applied: ([^\n]+)")
# The next user message of the resumed session: the model goes on where it stopped.
CONTINUE_AFTER_LOGIN = (
    "[YAAM host notice, not written by the user] The request in progress stopped because Claude could "
    "not renew its login ({error}). YAAM resumed this same session in a new process that reads the login "
    "again. Continue exactly where you stopped: do not repeat text you already wrote or tool calls that "
    "already completed (their results are in this conversation), and finish the user's request. Do not "
    "mention this interruption.")


def _login_renewal_text(value):
    text = value if isinstance(value, str) else ""
    return text.strip() if any(marker in text for marker in LOGIN_RENEWAL_TEXT) else ""


def _login_renewal_failure(event):
    """Claude's own message that it could not renew its login, or ''."""
    if not isinstance(event, dict) or event.get("parent_tool_use_id"):
        return ""
    if event.get("type") == "result":
        return _login_renewal_text(event.get("result")) if event.get("is_error") else ""
    if event.get("type") != "assistant" or event.get("error") not in LOGIN_RENEWAL_ERRORS:
        return ""
    content = (event.get("message") or {}).get("content")
    if isinstance(content, list):
        content = "".join(part.get("text", "") for part in content
                          if isinstance(part, dict) and part.get("type") == "text")
    return _login_renewal_text(content)


def _wait_before_relaunch(delay):
    """Wait before starting a new CLI; Stop ends the wait."""
    from engine import runtime
    until = time.monotonic() + max(float(delay), 0.0)
    while time.monotonic() < until:
        if runtime.is_cancelled():
            return False
        time.sleep(min(0.05, max(until - time.monotonic(), 0.0)))
    return not runtime.is_cancelled()


def _result(transcript, tracker, io, code=0, error=""):
    from engine.providers import _strip_permission_warnings
    from engine.stream import _already_emitted, _cli_error_text

    diagnostic = _cli_error_text(error)
    stderr_cli = _strip_permission_warnings(io.stderr_text() or "")
    extra = diagnostic if diagnostic and diagnostic not in stderr_cli and not _already_emitted(transcript, diagnostic) else ""
    payload = {
        "code": code,
        "stdout": transcript.text(),
        "output": transcript.answer_text(),
        "contextAnswer": transcript.context_answer_text(),
        "stderr": _strip_permission_warnings("\n".join(part for part in (stderr_cli, extra) if part)),
        "context": tracker.snapshot(),
        "cancelled": io.cancelled,
    }
    if code and diagnostic:
        payload["detail"] = diagnostic
        payload["errorKey"] = "Execution failed."
    return payload


def _claude_tasks(pending, event, state=None):
    if isinstance(state, dict):
        from engine.background_tasks import observe_background
        observe_background(state, "claude", event)
    terminal = state.setdefault("claude_terminal_tasks", set()) if isinstance(state, dict) else set()
    hub = state.get("subagents") if isinstance(state, dict) else None
    # Foreground AgentOutput may be the only completion event. Reconcile only
    # explicitly correlated native tasks, never a parent's final prose.
    if hub is not None:
        for identity in tuple(pending):
            session = hub.sessions.get(identity)
            if session is not None and session.status in ("completed", "failed"):
                pending.discard(identity)
                terminal.add(identity)
    if event.get("type") != "system":
        return
    data = {**(event.get("data") if isinstance(event.get("data"), dict) else {}), **event}
    if not data.get("task_id"):
        return
    identity, subtype = data["task_id"], event.get("subtype")
    if hub is not None:
        session = hub.sessions.get(identity)
        if session is not None and session.status in ("completed", "failed"):
            terminal.add(identity)
    if subtype in ("task_started", "task_progress") and (
            data.get("task_type") in ("local_agent", "local_workflow") or data.get("subagent_type")):
        if identity not in terminal:
            pending.add(identity)
    elif subtype == "task_notification":
        pending.discard(identity)
        terminal.add(identity)
    elif subtype == "task_updated" and (data.get("patch") or {}).get("status") in ("completed", "failed", "stopped", "killed", "cancelled"):
        pending.discard(identity)
        terminal.add(identity)


def _run_claude_interactive(model, effort, message, cwd, timeout_ms=0, on_context=None,
                           mcps=None, on_context_snapshot=None, permission_mode="ask", on_interaction=None, chat_messages=False, compaction=False, on_subagent=None, live_session=None, typing_hints=False, native_prompt=None):
    from contextlib import ExitStack, nullcontext
    from engine.compaction import SYSTEM_PROMPT, reject_tool_event
    from engine.mcp_inject import llm_mcp
    from engine.providers import resolve_binary, _claude_system_hints, _with_ask_hint
    from engine.stream import apply_claude_event, attach_generated_media

    text_only = compaction or typing_hints
    if typing_hints:
        from engine.typing_hints import SYSTEM_PROMPT, reject_tool_event
    binary = resolve_binary("claude")
    if not binary:
        raise EngineError("The claude CLI was not found.")
    permissions = {"mode": "dontAsk", "reviewer": "host"} if text_only else resolve_permission_mode("claude", permission_mode)
    native_mode = permissions["mode"]
    argv = [binary, "-p", "--input-format", "stream-json", "--output-format", "stream-json",
            "--verbose", "--include-partial-messages", "--replay-user-messages",
            "--permission-mode", native_mode,
            "--setting-sources", "" if text_only else "project"]
    if permissions["reviewer"] == "none":
        argv += ["--permission-prompts", "none"]
    else:
        argv += ["--permission-prompt-tool", "stdio"]
    from engine.chat_isolation import access_scope_file, current_scope
    if current_scope() is not None:
        if not text_only:
            argv.append("--no-session-persistence")
        settings = {"autoMemoryEnabled": False, "env": {"CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1"}}
        scope_file = None if text_only else access_scope_file()
        if scope_file is not None:
            # YAAM's file-access rules, checked before each of the model's tool calls.
            from engine.file_access_hook import claude_settings
            settings["hooks"] = claude_settings(scope_file)
        argv.extend(["--settings", json.dumps(settings)])
    if model:
        argv.extend(["--model", model])
    if effort:
        argv.extend(["--effort", effort])
    if text_only:
        argv.extend(["--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
                     "--disable-slash-commands", "--no-session-persistence",
                     "--settings", '{"disableAllHooks":true,"disableClaudeAiConnectors":true}',
                     "--system-prompt", SYSTEM_PROMPT])
        if compaction:
            argv.extend(["--max-turns", "1"])
    else:
        argv.extend(["--append-system-prompt", _claude_system_hints(mcps)])
    transcript = Transcript(writer=_flush_write, render_media=not text_only)
    tracker = ContextTracker("claude", model, on_context, on_context_snapshot)
    state = {"since": time.time()}
    from engine.subagents import bind_hub
    bind_hub(state, None if text_only else on_subagent, lifecycle=not text_only)
    pending_tasks = set()
    session_id = None
    code, error = 0, ""
    from engine.live_provider import activate, accepted, rejected, next_idle, reset_deadline, flush_subagents, has_pending_work
    if compaction:
        live_session = None
    forced = None
    turn_finished = False
    interrupt_serial = 0
    login_retries, login_failure = 0, ""
    with (nullcontext(([], {})) if text_only else llm_mcp("claude", mcps, chat_preview_root=cwd, chat_messages=chat_messages)) as (extra_argv, extra_env):
        io = JSONLineProcess(argv + extra_argv, cwd, timeout_ms, extra_env)
        from engine.native_subagent_control import bind_native_controls, pump_native_controls, consume_native_control_event
        if not text_only:
            bind_native_controls(state, io, "claude", live_session)
        # Every CLI of this turn: the first, and one resuming its session after a login failure.
        processes = ExitStack()
        from engine.claude_context_control import matches_input
        from engine.claude_usage import ClaudeUsage
        from engine.subagent_name_mcp import current_bridge
        import uuid
        names = current_bridge()
        recovery_input_id = None
        usage = ClaudeUsage(tracker)
        from engine.manage_chat_mcp import current_bridge as manage_bridge
        from engine.post_message_editing_mcp import CLAUDE_EDIT_CALLBACK, claude_post_tool_context
        management = manage_bridge()
        initialize = {"subtype": "initialize"}
        if not text_only and management is not None and management.update_message is not None:
            initialize["hooks"] = {"PostToolUse": [{"hookCallbackIds": [CLAUDE_EDIT_CALLBACK]}]}

        def control_reply(event):
            request = event.get("request") or {}
            if ("hooks" in initialize and request.get("subtype") == "hook_callback"
                    and request.get("callback_id") == CLAUDE_EDIT_CALLBACK):
                reply = {}
                if not (turn_finished or forced or event.get("parent_tool_use_id")):
                    reply = claude_post_tool_context(request, state, transcript)
                io.send({"type": "control_response", "response": {"subtype": "success",
                         "request_id": event["request_id"], "response": reply}})
            else:
                _claude_reply(io, event, native_mode, on_interaction, parent_native_id=session_id)

        def send_user(text, *, recovery=False):
            nonlocal recovery_input_id
            if usage.request_id and not usage.initial:
                usage.window_only = True  # Late measurement of the preceding turn.
            envelope = {"type": "user", "message": {"role": "user", "content": text},
                        "parent_tool_use_id": None, "session_id": session_id or ""}
            if recovery:
                recovery_input_id = envelope["uuid"] = str(uuid.uuid4())
            io.send(envelope)

        def refresh_context():
            if usage.supported:
                return usage.refresh(io, lambda e: consume_native_control_event(state, e) or idle_event(e))

        def idle_event(event):
            nonlocal session_id
            if usage.consume(event):
                return
            if (event.get("type") == "result" or event.get("type") == "system" and event.get("subtype") == "init") and not event.get("parent_tool_use_id"):
                session_id = event.get("session_id") or session_id
                state["claude_session_id"] = tracker.session_id = session_id
            if event.get("type") == "control_request":
                control_reply(event)
            else:
                tracker.feed(event)
                apply_claude_event(transcript, event, state, cwd=cwd, extra_env=extra_env)
                _claude_tasks(pending_tasks, event, state)
        try:
            with processes:
                processes.enter_context(io)
                io.send({"type": "control_request", "request_id": "YAAM-initialize",
                         "request": initialize})
                initialized = False
                check_mode = True
                opening = first = _with_ask_hint(message, mcps, system=not text_only, preview=not text_only,
                                                 model=model, effort=effort, rules=text_only)
                if native_prompt and not text_only:
                    from engine.slash_claude import native_prompt_content
                    opening = first = native_prompt_content(first, native_prompt)
                while True:
                    if live_session is not None and initialized and forced is None and not turn_finished:
                        item = live_session.poll_followup()
                        if item is not None:
                            try:
                                text = activate(live_session, item, cwd, active=True)
                                interrupt_serial += 1
                                forced = (item, text, f"YAAM-interrupt-{interrupt_serial}")
                                io.send({"type": "control_request", "request_id": forced[2],
                                         "request": {"subtype": "interrupt"}})
                            except (ValueError, EngineError) as exc:
                                rejected(live_session, item, exc)
                                forced = None
                    pump_native_controls(state)
                    event = io.receive()
                    if event is None:
                        continue
                    if usage.consume(event) or consume_native_control_event(state, event):
                        continue
                    if recovery_input_id and event.get("type") == "result" and not event.get("parent_tool_use_id"):
                        # Claude can finish an internal task_notification turn after
                        # our stdin write. Only our recovery UUID settles the review.
                        if not matches_input(event, recovery_input_id):
                            continue
                        recovery_input_id = None
                    if (event.get("type") == "result" or event.get("type") == "system" and event.get("subtype") == "init") and not event.get("parent_tool_use_id"):
                        session_id = event.get("session_id") or session_id
                        state["claude_session_id"] = tracker.session_id = session_id
                    if (check_mode and event.get("type") == "system" and event.get("subtype") == "init"
                            and not event.get("parent_tool_use_id")):
                        applied = event.get("permissionMode")
                        expected = {"default", "manual"} if native_mode == "manual" else {native_mode}
                        if applied is not None and applied not in expected:
                            raise EngineError(f"Claude: permissionMode = {applied} (requested {native_mode}).")
                        check_mode = False
                    if text_only:
                        reject_tool_event("claude", event)
                    kind = event.get("type")
                    if kind == "control_request":
                        control_reply(event)
                        continue
                    if kind == "control_response":
                        response = event.get("response") or {}
                        if forced and response.get("request_id") == forced[2] and response.get("subtype") == "error":
                            rejected(live_session, forced[0], response.get("error") or "Claude rejected the follow-up interruption.")
                            forced = None
                        if response.get("request_id") == "YAAM-initialize" and not initialized:
                            if response.get("subtype") == "error":
                                raise EngineError(str(response.get("error") or "Claude initialization failed."))
                            initialized = True
                            if not text_only:
                                usage.request(io, initial=True)
                                state["claude_refresh_context"] = refresh_context
                            if typing_hints and live_session is not None:
                                from engine.typing_hints import first_prediction
                                text, item = first_prediction(live_session, io, opening, idle_event, state)
                                send_user(text)
                                accepted(live_session, item)
                            else:
                                send_user(opening, recovery=bool(names and names.deferred_request))
                        continue
                    failure = "" if text_only or forced is not None else _login_renewal_failure(event)
                    if (failure and login_retries < len(LOGIN_RETRY_DELAYS) and not has_pending_work(state)
                            and (not session_id or "--no-session-persistence" not in argv)):
                        # Not shown: a new CLI reads the login again and the same session goes on.
                        login_failure = failure
                        if event.get("type") == "result":
                            if not _wait_before_relaunch(LOGIN_RETRY_DELAYS[login_retries]):
                                io.check()  # Stop during the wait: the ordinary cancellation.
                                raise ProcessInterrupted("Execution stopped.")
                            login_retries += 1
                            previous = io
                            resume = ["--resume", session_id] if session_id else []
                            io = processes.enter_context(JSONLineProcess(argv + extra_argv + resume, cwd,
                                                                         timeout_ms, extra_env))
                            bind_native_controls(state, io, "claude", live_session)
                            previous.finish()
                            # Nothing ran yet without a session: the new CLI gets the message itself.
                            opening = CONTINUE_AFTER_LOGIN.replace("{error}", login_failure) if session_id else first
                            initialized, login_failure, check_mode = False, "", True
                            io.send({"type": "control_request", "request_id": "YAAM-initialize",
                                     "request": initialize})
                        continue
                    tracker.feed(event)
                    if not (kind == "result" and forced is not None):
                        apply_claude_event(transcript, event, state, cwd=cwd, extra_env=extra_env)
                    if not text_only:
                        _claude_tasks(pending_tasks, event, state)
                    if kind == "result" and not event.get("parent_tool_use_id"):
                        # interrupt stops only the native turn. It never closes
                        # the process/session or marks the YAAM chat cancelled.
                        if forced is not None:
                            item, text, _ = forced
                            from engine.background_tasks import begin_background_turn
                            begin_background_turn(state)
                            send_user(text, recovery=item.get("parentRecovery") is True)
                            accepted(live_session, item)
                            forced = None
                            code, error = 0, ""
                            reset_deadline(io)
                            continue
                        code = 1 if event.get("is_error") else 0
                        if code:
                            error = _dump(event.get("result") or event.get("errors") or event.get("error") or "Execution failed.")
                            if failure:
                                state["login_expired"] = True
                        # Publish child transitions before settling the parent turn.
                        if not text_only:
                            attach_generated_media(transcript, cwd=cwd, extra_env=extra_env, state=state)
                        flush_subagents(state)
                        transcript.close()
                        turn_finished = True
                        if not code:
                            refresh_context()
                        outcome = _result(transcript, tracker, io, code, error)
                        if code and not io.cancelled and state.get("login_expired"):
                            # Preserve the authentication diagnosis on the failed turn.
                            outcome["errorKey"] = LOGIN_EXPIRED
                        item = next_idle(live_session, outcome, io, idle_event, state=state)
                        if item is not None:
                            session_id = state.get("native_subagent_control").state.get("claude_session_id", session_id) if state.get("native_subagent_control") else session_id
                            text = activate(live_session, item, cwd, active=False)
                            transcript = Transcript(writer=_flush_write, render_media=not text_only)
                            state = {"since": time.time(),
                                     **{key: state[key] for key in ("subagents", "claude_session_id", "claude_refresh_context", "claude_terminal_tasks", "background_tasks", "native_subagent_control", "native_subagents_available", "provider_identity", "native_control_tool_inputs", "native_control_tool_receipts", "_parent_failure") if key in state}}
                            code, error = 0, ""
                            from engine.background_tasks import begin_background_turn
                            begin_background_turn(state, reviewing_children=item.get("subagentNotification") is True)
                            send_user(text, recovery=item.get("parentRecovery") is True)
                            accepted(live_session, item)
                            reset_deadline(io)
                            turn_finished = False
                            continue
                        break
                if not text_only:
                    if not turn_finished:
                        attach_generated_media(transcript, cwd=cwd, extra_env=extra_env, state=state)
                    from engine.subagents import finish_hub
                    finish_hub(state)
                    if not code and hasattr(io, "finish"):
                        io.finish()
        except ProcessInterrupted as exc:
            if io.timed_out:
                raise EngineError("Execution timed out.") from exc
            code = -1
        except EOFError:
            code = io.proc.returncode if io.proc and io.proc.returncode else 1
            error = login_failure or "Claude CLI ended before completing the response."
        finally:
            from engine.native_subagent_control import close_native_controls
            close_native_controls(state)
            transcript.close()
        # --no-session-persistence leaves no session to resume after exit.
    result = _result(transcript, tracker, io, code, error)
    if code and not io.cancelled and state.get("login_expired"):
        result["errorKey"] = LOGIN_EXPIRED
    from engine.live_provider import retained_parent_result
    return retained_parent_result(result, state, live_session)


def run_claude_interactive(model, effort, message, cwd, timeout_ms=0, on_context=None,
                           mcps=None, on_context_snapshot=None, permission_mode="ask", on_interaction=None,
                           chat_messages=False, compaction=False, on_subagent=None, live_session=None, typing_hints=False, native_prompt=None):
    from contextlib import nullcontext
    import os
    import tempfile
    context = tempfile.TemporaryDirectory(prefix="YAAM-compact-claude-", dir=os.environ.get("YAAM_CHAT_TEMP_DIR")) if compaction or typing_hints else nullcontext(cwd)
    with context as directory:
        return _run_claude_interactive(model, effort, message, directory, timeout_ms, on_context, mcps,
                                       on_context_snapshot, permission_mode, on_interaction, chat_messages, compaction,
                                       on_subagent=on_subagent, live_session=live_session, typing_hints=typing_hints, native_prompt=native_prompt)


def _grok_context(tracker, result):
    """ACP initialize/new-session report the CLI's selected model window."""
    metadata = result.get("_meta") or {}
    models = result.get("models") or metadata.get("modelState") or {}
    selected = models.get("currentModelId") or tracker.model
    for model in models.get("availableModels", []):
        if isinstance(model, dict) and model.get("modelId") == selected:
            tracker.observe_usage(None, (model.get("_meta") or {}).get("totalContextTokens"))


def _run_grok_interactive(model, effort, message, cwd, timeout_ms=0, on_context=None,
                         mcps=None, on_context_snapshot=None, permission_mode="ask", on_interaction=None, chat_messages=False, on_subagent=None, live_session=None, typing_hints=False):
    from contextlib import ExitStack
    from engine.mcp_inject import llm_mcp
    from engine.providers import resolve_binary, _mcp_hints, _with_ask_hint
    from engine.stream import apply_grok_event, attach_generated_media

    binary = resolve_binary("grok")
    if not binary:
        raise EngineError("The grok CLI was not found.")
    permissions = ({"mode": "dontAsk", "sandbox": "configured"} if typing_hints else
                   resolve_permission_mode("grok", permission_mode))
    native_mode = permissions["mode"]
    options = []
    if typing_hints:
        from engine.typing_hints import SYSTEM_PROMPT, grok_environment, reject_tool_event
        options.extend(["--tools", "read_file", "--disallowed-tools",
                        "read_file,Agent,search_tool,use_tool,list_mcp_resources,fetch_mcp_resource",
                        "--deny", "*", "--no-subagents", "--disable-web-search",
                        "--system-prompt-override", SYSTEM_PROMPT])
    options.extend(["agent", "--no-leader"])
    if native_mode == "bypassPermissions":
        options.append("--always-approve")
    if model:
        options.extend(["--model", model])
    if effort:
        options.extend(["--reasoning-effort", effort])
    options.append("stdio")
    transcript = Transcript(writer=_flush_write, render_media=not typing_hints)
    tracker = ContextTracker("grok", model, on_context, on_context_snapshot)
    state = {"since": time.time()}
    from engine.subagents import bind_hub
    bind_hub(state, None if typing_hints else on_subagent, lifecycle=not typing_hints)
    code, error = 0, ""
    session = None
    from engine.live_provider import activate, accepted, rejected, next_idle, reset_deadline, flush_subagents
    pending_prompts = {}
    acknowledged_prompts = set()
    immediate_prompts = set()
    prompt_serial = 0
    turn_finished = False
    with ExitStack() as launch:
        extra_argv, extra_env = launch.enter_context(grok_environment() if typing_hints else llm_mcp(
            "grok", mcps, chat_preview_root=cwd, chat_messages=chat_messages))
        # The sandbox profile selected for Grok, applied by Grok itself; the
        # configured choice leaves the CLI's own configuration in charge.
        sandbox = permissions["sandbox"]
        argv = [binary, "--permission-mode", native_mode,
                *(["--sandbox", sandbox] if sandbox != "configured" else []), *options]
        io = JSONLineProcess(argv + extra_argv, cwd, timeout_ms, extra_env)
        def idle_event(event):
            from engine.background_tasks import observe_background
            if not ("id" in event and ("result" in event or "error" in event)):
                observe_background(state, "grok", event)
            if typing_hints:
                reject_tool_event("grok", event)
            if event.get("method") and "id" in event:
                _grok_reply(io, event, native_mode, on_interaction, parent_native_id=session)
            else:
                if event.get("method") == "x.ai/session/update":
                    event = {**event, "method": "_x.ai/session/update"}
                tracker.feed(event)
                apply_grok_event(transcript, event, cwd=cwd, extra_env=extra_env, state=state)
        def send_prompt(text, identity, item=None, immediate=False):
            from engine.background_tasks import begin_background_turn
            begin_background_turn(state)
            pending_prompts[identity] = item
            meta = {**({"promptId": identity} if live_session is not None else {}),
                    **({"mode": "plan"} if native_mode == "plan" else {})}
            if immediate:
                meta["sendNow"] = True
                immediate_prompts.add(identity)
            io.send({"jsonrpc": "2.0", "id": identity, "method": "session/prompt", "params": {
                "sessionId": session, "prompt": [{"type": "text", "text": text}],
                **({"_meta": meta} if meta else {}),
            }})
        try:
            with io:
                from engine.native_subagent_control import bind_native_controls, pump_native_controls, consume_native_control_event
                if not typing_hints:
                    bind_native_controls(state, io, "grok", live_session)
                io.send({"jsonrpc": "2.0", "id": "YAAM-initialize", "method": "initialize", "params": {
                    "protocolVersion": 1, "clientInfo": {"name": "YAAM", "title": "YAAM", "version": "1.0.0"},
                    "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
                }})
                session = None
                while True:
                    if live_session is not None and session and pending_prompts and not any(
                            item is not None and identity not in acknowledged_prompts for identity, item in pending_prompts.items()):
                        item = live_session.poll_followup()
                        if item is not None:
                            try:
                                text = activate(live_session, item, cwd, active=True)
                                prompt_serial += 1
                                send_prompt(text, f"YAAM-followup-{prompt_serial}", item, immediate=True)
                            except (ValueError, EngineError) as exc:
                                rejected(live_session, item, exc)
                    pump_native_controls(state)
                    event = io.receive()
                    if event is None:
                        continue
                    if consume_native_control_event(state, event):
                        continue
                    from engine.background_tasks import observe_background
                    if not ("id" in event and ("result" in event or "error" in event)):
                        observe_background(state, "grok", event)
                    if typing_hints:
                        reject_tool_event("grok", event)
                    if str(event.get("method") or "").lstrip("_") == "x.ai/queue/changed":
                        params = event.get("params") or {}
                        if params.get("sessionId") == session:
                            ids = {entry.get("id") for entry in params.get("entries", []) if isinstance(entry, dict)}
                            ids.add(params.get("runningPromptId"))
                            for identity in ids:
                                item = pending_prompts.get(identity)
                                if item is not None and identity not in acknowledged_prompts:
                                    accepted(live_session, item)
                                    acknowledged_prompts.add(identity)
                    if event.get("method") and "id" in event:
                        _grok_reply(io, event, native_mode, on_interaction, parent_native_id=session)
                        continue
                    if "id" in event:
                        identity = event["id"]
                        if event.get("error"):
                            detail = _dump(event["error"].get("message") or event["error"])
                            if identity not in pending_prompts:
                                raise EngineError(detail)
                            failed_item = pending_prompts.pop(identity)
                            if failed_item is not None and identity not in acknowledged_prompts:
                                rejected(live_session, failed_item, detail)
                                if identity not in immediate_prompts:
                                    code, error = 1, detail
                            elif not pending_prompts or identity in acknowledged_prompts:
                                code, error = 1, detail
                            acknowledged_prompts.discard(identity)
                            immediate_prompts.discard(identity)
                            if pending_prompts:
                                continue
                        result = event.get("result") or {}
                        _grok_context(tracker, result)
                        if identity == "YAAM-initialize":
                            from engine.mcp_inject import acp_mcp_servers
                            io.send({"jsonrpc": "2.0", "id": "YAAM-new", "method": "session/new", "params": {
                                "cwd": str(cwd), "mcpServers": [] if typing_hints else acp_mcp_servers("grok", env=extra_env), "_meta": {
                                    "yoloMode": native_mode == "bypassPermissions", "autoMode": native_mode == "auto",
                                    "askUserQuestion": not typing_hints, "rules": SYSTEM_PROMPT if typing_hints else _mcp_hints(mcps, preview=True),
                                },
                            }})
                        elif identity == "YAAM-new":
                            session = result.get("sessionId")
                            if not session:
                                raise EngineError("Grok CLI did not return a session ID.")
                            state["thread_id"] = session
                            tracker.session_id = session
                            if typing_hints and live_session is not None:
                                from engine.typing_hints import first_prediction
                                text, item = first_prediction(live_session, io, message, idle_event, state)
                                send_prompt(text, "YAAM-prompt", item)
                            else:
                                send_prompt(message if typing_hints else _with_ask_hint(message, mcps, preview=True, model=model, effort=effort, rules=False), "YAAM-prompt")
                        elif identity == "YAAM-prompt" or str(identity).startswith("YAAM-followup-"):
                            item = pending_prompts.pop(identity, None)
                            if item is not None and identity not in acknowledged_prompts:
                                accepted(live_session, item)
                            acknowledged_prompts.discard(identity)
                            immediate_prompts.discard(identity)
                            # A send-now prompt may cancel only its predecessor's
                            # turn. Wait for the follow-up RPC in the same session.
                            if pending_prompts:
                                continue
                            observe_background(state, "grok", event if not event.get("error") else {
                                "id": identity, "result": {"stopReason": "error"}})
                            leftover = io.poll() if hasattr(io, "poll") else None
                            while leftover is not None:
                                if not ("id" in leftover and ("result" in leftover or "error" in leftover)):
                                    observe_background(state, "grok", leftover)
                                if typing_hints:
                                    reject_tool_event("grok", leftover)
                                if leftover.get("method") and "id" in leftover:
                                    _grok_reply(io, leftover, native_mode, on_interaction, parent_native_id=session)
                                elif leftover.get("method"):
                                    if leftover.get("method") == "x.ai/session/update":
                                        leftover = {**leftover, "method": "_x.ai/session/update"}
                                    tracker.feed(leftover)
                                    apply_grok_event(transcript, leftover, cwd=cwd, extra_env=extra_env, state=state)
                                leftover = io.poll()
                            if not typing_hints:
                                attach_generated_media(transcript, cwd=cwd, extra_env=extra_env, state=state)
                            flush_subagents(state)
                            transcript.close()
                            turn_finished = True
                            item = next_idle(live_session, _result(transcript, tracker, io, code, error), io, idle_event, state=state)
                            if item is not None:
                                text = activate(live_session, item, cwd, active=False)
                                transcript = Transcript(writer=_flush_write, render_media=not typing_hints)
                                state = {"since": time.time(), "thread_id": session,
                                         **{key: state[key] for key in ("subagents", "background_tasks", "native_subagent_control", "native_subagents_available", "provider_identity", "native_control_tool_inputs", "native_control_tool_receipts", "_parent_failure") if key in state}}
                                code, error = 0, ""
                                prompt_serial += 1
                                send_prompt(text, f"YAAM-followup-{prompt_serial}", item)
                                reset_deadline(io)
                                turn_finished = False
                                continue
                            break
                        continue
                    if event.get("method") == "x.ai/session/update":
                        event = {**event, "method": "_x.ai/session/update"}
                    tracker.feed(event)
                    apply_grok_event(transcript, event, cwd=cwd, extra_env=extra_env, state=state)
                if not turn_finished and not typing_hints:
                    attach_generated_media(transcript, cwd=cwd, extra_env=extra_env, state=state)
                from engine.subagents import finish_hub
                finish_hub(state)
                if hasattr(io, "finish"):
                    io.finish()
        except ProcessInterrupted as exc:
            if io.timed_out:
                raise EngineError("Execution timed out.") from exc
            code = -1
        except EOFError:
            code = io.proc.returncode if io.proc and io.proc.returncode else 1
            error = "Grok CLI ended before completing the response."
        finally:
            from engine.native_subagent_control import close_native_controls
            close_native_controls(state)
            transcript.close()
    result = _result(transcript, tracker, io, code, error)
    refusal = _GROK_SANDBOX_REFUSAL.search(io.stderr_text() or "") if code and not io.cancelled else None
    if refusal:
        cause = _GROK_SANDBOX_CAUSE.search(refusal.string)
        result["errorKey"] = GROK_SANDBOX_REFUSED
        result["detail"] = cause.group(1).strip() if cause else refusal.group(0)
    from engine.live_provider import retained_parent_result
    return retained_parent_result(result, state, live_session)


def run_grok_interactive(model, effort, message, cwd, timeout_ms=0, on_context=None,
                         mcps=None, on_context_snapshot=None, permission_mode="ask", on_interaction=None,
                         chat_messages=False, on_subagent=None, live_session=None, typing_hints=False):
    from contextlib import nullcontext
    import os
    import tempfile
    context = tempfile.TemporaryDirectory(prefix="YAAM-hints-grok-work-", dir=os.environ.get("YAAM_CHAT_TEMP_DIR")) if typing_hints else nullcontext(cwd)
    with context as directory:
        return _run_grok_interactive(model, effort, message, directory, timeout_ms, on_context, mcps,
                                     on_context_snapshot, permission_mode, on_interaction, chat_messages,
                                     on_subagent=on_subagent, live_session=live_session, typing_hints=typing_hints)
