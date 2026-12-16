"""Per-call authentication for MCP connections shared by native agents.

Only a trusted provider hook can mint a ticket (Qwen: PermissionRequest,
an identity-validated PreToolUse challenge, or a parent pass while no native
child was observed; other supported providers: PreToolUse). The ticket is single-use,
short-lived and bound to server, tool, arguments and the hook's caller. MCP
processes hold a different credential which can only redeem tickets. There is
no current-agent global and no model-supplied identity is ever authoritative.
"""
import asyncio
import copy
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
from contextlib import contextmanager
from contextvars import ContextVar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

URL_ENV = "YAAM_NATIVE_MCP_URL"
TOKEN_ENV = "YAAM_NATIVE_MCP_TOKEN"
# Set only for Qwen launches that may challenge: their MCP servers list the
# retry field, since models rarely add an argument missing from the schema.
CHALLENGE_SCHEMA_ENV = "YAAM_NATIVE_MCP_CHALLENGE_FIELD"
TICKET_FIELD = "_yaam_call_ticket"
CHALLENGE_FIELD = "_yaam_challenge_ticket"
# The description never contains the denial marker itself: readers detect a
# real challenge by that marker in a tool result, including tool listings.
CHALLENGE_FIELD_SCHEMA = {
    "type": "string",
    "description": ("Leave unset. Only when YAAM denies this call with an authentication challenge value, "
                    "repeat the same call with unchanged arguments and this set to that value."),
}
CHALLENGE_MARKER = "YAAM_AUTH_CHALLENGE="
CHALLENGE_PATTERN = re.compile(r"yq1\.[0-9a-f]{64}\.[0-9a-f]{64}")
# A terminal whose challenged call never ran names those tools for the host.
# The host shows these keys in the user's language (src/i18n).
UNEXECUTED_FIELD = "yaam_unexecuted_tools"
UNEXECUTED_KEYS = ("Call not executed: {tools}. The model did not repeat it with the authentication YAAM requires.",
                   "Calls not executed: {tools}. The model did not repeat them with the authentication YAAM requires.")
HOOK_FIELD = "native_mcp_routing"
# Qwen rewrites only PermissionRequest, not PreToolUse. Its adapter explicitly
# enables that transport in compatible native permission modes.
REWRITE_PROVIDERS = ("openai", "claude", "grok")
TICKET_PROVIDERS = (*REWRITE_PROVIDERS, "qwen")
_QWEN_MODE = ContextVar("YAAM_qwen_mcp_mode", default=None)
_QWEN_ROUTER = ContextVar("YAAM_qwen_mcp_router", default=None)
QWEN_CHALLENGE_MODES = ("yolo", "plan")
QWEN_NATIVE_MODES = ("default", "auto-edit", "auto", *QWEN_CHALLENGE_MODES)
TICKET_TTL = 600
MAX_PENDING = 2048


@contextmanager
def qwen_mcp_mode(mode):
    token = _QWEN_MODE.set(mode if mode in ("default", "auto-edit", "auto", *QWEN_CHALLENGE_MODES) else None)
    try:
        yield
    finally:
        _QWEN_MODE.reset(token)


def qwen_permission_settings(scope_file):
    """Route YAAM host MCP permissions through an identity-bearing hook.

    Ask rules normally route mandatory system calls through this hook. Native
    approval shortcuts are covered by the later PreToolUse challenge instead.
    Other native tools keep their normal policy.
    YOLO uses a separate PreToolUse challenge, never this approval rewrite.
    Plan keeps its existing native allowlist and uses that same challenge.
    The selected native mode is never translated.
    """
    from engine.chat_isolation import current_scope
    if _QWEN_MODE.get() not in ("default", "auto-edit", "auto") or not (current_scope() or {}).get("enforce_native_subagent_scope"):
        return {}
    from engine.file_access_hook import TIMEOUT_SECONDS
    from engine.mcp_inject import SYSTEM_SERVERS, selected_chat_tools
    from engine.kb import RDP_SERVER
    from engine.paths import engine_python
    from pathlib import Path
    import shlex
    command = shlex.join([engine_python(), "-I", "-B", str(Path(__file__).with_name("qwen_mcp_hook.py")),
                          "--scope", str(scope_file)])
    routed_servers = [*SYSTEM_SERVERS, "YAAM_chat_messages"]
    if any(server == RDP_SERVER for server, tool in selected_chat_tools()):
        routed_servers.append(RDP_SERVER)
    return {"permissions": {"ask": ["mcp__" + name + "__*" for name in routed_servers]},
            "hook": [{"matcher": "*", "hooks": [{"type": "command", "command": command,
                       "name": "yaam-native-mcp", "timeout": TIMEOUT_SECONDS}]}]}


