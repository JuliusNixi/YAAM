"""Provider identities shared by engine validation, discovery and dispatch.

Capabilities and model lists come from the installed CLI adapters, never from
the display name or an assumed compatibility with a different provider.
"""

PROVIDER_BINARIES = {
    "openai": "codex",
    "claude": "claude",
    "grok": "grok",
    "antigravity": "agy",
    "qwen": "qwen",
}
SUPPORTED_PROVIDERS = tuple(PROVIDER_BINARIES)


def adapter(provider):
    if provider == "qwen":
        from engine import qwen
        return qwen
    if provider == "antigravity":
        from engine import antigravity
        return antigravity
    return None


def connection_status(provider):
    if provider == "grok":
        # Grok keeps its chat transport in engine.providers; only the session
        # renewal, the connection check and usage live in engine.grok_auth.
        from engine import grok_auth
        return grok_auth.connection_status()
    selected = adapter(provider)
    if selected is None:
        return {"ok": False, "errorKey": "Unknown provider: {name}.",
                "vars": {"name": str(provider or "")}}
    return selected.connection_status()


def usage(provider):
    if provider == "grok":
        from engine import grok_auth
        return grok_auth.usage()
    selected = adapter(provider)
    read = getattr(selected, "usage", None)
    if callable(read):
        return read()
    return {"ok": False, "bars": [], "unavailable": True, "errorKey": "Usage data is not available from this CLI."}
