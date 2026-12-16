"""Run a direct YAAM child on its own engine pipe and creation snapshot."""
from contextlib import suppress
import json
import os
import re
import subprocess
import threading
import time
import uuid

from engine import chat_records
from engine.chat_access import now
from engine.kb import mcps_from_kb_refs
from engine.native_child_offline import private_json
from engine.paths import ENGINE_ROOT, engine_python
from engine.project_layout import chat_dir, chat_file
from engine.session_stream import stop as stop_process
from engine.subagent_scope import capture_subagent_scope, load_subagent_scope, persist_subagent_scope
from engine.storage_io import exclusive_lock
from engine.subagent_store import INDEX, INDEX_LOCK, archived, atomic_json, child_id, ensure_conversation, read_index


IDENTITY = re.compile(r"managed-[0-9a-f]{32}\Z")
OWNER_LOCK = "subagent-managed-owner.lock"


def saved_state(parent, linked, agent_id, index=None):
    """Read a managed child's state only through its verified parent index."""
    if not isinstance(agent_id, str) or not IDENTITY.fullmatch(agent_id):
        return None
    index = read_index(parent / INDEX) if index is None else index
    state = index.get("managed", {}).get(agent_id)
    if state is None:
        return None
    record = state["record"]
    if (record.get("id") != agent_id or record.get("continuationId") != linked
            or index["agents"].get(agent_id) != linked or child_id({"chat_id": parent.name}, {"id": agent_id}) != linked):
        raise ValueError("Invalid managed child identity.")
    return state


def stored_children(scope, index=None):
    """Resolve the parent's private index even before the next renderer save."""
    parent = chat_dir(scope["root"], scope["chat_id"])
    index = read_index(parent / INDEX) if index is None else index
    for ident in index.get("managed", {}):
        if not isinstance(ident, str) or not IDENTITY.fullmatch(ident):
            raise ValueError("Invalid managed child identity.")
        linked = child_id(scope, {"id": ident})
        if archived(scope, {"id": ident}):
            continue
        snapshot = load_subagent_scope(scope["root"], linked)
        state = saved_state(parent, linked, ident, index)
        if snapshot and snapshot.get("execution") == "managed" and state:
            yield snapshot, state


def launch():
    # The child installs its own scoped bridges. Parent pipe credentials,
    # contact files, scopes and provider-session identifiers never cross here.
    env = {k: v for k, v in os.environ.items() if not k.startswith(("YAAM_", "BDNF_"))}
    env.update(PYTHONPATH=str(ENGINE_ROOT), PYTHONUNBUFFERED="1", PYTHONIOENCODING="utf-8")
    return subprocess.Popen([engine_python(), "-m", "engine.chat"], cwd=ENGINE_ROOT, env=env,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            encoding="utf-8", start_new_session=os.name == "posix")


def _send(process, envelope):
    process.stdin.write(json.dumps(envelope, ensure_ascii=False) + "\n")
    process.stdin.flush()