def _digest(server, tool, arguments):
    value = json.dumps([server, tool, arguments], sort_keys=True, separators=(",", ":"),
                       ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _challenge_value(arguments):
    """Remove the retry field; an empty value (the schema lists it) is no ticket."""
    token = arguments.pop(CHALLENGE_FIELD, None)
    return None if token is None or isinstance(token, str) and not token.strip() else token


def _qwen_child_tool(name):
    """Qwen's own tools that start or resume a native child."""
    from engine.subagent_capabilities import NATIVE_SUBAGENTS
    spec = NATIVE_SUBAGENTS["qwen"]
    return str(name or "").strip().lower() in {tool.lower() for tool in (*spec["spawn"], *spec["message"])}


def tool_identity(name):
    """Use an exact registered server name, never a substring or a tool argument."""
    from engine.file_access_hook import _HOST_SERVERS
    parts = str(name).split("__")
    if len(parts) == 3 and parts[0] == "mcp":
        parts = parts[1:]
    if len(parts) == 2 and parts[0].lower() in _HOST_SERVERS and parts[1]:
        return parts[0].lower(), parts[1]
    return None


def routed_call(scope, provider, outer):
    """Grok reports the target name but rewrites its use_tool envelope."""
    from engine.file_access_hook import Call, decide
    args = outer.arguments
    if provider != "grok" or "tool_name" not in args:
        return outer, lambda value: value
    identity = tool_identity(args.get("tool_name"))
    if not identity or outer.tool != "use_tool" and tool_identity(outer.tool) != identity:
        raise ValueError("The wrapped MCP target does not match the trusted hook tool name.")
    reason, _ = decide(scope, outer)
    if reason:
        raise ValueError(reason)
    if any(key in args for key in ("file", "tool_input_file")):
        # Grok's rewrite validator disallows file-backed dispatch targets.
        # Do not authorize an in-memory call then reread a mutable file later.
        raise ValueError("Use inline tool_input for authenticated native MCP calls.")
    value = args.get("tool_input", {})
    text_input = isinstance(value, str)
    if text_input:
        value = json.loads(value)
    if not isinstance(value, dict):
        raise ValueError("The native MCP tool input must be an object.")
    return Call(args["tool_name"], value, outer.cwd), lambda updated: {
        **args, "tool_input": json.dumps(updated) if text_input else updated}


def _request(url, token, route, payload):
    parsed = urlsplit(url)
    if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port
            or parsed.path or parsed.query or parsed.fragment or parsed.username or parsed.password
            or not isinstance(token, str) or len(token) != 64):
        raise ValueError("Authenticated native MCP routing is unavailable.")
    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    request = Request(url + route, data=json.dumps(payload, ensure_ascii=False).encode(),
                      headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        review = (route == "/redeem" and payload.get("server") == "YAAM_chat_terminal_sys"
                  and payload.get("tool") in ("write_terminal", "close_terminal"))
        with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=390 if review else 30) as response:
            return json.loads(response.read())
    except HTTPError as error:
        try:
            detail = json.loads(error.read(4096)).get("error", "MCP authentication failed.")
        except (ValueError, AttributeError):
            detail = "MCP authentication failed."
        finally:
            error.close()
        raise ValueError(detail) from error


def rewrite_from_hook(scope, provider, event):
    """Called only with the provider's hook envelope, never a tool's arguments."""
    if provider == "antigravity":
        from engine.antigravity_mcp import authorize_from_hook
        return authorize_from_hook(scope, event)
    from engine.file_access_hook import parse
    config = scope.get(HOOK_FIELD)
    call = parse(provider, event)
    if ((config or {}).get("require_scope_preflight")
            and (provider == "grok" or provider == "qwen"
                 and config.get("qwen_challenge") in QWEN_NATIVE_MODES
                 and event.get("permission_mode") in QWEN_NATIVE_MODES)):
        from engine.subagents import is_spawn_tool
        if is_spawn_tool(call.tool) and not scope.get("subagent_parent_chat_id"):
            _request(config["url"], config["token"], "/observe", {"provider": provider, "event": event})
    if (provider == "qwen" and scope.get("enforce_native_subagent_scope") and call.tool == "agent"
            and event.get("permission_mode") in QWEN_CHALLENGE_MODES
            and (config or {}).get("qwen_challenge") not in QWEN_NATIVE_MODES):
        raise ValueError("Qwen cannot provide authenticated system MCP access to a native child in the selected "
                         + event["permission_mode"] + " mode. The child was not started; choose a supported native mode explicitly.")
    identity = tool_identity(call.tool)
    if provider == "grok" and call.tool == "use_tool":
        identity = tool_identity(call.arguments.get("tool_name"))
    if (provider == "qwen" and config and not identity and config.get("qwen_challenge") in QWEN_NATIVE_MODES
            and _qwen_child_tool(call.tool)):
        # This hook runs before the child starts or resumes: from now on every
        # YAAM call, the parent's included, proves its caller (see challenge).
        _request(config["url"], config["token"], "/observe", {"provider": provider, "event": event})
        return None
    if not config or not identity or provider not in TICKET_PROVIDERS:
        return None
    if provider == "qwen":
        if (config.get("qwen_challenge") in QWEN_NATIVE_MODES
                and event.get("permission_mode") in QWEN_NATIVE_MODES
                and TICKET_FIELD not in call.arguments):
            result = _request(config["url"], config["token"], "/challenge", {"provider": provider, "event": event})
            output = {"hookEventName": "PreToolUse"}
            if result.get("challenge"):
                # Models hesitate to add an argument unless the schema offers
                # it: the MCP servers of these launches list it as optional.
                output.update(permissionDecision="deny", permissionDecisionReason=(
                    CHALLENGE_MARKER + result["challenge"] + "; This first call was not executed. Repeat this exact "
                    "YAAM tool call now with unchanged arguments, adding the argument " + CHALLENGE_FIELD + " set to "
                    "this opaque value (every YAAM tool accepts this optional argument for this retry). Use only "
                    "your own challenge; if the retry fails, report the error."))
            return {"hookSpecificOutput": output}
        # This is the later PreToolUse phase. Its updatedInput is ignored by
        # Qwen, so validate the exact earlier ticket without minting another.
        _request(config["url"], config["token"], "/validate", {"provider": provider, "event": event})
        return {"hookSpecificOutput": {"hookEventName": "PreToolUse"}}
    result = _request(config["url"], config["token"], "/authorize", {"provider": provider, "event": event})
    output = {"hookEventName": "PreToolUse", "updatedInput": result["arguments"]}
    if provider == "openai":
        # Codex requires allow to accept a rewrite (its native policy still
        # runs). Only mandatory YAAM tools, already in its allowlist, are
        # routed here. Claude can preserve its decision.
        output.update(permissionDecision="allow", permissionDecisionReason="Authenticated YAAM system MCP call.")
    return {"hookSpecificOutput": output}


