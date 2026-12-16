"""Small host contract for multiple chat inputs on one native CLI process.

The host owns request IDs, scope changes and acknowledgements. Provider
adapters own native turn boundaries and must never acknowledge a rejected
follow-up or recreate the process to deliver one.
"""

from engine.prompt_media import normalize_prompt_media
from engine.background_tasks import has_background_tasks


def activate(session, item, cwd, *, active):
    """Prepare the host route/scope, returning only the new user input."""
    if session is not None:
        if not item.get("automatic"):
            session._native_parent_failure = None
        session.activate_followup(item, active=active)
    elif not item.get("automatic"):
        raise ValueError("A standalone provider accepts only host subagent notifications.")
    message = str(item.get("message") or "")
    return message if getattr(session, "typing_hints", False) else normalize_prompt_media(message, cwd)


def accepted(session, item):
    callback = getattr(session, "accepted_followup", None)
    if callable(callback):
        callback(item)


def rejected(session, item, error):
    if session is not None:
        session.reject_followup(item, str(error))
    else:
        from engine.errors import EngineError
        raise EngineError("The native parent rejected its subagent review: " + str(error))


def reset_deadline(process):
    """A configured response deadline applies to each turn, not idle time."""
    import time
    if hasattr(process, "_deadline"):
        timeout = getattr(process, "timeout_ms", 0)
        process._deadline = time.monotonic() + timeout / 1000 if timeout and timeout > 0 else None


def flush_subagents(state):
    """Publish observed child states before the response, without ending them."""
    hub = state.get("subagents")
    if hub is not None:
        hub.emit(force=True)


def has_unresolved_children(state):
    hub = (state or {}).get("subagents")
    if hub is not None:
        # Native completion only means that execution stopped. YAAM keeps the
        # parent process until its review explicitly resolves the assignment.
        pending = getattr(hub, "has_unresolved", hub.has_running)
        if hub.has_running() or pending():
            return True
    bridge = getattr(hub, "name_bridge", None)
    if bridge is None:
        from engine.subagent_name_mcp import _current
        bridge = _current.get()
    if bridge is not None:
        pending = getattr(bridge, "has_unresolved", None)
        if callable(pending) and pending():
            return True
    return False


def has_pending_work(state):
    controls = (state or {}).get("native_subagent_control")
    return bool((controls and (controls.pending or getattr(getattr(controls, "context", None), "targets", None)))
                or has_unresolved_children(state) or has_background_tasks(state))


def retained_parent_result(result, state, session=None, *, remember=False):
    """Reviewing a child does not repair an earlier failure of the parent task."""
    state = state if state is not None else {}
    failure = getattr(session, "_native_parent_failure", None) if session is not None else state.get("_parent_failure")
    if remember and not failure and result.get("code") not in (None, 0) and not result.get("cancelled"):
        failure = dict(result)
        if session is not None:
            session._native_parent_failure = failure
        else:
            state["_parent_failure"] = failure
    if not failure or result.get("cancelled"):
        return result
    return {**result, **{key: failure[key] for key in ("code", "stdout", "output", "stderr", "errorKey", "detail") if key in failure}}


