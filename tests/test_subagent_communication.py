"""Subagent coordination is independent of authorized user-history contacts.

These checks use provider configurations and real MCP initialization. They do
not launch remote models or read saved user conversations.
"""
import asyncio
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from engine.chat import prompt_with_chat_contacts
from engine.chat_isolation import chat_isolation
from engine.chat_message_mcp import TARGETS_ENV, TOKEN_ENV, URL_ENV
from engine.chat_scope import build_chat_scope
from engine.conversation_isolation_mcp import prompt_with_chat_scope
from engine.mcp_inject import llm_mcp
from engine.project_layout import chat_file
from engine.providers import _with_ask_hint
from engine.subagents import SubagentHub
from engine.scope_transport import load_scope_environment
from tests.mcp_inject_util import injected_servers


PROVIDERS = ("openai", "claude", "grok", "qwen", "antigravity")
SERVERS = ("YAAM_conversation_isolation_sys", "YAAM_subagent_name_sys", "YAAM_send_chat_message_sys")


class SubagentCommunicationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="YAAM-subagent-communication-",
                                                 dir=os.environ.get("YAAM_CHAT_TEMP_DIR"))
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        contacts = self.root / "contacts.json"
        contacts.write_text("[]", encoding="utf-8")
        self.env = {URL_ENV: "http://127.0.0.1:12345/send", TOKEN_ENV: "a" * 64,
                    TARGETS_ENV: str(contacts), "YAAM_CHAT_TEMP_DIR": str(self.root)}
        self.scope = build_chat_scope({"conversationId": "owning-chat", "input": "Delegate"}, self.root)

    def assert_coordination_policy(self, text):
        """Check the actionable distinction at each model-visible entry point."""
        self.assertIn("user-created chats", text)
        self.assertIn("unique colored word", text)
        self.assertIn("does not require an @ tag", text)
        self.assertIn("additional user authorization", text)
        self.assertRegex(text, r"(?i)native.{0,80}(?:tools|communication)")
        self.assertIn("final response", text)

    def test_empty_contacts_do_not_prohibit_native_delegation_in_the_prompt(self):
        message = prompt_with_chat_contacts("Wait, then say hello.", [], [])
        message = _with_ask_hint(prompt_with_chat_scope(message, self.scope), [])
        self.assert_coordination_policy(message)
        self.assertIn("send_chat_message", message)
        self.assertIn("Known contacts: []", message)
        self.assertIn("Chat IDs explicitly mentioned in this prompt: []", message)
        self.assertNotIn("unknown-user-chat", message)
        self.assertEqual(self.scope["read_chat_ids"], ["owning-chat"])

    def test_all_five_providers_inject_the_same_scoped_tools_with_zero_contacts(self):
        with patch.dict(os.environ, self.env), chat_isolation(self.scope), \
                patch("engine.mcp_inject.Path.home", return_value=self.root):
            for provider in PROVIDERS:
                with self.subTest(provider=provider), llm_mcp(provider, [], chat_messages=True) as (argv, env):
                    configs = injected_servers(provider, argv, env)
                    self.assertEqual(set(configs), {*SERVERS, "YAAM_references_sys"})
                    self.assertEqual(configs["YAAM_references_sys"]["args"], ["-m", "engine.references_mcp"])
                    scope = load_scope_environment(configs[SERVERS[0]]["env"], required=True)
                    self.assertEqual(scope["read_chat_ids"], ["owning-chat"])
                    self.assertEqual(json.loads(Path(configs[SERVERS[2]]["env"][TARGETS_ENV]).read_text()), [])
                    for name, module in zip(SERVERS, ("conversation_isolation_mcp", "subagent_name_mcp", "chat_message_mcp")):
                        self.assertEqual(configs[name]["args"], ["-m", "engine." + module])

    async def exercise_server(self, spec, name):
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client
        with tempfile.TemporaryFile(mode="w+", encoding="utf-8", dir=self.root) as stderr:
            async with stdio_client(StdioServerParameters(command=spec["command"], args=spec["args"],
                                                          env=spec["env"]), errlog=stderr) as (read, write):
                async with ClientSession(read, write) as session:
                    initialized = await session.initialize()
                    self.assertEqual(initialized.server_info.name, name)
                    if name == SERVERS[0]:
                        # File access only: the subagent and message servers own the chat boundary text.
                        self.assertIn("file-access rules", initialized.instructions)
                        self.assertNotIn("user-created chats", initialized.instructions)
                    else:
                        self.assert_coordination_policy(initialized.instructions)
                    listed = await session.list_tools()
                    if name == SERVERS[0]:
                        scope = await session.call_tool("get_conversation_scope", {})
                        self.assertFalse(scope.is_error)
                        self.assertEqual(scope.structured_content["chatId"], "owning-chat")
                        self.assertEqual(scope.structured_content["readableConversationFiles"],
                                         [str(chat_file(self.root, "owning-chat"))])
                        self.assertEqual(scope.structured_content["explicitUserTagRequirementAppliesTo"],
                                         "otherUserCreatedHistoryChats")
                        self.assertTrue(scope.structured_content["otherUserHistoryChatsRequireExplicitUserTag"])
                        self.assertNotIn("otherConversationsRequireExplicitUserTag", scope.structured_content)
                        self.assertFalse(scope.structured_content["ownSubagentCommunicationRequiresTag"])
                        self.assertFalse(scope.structured_content["ownSubagentCommunicationRequiresKnownContact"])
                    elif name == SERVERS[1]:
                        hub = SubagentHub(lambda _: None)
                        child = hub.spawn("native-child", "Agent", {"description": "Attendere e salutare",
                                          "prompt": "Wait, then return your greeting as the final response."})
                        result = await session.call_tool("report_subagent_name", {
                            "agent_id": child.id, "title": "Attendere e salutare", "task_summary": "Attendere e salutare."})
                        self.assertFalse(result.is_error)
                        hub.complete(child.id, output="Ciao!")
                        hub.finish()
                        self.assertEqual(hub.snapshots()[0]["answerText"], "Ciao!")
                        self.assertEqual(hub.snapshots()[0]["status"], "waiting")
                        summaries = await session.call_tool("get_subagent_summaries", {})
                        self.assertFalse(summaries.is_error)
                        self.assertIn("Ciao!", json.dumps(summaries.structured_content))
                    else:
                        self.assertEqual([tool.name for tool in listed.tools], ["send_chat_message"])
                        self.assertIn("subagent", listed.tools[0].description.lower())
                        self.assertIn("Known contacts: []", initialized.instructions)

    def check_mcp(self, name):
        with patch.dict(os.environ, self.env), chat_isolation(self.scope), \
                patch("engine.mcp_inject.Path.home", return_value=self.root), \
                llm_mcp("qwen", [], chat_messages=True) as (argv, env):
            configs = injected_servers("qwen", argv, env)
            asyncio.run(self.exercise_server(configs[name], name))

    def test_real_isolation_mcp_distinguishes_user_history_from_own_subagents(self):
        self.check_mcp(SERVERS[0])

    def test_real_subagent_mcp_accepts_final_results_without_a_chat_contact(self):
        self.check_mcp(SERVERS[1])

    def test_real_message_mcp_explains_native_coordination_even_when_no_contacts_exist(self):
        self.check_mcp(SERVERS[2])


if __name__ == "__main__":
    unittest.main()
