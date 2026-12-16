"""Codex terminal-menu additions to YAAM's live CLI catalog.

Merge these records by name with the CLI records, keeping the CLI metadata
for explicit subcommands and flags. Pass the match_slash invocation to
execute_native_command. None means continue with the ordinary CLI dispatcher.
"""
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import re
import sys
import tempfile

from engine.chat_isolation import current_scope
from engine.errors import EngineError
from engine.slash import _entry, parse_invocation


# Public menu observed on 0.170.0. Usage and debug-config also accept typed
# input when hidden in the popup. Model, account and feature gates can vary.
_MENU = {
    "agents": "Open the agent command center.",
    "app": "Continue this session in the desktop app.",
    "approve": "Retry a recently denied approval.",
    "archive": "Archive this session.",
    "cd": "Change the session's working directory.",
    "clear": "Clear the terminal and start a new chat.",
    "compact": "Compact this conversation.",
    "config": "Edit Codex preferences.",
    "copy": "Copy a response or selection.",
    "daemon": "Manage the local background server.",
    "daybreak": "Manage Daybreak access.",
    "debug-config": "Inspect configuration layers and requirements.",
    "delete": "Delete the current session.",
    "diff": "Inspect the working tree including untracked files.",
    "exit": "Exit the interactive session.",
    "experimental": "Inspect experimental features.",
    "export": "Export this conversation as Markdown.",
    "fast": "Select Fast service when the model offers it.",
    "feedback": "Prepare a diagnostic report.",
    "fork": "Branch the current conversation.",
    "goal": "View or set the current goal.",
    "hooks": "Inspect lifecycle hooks.",
    "ide": "Attach context from an IDE.",
    "import": "Import Claude Code settings and conversations.",
    "init": "Generate AGENTS.md for the project.",
    "keymap": "Customize terminal keyboard shortcuts.",
    "logout": "Sign out of Codex.",
    "mcp": "Inspect MCP servers and tools.",
    "memories": "Configure Codex memory.",
    "mention": "Mention a file in the composer.",
    "model": "Select a model and reasoning effort.",
    "new": "Start a new chat.",
    "permissions": "Choose the current permission mode.",
    "pets": "Choose a terminal pet.",
    "plan": "Switch to Plan mode.",
    "plugins": "Browse available plugins.",
    "presets": "Manage reusable prompts and commands.",
    "ps": "List this session's background terminals.",
    "pwd": "Show the working directory.",
    "raw": "Toggle raw terminal scrollback.",
    "recap": "Summarize the current conversation.",
    "rename": "Rename this conversation.",
    "resume": "Resume a saved conversation.",
    "review": "Review changes in the working tree.",
    "side": "Start a side conversation.",
    "skills": "Select a skill.",
    "status": "Show chat settings and recorded context usage.",
    "statusline": "Customize the terminal status line.",
    "stop": "Stop this session's background terminals.",
    "subagents": "Select a subagent of this session.",
    "theme": "Choose a terminal theme.",
    "title": "Configure the terminal title.",
    "tui": "Choose the terminal UI for the next launch.",
    "usage": "View ChatGPT account usage.",
    "vim": "Toggle Vim editing in the composer.",
    "voice": "Configure voice mode.",
    "warnings": "Show this session's diagnostic warnings.",
    "worktree": "Continue in a new Git worktree.",
}
_ALIASES = {"cwd": "pwd", "clean": "stop", "pet": "pets", "btw": "side", "quit": "exit", "gooal": "goal"}
_COMPOSER = {"agents", "clear", "compact", "copy", "exit", "mention", "model", "new", "permissions",
             "rename", "resume", "usage"}
_VIEWS = {"mcp": "/mcp list", "plugins": "/plugin list", "experimental": "/features list"}
_OVERLAPS = {"agents", "app", "archive", "delete", "fork", "logout", "mcp", "resume", "review"}
_LIVE_DETAILS = {
    "approve": "Approval belongs to the live request and its permission bridge.",
    "ps": "Terminal inventory belongs to the process holding the live thread.",
    "stop": "Only the process holding the live thread can stop its terminals.",
    "review": "Starting a review requires the live turn's permission bridge.",
    "hooks": "The effective hook configuration belongs to the live provider launch.",
    "debug-config": "The active configuration layers belong to the live provider launch.",
}
_HINTS = {
    "cd": "[directory]", "export": "[file.md]", "goal": "[objective|pause|resume|clear]", "mcp": "[verbose|list]",
    "model": "[model]", "permissions": "[mode]", "rename": "[name]", "plan": "[prompt]",
    "side": "[question]", "voice": "[settings]",
}