class _Child:
    def __init__(self, manager, snapshot, state):
        self.hub = manager
        self.id = snapshot["agentId"]
        self.aliases = []
        self.root = snapshot["scope"]["root"]
        self.path = chat_file(snapshot["scope"]["root"], snapshot["childChatId"])
        self.state = state
        self.record = state["record"]
        self.resolution = self.record.get("resolution")
        self.process = self.thread = None
        self.stopping = False

    @property
    def status(self):
        return self.record["nativeStatus"]

    def snapshot(self):
        from engine.subagent_state import normalize_state
        from engine.subagents import MAX_TEXT
        return normalize_state({**self.record, "messages": list(self.record["messages"]),
                                "output": self.record.get("output", "")[:MAX_TEXT],
                                "answerText": self.record.get("answerText", "")[:MAX_TEXT],
                                "status": "completed" if self.resolution else self.status, "resolution": self.resolution})

    def save(self):
        self.record["resolution"] = self.resolution
        self.record["status"] = "completed" if self.resolution else self.status
        path = self.hub.index
        with exclusive_lock(path.with_name(INDEX_LOCK)):
            index = read_index(path)
            if index["agents"].setdefault(self.id, self.path.stem) != self.path.stem:
                raise ValueError("Invalid managed child identity.")
            index.setdefault("managed", {})[self.id] = self.state
            atomic_json(path, index)

    def transcript(self):
        chat = private_json(self.path)
        if (chat.get("id") != self.path.stem or (chat.get("subagentOrigin") or {}).get("id") != self.id
                or chat.get("subagentArchived")):
            raise ValueError("The managed child's conversation is unavailable.")
        return chat

    def write_transcript(self, chat):
        origin = chat["subagentOrigin"]
        revision = max(origin.get("managedRevision", 0), self.record.get("managedRevision", 0)) + 1
        origin.update(type="managed", title=self.record["title"], managedRevision=revision,
                      activeMessageId=self.record.get("activeMessageId", ""))
        chat["title"] = self.record["title"]
        self.record["managedRevision"] = revision
        atomic_json(self.path, chat)

    def payload(self, entry):
        from engine.chat_native_context import build
        snapshot = load_subagent_scope(self.root, self.path.stem)
        if not snapshot or snapshot.get("execution") != "managed" or snapshot["agentId"] != self.id:
            raise ValueError("The managed child's creation snapshot is unavailable.")
        with chat_records.lock(self.path):
            chat = self.transcript()
            rows = chat["messages"]
            history = ""
            if not entry.get("initial"):
                # Renderer saves can already contain a queued user turn and
                # its empty reply. Present and persist turns in delivery order.
                queued = {m["id"] for m in self.state["pending"]}
                past, current, future = [], [], []
                for row in rows:
                    key = row.get("queueEntryId") or row.get("id")
                    if key == entry["id"] or row.get("id") == entry["id"] + "-reply":
                        current.append(row)
                    elif key in queued:
                        future.append(row)
                    else:
                        past.append(row)
                history = build({**chat, "messages": past})
                user = next((m for m in current if m.get("role") == "user"), self.input_row(entry))
                if entry.get("sentAt"):
                    user.setdefault("sentAt", entry["sentAt"])
                reply = next((m for m in current if m.get("role") == "assistant"), self.reply_row(entry, "running"))
                chat["messages"] = [*past, user, reply, *future]
            chat["subagentOrigin"].update(nativeStatus="running", status="running", resolution=None)
            self.write_transcript(chat)
        source = entry["content"]
        return {**{k: snapshot[k] for k in ("provider", "model", "effort", "permissionMode")},
                "cwd": snapshot["scope"]["root"], "conversationId": self.path.stem,
                "requestId": entry["id"], "liveSession": True, "managedSubagent": True,
                "sender": entry["sender"], "sourceText": source if entry["sender"] == "user" else "",
                "kb": snapshot["scope"].get("mcp_servers", []),
                "prompt": (history + "\n\n" if history else "") + "[YAAM child message]\n" + source}

    @staticmethod
    def input_row(entry):
        return {"id": entry["id"], "role": "user", "sender": entry["sender"], "content": entry["content"],
                **({"sentAt": entry["sentAt"]} if entry.get("sentAt") else {}),
                **({"queueEntryId": entry["id"]} if entry["sender"] == "user" else {})}

    def reply_row(self, entry, status):
        return {"id": entry["id"] + "-reply", "role": "assistant", "nativeReply": True, "status": status,
                **self.record["selection"], **({"queueEntryId": entry["id"]} if entry["sender"] == "user" else {}),
                "content": self.record.get("output", ""), "answerText": self.record.get("answerText", "")}

    def finish(self, entry, status, error="", completed_at=None, generated_files=None):
        self.record.update(nativeStatus=status, failureReason=error, completedAt=completed_at or now())
        if status == "completed" and self.record.get("answerText"):
            from engine.subagents import MAX_TEXT
            self.record.update(terminalAnswer=self.record["answerText"][-MAX_TEXT:], terminalAnswerAt=time.time())
        with chat_records.lock(self.path):
            chat = self.transcript()
            row = self.reply_row(entry, {"completed": "complete", "failed": "error", "waiting": "cancelled"}[status])
            row["sentAt"] = self.record["completedAt"]
            if generated_files:
                row["generatedFiles"] = generated_files
            for message in chat["messages"]:
                if message.get("role") != "assistant":
                    continue
                if (entry.get("initial") and message.get("subagentSeed") == "result"
                        or message.get("id") == row["id"]
                        or entry["sender"] == "user" and message.get("queueEntryId") == entry["id"]):
                    if generated_files:
                        message["generatedFiles"] = generated_files
                    message.update(content=row["content"], answerText=row["answerText"], status=row["status"],
                                   sentAt=row["sentAt"], **self.record["selection"])
                    break
            else:
                chat["messages"].append(row)
            chat["subagentOrigin"].update(status=self.snapshot()["status"], nativeStatus=status)
            self.write_transcript(chat)
        self.state["active"] = None
        self.save()


