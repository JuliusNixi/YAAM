"""AGY's native, per-request MCP identity (observed in CLI 1.2.12).

The MCP request envelope carries conversation_id and parent_conversation_id.
They are read from the SDK request context, never from model tool arguments.
No hook rewrite or shared mutable current-caller slot is used.
"""
import asyncio
from contextlib import contextmanager
import json
import os
import re
import time

from engine.native_mcp_routing import NativeMCPRouter, URL_ENV, TOKEN_ENV, HOOK_FIELD, _request, tool_identity

MODE_ENV = "YAAM_NATIVE_MCP_METADATA_PROVIDER"
CONVERSATION = "antigravity.google/conversation_id"
PARENT = "antigravity.google/parent_conversation_id"
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")


def _hook_call(event):
    from engine.file_access_hook import parse, Call
    outer = parse("antigravity", event)
    if outer.tool != "call_mcp_tool":
        return outer
    args = outer.arguments
    server, tool = args.get("ServerName"), args.get("ToolName")
    if not isinstance(server, str) or not isinstance(tool, str):
        return outer
    value = args.get("Arguments")
    if isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, dict):
        raise ValueError("Antigravity MCP arguments must be an object.")
    return Call(server + "__" + tool, value, outer.cwd)


def request_metadata(context):
    """Extract only transport-owned values from the actual MCP request context."""
    try:
        metadata = context.request_context.meta
    except (AttributeError, ValueError):
        raise ValueError("Antigravity MCP calls require native request metadata.") from None
    if hasattr(metadata, "model_dump"):
        metadata = metadata.model_dump(by_alias=True)
    if not isinstance(metadata, dict):
        raise ValueError("Antigravity MCP calls require native request metadata.")
    result = {key: metadata[key] for key in (CONVERSATION, PARENT, "progressToken") if key in metadata}
    # MCP SDK 2 validates reserved metadata into Python field names, while
    # preserving provider extension names literally.
    if "progress_token" in metadata:
        if "progressToken" in result and result["progressToken"] != metadata["progress_token"]:
            raise ValueError("Ambiguous Antigravity MCP progress metadata.")
        result["progressToken"] = metadata["progress_token"]
    return result


