"""Strict provider-specific CLI permission selections, shared by chat adapters.

The renderer/main catalog is contract-tested against these native values.
Legacy YAAM ask/auto are accepted only as aliases, never as native Auto mode.
"""
from engine.errors import EngineError

MODES = {
    "openai": ("on-request", "never"),
    "claude": ("manual", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"),
    "grok": ("default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"),
    "qwen": ("default", "plan", "auto-edit", "auto", "yolo"),
    "antigravity": ("request-review", "proceed-in-sandbox", "always-proceed", "strict"),
}
SANDBOXES = {
    "openai": ("read-only", "workspace-write", "danger-full-access"),
    "antigravity": ("off", "on"),
    "grok": ("configured", "off", "workspace", "devbox", "read-only", "strict"),
}
REVIEWERS = {"openai": ("user", "auto_review"), "claude": ("host", "none")}
AGY_EXECUTIONS = ("default", "accept-edits", "auto", "plan")
# Preserve permission snapshots saved before the CLI axes were exposed separately.
AGY_PROFILES = {
    "request-review": ("request-review", "off", "default"),
    "proceed-in-sandbox": ("proceed-in-sandbox", "on", "default"),
    "always-proceed": ("always-proceed", "off", "default"),
    "strict": ("strict", "off", "default"),
    "plan": ("strict", "off", "plan"),
}
DEFAULTS = {
    "openai": "openai:on-request:read-only:user",
    "claude": "claude:manual",
    "grok": "grok:default:configured",
    "qwen": "qwen:default",
    "antigravity": "antigravity:request-review",
}
LEGACY_AUTO = {
    "openai": "openai:never:danger-full-access:user",
    "claude": "claude:bypassPermissions",
    "grok": "grok:bypassPermissions:off",
    "qwen": "qwen:yolo",
    "antigravity": "antigravity:always-proceed",
}


def resolve_permission_mode(provider, value="ask"):
    if provider not in MODES:
        raise EngineError("Unknown permission mode.")
    if value is None or value == "ask":
        value = DEFAULTS[provider]
    elif value == "auto":
        value = LEGACY_AUTO[provider]
    if not isinstance(value, str):
        raise EngineError("Unknown permission mode.")
    parts = value.split(":")
    if provider == "antigravity" and len(parts) == 2 and parts[1] in AGY_PROFILES:
        parts[1:] = AGY_PROFILES[parts[1]]
    elif provider == "claude" and len(parts) == 2:
        parts.append("host")
    elif provider == "claude" and parts[-1] == "host":
        raise EngineError("Unknown permission mode.")
    elif provider == "antigravity" and tuple(parts[1:]) in AGY_PROFILES.values():
        raise EngineError("Unknown permission mode.")
    expected = 2 + (provider in SANDBOXES) + (provider in REVIEWERS) + (provider == "antigravity")
    if len(parts) != expected or parts[0] != provider or parts[1] not in MODES[provider]:
        raise EngineError("Unknown permission mode.")
    result = {"mode": parts[1], "value": value}
    if provider in SANDBOXES:
        if parts[2] not in SANDBOXES[provider]:
            raise EngineError("Unknown permission mode.")
        result["sandbox"] = parts[2]
    if provider == "antigravity":
        if parts[3] not in AGY_EXECUTIONS:
            raise EngineError("Unknown permission mode.")
        result["execution"] = parts[3]
    if provider in REVIEWERS:
        if parts[-1] not in REVIEWERS[provider]:
            raise EngineError("Unknown permission mode.")
        result["reviewer"] = parts[-1]
    return result
