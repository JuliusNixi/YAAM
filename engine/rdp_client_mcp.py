"""MCP for the remote desktop shared with the calling chat."""
import base64
import json
import os
from contextlib import contextmanager
from contextvars import ContextVar

from engine.manage_chat_mcp import ManageBridge, _bridge_request
from engine.kb import RDP_MCP, RDP_SERVER as SERVER
from engine.rdp_input import input_events

URL_ENV = "YAAM_RDP_CLIENT_URL"
TOKEN_ENV = "YAAM_RDP_CLIENT_TOKEN"
TOOLS = ("status", "screen", "input", "open_desktop", "connect_desktop", "disconnect")
HINT = (
    "[YAAM remote desktop] open_desktop() opens this chat's live panel and reconnects to its authorized saved desktop if available. "
    "Use connect_desktop with the connection details the user supplied to start an RDP session for the calling chat. "
    "It appears in Connections even when another chat or tab is active. "
    "The user can also authorize a connection in the private form. Never ask for credentials in chat. "
    "Use these MCP tools for authorized desktop actions. panel_open confirms the panel is visible. "
    "Read status() for the current state and last session error. On RDP_BUSY, check status; "
    "disconnect a failed session before retrying connect_desktop. Use screen() to read Windows error dialogs. "
    "disconnect() revokes only the calling chat's session. screen returns a PNG and its original dimensions. "
    "input accepts 1 to 64 ordered actions, up to 8 keys per chord, 1024 characters per text action "
    "and 4096 physical events per batch. Pointer coordinates are zero-based pixels "
    "of the original screenshot, measured from its top-left corner."
)
MAX_SCREEN_JSON = 64 * 1024 * 1024
_current = ContextVar("YAAM_rdp_client", default=None)


def validate_fields(tool, fields):
    if tool not in TOOLS:
        raise ValueError("Unknown RDP operation.")
    if tool == "connect_desktop":
        required = {"host", "username", "password"}
        if not required.issubset(fields) or set(fields) - required - {"port", "domain", "certificateSha256"}:
            raise ValueError("Unexpected or missing RDP connection fields.")
        from engine.rdp_service import _connection
        _connection(**fields)
        return
    if set(fields) != ({"actions"} if tool == "input" else set()):
        raise ValueError("Unexpected or missing RDP arguments.")


def validate_actions(actions):
    # The worker rechecks against the connected desktop's actual dimensions.
    # At this boundary only the RDP pointer's 16-bit range is known.
    input_events(actions, 1 << 16, 1 << 16)
    allowed = {"move": {"type", "x", "y", "button"}, "click": {"type", "x", "y", "button"},
               "keys": {"type", "keys"}, "text": {"type", "text"}}
    for index, action in enumerate(actions, start=1):
        if action["type"] not in allowed or set(action) - allowed[action["type"]]:
            raise ValueError(f"Unsupported action or fields in RDP action {index}.")


class RdpBridge(ManageBridge):
    def __init__(self, scope, on_request):
        self.project_root = scope["root"]
        super().__init__(scope["chat_id"], on_request)

    def spec(self, *, routed):
        from engine.paths import ENGINE_ROOT, engine_python
        env = {"PYTHONPATH": str(ENGINE_ROOT), "PYTHONUNBUFFERED": "1"}
        if not routed:
            env.update({URL_ENV: f"http://127.0.0.1:{self.server.server_port}/manage", TOKEN_ENV: self.token})
        return {"command": engine_python(), "args": ["-m", "engine.rdp_client_mcp"], "env": env}

    def apply(self, action, data, scope=None):
        fields = dict(data)
        if scope is None:
            fields.pop("action", None)  # Loopback envelope, consumed by ManageBridge.
            scope, _ = self.context()
            if scope.get("chat_id") != self.chat_id:
                raise ValueError("The RDP conversation changed.")
        elif not scope.get("native_mcp_authenticated") or (
                scope.get("chat_id") != self.chat_id and scope.get("subagent_parent_chat_id") != self.chat_id):
            raise ValueError("The RDP caller does not belong to this chat.")
        if not scope.get("chat_id") or not self.project_root or scope.get("root") != self.project_root:
            raise ValueError("The RDP session requires a verified chat and project.")
        if RDP_MCP not in scope.get("mcp_servers", []):
            raise ValueError("The RDP client is not selected for this chat.")
        validate_fields(action, fields)
        if action == "connect_desktop":
            fields.setdefault("port", 3389)
        if action == "input":
            validate_actions(fields["actions"])
        op = "open" if action == "open_desktop" else action
        reply = self.on_request("__rdp_client", {
            "actor_chat_id": scope["chat_id"], "actor_project_root": self.project_root, "op": op, **fields,
        })
        # Project the desktop's public wire contract before either MCP transport
        # serializes it. Replies never include connection settings.
        if not isinstance(reply, dict) or type(reply.get("ok")) is not bool:
            raise ValueError("Invalid RDP response from the desktop.")
        public = {"ok": reply["ok"]}
        last = reply.get("lastError")
        if op == "status" and isinstance(last, dict):
            public["lastError"] = {key: last[key] for key in ("operation", "errorCode", "error")
                                   if isinstance(last.get(key), str)}
        if op == "status" and type(reply.get("connected")) is bool:
            public["connected"] = reply["connected"]
        for key in ("state", "errorCode", "error"):
            if isinstance(reply.get(key), str):
                public[key] = reply[key]
        for key in ("width", "height"):
            if type(reply.get(key)) is int:
                public[key] = reply[key]
        if op == "screen" and reply["ok"]:
            public.update(mimeType=reply.get("mimeType"), data=reply.get("data"))
        return public


