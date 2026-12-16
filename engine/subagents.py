"""Detect and isolate provider subagent sessions for the chat UI."""
from __future__ import annotations

import json
import re
import time

SPAWN_TOOLS = {
    "task",
    "agent",
    "spawn_subagent",
    "spawn_agent",
    "collabagenttoolcall",
    "agenttoolcall",
    "collab_agent_tool_call",
    "agent_tool_call",
}
MAX_TITLE = 80
MAX_TEXT = 200_000
EMIT_INTERVAL = 0.05
CHILD_ID_KEYS = ("subagent_id", "subagentId", "session_id", "sessionId", "task_id", "taskId",
                 "agent_id", "agentId", "thread_id", "threadId", "agentThreadId")
CHILD_ID_RE = re.compile(
    r"\b(?:subagent_id|session_id|sessionId|task_id|agent[_ ]?id)\s*[:=]\s*[\"']?([A-Za-z0-9_-]{6,200})",
    re.I,
)
ID_RE = re.compile(r"^(?:[A-Za-z0-9_-]{6,200}|/root(?:/[A-Za-z0-9_.-]+)+)$")
_SUBAGENT_TRAILER = re.compile(r"\n*<subagent_(?:meta|result)>[\s\S]*$", re.I)
_GENERIC_TITLE = re.compile(
    r"(?:sub[ _-]?agent(?:e)?|agent(?:e)?|worker|task|child|root|/root|explorer|explore|default|general[ _-]?purpose|tool[ _-]?progress)"
    r"(?:[ _-]*\d+)?", re.I,
)
_HEARTBEAT_SUFFIX = re.compile(r"-heartbeat-\d+$", re.I)
_OPAQUE_TITLE = re.compile(r"(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{16,})", re.I)
_TITLE_PRIORITIES = {"generic": 0, "role": 1, "nickname": 2, "prompt": 3, "task": 4, "reported": 5}


def is_root_agent(record):
    """Recognize the provider's canonical parent identity, not a display name.

    Newer Codex activity events also describe /root. Older YAAM builds saved
    those events as empty failed children; retain real children named "root"
    unless their identity explicitly points to the parent.
    """
    if not isinstance(record, dict):
        return False
    aliases = record.get("aliases")
    identities = [record.get(key) for key in ("id", "agentPath", "agent_path")]
    if isinstance(aliases, list):
        identities.extend(aliases)
    return any(isinstance(value, str) and value.strip().rstrip("/") == "/root" for value in identities)


def without_root_agents(records):
    # An early update can lack the path that a later update provides. Once any
    # record identifies a UUID as the parent, discard every update for that UUID.
    def identities(record):
        if not isinstance(record, dict):
            return set()
        aliases = record.get("aliases")
        values = [record.get("id"), *(aliases if isinstance(aliases, list) else [])]
        return {ident.strip() for ident in values if isinstance(ident, str) and ident.strip()}

    parent_ids = set()
    for record in records:
        if is_root_agent(record):
            parent_ids.update(identities(record))
    return [record for record in records if not is_root_agent(record) and not identities(record) & parent_ids]


def is_spawn_tool(name):
    text = str(name or "").strip().lower().replace("-", "_")
    if not text:
        return False
    if text in SPAWN_TOOLS:
        return True
    short = text.rsplit(".", 1)[-1].rsplit("__", 1)[-1]
    return short in SPAWN_TOOLS


def _object(raw):
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        text = raw.strip()
        if text.startswith("{") and text.endswith("}"):
            try:
                data = json.loads(text)
            except json.JSONDecodeError:
                return {"prompt": raw}
            return data if isinstance(data, dict) else {"prompt": raw}
        return {"prompt": raw} if text else {}
    return {}


def _text(value, fallback=""):
    if isinstance(value, str):
        return value
    if value is None:
        return fallback
    try:
        return json.dumps(value, ensure_ascii=False)
    except TypeError:
        return str(value)


def _looks_like_id(value):
    return bool(isinstance(value, str) and ID_RE.fullmatch(value.strip()))


def is_spawn_receipt(text):
    blob = str(text or "").lower()
    return ("started in background" in blob and ("subagent_id" in blob or "agent id:" in blob)
            or "moved to the background" in blob and "it is still running" in blob and "subagent_id" in blob
            or "background agent launched successfully." in blob
            and "task_id:" in blob and "the agent is working in the background." in blob
            or "async agent launched successfully" in blob and "agentid:" in blob)


def child_id_from_text(text):
    if not isinstance(text, str) or not text.strip():
        return ""
    match = CHILD_ID_RE.search(text)
    if match and _looks_like_id(match.group(1)):
        return match.group(1).strip()
    stripped = text.strip()
    if stripped.startswith("{") and stripped.endswith("}"):
        try:
            nested = json.loads(stripped)
        except json.JSONDecodeError:
            nested = None
        if nested is not None:
            return child_id_from_payload(nested)
    return ""


def child_id_from_payload(payload, output=""):
    if isinstance(payload, list):
        for item in payload:
            if isinstance(item, dict) and _looks_like_id(item.get("id")):
                return str(item["id"]).strip()
            found = child_id_from_payload(item)
            if found:
                return found
        return child_id_from_text(output) if output else ""
    data = _object(payload)
    for key in CHILD_ID_KEYS:
        value = data.get(key)
        if _looks_like_id(value):
            return str(value).strip()
    receivers = data.get("receiverThreadIds")
    if isinstance(receivers, list) and len(receivers) == 1 and _looks_like_id(receivers[0]):
        return receivers[0].strip()
    for key, value in data.items():
        if str(key) in ("Result", "result", "Output", "output", "data", "Data", "content", "Content",
                        "agentsStates", "agents", "agent"):
            continue
        if _looks_like_id(key) and isinstance(value, dict):
            return str(key).strip()
    for key in ("result", "Result", "data", "output", "Output", "agentsStates", "agents", "agent"):
        nested = data.get(key)
        if nested is not None and nested is not payload:
            found = child_id_from_payload(nested)
            if found:
                return found
    blobs = [output if isinstance(output, str) else ""]
    if isinstance(payload, str):
        blobs.append(payload)
    for key in ("text", "Text", "prompt", "message", "content"):
        value = data.get(key)
        if isinstance(value, str):
            blobs.append(value)
    for blob in blobs:
        found = child_id_from_text(blob)
        if found:
            return found
    return ""


