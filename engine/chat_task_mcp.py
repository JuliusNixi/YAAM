"""Mandatory per-chat task list, owned entirely by the Python engine.

Tasks live in the chat's JSON transcript (its top-level ``tasks`` array), reach
the model in every prompt of that chat, and are maintained through this MCP.
Only the host can remove completed records after a user clicks the trash button. Each
provider session has an authenticated loopback bridge, like subagent naming;
every accepted change is forwarded to the host, which stores it in the chat
file and refreshes the list shown above the message box.

The protocol the model follows at every message (HINT) is also enforced where
the engine can observe it: duplicates of an open task are refused, a group
completes only after its subtasks, the open tasks left by earlier messages
complete first (FIFO), and a message's work does not end while actionable
tasks remain open (engine.live_chat, automatic continuation) unless the model
explicitly waits for the user.
"""
import contextvars
import copy
import hmac
import json
import os
import re
import secrets
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

SERVER = "YAAM_task_chat_sys"
URL_ENV = "YAAM_TASK_CHAT_URL"
TOKEN_ENV = "YAAM_TASK_CHAT_TOKEN"
TOOLS = ("create_task", "update_task", "complete_task", "reopen_task", "list_tasks",
         "suspend_task", "resume_task", "assign_task", "unassign_task", "wait_for_user")
MAX_TASKS = 200
MAX_TEXT = 500
# A group is a task with subtasks (parentId). Levels: a group, its subtasks, their subtasks.
MAX_NESTING = 3
MAX_AGENT_ID = 200
MAX_AGENT_TITLE = 80
MAX_REASON = 500
_UNSET = object()
HINT = (
    "[YAAM chat tasks] This chat has its own task list, kept with the YAAM_task_chat_sys tools, shown "
    "to the user above the message box and included in every prompt of this chat under [YAAM chat "
    "tasks]. Keeping it is mandatory at every message and for every model, and its tools never need "
    "the user's permission: create_task adds a task, update_task rewrites its text or moves it into a "
    "group, complete_task marks it done, reopen_task marks it not done again, "
    "suspend_task and resume_task set a task aside and back, assign_task and unassign_task link tasks "
    "to a subagent, wait_for_user lets you stop for the user, list_tasks re-reads the list with exact IDs. "
    "The protocol: "
    "(1) At every new message read the list before anything else, then extract the tasks needed to "
    "reach the whole goal of the message; when the user already lists the tasks explicitly (letters, "
    "numbers, bullets), take exactly those. A message that asks for no work (a question, an "
    "acknowledgement) creates none. "
    "A request only to edit or test the task list is satisfied by those list operations: preserve "
    "the requested names, groups and open/done states. Creating a named task does not mean completing "
    "it. Do not add wrapper tasks for the list operations themselves. "
    "(2) Register them with create_task before starting the work: one short imperative sentence per "
    "task, in the user's language. "
    "(2bis) When the new message changes or extends tasks already in the list, rewrite them with "
    "update_task instead of creating new ones: never duplicate a task (YAAM refuses an open duplicate). "
    "(2tris) While you work, whenever a task turns out wrong, incomplete or missing, update or add "
    "tasks yourself at once, without waiting for a new message. "
    "(3) Mark each task with complete_task as soon as its work is actually done and verified; "
    "reopen_task it if that turns out to be wrong. "
    "(4) At every new message also re-check the tasks already present: complete those already done "
    "or made done by the message, update those it changes, and suspend those it explicitly cancels. "
    "(5) Finish the open tasks left by earlier messages first, oldest first (FIFO, in list order), and "
    "only then start the new ones. Only an explicit instruction of the user changes this: use "
    "suspend_task for work the user drops or sets aside (resume_task when asked). "
    "Only the user can remove records, using the task panel's trash button for completed tasks. "
    "YAAM refuses complete_task on a task while an earlier task left open by a previous "
    "message is still open. "
    "(6) Organize related tasks in groups whenever possible: a group is itself a task, and its steps are "
    "tasks created with create_task(text, parent_id=<group id>), up to three levels deep; "
    "update_task(task_id, parent_id=...) moves a task into a group and parent_id \"\" moves it back to "
    "the top level. "
    "(7) A group can be completed only after every one of its subtasks is completed; reopening a subtask "
    "reopens its groups. "
    "(8) Do not end your work on a message while tasks are open. Only when you cannot go on without the "
    "user's intervention or answer (a decision, missing information, a manual step), call "
    "wait_for_user(reason) and ask the user in your answer; otherwise YAAM makes you continue "
    "automatically on the open tasks. "
    "If the user explicitly requests only task-list changes or asks to leave tasks open, call "
    "wait_for_user(reason) after applying those changes to record that you are awaiting further "
    "instructions; do not invent a question or complete, suspend or delete those tasks. "
    "(9) When useful, and only then, assign tasks you delegate to a subagent you spawned (always when "
    "the user asks for it): assign_task(task_ids, agent_id) with the subagent's exact ID, the one its "
    "native spawn returned (a background spawn returns it at once, a foreground one in its result), also "
    "listed by list_subagents; report its title with report_subagent_name as well. A task belongs to at "
    "most one subagent: assigning it to another one moves it, unassign_task removes the assignment. "
    "You stay responsible for checking the delegated work and completing those tasks yourself. "
    "The list is in outline order: a group is followed by its subtasks, each carrying parentId. "
    "Use the exact task IDs from the list. These tools change only this chat's list: they never "
    "read files, run commands, spawn agents or contact other chats. "
    "After the work, always send an ordinary final chat response in the user's language explaining "
    "what you completed and verified, or the concrete blocker. Completing tasks, showing a preview "
    "or sending a notification does not replace this response."
)
_TASK_ID = re.compile(r"[A-Za-z0-9_-]{1,80}")
_current = contextvars.ContextVar("YAAM_chat_tasks", default=None)