def normalize_native_name(name):
    """Use before matching the unbounded /gooo…al alias in a catalog."""
    name = str(name or "").lstrip("/").lower()
    return "goal" if re.fullmatch(r"go+al", name) else _ALIASES.get(name, name)


def _entry_for(name):
    record = _entry(name, _MENU[name], _HINTS.get(name, ""),
                    [alias for alias, target in _ALIASES.items() if target == name])
    record.update(source="codex-tui", executionMode="interactive")
    if name in _COMPOSER:
        record.update(executionMode="composer", composerAction=name)
    elif name in _VIEWS:
        record.update(executionMode="cli-view", cliEquivalent=_VIEWS[name])
    elif name in ("pwd", "status", "export"):
        record["executionMode"] = "context"
    elif name in ("goal", "skills"):
        record["executionMode"] = "app-server"
        if name == "skills":
            record["description"] = "List built-in skills and SKILL.md files selected in this chat."
    else:
        record["description"] += " TUI action requires the connected Codex terminal in YAAM."
        if name in _LIVE_DETAILS:
            record["description"] += " " + _LIVE_DETAILS[name]
    if name in _OVERLAPS:
        record["cliOverlap"] = True
    if name == "goal":
        record["aliasPattern"] = "^/go+al$"
    return record


def list_native_commands(binary, cwd):
    """Return only TUI additions. The caller owns CLI discovery and versioning."""
    return [_entry_for(name) for name in sorted(_MENU)
            if name != "app" or sys.platform in ("darwin", "win32")]


def _result(mode, text, code=0):
    return {"slash": True, "executionMode": mode, "code": code, "output": text,
            "stdout": "" if code else text, "stderr": text if code else "",
            **({"detail": text} if code else {})}


def _cli_view(name, args, cwd, timeout_ms, context):
    from engine.slash import execute_slash

    help_requested = args in (["--help"], ["-h"])
    command = _VIEWS[name]
    if help_requested:
        command += " " + args[0]
    elif args:
        return _result("interactive", f"Use {command} with explicit CLI options.", 2)
    if not current_scope() and not help_requested:
        return _result("unavailable", "This view requires an active YAAM chat scope.", 2)
    if name == "mcp" and not help_requested:
        command += " --json"
    # The shared runner streams to stdout. Capture the native response before
    # exposing it: MCP JSON can contain environment values and credentials.
    with redirect_stdout(io.StringIO()):
        result = execute_slash("openai", command, cwd, timeout_ms, request_context=context)
    if result.get("code") != 0:
        return _result("cli-view", f"Codex could not complete {_VIEWS[name]}.", result.get("code") or 1)
    output = result.get("stdout", result.get("output")) or ""
    if name == "mcp" and not help_requested:
        try:
            rows = json.loads(output)
            if not isinstance(rows, list) or not all(isinstance(row, dict) and isinstance(row.get("name"), str)
                                                     for row in rows):
                raise ValueError()
        except ValueError:
            return _result("cli-view", "Codex returned an invalid MCP server list.", 1)
        output = "\n".join(row["name"] for row in rows) or "No MCP servers configured in this chat profile."
    return _result("help" if help_requested else "cli-view", output)


def _status(scope, cwd, context):
    from engine.slash_context import _chat_data

    model = context.get("model")
    lines = ["Codex · YAAM chat", f"Working directory: {cwd}"]
    for key, label in (("model", "Model"), ("effort", "Reasoning effort"), ("permission_mode", "Permissions")):
        if context.get(key):
            lines.append(f"{label}: {context[key]}")
    state = (context.get("payload") or {}).get("commandContext") or {}
    candidates = [state.get("contextUsage")]
    invalidated = state.get("contextInvalidated")
    if not candidates[0]:
        try:
            history = _chat_data(scope, context)
        except EngineError:
            history = {}
        candidates.extend(message.get("context") for message in reversed(history.get("messages", []))
                          if isinstance(message, dict) and message.get("role") == "assistant")
        invalidated = invalidated or history.get("contextInvalidated")
    for usage in candidates:
        if (isinstance(usage, dict) and usage.get("provider") == "openai" and usage.get("model") == model
                and usage.get("usedKnown") is True and type(usage.get("used")) is int and usage["used"] >= 0):
            label = "Last recorded context before changes" if invalidated else "Last recorded context"
            lines.append(f"{label}: {usage['used']:,} tokens")
            break
    else:
        lines.append("No recorded token count for this model.")
    return _result("context", "\n".join(lines))