class ManagedSubagents:
    """A naming-bridge hub, independent of every native provider's session map."""
    def __init__(self, bridge):
        self.bridge = bridge
        self.sessions = {}
        self.closed = False
        self.on_tasks = self.on_request = None
        self.lease = None
        self.index = None
        scope = bridge.scope
        if scope.get("root") and scope.get("chat_id") and not scope.get("subagent_parent_chat_id"):
            self.index = chat_dir(scope["root"], scope["chat_id"]) / INDEX
            if read_index(self.index).get("managed"):
                with bridge.lock:
                    self._open()

    def _open(self):
        if self.closed or self.index is None:
            raise ValueError("Managed subagents require an open parent conversation.")
        if self.lease is not None:
            return
        directory = self.index.parent
        if directory.resolve() != directory:
            raise ValueError("Unsafe managed subagent storage.")
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / OWNER_LOCK
        if path.is_symlink():
            raise ValueError("Unsafe managed subagent lease.")
        fd = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            from engine.native_runtime_lease import lock_descriptor
            lock_descriptor(fd, exclusive=True)
        except OSError:
            os.close(fd)
            raise ValueError("Another engine owns this parent's managed children.") from None
        self.lease = fd
        scope = self.bridge.scope
        try:
            for snapshot, state in stored_children(scope):
                child = _Child(self, snapshot, state)
                self.sessions[child.id] = child
                if state["pending"]:
                    state["paused"] = True
                if entry := state.get("active"):
                    # Delivery may have happened before the host failed. Keep
                    # the evidence and never silently replay an in-flight turn.
                    child.finish(entry, "failed", "The managed child engine was interrupted.")
                elif state["pending"]:
                    child.record["nativeStatus"] = "waiting"
                    child.save()
            self.bridge.hubs.append(self)
            for child in self.sessions.values():
                self._publish(child)
        except Exception:
            self.close()
            raise

    def snapshots(self):
        with self.bridge.lock:
            return [child.snapshot() for child in self.sessions.values()]

    def owns(self, agent_id):
        with self.bridge.lock:
            return agent_id in self.sessions

    def has_running(self):
        with self.bridge.lock:
            return any(child.status == "running" for child in self.sessions.values())

    def _publish(self, child):
        record = child.snapshot()
        self.bridge.observe(dict(record))
        if callable(self.bridge.on_change):
            pending = [child.input_row(entry) for entry in child.state["pending"] if not entry.get("initial")]
            self.bridge.on_change({**record, "pendingMessages": pending, "queuePaused": bool(child.state.get("paused"))})

    def emit(self, *, session, force=False):
        """NameBridge reports and verified resolutions arrive on this path."""
        with self.bridge.lock:
            report = self.bridge.report_for(session)
            if report:
                session.record.update(report)
            with chat_records.lock(session.path):
                if archived(self.bridge.scope, session.record):
                    raise ValueError("This managed child has been archived.")
                chat = session.transcript()
                chat["subagentOrigin"].update(status=session.snapshot()["status"], resolution=session.resolution)
                session.write_transcript(chat)
                session.save()
            self._publish(session)

    def create(self, title, prompt, model=None, effort=None):
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("A managed child requires an assignment.")
        with self.bridge.lock:
            self._open()
            ident = "managed-" + uuid.uuid4().hex
            config = self.bridge.config
            scope, _ = self.bridge.permission_context()
            if not scope or any(scope.get(k) != self.bridge.scope[k] for k in ("root", "chat_id")):
                scope = self.bridge.scope
            snapshot = capture_subagent_scope(scope, ident, provider=config["provider"],
                model=model or config.get("model"), effort=effort or config.get("effort"),
                permission_mode=config.get("permissionMode") or "ask",
                mcp_servers=mcps_from_kb_refs([*scope.get("mcp_servers", []), *config.get("mcpServers", [])]))
            snapshot["execution"] = "managed"
            linked = snapshot["childChatId"]
            snapshot = persist_subagent_scope(scope["root"], linked, snapshot)
            record = {"id": ident, "type": "managed", "execution": "managed", "title": title,
                      "titleSource": "reported", "input": prompt, "output": "", "answerText": "",
                      "continuationId": linked, "nativeStatus": "running", "messages": [],
                      "selection": {k: snapshot[k] for k in ("provider", "model", "effort", "permissionMode")}}
            entry = {"id": "assignment:" + ident, "sender": "parent", "content": prompt, "initial": True, "sentAt": now()}
            record["messages"].append(_Child.input_row(entry))
            ensure_conversation(scope, record, snapshot)
            child = _Child(self, snapshot, {"record": record, "pending": [entry], "active": None})
            child.save()
            self.sessions[ident] = child
            self._publish(child)
            self._schedule(child)
            return {"ok": True, "accepted": True, "managed": True, "agentId": ident, "chatId": linked,
                    "id": ident, "continuationId": linked,
                    "title": title, **record["selection"]}

    def _schedule(self, child):
        if (self.closed or child.thread or child.stopping or child.state["active"]
                or not child.state["pending"] or child.state.get("paused")):
            return
        child.thread = threading.Thread(target=self._work, args=(child,), daemon=True)
        child.thread.start()

    def _work(self, child):
        lock = self.bridge.lock
        try:
            while True:
                with lock:
                    if self.closed or child.stopping or child.state.get("paused") or not child.state["pending"]:
                        return
                    entry = child.state["pending"].pop(0)
                    child.state["active"] = entry
                    child.record.pop("terminalAnswer", None)
                    child.record.pop("terminalAnswerAt", None)
                    child.record.pop("completedAt", None)
                    child.record.update(nativeStatus="running", answerText="", output="", failureReason="",
                                        resultSummary="", activeMessageId=entry["id"])
                    if not entry.get("initial"):
                        child.record["messages"].append(child.input_row(entry))
                    child.save()
                result = {}
                try:
                    with lock:
                        if archived(self.bridge.scope, child.record):
                            return
                        payload = child.payload(entry)
                        if not self.closed and not child.stopping:
                            child.process = launch()
                        process = child.process
                        self._publish(child)
                    if process is not None:
                        result = self._run(child, process, payload)
                except (OSError, ValueError, EOFError, subprocess.SubprocessError) as error:
                    result = {"errorKey": str(error)}
                finally:
                    with lock:
                        if child.process:
                            stop_process(child.process)
                            with suppress(BrokenPipeError):
                                child.process.stdin.close()
                            child.process.stdout.close()
                            child.process = None
                with lock:
                    status = ("waiting" if self.closed or child.stopping or result.get("cancelled")
                              else "completed" if result.get("ok") else "failed")
                    child.record["output"] = result.get("stdout") or child.record["output"] or result.get("output", "")
                    child.record["answerText"] = result.get("output") or ""
                    reason = (result.get("errorKey") or result.get("stderr") or "The managed engine closed without a result.")
                    if status != "completed":
                        child.state["paused"] = True
                    child.finish(entry, status, str(reason) if status == "failed" else "", result.get("completedAt"), result.get("generatedFiles"))
                    self._publish(child)
        finally:
            with lock:
                child.thread = None
                if not archived(self.bridge.scope, child.record):
                    self._schedule(child)

    def _run(self, child, process, payload):
        _send(process, payload)
        last_emit = last_save = 0
        for line in process.stdout:
            event = json.loads(line)
            if not isinstance(event, dict):
                raise ValueError("Invalid managed engine response.")
            if event.get("requestId", "") not in ("", payload["requestId"]):
                continue
            kind = event.get("type")
            if kind == "result":
                result = event.get("result")
                if not isinstance(result, dict):
                    raise ValueError("Invalid managed engine result.")
                try:
                    _send(process, {"type": "close_session"})
                    process.wait(timeout=2)
                except (OSError, subprocess.TimeoutExpired):
                    pass
                return result
            if kind == "chunk" or kind == "context":
                with self.bridge.lock:
                    if kind == "chunk":
                        child.record["output"] += event.get("text", "")
                    else:
                        child.record["context"] = event.get("context")
                    now = time.monotonic()
                    if now - last_save >= 1:
                        child.save()
                        last_save = now
                    if now - last_emit >= 0.15:
                        self._publish(child)
                        last_emit = now
            elif kind == "manage_chat":
                action = event.get("action")
                fields = event.get("fields") or {}
                result = {"ok": False, "error": "This action requires the parent."}
                actors = {"__rdp_client": child.path.stem, "__chat_terminal": child.path.stem,
                          "__notify_chat": self.bridge.scope["chat_id"]}
                if (action == "__child_chat_message" and fields.get("actor_chat_id") == child.path.stem
                        and fields.get("actor_project_root") == child.root):
                    try:
                        result = self._send_chat_message(child, fields.get("arguments"))
                    except (OSError, ValueError) as error:
                        result = {"ok": False, "error": str(error)}
                if (action in actors and callable(self.on_request) and fields.get("actor_chat_id") == actors[action]
                        and fields.get("actor_project_root") == child.root):
                    result = self.on_request(action, fields, cancelled=lambda: self.closed or child.stopping)
                _send(process, {"type": "manage_chat_response", "manageId": event["manageId"],
                                "result": result})
            elif (kind == "tasks" and event.get("conversationId") == child.path.stem and callable(self.on_tasks)
                  and event.get("parentConversationId") == self.bridge.scope["chat_id"]):
                self.on_tasks({key: event[key] for key in ("conversationId", "parentConversationId", "tasks", "tasksRevision")})
            elif kind == "interaction":
                interaction = event["interaction"]
                if interaction.get("status") == "pending":
                    _send(process, {"type": "interaction_response", "interactionId": interaction["id"],
                                    "decision": "deny", "answers": {}})
        return {"errorKey": f"The managed engine exited without a result (exit code {process.poll()})."}

    def _send_chat_message(self, child, arguments):
        from engine.chat_access import effective_scope
        from engine.chat_message_mcp import CHILD_TOKEN_ENV, bridge_from_env, send_native_child_message
        snapshot = load_subagent_scope(child.root, child.path.stem)
        if (not isinstance(arguments, dict) or self.closed or child.stopping or not snapshot
                or snapshot.get("execution") != "managed" or snapshot["agentId"] != child.id
                or snapshot["parentChatId"] != self.bridge.scope["chat_id"] or archived(self.bridge.scope, child.record)):
            raise ValueError("The managed child's message capability is unavailable.")
        url, token, _ = bridge_from_env()
        child_token = os.environ.get(CHILD_TOKEN_ENV)
        if not child_token:
            raise ValueError("The parent has no authenticated child message transport.")
        receipt = send_native_child_message(effective_scope(snapshot["scope"]), arguments, (url, token, child_token))
        return {"ok": True, **receipt}

    def control(self, agent_id, action, content="", sender="parent", control_id=""):
        with self.bridge.lock:
            child = self.sessions.get(agent_id)
            if self.closed or not child or archived(self.bridge.scope, child.record):
                raise ValueError("This managed child is unavailable.")
            if action == "message":
                if sender not in ("user", "parent") or not isinstance(content, str) or not content.strip():
                    raise ValueError("A managed child requires a non-empty message and a valid sender.")
                ident = control_id or uuid.uuid4().hex
                entry = {"id": ident, "sender": sender, "content": content, "sentAt": now()}
                seen = [*child.state["pending"], *child.record["messages"]]
                existing = next((m for m in seen if m["id"] == ident), None)
                if existing:
                    if any(existing[k] != entry[k] for k in ("content", "sender")):
                        raise ValueError("The managed message ID was already used.")
                    return {"ok": True, "accepted": True, "managed": True, "duplicate": True}
                if child.stopping:
                    raise ValueError("The managed child is stopping.")
                if sender == "parent" and "@" in content:
                    from engine.subagent_scope import delegate_parent_mentions
                    scope, _ = self.bridge.permission_context()
                    if scope.get("chat_id") != self.bridge.scope["chat_id"]:
                        scope = self.bridge.scope
                    delegate_parent_mentions(scope, child.path.stem, content)
                from engine.child_permission_requests import clear_request
                clear_request({"root": self.bridge.scope["root"], "chat_id": child.path.stem})
                with chat_records.lock(child.path):
                    if archived(self.bridge.scope, child.record):
                        raise ValueError("This managed child has been archived.")
                    queued = bool(child.thread or child.state["pending"])
                    child.state["pending"].append(entry)
                    child.state["paused"] = False
                    child.resolution = None
                    child.record.update(nativeStatus="running", resultSummary="")
                    child.save()
                if queued:
                    self._publish(child)
                self._schedule(child)
                return {"ok": True, "accepted": True, "managed": True, "queued": queued, "messageId": ident}
            if action != "stop":
                raise ValueError("Unsupported managed child control.")
            receipts = child.state.setdefault("stopReceipts", {})
            if control_id and control_id in receipts:
                return {**receipts[control_id], "duplicate": True}
            if child.stopping:
                raise ValueError("The managed child is stopping.")
            child.state["paused"] = True
            worker = self._interrupt(child)
        if worker:
            worker.join()
        with self.bridge.lock:
            child.stopping = False
            if child.status == "running":
                child.record["nativeStatus"] = "waiting"
            result = {"ok": True, "accepted": True, "managed": True, "pausedMessages": len(child.state["pending"])}
            if control_id:
                receipts[control_id] = result
            child.save()
            self._publish(child)
        return result

    @staticmethod
    def _interrupt(child):
        child.stopping = True
        if child.process is not None:
            stop_process(child.process)
        return child.thread

    def close(self):
        with self.bridge.lock:
            self.closed = True
            threads = [self._interrupt(child) for child in self.sessions.values()]
        for thread in threads:
            if thread:
                thread.join()
        with self.bridge.lock:
            if self in self.bridge.hubs:
                self.bridge.hubs.remove(self)
            if self.lease is not None:
                os.close(self.lease)
                self.lease = None
