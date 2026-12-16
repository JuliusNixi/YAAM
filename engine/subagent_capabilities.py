"""Provider-native delegation policy, separate from model/vendor branding.

The registry records whether a CLI has a native implementation at all. A
session may still lack its tools (model, effort, policy or CLI version); that
is an unavailable native session, never permission to replace it with another
provider or silently start an emulated child.
"""
from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps
import inspect
import re

from engine.errors import EngineError


NATIVE_SUBAGENTS = {
    "openai": {"spawn": ("spawn_agent", "spawnAgent", "collabAgentToolCall"),
               "message": ("send_message", "send_input", "followup_task"),
               "stop": ("interrupt_agent", "close_agent"), "transport": "app-server"},
    "claude": {"spawn": ("Agent", "Task"), "message": ("SendMessage",),
               "stop": ("TaskStop",), "transport": "stream-json"},
    "grok": {"spawn": ("Agent", "spawn_subagent", "spawn_agent"),
             "message": ("send_message", "send_message_to_agent"),
             "stop": ("TaskStop", "stop_subagent"), "transport": "acp"},
    "qwen": {"spawn": ("agent", "Agent", "task", "Task"),
             "message": ("send_message",), "stop": ("task_stop",), "transport": "stream-json"},
    "antigravity": {"spawn": ("invoke_subagent",),
                    "message": ("send_message", "send_message_to_agent"),
                    "stop": ("terminate_agent", "manage_subagents"), "transport": "ndjson"},
}
_identity = ContextVar("YAAM_provider_identity", default=None)


def current_identity():
    return dict(_identity.get() or {})


@contextmanager
def provider_identity(provider, model="", effort="", permission_mode=None, mcp_servers=None):
    from engine.permission_modes import resolve_permission_mode
    identity = {"provider": provider, "model": model or "", "effort": effort or ""}
    if permission_mode is not None:
        identity["permissionMode"] = resolve_permission_mode(provider, permission_mode)["value"]
    if mcp_servers is not None:
        identity["mcpServers"] = list(mcp_servers)
    token = _identity.set(identity)
    try:
        yield current_identity()
    finally:
        _identity.reset(token)


def with_provider_identity(function):
    signature = inspect.signature(function)
    @wraps(function)
    def wrapped(*args, **kwargs):
        values = signature.bind_partial(*args, **kwargs).arguments
        permissions = values.get("permission_mode")
        if permissions is None:
            permissions = "ask" if values.get("live_session") or values.get("typing_hints") or values.get("compaction") else "auto"
        with provider_identity(values.get("provider", ""), values.get("model", ""), values.get("effort", ""),
                               permissions, values.get("mcps")):
            return function(*args, **kwargs)
    return wrapped


def _tool_names(tools):
    """None means not advertised, [] is an authoritative empty tool list."""
    if tools is None:
        return None
    names = set()
    for item in tools:
        name = item if isinstance(item, str) else item.get("name", "") if isinstance(item, dict) else ""
        if name and not name.startswith(("mcp__", "mcp.")):
            names.add(name.rsplit(".", 1)[-1].rsplit("__", 1)[-1])
    return names


def capability(provider, model="", effort="", *, tools=None, native_available=None, reason=""):
    from engine.provider_registry import SUPPORTED_PROVIDERS
    if provider not in SUPPORTED_PROVIDERS:
        raise EngineError("Unknown provider: " + str(provider))
    spec = NATIVE_SUBAGENTS.get(provider)
    # A future provider must explicitly declare no native implementation. The
    # absence of a registry entry is not evidence that emulation is allowed.
    if spec is None:
        return {"provider": provider, "model": model, "effort": effort,
                "mode": "unavailable", "native": None, "available": False,
                "reason": "This provider has no verified subagent adapter."}
    if spec is False:  # Explicit registry declaration for a CLI without native children.
        return {"provider": provider, "model": model, "effort": effort, "mode": "managed",
                "native": False, "available": True, "fallbackAllowed": True}
    names = _tool_names(tools)
    available = native_available
    if names is not None:
        advertised = bool(names.intersection(spec["spawn"]))
        available = advertised if available is None else bool(available and advertised)
    result = {"provider": provider, "model": model, "effort": effort,
              "mode": "native", "native": True, "available": available,
              "transport": spec["transport"], "tools": {k: list(spec[k]) for k in ("spawn", "message", "stop")},
              "fallbackAllowed": False}
    if available is False:
        result["reason"] = str(reason or "The selected native session does not expose a subagent creation tool.")
        result["requiresConfirmation"] = True
        result["action"] = ("Report the native limitation. The user can authorize a YAAM-managed child "
                            "without changing the parent session.")
    return result


def require_native(provider, model="", effort="", **observed):
    result = capability(provider, model, effort, **observed)
    if result["available"] is False:
        raise EngineError("Subagents unavailable for " + provider + "/" + (model or "default") +
                          " (effort " + (effort or "default") + "): " + result["reason"] +
                          " Inform the user before changing the session configuration.")
    return result


def native_configuration_error(payload):
    """Only a native feature/configuration rejection can override an advertised tool."""
    if isinstance(payload, dict):
        return any(native_configuration_error(payload.get(k)) for k in ("error", "message", "content", "text", "code"))
    if isinstance(payload, list):
        return any(native_configuration_error(item) for item in payload)
    if not isinstance(payload, str):
        return False
    text = payload.lower().replace("_", " ")
    return (any(label in text for label in ("subagent", "sub-agent", "delegation", "multi-agent", "multi agent"))
            and any(term in text for term in ("not supported", "unsupported", "not available", "unavailable", "minimum effort"))
            and any(term in text for term in ("model", "effort", "version")))


