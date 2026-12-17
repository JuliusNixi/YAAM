"""Verify the hosted MCP and its durable and searchable output."""
import asyncio
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from engine import chat, chat_checkpoint, history_index
from engine.manage_chat_mcp import current_bridge, manage_scope
from engine.post_message_editing_mcp import HINT, SERVER, MessageEdits, checkpoint
from engine.project_layout import chat_file


class PostMessageEditingTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.scope = {"root": str(self.root), "chat_id": "mine"}
        self.file = chat_file(self.root, "mine")
        self.file.parent.mkdir(parents=True)
        self.row = dict(role="assistant", content="", status="running", queueEntryId="turn")
        self.record = dict(id="mine", titleEdited=True, messages=[
            dict(role="user", content="Conta", queueEntryId="turn"), self.row])
        self.file.write_text(json.dumps(self.record))

    def test_every_provider_publishes_the_edit_tool_and_instructions_without_selection(self):
        from engine.chat_isolation import chat_isolation
        from engine.chat_scope import build_chat_scope
        from engine.mcp_inject import acp_mcp_servers, llm_mcp
        from engine.provider_registry import SUPPORTED_PROVIDERS
        from engine.providers import _claude_system_hints, _with_ask_hint
        from tests.mcp_inject_util import injected_servers

        payload = {"conversationId": "mine", "input": "Conta", "sourceQueueEntryId": "turn"}
        scope = build_chat_scope(payload, self.root)
        with (chat_isolation(scope), manage_scope("mine", lambda *_: {}) as bridge,
              patch("engine.mcp_inject.Path.home", return_value=self.root),
              patch.dict(os.environ, {"GROK_HOME": str(self.root / ".grok")})):
            bridge.update_message = lambda text: {"changed": True}
            self.assertIn(f"mcp__{SERVER}__update_message", _claude_system_hints([]))
            for rules in (True, False):
                self.assertIn(HINT, _with_ask_hint("Conta", [], rules=rules))
            self.assertNotIn(HINT, _with_ask_hint("Conta", [], system=False))
            for provider in SUPPORTED_PROVIDERS:
                with self.subTest(provider=provider), llm_mcp(provider, []) as (argv, env):
                    spec = injected_servers(provider, argv, env)[SERVER]
                    self.assertEqual(spec["command"], bridge.spec()["command"])
                    self.assertEqual(spec["args"], ["-m", "engine.post_message_editing_mcp"])
                    if provider in ("claude", "qwen"):
                        self.assertIn(f"mcp__{SERVER}__update_message", argv)
                    if provider == "claude":
                        self.assertTrue(spec["alwaysLoad"])
                    elif provider == "openai":
                        self.assertTrue(spec["required"])
                        self.assertEqual(spec["default_tools_approval_mode"], "approve")
                    elif provider == "antigravity":
                        self.assertIn("update_message", json.loads(env["YAAM_REQUIRED_MCP_TOOLS"])[SERVER])
                    if provider in ("grok", "qwen"):
                        self.assertIn(SERVER, [s["name"] for s in acp_mcp_servers(provider, argv, env)])
        self.assertNotIn(HINT, _with_ask_hint("Conta", []))
        self.assertNotIn(f"mcp__{SERVER}__update_message", _claude_system_hints([]))

    def test_stdio_revisions_are_durable_before_the_next_stream_chunk(self):
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        async def edit():
            params = StdioServerParameters(command=sys.executable, args=["-m", "engine.post_message_editing_mcp"],
                                          env=dict(current_bridge().spec()["env"], PYTHONDONTWRITEBYTECODE="1"))
            async with stdio_client(params) as (read, write), ClientSession(read, write) as session:
                init = await session.initialize()
                self.assertEqual(init.instructions, HINT)
                self.assertEqual([tool.name for tool in (await session.list_tools()).tools], ["update_message"])
                for version, text in enumerate(("Seconda", "Terza"), start=2):
                    reply = await session.call_tool("update_message", {"text": text})
                    self.assertFalse(reply.is_error, reply.content)
                    self.assertEqual(json.loads(reply.content[0].text)["version"], version)
                    saved = json.loads(self.file.read_text())["messages"][-1]
                    self.assertEqual(saved["messageVersions"][-1], text)
                    self.assertEqual(len(saved["messageVersionTimes"]), version)
                    self.assertEqual(saved["contextAnswer"], text)
                repeat = await session.call_tool("update_message", {"text": "Terza"})
                self.assertFalse(json.loads(repeat.content[0].text)["changed"])

        def finish_task(name):
            from engine.chat_task_mcp import current_bridge as task_bridge, request_tasks
            with patch.dict(os.environ, task_bridge().spec()["env"]):
                task = request_tasks("create", text=name)["task"]
                return request_tasks("complete", task_id=task["id"])["nextStep"]

        def model(*args, **kwargs):
            current_bridge().apply("__cite_sources", {"sources": []})
            self.assertNotIn("update_message", finish_task("Prima della bozza"))
            sys.stdout.write_answer("Prima")
            next_step = finish_task("Controlla la bozza")
            self.assertIn(f"mcp__{SERVER}__update_message", next_step)
            self.assertIn('"Prima"', next_step)
            self.assertNotIn("ordinary final", next_step)
            asyncio.run(edit())
            self.assertIn("already visible", finish_task("Dopo la revisione"))
            sys.stdout.write_answer(" completa")
            return dict(code=0, stdout="Prima", output="Prima", providerSession={"sessionId": "obsolete"})

        payload = dict(conversationId="mine", cwd=str(self.root), sourceQueueEntryId="turn",
                       provider="claude", requestId="request", prompt="Conta", input="Conta")
        wire = io.StringIO()
        with (patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(wire),
              patch("engine.chat.run_llm_cli", side_effect=model)):
            self.assertEqual(chat.main(), 0)
        events = [json.loads(line) for line in wire.getvalue().splitlines()]
        self.assertEqual([e["answer"] for e in events if e["type"] == "message_edit"], ["Seconda", "Terza"])
        result = events[-1]["result"]
        self.assertEqual(result["contextAnswer"], "Terza completa")
        self.assertEqual(result["stdout"], result["contextAnswer"])
        self.assertEqual(result["messageVersions"], ["Prima", "Seconda", "Terza", "Terza completa"])
        times = result["messageVersionTimes"]
        self.assertEqual(len(times), 4)
        self.assertEqual(times, sorted(times, key=datetime.fromisoformat))
        self.assertEqual(times[-1], result["completedAt"])
        self.assertEqual([e["messageVersionTimes"] for e in events if e["type"] == "message_edit"],
                         [times[:2], times[:3]])
        self.assertNotIn("providerSession", result)

    def test_claude_reviews_only_its_own_public_draft_after_a_tool_result(self):
        from engine.post_message_editing_mcp import claude_post_tool_context
        from engine.stream import Transcript

        transcript = Transcript()
        state = {"claude_streams": {"": {"blocks": {1: {"id": "read"}}}}}
        request = {"tool_use_id": "read", "input": {"tool_name": "Read", "hook_event_name": "PostToolUse"}}
        self.assertEqual(claude_post_tool_context(request, state, transcript), {})
        list_tasks = dict(request, input={**request["input"], "tool_name": "mcp__YAAM_task_chat_sys__list_tasks"})
        self.assertIn("asked for a progress update", claude_post_tool_context(list_tasks, state, transcript)
                      ["hookSpecificOutput"]["additionalContext"])
        self.assertEqual(claude_post_tool_context(list_tasks, state, transcript), {})
        transcript.answer("Controllo il totale.")
        for unrelated in (dict(request, tool_use_id="previous-turn"),
                          dict(request, input={**request["input"], "agent_id": "child"}), list_tasks):
            self.assertEqual(claude_post_tool_context(unrelated, state, transcript), {})
        context = claude_post_tool_context(request, state, transcript)["hookSpecificOutput"]
        self.assertEqual(context["hookEventName"], "PostToolUse")
        self.assertIn(f"mcp__{SERVER}__update_message", context["additionalContext"])
        self.assertIn('"Controllo il totale."', context["additionalContext"])
        self.assertEqual(claude_post_tool_context(request, state, transcript), {})
        edit_call = dict(request, input={**request["input"], "tool_name": f"mcp__{SERVER}__update_message"})
        self.assertIn("already visible", claude_post_tool_context(edit_call, state, transcript)
                      ["hookSpecificOutput"]["additionalContext"])
        transcript.answer("Ora verifico la consegna.")
        self.assertTrue(claude_post_tool_context(request, state, transcript))

    def test_stale_checkpoint_cannot_restore_an_old_suffix_or_index_it(self):
        times = ["2026-01-03T14:30:01Z", "2026-01-03T14:30:08Z"]
        checkpoint(self.scope, "turn", "Sei", "Sei", ["Sei forse", "Sei"], times)
        saved = json.loads(self.file.read_text())
        self.row.update(content="Sei forse", answerText="Sei forse")
        replay = chat_checkpoint.prepare(self.file, saved, self.record, "stamp")["chat"]
        row = replay["messages"][-1]
        self.assertEqual(row["content"], "Sei")
        self.assertEqual(row["contextAnswer"], "Sei")
        self.assertEqual(row["messageVersionTimes"], times)
        self.assertNotIn(times[0], history_index.texts(replay))
        self.assertNotIn("forse", " ".join(history_index.texts(replay)))

    def test_only_the_running_tail_can_change(self):
        for entry, role, status in (("older", "assistant", "running"), ("turn", "user", "running"),
                                    ("turn", "assistant", "complete")):
            self.row.update(status=status, role=role)
            self.file.write_text(json.dumps(self.record))
            with self.assertRaises(ValueError):
                checkpoint(self.scope, entry, "new", "new", ["old", "new"], ["a", "b"])
            self.assertEqual(json.loads(self.file.read_text()), self.record)
        edits = MessageEdits()
        edits.append("A", True)
        edits.append("[tool]", False)
        edits.append("B", True)
        appended = edits.replace("A\n\nB più dettagli", lambda *args: None)
        self.assertIn("entire previous draft", appended["note"])
        edits.replace("C", lambda *args: None)
        self.assertEqual(edits.content(), "[tool]C")
        edits.finish({})
        with self.assertRaises(ValueError):
            edits.replace("later", lambda *args: None)
