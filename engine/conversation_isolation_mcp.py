"""Mandatory conversation scope MCP, owned by the Python engine.

The host derives a chat's grants (engine.chat_scope, engine.chat_access) and a
hook checks the model's tool calls against them (engine.file_access_hook).
This module owns the file-access rules every provider receives in its prompt.
Its server describes the current grants, reads granted paths and asks the
user for more access; only the user's answer in the chat can widen a grant.
"""
import asyncio
import copy
from datetime import datetime
import json
import math
import os
from pathlib import Path
import time

from engine.scope_transport import SCOPE_ENV, load_scope_environment, scope_environment

SERVER = "YAAM_conversation_isolation_sys"
TOOLS = ("get_current_time", "wait_seconds", "get_conversation_scope", "read_authorized_file",
         "request_file_access", "read_quote")
TIME_HINT = (
    "[YAAM time tools] Every chat, including native children, has get_current_time and wait_seconds "
    "on YAAM_conversation_isolation_sys. Use these for date/time and a requested delay. "
    "wait_seconds waits in the foreground and returns actual elapsed time only after the wait ends; "
    "it never schedules background work. A child must call both tools itself and await the terminal "
    "wait result before reporting the updated time. These tools require no shell permission. "
    "A denied tool, a launched background command or an empty wait is not completed work."
    " When the user requests writing a date, then waiting, then writing an updated date, "
    "the child must print the first returned date in ordinary chat text immediately BEFORE "
    "calling wait_seconds; a tool result alone or a retrospective final summary does not fulfill "
    "that first writing step. Print the second returned date after the wait. Do not create files "
    "for this chat output unless the user requests a file."
)
# The complete file-access rules, prepended to every chat prompt for every
# provider, model and effort. The paths of this chat follow them.
FILE_RULES = (
    "[YAAM file access] Mandatory for every provider and model, on top of the permission mode the user selected.\n"
    "- Run commands, scripts and programs under that mode. Programs may load their own dependencies. "
    "File operations you perform through code follow the same grants as direct file tools.\n"
    "- Read this chat's folder and granted originals. Attachments and typed paths grant recursive reads. "
    "@file expands to its original path in this chat. Other history chats need @name:read. "
    "Paths supplied by models or tools grant nothing.\n"
    "- A broad folder grant excludes kb, codebase and other chats. Use KB items selected with + and "
    "explicitly cited or attached KB/codebase paths. Writing there requires in-place consent for the selection.\n"
    "- Read originals directly. Before editing an existing attachment, automatically copy it to your tmp "
    "and edit the copy unless the user authorized that original in place. Save final files in output and "
    "working files in tmp (TMPDIR). Both belong to this chat.\n"
    "- You can add files inside attached or typed folders and move files under the same name between "
    "writable folders. Only your output and tmp accept new files in the chat archive. Renaming, replacing "
    "a destination during a move, or deleting requires delete permission, except for your own temporary "
    "files in tmp. A move across a grant boundary needs access to both endpoints.\n"
    "- Grants persist across messages until revoked. For a granted path unavailable to a CLI tool, "
    "use read_authorized_file."
)
HINT = FILE_RULES + (
    "\n- For missing access, call request_file_access with paths and a brief reason. Use create for folder "
    "access like an attachment, read for read-only access, write for in-place edits, or delete for renaming/deletion. "
    "For an explicitly authorized in-place edit, pass the user's whole sentence as user_quote. "
    "YAAM registers existing write consent without a popup and asks only for missing permissions."
)


def child_instructions():
    from engine.subagent_scope import CHILD_RULES
    from engine.references_mcp import HINT as references_hint
    return FILE_RULES + "\n" + CHILD_RULES + "\n" + references_hint