class NativeMCPRouter:
    def __init__(self, scope, provider):
        self.scope = copy.deepcopy(scope)
        self.provider = provider
        self.hook_token, self.server_token = secrets.token_hex(32), secrets.token_hex(32)
        self.pending = {}
        self.challenges = {}
        # Expiring a capability must not erase its caller's unfinished retry.
        # Keep bounded obligations until redemption or that caller's terminal.
        self.challenge_obligations = {}
        self.challenge_key = secrets.token_bytes(32)
        # Until a native child is observed the launch has one caller, so a
        # Qwen challenge proves nothing and only risks a model that never
        # retries. The trusted hook then leaves single-use parent passes.
        self.children_observed = False
        self.parent_scope_ready = False
        self.parent_passes = {}
        self.qwen_mode = _QWEN_MODE.get() if provider == "qwen" else None
        self.lock = threading.RLock()
        from engine.live_scope import _CURRENT
        self.live = _CURRENT.get()
        from engine.chat_isolation import _ACTIVE
        # A stable per-launch host state reference, never a current-caller
        # variable. Context checkpoint locks can change without a followup or
        # a LiveScopeBridge.update(), and must revoke outstanding tickets too.
        self.launch_state = _ACTIVE.get()
        from engine.chat_task_mcp import current_bridge
        self.tasks = current_bridge()
        from engine.subagent_name_mcp import current_bridge as naming_bridge
        self.naming = naming_bridge()
        from engine.notification_mcp import current_bridge as notification_bridge
        self.notifications = notification_bridge()
        from engine.rdp_client_mcp import current_bridge as rdp_bridge
        self.rdp = rdp_bridge()
        from engine.manage_chat_mcp import current_bridge as management
        self.management = management()
        self.terminal_streams = set()
        from engine.chat_message_mcp import CHILD_TOKEN_ENV, bridge_from_env
        self.message_transport = None
        child_token = os.environ.get(CHILD_TOKEN_ENV, "")
        if len(child_token) == 64:
            url, token, _ = bridge_from_env()
            self.message_transport = (url, token, child_token)
        router = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                secret = {"/authorize": router.hook_token, "/validate": router.hook_token, "/challenge": router.hook_token,
                          "/observe": router.hook_token, "/redeem": router.server_token,
                          "/terminal-stdio": router.server_token}.get(self.path)
                if not secret or not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + secret):
                    self.send_error(403)
                    return
                if self.path == "/terminal-stdio":
                    from engine.chat_terminal_stdio import serve
                    return serve(router, self)
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                    if not 0 < size <= 3 * 1024 * 1024:
                        raise ValueError("Invalid native MCP request size.")
                    data = json.loads(self.rfile.read(size))
                    if not isinstance(data, dict):
                        raise ValueError("Invalid native MCP request.")
                    method = {"/authorize": router.authorize, "/validate": router.validate, "/challenge": router.challenge,
                              "/observe": router.observe, "/redeem": router.redeem}[self.path]
                    result = method(**data)
                    status = 200
                except Exception as error:
                    status, result = 400, {"error": str(error)}
                body = json.dumps(result, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=lambda: self.server.serve_forever(poll_interval=0.05), daemon=True)
        self.thread.start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server.server_port}"

    def hook_config(self):
        return {"url": self.url, "token": self.hook_token,
                **({"require_scope_preflight": True} if self.scope.get("enforce_native_subagent_scope")
                   and self.provider in ("qwen", "grok") else {}),
                **({"qwen_challenge": self.qwen_mode} if self.provider == "qwen" and self.qwen_mode in QWEN_NATIVE_MODES else {})}

    def env(self):
        challenge = self.provider == "qwen" and self.qwen_mode in QWEN_NATIVE_MODES
        return {URL_ENV: self.url, TOKEN_ENV: self.server_token, **({CHALLENGE_SCHEMA_ENV: "1"} if challenge else {})}

    def close_parent_path(self):
        """A native child may exist: every YAAM call must prove its caller again."""
        with self.lock:
            self.children_observed = True
            self.parent_passes.clear()

    def observe(self, provider, event):
        """The trusted hook of Qwen's own child tool, before the child starts or resumes."""
        if provider not in ("qwen", "grok") or self.provider != provider or not isinstance(event, dict):
            raise ValueError("Unsupported native MCP hook transport.")
        if provider == "qwen":
            self.close_parent_path()
        from engine.file_access_hook import parse
        from engine.subagents import is_spawn_tool
        if (self.hook_config().get("require_scope_preflight") and not self.parent_scope_ready
                and is_spawn_tool(parse(provider, event).tool)):
            raise ValueError("Before spawning a native child, call YAAM_conversation_isolation_sys.get_conversation_scope "
                             "and await its successful result. This initializes the inherited MCP catalog. "
                             "Then retry the same spawn with its full original arguments; no child was started.")
        return {"observed": True}

    def _parent_scope_preflight(self, scope, server, tool):
        if not scope.get("native_parent_bridge") and server.lower() == "yaam_conversation_isolation_sys" and tool == "get_conversation_scope":
            with self.lock:
                self.parent_scope_ready = True

    def _observe_caller(self, event):
        """Any hook of a native child closes the parent's challenge-free path for good."""
        own = [value for value in ("/root", (self.launch_state or {}).get("native_parent_agent_id"),
                                   self.scope.get("subagent_native_id")) if value]
        for key in ("agent_id", "agentId", "subagent_id"):
            value = event.get(key)
            if value is not None and (not isinstance(value, str) or value not in own):
                self.close_parent_path()
                return

    def _scope(self, event):
        from engine.subagent_scope import native_child_scope, native_context_checkpoint_boundary
        scope = self.live.snapshot() if self.live else copy.deepcopy(self.scope)
        if self.launch_state is not None:
            scope["native_context_locked_ids"] = copy.deepcopy(
                self.launch_state["scope"].get("native_context_locked_ids", []))
            if self.launch_state.get("native_parent_agent_id"):
                scope["native_parent_agent_id"] = self.launch_state["native_parent_agent_id"]
        checkpoint = native_context_checkpoint_boundary(scope, event)
        if checkpoint:
            raise ValueError(checkpoint)
        result = native_child_scope(scope, event)
        if result.get("subagent_parent_chat_id"):
            # Scope lookup can observe a newly bound checkpoint candidate that
            # was unknown to the first boundary read. Recheck before issuing
            # or redeeming any authority for the resolved child.
            checkpoint = native_context_checkpoint_boundary(result, event)
            if checkpoint:
                raise ValueError(checkpoint)
        result["native_mcp_authenticated"] = True
        if isinstance(result.get("derived_scope"), dict):
            result["derived_scope"]["native_mcp_authenticated"] = True
        return result

    def authorize(self, provider, event):
        from engine.file_access_hook import parse, decide
        from engine.subagent_scope import native_hook_event
        if provider != self.provider or provider not in TICKET_PROVIDERS or not isinstance(event, dict):
            raise ValueError("Unsupported native MCP hook transport.")
        if provider == "qwen" and event.get("hook_event_name") != "PermissionRequest":
            raise ValueError("Qwen MCP tickets require the trusted PermissionRequest hook.")
        event = native_hook_event(event, provider)
        if provider == "qwen":
            self._observe_caller(event)
        scope = self._scope(event)
        outer = parse(provider, event)
        if event.get("toolInputTruncated") or event.get("tool_input_truncated"):
            raise ValueError("A truncated native MCP call cannot be authenticated.")
        call, rewrap = routed_call(scope, provider, outer)
        identity = tool_identity(call.tool)
        if not identity:
            raise ValueError("This is not a routed YAAM MCP tool.")
        if provider == "qwen" and CHALLENGE_FIELD in call.arguments:
            arguments = dict(call.arguments)
            if _challenge_value(arguments) is None:
                # The listed optional field left empty is no ticket; the
                # rewritten input then omits it for the MCP call as well.
                call.arguments = arguments
        if provider == "qwen" and CHALLENGE_FIELD in call.arguments and TICKET_FIELD not in call.arguments:
            # A retry can cross PermissionRequest even when its first call
            # skipped it. Preserve the capability; only the later PreToolUse
            # from this exact native caller may arm it. This hook already
            # approves these mandatory system tools under the existing policy.
            if self.qwen_mode not in QWEN_NATIVE_MODES:
                raise ValueError("The Qwen challenge transport is unavailable.")
            arguments = dict(call.arguments)
            token = arguments.pop(CHALLENGE_FIELD)
            caller = self._caller(event)
            scope = self._challenge_scope(caller, identity, arguments)
            with self.lock:
                saved = self._challenge_saved(token)
                self._match_challenge(saved, caller, scope, identity, arguments, event.get("permission_mode"))
                if saved["phase"] != "challenge":
                    raise ValueError("The Qwen challenge has already been validated.")
            return {"arguments": rewrap(call.arguments)}
        if TICKET_FIELD in call.arguments or CHALLENGE_FIELD in call.arguments:
            raise ValueError("MCP call tickets are inserted by the trusted hook, never by the model.")
        reason, _ = decide(scope, call)
        if reason:
            raise ValueError(reason)
        # Store only the trusted caller fields, never a task's agent_id argument.
        caller = {key: event[key] for key in ("agent_id", "agentId", "subagent_id", "session_id", "sessionId", "conversationId")
                  if key in event}
        now = time.monotonic()
        with self.lock:
            self.pending = {key: value for key, value in self.pending.items() if value[0] > now}
            if len(self.pending) + len(self.challenge_obligations) + len(self.parent_passes) >= MAX_PENDING:
                raise ValueError("Too many pending authenticated MCP calls. Retry after existing calls finish.")
            ticket = secrets.token_hex(32)
            self.pending[ticket] = (now + TICKET_TTL, _digest(*identity, call.arguments), caller, scope["chat_id"])
        return {"arguments": rewrap({**call.arguments, TICKET_FIELD: ticket})}

    def validate(self, provider, event):
        """Recheck Qwen's earlier rewrite against its later trusted caller.

        This endpoint never selects a call by order, model call ID or arguments.
        Only an unpredictable ticket inserted by PermissionRequest can find it.
        The final MCP redemption remains single-use.
        """
        from engine.file_access_hook import parse
        from engine.subagent_scope import native_hook_event
        if (provider != "qwen" or self.provider != provider or not isinstance(event, dict)
                or event.get("hook_event_name") != "PreToolUse"):
            raise ValueError("Unsupported native MCP validation hook.")
        event = native_hook_event(event, provider)
        self._observe_caller(event)
        scope = self._scope(event)
        call = parse(provider, event)
        identity = tool_identity(call.tool)
        arguments = dict(call.arguments)
        ticket = arguments.pop(TICKET_FIELD, None)
        if not identity or not isinstance(ticket, str):
            raise ValueError("Qwen MCP calls require a trusted PermissionRequest ticket.")
        with self.lock:
            saved = self.pending.get(ticket)
        caller = {key: event[key] for key in ("agent_id", "agentId", "subagent_id", "session_id", "sessionId", "conversationId")
                  if key in event}
        if (not saved or saved[0] <= time.monotonic() or saved[2] != caller or saved[3] != scope["chat_id"]
                or not hmac.compare_digest(saved[1], _digest(*identity, arguments))):
            raise ValueError("The Qwen MCP ticket is invalid or belongs to a different caller or call.")
        return {"validated": True}

    @staticmethod
    def _caller(event):
        return {key: event[key] for key in ("agent_id", "agentId", "subagent_id", "session_id", "sessionId", "conversationId")
                if key in event}

    def _challenge_signature(self, nonce, item):
        # Bind the opaque capability to the complete immutable authorization,
        # not just to a caller-supplied nonce. Only phase changes after minting.
        value = json.dumps([nonce, item["expires"], item["digest"], item["caller"], item["chat_id"]], sort_keys=True).encode()
        return hmac.new(self.challenge_key, value + item["permission_mode"].encode(), hashlib.sha256).hexdigest()

    @staticmethod
    def _match_challenge(saved, caller, scope, identity, arguments, mode):
        if (saved["caller"] != caller or saved["chat_id"] != scope["chat_id"]
                or saved["permission_mode"] != mode
                or not hmac.compare_digest(saved["digest"], _digest(*identity, arguments))):
            raise ValueError("The Qwen challenge belongs to a different native caller or exact operation.")

    def _challenge_saved(self, token):
        if not isinstance(token, str) or not CHALLENGE_PATTERN.fullmatch(token):
            raise ValueError("A Qwen authentication challenge is required.")
        item = self.challenges.get(token)
        if item is None:
            raise ValueError("The Qwen challenge is invalid, expired or already used.")
        nonce, signature = token.rsplit(".", 1)
        if item["expires"] <= time.monotonic() or not hmac.compare_digest(signature, self._challenge_signature(nonce, item)):
            raise ValueError("The Qwen challenge is invalid or expired.")
        return item

    def _challenge_scope(self, caller, identity, arguments):
        from engine.file_access_hook import Call, decide
        session = caller.get("session_id")
        if not isinstance(session, str) or not session or len(session) > 200:
            raise ValueError("The Qwen hook omitted its native session identity.")
        parent = (self.launch_state or {}).get("native_parent_agent_id")
        if parent and parent != session:
            raise ValueError("The Qwen native parent session changed after authorization.")
        scope = self._scope(caller)
        reason, _ = decide(scope, Call("__".join(identity), arguments, scope["root"]))
        if reason:
            raise ValueError(reason)
        # These host tools normally enforce path grants at execution. Check
        # without reading/publishing anything at every challenge boundary too.
        if identity in (("yaam_conversation_isolation_sys", "read_authorized_file"),
                        ("yaam_file_preview_chat_sys", "show_file")):
            from engine.chat_isolation import path_is_readable
            from engine.file_access import canonical, within
            path = arguments.get("path")
            if not isinstance(path, str) or not path or not path_is_readable(canonical(path, scope["root"]), scope):
                raise ValueError("This file is outside the current chat's authorized context.")
            limits = self.live.read_limit if self.live else None
            if limits is not None and not any(within(canonical(path, scope["root"]), root) for root in limits):
                raise ValueError("The selected permission mode does not allow reading this path.")
        return scope

    def challenge(self, provider, event):
        """Mint a denied native challenge, or arm it at its caller's next hook.

        An unarmed challenge cannot be redeemed even by an authenticated MCP
        process. No model-selected identity or input rewrite is involved.
        Before any native child is observed the parent is the only caller:
        its call then runs at once with a single-use pass for these exact
        arguments, which only the MCP call following this hook can redeem.
        """
        from engine.file_access_hook import parse
        from engine.subagent_scope import native_hook_event
        if (provider != "qwen" or self.provider != provider or self.qwen_mode not in QWEN_NATIVE_MODES
                or not isinstance(event, dict) or event.get("hook_event_name") != "PreToolUse"
                or event.get("permission_mode") not in QWEN_NATIVE_MODES):
            raise ValueError("This native mode does not support the Qwen challenge protocol.")
        if event.get("toolInputTruncated") or event.get("tool_input_truncated"):
            raise ValueError("A truncated native MCP call cannot be authenticated.")
        event = native_hook_event(event, provider)
        self._observe_caller(event)
        call = parse(provider, event)
        identity = tool_identity(call.tool)
        if not identity:
            raise ValueError("Only YAAM system MCP calls accept authentication challenges.")
        arguments = dict(call.arguments)
        if TICKET_FIELD in arguments:
            raise ValueError("A PermissionRequest ticket cannot be used as a Qwen challenge.")
        token = _challenge_value(arguments)
        caller = self._caller(event)
        scope = self._challenge_scope(caller, identity, arguments)
        digest = _digest(*identity, arguments)
        with self.lock:
            if token is not None:
                saved = self._challenge_saved(token)
                self._match_challenge(saved, caller, scope, identity, arguments, event["permission_mode"])
                if saved["phase"] != "challenge":
                    raise ValueError("The Qwen challenge has already been validated.")
                saved["phase"] = "validated"
                return {"validated": True}
            now = time.monotonic()
            self.challenges = {key: value for key, value in self.challenges.items() if value["expires"] > now}
            self.pending = {key: value for key, value in self.pending.items() if value[0] > now}
            self.parent_passes = {key: value for key, value in self.parent_passes.items() if value["expires"] > now}
            if len(self.challenge_obligations) + len(self.pending) + len(self.parent_passes) >= MAX_PENDING:
                raise ValueError("Too many pending authenticated MCP calls. Retry after existing calls finish.")
            if not self.children_observed and not scope.get("native_parent_bridge"):
                self.parent_passes[secrets.token_hex(32)] = {"expires": now + TICKET_TTL, "digest": digest,
                                                             "caller": caller, "chat_id": scope["chat_id"]}
                return {"parent": True}
            saved = {"expires": now + TICKET_TTL, "digest": digest, "caller": caller,
                     "chat_id": scope["chat_id"], "phase": "challenge", "permission_mode": event["permission_mode"]}
            nonce = "yq1." + secrets.token_hex(32)
            token = nonce + "." + self._challenge_signature(nonce, saved)
            self.challenges[token] = saved
            self.challenge_obligations[token] = {"caller": caller, "chat_id": scope["chat_id"],
                                                 "digest": digest, "tool": identity[1]}
        return {"challenge": token}

    def abandon_challenges(self, session_id, agent_id=None):
        """A native terminal cannot report auth success with an unfinished retry.

        Returns the tools whose challenged call never ran, in first-seen order.
        """
        with self.lock:
            keys = [key for key, item in self.challenge_obligations.items()
                    if item["caller"].get("session_id") == session_id and
                    (item["caller"].get("agent_id") or item["caller"].get("agentId")
                     or item["caller"].get("subagent_id")) == agent_id]
            tools = []
            for key in keys:
                self.challenges.pop(key, None)
                tool = self.challenge_obligations.pop(key)["tool"]
                if tool not in tools:
                    tools.append(tool)
        return tools

    def _settle_same_operation(self, saved):
        """The exact operation ran, so no earlier denial of it is unfinished.

        A model can repeat a challenged call without its ticket and receive a
        new challenge for the same operation. The retry that ran fulfils all of
        them: drop their obligations and revoke their unused capabilities, so a
        superseded denial cannot run the same operation a second time. A
        validated duplicate is already executing and settles itself.
        """
        for key, item in list(self.challenge_obligations.items()):
            other = self.challenges.get(key)
            if (item["caller"] != saved["caller"] or item["chat_id"] != saved["chat_id"]
                    or not hmac.compare_digest(item["digest"], saved["digest"])
                    or other is not None and other["phase"] != "challenge"):
                continue
            self.challenges.pop(key, None)
            self.challenge_obligations.pop(key)

    def redeem(self, server, tool, arguments, ticket=None, challenge=None):
        if challenge is not None:
            if ticket is not None or self.provider != "qwen" or self.qwen_mode not in QWEN_NATIVE_MODES or not isinstance(arguments, dict):
                raise ValueError("Invalid Qwen challenge transport.")
            identity = (server.lower(), tool)
            with self.lock:
                saved = self._challenge_saved(challenge)
                if saved["phase"] != "validated":
                    raise ValueError("The Qwen challenge cannot be redeemed before its caller's trusted hook validates it.")
                if not hmac.compare_digest(saved["digest"], _digest(*identity, arguments)):
                    raise ValueError("The Qwen challenge belongs to a different exact operation.")
                self.challenges.pop(challenge)
            scope = self._challenge_scope(saved["caller"], identity, arguments)
            if scope["chat_id"] != saved["chat_id"]:
                raise ValueError("The native MCP caller changed after authorization.")
            with self.lock:
                self.challenge_obligations.pop(challenge, None)
                self._settle_same_operation(saved)
            return self._dispatch_verified(scope, *identity, arguments)
        if ticket is None and self.provider == "qwen" and self.qwen_mode in QWEN_NATIVE_MODES and isinstance(arguments, dict):
            return self._redeem_parent_pass(server, tool, arguments)
        if not isinstance(ticket, str) or not isinstance(arguments, dict):
            raise ValueError("A trusted per-call MCP ticket is required.")
        with self.lock:
            saved = self.pending.pop(ticket, None)
        if not saved or saved[0] <= time.monotonic() or not hmac.compare_digest(saved[1], _digest(server.lower(), tool, arguments)):
            raise ValueError("The MCP call ticket is invalid, expired, reused or belongs to a different call.")
        # Resolve again: an archive/revocation between hook and MCP revokes access.
        scope = self._scope(saved[2])
        if scope["chat_id"] != saved[3]:
            raise ValueError("The native MCP caller changed after authorization.")
        if scope.get("native_parent_bridge"):
            from engine.file_access_hook import Call, decide
            reason, _ = decide(scope, Call(server + "__" + tool, arguments, scope["root"]))
            if reason:
                raise ValueError(reason)
        return self._dispatch_verified(scope, server, tool, arguments)

    def _redeem_parent_pass(self, server, tool, arguments):
        """Run a parent call that its trusted hook let through without a challenge.

        Only a hook that saw no native child leaves a pass, for exactly these
        arguments; observing a child revokes the passes not yet redeemed.
        """
        identity = (server.lower(), tool)
        digest = _digest(*identity, arguments)
        now = time.monotonic()
        with self.lock:
            key = next((key for key, item in self.parent_passes.items()
                        if item["expires"] > now and hmac.compare_digest(item["digest"], digest)), None)
            saved = self.parent_passes.pop(key) if key is not None else None
        if saved is None:
            raise ValueError("A trusted per-call MCP ticket is required. Repeat the call if YAAM asks for its authentication.")
        # Resolve again: a session change, archive or revocation after the hook applies.
        scope = self._challenge_scope(saved["caller"], identity, arguments)
        if scope["chat_id"] != saved["chat_id"] or scope.get("native_parent_bridge"):
            raise ValueError("The native MCP caller changed after authorization.")
        return self._dispatch_verified(scope, server, tool, arguments)

    def _dispatch_verified(self, scope, server, tool, arguments):
        if server.lower() == "yaam_chat_terminal_sys":
            from engine.chat_terminal_mcp import apply
            if self.management is None:
                raise ValueError("No conversation owns this terminal request.")
            return {"result": apply(self.management, tool, arguments, authenticated=scope)}
        from engine.rdp_client_mcp import SERVER as rdp_server
        if server.lower() == rdp_server.lower():
            # Even the native parent uses its authenticated per-call identity.
            # Its shared MCP process receives no direct desktop bridge credential.
            if self.rdp is None:
                raise ValueError("RDP is unavailable for this chat.")
            return {"result": self.rdp.apply(tool, arguments, scope=scope)}
        if not scope.get("native_parent_bridge") or _stateless_time_tool(server, tool):
            self._parent_scope_preflight(scope, server, tool)
            return {"parent": True}
        return {"result": self._child_call(scope, server.lower(), tool, arguments)}

    def _child_call(self, scope, server, tool, arguments):
        from engine.chat_isolation import chat_isolation
        with chat_isolation(scope):
            if server == "yaam_references_sys" and tool == "cite_sources":
                # This child issues its own citations. Its declaration cannot satisfy the parent turn.
                from engine.references_mcp import ReplyReferences
                receipt = ReplyReferences()
                result = receipt.record(arguments.get("sources"))
                if self.naming and self.naming.child_references is not None:
                    with self.naming.lock:
                        self.naming.child_references[scope["chat_id"]] = receipt
                return result
            if server == "yaam_conversation_isolation_sys":
                from engine.conversation_isolation_mcp import scope_snapshot
                from engine.live_scope import read_selected_path
                if tool == "get_conversation_scope" and not arguments:
                    return scope_snapshot(scope)
                if tool == "read_authorized_file":
                    return read_selected_path(scope, **arguments, readable_roots=self.live.read_limit if self.live else None)
                if tool == "read_quote":
                    from engine.chat_quotes import read_quote
                    return read_quote(scope, **arguments)
                if tool == "request_file_access":
                    return self._child_access_request(scope, arguments)
            if server in ("yaam_file_preview_chat_sys", "yaam_html_chat_render_sys"):
                from pathlib import Path
                from engine.chat_preview_mcp import publish_file, publish_html
                operation = {("yaam_file_preview_chat_sys", "show_file"): publish_file,
                             ("yaam_html_chat_render_sys", "show_html"): publish_html}.get((server, tool))
                if operation:
                    return operation(Path(scope["root"]), **arguments)
            if server == "yaam_notifications_sys" and self.notifications is not None:
                return self.notifications.apply(tool, arguments, scope=scope)
            if server == "yaam_task_chat_sys":
                return child_tasks(scope, tool, arguments,
                    self.tasks.on_scoped_change if self.tasks else None)
            if server in ("yaam_send_chat_message_sys", "yaam_chat_messages"):
                from engine.chat_message_mcp import send_native_child_message
                if tool == "send_chat_message":
                    return send_native_child_message(scope, arguments, self.message_transport)
        raise ValueError("This MCP operation is unavailable to a native child.")

    def _child_access_request(self, scope, arguments):
        from engine.child_permission_requests import deny_child_request
        return deny_child_request(scope, {"tool": "request_file_access",
            "detail": "accesso {level} a {paths}".format(level=arguments.get("access", "read"), paths=arguments.get("paths", []))})

    def close(self):
        if self.terminal_streams is not None:
            from engine.chat_terminal_stdio import close
            close(self)
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=1)
        with self.lock:
            self.pending.clear()
            self.challenges.clear()
            self.challenge_obligations.clear()
            self.parent_passes.clear()