def _now():
    return datetime.now(timezone.utc).isoformat()


def _timestamp(value):
    return value if isinstance(value, str) and 0 < len(value) <= 64 and not _CONTROL.search(value) else ""


_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def validate_text(text):
    if not isinstance(text, str):
        raise ValueError("Provide the task text as a short sentence.")
    cleaned = " ".join(text.split())
    if not cleaned:
        raise ValueError("Provide the task text as a short sentence.")
    if len(cleaned) > MAX_TEXT:
        raise ValueError(f"Keep the task text within {MAX_TEXT} characters.")
    return cleaned


def validate_id(task_id):
    if not isinstance(task_id, str) or not _TASK_ID.fullmatch(task_id.strip()):
        raise ValueError("Use the exact task ID from the task list (list_tasks).")
    return task_id.strip()


def valid_agent_id(value):
    return (isinstance(value, str) and 0 < len(value) <= MAX_AGENT_ID and value == value.strip()
            and not _CONTROL.search(value))


def normalize_task(value):
    """Return a clean task record, or None for anything that is not one."""
    if not isinstance(value, dict):
        return None
    identity = value.get("id")
    text = value.get("text")
    if not isinstance(identity, str) or not _TASK_ID.fullmatch(identity) or not isinstance(text, str):
        return None
    text = " ".join(text.split())[:MAX_TEXT]
    if not text:
        return None
    task = {"id": identity, "text": text, "done": value.get("done") is True}
    parent = value.get("parentId")
    if isinstance(parent, str) and parent != identity and _TASK_ID.fullmatch(parent):
        task["parentId"] = parent
    # A task the user told the model to set aside; a completed task is never suspended.
    if value.get("suspended") is True and not task["done"]:
        task["suspended"] = True
    # The subagent the model delegated this task to: one at most, by construction.
    if valid_agent_id(value.get("agentId")):
        task["agentId"] = value["agentId"]
        title = value.get("agentTitle")
        title = " ".join(title.split())[:MAX_AGENT_TITLE] if isinstance(title, str) else ""
        if title:
            task["agentTitle"] = title
    for key in ("createdAt", "updatedAt", "completedAt", "suspendedAt", "assignedAt"):
        if key == "suspendedAt" and "suspended" not in task or key == "assignedAt" and "agentId" not in task:
            continue
        stamp = _timestamp(value.get(key))
        if stamp:
            task[key] = stamp
    return task


def _resolve_parents(tasks):
    """Drop parent links that point nowhere, close a cycle or nest too deep; the task becomes top-level."""
    by_id = {task["id"]: task for task in tasks}
    for task in tasks:
        if "parentId" in task and task["parentId"] not in by_id:
            task.pop("parentId")
    for task in tasks:
        seen, current, hops = {task["id"]}, task, 0
        while "parentId" in current:
            parent = by_id[current["parentId"]]
            hops += 1
            if parent["id"] in seen or hops >= MAX_NESTING:
                task.pop("parentId")
                break
            seen.add(parent["id"])
            current = parent
    return tasks


def _consistent_groups(tasks):
    """A group is never done while one of its subtasks is open, even in a hand-edited file."""
    children = {}
    for task in tasks:
        children.setdefault(task.get("parentId"), []).append(task)

    def open_below(task):
        return any(not child["done"] or open_below(child) for child in children.get(task["id"], []))

    for task in tasks:
        if task["done"] and open_below(task):
            task["done"] = False
            task.pop("completedAt", None)
    return tasks


def outline(tasks):
    """Tasks in outline order: every group is followed by its subtasks, recursively."""
    children = {}
    for task in tasks:
        children.setdefault(task.get("parentId"), []).append(task)
    ordered = []

    def walk(parent):
        for task in children.get(parent, []):
            ordered.append(task)
            walk(task["id"])

    walk(None)
    return ordered