def scope_snapshot(scope):
    """Return only the host's existing grants, without inspecting any files."""
    root = Path(scope["root"])
    from engine.project_layout import chat_file
    transcripts = {str(chat_file(root, identity)) for identity in scope["read_chat_ids"]}
    return {
        "rules": child_instructions() if scope.get("subagent_parent_chat_id") else HINT,
        "chatId": scope["chat_id"],
        "chatFolder": str(Path(scope["output_dir"]).parent),
        "readableConversationFiles": sorted(transcripts.intersection(scope["read_paths"])),
        "readableReferences": sorted(set(scope["read_paths"]) - transcripts),
        "attachmentFiles": list(scope.get("attachment_paths", [])),
        "attachmentDirectories": list(scope.get("attachment_dirs", [])),
        "knowledgeBaseFiles": list(scope.get("knowledge_base_paths", [])),
        "knowledgeBaseDirectories": list(scope.get("knowledge_base_dirs", [])),
        "outputDirectory": scope["output_dir"],
        "temporaryDirectory": scope["temp_dir"],
        "mediaCacheDirectory": scope["media_dir"],
        "externalFiles": list(scope.get("external_files", [])),
        "externalDirectories": list(scope.get("external_dirs", [])),
        "readableHomeFolders": list(scope.get("external_read_dirs", [])),
        "writeDirectories": [p for p in scope["write_dirs"] if p in (scope["output_dir"], scope["temp_dir"])],
        "approvedRequests": [dict(item) for item in scope.get("approved", []) if isinstance(item, dict)],
        "messageChatIds": list(scope.get("message_chat_ids", [])),
        "attachmentsRequireTag": False,
        "otherUserHistoryChatsRequireExplicitUserTag": True,
        "explicitUserTagRequirementAppliesTo": "otherUserCreatedHistoryChats",
        "ownSubagentCommunicationRequiresTag": False,
        "ownSubagentCommunicationRequiresKnownContact": False,
        "transitiveAccess": False,
        **({"subagentParentChatId": scope["subagent_parent_chat_id"]}
           if scope.get("subagent_parent_chat_id") else {}),
        **({"subagentContinuationChatIds": list(scope["subagent_continuation_chat_ids"])}
           if scope.get("subagent_continuation_chat_ids") else {}),
    }


def instructions(scope):
    """The file-access rules, then this chat's folders and the user's grants."""
    data = scope_snapshot(scope)
    lines = [data["rules"], TIME_HINT, "Chat: " + data["chatId"], "Chat folder: " + data["chatFolder"],
             "Output folder: " + data["outputDirectory"], "Tmp folder: " + data["temporaryDirectory"],
             "Media cache folder: " + data["mediaCacheDirectory"]]

    def add(label, values):
        if values:
            lines.append(label + ": " + json.dumps(values, ensure_ascii=False))

    add("Attached files", data["attachmentFiles"])
    add("Attached folders", data["attachmentDirectories"])
    add("Typed files", data["externalFiles"])
    add("Typed folders", data["externalDirectories"])
    add("Folders named by the user (read only)", data["readableHomeFolders"])
    add("Knowledge-base files (+)", data["knowledgeBaseFiles"])
    add("Knowledge-base folders (+)", data["knowledgeBaseDirectories"])
    own = str(Path(data["chatFolder"]) / (data["chatId"] + ".json"))
    add("Tagged chats (read only)", [path for path in data["readableConversationFiles"] if path != own])
    if data.get("subagentParentChatId"):
        lines.append("This chat continues a subagent of chat " + data["subagentParentChatId"]
                     + ": only the inherited creation snapshot and explicit later grants are available.")
    add("Readable subagent continuations of this chat", data.get("subagentContinuationChatIds"))
    add("Approved requests", [item["path"] + " (" + item["access"] + ")" for item in data["approvedRequests"]
                              if isinstance(item.get("path"), str) and isinstance(item.get("access"), str)])
    return "\n".join(lines)


def prompt_with_chat_scope(prompt, scope):
    return instructions(scope) + "\n\n" + prompt if scope else prompt


def server_spec(scope, *, scope_env=None):
    from engine.paths import ENGINE_ROOT, engine_python
    from engine.live_scope import live_scope_env
    return {
        "command": engine_python(), "args": ["-m", "engine.conversation_isolation_mcp"],
        "env": {"PYTHONPATH": str(ENGINE_ROOT), "PYTHONUNBUFFERED": "1",
                **(scope_environment(scope) if scope_env is None else scope_env), **live_scope_env()},
    }


