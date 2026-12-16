"""Mandatory subagent naming capability, owned entirely by the Python engine.

Each provider session has an authenticated loopback bridge. Titles are correlated
by explicit provider IDs; a report cannot discover or change another chat.
"""
import contextvars
import functools
import hashlib
import hmac
import inspect
import json
import os
import secrets
import threading
import copy
import queue
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit
from urllib.request import Request, ProxyHandler, HTTPRedirectHandler, build_opener
from urllib.error import HTTPError

from engine.subagent_communication import HINT as SUBAGENT_COMMUNICATION_HINT
from engine.errors import EngineError

SERVER = "YAAM_subagent_name_sys"
URL_ENV = "YAAM_SUBAGENT_NAME_URL"
TOKEN_ENV = "YAAM_SUBAGENT_NAME_TOKEN"
TOOL_NAMES = ("report_subagent_name", "get_subagent_summaries", "resolve_subagent",
              "list_subagents", "read_subagent", "send_subagent_message", "stop_subagent",
              "delegate_subagent_access", "create_managed_subagent", "wait_subagent_for_user")
TOOLS = TOOL_NAMES
HINT = (
    "[YAAM native MCP readiness] Before the first native child spawn in a Qwen or Grok session, "
    "call YAAM_conversation_isolation_sys.get_conversation_scope and await success so the native "
    "child inherits the initialized system tools. Do not drop MCP tools from child definitions. "
    "For Antigravity 1.5 define_subagent, supply Name, Description, SystemPrompt, EnableMCPTools=true, "
    "EnableSubagentTools=false and EnableWriteTools as appropriate. Invoke each child with top-level "
    "TypeName, Role and Prompt. Omit Model or use inherit unless the user explicitly selects a model. "
    "On older schemas use enable_mcp_tools=true, enable_subagent_tools=false and the Subagents list. "
    "When the user asks you to wait for a Qwen child to finish, use agent with run_in_background=false "
    "and await its terminal result. Writing a date or a greeting in the child's chat means ordinary "
    "assistant output; create a file only if the user requested one. Never substitute your own output "
    "or tmp directory for the child's directories: the child can call get_conversation_scope for its own paths. "
    "[YAAM subagent titles] Before spawning a subagent, choose a short, "
    "specific title describing its objective in the user's language and put it "
    "in the native task_name or description argument when supported, so its "
    "name is available from the start. Do not wait for task completion to name "
    "the agent. As soon as the native spawn exposes an exact ID, call "
    "report_subagent_name from YAAM_subagent_name_sys "
    "(mcp__YAAM_subagent_name_sys__report_subagent_name), passing the exact agent, "
    "thread, session, task or tool-call ID returned by the native spawn tool and "
    "the objective as title. Never use a generic title such as Subagent, Subagente, "
    "Worker, Agent, Agente, or a numbered form such as Subagent 2. "
    "You may create subagents when useful or requested. When a number is specified, spawn exactly the number the user requested and no others: one requested "
    "subagent is one spawn, never extras for exploration, retries, bookkeeping or progress. "
    "If the native spawn returns only after the task "
    "finishes, the initial name must still come from its spawn arguments; "
    "the later MCP report only confirms or refines it. Pass this instruction to every "
    "child. A subagent can never create further subagents. Do not report a failed spawn. "
    "Never replace a child with a global history chat through create_chat, write_chat_message or send_chat_message. "
    "After a native error, cancellation or denial, use supported controls for the same child "
    "or stop and explain the limitation; do not infer permission to create an alternative worker. "
    "When a subagent record exposes nativeActiveId, use that ID for the provider's native tools. "
    "Keep id as its logical YAAM identity for read_subagent, report_subagent_name and resolve_subagent. "
    "Never reactivate retiredNativeIds. "
    + SUBAGENT_COMMUNICATION_HINT +
    "If you are the subagent, finish every assigned step yourself with the real tools "
    "before your final answer, including a required wait in the foreground until it ends. "
    "Do not stop after a partial update, do not hand the work back, do not invent results, "
    "and never spawn further subagents. "
    "Complete your own chat tasks, put the observed results in the final answer, then stop. "
    "If you are the parent, copy those completion rules into the child prompt and do not "
    "do the child's work yourself. "
    "Children do not need a published artifact to address the user. "
    "Keep responsibility for unfinished children: wait for their native "
    "completion or use the provider's supported wait/result tools before "
    "ending the task. Starting a background command or scheduling a wake-up "
    "does not complete the child's task; an empty wait or a receipt with no terminal "
    "result does not either. Await the requested work on the exact returned id and return "
    "its actual result. "
    "Do not end the turn, write result_summary, resolve the subagent, or mark the chat "
    "task done while a child you spawned is still running. "
    "If it stops without the required result, resume that same child until the work is "
    "finished. After the terminal result, leave no child active. "
    "Include task_summary: a brief plain-text account of what you asked the child "
    "to do. When it completes, call the same tool again with result_summary: a "
    "brief account of its confirmed result, even if the child has no visible final "
    "answer. Base it on observed evidence and state what remains unverified. "
    "Preserve file paths, but do not include "
    "file contents, tool calls or reasoning. Never claim a result for an unfinished "
    "or failed child. At each turn, review subagents marked needsReview in the "
    "supplied history or get_subagent_summaries. Check whether their assigned task "
    "has actually been resolved, including work completed by you or another agent. "
    "If unresolved, continue the authorized task or explain the concrete blocker; "
    "never mark it complete merely because it is old or stalled. "
    "A failure or cancellation alone, 'no steps completed', or a required restart "
    "does not resolve the assignment: keep the child failed/waiting and report its blocker. "
    "Reading read_subagent or checking a failed transcript verifies the diagnosis, not completed work. "
    "Cancellation of a tool or launch does not mean the user cancelled the assignment. "
    "If resolved, call resolve_subagent with its exact ID and a brief evidence-based account "
    "of what solved it and how you verified that. For a live child, first check "
    "its native status and stop or finish redundant work through the native tools. "
    "This marks the YAAM task completed and dismissible; it does not stop a CLI "
    "or claim the child's original execution succeeded. "
    "Later prompts include only subagent identities, titles and states. "
    "Use read_subagent or get_subagent_summaries to retrieve their tasks, "
    "results, activities and failure diagnostics when needed. "
    "Use the provider's native primitives to create, resume, stop and message your own children; "
    "never launch a substitute CLI yourself. When native delegation is unavailable, report the "
    "limitation. Use create_managed_subagent only for a provider without native delegation or "
    "with the user's confirmation at this model/effort. Children inherit the provider, tools and "
    "permission snapshot; model and effort default to their parent's selections. Give them only the "
    "assigned task, never fork the parent conversation. Later grants require explicit delegation. "
    "A child must not read or message its parent or siblings; it asks for information in its own output. "
    "YAAM monitors changes and notifies the parent, so the model must not poll or wait in a loop. "
    "States are running, failed, waiting and completed. Native completion or explicit interruption "
    "means waiting; only the parent assigns completed with resolve_subagent after reading the "
    "child's inputs, outputs and results (or explaining verified resolution elsewhere). "
    "Before handling a new user request after a restart, review every unresolved child. "
    "The native parent CLI stays alive until all children are resolved, except an explicit user "
    "stop or provider/application failure; that requires a new user message to resume. "
    "read_subagent returns the compacted child context by default; original=true requests originals. "
    "Only the user can archive completed children. Archived children are inaccessible to the parent. "
    "This mandatory system MCP supplies scoped management; native provider capabilities remain authoritative."
)
_current = contextvars.ContextVar("YAAM_subagent_names", default=None)


