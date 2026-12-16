"""Native provider commands, with no YAAM summary prompt or history replay."""
from engine.context import ContextTracker
from engine.errors import EngineError
from engine.permission_rpc import JSONLineProcess, ProcessInterrupted
from engine.provider_sessions import load_provider_session

TIMEOUT_MS = 180000
UNSUPPORTED = "Provider compaction is not supported by this CLI."
INCOMPLETE = "Native provider compaction did not complete."
TIMED_OUT = "Native provider compaction timed out."


def _receive(process):
    while True:
        event = process.receive()
        if event is not None:
            return event


def _rpc_error(event):
    error = event.get("error")
    if error:
        if isinstance(error, dict) and error.get("code") == -32601:
            raise EngineError(UNSUPPORTED)
        raise EngineError(str(error.get("message") or error) if isinstance(error, dict) else str(error))


def _completed(tracker):
    return any(item["status"] == "completed" for item in tracker.compactions)


def _finish(process):
    if hasattr(process, "finish"):
        process.finish()


def _manual_snapshot(context):
    return {**context, **({"compactions": [{**item, "trigger": "manual"} for item in context["compactions"]]}
                         if context.get("compactions") else {})}


def start_live_compaction(control, request):
    """Submit to the idle parent which actually owns the in-memory history."""
    import time
    import uuid
    from engine.live_provider import has_pending_work
    owner = control.owner
    if owner.provider == "antigravity":
        from engine.antigravity_compaction import start
        return start(control, request)
    if owner.provider not in ("openai", "claude") or request.get("agentId"):
        raise ValueError(UNSUPPORTED)
    if not getattr(owner.session, "completed", False) or control.targets or has_pending_work(owner.state):
        raise ValueError("Wait for the current response and subagents before compacting.")
    claude = owner.provider == "claude"
    session_id = (owner.state.get("claude_session_id") if claude else
                  owner.state.get("codex_thread_id") or owner.state.get("thread_id"))
    if not session_id:
        raise ValueError("No native provider session is available for this chat.")
    instructions = request.get("compactInstructions") or ""
    if not isinstance(instructions, str) or (instructions and not claude):
        raise ValueError("This provider does not accept compaction instructions.")
    target = "/root" if claude else session_id
    tracker = ContextTracker(owner.provider, (owner.state.get("provider_identity") or {}).get("model", ""))
    tracker.session_id = session_id
    item = {**request, "threadId": target, "nativeSession": session_id, "tracker": tracker,
            "inputId": str(uuid.uuid4()), "started": time.monotonic()}
    control.targets.add(target)
    control._lock(target, True)
    control.checkpoints[target] = item
    try:
        if claude:
            from engine.claude_compaction import compact_input
            owner.process.send(compact_input(item, instructions))
        else:
            owner.process.send({"id": item["inputId"], "method": "thread/compact/start",
                                "params": {"threadId": session_id}})
    except (OSError, EOFError) as error:
        control._reply(item, ok=False, detail=str(error))


def consume_live_compaction(control, item, event):
    if control.owner.provider == "antigravity":
        from engine.antigravity_compaction import consume
        return consume(control, item, event)
    tracker = item["tracker"]
    if control.owner.provider == "claude":
        from engine.claude_compaction import observe_command
        if item.get("checkpointTerminated"):
            return False
        try:
            consumed, result = observe_command(item, event)
        except EngineError as exc:
            control._reply(item, ok=False, compactionCompleted=False, detail=str(exc))
            return True
        if result is None:
            return consumed
        item["checkpointTerminated"] = True
        refresh = control.owner.state.get("claude_refresh_context")
        snapshot = refresh() if refresh else None
        if snapshot:
            tracker.observe_usage({"total_tokens": snapshot["used"]}, snapshot["total"])
        control._reply(item, ok=True, nativeCompaction=True, context=tracker.snapshot(), **result)
        return True
    else:
        if event.get("id") == item["inputId"]:
            if event.get("error"):
                control._reply(item, ok=False, detail=str(event["error"]))
            return True
        method, params = event.get("method"), event.get("params") or {}
        if params.get("threadId") != item["nativeSession"]:
            return False
        if method == "thread/tokenUsage/updated":
            # Include the reading in the command result. The parent tracker
            # also publishes it immediately and retains it for follow-ups.
            tracker.feed(event)
            return False
        if method == "thread/compacted" or (method in ("item/started", "item/completed") and
                                             (params.get("item") or {}).get("type") == "contextCompaction"):
            tracker.feed(event)
            return True
        if method != "turn/completed":
            return False
        turn = params.get("turn") or {}
        error = (turn.get("error") or INCOMPLETE) if turn.get("status") != "completed" or not _completed(tracker) else None
        notice = ""
    control._reply(item, ok=not error, nativeCompaction=True, compactionCompleted=_completed(tracker),
                   context=_manual_snapshot(tracker.snapshot()), providerNotice=notice,
                   **({"detail": str(error)} if error else {}))
    return True


