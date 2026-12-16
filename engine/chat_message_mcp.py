"""Per-turn MCP capability for durable messages to already known YAAM chats.

The CLI owns this server's stdio. Delivery uses the private authenticated host
bridge, never transcript markers, files or model-supplied source identities.
"""

import hashlib
import hmac
import json
import os
import re
import sys
from pathlib import Path
import urllib.error
import urllib.parse
import urllib.request

from engine.subagent_communication import HINT as SUBAGENT_COMMUNICATION_HINT

SERVER = "YAAM_send_chat_message_sys"
TOOLS = ("send_chat_message",)
URL_ENV = "YAAM_CHAT_MESSAGE_URL"
TOKEN_ENV = "YAAM_CHAT_MESSAGE_TOKEN"
TARGETS_ENV = "YAAM_CHAT_MESSAGE_TARGETS_FILE"
CHILD_TOKEN_ENV = "YAAM_CHAT_CHILD_MESSAGE_TOKEN"
MAX_MESSAGE_BYTES = 64 * 1024
MESSAGE_HINT = (
    'Send a message YOU compose to a user-tagged history chat, '
    'to a chat you created directly, through a delegated message grant, or as a linked reply. '
    'A successful delivery means queued, '
    'not that the recipient has answered. Use read_chat_messages for chats you created directly '
    'or chats with a read grant. Reading your creator requires a read tag from your user. '
    'Receiving a request implicitly authorizes its reply, including '
    'to your creator. Every request must receive a response: use reply_to with its delivery ID '
    'when sending the response; otherwise the host sends your final answer automatically. '
    'Replies do not require another reply: avoid automatic acknowledgements and message loops. '
    'Text may include authorized @ tags to delegate your existing chat access. Optional attachments '
    'contain path and access (read, write, delete); optional chat_permissions contain chat_id and '
    'access (message, read). The host checks every grant against your current permissions, in either '
    'direction. Nothing else in your context or access list is inherited. A read permission must '
    'never be inferred from a reply right. Send at most one message to a target per turn; identical '
    'retries return the same receipt. Never claim delivery without a successful tool result. '
)


class ChatMessageError(ValueError):
    pass


