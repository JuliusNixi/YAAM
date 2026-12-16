"""Google Antigravity's native NDJSON CLI protocol.

Discovery uses the installed CLI, never a mirrored model catalog. Its headless
protocol executes turns sequentially and soft-denies native approval requests;
it does not implement Claude's similarly named control-request protocol.

A review mode still gets the person's decision. The CLI reports each soft-deny
as a tool error naming the allow-rule it would have needed and ends the turn
with ``denied_actions``. YAAM shows that call as an approval card; an approved
call gets its rule in the private ``settings.json`` and a fresh CLI resuming the
same conversation (rules load only at startup, and neither hook decisions nor
a rewritten file reach a running process), while a declined call is answered
with a notice in the running process so the model goes on without it.
"""
from contextlib import contextmanager, nullcontext, ExitStack
from concurrent.futures import ThreadPoolExecutor
import errno
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlparse, unquote

from engine import runtime
from engine.antigravity_login import SignInRequired
from engine.antigravity_menu import (
    ACCOUNT_MENU, INTERACTIVE_MENU, REPORT_MENU_HELP, TERMINAL_CLI, menu_help, operation_limit,
)
from engine.errors import EngineError
from engine.context import ContextTracker
from engine.transient import native_error_report, transient_failure


PERMISSION_UNAVAILABLE = "Antigravity could not obtain permission in headless mode."
INPUT_UNAVAILABLE = "Antigravity is waiting for input that headless mode cannot request."
HEADLESS_INPUT_GRACE_SECONDS = 10


def _permission_rule(server):
    """A settings.json allow-rule that matches every tool of one MCP server.

    The CLI denies a tool with the target ``mcp(<server>/<tool>)``; the wildcard
    form pre-authorizes all of that server's tools without listing each one.
    """
    return "mcp(" + server + "/*)"


MAX_REVIEWS_PER_TURN = 25
REVIEW_TITLES = {"command": "Run command", "write_file": "Write file", "read_file": "Read file",
                 "read_url": "Read URL", "mcp": "MCP tool"}
REVIEW_PENDING = "Waiting for the user's review of this action."
REVIEW_APPROVED = (
    "[YAAM host notice, not written by the user] The tool call you attempted is approved: "
    "{action}. Retry exactly that tool call now, then continue the task. "
    "Do not mention this notice.")
REVIEW_DECLINED = (
    "[YAAM host notice, not written by the user] The user reviewed and declined the tool call you "
    "attempted: {action}. Do not retry it and do not work around it with other tools, scripts or "
    "commands. Continue the task without it and tell the user what you could not do. Do not mention "
    "this notice.")
_DENIED_COMMAND = re.compile(r"user denied permission to run command:\n(.*?)\s*(?:\nDo not attempt|\Z)", re.S)
_DENIED_RULE = re.compile(r"user denied permission for ([a-z_]+)\((.*?)\)(?:\n|\Z)", re.S)


def _is_headless_denial(message):
    text = str(message or "").lower()
    return "permission check failed" in text or "user denied permission" in text


def granted_read_path(name, params, *, sandboxed):
    """Return the exact file when the current chat already grants this native read."""
    from engine.chat_isolation import current_scope, path_is_readable
    field = {"read_file": "Path", "view_file": "AbsolutePath"}.get(name)
    path = params.get(field) if field else None
    if sandboxed or not isinstance(path, str) or not os.path.isabs(path):
        return None
    scope = current_scope()
    if scope and path_is_readable(path, scope) and os.path.isfile(path):
        return path
    return None


def _review_rule(message, name="", params=None):
    """The settings.json allow-rule that permits one soft-denied tool call, or ''.

    The CLI names the rule in its denial ("user denied permission for
    write_file(<path>)"); a command is quoted after "to run command:". The
    tool's own parameters are the fallback for an unfamiliar wording.
    """
    text = str(message or "")
    match = _DENIED_COMMAND.search(text)
    if match and match.group(1).strip():
        return "command(" + match.group(1).strip() + ")"
    match = _DENIED_RULE.search(text)
    if match and match.group(2):
        return match.group(1) + "(" + match.group(2) + ")"
    params = params if isinstance(params, dict) else {}
    if name == "run_command" and params.get("CommandLine"):
        return "command(" + str(params["CommandLine"]).strip() + ")"
    if name == "view_file" and params.get("AbsolutePath"):
        return "read_file(" + str(params["AbsolutePath"]) + ")"
    if name in ("read_file", "write_file", "edit_file") and params.get("Path"):
        return ("read_file(" if name == "read_file" else "write_file(") + str(params["Path"]) + ")"
    if name in ("write_to_file", "replace_file_content", "multi_replace_file_content",
                "edit_notebook") and params.get("TargetFile"):
        return "write_file(" + str(params["TargetFile"]) + ")"
    if name == "read_url_content" and params.get("Url"):
        host = urlparse(str(params["Url"])).hostname
        return "read_url(" + host + ")" if host else ""
    if name == "call_mcp_tool" and params.get("ServerName") and params.get("ToolName"):
        return "mcp(" + str(params["ServerName"]) + "/" + str(params["ToolName"]) + ")"
    return ""


def _headless_denial(event, state):
    """A root tool step the headless CLI soft-denied, with its review data; None otherwise."""
    if not isinstance(event, dict) or event.get("event") != "step_update":
        return None
    step = event.get("step_update") or {}
    if not isinstance(step, dict):
        return None
    ident = step.get("conversation_id")
    if ident and state.get("session_id") and ident != state["session_id"]:
        return None
    info = step.get("tool_info") or {}
    if not isinstance(info, dict):
        return None
    error = info.get("error")
    message = error.get("message", "") if isinstance(error, dict) else error
    if not isinstance(message, str) or not _is_headless_denial(message):
        return None
    name = str(info.get("name") or step.get("tool_name") or "Tool")
    params = info.get("parameters") if isinstance(info.get("parameters"), dict) else {}
    return {"index": step.get("step_index"), "conversation_id": ident, "name": name, "params": params,
            "message": message, "rule": _review_rule(message, name, params)}


def _review_request(denial):
    """The approval card of one soft-denied tool call."""
    rule = str(denial.get("rule") or "")
    action, _separator, target = rule.partition("(")
    target = target[:-1] if target.endswith(")") else target
    params = denial.get("params") or {}
    detail = json.dumps(params, ensure_ascii=False, indent=2) if params else ""
    return {"kind": "permission", "title": REVIEW_TITLES.get(action, str(denial.get("name") or "Tool")),
            "tool": (target or str(denial.get("name") or ""))[:4000], "detail": detail[:200000]}


def _review_action(denial):
    """How a notice names the reviewed call for the model."""
    params = denial.get("params") or {}
    text = json.dumps(params, ensure_ascii=False)[:4000] if params else ""
    return str(denial.get("name") or "Tool") + (" with parameters " + text if text else "")


def _review_notice(approved, declined):
    parts = []
    if approved:
        parts.append(REVIEW_APPROVED.format(action="; ".join(_review_action(item) for item in approved)))
    if declined:
        parts.append(REVIEW_DECLINED.format(action="; ".join(_review_action(item) for item in declined)))
    return "\n\n".join(parts)


