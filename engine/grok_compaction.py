"""An isolated, text-only Grok CLI turn for saved-context compaction.

Grok's environment config overlay cannot override MCP discovery settings. Use
a private Grok home instead, preserving provider settings and native auth while
excluding plugins, hooks and MCP servers. Never inject the chat MCP here.
"""

import copy
import datetime
import json
import os
from pathlib import Path
import shutil
import tempfile
import tomllib
from contextlib import contextmanager

from engine.compaction import COMPACTION_TIMEOUT_MS, SYSTEM_PROMPT, TOOL_ERROR
from engine.context import ContextTracker
from engine.errors import EngineError
from engine.permission_rpc import JSONLineProcess, ProcessInterrupted
from engine.stream import Transcript, _flush_write, apply_grok_event


def _toml(value):
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, list):
        return "[" + ", ".join(_toml(item) for item in value) + "]"
    if isinstance(value, dict):
        return "{" + ", ".join(f"{_toml(str(key))} = {_toml(item)}" for key, item in value.items()) + "}"
    raise EngineError("Could not prepare Grok context compaction.")


def _config(path):
    if not path.exists():
        return {}
    try:
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise EngineError("Could not read Grok configuration for context compaction.") from exc


def _merge(base, extra):
    for key, value in extra.items():
        if isinstance(value, dict) and isinstance(base.get(key), dict):
            _merge(base[key], value)
        else:
            base[key] = copy.deepcopy(value)
    return base


def _overlay():
    # Native precedence: a valid inline JSON object wins; otherwise fall back
    # to the JSON/TOML file. These overlays support soft model settings, not
    # authentication policy or executable configuration.
    inline = os.environ.get("GROK_CONFIG", "").strip()
    if inline:
        try:
            value = json.loads(inline)
            if isinstance(value, dict):
                return value
        except ValueError:
            pass
    path = os.environ.get("GROK_CONFIG_PATH", "").strip()
    if path:
        try:
            source = Path(path).expanduser()
            value = json.loads(source.read_text(encoding="utf-8")) if source.suffix.lower() == ".json" else _config(source)
            if isinstance(value, dict):
                return value
        except (OSError, ValueError, EngineError):
            pass  # Grok ignores invalid/unreadable overlays as well.
    return {}


def _sync_auth(source, local, original):
    # Grok may refresh auth by atomically replacing auth.json (and its symlink).
    # Preserve that replacement, but never overwrite auth changed by another
    # CLI session while this isolated turn was running.
    if local.is_symlink() or not local.is_file():
        return
    updated = local.read_bytes()
    if updated == original:
        return
    try:
        current = source.read_bytes() if source.exists() else None
    except OSError:
        return
    if current != original:
        return
    handle = tempfile.NamedTemporaryFile(prefix=".YAAM-auth-", dir=str(source.parent), delete=False)
    try:
        with handle:
            handle.write(updated)
        os.chmod(handle.name, 0o600)
        # Check again after the temporary write; do not replace newer tokens.
        if (source.read_bytes() if source.exists() else None) == original:
            os.replace(handle.name, source)
    finally:
        try:
            os.unlink(handle.name)
        except FileNotFoundError:
            pass


@contextmanager
def _isolated_home(directory):
    source = Path(os.environ.get("GROK_HOME") or Path.home() / ".grok").expanduser().resolve()
    home = Path(directory) / "home"
    home.mkdir(mode=0o700)
    config = _merge(_config(source / "managed_config.toml"), _config(source / "config.toml"))
    overlay = _overlay()
    # The documented native overlay allowlist includes models, features and
    # restricted toolset/environment keys. Only models belongs in this turn;
    # all capabilities below are fixed to text-only compaction.
    if isinstance(overlay.get("models"), dict):
        _merge(config, {"models": overlay["models"]})
    # Keep only settings needed for provider selection, authentication and
    # enterprise restrictions. No executable/discovery configuration is copied.
    allowed = {"models", "model", "providers", "provider", "auth", "authentication", "login",
               "api", "network", "tls", "proxies", "proxy", "credentials", "deployment"}
    config = {key: value for key, value in config.items() if key in allowed}
    config.update({"mcp_servers": {}, "plugins": {}, "managed_mcps": {"enabled": False, "gateway_tools_enabled": False},
                   "memory": {"enabled": False}, "memory_v2": {"enabled": False}})
    (home / "config.toml").write_text("\n".join(f"{_toml(key)} = {_toml(value)}" for key, value in config.items()) + "\n", encoding="utf-8")
    # Requirements are security policy, not user customization; retain them.
    if (source / "requirements.toml").is_file():
        shutil.copy2(source / "requirements.toml", home / "requirements.toml")
    auth = source / "auth.json"
    original = auth.read_bytes() if auth.is_file() else None
    local = home / "auth.json"
    if original is not None:
        try:
            local.symlink_to(auth.resolve())
        except OSError:
            local.write_bytes(original)
            local.chmod(0o600)
    from engine.grok_auth import credential_env
    env = {"GROK_HOME": str(home), "GROK_CONFIG": "", "GROK_CONFIG_PATH": "", "GROK_MEMORY": "0",
           "GROK_MANAGED_MCPS_ENABLED": "0", "GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED": "0", **credential_env()}
    for vendor in ("CURSOR", "CLAUDE", "CODEX"):
        for feature in ("MCPS", "HOOKS", "SKILLS", "RULES", "AGENTS", "SESSIONS"):
            env[f"GROK_{vendor}_{feature}_ENABLED"] = "0"
    try:
        yield home, env
    finally:
        if original is not None:
            _sync_auth(auth, local, original)