def plain_subagent_output(text):
    return _SUBAGENT_TRAILER.sub("", str(text or "")).strip()


def official_subagent_message(payload, detail="", agent_id=""):
    data = _object(payload)
    # Codex collaboration replies belong to the parent tool, not to a child
    # answer. Only a completed child's own message can be copied from them.
    if "agentsStates" in data:
        states = data["agentsStates"]
        if not isinstance(states, dict):
            return ""
        if not agent_id and len(states) == 1:
            agent_id = next(iter(states))
        state = states.get(agent_id)
        if (isinstance(state, dict) and state.get("status") == "completed"
                and isinstance(state.get("message"), str)):
            return plain_subagent_output(state["message"])
        return ""
    # Claude's SDK publishes the final report separately from the model-facing
    # tool_result string, which also contains an agentId/usage trailer.
    if data.get("status") == "completed" and isinstance(data.get("content"), list):
        parts = [block["text"] for block in data["content"]
                 if isinstance(block, dict) and block.get("type") == "text"
                 and isinstance(block.get("text"), str)]
        return plain_subagent_output("\n".join(parts))
    for key in ("Result", "result"):
        nested = data.get(key)
        if isinstance(nested, dict) and isinstance(nested.get("output"), str) and nested["output"].strip():
            return plain_subagent_output(nested["output"])
    for key in ("output", "Output", "text", "Text"):
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            message = plain_subagent_output(value)
            if message and not is_spawn_receipt(message):
                return message
    return plain_subagent_output(detail)


def is_background_spawn_result(payload, output=""):
    data = _object(payload)
    if data.get("status") in ("async_launched", "remote_launched") or data.get("isAsync") is True:
        return True
    blobs = [output if isinstance(output, str) else "", data.get("text"), data.get("Text"), data.get("prompt")]
    if isinstance(payload, str):
        blobs.append(payload)
    return is_spawn_receipt("\n".join(str(part) for part in blobs if part))


def _compact_title(value):
    title = " ".join(_text(value).split())
    if len(title) <= MAX_TITLE:
        return title
    prefix = title[:MAX_TITLE - 1]
    if " " in prefix:
        prefix = prefix.rsplit(" ", 1)[0]
    return prefix.rstrip(" ,;:-") + "…"


def _generic_title(title, kind=""):
    return (not title or title.casefold() == str(kind).casefold() or is_spawn_tool(title)
            or bool(_GENERIC_TITLE.fullmatch(title)) or bool(_OPAQUE_TITLE.fullmatch(title)))


def heartbeat_base(ident):
    """Return the real tool id behind a synthetic '<id>-heartbeat-N' progress id."""
    text = str(ident or "").strip()
    base = _HEARTBEAT_SUFFIX.sub("", text)
    return base if base and base != text else ""


def is_housekeeping_progress(record):
    """Elapsed-time heartbeats are not subagents and must not stay active."""
    if not isinstance(record, dict):
        return False
    identities = [record.get("id")]
    aliases = record.get("aliases")
    if isinstance(aliases, list):
        identities.extend(aliases)
    if not any(heartbeat_base(value) for value in identities):
        return False
    for key in ("input", "prompt", "taskSummary", "task", "output", "answerText", "resultSummary", "activitySummary"):
        value = record.get(key)
        if isinstance(value, str) and value.strip() and value.strip() not in ("{}", "[]"):
            return False
    return True


def _prompt_title(prompt):
    # The task's opening instruction is enough for a chip; keep the full input
    # separately. Skip a leading role assignment when an actual task follows.
    lines = [line.strip() for line in prompt.splitlines() if line.strip()]
    lines = [line for line in lines if not re.fullmatch(r"</?[\w:-]+(?:\s[^>]*)?>", line)]
    text = " ".join(lines)
    sentences = re.split(r"(?<=[.!?])\s+", text)
    while len(sentences) > 1 and re.match(r"you are\b", sentences[0], re.I):
        sentences.pop(0)
    text = sentences[0] if sentences else ""
    text = re.sub(r"^(?:#+\s*|[-*]\s+|\d+[.)]\s+)", "", text)
    text = re.sub(r"^(?:(?:your\s+)?task\s*:\s*|your task is to\s+|please\s+|(?:can|could) you\s+)", "", text, flags=re.I)
    return _compact_title(text.rstrip(".!?"))


def spawn_fields(name, payload, *, full_input=False):
    data = _object(payload)
    nested = {**_object(data.get("arguments")), **_object(data.get("input"))}
    source = {**nested, **data}
    kind = " ".join(_text(
        source.get("subagent_type") or source.get("subagentType") or source.get("agent_type")
        or source.get("agentType") or source.get("agentRole") or source.get("agent_role")
        or source.get("type")
    ).split())
    if is_spawn_tool(kind):
        kind = ""
    prompt = _text(source.get("prompt") or source.get("instructions") or source.get("task")
                   or source.get("query") or source.get("message"))
    title, title_source = "", "generic"
    nickname = ""
    for key in ("task_name", "taskName", "description", "title", "name"):
        candidate = " ".join(_text(source.get(key)).split())
        if _generic_title(candidate, kind):
            continue
        # Codex's thread name can be a random provider nickname. A labelled
        # task/description is authoritative; a bare display name is a fallback.
        hint = source.get("title_source") if key == "title" else None
        if hint == "prompt" and not prompt:
            title, title_source = candidate, "prompt"
            break
        if hint in ("nickname", "role", "generic", "prompt"):
            if hint == "nickname":
                nickname = candidate
            continue
        if hint == "reported":
            title, title_source = candidate, "reported"
            break
        if key in ("title", "name") and hint != "task" and not re.search(r"[\s_-]", candidate):
            nickname = nickname or candidate
            continue
        if key in ("task_name", "taskName"):
            candidate = re.sub(r"[_-]+", " ", candidate).strip()
        if candidate:
            title, title_source = candidate, "task"
            break
    if not title:
        path = source.get("agent_path") or source.get("agentPath")
        if isinstance(path, str):
            candidate = path.rstrip("/").rsplit("/", 1)[-1]
            if not _generic_title(candidate, kind):
                if re.search(r"[_-]", candidate):
                    title, title_source = re.sub(r"[_-]+", " ", candidate).strip(), "task"
                else:
                    nickname = nickname or candidate
    if not title:
        preview = _prompt_title(prompt)
        if preview and not _generic_title(preview, kind):
            title, title_source = preview, "prompt"
    if not title:
        for key in ("agentNickname", "agent_nickname", "nickname"):
            candidate = " ".join(_text(source.get(key)).split())
            if not _generic_title(candidate, kind):
                nickname = nickname or candidate
        if nickname:
            title, title_source = nickname, "nickname"
        else:
            title, title_source = (kind, "role") if kind else ("Subagent", "generic")
    return {
        "title": _compact_title(title) or "Subagent",
        "title_source": title_source,
        "type": kind[:MAX_TITLE],
        "input": prompt if full_input else prompt[:MAX_TEXT],
    }