def create_server(scope=None):
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent, ToolAnnotations
    # Require an explicit host snapshot. Never discover a chat from cwd/files.
    scope = copy.deepcopy(scope if scope is not None else load_scope_environment(required=True))
    snapshot = scope_snapshot(scope)
    from engine.live_scope import URL_ENV, request_live_scope, read_selected_path
    live = bool(os.environ.get(URL_ENV))
    # The rules themselves are in every prompt ([YAAM file access]); repeating
    # them here would only duplicate them in providers that show both.
    server = MCPServer(SERVER, instructions=(
        "Mandatory file-access rules of this chat: see [YAAM file access] in the prompt. "
        "get_conversation_scope returns them with the current grants; read_authorized_file reads a granted "
        "path; request_file_access asks the user for more access. "
        "get_current_time reads the local clock; wait_seconds performs a foreground delay without shell access."))

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False,
                                             idempotent_hint=False, open_world_hint=False))
    def get_current_time() -> CallToolResult:
        """Return the current local date and time, UTC offset and Unix timestamp.

        Safe for native children: no shell, files, other chats or permissions.
        """
        now = datetime.now().astimezone()
        result = {"datetime": now.isoformat(), "timezone": now.tzname(), "unixSeconds": now.timestamp()}
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result))],
                              structured_content=result)

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False,
                                             idempotent_hint=False, open_world_hint=False))
    async def wait_seconds(seconds: float) -> CallToolResult:
        """Wait in the foreground for 0 to 600 seconds and return the actual elapsed time.

        Await this tool's terminal result before continuing. Cancellation aborts
        the delay; it never returns a successful receipt or leaves background work.
        A requested 60-second wait should be one call with seconds=60.
        """
        if not math.isfinite(seconds) or seconds < 0 or seconds > 600:
            return CallToolResult(content=[TextContent(type="text", text="seconds must be finite and between 0 and 600.")],
                                  is_error=True)
        started = datetime.now().astimezone().isoformat()
        origin = time.monotonic()
        # A monotonic deadline tolerates wall-clock adjustments and early wakeups.
        remaining = seconds
        while remaining > 0:
            await asyncio.sleep(remaining)
            remaining = seconds - (time.monotonic() - origin)
        result = {"requestedSeconds": seconds, "elapsedSeconds": time.monotonic() - origin,
                  "startedAt": started, "finishedAt": datetime.now().astimezone().isoformat(), "completed": True}
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result))],
                              structured_content=result)

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False,
                                             idempotent_hint=True, open_world_hint=False))
    def get_conversation_scope() -> CallToolResult:
        """Return this chat's file-access rules, folders and current grants.

        Read-only: it cannot read files, discover other chats or grant access.
        """
        result = scope_snapshot(request_live_scope()) if live else copy.deepcopy(snapshot)
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=False))],
                              structured_content=result)

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False,
                                             idempotent_hint=True, open_world_hint=False))
    def read_authorized_file(path: str, offset: int = 0, limit: int = 65536) -> CallToolResult:
        """Read a granted file or folder at its original path when a tool of the CLI cannot open it.

        Returns up to 64 KiB (UTF-8 text or base64) with nextOffset, or up to
        200 folder entries. It cannot authorize other paths.
        """
        try:
            payload = {"path": path, "offset": offset, "limit": limit}
            result = request_live_scope("/read", payload) if live else read_selected_path(scope, **payload)
            return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=False))],
                                  structured_content=result)
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False,
                                             idempotent_hint=False, open_world_hint=False))
    def request_file_access(paths: list[str], access: str = "read", reason: str = "",
                            user_quote: str = "") -> CallToolResult:
        """Request read, create (read/add in a folder), write (create/edit) or delete (also rename/move).

        Folder grants cover descendants. For in-place consent already given in chat, include the
        user's whole sentence as user_quote. The host checks prior grants and written consent
        before offering a confirmation card for the remaining paths.
        """
        try:
            if not live:
                raise ValueError("The user cannot be asked from here.")
            result = request_live_scope("/request", {"paths": paths, "access": access, "reason": reason,
                                                     "user_quote": user_quote})
            granted = ", ".join(result.get("paths", []))
            if result.get("message"):
                text = result["message"]
            elif result.get("alreadyGranted"):
                text = "This chat already has " + access + " access to: " + granted + ". No confirmation is needed."
            elif result.get("declared"):
                text = ("The user's words allow this: " + access + " access to " + granted
                        + " is granted for the whole chat.")
            elif result.get("granted"):
                text = "The user approved " + access + " access to: " + granted + "."
            else:
                text = "The user did not approve this access. Do not access these paths."
            return CallToolResult(content=[TextContent(type="text", text=text)], structured_content=result)
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False,
                                             idempotent_hint=True, open_world_hint=False))
    def read_quote(ref: dict, offset: int = 0, limit: int = 8000) -> CallToolResult:
        """Read one authorized linked quote, up to 8000 UTF-16 characters.

        Pass the exact quotes descriptor from the current message or history.
        Follow nextOffset until null. Missing/deleted/changed sources fail.
        A transferred quote permits only that excerpt, not the source chat.
        """
        try:
            from engine.chat_quotes import read_quote as read
            payload = {"ref": ref, "offset": offset, "limit": limit}
            result = request_live_scope("/quote", payload) if live else read(scope, **payload)
            return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=True))],
                                  structured_content=result)
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)

    from engine.native_mcp_routing import guard_server
    return guard_server(server)


if __name__ == "__main__":
    create_server().run()
