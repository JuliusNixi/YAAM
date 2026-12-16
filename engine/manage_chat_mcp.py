"""Mandatory chat-history MCP with host-verified ownership and user grants.

Creating, renaming, moving, pinning and deleting chats and folders goes through
an authenticated loopback to the host, which performs the same storage
operations as the user. Only read_chat_messages returns authorized message text;
metadata operations never expose drafts or transcripts or change immutable ids.
"""
import contextvars
import hmac
import json
import os
import re
import secrets
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from engine.chat_management_store import public_result as _public

SERVER = "YAAM_manage_chat_sys"
URL_ENV = "YAAM_MANAGE_CHAT_URL"
TOKEN_ENV = "YAAM_MANAGE_CHAT_TOKEN"
TOOLS = (
    "create_chat", "rename_chat", "delete_chat", "set_chat_settings",
    "create_chat_folder", "rename_chat_folder", "delete_chat_folder",
    "move_chat_item", "set_chat_pinned", "set_chat_folder_pinned", "list_chats", "read_chat_messages", "write_chat_message",
)
ACTIONS = (
    "create_chat", "rename_chat", "delete_chat", "set_chat_settings",
    "create_chat_folder", "rename_chat_folder", "delete_chat_folder",
    "move_chat_item", "set_chat_pinned", "set_chat_folder_pinned", "list_chats", "read_chat_messages", "write_chat_message",
)
# The model can name an action and its metadata. Anything else, including a
# transcript, is dropped before the host sees the request.
_FIELDS = {
    "create_chat": {"title", "provider", "model", "effort", "avatar", "user_quote"},
    "rename_chat": {"chat", "title", "avatar"},
    "delete_chat": {"chat", "user_quote"},
    "set_chat_settings": {"chat", "provider", "model", "effort"},
    "create_chat_folder": {"name", "avatar", "parent", "user_quote"},
    "rename_chat_folder": {"folder", "name", "avatar", "user_quote"},
    "delete_chat_folder": {"folder", "user_quote"},
    "move_chat_item": {"kind", "item", "parent", "user_quote"},
    "set_chat_pinned": {"chat", "pinned"},
    "set_chat_folder_pinned": {"folder", "pinned", "user_quote"},
    "list_chats": set(),
    "read_chat_messages": {"chat", "offset", "limit", "content_offset"},
    "write_chat_message": {"chat", "content", "attachments", "chat_permissions", "reply_to"},
}
HINT = (
    "[YAAM manage chat] YAAM_manage_chat_sys is a mandatory system MCP, injected for every "
    "provider and every model. It is not a knowledge-base entry and cannot be deselected. "
    "It performs the same chat-history actions as the user and writes them to the chat files. "
    "create_chat(title, provider, model, effort, user_quote, avatar?) creates an empty global history chat "
    "only when the user explicitly requests it; user_quote must be their whole request sentence. "
    "Never use create_chat, write_chat_message or send_chat_message to create, emulate or replace a subagent, "
    "including after a native error, cancellation, denial or unavailable tool. Use native child "
    "controls to continue the same child when possible; otherwise stop and explain the limitation. "
    "A request for a subagent does not authorize a global chat and cannot reuse an older "
    "global-chat creation request. A new explicit request can enable creation again. The title is "
    "required and is not a message: the chat is created with no messages and nothing is sent. "
    "avatar is an optional single emoji shown for that chat. provider, model and effort are "
    "required; use a connected provider and one of its models and efforts. Pass an empty effort "
    "only when that model lists no efforts. The new chat receives its own id and identifier "
    "color; neither can be chosen or changed. "
    "rename_chat(chat, title, avatar?) changes the title. Pass avatar to change the emoji, or "
    "an empty string to remove it; omit avatar to leave it. This cannot change the chat id or "
    "its identifier color. "
    "delete_chat(chat, user_quote) deletes the chat authorized by the user. The chat running this request cannot delete itself. "
    "set_chat_settings(chat, provider, model, effort) changes that chat's provider, model and effort. "
    "create_chat_folder(name, avatar?, parent?) creates a chat folder. Omit parent for the top level. "
    "rename_chat_folder(folder, name, avatar?) renames a folder and optionally changes its emoji. "
    "delete_chat_folder(folder, user_quote) deletes the authorized folder. Its contents move up one level. "
    "move_chat_item(kind, item, parent?) moves a chat or a folder. kind is \"chat\" or \"folder\". "
    "parent is the destination folder; an empty string moves the item to the top level, outside "
    "every folder. "
    "set_chat_pinned(chat, pinned) pins or unpins a chat where it already is. Pinning does not "
    "move a chat between folders. set_chat_folder_pinned(folder, pinned, user_quote?) pins or unpins "
    "a folder without moving it; other users' folders require their named authorization. "
    "list_chats() returns metadata only: id, title, identifier, emoji avatar, pin, folder, "
    "provider, model and effort. It never returns messages, drafts, attachments or transcript text. "
    "Address a chat by its id, its identifier word, or its exact title. Address a folder by its id "
    "or its exact name. Ownership belongs only to the creating conversation, persists across turns "
    "and is never shared with other LLM chats. create_chat returns its id and identifier immediately; "
    "remember them. You may read and send messages in chats you created directly and change their metadata and pins. "
    "Other sends require explicit @ authorization "
    "or an existing delegated message or reply grant. "
    "Use read_chat_messages for direct creations. Reading any other chat requires a read grant. "
    "Receiving a request grants the right to reply, including to the creator, "
    "but never the right to read or modify the sender. These history chats are distinct from native subagents. "
    "For any other chat, metadata and pins require the user's explicit @ tag; messaging also accepts "
    "received reply rights and delegated messaging permissions. Reading your creator requires the user's @name:read tag. "
    "Deleting any chat requires the user's explicit @ tag and their current deletion request in full in user_quote. "
    "You cannot delete the running chat. "
    "You may rename or change avatars of your own folders freely. Other folders require the user's "
    "explicit authorization naming the folder, passed verbatim as a whole sentence in user_quote. "
    "Deleting any folder requires the user's current deletion request in user_quote, or their immediate "
    "clarification by folder id after a named deletion request. "
    "Duplicate folder names require user clarification naming the folder id; choosing an id yourself "
    "does not authorize it. Moving chats or folders is free only when the moved items (including "
    "descendants), source folder and destination folder are all your creations. In mixed cases obtain "
    "@ authorization for other chats and a user_quote naming every other folder involved. "
    "Creating inside another user's folder also requires its authorization. user_quote is optional "
    "on create_chat_folder, rename_chat_folder and move_chat_item, required when authorization is needed; "
    "it must be the user's own words, never assistant text, quoted history or incoming chat messages. "
    "A denied action must be requested from the user; there is no permission bypass. "
    "write_chat_message also accepts attachments (path, access), chat_permissions (chat_id, access), and "
    "reply_to (received delivery ID). Delegate only permissions you already possess. Every request must "
    "receive a response; the host delivers your final answer if you do not send a linked reply. "
    "Use read_chat_messages for bounded message reads and write_chat_message to send a message and "
    "queue the target model. Successful writing means queued, not that the model has answered. "
    "Send at most one message per target in a turn; identical retries are deduplicated. "
    "Do not open or edit transcript files or reconstruct a chat as HTML to perform these actions."
)
_current = contextvars.ContextVar("YAAM_manage_chat", default=None)