def without_metadata_answers(record):
    """Remove only complete YAAM ACKs misfiled as child answers by old builds."""
    if not isinstance(record, dict) or record.get("titleSource") != "reported":
        return record
    aliases = record.get("aliases") if isinstance(record.get("aliases"), list) else []
    identities = {value for value in [record.get("id"), *aliases] if isinstance(value, str)}
    decoder = json.JSONDecoder()

    def metadata_only(raw):
        if not isinstance(raw, str) or not raw.strip() or len(raw) > 32768:
            return False
        rest, count = raw.strip(), 0
        while rest:
            try:
                value, end = decoder.raw_decode(rest)
            except (ValueError, RecursionError):
                return False
            if not isinstance(value, dict) or value.get("accepted") is not True or value.get("agentId") not in identities:
                return False
            naming = (set(value) == {"accepted", "matched", "pending", "agentId", "title"}
                      and isinstance(value.get("matched"), bool) and isinstance(value.get("pending"), bool)
                      and isinstance(value.get("title"), str) and value["title"] == record.get("title"))
            resolution = (set(value) == {"accepted", "agentId", "status", "resolution"}
                          and value.get("status") == "completed" and isinstance(value.get("resolution"), dict)
                          and value["resolution"].get("source") == "llm")
            if not naming and not resolution:
                return False
            count += 1
            rest = rest[end:].lstrip()
        return bool(count)

    changes = {key: "" for key in ("answerText", "output") if metadata_only(record.get(key))}
    return {**record, **changes} if changes else record


def normalize_subagents(records):
    """Apply the same task names to saved UI records without reading chat data."""
    if not isinstance(records, list):
        raise ValueError("Subagent records must be a list")
    normalized = []
    for record in without_root_agents(records):
        if not isinstance(record, dict):
            normalized.append(record)
            continue
        record = without_metadata_answers(record)
        fields = spawn_fields("", {
            **record,
            "prompt": record.get("input") or record.get("prompt"),
            "subagent_type": record.get("type"),
            "title_source": record.get("titleSource"),
        })
        normalized.append({**record, "title": fields["title"], "titleSource": fields["title_source"]})
    return normalized


def _title_priority(title, kind="", prompt="", source=""):
    if source in _TITLE_PRIORITIES:
        return _TITLE_PRIORITIES[source]
    if not title or title.casefold() == "subagent" or is_spawn_tool(title):
        return 0
    if title == kind:
        return 1
    if title == _prompt_title(prompt):
        return 3
    return 4


def bind_hub(state, on_subagent, *, lifecycle=False):
    if not isinstance(state, dict) or (not lifecycle and not callable(on_subagent)):
        return None
    hub = state.get("subagents")
    if not isinstance(hub, SubagentHub):
        hub = SubagentHub(on_subagent)
        state["subagents"] = hub
    return hub


def finish_hub(state):
    hub = state.get("subagents") if isinstance(state, dict) else None
    if isinstance(hub, SubagentHub):
        hub.finish()
    return hub