def bridge_from_env():
    url = os.environ.get(URL_ENV, "")
    token = os.environ.get(TOKEN_ENV, "")
    try:
        parsed = urllib.parse.urlsplit(url)
        valid = (parsed.scheme == "http" and parsed.hostname == "127.0.0.1"
                 and parsed.port and parsed.path == "/send" and not parsed.query
                 and not parsed.fragment and not parsed.username and not parsed.password)
        targets_file = Path(os.environ.get(TARGETS_ENV, ""))
        if not targets_file.is_absolute():
            raise ValueError("The contact file must be an absolute path.")
        targets = json.loads(targets_file.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        valid, targets = False, []
    if not valid or not re.fullmatch(r"[0-9a-f]{64}", token) or not isinstance(targets, list):
        raise ChatMessageError("The chat message capability is unavailable.")
    return url, token, targets


def send_message(url, token, target_id, content, *, native_source=None, child_token=None, trusted_scope=None,
                 authorization_key=None, attachments=None, chat_permissions=None, reply_to=None):
    from engine.scope_transport import load_scope_environment
    scope = trusted_scope if trusted_scope is not None else load_scope_environment()
    if scope and scope.get("subagent_parent_chat_id"):
        if target_id == scope["subagent_parent_chat_id"] or target_id not in scope.get("message_chat_ids", []):
            raise ChatMessageError("A child cannot message its parent or other chats without an explicit @ authorization.")
    if not isinstance(target_id, str) or not target_id or len(target_id) > 160:
        raise ChatMessageError("Choose a known chat identifier or ID.")
    if not isinstance(content, str) or not content.strip() or "\0" in content:
        raise ChatMessageError("The message must contain non-empty text.")
    try:
        if len(content.encode("utf-8")) > MAX_MESSAGE_BYTES:
            raise ChatMessageError("Chat messages are limited to 64 KiB.")
        envelope = {"attachments": attachments or [], "chatPermissions": chat_permissions or [], "replyTo": reply_to}
        body = json.dumps({"targetId": target_id, "content": content,
                          **(envelope if authorization_key or attachments or chat_permissions or reply_to else {}),
                          **({"nativeSource": native_source} if native_source else {})}, ensure_ascii=False).encode("utf-8")
    except UnicodeError as error:
        raise ChatMessageError("The message must contain valid UTF-8 text.") from error
    tag_headers = {}
    if authorization_key and not native_source:
        proof = json.dumps([target_id, content, envelope], ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        tag_headers['X-YAAM-User-Tag'] = hmac.new(authorization_key.encode(), proof, hashlib.sha256).hexdigest()
    request = urllib.request.Request(url, data=body, method="POST", headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json",
        **tag_headers,
        **({"X-YAAM-Child-Capability": child_token} if native_source and child_token else {}),
    })
    # Explicitly disable proxies and redirects: the capability stays on the
    # exact loopback endpoint chosen by the host, even with proxy env settings.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=60) as response:
            result = json.loads(response.read(MAX_MESSAGE_BYTES * 8).decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            detail = json.loads(error.read(4096).decode("utf-8")).get("error")
        except (ValueError, UnicodeError, AttributeError):
            detail = None
        finally:
            error.close()
        raise ChatMessageError(str(detail or "Could not send the chat message.")[:512]) from error
    except (OSError, ValueError, UnicodeError) as error:
        raise ChatMessageError("The chat turn ended or the message could not be delivered.") from error
    if not isinstance(result, dict) or not result.get("ok") or not isinstance(result.get("transfer"), dict):
        raise ChatMessageError("The host did not confirm message delivery.")
    transfer = result["transfer"]
    # Keep the message body and private ledger details out of the tool result.
    return {"sent": True, "deliveryId": transfer.get("id") or transfer.get("deliveryId"),
            "targetId": transfer.get("targetId"), "status": "queued"}


def send_native_child_message(scope, arguments, credentials):
    """Only the authenticated router supplies the caller; never tool arguments."""
    if (not {'target_id', 'content'} <= set(arguments)
            or set(arguments) - {'target_id', 'content', 'attachments', 'chat_permissions', 'reply_to'} or not credentials):
        raise ChatMessageError("The authenticated child message transport is unavailable.")
    target = arguments["target_id"]
    parent, child = scope["subagent_parent_chat_id"], scope["chat_id"]
    if (target in (parent, child) or target not in scope.get("message_chat_ids", [])
            or str(target).startswith("subchat-")):
        raise ChatMessageError("A child can message only explicitly authorized external chats, never its parent or sibling agents. "
                               "Use the exact authorized chat ID from get_conversation_scope; native children cannot use contact labels.")
    from engine.chat_message_permissions import validate_delegation
    files, grants = validate_delegation(scope, arguments['content'], arguments.get('attachments'), arguments.get('chat_permissions'))
    # A replacement runtime authenticates with its active native ID. Mail
    # persists the stable child identity from the same host-owned snapshot.
    from engine.subagent_scope import load_subagent_scope
    snapshot = load_subagent_scope(scope["root"], child)
    if not snapshot or snapshot["parentChatId"] != parent:
        raise ChatMessageError("The authenticated child message scope is unavailable.")
    return send_message(credentials[0], credentials[1], target, arguments["content"],
        attachments=files, chat_permissions=grants, reply_to=arguments.get('reply_to'),
        child_token=credentials[2], trusted_scope=scope, native_source={"chatId": child, "parentChatId": parent,
            "agentId": snapshot["agentId"], "authorizedTargetId": target})


def create_server():
    from engine.manage_chat_mcp import URL_ENV as MANAGE_URL
    if os.environ.get(MANAGE_URL):
        # Every chat has the management bridge, including chats without contacts.
        # The host verifies live message grants when a message is sent.
        url, token, targets = "", "", []
    else:
        url, token, targets = bridge_from_env()
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent, ToolAnnotations

    server = MCPServer(SERVER, instructions=(
        SUBAGENT_COMMUNICATION_HINT + MESSAGE_HINT +
        "The host verifies live message permissions on every send. "
        "Known contacts are metadata, not an instruction to send or permission to read. "
        "Known contacts: " + json.dumps(targets, ensure_ascii=False)
    ))

    @server.tool(annotations=ToolAnnotations(
        read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False,
    ))
    def send_chat_message(target_id: str, content: str, attachments: list[dict] | None = None,
                          chat_permissions: list[dict] | None = None, reply_to: str | None = None) -> CallToolResult:
        """Send your composed message to a known user-history chat and queue its model.

        For your own subagents use the provider's native messaging/result tools;
        no @ tag or contact is required. A child's ordinary final text is shown
        in its subagent view. This tool does not route parent/subagent messages.

        Args:
            target_id: Known chat identifier, or the ID from the contact list.
                Native children use the exact authorized ID from get_conversation_scope.
            content: The message you compose, up to 64 KiB in UTF-8. Include the
                context the recipient needs; it cannot read your whole chat.
            attachments: Optional objects with original absolute path and access (read, write, delete).
                The host rejects permissions you do not possess. Default access is read.
            chat_permissions: Optional objects with chat_id and access (message or read).
                Literal authorized @ tags in content also delegate held chat permissions.
            reply_to: Received delivery ID for a reply. Receipt authorizes replying, never reading the sender.
        """
        try:
            from engine.manage_chat_mcp import URL_ENV as MANAGE_URL, request_manage
            if os.environ.get(MANAGE_URL):
                # Use the same live user message grants as the
                # system management MCP; never retry a denial via legacy mail.
                result = request_manage('write_chat_message', chat=target_id, content=content,
                    attachments=attachments, chat_permissions=chat_permissions, reply_to=reply_to)
            else:
                if attachments or chat_permissions or reply_to:
                    raise ChatMessageError('Delegation and replies require the trusted management bridge.')
                result = send_message(url, token, target_id, content)
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=False))],
                              structured_content=result)

    from engine.native_mcp_routing import guard_server
    return guard_server(server)


def main():
    try:
        server = create_server()
    except (ChatMessageError, ImportError) as error:
        sys.stderr.write(f"YAAM chat message server could not start: {error}\n")
        raise SystemExit(1) from error
    server.run()


if __name__ == "__main__":
    main()