def _rpc(process, number, method, params):
    process.send({"id": number, "method": method, "params": params})
    while True:
        event = process.receive()
        if event is None:
            continue
        if "method" in event and ("id" in event or event["method"] == "turn/started"):
            raise EngineError("Unexpected action requested during a Codex metadata operation.")
        if event.get("id") != number:
            continue
        if event.get("error") or not isinstance(event.get("result"), dict):
            # Diagnostics may contain configuration, filesystem paths or tokens.
            raise EngineError(f"Codex could not complete {method} for this chat.")
        return event["result"]


def _skills(process, home, scope):
    from engine.live_scope import read_selected_path
    # A native project scan can follow skill directories outside the chat.
    # Give the native loader only packaged skills and explicitly granted manifests.
    for index, path in enumerate(scope.get("read_paths", [])):
        if Path(path).name != "SKILL.md":
            continue
        data = read_selected_path(scope, path)
        if data.get("encoding") == "utf-8" and data.get("nextOffset") is None:
            target = home / "skills" / f"selected-{index}"
            target.mkdir(parents=True)
            (target / "SKILL.md").write_text(data["text"], encoding="utf-8")
    response = _rpc(process, 2, "skills/list", {"cwds": [str(home)], "forceReload": True})
    rows = response.get("data") or []
    if len(rows) != 1 or rows[0].get("cwd") != str(home) or rows[0].get("errors"):
        raise EngineError("Codex could not load the complete scoped skill catalog.")
    names = sorted({item["name"] for item in rows[0]["skills"] if item.get("enabled")})
    return _result("app-server", "Skills in this chat profile:\n" + ("\n".join(names) or "(none)"))


def _goal(process, args, identity):
    params = {"threadId": identity}
    method = "thread/goal/get"
    if args:
        params["origin"] = "user"
        if args == ["clear"]:
            result = _rpc(process, 2, "thread/goal/clear", params)
            if type(result.get("cleared")) is not bool:
                raise EngineError("Codex did not confirm the goal clear operation.")
            return _result("app-server", "Goal cleared." if result["cleared"] else "No active goal.")
        method = "thread/goal/set"
        if args in (["pause"], ["resume"]):
            params["status"] = "paused" if args == ["pause"] else "active"
        else:
            params["objective"] = " ".join(args)
    response = _rpc(process, 2, method, params)
    goal = response.get("goal")
    if "goal" in response and goal is None and not args:
        return _result("app-server", "No active goal.")
    if not isinstance(goal, dict) or goal.get("threadId") != identity:
        raise EngineError("The goal response does not match the retained Codex session.")
    return _result("app-server", f"{goal['status']}: {goal['objective']}")


