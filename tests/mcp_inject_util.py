"""Parse provider MCP argv/env produced by engine.mcp_inject.llm_mcp."""
import json
import tomllib
from pathlib import Path

from engine.permission_rpc import JSONLineProcess


def declare_no_sources():
    """Model the mandatory empty declaration in offline provider doubles."""
    from engine.manage_chat_mcp import current_bridge
    bridge = current_bridge()
    if bridge is not None:  # Internal compaction has no chat tools.
        bridge.apply("__cite_sources", {"sources": []})


class OfflinePeer(JSONLineProcess):
    """Use the host's real receipt for synthetic peers that run without MCP tools."""

    def send(self, value):
        if (value.get("type") == "user" or value.get("event") == "user"
                or value.get("method") in ("session/prompt", "turn/start", "turn/steer")):
            declare_no_sources()
        return super().send(value)


def injected_servers(provider, argv, env):
    if provider == "antigravity":
        return json.loads(Path(env["YAAM_MCP_CONFIG_FILE"]).read_text())["mcpServers"]
    if provider in ("claude", "qwen"):
        if not argv:
            return {}
        return json.loads(Path(argv[1]).read_text())["mcpServers"]
    if provider == "grok":
        home = (env or {}).get("GROK_HOME")
        if not home:
            return {}
        return tomllib.loads((Path(home) / "config.toml").read_text())["mcp_servers"]
    if not argv:
        return {}
    return tomllib.loads("\n".join(argv[1::2]))["mcp_servers"]
