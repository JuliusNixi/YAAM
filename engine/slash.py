"""Discover and run provider CLI commands for chat slash prompts.

The catalog is parsed from live CLI help (passthrough). Execution forwards
the user's `/command` to that same binary. Electron only displays the result.
"""
from __future__ import annotations

import os
import re
import shlex
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from engine.errors import EngineError
from engine.providers import cli_env, resolve_binary
from engine.stream import run_streaming_process
from engine.provider_registry import PROVIDER_BINARIES, adapter

PROVIDERS = PROVIDER_BINARIES
HELP_PROBES = (("--help",), ("help",))
SECTION_END = re.compile(
    r"^(?:Options|Arguments|Examples|Usage|Flags|Environment):?\s*$", re.I
)
COMMAND_LINE = re.compile(
    r"^[ \t]{1,6}(?P<slash>/)?(?P<name>[A-Za-z][A-Za-z0-9_-]*)"
    r"(?P<aliases>(?:\|[A-Za-z][A-Za-z0-9_-]*)*)"
    r"(?P<params>(?:[ \t]+(?:\[options\]|<[^>\n]+>|\[[^\]\n]+\]))*)"
    r"(?:[ \t]{2,}(?P<desc>\S.*))?$"
)
SLASH_LINE = re.compile(
    r"^[ \t]*/(?P<name>[A-Za-z][A-Za-z0-9_-]*)"
    r"(?P<params>(?:[ \t]+(?:<[^>\n]+>|\[[^\]\n]+\]))*)"
    r"[ \t]+(?P<desc>\S.*)$"
)
PARAM = re.compile(r"<([^>]+)>|\[([^\]]+)\]")
USAGE_LINE = re.compile(r"^\s*Usage:\s+(\S+)\s+(.*)$", re.I)
CONTINUATION = re.compile(r"^[ \t]{12,}\S")
HEADER = re.compile(r"^[ \t]*Commands?:?\s*$", re.I)
ALIAS_NOTE = re.compile(r"\[aliases?:\s*([^\]]+)\]", re.I)
HELP_FAILURE = re.compile(r"unrecognized subcommand|unknown (?:command|subcommand)|invalid command", re.I)


def is_slash_prompt(text):
    stripped = str(text or "").strip()
    return bool(re.match(r"^/[A-Za-z][A-Za-z0-9_:-]*(?:\s|$)", stripped))


def slash_source(payload):
    """Current user turn for slash detection; history-stuffed prompts are ignored."""
    payload = payload if isinstance(payload, dict) else {}
    if isinstance(payload.get("sourceText"), str):
        return payload["sourceText"]
    raw = payload.get("input")
    if isinstance(raw, str) and raw.strip():
        return raw
    return str(payload.get("prompt") or "")


def parse_invocation(text):
    stripped = str(text or "").strip()
    if not is_slash_prompt(stripped):
        return None
    try:
        parts = shlex.split(stripped[1:], posix=os.name != "nt")
    except ValueError as error:
        raise EngineError("Invalid command arguments: unmatched quotation mark.") from error
    if not parts:
        return None
    return {"name": parts[0].lower(), "args": parts[1:], "raw": stripped}


def _parameter_parts(spec):
    """Read nested optional groups without promoting their inner <arguments>."""
    source = str(spec or "")
    index = 0
    while index < len(source):
        opening = source[index]
        if opening not in "[<":
            index += 1
            continue
        closing = "]" if opening == "[" else ">"
        depth, end = 1, index + 1
        while end < len(source) and depth:
            if source[end] == opening:
                depth += 1
            elif source[end] == closing:
                depth -= 1
            end += 1
        if depth:
            break
        raw = source[index + 1:end - 1].strip()
        if raw:
            yield raw, opening == "[", source[end:end + 3] == "..."
        index = end


def _parameters(spec):
    params = []
    for raw, optional, variadic in _parameter_parts(spec):
        # Native hints may express alternatives such as [<model> [prompt]].
        # Keep the complete alternative as one optional hint, never two
        # mandatory positional arguments.
        params.append({
            "name": raw,
            "optional": optional,
            **({"variadic": True} if variadic else {}),
            **({"choices": [item.strip() for item in raw.split("|") if item.strip()]}
               if "|" in raw and "<" not in raw else {}),
        })
    return params


def _usage(name, spec):
    extra = " ".join(spec.split()) if spec else ""
    return f"/{name} {extra}".strip()


