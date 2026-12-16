"""Human replies over the private Electron/engine pipe, never the LLM prompt."""
import json
import codecs
import os
import queue
import threading
import time
import uuid

from engine import interaction_protocol, runtime


class ChatInteractions:
    def __init__(self, source, send):
        self.source = source
        self.send = send
        self.pending = {}
        self.managed = {}
        self.messages = queue.Queue()
        self.subagent_controls = queue.Queue()
        self.context_controls = queue.Queue()
        self.on_followup = None
        # The user's actions on the chat's task list (the host's "empty completed" button).
        self.on_tasks_control = None
        self.early_task_controls = []
        self.lock = threading.Lock()
        self.closed = threading.Event()
        threading.Thread(target=self._read, daemon=True).start()

    def _lines(self):
        try:
            descriptor = self.source.fileno()
        except (AttributeError, OSError, ValueError):
            yield from self.source
            return
        # A daemon blocked in TextIOWrapper.readline holds its buffered-reader
        # lock at interpreter shutdown. Read the raw pipe instead, so a normal
        # completed turn can exit while Electron still owns the open writer.
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        buffer = ""
        while not self.closed.is_set():
            chunk = os.read(descriptor, 65536)
            if not chunk:
                return
            buffer += decoder.decode(chunk)
            lines = buffer.split("\n")
            buffer = lines.pop()
            yield from lines

    def _read(self):
        try:
            for line in self._lines():
                try:
                    message = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if not isinstance(message, dict):
                    continue
                if message.get("type") == "subagent_control":
                    self.subagent_controls.put(message)
                    continue
                if message.get("type") == "context_control":
                    self.context_controls.put(message)
                    continue
                if message.get("type") == "tasks_control":
                    # Applied at once, ahead of any follow-up written after it on this pipe.
                    with self.lock:
                        if self.on_tasks_control is None:
                            self.early_task_controls.append(message)
                        else:
                            self._apply_tasks_control(message)
                    continue
                if message.get("type") == "manage_chat_response":
                    key = message.get("manageId")
                    result = message.get("result")
                    if not isinstance(key, str):
                        continue
                    with self.lock:
                        pending = self.managed.get(key)
                        if pending is None or pending[0].is_set():
                            continue
                        pending[1]["result"] = result if isinstance(result, dict) else {"ok": False, "error": "Could not update the chat."}
                        pending[0].set()
                    continue
                if message.get("type") != "interaction_response":
                    self.messages.put(message)
                    callback = self.on_followup
                    if message.get("type") == "followup" and message.get("immediate") is True and callable(callback):
                        callback(message)
                    continue
                key = message.get("interactionId")
                if not isinstance(key, str):
                    continue
                with self.lock:
                    pending = self.pending.get(key)
                    if pending is None or pending[0].is_set():
                        continue
                    reply = interaction_protocol.reply(message, pending[2])
                    if reply is None:
                        continue
                    pending[1].update(decision=reply["decision"], answers=reply["answers"])
                    pending[0].set()
        except (OSError, ValueError):
            pass
        finally:
            self.closed.set()
            self.messages.put(None)

    def receive_message(self, timeout=None):
        """Host requests share one stdin reader with permission responses."""
        try:
            return self.messages.get(timeout=timeout)
        except queue.Empty:
            return None

    def bind_tasks_control(self, callback):
        # The pipe reader starts before the initial chat and its task bridge exist.
        with self.lock:
            self.on_tasks_control = callback
            for message in self.early_task_controls:
                self._apply_tasks_control(message)
            self.early_task_controls.clear()

    def _apply_tasks_control(self, message):
        try:
            self.on_tasks_control(message)
        except (OSError, ValueError, TypeError):
            pass

    def request(self, request, *, timeout=None):
        from engine.child_permission_requests import deny_native_interaction
        denied = deny_native_interaction(request)
        if denied:
            return denied
        if runtime.is_halted() or self.closed.is_set():
            return {"decision": "deny", "answers": {}}
        key = uuid.uuid4().hex
        interaction = interaction_protocol.request({**request, "id": key, "status": "pending"})
        if interaction is None:
            return {"decision": "deny", "answers": {}}
        ready, response = threading.Event(), {}
        with self.lock:
            self.pending[key] = (ready, response, interaction)
        self.send({"type": "interaction", "interactionVersion": 1, "interaction": interaction})
        try:
            deadline = time.monotonic() + timeout if timeout is not None else None
            while not ready.wait(0.1):
                if runtime.is_halted() or self.closed.is_set() or deadline is not None and time.monotonic() >= deadline:
                    return {"decision": "deny", "answers": {}}
            if runtime.is_halted():
                return {"decision": "deny", "answers": {}}
            return dict(response)
        finally:
            with self.lock:
                self.pending.pop(key, None)
            self.send({"type": "interaction", "interactionVersion": 1, "interaction": {"id": key, "status": "resolved"}})

    def request_manage(self, action, fields, timeout=70, *, cancelled=None):
        """Ask the host to apply one chat-history action and wait for its result."""
        if runtime.is_halted() or self.closed.is_set():
            return {"ok": False, "error": "Could not update the chat."}
        key = uuid.uuid4().hex
        ready, box = threading.Event(), {}
        with self.lock:
            self.managed[key] = (ready, box)
        self.send({"type": "manage_chat", "manageId": key, "action": action,
                   "fields": fields if isinstance(fields, dict) else {}})
        try:
            deadline = time.monotonic() + timeout
            while not ready.wait(0.05):
                if (runtime.is_halted() or self.closed.is_set() or time.monotonic() >= deadline
                        or cancelled is not None and cancelled()):
                    return {"ok": False, "error": "Could not update the chat."}
            result = box.get("result")
            return result if isinstance(result, dict) else {"ok": False, "error": "Could not update the chat."}
        finally:
            with self.lock:
                self.managed.pop(key, None)

    def close(self):
        self.closed.set()

    def decline_pending(self):
        """Steering can dismiss a wait; it can never authorize an operation."""
        with self.lock:
            for ready, response, _ in self.pending.values():
                if not ready.is_set():
                    response.update(decision="deny", answers={})
                    ready.set()
            for ready, box in self.managed.values():
                if not ready.is_set():
                    box["result"] = {"ok": False, "error": "Could not update the chat."}
                    ready.set()
