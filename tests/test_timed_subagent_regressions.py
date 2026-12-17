"""Real timer, native readiness, foreground identity and terminal consistency."""
import asyncio
import json
import re
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock

from engine.chat_scope import build_chat_scope
from engine.conversation_isolation_mcp import SERVER, create_server
from engine.file_access_hook import Call, subagent_call_boundary
from engine.native_mcp_routing import NativeMCPRouter, TICKET_FIELD
from engine.qwen import _child_recorded_identity
from engine.qwen_acp_transport import QwenACPProcess
from engine.subagent_name_mcp import naming_scope


class TimedSubagentRegressions(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="YAAM-timed-regression-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.scope = build_chat_scope({"conversationId": "parent"}, self.root)

    def test_real_timer_and_clock_return_only_after_monotonic_deadline(self):
        async def run():
            server = create_server(self.scope)
            before = (await server.call_tool("get_current_time", {})).structured_content
            origin = time.monotonic()
            pending = asyncio.create_task(server.call_tool("wait_seconds", {"seconds": .12}))
            await asyncio.sleep(.02)
            self.assertFalse(pending.done(), "A launch receipt is not a completed delay")
            result = await pending
            after = (await server.call_tool("get_current_time", {})).structured_content
            self.assertGreaterEqual(time.monotonic()-origin, .12)
            self.assertGreaterEqual(result.structured_content["elapsedSeconds"], .12)
            self.assertTrue(result.structured_content["completed"])
            self.assertGreaterEqual(after["unixSeconds"]-before["unixSeconds"], .12)
            self.assertRegex(after["datetime"], r"[+-]\d\d:\d\d$")
            self.assertFalse(result.is_error)
        asyncio.run(run())

    def test_cancellation_returns_no_success_or_leftover_background_timer(self):
        async def run():
            pending = asyncio.create_task(create_server(self.scope).call_tool("wait_seconds", {"seconds": 60}))
            await asyncio.sleep(.02)
            pending.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await pending
            self.assertFalse([task for task in asyncio.all_tasks() if task is not asyncio.current_task() and not task.done()])
        asyncio.run(run())

    def test_invalid_delays_cannot_hang_or_produce_receipts(self):
        async def run():
            server = create_server(self.scope)
            for seconds in (-1, 601, float("nan"), float("inf")):
                result = await server.call_tool("wait_seconds", {"seconds": seconds})
                self.assertTrue(result.is_error)
                self.assertIsNone(result.structured_content)
            result = await server.call_tool("wait_seconds", {"seconds": 0})
            self.assertTrue(result.structured_content["completed"])
        asyncio.run(run())

    def test_scope_preflight_requires_authenticated_parent_and_precedes_spawn(self):
        scope = {**self.scope, "enforce_native_subagent_scope": True}
        router = NativeMCPRouter(scope, "grok")
        self.addCleanup(router.close)
        self.assertTrue(router.hook_config()["require_scope_preflight"])
        with self.assertRaisesRegex(ValueError, "Before spawning"):
            router.observe("grok", {"tool_name": "spawn_subagent"})
        with self.assertRaises(ValueError):
            router.redeem(SERVER, "get_conversation_scope", {}, ticket="forged")
        self.assertFalse(router.parent_scope_ready)
        event = {"tool_name": f"mcp__{SERVER}__get_conversation_scope", "tool_input": {}, "cwd": str(self.root)}
        args = router.authorize("grok", event)["arguments"]
        self.assertEqual(router.redeem(SERVER, "get_conversation_scope", {}, ticket=args[TICKET_FIELD]), {"parent": True})
        self.assertTrue(router.observe("grok", {"tool_name": "spawn_subagent"})["observed"])

    def test_only_stateless_timer_can_run_locally_after_child_authentication(self):
        from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope
        snapshot = capture_subagent_scope(self.scope, "child", provider="grok")
        persist_subagent_scope(self.root, snapshot["childChatId"], snapshot)
        router = NativeMCPRouter(self.scope, "grok")
        self.addCleanup(router.close)
        for tool, arguments in (("get_current_time", {}), ("wait_seconds", {"seconds": 60})):
            event = {"agent_id": "child", "tool_name": f"mcp__{SERVER}__{tool}", "tool_input": arguments, "cwd": str(self.root)}
            ticket = router.authorize("grok", event)["arguments"][TICKET_FIELD]
            self.assertEqual(router.redeem(SERVER, tool, arguments, ticket=ticket), {"parent": True})
        event = {"agent_id": "child", "tool_name": f"mcp__{SERVER}__get_conversation_scope", "tool_input": {}, "cwd": str(self.root)}
        ticket = router.authorize("grok", event)["arguments"][TICKET_FIELD]
        result = router.redeem(SERVER, "get_conversation_scope", {}, ticket=ticket)["result"]
        self.assertEqual(result["chatId"], snapshot["childChatId"])
        self.assertFalse(router.parent_scope_ready)
        with self.assertRaises(ValueError):
            router.redeem(SERVER, "wait_seconds", {"seconds": 60}, ticket="forged")

    def test_foreground_child_identity_uses_exact_native_header_and_rejects_symlinks(self):
        project = re.sub(r"[^a-zA-Z0-9]", "-", str(self.root))
        runtime = self.root/"runtime"
        file = runtime/"projects"/project/"subagents"/"session"/"agent-general-purpose-call_1.jsonl"
        file.parent.mkdir(parents=True)
        row = {"sessionId": "session", "agentId": "general-purpose-call_1", "agentName": "general-purpose", "type": "user", "isSidechain": True}
        file.write_text(json.dumps(row)+"\n")
        args = ({"QWEN_RUNTIME_DIR": str(runtime)}, str(self.root), "session", "call_1", "general-purpose")
        self.assertEqual(_child_recorded_identity(*args), row["agentId"])
        file.write_text(json.dumps({**row, "sessionId": "other"})+"\n")
        self.assertIsNone(_child_recorded_identity(*args))
        target = file.with_suffix(".private")
        file.rename(target)
        file.symlink_to(target)
        self.assertIsNone(_child_recorded_identity(*args))

    def test_foreground_acp_text_and_results_stay_in_the_child_transcript(self):
        native = Mock(cwd=str(self.root))
        process = QwenACPProcess(["qwen"], str(self.root), 0, {}, process_factory=lambda *_: native)
        process.session_id = "session"
        def update(value):
            return process._translate({"method": "session/update", "params": {"sessionId": "session", "update": value}})
        result = update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Child timestamp"}, "_meta": {"parentToolCallId": "spawn"}})
        self.assertEqual(result[0]["parent_tool_use_id"], "spawn")
        self.assertEqual(process.answer, "")
        started = update({"sessionUpdate": "tool_call", "toolCallId": "clock", "status": "in_progress", "rawInput": {}, "_meta": {"parentToolCallId": "spawn", "toolName": "get_current_time"}})
        ended = update({"sessionUpdate": "tool_call_update", "toolCallId": "clock", "status": "completed", "rawOutput": {"datetime": "observed"}})
        self.assertEqual(started[0]["parent_tool_use_id"], "spawn")
        self.assertEqual(ended[0]["parent_tool_use_id"], "spawn")
        parent = update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Parent confirmation"}})
        self.assertNotIn("parent_tool_use_id", parent[0])
        self.assertEqual(process.answer, "Parent confirmation")

    def test_antigravity_definitions_cannot_drop_mcp_or_enable_grandchildren(self):
        valid = {"name": "clock", "enable_mcp_tools": True, "enable_subagent_tools": False}
        self.assertIsNone(subagent_call_boundary(self.scope, Call("define_subagent", valid, str(self.root))))
        for invalid in ({}, {**valid, "enable_mcp_tools": False}, {**valid, "enable_subagent_tools": True}):
            self.assertIn("inherit system MCP", subagent_call_boundary(self.scope, Call("define_subagent", invalid, str(self.root))))
        child = {**self.scope, "subagent_parent_chat_id": "parent"}
        self.assertIn("cannot define", subagent_call_boundary(child, Call("define_subagent", valid, str(self.root))))

    def test_incomplete_terminal_output_cannot_be_closed_by_a_positive_claim(self):
        for output in ("Sequenza non completata: manca il risultato di un tool.", "Necessito di autorizzazione per procedere."):
            with naming_scope(history=[{"id": "child", "status": "waiting", "output": output}]) as bridge:
                with self.assertRaisesRegex(ValueError, "incomplete"):
                    bridge.resolve("child", "Verified both timestamps and completed wait.")
                self.assertTrue(bridge.has_unresolved())
                bridge.read("child")
                result = bridge.resolve("child", "Il padre ha completato e verificato il lavoro in altra sede.")
                self.assertTrue(result["accepted"])

    def test_initial_assignment_cannot_mistake_parent_output_for_child_output(self):
        args = {"description": "Aspettatore e Salutatore", "prompt": "Write the date to " + self.scope["output_dir"] + "/date.txt"}
        reason = subagent_call_boundary(self.scope, Call("agent", args, str(self.root)))
        self.assertIn("No child was started", reason)
        args["prompt"] = "Write the date in your own chat; wait 60 seconds."
        self.assertIsNone(subagent_call_boundary(self.scope, Call("agent", args, str(self.root))))
