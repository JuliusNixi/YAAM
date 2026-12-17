"""Offline native-command peers; no provider login, network or stored history."""
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from contextlib import redirect_stdout

from engine.context import ContextTracker
from engine.errors import EngineError
from engine.provider_compaction import _codex, _claude, _grok, INCOMPLETE, UNSUPPORTED
from engine.provider_sessions import (save_provider_session, load_provider_session,
                                      invalidate_provider_session, try_save_provider_session)
from engine.chat_isolation import chat_isolation, provider_runtime_env


class NativePeer:
    def __init__(self, provider, outcome="completed"):
        self.provider, self.outcome = provider, outcome
        self.events, self.sent = [], []
        self.finished = False

    def factory(self, argv, cwd, timeout_ms=0, extra_env=None):
        self.argv = argv
        return self

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def finish(self):
        self.finished = True

    def receive(self):
        if not self.events:
            raise EOFError("fixture exhausted")
        return self.events.pop(0)

    def send(self, event):
        self.sent.append(event)
        if self.provider == "claude":
            if event.get("type") == "control_request":
                self.events.append({"type": "control_response", "response": {"request_id": event["request_id"], "subtype": "success"}})
            elif event.get("type") == "user":
                self.events.append({"type": "system", "subtype": "compact_boundary", "session_id": "fixture", "historical": True})
                if self.outcome == "completed":
                    self.events.append({"type": "system", "subtype": "compact_boundary", "session_id": "fixture",
                                        "uuid": "new-boundary", "compact_metadata": {"pre_tokens": 1234, "trigger": "manual"}})
                self.events.append({"type": "result", "session_id": "fixture", "is_error": self.outcome == "failed",
                                    "user_message_uuid": event["uuid"], "local_command": "compact",
                                    "result": "Not enough messages to compact." if self.outcome == "noop" else ""})
            return
        method = event.get("method")
        if method == "initialize":
            self.events.append({"id": event["id"], "result": {"agentCapabilities": {"loadSession": True}}})
        elif method == "config/read":
            self.events.append({"id": event["id"], "result": {"config": {}}})
        elif method in ("thread/resume", "session/load"):
            if self.provider == "openai":
                self.events.append({"method": "item/completed", "params": {"threadId": "fixture", "item": {"id": "old", "type": "contextCompaction"}}})
            else:
                self.events.append({"method": "x.ai/session/update", "params": {"sessionId": "fixture", "update": {"sessionUpdate": "auto_compact_completed"}}})
            self.events.append({"id": event["id"], "result": {"thread": {"id": "fixture"}}})
        elif method == "thread/compact/start":
            self.events.append({"id": event["id"], "result": {}})
            if self.outcome == "completed":
                self.events.append({"method": "item/completed", "params": {"threadId": "fixture", "item": {"id": "new", "type": "contextCompaction"}}})
            self.events.append({"method": "turn/completed", "params": {"threadId": "fixture", "turn": {"status": "completed"}}})
        elif method == "x.ai/compact_conversation":
            if self.outcome == "unsupported":
                self.events.append({"id": event["id"], "error": {"code": -32601, "message": "Unsupported"}})
            else:
                if self.outcome != "noop":
                    self.events.append({"method": "x.ai/session/update", "params": {"sessionId": "fixture", "update": {
                        "sessionUpdate": "auto_compact_" + self.outcome, "tokens_before": 1234, "tokens_after": 100}}})
                self.events.append({"id": event["id"], "result": {}})


