"""Verify live native compaction notices through the real chat adapters, offline."""
import io
import json
import os
import unittest
from collections import deque
from contextlib import nullcontext, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from engine import runtime
from engine.chat import main


class CompactionPeer:
    """Native protocol peer that checks the UI stream before completing work."""

    def __init__(self, provider, inspect_started, *, boundary_only=False):
        self.provider = provider
        self.inspect_started = inspect_started
        self.boundary_only = boundary_only
        self.events = deque()
        self.cancelled = self.timed_out = False
        self.proc = None

    def factory(self, *_args, **_kwargs):
        return self

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        pass

    def stderr_text(self):
        return ""

    def send(self, request):
        method = request.get("method")
        if self.provider == "claude":
            if request.get("type") == "control_request":
                self.events.append({"type": "control_response", "response": {
                    "subtype": "success", "request_id": request["request_id"]}})
            elif request.get("type") == "user":
                self.compact()
        elif method == "initialize":
            self.events.append({"id": request["id"], "result": {}})
        elif method == "config/read":
            self.events.append({"id": request["id"], "result": {"config": {}}})
        elif method in ("thread/start", "session/new"):
            result = {"thread": {"id": "root"}} if self.provider == "openai" else {"sessionId": "root"}
            self.events.append({"id": request["id"], "result": result})
        elif method in ("turn/start", "session/prompt"):
            if self.provider == "openai":
                self.events.append({"id": request["id"], "result": {"turn": {"id": "turn"}}})
            self.compact()

    def event(self, phase, *, child=False):
        if self.provider == "claude":
            event = {"type": "system", "session_id": "root"}
            if phase == "started":
                event.update(subtype="status", status="compacting")
            else:
                event.update(subtype="compact_boundary", uuid="compact-1",
                             compact_metadata={"trigger": "auto", "pre_tokens": 180000})
            if child:
                event["parent_tool_use_id"] = "child-task"
            return event
        if self.provider == "grok":
            return {"method": "x.ai/session/update", "params": {
                "sessionId": "child" if child else "root", "update": {
                    "sessionUpdate": "auto_compact_" + phase,
                    **({"tokens_used": 180000} if phase == "started" else {"tokens_after": 5000})}}}
        return {"method": "item/" + phase, "params": {
            "threadId": "child" if child else "root",
            "item": {"id": "compact-1", "type": "contextCompaction"}}}

    def child_finished(self):
        if self.provider == "grok":
            return {"method": "x.ai/session/update", "params": {"sessionId": "root", "update": {
                "sessionUpdate": "subagent_finished", "subagent_id": "child",
                "parent_session_id": "root", "status": "completed"}}}
        return {"method": "turn/completed", "params": {
            "threadId": "child", "turn": {"id": "child-turn", "status": "completed", "items": []}}}

    def compact(self):
        # A child's compaction must not announce a compaction of the main chat.
        self.events.extend([self.event("started", child=True), self.event("completed", child=True)])
        if self.provider != "claude":
            # Its session then ends, as real CLIs report: the chat waits for running children.
            self.events.append(self.child_finished())
            self.events.append(self.review_child)
        if not self.boundary_only:
            self.events.extend([self.event("started"), self.inspect_started])
        self.events.append(self.event("completed"))
        if self.provider == "claude":
            self.events.append({"type": "result", "is_error": False, "result": "Done"})
        elif self.provider == "grok":
            self.events.append({"id": "YAAM-prompt", "result": {"stopReason": "end_turn"}})
        else:
            self.events.extend([
                {"method": "thread/compacted", "params": {"threadId": "root", "turnId": "turn"}},
                {"method": "turn/completed", "params": {
                    "threadId": "root", "turn": {"id": "turn", "status": "completed", "items": []}}},
            ])

    def review_child(self):
        from engine.subagent_name_mcp import current_bridge
        bridge = current_bridge()
        child = bridge.find("child")
        assert child["nativeStatus"] == "completed"
        bridge.read("child")
        bridge.resolve("child", "Verified the child compaction completed independently of its parent.")
        # The peer reviewed the child inline. Consume the waiting and resolved
        # notices as well, so they do not start a second synthetic compact turn.
        bridge.poll_notifications()

    def receive(self):
        event = self.events.popleft()
        while callable(event):
            event()
            event = self.events.popleft()
        return event


class ProviderCompactionNotificationTests(unittest.TestCase):
    def tearDown(self):
        runtime.reset()

    def run_chat(self, provider, *, boundary_only=False):
        output = io.StringIO()
        inspected = []

        def inspect_started():
            emitted = [json.loads(line) for line in output.getvalue().splitlines()]
            contexts = [event["context"] for event in emitted if event["type"] == "context"]
            self.assertTrue(contexts, "the start must reach the UI before another CLI event is read")
            self.assertFalse(any(event["type"] == "result" for event in emitted))
            self.assertTrue(all(len(context["compactions"]) == 1 for context in contexts))
            self.assertTrue(all(context["compactions"][0]["status"] == "started" for context in contexts))
            inspected.append(contexts[0]["compactions"][0]["id"])

        peer = CompactionPeer(provider, inspect_started, boundary_only=boundary_only)
        payload = {"provider": provider, "model": "fixture", "prompt": "Continue the task",
                   "cwd": str(Path(__file__).resolve().parents[1]), "requestId": "live-compaction"}
        with patch.dict(os.environ, {"YAAM_CHAT_MESSAGE_URL": "", "YAAM_CHAT_MESSAGE_TOKEN": ""}), \
                patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), \
                patch("engine.providers.resolve_binary", return_value=str(Path(__file__).resolve().parent / "fixtures/fake_llm.py")), \
                patch("engine.mcp_inject.llm_mcp", side_effect=lambda *_args, **_kwargs: nullcontext(([], {}))), \
                patch("engine.permission_clis.JSONLineProcess", side_effect=peer.factory), \
                patch("engine.permission_rpc.JSONLineProcess", side_effect=peer.factory), \
                patch("engine.stream.attach_generated_media"), \
                patch("engine.provider_sessions.try_save_provider_session", return_value=None):
            self.assertEqual(main(), 0)
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        final = events[-1]["result"]
        self.assertTrue(final["ok"])
        self.assertEqual(len(final["context"]["compactions"]), 1)
        notice = final["context"]["compactions"][0]
        self.assertEqual(notice["provider"], provider)
        self.assertEqual(notice["status"], "completed")
        if boundary_only:
            self.assertEqual(inspected, [])
            self.assertTrue(all(event["context"]["compactions"][0]["status"] == "completed"
                                for event in events if event["type"] == "context"))
        else:
            self.assertEqual(inspected, [notice["id"]], "start and completion must update the same notice")

    def test_all_native_starts_reach_chat_before_compaction_completes(self):
        for provider in ("claude", "grok", "openai"):
            with self.subTest(provider=provider):
                self.run_chat(provider)

    def test_completion_only_cli_does_not_invent_an_earlier_start(self):
        for provider in ("claude", "grok", "openai"):
            with self.subTest(provider=provider):
                self.run_chat(provider, boundary_only=True)


if __name__ == "__main__":
    unittest.main()
