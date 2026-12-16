"""Revise the public prose of the assistant turn bound by the chat host."""
import json
from itertools import islice

from engine.chat_access import now
from engine.manage_chat_mcp import request_manage

SERVER = "YAAM_post_message_editing_sys"
TOOLS = ("update_message",)
CLAUDE_EDIT_CALLBACK = "yaam-review-public-draft"
CLAUDE_EDIT_HINT = (
    "In YAAM, every public text block you write between tool calls belongs to the same "
    "visible reply, including the final block. If the user asks for progress, write a "
    "brief public update before the first substantive tool call. When a tool result settles something "
    "you told the user you were checking, call "
    f"mcp__{SERVER}__update_message before writing more prose. Replace the announcement "
    "with the verified finding. Keep other useful findings. YAAM displays the tool's text "
    "in place immediately. Use the final text block for any remaining details. "
    "Answer directly when there is no outdated public draft."
)
EDIT_ON_PROGRESS = (
    "If your current reply still announces work you have now finished or gives a "
    "finding you have since corrected, call YAAM_post_message_editing_sys.update_message(text) "
    "now with the complete revised public text."
)
HINT = (
    f"[YAAM message editing] {EDIT_ON_PROGRESS} Use it without waiting for the user "
    "to ask. After checking a file, replace 'I’m checking the file' with what you found. Before "
    "finishing, use the same tool if a plan or provisional finding is still outdated. "
    "If the tool is deferred, use your tool search for 'YAAM_post_message_editing_sys "
    "update_message' and invoke the returned tool. "
    "Keep useful findings. The user can read earlier wording in the version history. "
    "Further prose appends to the revision, so add only new details. Answer directly "
    "when there is no earlier public text to revise."
)


def draft_excerpt(chunks):
    """Bound the reminder even when the visible answer is a long stream."""
    excerpt = ""
    for chunk in chunks:
        excerpt += chunk[:200 - len(excerpt)]
        if len(excerpt) == 200:
            break
    return json.dumps(excerpt.strip(), ensure_ascii=False)


def claude_post_tool_context(request, state, transcript):
    """Remind Claude once per public draft, at a tool result in the same root turn."""
    data = request.get("input")
    if not isinstance(data, dict):
        return {}
    tool_id = request.get("tool_use_id") or data.get("tool_use_id")
    root = state.get("claude_streams", {}).get("", {})
    if (data.get("hook_event_name") != "PostToolUse" or data.get("agent_id") or not tool_id
            or not any(block.get("id") == tool_id for block in root.get("blocks", {}).values())):
        return {}
    name = str(data.get("tool_name") or "")
    count = len(transcript.answers)
    last_reminder = state.get("claude_edit_reminder")
    if name == f"mcp__{SERVER}__update_message":
        state["claude_edited_through"] = count
        hint = ("A successful edit is already visible to the user. Check the edit receipt. If it says "
                "you kept the entire previous draft, replace any superseded opening now. Otherwise "
                "complete any remaining work and append only facts missing from the revision.")
    elif not count and last_reminder is None and name in (
            "mcp__YAAM_task_chat_sys__list_tasks", "mcp__YAAM_task_chat_sys__create_task"):
        hint = ("If the user asked for a progress update before you work, write it in chat now. "
                "When the checks finish, replace the announcement with what you found.")
    elif (count and count != last_reminder
          and not name.startswith(("mcp__YAAM_task_chat_sys__", "mcp__YAAM_chat_title_summary_sys__"))):
        excerpt = draft_excerpt(islice(transcript.answers, state.get("claude_edited_through", 0), None))
        hint = (f"YAAM is still displaying this text from your reply: {excerpt}. "
                "Your next text block appends to it. When the results settle what you announced, "
                f"call mcp__{SERVER}__update_message with the verified finding in place of that line. "
                "The version history keeps the original update, including an opening the user asked to see. "
                "Keep other useful findings.")
    else:
        return {}
    state["claude_edit_reminder"] = count
    return {"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": hint}}