class NativeProtocolTests(unittest.TestCase):
    def run_peer(self, provider, outcome="completed", **options):
        peer = NativePeer(provider, outcome)
        tracker = ContextTracker(provider, "chosen-model")
        tracker.session_id = "fixture"
        with patch("engine.provider_compaction.JSONLineProcess", side_effect=peer.factory):
            result = {"openai": _codex, "claude": _claude, "grok": _grok}[provider](
                "fixture-cli", {"provider": provider, "model": "chosen-model", "sessionId": "fixture"},
                "/synthetic-project", 100, {}, tracker, **options)
        return result, peer, tracker

    def test_codex_uses_native_command_on_exact_thread_without_a_model_turn(self):
        result, peer, tracker = self.run_peer("openai")
        self.assertTrue(result["compactionCompleted"])
        methods = [event.get("method") for event in peer.sent]
        self.assertNotIn("thread/start", methods)
        self.assertNotIn("turn/start", methods)
        resume = next(event["params"] for event in peer.sent if event.get("method") == "thread/resume")
        self.assertEqual(resume["threadId"], "fixture")
        self.assertEqual(resume["model"], "chosen-model")
        self.assertNotIn("developer_instructions", resume["config"])
        self.assertEqual(len(tracker.compactions), 1)
        self.assertEqual(tracker.compactions[0]["id"], "new")
        self.assertTrue(peer.finished)

    def test_codex_acknowledgement_or_old_event_is_not_completion(self):
        with self.assertRaisesRegex(EngineError, INCOMPLETE):
            self.run_peer("openai", "noop")

    def test_claude_sends_exact_command_and_ignores_historical_boundaries(self):
        result, peer, tracker = self.run_peer("claude")
        user = next(event for event in peer.sent if event.get("type") == "user")
        self.assertEqual(user["message"]["content"], "/compact")
        self.assertEqual(user["session_id"], "fixture")
        self.assertEqual(peer.argv[peer.argv.index("--resume") + 1], "fixture")
        self.assertNotIn("--no-session-persistence", peer.argv)
        self.assertEqual(len(tracker.compactions), 1)
        self.assertTrue(result["compactionCompleted"])

    def test_claude_compaction_forwards_the_typed_focus_as_one_command(self):
        _, peer, _ = self.run_peer("claude", instructions="preserve l'architettura\nand the tests")
        user = next(event for event in peer.sent if event.get("type") == "user")
        self.assertEqual(user["message"]["content"], "/compact preserve l'architettura\nand the tests")

    def test_claude_successful_noop_does_not_claim_compaction_or_zero_tokens(self):
        result, _, tracker = self.run_peer("claude", "noop")
        self.assertFalse(result["compactionCompleted"])
        self.assertEqual(result["providerNotice"], "Not enough messages to compact.")
        self.assertFalse(tracker.snapshot()["usedKnown"])

    def test_grok_uses_native_rpc_and_ignores_loaded_history(self):
        result, peer, tracker = self.run_peer("grok")
        self.assertTrue(result["compactionCompleted"])
        methods = [event.get("method") for event in peer.sent]
        self.assertEqual(methods, ["initialize", "session/load", "x.ai/compact_conversation"])
        self.assertEqual(peer.sent[-1]["params"], {"sessionId": "fixture", "userContext": None})
        self.assertEqual(len(tracker.compactions), 1)
        self.assertEqual(tracker.snapshot()["used"], 100)

    def test_grok_failure_cancel_noop_and_unsupported_never_report_completed(self):
        for outcome, error in (("failed", INCOMPLETE), ("unsupported", UNSUPPORTED)):
            with self.subTest(outcome=outcome), self.assertRaisesRegex(EngineError, error):
                self.run_peer("grok", outcome)
        self.assertTrue(self.run_peer("grok", "cancelled")[0]["cancelled"])
        self.assertFalse(self.run_peer("grok", "noop")[0]["compactionCompleted"])

    def test_grok_native_callbacks_and_result_label_the_user_command_manual(self):
        from contextlib import nullcontext
        from engine.provider_compaction import run_provider_compaction
        public = {"provider": "grok", "model": "chosen", "sessionId": "fixture"}
        peer, snapshots = NativePeer("grok"), []
        with patch("engine.provider_compaction.load_provider_session", return_value=(public, Path("/fixture"), {})), \
                patch("engine.chat_isolation.provider_session_environment", return_value=nullcontext()), \
                patch("engine.providers.resolve_binary", return_value="fixture-cli"), \
                patch("engine.provider_compaction.JSONLineProcess", side_effect=peer.factory):
            result = run_provider_compaction("grok", "chosen", Path("/fixture"), public,
                                              on_context_snapshot=snapshots.append)
        self.assertEqual(result["context"]["compactions"][0]["trigger"], "manual")
        self.assertTrue(snapshots)
        self.assertTrue(all(item["trigger"] == "manual" for snapshot in snapshots for item in snapshot.get("compactions", [])))


class NativeSessionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="native-session-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.home = self.root / "synthetic-user"
        self.home.mkdir()
        self.scope = {"root": str(self.root), "chat_id": "own", "read_paths": [],
                      "write_dirs": [str(self.root / "YAAM-data/chats/own/tmp")]}
        self.env = patch.dict(os.environ, {"HOME": str(self.home), "CODEX_HOME": str(self.home / ".codex"),
                            "GROK_HOME": str(self.home / ".grok"), "CLAUDE_CONFIG_DIR": str(self.home / ".claude"),
                            "YAAM_CHAT_TEMP_DIR": str(self.root / "host-bridge")})
        self.env.start()
        self.addCleanup(self.env.stop)
        # A YAAM chat running these tests has its own secure-store namespace.
        os.environ.pop("CLAUDE_SECURESTORAGE_CONFIG_DIR", None)

    def test_retained_exact_session_survives_cleanup_but_never_accepts_foreign_ids(self):
        with chat_isolation(self.scope):
            env = provider_runtime_env()
            source = Path(env["CODEX_HOME"])
            (source / "sessions").mkdir()
            (source / "sessions/fixture.jsonl").write_text("SYNTHETIC SESSION")
            public = save_provider_session("openai", "chosen", "fixture")
            self.assertEqual(env["CLAUDE_SECURESTORAGE_CONFIG_DIR"], str(self.home / ".claude"))
        self.assertFalse(source.exists())
        with chat_isolation(self.scope):
            _, directory, _ = load_provider_session("openai", "chosen", public)
            self.assertEqual((directory / "sessions/fixture.jsonl").read_text(), "SYNTHETIC SESSION")
            for wrong in ({**public, "sessionId": "foreign"}, {**public, "model": "different"}):
                with self.assertRaises(EngineError):
                    load_provider_session("openai", "chosen", wrong)
            invalidate_provider_session()
            with self.assertRaises(EngineError):
                load_provider_session("openai", "chosen", public)

    def test_snapshot_failure_is_auxiliary(self):
        with patch("engine.provider_sessions.save_provider_session", side_effect=OSError("fixture full")):
            self.assertIsNone(try_save_provider_session("openai", "chosen", "fixture"))

    def test_native_private_files_are_never_granted_with_chat_artifacts(self):
        from engine.chat_scope import _existing_scoped_files, _reference_allowed
        from engine.project_layout import chat_tmp_dir
        parent = chat_tmp_dir(self.root, "tagged")
        for name in ("native-provider-fixture/auth.json", "provider-fixture/codex/auth.json", "YAAM-grok-home-fixture/auth.json", "provider-session.json", "safe.txt"):
            path = parent / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("FIXTURE")
        self.assertEqual(list(_existing_scoped_files(self.root, "tagged")), [str(parent / "safe.txt")])
        self.assertFalse(_reference_allowed(parent / "native-provider-fixture/auth.json", self.root, {"tagged"}))

    def test_chat_native_route_bypasses_prompt_wrappers_and_summary_runner(self):
        from engine.chat import main
        payload = {"mode": "provider_compact", "provider": "claude", "model": "chosen", "prompt": "ignored malicious prose",
                   "providerSession": {"provider": "claude", "model": "chosen", "sessionId": "fixture"}}
        output = io.StringIO()
        with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), \
                patch("engine.provider_compaction.run_provider_compaction", return_value={"code": 0, "nativeCompaction": True}) as native, \
                patch("engine.chat.run_llm_cli") as summary, patch("engine.chat.prompt_with_chat_scope") as wrapper:
            self.assertEqual(main(), 0)
        self.assertEqual(native.call_args.args[3], payload["providerSession"])
        summary.assert_not_called()
        wrapper.assert_not_called()
        self.assertTrue(json.loads(output.getvalue().splitlines()[-1])["result"]["ok"])


if __name__ == "__main__":
    unittest.main()