def normalize_tasks(value):
    tasks, seen = [], set()
    for item in value if isinstance(value, list) else []:
        task = normalize_task(item)
        if task is None or task["id"] in seen:
            continue
        seen.add(task["id"])
        tasks.append(task)
        if len(tasks) >= MAX_TASKS:
            break
    return outline(_consistent_groups(_resolve_parents(tasks)))


def _tree(tasks):
    by_id = {task["id"]: task for task in tasks}
    children = {}
    for task in tasks:
        children.setdefault(task.get("parentId"), []).append(task)
    return by_id, children


def suspended_ids(tasks):
    """Suspended tasks and everything inside them: a suspended group sets its subtasks aside too."""
    by_id, _children = _tree(tasks)
    result = set()
    for task in tasks:
        current = task
        while current is not None:
            if current.get("suspended"):
                result.add(task["id"])
                break
            current = by_id.get(current.get("parentId"))
    return result


def actionable_tasks(tasks):
    """The open work, in outline order: open leaves, and open groups whose subtasks are all done.

    A group with open subtasks is represented by those subtasks. Suspended
    tasks, and the tasks inside a suspended group, are not open work.
    """
    _by_id, children = _tree(tasks)
    aside = suspended_ids(tasks)
    return [task for task in outline(tasks) if not task["done"] and task["id"] not in aside
            and all(child["done"] for child in children.get(task["id"], []))]


def _pending_order(tasks):
    """Freeze previous-message order, with a group's prerequisites before its own completion."""
    _, children = _tree(tasks)
    ranks = {}

    def visit(parent):
        for task in children.get(parent, []):
            visit(task["id"])
            if not task["done"]:
                ranks[task["id"]] = len(ranks)

    visit(None)
    return ranks


def removable_completed(tasks, wanted=None):
    """IDs of completed tasks the user can empty: done, with every subtask removable as well."""
    _by_id, children = _tree(tasks)
    result = set()

    def visit(task):
        removable = all([visit(child) for child in children.get(task["id"], [])])
        removable = removable and task["done"] and (wanted is None or task["id"] in wanted)
        if removable:
            result.add(task["id"])
        return removable

    for task in children.get(None, []):
        visit(task)
    return result


def _short(task):
    return f"{task['id']} ({task['text'][:60]})"


