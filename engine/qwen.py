"""Qwen Code's native SDK stream and metadata protocols.

The CLI owns inference, tools and permissions. YAAM shares the Claude-compatible
message renderer, MCP servers and live-session contract, while reading Qwen's
own model/command catalog and last-prompt context measurements.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
import copy
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
import time

from engine.context import ContextTracker, _nonneg_int
from engine.errors import EngineError
from engine.permission_rpc import JSONLineProcess, ProcessInterrupted

_CACHE = {}
_CACHE_LOCK = threading.Lock()
_TIERS = ("low", "medium", "high", "xhigh", "max")


def _settings_source():
    return Path(os.environ.get("QWEN_HOME") or Path.home() / ".qwen")


def _settings():
    try:
        value = json.loads((_settings_source() / "settings.json").read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


# Qwen keeps its login in QWEN_HOME and renews it by renaming a new file over
# it, so the private home of a chat starts from a copy of the user's files.
LOGIN_FILES = ("oauth_creds.json", "google_accounts.json", "mcp-oauth-tokens.json")
LOGIN_LOCK = "oauth_creds.lock"


def _fingerprint(path):
    import hashlib
    try:
        info = path.stat()
        return info.st_mtime_ns, info.st_size, hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def publish_renewed_login(original, private, launched):
    """Give the user's login file a renewal made in a chat's private home.

    A renewal replaces the single-use refresh token: left in the copy, it
    would vanish with the home and leave the user's file with a spent token.
    The user's file is replaced only if nothing changed it since the chat
    started (another process's renewal or a new sign-in wins) and no Qwen
    process holds its lock.
    """
    import hashlib
    try:
        if private.is_symlink() or not private.is_file():
            return False
        data = private.read_bytes()
    except OSError:
        return False
    if launched is None or hashlib.sha256(data).hexdigest() == launched[2] or _fingerprint(original) != launched:
        return False
    lock = original.parent / LOGIN_LOCK
    try:
        descriptor = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except OSError:
        return False
    try:
        os.write(descriptor, b"YAAM")
        handle, name = tempfile.mkstemp(prefix=original.name + ".tmp.", dir=original.parent)
        try:
            with os.fdopen(handle, "wb") as output:
                output.write(data)
            os.chmod(name, 0o600)
            os.replace(name, original)
        finally:
            Path(name).unlink(missing_ok=True)
        return True
    except OSError:
        return False
    finally:
        os.close(descriptor)
        lock.unlink(missing_ok=True)


# The qwen CLI appends one record per API response to
# <runtime>/usage/token-usage-YYYY-MM.jsonl; /stats daily|monthly read them.
_USAGE_FILE = re.compile(r"token-usage-(\d{4}-\d{2})\.jsonl")
_USAGE_NUMBERS = ("inputTokens", "outputTokens", "cachedTokens", "thoughtsTokens", "totalTokens", "apiDurationMs")


def _user_runtime_directory():
    """Where the qwen command keeps runtime data when the user runs it."""
    configured = os.environ.get("QWEN_RUNTIME_DIR")
    return Path(configured).expanduser() if configured else _settings_source()


def _yaam_usage_directory():
    return Path.home() / ".YAAM" / "qwen" / "usage"


def _usage_record(line, month):
    try:
        value = json.loads(line)
    except ValueError:
        return False
    return (isinstance(value, dict) and value.get("localMonth") == month and
            all(isinstance(value.get(key), str) and value[key] for key in ("id", "sessionId", "timestamp", "localDate")) and
            isinstance(value.get("schemaVersion"), int) and not isinstance(value.get("schemaVersion"), bool) and
            all(isinstance(value.get(key), (int, float)) and not isinstance(value.get(key), bool) and value[key] >= 0
                for key in _USAGE_NUMBERS))


# Private runtime folder -> {statistics file: bytes already published}.
_PUBLISHED_USAGE = {}
_PUBLISHED_USAGE_LOCK = threading.Lock()


def publish_token_usage(private_runtime, *, final=False):
    """Keep a chat's accounting records in YAAM for the Usage page.

    The CLI's personal runtime is never a destination for chat data. Each
    call copies only the complete lines added since the previous one, so no
    record is counted twice. Only the statistics records are copied;
    conversations stay private.
    """
    if not private_runtime:
        return 0
    source = Path(private_runtime) / "usage"
    key = os.path.normpath(str(private_runtime))
    with _PUBLISHED_USAGE_LOCK:
        offsets = _PUBLISHED_USAGE.pop(key, {}) if final else _PUBLISHED_USAGE.setdefault(key, {})
        try:
            if source.is_symlink() or not source.is_dir():
                return 0
            files = sorted(source.iterdir())
        except OSError:
            return 0
        target = _yaam_usage_directory()
        published = 0
        for item in files:
            match = _USAGE_FILE.fullmatch(item.name)
            if not match or item.is_symlink() or not item.is_file():
                continue
            start = offsets.get(item.name, 0)
            try:
                with open(item, "rb") as handle:
                    handle.seek(start)
                    data = handle.read()
            except OSError:
                continue
            # A line the CLI is still writing waits for the next publication.
            end = data.rfind(b"\n") + 1
            lines = [line for line in data[:end].decode("utf-8", "replace").splitlines()
                     if _usage_record(line, match.group(1))]
            if lines:
                try:
                    target.mkdir(parents=True, exist_ok=True)
                    # O_APPEND, as the CLI writes: concurrent qwen processes keep whole lines.
                    descriptor = os.open(target / item.name, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
                    try:
                        view = memoryview(("\n".join(lines) + "\n").encode("utf-8"))
                        while view:
                            view = view[os.write(descriptor, view):]
                    finally:
                        os.close(descriptor)
                except OSError:
                    continue
                published += len(lines)
            offsets[item.name] = start + end
    return published


@contextmanager
def qwen_environment(text_only=False, *, model="", effort=""):
    """Fresh session state and auth/model settings, never shared conversations."""
    from engine.chat_isolation import provider_runtime_directory
    source = _settings_source()
    settings = _settings()
    safe = {key: copy.deepcopy(settings[key]) for key in (
        "modelProviders", "providerProtocol", "providerMetadata", "$version",
    ) if key in settings}
    auth = (settings.get("security") or {}).get("auth")
    if isinstance(auth, dict):
        safe["security"] = {"auth": copy.deepcopy(auth)}
    native_model = settings.get("model") or {}
    safe["model"] = {key: copy.deepcopy(native_model[key]) for key in (
        "name", "baseUrl", "generationConfig",
    ) if key in native_model}
    # Only environment entries used by configured credentials are retained.
    keys = {"OPENAI_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "GEMINI_API_KEY",
            "GOOGLE_API_KEY", "DASHSCOPE_API_KEY"}
    for models in (safe.get("modelProviders") or {}).values():
        for row in models if isinstance(models, list) else []:
            if isinstance(row, dict) and isinstance(row.get("envKey"), str):
                keys.add(row["envKey"])
    safe["env"] = {key: value for key, value in (settings.get("env") or {}).items()
                   if key in keys and isinstance(value, str)}
    if model:
        safe["model"]["name"] = model
    if effort and effort != "default":
        if effort not in (*_TIERS, "none"):
            raise EngineError("Unsupported Qwen reasoning effort.")
        safe["model"]["reasoningEffort"] = effort
        # Explicit selection must not silently lose to a configured wire override.
        selected = model or safe["model"].get("name")
        configs = [safe["model"].setdefault("generationConfig", {})]
        for rows in (safe.get("modelProviders") or {}).values():
            configs.extend(row.setdefault("generationConfig", {}) for row in rows
                           if isinstance(row, dict) and row.get("id") == selected)
        for generation in configs:
            generation["reasoning"] = effort != "none"
            for target in (generation, generation.get("extra_body") or {}):
                for key in ("reasoning_effort", "thinking_budget", "enable_thinking"):
                    target.pop(key, None)
    from engine.chat_isolation import access_scope_file
    scope_file = None if text_only else access_scope_file()
    if scope_file is not None:
        # YAAM's file-access rules, checked before each of the model's tool calls.
        from engine.file_access_hook import qwen_settings
        safe["hooks"] = qwen_settings(scope_file)
        from engine.native_mcp_routing import qwen_permission_settings
        routing = qwen_permission_settings(scope_file)
        if routing:
            safe["permissions"] = routing["permissions"]
            safe["hooks"]["PermissionRequest"] = routing["hook"]
    # The chat's runtime folder also serves YAAM summarization, whose
    # conversation scope deliberately has no writable directories.
    parent = provider_runtime_directory() or os.environ.get("YAAM_CHAT_TEMP_DIR")
    if parent:
        Path(parent).mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="provider-qwen-", dir=parent) as directory:
        # macOS may return /var while the trusted scope uses /private/var.
        # Establish the canonical generated path before passing it to the CLI;
        # later report checks can then reject actual symlink substitutions.
        home = Path(directory).resolve()
        config = home / "settings.json"
        config.write_text(json.dumps(safe), encoding="utf-8")
        config.chmod(0o600)
        logins = []
        for name in LOGIN_FILES:
            path = source / name
            if path.is_file():
                shutil.copyfile(path, home / name)
                (home / name).chmod(0o600)
                logins.append((path, home / name, _fingerprint(path)))
        try:
            yield [], {"QWEN_HOME": str(home), "QWEN_RUNTIME_DIR": str(home / "runtime")}
        finally:
            publish_token_usage(home / "runtime", final=True)
            for original, private, launched in logins:
                publish_renewed_login(original, private, launched)


def _binary():
    from engine.providers import resolve_binary
    binary = resolve_binary("qwen")
    if not binary:
        raise EngineError("The qwen CLI was not found.")
    return binary


def _argv(model="", permission="default", recording=False, hooks=False):
    # Bare mode also drops configured credentials/model providers. Safe mode
    # suppresses implicit memory/hooks/extensions but accepts explicit MCP
    # config. A chat turn needs hooks, for YAAM's file-access hook: its private
    # QWEN_HOME holds only the login and model settings YAAM copies there.
    result = [_binary(), *([] if hooks else ["--safe-mode"]), "--input-format", "stream-json",
              "--output-format", "stream-json", "--include-partial-messages",
              "--max-subagent-depth", "1",
              "--chat-recording=" + str(recording).lower(), "--approval-mode", permission]
    if model:
        result.extend(["--model", model])
    return result


def _control(io, identity, subtype, **fields):
    io.send({"type": "control_request", "request_id": identity,
             "request": {"subtype": subtype, **fields}})


def _payload(event):
    response = event.get("response") or {}
    if response.get("subtype") == "error":
        raise EngineError(str(response.get("error") or "Qwen control request failed."))
    return response.get("response") or {}


def _error_text(value, fallback="Execution failed."):
    if isinstance(value, dict):
        return str(value.get("message") or value.get("error") or fallback)
    return str(value or fallback)


def _probe():
    """Read local CLI capabilities with no user/model prompt or paid generation."""
    with qwen_environment(True) as (_, env):
        data, initialized = {}, False
        with JSONLineProcess(_argv(), env["QWEN_HOME"], 20000, env) as io:
            _control(io, "initialize", "initialize")
            while True:
                event = io.receive()
                if event is None:
                    continue
                if event.get("type") == "result" and event.get("is_error"):
                    raise EngineError(_error_text(event.get("error"), "Qwen authentication failed."))
                if event.get("type") != "control_response":
                    continue
                identity = (event.get("response") or {}).get("request_id")
                body = _payload(event)
                data[identity] = body
                if identity == "initialize" and not initialized:
                    initialized = True
                    for name in ("get_available_models", "get_context_usage", "supported_commands"):
                        _control(io, name, name)
                if all(name in data for name in ("get_available_models", "get_context_usage", "supported_commands")):
                    return data


def _discovery():
    source = _settings_source() / "settings.json"
    try:
        stamp = source.stat().st_mtime_ns
    except OSError:
        stamp = 0
    key = (_binary(), str(source), stamp)
    with _CACHE_LOCK:
        cached = _CACHE.get(key)
        if cached and time.monotonic() - cached[0] < 60:
            return copy.deepcopy(cached[1])
        result = _probe()
        _CACHE.clear()
        _CACHE[key] = (time.monotonic(), result)
        return copy.deepcopy(result)


def _efforts(row):
    reasoning = (row.get("capabilities") or {}).get("reasoning")
    if not isinstance(reasoning, dict) or not reasoning.get("thinking"):
        return ["default"], "default"
    efforts = [value for value in reasoning.get("efforts", []) if value in _TIERS]
    values = ["default", *efforts]
    if reasoning.get("canDisable") is not False:
        values.insert(0, "none")
    default = reasoning.get("defaultEffort")
    return list(dict.fromkeys(values)), default if default in values else "default"


def catalog():
    try:
        data = _discovery()
        models = []
        for row in data["get_available_models"].get("models", []):
            if not isinstance(row, dict) or not row.get("id"):
                continue
            efforts, default = _efforts(row)
            item = {"id": row["id"], "label": row.get("label") or row["id"],
                    "efforts": efforts, "defaultEffort": default}
            window = _nonneg_int(row.get("contextWindowSize"))
            if window:
                item["contextWindow"] = window
            models.append(item)
        current = data["get_context_usage"].get("modelName") or ""
        selected = next((row for row in models if row["id"] == current), models[0] if models else {})
        return {"ok": True, "models": models, "defaultModel": selected.get("id", ""),
                "efforts": selected.get("efforts", ["default"]), "defaultEffort": selected.get("defaultEffort", "default")}
    except (EngineError, ProcessInterrupted, EOFError, OSError) as error:
        return {"ok": False, "models": [], "error": str(error)}


_AUTH_FAILURE = re.compile(
    r"\b(?:authentication failed|authentication required|not authenticated|not logged in|"
    r"sign[- ]in required|login required|unauthorized)\b",
    re.IGNORECASE,
)


def connection_status():
    """Whether the qwen command exists and its session can list models."""
    from engine.providers import resolve_binary
    name = "Qwen"
    if not resolve_binary("qwen"):
        return {"ok": False, "installed": False, "connected": False,
                "errorKey": 'The "{command}" command was not found. Install the {name} CLI and try again.',
                "vars": {"command": "qwen", "name": name}}
    try:
        # Connection checks must observe a logout even if a model catalog was
        # cached just before it. Probe the CLI afresh without a model prompt.
        _probe()
    except (EngineError, ProcessInterrupted, EOFError, OSError) as error:
        # The diagnostic can name an account or a token. Keep it off the result.
        if _AUTH_FAILURE.search(str(error)):
            return {"ok": False, "installed": True, "connected": False,
                    "errorKey": '{name} is installed but you are not logged in. Run "{hint}" in a terminal and try again.',
                    "vars": {"name": name, "hint": "qwen"}}
        return {"ok": False, "installed": True, "connected": False,
                "errorKey": "Could not determine whether {name} is logged in.",
                "vars": {"name": name}}
    return {"ok": True, "connected": True, "installed": True}


# ModelStudio plans as the qwen CLI configures them (its /auth flow): the
# selected model's API-key variable and endpoint name the plan and its region.
_MODELSTUDIO_PLANS = {
    "BAILIAN_TOKEN_PLAN_API_KEY": ("ModelStudio Token Plan", {
        "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1": "",
        "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1": " (Global/Intl)",
    }),
    "BAILIAN_CODING_PLAN_API_KEY": ("ModelStudio Coding Plan", {
        "https://coding.dashscope.aliyuncs.com/v1": "",
        "https://coding-intl.dashscope.aliyuncs.com/v1": " (Global/Intl)",
    }),
}
_STATS_TIMEOUT = 20


def _configured_plan(settings):
    """The plan of the CLI's selected model. Configured, not a billing lookup."""
    model = settings.get("model") if isinstance(settings.get("model"), dict) else {}
    name = model.get("name")
    auth = ((settings.get("security") or {}).get("auth") or {}) if isinstance(settings.get("security"), dict) else {}
    providers = settings.get("modelProviders")
    if not isinstance(name, str) or not name or not isinstance(providers, dict):
        return None
    rows = providers.get(auth.get("selectedType") if isinstance(auth, dict) else None)
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict) or row.get("id") != name:
            continue
        plan = _MODELSTUDIO_PLANS.get(row.get("envKey"))
        region = plan[1].get(str(row.get("baseUrl") or "").rstrip("/")) if plan else None
        if region is None:
            return None
        return {"label": plan[0] + region, "source": "qwen settings", "configured": True}
    return None


