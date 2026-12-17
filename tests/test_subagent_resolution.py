"""Verified task resolution is scoped, explicit, and separate from native outcome."""
import asyncio
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from contextlib import redirect_stdout
from datetime import datetime
from unittest.mock import patch

from engine.subagent_memory import subagent_summaries
from engine.subagent_name_mcp import (
    HINT, TOKEN_ENV, URL_ENV, NameBridge, _bridge_request, naming_scope,
)
from engine.subagents import SubagentHub
from tests.mcp_inject_util import declare_no_sources


RESOLVED = "Parent fixed the parser and verified the regression test."


def unfinished(ident="past-child", status="running", **extra):
    return {"id": ident, "title": "Verificare il parser", "status": status,
            "taskSummary": "Verify parser edge cases", **extra}


class SubagentResolutionTests(unittest.TestCase):
    def test_historical_review_and_resolution_never_recreate_creation_grants(self):
        from engine.chat_scope import build_chat_scope
        from engine.project_layout import chat_file
        from engine.subagent_scope import capture_subagent_scope, snapshot_path, load_subagent_scope
        for stored in ("missing", "moved", "malformed", "valid"):
            with self.subTest(stored=stored), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                parent = chat_file(root, "parent")
                parent.parent.mkdir(parents=True)
                parent.write_text(json.dumps({"id": "parent", "messages": []}))
                birth = build_chat_scope({"conversationId": "parent"}, root)
                snapshot = capture_subagent_scope(birth, "past-child", model="birth-model")
                target = snapshot_path(root, snapshot["childChatId"])
                target.parent.mkdir(parents=True)
                if stored == "moved":
                    snapshot["scope"]["root"] = str(root / "old-location")
                if stored != "missing":
                    target.write_text("{invalid" if stored == "malformed" else json.dumps(snapshot))
                before = target.read_bytes() if target.exists() else None
                later = root / "later.txt"
                later.write_text("Later parent attachment")
                scope = build_chat_scope({"conversationId": "parent", "attachments": [{"path": str(later)}]}, root)
                record = unfinished(status="failed", nativeStatus="failed", failureReason="Original crash")
                with naming_scope(history=[record], scope=scope, config={"model": "today-model"}) as bridge:
                    self.assertEqual(bridge.poll_notifications()[0]["status"], "failed")
                    self.assertEqual(bridge.poll_notifications(), [])
                    bridge.read("past-child")
                    self.assertTrue(bridge.resolve("past-child", RESOLVED)["accepted"])
                    self.assertFalse(bridge.has_unresolved())
                    summary = bridge.summaries()["summaries"][0]
                    self.assertNotIn("needsReview", summary)
                    self.assertEqual(summary["failureReason"], "Original crash")
                    self.assertEqual(summary["nativeStatus"], "failed")
                self.assertEqual(target.read_bytes() if target.exists() else None, before)
                loaded = load_subagent_scope(root, snapshot["childChatId"])
                if stored == "valid":
                    self.assertEqual(loaded["model"], "birth-model")
                    self.assertNotIn(str(later), json.dumps(loaded))
                else:
                    self.assertIsNone(loaded)

    def test_native_reappearance_requires_the_original_historical_snapshot(self):
        from engine.chat_scope import build_chat_scope
        from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope, native_child_scope
        for stored in (False, True):
            with self.subTest(stored=stored), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                scope = build_chat_scope({"conversationId": "parent"}, root)
                snapshot = capture_subagent_scope(scope, "past-child", model="birth-model")
                if stored:
                    persist_subagent_scope(root, snapshot["childChatId"], snapshot)
                with naming_scope(history=[unfinished(status="failed")], scope=scope) as bridge:
                    hub = SubagentHub()
                    child = hub.spawn("past-child", "Agent", {"prompt": "Continue original assignment"})
                    if not stored:
                        with self.assertRaisesRegex(ValueError, "no valid creation snapshot"):
                            bridge.observe(child.snapshot(), session=child)
                        with self.assertRaises(ValueError):
                            native_child_scope(scope, {"agent_id": child.id})
                    else:
                        self.assertEqual(child.creation_snapshot["model"], "birth-model")
                    hub.stop(child.id)

    def test_saved_task_is_resolved_with_event_and_original_evidence_intact(self):
        events = []
        original = unfinished(status="failed", failureReason="Provider stopped unexpectedly",
                              output="Native output", aliases=["/root/parser"])
        with naming_scope(history=[original], on_resolution=events.append) as bridge:
            bridge.read("past-child")
            result = bridge.resolve("past-child", RESOLVED)
            self.assertTrue(result["accepted"])
            self.assertEqual(result["status"], "completed")
            self.assertEqual(result["resolution"]["previousStatus"], "failed")
            self.assertEqual(result["resolution"]["source"], "llm")
            self.assertIsNotNone(datetime.fromisoformat(result["resolution"]["resolvedAt"]).tzinfo)
            self.assertEqual(events, [{"id": "past-child", **result["resolution"]}])
            saved = bridge.history[0]
            self.assertEqual(saved["output"], "Native output")
            self.assertEqual(saved["failureReason"], "Provider stopped unexpectedly")
            summary = bridge.summaries()["summaries"][0]
            self.assertEqual(summary["resolution"]["summary"], RESOLVED)
            self.assertEqual(summary["failureReason"], "Provider stopped unexpectedly")
            self.assertNotIn("needsReview", summary)
            self.assertEqual(original["status"], "failed", "Do not mutate original execution evidence in place")

    def test_resolution_is_idempotent_and_preserves_first_native_status(self):
        with naming_scope(history=[unfinished(status="blocked")]) as bridge:
            bridge.read("past-child")
            first = bridge.resolve("past-child", RESOLVED)
            second = bridge.resolve("past-child", RESOLVED)
            self.assertEqual(first, second)
            bridge.read("past-child")
            changed = bridge.resolve("past-child", RESOLVED + " An additional fixture passes.")
            self.assertEqual(changed["resolution"]["previousStatus"], "blocked")
            self.assertEqual(len(bridge.history), 1)

    def test_unique_alias_resolves_canonical_id_but_ambiguous_alias_is_rejected(self):
        records = [unfinished("child-one", aliases=["/root/review"]),
                   unfinished("child-two", aliases=["/root/review", "unique-call"])]
        with naming_scope(history=records) as bridge:
            with self.assertRaisesRegex(ValueError, "ambiguous"):
                bridge.resolve("/root/review", RESOLVED)
            bridge.read("unique-call")
            self.assertEqual(bridge.resolve("unique-call", RESOLVED)["agentId"], "child-two")
            self.assertEqual(bridge.history[0]["status"], "running")
            bridge.read("child-one")
            self.assertEqual(bridge.resolve("child-one", RESOLVED)["agentId"], "child-one")

    def test_unknown_id_or_title_report_cannot_create_a_completed_ghost(self):
        with naming_scope(history=[unfinished()]) as bridge:
            bridge.report("unknown-child", "Verificare il riassunto")
            for ident in ("unknown-child", "other-chat-child", "past-child-typo"):
                with self.subTest(ident=ident), self.assertRaisesRegex(ValueError, "Unknown"):
                    bridge.resolve(ident, RESOLVED)
            self.assertEqual(len(bridge.history), 1)
            self.assertEqual(bridge.history[0]["status"], "running")

    def test_parent_root_id_and_all_its_aliases_are_rejected(self):
        records = [unfinished("parent-uuid"), unfinished("parent-uuid", aliases=["/root"]),
                   unfinished("actual-child", aliases=["/root/root"])]
        with naming_scope(history=records) as bridge:
            for ident in ("/root", "parent-uuid"):
                with self.subTest(ident=ident), self.assertRaises(ValueError):
                    bridge.resolve(ident, RESOLVED)
            bridge.read("/root/root")
            self.assertTrue(bridge.resolve("/root/root", RESOLVED)["accepted"])

    def test_invalid_id_or_missing_evidence_does_not_change_state(self):
        with naming_scope(history=[unfinished()]) as bridge:
            for ident in (None, "", " ", 42, "x\ny", "x" * 201):
                with self.subTest(ident=ident), self.assertRaises(ValueError):
                    bridge.resolve(ident, RESOLVED)
            for summary in (None, "", " \n ", 42, "x" * 5001,
                            "```python\nnot a result\n```",
                            "<<<YAAM_THINK>>>\nprivate reasoning\n<<<END_YAAM_THINK>>>"):
                with self.subTest(summary=summary), self.assertRaises(ValueError):
                    bridge.resolve("past-child", summary)
            self.assertEqual(bridge.history[0]["status"], "running")

    def test_resolution_authentication_cannot_cross_chat_bridge(self):
        with naming_scope(history=[unfinished()]) as first:
            second = NameBridge(history=[unfinished("other-chat-child")])
            try:
                env = first.spec()["env"]
                with self.assertRaises(OSError):
                    _bridge_request(env[URL_ENV], second.token,
                                    {"agent_id": "past-child", "result_summary": RESOLVED}, "/resolve")
                with self.assertRaises(OSError):
                    _bridge_request(env[URL_ENV], env[TOKEN_ENV],
                                    {"agent_id": "other-chat-child", "result_summary": RESOLVED}, "/resolve")
                self.assertEqual(first.history[0]["status"], "running")
                self.assertEqual(second.history[0]["status"], "running")
            finally:
                second.close()

    def test_live_resolution_keeps_native_state_and_late_failure_diagnostics(self):
        events = []
        with naming_scope(on_resolution=events.append) as bridge:
            snapshots = []
            hub = SubagentHub(snapshots.append)
            child = hub.spawn("live-child", "Agent", {"prompt": "Verify parser edge cases"})
            child.transcript.answer("Initial observation")
            with self.assertRaisesRegex(ValueError, "Stop or finish"):
                bridge.resolve("live-child", RESOLVED)
            hub.stop("live-child")
            bridge.read("live-child")
            bridge.resolve("live-child", RESOLVED)
            self.assertEqual(child.status, "waiting", "MCP must not fabricate a native completion")
            self.assertEqual(child.snapshot()["status"], "completed")
            self.assertEqual(events[0]["id"], child.id)
            hub.complete(child.id, failed=True, error="Native session timed out after the task was resolved")
            last = child.snapshot()
            self.assertEqual(child.status, "failed")
            self.assertEqual(last["status"], "completed")
            self.assertIn("timed out", last["failureReason"])
            self.assertEqual(last["resolution"]["summary"], RESOLVED)
            self.assertEqual(snapshots[-1]["resolution"], last["resolution"])
            remembered = bridge.summaries()["summaries"][0]
            self.assertIn("timed out", remembered["failureReason"])
            self.assertEqual(subagent_summaries([remembered]), [remembered])

    def test_new_native_assignment_clears_resolution_and_requires_review_again(self):
        with naming_scope() as bridge:
            hub = SubagentHub(lambda _event: None)
            child = hub.native_activity({"agentThreadId": "native-child", "agentPath": "/root/review",
                                         "kind": "started", "prompt": "Review parser"})
            hub.complete(child.id, failed=True, error="Provider stopped")
            bridge.read(child.id)
            bridge.resolve(child.id, RESOLVED)
            hub.native_activity({"agentThreadId": child.id, "agentPath": "/root/review", "kind": "interacted"})
            self.assertEqual(child.status, "running")
            self.assertIsNone(child.snapshot()["resolution"])
            summary = bridge.summaries()["summaries"][0]
            self.assertEqual(summary["status"], "running")
            self.assertTrue(summary["needsReview"])
            self.assertNotIn("resolution", summary)

    def test_resolution_and_review_survive_json_and_summary_roundtrips(self):
        with naming_scope(history=[unfinished(status="paused")]) as bridge:
            bridge.read("past-child")
            bridge.resolve("past-child", RESOLVED)
            stored = json.loads(json.dumps(bridge.history))
        with naming_scope(history=subagent_summaries(stored)) as reopened:
            summary = reopened.summaries()["summaries"][0]
            self.assertEqual(summary["status"], "completed")
            self.assertEqual(summary["resolution"]["summary"], RESOLVED)
            self.assertNotIn("needsReview", summary)

    def test_system_directive_requires_checking_evidence_and_unresolved_work(self):
        for text in ("At each turn", "needsReview", "If unresolved", "If resolved",
                     "resolve_subagent", "stop or finish redundant work", "does not stop a CLI",
                     "exactly the number the user requested", "Subagente", "empty wait",
                     "leave no child active", "finish every assigned step yourself"):
            with self.subTest(text=text):
                self.assertIn(text, HINT)

    def test_real_stdio_exposes_schema_and_applies_scoped_resolution(self):
        async def exercise(spec):
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
            async with stdio_client(StdioServerParameters(command=spec["command"], args=spec["args"], env=spec["env"])) as (read, write):
                async with ClientSession(read, write) as client:
                    initialized = await client.initialize()
                    self.assertIn("resolve_subagent", initialized.instructions)
                    tools = {tool.name: tool for tool in (await client.list_tools()).tools}
                    tool = tools["resolve_subagent"]
                    self.assertEqual(set(tool.input_schema["required"]), {"agent_id", "result_summary"})
                    self.assertFalse(tool.annotations.read_only_hint)
                    self.assertTrue(tool.annotations.idempotent_hint)
                    before = await client.call_tool("get_subagent_summaries", {})
                    self.assertTrue(before.structured_content["summaries"][0]["needsReview"])
                    cases = json.loads((Path(__file__).parent / "fixtures/subagent-resolution-cases.json").read_text())
                    for summary in (case["summary"] for case in cases if not case["allowed"]):
                        denied = await client.call_tool("resolve_subagent", {"agent_id": "past-child", "result_summary": summary})
                        self.assertTrue(denied.is_error)
                        still_pending = await client.call_tool("get_subagent_summaries", {})
                        self.assertEqual(still_pending.structured_content, before.structured_content)
                    await client.call_tool("read_subagent", {"agent_id": "past-child"})
                    result = await client.call_tool("resolve_subagent", {"agent_id": "past-child", "result_summary": RESOLVED})
                    self.assertFalse(result.is_error)
                    self.assertEqual(result.structured_content["agentId"], "past-child")
                    invalid = await client.call_tool("resolve_subagent", {"agent_id": "unknown-child", "result_summary": RESOLVED})
                    self.assertTrue(invalid.is_error)
                    empty = await client.call_tool("resolve_subagent", {"agent_id": "past-child", "result_summary": ""})
                    self.assertTrue(empty.is_error)
                    after = await client.call_tool("get_subagent_summaries", {})
                    self.assertEqual(after.structured_content["summaries"][0]["resolution"]["summary"], RESOLVED)
        events = []
        with naming_scope(history=[unfinished()], on_resolution=events.append) as bridge:
            asyncio.run(exercise(bridge.spec()))
            self.assertEqual(len(events), 1)

    def test_chat_transport_emits_resolution_for_all_three_providers(self):
        from engine import runtime
        from engine.chat import main
        from engine.subagent_name_mcp import _current
        for provider in ("claude", "grok", "openai"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as folder:
                payload = {"provider": provider, "conversationId": "test-chat", "cwd": folder,
                           "prompt": "Resolve the pending parser task", "subagentSummaries": [unfinished()]}
                def invoke(*args, **_kwargs):
                    self.assertEqual(args[0], provider)
                    self.assertIn("needsReview", args[3])
                    _current.get().read("past-child")
                    _current.get().resolve("past-child", RESOLVED)
                    declare_no_sources()
                    return {"code": 0, "stdout": "", "output": "", "stderr": ""}
                runtime.reset()
                output = io.StringIO()
                with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), \
                        patch.dict(os.environ, {"YAAM_CHAT_MESSAGE_URL": "", "YAAM_CHAT_MESSAGE_TOKEN": ""}), \
                        patch("engine.chat.run_llm_cli", side_effect=invoke):
                    self.assertEqual(main(), 0)
                events = [json.loads(line) for line in output.getvalue().splitlines()]
                resolution = [event["resolution"] for event in events if event.get("type") == "subagent_resolution"]
                self.assertEqual(len(resolution), 1)
                self.assertEqual(resolution[0]["id"], "past-child")
                self.assertEqual(resolution[0]["summary"], RESOLVED)


if __name__ == "__main__":
    unittest.main()