def _app_server_command(binary, name, args, timeout_ms, context):
    from engine.chat_isolation import provider_launch_file, provider_session_environment
    from engine.permission_rpc import JSONLineProcess, ProcessInterrupted
    from engine.provider_sessions import load_provider_session, MISMATCH

    scope = current_scope()
    if not scope:
        return _result("unavailable", "This operation requires an active YAAM chat scope.", 2)
    if name == "skills" and args:
        return _result("invalid", "Usage: /skills", 2)
    payload = context.get("payload") or {}
    session_key = ("openai", context.get("model", ""), payload.get("providerSession"))
    try:
        # Only the host's retained-session metadata can select a goals database.
        saved = load_provider_session(*session_key) if name == "goal" else None
        parent = provider_launch_file("", ".marker").parent
        with tempfile.TemporaryDirectory(prefix="codex-metadata-", dir=parent) as scratch:
            home = Path(scratch)
            env = dict.fromkeys(("HOME", "USERPROFILE", "CODEX_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME",
                                 "XDG_CACHE_HOME", "XDG_STATE_HOME", "CODEX_SQLITE_HOME"), scratch)
            if saved:
                if any(path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1
                       for path in saved[1].glob("*.sqlite*")):
                    raise EngineError("The retained Codex database is not a private regular file.")
                # Once the originating runtime is gone, Codex resolves the
                # rollout by ID under the retained home as well as its DB.
                env.update(CODEX_HOME=str(saved[1]), CODEX_SQLITE_HOME=str(saved[1]))
            argv = [binary, "app-server", "--listen", "stdio://", "-c", "project_root_markers=[]",
                    "-c", "features.skip_host_skill_discovery=true", "-c", "features.hooks=false",
                    "-c", "features.plugins=false", "-c", "agents.enabled=false"]
            with provider_session_environment(env, home), JSONLineProcess(argv, home, timeout_ms or 30000) as process:
                _rpc(process, 1, "initialize", {"clientInfo": {"name": "YAAM", "version": "1.0.0"},
                                                "capabilities": {"experimentalApi": True}})
                process.send({"method": "initialized"})
                if name == "skills":
                    result = _skills(process, home, scope)
                else:
                    if load_provider_session(*session_key)[:2] != saved[:2]:
                        raise EngineError(MISMATCH)
                    result = _goal(process, args, saved[0]["sessionId"])
                process.finish()
            if saved and load_provider_session(*session_key)[:2] != saved[:2]:
                raise EngineError(MISMATCH)
            return result
    except ProcessInterrupted as error:
        return _result("app-server", str(error), 1)
    except (EngineError, EOFError, OSError, ValueError, KeyError) as error:
        return _result("app-server", str(error) if isinstance(error, EngineError)
                       else "Codex could not complete the scoped metadata operation.", 2)


def execute_native_command(binary, invocation, cwd, timeout_ms, request_context):
    """Return a YAAM result or None for the ordinary CLI dispatcher.

    invocation is the dict from match_slash or parse_invocation. A slash
    string is accepted too. The host supplies cwd and request_context.
    """
    if isinstance(invocation, str):
        invocation = parse_invocation(invocation)
    if not invocation:
        return None
    name = normalize_native_name(invocation.get("name"))
    if name not in _MENU:
        return None
    args = invocation.get("args") or []
    match = invocation.get("command") or {}
    if args and (name in _OVERLAPS or match.get("cliOverlap")):
        return None
    context = request_context or {}
    if name in _VIEWS:
        return _cli_view(name, args, cwd, timeout_ms, context)
    if args in (["--help"], ["-h"]):
        entry = _entry_for(name)
        return {**_result("help", entry["usage"] + "\n" + entry["description"]), "helpSource": "catalog"}
    if name in _COMPOSER:
        return {**_result("composer", f"/{name} requires the YAAM chat composer.", 2), "composerAction": name}
    if name in ("goal", "skills"):
        return _app_server_command(binary, name, args, timeout_ms, context)
    if name not in ("pwd", "export", "status"):
        return _result("interactive",
                       f"/{name} requires the Codex terminal UI attached to the current session. "
                       + _LIVE_DETAILS.get(name, "YAAM's app-server connection has no terminal-menu dispatch method."), 2)
    scope = current_scope()
    if not scope:
        return _result("unavailable", "This command requires an active YAAM chat scope.", 2)
    if name == "export":
        from engine.slash_context import _chat_data, _inside_output, _scope, _serialize, _write_output, _write_unique
        if len(args) > 1 or any(arg.startswith("-") for arg in args):
            return _result("invalid", "Usage: /export [file.md]", 2)
        try:
            scope, output = _scope()
            content = _serialize(_chat_data(scope, context), "md")
            if args:
                target = _inside_output(args[0], output)
                _write_output(output, target, content, scope["root"])
            else:
                target = _write_unique(output, "codex-", ".md", content, output, scope["root"])
        except (OSError, ValueError, EngineError) as error:
            return _result("context", str(error), 2)
        return _result("context", f"Exported YAAM conversation to: {target}")
    if args:
        return _result("invalid", f"Usage: /{name}", 2)
    return _status(scope, cwd, context) if name == "status" else _result("context", str(cwd))