def _token_usage(binary, period):
    """One /stats export of the qwen CLI: the tokens it recorded today or this month."""
    from engine.providers import cli_env
    from engine.runtime import kill_process
    with tempfile.TemporaryDirectory(prefix="YAAM-qwen-stats-") as directory:
        folder = Path(directory).resolve()
        target = folder / "usage.json"
        # A throwaway home: the CLI migrates settings and leaves markers in its
        # home at start-up. It only reads the user's statistics, in the runtime folder.
        home = folder / "home"
        home.mkdir()
        (home / "settings.json").write_text("{}", encoding="utf-8")
        # Read the current month's counters from both stores into a disposable
        # runtime. Even a local report can create files in the CLI runtime.
        filename = time.strftime("token-usage-%Y-%m.jsonl")
        usage = home / "runtime" / "usage"
        usage.mkdir(parents=True)
        with (usage / filename).open("wb") as combined:
            for source in (_user_runtime_directory() / "usage", _yaam_usage_directory()):
                try:
                    records = (source / filename).open("rb")
                except FileNotFoundError:
                    continue
                with records:
                    for line in records:
                        if line.endswith(b"\n"):
                            combined.write(line)
        env = {**cli_env(), "QWEN_HOME": str(home), "QWEN_RUNTIME_DIR": str(usage.parent)}
        argv = [binary, "--safe-mode", "--chat-recording=false",
                # /stats is answered locally, but the CLI wants a model at start-up.
                # An unreachable endpoint rules out any model call or charge.
                "--auth-type", "openai", "--openai-api-key", "YAAM-usage-report",
                "--openai-base-url", "http://127.0.0.1:9/v1", "-m", "YAAM-usage-report",
                "-o", "json", f"/stats export {period} --format json --output {target.name}"]
        # Output goes to a file: a helper that keeps a pipe open cannot hold the report.
        with open(folder / "output.log", "w+b") as output:
            proc = subprocess.Popen(argv, cwd=folder, env=env, stdin=subprocess.DEVNULL,
                                    stdout=output, stderr=subprocess.STDOUT, start_new_session=os.name != "nt")
            try:
                proc.wait(timeout=_STATS_TIMEOUT)
            except subprocess.TimeoutExpired:
                kill_process(proc)
                proc.wait()
                raise EngineError("The CLI did not answer in time.") from None
            output.seek(0)
            diagnostic = output.read(65536).decode("utf-8", "replace")
        try:
            summary = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            summary = None
    totals = summary.get("totals") if isinstance(summary, dict) else None
    numbers = {key: totals.get(key) for key in ("requests", *_USAGE_NUMBERS)} if isinstance(totals, dict) else {}
    if not numbers or not all(isinstance(value, int) and not isinstance(value, bool) and value >= 0
                              for value in numbers.values()):
        raise EngineError(_report_failure(diagnostic) or "Qwen did not export its token usage.")
    return {"kind": "tokens-today" if period == "daily" else "tokens-month",
            "period": str(summary.get("value") or ""), "tokens": numbers["totalTokens"],
            "requests": numbers["requests"], "inputTokens": numbers["inputTokens"],
            "outputTokens": numbers["outputTokens"], "cachedTokens": numbers["cachedTokens"]}


