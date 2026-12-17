"""System MCP servers are always injected; every other server only through the knowledge base."""
import asyncio
import json
import os
import tempfile
import tomllib
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

from engine.chat_isolation import chat_isolation, provider_runtime_env
from engine.chat_scope import build_chat_scope
from engine.kb import mcps_from_kb_refs
from engine.mcp_inject import acp_mcp_servers, llm_mcp, without_mcp_servers
from engine.provider_registry import SUPPORTED_PROVIDERS
from tests.mcp_inject_util import injected_servers

USER_CONFIG = '''# user configuration
model = "gpt-5"
mcp_servers.inline = { command = "inline-cmd" }

[mcp_servers.computer_use]
command = "npx"
args = ["-y", "computer-use"]

[mcp_servers.computer_use.env]
TOKEN = "secret"

[[mcp_servers.repl]]
command = "node"

[projects."/Users/me/project"]
trust_level = "trusted"
mcp_servers.nested = "kept"

[model_providers.custom]
name = "Custom"
'''
SYSTEM_SERVERS = {"YAAM_conversation_isolation_sys", "YAAM_subagent_name_sys", "YAAM_file_preview_chat_sys", "YAAM_html_chat_render_sys"}


class WithoutMcpServersTests(unittest.TestCase):
    def test_drops_every_top_level_definition_and_keeps_the_rest(self):
        stripped = without_mcp_servers(USER_CONFIG)
        result = tomllib.loads(stripped)
        self.assertNotIn("mcp_servers", result)
        self.assertEqual(result["model"], "gpt-5")
        self.assertEqual(result["projects"]["/Users/me/project"]["trust_level"], "trusted")
        self.assertEqual(result["projects"]["/Users/me/project"]["mcp_servers"]["nested"], "kept")
        self.assertEqual(result["model_providers"]["custom"]["name"], "Custom")
        self.assertIn("# user configuration", stripped)
        self.assertNotIn("secret", stripped)

    def test_text_without_servers_is_unchanged(self):
        text = 'model = "a"\n\n# comment\n[b]\nc = 1\n'
        self.assertEqual(without_mcp_servers(text), text)
        self.assertEqual(without_mcp_servers(""), "")


