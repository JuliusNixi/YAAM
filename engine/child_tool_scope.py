"""Static MCP/tool capability checks shared by provider hooks and MCP launch."""
import re


def mcp_identity(name):
    parts = str(name).split("__")
    if len(parts) == 3 and parts[0] == "mcp":
        return parts[1], parts[2]
    if len(parts) == 2:
        return parts[0], parts[1]
    match = re.fullmatch(r"([\w-]+)[.](YAAM_[\w]+)", str(name))
    return match.groups() if match else None


def tool_denial(scope, name):
    if not scope or not scope.get("subagent_parent_chat_id"):
        return None
    identity = mcp_identity(name)
    if identity:
        from engine.file_access_hook import _HOST_SERVERS
        server, tool = identity
        grants = scope.get("mcp_servers", [])
        from engine.kb import RDP_SERVER, RDP_MCP
        if server.lower() == RDP_SERVER.lower():
            from engine.rdp_client_mcp import TOOLS
            allowed = tool in TOOLS and RDP_MCP in grants
        elif server.lower() in _HOST_SERVERS:
            return None  # Mandatory bookkeeping, still checked by hierarchy and file policy.
        else:
            allowed = any(isinstance(item, dict) and str(item.get("server", "")).lower() == server.lower()
                          and item.get("name") == tool for item in grants)
        if not allowed:
            return "accesso al tool MCP {server}/{tool}".format(server=server, tool=tool)
    elif isinstance(scope.get("tool_grants"), list) and name not in scope["tool_grants"]:
        return "accesso al tool {tool}".format(tool=name)
    return None