@contextmanager
def rdp_scope(scope, on_request):
    bridge = RdpBridge(scope, on_request)
    token = _current.set(bridge)
    try:
        yield bridge
    finally:
        _current.reset(token)
        bridge.close()


def current_bridge():
    return _current.get()


def tool_result(operation, result):
    from mcp_types import CallToolResult, ImageContent, TextContent
    if not isinstance(result, dict):
        raise ValueError("Invalid RDP response from the desktop.")
    if operation != "screen" or result.get("ok") is False:
        result = {key: value for key, value in result.items() if key != "data"}
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=False))],
                              structured_content=result, is_error=result.get("ok") is False)

    width, height, data = (result.get(key) for key in ("width", "height", "data"))
    if (result.get("ok") is not True or result.get("mimeType") != "image/png" or
            any(type(n) is not int or n < 1 for n in (width, height)) or
            not isinstance(data, str) or len(data) > MAX_SCREEN_JSON):
        raise ValueError("Invalid RDP screenshot metadata.")
    png = base64.b64decode(data, validate=True)
    if (not png.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
            or int.from_bytes(png[16:20], "big") != width or int.from_bytes(png[20:24], "big") != height):
        raise ValueError("RDP screenshot and dimensions do not match.")
    return CallToolResult(content=[
        TextContent(type="text", text=f"Original desktop: {width} × {height} pixels."),
        ImageContent(type="image", mime_type="image/png", data=data),
    ], structured_content={"ok": True, "width": width, "height": height, "mimeType": "image/png"})


def create_server():
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent, ToolAnnotations
    from engine.native_mcp_routing import guard_server

    class RdpServer(MCPServer):
        async def call_tool(self, name, arguments, context=None):
            # The SDK otherwise discards unknown arguments before the tool runs.
            try:
                validate_fields(name, arguments or {})
            except ValueError as error:
                return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
            return await super().call_tool(name, arguments, context)

    server = RdpServer(SERVER, instructions=HINT)
    read = ToolAnnotations(read_only_hint=True, destructive_hint=False, open_world_hint=False)

    def call(operation, **fields):
        try:
            result = _bridge_request(os.environ.get(URL_ENV, ""), os.environ.get(TOKEN_ENV, ""),
                                     {"action": operation, **fields},
                                     response_limit=MAX_SCREEN_JSON if operation == "screen" else 1024 * 1024)
            return tool_result(operation, result)
        except (ValueError, OSError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)

    @server.tool(annotations=read)
    def status() -> CallToolResult:
        """Read this chat's connection state and the last failed session operation, with its public error code and message."""
        return call("status")

    @server.tool(annotations=read)
    def screen() -> CallToolResult:
        """Capture this chat's remote desktop as a PNG image at its original pixel dimensions."""
        return call("screen")

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, idempotent_hint=False, open_world_hint=True))
    def input(actions: list[dict]) -> CallToolResult:
        """Send 1 to 64 ordered actions to this chat's remote desktop in one call.

        Args:
            actions: Objects such as {"type":"move","x":10,"y":20}, {"type":"click","x":10,"y":20,"button":"right"},
                {"type":"keys","keys":["CTRL","A"]} or {"type":"text","text":"Hello"}. Use original screenshot
                pixel coordinates from the top left (0,0). The optional button is left or right.
                Maximum 8 keys per chord, 1024 characters per text action and 4096 physical events per batch.
        """
        return call("input", actions=actions)

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False, open_world_hint=False))
    def open_desktop() -> CallToolResult:
        """Open this chat's live panel and reconnect if the user authorized a saved connection.

        A successful panel_open reply means the panel is visible. Query status to check the connection.
        """
        return call("open_desktop")

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=False, open_world_hint=True))
    def connect_desktop(host: str, username: str, password: str, port: int = 3389,
                        domain: str = "", certificateSha256: str = "") -> CallToolResult:
        """Start a one-time RDP login and add the calling chat's session to Connections.

        Use the supplied account and optional verified SHA-256 certificate fingerprint, even in a background chat.
        The panel opens automatically when this chat is visible and can also be opened from Connections.
        A connecting reply means login has started. Check status before screen or input.
        """
        return call("connect_desktop", host=host, username=username, password=password, port=port,
                    domain=domain, certificateSha256=certificateSha256)

    @server.tool(annotations=ToolAnnotations(read_only_hint=False, destructive_hint=True,
                                             idempotent_hint=True, open_world_hint=False))
    def disconnect() -> CallToolResult:
        """Disconnect and revoke this chat's RDP session. Other chats keep their sessions."""
        return call("disconnect")

    return guard_server(server, format_result=tool_result)


if __name__ == "__main__":
    create_server().run()