def _usage_from_params(name, params):
    parts = [f"/{name}"]
    for param in params or []:
        if param.get("flag"):
            token = f"--{param['name']}"
            parts.append(f"[{token}]" if param.get("optional") else token)
            continue
        inner = param["name"] + ("..." if param.get("variadic") else "")
        parts.append(f"[{inner}]" if param.get("optional") else f"<{inner}>")
    return " ".join(parts)


def parameters_from_usage_body(body):
    cleaned = re.sub(r"\[(?:OPTIONS|FLAGS)\]", " ", str(body or ""), flags=re.I)
    cleaned = re.sub(r"\[--[^]]+\]", " ", cleaned)
    params = []
    seen = set()

    def add(param):
        key = ("flag:" if param.get("flag") else "pos:") + param["name"].lower()
        if not param.get("name") or key in seen:
            return
        seen.add(key)
        params.append(param)

    leftover = cleaned
    for match in re.finditer(r"--([A-Za-z0-9-]+)(?:\s+<([^>\n]+)>)?", cleaned):
        add({"name": match.group(1), "optional": False, "flag": True})
        leftover = leftover.replace(match.group(0), " ", 1)
    for raw, optional, variadic in _parameter_parts(leftover):
        if not raw or raw.lower() in ("options", "flags") or raw.startswith("-"):
            continue
        if raw.endswith("..."):
            variadic = True
            raw = raw[:-3].strip()
        add({"name": raw, "optional": optional, **({"variadic": True} if variadic else {})})
    return params


def parameters_from_help(text, command_name=""):
    name = str(command_name or "").strip().lstrip("/").lower()
    for line in str(text or "").splitlines():
        match = USAGE_LINE.match(line)
        if not match:
            continue
        body = match.group(2).strip()
        if name:
            if not re.search(rf"(?:^|\s){re.escape(name)}(?:\s|$)", f"{match.group(1)} {body}", re.I):
                continue
            body = re.sub(rf"^{re.escape(name)}\s+", "", body, count=1, flags=re.I)
        params = parameters_from_usage_body(body)
        if params or name:
            return params
    return []


def missing_parameters(command, args):
    params = command.get("parameters") or []
    valued_flags = set(command.get("valued_flags") or [])
    valued_flags.update("--" + item["name"] for item in params if item.get("flag"))
    flags_present = set()
    positionals = []
    index = 0
    tokens = list(args or [])
    while index < len(tokens):
        token = tokens[index]
        if token == "--":
            positionals.extend(tokens[index + 1:])
            break
        if token.startswith("--") and token != "--":
            name, _, value = token[2:].partition("=")
            flags_present.add(name.lower())
            if "--" + name in valued_flags and not value and index + 1 < len(tokens) and not tokens[index + 1].startswith("-"):
                index += 2
                continue
            index += 1
            continue
        if token.startswith("-") and token != "-":
            index += 2 if token in valued_flags and index + 1 < len(tokens) else 1
            continue
        positionals.append(token)
        index += 1
    missing = []
    pos = 0
    for param in params:
        label = param.get("name") or ""
        if param.get("flag"):
            if not param.get("optional") and label.lower() not in flags_present:
                missing.append(f"--{label}")
            continue
        if param.get("optional"):
            if pos < len(positionals):
                pos = len(positionals) if param.get("variadic") else pos + 1
            continue
        if pos >= len(positionals):
            missing.append(f"<{label}>")
            continue
        pos = len(positionals) if param.get("variadic") else pos + 1
    return missing


def valued_flags_from_help(text):
    flags = set()
    for line in str(text or "").splitlines():
        match = re.match(r"^\s+(?:(-[A-Za-z]),?\s+)?(--[\w-]+)\s+[<\[]", line)
        if match:
            flags.add(match.group(2))
            if match.group(1):
                flags.add(match.group(1))
    return flags


def plain_terminal_output(text):
    """CLI reports may use colours/cursor codes even on redirected stdout."""
    text = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "", str(text or ""))
    text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", text)
    text = re.sub(r"\x1b[@-_]", "", text)
    text = re.sub(r"[^\n]\x08", "", text)
    return text.replace("\r", "").replace("\x00", "")


def _split_alias_note(description):
    aliases = []

    def take(match):
        aliases.extend(
            item.strip().lstrip("/")
            for item in match.group(1).split(",")
            if item.strip()
        )
        return ""

    cleaned = ALIAS_NOTE.sub(take, description or "")
    return " ".join(cleaned.split()), aliases