def _private_settings(home):
    """The private settings.json of the CLI, or {}."""
    try:
        settings = json.loads((Path(home) / ".gemini/antigravity-cli/settings.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return settings if isinstance(settings, dict) else {}


def _grant_rule(home, rule):
    """Add one allow-rule to the private settings.json; the next CLI process loads it."""
    path = Path(home) / ".gemini/antigravity-cli/settings.json"
    settings = _private_settings(home)
    permissions = settings.get("permissions")
    if not isinstance(permissions, dict):
        permissions = settings["permissions"] = {}
    allow = permissions.get("allow")
    if not isinstance(allow, list):
        allow = permissions["allow"] = []
    if rule not in allow:
        allow.append(rule)
    stage = path.with_name(path.name + ".tmp")
    stage.write_text(json.dumps(settings), encoding="utf-8")
    stage.replace(path)


def _headless_block(event=None, stderr=""):
    """Native failures, never a model's description of permissions.

    agy can return SUCCESS/exit 0 after denying every operation. Its public
    protocol has no approval response; a hook's allow decision and rules
    written while it runs do not reach its permission checks either. Without a
    reviewer the block is surfaced honestly; with one, the session turns it
    into an approval card (see ``_run_session``).
    """
    event = event if isinstance(event, dict) else {}
    body = event.get("result") if event.get("event") == "result" else None
    if isinstance(body, dict):
        denied = body.get("denied_actions")
        if isinstance(denied, list) and denied:
            names = [str(item.get("display_name") or item.get("action") or "")[:200]
                     for item in denied[:20] if isinstance(item, dict)]
            detail = ", ".join(dict.fromkeys(name for name in names if name))
            return PERMISSION_UNAVAILABLE, detail
        if body.get("status") in ("WAITING", "RUNNING"):
            return INPUT_UNAVAILABLE, str(body.get("error") or "")[:4000]
    if event.get("event") == "step_update":
        step = event.get("step_update") or {}
        info = step.get("tool_info") or {}
        if isinstance(info, dict):
            name = info.get("name") or step.get("tool_name")
            native_error = info.get("error")
            message = native_error.get("message", "") if isinstance(native_error, dict) else native_error
            if isinstance(message, str) and ("permission check failed" in message.lower() or
                                            "user denied permission" in message.lower()):
                return PERMISSION_UNAVAILABLE, message[:4000]
    if event.get("event") in ("permission_request", "control_request"):
        return PERMISSION_UNAVAILABLE, "The installed Antigravity stream protocol cannot receive permission responses."
    # Older CLI versions expose only a stderr notice. Check while streaming,
    # not just after a (possibly missing) final result.
    for line in str(stderr).splitlines():
        lower = line.lower()
        if ("headless mode cannot prompt" in lower or "headless soft-deny" in lower or
                "print mode: soft-denying" in lower or "print-mode soft-deny" in lower):
            return PERMISSION_UNAVAILABLE, line[:4000]
    return "", ""


def _pending_headless_input(state, event=None):
    """Permit already-granted requests to finish before detecting a stalled ask."""
    if isinstance(event, dict) and event.get("event") == "step_update":
        step = event.get("step_update") or {}
        if not isinstance(step, dict):
            return "", ""
        identity = step.get("conversation_id")
        if identity and state.get("session_id") and identity != state["session_id"]:
            return "", ""
        info = step.get("tool_info") or {}
        info = info if isinstance(info, dict) else {}
        name = info.get("name") or step.get("tool_name")
        index = step.get("step_index")
        pending = state.setdefault("headless_input", {})
        if step.get("state") == "ACTIVE" and name in ("ask_permission", "ask_custom_permission", "ask_question"):
            pending.setdefault(index, (time.monotonic(), name))
        elif step.get("state") in ("DONE", "ERROR", "FAILED", "CANCELED", "CANCELLED"):
            pending.pop(index, None)
    for started, name in state.get("headless_input", {}).values():
        if time.monotonic() - started >= HEADLESS_INPUT_GRACE_SECONDS:
            return INPUT_UNAVAILABLE if name == "ask_question" else PERMISSION_UNAVAILABLE, name
    return "", ""


def _unattributed_stderr(io, state):
    # Native stderr carries no conversation ID. Once children exist, a notice
    # may describe their failure and cannot cancel a successful parent turn.
    hub = state.get("subagents")
    if state.get("has_native_children") or (hub is not None and hub.sessions):
        return ""
    text = io.stderr_text()
    if state.get("reviewed"):
        # Every soft-deny of this session went to the person: the CLI's
        # unordered headless notices about them are not a new failure.
        text = "".join(line for line in text.splitlines(keepends=True)
                       if _headless_block(stderr=line) == ("", ""))
    return text


def _probe(args, cwd=None, timeout=20):
    from engine.providers import cli_env, resolve_binary
    binary = resolve_binary("agy")
    if not binary:
        return None
    from engine.antigravity_login import startup_turn
    try:
        # CLI reports never need the user's project or historical sessions.
        with isolated_environment(report_only=True) as isolated, startup_turn():
            # agy treats /dev/null as a character device and can start browser
            # OAuth even in print mode. An empty pipe gives it EOF on a
            # non-terminal, so a missing login is reported immediately.
            return subprocess.run([binary, *args], cwd=isolated["HOME"],
                                  env={**cli_env(), **isolated}, text=True,
                                  input="",
                                  capture_output=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None


def _json_result(proc):
    if proc is None:
        return {}
    for line in reversed((proc.stdout or "").splitlines()):
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            result = value.get("result", value)
            if isinstance(result, dict):
                return result
    return {}


def _auto_mode_report():
    # /config echoes the requested value even when stderr reports a fallback.
    return _probe(["--mode", "auto", "-p", "/model", "--output-format", "json"])


def _auto_available(proc):
    return bool(proc and proc.returncode == 0 and _json_result(proc).get("command")
                and not re.search(r"--mode auto .*?(?:not available|unavailable)|continuing in (?:the )?default mode",
                                  proc.stderr or "", re.I))


def catalog():
    proc = _probe(["models"])
    status = _models_status(proc)
    if not status["ok"]:
        return {**status, "models": [], "efforts": []}
    models = []
    for line in (proc.stdout or "").splitlines():
        parts = line.strip().split("\t", 1)
        if len(parts) != 2 or not re.fullmatch(r"[\w.-]+", parts[0]):
            continue
        ident, label = parts
        # Effort-qualified slugs must not be paired with conflicting efforts.
        suffix = re.search(r"-(low|medium|high|xhigh)$", ident)
        efforts = [suffix.group(1)] if suffix else ["default"]
        models.append({"id": ident, "label": label, "efforts": efforts})
    report = _auto_mode_report()
    current = _json_result(report)
    selected = (current.get("command") or {}).get("data") or {}
    default = selected.get("id")
    if not any(model["id"] == default for model in models):
        default = models[0]["id"]
    # Non-suffixed custom/Claude models may not support adjustable reasoning.
    # Do not infer low/medium/high merely from the global CLI flag.
    levels = next((m["efforts"] for m in models if m["id"] == default), [])
    return {"ok": bool(models), "models": models, "defaultModel": default,
            "efforts": levels, "source": "cli", "autoModeAvailable": _auto_available(report)}


def connection_status():
    from engine.providers import resolve_binary
    name = "Google Antigravity"
    if not resolve_binary("agy"):
        return {"ok": False, "installed": False, "connected": False,
                "errorKey": 'The "{command}" command was not found. Install the {name} CLI and try again.',
                "vars": {"command": "agy", "name": name}}
    return _models_status(_probe(["models"]))


def _models_status(proc):
    name = "Google Antigravity"
    diagnostic = f"{proc.stdout or ''}\n{proc.stderr or ''}" if proc is not None else ""
    unauthenticated = re.search(
        r"\b(?:authentication required|authentication failed|not authenticated|not logged in|"
        r"sign[- ]in required|please sign in to view available models|unauthorized)\b",
        diagnostic, re.IGNORECASE)
    connected = bool(proc is not None and proc.returncode == 0 and
                     not unauthenticated and
                     any(re.fullmatch(r"[\w.-]+\t\S[^\t]*", line.strip())
                         for line in (proc.stdout or "").splitlines()))
    if connected:
        return {"ok": True, "installed": True, "connected": True}
    # Classify the CLI diagnostic without exposing account details or raw output.
    # A missing probe can mean timeout or execution failure, not proven logout.
    if unauthenticated:
        return {"ok": False, "installed": True, "connected": False,
                "errorKey": '{name} is installed but you are not logged in. Run "{hint}" in a terminal and try again.',
                "vars": {"name": name, "hint": "agy"}}
    return {"ok": False, "installed": True, "connected": False,
            "errorKey": "Could not determine whether {name} is logged in.",
            "vars": {"name": name}}


# The JSON /help is the profile's menu of printable built-ins. The top-level
# help also lists commands that never go through prompt or skill expansion.
_SLASH_REPORTS = {
    "agents": "List custom agents in the private CLI profile",
    "changelog": "Show release notes and changes",
    "config": "Show the private CLI session settings",
    "credits": "Show account credits",
    "effort": "Show the current reasoning effort",
    "help": "Show printable slash commands or help for a CLI subcommand",
    "hooks": "List hook configurations in the private CLI profile",
    "model": "Show the current model",
    "permissions": "List explicit tool permission rules in the private CLI profile",
    "plugin": "List plugins and whether they are enabled",
    "skills": "List skills available in the private CLI profile",
    "usage": "Show account quota usage",
}
_CLI_REPORTS = {
    "agents": ("agents",),
    "changelog": ("changelog",),
    "conversations": ("conversations", "list"),
    "help": ("--help",),
    "mcp": ("mcp", "list"),
    "models": ("models",),
    "plugin": ("plugin", "list"),
    "remote-control": ("remote-control", "status"),
    "usage": ("usage",),
}
_CLI_DESCRIPTIONS = {
    "conversations": "List saved conversations in the temporary CLI profile",
    "mcp": "List MCP servers configured in the temporary CLI profile",
    "models": "List available models",
    "remote-control": "Show the remote-control daemon status for the private profile",
}
_ALIASES = {"agent": "agents", "plugins": "plugin", "settings": "config", "quota": "usage"}
_ALIASES.update({alias: name for name, (aliases, _) in INTERACTIVE_MENU.items() for alias in aliases})
_CLI_HINTS = {
    "conversations": "[list] [--sort <size|age>] [--limit <N>]",
    "mcp": "[list]", "plugin": "[list [--json]]",
    "remote-control": "[status]", "help": "[subcommand]", "usage": "[--json]",
}
_HELP_TOPICS = _CLI_REPORTS.keys() | TERMINAL_CLI.keys() | {"agent", "plugins"}
_GROUP_HELP = {
    "conversations": {"list", "clean", "compact"},
    "mcp": {"add", "remove", "list", "enable", "disable"},
    "remote-control": {"start", "status", "stop"},
}


def list_commands(cwd=None):
    from engine.slash import _entry
    menu = _json_result(_probe(["-p", "/help", "--output-format", "json"], cwd))
    report = menu.get("command")
    data = report.get("data") if isinstance(report, dict) else None
    items = data.get("commands") if isinstance(data, dict) else None
    entries = {}
    for item in items if isinstance(items, list) else ():
        if not isinstance(item, dict):
            continue
        name = item.get("name")
        if not isinstance(name, str) or name not in _SLASH_REPORTS:
            continue
        aliases = [alias for alias in item.get("aliases") or []
                   if isinstance(alias, str) and _ALIASES.get(alias) == name]
        entries[name] = {**_entry(name, _SLASH_REPORTS[name], _CLI_HINTS.get(name, ""), aliases), "source": "cli"}

    proc = _probe(["--help"], cwd)
    if proc is not None and proc.returncode == 0:
        help_text = (proc.stdout or "") + "\n" + (proc.stderr or "")
        section = help_text.partition("Available subcommands:")[2]
        names = re.findall(r"^  ([a-z][a-z-]*)[ \t]{2,}\S", section, re.M)
        for token in names:
            name = _ALIASES.get(token, token)
            if name in TERMINAL_CLI:
                entries[name] = {**_entry(name, TERMINAL_CLI[name] + " Show native CLI help with --help.", "[--help]"),
                                 "source": "cli", "helpOnly": True}
                continue
            if name not in _CLI_REPORTS:
                continue
            if name not in entries:
                description = _CLI_DESCRIPTIONS.get(name) or _SLASH_REPORTS[name]
                entries[name] = {**_entry(name, description, _CLI_HINTS.get(name, "")), "source": "cli"}
            if token != name and "/" + token not in entries[name]["aliases"]:
                entries[name]["aliases"].append("/" + token)
            if name == "usage" and "/quota" not in entries[name]["aliases"]:
                entries[name]["aliases"].append("/quota")
        # A signed-out CLI cannot print /help. Keep the known interactive
        # surface discoverable, including commands requiring an account.
        if names:
            for name, description in _SLASH_REPORTS.items():
                if name not in entries:
                    aliases = [alias for alias, target in _ALIASES.items() if target == name]
                    entries[name] = {**_entry(name, description, _CLI_HINTS.get(name, ""), aliases),
                                     "source": "cli-menu-1.5.23"}
            for name, (aliases, description) in INTERACTIVE_MENU.items():
                composer = {"add-dir": "[directory]", "clear": "", "copy": "[N]", "exit": "", "rename": "[title]",
                            "resume": "", "plan": "[prompt]", "compact": ""}
                if name in composer or name in ("context", "tasks"):
                    hint = composer.get(name, "")
                    entries[name] = {**_entry(name, description, hint, aliases), "source": "cli-menu-1.5.23",
                                     "executionMode": "composer" if name in composer else "context"}
                else:
                    entries[name] = {**_entry(name, description + " " + operation_limit(name), "[--help]", aliases),
                                     "source": "cli-menu-1.5.23", "helpOnly": True}
            for name, description in ACCOUNT_MENU.items():
                if name not in entries:
                    entries[name] = {**_entry(name, description, "[--help]"),
                                     "source": "cli-changelog", "helpOnly": True}
    return {"ok": bool(entries), "provider": "antigravity", "commands": list(entries.values()),
            "errors": [] if entries else [{"key": "Could not read the Antigravity command catalog.", "vars": {}}]}


def _usage_report(command):
    """Read a native account report; never interpret model prose as account data."""
    proc = _probe(["-p", "/" + command, "--output-format", "json"])
    if proc is None or proc.returncode:
        return {}
    payload = _json_result(proc)
    if not isinstance(payload, dict) or payload.get("status", "SUCCESS") != "SUCCESS":
        return {}
    report = payload.get("command")
    if not isinstance(report, dict) or report.get("name", command) != command:
        return {}
    data = report.get("data")
    return data if isinstance(data, dict) else {}


def _usage_plan(credits):
    # Native printmode.creditsJSON exposes PlanName as plan_name,omitempty.
    # It can be absent even with credits/quota available. Do not infer a plan
    # from those balances, upgrade links, authentication or model access.
    label = credits.get("plan_name")
    if not isinstance(label, str):
        return None
    label = label.strip()
    if (not label or len(label) > 120 or
            any(ord(char) < 32 or ord(char) == 127 for char in label) or
            label.lower() in ("unknown", "unspecified", "n/a", "none", "null")):
        return None
    return {"label": label, "source": "cli"}


_USAGE_WINDOWS = {"5h": "session", "weekly": "weekly"}


def _public_text(value, limit=80):
    text = value.strip() if isinstance(value, str) else ""
    if not text or len(text) > limit or any(ord(char) < 32 or ord(char) == 127 for char in text):
        return ""
    return text


def usage():
    """Quota and credits from the CLI's own /usage and /credits reports.

    The CLI reports the fraction of each limit that remains. The page shows the
    used part (its bar fills up) together with what remains, per model group.
    """
    # Each report has its own private home and timeout. Fetch independently so
    # unavailable quota does not discard a valid plan, or vice versa.
    with ThreadPoolExecutor(max_workers=2) as reports:
        quota = reports.submit(_usage_report, "usage")
        credits = reports.submit(_usage_report, "credits")
        groups = quota.result().get("groups") or []
        credit_report = credits.result()
    plan = _usage_plan(credit_report)
    bars = []
    for group in groups if isinstance(groups, list) else []:
        if not isinstance(group, dict):
            continue
        name = _public_text(group.get("name"))
        buckets = group.get("buckets")
        for bucket in buckets if isinstance(buckets, list) else []:
            if not isinstance(bucket, dict):
                continue
            fraction = bucket.get("remaining_fraction")
            if isinstance(fraction, bool) or not isinstance(fraction, (int, float)) or not 0 <= fraction <= 1:
                continue
            kind = _USAGE_WINDOWS.get(bucket.get("window"), "window")
            reset = _public_text(bucket.get("reset_time"), 64)
            item = {"kind": kind, "percent": (1 - fraction) * 100, "resetsAt": reset or None, "resetsText": None}
            if name:
                item["group"] = name
            if kind == "window":
                # An unfamiliar window keeps the CLI's own name ("... Limit Remaining").
                label = re.sub(r"\s*\bremaining\b\s*$", "", _public_text(bucket.get("name")), flags=re.I)
                item["label"] = label or _public_text(bucket.get("window"), 32) or "Quota"
            bars.append(item)
    stats = []
    remaining = credit_report.get("remaining_credits")
    if isinstance(remaining, (int, float)) and not isinstance(remaining, bool) and 0 <= remaining < float("inf"):
        stats.append({"kind": "credits", "value": remaining})
    result = {"ok": True, "bars": bars} if bars else {
        "ok": False, "bars": [], "unavailable": True,
        "errorKey": "Usage data is not available from this CLI."}
    if stats:
        result["stats"] = stats
    if plan:
        result["plan"] = plan
    return result


def _slash_report_output(payload):
    """Keep empty native reports visible without treating model prose as data."""
    response = payload.get("response")
    if isinstance(response, str) and response.strip():
        return response
    report = payload.get("command")
    if not isinstance(report, dict) or "data" not in report:
        return ""

    def lines(value, indent=0):
        prefix = "  " * indent
        if isinstance(value, dict):
            if not value:
                return [prefix + "(none)"]
            result = []
            for key, item in value.items():
                if isinstance(item, (dict, list)) and item:
                    result.append(prefix + str(key) + ":")
                    result.extend(lines(item, indent + 1))
                else:
                    result.append(prefix + str(key) + ": " + scalar(item))
            return result
        if isinstance(value, list):
            if not value:
                return [prefix + "(none)"]
            result = []
            for item in value:
                child = lines(item, indent + 1)
                result.append(prefix + "- " + child[0].lstrip())
                result.extend(child[1:])
            return result
        return [prefix + scalar(value)]

    def scalar(value):
        if value is None or value == [] or value == {}:
            return "(none)"
        if isinstance(value, bool):
            return "true" if value else "false"
        return str(value)

    return "\n".join(lines(report["data"])) + "\n"


def _slash_error(detail):
    return {"ok": False, "slash": True, "code": 2, "stdout": "", "output": "",
            "stderr": detail, "detail": detail}


def _slash_route(name, args):
    """Return a literal argv or a fixed print command. Never forward a raw prompt."""
    if name in TERMINAL_CLI and any(arg in ("--help", "-h") for arg in args):
        return [name, "--help"]
    if args in (["--help"], ["-h"]) and name in _HELP_TOPICS:
        return ["--help"] if name == "help" else ["help", name]
    if name == "help" and len(args) == 1 and args[0] in _HELP_TOPICS:
        return ["--help"] if args[0] == "help" else ["help", args[0]]
    if len(args) == 2 and args[-1] in ("--help", "-h"):
        if args[0] in _GROUP_HELP.get(name, ()):
            return [name, args[0], "--help"]
        if name == "plugin" and args[0] in {"list", "import", "install", "uninstall", "enable", "disable", "validate", "link"}:
            # Only validate documents a per-operation help switch. In
            # particular, never pass --help as an install or link target.
            return ["plugin", "validate", "--help"] if args[0] == "validate" else ["help", "plugin"]
    if name == "conversations" and args:
        filters = args[1:] if args[0] == "list" else args
        if len(filters) % 2:
            return None
        for flag, value in zip(filters[::2], filters[1::2]):
            if flag == "--sort" and value in ("size", "age"):
                continue
            if flag == "--limit" and re.fullmatch(r"[0-9]+", value):
                continue
            return None
        return ["conversations", "list", *filters]
    if name == "plugin" and args == ["list", "--json"]:
        return ["plugin", "list", "--json"]
    if name == "usage" and args == ["--json"]:
        return ["usage", "--json"]
    if name == "plugin" and args in ([], ["list"]):
        return "/plugin list"
    if name in _SLASH_REPORTS and not args:
        return "/" + name
    cli = _CLI_REPORTS.get(name, ())
    if cli and (not args or args == list(cli[1:])):
        return list(cli)
    return None


def _run_cli_report(binary, args, env, timeout_ms):
    from engine.stream import run_streaming_process
    result = run_streaming_process([binary, *args], env["HOME"], timeout_ms,
                                   extra_env=env, stdin_text="")
    ok = result["code"] == 0
    output = result["stdout"]
    if ok and not output.strip():
        if args == ["agents"] and not result["stderr"].strip():
            output = "agents: (none)\n"
        elif args[0] in ("help", "--help") or args[-1] == "--help":
            # agy writes successful usage text to stderr.
            output = result["stderr"]
            result["stderr"] = ""
    elif (args in (["help", "update"], ["update", "--help"])
          and result["code"] == 2 and result["stderr"].strip() == "Usage of update:"):
        # agy 1.5.23's update help prints this complete synopsis with exit 2.
        # Preserve its native status while displaying the requested help.
        output = result["stderr"]
        result.update(nativeCode=2, code=0, stderr="")
        ok = True
    if runtime.is_cancelled():
        return {**result, "ok": False, "slash": True, "cancelled": True, "output": output,
                "code": -1, "errorKey": "Execution stopped."}
    detail = result["stderr"] or output
    if ok and not output.strip():
        ok = False
        detail = "Antigravity CLI returned an empty command result."
    return {**result, "ok": ok, "slash": True, "stdout": output, "output": output,
            "code": result["code"] if ok else result["code"] or 1,
            **({"detail": detail} if not ok else {})}


def _permission_args(permissions):
    """Launch with session-local settings, overriding workspace defaults for these axes."""
    execution = permissions["execution"]
    terminal = permissions["sandbox"] == "on"
    # Omitting agentMode can start Auto. The native spelling for default is "".
    settings = {"agentMode": "" if execution == "default" else execution,
                "toolPermission": permissions["mode"], "enableTerminalSandbox": terminal}
    args = ["--settings", json.dumps(settings)]
    if execution != "default":
        args += ["--mode", execution]
    if terminal:
        args.append("--sandbox")
    if permissions["mode"] == "always-proceed":
        args.append("--dangerously-skip-permissions")
    return args


def execute_slash(prompt, cwd=None, timeout_ms=30000, *, model="", effort="",
                  permission_mode="ask", on_interaction=None):
    """Run a printable native report in the chat's private provider profile."""
    from engine.slash import parse_invocation
    from engine.providers import resolve_binary
    from engine.permission_modes import resolve_permission_mode
    from engine.antigravity_login import startup_turn
    invocation = parse_invocation(prompt)
    if invocation is None:
        return _slash_error("Expected an Antigravity slash command.")
    name = _ALIASES.get(invocation["name"], invocation["name"])
    args = invocation["args"]
    help_name = name if args in (["--help"], ["-h"]) else None
    if name == "help" and len(args) == 1 and args[0] not in _HELP_TOPICS:
        help_name = _ALIASES.get(args[0], args[0])
    if help_name in INTERACTIVE_MENU or help_name in REPORT_MENU_HELP or help_name in ACCOUNT_MENU:
        text = menu_help(help_name)
        return {"ok": True, "code": 0, "stdout": text, "output": text, "stderr": "",
                "slash": True, "source": "cli-changelog" if help_name in ACCOUNT_MENU else "cli-menu-1.5.23"}
    if name in INTERACTIVE_MENU or (name in ACCOUNT_MENU and name not in _SLASH_REPORTS):
        return _slash_error(operation_limit(name))
    route = _slash_route(name, args)
    if route is None:
        if name in TERMINAL_CLI:
            return _slash_error(operation_limit(name))
        return _slash_error("Unsupported Antigravity report or arguments: /" + name)
    binary = resolve_binary("agy")
    if not binary:
        raise EngineError("The agy CLI was not found.")
    permissions = resolve_permission_mode("antigravity", permission_mode)
    with isolated_environment(permission_mode=permissions["mode"], report_only=True) as env, startup_turn():
        if isinstance(route, list):
            return _run_cli_report(binary, route, env, timeout_ms)
        argv = [binary, "-p", route, "--output-format", "json", *_permission_args(permissions)]
        if model:
            argv.extend(["--model", model])
        if effort and effort != "default":
            argv.extend(["--effort", effort])
        started = time.monotonic()
        result = _run_print_report(argv, name, env, timeout_ms)
        # agy's standalone local listings and help also work before sign-in.
        # Keep quota, network, cancellation and all other failures observable.
        if (name in {"agents", "changelog", "help", "plugin"} and not result["ok"]
                and not result.get("cancelled") and not runtime.is_cancelled()
                and "authentication required" in (result["stderr"] + result.get("detail", "")).lower()):
            remaining = timeout_ms - int((time.monotonic() - started) * 1000)
            if not timeout_ms or remaining > 0:
                return _run_cli_report(binary, list(_CLI_REPORTS[name]), env, remaining if timeout_ms else 0)
        return result


def _run_print_report(argv, name, env, timeout_ms):
    from engine.permission_rpc import JSONLineProcess, ProcessInterrupted
    io = JSONLineProcess(argv, env["HOME"], timeout_ms, env)
    try:
        with io:
            while True:
                event = io.receive()
                if not isinstance(event, dict):
                    continue
                payload = event.get("result", event)
                if not isinstance(payload, dict) or "status" not in payload:
                    continue
                # This is a one-shot print process. Reap it and join its
                # readers before classifying a sign-in message on stderr.
                code = io.finish(grace_sec=timeout_ms / 1000 if timeout_ms else float("inf"))
                break
    except ProcessInterrupted:
        reason = "Execution timed out." if io.timed_out else "Execution stopped."
        return {"ok": False, "code": -1, "cancelled": io.cancelled, "slash": True,
                "stdout": "", "output": "", "stderr": io.stderr_text(), "errorKey": reason}
    except EOFError:
        return {"ok": False, "code": (io.proc.returncode if io.proc else 1) or 1,
                "slash": True, "stdout": "", "output": "", "stderr": io.stderr_text(),
                "errorKey": "Antigravity CLI ended before completing the response."}
    ok = code == 0 and payload.get("status") == "SUCCESS"
    report = payload.get("command")
    text = _slash_report_output(payload)
    diagnostic = io.stderr_text()
    error = str(payload.get("error") or diagnostic)
    if ok and not text.strip():
        ok, error = False, "Antigravity CLI returned an empty command result."
    elif ok and (not isinstance(report, dict) or report.get("name", name) != name
                 or ("name" not in report and "data" not in report)):
        ok, error, text = False, "Antigravity CLI did not return the requested command report.", ""
    return {"ok": ok, "code": 0 if ok else code or 1, "stdout": text, "output": text, "slash": True,
            "stderr": diagnostic or error, **({"detail": error} if not ok else {})}


def _login_settings():
    """How the user signs the CLI in: "modelProvider" selects the Gemini API key instead of an account."""
    try:
        value = json.loads((Path.home() / ".gemini/antigravity-cli/settings.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    provider = value.get("modelProvider") if isinstance(value, dict) else None
    return {"modelProvider": provider} if isinstance(provider, str) and 0 < len(provider) <= 40 else {}


@contextmanager
def _temporary_provider_home(parent):
    profile = tempfile.TemporaryDirectory(prefix="provider-antigravity-", dir=parent)
    try:
        yield profile.name
    finally:
        # A native helper can finish writing after the report process exits.
        for attempt in range(4):
            try:
                profile.cleanup()
                break
            except OSError as error:
                if error.errno != errno.ENOTEMPTY or attempt == 3:
                    raise
                time.sleep(0.05 * (attempt + 1))


@contextmanager
def isolated_environment(extra_env=None, permission_mode="request-review", text_only=False, *,
                         report_only=False, headless_attachment_reads=False):
    """Only auth transport is shared; no provider memory or history is copied.

    The private home lives in the chat's provider runtime. Its keychain folder
    is the user's, where the CLI keeps its login, and so are its token files
    (links to the user's own). A chat turn gets YAAM's file-access hook next
    to YAAM's own lifecycle hook.
    """
    extra_env = dict(extra_env or {})
    from engine.chat_isolation import _within, provider_runtime_directory
    runtime = provider_runtime_directory()
    parent = runtime or os.environ.get("YAAM_CHAT_TEMP_DIR")
    if parent:
        Path(parent).mkdir(parents=True, exist_ok=True)
    with _temporary_provider_home(parent) as directory, ExitStack() as stack:
        private = Path(directory).resolve()
        if runtime is not None and not _within(private, Path(runtime).resolve()):
            raise EngineError("Antigravity's private home left the chat runtime.")
        config = private / ".gemini/config"
        settings_dir = private / ".gemini/antigravity-cli"
        config.mkdir(parents=True)
        settings_dir.mkdir(parents=True)
        # macOS keyring lookup uses $HOME/Library/Keychains even though the
        # credentials themselves are managed by the operating system.
        home = Path.home()
        keychains = home / "Library/Keychains"
        if sys.platform == "darwin" and keychains.is_dir():
            (private / "Library").mkdir(exist_ok=True)
            (private / "Library/Keychains").symlink_to(keychains, target_is_directory=True)
        # When a keychain write fails, the CLI moves the login to a token file
        # under $HOME and clears the keychain entry. Those files are the
        # user's, never files deleted with this home (engine.antigravity_login).
        from engine.antigravity_login import login_snapshot, publish_login, share_login
        existed = login_snapshot(home)
        share_login(private, home)
        stack.callback(publish_login, private, home, existed)
        source = extra_env.pop("YAAM_MCP_CONFIG_FILE", None)
        if source and not text_only:
            data = json.loads(Path(source).read_text(encoding="utf-8"))
        else:
            data = {"mcpServers": {}}
        (config / "mcp_config.json").write_text(json.dumps(data), encoding="utf-8")
        snapshot = private / "context.json"
        settings = {"toolPermission": "strict" if text_only or permission_mode == "plan" else permission_mode,
                    **_login_settings(),
                    "notifications": False, "showTips": False}
        if not report_only:
            # A one-shot report has no status line. Starting its asynchronous
            # collector could race removal of the report's temporary home.
            collector = private / "context.py"
            collector.write_text(
                "import json,os,sys\nfrom pathlib import Path\n"
                "v=json.load(sys.stdin)\nc=v.get('context_window')\n"
                "if isinstance(c,dict):\n"
                " p=Path(sys.argv[1]); t=p.with_name(p.name+'.'+str(os.getpid()))\n"
                " t.write_text(json.dumps({'conversation_id':v.get('conversation_id'),'context_window':c})); t.replace(p)\n",
                encoding="utf-8")
            settings["statusLine"] = {"type": "command", "enabled": True,
                                      "command": shlex.join([sys.executable, str(collector), str(snapshot)])}
        lifecycle = private / "lifecycle.jsonl"
        lifecycle_script = private / "lifecycle.py"
        lifecycle_script.write_text(
            "import json,os,sys\nv=json.load(sys.stdin)\n"
            "e={k:v.get(k) for k in ('conversationId','fullyIdle','terminationReason','error')}\n"
            "p=os.open(sys.argv[1],os.O_WRONLY|os.O_CREAT|os.O_APPEND,0o600)\n"
            "os.write(p,(json.dumps(e)+'\\n').encode());os.close(p)\nprint('{}')\n", encoding="utf-8")
        hooks = {"YAAM-lifecycle": {"Stop": [{"type": "command",
                 "command": shlex.join([sys.executable, str(lifecycle_script), str(lifecycle)]), "timeout": 5}]}}
        stop_directory = private / "native-stops"
        stop_directory.mkdir(mode=0o700)
        stop_command = [sys.executable, str(Path(__file__).with_name("antigravity_stop.py")), str(stop_directory)]
        hooks["YAAM-cooperative-stop"] = {
            "PostInvocation": [{"type": "command", "command": shlex.join(stop_command + ["post"]), "timeout": 5}],
            "Stop": [{"type": "command", "command": shlex.join(stop_command + ["stop"]), "timeout": 5}]}
        # YAAM's own system servers (*_sys: conversation scope, subagent naming,
        # the chat task list and chat management) are infrastructure, not a
        # capability the user reviews. The headless CLI cannot prompt for
        # approval, so in request-review it would auto-deny them and the whole
        # turn would fail with no output. Pre-authorize exactly those servers,
        # matching what YAAM already allows for Claude, Codex, Grok and Qwen.
        # A chat KB selection authorizes the named operation only.
        from engine.mcp_inject import SYSTEM_SERVERS, selected_chat_tools
        allow = [_permission_rule(name) for name in data.get("mcpServers", {})
                 if name in SYSTEM_SERVERS]
        allow.extend(f"mcp({server}/{tool})" for server, tool in sorted(selected_chat_tools())
                     if server in data.get("mcpServers", {}))
        from engine.chat_isolation import access_scope_file
        scope_file = None if text_only else access_scope_file()
        if scope_file is not None:
            # YAAM's file-access rules, checked before each of the model's tool calls.
            from engine.file_access_hook import antigravity_hook
            hooks["YAAM-file-access"] = antigravity_hook(scope_file)
            if headless_attachment_reads and not report_only:
                # Headless AGY loads rules once. A selected file can be read on
                # the first call, while the hook still checks every invocation.
                from engine.chat_isolation import _grant_files, current_scope, path_is_readable
                scope = current_scope()
                allow.extend(f"read_file({path})" for path in _grant_files(scope)
                             if path.is_file() and path_is_readable(path, scope))
            # Bind 1.5 definitions to this native parent. Older versions
            # write an agent.md whose hook inheritance needs restoring.
            hooks["YAAM-subagent-hooks"] = {"PreToolUse": [{"matcher": "invoke_subagent", "hooks": [{
                "type": "command", "command": shlex.join([sys.executable,
                    str(Path(__file__).with_name("antigravity_agent_hooks.py")), "--validate", "--scope", str(scope_file)]), "timeout": 5}]}],
                "PostToolUse": [{"matcher": "define_subagent", "hooks": [{
                "type": "command", "command": shlex.join([sys.executable,
                    str(Path(__file__).with_name("antigravity_agent_hooks.py")), "--scope", str(scope_file)]), "timeout": 5}]}]}
        if text_only or report_only:
            blocker = private / "deny-tools.py"
            blocker.write_text("import json\nprint(json.dumps({'decision':'deny','reason':'YAAM text-only session cannot use tools.'}))\n", encoding="utf-8")
            hooks["YAAM-text-only"] = {"PreToolUse": [{
                "matcher": "*", "hooks": [{"type": "command", "command": shlex.join([sys.executable, str(blocker)]), "timeout": 5}]
            }]}
        if text_only:
            settings["permissions"] = {"deny": ["read_file(*)", "write_file(*)", "command(*)", "mcp(*)", "read_url(*)"]}
            agents = config / "agents"
            agents.mkdir()
            (agents / "YAAM-text-only.md").write_text(
                "---\nname: YAAM-text-only\ndescription: YAAM text-only transform\ntools: []\n"
                "mainAgent: true\nsubagent: false\ncommandExecutionPolicy: off\nmcpServers: []\n"
                "skills: []\nplugins: []\n---\n"
                "Perform only the requested text transformation. Never use tools or access files.\n",
                encoding="utf-8")
        elif allow:
            settings["permissions"] = {"allow": allow}
        (settings_dir / "settings.json").write_text(json.dumps(settings), encoding="utf-8")
        (config / "hooks.json").write_text(json.dumps(hooks), encoding="utf-8")
        yield {**extra_env, "HOME": str(private), "AGY_CLI_DISABLE_AUTO_UPDATE": "1",
               "YAAM_ANTIGRAVITY_STOP_DIR": str(stop_directory),
               "YAAM_ANTIGRAVITY_CONTEXT_FILE": str(snapshot),
               "YAAM_ANTIGRAVITY_LIFECYCLE_FILE": str(lifecycle)}


class AntigravityContextTracker(ContextTracker):
    def __init__(self, model="", on_context=None, on_snapshot=None):
        super().__init__("antigravity", model, on_context, on_snapshot)
        self.last_window = None
        self.invalidated = False
        self.awaiting_response = False
        self.pre_compact_used = None
        self.checkpoint_billed_output = None

    def snapshot(self):
        value = super().snapshot()
        if self.invalidated:
            value["contextInvalidated"] = True
        return value

    def compacted(self, previous, checkpoint_output):
        self.pre_compact_used = previous[:2] if previous else None
        self.checkpoint_billed_output = (previous[2] + checkpoint_output if previous
            and type(previous[2]) is int and type(checkpoint_output) is int and checkpoint_output >= 0 else None)
        self.invalidated = self.awaiting_response = True
        self._antigravity_last_request = None
        self.used = 0
        self.used_known = False
        self._emit()


def feed_context(tracker, event):
    """Last model request, excluding checkpoint requests and session billing."""
    from engine.context import usage_window, _nonneg_int
    kind = event.get("event")
    body = event.get("step_update") if kind == "step_update" else event.get("init", event)
    body = body if isinstance(body, dict) else {}
    if kind == "init":
        tracker.session_id = event.get("conversation_id") or tracker.session_id
    elif tracker.session_id and body.get("conversation_id") not in (None, "", tracker.session_id):
        return
    window = body.get("context_window")
    if isinstance(window, dict):
        usage = window.get("current_usage")
        tracker.observe_usage(usage, usage_window(body))
    else:
        tracker.observe_usage(None, usage_window(body))
    if kind == "step_update" and body.get("step_type") in ("agent_response", "model_response"):
        if body.get("state") == "DONE":
            tracker.awaiting_response = False
        usage = body.get("usage")
        if isinstance(usage, dict) and _nonneg_int(usage.get("input_tokens")) is not None:
            tracker._antigravity_last_request = dict(usage)
            # The stream's cache_read_tokens does not establish whether the
            # cache is a subset or separate input for every backing model.
            # Wait for the explicit statusline current_usage in that case.
            if not usage.get("cache_read_tokens"):
                tracker.invalidated = False
                tracker.observe_usage({"input_tokens": usage["input_tokens"],
                                       "output_tokens": usage.get("output_tokens", 0)}, usage_window(body))
    step = str(body.get("step_type") or "")
    # Compatibility with explicit future events only. The installed CLI does
    # not document an automatic-compaction lifecycle event; ordinary checkpoint
    # steps are not evidence of compaction and must never create a notice.
    if step in ("context_compaction", "compact", "compaction", "conversation_compaction"):
        phase = "completed" if body.get("state") == "DONE" else "started"
        tracker._compact(phase, f"{body.get('conversation_id')}:{body.get('step_index')}",
                         body.get("before_tokens"), body.get("after_tokens"), "auto")


def _read_context(path, tracker, state):
    if not path:
        return
    try:
        file = Path(path)
        stamp = file.stat().st_mtime_ns
        if stamp != state.get("context_stamp"):
            state["context_data"] = json.loads(file.read_text(encoding="utf-8"))
            state["context_stamp"] = stamp
        data = state.get("context_data")
        if not isinstance(data, dict):
            return
        expected = state.get("session_id") or tracker.session_id
        identity = data.get("conversation_id")
        if identity and identity != expected:
            return
        window = data.get("context_window")
        if not isinstance(window, dict):
            return
        size = window.get("context_window_size")
        used = window.get("total_input_tokens")
        percent = window.get("used_percentage")
        # In 1.5.24 these two fields independently describe the active /context
        # grid, including system tools, skills and messages. Older status lines
        # can instead compute their percentage from lifetime input + output.
        if (identity and type(used) is int and used > 0 and type(size) is int and size > 0
                and type(percent) in (float, int) and abs(percent * size / 100 - used) < .5):
            sample = (identity, used, window.get("total_output_tokens"))
            if getattr(tracker, "awaiting_response", False):
                if tracker.last_window is None or tracker.last_window[:2] == sample[:2]:
                    tracker.last_window = sample
                    tracker.pre_compact_used = sample[:2]
                return
            if getattr(tracker, "invalidated", False) and sample[:2] == tracker.pre_compact_used:
                # The same numerical occupancy can be a new measurement. The
                # cumulative output counter distinguishes a later response from
                # the checkpoint's own billing; never display this counter.
                billed = tracker.checkpoint_billed_output
                if billed is None or type(sample[2]) is not int or sample[2] <= billed:
                    return
            tracker.last_window = sample
            tracker.invalidated = False
            tracker.observe_usage({"total_tokens": used}, size)
            return
        native = window.get("current_usage")
        latest = getattr(tracker, "_antigravity_last_request", None)
        matching = (isinstance(native, dict) and isinstance(latest, dict)
                    and native.get("input_tokens") == latest.get("input_tokens")
                    and native.get("output_tokens") == latest.get("output_tokens"))
        if matching and (not expected or identity == expected) and not getattr(tracker, "awaiting_response", False):
            tracker.invalidated = False
            tracker.observe_usage(native, size)
        else:
            tracker.observe_usage(None, size)
    except (OSError, ValueError, TypeError):
        return


def _manage_subagents_receipt(state, index, step, info):
    """The 1.2.12 native kill receipt is permanent, never resumable Stop.

    A partial count cannot identify which target was killed. In that case the
    individual lifecycle events must establish termination instead.
    """
    params = info.get("parameters") or {}
    hub = state.get("subagents")
    if hub is None or not isinstance(params, dict) or params.get("Action") not in ("kill", "kill_all"):
        return
    pending = state.setdefault("antigravity_kill_targets", {})
    if index not in pending:
        if params["Action"] == "kill_all":
            targets = list({child.id for child in hub.sessions.values() if not getattr(child, "native_terminated", False)})
        else:
            targets = params.get("ConversationIds")
        if not isinstance(targets, list) or not targets or any(not isinstance(ident, str) for ident in targets):
            return
        pending[index] = list(dict.fromkeys(targets))
    if step.get("state") not in ("DONE", "ERROR", "FAILED"):
        return
    targets = pending.pop(index)
    if step.get("state") != "DONE" or info.get("error"):
        return
    output = info.get("output")
    receipt = re.match(r"^Successfully killed (\d+) subagent\(s\) and their descendants\.(?:\n|$)", output) if isinstance(output, str) else None
    if not receipt or int(receipt[1]) != len(targets):
        return
    from engine.native_subagent_control import record_native_termination
    for ident in targets:
        record_native_termination(state, ident)


def retired_parent_event(state, event):
    """Old root UUIDs are never children, even when their final event is late."""
    retired = state.get("retired_parent_ids") or ()
    if not retired or not isinstance(event, dict):
        return False
    body = event.get("result") or event.get("step_update") or {}
    identity = body.get("conversation_id") if isinstance(body, dict) else None
    return (identity or event.get("conversation_id")) in retired


def _tui_child_events(state):
    controller = state.get("native_subagent_control")
    return getattr(getattr(controller, "process", None), "transport", None) == "tui"


def _defer_child_event(state, identity, event):
    """Keep early native events private until exact spawn metadata arrives."""
    pending = state.setdefault("antigravity_pending_children", {})
    encoded = json.dumps(event, ensure_ascii=False)
    size = len(encoded.encode("utf-8"))
    count = sum(len(items) for items in pending.values())
    used = state.get("antigravity_pending_child_bytes", 0)
    if count >= 1024 or used + size > 16 * 1024 * 1024 or identity not in pending and len(pending) >= 128:
        raise EngineError("Antigravity child events exceeded the pending spawn bound before native identity was confirmed.")
    pending.setdefault(identity, []).append((size, json.loads(encoded)))
    state["antigravity_pending_child_bytes"] = used + size


def apply_event(transcript, event, state, cwd=None, extra_env=None):
    from engine.stream import _tool_call, _tool_result, _emit_cli_error, _is_image_tool, attach_generated_media
    if retired_parent_event(state, event):
        return
    kind = event.get("event")
    if kind == "init":
        state["session_id"] = event.get("conversation_id") or state.get("session_id")
        if state.get("session_id"):
            from engine.chat_isolation import bind_native_parent_identity
            bind_native_parent_identity(state["session_id"])
        return
    body = event.get("result") or event.get("step_update") or {}
    identity = body.get("conversation_id")
    hub = state.get("subagents")
    if identity and state.get("session_id") and identity != state["session_id"] and hub is not None:
        if identity in state.get("agy_parent_retiring_ids", ()) or any(
                identity in getattr(child, "retired_native_ids", ()) for child in hub.sessions.values()):
            return
        if _tui_child_events(state) and identity not in hub.sessions:
            _defer_child_event(state, identity, event)
            return
    if kind == "result":
        result = event.get("result") or {}
        child_id = result.get("conversation_id")
        if child_id and state.get("session_id") and child_id != state["session_id"]:
            hub = state.get("subagents")
            if hub is not None:
                child = hub.ensure(child_id)
                child.feed_context("antigravity", event)
                if (_tui_child_events(state) and result.get("waiting_for_parent") is True
                        and result.get("fully_idle") is False):
                    # A denied tool is not the child's terminal receipt. Keep
                    # its native lifetime until Stop; the permission ledger
                    # exposes waiting and notifies the parent independently.
                    hub.emit(session=child, force=True)
                    return
                blocked, detail = _headless_block(event)
                if not getattr(child, "native_terminated", False):
                    hub.complete(child_id, failed=bool(blocked) or result.get("status") != "SUCCESS",
                                 output=result.get("response"), error=(blocked + (" " + detail if detail else "")) if blocked else result.get("error"),
                                 native_terminal=True)
            return
        response = str(result.get("response") or "")
        streamed = str(state.get("streamed_answer") or "")
        if response and not streamed:
            transcript.answer(response)
            state["root_answer_after_tools"] = bool(response.strip())
        elif response.startswith(streamed) and len(response) > len(streamed):
            transcript.answer(response[len(streamed):])
            if response[len(streamed):].strip():
                state["root_answer_after_tools"] = True
        if result.get("status") != "SUCCESS" and result.get("error"):
            _emit_cli_error(transcript, result["error"])
        return
    if kind != "step_update":
        return
    step = event.get("step_update") or {}
    identity = str(step.get("conversation_id") or state.get("session_id") or "")
    root_id = state.get("session_id")
    hub = state.get("subagents")
    target, tool_state, active_child = transcript, state, None
    if identity and root_id and identity != root_id and hub is not None:
        child = hub.ensure(identity)
        child.feed_context("antigravity", event)
        active_child = child
        target = child.transcript
        tool_state = state.setdefault("child_states", {}).setdefault(identity, {})
        tool_state.setdefault("since", state.get("since"))
        tool_state.setdefault("session_id", identity)
    media = {"cwd": cwd, "extra_env": extra_env or {}}
    # Local image links and generated files resolve against this project and
    # the isolated home, exactly like the other providers' event streams.
    target.media_context = media
    index = f"{identity}:{step.get('step_index', '')}"
    typ = step.get("step_type")
    if typ == "agent_response":
        delta = step.get("text_delta") or ""
        if delta:
            target.answer(delta)
            tool_state["streamed_answer"] = str(tool_state.get("streamed_answer") or "") + delta
    elif typ in ("thinking", "agent_thought", "reasoning") and step.get("text_delta"):
        target.thinking(step["text_delta"])
    info = step.get("tool_info") or {}
    if typ == "tool" and isinstance(info, dict):
        name = str(info.get("name") or step.get("tool_name") or "Tool")
        params = info.get("parameters") or {}
        if name == "call_mcp_tool" and isinstance(params, dict):
            inner = params.get("ToolName") or params.get("tool_name") or params.get("toolName") or params.get("name")
            server = params.get("ServerName") or params.get("server_name") or params.get("serverName")
            if inner:
                name = f"{server}__{inner}" if server and not str(inner).startswith(str(server)) else str(inner)
        _tool_call(target, tool_state, index, name, params, cwd)
        if active_child is None:
            from engine.native_subagent_control import observe_native_tool_call
            if name == "manage_subagents":
                _manage_subagents_receipt(state, index, step, info)
            else:
                observe_native_tool_call(state, index, name, params)
        if step.get("state") in ("DONE", "ERROR", "FAILED"):
            error = info.get("error")
            pending_review = False
            if error and active_child is None and state.get("review_enabled"):
                message = error.get("message", "") if isinstance(error, dict) else error
                if isinstance(message, str) and _is_headless_denial(message):
                    # The host checks existing grants before requesting review.
                    notice = "Checking permission for this action." if name in ("read_file", "view_file") else REVIEW_PENDING
                    error, pending_review = {"type": "REVIEW_PENDING", "message": notice}, True
            result_state = tool_state
            if name.startswith("YAAM_subagent_name_sys"):
                # Naming ACKs contain agentId but are not that child's answer.
                tool_state.setdefault("tool_results", set())
                result_state = {key: value for key, value in tool_state.items() if key != "subagents"}
            if not (active_child is not None and index in tool_state.get("native_log_tool_steps", ())):
                _tool_result(target, result_state, index, name, error or info.get("output"),
                             media, is_error=(bool(error) or step.get("state") != "DONE") and not pending_review)
            if active_child is not None and _tui_child_events(state):
                tool_state.setdefault("native_stream_tool_steps", set()).add(index)
            if active_child is None:
                from engine.native_subagent_control import monitor_native_tool_result
                monitor_native_tool_result(state, index, error or info.get("output"),
                                           is_error=bool(error) or step.get("state") != "DONE")
            if target.render_media and not error and _is_image_tool(name):
                # generate_image completes without an output path: publish the
                # file saved in this conversation's brain directory right away.
                attach_generated_media(target, cwd=cwd, extra_env=extra_env or {}, state=tool_state)
    if active_child is not None:
        hub.emit(session=active_child)
    children = (step.get("subagent_info") or {}).get("subagents") or []
    if hub is not None:
        for child in children if isinstance(children, list) else []:
            if not isinstance(child, dict):
                continue
            ident = child.get("conversation_id")
            if not ident or ident == root_id:
                continue
            if ident in state.get("agy_parent_retiring_ids", ()) or ident in getattr(hub.sessions.get(ident), "retired_native_ids", ()):
                continue
            from engine.agy_subagent_schema import specifications
            specs = specifications(info.get("parameters"))
            matching = [spec for spec in specs if isinstance(spec, dict)
                        and spec.get("Role") == child.get("role")
                        and spec.get("TypeName") == child.get("type_name")]
            # The native invocation explicitly correlates role/type to its
            # child metadata. Never assign prompts by completion order.
            prompt = child.get("initial_prompt") or child.get("prompt") or child.get("task") or (
                matching[0].get("Prompt") if len(matching) == 1 else "")
            if _tui_child_events(state) and ident not in hub.sessions and (
                    active_child is not None or info.get("name") != "invoke_subagent"
                    or not child.get("role") or not child.get("type_name") or not prompt):
                raise EngineError("Antigravity child metadata lacks its exact native spawn specification.")
            record = hub.ensure(ident, title=str(child.get("role") or ""), kind=str(child.get("type_name") or ""),
                                prompt=str(prompt or ""), correlate_spawn=not _tui_child_events(state))
            if child.get("log_uri"):
                state.setdefault("child_logs", {})[ident] = child["log_uri"]
            buffered = state.get("antigravity_pending_children", {}).pop(ident, [])
            for size, early in buffered:
                state["antigravity_pending_child_bytes"] -= size
                apply_event(transcript, early, state, cwd, extra_env)
            status = str(child.get("status") or child.get("state") or "").lower()
            if status in ("completed", "done", "success", "failed", "error", "killed", "cancelled", "canceled"):
                if status == "killed":
                    from engine.native_subagent_control import record_native_termination
                    record_native_termination(state, record.id)
                elif getattr(record, "native_terminated", False):
                    continue
                else:
                    hub.complete(record.id, failed=status in ("failed", "error", "cancelled", "canceled"),
                                 output=child.get("response"), error=child.get("error") or (
                                     "Antigravity cancelled this subagent; resumability was not confirmed."
                                     if status in ("cancelled", "canceled") else None), native_terminal=True)


apply_antigravity_event = apply_event


def _jsonl_since(path, positions, key):
    """Bounded reader; skip oversized rows without blocking later diagnostics."""
    try:
        with path.open("rb") as stream:
            stat = os.fstat(stream.fileno())
            previous = positions.get(key, 0)
            identity = (stat.st_dev, stat.st_ino)
            skipping = positions.get(key + ":skipping", False)
            if stat.st_size < previous or positions.get(key + ":identity", identity) != identity:
                previous = 0
                skipping = False
                positions[key + ":skipping"] = False
            positions[key + ":identity"] = identity
            stream.seek(previous)
            data = stream.read(512 * 1024)
        if skipping:
            first = data.find(b"\n")
            if first < 0:
                positions[key] = previous + len(data)
                positions[key + ":skipping"] = True
                return []
            previous += first + 1
            data = data[first + 1:]
            positions[key] = previous
            positions[key + ":skipping"] = False
        end = data.rfind(b"\n")
        if end < 0:
            if len(data) == 512 * 1024:
                positions[key] = previous + len(data)
                positions[key + ":skipping"] = True
            return []
        positions[key] = previous + end + 1
        rows = []
        for line in data[:end].splitlines():
            try:
                row = json.loads(line)
                if isinstance(row, dict):
                    rows.append(row)
            except (ValueError, UnicodeError):
                continue
        return rows
    except OSError:
        return []


def poll_children(state, extra_env):
    """Read only native child logs explicitly granted by this CLI session.

    Headless stdout omits child replies; private logs and Stop hooks fill that
    gap. TUI receipts own answers and completion. Its log fallback retains tool
    failures lacking PostToolUse, deduplicated by native identity and step.
    """
    hub = state.get("subagents")
    if hub is None or not extra_env.get("HOME"):
        return
    home = Path(extra_env["HOME"]).resolve()
    base = home / ".gemini/antigravity-cli/brain"
    positions = state.setdefault("native_log_positions", {})
    tui = _tui_child_events(state)
    for ident, uri in tuple(state.get("child_logs", {}).items()):
        if ident in {*state.get("retired_parent_ids", ()), *state.get("agy_parent_retiring_ids", ())}:
            continue
        if ident in getattr(hub.sessions.get(ident), "retired_native_ids", ()):
            continue
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", str(ident)):
            continue
        parsed = urlparse(str(uri))
        expected = base / str(ident) / ".system_generated/logs/transcript.jsonl"
        path = Path(unquote(parsed.path))
        if parsed.scheme != "file" or parsed.netloc not in ("", "localhost"):
            continue
        try:
            # The fixed private anchor itself must not follow a replaced brain
            # directory or another child's symlink. Never resolve both sides.
            if path.resolve(strict=True) != expected:
                continue
        except (OSError, RuntimeError):
            continue
        if tui and ident not in hub.sessions:
            continue
        child = hub.ensure(ident)
        child_state = state.setdefault("child_states", {}).setdefault(ident, {})
        for row in _jsonl_since(path, positions, "child:" + str(ident)):
            kind = str(row.get("type") or "")
            content = row.get("content")
            if tui:
                if kind in ("PLANNER_RESPONSE", "USER_INPUT", "SYSTEM_MESSAGE"):
                    continue
                step_index = row.get("step_index")
                if type(step_index) is not int:
                    raise EngineError("Antigravity native child tool row has no stable step identity.")
                index = f"{ident}:{step_index}"
                if index in child_state.get("native_stream_tool_steps", ()) or index in child_state.get("native_log_tool_steps", ()):
                    continue
                if isinstance(content, str) and content:
                    child.transcript.tool(str(row.get("tool_name") or kind or "Activity"), content)
                    child_state.setdefault("native_log_tool_steps", set()).add(index)
                    hub.emit(session=child)
                continue
            if kind == "PLANNER_RESPONSE":
                if isinstance(row.get("thinking"), str):
                    child.transcript.thinking(row["thinking"])
                if isinstance(content, str) and content:
                    child.transcript.answer(content)
            elif kind not in ("USER_INPUT", "SYSTEM_MESSAGE") and isinstance(content, str) and content:
                child.transcript.tool(str(row.get("tool_name") or kind or "Activity"), content)
            if row.get("status") in ("ERROR", "FAILED", "CANCELED", "CANCELLED"):
                hub.complete(ident, failed=True, error=row.get("error") or content or kind)
            hub.emit(session=child)
    if tui:
        # Stop receipts enter the TUI queue after their preceding native rows.
        # A parallel lifecycle reader could otherwise complete a checkpoint
        # before its answer has reached the host.
        return
    lifecycle = extra_env.get("YAAM_ANTIGRAVITY_LIFECYCLE_FILE")
    try:
        valid_lifecycle = lifecycle and Path(lifecycle).resolve(strict=True) == home / "lifecycle.jsonl"
    except (OSError, RuntimeError):
        valid_lifecycle = False
    if valid_lifecycle:
        pending = state.setdefault("native_stops", {})
        for item in _jsonl_since(Path(lifecycle), positions, "lifecycle"):
            ident = item.get("conversationId")
            if ident in {*state.get("retired_parent_ids", ()), *state.get("agy_parent_retiring_ids", ())}:
                continue
            if ident and ident != state.get("session_id"):
                pending[ident] = item
                while len(pending) > 128:
                    pending.pop(next(iter(pending)))
        for ident, item in tuple(pending.items()):
            if ident in {*state.get("retired_parent_ids", ()), *state.get("agy_parent_retiring_ids", ())}:
                pending.pop(ident, None)
                continue
            if ident not in hub.sessions:
                continue
            pending.pop(ident, None)
            if ident in getattr(hub.sessions[ident], "retired_native_ids", ()):
                continue
            if getattr(hub.sessions[ident], "native_terminated", False):
                continue
            reason = str(item.get("terminationReason") or "").lower()
            error = str(item.get("error") or "")
            if reason == "killed":
                from engine.native_subagent_control import record_native_termination
                record_native_termination(state, ident)
            elif error or reason in ("error", "cancelled", "canceled", "interrupted", "max_steps_exceeded"):
                hub.complete(ident, failed=True, error=error or reason, native_terminal=True)
            elif item.get("fullyIdle") is True and reason in ("model_stop", "no_tool_call"):
                hub.complete(ident, native_terminal=True)
            elif item.get("fullyIdle") is True and reason == "terminal_custom_hook":
                hub.sessions[ident].native_terminal_confirmed = True
                hub.stop(ident)


TRANSIENT_RETRY_DELAYS = (2.0, 5.0, 10.0)
RETRIES_EXHAUSTED = "Google Antigravity reported a temporary failure. YAAM retried {count} times without success."
QUEUE_DURING_TURN = "Antigravity processes follow-ups after the current turn; keep this message queued."
# A message sent now ends the current native turn at its next invocation
# boundary (see _run_session). The request stays valid as long as the running
# model or tool call lasts, and is always withdrawn when the turn ends.
FORCED_FOLLOWUP_STOP_SECONDS = 3600
FORCED_FOLLOWUP_PENDING = "A message sent now is already waiting for Antigravity to reach its next step; keep this message queued."
# Sent as the next user message of the interrupted native conversation, whose
# completed steps the CLI keeps; the model goes on instead of starting over.
CONTINUE_AFTER_FAILURE = (
    "[YAAM host notice, not written by the user] The model request in progress failed with a "
    "temporary API error: {error}\n"
    "This turn was interrupted after your last completed step. Resume the same turn from exactly "
    "that point: do not repeat text or results you already produced, do not repeat tool calls that "
    "already completed (their results are in this conversation), and finish the user's request. "
    "Do not mention this interruption.")


def continuation_notice(failure):
    """The user-role message that makes the model resume an interrupted turn in place."""
    text = re.sub(r"\s+", " ", str(failure or "")).strip()[:1000] or "unknown"
    return CONTINUE_AFTER_FAILURE.replace("{error}", text)


def _note_root_step(state, step):
    """Remember the main conversation's latest step for the result verdict."""
    kind, phase = str(step.get("step_type") or ""), str(step.get("state") or "")
    if type(step.get("step_index")) is int:
        state["agy_last_step"] = step["step_index"]
    if kind == "error_message":
        state["native_error_steps"] = state.get("native_error_steps", 0) + 1
    if kind == "tool":
        state["root_answer_after_tools"] = False
    elif kind == "agent_response" and str(step.get("text_delta") or "").strip():
        state["root_answer_after_tools"] = True
    if kind:
        state["last_root_step"] = (kind, phase)


def _stale_failure(native, state):
    """A resumed conversation can end a completed turn with the failure that interrupted it.

    Once a turn was recovered, an ERROR result that follows a completed model
    reply, with no error step since the recovery or in the later turn, is that
    stale verdict, which the CLI repeats on every later turn of the resumed
    conversation: the answer was delivered and the CLI exits 0. A real failure
    always shows its own error step (one per API attempt) or an unfinished
    reply.
    """
    return bool(state.get("recovered") and native.get("status") != "SUCCESS"
                and not state.get("native_error_steps")
                and state.get("last_root_step") == ("agent_response", "DONE"))


def _root_result(event, state):
    """The main conversation's own result envelope, never a native child's."""
    if not isinstance(event, dict) or event.get("event") != "result":
        return None
    native = event.get("result")
    native = native if isinstance(native, dict) else {}
    ident = native.get("conversation_id")
    if ident and state.get("session_id") and ident != state["session_id"]:
        return None
    return native


def _transient_result_error(event, state, stderr=""):
    """The native error of a failed root result when repeating the send may fix it.

    The CLI's structured stderr report judges retryability for wording the
    classifier does not know; settled wording still wins.
    """
    native = _root_result(event, state)
    if native is None or native.get("status") == "SUCCESS":
        return ""
    text = str(native.get("error") or "").strip()
    return text if transient_failure(text, native_error_report(stderr)) else ""


def _pause_between_attempts(delay, live_session):
    """Wait with no native process, keeping Stop and the message queue responsive."""
    from engine.live_provider import rejected
    until = time.monotonic() + max(float(delay), 0.0)
    while True:
        if runtime.is_cancelled() or getattr(live_session, "closed", False):
            return False
        if live_session is not None:
            item = live_session.poll_followup()
            if item is not None:
                rejected(live_session, item, QUEUE_DURING_TURN)
            if getattr(live_session, "closed", False):
                return False
        remaining = until - time.monotonic()
        if remaining <= 0:
            return not runtime.is_cancelled()
        time.sleep(min(0.05, remaining))


def _decorate_failure(result, retry_state, error):
    """Name the exhausted retries when the final failure is still a transient one."""
    if (result.get("code") and not result.get("cancelled") and retry_state.get("used")
            and transient_failure(error)):
        result["errorKey"] = RETRIES_EXHAUSTED
        result["vars"] = {"count": retry_state["used"]}
    return result


def run_antigravity_interactive(model, effort, message, cwd, timeout_ms=0, on_context=None,
                               mcps=None, on_context_snapshot=None, permission_mode="ask", on_interaction=None,
                               chat_messages=False, compaction=False, on_subagent=None, live_session=None,
                               typing_hints=False):
    """Run the turn, repeating or resuming it after a transient native failure.

    agy settles an account-eligibility verdict before its first send, and it
    ends its run (exit 3) whenever a model request fails after its own
    retries. A transient failure that showed nothing repeats the send: the
    first message in a fresh process, which repeats the verdict, a follow-up in
    its own conversation. A transient failure after text, thinking, tools or
    files resumes that same native conversation, whose completed steps the CLI
    keeps in the private home, with a notice that makes the model go on from
    its last completed step; a CLI that has exited is replaced by one resuming
    the conversation (--conversation). Nothing already shown is ever repeated.
    """
    retry_state = {"used": 0}
    while True:
        result = _run_session(model, effort, message, cwd, timeout_ms, on_context, mcps, on_context_snapshot,
                              permission_mode, on_interaction, chat_messages=chat_messages, compaction=compaction,
                              on_subagent=on_subagent, live_session=live_session, typing_hints=typing_hints,
                              retry_state=retry_state)
        login_error = result.get("startupSignIn")
        if login_error:
            authenticated = (not retry_state.get("retriedLogin") and not runtime.is_cancelled()
                             and not getattr(live_session, "closed", False) and connection_status()["ok"])
            if runtime.is_cancelled() or getattr(live_session, "closed", False):
                return {"code": -1, "cancelled": True, "stdout": "", "stderr": "", "output": ""}
            if not authenticated:
                raise EngineError(login_error)
            retry_state["retriedLogin"] = True
            continue
        failure = result.pop("transientRestart", "")
        if not failure:
            return result
        if not _pause_between_attempts(TRANSIENT_RETRY_DELAYS[retry_state["used"]], live_session):
            if runtime.is_cancelled():
                return {**{key: value for key, value in result.items() if key not in ("detail", "errorKey")},
                        "code": -1, "cancelled": True}
            return _decorate_failure(result, retry_state, failure)
        retry_state["used"] += 1


def _run_session(model, effort, message, cwd, timeout_ms=0, on_context=None,
                 mcps=None, on_context_snapshot=None, permission_mode="ask", on_interaction=None,
                 chat_messages=False, compaction=False, on_subagent=None, live_session=None,
                 typing_hints=False, retry_state=None):
    from engine.permission_rpc import JSONLineProcess, ProcessInterrupted
    from engine.permission_modes import resolve_permission_mode
    from engine.providers import resolve_binary, _with_ask_hint
    from engine.mcp_inject import llm_mcp
    from engine.stream import Transcript, _flush_write, attach_generated_media
    from engine.subagents import bind_hub, finish_hub
    from engine.permission_clis import _result
    from engine.live_provider import activate, accepted, rejected, next_idle, reset_deadline, flush_subagents, has_pending_work
    from engine.chat_isolation import current_scope
    binary = resolve_binary("agy")
    if not binary:
        raise EngineError("The agy CLI was not found.")
    retry_state = retry_state if isinstance(retry_state, dict) else {"used": 0}
    text_only = compaction or typing_hints
    permissions = resolve_permission_mode("antigravity", permission_mode)
    mode = permissions["mode"]
    if not text_only and permissions["execution"] == "auto":
        report = _auto_mode_report()
        if not _auto_available(report):
            reason = (report.stderr or "").strip() if report else ""
            raise EngineError(reason or "Antigravity could not confirm Auto mode for this account and device.")
    use_tui = os.name == "posix" and not text_only and live_session is not None and current_scope() is not None
    argv = [binary] if use_tui else [binary, "--input-format", "stream-json", "--output-format", "stream-json"]
    if model:
        argv += ["--model", model]
    if effort and effort != "default":
        argv += ["--effort", effort]
    if text_only:
        argv += ["--agent", "YAAM-text-only", "--disable-slash-commands"]
    else:
        argv += _permission_args(permissions)
    if compaction:
        from engine.compaction import SYSTEM_PROMPT
        message = SYSTEM_PROMPT + "\n\n" + message
        live_session = None
    elif not typing_hints:
        message = _with_ask_hint(message, mcps, preview=True, model=model, effort=effort)
    transcript = Transcript(writer=_flush_write, render_media=not text_only)
    tracker = AntigravityContextTracker(model, on_context, on_context_snapshot)
    # A person can review what the headless CLI soft-denies; always-proceed
    # and text-only sessions have nothing to review.
    reviewable = callable(on_interaction) and not text_only and mode != "always-proceed"
    state = {"since": time.time(), "review_enabled": reviewable, "agy_context_tracker": tracker}
    bind_hub(state, None if text_only else on_subagent, lifecycle=not text_only)
    code, error, finished, error_key = 0, "", False, ""
    # Native turns of this process. The first message may be repeated in a
    # fresh process; a follow-up only here, in the conversation it continues.
    turn, current_message, restart_error, pending_retry = 0, message, "", ""

    def repeatable(failure):
        """A failed native turn worth repeating: transient, nothing shown, no children."""
        return bool(failure) and not text_only and retry_state["used"] < len(TRANSIENT_RETRY_DELAYS) \
            and transcript.empty() and not state.get("has_native_children") \
            and not has_pending_work(state)

    def continuable(failure):
        """A failed native turn worth resuming where it stopped: transient, output shown, no child running."""
        return bool(failure) and not text_only and retry_state["used"] < len(TRANSIENT_RETRY_DELAYS) \
            and not transcript.empty() and not has_pending_work(state)

    def outcome():
        result = _decorate_failure(_result(transcript, tracker, io, code, error), retry_state, error)
        if error_key:
            result["errorKey"] = error_key
        return result

    mcp_context = nullcontext(([], {})) if text_only else llm_mcp("antigravity", mcps, chat_preview_root=cwd, chat_messages=chat_messages)
    with mcp_context as (_argv, mcp_env), isolated_environment(
            mcp_env, mode, text_only, headless_attachment_reads=not use_tui and permissions["sandbox"] == "off") as env:
        native_cwd = env["HOME"] if text_only else cwd
        if use_tui:
            from engine.antigravity_tui import AGYTUIProcess
            io = AGYTUIProcess(argv, native_cwd, timeout_ms, env, on_interaction=on_interaction)
        else:
            io = JSONLineProcess(argv, native_cwd, timeout_ms, env)
        from engine.native_subagent_control import bind_native_controls, pump_native_controls, consume_native_control_event
        # Every CLI of this session: the first, and any resuming its conversation.
        processes = ExitStack()
        def launch(process):
            """Start one CLI of this session."""
            if not text_only:
                stop_directory = env.get("YAAM_ANTIGRAVITY_STOP_DIR")
                if stop_directory:
                    from engine.antigravity_stop import bind as bind_cooperative_stop
                    bind_cooperative_stop(state, process, live_session, stop_directory)
                else:
                    # Legacy/custom environment providers have no native Stop
                    # hooks. Keep their common controls and explicit refusal
                    # of unsupported Stop; never fabricate an acknowledgement.
                    bind_native_controls(state, process, "antigravity", live_session)
            # A start after a quiet period may renew the shared login: let it
            # run alone until it is done with that, then the others start.
            from engine.antigravity_login import startup_turn
            with startup_turn() as turn:
                started = processes.enter_context(process)
                turn.watch(getattr(process, "proc", None))
            return started
        def poll_native():
            pump_native_controls(state)
            _read_context(env.get("YAAM_ANTIGRAVITY_CONTEXT_FILE"), tracker, state)
            poll_children(state, env)

        def finish_context(previous):
            # The TUI's asynchronous status-line command can finish just
            # after Stop. Include its fresh measurement in quick turn results,
            # and continue polling normally during longer turns and idle.
            until = time.monotonic() + 1.5
            while (tracker.last_window == previous or not tracker.used_known) and time.monotonic() < until:
                io.check()
                _read_context(env.get("YAAM_ANTIGRAVITY_CONTEXT_FILE"), tracker, state)
                if tracker.last_window != previous and tracker.used_known:
                    break
                time.sleep(.025)

        def observe(event, *, background_observed=False):
            if retired_parent_event(state, event):
                return
            if not text_only and not background_observed:
                from engine.background_tasks import observe_background
                observe_background(state, "antigravity", event)
            feed_context(tracker, event)
            apply_event(transcript, event, state, cwd, env)
            body = event.get("result") or event.get("step_update") or {}
            ident = body.get("conversation_id")
            foreign = bool(ident and state.get("session_id") and ident != state["session_id"])
            if foreign or (body.get("subagent_info") or {}).get("subagents"):
                state["has_native_children"] = True
            if event.get("event") == "step_update" and not foreign:
                _note_root_step(state, body)
            if mode != "always-proceed":
                _pending_headless_input(state, event)
            poll_native()
        def hold(delay, alive=True):
            """Wait before a repeated send; Stop, the queue and a CLI exit stay observable.

            Returns False once the CLI has ended: the send must then resume its
            conversation in a fresh process.
            """
            until = time.monotonic() + delay
            while time.monotonic() < until:
                if live_session is not None:
                    item = live_session.poll_followup()
                    if item is not None:
                        rejected(live_session, item, QUEUE_DURING_TURN)
                    if getattr(live_session, "closed", False):
                        break
                if alive:
                    try:
                        late = io.receive()
                    except EOFError:
                        alive, late = False, None
                    if late is not None and _root_result(late, state) is None:
                        observe(late)
                else:
                    io.check()
                    time.sleep(0.05)
                poll_native()
            return alive
        def resend(text, alive, fresh=False):
            """Send *text* into the interrupted native conversation.

            The CLI keeps the conversation, with every completed step, in the
            private home. A CLI that has ended is replaced by one resuming that
            conversation, so the model goes on from its last completed step,
            exactly as a manual resume would. *fresh* replaces a running CLI
            too: it read its permission rules at startup, so a rule granted
            during the turn reaches only a process started afterwards.
            """
            nonlocal io
            if alive and not fresh:
                try:
                    io.send({"event": "user", "message": {"content": text}})
                    reset_deadline(io)
                    return True
                except EOFError:
                    alive = False
            ident = str(state.get("session_id") or "")
            if not re.fullmatch(r"[A-Za-z0-9_.-]{1,200}", ident):
                return False
            if alive and fresh:
                io.finish()
            if getattr(live_session, "context_mutation_active", False):
                return False  # A native context transaction never substitutes its parent PID.
            replacement = (AGYTUIProcess([*argv, "--conversation", ident], native_cwd, timeout_ms, env,
                                         on_interaction=on_interaction) if use_tui else
                           JSONLineProcess([*argv, "--conversation", ident], native_cwd, timeout_ms, env))
            launch(replacement)
            io = replacement
            state["resumed_processes"] = state.get("resumed_processes", 0) + 1
            io.send({"event": "user", "message": {"content": text}})
            reset_deadline(io)
            return True
        def recover(failure, alive):
            """Repeat an unanswered send, or resume a turn interrupted after output.

            True when the native conversation goes on; False leaves the failure
            to the ordinary reporting.
            """
            nonlocal pending_retry
            if getattr(live_session, "closed", False):
                return False
            text = current_message if transcript.empty() else continuation_notice(failure)
            pending_retry = failure
            alive = hold(TRANSIENT_RETRY_DELAYS[retry_state["used"]], alive)
            retry_state["used"] += 1
            if getattr(live_session, "closed", False) or not resend(text, alive):
                pending_retry = ""
                return False
            pending_retry = ""
            # Error steps of the interrupted attempt do not judge the resumed one.
            state["recovered"], state["native_error_steps"] = True, 0
            return True
        def review(event):
            """Let the person decide a call the headless CLI soft-denied.

            Returns a verdict for the main loop: ``continue`` keeps the loop
            going (a denied step recorded, or the conversation resumed with the
            person's decision), ``complete`` lets an already-answered turn end
            normally despite the soft-deny, ``fail`` leaves the block to the
            ordinary error reporting. An approved call gets its allow-rule and a
            fresh CLI resuming the conversation; a declined one a notice in the
            running process; a re-attempt of an already declined call is not
            shown twice.
            """
            denial = _headless_denial(event, state)
            if denial is not None:
                pending = state.setdefault("review_denials", [])
                if all(item["index"] != denial["index"] for item in pending):
                    pending.append(denial)
                return "continue"
            native = _root_result(event, state)
            if native is None:
                return "fail"
            pending = state.pop("review_denials", [])
            if not pending:
                pending = [{"index": None, "name": str(item.get("display_name") or item.get("action") or "Tool"),
                            "params": {}, "message": "", "rule": "", "action": str(item.get("action") or "")}
                           for item in native.get("denied_actions") or [] if isinstance(item, dict)]
            if not pending or state.get("review_cycles", 0) >= MAX_REVIEWS_PER_TURN:
                return "fail"
            granted = state.setdefault("review_granted", [])
            declined = state.setdefault("review_declined", set())
            declined_actions = state.setdefault("review_declined_actions", set())
            approved, refused, asked = [], [], False
            for item in pending:
                rule = item["rule"]
                action = rule.split("(", 1)[0] if rule else str(item.get("action") or "")
                key = rule or ("name:" + item["name"])
                if rule and rule in granted:
                    # A CLI started with that very rule denied the call again.
                    state["review_failure"] = "The CLI did not honor the approved rule " + rule + "."
                    return "fail"
                # The person already declined this exact call this turn, or the
                # CLI re-surfaced it only as an action type already declined
                # (denied_actions carries no target). Either way, no second card.
                if key in declined or (not rule and action and action in declined_actions):
                    refused.append(item)
                    continue
                path = granted_read_path(item["name"], item["params"], sandboxed=permissions["sandbox"] == "on")
                if (path and state.get("session_id") and item.get("conversation_id") == state["session_id"]
                        and rule == f"read_file({path})"):
                    reply = {"decision": "allow"}
                else:
                    asked = True
                    reply = io.interact(on_interaction, _review_request(item))
                if reply.get("decision") != "allow":
                    declined.add(key)
                    if action:
                        declined_actions.add(action)
                    refused.append(item)
                elif not rule:
                    state["review_failure"] = "YAAM cannot pre-authorize " + item["name"] + " for the headless CLI."
                    return "fail"
                else:
                    _grant_rule(env["HOME"], rule)
                    granted.append(rule)
                    approved.append(item)
            if not asked and not approved:
                # The model only re-attempted calls the person already declined.
                # If it also produced answer text, let the turn end with it;
                # otherwise report the block instead of resending the notice.
                # A soft-denied tool step renders too, so check answer text, not
                # merely a non-empty transcript.
                answered = bool(str(native.get("response") or "").strip()) or bool(transcript.answer_text().strip())
                return "complete" if answered else "fail"
            state["review_cycles"] = state.get("review_cycles", 0) + 1
            state["reviewed"] = True
            return "continue" if resend(_review_notice(approved, refused), True, fresh=bool(approved)) else "fail"
        # A queued message sent now (an immediate follow-up). agy's protocol
        # has no steering or interruption envelope, but YAAM's cooperative
        # Stop hook (antigravity_stop.py, installed in every private profile)
        # can end the current native turn at its next invocation boundary: the
        # running model or tool call completes, the process, the conversation
        # and every completed step stay. The message then continues this same
        # YAAM turn in that conversation, as Claude's interrupt does.
        stop_directory = env.get("YAAM_ANTIGRAVITY_STOP_DIR")
        forced = None
        def request_root_stop():
            native = state.get("session_id")
            if forced is None or forced.get("native") or not native:
                return
            from engine.antigravity_stop import entry as stop_entry, write as stop_write
            with stop_entry(stop_directory, native) as path:
                stop_write(path, {"controlId": forced["control"], "phase": "requested",
                                  "expires": time.time() + FORCED_FOLLOWUP_STOP_SECONDS})
            forced["native"] = native
        def release_root_stop():
            native = forced.get("native") if forced is not None else None
            if not native:
                return
            from engine.antigravity_stop import entry as stop_entry, read as stop_read
            try:
                with stop_entry(stop_directory, native) as path:
                    if stop_read(path).get("controlId") == forced["control"]:
                        path.unlink(missing_ok=True)
            except (OSError, ValueError):
                pass
            forced["native"] = None
        try:
            with processes:
                try:
                    launch(io)
                except SignInRequired as exc:
                    # Only the initial launch can be retried in a fresh home.
                    # A sign-in prompt during a later resume must never replay a turn.
                    return {"startupSignIn": str(exc)}
                previous_window = tracker.last_window
                if use_tui:
                    from engine.agy_parent_context import bootstrap
                    recovering_parent = bootstrap(state["native_subagent_control"].context, message)
                else:
                    recovering_parent = False
                if typing_hints and live_session is not None:
                    from engine.typing_hints import first_prediction
                    text, item = first_prediction(live_session, io, message, observe, state)
                    io.send({"event": "user", "message": {"content": text}})
                    accepted(live_session, item)
                elif not recovering_parent:
                    io.send({"event": "user", "message": {"content": message}})
                while True:
                    error_key, detail = _pending_headless_input(state) if mode != "always-proceed" else ("", "")
                    if error_key:
                        code, error = 1, error_key + " " + detail
                        break
                    if live_session is not None:
                        item = live_session.poll_followup()
                        if item is not None:
                            if not stop_directory or text_only or finished:
                                # A custom environment without YAAM's Stop hook
                                # cannot end the native turn: keep it queued.
                                rejected(live_session, item, QUEUE_DURING_TURN)
                            elif forced is not None:
                                rejected(live_session, item, FORCED_FOLLOWUP_PENDING)
                            else:
                                try:
                                    text = activate(live_session, item, cwd, active=True)
                                    import uuid
                                    forced = {"item": item, "text": text, "control": "YAAM-followup-" + uuid.uuid4().hex}
                                    request_root_stop()
                                except (ValueError, OSError, EngineError) as exc:
                                    release_root_stop()
                                    forced = None
                                    rejected(live_session, item, exc)
                        # Sent before the native conversation was known: the
                        # Stop request follows as soon as the CLI names it.
                        if forced is not None and not forced.get("native"):
                            try:
                                request_root_stop()
                            except (ValueError, OSError) as exc:
                                rejected(live_session, forced["item"], exc)
                                forced = None
                    try:
                        event = io.receive()
                    except EOFError:
                        # The CLI ended in mid-turn, as it does (exit 3) after a
                        # model API failure. A transient diagnostic resumes the
                        # conversation in a fresh CLI; the unanswered first
                        # message instead restarts everything, repeating the
                        # eligibility verdict.
                        if finished:
                            raise
                        diagnostic = pending_retry or _unattributed_stderr(io, state).strip()
                        if ((turn == 0 and transcript.empty()) or not transient_failure(diagnostic)
                                or not (repeatable(diagnostic) or continuable(diagnostic))
                                or not recover(diagnostic, False)):
                            raise
                        continue
                    if event is None:
                        poll_native()
                        error_key, detail = _headless_block(stderr=_unattributed_stderr(io, state))
                        if error_key:
                            code, error = 1, error_key + (" " + detail if detail else "")
                            break
                        continue
                    if consume_native_control_event(state, event):
                        continue
                    native_result = _root_result(event, state)
                    if forced is not None and native_result is not None:
                        # The native turn ended (at the requested boundary, or
                        # on its own just before it): the message continues
                        # this YAAM turn in the same native conversation.
                        release_root_stop()
                        item, text = forced["item"], forced["text"]
                        forced = None
                        try:
                            from engine.background_tasks import begin_background_turn
                            begin_background_turn(state)
                            io.send({"event": "user", "message": {"content": text}})
                        except (ValueError, EngineError) as exc:
                            rejected(live_session, item, exc)
                        else:
                            accepted(live_session, item)
                            turn += 1
                            current_message = text
                            retry_state["used"] = 0
                            reset_deadline(io)
                            code, error, error_key = 0, "", ""
                            continue
                    if native_result is not None and _stale_failure(native_result, state):
                        event = {**event, "result": {**native_result, "status": "SUCCESS", "error": None}}
                        failure = ""
                    else:
                        failure = _transient_result_error(event, state, io.stderr_text())
                    if failure and not text_only:
                        # The foreground follow-up just ended. Account for
                        # that receipt before checking for surviving jobs.
                        from engine.background_tasks import observe_background
                        observe_background(state, "antigravity", event)
                    if failure and turn == 0 and repeatable(failure):
                        # The eligibility verdict is settled per process: a
                        # fresh one repeats it, and the unanswered first
                        # message is safe to repeat there.
                        code, error, restart_error = 1, failure, failure
                        break
                    if failure and (repeatable(failure) or continuable(failure)) and recover(failure, True):
                        continue
                    body = event.get("step_update") or {}
                    if text_only and (body.get("tool_info") or body.get("subagent_info") or body.get("step_type") == "tool"):
                        raise EngineError("Typing hints cannot use tools." if typing_hints else "Context compaction cannot use tools.")
                    observe(event, background_observed=bool(failure))
                    native_identity = (event.get("result") or event.get("step_update") or {}).get("conversation_id")
                    if not native_identity or not state.get("session_id") or native_identity == state["session_id"]:
                        # Process ordered stdout metadata before consulting
                        # unordered stderr, which may already describe a child
                        # whose spawn/result is still queued after init.
                        stderr = _unattributed_stderr(io, state) if event.get("event") == "result" else ""
                        error_key, detail = _headless_block(event, stderr)
                        if error_key == PERMISSION_UNAVAILABLE and reviewable:
                            verdict = review(event)
                            if verdict == "continue":
                                continue
                            if verdict == "complete":
                                # The person declined, the model answered anyway:
                                # let the SUCCESS result finish the turn normally.
                                error_key = ""
                        if error_key:
                            detail = state.get("review_failure") or detail
                            code, error = 1, error_key + (" " + detail if detail else "")
                            break
                    if event.get("event") != "result":
                        continue
                    native = event.get("result") or {}
                    if native.get("conversation_id") and state.get("session_id") and native["conversation_id"] != state["session_id"]:
                        continue
                    code = 0 if native.get("status") == "SUCCESS" else 1
                    if use_tui and not code:
                        finish_context(previous_window)
                    error = str(native.get("error") or ("" if code == 0 else "Antigravity CLI did not complete the response."))
                    if not text_only:
                        attach_generated_media(transcript, cwd=cwd, extra_env=env, state=state)
                    flush_subagents(state)
                    transcript.close()
                    finished = True
                    item = next_idle(live_session, outcome(), io, observe, on_tick=poll_native, state=state)
                    # next_idle polls controls before selecting a queued message.
                    # Dispatching another control after selection can start a TUI
                    # maintenance turn before this already-selected message.
                    if not use_tui or item is None:
                        poll_native()
                    if item is None:
                        break
                    text = activate(live_session, item, cwd, active=False)
                    turn += 1
                    current_message = text
                    # Every turn gets its own attempts.
                    retry_state["used"] = 0
                    transcript = Transcript(writer=_flush_write, render_media=not text_only)
                    # A resumed conversation keeps reporting the failure that
                    # interrupted it on every later turn: the verdict stays.
                    next_state = {"since": time.time(), **{key: state[key] for key in (
                        "session_id", "agy_context_tracker", "agy_last_step", "retired_parent_ids", "subagents", "child_logs", "native_log_positions", "native_stops", "has_native_children",
                        "background_tasks", "native_subagent_control", "native_subagents_available", "provider_identity", "native_control_tool_inputs", "native_control_tool_receipts", "_parent_failure", "recovered", "review_enabled", "review_granted", "reviewed") if key in state}}
                    if use_tui:
                        state.clear()
                        state.update(next_state)
                    else:
                        state = next_state
                    from engine.background_tasks import begin_background_turn
                    begin_background_turn(state)
                    previous_window = tracker.last_window
                    io.send({"event": "user", "message": {"content": text}})
                    accepted(live_session, item)
                    reset_deadline(io)
                    code, error, finished, error_key = 0, "", False, ""
                if restart_error:
                    finish_hub(state)
                elif not text_only:
                    if not finished and code and has_pending_work(state):
                        poll_native()
                        attach_generated_media(transcript, cwd=cwd, extra_env=env, state=state)
                        flush_subagents(state)
                    finish_hub(state)
                if not restart_error:
                    io.finish()
        except ProcessInterrupted as exc:
            if io.timed_out:
                raise EngineError("Execution timed out.") from exc
            code = -1
        except EOFError:
            if not finished:
                error_key, detail = _headless_block(stderr=_unattributed_stderr(io, state))
                code = 1
                if error_key:
                    error = error_key + (" " + detail if detail else "")
                else:
                    # A transient diagnostic names the failure better than the
                    # bare exit; before any output it also justifies a fresh
                    # process, as when the eligibility check itself exits.
                    diagnostic = pending_retry or _unattributed_stderr(io, state).strip()
                    transient = transient_failure(diagnostic)
                    error = diagnostic[:4000] if transient else "Antigravity CLI ended before completing the response."
                    if transient and turn == 0 and repeatable(diagnostic):
                        restart_error = error
        finally:
            if forced is not None:
                release_root_stop()
                rejected(live_session, forced["item"], "The Antigravity session ended before this message could be sent; it remains queued.")
                forced = None
            from engine.native_subagent_control import close_native_controls
            close_native_controls(state)
            transcript.close()
        result = _result(transcript, tracker, io, code, error)
        if error_key:
            result["errorKey"] = error_key
        elif restart_error:
            result["transientRestart"] = restart_error
        else:
            _decorate_failure(result, retry_state, error)
        from engine.live_provider import retained_parent_result
        return retained_parent_result(result, state, live_session)