def _codex(binary, session, cwd, timeout, env, tracker):
    # This is the same native operation used by the CLI's /compact command.
    argv = [binary, "app-server", "--listen", "stdio://",
            "-c", "features.memories=false", "-c", "memories.use_memories=false",
            "-c", "memories.generate_memories=false"]
    with JSONLineProcess(argv, cwd, timeout, extra_env=env) as process:
        process.send({"id": 1, "method": "initialize", "params": {
            "clientInfo": {"name": "YAAM", "version": "1.0.0"},
            "capabilities": {"experimentalApi": True}}})
        compact_sent = False
        while True:
            event = _receive(process)
            method, params = event.get("method"), event.get("params") or {}
            if method:
                if "id" in event:
                    raise EngineError("Native provider compaction cannot use tools.")
                thread_id = params.get("threadId") or (params.get("thread") or {}).get("id")
                if thread_id and thread_id != session["sessionId"]:
                    continue
                if not compact_sent:
                    continue  # Resume may replay historical notifications.
                tracker.feed(event)
                if method == "error" and not params.get("willRetry"):
                    raise EngineError(str((params.get("error") or {}).get("message") or INCOMPLETE))
                if method == "turn/completed":
                    turn = params.get("turn") or {}
                    if turn.get("status") in ("failed", "interrupted"):
                        if turn.get("status") == "interrupted":
                            return {"cancelled": True}
                        raise EngineError(str((turn.get("error") or {}).get("message") or INCOMPLETE))
                    if turn.get("status") != "completed" or not _completed(tracker):
                        raise EngineError(INCOMPLETE)
                    _finish(process)
                    return {"compactionCompleted": True}
                continue
            _rpc_error(event)
            identity, result = event.get("id"), event.get("result") or {}
            if identity == 1:
                process.send({"method": "initialized"})
                process.send({"id": 2, "method": "config/read", "params": {"cwd": str(cwd), "includeLayers": False}})
            elif identity == 2:
                from engine.compaction import codex_compaction_config
                config = codex_compaction_config(result.get("config") or {})
                config.pop("developer_instructions", None)
                params = {"threadId": session["sessionId"], "cwd": str(cwd),
                          "approvalPolicy": "never", "sandbox": "read-only", "config": config}
                if session["model"]:
                    params["model"] = session["model"]
                process.send({"id": 3, "method": "thread/resume", "params": params})
            elif identity == 3:
                if (result.get("thread") or {}).get("id") != session["sessionId"]:
                    raise EngineError("The native provider session does not match this chat or model.")
                compact_sent = True
                process.send({"id": 4, "method": "thread/compact/start", "params": {"threadId": session["sessionId"]}})
            # The compact RPC returns {} immediately. Only its native lifecycle
            # notification, followed by turn completion, confirms success.