_FOLDER_CLARIFICATION = re.compile(
    r"(?:(?:quella|quello|la cartella|the one|the folder)(?:\s+(?:con|with))?\s+)?"
    r"(?:id\s*[:=]?\s*)?(folder-[0-9a-f]{16})[.!]?", re.I)


def _whole_sentences(source):
    from engine.file_access_declarations import sentences
    source = re.sub(r":\s*\n\s*", ": ", source)
    return [sentence.strip() for sentence in sentences(source) if sentence.strip()]


def _same_sentence(left, right):
    return " ".join(left.split()).rstrip(".").casefold() == " ".join(right.split()).rstrip(".").casefold()


class ManageBridge:
    """Serve one chat turn's history operations over an authenticated loopback."""

    def __init__(self, chat_id, on_request):
        self.chat_id = chat_id if isinstance(chat_id, str) else ""
        self.on_request = on_request
        self.update_message = None
        self.title_entry = None
        self.title_result = None
        self.terminal_entry = self.terminal_review = None
        self.terminal_key = secrets.token_hex(32)
        from engine.references_mcp import ReplyReferences
        self.references = ReplyReferences()
        from engine.live_scope import management_context
        self.context = management_context()
        from engine.chat_message_mcp import URL_ENV as MESSAGE_URL, TOKEN_ENV as MESSAGE_TOKEN
        self.message_credentials = (os.environ.get(MESSAGE_URL, ''), os.environ.get(MESSAGE_TOKEN, ''))
        from engine.chat_message_mcp import CHILD_TOKEN_ENV
        self.message_authorization_key = os.environ.get(CHILD_TOKEN_ENV, '')
        self.lock = threading.RLock()
        self.token = secrets.token_hex(32)
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                if self.path != "/manage" or not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + bridge.token):
                    self.send_error(403)
                    return
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                    if not 0 < size <= 512 * 1024:
                        raise ValueError("Invalid request size.")
                    data = json.loads(self.rfile.read(size))
                    if not isinstance(data, dict):
                        raise ValueError("Invalid request.")
                    result = bridge.apply(data.get("action"), data)
                    status = 200
                except (ValueError, TypeError, AttributeError, OSError) as error:
                    status, result = 400, {"error": str(error)}
                body = json.dumps(result, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=lambda: self.server.serve_forever(poll_interval=0.05), daemon=True)
        self.thread.start()

    def spec(self):
        from engine.paths import ENGINE_ROOT, engine_python
        return {"command": engine_python(), "args": ["-m", "engine.manage_chat_mcp"],
                "env": {"PYTHONPATH": str(ENGINE_ROOT), "PYTHONUNBUFFERED": "1",
                        URL_ENV: f"http://127.0.0.1:{self.server.server_port}/manage", TOKEN_ENV: self.token}}

    def apply(self, action, data):
        if action == "__chat_terminal":
            # Only an independent terminal server receives this capability.
            # Shared native servers must redeem their verified per-call identity.
            if not isinstance(data.get("key"), str) or not hmac.compare_digest(self.terminal_key, data["key"]):
                raise ValueError("The terminal caller could not be verified.")
            from engine.chat_terminal_mcp import apply
            return apply(self, data.get("tool"), data.get("arguments"))
        if action == "__cite_sources":
            with self.lock:
                scope, _ = self.context()
                if scope.get("chat_id") != self.chat_id:
                    raise ValueError("The citing conversation changed.")
                return self.references.record(data.get("sources"))
        if action == "__update_message":
            scope, _ = self.context()
            if scope.get("chat_id") != self.chat_id or not self.update_message:
                raise ValueError("No active assistant reply belongs to this caller.")
            return self.update_message(data.get("text"))
        if action == "__summarize_title":
            from engine.chat_title_summary_mcp import apply_title
            return apply_title(self, data)
        if action not in ACTIONS:
            raise ValueError("Unknown chat action.")
        if not callable(self.on_request):
            raise ValueError("Chat management is unavailable.")
        allowed = _FIELDS[action]
        fields = {}
        if isinstance(data, dict):
            for key, value in data.items():
                if key in allowed:
                    fields[key] = value
        # The running chat is chosen by the host session, never by the model.
        fields["actor_chat_id"] = self.chat_id
        deleting = action in ("delete_chat", "delete_chat_folder")
        scope, texts, (previous, current) = self.context(include_turns=True)
        if scope.get("subagent_parent_chat_id"):
            if (action == "write_chat_message" and scope.get("chat_id") == self.chat_id
                    and fields.get("chat") in scope.get("message_chat_ids", [])):
                arguments = {key: value for key, value in fields.items() if key in
                             ("content", "attachments", "chat_permissions", "reply_to") and value is not None}
                arguments["target_id"] = fields["chat"]
                result = self.on_request("__child_chat_message", {"actor_chat_id": self.chat_id,
                    "actor_project_root": scope["root"], "arguments": arguments})
                if not isinstance(result, dict) or result.get("sent") is not True:
                    error = result.get("error") if isinstance(result, dict) else ""
                    raise ValueError(error or "Child message delivery failed.")
                return result
            raise ValueError("Child chats cannot manage global conversations.")
        if scope.get("chat_id") and scope["chat_id"] != self.chat_id:
            raise ValueError("The acting conversation changed.")
        quote = fields.pop("user_quote", None)
        if deleting and not quote:
            raise ValueError("Pass the user's whole deletion request as user_quote.")
        clarification = None
        if quote is not None:
            from engine.live_scope import said_by_user
            if not isinstance(quote, str) or len(quote) > 8000:
                raise ValueError("user_quote must be a whole sentence written by this chat's user.")
            folder_action = action in ("rename_chat_folder", "delete_chat_folder", "set_chat_folder_pinned",
                                       "create_chat_folder", "move_chat_item")
            clarification = _FOLDER_CLARIFICATION.fullmatch(current.strip()) if folder_action else None
            if clarification:
                # Only the adjacent user turns can form a clarification. The host
                # resolves the previous request's name against the selected id.
                prior = _whole_sentences(previous)
                if _same_sentence(quote, current) and len(prior) == 1:
                    quote = prior[0]
                elif not any(_same_sentence(quote, sentence) for sentence in prior):
                    raise ValueError("Clarify a folder from the immediately preceding user request.")
                if len(quote) > 8000:
                    raise ValueError("The preceding request is too long.")
            elif deleting:
                if not any(_same_sentence(quote, sentence) for sentence in _whole_sentences(current)):
                    raise ValueError("user_quote must be a whole sentence of the current user's deletion request.")
            elif folder_action and not any(_same_sentence(quote, sentence)
                                           for source in texts for sentence in _whole_sentences(source)):
                raise ValueError("user_quote must be a whole sentence written by this chat's user.")
            elif not said_by_user(quote, texts):
                raise ValueError("user_quote must be a whole sentence written by this chat's user.")
        tags = scope.get("tagged_chat_ids", [])
        if action == "delete_chat":
            tags = sorted(set(tags).intersection(scope.get("current_tagged_chat_ids", ())))
            if not tags:
                raise ValueError("Deleting any chat requires the user's explicit @ tag in the current request.")
        if action == "create_chat":
            from engine.chat_creation_authorization import CREATION_ERROR, explicit_history_creation
            if scope.get('history_chat_creation_blocked') or not explicit_history_creation(quote):
                raise ValueError(CREATION_ERROR)
        fields["_authorization"] = {
            "chatIds": tags,
            "userQuote": quote or "",
        }
        if clarification:
            fields["_authorization"]["clarifiedFolderId"] = clarification.group(1).lower()
        if action == "create_chat":
            # Derived by this trusted bridge, never accepted from tool arguments.
            fields["_authorization"]["createChatAuthorized"] = True
        if action in ('write_chat_message', 'read_chat_messages'):
            fields['_authorization']['messageChatIds'] = sorted(set(scope.get('message_chat_ids', [])) |
                {item['sourceId'] for item in scope.get('reply_requests', [])})
            fields['_authorization']['readChatIds'] = [identity for identity in scope.get('read_chat_ids', [])
                                                       if identity != self.chat_id]
        fields["actor_project_root"] = scope.get("root", "")
        content = fields.pop("content", None) if action == "write_chat_message" else None
        envelope = {}
        if action == "write_chat_message":
            from engine.chat_message_mcp import MAX_MESSAGE_BYTES
            if (not isinstance(content, str) or not content.strip() or '\0' in content
                    or len(content.encode('utf-8')) > MAX_MESSAGE_BYTES):
                raise ValueError('Use non-empty message text of at most 64 KiB.')
            from engine.chat_message_permissions import validate_delegation
            attachments, permissions = fields.pop('attachments', None), fields.pop('chat_permissions', None)
            reply_to = fields.pop('reply_to', None)
            contacts = []
            delegation_scope = dict(scope)
            if permissions or '@' in content:
                catalog = self.on_request('list_chats', {'actor_chat_id': self.chat_id,
                    'actor_project_root': scope.get('root', ''),
                    '_authorization': {'delegationContacts': True,
                        'heldChatIds': sorted(set(scope.get('message_chat_ids', [])) | set(scope.get('read_chat_ids', [])))}})
                if not isinstance(catalog, dict) or not catalog.get('ok'):
                    raise ValueError('Could not verify delegated chat contacts.')
                contacts = [dict(item, identifierLabel=item.get('identifier', '')) for item in catalog.get('chats', [])]
                delegation_scope['message_chat_ids'] = sorted(set(scope.get('message_chat_ids', [])) |
                    {item['id'] for item in contacts if item.get('ownedByCaller')})
            files, grants = validate_delegation(delegation_scope, content, attachments, permissions, contacts)
            envelope = {'attachments': files, 'chat_permissions': grants, 'reply_to': reply_to}
        result = self.on_request(action, fields)
        if not isinstance(result, dict):
            raise ValueError("Could not update the chat.")
        public = _public(result)
        if public.get("ok") is not True:
            raise ValueError(str(public.get("error") or "Could not update the chat."))
        if action == "write_chat_message":
            from engine.chat_message_mcp import send_message
            if not envelope['reply_to']:
                envelope['reply_to'] = next((item['id'] for item in scope.get('reply_requests', [])
                                            if item['sourceId'] == public.get('id')), None)
            receipt = send_message(*self.message_credentials, public.get("id"), content, trusted_scope=scope,
                                   authorization_key=self.message_authorization_key, **envelope)
            return {"ok": True, **receipt}
        return public

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=1)