class SubagentSession:
    def __init__(self, ident, title="Subagent", kind="", prompt="", hub=None, title_source=""):
        from engine.stream import Transcript

        self.id = str(ident)
        self.title = (title or "Subagent")[:MAX_TITLE]
        self.title_source = title_source or next(
            key for key, value in _TITLE_PRIORITIES.items() if value == _title_priority(self.title, kind, prompt)
        )
        self.type = (kind or "")[:MAX_TITLE]
        self.input = (prompt or "")[:MAX_TEXT]
        self.original_input = prompt or ""
        self.messages = ([{"id": "assignment:" + self.id, "role": "user", "sender": "parent",
                           "content": prompt, "timestamp": time.time()}] if prompt else [])
        self.context = {}
        self.context_tracker = None
        self.task_summary = ""
        self.result_summary = ""
        self.terminal_answer = ""
        self.terminal_answer_at = 0
        self.result_answer_offset = 0
        self.result_transcript_offset = 0
        self._activity_cache_key = None
        self._activity_summary = ""
        self.failure_reason = ""
        self.native_failure = False
        self.resolution = None
        self.resolution_reset = False
        self.status = "running"
        self.spawned = False
        self.assignment_spawn_id = ""
        self.retired_spawn_ids = set()
        self.aliases = []
        self.hub = hub
        self.event_state = {"started": set(), "thread_id": self.id, "subagents": hub}
        self.transcript = Transcript(writer=self._on_write, render_media=True)

    @property
    def status(self):
        return self._status

    @status.setter
    def status(self, value):
        if value == "running":
            self.terminal_answer = ""
            self.completed_at = None
        elif getattr(self, "_status", None) != value:
            from engine.chat_access import now
            self.completed_at = now()
        self._status = value

    def complete_native(self):
        if not self.terminal_answer:
            current = self.transcript.answer_text()[self.result_answer_offset:].strip()
            latest = self.transcript.context_answer_text()
            answer = latest if latest and current.endswith(latest) else current
            if answer and not is_spawn_receipt(answer):
                self.terminal_answer, self.terminal_answer_at = answer[-MAX_TEXT:], time.time()
        bridge = self.hub.name_bridge if self.hub else None
        if bridge and bridge.child_references is not None and self.terminal_answer:
            answer = self.transcript.answer_text()[self.result_answer_offset:] or self.terminal_answer
            problem = bridge.child_reference_problem(self, answer)
            if problem:
                self.failure_reason = problem
                self.native_failure = True
                self.status = "failed"
                return
        self.status = "completed"

    def _on_write(self, _text):
        if self.hub is not None:
            self.hub.emit(session=self)

    def snapshot(self):
        output = self.transcript.text()
        activity = ""
        if self.status in ("completed", "failed"):
            # Summarize once at completion, before the UI transcript is capped.
            # Streaming tokens must not repeatedly parse the entire transcript.
            key = (id(self.transcript), len(self.transcript.chunks), self.result_transcript_offset)
            if key != self._activity_cache_key:
                from engine.subagent_activity import activity_summary
                self._activity_summary = activity_summary(output[self.result_transcript_offset:])
                self._activity_cache_key = key
            activity = self._activity_summary
        payload = {
            "id": self.id,
            "title": self.title,
            "titleSource": self.title_source,
            "type": self.type,
            "status": "waiting" if self.status == "completed" else self.status,
            "nativeStatus": self.status,
            "input": self.input,
            "output": output[:MAX_TEXT],
            "answerText": self.transcript.answer_text()[self.result_answer_offset:][:MAX_TEXT],
            # An explicit empty value prevents legacy fallback from recovering
            # a previous assignment's tools after this child has been resumed.
            "activitySummary": activity,
            "messages": list(self.messages),
        }
        if self.completed_at:
            payload["completedAt"] = self.completed_at
        if getattr(self, "creation_snapshot", None):
            payload["selection"] = {k: self.creation_snapshot.get(k) for k in ("provider", "model", "effort", "permissionMode")}
        if self.status == "completed" and self.terminal_answer:
            payload.update(terminalAnswer=self.terminal_answer, terminalAnswerAt=self.terminal_answer_at)
            from engine.subagent_resolution import incomplete_terminal
            if incomplete_terminal(payload["answerText"]) and not incomplete_terminal(self.terminal_answer):
                payload["answerText"] = self.terminal_answer
        if self.context:
            payload["context"] = dict(self.context)
        if getattr(self, "input_capture", None):
            payload["inputCapture"] = dict(self.input_capture)
        if self.task_summary:
            payload["taskSummary"] = self.task_summary
        if self.result_summary:
            payload["resultSummary"] = self.result_summary
        if self.status == "failed":
            from engine.subagent_memory import failure_reason, UNKNOWN_FAILURE_REASON, LAST_OUTPUT_PREFIX
            reason = self.failure_reason
            if not reason or reason == UNKNOWN_FAILURE_REASON or reason.startswith(LAST_OUTPUT_PREFIX):
                if (self.transcript.last_tool_error_position >= self.result_transcript_offset
                        and len(self.transcript.answer_text()) <= self.transcript.last_tool_error_answer_length):
                    reason = self.transcript.last_tool_error or reason
            payload["failureReason"] = failure_reason({
                "failureReason": reason,
                "output": self.transcript.text()[self.result_transcript_offset:],
                "answerText": self.transcript.answer_text()[self.result_answer_offset:],
            })
        if self.aliases:
            payload["aliases"] = list(self.aliases)
        if getattr(self, "native_active_id", None):
            payload["nativeActiveId"] = self.native_active_id
            payload["nativeGeneration"] = self.native_generation
            payload["retiredNativeIds"] = list(self.retired_native_ids)
        if hasattr(self, "context_replacement_pending") or getattr(self, "native_active_id", None):
            payload["contextUpdating"] = bool(getattr(self, "context_replacement_pending", False))
        # YAAM task resolution is separate from the provider's execution status.
        # Keep native failure/output intact, including diagnostics arriving late.
        from engine.subagent_memory import normalize_resolution
        resolution = normalize_resolution(self.resolution, payload)
        if resolution:
            payload["resolution"] = resolution
            payload["status"] = "completed"
        elif self.resolution_reset or self.resolution:
            payload["resolution"] = None
        return payload

    def feed_context(self, provider, event):
        """A child's native compaction/usage never changes the parent's meter."""
        if self.context_tracker is None:
            from engine.context import ContextTracker
            config = getattr(self.hub.name_bridge, "config", {}) if self.hub else {}
            def changed(snapshot):
                self.context = snapshot
                if self.hub:
                    self.hub.emit(session=self, force=True)
            if provider == "qwen":
                from engine.qwen import QwenContextTracker
                self.context_tracker = QwenContextTracker(config.get("model", ""), on_snapshot=changed)
            else:
                self.context_tracker = ContextTracker(provider, config.get("model", ""), on_snapshot=changed)
        child_event = dict(event)
        child_event.pop("parent_tool_use_id", None)
        if provider == "antigravity":
            from engine.antigravity import feed_context
            feed_context(self.context_tracker, child_event)
        else:
            self.context_tracker.feed(child_event)


