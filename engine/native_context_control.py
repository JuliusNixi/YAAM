"""Apply a host checkpoint to an existing native thread, without restarting it.

Only private host envelopes reach this controller. A saved YAAM summary is not
evidence that provider history was replaced: the native mutation and subsequent
injection must both acknowledge before the host commits the checkpoint.
"""
import queue
import time
import uuid
from engine.errors import EngineError


class NativeContextControl:
    def __init__(self, owner):
        self.owner = owner
        self.pending = {}
        self.targets = set()
        self.checkpoints = {}
        self.prepared = {}
        self.failed = {}
        self.closing = False
        self.children = None
        if owner.provider in ("claude", "grok", "qwen", "antigravity"):
            from engine.native_child_replacement import NativeChildReplacement
            self.children = NativeChildReplacement(self)
            hub = owner.state.get("subagents")
            if hub is not None:
                hub.child_replacement = self.children

    def _lock(self, thread_id, locked):
        from engine.chat_isolation import current_scope, update_live_scope
        scope = current_scope()
        if scope is not None:
            ids = set(scope.get("native_context_locked_ids") or [])
            (ids.add if locked else ids.discard)(thread_id)
            scope["native_context_locked_ids"] = sorted(ids)
            if isinstance(scope.get("derived_scope"), dict):
                scope["derived_scope"]["native_context_locked_ids"] = sorted(ids)
            update_live_scope(scope)
        if self.owner.session is not None:
            previous = getattr(self.owner.session, "scope", None)
            if previous is not None:
                previous["native_context_locked_ids"] = sorted(self.targets)
                if isinstance(previous.get("derived_scope"), dict):
                    previous["derived_scope"]["native_context_locked_ids"] = sorted(self.targets)
            setter = getattr(self.owner.session, "set_context_mutation", None)
            if callable(setter):
                setter(bool(self.targets))
            else:
                self.owner.session.context_mutation_active = bool(self.targets)

    def _reply(self, item, **result):
        if item.get("parentResetToken"):
            from engine.agy_parent_context import child_reply
            child_reply(self, item, result)
            return
        if not result.get("ok") and item.get("changed"):
            result["contextChanged"] = True
        for key, (request, _, _) in list(self.pending.items()):
            if request is item:
                self.pending.pop(key, None)
        self.checkpoints.pop(item.get("threadId"), None)
        if result.get("contextChanged") and not result.get("ok") and item.get("threadId") and not self.closing:
            self.failed[item["threadId"]] = item
            result["recoveryRequired"] = True
            result["detail"] = (result.get("detail", "Native context update failed.") +
                " The native context has changed; messages remain paused. Retry the context update or stop the parent session before resuming.")
        elif result.get("contextReplaced") and item.get("holdUntilCommit"):
            self.prepared[item["controlId"]] = item
            result["contextToken"] = item["controlId"]
        else:
            self.failed.pop(item.get("threadId"), None)
            self.targets.discard(item.get("threadId"))
            if item.get("threadId"):
                self._lock(item["threadId"], False)
        session = self.owner.session
        if session is not None:
            session.event({"type": "context_control_result", "controlId": item.get("controlId"),
                           "result": result})

    def _send(self, item, method, params, phase):
        key = "YAAM-context-" + uuid.uuid4().hex
        self.pending[key] = (item, phase, time.monotonic())
        try:
            self.owner.process.send({"id": key, "method": method, "params": params})
        except (OSError, EOFError) as error:
            self.pending.pop(key, None)
            self._reply(item, ok=False, detail=str(error), contextChanged=item.get("changed", False))

    def dispatch(self, item):
        try:
            if item.get("operation") in ("claude_slash", "native_compact"):
                from engine.chat_scope import validate_live_history
                validate_live_history(getattr(self.owner.session, "scope", None))
            if item.get("operation") == "claude_slash":
                from engine.slash_claude import start_session_command
                start_session_command(self, item)
                return
            if item.get("operation") == "native_compact":
                from engine.provider_compaction import start_live_compaction
                start_live_compaction(self, item)
                return
            if item.get("operation") in ("release", "abort"):
                prepared = self.prepared.get(item.get("contextToken"))
                if prepared is None:
                    raise ValueError("Unknown context checkpoint transaction.")
                if prepared.get("agyParentReplacement"):
                    from engine.agy_parent_context import release
                    if not release(self, item):
                        return
                elif prepared.get("childReplacement"):
                    if item["operation"] == "abort":
                        self.prepared.pop(item.get("contextToken"), None)
                        self.children.fail("The host could not commit the child checkpoint.", control_id=item.get("controlId"))
                        return
                    try:
                        self.children.commit(item)
                    except (ValueError, OSError) as error:
                        self.prepared.pop(item.get("contextToken"), None)
                        self.children.fail(str(error), control_id=item.get("controlId"))
                        return
                elif item["operation"] == "release" and prepared.get("offlineToken"):
                    from engine.native_child_offline import commit_codex
                    commit_codex(self.owner, prepared)
                self.prepared.pop(item.get("contextToken"), None)
                if item["operation"] == "abort":
                    self._reply({**prepared, "controlId": item.get("controlId")}, ok=False,
                        contextChanged=True, detail="The host could not commit the context checkpoint.")
                    return
                session = self.owner.session
                if prepared.get("reason") == "archive" and session is not None:
                    # The archive is now durable. Rebuild pending review notices
                    # from live, unarchived records, never replay archived output.
                    bridge = getattr(self.owner.state.get("subagents"), "name_bridge", None)
                    if bridge is not None:
                        from engine.subagent_state import public_status
                        records = bridge.records()
                        visible = {record["id"] for record in records}
                        with bridge.lock:
                            bridge.notifications[:] = [notice for notice in bridge.notifications if notice.get("id") in visible]
                        pending = session.subagent_notifications
                        events = [event for notice in pending for event in notice.get("events", [])
                                  if event["id"] in visible]
                        pending[:] = [notice for notice in pending if not notice.get("subagentNotification")]
                        queued = {(event["id"], event["status"]) for event in events + bridge.notifications}
                        events.extend({"id": record["id"], "title": record.get("title", ""), "status": public_status(record)}
                                      for record in records if public_status(record) in ("waiting", "failed")
                                      and (record["id"], public_status(record)) not in queued)
                        if events:
                            session.subagent_notifications.append({"requestId": session.request_id,
                                "payload": session.payload, "scope": session.scope, "automatic": True, "subagentNotification": True,
                                "events": events, "message": bridge.notification_prompt(events)})
                self._reply({**prepared, "controlId": item.get("controlId")}, ok=True, released=True)
                return
            if self.owner.provider not in ("openai", "claude", "grok", "qwen", "antigravity"):
                raise ValueError("This provider does not expose a verified operation to replace an existing native thread's context.")
            if getattr(self.owner, "pending", None):
                raise ValueError("Wait for pending native subagent controls before replacing context.")
            if item.get("reason") not in ("compaction", "archive", "messageDeletion"):
                raise ValueError("Unknown native context operation.")
            text = item.get("context")
            if not isinstance(text, str) or not text.strip() or len(text) > 8 * 1024 * 1024:
                raise ValueError("A non-empty context checkpoint is required.")
            agent_id = item.get("agentId")
            if agent_id:
                from engine.native_child_offline import validate_item
                offline_entry = validate_item(self.owner, item)
            else:
                offline_entry = None
            if not agent_id and self.owner.provider == "antigravity" and getattr(self, "agy_parent", None):
                from engine.agy_parent_context import retry
                retry(self, item)
                return
            if not agent_id and self.children is not None and self.children.current is not None:
                raise ValueError("Finish or recover the child's native context transaction before replacing the parent context.")
            if agent_id and self.children is not None and item.get("reason") in ("compaction", "messageDeletion"):
                self.children.start(item)
                return
            if self.owner.provider == "antigravity":
                if agent_id:
                    raise ValueError("Antigravity does not expose a verified operation to replace this native child context.")
                from engine.agy_parent_context import prepare, start
                start(self, item, prepare(self.owner, item))
                return
            if self.owner.provider == "qwen":
                if agent_id:
                    raise ValueError("Qwen does not expose a verified context reset for an existing native child.")
                from engine.qwen_context_control import prepare
                thread_id = prepare(self.owner)
            elif self.owner.provider == "grok":
                if agent_id:
                    raise ValueError("Grok does not expose a verified context reset for an existing native child.")
                if not getattr(self.owner.session, "completed", False):
                    raise ValueError("Wait for the current parent response before replacing its context.")
                hub = self.owner.state.get("subagents")
                if hub is not None and hub.has_running():
                    raise ValueError("Wait for running Grok children before replacing the parent context.")
                thread_id = self.owner.state.get("thread_id")
                item = {**item, "cwd": str(getattr(self.owner.process, "cwd", "") or
                                          getattr(self.owner.session, "cwd", ""))}
                if not item["cwd"]:
                    raise ValueError("The Grok session working directory is unavailable.")
            elif self.owner.provider == "claude":
                if agent_id:
                    raise ValueError("Claude does not expose a verified context reset for an existing native child.")
                if not getattr(self.owner.session, "completed", False):
                    raise ValueError("Wait for the current parent response before replacing its context.")
                hub = self.owner.state.get("subagents")
                if hub is not None and hub.has_running():
                    raise ValueError("Wait for running Claude children before replacing the parent context.")
                if not self.owner.state.get("claude_session_id"):
                    raise ValueError("The Claude parent session has not initialized.")
                thread_id = "/root"
            elif agent_id:
                try:
                    child = self.owner._child(agent_id)
                except ValueError:
                    if offline_entry is None:
                        raise
                    from engine.native_child_offline import restore_record
                    child = restore_record(self.owner, offline_entry)
                if child.snapshot().get("nativeStatus") == "running":
                    raise ValueError("Wait for this subagent to stop before replacing its context.")
                thread_id = child.id
            else:
                if not getattr(self.owner.session, "completed", False):
                    raise ValueError("Wait for the current parent response before replacing its context.")
                thread_id = self.owner.state.get("codex_thread_id") or self.owner.state.get("thread_id")
            recovering = thread_id in self.failed or bool(offline_entry)
            if not thread_id or thread_id in self.targets and not recovering:
                raise ValueError("The native thread is unavailable or already updating its context.")
            item = {**item, "threadId": thread_id, "recovering": recovering, "changed": thread_id in self.failed}
            self.failed.pop(thread_id, None)
            from engine.chat_isolation import current_scope
            scope = current_scope()
            if scope is not None:
                if agent_id:
                    from engine.subagent_scope import native_child_scope
                    scope = native_child_scope(scope, {"agent_id": thread_id})
                from engine.conversation_isolation_mcp import prompt_with_chat_scope
                text = prompt_with_chat_scope(text, scope)
            from engine.providers import _with_ask_hint
            identity = (getattr(child, "creation_snapshot", None) if agent_id else None) or self.owner.state.get("provider_identity") or {}
            item["context"] = _with_ask_hint(text, preview=True, model=identity.get("model", ""), effort=identity.get("effort", ""))
            item["started"] = time.monotonic()
            self.targets.add(thread_id)
            self._lock(thread_id, True)
            if self.owner.provider == "qwen":
                from engine.qwen_context_control import start
                start(self, item)
            elif self.owner.provider == "claude":
                from engine.claude_context_control import start
                start(self, item)
            elif self.owner.provider == "grok":
                from engine.grok_context_control import start
                start(self, item)
            elif offline_entry:
                from engine.native_child_offline import resume_codex
                resume_codex(self, item, offline_entry)
            else:
                self._send(item, "thread/read", {"threadId": thread_id, "includeTurns": True}, "read")
        except (ValueError, OSError, EngineError) as error:
            self._reply(item, ok=False, detail=str(error))

    def _inject(self, item):
        # A free-standing inject_items survives a later revert to the first
        # turn. Use a real, interrupted checkpoint turn so every checkpoint is
        # removable in the next replacement. Tools are denied by the host hook.
        self.checkpoints[item["threadId"]] = item
        self._send(item, "turn/start", {"threadId": item["threadId"],
                   "input": [{"type": "text", "text": item["context"]}]}, "checkpoint-start")

    def _terminal(self, item, turn):
        if turn.get("id") != item.get("checkpointTurnId"):
            return
        item["checkpointTerminated"] = True
        if item.get("timedOut"):
            self._reply(item, ok=False, contextChanged=True,
                        detail="The native checkpoint stopped after the operation timed out; retry the context update.")
        elif turn.get("status") == "failed":
            self._reply(item, ok=False, contextChanged=True, detail="The native checkpoint turn failed.")
        elif not item.get("verifying"):
            item["verifying"] = True
            self._send(item, "thread/turns/list", {"threadId": item["threadId"],
                       "sortDirection": "asc", "itemsView": "full", "limit": 1}, "verify")

    def _stop_checkpoint(self, item):
        # turn/start ACK can precede persistence of its userMessage. An
        # immediate interrupt occasionally discards the entire input; wait
        # for the exact native item receipt before stopping the model turn.
        if (item.get("checkpointTurnId") and item.get("checkpointInputObserved")
                and item.get("checkpointInputTurnId") == item["checkpointTurnId"] and not item.get("checkpointStopSent")):
            item["checkpointStopSent"] = True
            self._send(item, "turn/interrupt", {"threadId": item["threadId"], "turnId": item["checkpointTurnId"]}, "checkpoint-stop")

    def event(self, event):
        root = self.checkpoints.get("/root")
        if root and root.get("operation") == "claude_slash":
            from engine.slash_claude import session_command_event
            return session_command_event(self, root, event)
        compact = next((item for item in self.checkpoints.values() if item.get("operation") == "native_compact"), None)
        if compact is not None:
            from engine.provider_compaction import consume_live_compaction
            return consume_live_compaction(self, compact, event)
        if self.owner.provider == "antigravity" and getattr(self, "agy_parent", None):
            from engine.agy_parent_context import consume
            if consume(self, event):
                return True
        if self.children is not None and self.children.retired_event(event):
            return True
        if self.owner.provider == "qwen":
            from engine.qwen_context_control import consume
            return consume(self, event)
        if self.owner.provider == "claude":
            from engine.claude_context_control import consume
            return consume(self, event)
        if self.owner.provider == "grok":
            from engine.grok_context_control import consume
            return consume(self, event)
        pending = self.pending.pop(event.get("id"), None)
        if pending is None:
            params = event.get("params") or {}
            item = self.checkpoints.get(params.get("threadId"))
            if item is not None and event.get("method"):
                if "id" in event:
                    self.owner.process.send({"id": event["id"], "error": {"code": -32600,
                                             "message": "Native context checkpoints cannot use tools."}})
                elif event["method"] == "item/completed":
                    native = params.get("item") or {}
                    if native.get("type") == "userMessage" and any(part.get("text") == item["context"]
                            for part in native.get("content") or [] if isinstance(part, dict)):
                        item["checkpointInputObserved"] = True
                        item["checkpointInputTurnId"] = params.get("turnId")
                        self._stop_checkpoint(item)
                elif event["method"] == "turn/completed":
                    turn = params.get("turn") or {}
                    if item.get("checkpointTurnId"):
                        self._terminal(item, turn)
                    else:
                        item["earlyTerminal"] = turn
                return True
            return False
        item, phase, _ = pending
        if event.get("error"):
            error = event["error"]
            if phase == "checkpoint-stop" and "no active turn" in str(error).lower():
                return True  # Its terminal notification still proves the outcome.
            if phase == "checkpoint-stop" and not item.get("checkpointTerminated"):
                # A rejected interrupt does not prove the checkpoint stopped.
                item["timedOut"] = True
                self.owner.session.event({"type": "context_control_result", "controlId": item.get("controlId"),
                    "result": {"ok": False, "deliveryUncertain": True, "contextChanged": True,
                    "detail": "The provider rejected the checkpoint interrupt; further messages remain queued until it stops."}})
                return True
            self._reply(item, ok=False, detail=str(error.get("message") or error) if isinstance(error, dict) else str(error),
                        contextChanged=item.get("changed", False))
            return True
        result = event.get("result") or {}
        if phase == "offline-resume":
            thread = result.get("thread") or {}
            if thread.get("id") != item["threadId"] or thread.get("canAcceptDirectInput") is False:
                self._reply(item, ok=False, contextChanged=item.get("changed", False), detail="The provider did not resume the exact directly writable child; its saved checkpoint remains blocked.")
            else:
                self._send(item, "thread/read", {"threadId": item["threadId"], "includeTurns": True}, "read")
        elif phase == "read":
            thread = result.get("thread") or {}
            if thread.get("id") != item["threadId"]:
                self._reply(item, ok=False, detail="The provider returned a different thread.")
            elif thread.get("canAcceptDirectInput") is False:
                self._reply(item, ok=False, contextChanged=False,
                            detail="This native child does not accept direct context changes. The provider context was left unchanged.")
            elif (thread.get("status") or {}).get("type") not in ("idle", "notLoaded", None):
                self._reply(item, ok=False, detail="The native thread is still running.")
            elif thread.get("historyMode") == "paginated":
                self._send(item, "thread/turns/list", {"threadId": item["threadId"], "sortDirection": "asc",
                           "itemsView": "notLoaded", "limit": 1}, "first-turn")
            else:
                self._reply(item, ok=False, detail="Native context replacement requires a verified paginated history; this legacy thread was left unchanged.")
        elif phase == "first-turn":
            turns = result.get("data") or []
            if not turns and item.get("recovering"):
                item["changed"] = True
                self._inject(item)
            elif not turns or not turns[0].get("id"):
                self._reply(item, ok=False, detail="The provider did not expose a history boundary to replace safely.")
            else:
                self._send(item, "thread/revert", {"threadId": item["threadId"], "beforeTurnId": turns[0]["id"]}, "reset")
        elif phase == "reset":
            item["changed"] = True
            thread = result.get("thread") or {}
            if thread.get("id") != item["threadId"]:
                self._reply(item, ok=False, detail="The provider changed the thread identity.", contextChanged=True)
            else:
                self._inject(item)
        elif phase == "checkpoint-start":
            turn_id = (result.get("turn") or {}).get("id")
            if not turn_id:
                self._reply(item, ok=False, contextChanged=True, detail="The provider omitted the checkpoint turn identity.")
            else:
                item["checkpointTurnId"] = turn_id
                self._stop_checkpoint(item)
                if item.get("earlyTerminal"):
                    self._terminal(item, item.pop("earlyTerminal"))
        elif phase == "verify":
            turns = result.get("data") or []
            entries = (turns[0].get("items") or []) if turns else []
            observed = bool(turns and turns[0].get("id") == item.get("checkpointTurnId")) and any(entry.get("type") == "userMessage" and any(
                part.get("text") == item["context"] for part in entry.get("content") or [] if isinstance(part, dict))
                for entry in entries)
            if observed:
                self._reply(item, ok=True, accepted=True, native=True, contextReplaced=True, threadId=item["threadId"])
            else:
                self._reply(item, ok=False, contextChanged=True, detail="The provider did not retain the exact context checkpoint.")
        return True

    def pump(self):
        from engine.native_child_offline import record_runtime
        record_runtime(self.owner)
        if self.owner.provider == "openai" and time.monotonic() - getattr(self, "offline_capture_at", 0) > 2:
            from engine.native_child_offline import capture_codex_rollouts
            capture_codex_rollouts(self.owner)
            self.offline_capture_at = time.monotonic()
        if self.children is not None:
            self.children.pump()
        if self.owner.provider == "antigravity":
            from engine.agy_parent_context import pump
            pump(self)
        if self.owner.provider == "qwen":
            from engine.qwen_context_control import pump
            pump(self)
        if self.owner.provider == "grok":
            from engine.grok_context_control import pump
            pump(self)
        interactions = getattr(self.owner.session, "interactions", None)
        incoming = getattr(interactions, "context_controls", None)
        if incoming is not None:
            for _ in range(16):
                try:
                    item = incoming.get_nowait()
                except queue.Empty:
                    break
                self.dispatch(item)
        items = {id(item): item for item, _, _ in self.pending.values()}
        items.update({id(item): item for item in self.checkpoints.values()})
        for item in items.values():
            timeout = 175 if item.get("operation") == "native_compact" else 25
            if time.monotonic() - item.get("started", time.monotonic()) <= timeout or item.get("timedOut"):
                continue
            # An unconfirmed checkpoint may still be executing. Keep its tool
            # lock and follow-up barrier until its own terminal event or close.
            if item["threadId"] in self.checkpoints and not item.get("checkpointTerminated"):
                item["timedOut"] = True
                if item.get("checkpointTurnId") and not item.get("checkpointStopSent"):
                    item["checkpointStopSent"] = True
                    self._send(item, "turn/interrupt", {"threadId": item["threadId"], "turnId": item["checkpointTurnId"]}, "checkpoint-stop")
                self.owner.session.event({"type": "context_control_result", "controlId": item.get("controlId"),
                    "result": {"ok": False, "deliveryUncertain": True, "contextChanged": True,
                    "detail": "The native checkpoint has not stopped. Further messages remain queued until it stops; Stop can cancel the parent session."}})
            else:
                self._reply(item, ok=False, deliveryUncertain=True, contextChanged=item.get("changed", False),
                            detail="The provider did not acknowledge the native context operation.")

    def close(self):
        self.closing = True
        from engine.native_child_offline import capture_codex_rollouts
        capture_codex_rollouts(self.owner)
        if self.children is not None and self.children.current:
            child_item = self.children.current["item"]
            if self.children.current["phase"] != "failed":
                self.children.fail("The provider closed before committing the native child replacement.")
            self.prepared.pop(child_item.get("controlId"), None)
            self.failed.pop(child_item.get("threadId"), None)
            self.checkpoints.pop(child_item.get("threadId"), None)
            self.targets.discard(child_item.get("threadId"))
            self._lock(child_item["threadId"], False)
        items = {id(item): item for item, _, _ in self.pending.values()}
        items.update({id(item): item for item in self.prepared.values()})
        items.update({id(item): item for item in self.checkpoints.values()})
        items.update({id(item): item for item in self.failed.values()})
        for item in items.values():
            self._reply(item, ok=False, contextChanged=item.get("changed", False),
                        detail="The provider closed before confirming the native context operation.")
        self.pending.clear()
        self.prepared.clear()
        self.failed.clear()
