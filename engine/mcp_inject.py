import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
from functools import lru_cache
from pathlib import Path

from engine.kb import (
    ASK_TOOL,
    BUILTIN_MCPS,
    PRINT_TOOL,
    BROWSER_TOOL,
    KEYS_TOOL,
    PDF_TOOL,
    AUDIO_TOOL,
    SPAWN_TOOL,
    LEGACY_ASK_TOOL,
    MOUSE_TOOL,
    SCREENSHOT_TOOL,
    mcps_from_kb_refs,
)
from engine.paths import chat_preview_server_command, mcp_server_command, study_docs_server_command, whiteboard_server_command, engine_python, ENGINE_ROOT
from engine.errors import EngineError


def _host_is_mcp_python(python):
    return os.path.normcase(os.path.abspath(python)) == os.path.normcase(os.path.abspath(sys.executable))


def _check_yaam_mcp_runtime():
    """Fail before a provider starts when its mandatory Python servers cannot load."""
    python = engine_python()
    probe = "from mcp.server import MCPServer; from mcp_types import CallToolResult, TextContent, ToolAnnotations"
    try:
        if _host_is_mcp_python(python):
            from mcp.server import MCPServer
            from mcp_types import CallToolResult, TextContent, ToolAnnotations
        else:
            # A repaired local venv may differ from an already running host.
            # Check the interpreter used by the MCP commands, not that host.
            result = subprocess.run([python, "-B", "-c", probe], stdin=subprocess.DEVNULL,
                                    capture_output=True, text=True, timeout=10)
            if result.returncode:
                raise ImportError(result.stderr.strip() or "MCP import probe exited " + str(result.returncode))
    except (ImportError, OSError, subprocess.TimeoutExpired) as error:
        command = [python, "-m", "pip", "install", "mcp>=2,<3"]
        install = subprocess.list2cmdline(command) if os.name == "nt" else shlex.join(command)
        raise EngineError(
            "YAAM's required MCP servers cannot start: Python " + python +
            " cannot load the MCP v2 dependency. Install it with:\n" + install + "\n\n" + str(error)
        ) from error


def _toml_str(value):
    return json.dumps(str(value), ensure_ascii=False)


_TOML_HEADER = re.compile(r"^\[\[?\s*([^\]]*?)\s*\]\]?")
_TOML_MCP_KEY = re.compile(r"""^(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*[.=]""")


def without_mcp_servers(text):
    """Drop every top-level ``mcp_servers`` definition from a TOML document.

    A chat receives YAAM's system servers and the knowledge-base selections
    only. MCP servers the user registered in the CLI's own configuration must
    not follow the copied configuration into the private provider home. The
    ``[mcp_servers]`` table, its ``[mcp_servers.<name>]`` sub-tables and array
    tables, and root-level dotted or inline definitions are removed; every
    other line, including comments, is kept verbatim.
    """
    kept, skipping, root = [], False, True
    for line in text.splitlines(keepends=True):
        stripped = line.lstrip()
        header = _TOML_HEADER.match(stripped)
        if header:
            root = False
            first = header.group(1).split(".", 1)[0].strip().strip('"').strip("'")
            skipping = first == "mcp_servers"
            if skipping:
                continue
        elif skipping:
            continue
        elif root and _TOML_MCP_KEY.match(stripped):
            continue
        kept.append(line)
    return "".join(kept)


def _runtime_env(env):
    """An MCP child writes no bytecode into the install and keeps temporary files in the chat's tmp."""
    result = dict(env or {})
    result.setdefault("PYTHONDONTWRITEBYTECODE", "1")
    from engine.chat_isolation import current_scope
    scope = current_scope()
    temp = scope.get("temp_dir") if scope else None
    if temp:
        result.setdefault("TMPDIR", str(temp))
    return result


def _grok_server_block(name, spec):
    env_items = ", ".join(
        f"{key} = {_toml_str(val)}" for key, val in spec["env"].items()
    )
    args = ", ".join(_toml_str(item) for item in spec["args"])
    return (
        "\n# --- YAAM MCP ---\n"
        f"[mcp_servers.{name}]\n"
        f"command = {_toml_str(spec['command'])}\n"
        f"args = [{args}]\n"
        "enabled = true\n"
        "startup_timeout_sec = 30\n"
        "tool_timeout_sec = 3600\n"
        f"env = {{ {env_items} }}\n"
        "# --- END YAAM MCP ---\n"
    )