class TaskBridge:
    """Serve one provider session's task operations over an authenticated loopback."""

    def __init__(self, tasks=None, on_change=None, *, start_server=True):
        self.tasks = normalize_tasks(tasks)
        self.on_change = on_change
        self.before_final_reply = None
        self.on_scoped_change = None
        self.child_scope = None
        # Resolves a subagent of this chat (engine.subagent_name_mcp): {"id", "title"}.
        self.resolve_agent = None
        # The model's explicit stop for the user in the current message (principle 8).
        self.awaiting_user = ""
        self.lock = threading.RLock()
        # Open tasks left by earlier messages: they complete first (principle 5).
        self.pending = _pending_order(self.tasks)
        self.server = None
        if not start_server:
            return
        self.token = secrets.token_hex(32)
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                if self.path != "/tasks" or not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + bridge.token):
                    self.send_error(403)
                    return
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                    if not 0 < size <= 16384:
                        raise ValueError("Invalid request size.")
                    data = json.loads(self.rfile.read(size))
                    if not isinstance(data, dict):
                        raise ValueError("Invalid request.")
                    result = bridge.apply(data.get("action"), data)
                    if data.get("action") == "complete" and result.get("nextStep") and bridge.before_final_reply:
                        result["nextStep"] = bridge.before_final_reply(result["nextStep"])
                    status = 200
                except (ValueError, TypeError, AttributeError) as error:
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
        from engine.paths import ENGINE_ROOT, engine_python
        return {"command": engine_python(), "args": ["-m", "engine.chat_task_mcp"],
                "env": {"PYTHONPATH": str(ENGINE_ROOT), "PYTHONUNBUFFERED": "1",
                        URL_ENV: f"http://127.0.0.1:{self.server.server_port}/tasks", TOKEN_ENV: self.token}}

    def snapshot(self):
        if self.child_scope:
            return self.apply("list", {})["tasks"]
        with self.lock:
            return copy.deepcopy(self.tasks)

    def begin_message(self):
        """A new user message: every task open now is work left by earlier messages."""
        with self.lock:
            self.pending = _pending_order(self.snapshot())
            self.awaiting_user = ""

    def actionable(self):
        with self.lock:
            tasks = self.snapshot()
            ranks = self._fifo_ranks(tasks)
            return sorted(actionable_tasks(tasks), key=lambda item: ranks[item["id"]])

    def apply(self, action, data):
        if action == "wait":
            # The stop belongs to this chat turn, whichever list the turn keeps.
            return self.wait_for_user(data.get("reason"))
        if self.child_scope:
            from engine.subagent_tasks import apply
            return apply(self.child_scope, action, data, self.on_scoped_change, pending=self.pending)
        if action == "list":
            tasks = self.snapshot()
            return {"tasks": tasks, "total": len(tasks)}
        if action == "create":
            return self.create(data.get("text"), data.get("parent_id"))
        if action == "update":
            return self.update(data.get("task_id"), data.get("text"), data.get("parent_id", _UNSET))
        if action == "complete":
            return self.complete(data.get("task_id"))
        if action == "reopen":
            return self.reopen(data.get("task_id"))
        if action == "suspend":
            return self.suspend(data.get("task_id"))
        if action == "resume":
            return self.resume(data.get("task_id"))
        if action == "assign":
            return self.assign(data.get("task_ids"), data.get("agent_id"))
        if action == "unassign":
            return self.unassign(data.get("task_ids"))
        raise ValueError("Unknown task action.")

    def _find(self, task_id):
        ident = validate_id(task_id)
        for task in self.tasks:
            if task["id"] == ident:
                return task
        raise ValueError("Unknown task ID in this chat. Use the exact ID from list_tasks.")

    def _emit(self, **extra):
        self.tasks = outline(self.tasks)
        snapshot = copy.deepcopy(self.tasks)
        if callable(self.on_change):
            self.on_change(snapshot)
        return {"accepted": True, "tasks": snapshot, **extra}

    def _changed(self, task, **extra):
        return self._emit(task=copy.deepcopy(task), **extra)

    # -- the hierarchy: a group is a task whose id other tasks carry as parentId

    def _by_id(self, task_id):
        return next((item for item in self.tasks if item["id"] == task_id), None)

    def _ancestors(self, task):
        chain, current = [], task
        while current.get("parentId"):
            current = self._by_id(current["parentId"])
            if current is None or current in chain:
                break
            chain.append(current)
        return chain

    def _descendants(self, task):
        found = []
        for child in [item for item in self.tasks if item.get("parentId") == task["id"]]:
            found.append(child)
            found.extend(self._descendants(child))
        return found

    def _height(self, task):
        children = [item for item in self.tasks if item.get("parentId") == task["id"]]
        return 1 + max((self._height(child) for child in children), default=0)

    def _reopen_groups(self, task):
        """A group cannot be done while one of its subtasks is open: reopen the chain."""
        reopened = []
        for group in self._ancestors(task):
            if group["done"]:
                group["done"] = False
                group["updatedAt"] = _now()
                group.pop("completedAt", None)
                reopened.append(group["id"])
        return reopened

    def _parent_for(self, parent_id, moving=None):
        parent = self._find(parent_id)
        if moving is not None and (parent is moving or parent in self._descendants(moving)):
            raise ValueError("A task cannot be moved inside itself or one of its subtasks.")
        level = len(self._ancestors(parent)) + 1
        height = self._height(moving) if moving is not None else 1
        if level + height > MAX_NESTING:
            raise ValueError(f"Tasks can be nested at most {MAX_NESTING} levels deep.")
        return parent

    def _fifo_ranks(self, tasks):
        # Input is in outline order. A prerequisite inherits its earliest group's place.
        ranks = {}
        new = float("inf")
        for item in tasks:
            own = self.pending.get(item["id"], new)
            parent_rank = ranks[item["parentId"]][0] if "parentId" in item else new
            ranks[item["id"]] = (min(own, parent_rank), own)
        return ranks

    def _fifo_blockers(self, task):
        if not self.pending:
            return []
        ranks = self._fifo_ranks(self.tasks)
        rank = ranks[task["id"]]
        return sorted((item for item in actionable_tasks(self.tasks) if ranks[item["id"]] < rank),
                      key=lambda item: ranks[item["id"]])

    def _check_open_position(self, text, parent, moving=None):
        """Validate an open task and any completed ancestors that it would reopen, before writing."""
        def check(name, parent_id):
            for item in self.tasks:
                if (item is not moving and not item["done"] and item.get("parentId") == parent_id
                        and item["text"].casefold() == name.casefold()):
                    raise ValueError(f"An open task with this text already exists: {item['id']}. "
                                     "Update or reuse it instead of creating a duplicate.")

        check(text, parent["id"] if parent else None)
        if parent:
            for group in [parent, *self._ancestors(parent)]:
                if group["done"]:
                    check(group["text"], group.get("parentId"))

    def create(self, text, parent_id=None):
        cleaned = validate_text(text)
        with self.lock:
            if len(self.tasks) >= MAX_TASKS:
                raise ValueError(f"This chat already has {MAX_TASKS} tasks. Ask the user to clear completed tasks.")
            parent = self._parent_for(parent_id) if isinstance(parent_id, str) and parent_id.strip() else None
            self._check_open_position(cleaned, parent)
            stamp = _now()
            task = {"id": "task-" + secrets.token_hex(4), "text": cleaned, "done": False, "createdAt": stamp, "updatedAt": stamp}
            while any(item["id"] == task["id"] for item in self.tasks):
                task["id"] = "task-" + secrets.token_hex(4)
            reopened = []
            if parent is not None:
                task["parentId"] = parent["id"]
                self.tasks.append(task)
                reopened = self._reopen_groups(task)
            else:
                self.tasks.append(task)
            return self._changed(task, **({"reopened": reopened} if reopened else {}))

    def update(self, task_id, text=None, parent_id=_UNSET):
        if text is None and parent_id is _UNSET:
            raise ValueError("Provide a new text, a parent_id (\"\" for the top level), or both.")
        cleaned = validate_text(text) if text is not None else None
        with self.lock:
            task = self._find(task_id)
            reopened = []
            parent = self._by_id(task.get("parentId"))
            if parent_id is not _UNSET:
                top_level = parent_id is None or isinstance(parent_id, str) and not parent_id.strip()
                parent = None if top_level else self._parent_for(parent_id, moving=task)
            if not task["done"]:
                self._check_open_position(cleaned or task["text"], parent, task)
            if parent_id is not _UNSET:
                if parent is None:
                    task.pop("parentId", None)
                else:
                    task["parentId"] = parent["id"]
                    if not task["done"]:
                        reopened = self._reopen_groups(task)
            if cleaned is not None:
                task["text"] = cleaned
            task["updatedAt"] = _now()
            return self._changed(task, **({"reopened": reopened} if reopened else {}))

    def complete(self, task_id):
        with self.lock:
            task = self._find(task_id)
            open_subtasks = [item for item in self._descendants(task) if not item["done"]]
            if open_subtasks:
                listed = ", ".join(_short(item) for item in open_subtasks[:10])
                raise ValueError(f"Complete its subtasks first: {listed}.")
            if not task["done"]:
                blockers = self._fifo_blockers(task)
                if blockers:
                    listed = ", ".join(_short(item) for item in blockers[:10])
                    raise ValueError(
                        f"Finish the earlier open tasks first (FIFO): {listed}. Earlier messages left them open and "
                        "complete them before this one, or use suspend_task if the user explicitly "
                        "told you to drop or set them aside.")
                task["done"] = True
                task["updatedAt"] = task["completedAt"] = _now()
                task.pop("suspended", None)
                task.pop("suspendedAt", None)
            return self._changed(task, **({
                "nextStep": "The task list has no actionable work left. Give the user your ordinary final "
                            "chat response now, in their language, with the actual outcome and verification. "
                            "Do not repeat completed work or previews; do not claim unresolved work is done."
            } if not actionable_tasks(self.tasks) else {}))

    def reopen(self, task_id):
        with self.lock:
            task = self._find(task_id)
            if task["done"]:
                self._check_open_position(task["text"], self._by_id(task.get("parentId")), task)
                task["done"] = False
                task["updatedAt"] = _now()
                task.pop("completedAt", None)
            reopened = self._reopen_groups(task)
            return self._changed(task, **({"reopened": reopened} if reopened else {}))

    def suspend(self, task_id):
        with self.lock:
            task = self._find(task_id)
            if task["done"]:
                raise ValueError("A completed task cannot be suspended.")
            if not task.get("suspended"):
                task["suspended"] = True
                task["suspendedAt"] = task["updatedAt"] = _now()
            return self._changed(task)

    def resume(self, task_id):
        with self.lock:
            task = self._find(task_id)
            if task.get("suspended"):
                task.pop("suspended")
                task.pop("suspendedAt", None)
                task["updatedAt"] = _now()
            still = [group["id"] for group in self._ancestors(task) if group.get("suspended")]
            return self._changed(task, **({"suspendedGroups": still} if still else {}))

    def _task_ids(self, task_ids):
        values = [task_ids] if isinstance(task_ids, str) else task_ids
        if not isinstance(values, list) or not values or len(values) > MAX_TASKS:
            raise ValueError("Pass task_ids as a list of exact task IDs from the task list.")
        ids = []
        for value in values:
            ident = validate_id(value)
            if ident not in ids:
                ids.append(ident)
        return ids

    def _agent(self, agent_id):
        if not callable(self.resolve_agent):
            raise ValueError("Only the chat that spawned a subagent can assign tasks to it.")
        if not isinstance(agent_id, str) or not valid_agent_id(agent_id.strip()):
            raise ValueError("Use the exact subagent ID returned by the native spawn tool (list_subagents).")
        agent = self.resolve_agent(agent_id.strip())
        if not isinstance(agent, dict) or not valid_agent_id(agent.get("id")):
            raise ValueError("Unknown subagent ID in this chat.")
        title = " ".join(str(agent.get("title") or "").split())[:MAX_AGENT_TITLE]
        return {"id": agent["id"], **({"title": title} if title else {})}

    def assign(self, task_ids, agent_id):
        ids = self._task_ids(task_ids)
        agent = self._agent(agent_id)
        with self.lock:
            tasks = [self._find(ident) for ident in ids]
            moved, stamp = [], _now()
            for task in tasks:
                previous = task.get("agentId")
                if previous and previous != agent["id"]:
                    moved.append({"taskId": task["id"], "fromAgentId": previous})
                task["agentId"] = agent["id"]
                if agent.get("title"):
                    task["agentTitle"] = agent["title"]
                else:
                    task.pop("agentTitle", None)
                task["assignedAt"] = task["updatedAt"] = stamp
            return self._changed(tasks[0], assigned=ids, agent=agent, **({"moved": moved} if moved else {}))

    def unassign(self, task_ids):
        ids = self._task_ids(task_ids)
        with self.lock:
            tasks = [self._find(ident) for ident in ids]
            released = []
            for task in tasks:
                if task.pop("agentId", None) is not None:
                    released.append(task["id"])
                    task.pop("agentTitle", None)
                    task.pop("assignedAt", None)
                    task["updatedAt"] = _now()
            return self._changed(tasks[0], unassigned=released)

    def wait_for_user(self, reason):
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError("Say in one sentence what you need from the user.")
        cleaned = " ".join(reason.split())[:MAX_REASON]
        open_work = self.actionable()
        with self.lock:
            self.awaiting_user = cleaned
        return {"accepted": True, "waitingForUser": True, "reason": cleaned,
                "openTasks": [task["id"] for task in open_work],
                "next": "End your turn with the open tasks preserved. Ask a question only if you need an answer; "
                        "for requested task-list changes or an explicit pause, acknowledge the result and await further instructions."}

    def clear_completed(self, task_ids=None):
        """The user emptied the completed tasks. Host only: never an MCP tool of the model.

        task_ids: the completed tasks the user saw; None empties every completed task.
        """
        if task_ids is None:
            wanted = None
        else:
            wanted = {value for value in task_ids if isinstance(value, str)} if isinstance(task_ids, list) else set()
        if self.child_scope:
            from engine.subagent_tasks import clear_completed
            return clear_completed(self.child_scope["root"], self.child_scope["chat_id"], wanted, self.on_scoped_change)
        with self.lock:
            removed = removable_completed(self.tasks, wanted)
            if not removed:
                return {"accepted": True, "cleared": [], "tasks": copy.deepcopy(self.tasks)}
            self.tasks = [task for task in self.tasks if task["id"] not in removed]
            for identity in removed:
                self.pending.pop(identity, None)
            return self._emit(cleared=[identity for identity in sorted(removed)])

    def close(self):
        if self.server is None:
            return
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=1)


