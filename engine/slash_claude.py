"""Claude's native menu, SDK command metadata and safe YAAM dispatch.

The caller supplies the executable resolved by the host. A chat's working
directory, project settings and model-provided argv are never discovery inputs.
"""
from __future__ import annotations

import copy
from functools import lru_cache
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from engine.errors import EngineError
from engine.slash import _entry, find_command, parse_help, plain_terminal_output

# Visible entries in the Commands tab of /help, with no user or project customizations.
_TUI_VERSION = "2.1.328"
_TUI = """
add-dir | Add a working directory
auto-mode-setup | Teach auto mode about your environment
autocompact | Set how full the context gets before auto-summarizing
background bg | Send this session to the background and free the terminal
batch | Plan a large change; background agents each open a PR
branch | Create a branch of the current conversation at this point
btw | Ask a side question without interrupting Claude
bug share | Report a bug or share your session
cd | Move this session to a new working directory
claude-api | Build and debug apps that use the Claude API
clear new reset | Start a new session with empty context; previous session stays on disk (resumable with /resume)
code-review review | Review the current diff or a PR for bugs
color | Set the prompt bar color for this session
compact | Free up context by summarizing the conversation so far
config settings | Open settings
context | Show what fills the context
copy | Copy the last response to clipboard (/copy 2 for the one before)
dataviz | Chart and dashboard design guidance
debug | Turn on debug logging and investigate problems
deep-research | Deep research harness — fan-out web searches, fetch sources, adversarially verify claims, synthesize a cited report. (dynamic workflow)
diff | Toggle the diff panel showing uncommitted changes
doctor checkup | Health-check your setup and fix issues: installation, unused extensions, duplicated or bloated memory files, slow hooks, updates, permissions
effort | Set the model's effort level
exit quit | Exit the CLI
export | Export this session to a file or clipboard
fast | Toggle fast mode
feedback | Send feedback to Anthropic or report a bug
fewer-permission-prompts | Pre-approve safe read-only commands based on your usage
focus | Toggle focus view: just your prompt, summary, and response
fork | Copy this conversation into a new background session and keep working here
goal | Set a goal Claude checks before stopping
help | Show help and available commands
hooks | View hook configurations for tool events
ide | Manage IDE integrations and show status
init | Initialize a new CLAUDE.md file with codebase documentation
insights | Generate a report analyzing your Claude Code sessions
keybindings | Open your keyboard shortcuts file
list-agents peers | List subagents, teammates, and other Claude sessions you can message
login | Switch Anthropic accounts
logout | Sign out from your Anthropic account
loop proactive | Repeat a prompt or command on an interval (e.g. /loop 5m /foo)
mcp | Manage MCP servers
memory | Edit CLAUDE.md files and memory settings
mobile android ios | Show QR code to download the Claude mobile app
model | Select the Claude model
output-style | List output styles or switch to one
permissions allowed-tools | Manage allow and deny tool permission rules
plan | Turn on plan mode or view the plan
plugin marketplace plugins | Manage Claude Code plugins
plugin-authoring | Write a mod: a live pane, view or behaviour change in Claude Code
powerup | Learn Claude Code features in short lessons
radio | Listen to Claude FM lo-fi radio
recap | Generate a one-line session recap now
release-notes | View release notes
reload-plugins | Activate pending plugin changes in the current session
reload-skills | Pick up skills added or changed on disk during this session
rename name | Rename the current conversation
resume continue | Resume a previous session
rewind checkpoint undo | Restore earlier code, conversation, or both
run | Launch this project’s app to see your change working
run-skill-generator | Create a skill that knows how to run this project’s app
sandbox | Configure the native terminal sandbox
security-review | Complete a security review of the pending changes on the current branch
simplify | Clean up the changed code without changing behavior
skills | List available skills
status | Show version, account, model, MCP servers, and setup warnings
statusline | Set up the status line
stickers | Check Claude Code sticker availability
subtask | Send a subagent off with your full context; its result comes back here
tasks bashes | View and manage everything running in the background
team-onboarding | Help teammates ramp on Claude Code with a guide from your usage
terminal-setup | Set up Shift+Enter for newlines
theme | Change the theme
tui | Set the terminal UI renderer (classic | fullscreen)
update-config | Change settings: hooks, permissions, environment variables
usage cost stats | Show session cost, plan usage, and activity stats
verify | Try your change and report if it works
workflow-authoring | Load the reference for writing Workflow tool scripts
workflows | Browse running and completed workflows
"""
# The installed SDK's system/init.skills. initialize.commands also contains
# local commands. Treating every command in that list as a skill is unsafe.
_BUILTIN_SKILLS = frozenset("""
    deep-research dataviz update-config verify debug code-review simplify batch
    fewer-permission-prompts doctor loop claude-api workflow-authoring run
    run-skill-generator plugin-authoring
""".split())
# SDK prompt commands outside init.skills. The host still needs the actual chat
# transport and scope. Insights reads native account-wide session history.
_PROMPT_COMMANDS = {"init", "security-review", "team-onboarding"}
_COMPOSER = {"add-dir", "clear", "compact", "copy", "effort", "exit", "model",
             "permissions", "rename", "resume", "plan"}