def _grok_block(tools=None, *, include_YAAM=True, extra_servers=None):
    specs = {"YAAM": mcp_server_command(tools)} if include_YAAM else {}
    specs.update(extra_servers or {})
    return "".join(
        _grok_server_block(name, {**spec, "env": _runtime_env(spec.get("env"))})
        for name, spec in specs.items()
    )


def _write_grok_home(tools=None, *, include_YAAM=True, extra_servers=None):
    from engine.grok_auth import grok_home
    src = grok_home()
    from engine.chat_isolation import current_scope, provider_runtime_directory
    scope = current_scope()
    parent = provider_runtime_directory() or os.environ.get("YAAM_CHAT_TEMP_DIR")
    tmp = Path(tempfile.mkdtemp(prefix="YAAM-grok-home-", dir=parent))
    if src.is_dir():
        # sandbox.toml holds the user's own sandbox profiles, which the CLI configuration may select.
        safe = {"auth.json", "bin", "bundled", "docs", "hooks", "installed-plugins", "marketplace-cache",
                "models_cache.json", "sandbox.toml", "settings_cache.json", "skills", "vendor", "version.json"}
        for name in safe:
            origin = src / name
            if not origin.exists() or (scope and name == "hooks"):
                continue
            dest = tmp / name
            try:
                dest.symlink_to(origin)
            except OSError:
                continue
        config = src / "config.toml"
        # The user's own MCP servers stay out of the chat: only YAAM's system
        # servers and the knowledge-base selections are appended below.
        text = without_mcp_servers(config.read_text(encoding="utf-8")) if config.is_file() else ""
    else:
        text = ""
    (tmp / "config.toml").write_text(text + _grok_block(tools, include_YAAM=include_YAAM, extra_servers=extra_servers), encoding="utf-8")
    if scope:
        from engine.chat_isolation import access_scope_file
        scope_file = access_scope_file()
        if scope_file is not None:
            _grok_hooks(src / "hooks", tmp / "hooks", scope_file)
    return tmp


def _grok_hooks(source, folder, scope_file):
    """The user's global Grok hooks, plus YAAM's file-access hook (always trusted there).

    Copies, not links: under a sandbox profile Grok refuses a hook whose path
    goes through a symbolic link. Whole entries are copied, so a hook's
    relative command still finds its script. The model never reads or changes
    them (engine.file_access, RUNTIME_SETTINGS).
    """
    from engine.file_access_hook import grok_hooks
    folder.mkdir(mode=0o700)
    if source.is_dir():
        for entry in os.listdir(source):
            if entry == "yaam-file-access.json":
                continue
            try:
                if (source / entry).is_dir():
                    shutil.copytree(source / entry, folder / entry)
                elif (source / entry).is_file():
                    shutil.copy2(source / entry, folder / entry)
            except OSError:
                continue
    (folder / "yaam-file-access.json").write_text(json.dumps(grok_hooks(scope_file)), encoding="utf-8")


def _write_claude_config(tools=None, *, include_YAAM=True, extra_servers=None, always_load=False):
    servers = {}
    specs = {}
    if include_YAAM:
        specs["YAAM"] = mcp_server_command(tools)
    specs.update(extra_servers or {})
    for name, spec in specs.items():
        # Claude defers every MCP server unless alwaysLoad is set, then reports
        # it as not connected. Its default connect wait is 5 seconds.
        entry = {
            "type": "stdio",
            "command": spec["command"],
            "args": spec["args"],
            "env": _runtime_env(spec["env"]),
        }
        if always_load:
            entry["alwaysLoad"] = True
        servers[name] = entry
    payload = json.dumps({"mcpServers": servers})
    from engine.chat_isolation import current_scope, provider_launch_file
    if current_scope() is not None:
        # The system temp directory is not an explicit sandbox grant. The launch
        # store gives Claude one readable path for this config.
        return str(provider_launch_file(payload, suffix=".json", readable=True))
    handle = tempfile.NamedTemporaryFile(
        prefix="YAAM-mcp-", suffix=".json", delete=False, dir=os.environ.get("YAAM_CHAT_TEMP_DIR")
    )
    handle.write(payload.encode("utf-8"))
    handle.close()
    return handle.name


