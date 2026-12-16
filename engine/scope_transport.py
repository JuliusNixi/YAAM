"""Bounded process metadata for complete conversation scope snapshots.

Scoped providers receive a path to a host-owned, read-only launch file. The
snapshot never travels in argv or in the environment of a provider's MCP child.
Legacy unscoped callers can still supply the original JSON environment value.
"""
import json
import os
from pathlib import Path

SCOPE_ENV = "YAAM_CHAT_SCOPE_JSON"
SCOPE_FILE_ENV = "YAAM_CHAT_SCOPE_FILE"


def scope_environment(scope):
    from engine.chat_isolation import current_scope, provider_launch_file

    payload = json.dumps(scope, ensure_ascii=False)
    if current_scope() is None:
        return {SCOPE_ENV: payload}
    path = provider_launch_file(payload, suffix=".json", readable=True)
    return {SCOPE_FILE_ENV: str(path)}


def load_scope_environment(env=None, *, required=False):
    """Read only an explicit snapshot; a broken file must never remove isolation."""
    env = os.environ if env is None else env
    if SCOPE_FILE_ENV in env:
        # Do not fall back to legacy JSON if a supplied file is unavailable or
        # malformed: that could silently give preview tools a different scope.
        path = Path(env[SCOPE_FILE_ENV])
        if not path.is_absolute():
            raise ValueError("The conversation scope file must be an absolute path.")
        payload = path.read_text(encoding="utf-8")
    elif required:
        payload = env[SCOPE_ENV]
    else:
        payload = env.get(SCOPE_ENV)
        if not payload:
            return None
    scope = json.loads(payload)
    if not isinstance(scope, dict):
        raise ValueError("The conversation scope snapshot must be an object.")
    return scope