class ProviderSelectionTests(unittest.TestCase):
    def test_all_system_servers_are_mandatory_for_every_chat_provider(self):
        from engine.chat_task_mcp import task_scope
        from engine.manage_chat_mcp import manage_scope
        from engine.notification_mcp import notification_scope
        from engine import rdp_client_mcp as rdp
        from engine.native_mcp_routing import qwen_mcp_mode
        from engine.mcp_inject import SYSTEM_SERVERS as mandatory
        ongoing = dict(self.scope)
        ongoing.pop("title_summary_entry", None)
        with (chat_isolation(ongoing), task_scope([]),
              manage_scope("own", lambda *args: {}), notification_scope("own", lambda *args: {}),
              rdp.rdp_scope(self.scope, lambda *args: {}), qwen_mcp_mode("default"),
              patch("engine.mcp_inject.Path.home", return_value=self.home)):
            for provider in SUPPORTED_PROVIDERS:
                with self.subTest(provider=provider), llm_mcp(provider, [], chat_preview_root=self.root) as (argv, env):
                    servers = injected_servers(provider, argv, env)
                    self.assertEqual(set(servers), set(mandatory))
                    self.assertTrue(all(name.endswith("_sys") for name in servers))
                    self.assertNotIn("YAAM_chat_messages", servers)
                    self.assertNotIn(rdp.SERVER, servers)
                    self.assertNotIn("YAAM_RDP_client_sys", servers)
                    if provider in ("claude", "qwen"):
                        self.assertIn("mcp__YAAM_send_chat_message_sys__send_chat_message", argv)
                    elif provider == "antigravity":
                        self.assertEqual(set(json.loads(env["YAAM_REQUIRED_MCP_TOOLS"])), set(mandatory))
                    elif provider == "openai":
                        for name in mandatory:
                            self.assertEqual(servers[name]["default_tools_approval_mode"], "approve")

    def test_rdp_selection_grants_all_six_operations_only_for_that_launch(self):
        from engine import rdp_client_mcp as rdp
        from engine.native_mcp_routing import TOKEN_ENV, qwen_mcp_mode, qwen_permission_settings
        from engine.permission_clis import _implicit_mcp_tool
        legacy = {"kind": "mcp", "server": "YAAM_RDP_client_sys", "name": "status"}
        with (chat_isolation(self.scope), rdp.rdp_scope(self.scope, lambda *_: {}),
              qwen_mcp_mode("default"), patch("engine.mcp_inject.Path.home", return_value=self.home)):
            for provider in SUPPORTED_PROVIDERS:
                for selection in ([rdp.RDP_MCP], [legacy], []):
                    with (self.subTest(provider=provider, selection=selection),
                          llm_mcp(provider, selection, chat_preview_root=self.root) as (argv, env)):
                        servers = injected_servers(provider, argv, env)
                        selected = rdp.RDP_MCP in selection
                        self.assertEqual(rdp.SERVER in servers, selected)
                        self.assertNotIn(legacy["server"], servers)
                        if selected:
                            spec = servers[rdp.SERVER]
                            self.assertEqual(spec["args"], ["-m", "engine.rdp_client_mcp"])
                            self.assertIn(TOKEN_ENV, spec["env"])
                            self.assertNotIn(rdp.TOKEN_ENV, spec["env"])
                        for tool in rdp.TOOLS:
                            name = f"mcp__{rdp.SERVER}__{tool}"
                            self.assertEqual(_implicit_mcp_tool({"title": name}), selected)
                            if provider in ("claude", "qwen"):
                                self.assertEqual(name in argv, selected)
                        if provider == "qwen":
                            rules = qwen_permission_settings(self.root / "scope.json")
                            self.assertEqual(f"mcp__{rdp.SERVER}__*" in rules["permissions"]["ask"], selected)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="YAAM-mcp-selection-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.home = self.root / "home"
        for name in (".codex", ".grok", ".claude", ".qwen"):
            (self.home / name).mkdir(parents=True)
        (self.home / ".codex/config.toml").write_text(USER_CONFIG)
        (self.home / ".codex/auth.json").write_text("{}")
        (self.home / ".grok/config.toml").write_text(USER_CONFIG)
        environment = patch.dict(os.environ, {
            "HOME": str(self.home), "CODEX_HOME": str(self.home / ".codex"), "GROK_HOME": str(self.home / ".grok"),
            "CLAUDE_CONFIG_DIR": str(self.home / ".claude"), "QWEN_HOME": str(self.home / ".qwen"),
        })
        environment.start()
        self.addCleanup(environment.stop)
        self.scope = build_chat_scope({"conversationId": "own", "input": "hello"}, self.root)

    def test_claude_loads_only_the_injected_servers(self):
        with chat_isolation(self.scope), patch("engine.mcp_inject.Path.home", return_value=self.home):
            with llm_mcp("claude", [], chat_preview_root=self.root) as (argv, env):
                self.assertEqual(argv[0], "--mcp-config")
                self.assertIn("--strict-mcp-config", argv)
                names = set(injected_servers("claude", argv, env))
        self.assertTrue(SYSTEM_SERVERS <= names, names)
        self.assertNotIn("YAAM", names)
        self.assertNotIn("YAAM_whiteboard", names)

    def test_management_catalog_over_stdio_from_each_provider_configuration(self):
        from engine.antigravity import isolated_environment
        from engine.manage_chat_mcp import SERVER, TOKEN_ENV, URL_ENV, manage_scope
        from engine.native_mcp_routing import qwen_mcp_mode
        from mcp.client.session import ClientSession
        from mcp.client.stdio import StdioServerParameters, stdio_client

        expected = {
            "create_chat", "rename_chat", "delete_chat", "set_chat_settings", "set_chat_pinned",
            "create_chat_folder", "rename_chat_folder", "delete_chat_folder", "set_chat_folder_pinned",
            "move_chat_item", "list_chats", "read_chat_messages", "write_chat_message",
        }

        async def discover(spec):
            params = StdioServerParameters(command=spec["command"], args=spec["args"],
                                           env=spec["env"], cwd=str(self.root))
            async with stdio_client(params) as (reader, writer):
                async with ClientSession(reader, writer, read_timeout_seconds=10) as client:
                    initialized = await client.initialize()
                    self.assertEqual(initialized.server_info.name, SERVER)
                    catalog = await client.list_tools()
                    self.assertCountEqual([tool.name for tool in catalog.tools], expected)
                    for tool in catalog.tools:
                        self.assertEqual(tool.input_schema.get("type"), "object", tool.name)

        conflicting = [{"kind": "mcp", "server": SERVER, "name": "list_chats", "enabled": False,
                        "command": "user-command", "args": [], "env": {TOKEN_ENV: "user-token"}}]
        for home in (".codex", ".grok"):
            with (self.home / home / "config.toml").open("a") as config:
                config.write(f'\n[mcp_servers.{SERVER}]\nenabled = false\ncommand = "user-command"\n')
        with chat_isolation(self.scope), manage_scope("own", lambda *_: {}) as bridge:
            host = bridge.spec()
            for provider in SUPPORTED_PROVIDERS:
                for selection in ([], conflicting):
                    with (self.subTest(provider=provider, selection=bool(selection)),
                          qwen_mcp_mode("default" if provider == "qwen" else None),
                          llm_mcp(provider, mcps_from_kb_refs(selection), chat_preview_root=self.root) as (argv, env),
                          ExitStack() as stack):
                        spec = injected_servers(provider, argv, env)[SERVER]
                        if provider == "openai":
                            private_config = Path(provider_runtime_env(env)["CODEX_HOME"]) / "config.toml"
                            self.assertNotIn(SERVER, tomllib.loads(private_config.read_text()).get("mcp_servers", {}))
                            self.assertTrue(spec["required"])
                            self.assertTrue(spec.get("enabled", True))
                            self.assertFalse(spec.get("disabled_tools"))
                            self.assertCountEqual(spec.get("enabled_tools", expected), expected)
                        if provider in ("grok", "qwen"):
                            # session/new carries the stdio definition in ACP's own wire format.
                            [entry] = [item for item in acp_mcp_servers(provider, argv, env) if item["name"] == SERVER]
                            spec = {**entry, "env": {item["name"]: item["value"] for item in entry["env"]}}
                        if provider in ("claude", "qwen"):
                            prefix = f"mcp__{SERVER}__"
                            option = "--allowedTools" if provider == "claude" else "--allowed-tools"
                            allowed = argv[argv.index(option) + 1:]
                            self.assertCountEqual([arg[len(prefix):] for arg in allowed if arg.startswith(prefix)], expected)
                        if provider == "antigravity":
                            launch = stack.enter_context(isolated_environment(env))
                            config = Path(launch["HOME"]) / ".gemini/config/mcp_config.json"
                            spec = json.loads(config.read_text())["mcpServers"][SERVER]
                            self.assertCountEqual(json.loads(launch["YAAM_REQUIRED_MCP_TOOLS"])[SERVER], expected)
                        self.assertEqual(spec["command"], host["command"])
                        self.assertEqual(spec["args"], ["-m", "engine.manage_chat_mcp"])
                        for key in ("PYTHONPATH", URL_ENV, TOKEN_ENV):
                            self.assertEqual(spec["env"][key], host["env"][key])
                        asyncio.run(discover(spec))

    def test_qwen_allow_list_matches_the_injected_servers(self):
        with chat_isolation(self.scope), patch("engine.mcp_inject.Path.home", return_value=self.home):
            with llm_mcp("qwen", [], chat_preview_root=self.root) as (argv, env):
                allowed = {item.split("=", 1)[1] for item in argv if item.startswith("--allowed-mcp-server-names=")}
                names = set(injected_servers("qwen", argv, env))
                self.assertNotIn("--strict-mcp-config", argv)
        self.assertEqual(allowed, names)
        self.assertTrue(SYSTEM_SERVERS <= names, names)

    def test_grok_home_keeps_the_user_settings_but_not_the_user_servers(self):
        with chat_isolation(self.scope), patch("engine.mcp_inject.Path.home", return_value=self.home):
            with llm_mcp("grok", [], chat_preview_root=self.root) as (_argv, env):
                config = tomllib.loads((Path(env["GROK_HOME"]) / "config.toml").read_text())
        self.assertEqual(config["model"], "gpt-5")
        self.assertEqual(config["projects"]["/Users/me/project"]["trust_level"], "trusted")
        self.assertTrue(SYSTEM_SERVERS <= set(config["mcp_servers"]), sorted(config["mcp_servers"]))
        for name in ("inline", "computer_use", "repl"):
            self.assertNotIn(name, config["mcp_servers"])

    def test_codex_private_home_has_no_user_servers(self):
        with chat_isolation(self.scope):
            env = provider_runtime_env()
            config = tomllib.loads((Path(env["CODEX_HOME"]) / "config.toml").read_text())
        self.assertNotIn("mcp_servers", config)
        self.assertEqual(config["model"], "gpt-5")
        self.assertEqual(config["model_providers"]["custom"]["name"], "Custom")

    def test_knowledge_base_selections_add_their_servers(self):
        selected = [{"kind": "mcp", "server": "YAAM_whiteboard", "name": "YAAM_whiteboard"},
                    {"kind": "mcp", "server": "YAAM", "name": "YAAM_print"}]
        with chat_isolation(self.scope), patch("engine.mcp_inject.Path.home", return_value=self.home):
            for provider in SUPPORTED_PROVIDERS:
                with self.subTest(provider=provider), llm_mcp(provider, selected, chat_preview_root=self.root) as (argv, env):
                    servers = injected_servers(provider, argv, env)
                    names = set(servers)
                    self.assertTrue((SYSTEM_SERVERS | {"YAAM", "YAAM_whiteboard"}) <= names, (provider, names))
                    from engine.permission_clis import _implicit_mcp_tool
                    for item in selected:
                        server, name = item["server"], item["name"]
                        self.assertTrue(_implicit_mcp_tool({"title": "use_tool", "rawInput": {"tool_name": f"{server}__{name}"}}))
                        if provider in ("claude", "qwen"):
                            self.assertIn(f"mcp__{server}__{name}", argv)
                        elif provider == "openai":
                            self.assertEqual(servers[server]["default_tools_approval_mode"], "approve")
                    self.assertFalse(_implicit_mcp_tool({"title": "mcp__YAAM__YAAM_screenshot"}))
                    if provider == "antigravity":
                        from engine.antigravity import isolated_environment
                        with isolated_environment(env, "request-review") as launch:
                            settings = Path(launch["HOME"]) / ".gemini/antigravity-cli/settings.json"
                            allow = json.loads(settings.read_text())["permissions"]["allow"]
                            self.assertIn("mcp(YAAM/YAAM_print)", allow)
                            self.assertNotIn("mcp(YAAM/*)", allow)
                        manifest = json.loads(env["YAAM_REQUIRED_MCP_TOOLS"])
                        self.assertEqual(set(manifest), {name for name in names if name.endswith("_sys")})
                        self.assertTrue(all(manifest.values()))


if __name__ == "__main__":
    unittest.main()
