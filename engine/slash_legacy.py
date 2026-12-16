"""Non-interactive equivalents for verified Claude and Grok CLI entry points.

CLI command groups are distinct from the providers' interactive slash menus.
Only defaults with the same meaning and a documented printable form belong
here. In particular, services, login, updates and unsupported native commands
must not be rewritten to help text and reported as successful operations.
"""
from __future__ import annotations


_GROUP_DEFAULTS = {
    "claude": {
        "auto-mode": ("config",),
        "mcp": ("list",),
        "plugin": ("list",),
        "plugins": ("list",),
    },
    "grok": {
        "leader": ("list",),
        "mcp": ("list",),
        "plugin": ("list",),
        "sessions": ("list",),
        "worktree": ("list",),
    },
}


def prepare_command(provider, invocation):
    """Return an independent invocation with verified non-interactive defaults.

    Explicit subcommands, arguments and help requests always retain their
    meaning. Claude's agents view has a separate machine-readable switch;
    --all/--cwd filtering continues to work with that switch.
    """
    invocation = invocation if isinstance(invocation, dict) else {}
    prepared = {**invocation, "args": list(invocation.get("args") or [])}
    name = str(invocation.get("name") or "").lstrip("/").lower()
    args = prepared["args"]
    if provider == "claude" and name == "agents":
        if not any(arg in ("--help", "-h", "--json") for arg in args):
            args.append("--json")
    elif not args:
        args.extend(_GROUP_DEFAULTS.get(provider, {}).get(name, ()))
    return prepared
