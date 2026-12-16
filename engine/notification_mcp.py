"""Mandatory notifications MCP, using the host's existing notification service.

The authenticated request/reply transport is shared with chat management; the
notification bridge exposes only send_notification and binds identity itself.
"""
import contextvars
import json
import os
from contextlib import contextmanager
from engine.manage_chat_mcp import ManageBridge, _bridge_request

SERVER = "YAAM_notifications_sys"
URL_ENV = "YAAM_NOTIFICATIONS_URL"
TOKEN_ENV = "YAAM_NOTIFICATIONS_TOKEN"
TOOLS = ("send_notification",)
HINT = (
    "[YAAM notifications] YAAM_notifications_sys is a mandatory system MCP available to every model. "
    "Use send_notification(body) when the user asks for a notification or when a significant event "
    "during ongoing work needs their attention. Write a concise message in the user's language. "
    "The host uses this chat's title and opens this chat when clicked. Notifications follow the user's "
    "Always / Only in background / Never setting and OS permissions. Inspect shown and reason in the "
    "result; do not claim a notification was displayed when shown is false. Normal final responses "
    "and requests for intervention already notify automatically: do not duplicate those notifications."
)
_current = contextvars.ContextVar("YAAM_notifications", default=None)


def validate_body(body):
    if not isinstance(body, str) or not body.strip() or len(body) > 2000 or "\0" in body:
        raise ValueError("Provide non-empty notification text of at most 2000 characters.")
    return body.strip()


class NotificationBridge(ManageBridge):
    def spec(self):
        from engine.paths import ENGINE_ROOT, engine_python
        return {"command": engine_python(), "args": ["-m", "engine.notification_mcp"],
                "env": {"PYTHONPATH": str(ENGINE_ROOT), "PYTHONUNBUFFERED": "1",
                        URL_ENV: f"http://127.0.0.1:{self.server.server_port}/manage", TOKEN_ENV: self.token}}

    def apply(self, action, data, scope=None):
        if action != "send_notification":
            raise ValueError("Unknown notification action.")
        body = validate_body(data.get("body"))
        if scope is None:
            scope, _ = self.context()
        if scope.get("chat_id") != self.chat_id and scope.get("subagent_parent_chat_id") != self.chat_id:
            raise ValueError("The notifying conversation changed.")
        chat_id = scope.get("subagent_parent_chat_id") or self.chat_id
        return self.on_request("__notify_chat", {"body": body, "actor_chat_id": chat_id,
                                                 "actor_project_root": scope.get("root", "")})


@contextmanager
def notification_scope(chat_id, on_request):
    existing = _current.get()
    if existing is not None:
        yield existing
        return
    bridge = NotificationBridge(chat_id, on_request)
    token = _current.set(bridge)
    try:
        yield bridge
    finally:
        _current.reset(token)
        bridge.close()


def current_bridge():
    return _current.get()


def create_server():
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent, ToolAnnotations
    server = MCPServer(SERVER, instructions=HINT)

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False,
                                             idempotent_hint=False, open_world_hint=False))
    def send_notification(body: str) -> CallToolResult:
        """Send a system notification associated with this chat. The host supplies its title.

        Args:
            body: Concise message for the user, at most 2000 characters.
        """
        try:
            result = _bridge_request(os.environ.get(URL_ENV, ""), os.environ.get(TOKEN_ENV, ""),
                                     {"action": "send_notification", "body": validate_body(body)})
            return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=False))],
                                  structured_content=result, is_error=result.get("ok") is False)
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
    from engine.native_mcp_routing import guard_server
    return guard_server(server)


if __name__ == "__main__":
    create_server().run()