# Mandatory system servers of a chat. They work in every permission mode.
SYSTEM_SERVERS = ("YAAM_conversation_isolation_sys", "YAAM_file_preview_chat_sys", "YAAM_html_chat_render_sys",
                  "YAAM_subagent_name_sys", "YAAM_task_chat_sys", "YAAM_manage_chat_sys", "YAAM_notifications_sys",
                  "YAAM_send_chat_message_sys", "YAAM_chat_title_summary_sys", "YAAM_post_message_editing_sys",
                  "YAAM_references_sys", "YAAM_chat_terminal_sys")

# Immutable for the lifetime of one native provider session. Independent
# launches (including workflows) must never share chat tool approvals.
_CHAT_KB_TOOLS = ContextVar("chat_kb_tools", default=frozenset())


def selected_chat_tools():
    return _CHAT_KB_TOOLS.get()


@lru_cache(maxsize=1)
def system_tool_catalog():
    """Exact tools supplied by YAAM's system servers."""
    from engine import (chat_message_mcp, chat_task_mcp, chat_terminal_mcp, chat_title_summary_mcp, conversation_isolation_mcp, manage_chat_mcp,
                        notification_mcp, post_message_editing_mcp, references_mcp, subagent_name_mcp)
    from engine.chat_preview_mcp import FILE_PREVIEW_SERVER, HTML_RENDER_SERVER
    servers = (chat_message_mcp, chat_task_mcp, chat_terminal_mcp, chat_title_summary_mcp, conversation_isolation_mcp, manage_chat_mcp,
               notification_mcp, post_message_editing_mcp, references_mcp, subagent_name_mcp)
    return {**{module.SERVER: module.TOOLS for module in servers},
            FILE_PREVIEW_SERVER: ("show_file",), HTML_RENDER_SERVER: ("show_html",)}


def acp_mcp_servers(provider, argv=(), env=None):
    """Publish the exact private launch configuration through native ACP.

    An empty session/new list can omit servers or let CLI background discovery
    race the first child. Supplying the selected servers makes native session
    initialization own their startup. No user's global configuration is read.
    """
    env = env or {}
    if provider == "qwen" and "--mcp-config" in argv:
        raw = argv[argv.index("--mcp-config") + 1]
        value = json.loads(raw if raw.lstrip().startswith("{") else Path(raw).read_text(encoding="utf-8"))
        servers = value.get("mcpServers", {})
    elif provider == "grok" and env.get("GROK_HOME"):
        import tomllib
        value = tomllib.loads((Path(env["GROK_HOME"]) / "config.toml").read_text(encoding="utf-8"))
        servers = value.get("mcp_servers", {})
    else:
        return []
    result = []
    for name, spec in servers.items():
        if spec.get("enabled") is False:
            continue
        if spec.get("command"):
            result.append({"name": name, "command": spec["command"], "args": list(spec.get("args", [])),
                           "env": [{"name": key, "value": str(value)} for key, value in spec.get("env", {}).items()]})
        elif spec.get("url"):
            result.append({"name": name, "type": "sse" if spec.get("type") == "sse" else "http", "url": spec["url"],
                           "headers": [{"name": key, "value": str(value)} for key, value in spec.get("headers", {}).items()]})
        else:
            raise ValueError("Selected MCP has no native ACP transport: " + name)
    return result


def _codex_server_flags(name, spec):
    if name in SYSTEM_SERVERS or any(server == name for server, tool in selected_chat_tools()):
        approval = "approve"
    elif name in ("YAAM", "YAAM_chat_messages", "YAAM_whiteboard", "YAAM_help_studying_docs"):
        approval = "auto"
    else:
        approval = "prompt"
    flags = [
        "-c",
        f"mcp_servers.{name}.command={json.dumps(spec['command'])}",
        "-c",
        f"mcp_servers.{name}.args={json.dumps(spec['args'])}",
        "-c",
        f"mcp_servers.{name}.startup_timeout_sec=30",
        "-c",
        f"mcp_servers.{name}.tool_timeout_sec=3600",
        "-c",
        f'mcp_servers.{name}.default_tools_approval_mode="{approval}"',
        "-c",
        f"mcp_servers.{name}.required=true",
    ]
    for key, val in spec["env"].items():
        flags.extend(["-c", f"mcp_servers.{name}.env.{key}={json.dumps(val)}"])
    return flags