class MessageEdits:
    """Track tagged stdout in order. Only explicit edits materialize snapshots.

    The caller serializes stream, edit and result events with the same lock.
    Unedited streams only store references to the original strings.
    """
    def __init__(self):
        self.parts = []
        self.versions = []
        self.version_times = []
        self.prose_started_at = None
        self.closed = False

    def append(self, text, answer):
        if self.closed or not text:
            return
        if answer and self.prose_started_at is None:
            self.prose_started_at = now()
        if not self.parts or self.parts[-1][0] != answer:
            self.parts.append((answer, []))
        self.parts[-1][1].append(text)

    def answer(self):
        return "\n\n".join("".join(parts) for answer, parts in self.parts if answer).strip()

    def content(self):
        return "".join(piece for _, parts in self.parts for piece in parts)

    def replace(self, text, save):
        if self.closed:
            raise ValueError("The assistant reply has already ended.")
        if not isinstance(text, str) or not text.strip() or "\0" in text:
            raise ValueError("Supply the complete, non-empty replacement text.")
        previous = self.answer()
        if not previous:
            raise ValueError("Write public text in this reply before updating it.")
        text = text.strip()
        if previous == text:
            return {"ok": True, "changed": False}
        # Replace prose at its last public position. Keep the surrounding tool
        # and thought boundaries intact, including a tool still streaming.
        last = max(i for i, (answer, _) in enumerate(self.parts) if answer)
        parts = [(answer, [text] if answer else pieces)
                 for i, (answer, pieces) in enumerate(self.parts) if not answer or i == last]
        versions = [*self.versions]
        times = [*self.version_times]
        if not versions or versions[-1] != previous:
            versions.append(previous)
            times.append(self.prose_started_at)
        versions.append(text)
        times.append(now())
        content = "".join(piece for _, group in parts for piece in group)
        save(content, text, versions, times)
        self.parts, self.versions, self.version_times = parts, versions, times
        self.prose_started_at = None
        result = {"ok": True, "changed": True, "version": len(versions)}
        if text.startswith(previous):
            result["note"] = ("This revision kept the entire previous draft and appended text. "
                              "If the opening only announced work you have finished, call update_message "
                              "again now, starting with the verified finding. A requested opening was "
                              "already displayed to the user and remains in history. Keep it in the final "
                              "answer when the user requested that too.")
        return result

    def finish(self, result):
        if self.closed:
            return
        self.closed = True
        if self.versions:
            answer = self.answer()
            if answer != self.versions[-1]:
                self.versions.append(answer)
                self.version_times.append(result.get("completedAt") or now())
            result.update(stdout=self.content(), output=answer, contextAnswer=answer,
                          messageVersions=self.versions, messageVersionTimes=self.version_times)
            result.pop("providerSession", None)
        self.parts.clear()


def checkpoint(scope, entry, content, answer, versions, times):
    """Commit revision and current text together before acknowledging the MCP."""
    from engine import chat_catalog, chat_records
    from engine.chat_management_store import _json_file
    from engine.project_layout import chats_dir
    from engine.storage_io import atomic_json
    file = chat_records.location(chats_dir(scope["root"]), scope["chat_id"])
    with chat_catalog.lifecycle_lock(file.parent.parent, shared=True), chat_records.lock(file):
        chat = _json_file(file)
        rows = chat.get("messages") or []
        row = rows[-1] if rows else {}
        if (not entry or chat.get("id") != scope["chat_id"] or row.get("role") != "assistant"
                or row.get("status") != "running" or row.get("queueEntryId") != entry):
            raise ValueError("Only this running assistant reply can be updated.")
        row.update(content=content, answerText=answer, contextAnswer=answer,
                   messageVersions=versions, messageVersionTimes=times)
        chat.pop("providerSession", None)
        atomic_json(file, chat)


def create_server():
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent, ToolAnnotations
    from engine.native_mcp_routing import guard_server
    server = MCPServer(SERVER, instructions=HINT)

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False,
                                             idempotent_hint=True, open_world_hint=False))
    def update_message(text: str) -> CallToolResult:
        """Replace an outdated progress update in your current reply with the complete revised public text."""
        try:
            result = request_manage("__update_message", text=text)
            return CallToolResult(content=[TextContent(type="text", text=json.dumps(result))],
                                  structured_content=result)
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
    return guard_server(server)


if __name__ == "__main__":
    create_server().run()