_YAAM = {"help", "context", "export", "mcp", "status", "tasks", "list-agents", "skills",
         "mobile", "release-notes", "hooks"}
_HINTS = {
    "add-dir": "[directory]", "background": "[prompt]", "btw": "<question>",
    "cd": "[directory]", "compact": "[instructions]", "config": "[key=value ...]",
    "context": "[all]", "copy": "[N]", "effort": "[level]", "export": "[filename]",
    "help": "[command]", "model": "[model]", "resume": "[session]",
}
_REASONS = {
    "agents": "Claude removed the /agents wizard. The CLI inspection form is /agents --json.",
    "heapdump": "Claude writes the process heap to the Desktop. Its contents can extend beyond this chat.",
    "insights": "Claude analyzes the entire profile history. This chat only has access to its own conversation.",
    "workflow-launch-exec": "Requires a workflow_launch event from a server-launched Claude session.",
    "usage": "Session costs and activity require the current Claude process. A fresh process reports zero usage.",
    "recap": "The native recap requires the current Claude session's messages.",
    "goal": "Set the goal on the live Claude process that continues this conversation.",
    "reload-plugins": "Reloading extension code requires the live Claude process and scope checks on plugin loading.",
    "reload-skills": "Claude rescans skill directories outside the chat's file access hooks.",
    "auto-mode-setup": "The native setup wizard can read files and change permission rules before a model turn.",
}
_NAME = re.compile(r"[a-z][a-z0-9_-]*\Z")
_METADATA_FLAGS = ("--bare", "--safe-mode", "--restricted", "--setting-sources", "",
                   "--strict-mcp-config", "--tools", "", "--no-session-persistence", "-p",
                   "--verbose", "--input-format", "stream-json", "--output-format", "stream-json")


