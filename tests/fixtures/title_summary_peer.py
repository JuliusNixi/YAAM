"""The synthetic Claude peer calls the injected stdio MCP with its production hook."""
import json
import os
import shlex
import subprocess
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def submit_title(argv, title):
    result = await call_tool(argv, "YAAM_chat_title_summary_sys", "set_chat_title", {"title": title})
    assert result["title"] == title


async def submit_sources(argv, sources):
    return await call_tool(argv, "YAAM_references_sys", "cite_sources", {"sources": sources})


async def call_tool(argv, name, tool, arguments):
    spec = json.loads(Path(argv[argv.index("--mcp-config") + 1]).read_text())["mcpServers"][name]
    if "YAAM_NATIVE_MCP_URL" in spec["env"]:
        settings = json.loads(argv[argv.index("--settings") + 1])
        command = settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
        event = {"tool_name": f"mcp__{name}__{tool}", "tool_input": arguments, "cwd": os.getcwd()}
        hook = subprocess.run(shlex.split(command), input=json.dumps(event), text=True, capture_output=True, check=True)
        arguments = json.loads(hook.stdout)["hookSpecificOutput"]["updatedInput"]
    params = StdioServerParameters(command=spec["command"], args=spec["args"], env=spec["env"])
    async with stdio_client(params) as (reader, writer), ClientSession(reader, writer) as client:
        assert (await client.initialize()).server_info.name == name
        result = await client.call_tool(tool, arguments)
        assert not result.is_error, result
        return result.structured_content
