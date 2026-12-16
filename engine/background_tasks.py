"""Native work that outlives a parent answer, separate from subagent records.

Only provider protocol events and tool receipts are interpreted. Parent prose
is never evidence that a command started, ended, or delivered its notification.
The owning CLI stays alive through the parent's response to a completion.
"""
import re
from collections import OrderedDict


_TERMINAL = {"completed", "complete", "done", "success", "succeeded", "failed", "error",
             "stopped", "killed", "cancelled", "canceled", "interrupted"}
_RUNNING = {"running", "in_progress", "inprogress", "pending", "queued", "background"}
_SHELLS = {"bash", "shell", "run_shell_command", "execute_command", "run_command",
           "command_execution", "commandexecution", "exec_command", "run_terminal_command", "monitor"}


def _text(value):
    if isinstance(value, str):
        return value[:131072]
    if isinstance(value, list):
        return "\n".join(_text(part.get("text", "")) for part in value if isinstance(part, dict))[:131072]
    return ""


class BackgroundTasks:
    def __init__(self, provider):
        self.provider = provider
        self.running = set()
        self.aliases = {}
        self.tools = {}
        self.terminal = OrderedDict()
        self.parent_active = False
        self.awaiting_notification_response = False
        self.notification_activity_seen = False
        self.parent_ended = False
        self.parent_results = OrderedDict()

    def _start(self, identity):
        identity = str(identity or "")
        identity = self.aliases.get(identity, identity)
        if identity and identity not in self.terminal:
            self.running.add(identity)

    def _alias(self, call, identity):
        call, identity = str(call or ""), str(identity or "")
        if not identity:
            return
        if call and call != identity:
            self.running.discard(self.aliases.get(call, call))
            self.aliases[call] = identity
        self._start(identity)

    def _end(self, identity, *, notify=False, known=False):
        identity = str(identity or "")
        identity = self.aliases.get(identity, identity)
        known = identity in self.running or (known and identity not in self.terminal)
        self.running.discard(identity)
        if identity:
            self.terminal[identity] = None
            while len(self.terminal) > 2048:
                self.terminal.popitem(last=False)
        if known and notify:
            self.awaiting_notification_response = True
            # Once the initial result is already seen, the next result itself
            # belongs to the awakened turn (which may legitimately be empty).
            self.notification_activity_seen = self.parent_ended

    def _parent_activity(self):
        if self.awaiting_notification_response:
            self.notification_activity_seen = True
        if self.parent_ended:
            self.parent_active = True
            self.parent_ended = False

    def begin_turn(self, *, reviewing_children=False):
        """A host follow-up starts a new turn on the same native process."""
        self.parent_ended = False
        self.parent_active = True
        self.notification_activity_seen = self.awaiting_notification_response and reviewing_children

    def block_parent(self):
        """A transport-level error stops the parent, never its native jobs."""
        self.parent_ended = True
        self.parent_active = False
        self.awaiting_notification_response = False
        self.notification_activity_seen = False

    def _parent_end(self, identity=None):
        identity = str(identity or "")
        if identity:
            if identity in self.parent_results:
                return
            self.parent_results[identity] = None
            while len(self.parent_results) > 128:
                self.parent_results.popitem(last=False)
        already_ended = self.parent_ended
        self.parent_ended = True
        self.parent_active = False
        if self.notification_activity_seen or already_ended:
            # A distinct result after the original parent result can be a
            # successful silent notification turn, with no assistant blocks.
            self.awaiting_notification_response = False
            self.notification_activity_seen = False

    def active(self):
        return bool(self.running or self.parent_active or self.awaiting_notification_response)

    def _receipt(self, call, output, *, failed=False):
        """Recognize native shell results, never arbitrary assistant text."""
        text = _text(output)
        match = re.search(r"Command running in background with ID:\s*([\w-]+)", text)
        if not match and self.provider == "qwen":
            match = re.search(r"Background shell started\.\s+id:\s*(bg_[\w-]+)", text)
            if not match:
                match = re.search(r'Foreground command .*? promoted to background as (bg_[\w-]+)\.', text, re.S)
        if match and not failed:
            self._alias(call, match.group(1))
            return
        if isinstance(output, dict) and not failed:
            identity = output.get("background_task_id") or output.get("backgroundTaskId")
            if not identity and output.get("status") in _RUNNING:
                identity = output.get("task_id")
            if identity:
                self._alias(call, identity)
                return
        self._end(call)

    def _claude(self, event, state):
        if event.get("parent_tool_use_id"):
            return
        kind = event.get("type")
        if kind == "system":
            data = {**(event.get("data") if isinstance(event.get("data"), dict) else {}), **event}
            identity, subtype = data.get("task_id"), data.get("subtype")
            call = data.get("tool_use_id")
            task_type = str(data.get("task_type") or "").lower()
            known = str(identity or "") in self.running or str(call or "") in self.tools
            hub = state.get("subagents")
            known_child = hub is not None and (str(identity or "") in hub.sessions or str(call or "") in hub.sessions)
            if self.provider == "qwen" and subtype == "task_started" and not data.get("subagent_type"):
                # The Qwen monitor registry omits task_type/subagent_type.
                known = True
            if subtype in ("task_started", "task_progress") and (known or task_type in (
                    "local_bash", "local_shell", "local_workflow", "local_monitor", "bash", "shell")):
                self._alias(call, identity)
            elif subtype == "task_notification":
                status = str(data.get("status") or "completed").lower()
                if status in _TERMINAL:
                    self._end(identity, notify=True, known=known_child)
                elif status in _RUNNING and str(identity or "") in self.running and self.parent_ended:
                    self.awaiting_notification_response = True
                    self.notification_activity_seen = True
            elif subtype == "task_updated":
                status = str((data.get("patch") or {}).get("status") or "").lower()
                if status in _TERMINAL:
                    self._end(identity, notify=True)
            return
        if kind == "result":
            self._parent_end(event.get("uuid") or event.get("id"))
            return
        if kind in ("assistant", "stream_event", "control_request"):
            # Parent output after its previous result is a newly awakened turn.
            self._parent_activity()
        if kind not in ("assistant", "user"):
            return
        message = event.get("message") or {}
        content = message.get("content")
        if kind == "user":
            for match in re.finditer(r"<task-notification>(.*?)</task-notification>", _text(content), re.S):
                body = match.group(1)
                task = re.search(r"<task-id>([^<]+)</task-id>", body)
                status = re.search(r"<status>([^<]+)</status>", body)
                if task and status and status.group(1).lower() in _TERMINAL:
                    hub = state.get("subagents")
                    self._end(task.group(1), notify=True, known=hub is not None and task.group(1) in hub.sessions)
        for block in content if isinstance(content, list) else []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "tool_use":
                name, call = str(block.get("name") or "").lower(), str(block.get("id") or "")
                if name in _SHELLS:
                    self.tools[call] = name
                    self._start(call)
            elif block.get("type") == "tool_result":
                call = str(block.get("tool_use_id") or "")
                if call in self.tools:
                    self._receipt(call, block.get("content"), failed=block.get("is_error") is True)

    def _codex(self, event, state):
        method, params = event.get("method"), event.get("params") or {}
        root = state.get("thread_id") or state.get("codex_thread_id")
        thread = params.get("threadId") or (params.get("thread") or {}).get("id")
        if root and thread and root != thread:
            return
        if method == "turn/completed":
            self._parent_end((params.get("turn") or {}).get("id") or params.get("turnId"))
        elif method == "turn/started":
            self.begin_turn()
        elif str(method or "").startswith("item/"):
            self._parent_activity()
        if method in ("item/started", "item/completed"):
            item = params.get("item") or {}
            if item.get("type") != "commandExecution":
                return
            identity = item.get("id")
            if method == "item/started" or str(item.get("status") or "").lower() in _RUNNING:
                self._start(identity)
            else:
                self._end(identity, notify=self.parent_ended)

    def _grok(self, event, state):
        method, params = str(event.get("method") or "").lstrip("_"), event.get("params") or {}
        root = state.get("thread_id")
        if root and params.get("sessionId") and params["sessionId"] != root:
            return
        if "id" in event and isinstance(event.get("result"), dict) and "stopReason" in event["result"]:
            self._parent_end(event.get("id"))
        if method not in ("session/update", "x.ai/session/update", "x.ai/session_notification",
                          "x.ai/task_completed", "x.ai/task_backgrounded"):
            return
        update = params.get("update") or {}
        kind = update.get("sessionUpdate")
        if kind == "task_backgrounded":
            self._alias(update.get("tool_call_id"), update.get("task_id"))
            return
        if kind == "task_completed":
            task = update.get("task_snapshot") or {}
            self._end(task.get("task_id"), notify=update.get("will_wake") is True)
            return
        if kind == "background_tasks":
            for task in update.get("tasks") or []:
                if not isinstance(task, dict):
                    continue
                identity = task.get("task_id")
                if str(task.get("status") or "").lower() in _RUNNING:
                    self._start(identity)
                # A terminal list snapshot does not promise notification
                # delivery. Only task_completed settles a previously held ID.
            return
        if kind == "turn_completed":
            self._parent_end(update.get("prompt_id"))
            return
        if kind in ("agent_message_chunk", "agent_thought_chunk", "tool_call"):
            self._parent_activity()
        if kind not in ("tool_call", "tool_call_update"):
            return
        call = str(update.get("toolCallId") or "")
        name = str(update.get("toolName") or update.get("title") or "").lower()
        if name in _SHELLS or update.get("kind") == "execute":
            self.tools[call] = name
        if call not in self.tools:
            return
        status = str(update.get("status") or "").lower()
        if status in _TERMINAL:
            # Completing the launch tool is not completing its background job.
            output = update.get("rawOutput")
            task_id = output.get("task_id") if isinstance(output, dict) else None
            if task_id and status not in ("failed", "error", "cancelled"):
                self._alias(call, task_id)
            elif call not in self.aliases:
                self._end(call, notify=self.parent_ended)
        elif kind == "tool_call" or status in _RUNNING:
            self._start(call)

    def _antigravity(self, event, state):
        kind = event.get("event")
        body = event.get("result") or event.get("step_update") or {}
        root, identity = state.get("session_id"), body.get("conversation_id")
        if root and identity and root != identity:
            return
        if kind == "result":
            self._parent_end(event.get("uuid") or body.get("uuid"))
        if kind != "step_update":
            return
        if body.get("step_type") in ("agent_response", "thinking", "agent_thought", "reasoning", "tool"):
            self._parent_activity()
        info = body.get("tool_info") or {}
        name = str(info.get("name") or body.get("tool_name") or "").lower()
        if body.get("step_type") != "tool":
            return
        output = _text(info.get("output"))
        if name == "command_status":
            params = info.get("parameters") or {}
            command = params.get("CommandId") or params.get("command_id")
            if command and re.search(r"Command exited with code -?\d+\.", output):
                self._end(command)
            return
        if name not in _SHELLS:
            return
        call = str(body.get("step_index", ""))
        if str(body.get("state") or "").lower() in _TERMINAL:
            receipt = re.search(r"Background command ID:\s*([\w-]+)", output)
            if receipt and str(body.get("state") or "").lower() not in ("failed", "error"):
                self._alias(call, receipt.group(1))
            elif call not in self.aliases:
                self._end(call, notify=self.parent_ended)
        else:
            self._start(call)

    def feed(self, event, state):
        if not isinstance(event, dict):
            return
        if self.provider in ("claude", "qwen"):
            self._claude(event, state)
        elif self.provider == "openai":
            self._codex(event, state)
        elif self.provider == "grok":
            self._grok(event, state)
        elif self.provider == "antigravity":
            self._antigravity(event, state)


def observe_background(state, provider, event):
    tracker = state.get("background_tasks")
    if tracker is None:
        tracker = state["background_tasks"] = BackgroundTasks(provider)
    tracker.feed(event, state)


def has_background_tasks(state):
    tracker = (state or {}).get("background_tasks")
    return tracker is not None and tracker.active()


def begin_background_turn(state, *, reviewing_children=False):
    tracker = state.get("background_tasks")
    if tracker is not None:
        tracker.begin_turn(reviewing_children=reviewing_children)
