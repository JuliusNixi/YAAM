"""Host-owned request lifecycle for a short-lived, reusable native CLI."""
import copy
from collections import deque
import json
from pathlib import Path
import time
import queue
import threading
import uuid

from engine import runtime
from engine.chat_scope import build_chat_scope
from engine.errors import EngineError

IDLE_SECONDS = 300.0


def _work_still_running(state):
    """Native children, their controls or background commands still running wake the parent themselves.

    A child that already stopped but awaits the parent's review does not: the
    open tasks delegated to it keep the parent working on that review.
    """
    from engine.background_tasks import has_background_tasks
    state = state or {}
    controls = state.get("native_subagent_control")
    if controls is not None and (controls.pending or getattr(getattr(controls, "context", None), "targets", None)):
        return True
    hub = state.get("subagents")
    if hub is not None and hub.has_running():
        return True
    managed = getattr(getattr(hub, "name_bridge", None), "managed", None)
    if managed is not None and managed.has_running():
        return True
    return has_background_tasks(state)


def merge_scope(previous, current):
    """A follow-up keeps the grants of messages the host may not have saved yet.

    The user's approvals and removals (engine.chat_access) apply to the union.
    """
    if previous is None and current is None:
        return None
    if not previous or not current or any(previous.get(k) != current.get(k) for k in ("root", "chat_id")):
        raise EngineError("Cannot change a live conversation's identity.")
    before = previous.get("derived_scope") or previous
    after = current.get("derived_scope") or current
    result = copy.deepcopy(after)
    # This identifies the already-running native process, not a permission
    # granted by a later user message. Keep it across scope recomputation.
    native_parent = previous.get("native_parent_agent_id") or before.get("native_parent_agent_id")
    if native_parent:
        result["native_parent_agent_id"] = native_parent
    for key in ("read_chat_ids", "message_chat_ids", "read_paths", "attachment_paths", "attachment_dirs",
                "external_files", "external_dirs", "external_read_dirs",
                "knowledge_base_paths", "knowledge_base_dirs"):
        result[key] = sorted(set(before.get(key, [])) | set(after.get(key, [])))
    result["chat_tag_contacts"] = {**before.get("chat_tag_contacts", {}), **after.get("chat_tag_contacts", {})}
    from engine.kb import RDP_MCP, mcps_from_kb_refs
    historical = [item for item in before.get("mcp_servers", []) if item != RDP_MCP]
    result["mcp_servers"] = mcps_from_kb_refs([*historical, *after.get("mcp_servers", [])])
    granted = dict(before.get("granted_at") or {})
    for key, value in (after.get("granted_at") or {}).items():
        granted[key] = max(granted.get(key, 0.0), value)
    result["granted_at"] = granted
    from engine.chat_access import effective_scope
    return effective_scope(result)