def next_idle(session, result, process, on_event=None, on_tick=None, *, state=None):
    """Retain unresolved delegation, with host notifications on the same CLI."""
    from engine import runtime
    from engine.subagent_name_mcp import current_bridge
    hub = (state or {}).get("subagents")
    bridge = current_bridge() or getattr(hub, "name_bridge", None)
    if bridge is not None and getattr(bridge, "scope", {}).get("subagent_parent_chat_id"):
        bridge = None
    if result.get("cancelled") or runtime.is_cancelled() or result.get("code") not in (0, None):
        retained_parent_result(result, state, session, remember=True)
        return None
    if bridge is not None and getattr(bridge, "deferred_request", None) is not None:
        message = bridge.reviewed_request(session.request_id if session is not None else None)
        if message is not None:
            return {"automatic": True, "parentRecovery": True, "recoveryDelivery": True, "message": message,
                    **({"requestId": session.request_id,
                    "payload": session.payload, "scope": session.scope} if session is not None else {})}
    # The chat's task list still has open work: the same user message goes on
    # in this native session before its turn completes (engine.live_chat).
    continuation = getattr(session, "task_continuation", None)
    if callable(continuation):
        item = continuation(result, state)
        if item is not None:
            return item
    title = getattr(session, "title_continuation", None)
    if callable(title):
        item = title(result)
        if item is not None:
            return item
    references = getattr(session, "references_continuation", None)
    if callable(references):
        item = references(result)
        if item is not None:
            return item
    response = getattr(session, "response_continuation", None)
    if callable(response):
        item = response(result, state)
        if item is not None:
            return item
    if state is not None:
        state["_parent_idle"] = True
    result = retained_parent_result(result, state, session, remember=True)
    if result.get("code") not in (0, None):
        return None
    def notify_subagents():
        callback = getattr(session, "poll_subagent_notifications", None)
        if callable(callback):
            callback(state)
    def update_background():
        callback = getattr(session, "set_background_activity", None)
        if callable(callback):
            callback(has_pending_work(state))
    update_background()
    # The user can stop/delete the chat while idle. The host wait observes it;
    # expired per-turn deadlines must not make a completed response fail.
    def set_idle_deadline():
        # Background commands retain their configured timeout. An unresolved
        # child can legitimately wait indefinitely for the parent's decision.
        if hasattr(process, "_deadline"):
            if has_background_tasks(state) and not has_unresolved_children(state):
                if process._deadline is None:
                    reset_deadline(process)
            else:
                process._deadline = None
    if hasattr(process, "_deadline"):
        process._deadline = None
    set_idle_deadline()
    def idle_tick():
        from engine.native_subagent_control import pump_native_controls
        pump_native_controls(state)
        check = getattr(process, "check", None)
        if callable(check):
            check()
        # Keep the completed request's routing while delegated work reports its
        # final status. Do not move those notifications to the next response.
        poll = getattr(process, "poll", None)
        if callable(poll):
            for _ in range(64):
                event = poll()
                if event is None:
                    break
                from engine.native_subagent_control import consume_native_control_event
                if consume_native_control_event(state, event):
                    continue
                if callable(on_event):
                    on_event(event)
        if callable(on_tick):
            on_tick()
        notify_subagents()
        update_background()
        set_idle_deadline()
        proc = getattr(process, "proc", None)
        # The reader can still have queued stdout after the native leader has
        # exited. Drain through its EOF sentinel, including beyond this batch.
        alive = not process._eof if hasattr(process, "_eof") else proc is None or proc.poll() is None
        if not alive and has_unresolved_children(state):
            from engine.errors import EngineError
            raise EngineError("The native parent CLI closed with unresolved work. Send a new user message to review it.")
        return alive
    def cancellation_result(item):
        if runtime.is_cancelled():
            check = getattr(process, "check", None)
            if callable(check):
                check()
        return item
    if session is not None:
        from engine.live_chat import IDLE_SECONDS
        wait_for_work = getattr(session, "wait_for_task_work", None)
        if callable(wait_for_work):
            item = wait_for_work(result, state, idle_tick)
            if item is not None:
                return cancellation_result(item)
        session.complete_turn(result)
        notify_subagents()
        return cancellation_result(session.wait_followup(timeout=IDLE_SECONDS, on_idle=idle_tick))
    # A caller that does not reuse the CLI still owns its delegated work. It
    # may finish immediately when nothing remains, but never kills active jobs
    # merely because the first parent response is complete.
    import time
    from engine.errors import EngineError
    while (has_pending_work(state) or (bridge and bridge.notifications)) and not runtime.is_halted():
        if not idle_tick():
            break
        if bridge is not None:
            events = bridge.poll_notifications()
            if events:
                return {"automatic": True, "subagentNotification": True, "message": bridge.notification_prompt(events)}
        elif hub is not None and hub.has_unresolved():
            raise EngineError("The native parent cannot review unresolved subagents without its system naming bridge.")
        if has_pending_work(state):
            time.sleep(0.02)
    return cancellation_result(None)