def unexecuted_error(tools):
    """The host's localized error for challenged calls that never ran."""
    return {"key": UNEXECUTED_KEYS[len(tools) > 1], "vars": {"tools": ", ".join(tools)}}


def qwen_auth_terminal(event):
    """Preserve native failures; reject a successful terminal with no auth retry."""
    router = _QWEN_ROUTER.get()
    if router is None or router.qwen_mode not in QWEN_NATIVE_MODES:
        return event

    def reason(tools):
        error = unexecuted_error(tools)
        return error["key"].replace("{tools}", error["vars"]["tools"])

    data = event.get("data") if isinstance(event.get("data"), dict) else {}
    if event.get("parent_tool_use_id") or event.get("type") == "system" and event.get("subtype") == "task_started" \
            and data.get("subagent_type"):
        # The hooks normally observe a child first; its stream confirms it.
        router.close_parent_path()
    if event.get("type") == "system" and event.get("subtype") == "task_notification":
        data = event.get("data") or {}
        if data.get("task_id") and data.get("status") in ("completed", "failed", "stopped", "cancelled"):
            tools = router.abandon_challenges(event.get("session_id"), data["task_id"])
            if tools and data["status"] == "completed":
                return {**event, "data": {**data, "status": "failed", "error": reason(tools)}}
    elif event.get("type") == "result" and not event.get("parent_tool_use_id") and not event.get("agent_id"):
        tools = router.abandon_challenges(event.get("session_id"))
        if tools and not event.get("is_error"):
            return {**event, "is_error": True, "subtype": "error_during_execution", "error": {"message": reason(tools)},
                    "result": reason(tools), UNEXECUTED_FIELD: tools}
    return event