class AntigravityMCPRouter(NativeMCPRouter):
    def __init__(self, scope):
        super().__init__(scope, "antigravity")
        self.metadata_calls = {}

    def env(self):
        return {**super().env(), MODE_ENV: "antigravity"}

    def _root_id(self):
        scope = self.live.snapshot() if self.live else self.scope
        return ((self.launch_state or {}).get("native_parent_agent_id") or scope.get("native_parent_agent_id"))

    def authorize(self, provider, event):
        """Admit a hooked system call; identity is checked again at actual MCP dispatch."""
        from engine.file_access_hook import decide
        if provider != "antigravity" or not isinstance(event, dict):
            raise ValueError("Unsupported Antigravity hook transport.")
        identity = event.get("conversationId")
        if not self._root_id() or not isinstance(identity, str) or not _UUID.fullmatch(identity):
            raise ValueError("Antigravity hook has no bound native identity.")
        if any(event.get(key) not in (None, identity) for key in ("agent_id", "agentId", "subagent_id")):
            raise ValueError("Ambiguous Antigravity hook caller.")
        call = _hook_call(event)
        if not tool_identity(call.tool):
            raise ValueError("This is not a routed YAAM MCP tool.")
        deadline = time.monotonic() + 2
        while True:
            try:
                scope = self._scope({"agent_id": identity})
                break
            except ValueError as error:
                if str(error) != "The native child has no isolated creation snapshot yet." or time.monotonic() >= deadline:
                    raise
                # The native spawn returns concurrently with its child. Wait
                # only for the host's exact snapshot, never infer one from args.
                time.sleep(.02)
        reason, _ = decide(scope, call)
        if reason:
            raise ValueError(reason)
        return {"authorized": True}

    def redeem(self, server, tool, arguments, ticket):
        # /redeem is authenticated with the private server credential by the
        # existing HTTP handler. Here ticket is the transport metadata object.
        if not isinstance(arguments, dict) or not isinstance(ticket, dict):
            raise ValueError("Antigravity native MCP metadata is required.")
        identity, parent = ticket.get(CONVERSATION), ticket.get(PARENT)
        progress = ticket.get("progressToken")
        if (not isinstance(identity, str) or not _UUID.fullmatch(identity)
                or not isinstance(progress, str) or not 1 <= len(progress) <= 256):
            raise ValueError("Invalid Antigravity MCP caller metadata.")
        root_id = self._root_id()
        if not root_id:
            raise ValueError("Antigravity MCP cannot route before the native parent init.")
        if identity == root_id:
            if parent is not None:
                raise ValueError("The Antigravity root caller unexpectedly has a parent.")
        elif parent != root_id:
            raise ValueError("The Antigravity MCP caller is not a direct child of this native parent.")
        target = tool_identity(server + "__" + tool)
        if target is None:
            raise ValueError("This is not a routed YAAM MCP tool.")
        child_scope = self._scope({"agent_id": identity})
        from engine.file_access_hook import Call, decide
        reason, _ = decide(child_scope, Call(server + "__" + tool, arguments, child_scope["root"]))
        if reason:
            raise ValueError(reason)
        # One provider-generated progress token identifies the native tool
        # invocation. Keep concurrent callers separate and reject replay.
        key = (identity, server.lower(), progress)
        now = time.monotonic()
        with self.lock:
            self.metadata_calls = {k: expiry for k, expiry in self.metadata_calls.items() if expiry > now}
            if key in self.metadata_calls:
                raise ValueError("The Antigravity MCP invocation was already consumed.")
            if len(self.metadata_calls) >= 10000:
                raise ValueError("Too many recent Antigravity MCP invocations.")
            self.metadata_calls[key] = now + 86400
        return self._dispatch_verified(child_scope, server, tool, arguments)


@contextmanager
def routing_scope(scope):
    if not scope or not scope.get("enforce_native_subagent_scope"):
        yield None
        return
    router = AntigravityMCPRouter(scope)
    try:
        from engine.chat_isolation import hook_mcp_routing
        with hook_mcp_routing(router.hook_config()):
            yield router
    finally:
        router.close()


def authorize_from_hook(scope, event):
    config = scope.get(HOOK_FIELD)
    if not config or not tool_identity(_hook_call(event).tool):
        return None
    result = _request(config["url"], config["token"], "/authorize", {"provider": "antigravity", "event": event})
    if result.get("authorized") is not True:
        raise ValueError("Antigravity MCP hook admission was not acknowledged.")
    # This is a documented native hook decision, not an input rewrite. The
    # server still requires independent transport identity for the actual call.
    return {"decision": "allow"}


def guard_server(server, *, format_result=None, routing_env=None):
    """Guard native AGY metadata before tool argument validation."""
    env = os.environ if routing_env is None else routing_env
    url, token = env.get(URL_ENV), env.get(TOKEN_ENV)
    if not url or not token:
        raise ValueError("Antigravity MCP metadata routing is not configured.")
    original = server.call_tool

    async def call(name, arguments, context=None):
        from mcp_types import CallToolResult, TextContent
        try:
            arguments = dict(arguments or {})
            metadata = request_metadata(context)
            response = await asyncio.to_thread(_request, url, token, "/redeem", {
                "server": server.name, "tool": name, "arguments": arguments, "ticket": metadata})
            if response.get("parent") is True:
                return await original(name, arguments, context)
            result = response["result"]
            if format_result is not None:
                return format_result(name, result)
            return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=False))],
                                  structured_content=result)
        except (OSError, ValueError, KeyError, TypeError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)

    server.call_tool = call
    return server