def _agent_resolver(names):
    """Use the parent chat's observed subagents and their canonical IDs."""
    if names is None:
        return None

    def resolve(agent_id):
        try:
            record = names.find(agent_id)
        except ValueError as error:
            raise ValueError("Unknown subagent ID in this chat. Use the ID listed by list_subagents "
                             "after the native spawn is observed.") from error
        return {"id": record["id"], "title": record.get("title") or names.names.get(record["id"]) or ""}

    return resolve


@contextmanager
def task_scope(tasks=None, on_change=None, on_scoped_change=None):
    """Own this chat turn's task list; nested callers reuse the same bridge."""
    existing = _current.get()
    if existing is not None:
        yield existing
        return
    bridge = TaskBridge(tasks, on_change)
    bridge.on_scoped_change = on_scoped_change
    from engine.chat_isolation import current_scope
    scope = current_scope()
    if scope and scope.get("subagent_parent_chat_id"):
        bridge.child_scope = scope
        try:
            bridge.begin_message()
        except (OSError, ValueError):
            pass
    else:
        from engine.subagent_name_mcp import current_bridge as current_names
        bridge.resolve_agent = _agent_resolver(current_names())
    token = _current.set(bridge)
    try:
        yield bridge
    finally:
        _current.reset(token)
        bridge.close()