def _codex_flags(tools=None, *, include_YAAM=True, extra_servers=None):
    specs = {"YAAM": mcp_server_command(tools)} if include_YAAM else {}
    specs.update(extra_servers or {})
    flags = []
    for name, spec in specs.items():
        flags.extend(_codex_server_flags(name, {**spec, "env": _runtime_env(spec.get("env"))}))
    return flags


def _preview_server(root, *, scope_env=None, kind="file"):
    if root is None:
        return None
    try:
        spec = chat_preview_server_command(root, kind)
        from engine.chat_isolation import current_scope
        scope = current_scope()
        if scope:
            from engine.scope_transport import scope_environment
            spec["env"].update(scope_environment(scope) if scope_env is None else scope_env)
            from engine.live_scope import live_scope_env
            spec["env"].update(live_scope_env())
        return spec
    except (OSError, TypeError, ValueError):
        return None


def _chat_message_spec():
    from engine.manage_chat_mcp import current_bridge
    management = current_bridge()
    if management is not None:
        return {"command": engine_python(), "args": ["-m", "engine.chat_message_mcp"],
                "env": dict(management.spec()["env"])}
    from engine.chat_message_mcp import bridge_from_env, ChatMessageError, URL_ENV, TOKEN_ENV, TARGETS_ENV
    try:
        url, token, targets = bridge_from_env()
    except ChatMessageError:
        return None
    return {"command": engine_python(), "args": ["-m", "engine.chat_message_mcp"],
            "env": {"PYTHONPATH": str(ENGINE_ROOT), "PYTHONUNBUFFERED": "1",
                    URL_ENV: url, TOKEN_ENV: token, TARGETS_ENV: os.environ[TARGETS_ENV]}}


def _servers_from_mcps(mcps):
    servers = set()
    if not isinstance(mcps, list):
        return servers
    for item in mcps:
        if not isinstance(item, dict):
            continue
        server = str(item.get("server") or "").strip()
        name = str(item.get("name") or "").strip()
        if server:
            servers.add(server)
        elif name in (
            ASK_TOOL,
            PRINT_TOOL,
            LEGACY_ASK_TOOL,
            SCREENSHOT_TOOL,
            KEYS_TOOL,
            MOUSE_TOOL,
            BROWSER_TOOL,
            PDF_TOOL,
            AUDIO_TOOL,
            SPAWN_TOOL,
        ):
            servers.add("YAAM")
    return servers


def _YAAM_tools_from_mcps(mcps):
    names = []
    seen = set()
    if not isinstance(mcps, list):
        return names
    for item in mcps:
        if not isinstance(item, dict):
            continue
        server = str(item.get("server") or "").strip()
        name = str(item.get("name") or "").strip()
        if name == LEGACY_ASK_TOOL and server in ("", "YAAM"):
            name = ASK_TOOL
            server = "YAAM"
        if server and server != "YAAM":
            continue
        if name not in (
            ASK_TOOL,
            PRINT_TOOL,
            SCREENSHOT_TOOL,
            KEYS_TOOL,
            MOUSE_TOOL,
            BROWSER_TOOL,
            PDF_TOOL,
            AUDIO_TOOL,
            SPAWN_TOOL,
        ):
            continue
        if name in seen:
            continue
        seen.add(name)
        names.append(name)
    return names


@contextmanager
def llm_mcp(provider, mcps=None, *, chat_preview_root=None, chat_messages=False):
    from engine.subagent_name_mcp import naming_scope
    from engine.chat_isolation import current_scope
    from engine.live_scope import live_scope_bridge, live_scope_env

    scope = current_scope()
    granted_tools = set()
    if scope:
        if scope.get("subagent_parent_chat_id"):
            mcps = scope.get("mcp_servers", [])
        selected = {(item["server"], item["name"]) for item in mcps_from_kb_refs(mcps)}
        mcps = [item for item in BUILTIN_MCPS if (item["server"], item["name"]) in selected]
        from engine import rdp_client_mcp as rdp
        for item in mcps:
            if item == rdp.RDP_MCP:
                if rdp.current_bridge() is not None:
                    granted_tools.update((rdp.SERVER, tool) for tool in rdp.TOOLS)
            else:
                granted_tools.add((item["server"], item["name"]))
    # The isolation server's host bridge: reads of selections and the user's
    # approval of access requests. A chat turn already owns one; reuse it.
    needs_bridge = scope is not None and not live_scope_env()
    from engine.native_mcp_routing import routing_scope
    token = _CHAT_KB_TOOLS.set(frozenset(granted_tools))
    try:
        with (live_scope_bridge(scope) if needs_bridge else nullcontext()), naming_scope() as names, routing_scope(scope, provider) as router:
            with _llm_mcp(provider, mcps, chat_preview_root=chat_preview_root, chat_messages=chat_messages,
                          naming_spec=names.spec(), routing_env=router.env() if router else None) as result:
                yield result
    finally:
        _CHAT_KB_TOOLS.reset(token)