def qwen_public_auth_content(value):
    """Redact only the transport capability; retain every real tool error."""
    if isinstance(value, str):
        return CHALLENGE_PATTERN.sub("[authentication retry]", value).replace(CHALLENGE_FIELD, "the authentication field")
    if isinstance(value, list):
        return [qwen_public_auth_content(item) for item in value]
    if isinstance(value, dict):
        return {key: qwen_public_auth_content(item) for key, item in value.items()}
    return value


def child_tasks(scope, tool, arguments, on_change=None):
    """Reuse the task model, but persist only this child's own conversation."""
    from engine.subagent_tasks import apply
    if tool == "wait_for_user":
        # A native child runs inside its parent's turn: it never stops that turn for the user.
        return {"accepted": True, "waitingForUser": False,
                "next": "As a subagent, report the decision or information you need in your final output; your parent asks the user."}
    action = {"create_task": "create", "update_task": "update",
              "complete_task": "complete", "reopen_task": "reopen", "list_tasks": "list",
              "suspend_task": "suspend", "resume_task": "resume",
              "assign_task": "assign", "unassign_task": "unassign"}.get(tool)
    if action is None:
        raise ValueError("Unknown chat task operation.")
    return apply(scope, action, arguments, on_change)


@contextmanager
def routing_scope(scope, provider):
    if provider == "antigravity":
        from engine.antigravity_mcp import routing_scope as metadata_scope
        with metadata_scope(scope) as router:
            yield router
        return
    enabled = provider in REWRITE_PROVIDERS or provider == "qwen" and _QWEN_MODE.get()
    if not scope or not scope.get("enforce_native_subagent_scope") or not enabled:
        yield None
        return
    from engine.chat_isolation import hook_mcp_routing
    router = NativeMCPRouter(scope, provider)
    token = _QWEN_ROUTER.set(router) if provider == "qwen" else None
    try:
        with hook_mcp_routing(router.hook_config()):
            yield router
    finally:
        if token is not None:
            _QWEN_ROUTER.reset(token)
        router.close()


