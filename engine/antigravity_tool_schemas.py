"""Read-only capabilities for the system tool schemas of one native AGY launch.

Children inherit these tool definitions, not access to the parent's runtime.
The host publishes exact paths and content hashes after MCP readiness; only
native view_file calls can consume them, after caller and checkpoint checks.
"""
import hashlib
import json
from pathlib import Path
import stat

MAX_SCHEMA_BYTES = 512 * 1024


def _read(path):
    path = Path(path)
    if not path.is_absolute() or path.resolve() != path:
        raise ValueError("The native tool schema path changed.")
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_SCHEMA_BYTES:
        raise ValueError("The native tool schema is not a bounded private regular file.")
    raw = path.read_bytes()
    if len(raw) > MAX_SCHEMA_BYTES:
        raise ValueError("The native tool schema exceeds the supported bound.")
    schema = json.loads(raw)
    if (not isinstance(schema, dict) or schema.get("name") != path.stem
            or not isinstance(schema.get("parameters"), dict)
            or set(schema) - {"name", "description", "parameters"}):
        raise ValueError("The native tool schema has an invalid shape.")
    return hashlib.sha256(raw).hexdigest()


def catalog(schemas):
    from engine.mcp_inject import SYSTEM_SERVERS
    result = {}
    for path, server in schemas.items():
        if server in SYSTEM_SERVERS:
            result[str(path)] = _read(path)
    return result


def prompt(schemas):
    """Publish the ready native catalog without requiring a directory command."""
    if not schemas:
        return ""
    groups = {}
    for value in sorted(schemas):
        path = Path(value)
        groups.setdefault(str(path.parent), []).append(path.stem)
    rows = ["[YAAM Antigravity MCP catalog] The following system tools are loaded and inherited by children "
            "with EnableMCPTools=true (enable_mcp_tools on older versions). Invoke them using native call_mcp_tool with ServerName, ToolName "
            "and Arguments (a JSON object). Do not run shell commands or list directories to discover them. "
            "For a parameter schema, use read_file with Path (older versions: view_file with AbsolutePath) on the exact directory below plus /<ToolName>.json. "
            "These published schemas are read-only infrastructure, not user files. "
            "get_current_time takes Arguments={}; wait_seconds takes Arguments={\"seconds\":60}; "
            "get_conversation_scope and list_tasks take Arguments={}. A time requested in chat is ordinary "
            "assistant output; do not create a file unless the user requested one."]
    for directory, names in groups.items():
        rows.append(Path(directory).name + ": " + ", ".join(names) + "; schema directory: " + directory)
    return "\n".join(rows)


def authorize_read(scope, call, schemas):
    if call.tool not in ("view_file", "read_file") or not isinstance(schemas, dict):
        return False
    path = call.arguments.get("Path" if call.tool == "read_file" else "AbsolutePath")
    if not isinstance(path, str) or path not in schemas:
        return False
    from engine.file_access_hook import subagent_call_boundary
    boundary = subagent_call_boundary(scope, call) if scope.get("subagent_policy_version") else None
    if boundary:
        raise ValueError(boundary)
    if _read(path) != schemas[path]:
        raise ValueError("The native tool schema changed after MCP readiness.")
    return True
