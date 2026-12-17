import asyncio
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from engine.chat_isolation import chat_isolation, path_is_readable
from engine.chat_scope import build_chat_scope
from engine.conversation_isolation_mcp import (
    SERVER, SCOPE_ENV, TOOLS, create_server, instructions, prompt_with_chat_scope,
    scope_snapshot, server_spec,
)
from engine.mcp_inject import llm_mcp
from engine.scope_transport import load_scope_environment
from tests.mcp_inject_util import injected_servers


class ConversationIsolationMcpTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="YAAM-isolation-mcp-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        (self.root / "YAAM-data/.attachments").mkdir(parents=True)
        self.old = self.root / "YAAM-data/.attachments/earlier.txt"
        self.new = self.root / "YAAM-data/.attachments/current.txt"
        self.secret = self.root / "YAAM-data/.attachments/unrelated.txt"
        for file in (self.old, self.new, self.secret):
            file.write_text("synthetic attachment")
        (self.root / "YAAM-data/chats/current").mkdir(parents=True)
        (self.root / "YAAM-data/chats/current/current.json").write_text(json.dumps({"messages": [
            {"role": "user", "content": "Read the attachment", "attachments": [{"path": str(self.old)}]},
        ]}))
        request = {"role": "user", "content": "Compare the files", "attachments": [{"path": str(self.new)}]}
        self.scope = build_chat_scope({"conversationId": "current", "input": "Compare the files",
            "prompt": "Current user message (JSON):\n\n" + json.dumps(request)}, self.root)

    def test_current_and_historical_attachments_need_no_tag_other_attachments_stay_private(self):
        with patch("engine.chat_isolation.Path.home", return_value=self.root), chat_isolation(self.scope):
            self.assertTrue(path_is_readable(self.old))
            self.assertTrue(path_is_readable(self.new))
            self.assertFalse(path_is_readable(self.secret))
        snapshot = scope_snapshot(self.scope)
        self.assertEqual(snapshot["readableReferences"], sorted([str(self.new), str(self.old)]))
        self.assertFalse(snapshot["attachmentsRequireTag"])
        self.assertEqual(snapshot["outputDirectory"], str(self.root / "YAAM-data/chats/current/output"))
        self.assertEqual(snapshot["temporaryDirectory"], str(self.root / "YAAM-data/chats/current/tmp"))
        snapshot["writeDirectories"].clear()
        self.assertCountEqual(self.scope["write_dirs"], [snapshot["outputDirectory"], snapshot["temporaryDirectory"]])

    def test_every_provider_loads_the_same_mandatory_server_with_empty_kb(self):
        with patch("engine.chat_isolation.Path.home", return_value=self.root), chat_isolation(self.scope):
            for provider in ("claude", "grok", "openai", "qwen", "antigravity"):
                with self.subTest(provider=provider), llm_mcp(provider, []) as (argv, env):
                    spec = injected_servers(provider, argv, env)[SERVER]
                    self.assertEqual(spec["args"], ["-m", "engine.conversation_isolation_mcp"])
                    self.assertEqual(load_scope_environment(spec["env"], required=True), self.scope)
                    self.assertEqual(spec["env"]["PYTHONDONTWRITEBYTECODE"], "1")
                    self.assertEqual(spec["env"]["TMPDIR"], self.scope["temp_dir"])
                    if provider in ("claude", "qwen", "antigravity"):
                        config = Path(env["YAAM_MCP_CONFIG_FILE"] if provider == "antigravity"
                                      else argv[argv.index("--mcp-config") + 1])
                        self.assertEqual(config.parent.parent.name, ".provider-launch")
                    if provider == "claude":
                        child_prompt = argv[argv.index("--append-subagent-system-prompt") + 1]
                        self.assertEqual(child_prompt.count("[YAAM file access]"), 1)
                        self.assertIn("Never ask the user for more", child_prompt)
                        self.assertTrue(spec["alwaysLoad"])
                        self.assertEqual(env.get("MCP_CONNECT_TIMEOUT_MS"), "30000")
                        self.assertEqual(argv.count("--allowedTools"), 1)
                        self.assertIn("mcp__YAAM_conversation_isolation_sys__get_conversation_scope", argv)
                        self.assertIn("mcp__YAAM_subagent_name_sys__report_subagent_name", argv)
                    else:
                        self.assertNotIn("alwaysLoad", spec)
                    if provider == "openai":
                        self.assertIn(f"mcp_servers.{SERVER}.required=true", argv)
                        self.assertIn(f'mcp_servers.{SERVER}.default_tools_approval_mode="approve"', argv)

    def test_prefix_states_every_file_access_rule_once_with_the_chat_paths(self):
        prompt = prompt_with_chat_scope("CURRENT REQUEST", self.scope)
        self.assertEqual(prompt, instructions(self.scope) + "\n\nCURRENT REQUEST")
        for rule in (
            "Mandatory for every provider and model", "on top of the permission mode the user selected",
            "File operations you perform through code", "Read this chat's folder",
            "Attachments and typed paths grant recursive reads", "@file expands to its original path",
            "@name:read", "KB items selected with +", "Writing there requires in-place consent",
            "automatically copy it to your tmp", "Save final files in output", "working files in tmp",
            "move files under the same name", "deleting requires delete permission",
            "except for your own temporary files in tmp", "Grants persist across messages until revoked",
            "request_file_access", "user_quote", "without a popup", "read_authorized_file",
        ):
            self.assertEqual(prompt.count(rule), 1, rule)
        self.assertIn("Output folder: " + str(self.root / "YAAM-data/chats/current/output"), prompt)
        self.assertIn("Tmp folder: " + str(self.root / "YAAM-data/chats/current/tmp"), prompt)
        self.assertIn("Attached files: ", prompt)
        self.assertIn(str(self.old), prompt)
        self.assertNotIn(str(self.secret), prompt)
        # Empty grant lists are omitted; subagent and messaging rules belong to their own MCPs.
        self.assertNotIn("Typed folders", prompt)
        self.assertNotIn("subagent", prompt.split("\nChat:", 1)[0].lower())
        self.assertEqual(prompt_with_chat_scope("legacy", None), "legacy")

    def test_kb_snapshot_lists_only_explicit_host_selections(self):
        scope = dict(self.scope, knowledge_base_paths=[str(self.root / "kb/selected.txt")],
                     knowledge_base_dirs=[str(self.root / "kb/selected-folder")])
        snapshot = scope_snapshot(scope)
        self.assertEqual(snapshot["knowledgeBaseFiles"], scope["knowledge_base_paths"])
        self.assertEqual(snapshot["knowledgeBaseDirectories"], scope["knowledge_base_dirs"])
        snapshot["knowledgeBaseFiles"].clear()
        self.assertEqual(len(scope["knowledge_base_paths"]), 1)

    def test_request_file_access_asks_the_user_or_accepts_their_own_words(self):
        from engine.chat_access import load
        from engine.live_scope import access_requests, live_scope_bridge
        asked = []
        unselected = self.root / "unselected.txt"
        unselected.write_text("requires explicit access")

        def ask(interaction):
            asked.append(interaction)
            return {"decision": "deny"}

        async def exercise(spec):
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
            async with stdio_client(StdioServerParameters(command=spec["command"], args=spec["args"],
                                                          env=spec["env"])) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    declared = await session.call_tool("request_file_access", {
                        "paths": [str(self.old)], "access": "write", "reason": "the user allowed it",
                        "user_quote": "Puoi modificare in place gli allegati"})
                    declined = await session.call_tool("request_file_access", {
                        "paths": [str(unselected)], "access": "read", "reason": "a comparison"})
                    return declared, declined

        texts = ["Puoi modificare in place gli allegati."]
        with access_requests(ask, texts), live_scope_bridge(self.scope):
            declared, declined = asyncio.run(exercise(server_spec(self.scope)))
        self.assertFalse(declared.is_error)
        self.assertTrue(declared.structured_content["declared"])
        self.assertIn("The user's words allow this", declared.content[0].text)
        self.assertEqual(len(asked), 1, "only the request without the user's words shows a card")
        self.assertEqual(asked[0]["access"], {"paths": [str(unselected)], "access": "read", "reason": "a comparison"})
        self.assertFalse(declined.structured_content["granted"])
        self.assertIn("did not approve", declined.content[0].text)
        [record] = load(self.root, "current")["grants"]
        self.assertEqual((record["path"], record["access"], record["declared"]),
                         (str(self.old), "write", "Puoi modificare in place gli allegati"))

    def test_missing_scope_cannot_discover_chats(self):
        with patch.dict(os.environ, {}, clear=True), self.assertRaises(KeyError):
            create_server()

    def test_real_mcp_initialize_catalog_and_scope_tool(self):
        async def exercise():
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
            spec = server_spec(self.scope)
            async with stdio_client(StdioServerParameters(command=spec["command"], args=spec["args"],
                                                          env=spec["env"])) as (read, write):
                async with ClientSession(read, write) as session:
                    initialized = await session.initialize()
                    # The rules travel once, in the prompt; the server only points to them.
                    self.assertIn("[YAAM file access]", initialized.instructions)
                    self.assertLess(len(initialized.instructions), 400)
                    listed = await session.list_tools()
                    names = [tool.name for tool in listed.tools]
                    self.assertCountEqual(names, TOOLS)
                    self.assertCountEqual(names, ["get_conversation_scope", "read_authorized_file",
                                                 "request_file_access", "read_quote", "get_current_time", "wait_seconds"])
                    scope_tool = next(tool for tool in listed.tools if tool.name == "get_conversation_scope")
                    self.assertTrue(scope_tool.annotations.read_only_hint)
                    result = await session.call_tool("get_conversation_scope", {})
                    self.assertFalse(result.is_error)
                    self.assertEqual(result.structured_content, scope_snapshot(self.scope))
                    self.assertIn("[YAAM file access]", result.structured_content["rules"])
                    self.assertNotIn(str(self.secret), json.dumps(result.structured_content))
        asyncio.run(exercise())
