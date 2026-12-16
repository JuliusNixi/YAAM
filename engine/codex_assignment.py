"""Capture native v1 spawn prompts or v2 NEW_TASKs for a verified direct child.

Codex 0.154.0 may expose encrypted_content even in raw events and hooks. Keep
that original envelope on disk, report its visibility, and never turn ciphertext,
a task title, a summary, or a later userMessage into the missing assignment.
"""
import copy
import json

V1_TITLE_PREFIX = "[YAAM task title] "
V1_TASK_HINT = (
    "[YAAM Codex native v1] Before spawning a child, choose a short, specific title in the user's language. "
    "The first line of the native message MUST be '[YAAM task title] Your specific title' "
    "(maximum 80 title characters; no generic Agent, Worker or Task). Put the full task on following lines. "
    "Use fork_context=false; never inherit parent history. Omit model/effort unless selected by the user. "
    "The v1 schema has no task_name argument: use this message header instead. "
    "Immediately after spawn, call report_subagent_name with the returned exact native ID and that title."
)


def v1_task_title(message):
    """An explicit native-message title; never guess from the task or output."""
    if not isinstance(message, str):
        return None
    first, separator, task = message.partition("\n")
    if not first.startswith(V1_TITLE_PREFIX) or not separator or not task.strip():
        return None
    title = first[len(V1_TITLE_PREFIX):].strip()
    from engine.subagents import _generic_title
    if not title or len(title) > 80 or _generic_title(title) or any(ord(char) < 32 for char in title):
        return None
    return title


class CodexAssignmentCapture:
    def __init__(self):
        self.calls = {}

    def activity(self, item, child):
        if child is not None and item.get("kind") == "started" and item.get("id") in self.calls:
            call = self.calls[item["id"]]
            # An explicit provider call ID, never task-name/arrival-order matching.
            child.native_assignment_call = {"id": item["id"], "parentThreadId": call["parentThreadId"]}

    def collab(self, hub, parent_id, item):
        """v1's completed native spawn binds its exact prompt to a receiver UUID.

        This is provider telemetry, not a generated echo or a task title. Later
        send-input/wait events and replays cannot replace the original input.
        """
        if (hub is None or not parent_id or item.get("senderThreadId") != parent_id
                or item.get("tool") not in ("spawnAgent", "spawn_agent")
                or item.get("status") != "completed" or not item.get("id")):
            return None
        receivers = item.get("receiverThreadIds")
        prompt = item.get("prompt")
        if (not isinstance(receivers, list) or len(receivers) != 1
                or not isinstance(receivers[0], str) or receivers[0] == parent_id
                or not receivers[0] or not isinstance(prompt, str) or not prompt):
            return None
        child = hub.ensure(receivers[0], correlate_spawn=False)
        if getattr(child, "original_assignment", None):
            return child
        child.original_assignment = copy.deepcopy(item)
        child.native_assignment_call = {"id": item["id"], "parentThreadId": parent_id}
        child.input_capture = {"availability": "available", "source": "collabAgentToolCall.prompt",
                               "nativeAgentId": receivers[0], "parentThreadId": parent_id,
                               "itemId": item["id"], "toolCallId": item["id"]}
        from engine.subagents import MAX_TEXT
        child.original_input, child.input = prompt, prompt[:MAX_TEXT]
        identity = "assignment:" + child.id
        if not any(message.get("id") == identity for message in child.messages):
            hub.record_input(child.id, prompt, "parent", message_id=identity, preserve_status=True)
        hub.emit(session=child, force=True)
        return child

    def observe(self, hub, parent_id, params):
        if hub is None or not parent_id:
            return
        thread_id, item = params.get("threadId"), params.get("item") or {}
        if not isinstance(item, dict):
            return
        if thread_id == parent_id:
            if (item.get("type") == "function_call" and item.get("name") == "spawn_agent"
                    and item.get("namespace") == "collaboration" and item.get("call_id")):
                try:
                    arguments = json.loads(item.get("arguments") or "{}")
                except (ValueError, TypeError):
                    return
                if not isinstance(arguments, dict) or arguments.get("fork_turns") != "none":
                    return
                self.calls[item["call_id"]] = {"parentThreadId": parent_id}
                if len(self.calls) > 256:
                    self.calls.pop(next(iter(self.calls)))
            return
        child = hub.sessions.get(thread_id)
        if child is None or item.get("type") != "agent_message" or not item.get("id"):
            return
        # Native activity has already associated this UUID with this exact path.
        recipient, author = item.get("recipient"), item.get("author")
        if (not isinstance(recipient, str) or recipient not in child.aliases
                or not isinstance(author, str) or recipient.rsplit("/", 1)[0] != author
                or author != "/root"):
            return
        call = getattr(child, "native_assignment_call", {})
        if call.get("parentThreadId") != parent_id:
            return
        if getattr(child, "original_assignment", None):
            return  # Native replay cannot replace the original assignment.
        parts = item.get("content")
        if not isinstance(parts, list) or not parts or not all(isinstance(part, dict) for part in parts):
            return
        header = f"Message Type: NEW_TASK\nTask name: {recipient}\nSender: {author}\nPayload:\n"
        first = parts[0]
        if first.get("type") != "input_text" or not isinstance(first.get("text"), str) or not first["text"].startswith(header):
            return
        encrypted = any(part.get("type") == "encrypted_content" for part in parts)
        readable = all(part.get("type") == "input_text" and isinstance(part.get("text"), str) for part in parts)
        availability = "encrypted" if encrypted else "available" if readable else "unsupported"
        child.original_assignment = copy.deepcopy(item)
        child.input_capture = {"availability": availability, "source": "rawResponseItem/completed",
                               "nativeAgentId": thread_id, "parentThreadId": parent_id,
                               "itemId": item["id"], "toolCallId": call["id"], "recipient": recipient}
        if readable:
            content = first["text"][len(header):] + "".join(part["text"] for part in parts[1:])
            from engine.subagents import MAX_TEXT
            child.original_input, child.input = content, content[:MAX_TEXT]
            message_id = "assignment:" + child.id
            existing = next((message for message in child.messages if message.get("id") == message_id), None)
            if existing is not None:
                existing["content"] = content
            else:
                hub.record_input(child.id, content, "parent", message_id=message_id, preserve_status=True)
        hub.emit(session=child, force=True)
