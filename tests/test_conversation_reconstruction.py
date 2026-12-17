import json
import io
import os
from contextlib import nullcontext, redirect_stdout
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from engine import runtime
from engine.chat_scope import build_chat_scope
from engine.chat_access import grant, revoke, record_created
from engine.conversation_context import prompt_with_durable_state, generated_files, owned_chats
from engine.live_chat import LiveChatSession
from engine.project_layout import chat_file, chats_dir
from engine.stream import Transcript, apply_codex_event
from engine.subagent_memory import prompt_with_subagent_summaries


class ConversationReconstructionTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory(prefix="YAAM-reconstruction-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.payload = {"conversationId": "current", "provider": "openai", "model": "configured-model",
                        "effort": "high", "sourceText": "Continue", "requestId": "r1", "cwd": str(self.root)}

    def save(self, identity, value):
        target = chat_file(self.root, identity)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps({"id": identity, **value}))

    def test_rebuilt_scope_keeps_tags_attachments_and_approved_paths(self):
        selected = self.root / "selected.txt"
        selected.write_text("selected")
        self.save("current", {"messages": [{"role": "user", "content": "Read @Blue",
            "chatTargets": [{"id": "other", "name": "Blue"}], "attachments": [{"path": str(selected)}]}]})
        self.save("other", {"messages": [{"role": "user", "content": "PRIVATE_OTHER_CONTENT"}]})
        grant(self.root, "current", [str(selected)], "write")
        scope = build_chat_scope(self.payload, self.root)
        self.assertIn("other", scope["read_chat_ids"])
        self.assertIn({"path": str(selected), "access": "write"}, scope["approved"])
        self.assertIn(str(selected), scope["attachment_paths"])
        self.assertNotIn("PRIVATE_OTHER_CONTENT", prompt_with_durable_state("Current", scope))
        revoke(self.root, "current", chat="other")
        self.assertNotIn("other", build_chat_scope(self.payload, self.root)["read_chat_ids"])

    def test_artifacts_and_created_chat_tags_survive_restart_without_contents(self):
        self.save("current", {"messages": []})
        self.save("owned", {"createdAt": "2026-01-01", "title": "Created chat", "identifier": {"custom": "Mint"},
                            "messages": [{"role": "user", "content": "OWNED_CHAT_PRIVATE_TEXT"}]})
        metadata = self.root / "YAAM-data/.chat-metadata"
        metadata.mkdir(exist_ok=True)
        (metadata / ".chat-management.json").write_text(json.dumps({"version": 1, "folders": {},
            "chats": {"owned": {"creatorChatId": "current", "createdAt": "2026-01-01"}}}))
        scope = build_chat_scope(self.payload, self.root)
        for key in ("output_dir", "temp_dir", "media_dir"):
            folder = Path(scope[key]); folder.mkdir(parents=True, exist_ok=True)
            (folder / "artifact.txt").write_text("CONTENTS_MUST_NOT_BE_IN_PROMPT")
            (folder / ".DS_Store").write_bytes(b"Finder")
        private = Path(scope["temp_dir"]) / "provider-test"
        private.mkdir(); (private / "config.json").write_text("PRIVATE")
        created = self.root / "created.txt"; created.write_text("created")
        record_created(self.root, "current", [str(created)])
        self.assertEqual(len(generated_files(scope)), 4)
        prompt = prompt_with_durable_state("Current", build_chat_scope(self.payload, self.root))
        for expected in ("@Mint", "Created chat", str(created), "artifact.txt"):
            self.assertIn(expected, prompt)
        for private_text in ("OWNED_CHAT_PRIVATE_TEXT", "CONTENTS_MUST_NOT_BE_IN_PROMPT", "config.json"):
            self.assertNotIn(private_text, prompt)
        self.assertTrue(owned_chats(scope)[0]["readable"])
        self.assertNotIn("owned", scope["read_chat_ids"], "management access is limited to the message-reading tool")

    def test_subagent_prompt_is_metadata_only(self):
        item = {"id": "child", "title": "Verifica contesto", "status": "waiting", "needsReview": True,
                "task": "SECRET_TASK", "result": "SECRET_RESULT", "activity": "SECRET_ACTIVITY",
                "failureReason": "SECRET_DIAGNOSTIC", "continuation": {"messages": [{"content": "SECRET_MESSAGE"}]}}
        prompt = prompt_with_subagent_summaries("Current", [item])
        self.assertIn("Verifica contesto", prompt)
        self.assertNotIn("SECRET_", prompt)

    def test_finished_user_turn_waits_for_the_idle_grace_period(self):
        class Transport:
            closed = threading.Event()
            def receive_message(self, timeout=0): return None
        session = LiveChatSession({**self.payload, "idleTimeoutMs": 30}, Transport(), lambda event: None, None)
        session.complete_turn({"code": 0})
        started = time.monotonic()
        self.assertIsNone(session.wait_followup())
        self.assertGreaterEqual(time.monotonic() - started, session.idle_seconds)

    def test_only_final_answer_enters_reconstructed_context(self):
        transcript = Transcript(writer=lambda text: None)
        state = {}
        for identity, phase, text in [("progress", "commentary", "INTERMEDIATE"), ("final", "final_answer", "FINAL_RESULT")]:
            apply_codex_event(transcript, {"type": "item.completed", "item": {
                "id": identity, "type": "agent_message", "phase": phase, "text": text}}, state, cwd=self.root)
            if phase == "commentary": self.assertEqual(transcript.context_answer_text(), "")
        transcript.close()
        self.assertIn("INTERMEDIATE", transcript.text())
        self.assertEqual(transcript.context_answer_text(), "FINAL_RESULT")

    def test_claude_chat_uses_ephemeral_session_and_never_saves_resume_metadata(self):
        from engine.chat_isolation import chat_isolation
        from engine.permission_clis import run_claude_interactive
        from tests.test_claude_login_renewal import Turn
        scope = build_chat_scope(self.payload, self.root)
        turn = Turn(failures=0)
        with chat_isolation(scope), redirect_stdout(io.StringIO()), \
             patch("engine.providers.resolve_binary", return_value="/fixture/claude"), \
             patch("engine.permission_clis.JSONLineProcess", side_effect=turn.factory), \
             patch("engine.mcp_inject.llm_mcp", return_value=nullcontext(([], {}))):
            result = run_claude_interactive("configured-model", "high", "Current", self.root)
        self.assertEqual(result["code"], 0)
        self.assertIn("--no-session-persistence", turn.launches[0].argv)
        self.assertNotIn("providerSession", result)
        self.assertFalse((Path(scope["temp_dir"]) / "provider-session.json").exists())

    def test_workflow_runtime_keeps_native_homes_private_without_creating_a_chat(self):
        from engine.chat_isolation import current_scope, provider_runtime_env, standalone_provider_runtime
        environment = patch.dict(os.environ, {"HOME": str(self.root)}, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        with standalone_provider_runtime():
            self.assertIsNone(current_scope())
            first = provider_runtime_env()
            for key in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME"):
                (Path(first[key]) / "fixture-history").write_text("only this call")
        with standalone_provider_runtime():
            second = provider_runtime_env()
            for key in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME"):
                self.assertNotEqual(first[key], second[key])
                self.assertFalse(Path(first[key]).exists())
                self.assertFalse((Path(second[key]) / "fixture-history").exists())

    def test_only_the_current_desktop_selection_survives_reconstruction(self):
        from engine.kb import RDP_MCP
        from engine.live_chat import merge_scope
        self.save("current", {"kb": [RDP_MCP], "messages": [
            {"role": "user", "content": "Use the desktop", "kb": [RDP_MCP]}]})
        selected = build_chat_scope({**self.payload, "currentKb": [RDP_MCP]}, self.root)
        self.assertIn(RDP_MCP, selected["mcp_servers"])
        for current in ([], [{"kind": "folder", "name": "MCP"}],
                        [{"kind": "mcp", "server": "YAAM_RDP_client_sys", "name": "status"}]):
            with self.subTest(current=current):
                removed = build_chat_scope({**self.payload, "kb": [RDP_MCP], "currentKb": current}, self.root)
                self.assertNotIn(RDP_MCP, removed["mcp_servers"])
                self.assertNotIn(RDP_MCP, merge_scope(selected, removed)["mcp_servers"])

    def test_reconstructed_kb_does_not_regrant_a_revoked_historical_file(self):
        folder = self.root / "kb"; folder.mkdir()
        selected = folder / "source.txt"; selected.write_text("private")
        ref = {"kind": "file", "name": "source", "path": str(selected)}
        self.save("current", {"messages": [{"role": "user", "content": "Read source", "kb": [ref]}]})
        revoke(self.root, "current", path=str(selected))
        scope = build_chat_scope({**self.payload, "kb": [ref], "currentKb": []}, self.root)
        self.assertNotIn(str(selected), scope["knowledge_base_paths"])
        scope = build_chat_scope({**self.payload, "kb": [ref], "currentKb": [ref]}, self.root)
        self.assertIn(str(selected), scope["knowledge_base_paths"])