def _report_failure(output):
    """The CLI's error message, never its full transcript."""
    for line in reversed(output.splitlines()):
        try:
            events = json.loads(line)
        except ValueError:
            continue
        for event in events if isinstance(events, list) else [events]:
            if isinstance(event, dict) and event.get("type") == "result":
                error = event.get("error")
                message = error.get("message") if isinstance(error, dict) else event.get("result")
                if isinstance(message, str) and message.strip():
                    return message.strip()[:400]
    return ""


def usage():
    """Token usage recorded by the qwen CLI (/stats daily and monthly).

    ModelStudio plans bill tokens or requests; the CLI exposes no remaining
    quota, so there is no percentage. The report combines personal CLI usage
    and YAAM's separate accounting records.
    """
    from engine.providers import resolve_binary
    binary = resolve_binary("qwen")
    if not binary:
        return {"ok": False, "bars": [],
                "errorKey": 'The "{command}" command was not found. Install the {name} CLI and try again.',
                "vars": {"command": "qwen", "name": "Qwen"}}
    plan = _configured_plan(_settings())
    with ThreadPoolExecutor(max_workers=2) as reports:
        pending = [reports.submit(_token_usage, binary, period) for period in ("daily", "monthly")]
    stats, failures = [], []
    for item in pending:
        try:
            stats.append(item.result())
        except (EngineError, OSError, ValueError) as error:
            failures.append(str(error))
    result = {"ok": True, "bars": [], "stats": stats} if stats else {
        "ok": False, "bars": [], "errorKey": "Could not load usage.", "detail": failures[0] if failures else ""}
    if plan:
        result["plan"] = plan
    return result


