import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.subagent_name_mcp import naming_scope, report_name, validate, URL_ENV, TOKEN_ENV, SERVER
from engine.subagents import SubagentHub, normalize_subagents
from engine.mcp_inject import llm_mcp
from engine.providers import _with_ask_hint
from tests.mcp_inject_util import injected_servers


class SubagentNamingTests(unittest.TestCase):
    def test_concurrent_agents_are_named_by_exact_ids_and_survive_native_updates(self):
        with naming_scope() as bridge:
            events = []
            hub = SubagentHub(events.append)
            first = hub.spawn("call-first", "Agent", {"description": "Native first"})
            second = hub.spawn("call-second", "Agent", {"description": "Native second"})
            # Reports and native announcements deliberately arrive out of order.
            env = bridge.spec()["env"]
            report_name(env[URL_ENV], env[TOKEN_ENV], "child-second", "Verificare il video")
            hub.alias(second.id, "child-second")
            hub.alias(first.id, "child-first")
            report_name(env[URL_ENV], env[TOKEN_ENV], "child-first", "Correggere il contatore")
            hub.ensure("child-second", "Random nickname", title_source="nickname")
            self.assertEqual(first.title, "Correggere il contatore")
            self.assertEqual(second.title, "Verificare il video")
            self.assertEqual(first.title_source, "reported")
            saved = normalize_subagents(hub.snapshots())
            self.assertEqual([s["titleSource"] for s in saved], ["reported", "reported"])
            self.assertEqual(len(saved), 2)

    def test_unknown_report_does_not_create_a_ghost_agent_or_rename_another(self):
        with naming_scope() as bridge:
            hub = SubagentHub(lambda _: None)
            child = hub.spawn("actual-child", "Agent", {"description": "Existing objective", "prompt": "Check the fixture"})
            bridge.report("unrelated-id", "Another objective")
            self.assertEqual(len(hub.snapshots()), 1)
            self.assertEqual(child.title, "Existing objective")

    def test_turns_cannot_name_each_others_agents(self):
        from engine.subagent_name_mcp import NameBridge
        first, second = NameBridge(), NameBridge()
        try:
            env = first.spec()["env"]
            with self.assertRaises(OSError):
                report_name(env[URL_ENV], second.token, "agent-123", "Specific objective")
            self.assertEqual(first.names, {})
        finally:
            first.close()
            second.close()

    def test_all_providers_inject_the_mandatory_python_server_without_kb_selection(self):
        with tempfile.TemporaryDirectory() as folder, patch("engine.mcp_inject.Path.home", return_value=Path(folder)):
            for provider in ("openai", "claude", "grok"):
                with self.subTest(provider=provider), llm_mcp(provider, []) as (argv, env):
                    spec = injected_servers(provider, argv, env)[SERVER]
                    self.assertEqual(spec["args"], ["-m", "engine.subagent_name_mcp"])
                    if provider == "claude":
                        self.assertIn("mcp__YAAM_subagent_name_sys__resolve_subagent", argv)
                    self.assertTrue(report_name(spec["env"][URL_ENV], spec["env"][TOKEN_ENV],
                                               "agent-native", "Verificare il contesto")["accepted"])
                    self.assertIn(SERVER, _with_ask_hint("USER_PROMPT", []))
                    self.assertLess(_with_ask_hint("USER_PROMPT", []).index(SERVER),
                                    _with_ask_hint("USER_PROMPT", []).index("USER_PROMPT"))
            self.assertNotIn(SERVER, _with_ask_hint("summary", [], system=False))

    def test_generic_titles_and_invalid_ids_are_rejected(self):
        for title in ("Subagent", "Subagente", "Subagente 2", "Worker", "Agent 1", "tool_progress", "root", "/root", "", None):
            with self.assertRaises(ValueError):
                validate("native-id", title)
        for ident in ("", None, "a\nb", "x" * 201):
            with self.assertRaises(ValueError):
                validate(ident, "Specific objective")

    def test_real_mcp_stdio_protocol_reports_to_the_python_hub(self):
        async def exercise(spec):
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
            async with stdio_client(StdioServerParameters(command=spec["command"], args=spec["args"], env=spec["env"])) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    listed = await session.list_tools()
                    self.assertIn("report_subagent_name", [tool.name for tool in listed.tools])
                    self.assertIn("get_subagent_summaries", [tool.name for tool in listed.tools])
                    result = await session.call_tool("report_subagent_name", {"agent_id": "stdio-child", "title": "Controllare le compattazioni",
                        "task_summary": "Verificare riassunto e continuità", "result_summary": "Verificati i casi richiesti"})
                    self.assertFalse(result.is_error)
                    history = await session.call_tool("get_subagent_summaries", {"offset": 0, "limit": 10})
                    self.assertFalse(history.is_error)
        with naming_scope() as bridge:
            events = []
            hub = SubagentHub(events.append)
            child = hub.spawn("stdio-child", "Agent", {})
            hub.complete(child.id, output="Verificati i casi richiesti")
            asyncio.run(exercise(bridge.spec()))
            self.assertEqual(child.title, "Controllare le compattazioni")
            self.assertEqual(child.task_summary, "Verificare riassunto e continuità")
            self.assertEqual(child.result_summary, "Verificati i casi richiesti")


if __name__ == "__main__":
    unittest.main()