def _claude(binary, session, cwd, timeout, env, tracker, instructions=""):
    import uuid
    from engine.claude_compaction import compact_input, observe_command
    from engine.claude_usage import ClaudeUsage
    item = {"inputId": str(uuid.uuid4()), "nativeSession": session["sessionId"], "tracker": tracker}
    argv = [binary, "-p", "--resume", session["sessionId"],
            "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
            "--permission-mode", "dontAsk", "--tools", "", "--strict-mcp-config",
            "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "",
            "--settings", '{"disableAllHooks":true,"autoMemoryEnabled":false,"disableClaudeAiConnectors":true}']
    if session["model"]:
        argv.extend(["--model", session["model"]])
    with JSONLineProcess(argv, cwd, timeout, extra_env=env) as process:
        process.send({"type": "control_request", "request_id": "YAAM-initialize", "request": {"subtype": "initialize"}})
        sent = False
        while True:
            event = _receive(process)
            kind = event.get("type")
            if kind == "control_request":
                raise EngineError("Native provider compaction cannot use tools.")
            if kind == "control_response":
                response = event.get("response") or {}
                if response.get("request_id") == "YAAM-initialize" and not sent:
                    if response.get("subtype") != "success":
                        raise EngineError(str(response.get("error") or UNSUPPORTED))
                    sent = True
                    process.send(compact_input(item, instructions))
                continue
            if not sent:
                continue
            _, result = observe_command(item, event)
            if result is not None:
                ClaudeUsage(tracker).refresh(process, lambda _: None)
                _finish(process)
                return result


def _grok(binary, session, cwd, timeout, env, tracker):
    argv = [binary, "--permission-mode", "dontAsk", "agent", "--no-leader"]
    if session["model"]:
        argv.extend(["--model", session["model"]])
    argv.append("stdio")
    with JSONLineProcess(argv, cwd, timeout, extra_env=env) as process:
        process.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": 1, "clientInfo": {"name": "YAAM", "version": "1.0.0"},
            "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}}})
        compact_sent = False
        while True:
            event = _receive(process)
            if event.get("method"):
                if "id" in event:
                    raise EngineError("Native provider compaction cannot use tools.")
                if compact_sent:
                    tracker.feed(event)
                continue
            _rpc_error(event)
            identity, result = event.get("id"), event.get("result") or {}
            if identity == 1:
                if not (result.get("agentCapabilities") or {}).get("loadSession"):
                    raise EngineError(UNSUPPORTED)
                process.send({"jsonrpc": "2.0", "id": 2, "method": "session/load", "params": {
                    "sessionId": session["sessionId"], "cwd": str(cwd), "mcpServers": []}})
            elif identity == 2:
                compact_sent = True
                process.send({"jsonrpc": "2.0", "id": 3, "method": "x.ai/compact_conversation", "params": {
                    "sessionId": session["sessionId"], "userContext": None}})
            elif identity == 3:
                # A successful RPC alone does not establish a reduction. Some
                # versions accept a no-op for short histories.
                if any(item["status"] == "failed" for item in tracker.compactions):
                    raise EngineError(INCOMPLETE)
                if any(item["status"] == "cancelled" for item in tracker.compactions):
                    return {"cancelled": True}
                _finish(process)
                return {"compactionCompleted": _completed(tracker)}


def run_provider_compaction(provider, model, cwd, provider_session, timeout_ms=0,
                            on_context=None, on_context_snapshot=None, instructions=""):
    from engine.chat_isolation import provider_session_environment
    from engine.providers import resolve_binary
    from engine.runtime import is_cancelled
    session, directory, env = load_provider_session(provider, model, provider_session)
    snapshot_callback = (lambda context: on_context_snapshot(_manual_snapshot(context))) if callable(on_context_snapshot) else None
    tracker = ContextTracker(provider, model, on_context, snapshot_callback)
    tracker.session_id = session["sessionId"]
    binary = resolve_binary("codex" if provider == "openai" else provider)
    if not binary:
        raise EngineError("The {value1} CLI was not found.".format(value1='codex' if provider == 'openai' else provider))
    try:
        with provider_session_environment(env, directory):
            details = {"openai": _codex, "claude": _claude, "grok": _grok}[provider](
                binary, session, cwd, min(timeout_ms or TIMEOUT_MS, TIMEOUT_MS), env, tracker,
                **({"instructions": instructions} if provider == "claude" and instructions else {}))
    except ProcessInterrupted as exc:
        if not is_cancelled():
            raise EngineError(TIMED_OUT) from exc
        details = {"cancelled": True}
    except EOFError as exc:
        raise EngineError(INCOMPLETE) from exc
    return {"code": -1 if details.get("cancelled") else 0, "stdout": "", "output": "", "stderr": "",
            "nativeCompaction": True, "compactionCompleted": False,
            "providerSession": session, "context": _manual_snapshot(tracker.snapshot()), **details}