def _command_snapshot():
    """ACP publishes native descriptions/argument hints; SDK publishes names only."""
    with qwen_environment(True) as (_, env):
        argv = [_binary(), "--safe-mode", "--acp", "--chat-recording=false"]
        with JSONLineProcess(argv, env["QWEN_HOME"], 20000, env) as io:
            io.send({"jsonrpc": "2.0", "id": "init", "method": "initialize", "params": {
                "protocolVersion": 1, "clientCapabilities": {}, "clientInfo": {"name": "YAAM", "version": "1.0"}}})
            while True:
                event = io.receive()
                if event is None:
                    continue
                if event.get("error"):
                    raise EngineError(str(event["error"].get("message") or "Qwen discovery failed."))
                if event.get("id") == "init":
                    io.send({"jsonrpc": "2.0", "id": "new", "method": "session/new",
                             "params": {"cwd": env["QWEN_HOME"], "mcpServers": []}})
                update = (event.get("params") or {}).get("update") or {}
                if update.get("sessionUpdate") == "available_commands_update":
                    return update.get("availableCommands", [])


def list_commands(cwd=None):
    from engine.slash import _entry
    try:
        supported = set(_discovery()["supported_commands"].get("commands", []))
        entries = []
        for row in _command_snapshot():
            if not isinstance(row, dict) or row.get("name") not in supported:
                continue
            meta = row.get("_meta") or {}
            hint = meta.get("argumentHint") or (row.get("input") or {}).get("hint") or ""
            entry = _entry(row["name"], row.get("description") or "", hint, meta.get("altNames") or [])
            entry["subcommands"] = meta.get("subcommands") or []
            entries.append(entry)
        return {"ok": True, "provider": "qwen", "commands": sorted(entries, key=lambda item: item["name"]), "errors": []}
    except (EngineError, ProcessInterrupted, EOFError, OSError) as error:
        return {"ok": False, "provider": "qwen", "commands": [], "errors": [{"key": str(error), "vars": {}}]}


class QwenContextTracker(ContextTracker):
    def __init__(self, model="", on_context=None, on_snapshot=None):
        super().__init__("qwen", model, on_context, on_snapshot)

    def feed(self, event):
        if not isinstance(event, dict) or event.get("parent_tool_use_id"):
            return
        body = ((event.get("response") or {}).get("response") or {}) if event.get("type") == "control_response" else event
        if body.get("subtype") == "get_context_usage":
            self.model = body.get("modelName") or self.model
            used = _nonneg_int(body.get("totalTokens"))
            # Initial zero is an estimate of an uninitialized API conversation.
            usage = {"total_tokens": used} if used is not None and not body.get("isEstimated", False) else None
            self.observe_usage(usage, body.get("contextWindowSize"))
            return
        kind = event.get("type")
        if kind == "system":
            detail = event.get("data") or event
            subtype = event.get("subtype")
            if subtype in ("compact_boundary", "chat_compressed", "compaction_completed"):
                metadata = detail.get("compact_metadata") or detail
                self._compact("completed", event.get("uuid"), metadata.get("originalTokenCount", metadata.get("pre_tokens")),
                              metadata.get("newTokenCount"), metadata.get("trigger", "auto"))
            elif subtype in ("compaction_started", "compacting") or subtype == "status" and detail.get("status") == "compacting":
                self._compact("started", event.get("uuid"), trigger="auto")
            return
        # Result.usage is a cumulative session bill. Assistant usage is per-call;
        # Qwen's cached tokens are a subset of input_tokens, unlike Claude.
        if kind == "assistant":
            usage = (event.get("message") or {}).get("usage") or {}
            used = _nonneg_int(usage.get("total_tokens"))
            if used is None:
                inp = _nonneg_int(usage.get("input_tokens"))
                out = _nonneg_int(usage.get("output_tokens"))
                used = inp + (out or 0) if inp is not None else None
            if used:
                self.observe_usage({"total_tokens": used})