@contextmanager
def _llm_mcp(provider, mcps=None, *, chat_preview_root=None, chat_messages=False, naming_spec=None, routing_env=None):
    extra_argv = []
    extra_env = {}
    from engine.chat_message_mcp import CHILD_TOKEN_ENV
    if CHILD_TOKEN_ENV in os.environ:
        # This credential belongs only to the Python host. Native CLIs and
        # their MCP children receive no authority to choose a sender identity.
        extra_env[CHILD_TOKEN_ENV] = ""
    cleanup = []
    servers = _servers_from_mcps(mcps)
    tools = _YAAM_tools_from_mcps(mcps)
    from engine.references_mcp import SERVER as references_server
    extra_servers = {references_server: {
        "command": engine_python(), "args": ["-m", "engine.references_mcp"],
        "env": {"PYTHONPATH": str(ENGINE_ROOT), "PYTHONUNBUFFERED": "1"},
    }}
    from engine.chat_isolation import current_scope
    from engine.conversation_isolation_mcp import SERVER as isolation_server, server_spec
    scope = current_scope()
    scope_env = None
    if scope is not None:
        from engine.scope_transport import scope_environment
        scope_env = scope_environment(scope)
        extra_servers[isolation_server] = server_spec(scope, scope_env=scope_env)
    if naming_spec:
        extra_servers["YAAM_subagent_name_sys"] = naming_spec
    # The task list belongs to a chat turn: the chat transport opens its bridge
    # before the provider starts. Workflows and compaction have no task list.
    from engine.chat_task_mcp import SERVER as task_server, current_bridge as current_task_bridge
    task_bridge = current_task_bridge()
    if task_bridge is not None:
        extra_servers[task_server] = task_bridge.spec()
    from engine.notification_mcp import SERVER as notification_server, current_bridge as current_notification_bridge
    notification_bridge = current_notification_bridge()
    if notification_bridge is not None:
        extra_servers[notification_server] = notification_bridge.spec()
    from engine import rdp_client_mcp
    rdp_bridge = rdp_client_mcp.current_bridge()
    if rdp_bridge is not None and rdp_client_mcp.SERVER in servers:
        extra_servers[rdp_client_mcp.SERVER] = rdp_bridge.spec(routed=bool(routing_env))
    from engine.manage_chat_mcp import SERVER as manage_server, current_bridge as current_manage_bridge
    manage_bridge = current_manage_bridge()
    if manage_bridge is not None:
        extra_servers[manage_server] = manage_bridge.spec()
        extra_servers[references_server]["env"].update(extra_servers[manage_server]["env"])
        if scope:
            from engine.chat_terminal_mcp import SERVER as terminal_server
            terminal_env = {"PYTHONPATH": str(ENGINE_ROOT), "PYTHONUNBUFFERED": "1"}
            if routing_env and _host_is_mcp_python(engine_python()):
                # The host already loads the same SDK in _check_yaam_mcp_runtime.
                from engine.chat_terminal_stdio import ENV as terminal_stdio
                terminal_env[terminal_stdio] = "1"
            elif not routing_env:
                terminal_env.update(manage_bridge.spec()["env"], YAAM_CHAT_TERMINAL_KEY=manage_bridge.terminal_key)
            extra_servers[terminal_server] = {"command": engine_python(), "args": ["-m", "engine.chat_terminal_mcp"],
                                              "env": terminal_env}
            from engine.post_message_editing_mcp import SERVER as edit_server
            extra_servers[edit_server] = {**manage_bridge.spec(), "args": ["-m", "engine.post_message_editing_mcp"]}
            from engine.chat_title_summary_mcp import SERVER as title_server
            extra_servers[title_server] = {**manage_bridge.spec(), "args": ["-m", "engine.chat_title_summary_mcp"]}
    from engine.chat_preview_mcp import FILE_PREVIEW_SERVER, HTML_RENDER_SERVER
    for kind, name in (("file", FILE_PREVIEW_SERVER), ("html", HTML_RENDER_SERVER)):
        preview = _preview_server(chat_preview_root, scope_env=scope_env, kind=kind)
        if preview:
            extra_servers[name] = preview
    if "YAAM_whiteboard" in servers:
        extra_servers["YAAM_whiteboard"] = whiteboard_server_command()
    if "YAAM_help_studying_docs" in servers:
        extra_servers["YAAM_help_studying_docs"] = study_docs_server_command()
    from engine.chat_message_mcp import SERVER as message_server
    message_spec = _chat_message_spec() if chat_messages or manage_bridge is not None else None
    if message_spec:
        extra_servers[message_server] = message_spec
    if routing_env:
        from engine.file_access_hook import _HOST_SERVERS
        for name, spec in extra_servers.items():
            if name.lower() in _HOST_SERVERS:
                spec["env"] = {**spec.get("env", {}), **routing_env}
    _check_yaam_mcp_runtime()
    if provider in ("claude", "qwen", "antigravity"):
        path = _write_claude_config(
            tools, include_YAAM="YAAM" in servers, extra_servers=extra_servers,
            always_load=provider == "claude",
        )
        # Qwen uses the same stdio schema; Antigravity consumes it from its
        # isolated configuration directory rather than a command-line flag.
        if provider == "antigravity":
            extra_env = {"YAAM_MCP_CONFIG_FILE": path}
        else:
            extra_argv = ["--mcp-config", path]
            if provider == "claude":
                # Only the injected servers: user, project and plugin MCP
                # configurations of the CLI are not loaded into a chat.
                extra_argv.append("--strict-mcp-config")
                # Claude's own default connect wait is 5s (MCP_CONNECT_TIMEOUT_MS).
                extra_env = {"MCP_CONNECT_TIMEOUT_MS": "30000"}
                from engine.conversation_isolation_mcp import child_instructions
                extra_argv.extend(["--forward-subagent-text", "--append-subagent-system-prompt", child_instructions()])
            else:
                # Qwen has no strict switch; its allow list limits the servers
                # to the injected names, whatever its settings or extensions add.
                extra_argv.extend("--allowed-mcp-server-names=" + name
                                  for name in json.loads(Path(path).read_text(encoding="utf-8"))["mcpServers"])
        allowed_tools = [f"mcp__{server}__{tool}" for server, names in system_tool_catalog().items()
                         if server in extra_servers for tool in names]
        if provider == "antigravity":
            # The TUI prompt becomes usable before MCP initialization finishes.
            # Describe the exact native schemas it must publish before a turn.
            required = {}
            for tool in allowed_tools:
                _, server, name = tool.split("__", 2)
                required.setdefault(server, []).append(name)
            extra_env["YAAM_REQUIRED_MCP_TOOLS"] = json.dumps(required)
        if allowed_tools and provider != "antigravity":
            extra_argv.extend(["--allowed-tools" if provider == "qwen" else "--allowedTools", *allowed_tools])
            extra_argv.extend(f"mcp__{server}__{name}" for server, name in sorted(selected_chat_tools()))
        cleanup.append(lambda: Path(path).unlink(missing_ok=True))
    elif provider == "openai":
        extra_argv = _codex_flags(tools, include_YAAM="YAAM" in servers, extra_servers=extra_servers)
    elif provider == "grok":
        from engine.grok_auth import credential_env
        home = _write_grok_home(tools, include_YAAM="YAAM" in servers, extra_servers=extra_servers)
        # The session token is renewed in place: a private copy of auth.json
        # would keep the rotated refresh token for itself and lose it with the home.
        extra_env = {"GROK_HOME": str(home), **credential_env()}
        cleanup.append(lambda: shutil.rmtree(home, ignore_errors=True))
    from engine.subagent_capabilities import native_launch_environment
    extra_env.update(native_launch_environment(provider))
    if CHILD_TOKEN_ENV in os.environ:
        extra_env[CHILD_TOKEN_ENV] = ""
    try:
        yield extra_argv, extra_env
    finally:
        for fn in cleanup:
            try:
                fn()
            except OSError:
                pass