@contextmanager
def manage_scope(chat_id, on_request):
    """Own this chat turn's history tools; nested callers reuse the same bridge."""
    existing = _current.get()
    if existing is not None:
        yield existing
        return
    bridge = ManageBridge(chat_id, on_request)
    token = _current.set(bridge)
    try:
        yield bridge
    finally:
        _current.reset(token)
        bridge.close()


def current_bridge():
    return _current.get()


def _bridge_request(url, token, payload, *, response_limit=1_048_576, timeout=75):
    parsed = urlsplit(url)
    if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port or parsed.path != "/manage"
            or parsed.query or parsed.fragment or parsed.username):
        raise ValueError("Chat management is unavailable.")
    if not isinstance(token, str) or len(token) != 64:
        raise ValueError("Chat management is unavailable.")

    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    request = Request(url, data=json.dumps(payload, ensure_ascii=False).encode(),
                      headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=timeout) as response:
            body = response.read(response_limit + 1)
            if len(body) > response_limit:
                raise ValueError("The host response exceeds the bridge size limit.")
            return json.loads(body)
    except HTTPError as error:
        try:
            detail = json.loads(error.read(16384)).get("error") if error.code == 400 else None
        except (ValueError, AttributeError):
            detail = None
        finally:
            error.close()
        raise OSError(detail or "The engine did not accept this chat update.") from error