def _entry(name, description, spec="", aliases=None):
    name = str(name or "").strip().lstrip("/").lower()
    if not name:
        return None
    description, noted = _split_alias_note(description)
    aliases = [item.lstrip("/").lower() for item in (aliases or []) if item]
    aliases.extend(item.lower() for item in noted if item)
    unique = []
    for item in aliases:
        if item and item != name and item not in unique:
            unique.append(item)
    return {
        "name": f"/{name}",
        "usage": _usage(name, spec),
        "description": description,
        "parameters": _parameters(spec),
        "aliases": [f"/{item}" for item in unique],
    }


def _merge(catalog, entry):
    if not entry:
        return
    key = entry["name"]
    current = catalog.get(key)
    if current is None:
        catalog[key] = entry
        return
    if not current["description"] and entry["description"]:
        current["description"] = entry["description"]
    if not current["parameters"] and entry["parameters"]:
        current["parameters"] = entry["parameters"]
        current["usage"] = entry["usage"]
    for alias in entry["aliases"]:
        if alias not in current["aliases"]:
            current["aliases"].append(alias)


def parse_help(text):
    """Turn CLI `--help` / `/help` text into slash command records."""
    catalog = {}
    lines = plain_terminal_output(text).splitlines()
    in_commands = False
    pending = None

    def flush():
        nonlocal pending
        if pending:
            _merge(catalog, pending)
            pending = None

    for line in lines:
        stripped = line.strip()
        if HEADER.match(stripped):
            flush()
            in_commands = True
            continue
        if in_commands and (SECTION_END.match(stripped) or (stripped and not line[:1].isspace()
                and not COMMAND_LINE.match(line) and not SLASH_LINE.match(line))):
            flush()
            in_commands = False
        slash = SLASH_LINE.match(line)
        if slash:
            flush()
            pending = _entry(slash.group("name"), slash.group("desc"), slash.group("params") or "")
            continue
        if in_commands:
            command = COMMAND_LINE.match(line)
            if command:
                flush()
                aliases = [item for item in command.group("aliases").split("|") if item]
                pending = _entry(
                    command.group("name"),
                    command.group("desc") or "",
                    command.group("params") or "",
                    aliases,
                )
                continue
            if pending and CONTINUATION.match(line) and stripped:
                extra = stripped
                pending["description"] = f"{pending['description']} {extra}".strip()
                noted_desc, noted = _split_alias_note(pending["description"])
                pending["description"] = noted_desc
                for alias in noted:
                    token = f"/{alias}"
                    if token not in pending["aliases"] and token != pending["name"]:
                        pending["aliases"].append(token)
                continue
            if pending and not stripped:
                flush()
    flush()
    return sorted(catalog.values(), key=lambda item: item["name"])