class SubagentHub:
    def __init__(self, on_change=None, parent_transcript=None):
        self.sessions = {}
        self.on_change = on_change
        self.parent_transcript = parent_transcript
        self._last = 0.0
        self._pending = set()
        self.name_bridge = None
        from engine.subagent_name_mcp import attach_hub
        attach_hub(self)

    def _is_spawn_wrapper(self, session):
        if getattr(session, "blocked_native_generation", False):
            return True
        # A task description is enough to identify real work at launch. Some
        # providers omit the prompt in their first spawn event; hiding that
        # record would defer its chip until an alias or result arrives.
        if session.title_source in ("task", "prompt", "reported"):
            return False
        if not getattr(session, "spawned", False) or session.aliases:
            return False
        if (session.input or "").strip():
            return False
        text = (session.transcript.text() or "").strip()
        return not text or is_spawn_receipt(text)

    def _latest_unmatched_spawn(self):
        unmatched = None
        seen = set()
        for session in self.sessions.values():
            if session in seen:
                continue
            seen.add(session)
            if getattr(session, "spawned", False) and not session.aliases:
                # Concurrent spawns can announce their child threads out of order.
                # Wait for explicit IDs rather than assigning another agent's name.
                if unmatched is not None:
                    return None
                unmatched = session
        return unmatched

    def _update_metadata(self, session, title="", kind="", prompt="", title_source=""):
        before = (session.title, session.type, session.input, session.title_source)
        if getattr(session, "native_generation", 0) and title_source != "reported":
            # Checkpoint descriptions and continuation progress belong to the
            # execution, not the stable user task's title.
            title = ""
        priority = _title_priority(title, kind, prompt, title_source) if title else 0
        if priority and priority >= _title_priority(session.title, session.type, session.input, session.title_source):
            session.title = title[:MAX_TITLE]
            session.title_source = title_source or next(key for key, value in _TITLE_PRIORITIES.items() if value == priority)
        if kind and not session.type:
            session.type = kind[:MAX_TITLE]
        if prompt and not session.input:
            session.input = prompt[:MAX_TEXT]
            session.original_input = prompt
        return before != (session.title, session.type, session.input, session.title_source)

    def ensure(self, ident, title="", kind="", prompt="", title_source="", correlate_spawn=True):
        key = str(ident or "").strip()
        if not key:
            key = f"subagent-{len(self.sessions) + 1}"
        replacement = getattr(self, "child_replacement", None)
        if replacement is not None:
            candidate = replacement.ensure(key, title, kind, prompt)
            if candidate is not None:
                return candidate
        session = self.sessions.get(key)
        if session is not None and key in session.retired_spawn_ids:
            return session
        if session is None:
            host = self._latest_unmatched_spawn() if correlate_spawn else None
            if host:
                session = self.alias(host.id, key) or host
            else:
                session = SubagentSession(key, title or "Subagent", kind, prompt, hub=self, title_source=title_source)
                self.sessions[key] = session
                self.emit(session=session, force=True)
                return session
        if self._update_metadata(session, title, kind, prompt, title_source):
            self.emit(session=session, force=True)
        return session

    def spawn(self, ident, name=None, payload=None, *, preserve_status=False):
        fields = spawn_fields(name, payload, full_input=True)
        key = str(ident or "").strip()
        session = self.sessions.get(key) if key else None
        if session is not None and key in session.retired_spawn_ids:
            return session
        source = _object(payload)
        source = {**_object(source.get("arguments")), **_object(source.get("input")), **source}
        replacement = getattr(self, "child_replacement", None)
        if replacement is not None:
            candidate = replacement.spawn(key, name, source)
            if candidate is not None:
                return candidate
        # Grok creates a new native run for resume_from, while Claude reuses
        # its native ID via resume. Both continue the existing host child and
        # its creation snapshot before any new native tool can run.
        resumed = self.sessions.get(str(source.get("resume") or source.get("resume_from") or "").strip()) if key else None
        resume_id = str(source.get("resume") or source.get("resume_from") or "").strip()
        if resumed is not None and resume_id in getattr(resumed, "retired_native_ids", ()):
            # Native tool-use is observed before the permission hook runs.
            # The hook will deny this stale target; never mutate the live task
            # while merely parsing the rejected attempt or its error receipt.
            rejected = SubagentSession(key, fields["title"] or "Retired generation", fields["type"], hub=self)
            rejected.blocked_native_generation = True
            rejected.status = "failed"
            self.sessions[key] = rejected
            return rejected
        new_assignment = resumed is not None and key != resumed.assignment_spawn_id
        if new_assignment:
            # An explicit resume is new native work, not a late copy of the
            # old spawn. Correlate it before its async receipt can merge the
            # previous terminal status into a fresh wrapper.
            old_call = resumed.assignment_spawn_id or resumed.id
            resumed.retired_spawn_ids.add(old_call)
            if session is not None and session is not resumed:
                for identity, candidate in list(self.sessions.items()):
                    if candidate is session:
                        self.sessions[identity] = resumed
                        if identity != resumed.id and identity not in resumed.aliases:
                            resumed.aliases.append(identity)
                self._pending.discard(session)
            session = resumed
            self.sessions[key] = session
            if key != session.id and key not in session.aliases:
                session.aliases.append(key)
            session.assignment_spawn_id = key
            session.result_answer_offset = len(session.transcript.answer_text())
            session.result_transcript_offset = len(session.transcript.text())
            if not getattr(session, "native_generation", 0):
                session.title = fields["title"] or "Subagent"
                session.title_source = fields["title_source"]
            session.input = fields["input"][:MAX_TEXT]
            session.original_input = fields["input"]
            session.messages.append({"id": "assignment:" + key, "role": "user", "sender": "parent",
                                     "content": session.original_input, "timestamp": time.time()})
            session.task_summary = session.result_summary = session.failure_reason = ""
            if self.name_bridge:
                self.name_bridge.clear_result_for(session, new_assignment=True)
        if session is None:
            session = SubagentSession(key or f"subagent-{len(self.sessions) + 1}",
                                      fields["title"] or "Subagent", fields["type"], fields["input"], hub=self,
                                      title_source=fields["title_source"])
            self.sessions[session.id] = session
        if not session.assignment_spawn_id:
            session.assignment_spawn_id = key or session.id
        self._update_metadata(session, fields["title"], fields["type"], fields["input"], fields["title_source"])
        terminal = not new_assignment and preserve_status and session.status in ("completed", "failed")
        session.spawned = True
        if terminal:
            self.emit(session=session, force=True)
            return session
        session.resolution_reset = bool(session.resolution) or session.resolution_reset
        session.resolution = None
        session.status = "running"
        session.native_terminal_confirmed = False
        session.native_failure = False
        if not self._is_spawn_wrapper(session):
            self.emit(session=session, force=True)
        return session

    def is_retired_spawn(self, ident):
        session = self.sessions.get(str(ident or ""))
        return session is not None and str(ident or "") in session.retired_spawn_ids

    def _adopt_metadata(self, survivor, donor):
        # Native output may arrive before the launch receipt, making its
        # transcript the survivor. Keep the originating call as well: a later
        # resume must retire that call, not the reusable native agent ID.
        survivor.assignment_spawn_id = survivor.assignment_spawn_id or donor.assignment_spawn_id
        for attribute in ("native_assignment_call", "input_capture", "original_assignment"):
            if getattr(donor, attribute, None) and not getattr(survivor, attribute, None):
                setattr(survivor, attribute, getattr(donor, attribute))
        if getattr(donor, "creation_snapshot", None) and (not getattr(survivor, "creation_snapshot", None)
                or donor.creation_snapshot["createdAt"] < survivor.creation_snapshot["createdAt"]):
            survivor.creation_snapshot = donor.creation_snapshot
        previous_ids = {item.get("id") for item in survivor.messages}
        survivor.messages = [item for item in donor.messages if item.get("id") not in previous_ids] + survivor.messages
        survivor.retired_spawn_ids.update(donor.retired_spawn_ids)
        self._update_metadata(survivor, donor.title, donor.type, donor.original_input, donor.title_source)
        survivor.task_summary = survivor.task_summary or donor.task_summary
        survivor.result_summary = survivor.result_summary or donor.result_summary
        survivor.failure_reason = survivor.failure_reason or donor.failure_reason
        survivor.resolution = survivor.resolution or donor.resolution
        survivor.resolution_reset = survivor.resolution_reset or donor.resolution_reset
        survivor.native_failure = survivor.native_failure or donor.native_failure
        if donor.native_failure:
            survivor.status = "failed"
            survivor.completed_at = donor.completed_at
            survivor.failure_reason = donor.failure_reason or survivor.failure_reason
        elif survivor.status == "running" and donor.status in ("completed", "failed"):
            survivor.status = donor.status
            survivor.completed_at = donor.completed_at
        if donor.terminal_answer and (not survivor.terminal_answer or donor.terminal_answer_at > survivor.terminal_answer_at):
            survivor.terminal_answer, survivor.terminal_answer_at = donor.terminal_answer, donor.terminal_answer_at
        extra = donor.transcript.text()
        current = survivor.transcript.text()
        if extra and (not current or (is_spawn_receipt(current) and not is_spawn_receipt(extra))):
            if not current:
                survivor.transcript.answer(extra[:MAX_TEXT])
            else:
                survivor.transcript = donor.transcript
                survivor.transcript.writer = survivor._on_write
                survivor.result_answer_offset = donor.result_answer_offset
                survivor.result_transcript_offset = donor.result_transcript_offset

    def alias(self, ident, child_id):
        session = self.sessions.get(str(ident or ""))
        key = str(child_id or "").strip()
        if session is None or not key or key == session.id:
            return session
        if getattr(session, "blocked_native_generation", False):
            return session  # A rejected resume receipt cannot merge into live work.
        other = self.sessions.get(key)
        if getattr(other, "blocked_native_generation", False):
            return session
        if other is None or other is session:
            if key not in session.aliases:
                session.aliases.append(key)
            self.sessions[key] = session
            replacement = getattr(self, "child_replacement", None)
            if replacement is not None:
                replacement.observe_identity(session, key)
            self.emit(session=session, force=True)
            return session
        child_has_work = bool(other.transcript.text()) and not is_spawn_receipt(other.transcript.text())
        spawn_has_work = bool(session.transcript.text()) and not is_spawn_receipt(session.transcript.text())
        survivor, donor = (other, session) if child_has_work and not spawn_has_work else (session, other)
        if getattr(session, "replacement_token", None):
            survivor, donor = session, other
        elif getattr(other, "replacement_token", None):
            survivor, donor = other, session
        self._adopt_metadata(survivor, donor)
        for name, value in list(self.sessions.items()):
            if value is donor or value is survivor:
                self.sessions[name] = survivor
        for extra in (donor.id, key, session.id):
            if extra and extra != survivor.id and extra not in survivor.aliases:
                survivor.aliases.append(extra)
        self._pending.discard(donor)
        self._pending.add(survivor)
        replacement = getattr(self, "child_replacement", None)
        if replacement is not None:
            replacement.observe_identity(survivor, key)
        self.emit(session=survivor, force=True)
        return survivor

    def native_activity(self, item, parent_thread_id=None):
        """Codex emits canonical task paths and UUIDs in one explicit record.

        These events replace collab spawn calls in newer Codex versions. Never
        correlate names by arrival order: sibling events can race each other.
        """
        ident = item.get("agentThreadId")
        path = item.get("agentPath")
        if not isinstance(ident, str) or not ident.strip():
            return None
        # Activity is emitted for the root session as well as for its children.
        # It has no spawn/task of its own and must never become a failed child
        # when the owning turn closes. Check both explicit identities because
        # older provider variants may omit the canonical path.
        if is_root_agent(item) or (parent_thread_id and ident.strip() == str(parent_thread_id).strip()):
            return None
        fields = spawn_fields("", item, full_input=True)
        session = self.ensure(ident, title=fields["title"], kind=fields["type"],
                              prompt=fields["input"], title_source=fields["title_source"], correlate_spawn=False)
        if isinstance(path, str) and path.strip():
            session = self.alias(session.id, path) or session
        activity = item.get("kind")
        if activity in ("started", "interacted"):
            session.resolution_reset = bool(session.resolution) or session.resolution_reset
            session.resolution = None
            if session.status in ("completed", "failed"):
                session.result_answer_offset = len(session.transcript.answer_text())
                session.result_transcript_offset = len(session.transcript.text())
                if self.name_bridge:
                    self.name_bridge.clear_result_for(session)
            session.status = "running"
            session.result_summary = ""
            session.failure_reason = ""
        elif activity == "interrupted":
            return self.stop(session.id)
        elif activity == "failed":
            return self.complete(session.id, failed=True,
                                 error=item.get("error") or item.get("message") or item.get("reason"))
        elif activity == "completed" and session.status != "failed":
            session.complete_native()
        self.emit(session=session, force=True)
        return session

    def _append_missing_answer(self, session, official):
        text = str(official or "").strip()
        if not text or is_spawn_receipt(text):
            return
        if text[-MAX_TEXT:] != session.terminal_answer:
            session.terminal_answer, session.terminal_answer_at = text[-MAX_TEXT:], time.time()
        session.transcript.close()
        streamed = session.transcript.answer_text().rstrip()
        if not streamed:
            session.transcript.answer(text[:MAX_TEXT])
            return
        if text == streamed or text in streamed:
            return
        if text.startswith(streamed):
            session.transcript.answer(text[len(streamed):][:MAX_TEXT])
            return
        last = streamed.split("\n\n")[-1]
        if last and text.startswith(last):
            session.transcript.answer(text[len(last):][:MAX_TEXT])
            return
        trimmed = last.rstrip()
        if trimmed and text.startswith(trimmed) and len(text) > len(trimmed):
            session.transcript.answer(text[len(trimmed):][:MAX_TEXT])
            return
        # A child may emit a progress sentence before waiting, then return its
        # final answer only in the completion notification. Preserve both.
        session.transcript.answer("\n\n" + text[:MAX_TEXT])

    def absorb_result(self, payload, detail=""):
        self.absorb_states(payload)
        data = _object(payload)
        if "agentsStates" in data:
            states = data["agentsStates"]
            updated = None
            for ident in states if isinstance(states, dict) else ():
                session = self.sessions.get(ident)
                if session is None:
                    continue
                official = official_subagent_message(data, agent_id=ident)
                if official:
                    self._append_missing_answer(session, official)
                    self.emit(session=session, force=True)
                    updated = session
            return updated
        ident = child_id_from_payload(payload, detail)
        if not ident:
            return None
        session = self.sessions.get(ident)
        if session is None:
            return None
        official = official_subagent_message(payload, detail)
        if not official:
            return session
        self._append_missing_answer(session, official)
        self.emit(session=session, force=True)
        return session

    def absorb_states(self, payload):
        """Codex wait/spawn replies can report child failures without a stream."""
        states = _object(payload).get("agentsStates")
        if not isinstance(states, dict):
            return set()
        failed_sessions = set()
        for ident, state in states.items():
            if str(ident) not in self.sessions or not isinstance(state, dict):
                continue
            if state.get("status") in ("failed", "errored", "error", "interrupted", "cancelled"):
                failed_sessions.add(self.complete(ident, failed=True, error=state.get("error") or state.get("message")))
        return failed_sessions

    def complete(self, ident, failed=False, output=None, payload=None, finished=True, error=None,
                 preserve_failure=False, native_terminal=False):
        session = self.sessions.get(str(ident or ""))
        if session is None:
            return None
        if native_terminal:
            session.native_terminal_confirmed = True
        alias = child_id_from_payload(payload, output)
        if alias:
            session = self.alias(session.id, alias) or session
        failed = failed or session in self.absorb_states(payload)
        if preserve_failure and session.native_failure and not failed:
            finished = False
        if not finished:
            return session
        official = official_subagent_message(payload, output if isinstance(output, str) else "", alias or session.id)
        if official and not failed:
            self._append_missing_answer(session, official)
        if failed:
            session.native_failure = True
            from engine.stream import _cli_error_text
            from engine.subagent_memory import diagnostic_tail
            reason = _cli_error_text(error) if error else official
            session.failure_reason = diagnostic_tail(reason) or session.failure_reason
            if reason:
                from engine.stream import _emit_cli_error
                _emit_cli_error(session.transcript, reason)
            session.status = "failed"
        else:
            session.failure_reason = ""
            session.complete_native()
        self.emit(session=session, force=True)
        return session

    def finish(self):
        changed = []
        seen = set()
        for session in self.sessions.values():
            if session in seen:
                continue
            seen.add(session)
            session.transcript.close()
            if session.status == "running":
                from engine import runtime
                if runtime.is_cancelled():
                    self.stop(session.id)
                    continue
                # Root-turn termination is not a successful child result.
                # Only an explicit provider completion can establish success.
                session.status = "failed"
                from engine.subagent_memory import diagnostic_tail, MAX_FAILURE
                reason = session.snapshot()["failureReason"]
                prefix = "Parent turn ended before this subagent reported completion. "
                session.failure_reason = session.failure_reason or prefix + diagnostic_tail(reason, MAX_FAILURE - len(prefix))
                changed.append(session)
        if changed:
            self.emit(force=True)

    def has_running(self):
        # Administrative resolutions change snapshots, not the native task.
        # Only native completion/failure makes the provider safe to expire.
        return any(session.status == "running" and not self._is_spawn_wrapper(session)
                   for session in list(self.sessions.values()))

    def has_unresolved(self):
        """Keep the owning CLI until the parent explicitly verifies every task."""
        return any(item.get("status") != "completed" for item in self.snapshots())

    def stop(self, ident):
        """Record a confirmed user/parent native interruption, never a crash."""
        session = self.sessions.get(str(ident or ""))
        if session is None:
            return None
        session.status = "waiting"
        session.native_terminal_confirmed = True
        session.resolution = None
        session.resolution_reset = True
        session.native_failure = False
        session.failure_reason = ""
        self.emit(session=session, force=True)
        return session

    def record_input(self, ident, content, sender="parent", message_id=None, *, preserve_status=False):
        """Preserve confirmed native inputs separately from the user's inputs."""
        session = self.sessions.get(str(ident or ""))
        if session is None:
            return None
        message = {"role": "user", "sender": "user" if sender == "user" else "parent",
                   "content": str(content), "timestamp": time.time()}
        snapshot = getattr(session, "creation_snapshot", None)
        if snapshot:
            from engine.child_permission_requests import clear_request
            clear_request(snapshot["scope"])
        if message_id:
            message["id"] = message_id
        if not message_id or not any(item.get("id") == message_id for item in session.messages):
            if sender == "parent" and snapshot and self.name_bridge and "@" in message["content"]:
                from engine.subagent_scope import delegate_parent_mentions
                scope, _ = self.name_bridge.permission_context()
                if scope.get("chat_id") != self.name_bridge.scope.get("chat_id"):
                    scope = self.name_bridge.scope
                delegate_parent_mentions(scope, snapshot["childChatId"], message["content"])
            session.messages.append(message)
            if self.name_bridge and not preserve_status:
                self.name_bridge.reset_child_references(session)
        if preserve_status:
            self.emit(session=session, force=True)
            return session
        session.resolution_reset = bool(session.resolution) or session.resolution_reset
        session.resolution = None
        if session.status != "running":
            session.result_answer_offset = len(session.transcript.answer_text())
            session.result_transcript_offset = len(session.transcript.text())
        session.status = "running"
        session.native_terminal_confirmed = False
        session.result_summary = session.failure_reason = ""
        self.emit(session=session, force=True)
        return session

    def snapshots(self):
        seen = []
        result = []
        # MCP requests run on a bridge thread while native activity can add IDs.
        for session in list(self.sessions.values()):
            if session in seen or self._is_spawn_wrapper(session) or getattr(session, "replacement_token", None):
                continue
            seen.append(session)
            self._apply_report(session)
            result.append(session.snapshot())
        return result

    def _apply_report(self, session):
        if self.name_bridge:
            report = self.name_bridge.report_for(session)
            if report:
                self._update_metadata(session, _compact_title(report["title"]), title_source="reported")
                session.task_summary = report.get("taskSummary") or session.task_summary
                session.result_summary = report.get("resultSummary") or session.result_summary

    def emit(self, force=False, session=None):
        if session is not None:
            replacement = getattr(self, "child_replacement", None)
            if replacement is not None:
                replacement.observe_active(session)
            self._apply_report(session)
        if not callable(self.on_change) and self.name_bridge is None:
            return
        if session is not None:
            self._pending.add(session)
        else:
            self._pending.update(self.sessions.values())
        now = time.monotonic()
        if not force and now - self._last < EMIT_INTERVAL:
            return
        batch = list(self._pending)
        self._pending.clear()
        self._last = now
        seen = set()
        for item in batch:
            if getattr(item, "replacement_token", None):
                continue
            self._apply_report(item)
            if item in seen or self._is_spawn_wrapper(item):
                continue
            seen.add(item)
            try:
                snapshot = item.snapshot()
                if self.name_bridge is not None:
                    self.name_bridge.observe(snapshot, session=item)
                # A native thread can arrive before its named spawn event.
                # Capture scope immediately, but never flash a generic UI chip.
                if callable(self.on_change) and not _generic_title(item.title):
                    self.on_change(snapshot)
            except Exception:
                continue