def request_manage(action, **fields):
    return _bridge_request(os.environ.get(URL_ENV, ""), os.environ.get(TOKEN_ENV, ""), {"action": action, **fields})


def create_server():
    from mcp.server import MCPServer
    from mcp_types import CallToolResult, TextContent, ToolAnnotations
    server = MCPServer(SERVER, instructions=HINT)

    def call(action, **fields):
        try:
            result = request_manage(action, **fields)
        except (OSError, ValueError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=False))],
                              structured_content=result)

    write = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False)
    idempotent = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=True, open_world_hint=False)
    destructive = ToolAnnotations(read_only_hint=False, destructive_hint=True, idempotent_hint=True, open_world_hint=False)

    @server.tool(annotations=write)
    def create_chat(title: str, provider: str, model: str, effort: str, user_quote: str, avatar: str | None = None) -> CallToolResult:
        """Create an explicitly user-requested global history chat, empty and independent.

        Never use this for a subagent or as a fallback after native failure,
        cancellation or denial. Use native child controls or explain the limit.

        Args:
            title: The chat title. This is not a message; the chat is created with no messages.
            provider: Connected provider id: openai, claude, grok, antigravity or qwen.
            model: A model id offered by that provider.
            effort: A reasoning effort offered by that model. An empty string only when the model lists none.
            user_quote: Whole sentence from this chat's user explicitly requesting a global chat, not a subagent.
            avatar: Optional single emoji shown as the chat avatar.
        """
        extra = {"avatar": avatar} if avatar is not None else {}
        return call("create_chat", title=title, provider=provider, model=model, effort=effort, user_quote=user_quote, **extra)

    @server.tool(annotations=idempotent)
    def rename_chat(chat: str, title: str, avatar: str | None = None) -> CallToolResult:
        """Rename a chat and optionally change its emoji avatar. The id and identifier color stay as they are.

        Args:
            chat: Chat id, identifier word, or exact title.
            title: The new title.
            avatar: A single emoji, or an empty string to remove the avatar. Omit it to leave the avatar.
        """
        extra = {"avatar": avatar} if avatar is not None else {}
        return call("rename_chat", chat=chat, title=title, **extra)

    @server.tool(annotations=destructive)
    def delete_chat(chat: str, user_quote: str) -> CallToolResult:
        """Delete a chat and its saved files. The chat running this request cannot be deleted.

        Args:
            chat: Chat id, identifier word, or exact title.
            user_quote: The user's whole deletion request with this chat's explicit @ tag, including for a chat you created.
        """
        return call("delete_chat", chat=chat, user_quote=user_quote)

    @server.tool(annotations=idempotent)
    def set_chat_settings(chat: str, provider: str, model: str, effort: str) -> CallToolResult:
        """Change the provider, model and effort of a chat without changing its messages.

        Args:
            chat: Chat id, identifier word, or exact title.
            provider: Connected provider id: openai, claude, grok, antigravity or qwen.
            model: A model id offered by that provider.
            effort: A reasoning effort offered by that model. An empty string only when the model lists none.
        """
        return call("set_chat_settings", chat=chat, provider=provider, model=model, effort=effort)

    @server.tool(annotations=write)
    def create_chat_folder(name: str, avatar: str | None = None, parent: str | None = None, user_quote: str | None = None) -> CallToolResult:
        """Create a chat folder, optionally inside another folder, with an optional emoji avatar.

        Args:
            name: The folder name.
            avatar: Optional single emoji shown for the folder.
            parent: Destination folder id or exact name. Omit it, or pass an empty string, for the top level.
            user_quote: The user's whole sentence naming and authorizing a parent folder you did not create. Omit for the top level or your own parent folder.
        """
        extra = {}
        if avatar is not None:
            extra["avatar"] = avatar
        if parent is not None:
            extra["parent"] = parent
        if user_quote is not None:
            extra["user_quote"] = user_quote
        return call("create_chat_folder", name=name, **extra)

    @server.tool(annotations=idempotent)
    def rename_chat_folder(folder: str, name: str, avatar: str | None = None, user_quote: str | None = None) -> CallToolResult:
        """Rename a chat folder and optionally change its emoji avatar.

        Args:
            folder: Folder id or exact name.
            name: The new folder name.
            avatar: A single emoji, or an empty string to remove it. Omit it to leave the avatar.
            user_quote: Omit for your own folder. For other folders quote the user's whole request by name. For duplicate names you can quote their immediate clarification by id.
        """
        extra = {"avatar": avatar} if avatar is not None else {}
        if user_quote is not None:
            extra["user_quote"] = user_quote
        return call("rename_chat_folder", folder=folder, name=name, **extra)

    @server.tool(annotations=destructive)
    def delete_chat_folder(folder: str, user_quote: str) -> CallToolResult:
        """Delete a chat folder. Chats and subfolders inside it move up one level; chats are not deleted.

        Args:
            folder: Folder id or exact name.
            user_quote: The current user's whole deletion request naming the folder, even if you created it. If names coincide, ask which id they intend. Quote their immediate id-only reply, or the relevant whole sentence from the preceding request.
        """
        return call("delete_chat_folder", folder=folder, user_quote=user_quote)

    @server.tool(annotations=idempotent)
    def move_chat_item(kind: str, item: str, parent: str = "", user_quote: str | None = None) -> CallToolResult:
        """Move a chat or a folder into another folder, or to the top level.

        Args:
            kind: "chat" or "folder".
            item: The chat or folder to move, by id, identifier, exact title, or exact folder name.
            parent: Destination folder id or exact name. An empty string moves it to the top level.
            user_quote: The user's whole move request naming every foreign folder involved, including source, destination and descendants, or their immediate clarification by id. Each foreign chat needs an explicit @ grant. Omit the quote if every folder involved is yours.
        """
        extra = {"user_quote": user_quote} if user_quote is not None else {}
        return call("move_chat_item", kind=kind, item=item, parent=parent, **extra)

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, open_world_hint=False))
    def read_chat_messages(chat: str, offset: int = 0, limit: int = 50, content_offset: int = 0) -> CallToolResult:
        """Read messages from a chat you created directly or one with a verified read grant.

        Args:
            chat: Chat id, identifier or exact title.
            offset: Zero-based message index.
            limit: Number of entries, from 1 to 100; large contents are marked truncated.
            content_offset: Unicode character offset within the first message. Use an entry's nextContentOffset with its index as offset and limit=1 to read the remainder.
        """
        return call("read_chat_messages", chat=chat, offset=offset, limit=limit, content_offset=content_offset)

    @server.tool(annotations=write)
    def write_chat_message(chat: str, content: str, attachments: list[dict] | None = None,
                           chat_permissions: list[dict] | None = None, reply_to: str | None = None) -> CallToolResult:
        """Send a message to a chat you created directly, a tagged or delegated contact, or the sender of a pending request.

        Use read_chat_messages for transcripts of directly created chats or chats with a read grant.

        The target model is queued using YAAM's durable message transport. Success
        confirms delivery to the queue, not a reply. At most one message per target
        per turn; identical retries return the same receipt.

        Args:
            chat: Chat id, identifier or exact title.
            content: Non-empty message text, at most 64 KiB in UTF-8.
            attachments: Optional original paths with access read, write or delete; only permissions you hold.
            chat_permissions: Optional chat_id and access message or read; only permissions you hold.
            reply_to: Received delivery ID when replying. Receipt grants a reply right, never transcript access.
        """
        return call("write_chat_message", chat=chat, content=content, attachments=attachments,
                    chat_permissions=chat_permissions, reply_to=reply_to)

    @server.tool(annotations=idempotent)
    def set_chat_pinned(chat: str, pinned: bool) -> CallToolResult:
        """Pin or unpin a chat where it already is. Pinning does not move the chat.

        Args:
            chat: Chat id, identifier word, or exact title.
            pinned: True to pin, false to unpin.
        """
        return call("set_chat_pinned", chat=chat, pinned=pinned)

    @server.tool(annotations=idempotent)
    def set_chat_folder_pinned(folder: str, pinned: bool, user_quote: str | None = None) -> CallToolResult:
        """Pin or unpin a chat folder without moving it.

        Args:
            folder: Folder id or exact name.
            pinned: True to pin, false to unpin.
            user_quote: Whole user sentence authorizing a folder you did not create, or the user's immediate clarification by id for duplicate names.
        """
        return call("set_chat_folder_pinned", folder=folder, pinned=pinned, user_quote=user_quote)

    @server.tool(annotations=ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False))
    def list_chats() -> CallToolResult:
        """List chats and folders as metadata only. Messages, drafts and transcript text are not included."""
        return call("list_chats")

    from engine.native_mcp_routing import guard_server
    return guard_server(server)


if __name__ == "__main__":
    create_server().run()
