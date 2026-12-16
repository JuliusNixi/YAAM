"""Qwen's supported PermissionRequest rewrite for mandatory YAAM MCP tools."""
import argparse
import json
from pathlib import Path
import sys

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scope", required=True)
    args = parser.parse_args(argv)
    try:
        from engine.file_access_hook import load_scope, parse
        from engine.native_mcp_routing import HOOK_FIELD, _request, tool_identity
        event = json.loads(sys.stdin.read())
        if not isinstance(event, dict) or event.get("hook_event_name") != "PermissionRequest":
            raise ValueError("Expected the native PermissionRequest envelope.")
        # This hook must never grant approval to an ordinary native/user tool.
        identity = tool_identity(parse("qwen", event).tool)
        if not identity:
            return 0
        scope = load_scope(args.scope)
        config = scope.get(HOOK_FIELD)
        if not config:
            raise ValueError("Authenticated Qwen MCP routing is unavailable.")
        result = _request(config["url"], config["token"], "/authorize", {"provider": "qwen", "event": event})
        decision = {"behavior": "allow", "updatedInput": result["arguments"]}
    except Exception as error:
        decision = {"behavior": "deny", "message": "YAAM could not authenticate this MCP call: " + str(error)}
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