class LiveChatSession:
    def __init__(self, payload, interactions, send, scope, bridge=None):
        self.payload = dict(payload)
        self.interactions = interactions
        self.send = send
        self.scope = scope
        from engine.conversation_context import artifact_versions
        self.before_files = None if payload.get("typingHints") else artifact_versions(scope)
        self.bridge = bridge
        self.request_id = str(payload.get("requestId") or "")
        self.completed = False
        self.background_active = False
        # The host holds the session while saving a turn, draining the queue or applying a checkpoint.
        self.hold_active = payload.get("holdSession") is True
        self.last_result = None
        self.seen = {self.request_id}
        self.closed = False
        self.typing_hints = payload.get("typingHints") is True
        if self.typing_hints:
            from engine.typing_hints import context_key
            self.typing_context_key = context_key(payload)
        self.activated = None
        self.recovery_followup = None
        self.subagent_notifications = []
        self.reviewing_notification = False
        self.boundary_followups = deque()
        # Only the host's context controller can enqueue these. They must not
        # share the user queue: a native child replacement needs one parent
        # control turn while ordinary messages remain behind the commit lock.
        self.context_followups = []
        self.context_mutation_active = False
        self.deferred_followups = []
        self.subagent_control_waiters = {}
        self.subagent_control_lock = threading.Lock()
        # The chat's task list (engine.chat_task_mcp): a user message's work does
        # not end while it has open work, unless the model waits for the user.
        self.title_bridge = None
        self.references = None
        self.title_reminded = False
        self.message_edited = False
        self.task_bridge = None
        self.task_continuations = 0
        self.last_task_attempt = None
        self.repeated_task_attempts = 0
        self.response_continuations = 0
        self._task_carry = None
        interactions.on_followup = self._wake_interactions
        raw_timeout = payload.get("idleTimeoutMs", IDLE_SECONDS * 1000)
        if self.typing_hints and raw_timeout == 0:
            self.idle_seconds = None
        else:
            self.idle_seconds = min(max(raw_timeout / 1000, 0.01), IDLE_SECONDS) if type(raw_timeout) in (int, float) else IDLE_SECONDS

    def _wake_interactions(self, envelope):
        """Dismiss pending native questions only for a compatible host input."""
        payload = envelope.get("payload")
        if not (self.typing_hints or self.payload.get("checkpointMaintenance")):
            return  # Ordinary queued input must leave the current turn's interaction pending.
        if self.closed or self.completed or not isinstance(payload, dict) or payload.get("mode") or payload.get("linkedChatReply"):
            return
        from engine.slash import is_slash_prompt, slash_source
        if not self.typing_hints and is_slash_prompt(slash_source(payload)):
            return
        if not payload.get("requestId") or payload["requestId"] in self.seen or not str(payload.get("followupPrompt") or "").strip():
            return
        if any(str(payload.get(k) or "") != str(self.payload.get(k) or "") for k in
               ("provider", "model", "effort", "permissionMode", "conversationId", "cwd")):
            return
        if payload.get("activeRequestId") and payload["activeRequestId"] != self.request_id:
            return
        from engine.kb import mcps_from_kb_refs
        if mcps_from_kb_refs(payload.get("kb") or []) == mcps_from_kb_refs(self.payload.get("kb") or []):
            self.interactions.decline_pending()

    def event(self, event):
        self.send({"requestId": self.request_id, **event})

    def _prepare(self, envelope):
        if envelope.get("type") != "followup":
            return None
        item = {"payload": envelope.get("payload"), "immediate": envelope.get("immediate") is True}
        payload = item["payload"]
        if not isinstance(payload, dict):
            self.reject_followup(item, "Invalid follow-up request.")
            return None
        identity = str(payload.get("requestId") or "")
        if not identity or identity in self.seen:
            self.reject_followup(item, "Duplicate or missing follow-up request ID.")
            return None
        self.seen.add(identity)
        item["requestId"] = identity
        if len(self.seen) > 4096:
            self.reject_followup(item, "The live session has reached its request limit.")
            return None
        if payload.get("mode"):
            self.reject_followup(item, "Compaction requires a separate execution.")
            return None
        from engine.slash import is_slash_prompt, slash_source
        if not self.typing_hints and is_slash_prompt(slash_source(payload)):
            self.reject_followup(item, "The command remains queued until the current response finishes.")
            return None
        for key in ("provider", "model", "effort", "permissionMode", "conversationId", "typingHints"):
            if str(payload.get(key) or "") != str(self.payload.get(key) or ""):
                self.reject_followup(item, "The live CLI uses different settings. Keep this message queued until it closes.")
                return None
        if Path(payload.get("cwd") or Path.cwd()).resolve() != Path(self.payload.get("cwd") or Path.cwd()).resolve():
            self.reject_followup(item, "Cannot change a live conversation's project.")
            return None
        from engine.kb import mcps_from_kb_refs
        if not self.typing_hints and mcps_from_kb_refs(payload.get("kb") or []) != mcps_from_kb_refs(self.payload.get("kb") or []):
            self.reject_followup(item, "The live CLI uses different MCP tools. Keep this message queued until it closes.")
            return None
        if item["immediate"] and (self.completed or (payload.get("activeRequestId") and payload["activeRequestId"] != self.request_id)):
            self.reject_followup(item, "The active response has already ended. The message remains queued.", turn_ended=True)
            return None
        # A public revision invalidates native history for the next turn.
        # Send now still belongs to the running turn checked above.
        if self.message_edited and not item["immediate"]:
            self.reject_followup(item, "The revised reply will enter the next request from saved history.", turn_ended=True)
            return None
        completing_maintenance = self.payload.get("checkpointMaintenance")
        message = payload.get("prompt" if completing_maintenance else "followupPrompt")
        if not isinstance(message, str) or not message.strip():
            self.reject_followup(item, "A follow-up requires the new message without duplicated history.")
            return None
        if self.typing_hints:
            if item["immediate"]:
                self.reject_followup(item, "Typing hints waits for the previous prediction to finish.")
                return None
            from engine.typing_hints import draft_prompt, context_for_request, context_key
            try:
                # The host sends a draft-only envelope when this exact native
                # session already has the current conversation and grants.
                snapshot_key = self.typing_context_key if payload.get("typingReuseContext") is True else context_key(payload)
                changed = snapshot_key != self.typing_context_key
                item["scope"] = build_chat_scope(payload, Path(payload.get("cwd") or Path.cwd())) if changed else self.scope
                item["message"] = draft_prompt(payload.get("draftText"),
                    context_for_request(payload, item["scope"]) if changed else None, payload.get("typingCaret"))
                item["typing_context_key"] = snapshot_key
            except (OSError, ValueError, TypeError, EngineError) as error:
                self.reject_followup(item, str(error))
                return None
            return item
        try:
            next_scope = build_chat_scope(payload, Path(payload.get("cwd") or Path.cwd()))
            if (self.scope or {}).get("message_deletion_generation", "") != (next_scope or {}).get("message_deletion_generation", ""):
                raise EngineError("Conversation history changed. Start a fresh native session before sending this message.")
            item["scope"] = merge_scope(self.scope, next_scope)
            from engine.chat_scope import user_texts
            item["user_texts"] = user_texts(payload, Path(payload.get("cwd") or Path.cwd()))
            from engine.chat import child_prompt_selections, prompt_with_kb, prompt_with_chat_contacts
            payload = child_prompt_selections(payload, item["scope"])
            from engine.conversation_isolation_mcp import prompt_with_chat_scope
            from engine.prompt_media import normalize_prompt_media
            if (item["scope"] or {}).get("title_summary_entry"):
                from engine.chat_title_summary_mcp import HINT as title_hint
                message = title_hint + "\n\n" + message
            message = prompt_with_chat_scope(message, item["scope"])
            from engine.conversation_context import prompt_with_durable_state
            message = prompt_with_durable_state(message, item["scope"])
            from engine.chat_terminal_mcp import prompt_with_terminals
            message = prompt_with_terminals(message, item["scope"])
            message = prompt_with_kb(message, payload.get("kb") or [])
            from engine.chat_task_mcp import current_bridge, prompt_with_chat_tasks, tasks_for_request
            task_bridge = current_bridge()
            message = prompt_with_chat_tasks(message, task_bridge.snapshot() if task_bridge is not None
                                             else tasks_for_request(payload, item["scope"]))
            from engine.subagent_name_mcp import current_bridge as naming_bridge
            names = naming_bridge() if completing_maintenance else None
            if names is None:
                message = self._with_subagent_inventory(message, payload=payload, scope=item["scope"])
            if self.bridge and not completing_maintenance:
                # [YAAM file access] above already covers paths granted after launch.
                message += ("\n\n[YAAM live follow-up]\nContinue in this same native session; the earlier "
                            "messages are already in context.")
            message = prompt_with_chat_contacts(message, payload.get("chatTargets"), payload.get("chatMentionTargets"), item["scope"])
            if item["scope"]:
                from engine.post_message_editing_mcp import HINT as edit_hint
                from engine.references_mcp import HINT as references_hint
                message = references_hint + "\n\n" + message
                message = edit_hint + "\n\n" + message
            from engine.conversation_language import prompt_with_response_language
            message = prompt_with_response_language(message)
            item["message"] = normalize_prompt_media(message, Path(payload.get("cwd") or Path.cwd()))
            if names:
                item["message"] = names.prepare_request(item["message"], payload, include_inventory=True)
                item["parentRecovery"] = names.deferred_request is not None
        except (OSError, ValueError, TypeError, EngineError) as error:
            self.reject_followup(item, str(error))
            return None
        return item

    def _with_subagent_inventory(self, message, *, payload=None, scope=None):
        from engine.subagent_memory import history_for_request, prompt_with_subagent_summaries
        from engine.subagent_name_mcp import current_bridge
        scope = self.scope if scope is None else scope
        payload = dict(self.payload if payload is None else payload)
        bridge = current_bridge()
        if bridge is not None and scope and all(bridge.scope.get(key) == scope.get(key) for key in ("root", "chat_id")):
            # Native events may be newer than the renderer's disk checkpoint.
            payload["subagentSummaries"] = [*(payload.get("subagentSummaries") or []), *bridge.records()]
        return prompt_with_subagent_summaries(message, history_for_request(payload, scope),
            include_empty=bool(scope and not scope.get("subagent_parent_chat_id")))

    def poll_followup(self, *, idle=False):
        if getattr(self, "context_mutation_active", False):
            if self.context_followups and (self.completed or idle) and not runtime.is_halted() and not self.closed:
                return self.context_followups.pop(0)[1]
            return None
        if self.completed and self.boundary_followups and not runtime.is_halted() and not self.closed:
            while self.boundary_followups:
                item = self._prepare(self.boundary_followups.popleft())
                if item is not None:
                    return item
        if self.subagent_notifications and (self.completed or idle) and not runtime.is_halted() and not self.closed:
            return self.subagent_notifications.pop(0)
        if self.deferred_followups and (self.completed or idle) and not runtime.is_halted() and not self.closed:
            return self.deferred_followups.pop(0)
        while not runtime.is_halted() and not self.closed:
            # Private predictors have no tools or background work to drive.
            # Block on the input queue (also woken by close/EOF) rather than
            # polling it fifty times a second for every open chat.
            wait = 1.0 if idle and self.typing_hints and self.idle_seconds is None else 0
            message = self.interactions.receive_message(timeout=wait)
            if message is None:
                return None
            if message.get("type") == "close_session":
                if (self.background_active or self.hold_active) and message.get("force") is not True:
                    # Idle-expiry requests can race a native child update or
                    # a paused queue. Stop/app teardown use cancellation (or
                    # explicit force).
                    self._session_waiting()
                    continue
                self.closed = True
                return None
            if message.get("type") == "hold_session":
                self.set_hold(message.get("hold") is True)
                continue
            if (not self.completed and message.get("type") == "followup" and
                    (self.payload.get("checkpointMaintenance") or
                     self.reviewing_notification and not message.get("immediate"))):
                # Preparing a maintenance follow-up arms parent recovery. Do so
                # only after the previous native turn has reached its boundary.
                self.boundary_followups.append(message)
                continue
            item = self._prepare(message)
            if item is not None:
                if not item.get("immediate") and not self.completed and not idle:
                    # FIFO dispatch can race a native continuation. Hold the
                    # input for the next turn without reporting a failed run.
                    self.deferred_followups.append(item)
                    continue
                return item
        return None

    def poll_subagent_notifications(self, state=None):
        """The engine observes children and wakes the parent only on transitions."""
        from engine.subagent_name_mcp import current_bridge
        bridge = current_bridge() or getattr((state or {}).get("subagents"), "name_bridge", None)
        if bridge is None or self.scope and self.scope.get("subagent_parent_chat_id"):
            return
        bridge.scope = copy.deepcopy(self.scope or bridge.scope)
        events = bridge.poll_notifications()
        if not events:
            return
        if not bridge.on_notification:
            self.event({"type": "subagent_notification", "events": events})
        if self.payload.get("checkpointMaintenance"):
            return
        self.subagent_notifications.append({"requestId": self.request_id, "payload": self.payload,
            "scope": self.scope, "automatic": True, "subagentNotification": True, "events": events,
            "message": self._with_subagent_inventory(bridge.notification_prompt(events),
                payload={**self.payload, "subagentSummaries": bridge.records()})})

    def poll_subagent_control(self):
        controls = getattr(self.interactions, "subagent_controls", None)
        if controls is None:
            return None
        while True:
            try:
                item = controls.get_nowait()
            except queue.Empty:
                return None
            if item.get("sender", "user") == "user" and item.get("action") == "message" and self.scope:
                try:
                    from engine.subagent_scope import apply_child_user_grants
                    apply_child_user_grants(self.scope, item.get("agentId"), {**item, "sender": "user"})
                except (ValueError, OSError) as error:
                    self.complete_subagent_control(item, {"ok": False, "error": str(error)})
                    continue
            return item

    def request_subagent_control(self, request):
        """MCP thread asks the existing transport; success requires native ACK."""
        key = uuid.uuid4().hex
        ready, box = threading.Event(), {}
        with self.subagent_control_lock:
            self.subagent_control_waiters[key] = (ready, box)
        envelope = {**request, "type": "subagent_control", "controlId": key}
        self.interactions.subagent_controls.put(envelope)
        try:
            deadline = time.monotonic() + 55
            while not ready.wait(0.05):
                if self.closed or runtime.is_halted() or time.monotonic() >= deadline:
                    return {"ok": False, "error": "The native provider did not acknowledge the subagent command."}
            return box["result"]
        finally:
            with self.subagent_control_lock:
                self.subagent_control_waiters.pop(key, None)

    def complete_subagent_control(self, envelope, result):
        key = envelope.get("controlId")
        with self.subagent_control_lock:
            waiter = self.subagent_control_waiters.get(key)
            if waiter:
                waiter[1]["result"] = result
                waiter[0].set()
        self.event({"type": "subagent_control_result", "controlId": key, "result": result})
        if result.get("ok") is True and envelope.get("action") == "message":
            self.event({"type": "subagent_message", "agentId": envelope.get("agentId"),
                        "content": envelope.get("content"), "sender": envelope.get("sender") or "user",
                        "messageId": key, "timestamp": time.time()})

    def wait_followup(self, timeout=IDLE_SECONDS, on_idle=None):
        idle_seconds = None if self.idle_seconds is None else min(timeout, self.idle_seconds)
        deadline = None if idle_seconds is None else time.monotonic() + idle_seconds
        retained = self.retained()
        while not runtime.is_halted() and not self.closed:
            if callable(on_idle) and on_idle() is False:
                self.event({"type": "session", "status": "closing"})
                return None
            item = self.poll_followup(idle=True)
            if item is not None:
                return item
            # Queue and background events can release the last hold during this poll.
            held = self.retained()
            if held:
                deadline = None
            elif retained and idle_seconds is not None:
                deadline = time.monotonic() + idle_seconds
            retained = held
            if self.interactions.closed.is_set() or (deadline is not None and time.monotonic() >= deadline):
                self.event({"type": "session", "status": "closing"})
                return None
            if not (self.typing_hints and self.idle_seconds is None):
                time.sleep(0.02 if deadline is None else min(0.02, max(0, deadline - time.monotonic())))
        return None

    def retained(self):
        """True while the native session must outlive the idle grace period."""
        return self.background_active or self.hold_active or self.context_mutation_active

    def set_context_mutation(self, active):
        active = bool(active)
        if active == self.context_mutation_active:
            return
        self.context_mutation_active = active
        if not active:
            self.context_followups.clear()
        self.event({"type": "context_mutation", "active": active})
        if self.completed and not self.closed:
            self._session_waiting()

    def queue_context_followup(self, item, token):
        """Schedule a trusted native-control turn without releasing the user queue."""
        if (not self.context_mutation_active or self.closed or runtime.is_halted()
                or not isinstance(token, str) or not token
                or not isinstance(item, dict) or item.get("automatic") is not True
                or not isinstance(item.get("message"), str) or not item["message"].strip()):
            raise ValueError("The native context transaction is not active.")
        if any(key == token for key, _ in self.context_followups):
            raise ValueError("The native context control turn is already queued.")
        self.context_followups.append((token, dict(item)))

    def drop_context_followups(self, token):
        self.context_followups[:] = [(key, item) for key, item in self.context_followups if key != token]

    def activate_followup(self, item, active=False, partial=None):
        # The trusted host already validated the new scope. Preserve runtime
        # homes, naming bridge, and native sandbox for the existing process.
        from engine.chat_isolation import update_live_scope
        from engine.chat_scope import validate_live_history
        validate_live_history(self.scope)
        scope = merge_scope(self.scope, item.get("scope"))
        update_live_scope(scope)
        if self.bridge:
            self.bridge.update(scope, item.get("user_texts", ()))
        self.scope = scope
        self.activated = item
        self.reviewing_notification = item.get("subagentNotification") is True
        # A forced message can arrive between native turns while the host
        # still owns the original response (for example while waiting for a child).
        active = active or (item.get("immediate") is True and not self.completed)
        if self.references and (not item.get("automatic") or self.completed):
            self.references.reset()
        if not item.get("automatic") and not item.get("payload", {}).get("linkedChatReply"):
            if "payload" in item:
                self.payload = dict(item["payload"])
            self.begin_user_message(active=active)
        if not active:
            from engine.conversation_context import artifact_versions
            self.before_files = None if self.typing_hints else artifact_versions(scope)
            self.request_id = item["requestId"]
            self.completed = False
            self.event({"type": "session", "status": "active"})
        item["active"] = active
        return item["message"]

    def accepted_followup(self, item):
        if item.get("parentRecovery") and not item.get("automatic"):
            # The provider has received only the review instructions. The user
            # envelope is acknowledged when its actual contents reach the CLI.
            self.recovery_followup = item
            self.activated = None
            return
        if item.get("recoveryDelivery") and self.recovery_followup is not None:
            item, self.recovery_followup = self.recovery_followup, None
            self.activated = None
        if item.get("automatic"):
            if self.activated is item:
                self.activated = None
            return
        if self.typing_hints and "typing_context_key" in item:
            self.typing_context_key = item["typing_context_key"]
        self.send({"type": "followup_ack", "requestId": item["requestId"],
                   "activeRequestId": self.request_id, "ok": True, "accepted": True})
        if self.activated is item:
            self.activated = None

    def reject_followup(self, item, error, *, uncertain=False, turn_ended=False):
        payload = item.get("payload") if isinstance(item.get("payload"), dict) else {}
        identity = item.get("requestId") or payload.get("requestId") or ""
        self.send({"type": "followup_ack", "requestId": identity, "activeRequestId": self.request_id,
                   "ok": False, "accepted": False, "errorKey": str(error),
                   **({"deliveryUncertain": True} if uncertain else {}),
                   **({"turnEnded": True} if turn_ended else {})})
        if self.activated is item:
            self.activated = None

    def begin_user_message(self, *, active=False):
        """A new user message: the tasks open now are earlier work (FIFO), with fresh continuations."""
        self.task_continuations = 0
        self.last_task_attempt = None
        self.repeated_task_attempts = 0
        self.response_continuations = 0
        # The first turn still owns its title request during a manual steer.
        if not active and self.title_bridge is not None:
            with self.title_bridge.lock:
                self.title_bridge.title_entry = (self.scope or {}).get("title_summary_entry")
            self.title_reminded = False
        if self.task_bridge is not None:
            try:
                self.task_bridge.begin_message()
            except (OSError, ValueError):
                pass

    def _user_followup_waiting(self):
        if self.deferred_followups or self.boundary_followups:
            return True
        pending = getattr(getattr(self.interactions, "messages", None), "queue", None)
        try:
            return any(isinstance(message, dict) and message.get("type") == "followup" for message in list(pending or ()))
        except RuntimeError:
            return False

    def _may_continue_tasks(self, result):
        return (self.task_bridge is not None and not self.typing_hints and not self.payload.get("checkpointMaintenance") and not self.closed
                and not self.completed and not runtime.is_halted() and not result.get("cancelled")
                and result.get("code") in (0, None) and not self.task_bridge.awaiting_user
                and not self._user_followup_waiting())

    def wait_for_task_work(self, result, state, idle_tick):
        """Keep the parent request open while native work can wake its unfinished task list."""
        if not self._may_continue_tasks(result) or not _work_still_running(state) or not self.task_bridge.actionable():
            return None
        while _work_still_running(state):
            if self.closed or runtime.is_halted():
                return None
            if not idle_tick() or self.interactions.closed.is_set():
                raise EngineError("The native session closed with unfinished tasks.")
            item = self.poll_followup(idle=True)
            if item is not None:
                if item.get("automatic") or item.get("immediate"):
                    self._carry_task_result(result)
                else:
                    self.complete_turn(result)
                return item
            if _work_still_running(state):
                time.sleep(.02)
        return self.task_continuation(result, state)

    def _carry_task_result(self, result):
        from engine.chat_task_mcp import merge_turn_results
        self._task_carry = merge_turn_results(self._task_carry, result)
        self.event({"type": "chunk", "text": "\n\n"})

    def title_pending(self, result):
        return (self.title_bridge is not None and not self.payload.get("checkpointMaintenance") and self.title_bridge.title_result is None
                and self.title_bridge.title_entry and not self.completed
                and not self.closed and not runtime.is_halted() and not result.get("cancelled")
                and result.get("code") == 0)

    def title_continuation(self, result):
        if not self.title_pending(result) or self.title_reminded:
            return None
        from engine.chat_title_summary_mcp import HINT
        self.title_reminded = True
        self._carry_task_result(result)
        return {"requestId": self.request_id, "payload": self.payload, "scope": self.scope, "automatic": True,
                "message": self._with_subagent_inventory(HINT + " Keep the answer already given and do not repeat completed work.")}

    def references_continuation(self, result):
        if (self.references is None or self.references.reminded or self.payload.get("checkpointMaintenance")
                or self.completed or self.closed or runtime.is_cancelled()):
            return None
        problem = self.references.problem(result, self._task_carry)
        if not problem:
            return None
        from engine.references_mcp import HINT
        self.references.reminded = True
        self._carry_task_result(result)
        return {"requestId": self.request_id, "payload": self.payload, "scope": self.scope, "automatic": True,
                "message": problem + "\n" + HINT + " Keep the work already done. If citations are missing from "
                           "existing prose, use update_message to put them beside the supported statements."}

    def task_continuation(self, result, state=None):
        """The automatic follow-up while the work on a user message stopped with open tasks.

        None lets the turn end: nothing is open, the model waits for the user,
        a new user message or delegated work will wake it anyway, the turn
        failed or was stopped.
        """
        if not self._may_continue_tasks(result):
            return None
        if _work_still_running(state):
            # YAAM notifies the parent when running children or commands change.
            return None
        open_work = self.task_bridge.actionable()
        if not open_work:
            return None
        # A long plan may take arbitrarily many native turns. Diagnose a provider
        # loop only when both its reply and the remaining work keep repeating.
        attempt = (open_work, result.get("output"), result.get("stdout"))
        self.repeated_task_attempts = self.repeated_task_attempts + 1 if attempt == self.last_task_attempt else 0
        self.last_task_attempt = attempt
        if self.repeated_task_attempts >= 3:
            result.update(code=1, errorKey="The provider repeatedly returned the same response with tasks still open. Retry to continue.")
            return None
        from engine.chat_task_mcp import continuation_prompt
        self.task_continuations += 1
        self._carry_task_result(result)
        # Diagnostics only: the host keeps the turn running and ignores this event.
        self.event({"type": "tasks_continuation", "attempt": self.task_continuations,
                    "openTaskIds": [task["id"] for task in open_work]})
        return {"requestId": self.request_id, "payload": self.payload, "scope": self.scope, "automatic": True,
                "taskContinuation": self.task_continuations,
                "message": self._with_subagent_inventory(continuation_prompt(open_work, self.task_continuations))}

    def response_continuation(self, result, state=None):
        """Keep a successful AGY turn without its final answer in the same request.

        Task continuations run first. The existing native session supplies the
        missing report; all output and the request ID stay. Tool previews and
        earlier progress are not a report. Repeated silence becomes an error.
        """
        from engine.live_provider import has_pending_work
        if (self.payload.get("provider") != "antigravity" or self.typing_hints
                or self.closed or self.completed or self.context_mutation_active
                or runtime.is_cancelled() or result.get("cancelled")
                or result.get("code") not in (0, None)
                or self._user_followup_waiting() or has_pending_work(state)):
            return None
        answered = (state or {}).get("root_answer_after_tools",
                                    bool(str(result.get("contextAnswer") or "").strip()))
        if answered or self.message_edited:
            return None
        if self.response_continuations >= 2:
            result.update(code=1, errorKey="Antigravity ended without a final response after two recovery attempts.")
            return None
        from engine.chat_task_mcp import merge_turn_results
        self.response_continuations += 1
        self._task_carry = merge_turn_results(self._task_carry, result)
        self.event({"type": "chunk", "text": "\n\n"})
        self.event({"type": "response_continuation", "attempt": self.response_continuations, "limit": 2})
        return {"requestId": self.request_id, "payload": self.payload, "scope": self.scope, "automatic": True,
                "message": self._with_subagent_inventory(
                    "[YAAM final response] Host notice, not written by the user: the native turn ended "
                    "without a final answer to the user after the last tool activity. Continue in this "
                    "same conversation. Do not repeat completed work or tool calls. Give your final "
                    "response now in the user's language: explain what you actually completed and "
                    "verified, and any remaining work or blocker. If you need the user, state the "
                    "specific question or required action. Do not claim unfinished work is done. "
                    "Task updates, reasoning, file previews and notifications do not replace this "
                    "ordinary chat response. Do not send a message to another chat or repeat previews.")}

    def complete_turn(self, result):
        if self.completed:
            return
        if self._task_carry is not None:
            from engine.chat_task_mcp import merge_turn_results
            result = merge_turn_results(self._task_carry, result)
            self._task_carry = None
        if self.title_pending(result):
            from engine.chat_title_summary_mcp import MISSING
            result = {**result, "code": 1, "errorKey": MISSING}
        if self.references and not self.payload.get("checkpointMaintenance") and not runtime.is_cancelled():
            problem = self.references.problem(result)
            if problem:
                result = {**result, "code": 1, "errorKey": problem}
        self.completed = True
        if self.typing_hints:
            from engine.typing_hints import clean_result
            result = clean_result(result)
        self.last_result = {**result, "requestId": self.request_id,
                            **({"subagentNotification": True} if self.reviewing_notification else {}),
                            "ok": result.get("code") == 0 and not result.get("cancelled")}
        if self.message_edited and not self.background_active:
            self.closed = True
            self.last_result["sessionClosed"] = True
        self.event({"type": "result", "result": self.last_result})
        self._session_waiting()

    def _session_waiting(self):
        self.event({"type": "session", "status": "background" if self.background_active else "idle",
                    "idleTimeoutMs": 0 if self.retained() or self.idle_seconds is None else round(self.idle_seconds * 1000)})

    def set_background_activity(self, active):
        """Keep native delegated work alive after its parent answer ends."""
        active = bool(active)
        if active == self.background_active:
            return
        self.background_active = active
        if self.completed and not self.closed:
            self._session_waiting()

    def set_hold(self, active):
        """Suspend idle expiry until queued work or checkpoint maintenance is released."""
        active = bool(active)
        if active == self.hold_active:
            return
        self.hold_active = active
        if self.completed and not self.closed:
            self._session_waiting()

    def finish(self, result):
        for item in self.deferred_followups:
            self.reject_followup(item, "The parent session closed before delivering this queued message.")
        self.deferred_followups.clear()
        while self.boundary_followups:
            self.reject_followup(self.boundary_followups.popleft(),
                                 "The parent session closed before delivering this queued message.")
        if self.recovery_followup is not None:
            sending = bool(self.activated and self.activated.get("recoveryDelivery"))
            self.reject_followup(self.recovery_followup, result.get("errorKey") or "Parent review did not finish.",
                                 uncertain=sending)
            self.recovery_followup = self.activated = None
        if self.activated is not None:
            self.reject_followup(self.activated, result.get("errorKey") or result.get("detail") or "The CLI ended before confirming the follow-up.", uncertain=True)
        if not self.completed:
            if "code" not in result:
                result = {"code": 0 if result.get("ok") else -1, **result}
            self.complete_turn({**result, "sessionClosed": True})
        self.closed = True
        self.event({"type": "session", "status": "closed"})