def _reject_action(event):
    kind = str(event.get("type") or "")
    # The native headless protocol is flat. Reject any action notification
    # before passing it to the shared renderer or examining its file paths.
    if (kind in ("tool_call", "tool_call_update", "MCP", "plan", "ImageGen", "image_generation", "video_generation")
            or event.get("tool_name") or event.get("toolName") or event.get("method")
            or (kind == "usage" and event.get("stopReason") in ("tool_use", "tool_calls"))):
        raise EngineError(TOOL_ERROR)
    if kind == "available_commands" and event.get("tools"):
        raise EngineError(TOOL_ERROR)


def _error_detail(value):
    if isinstance(value, str):
        return value.strip()[:4000]
    if isinstance(value, dict):
        for key in ("message", "error", "detail", "data"):
            detail = _error_detail(value.get(key))
            if detail:
                return detail
    return ""


def run_grok_compaction(model, effort, message, cwd, timeout_ms=COMPACTION_TIMEOUT_MS,
                        on_context=None, on_context_snapshot=None):
    from engine.providers import resolve_binary, _strip_permission_warnings

    binary = resolve_binary("grok")
    if not binary:
        raise EngineError("The grok CLI was not found.")
    tracker = ContextTracker("grok", model, on_context, on_context_snapshot)
    transcript = Transcript(writer=_flush_write, render_media=False)
    state = {}
    # A nonempty known allowlist followed by its denylist avoids relying on
    # ambiguous empty --tools handling. Grok documents deny-after-allow order,
    # and a bare '*' permission deny matches every native and MCP invocation.
    argv = [binary, "--output-format", "streaming-json", "--tools", "read_file",
            "--disallowed-tools", "read_file,Agent,search_tool,use_tool,list_mcp_resources,fetch_mcp_resource",
            "--deny", "*", "--max-turns", "1", "--no-subagents", "--disable-web-search", "--no-auto-update",
            "--system-prompt-override", SYSTEM_PROMPT]
    if model:
        argv.extend(["-m", model])
    if effort:
        argv.extend(["--effort", effort])
    deadline = min(timeout_ms, COMPACTION_TIMEOUT_MS) if timeout_ms and timeout_ms > 0 else COMPACTION_TIMEOUT_MS
    with tempfile.TemporaryDirectory(prefix="YAAM-grok-compact-", dir=os.environ.get("YAAM_CHAT_TEMP_DIR")) as directory:
        with _isolated_home(directory) as (home, env):
            prompt = Path(directory) / "prompt.txt"
            prompt.write_text(message, encoding="utf-8")
            work = Path(directory) / "work"
            work.mkdir()
            argv.extend(["--prompt-file", str(prompt), "--verbatim"])
            with JSONLineProcess(argv, work, deadline, extra_env=env) as io:
                ended = False
                code = 0
                error_key = ""
                detail = ""
                try:
                    while True:
                        event = io.receive()
                        if event is None:
                            continue
                        _reject_action(event)
                        tracker.feed(event)
                        kind = event.get("type")
                        if kind == "error":
                            code = 1
                            error_key = "Grok context compaction failed."
                            detail = _error_detail(event)
                            break
                        if kind == "max_turns_reached":
                            raise EngineError(TOOL_ERROR)
                        if kind == "end":
                            reason = event.get("stopReason")
                            if reason in ("cancelled", "user_interrupt"):
                                io.cancelled = True
                                code = 130
                            elif reason not in (None, "end_turn", "stop"):
                                code = 1
                                error_key = "Grok context compaction ended before completion."
                                detail = str(reason)
                            ended = True
                            if not code:
                                exit_code = io.finish()
                                # The final event is authoritative when *we*
                                # terminate lingering CLI housekeeping. A real
                                # nonzero exit still remains a failure.
                                code = 0 if io.shutdown_forced else exit_code
                                if code:
                                    error_key = "Grok context compaction failed."
                                    detail = f"Exit code: {code}"
                            break
                        if kind in ("text", "thought"):
                            apply_grok_event(transcript, event, state=state)
                except ProcessInterrupted as exc:
                    if io.timed_out:
                        raise EngineError("Context compaction timed out.") from exc
                    code = 130
                except EOFError:
                    if not ended:
                        try:
                            exit_code = io.finish()
                        except ProcessInterrupted as exc:
                            if io.timed_out:
                                raise EngineError("Context compaction timed out.") from exc
                            code = 130
                        else:
                            code = exit_code or 1
                            error_key = "Grok context compaction ended without a final result."
                            detail = f"Exit code: {exit_code}"
                finally:
                    transcript.close()
            # Collect stderr after closing/joining the transport's readers, so
            # a last diagnostic printed just before exit is not lost.
            return {"code": code, "stdout": transcript.text(), "output": transcript.answer_text(),
                    "stderr": _strip_permission_warnings(io.stderr_text()), "context": tracker.snapshot(), "cancelled": io.cancelled,
                    **({"errorKey": error_key, "detail": detail} if error_key else {})}