def _run_help(binary, args, cwd, timeout):
    try:
        proc = subprocess.run(
            [binary, *args],
            cwd=str(cwd or Path.cwd()),
            env=cli_env(),
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return f"{proc.stdout or ''}\n{proc.stderr or ''}"


def _is_command_help(text, name):
    if not text or not str(text).strip() or HELP_FAILURE.search(text):
        return False
    return bool(re.search(rf"Usage:\s+\S+\s+{re.escape(name)}\b", text, re.I))


def command_help(binary, name, cwd, timeout=3):
    command = str(name or "").strip().lstrip("/")
    if not command or command == "help":
        return ""
    for args in ((command, "--help"), (command, "-h"), ("help", command)):
        text = _run_help(binary, args, cwd, timeout)
        if _is_command_help(text, command):
            return text
    return ""


def _enrich_command_parameters(binary, commands, cwd):
    if not binary or not commands:
        return commands

    def probe(item):
        name = item["name"][1:]
        text = command_help(binary, name, cwd)
        extra = parameters_from_help(text, name) if text else []
        return item["name"], extra

    with ThreadPoolExecutor(max_workers=8) as pool:
        for name, extra in pool.map(probe, commands):
            if not extra:
                continue
            current = next((item for item in commands if item["name"] == name), None)
            if current is None:
                continue
            current["parameters"] = extra
            current["usage"] = _usage_from_params(name[1:], extra)
    return commands


def _native_adapter(provider):
    if provider == "openai":
        from engine import slash_codex
        return slash_codex
    if provider == "claude":
        from engine import slash_claude
        return slash_claude
    return None


def _with_native_commands(provider, binary, cwd, cli):
    native = _native_adapter(provider)
    if native is None:
        return cli
    catalog = {item["name"]: {**item, "cliCommand": True} for item in cli}
    additions = native.list_native_commands(binary, cwd)
    if not additions and provider == "claude":
        raise EngineError("Claude did not return its interactive command catalog.")
    for item in additions:
        previous = catalog.get(item["name"])
        if previous:
            item = {**item, "cliCommand": True, "cliOverlap": True, "cliSpellings": [previous["name"], *previous["aliases"]],
                    "aliases": list(dict.fromkeys([*item["aliases"], *previous["aliases"]]))}
        catalog[item["name"]] = item
    return sorted(catalog.values(), key=lambda item: item["name"])


def list_commands(provider, cwd=None, *, probe=None, include_parameters=True):
    """Ask the provider CLI for help and parse every command it prints."""
    binary_name = PROVIDERS.get(str(provider or "").strip())
    if not binary_name:
        raise EngineError("Unknown provider: {name}.".replace("{name}", str(provider or "")))
    if probe is not None:
        commands = parse_help(probe)
        return {"ok": True, "provider": provider, "commands": commands, "errors": []}
    selected = adapter(provider)
    if selected is not None:
        return selected.list_commands(cwd=cwd)
    binary = resolve_binary(binary_name)
    if not binary:
        raise EngineError("The {binary_name} CLI was not found.".format(binary_name=binary_name))
    combined = []
    commands = []
    for args in HELP_PROBES:
        combined.append(_run_help(binary, args, cwd, 5))
        commands = parse_help("\n".join(combined))
        if commands:
            break
    if include_parameters:
        _enrich_command_parameters(binary, commands, cwd)
    errors = []
    try:
        commands = _with_native_commands(provider, binary, cwd, commands)
    except (EngineError, OSError) as error:
        if not commands:
            raise
        # Older installations may offer CLI help without the SDK inventory.
        commands = [{**item, "cliCommand": True} for item in commands]
        errors.append({"key": str(error), "vars": {}})
    return {
        "ok": True,
        "provider": provider,
        "binary": binary,
        "commands": commands,
        "errors": errors,
    }


def filter_commands(commands, query=""):
    prefix = str(query or "").strip().lower()
    if prefix.startswith("/"):
        prefix = prefix[1:]
    result = []
    for item in commands or []:
        name = item["name"][1:]
        aliases = [alias[1:] for alias in item.get("aliases") or []]
        haystack = " ".join([name, *aliases, item.get("description") or "", item.get("usage") or ""]).lower()
        if not prefix or name.startswith(prefix) or any(alias.startswith(prefix) for alias in aliases) or prefix in haystack:
            result.append(item)
    return result


def find_command(commands, name):
    needle = str(name or "").strip().lower().lstrip("/")
    if not needle:
        return None
    token = f"/{needle}"
    items = commands or []
    return (next((item for item in items if item.get("name") == token), None)
            or next((item for item in items if token in (item.get("aliases") or [])), None)
            or next((item for item in items if item.get("aliasPattern") == "^/go+al$"
                     and re.fullmatch(r"/go+al", token)), None))


def _matched_invocation(command, text):
    name, *rest = text.strip().split(None, 1)
    if ((command.get("executionMode") == "prompt" and command.get("source") == "claude-native"
         and not (command.get("cliCommand") and rest and rest[0].startswith("-"))) or
            (command.get("source") == "codex-tui" and command.get("name") == "/goal")):
        return {"name": name[1:].lower(), "args": rest, "raw": text.strip()}
    return parse_invocation(text)


def match_slash(commands, text):
    if not is_slash_prompt(text):
        return None
    # Unknown slash skills are ordinary prompt text. Only parse shell quoting
    # for an invocation which the installed provider actually advertised.
    command = find_command(commands, text.strip().split(None, 1)[0])
    if command is None:
        return None
    return {**_matched_invocation(command, text), "command": command}


def execute_slash(provider, prompt, cwd=None, timeout_ms=30000, *, request_context=None):
    """Forward a `/command` prompt to the provider CLI and return its output."""
    binary_name = PROVIDERS.get(str(provider or "").strip())
    if not binary_name:
        raise EngineError("Unknown provider: {name}.".replace("{name}", str(provider or "")))
    context = request_context or {}
    command = context.get("command") or {}
    invocation = _matched_invocation(command, prompt) if command and is_slash_prompt(prompt) else parse_invocation(prompt)
    if invocation is None:
        raise EngineError("Unknown slash command.")
    native_command = command.get("executionMode") or command.get("source") in ("codex-tui", "claude-sdk")
    cli_spelling = "/" + invocation["name"] in (command.get("cliSpellings") or [])
    cli_default = cli_spelling and (command.get("executionMode") in ("interactive", "tui", "session")
                                    or invocation["args"] in (["--help"], ["-h"]))
    if native_command and not cli_default:
        native = _native_adapter(provider)
        if native is not None:
            binary = resolve_binary(binary_name)
            if not binary:
                raise EngineError(f"The {binary_name} CLI was not found.")
            # Nested requests for a printable CLI equivalent must not re-enter
            # the interactive handler with metadata for the outer command.
            inner = {key: value for key, value in context.items() if key != "command"}
            result = native.execute_native_command(binary, {**invocation, "command": command},
                                                   cwd or Path.cwd(), timeout_ms, inner)
            if result is not None:
                return result
    from engine.slash_legacy import prepare_command
    invocation = prepare_command(provider, invocation)
    if request_context and (provider == "qwen" or provider == "antigravity" and not invocation["args"]) and invocation["name"] in ("export", "summary", "context", "tasks"):
        from engine.slash_context import execute_context_command
        result = execute_context_command(provider, invocation, cwd or Path.cwd(), request_context)
        if result is not None:
            return result
    selected = adapter(provider)
    if selected is not None:
        context = request_context or {}
        options = {key: context[key] for key in ("model", "effort", "permission_mode", "on_interaction") if key in context}
        return selected.execute_slash(prompt, cwd=cwd, timeout_ms=timeout_ms, **options)
    binary = resolve_binary(binary_name)
    if not binary:
        raise EngineError("The {binary_name} CLI was not found.".format(binary_name=binary_name))
    if provider == "claude" and request_context and command.get("cliCommand"):
        from engine.slash_claude import execute_scoped_cli_command
        result = execute_scoped_cli_command(binary, invocation, cwd, timeout_ms, context)
        if result is not None:
            return result
    help_text = command_help(binary, invocation["name"], cwd)
    params = parameters_from_help(help_text, invocation["name"]) if help_text else []
    usage = _usage_from_params(invocation["name"], params) if params else f"/{invocation['name']}"
    missing = missing_parameters({"parameters": params, "valued_flags": valued_flags_from_help(help_text)}, invocation["args"]) if params else []
    if any(arg in ("--help", "-h") for arg in invocation["args"]):
        missing = []
    argv = [binary, invocation["name"], *invocation["args"]]
    if provider == "openai" and invocation["name"] == "help" and invocation["args"] in (["--help"], ["-h"]):
        argv = [binary, "help", "help"]
    if provider == "openai" and invocation["name"] in ("exec", "e"):
        # YAAM projects need not be Git repositories. This is the same
        # precondition used by the normal Codex transport, not a sandbox bypass.
        native_args = invocation["args"]
        option_args = native_args[:native_args.index("--")] if "--" in native_args else native_args
        if "--skip-git-repo-check" not in option_args:
            argv.insert(2, "--skip-git-repo-check")
        if request_context:
            if request_context.get("model") and not any(
                    arg in ("--model", "-m") or arg.startswith(("--model=", "-m")) for arg in option_args):
                argv[2:2] = ["--model", request_context["model"]]
            if request_context.get("effort"):
                argv[2:2] = ["-c", "model_reasoning_effort=" + request_context["effort"]]
    if missing:
        return {
            "code": 2,
            "stdout": "",
            "stderr": "",
            "output": "",
            "errorKey": "Missing required arguments: {args}.",
            "vars": {"args": ", ".join(missing)},
            "detail": usage,
            "slash": True,
            "argv": argv,
        }
    try:
        result = run_streaming_process(
            argv,
            cwd or Path.cwd(),
            timeout_ms,
            on_stdout=lambda line: (sys.stdout.write(plain_terminal_output(line)), sys.stdout.flush()),
        )
    except EngineError:
        raise
    except OSError as error:
        raise EngineError("Could not start the {binary_name} CLI.".format(binary_name=binary_name)) from error
    stdout = plain_terminal_output(result.get("stdout"))
    stderr = plain_terminal_output(result.get("stderr"))
    if result.get("code") == 0 and not stdout and stderr:
        sys.stdout.write(stderr)
        sys.stdout.flush()
    return {
        "code": result.get("code"),
        "stdout": stdout,
        "stderr": stderr,
        "output": stdout.strip() or stderr.strip(),
        "slash": True,
        "argv": argv,
        **({"detail": (stderr or stdout).strip()} if result.get("code") not in (0, None) else {}),
    }