def validate(agent_id, title):
    from engine.subagents import _generic_title
    if not isinstance(agent_id, str) or not agent_id.strip() or len(agent_id) > 200 or any(ord(c) < 32 for c in agent_id):
        raise ValueError("Use the exact ID returned by the native spawn tool.")
    if not isinstance(title, str) or len(title) > 80:
        raise ValueError("Use a short title describing the subagent's objective.")
    title = " ".join(title.split())
    if _generic_title(title):
        raise ValueError("Use a specific objective, not a generic agent name.")
    return agent_id.strip(), title


@dataclass
class ParentRecovery:
    prompt: str
    request_id: str
    ids: set
    include_inventory: bool
    reads: dict = field(default_factory=dict)
    decisions: dict = field(default_factory=dict)


class NameBridge:
    def __init__(self, history=None, on_resolution=None, scope=None, config=None, on_control=None, on_change=None,
                 ask=None, on_notification=None):
        self.names = {}
        self.reports = {}
        self.history = history or []
        self.on_resolution = on_resolution
        from engine.chat_isolation import current_scope
        self.scope = copy.deepcopy(scope if scope is not None else current_scope()) or {}
        from engine.live_scope import management_context
        self.permission_context = management_context()
        self.config = dict(config or {})
        if not self.config:
            try:
                from engine.subagent_capabilities import current_identity
                self.config = dict(current_identity() or {})
            except ImportError:
                pass
        self.on_control = on_control
        self.ask = ask
        self.native_available = None
        self.on_change = on_change
        self.notifications = []
        from engine.subagent_state import public_status
        self.observed = {item["id"]: ("completed", None) for item in self.history
                         if isinstance(item, dict) and item.get("id") and public_status(item) == "completed"}
        self.on_notification = on_notification
        self.read_pages = {}
        self.deferred_request = None
        self._snapshot_ids = set()
        # Recovered records describe an earlier birth. Observing or resolving
        # them must never copy today's parent grants into a new snapshot.
        self._historical_ids = {item["id"] for item in self.history
                                if isinstance(item, dict) and item.get("id")}
        self.controls = queue.Queue()
        self.hubs = []
        self.child_references = None
        self.lock = threading.RLock()
        from engine.managed_subagents import ManagedSubagents
        self.managed = ManagedSubagents(self)
        self.token = secrets.token_hex(32)
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                if self.path not in ("/name", "/summaries", "/resolve", "/read", "/control", "/delegate", "/create") or not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + bridge.token):
                    self.send_error(403)
                    return
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                    if not 0 < size <= (524288 if self.path in ("/create", "/control") else 16384):
                        raise ValueError("Invalid report size.")
                    data = json.loads(self.rfile.read(size))
                    if self.path == "/create":
                        result = bridge.create_managed(data.get("title"), data.get("prompt"), data.get("reason", ""))
                    elif self.path == "/summaries":
                        result = bridge.summaries(data.get("offset", 0), data.get("limit", 50))
                    elif self.path == "/resolve":
                        result = bridge.resolve(data.get("agent_id"), data.get("result_summary"))
                    elif self.path == "/read":
                        result = bridge.read(data.get("agent_id"), data.get("original", False), data.get("offset", 0), data.get("limit", 50))
                    elif self.path == "/control":
                        if data.get("action") == "wait_for_user":
                            result = bridge.wait_for_user(data.get("agent_id"), data.get("content", ""))
                        else:
                            result = bridge.control(data.get("agent_id"), data.get("action"), data.get("content", ""))
                    elif self.path == "/delegate":
                        result = bridge.delegate(data.get("agent_id"), data.get("paths", []), data.get("chat_ids", []),
                            access=data.get("access", "read"), chat_access=data.get("chat_access", "read"),
                            mcp_servers=data.get("mcp_servers", []), tools=data.get("tools", []))
                    else:
                        result = bridge.report(data.get("agent_id"), data.get("title"),
                                               data.get("task_summary", ""), data.get("result_summary", ""))
                    status = 200
                except (ValueError, TypeError, AttributeError, OSError, EngineError) as error:
                    status, result = 400, {"error": str(error)}
                body = json.dumps(result, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=lambda: self.server.serve_forever(poll_interval=0.05), daemon=True)
        self.thread.start()

    def spec(self):
        from engine.paths import engine_python, ENGINE_ROOT
        return {"command": engine_python(), "args": ["-m", "engine.subagent_name_mcp"],
                "env": {"PYTHONPATH": str(ENGINE_ROOT), "PYTHONUNBUFFERED": "1",
                        URL_ENV: f"http://127.0.0.1:{self.server.server_port}/name", TOKEN_ENV: self.token}}

    def _parent_only(self):
        if self.scope.get("subagent_parent_chat_id"):
            raise ValueError("A child cannot manage, read or message other agents or mark itself completed.")

    def create_managed(self, title, prompt, reason=""):
        from engine.subagent_capabilities import capability, selection_for
        self._parent_only()
        _, title = validate("managed", title)
        if not self.scope.get("chat_id") or not self.scope.get("root"):
            raise ValueError("Managed delegation requires a YAAM parent conversation.")
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 100000:
            raise ValueError("Provide the child's assignment (1 to 100000 characters).")
        if not isinstance(reason, str) or len(reason) > 1000:
            raise ValueError("Describe the native capability limitation in at most 1000 characters.")
        provider = self.config.get("provider")
        observed = capability(provider, native_available=self.native_available)
        current, _ = self.permission_context()
        source = current if current.get("chat_id") == self.scope["chat_id"] else self.scope
        settings = {**self.config, **selection_for(source, title)}
        if observed.get("native") is not False:
            if observed.get("native") is None or observed.get("available") is True:
                raise ValueError("Use the provider's native delegation for this session.")
            if not reason.strip() or not callable(self.ask):
                raise ValueError("Explain why native delegation is unavailable and obtain confirmation in the parent chat.")
            # Some transports never advertise a tool list. Show the reported
            # limitation to the person instead of assuming absence from a model name.
            detail = (f"{provider} / {settings.get('model') or 'default'} / {settings.get('effort') or 'default'}\n"
                      f"{title}\n{prompt}\n\n{reason.strip()}")
            reply = self.ask({"kind": "permission", "title": "Create a YAAM-managed subagent?",
                              "tool": "create_managed_subagent", "detail": detail})
            if not reply or reply.get("decision") != "allow":
                raise ValueError("Managed subagent creation was not authorized.")
            if self.native_available is True:
                raise ValueError("Native delegation became available. Use the native provider tool.")
        return self.managed.create(title, prompt, settings.get("model") or "", settings.get("effort") or "")

    def records(self):
        from engine.subagents import without_root_agents
        from engine.subagent_store import archived, marked_ids, stable_ids
        with self.lock:
            raw = self.history + [record for hub in self.hubs for record in hub.snapshots()]
        records = {}
        hidden = marked_ids(raw)
        for record in without_root_agents(raw):
            if isinstance(record, dict) and record.get("id") and not stable_ids(record) & hidden and not archived(self.scope, record):
                from engine.child_permission_requests import overlay_record
                records[record["id"]] = overlay_record(self.scope, record)
        return list(records.values())

    def find(self, agent_id):
        self._parent_only()
        if not isinstance(agent_id, str) or not agent_id.strip():
            raise ValueError("Use the exact subagent ID.")
        matches = [item for item in self.records() if agent_id in [item["id"], *item.get("aliases", [])]]
        if len(matches) != 1:
            raise ValueError("Unknown or ambiguous subagent ID in this chat (archived agents are inaccessible).")
        return matches[0]

    def observe(self, record, session=None):
        from engine.subagent_state import public_status
        from engine.subagent_store import archived, save_native
        if self.scope.get("subagent_parent_chat_id") or archived(self.scope, record):
            return
        ident = record["id"]
        if self.scope.get("root") and self.scope.get("chat_id"):
            selection_keys = ("provider", "model", "effort", "permissionMode")
            selection = (getattr(session, "creation_snapshot", None) or record.get("selection") or self.config)
            record["selection"] = {key: selection.get(key) for key in selection_keys}
            if ident not in self._snapshot_ids and (session is not None or ident not in self._historical_ids):
                from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope
                from engine.chat_isolation import current_scope
                source = current_scope() or self.scope
                if session is not None:
                    if not getattr(session, "creation_scope", None):
                        session.creation_scope = copy.deepcopy(source)
                    source = session.creation_scope
                previous = getattr(session, "creation_snapshot", None) if session is not None else None
                if ident in self._historical_ids and not previous:
                    from engine.subagent_scope import load_subagent_scope
                    from engine.subagent_store import child_id
                    previous = load_subagent_scope(self.scope["root"], child_id(self.scope, record))
                    if not previous:
                        raise ValueError("The historical subagent has no valid creation snapshot.")
                    session.creation_snapshot = copy.deepcopy(previous)
                    session.creation_scope = copy.deepcopy(previous["scope"])
                if previous:
                    from engine.chat_scope import _subagent_conversation_id, _scoped_dirs
                    from pathlib import Path
                    snapshot = copy.deepcopy(previous)
                    old_child = snapshot["childChatId"]
                    snapshot["agentId"] = ident
                    snapshot["childChatId"] = _subagent_conversation_id(self.scope["chat_id"], ident)
                    own = snapshot["scope"]
                    own["chat_id"] = snapshot["childChatId"]
                    own["subagent_native_id"] = ident
                    own["read_chat_ids"] = [snapshot["childChatId"] if value == old_child else value for value in own.get("read_chat_ids", [])]
                    output, tmp, media = _scoped_dirs(Path(self.scope["root"]), snapshot["childChatId"])
                    own.update(write_dirs=[str(output), str(tmp)], output_dir=str(output), temp_dir=str(tmp), media_dir=str(media))
                else:
                    from engine.subagent_capabilities import selection_for
                    selection = {**self.config, **selection_for(source, record.get("title", ""))}
                    snapshot = capture_subagent_scope(source, ident, provider=self.config.get("provider", ""),
                        model=selection.get("model", ""), effort=selection.get("effort", ""),
                        permission_mode=self.config.get("permissionMode"), mcp_servers=self.config.get("mcpServers"))
                snapshot = persist_subagent_scope(self.scope["root"], snapshot["childChatId"], snapshot)
                record["selection"] = {key: snapshot.get(key) for key in selection_keys}
                if session is not None and not previous:
                    session.creation_snapshot = copy.deepcopy(snapshot)
                self._snapshot_ids.add(ident)
                from engine.subagent_store import ensure_conversation
                ensure_conversation(self.scope, record, snapshot)
            if session is not None:
                from engine.subagent_capabilities import bind_selection_title
                bind_selection_title(session, record)
                save_native(self.scope, record, session)
        from engine.child_permission_requests import overlay_record
        record.update(overlay_record(self.scope, record))
        state = public_status(record)
        with self.lock:
            needed = record.get("permissionRequest") or {}
            observed = (state, needed.get("createdAt"))
            if self.observed.get(ident) != observed:
                recovery = self.deferred_request
                if recovery and ident in recovery.ids and (ident in self.observed or
                        ident in recovery.reads and recovery.reads[ident][0] != state):
                    confirmed = recovery.decisions.get(ident) == ("resumed", record.get("nativeGeneration"))
                    if state != "running" or not confirmed:
                        recovery.decisions.pop(ident, None)
                    reviewed = recovery.reads.pop(ident, None)
                    if session is not None and state == "running" and reviewed and reviewed[0] != "running":
                        # A native resume can bypass YAAM's message control. Require
                        # a new parent input on this same child after the review.
                        if any(isinstance(row, dict) and row.get("sender") == "parent"
                               and isinstance(row.get("timestamp"), (int, float)) and row["timestamp"] >= reviewed[1]
                               for row in record.get("messages") or []):
                            recovery.decisions[ident] = ("resumed", record.get("nativeGeneration"))
                if ident in self.observed:
                    self.read_pages.pop((ident, False), None)
                    self.read_pages.pop((ident, True), None)
                self.observed[ident] = observed
                event = {"id": ident, "title": record.get("title", ""), "status": state,
                         **({"message": needed["message"], "waitingForParent": True} if needed else {})}
                self.notifications.append(event)
                if self.on_notification is not None:
                    self.on_notification(event)
                if needed and callable(self.on_change):
                    self.on_change(record)

    def has_unresolved(self):
        from engine.subagent_state import public_status
        return any(public_status(item) != "completed" for item in self.records())

    def poll_notifications(self):
        self._parent_only()
        # Called by the host while processing native events, never by a model
        # timer. Include saved unresolved work after a parent restart.
        for record in self.records():
            self.observe(record)
        with self.lock:
            events, self.notifications = self.notifications, []
        return events

    def notification_prompt(self, events):
        return ("[YAAM subagent state changes]\n" + json.dumps(events, ensure_ascii=False)
                + "\nYAAM observed these transitions. Read each affected child's messages with read_subagent, "
                "including user inputs and produced results. Resume failed/waiting work using the native "
                "provider tool, or use resolve_subagent only after verifying the assignment is fulfilled "
                "or explaining why it is already resolved or no longer needed. Do not poll or create duplicates.")

    def _review_context(self, record, original):
        from engine.subagent_store import conversation
        value = conversation(self.scope, record, original=original)
        if previous := record.get("previousPermissionRequest"):
            value["previousPermissionRequest"] = previous
        if record.get("terminalAnswer") and record.get("nativeStatus") in ("completed", "complete"):
            value["terminalAnswer"] = record["terminalAnswer"]
        needed = record.get("permissionRequest")
        if needed:
            value["permissionRequest"] = needed
            value.setdefault("messages", []).append({"role": "assistant", "content": needed["message"],
                                                     "sender": "host", "timestamp": needed["createdAt"]})
        from engine.subagent_state import public_status
        value.update(status=public_status(record), nativeStatus=record.get("nativeStatus") or record.get("status"))
        if record.get("failureReason"):
            value["failureReason"] = record["failureReason"]
        evidence = [value["messages"], value.get("summary"), value.get("status"), value["nativeStatus"],
                    value.get("failureReason"), value.get("permissionRequest"), value.get("previousPermissionRequest"),
                    value.get("terminalAnswer"), record.get("nativeGeneration")]
        stamp = hashlib.sha256(json.dumps(evidence, ensure_ascii=False, sort_keys=True).encode()).digest()
        return value, stamp

    def read(self, agent_id, original=False, offset=0, limit=50):
        if not isinstance(original, bool) or type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError("Use original boolean, offset >= 0 and limit from 1 to 100.")
        with self.lock:
            record = self.find(agent_id)
            key = record["id"]
            value, stamp = self._review_context(record, original)
            messages = value.pop("messages")
            end = min(len(messages), offset + limit)
            old_stamp, through = self.read_pages.get((key, original), (None, 0))
            if old_stamp != stamp:
                through = 0
            if offset <= through:
                self.read_pages[key, original] = stamp, max(through, end)
                recovery = self.deferred_request
                if recovery and key in recovery.ids and max(through, end) == len(messages):
                    recovery.reads[key] = (value["status"], time.time())
            return {"agentId": key, **value, "messages": messages[offset:end], "total": len(messages),
                    "nextOffset": end if end < len(messages) else None}

    def _require_review(self, record):
        for original in (False, True):
            seen = self.read_pages.get((record["id"], original))
            if seen:
                value, stamp = self._review_context(record, original)
                if seen == (stamp, len(value["messages"])):
                    return
        raise ValueError("Read all current pages of read_subagent for " + record["id"] +
                         " and review the assignment, inputs and results first.")

    def prepare_request(self, prompt, payload, *, include_inventory=False):
        """On a fresh parent CLI, deliver saved work for review before the new input."""
        from engine.subagent_memory import prompt_with_subagent_summaries, subagent_summaries
        if self.scope.get("subagent_parent_chat_id"):
            return prompt
        summaries = subagent_summaries(self.records())
        pending = [item for item in summaries if item.get("needsReview")]
        if not pending:
            return prompt_with_subagent_summaries(prompt, summaries, include_empty=bool(self.scope)) if include_inventory else prompt
        if (payload.get("linkedChatReply") or payload.get("automatic")
                or payload.get("sourceQueueEntryId") and "input" not in payload):
            raise ValueError("A new user message is required to restart the parent with unfinished children.")
        with self.lock:
            if self.deferred_request is not None:
                raise ValueError("Another user message is waiting for parent recovery.")
            self.read_pages.clear()
            self.deferred_request = ParentRecovery(prompt, str(payload.get("requestId") or ""),
                                                   {item["id"] for item in pending}, include_inventory)
        return prompt_with_subagent_summaries(
            "[YAAM parent recovery] The host is holding the new user message. Read all pages of each "
            "unfinished child's current messages with read_subagent and review the assignment and results. "
            "For each child, explicitly resolve verified work, resume it with a confirmed parent message, "
            "or use wait_subagent_for_user with the specific information or decision needed from the user. "
            "Finish this review turn to receive the user message.", summaries)

    def wait_for_user(self, agent_id, reason):
        with self.lock:
            record = self.find(agent_id)
            key = record["id"]
            recovery = self.deferred_request
            if not recovery or key not in recovery.ids:
                raise ValueError("This child is not awaiting a parent recovery decision.")
            self._require_review(record)
            from engine.subagent_state import public_status
            if public_status(record) not in ("waiting", "failed"):
                raise ValueError("Only a stopped or waiting child can await user input.")
            if not isinstance(reason, str) or not reason.strip() or len(reason) > 1600:
                raise ValueError("Explain what specific input or decision is needed from the user.")
            value, stamp = self._review_context(record, False)
            answer = record.get("terminalAnswer") or next((row.get("content") for row in reversed(value["messages"])
                if row.get("role") == "assistant" and row.get("content")), "") or record.get("failureReason") or ""
            latest = answer.rstrip().rsplit("\n\n", 1)[-1]
            if not record.get("permissionRequest") and not re.search(
                    r"[?？]\s*$|\b(?:necessito di|serve (?:una|la) (?:scelta|conferma)|in attesa (?:di|del)|"
                    r"need (?:your|the user's)|awaiting (?:user|your)|requires user input)\b", latest, re.I):
                raise ValueError("The reviewed child has no outstanding request for user input.")
            recovery.decisions[key] = ("waiting", stamp, reason.strip())
            return {"accepted": True, "agentId": key, "waitingForUser": True, "reason": reason.strip()}

    def reviewed_request(self, request_id=None):
        with self.lock:
            recovery = self.deferred_request
            if recovery is None or request_id is not None and request_id != recovery.request_id:
                return None
            from engine.subagent_state import public_status
            records = self.records()
            waiting = []
            for item in records:
                key, status = item["id"], public_status(item)
                if key not in recovery.ids or status == "completed":
                    continue
                decision = recovery.decisions.get(key)
                if status == "running" and decision == ("resumed", item.get("nativeGeneration")):
                    continue
                self._require_review(item)
                if decision and decision[0] == "waiting" and self._review_context(item, False)[1] == decision[1]:
                    waiting.append({"id": key, "reason": decision[2]})
                    continue
                raise ValueError("A parent decision is required for " + key +
                                 ": resume, resolve, or record the specific user input needed.")
            self.deferred_request = None
            prompt = recovery.prompt
            if waiting:
                prompt += "\n\n[YAAM children awaiting user input]\n" + json.dumps(waiting, ensure_ascii=False)
            if recovery.include_inventory:
                from engine.subagent_memory import prompt_with_subagent_summaries, subagent_summaries
                return prompt_with_subagent_summaries(prompt, subagent_summaries(records), include_empty=True)
            return prompt

    def control(self, agent_id, action, content=""):
        record = self.find(agent_id)
        if action not in ("stop", "message") or not isinstance(content, str) or len(content) > 100000:
            raise ValueError("Invalid subagent control.")
        if action == "message" and not content.strip():
            raise ValueError("A message must not be empty.")
        managed = self.managed.owns(record["id"])
        if not managed and not callable(self.on_control):
            raise ValueError("Native subagent control is unavailable in this session. Use the provider's native tools; do not create a replacement CLI.")
        recovery = self.deferred_request
        recovering = recovery is not None and record["id"] in recovery.ids
        if action == "message" and (recovering or record.get("status") != "running"):
            self._require_review(record)
        if managed:
            result = self.managed.control(record["id"], action, content, sender="parent")
        else:
            result = self.on_control({"agentId": record["id"], "action": action, "content": content, "sender": "parent"})
        if not isinstance(result, dict) or result.get("ok") is not True:
            raise ValueError((result or {}).get("error") or "The provider did not confirm this subagent operation.")
        if action == "message":
            from engine.child_permission_requests import clear_request
            from engine.subagent_store import child_id
            clear_request({"root": self.scope["root"], "chat_id": child_id(self.scope, record)})
            with self.lock:
                if recovering and self.deferred_request is recovery:
                    current = self.find(record["id"])
                    recovery.decisions[record["id"]] = ("resumed", current.get("nativeGeneration"))
        return result

    def delegate(self, agent_id, paths=(), chat_ids=(), *, access="read", chat_access="read", mcp_servers=(), tools=()):
        record = self.find(agent_id)
        from engine.subagent_scope import delegate_subagent_access
        from engine.subagent_store import child_id
        source, _texts = self.permission_context()
        source = source if source.get("chat_id") == self.scope.get("chat_id") else copy.deepcopy(self.scope)
        # Launch selections are host-held capabilities too. Apply them to the
        # derived base used by effective_scope when refreshing revocations.
        from engine.kb import mcps_from_kb_refs
        source = copy.deepcopy(source.get("derived_scope") or source)
        source["mcp_servers"] = mcps_from_kb_refs([*source.get("mcp_servers", []), *self.config.get("mcpServers", [])])
        return delegate_subagent_access(source, child_id(self.scope, record), paths, chat_ids,
            access=access, chat_access=chat_access, mcp_servers=mcp_servers, tools=tools)

    def report(self, agent_id, title, task_summary="", result_summary=""):
        self._parent_only()
        ident, title = validate(agent_id, title)
        requested_ident = ident
        from engine.subagent_memory import short_text, MAX_TASK, MAX_RESULT
        for value in (task_summary, result_summary):
            if not isinstance(value, str) or len(value) > 5000:
                raise ValueError("Use a brief plain-text task/result summary (at most 5000 characters).")
        with self.lock:
            from engine.subagent_store import archived
            # Native task paths can be reused in later turns. Bind a report to
            # the current exact session instead of renaming every historical alias.
            live = {session.id for hub in self.hubs for session in [hub.sessions.get(ident)] if session is not None}
            history_ids = {item.get("id") for item in self.history if isinstance(item, dict)
                           and ident in [item.get("id"), *item.get("aliases", [])]}
            candidates = live or ({ident} if ident in history_ids else history_ids)
            if len(candidates) > 1:
                raise ValueError("Ambiguous subagent alias; use its exact native ID.")
            ident = next(iter(candidates), ident)
            if result_summary and any(session.status == "running" for hub in self.hubs
                                      for session in [hub.sessions.get(ident)] if session is not None):
                raise ValueError("Finish or stop the native child before reporting its result.")
            if any(ident == item.get("id") and archived(self.scope, item)
                   for item in self.history + [item for hub in self.hubs for item in hub.snapshots()] if isinstance(item, dict)):
                raise ValueError("Archived subagents are inaccessible to the parent.")
            if len(self.names) >= 1024 and ident not in self.names:
                raise ValueError("Too many subagent titles in this turn.")
            self.names[ident] = title
            old = self.reports.get(ident) or self.reports.get(requested_ident, {})
            self.reports[ident] = {"title": title,
                                  "taskSummary": short_text(task_summary, MAX_TASK) or old.get("taskSummary") or title,
                                  "resultSummary": short_text(result_summary, MAX_RESULT) or old.get("resultSummary", "")}
            hubs = list(self.hubs)
            historical = []
            for item in self.history:
                if isinstance(item, dict) and ident == item.get("id"):
                    item = {**item, **self.reports[ident], "titleSource": "reported"}
                    historical.append(item)
                else:
                    historical.append(item)
            self.history = historical
        matched = False
        for hub in hubs:
            session = hub.sessions.get(ident)
            if session:
                matched = True
                hub.emit(session=session, force=True)
        if not matched and callable(self.on_change):
            for item in historical:
                if isinstance(item, dict) and ident == item.get("id"):
                    self.on_change(item)
                    matched = True
        return {"accepted": True, "matched": matched, "pending": not matched, "agentId": ident, "title": title}

    def report_for(self, session):
        with self.lock:
            return next((self.reports[key] for key in [session.id, *session.aliases] if key in self.reports), None)

    def title_for(self, session):
        report = self.report_for(session)
        return report["title"] if report else None

    def clear_result_for(self, session, *, new_assignment=False):
        """A resumed child must not inherit a previous task's completed result."""
        with self.lock:
            self.reset_child_references(session)
            for key in [session.id, *session.aliases]:
                if new_assignment:
                    self.reports.pop(key, None)
                    self.names.pop(key, None)
                    continue
                if key in self.reports:
                    self.reports[key] = {**self.reports[key], "resultSummary": ""}

    def reset_child_references(self, session):
        if self.child_references is not None:
            with self.lock:
                self.child_references.pop((getattr(session, "creation_snapshot", None) or {}).get("childChatId"), None)

    def child_reference_problem(self, session, answer):
        if self.child_references is None or not answer:
            return ""
        from engine.references_mcp import MISSING_CALL
        identity = (getattr(session, "creation_snapshot", None) or {}).get("childChatId")
        with self.lock:
            receipt = self.child_references.get(identity)
        return receipt.problem({"code": 0, "output": answer}) if receipt else MISSING_CALL

    def resolve(self, agent_id, result_summary):
        """Resolve a known task, never invent a child or rewrite native evidence."""
        from engine.subagent_memory import short_text, MAX_RESULT, normalize_resolution
        self._parent_only()
        if not isinstance(agent_id, str) or not agent_id.strip() or len(agent_id) > 200 or any(ord(c) < 32 for c in agent_id):
            raise ValueError("Use the exact subagent ID from get_subagent_summaries.")
        if not isinstance(result_summary, str) or len(result_summary) > 5000:
            raise ValueError("Provide a brief verified resolution (at most 5000 characters).")
        summary = short_text(result_summary, MAX_RESULT)
        if not summary:
            raise ValueError("Explain what resolved the task and how you verified it.")
        from engine.subagent_resolution import RESOLUTION_ERROR, resolution_summary_allowed
        # Validate the full explanation before short_text can truncate away a
        # trailing admission that the assignment still needs work.
        if not resolution_summary_allowed(result_summary):
            raise ValueError(RESOLUTION_ERROR)
        if not resolution_summary_allowed(summary):
            raise ValueError("Keep the verification or reason for closure within the first 1600 characters of the summary.")
        ident = agent_id.strip()
        with self.lock:
            records = self.records()
            # Canonical task paths can be reused in different provider sessions.
            # Reject ambiguous aliases rather than resolving an unrelated task.
            matched = {}
            for record in records:
                if not isinstance(record, dict):
                    continue
                aliases = record.get("aliases") if isinstance(record.get("aliases"), list) else []
                if ident == record.get("id") or ident in aliases:
                    matched[record["id"]] = record
            if len(matched) != 1:
                raise ValueError("Unknown or ambiguous subagent ID in this chat. Use the exact ID from get_subagent_summaries.")
            key, record = next(iter(matched.items()))
            from engine.subagent_resolution import resolution_evidence_allowed
            if not resolution_evidence_allowed(result_summary, record):
                raise ValueError("The child's terminal output says the assignment is incomplete or asks for help. "
                                 "Continue its work, or explain verified completion elsewhere before resolving it.")
            if any(session.id == key and session.status == "running"
                   for hub in self.hubs for session in hub.sessions.values()):
                raise ValueError("Stop or finish the native child before resolving its task.")
            old = normalize_resolution(record.get("resolution"), record) if record.get("status") == "completed" else None
            if not old or old.get("summary") != summary:
                self._require_review(record)
                from engine.subagent_store import conversation
                native = conversation(self.scope, record, original=True).get("native") or record
                if not resolution_evidence_allowed(summary, native):
                    raise ValueError("The child's terminal output is incomplete. Verify completion elsewhere or explain why the assignment is no longer needed.")
            resolution = (old if isinstance(old, dict) and old.get("summary") == summary else {
                "summary": summary, "previousStatus": (old or {}).get("previousStatus", record.get("status", "running")),
                "resolvedAt": datetime.now(timezone.utc).isoformat(), "source": "llm",
            })
            updated = {**record, "nativeStatus": record.get("nativeStatus") or record.get("status"),
                       "status": "completed", "resolution": resolution}
            self.history = [item for item in self.history if isinstance(item, dict) and item.get("id") != key] + [updated]
            sessions = []
            for hub in self.hubs:
                for session in list(hub.sessions.values()):
                    if session.id == key and session not in sessions:
                        sessions.append(session)
                        session.resolution = dict(resolution)
                        session.resolution_reset = False
            event = {"id": key, **resolution}
            if callable(self.on_resolution):
                self.on_resolution(event)
            for session in sessions:
                session.hub.emit(session=session, force=True)
            if not sessions:
                from engine.subagent_store import save_native
                save_native(self.scope, updated)
            self.observe(updated)
        return {"accepted": True, "agentId": key, "status": "completed", "resolution": resolution}

    def summaries(self, offset=0, limit=50):
        self._parent_only()
        from engine.subagent_memory import subagent_summaries
        if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
            raise ValueError("offset must be a non-negative integer.")
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 100:
            raise ValueError("limit must be an integer from 1 to 100.")
        summaries = subagent_summaries(self.records())
        end = min(len(summaries), offset + limit)
        return {"summaries": summaries[offset:end], "total": len(summaries),
                "nextOffset": end if end < len(summaries) else None}

    def close(self):
        self.managed.close()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=1)