def _stateless_time_tool(server, tool):
    # Run only these scope-independent tools in the MCP process after caller
    # authentication. This preserves MCP cancellation for a foreground delay
    # instead of blocking the short-lived /redeem authentication request.
    return server.lower() == "yaam_conversation_isolation_sys" and tool in ("get_current_time", "wait_seconds")


def guard_server(server, *, format_result=None, routing_env=None):
    """Guard before SDK argument validation.

    Hook tickets stay out of tool schemas. Qwen launches that may challenge a
    call list the optional retry field: models seldom add an unlisted one.
    """
    env = os.environ if routing_env is None else routing_env
    if env.get("YAAM_NATIVE_MCP_METADATA_PROVIDER") == "antigravity":
        from engine.antigravity_mcp import guard_server as metadata_guard
        return metadata_guard(server, format_result=format_result, routing_env=env)
    url, token = env.get(URL_ENV), env.get(TOKEN_ENV)
    if not url and not token:
        return server  # Existing independent/legacy launches retain their contract.
    original = server.call_tool
    if env.get(CHALLENGE_SCHEMA_ENV) == "1":
        listed = server.list_tools

        async def tools_with_challenge_field():
            tools = []
            for tool in await listed():
                schema = dict(tool.input_schema or {})
                properties = {**(schema.get("properties") or {}), CHALLENGE_FIELD: dict(CHALLENGE_FIELD_SCHEMA)}
                tools.append(tool.model_copy(update={"input_schema": {**schema, "properties": properties}}))
            return tools

        server.list_tools = tools_with_challenge_field

    async def authenticated_call(name, arguments, context=None):
        from mcp_types import CallToolResult, TextContent
        try:
            arguments = dict(arguments or {})
            ticket = arguments.pop(TICKET_FIELD, None)
            challenge = _challenge_value(arguments)
            response = await asyncio.to_thread(_request, url, token, "/redeem",
                {"server": server.name, "tool": name, "arguments": arguments, "ticket": ticket,
                 **({"challenge": challenge} if challenge is not None else {})})
            if response.get("parent") is True:
                return await original(name, arguments, context)
            result = response["result"]
            if format_result is not None:
                return format_result(name, result)
            return CallToolResult(content=[TextContent(type="text", text=json.dumps(result, ensure_ascii=False))],
                                  structured_content=result)
        except (OSError, ValueError, KeyError) as error:
            return CallToolResult(content=[TextContent(type="text", text=str(error))], is_error=True)

    server.call_tool = authenticated_call
    return server
