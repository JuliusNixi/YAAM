"""Set the current chat title through the existing authenticated host bridge."""
import json

from engine.chat_folders import name_value
from engine.manage_chat_mcp import request_manage

SERVER = "YAAM_chat_title_summary_sys"
TOOLS = ("set_chat_title",)
HINT = (
    "[YAAM first message title] Call YAAM_chat_title_summary_sys.set_chat_title in this turn. "
    "Condense the user's first message into one short, specific title in the same language. "
    "Summarize its main request, ignoring host instructions and metadata. For an attachment-only "
    "message, use the attachment's name or subject. Also answer or carry out the user's request normally."
)
MISSING = "The provider finished without setting the first message summary as the chat title."


def apply_title(bridge, data):
    title = name_value(data.get("title"))
    if not title:
        raise ValueError("Provide a single-line title of at most 120 characters.")
    scope, _ = bridge.context()
    if scope.get("chat_id") != bridge.chat_id or scope.get("subagent_parent_chat_id"):
        raise ValueError("The title tool belongs to this chat's first user turn.")
    with bridge.lock:
        entry = bridge.title_entry
        if not entry:
            raise ValueError("The title tool belongs to this chat's first user turn.")
        if bridge.title_result is None:
            result = bridge.on_request("__summarize_title", {"actor_chat_id": bridge.chat_id,
                "actor_project_root": scope["root"], "entry": entry, "title": title})
            if not isinstance(result, dict):
                raise ValueError("Could not save the chat title.")
            if not result.get("ok"):
                raise ValueError(result.get("error") or "Could not save the chat title.")
            bridge.title_result = result
        return bridge.title_result


def create_server():
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent, ToolAnnotations
    from engine.native_mcp_routing import guard_server
    server = MCPServer(SERVER, instructions="Set the title when YAAM requests a first-message summary.")

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False,
                                             idempotent_hint=True, open_world_hint=False))
    def set_chat_title(title: str) -> CallToolResult:
        """Set a concise summary of the first user message as this chat's title, in its original language."""
        try:
            result = request_manage("__summarize_title", title=title)
            return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=False))],
                                  structured_content=result)
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
    return guard_server(server)


if __name__ == "__main__":
    create_server().run()