@contextmanager
def naming_scope(history=None, on_resolution=None, scope=None, config=None, on_control=None, on_change=None,
                 ask=None, on_notification=None):
    existing = _current.get()
    if existing is not None:
        yield existing
        return
    bridge = NameBridge(history, on_resolution, scope, config, on_control, on_change, ask, on_notification)
    token = _current.set(bridge)
    try:
        yield bridge
    finally:
        _current.reset(token)
        bridge.close()


def with_naming(function):
    signature = inspect.signature(function)
    @functools.wraps(function)
    def wrapped(*args, **kwargs):
        arguments = signature.bind_partial(*args, **kwargs).arguments
        if arguments.get("compaction") or arguments.get("typing_hints"):
            return function(*args, **kwargs)
        with naming_scope():
            return function(*args, **kwargs)
    return wrapped


def attach_hub(hub):
    bridge = _current.get()
    if bridge is not None:
        hub.name_bridge = bridge
        with bridge.lock:
            if hub not in bridge.hubs:
                bridge.hubs.append(hub)


def current_bridge():
    return _current.get()


def report_name(url, token, agent_id, title, task_summary="", result_summary=""):
    ident, title = validate(agent_id, title)
    return _bridge_request(url, token, {"agent_id": ident, "title": title,
                                      "task_summary": task_summary, "result_summary": result_summary})