def apply_qwen_event(transcript, event, state, cwd=None, extra_env=None):
    from engine.stream import apply_claude_event
    from engine.native_mcp_routing import UNEXECUTED_FIELD, qwen_auth_terminal, qwen_public_auth_content
    event = qwen_auth_terminal(event)
    if event.get(UNEXECUTED_FIELD):
        # The host reports these calls in its localized error; appending the
        # English diagnostic to the transcript would show it a second time.
        event = {**{key: value for key, value in event.items() if key not in ("error", "result")}, "is_error": False}
    if event.get("type") == "system":
        data = event.get("data") or {}
        hub = state.get("subagents")
        if hub is not None and event.get("subtype") == "qwen_child_ready":
            call = data.get("tool_use_id")
            kind = data.get("subagent_type")
            identity = _child_recorded_identity(extra_env, cwd, state.get("session_id"), call, kind)
            if identity and call in hub.sessions:
                hub.alias(call, identity)
            return
        if hub is not None and isinstance(data, dict) and data.get("task_id"):
            ident = str(data["task_id"])
            call = str(data.get("tool_use_id") or ident)
            if event.get("subtype") == "task_started":
                # The same SDK envelope is used for monitors. Only correlate
                # declared agents or a spawn already observed in tool output.
                if not data.get("subagent_type") and call not in hub.sessions and ident not in hub.sessions:
                    return
                hub.ensure(call, title=data.get("description") or "", kind=data.get("subagent_type") or "", correlate_spawn=False)
                hub.alias(call, ident)
            elif event.get("subtype") == "task_notification":
                hub.alias(call, ident)
                status = data.get("status")
                if status in ("completed", "failed", "stopped", "cancelled"):
                    # Native SDK notifications contain IDs/status/usage only;
                    # the model receives a richer notification separately.
                    # Recover the final answer from this exact current-run
                    # child's transcript, only after native completion.
                    output = data.get("result") or data.get("summary")
                    if not output and ident in hub.sessions:
                        output = _child_final_answer(extra_env, cwd, state.get("session_id"), ident)
                    if status in ("stopped", "cancelled"):
                        hub.stop(ident)
                    else:
                        hub.complete(ident, failed=status != "completed", error=data.get("error"), output=output)
            if ident in hub.sessions:
                hub.sessions[ident].feed_context("qwen", event)
        return
    if event.get("type") == "user":
        message = event.get("message") or {}
        blocks = message.get("content")
        if isinstance(blocks, list):
            event = {**event, "message": {**message, "content": [
                {**block, "content": qwen_public_auth_content(_structured_content(block.get("content")))}
                if isinstance(block, dict) and block.get("type") == "tool_result" else block
                for block in blocks]}}
    parent = str(event.get("parent_tool_use_id") or "")
    state.setdefault("native_context_provider", "qwen")
    if event.get("type") == "stream_event" and (event.get("event") or {}).get("type") == "content_block_start":
        stream = (state.get("claude_streams") or {}).get(parent) or {}
        if stream.get("consumed"):
            # Qwen emits message_start once per native turn, but emits a fresh
            # assistant snapshot/ID at each thinking/text/tool transition.
            # Start an anonymous block group so the later snapshot reconciles
            # with its streamed content instead of appending it a second time.
            apply_claude_event(transcript, {"type": "stream_event", "parent_tool_use_id": parent,
                "event": {"type": "message_start", "message": {"content": []}}}, state, cwd=cwd, extra_env=extra_env)
    apply_claude_event(transcript, event, state, cwd=cwd, extra_env=extra_env)


def _child_recorded_identity(env, cwd, session_id, call_id, kind):
    """Bind foreground children from the native recording, never model output.

    ACP announces session readiness without an ID. The installed CLI writes
    its initial sidechain row before child tools; validate its exact header
    at the deterministic path instead of enumerating other conversations.
    """
    runtime = (env or {}).get("QWEN_RUNTIME_DIR")
    if not runtime or not cwd or not all(isinstance(value, str) and
            re.fullmatch(r"[A-Za-z0-9_-]{1,200}", value) for value in (session_id, call_id, kind)):
        return None
    identity = kind + "-" + call_id
    project = re.sub(r"[^a-zA-Z0-9]", "-", str(Path(cwd).resolve()))
    path = Path(runtime).resolve()/"projects"/project/"subagents"/session_id/("agent-"+identity+".jsonl")
    try:
        if path.resolve() != path:
            return None
        import stat
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(fd, "rb") as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                return None
            raw = handle.readline(1024*1024)
        row = json.loads(raw)
        if (row.get("sessionId") == session_id and row.get("agentId") == identity
                and row.get("agentName") == kind and row.get("isSidechain") is True and row.get("type") == "user"):
            return identity
    except (OSError, ValueError, TypeError):
        pass
    return None