def current_bridge():
    return _current.get()


def tasks_for_request(payload, scope):
    """The renderer's snapshot wins over the disk copy, which an async save may still be writing."""
    if isinstance(scope, dict) and scope.get("subagent_parent_chat_id"):
        from engine.subagent_tasks import read_state
        state = read_state(scope["root"], scope["chat_id"])
        if state:
            return state["tasks"]
    supplied = payload.get("tasks") if isinstance(payload, dict) else None
    if isinstance(supplied, list):
        return normalize_tasks(supplied)
    if not isinstance(scope, dict):
        return []
    identity, root = scope.get("chat_id"), scope.get("root")
    if not isinstance(identity, str) or not root:
        return []
    from engine.chat_scope import _read_chat, _transcript_path
    saved = _read_chat(_transcript_path(Path(root), identity), identity)
    return normalize_tasks(saved.get("tasks"))


def prompt_with_chat_tasks(prompt, tasks):
    tasks = normalize_tasks(tasks)
    return prompt + (
        "\n\n[YAAM chat tasks]\n"
        "The current task list of this chat, kept by YAAM_task_chat_sys and shown to the user "
        "above the message box. It is authoritative: a task missing from it was deleted, or "
        "cleared by the user once completed; ignore it even if it appears earlier in the "
        "conversation. Each entry has an exact id, its text and done; a subtask also carries the "
        "parentId of its group, a task the user had you set aside carries suspended, and a task "
        "delegated to a subagent carries agentId and agentTitle. The list is in outline order (a "
        "group followed by its subtasks). Mandatory at every message: read it first and re-check "
        "every entry (complete finished work, update changed tasks and suspend explicitly cancelled "
        "work); entries with done false are work earlier messages left unfinished, to finish "
        "first, oldest first, before any new work, unless this message explicitly drops or suspends "
        "them; extract the tasks this message needs (or take the ones the user listed) and register "
        "them with create_task before starting, updating existing tasks instead of duplicating them "
        "and grouping related ones under a group task with parent_id; keep the list current while you "
        "work; complete each task with complete_task as soon as it is done and verified; a group "
        "completes only after all its subtasks; do not end your work while tasks are open unless you "
        "need the user, then call wait_for_user and ask. Change the list only with the MCP tools; do "
        "not restate it as your answer. For a request only to edit or test the task list, preserve "
        "the requested names, groups and open/done states; then call wait_for_user with that reason "
        "to await further instructions, without an unnecessary question or completing those tasks. "
        "Always finish with an ordinary final chat response in the user's language describing the "
        "actual outcome, verification and any blocker; task updates and previews do not replace it.\n"
        + json.dumps(tasks, ensure_ascii=False)
    )