def _bridge_request(url, token, payload, route="/name"):
    parsed = urlsplit(url)
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port or parsed.path != "/name" or parsed.query or parsed.fragment or parsed.username:
        raise ValueError("Subagent naming is unavailable.")
    if len(token) != 64:
        raise ValueError("Subagent naming is unavailable.")

    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    request = Request(url.rsplit("/", 1)[0] + route, data=json.dumps(payload, ensure_ascii=False).encode(),
                      headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        timeout = None if route == "/create" else 60 if route == "/control" else 5
        with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=timeout) as response:
            return json.loads(response.read(16_777_216))
    except HTTPError as error:
        try:
            detail = json.loads(error.read(16384)).get("error") if error.code == 400 else None
        except (ValueError, AttributeError):
            detail = None
        finally:
            error.close()
        raise OSError(detail or "The engine did not accept this subagent update.") from error


def create_server():
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent, ToolAnnotations
    server = MCPServer(SERVER, instructions=HINT)

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False,
                                             idempotent_hint=True, open_world_hint=False))
    def report_subagent_name(agent_id: str, title: str, task_summary: str = "", result_summary: str = "") -> CallToolResult:
        """Set the objective as a subagent's YAAM title immediately after spawning.

        Spawn only the number of subagents the user requested. Title is a specific
        objective, never Subagent, Subagente, Worker, Agent or a numbered generic.
        result_summary is allowed only after that child is terminal and its output
        shows every requested step. A background launch or an empty wait is not
        a result. Omit result_summary while the child is running or failed.

        Args:
            agent_id: Exact native agent/thread/session/task/tool-call ID.
            title: Short specific objective in the user's language.
            task_summary: Brief requested task, plain text with file paths only.
            result_summary: Brief confirmed completed result; omit while running or failed.
        """
        try:
            result = report_name(os.environ.get(URL_ENV, ""), os.environ.get(TOKEN_ENV, ""), agent_id, title,
                                 task_summary, result_summary)
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result))], structured_content=result)

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False,
                                             idempotent_hint=True, open_world_hint=False))
    def get_subagent_summaries(offset: int = 0, limit: int = 50) -> CallToolResult:
        """Read subagent tasks, results and unresolved work from this chat only.

        Includes saved past turns and current agents, with needsReview for
        unresolved work and failure reasons when unsuccessful. It neither
        resumes agents nor reads other chats. Follow nextOffset for more records.
        """
        try:
            result = _bridge_request(os.environ.get(URL_ENV, ""), os.environ.get(TOKEN_ENV, ""),
                                     {"offset": offset, "limit": limit}, "/summaries")
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result))], structured_content=result)

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False,
                                             idempotent_hint=True, open_world_hint=False))
    def resolve_subagent(agent_id: str, result_summary: str) -> CallToolResult:
        """Mark a verified resolved task completed in YAAM so the user can close it.

        Read all current pages with read_subagent and verify the evidence first. If still unresolved,
        do the authorized work or report its blocker instead. The task may have
        been solved by someone else; preserve that distinction in result_summary.
        A failure/cancellation report, failed transcript review or required restart is not a resolution;
        keep that child failed/waiting. Explain verified completion elsewhere
        or why the assignment is no longer needed before closing it.
        Does not stop the native child or erase its failure/output. For a live
        child, first use native tools to finish or stop redundant work.

        Args:
            agent_id: Exact known ID from get_subagent_summaries (this chat only).
            result_summary: What resolved the task and how you verified it.
        """
        try:
            result = _bridge_request(os.environ.get(URL_ENV, ""), os.environ.get(TOKEN_ENV, ""),
                                     {"agent_id": agent_id, "result_summary": result_summary}, "/resolve")
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result))], structured_content=result)

    def call(route, payload):
        try:
            result = _bridge_request(os.environ.get(URL_ENV, ""), os.environ.get(TOKEN_ENV, ""), payload, route)
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=False))], structured_content=result)

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False))
    def list_subagents(offset: int = 0, limit: int = 50) -> CallToolResult:
        """List this parent's unarchived direct children and their four task states."""
        return call("/summaries", {"offset": offset, "limit": limit})

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False))
    def create_managed_subagent(title: str, prompt: str, reason: str = "") -> CallToolResult:
        """Create a direct YAAM-managed child when native delegation is unavailable.

        Provide a short specific title and only its assignment. On a native-capable
        provider first report the limitation and offer this alternative. The host
        asks the person to confirm the assignment and configuration. A denied or
        cancelled native call does not authorize a replacement.
        """
        return call("/create", {"title": title, "prompt": prompt, "reason": reason})

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False))
    def read_subagent(agent_id: str, original: bool = False, offset: int = 0, limit: int = 50) -> CallToolResult:
        """Read all child input/output, preferring its YAAM summary. Set original for original messages and native transcript; follow nextOffset."""
        return call("/read", {"agent_id": agent_id, "original": original, "offset": offset, "limit": limit})

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False))
    def send_subagent_message(agent_id: str, content: str) -> CallToolResult:
        """Send a parent message through the provider's existing native child session. A missing native host primitive is reported, never emulated with a new CLI."""
        return call("/control", {"agent_id": agent_id, "action": "message", "content": content})

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=True, open_world_hint=False))
    def wait_subagent_for_user(agent_id: str, reason: str) -> CallToolResult:
        """During recovery, record the specific user input blocking this reviewed child. Explain it to the user."""
        return call("/control", {"agent_id": agent_id, "action": "wait_for_user", "content": reason})

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=True, open_world_hint=False))
    def stop_subagent(agent_id: str) -> CallToolResult:
        """Interrupt the native child and leave it waiting for the parent. Does not complete or archive it."""
        return call("/control", {"agent_id": agent_id, "action": "stop"})

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=True, open_world_hint=False))
    def delegate_subagent_access(agent_id: str, paths: list[str] = [], chat_ids: list[str] = [],
                                access: str = "read", chat_access: str = "read",
                                mcp_servers: list[dict] = [], tools: list[str] = []) -> CallToolResult:
        """Delegate held capabilities to a direct child: file read/create/write/delete, chat read/message, selected MCP tools or explicit tool grants. Never ask the child to request approval."""
        return call("/delegate", {"agent_id": agent_id, "paths": paths, "chat_ids": chat_ids,
            "access": access, "chat_access": chat_access, "mcp_servers": mcp_servers, "tools": tools})

    from engine.native_mcp_routing import guard_server
    return guard_server(server)


if __name__ == "__main__":
    create_server().run()
