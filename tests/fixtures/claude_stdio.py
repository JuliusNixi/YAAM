"""Offline Claude peer. Keep the real YAAM CLI adapter, hook, router and MCP transport."""
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys


def engine(capture, script):
    from unittest.mock import patch
    from engine.chat import main
    from engine.permission_rpc import JSONLineProcess

    def peer(argv, cwd, timeout_ms=0, extra_env=None):
        assert argv[0] == "offline-claude"
        args = [sys.executable, "-u", script, "peer", capture, *argv[1:]]
        return JSONLineProcess(args, cwd, timeout_ms, extra_env)

    def binary(name):
        assert name == "claude", name
        return "offline-claude"

    with patch("engine.providers.resolve_binary", binary), patch("engine.permission_clis.JSONLineProcess", peer):
        return main()


def emit(**event):
    print(json.dumps(event), flush=True)


@asynccontextmanager
async def mcp(server):
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    config = Path(sys.argv[sys.argv.index("--mcp-config") + 1])
    spec = json.loads(config.read_text())["mcpServers"][server]
    settings = json.loads(sys.argv[sys.argv.index("--settings") + 1])
    command = settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
    params = StdioServerParameters(command=spec["command"], args=spec["args"], env=spec["env"])
    async with stdio_client(params) as streams, ClientSession(*streams) as client:
        await client.initialize()

        async def call(name, arguments, *, expect_error=False):
            event = {"tool_name": f"mcp__{server}__{name}", "tool_input": arguments, "cwd": os.getcwd()}
            hook = subprocess.run(shlex.split(command), input=json.dumps(event), text=True, capture_output=True, check=True)
            arguments = json.loads(hook.stdout)["hookSpecificOutput"]["updatedInput"]
            result = await client.call_tool(name, arguments)
            if expect_error:
                assert result.is_error, result.content
                return result.content[0].text
            assert not result.is_error, result.content
            return result.structured_content

        yield call


async def declare_sources():
    async with mcp("YAAM_references_sys") as call:
        await call("cite_sources", {"sources": []})