def continuation_prompt(tasks, attempt):
    """The host's automatic follow-up while a message's work stopped with open tasks."""
    listed = [{key: task[key] for key in ("id", "text", "parentId", "agentId", "agentTitle") if key in task}
              for task in tasks]
    return (
        "[YAAM open tasks] Host notice, not written by the user: your work on the last user message "
        f"stopped while these tasks are still open (automatic continuation {attempt}). The task "
        "protocol does not let you end your work while tasks are open. Continue now with them in this "
        "order, oldest first: " + json.dumps(listed, ensure_ascii=False) + ". Do not repeat work or text "
        "that is already done. Mark each task with complete_task as soon as it is done and verified; "
        "use update_task to correct tasks; use suspend_task only for work the "
        "user explicitly told you to set aside. For a task delegated to a subagent, check the subagent's "
        "result and complete the task, or resume that subagent. If you cannot go on without the user's "
        "intervention or answer, call wait_for_user(reason) and ask the user in your answer. Answer in "
        "the user's language. If the user's request was only to edit or test the task list, or "
        "explicitly leave tasks open, preserve those states and call wait_for_user with that reason; "
        "do not invent work, complete the open tasks, or ask an unnecessary question."
    )


def merge_turn_results(first, second):
    """One user message answered across automatic continuations: keep all of its output."""
    if not first:
        return dict(second)
    # Diagnostics (stderr, context, code) describe the process and its latest turn.
    merged = {**first, **second}
    before, after = str(first.get("stdout") or ""), str(second.get("stdout") or "")
    merged["stdout"] = before + ("\n\n" if before and after else "") + after
    for key in ("output", "contextAnswer"):
        if key == "output" or key in merged:
            answers = [str(value).strip() for value in (first.get(key), second.get(key)) if str(value or "").strip()]
            merged[key] = "\n\n".join(answers)
    return merged


def _bridge_request(url, token, payload):
    parsed = urlsplit(url)
    if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port or parsed.path != "/tasks"
            or parsed.query or parsed.fragment or parsed.username):
        raise ValueError("The chat task list is unavailable.")
    if not isinstance(token, str) or len(token) != 64:
        raise ValueError("The chat task list is unavailable.")

    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    request = Request(url, data=json.dumps(payload, ensure_ascii=False).encode(),
                      headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=5) as response:
            return json.loads(response.read(1_048_576))
    except HTTPError as error:
        try:
            detail = json.loads(error.read(16384)).get("error") if error.code == 400 else None
        except (ValueError, AttributeError):
            detail = None
        finally:
            error.close()
        raise OSError(detail or "The engine did not accept this task update.") from error


def request_tasks(action, **fields):
    return _bridge_request(os.environ.get(URL_ENV, ""), os.environ.get(TOKEN_ENV, ""), {"action": action, **fields})