def active_transcript(transcript, state, agent_id=None):
    hub = state.get("subagents") if isinstance(state, dict) else None
    ident = str(agent_id or "").strip()
    if not hub or not ident:
        return transcript
    if hub.parent_transcript is None:
        hub.parent_transcript = transcript
    return hub.ensure(ident).transcript


def claude_task_event(state, event):
    """Apply SDK task lifecycle metadata, correlated only by explicit IDs.

    task_started/progress/notification describe agents *and* background shell
    commands. An unknown shell or housekeeping task must not create a child.
    Neither progress nor a parent's answer is evidence of task completion.
    """
    hub = state.get("subagents")
    if hub is None or event.get("type") not in ("system", "tool_progress"):
        return False
    subtype = event.get("subtype")
    if event.get("type") == "tool_progress":
        # Elapsed-time updates reuse the spawn tool name, often with a
        # synthetic "<tool_use_id>-heartbeat-N" id. They are not extra agents.
        return is_spawn_tool(event.get("tool_name"))
    if subtype not in ("task_started", "task_progress", "task_notification", "task_updated"):
        return False
    data = {**(event.get("data") if isinstance(event.get("data"), dict) else {}), **event}
    patch = data.get("patch") if isinstance(data.get("patch"), dict) else {}
    ident = str(data.get("task_id") or "").strip()
    call = str(data.get("tool_use_id") or "").strip()
    if not ident and not call:
        return True
    known = hub.sessions.get(call) or hub.sessions.get(ident)
    if call and hub.is_retired_spawn(call):
        return True
    base = heartbeat_base(call) or heartbeat_base(ident)
    if base:
        host = hub.sessions.get(base) or known
        if host is None:
            return True
        call, ident, known = host.id, "", host
    is_agent = (data.get("task_type") == "local_agent" or bool(data.get("subagent_type"))
                or event.get("type") == "tool_progress")
    if known is None and (not is_agent or data.get("skip_transcript")):
        return True
    fields = spawn_fields("Agent", {**data, **patch})
    if known is not None and call and ident and hub.sessions.get(ident) is known:
        # SendMessage continuations can announce a new tool call for the same
        # native task. Bind its explicit task ID before ensure can emit a
        # second logical child or capture a second creation snapshot.
        hub.alias(known.id, call)
    session = hub.ensure(call or ident, title=fields["title"], kind=fields["type"],
                         prompt=fields["input"], title_source=fields["title_source"], correlate_spawn=False)
    if ident and call:
        session = hub.alias(call, ident) or session
    # Delayed progress/start messages must not reopen an already completed task.
    status = patch.get("status") if subtype == "task_updated" else data.get("status")
    if subtype in ("task_notification", "task_updated") and status in (
            "completed", "failed", "stopped", "killed", "cancelled"):
        if status in ("stopped", "killed", "cancelled"):
            hub.stop(session.id)
            return True
        failed = status != "completed"
        if session.native_failure and not failed:
            return True
        output = data.get("result")
        summary = data.get("summary")
        if isinstance(summary, str) and summary.strip():
            session.result_summary = summary[:MAX_TEXT]
        # The notification summary is native status metadata, not necessarily
        # the child's final response. Preserve it without inventing that reply.
        hub.complete(session.id, failed=failed, output=output,
                     error=patch.get("error") or data.get("error")
                     or (summary if failed else None) or (f"Task {status}." if failed else None),
                     preserve_failure=True)
    else:
        hub.emit(session=session, force=True)
    return True