def _isolated(binary, args, stdin="", timeout=5):
    """Fixed metadata/local help probes only; never use the caller's project."""
    from engine.chat_isolation import current_scope
    from engine.chat_isolation import access_scope_file
    parent = os.environ.get("YAAM_CHAT_TEMP_DIR") or None
    if current_scope():
        # The host launch directory is protected from chat writes, including
        # overlapping runs. A project or chat can write its own ordinary tmp.
        scope_file = access_scope_file()
        if scope_file is None:
            raise EngineError("Claude metadata requires a host-owned launch directory.")
        parent = scope_file.parent
    with tempfile.TemporaryDirectory(prefix="claude-menu-", dir=parent) as directory:
        root = Path(directory)
        for part in ("profile", "tmp", "work"):
            (root / part).mkdir()
        env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "WINDIR") if k in os.environ}
        env.update(HOME=directory, USERPROFILE=directory, TMPDIR=str(root / "tmp"),
                   TMP=str(root / "tmp"), TEMP=str(root / "tmp"),
                   CLAUDE_CONFIG_DIR=str(root / "profile"), CLAUDE_CODE_TMPDIR=str(root / "tmp"),
                   CLAUDE_SECURESTORAGE_CONFIG_DIR=str(root / "profile"),
                   DISABLE_AUTOUPDATER="1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                   CLAUDE_CODE_DISABLE_AUTO_MEMORY="1", ANTHROPIC_BASE_URL="http://127.0.0.1:1",
                   GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        try:
            proc = subprocess.run([binary, *args], input=stdin, text=True, encoding="utf-8",
                                  errors="replace", capture_output=True, timeout=timeout,
                                  cwd=root / "work", env=env)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise EngineError("Claude did not respond to the metadata request.") from exc
    return proc.returncode, proc.stdout, proc.stderr


def _sdk_events(binary, request, timeout=5):
    code, stdout, _ = _isolated(binary, _METADATA_FLAGS, json.dumps(request) + "\n", timeout)
    if code:
        raise EngineError("Claude did not return valid SDK metadata.")
    try:
        return [v for line in stdout.splitlines() if line.strip() and isinstance(v := json.loads(line), dict)]
    except ValueError as exc:
        raise EngineError("Invalid JSON response from Claude.") from exc


@lru_cache(maxsize=8)
def _inventory(binary, identity):
    events = _sdk_events(binary, {"type": "control_request", "request_id": "yaam-menu",
                                  "request": {"subtype": "initialize"}})
    for event in events:
        response = event.get("response")
        if (event.get("type") == "control_response" and isinstance(response, dict)
                and response.get("request_id") == "yaam-menu" and response.get("subtype") == "success"):
            metadata = response.get("response")
            break
    else:
        raise EngineError("Missing Claude command catalog initialization receipt.")
    if not isinstance(metadata, dict) or not isinstance(metadata.get("commands"), list):
        raise EngineError("Invalid Claude command catalog.")
    version = metadata.get("claude_code_version")
    known = version == _TUI_VERSION
    commands = {}
    if known:
        for line in _TUI.strip().splitlines():
            tokens, description = line.split(" | ", 1)
            name, *aliases = tokens.split()
            commands[name] = _entry(name, description, _HINTS.get(name, ""), aliases)
    for row in metadata.get("commands", []):
        name = row.get("name") if isinstance(row, dict) else None
        if not isinstance(row, dict) or row.get("builtin") is not True or not isinstance(name, str) or not _NAME.fullmatch(name):
            continue
        raw_aliases = row.get("aliases")
        aliases = [a for a in raw_aliases if isinstance(a, str) and _NAME.fullmatch(a)] if isinstance(raw_aliases, list) else []
        existing = commands.get(name, {})
        aliases.extend(s[1:] for s in existing.get("aliases", []))
        hint = _HINTS.get(name, row.get("argumentHint"))
        description = existing.get("description") or row.get("description")
        item = _entry(name, description if isinstance(description, str) else "",
                      hint if isinstance(hint, str) else "", aliases)
        item["sdk"] = True
        commands[name] = item
    for name, item in commands.items():
        sdk = item.setdefault("sdk", False)
        if name in _COMPOSER:
            mode = "composer"
        elif name in _YAAM:
            mode = "yaam"
        elif known and sdk and name in _BUILTIN_SKILLS | _PROMPT_COMMANDS:
            mode = "prompt"
        elif known and name == "output-style":
            mode = "local"
        elif sdk:
            mode = "session"
        else:
            mode = "tui"
        kind = "tui"
        if sdk:
            kind = "sdk"
            if known:
                kind = "prompt" if name in _BUILTIN_SKILLS | _PROMPT_COMMANDS | {"insights"} else "local"
        if mode == "tui":
            item["description"] += " (Claude terminal only.)"
        item.update(executionMode=mode, nativeKind=kind, sdkSkill=bool(known and sdk and name in _BUILTIN_SKILLS),
                    source="claude-native", cliVersion=version)
    return sorted(commands.values(), key=lambda item: item["name"])


def list_native_commands(binary, cwd):
    """Return fresh YAAM records for the built-in Claude slash namespace only."""
    # Do not let caller mutations or replacement/upgrades of the executable
    # poison the process-wide cache. Inventory has no per-user/project data.
    path = Path(binary).absolute()
    try:
        stat = path.stat()
        return copy.deepcopy(_inventory(str(path), (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns)))
    except (OSError, EngineError):
        # This is an additive namespace. The normal --help catalog stays valid
        # on older CLIs and temporary initialization failures are retried.
        return []


def _result(mode, message, code=0, **extra):
    return {"code": code, "stdout": message if not code else "", "stderr": message if code else "",
            "output": message, "slash": True, "executionMode": mode,
            **({"detail": message} if code else {}), **extra}


def _help(commands, item):
    if item:
        aliases = ", ".join(item["aliases"])
        return _result("help", "\n".join(filter(None, (item["usage"], item["description"],
                        "Alias: " + aliases if aliases else "", "YAAM mode: " + item["executionMode"]))))
    return _result("help", "\n".join(f"{row['usage']}  {row['description']}" for row in commands))


def _chat_report(name, args, context):
    from engine.slash_context import (_chat_data, _inside_output, _message_text, _scope,
                                     _task_report, _write_output, _write_unique)
    scope, root = _scope()
    payload = context.get("payload") or {}
    if name == "mcp":
        if args not in ([], ["list"]):
            return _result("session", "Changing MCP connections requires the live Claude session.", 2)
        from engine.mcp_inject import _servers_from_mcps
        servers = sorted(_servers_from_mcps(scope.get("mcp_servers", [])))
        return _result("yaam", "MCP servers selected for this chat (automatic host services excluded):\n"
                       + ("\n".join(servers) or "(no servers selected)"))
    if name == "hooks" and not args:
        from engine.file_access_hook import claude_settings
        from engine.chat_isolation import access_scope_file
        scope_file = access_scope_file()
        if scope_file is None:
            return _result("yaam", "The current chat has no active Claude file access hook.", 2)
        hooks = claude_settings(scope_file)
        entries = [f"{event}: {group['matcher']}" for event, groups in hooks.items() for group in groups]
        return _result("yaam", "Claude hooks supplied by YAAM:\n" + "\n".join(entries))
    if name == "status" and not args:
        return _result("yaam", "\n".join(("YAAM chat status", "Provider: Claude",
                       "Model: " + str(context.get("model") or "default"),
                       "Permissions: " + str(context.get("permission_mode") or "unspecified"))))
    data = _chat_data(scope, context)
    if name in ("tasks", "list-agents") and not args:
        if scope.get("subagent_parent_chat_id"):
            return _result("yaam", "A child chat cannot inspect agents in other chats.", 2)
        return _result("yaam", _task_report(data, context))
    if name == "context" and args in ([], ["all"]):
        from engine.context import _nonneg_int
        model = context.get("model") or data.get("model")
        current = payload.get("commandContext") or {}
        messages = [m for m in data["messages"] if isinstance(m, dict)]
        rows = [current.get("contextUsage"), *(m.get("context") for m in reversed(messages))]
        measured = next((v for v in rows if isinstance(v, dict) and v.get("provider") == "claude"
                         and v.get("model") == model and v.get("usedKnown") is True
                         and _nonneg_int(v.get("used")) is not None), None)
        lines = ["YAAM conversation context", f"Messages: {len(messages)}"]
        if measured:
            label = "Last recorded CLI usage"
            if current.get("contextInvalidated") or data.get("contextInvalidated"):
                label += " (before conversation changes)"
            lines.append(f"{label}: {measured['used']} tokens")
            if measured.get("totalEstimated") is False and _nonneg_int(measured.get("total")):
                lines.append(f"Recorded capacity: {measured['total']} tokens")
        else:
            lines.append("No CLI measurement is available for this conversation and model.")
        if args:
            lines += [f"{i}. {m.get('role', '')}: {len(_message_text(m))} characters"
                      for i, m in enumerate(messages, 1)]
        return _result("yaam", "\n".join(lines))
    if name == "export" and len(args) <= 1:
        content = "\n\n".join(str(m.get("role") or "message") + "\n" + _message_text(m)
                              for m in data["messages"] if isinstance(m, dict)) + "\n"
        if args:
            path = _inside_output(args[0], root)
            _write_output(root, path, content, scope["root"])
        else:
            path = _write_unique(root, "conversation-", ".txt", content, root, scope["root"])
        return _result("yaam", "Exported conversation to: " + str(path), path=str(path))
    return _result("usage", "Unsupported arguments for /" + name + ".", 2)


def _local(binary, receipt, raw, timeout_ms, mode, prefix=""):
    # raw is a fixed host string. No user arguments reach this process.
    events = _sdk_events(binary, {"type": "user", "message": {"role": "user", "content": raw},
                                  "session_id": "", "parent_tool_use_id": None},
                         max(0.001, (timeout_ms or 5000) / 1000))
    for event in events:
        if (event.get("type") == "result" and event.get("local_command") == receipt
                and event.get("is_error") is False and isinstance(event.get("result"), str)):
            return _result(mode, prefix + event["result"])
    return _result(mode, "Claude did not confirm the requested local command.", 2)


def native_prompt_content(prepared_context, raw):
    """For an already matched prompt-mode command in run_claude_interactive.

    The native stream-json parser inspects the last content block. Preserve
    raw spelling, quotes and argument whitespace. Keep history and host hints
    in the preceding user block, with their original privilege level. Callers
    retain the normal scoped transport, selected tools and approval callbacks.
    """
    if not isinstance(raw, str) or not raw.startswith("/"):
        raise EngineError("Missing raw Claude command.")
    return ([{"type": "text", "text": prepared_context}] if prepared_context else []) + [
        {"type": "text", "text": raw}]


def start_session_command(control, request):
    """Run a local SDK operation against the idle process that owns its state."""
    import time
    import uuid
    from engine.live_provider import has_pending_work
    owner = control.owner
    raw = request.get("sourceText")
    match = re.fullmatch(r"/(autocompact|color|goal|recap|usage|cost|stats|output-style)(?:[ \t]+([^\x00-\x1f]*))?",
                         raw if isinstance(raw, str) else "", re.I)
    if not match or owner.provider != "claude":
        raise ValueError("Unknown Claude session command.")
    name = match[1].lower()
    session_id = owner.state.get("claude_session_id")
    if (not session_id or control.targets or not getattr(owner.session, "completed", False)
            or has_pending_work(owner.state)):
        raise ValueError("Wait for the current response and subagents before running this command.")
    receipt = {"cost": "usage", "stats": "usage", "output-style": "output_style"}.get(name, name)
    item = {**request, "threadId": "/root", "nativeSession": session_id, "receipt": receipt,
            "inputId": str(uuid.uuid4()), "started": time.monotonic()}
    control.targets.add("/root")
    control._lock("/root", True)
    control.checkpoints["/root"] = item
    try:
        owner.process.send({"type": "user", "uuid": item["inputId"], "session_id": session_id,
                            "parent_tool_use_id": None, "message": {"role": "user", "content": raw}})
    except (OSError, EOFError) as error:
        control._reply(item, ok=False, detail=str(error))


def session_command_event(control, item, event):
    from engine.claude_context_control import matches_input
    if (event.get("type") != "result" or event.get("historical") or event.get("isReplay")
            or event.get("parent_tool_use_id") or event.get("session_id") != item["nativeSession"]
            or not matches_input(event, item["inputId"])):
        return False
    if event.get("local_command") != item["receipt"]:
        control._reply(item, ok=False, slash=True, detail="Claude did not confirm the requested local operation.")
    else:
        result = _result("live-session", str(event.get("result") or ""), 1 if event.get("is_error") else 0)
        control._reply(item, ok=result["code"] == 0, **result)
    return True


def execute_scoped_cli_command(binary, invocation, cwd, timeout_ms, request_context):
    """For the legacy Claude CLI branch, after resolving the executable.

    Return None outside chat scope. In scope the native CLI can read files or
    start configured servers without a model tool call. Use a fixed read-only
    form or report the limitation; never hand arbitrary argv to that branch.
    """
    from engine.chat_isolation import current_scope
    if not current_scope():
        return None
    name = invocation["name"].lstrip("/").lower()
    args = list(invocation.get("args") or [])
    timeout = max(0.001, (timeout_ms or 5000) / 1000)
    if args and args[-1] in ("-h", "--help"):
        command_path = [name, *args[:-1]]
        if len(command_path) > 4 or any(not _NAME.fullmatch(part) for part in command_path):
            return _result("help", "Only published subcommand names can precede --help.", 2)
        prefix = []
        for part in command_path:
            code, help_text, _ = _isolated(binary, [*prefix, "--help"], timeout=timeout)
            if code or not find_command(parse_help(help_text), part):
                return _result("help", "Unknown Claude CLI subcommand.", 2)
            prefix.append(part)
        code, stdout, stderr = _isolated(binary, [*prefix, "--help"], timeout=timeout)
        return _result("help", plain_terminal_output(stdout or stderr).strip(), code)
    if name == "mcp" and args in ([], ["list"]):
        return _chat_report("mcp", args, request_context or {})
    if ((name in ("plugin", "plugins") and args in ([], ["list"], ["list", "--json"])) or
            (name == "agents" and all(arg in ("--json", "--all") for arg in args))):
        # These printable forms use the existing per-chat provider home.
        return None
    if name == "auto-mode" and args == ["defaults"]:
        code, stdout, stderr = _isolated(binary, ["--bare", "--safe-mode", "auto-mode", "defaults"], timeout=timeout)
        return _result("cli", plain_terminal_output(stdout or stderr).strip(), code)
    if name in ("plugin", "plugins", "mcp", "agents", "doctor"):
        return _result("scope", f"Claude CLI /{name} runs outside model tool approvals. "
                       "This form has no chat-scoped execution path.", 2)
    return None


def execute_native_command(binary, invocation, cwd, timeout_ms, request_context):
    """Handle a native invocation. None means a distinct CLI subcommand.

    Call this *before* legacy argument preparation. A None return selects the
    caller's CLI permission policy; it never authorizes unrestricted argv.
    Prompt forms require the host's normal scoped chat turn, before entering
    the one-shot dispatcher. This function never launches a model or a PTY.
    """
    context = request_context or {}
    commands = list_native_commands(binary, cwd)
    token = invocation["name"].lstrip("/").lower()
    item = find_command(commands, token)
    args = invocation.get("args") or []
    if not item:
        advertised = invocation.get("command") or {}
        if advertised.get("source") == "claude-native" and not advertised.get("cliCommand"):
            return _result("scope", "Claude could not confirm this command in the current catalog.", 2)
        return None
    name = item["name"][1:]
    # Only the actual CLI spelling (not a TUI-only alias) gets CLI help.
    cli = token in ("agents", "doctor", "mcp", "plugin", "plugins")
    if cli and args in (["--help"], ["-h"]):
        code, stdout, stderr = _isolated(binary, (token, "--help"), timeout=max(0.001, (timeout_ms or 5000) / 1000))
        return _result("help", plain_terminal_output(stdout or stderr).strip(), code)
    if name == "config" and args in (["--help"], ["-h"]):
        return _local(binary, "config", "/config --help", timeout_ms, "help")
    if name == "output-style" and not args:
        return _local(binary, "output_style", "/output-style", timeout_ms, "local",
                      prefix="Built-in Claude output styles (temporary profile):\n")
    if cli and args and (token in ("plugin", "plugins", "agents") or
                         token == "mcp" and args[0] not in ("reconnect", "enable", "disable") or
                         token == "doctor" and args[0].startswith("-")):
        return execute_scoped_cli_command(binary, invocation, cwd, timeout_ms, context)
    if args in (["--help"], ["-h"]):
        return _help(commands, item)
    if name == "help":
        if not args:
            return _help(commands, None)
        topic = find_command(commands, args[0]) if len(args) == 1 else None
        return _help(commands, topic) if topic else _result("help", "Unknown Claude command.", 2)
    mode = item["executionMode"]
    if name == "mobile" and not args:
        return _result("yaam", "[Download Claude for mobile](https://claude.ai/mobile)")
    if name == "release-notes" and not args:
        version = item["cliVersion"]
        return _result("yaam", f"[Claude Code {version} release notes](https://github.com/anthropics/claude-code/releases/tag/v{version})")
    if name == "plan" and not args:
        return _result("composer", "Choose Plan mode in the Claude permissions menu.", 2,
                       composerCommand="permissions", permissionMode="claude:plan")
    if name == "skills" and not args:
        names = [row["name"] for row in commands if row["sdkSkill"]]
        if not names:
            return _result("yaam", "This build has no verified list of built-in skills.", 2)
        return _result("yaam", "Built-in skills in the isolated Claude profile:\n" + "\n".join(names))
    if mode == "yaam":
        try:
            return _chat_report(name, args, context)
        except (EngineError, OSError, ValueError) as exc:
            return _result("yaam", str(exc), 2)
    if mode == "composer":
        return _result(mode, f"/{token} requires the YAAM chat composer.", 2, composerCommand=name)
    if mode == "prompt":
        return _result(mode, f"/{token} requires a Claude turn with this chat's tools, permissions and scope.", 2)
    detail = _REASONS.get(name)
    if not detail:
        detail = (f"/{token} opens the Claude terminal UI. YAAM has no scoped terminal transport for this command."
                  if mode == "tui" else f"/{token} requires the current Claude session. Changes made in a new process would be discarded.")
    return _result(mode, detail, 2)