def create_server():
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent, ToolAnnotations
    server = MCPServer(SERVER, instructions=HINT)

    def call(action, **fields):
        try:
            result = request_tasks(action, **fields)
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=False))],
                              structured_content=result)

    write = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False)
    idempotent = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=True, open_world_hint=False)

    @server.tool(annotations=write)
    def create_task(text: str, parent_id: str | None = None) -> CallToolResult:
        """Add a task to this chat's list, shown to the user above the message box.

        Register every task a message needs before starting it; update an existing task instead of
        creating a duplicate (an open task with the same text is refused).

        Args:
            text: One short imperative sentence in the user's language (at most 500 characters).
            parent_id: Exact ID of the task that groups this one. The group is itself a task; it can be
                completed only after all its subtasks are completed. Groups nest at most three levels deep.
        """
        return call("create", text=text, **({"parent_id": parent_id} if parent_id else {}))

    @server.tool(annotations=idempotent)
    def update_task(task_id: str, text: str | None = None, parent_id: str | None = None) -> CallToolResult:
        """Rewrite the text of an existing task of this chat, or move it into a group.

        Use it when a new message changes or extends a task, or when the work shows that a task is wrong.

        Args:
            task_id: Exact task ID from the task list.
            text: The new text, one short imperative sentence (at most 500 characters).
            parent_id: Exact ID of the group to move the task into; an empty string moves it to the top level.
                A task moves together with its own subtasks.
        """
        return call("update", task_id=task_id, **({"text": text} if text is not None else {}),
                    **({"parent_id": parent_id} if parent_id is not None else {}))

    @server.tool(annotations=idempotent)
    def complete_task(task_id: str) -> CallToolResult:
        """Mark a task of this chat as done, once its work is actually finished and verified.
        A group can be completed only after every one of its subtasks is completed, and the open
        tasks left by earlier messages complete first, oldest first (FIFO).
        After completing the work, send an ordinary final chat response to the user with the
        outcome and verification. This task update does not replace that response.

        Args:
            task_id: Exact task ID from the task list.
        """
        return call("complete", task_id=task_id)

    @server.tool(annotations=idempotent)
    def reopen_task(task_id: str) -> CallToolResult:
        """Mark a completed task of this chat as not done again; the groups that contain it reopen too.

        Args:
            task_id: Exact task ID from the task list.
        """
        return call("reopen", task_id=task_id)

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False))
    def list_tasks() -> CallToolResult:
        """Read this chat's current task list with exact IDs, texts, done states, suspensions and subagents."""
        return call("list")

    @server.tool(annotations=idempotent)
    def suspend_task(task_id: str) -> CallToolResult:
        """Set an open task aside, only when the user explicitly told you to suspend or postpone it.
        A suspended task (and the tasks inside a suspended group) is neither open work nor a FIFO
        predecessor until resume_task.

        Args:
            task_id: Exact task ID from the task list.
        """
        return call("suspend", task_id=task_id)

    @server.tool(annotations=idempotent)
    def resume_task(task_id: str) -> CallToolResult:
        """Bring a suspended task back into the open work.

        Args:
            task_id: Exact task ID from the task list.
        """
        return call("resume", task_id=task_id)

    @server.tool(annotations=idempotent)
    def assign_task(task_ids: list[str] | str, agent_id: str) -> CallToolResult:
        """Link tasks you delegate to one subagent you spawned; YAAM shows a robot with its title.
        Use it when you actually delegate, and always when the user asks for it, even after a
        foreground subagent finished. A task belongs to at most one subagent: assigning a task that
        already has one moves it to this subagent. Assigning a group does not assign its subtasks.
        You still verify the result and complete the tasks yourself.

        Args:
            task_ids: Exact IDs of the tasks from the task list.
            agent_id: Exact ID of the subagent: the ID its native spawn returned (for example the
                agent ID of a background spawn, or the one in a foreground spawn's result), as used
                with report_subagent_name; list_subagents shows the known IDs.
        """
        return call("assign", task_ids=task_ids, agent_id=agent_id)

    @server.tool(annotations=idempotent)
    def unassign_task(task_ids: list[str] | str) -> CallToolResult:
        """Remove the subagent assignment from tasks; they stay in the list with their state.

        Args:
            task_ids: Exact IDs of the tasks from the task list.
        """
        return call("unassign", task_ids=task_ids)

    @server.tool(annotations=idempotent)
    def wait_for_user(reason: str) -> CallToolResult:
        """Stop for the user: call it only when you cannot go on with the open tasks without the user's
        intervention or answer (a decision, missing information, a manual step). Then ask the user in
        your answer and end your turn; the open tasks stay in the list. Also use this after fulfilling
        a request only to edit/test the task list or explicitly leave tasks open: await further
        instructions, preserve the requested states, and do not ask an unnecessary question.
        Without this call YAAM makes you continue automatically while tasks are open.

        Args:
            reason: What you need from the user, or their request to only edit the list/leave tasks open.
        """
        return call("wait", reason=reason)

    from engine.native_mcp_routing import guard_server
    return guard_server(server)


if __name__ == "__main__":
    create_server().run()