_SELECTOR = re.compile(r'(?:\[YAAM subagent\]|subagent(?:e)?)(?:\s+"([^"\n]{1,80})")?\s*:\s*(.+)', re.I)
_SETTING = re.compile(r"(model(?:lo)?|effort)\s*=\s*([A-Za-z0-9][A-Za-z0-9_./:+-]{0,199})", re.I)
_CREATE_WITH_SETTINGS = re.compile(
    r'(?:crea|avvia|usa|create|start|use) (?:un|a) (?:subagente|subagent)'
    r'(?:\s+"([^"\n]{1,80})")? (?:con|with) (.+?)[.!]?', re.I)
_SPOKEN_SETTING = re.compile(r"(model(?:lo)?|effort)\s+([A-Za-z0-9][A-Za-z0-9_./:+-]{0,199})", re.I)


def requested_selections(source):
    """Read per-child settings only from standalone directives in the current user's input."""
    selected = {}
    for line in (source or "").splitlines():
        match = _SELECTOR.fullmatch(line.strip())
        if match:
            assignments = re.split(r"\s*,\s*|\s+(?=[a-zA-Z]+\s*=)", match[2].strip())
            field_pattern = _SETTING
        else:
            match = _CREATE_WITH_SETTINGS.fullmatch(line.strip())
            if not match:
                continue
            assignments = re.split(r"\s+(?:e|ed|and)\s+|,\s*", match[2].strip(), flags=re.I)
            field_pattern = _SPOKEN_SETTING
        fields = {}
        for assignment in assignments:
            item = field_pattern.fullmatch(assignment)
            if not item:
                break
            key = "model" if item[1].lower().startswith("model") else "effort"
            if key in fields:
                break
            fields[key] = item[2]
        else:
            selected[match[1] or ""] = fields
    return selected


def selection_for(scope, title):
    choices = (scope or {}).get("subagent_selections") or {}
    return {**choices.get("", {}), **choices.get(title, {})}


def selection_title(spec):
    from engine.codex_assignment import v1_task_title
    return (spec.get("task_name") or spec.get("description") or spec.get("title")
            or spec.get("Role") or spec.get("role") or v1_task_title(spec.get("message")) or "")


def bind_selection_title(session, record):
    """Codex can announce the UUID before publishing the native assignment title."""
    from engine.codex_assignment import v1_task_title
    from engine.chat_access import _locked
    from engine.chat_records import lock
    from engine.project_layout import chat_file
    from engine.subagent_scope import load_subagent_scope, snapshot_path, _save
    from engine.subagent_store import atomic_json
    from engine.chat_scope import _read_chat
    scope = getattr(session, "creation_scope", None) or {}
    snapshot = getattr(session, "creation_snapshot", None)
    if not snapshot or not scope.get("subagent_selections") or getattr(session, "selection_bound", False):
        return
    title = v1_task_title(session.original_input)
    if not title and record.get("titleSource") == "task":
        title = record["title"]
    if not title:
        return
    settings = selection_for(scope, title)
    if any(snapshot.get(key) != value for key, value in settings.items()):
        # Update only the display and execution selection. A permission grant
        # may have arrived while the provider was publishing the original call.
        root, child = scope["root"], snapshot["childChatId"]
        with _locked(root, child):
            current = load_subagent_scope(root, child)
            if not current:
                raise ValueError("Missing child configuration for the native assignment.")
            current.update(settings)
            _save(snapshot_path(root, child), current)
        file = chat_file(root, child)
        with lock(file):
            chat = _read_chat(file, child)
            if chat.get("id") != child:
                raise ValueError("Missing conversation for the native assignment.")
            chat.update(settings)
            if isinstance(chat.get("subagentScope"), dict):
                chat["subagentScope"].update(settings)
            atomic_json(file, chat)
        snapshot.update(settings)
        record["selection"].update(settings)
    session.selection_bound = True


def native_launch_environment(provider):
    """Only documented native controls; never a model/effort substitution."""
    selected = current_identity()
    if provider != "claude":
        return {}
    result = {"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH": "1", "CLAUDE_CODE_SUBAGENT_MODEL_FORCE": "1"}
    from engine.chat_isolation import current_scope
    if (current_scope() or {}).get("subagent_policy_version"):
        # FORCE removes Claude's per-call model parameter. The hook enforces
        # the user's selection on every Agent call in a scoped session.
        result.update(CLAUDE_CODE_SUBAGENT_MODEL_FORCE="0", CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS="1")
    if selected.get("provider") == provider and selected.get("model"):
        result["CLAUDE_CODE_SUBAGENT_MODEL"] = selected["model"]
    return result


def delegation_hint():
    selected = current_identity()
    provider = selected.get("provider")
    if provider and NATIVE_SUBAGENTS.get(provider) is False:
        return "[YAAM subagents] Use create_managed_subagent for this provider."
    if not provider or provider not in NATIVE_SUBAGENTS:
        return ""
    return ("[YAAM native subagents] This provider has native subagents. Use its native delegation "
            "and control tools; never start another CLI to imitate them. Never create a global history chat with create_chat or "
            "write_chat_message or send_chat_message as a substitute for a child, even after failure, cancellation or "
            "denial. A cancelled or denied tool is not permission to switch delegation methods. "
            "Resume the same native child when supported; otherwise stop and report the limitation. Each child must inherit this "
            "session's provider. Inherit model and effort unless the user explicitly selects them. "
            "The per-turn syntax is 'Subagent: model=..., effort=...' or 'Subagent \"Title\": effort=...'. "
            "If delegation is unavailable for this model, effort or CLI, stop and inform the user. "
            "The user may then authorize create_managed_subagent. Do not raise effort or change model "
            "automatically. Children cannot create subagents. Give only the assigned task and "
            "authorized context; do not fork the parent conversation history.")
