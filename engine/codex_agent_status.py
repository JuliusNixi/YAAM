"""Correlate native Codex v2 status receipts without trusting generated prose.

Only raw collaboration calls on the owning thread can supply a status receipt.
An interaction is not necessarily new work: interrupting an already completed
agent emits activity too. Replayed activity and stale receipts must not reopen
or finish a later execution.
"""
import json


def _object(value):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (ValueError, TypeError):
            return None
    return value if isinstance(value, dict) else None


def _native_status(value):
    """Read the native enum tag; its optional text is never status evidence.

    Codex v2 returns e.g. "running" or {"completed": "final answer"}.
    Accept a single known tag with a text/null payload, never prose, nested
    status lookups or ambiguous objects containing multiple variants.
    """
    if isinstance(value, dict):
        if len(value) != 1:
            return None
        value, payload = next(iter(value.items()))
        if payload is not None and not isinstance(payload, str):
            return None
    if isinstance(value, str) and value in ("running", "completed", "failed", "interrupted", "cancelled"):
        return value
    return None


class CodexAgentStatus:
    def __init__(self):
        self.calls = {}
        self.activities = {}
        self.revisions = {}
        self.turns = {}

    @staticmethod
    def _session(hub, ident):
        if not isinstance(ident, str):
            return None
        session = hub.sessions.get(ident)
        if session is not None and ident not in getattr(session, "retired_native_ids", ()):
            return session
        return None

    def _advance(self, session):
        self.revisions[session.id] = self.revisions.get(session.id, 0) + 1

    @staticmethod
    def _running(hub, session):
        # Use the hub's normal transition so prior resolution/results are reset.
        hub.native_activity({"agentThreadId": session.id, "kind": "interacted"})
        session.native_terminal_confirmed = False

    def activity(self, hub, parent_id, item):
        ident, activity = item.get("agentThreadId"), item.get("kind")
        session = self._session(hub, ident)
        if (not isinstance(ident, str)
                or ident in hub.sessions and session is None
                or item.get("id") is not None and not isinstance(item["id"], str)):
            return None
        key = (ident, item.get("id"), activity)
        if item.get("id") and key in self.activities:
            return session
        # Register the exact native identities, but do not interpret every
        # interacted event (interrupt, message, etc.) as a new execution.
        session = hub.native_activity({**item, "kind": None}, parent_thread_id=parent_id)
        if session is None:
            return None
        if item.get("id"):
            self.activities[key] = True
            if len(self.activities) > 1024:
                self.activities.pop(next(iter(self.activities)))
        call = self.calls.get(item.get("id")) or {}
        if activity == "interacted" and call.get("name") == "followup_task":
            target = self._session(hub, call["arguments"].get("target"))
            if (target is session
                    and call["revisions"].get(session.id) == self.revisions.get(session.id, 0)):
                self._advance(session)
                self._running(hub, session)
        elif activity == "interrupted":
            self._advance(session)
            hub.stop(session.id)
        elif activity in ("completed", "failed"):
            self._advance(session)
            hub.complete(session.id, failed=activity == "failed", native_terminal=True,
                         error=item.get("error") or item.get("message") or item.get("reason"))
        # started announces the spawn; it may arrive after its terminal turn.
        # New sessions already start running, so no reopening is necessary.
        return session

    def turn_started(self, hub, session, turn):
        ident = turn.get("id")
        if ident and self.turns.get(session.id) == ident:
            return
        self.turns[session.id] = ident
        self._advance(session)
        self._running(hub, session)

    def current_turn(self, session, turn):
        current, incoming = self.turns.get(session.id), turn.get("id")
        if current and current != incoming:
            return False
        if turn.get("status") in ("completed", "failed", "interrupted", "cancelled"):
            self._advance(session)
        return True

    def observe(self, hub, parent_id, params):
        if hub is None or not parent_id or params.get("threadId") != parent_id:
            return
        item = params.get("item")
        if not isinstance(item, dict) or not isinstance(item.get("call_id"), str):
            return
        call_id = item["call_id"]
        if item.get("type") == "function_call":
            if (item.get("namespace") != "collaboration"
                    or item.get("name") not in ("list_agents", "interrupt_agent", "followup_task")
                    or call_id in self.calls):
                return
            arguments = _object(item.get("arguments"))
            if arguments is None:
                return
            if item["name"] == "followup_task":
                session = self._session(hub, arguments.get("target"))
                if session is not None:
                    # A later request invalidates older status observations,
                    # even before the native activity confirms new execution.
                    self._advance(session)
            self.calls[call_id] = {"name": item["name"], "arguments": arguments,
                                   "revisions": {s.id: self.revisions.get(s.id, 0)
                                                 for s in list(hub.sessions.values())}}
            if len(self.calls) > 256:
                self.calls.pop(next(iter(self.calls)))
            return
        if item.get("type") != "function_call_output":
            return
        call = self.calls.get(call_id)
        payload = _object(item.get("output"))
        if (call is None or call.get("received") or payload is None
                or payload.get("error") or payload.get("isError") is True):
            return
        call["received"] = True
        if call["name"] == "interrupt_agent":
            # previous_status=running says nothing about successful stopping.
            # Only an already terminal previous state is conclusive here.
            self._status(hub, call, call["arguments"].get("target"), payload.get("previous_status"), terminal_only=True)
        elif call["name"] == "list_agents" and isinstance(payload.get("agents"), list):
            for record in payload["agents"]:
                if not isinstance(record, dict):
                    continue
                ids = [record[key] for key in ("id", "agent_id", "agent_name", "task_name", "agentPath", "path")
                       if isinstance(record.get(key), str)]
                known = {self._session(hub, ident) for ident in ids}
                if None in known or len(known) != 1:
                    continue
                statuses = {_native_status(record[key]) for key in ("agent_status", "status") if key in record}
                if None in statuses or len(statuses) != 1:
                    continue
                session = next(iter(known))
                self._status(hub, call, session.id, next(iter(statuses)))

    def _status(self, hub, call, ident, status, terminal_only=False):
        status = _native_status(status)
        session = self._session(hub, ident)
        if (session is None or session.id not in call["revisions"]
                or call["revisions"][session.id] != self.revisions.get(session.id, 0)):
            return
        if status in ("completed", "failed"):
            self._advance(session)
            hub.complete(session.id, failed=status == "failed", native_terminal=True)
        elif status in ("interrupted", "cancelled"):
            self._advance(session)
            hub.stop(session.id)
        elif status == "running" and not terminal_only:
            self._advance(session)
            self._running(hub, session)