def _child_final_answer(env, cwd, session_id, agent_id):
    """Read bounded final prose of one notified child in our private runtime.

    Never enumerate native sessions or accept paths from model/tool text. The
    transcript writer stores reasoning/tools too; those are not answers.
    """
    runtime_dir = (env or {}).get("QWEN_RUNTIME_DIR")
    if not runtime_dir or not cwd or not all(isinstance(value, str) and
            re.fullmatch(r"[A-Za-z0-9_-]{1,200}", value) for value in (session_id, agent_id)):
        return ""
    try:
        runtime_path = Path(runtime_dir).resolve()
        project = re.sub(r"[^a-zA-Z0-9]", "-", str(Path(cwd).resolve()))
        path = runtime_path / "projects" / project / "subagents" / session_id / f"agent-{agent_id}.jsonl"
        # Even a symlink to a different child within this runtime is invalid.
        if path.resolve() != path:
            return ""
        import stat
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(descriptor, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return ""
            size = stream.seek(0, 2)
            start = max(0, size - 1048576)
            stream.seek(start)
            rows = stream.read(1048576).splitlines()
        if start:
            rows = rows[1:]  # The bounded tail may begin inside a large row.
        answer = ""
        for line in rows:
            try:
                row = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if (not isinstance(row, dict) or row.get("sessionId") != session_id
                    or row.get("agentId") != agent_id or row.get("isSidechain") is not True):
                continue
            # Resumed runs append user messages; an old answer must not be
            # reported for a later empty/failed assignment.
            if row.get("type") == "user":
                answer = ""
            elif row.get("type") == "assistant":
                message = row.get("message")
                parts = message.get("parts") if isinstance(message, dict) else None
                if not isinstance(parts, list):
                    continue
                text = "".join(part["text"] for part in parts if isinstance(part, dict)
                               and isinstance(part.get("text"), str) and not part.get("thought"))
                if text.strip():
                    from engine.subagents import MAX_TEXT
                    answer = text[:MAX_TEXT]
        return answer
    except (OSError, RuntimeError, TypeError, ValueError):
        return ""


def _structured_content(content):
    """Qwen joins MCP text + structuredContent as adjacent serialized objects.

    Keep ordinary text intact. Split only a complete sequence of JSON values,
    letting the shared publication parser authenticate and deduplicate them.
    """
    if not isinstance(content, str) or not content.lstrip().startswith(("{", "[")):
        return content
    decoder, offset, values = json.JSONDecoder(), 0, []
    try:
        while offset < len(content):
            while offset < len(content) and content[offset].isspace():
                offset += 1
            if offset == len(content):
                break
            value, offset = decoder.raw_decode(content, offset)
            if not isinstance(value, (dict, list)):
                return content
            values.append(value)
    except (ValueError, RecursionError):
        return content
    if len(values) < 2:
        return content
    # The text is usually the same object as structuredContent: keep one.
    unique = [value for index, value in enumerate(values) if value not in values[:index]]
    return [{"type": "text", "text": json.dumps(value, ensure_ascii=False)} for value in unique]


def _reply(io, event, permission_mode, on_interaction):
    from engine.permission_clis import _claude_reply
    request = event.get("request") or {}
    if request.get("tool_name") == "ask_user_question":
        event = {**event, "request": {**request, "tool_name": "AskUserQuestion"}}
    _claude_reply(io, event, permission_mode, on_interaction)


def _preserve_insight_report(event, env, retained, report_kind="insight"):
    """Keep a native report after this process's temporary home is removed.

    Only exact report formats emitted by native diagnostics are accepted. Native
    recordings, settings and arbitrary paths in model prose are never copied.
    """
    from engine.chat_isolation import current_scope
    scope = current_scope() or {}
    output = scope.get("output_dir")
    runtime_dir = env.get("QWEN_RUNTIME_DIR")
    if not output or not runtime_dir or not scope.get("root") or output not in scope.get("write_dirs", []):
        return event
    output_root = Path(output)
    if report_kind == "cpu-profile":
        home = env.get("HOME")
        if not home or home != env.get("QWEN_HOME"):
            return event
        source_anchor = Path(home)
        source_root = source_anchor / ".qwen" / "cpu-profiles"
        suffix, prefix = ".cpuprofile", "qwen-cpu-profile-"
        pattern = re.compile(re.escape(str(source_root)) + r"/qwen-code-cpu-[A-Za-z0-9_.-]+\.cpuprofile")
    else:
        source_anchor = Path(runtime_dir).parent
        source_root = Path(runtime_dir) / "insights"
        suffix, prefix = ".html", "qwen-insight-"
        pattern = re.compile(re.escape(str(source_root)) + r"/insight-[A-Za-z0-9_.-]+\.html")

    def replace(text):
        if not isinstance(text, str):
            return text

        def keep(match):
            original = match.group(0)
            if original in retained:
                return retained[original]
            source = Path(original)
            try:
                # A tool must not be able to turn the report into a link to
                # credentials or a different conversation's data.
                if (source.resolve() != source or source_root.resolve() != source_root
                        or output_root.resolve() != output_root):
                    return original
                import stat
                from engine.slash_context import _directory_fd, _write_unique
                with _directory_fd(source_anchor, source_root) as directory:
                    descriptor = os.open(source.name, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
                                         | getattr(os, "O_NONBLOCK", 0), dir_fd=directory)
                    with os.fdopen(descriptor, "rb") as stream:
                        info = os.fstat(stream.fileno())
                        if not stat.S_ISREG(info.st_mode) or info.st_size > 16 * 1024 * 1024:
                            return original
                        data = stream.read(16 * 1024 * 1024 + 1)
                if len(data) > 16 * 1024 * 1024:
                    return original
                destination = str(_write_unique(output_root, prefix, suffix,
                    data.decode("utf-8"), output_root, scope["root"]))
                retained[original] = destination
                return destination
            except (OSError, RuntimeError, UnicodeError, EngineError):
                return original

        return pattern.sub(keep, text)

    value = event
    if event.get("type") == "assistant" and isinstance(event.get("message"), dict):
        content = event["message"].get("content")
        if isinstance(content, list):
            value = {**event, "message": {**event["message"], "content": [
                {**block, "text": replace(block.get("text"))}
                if isinstance(block, dict) and block.get("type") == "text" else block
                for block in content]}}
    elif event.get("type") == "result":
        value = {**event, "result": replace(event.get("result"))}
    return value


def _turn_result(transcript, tracker, io, code, error, unexecuted=None):
    """The turn's result; challenged calls that never ran get a localized error."""
    from engine.permission_clis import _result
    if not (code and unexecuted):
        return _result(transcript, tracker, io, code, error)
    from engine.native_mcp_routing import unexecuted_error
    # The host translates the key; keep its English text out of the details.
    localized = unexecuted_error(unexecuted)
    return {**_result(transcript, tracker, io, code, ""), "errorKey": localized["key"], "vars": localized["vars"]}


def _native_bug_report_url(stderr):
    """The native launcher emits the generated form URL when browserless."""
    match = re.search(r"Browser launch is not available in this environment\. Please open this URL manually: "
                      r"(https://github\.com/QwenLM/qwen-code/issues/new\?[^\s<>]+)", str(stderr or ""))
    return match.group(1) if match else ""


class QwenSessionEvents:
    """Tail only this process's private session for native compression metadata.

    Qwen's SDK omits compression notifications. Its session writer records a
    completed checkpoint but no start event. Read a bounded header, never parse
    or forward compressedHistory, chat text, tools, or another session's file.
    """
    HEADER_LIMIT = 16384
    POLL_LIMIT = 1048576

    def __init__(self, runtime_dir, cwd, session_id, tracker):
        self.tracker, self.session_id = tracker, str(session_id)
        self.runtime_dir = Path(runtime_dir).resolve() if runtime_dir else None
        self.path = None
        if self.runtime_dir and re.fullmatch(r"[A-Za-z0-9_-]{1,200}", self.session_id):
            project = re.sub(r"[^a-zA-Z0-9]", "-", str(Path(cwd).resolve()))
            self.path = self.runtime_dir / "projects" / project / "chats" / (self.session_id + ".jsonl")
        self.offset, self.header, self.skipping = 0, b"", False

    def _record(self):
        text = self.header.decode("utf-8", errors="replace")
        match = re.search(r',\s*"systemPayload"\s*:\s*\{\s*"info"\s*:', text)
        if not match:
            return
        try:
            head = json.loads(text[:match.start()] + "}")
            info, _ = json.JSONDecoder().raw_decode(text[match.end():].lstrip())
        except (ValueError, RecursionError):
            return
        self.skipping = True
        if (head.get("sessionId") != self.session_id or head.get("type") != "system"
                or head.get("subtype") != "chat_compression" or not isinstance(info, dict)
                or info.get("compressionStatus") != 1 or not isinstance(head.get("uuid"), str)):
            return
        reason = info.get("triggerReason")
        trigger = "manual" if reason == "manual" else "auto" if reason in (
            "token_limit", "image_overflow", "payload_overflow") else None
        self.tracker._compact("completed", head["uuid"], before=info.get("originalTokenCount"),
                              after=info.get("newTokenCount"), trigger=trigger)

    def poll(self):
        if self.path is None:
            return
        try:
            # The exact generated filename must remain inside this process's
            # isolated runtime, even if a tool replaced it with a symlink.
            if not self.path.resolve().is_relative_to(self.runtime_dir):
                return
            with self.path.open("rb") as stream:
                if stream.seek(0, 2) < self.offset:
                    self.offset, self.header, self.skipping = 0, b"", False
                stream.seek(self.offset)
                remaining = self.POLL_LIMIT
                while remaining > 0:
                    chunk = stream.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.offset += len(chunk)
                    remaining -= len(chunk)
                    pieces = chunk.split(b"\n")
                    for index, piece in enumerate(pieces):
                        if not self.skipping:
                            self.header += piece[:self.HEADER_LIMIT - len(self.header)]
                            self._record()
                            if len(self.header) >= self.HEADER_LIMIT:
                                self.skipping = True
                        if index < len(pieces) - 1:
                            self.header, self.skipping = b"", False
        except (OSError, RuntimeError):
            # Metadata is advisory; missing/rotated recordings never fail chat.
            return


def run_qwen_interactive(model, effort, message, cwd, timeout_ms=0, on_context=None,
                         mcps=None, on_context_snapshot=None, permission_mode="ask", on_interaction=None,
                         chat_messages=False, compaction=False, on_subagent=None, live_session=None, typing_hints=False,
                         _slash=False):
    from engine.live_provider import activate, accepted, rejected, next_idle, reset_deadline, flush_subagents
    from engine.mcp_inject import llm_mcp
    from engine.permission_modes import resolve_permission_mode
    from engine.providers import _with_ask_hint
    from engine.stream import Transcript, _flush_write, attach_generated_media
    from engine.subagents import bind_hub, finish_hub
    from engine.compaction import SYSTEM_PROMPT, reject_tool_event

    text_only = compaction or typing_hints
    if typing_hints:
        from engine.typing_hints import SYSTEM_PROMPT, reject_tool_event
    if compaction:
        live_session = None
    native = "plan" if text_only else resolve_permission_mode("qwen", permission_mode)["mode"]
    from engine.chat_isolation import access_scope_file
    argv = _argv(model, native, recording=not text_only, hooks=not text_only and access_scope_file() is not None)
    if text_only:
        argv += ["--exclude-tools", "*", "--max-tool-calls", "0", "--mcp-config", '{"mcpServers":{}}', "--system-prompt", SYSTEM_PROMPT]
    transcript = Transcript(writer=_flush_write, render_media=not text_only)
    tracker = QwenContextTracker(model, on_context, on_context_snapshot)
    state = {"since": time.time()}
    bind_hub(state, None if text_only else on_subagent, lifecycle=not text_only)
    code, error, session_id = 0, "", ""
    unexecuted = None
    serial, forced, finished, next_context, context_pending = 0, None, False, 0, None
    session_events, next_recording = None, 0
    retained_reports = {}
    report_kind = ("insight" if _slash and re.match(r"^/insight(?:\s|$)", message.strip(), re.I) else
                   "cpu-profile" if _slash and re.match(r"^/doctor\s+cpu-profile(?:\s|$)", message.strip(), re.I) else None)
    bug_report = bool(_slash and re.match(r"^/bug(?:\s|$)", message.strip(), re.I))
    from engine.native_mcp_routing import qwen_mcp_mode
    with qwen_mcp_mode(None if text_only else native), qwen_environment(text_only, model=model, effort=effort) as (_, env), (
            nullcontext(([], {})) if text_only else llm_mcp("qwen", mcps, chat_preview_root=cwd, chat_messages=chat_messages)) as (extra_argv, mcp_env):
        env.update(mcp_env)
        usage_checked = [0.0]

        def publish_usage(now=False):
            # The CLI appends each record just after its API response, without
            # waiting for the write: an idle live chat looks again every few seconds.
            if now or time.monotonic() - usage_checked[0] >= 3:
                usage_checked[0] = time.monotonic()
                publish_token_usage(env.get("QWEN_RUNTIME_DIR"))

        def idle_tick():
            if session_events is not None:
                session_events.poll()
            publish_usage()

        if report_kind == "cpu-profile":
            # This native diagnostic still uses os.homedir() rather than
            # QWEN_HOME. Keep its writes in the same private generated home.
            env["HOME"] = env["QWEN_HOME"]
        if bug_report:
            # Let Qwen generate its complete, authentic report URL. In CI it
            # writes that URL to stderr instead of opening a detached browser.
            env["CI"] = "1"
            env["BROWSER"] = ""
        # Real live sessions use native ACP so parent rewinds retain children.
        # Text-only jobs and unscoped legacy callers keep the SDK transport.
        use_acp = not text_only and live_session is not None and access_scope_file() is not None
        if use_acp:
            from engine.qwen_acp_transport import QwenACPProcess
            io = QwenACPProcess(argv + extra_argv, cwd, timeout_ms, env, process_factory=JSONLineProcess)
        else:
            io = JSONLineProcess(argv + extra_argv, cwd, timeout_ms, env)
        from engine.native_subagent_control import bind_native_controls, pump_native_controls, consume_native_control_event
        if not text_only:
            bind_native_controls(state, io, "qwen", live_session)

        def set_session(identity, previous=None):
            nonlocal session_id, session_events
            from engine.chat_isolation import bind_native_parent_identity, replace_native_parent_identity
            if previous is not None:
                if session_id != previous:
                    raise EngineError("The Qwen parent session changed during its context operation.")
                replace_native_parent_identity(previous, identity)
            elif not text_only:
                bind_native_parent_identity(identity)
            session_id = state["session_id"] = identity
            if not text_only:
                session_events = QwenSessionEvents(env.get("QWEN_RUNTIME_DIR"), cwd, identity, tracker)

        if not text_only:
            state["qwen_context"] = {"set_session": set_session, "runtime_dir": env.get("QWEN_RUNTIME_DIR"), "cwd": str(Path(cwd).resolve()),
                                     "transport": "acp" if use_acp else "stream-json"}

        def send_user(text):
            from engine.background_tasks import begin_background_turn
            begin_background_turn(state)
            io.send({"type": "user", "session_id": session_id, "parent_tool_use_id": None,
                     "message": {"role": "user", "content": text}})

        def send_forced():
            nonlocal forced, code, error, unexecuted
            send_user(forced["text"])
            accepted(live_session, forced["item"])
            forced = None
            code, error, unexecuted = 0, "", None
            reset_deadline(io)

        def handle(event):
            if not text_only:
                from engine.background_tasks import observe_background
                observe_background(state, "qwen", event)
            if bug_report and event.get("type") in ("stream_event", "assistant", "result") and not event.get("parent_tool_use_id"):
                return
            if report_kind:
                # The stream can split a filesystem path across arbitrary
                # deltas. Wait for its authoritative assistant snapshot so a
                # soon-to-be-deleted temporary path is never shown first.
                if event.get("type") == "stream_event" and not event.get("parent_tool_use_id"):
                    return
                event = _preserve_insight_report(event, env, retained_reports, report_kind)
            if event.get("type") == "control_request":
                _reply(io, event, "dontAsk" if text_only else native, on_interaction)
            else:
                if text_only:
                    reject_tool_event("claude", event)
                tracker.feed(event)
                apply_qwen_event(transcript, event, state, cwd, env)

        try:
            with io:
                _control(io, "YAAM-initialize", "initialize", **({"effort": effort} if effort in _TIERS else {}))
                while True:
                    if session_events is not None and time.monotonic() >= next_recording:
                        session_events.poll()
                        next_recording = time.monotonic() + 0.5
                    if session_id and live_session is not None and forced is None and not finished:
                        item = live_session.poll_followup()
                        if item is not None:
                            try:
                                text = activate(live_session, item, cwd, active=True)
                                serial += 1
                                forced = {"item": item, "text": text, "id": f"YAAM-interrupt-{serial}",
                                          "acknowledged": False, "result": None}
                                _control(io, forced["id"], "interrupt")
                            except (EngineError, ValueError) as exc:
                                rejected(live_session, item, exc)
                                forced = None
                    if session_id and context_pending is None and time.monotonic() >= next_context:
                        serial += 1
                        context_pending = f"YAAM-context-{serial}"
                        _control(io, context_pending, "get_context_usage", show_details=False)
                        next_context = time.monotonic() + 2
                    pump_native_controls(state)
                    event = io.receive()
                    if event is None:
                        continue
                    if consume_native_control_event(state, event):
                        continue
                    from engine.native_mcp_routing import UNEXECUTED_FIELD, qwen_auth_terminal
                    event = qwen_auth_terminal(event)
                    kind = event.get("type")
                    if kind == "control_response":
                        response = event.get("response") or {}
                        identity = response.get("request_id")
                        if identity == "YAAM-initialize":
                            body = _payload(event)
                            identity = body.get("session_id") or ""
                            if not identity:
                                raise EngineError("Qwen did not return a session identifier.")
                            set_session(identity)
                            effort_status = body.get("effort_status") or {}
                            if effort in _TIERS and effort_status.get("applied") is False:
                                raise EngineError("Qwen did not apply the selected reasoning effort: " + str(effort_status.get("reason") or "configuration override"))
                            if typing_hints and live_session is not None:
                                from engine.typing_hints import first_prediction
                                text, item = first_prediction(live_session, io, message, handle, state)
                                send_user(text)
                                accepted(live_session, item)
                            else:
                                send_user(message if text_only or _slash else _with_ask_hint(message, mcps, preview=True, model=model, effort=effort))
                        elif identity == context_pending:
                            context_pending = None
                            if response.get("subtype") != "error":
                                tracker.feed(event)
                        elif forced and identity == forced["id"]:
                            if response.get("subtype") == "error":
                                rejected(live_session, forced["item"], response.get("error") or "Qwen rejected the follow-up.")
                                deferred = forced["result"]
                                forced = None
                                if deferred is not None:
                                    event, kind = deferred, "result"
                                else:
                                    continue
                            else:
                                forced["acknowledged"] = True
                                if forced["result"] is not None:
                                    send_forced()
                                continue
                        if kind == "control_response":
                            continue
                    if kind == "result" and not event.get("parent_tool_use_id"):
                        if forced is not None:
                            forced["result"] = event
                            if not event.get("is_error"):
                                handle(event)
                            if forced["acknowledged"]:
                                send_forced()
                            continue
                        handle(event)
                        code = 1 if event.get("is_error") else 0
                        error = _error_text(event.get("error") or event.get("result")) if code else ""
                        unexecuted = event.get(UNEXECUTED_FIELD) if code else None
                        # Obtain the final native measurement before publishing completion.
                        serial += 1
                        identity = f"YAAM-final-context-{serial}"
                        _control(io, identity, "get_context_usage", show_details=False)
                        until = time.monotonic() + 2
                        while time.monotonic() < until:
                            update = io.receive()
                            if update is None:
                                continue
                            handle(update)
                            if (update.get("response") or {}).get("request_id") == identity:
                                break
                        context_pending = None
                        if bug_report:
                            url = _native_bug_report_url(io.stderr_text()) if not code else ""
                            if url:
                                transcript.answer("Open the Qwen Code bug report form:\n" + url)
                            else:
                                code, error = 1, error or "The Qwen CLI did not return the generated bug report URL."
                                transcript.answer(error)
                        if session_events is not None:
                            session_events.poll()
                        if not text_only:
                            attach_generated_media(transcript, cwd=cwd, extra_env=env, state=state)
                        flush_subagents(state)
                        transcript.close()
                        finished = True
                        # A live chat stays open for the next message: its tokens
                        # reach the Usage page now, not when the chat closes.
                        publish_usage(now=True)
                        item = next_idle(live_session, _turn_result(transcript, tracker, io, code, error, unexecuted), io, handle,
                                         on_tick=idle_tick, state=state)
                        if session_events is not None:
                            session_events.poll()
                        if item is None:
                            break
                        text = activate(live_session, item, cwd, active=False)
                        transcript = Transcript(writer=_flush_write, render_media=not text_only)
                        state = {"since": time.time(), "session_id": session_id,
                                 **{key: state[key] for key in ("qwen_context", "subagents", "background_tasks", "native_subagent_control", "native_subagents_available", "provider_identity", "native_control_tool_inputs", "native_control_tool_receipts", "_parent_failure") if key in state}}
                        code, error, finished, unexecuted = 0, "", False, None
                        send_user(text)
                        accepted(live_session, item)
                        reset_deadline(io)
                        continue
                    handle(event)
                if not text_only:
                    finish_hub(state)
        except ProcessInterrupted as exc:
            if io.timed_out:
                raise EngineError("Execution timed out.") from exc
            code = -1
        except EOFError:
            if not finished:
                code, error = 1, error or "Qwen CLI ended before completing the response."
        finally:
            from engine.native_subagent_control import close_native_controls
            close_native_controls(state)
            transcript.close()
    from engine.live_provider import retained_parent_result
    return retained_parent_result(_turn_result(transcript, tracker, io, code, error, unexecuted), state, live_session)


def execute_slash(prompt, cwd=None, timeout_ms=30000, *, model="", effort="",
                  permission_mode="ask", on_interaction=None):
    from engine.slash import parse_invocation
    if parse_invocation(prompt) is None:
        raise EngineError("Unknown slash command.")
    # Slash skills may perform inference or request tools just like an ordinary
    # turn. Preserve the chat's explicit configuration and interaction bridge;
    # starting them with empty model/effort silently used the account defaults.
    result = run_qwen_interactive(model, effort, str(prompt), str(cwd or Path.cwd()), timeout_ms,
                                  permission_mode=permission_mode, on_interaction=on_interaction,
                                  _slash=True)
    return {**result, "slash": True}
