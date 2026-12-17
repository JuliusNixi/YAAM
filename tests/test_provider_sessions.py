"""Own-chat native session retention, using only synthetic provider homes."""
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

from engine.chat_isolation import chat_isolation, provider_runtime_env, provider_session_environment
from engine.chat_scope import build_chat_scope
from engine.errors import EngineError
from engine.provider_sessions import (
    invalidate_provider_session, load_provider_session, save_provider_session,
    try_save_provider_session,
)


class ProviderSessionTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="YAAM-provider-session-test-")
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name).resolve()
        self.root = self.directory / "project"
        self.home = self.directory / "user"
        self.root.mkdir()
        self.home.mkdir()
        environment = patch.dict(os.environ, {
            "HOME": str(self.home),
            "CODEX_HOME": str(self.home / ".codex"),
            "GROK_HOME": str(self.home / ".grok"),
            "CLAUDE_CONFIG_DIR": str(self.home / ".claude"),
            # The desktop runner supplies a system temp directory. It must not
            # make the retained session originate outside the chat boundary.
            "YAAM_CHAT_TEMP_DIR": str(self.directory / "system-temp"),
        }, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        for provider_home in (".codex", ".grok", ".claude"):
            (self.home / provider_home).mkdir()
        self.parent = self.root / "YAAM-data/chats/own/tmp"
        self.metadata = self.parent / "provider-session.json"

    def scope(self, identity="own", root=None):
        root = root or self.root
        return {"root": str(root), "chat_id": identity, "read_paths": [], "read_chat_ids": [identity],
                "output_dir": str(root / "YAAM-data/chats" / identity / "output"),
                "temp_dir": str(root / "YAAM-data/chats" / identity / "tmp"),
                "media_dir": str(root / "YAAM-data/chats" / identity / "media"),
                "write_dirs": [str(root / "YAAM-data/chats" / identity / name)
                               for name in ("output", "tmp", "media")]}

    def save(self, provider="openai", identity="native-1"):
        env = provider_runtime_env()
        key = {"openai": "CODEX_HOME", "claude": "CLAUDE_CONFIG_DIR", "grok": "GROK_HOME"}[provider]
        home = Path(env[key])
        (home / "sessions").mkdir(exist_ok=True)
        (home / "sessions" / (identity + ".jsonl")).write_text("OWN SYNTHETIC SESSION", encoding="utf-8")
        return save_provider_session(provider, "selected-model", identity, env), home

    def read_record(self):
        return json.loads(self.metadata.read_text(encoding="utf-8"))

    def test_each_provider_round_trips_after_temporary_home_is_removed(self):
        for provider, key in (("openai", "CODEX_HOME"), ("claude", "CLAUDE_CONFIG_DIR"), ("grok", "GROK_HOME")):
            with self.subTest(provider=provider):
                with chat_isolation(self.scope()):
                    public, transient = self.save(provider)
                    self.assertIn(self.parent, transient.parents)
                    self.assertEqual(set(public), {"provider", "model", "sessionId"})
                self.assertFalse(transient.exists())
                with chat_isolation(self.scope()):
                    loaded, directory, env = load_provider_session(provider, "selected-model", public)
                    self.assertEqual(loaded, public)
                    self.assertEqual(env[key], str(directory))
                    self.assertEqual((directory / "sessions/native-1.jsonl").read_text(), "OWN SYNTHETIC SESSION")
                    with provider_session_environment(env, directory):
                        self.assertEqual(provider_runtime_env()[key], str(directory))
                    self.assertNotEqual(provider_runtime_env()[key], str(directory), "native resume must not persist into normal sends")

    def test_model_provider_and_raw_session_ids_cannot_select_a_different_session(self):
        with chat_isolation(self.scope()):
            public, _ = self.save()
            attempts = [
                ("claude", "selected-model", {**public, "provider": "claude"}),
                ("openai", "another-model", {**public, "model": "another-model"}),
                ("openai", "selected-model", {**public, "sessionId": "foreign-native-session"}),
                ("openai", "selected-model", {**public, "sessionId": "../../foreign"}),
                ("openai", "selected-model", {**public, "provider": "grok"}),
            ]
            for provider, model, expected in attempts:
                with self.subTest(expected=expected), self.assertRaises(EngineError):
                    load_provider_session(provider, model, expected)
            # An extra client-controlled path is never used to locate storage.
            _, directory, _ = load_provider_session("openai", "selected-model", {**public, "directory": "/foreign"})
            self.assertEqual(directory.parent, self.parent)

    def test_other_chat_and_project_cannot_reuse_public_session_reference(self):
        with chat_isolation(self.scope()):
            public, _ = self.save()
        another_root = self.directory / "another-project"
        for scope in (self.scope("other"), self.scope(root=another_root)):
            with self.subTest(scope=scope), chat_isolation(scope), self.assertRaises(EngineError):
                load_provider_session("openai", "selected-model", public)
        with chat_isolation(self.scope()):
            original = self.read_record()
            for field, value in (("chatId", "other"), ("root", str(another_root))):
                self.metadata.write_text(json.dumps({**original, field: value}))
                with self.subTest(field=field), self.assertRaises(EngineError):
                    load_provider_session("openai", "selected-model", public)

    def test_new_session_replaces_old_home_and_invalidation_rejects_both_pointers(self):
        with chat_isolation(self.scope()):
            first, _ = self.save(identity="first")
            _, first_home, _ = load_provider_session("openai", "selected-model", first)
            second, _ = self.save(identity="second")
            _, second_home, _ = load_provider_session("openai", "selected-model", second)
            self.assertFalse(first_home.exists())
            with self.assertRaises(EngineError):
                load_provider_session("openai", "selected-model", first)
            invalidate_provider_session()
            self.assertFalse(self.metadata.exists())
            self.assertFalse(second_home.exists())
            for public in (first, second):
                with self.assertRaises(EngineError):
                    load_provider_session("openai", "selected-model", public)

    def test_failed_ordinary_request_invalidates_the_previous_native_session(self):
        from engine.chat import main
        with chat_isolation(self.scope()):
            public, _ = self.save()
        payload = {"conversationId": "own", "cwd": str(self.root), "provider": "openai",
                   "model": "selected-model", "prompt": "Current user request"}
        output = io.StringIO()
        with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), \
                patch("engine.chat.signal.signal"), \
                patch("engine.chat.build_chat_scope", return_value=self.scope()), \
                patch("engine.chat.run_llm_cli", side_effect=EngineError("fixture provider failure")):
            main()
        result = json.loads(output.getvalue().splitlines()[-1])["result"]
        self.assertFalse(result["ok"])
        self.assertEqual(result["errorKey"], "fixture provider failure")
        with chat_isolation(self.scope()), self.assertRaises(EngineError):
            load_provider_session("openai", "selected-model", public)

    def test_malformed_metadata_and_unsafe_directory_names_fail_closed(self):
        with chat_isolation(self.scope()):
            public, _ = self.save()
            original = self.read_record()
            cases = ["not json", "[]", "null", json.dumps({}),
                     *[json.dumps({**original, "directory": value})
                       for value in ("../outside", "/absolute", "native-provider-missing", 12)]]
            for content in cases:
                with self.subTest(content=content):
                    self.metadata.write_text(content)
                    with self.assertRaises(EngineError):
                        load_provider_session("openai", "selected-model", public)

    def test_symlink_metadata_and_saved_home_never_follow_or_delete_foreign_target(self):
        with chat_isolation(self.scope()):
            public, _ = self.save()
            original = self.read_record()
            external_record = self.directory / "external-record.json"
            external_record.write_text(json.dumps(original))
            self.metadata.unlink()
            self.metadata.symlink_to(external_record)
            with self.assertRaises(EngineError):
                load_provider_session("openai", "selected-model", public)
            invalidate_provider_session()
            self.assertEqual(json.loads(external_record.read_text()), original)
            foreign_home = self.directory / "foreign-home"
            foreign_home.mkdir()
            marker = foreign_home / "keep.txt"
            marker.write_text("FOREIGN SYNTHETIC SESSION")
            alias = self.parent / "native-provider-link"
            alias.symlink_to(foreign_home, target_is_directory=True)
            self.metadata.write_text(json.dumps({**original, "directory": alias.name}))
            with self.assertRaises(EngineError):
                load_provider_session("openai", "selected-model", public)
            invalidate_provider_session()
            self.assertEqual(marker.read_text(), "FOREIGN SYNTHETIC SESSION")

    def test_saving_rejects_global_home_and_copy_failure_preserves_valid_checkpoint(self):
        with chat_isolation(self.scope()):
            public, _ = self.save()
            original = self.read_record()
            with patch("engine.chat_isolation.provider_runtime_env", return_value={"CODEX_HOME": str(self.home / ".codex")}):
                with self.assertRaises(EngineError):
                    save_provider_session("openai", "selected-model", "global")
            before = set(self.parent.glob("native-provider-*"))
            with patch("engine.provider_sessions.shutil.copytree", side_effect=OSError("fixture disk failure")):
                self.assertIsNone(try_save_provider_session("openai", "selected-model", "new"))
            self.assertEqual(self.read_record(), original)
            self.assertEqual(set(self.parent.glob("native-provider-*")), before)
            self.assertEqual(load_provider_session("openai", "selected-model", public)[0], public)

    def test_default_and_custom_claude_auth_namespace_survive_isolation_and_resume(self):
        for configured, secure_override, expected in (
            (None, None, ""), (str(self.home / ".claude"), None, str(self.home / ".claude")),
            (str(self.home / ".claude"), "", ""),
            (str(self.home / ".claude"), "/synthetic-secure-namespace", "/synthetic-secure-namespace"),
        ):
            with self.subTest(configured=configured, override=secure_override), patch.dict(os.environ):
                for key, value in (("CLAUDE_CONFIG_DIR", configured), ("CLAUDE_SECURESTORAGE_CONFIG_DIR", secure_override)):
                    if value is None:
                        os.environ.pop(key, None)
                    else:
                        os.environ[key] = value
                with chat_isolation(self.scope()):
                    env = provider_runtime_env()
                    self.assertEqual(env["CLAUDE_SECURESTORAGE_CONFIG_DIR"], expected)
                    self.assertNotEqual(env["CLAUDE_CONFIG_DIR"], configured)
                    public, _ = self.save("claude")
                    self.assertEqual(load_provider_session("claude", "selected-model", public)[2]["CLAUDE_SECURESTORAGE_CONFIG_DIR"], expected)

    def set_generation(self, value="archive-deletion-1"):
        self.parent.mkdir(parents=True, exist_ok=True)
        (self.parent / "provider-session-generation").write_text(value, encoding="utf-8")

    def test_archive_deletion_blocks_snapshot_from_an_older_live_runtime(self):
        for provider in ("openai", "claude", "grok"):
            with self.subTest(provider=provider), chat_isolation(self.scope()):
                environment = provider_runtime_env()
                before = environment["YAAM_PROVIDER_SESSION_GENERATION"]
                self.set_generation(before + "deleted")
                public, runtime = self.save(provider)
                self.assertIsNone(public)
                self.assertTrue(runtime.is_dir(), "the active provider's working home must remain intact")
                self.assertFalse(self.metadata.exists())
                self.assertFalse(list(self.parent.glob("native-provider-*")))

    def test_archive_deletion_during_snapshot_copy_discards_the_partial_cache(self):
        original = shutil.copytree

        def deleting_copy(*args, **kwargs):
            result = original(*args, **kwargs)
            self.set_generation()
            return result

        with chat_isolation(self.scope()), patch("engine.provider_sessions.shutil.copytree", side_effect=deleting_copy):
            self.assertIsNone(self.save()[0])
            self.assertFalse(self.metadata.exists())
            self.assertFalse(list(self.parent.glob("native-provider-*")))

    def test_archive_deletion_during_metadata_publication_discards_the_stale_cache(self):
        original = os.replace

        def deleting_replace(source, target):
            result = original(source, target)
            if Path(target) == self.metadata:
                self.set_generation()
            return result

        with chat_isolation(self.scope()), patch("engine.provider_sessions.os.replace", side_effect=deleting_replace):
            self.assertIsNone(self.save()[0])
            self.assertFalse(self.metadata.exists())
            self.assertFalse(list(self.parent.glob("native-provider-*")))

    def test_new_runtime_can_save_after_deletion_and_old_checkpoint_cannot_resume(self):
        with chat_isolation(self.scope()):
            old, _ = self.save()
            self.set_generation()
            with self.assertRaises(EngineError):
                load_provider_session("openai", "selected-model", old)
        with chat_isolation(self.scope()):
            current, _ = self.save(identity="new-after-deletion")
            self.assertEqual(self.read_record()["generation"], "archive-deletion-1")
            self.assertEqual(load_provider_session("openai", "selected-model", current)[0], current)

    def test_prompt_prepared_before_deletion_cannot_snapshot_a_runtime_created_after_it(self):
        chats = self.root / "chats"
        chats.mkdir()
        (chats / "own.json").write_text(json.dumps({"id": "own", "messages": [],
            "subagentDeletionVersion": "archive-deletion-1"}))
        self.set_generation()
        stale_payload = {"conversationId": "own", "subagentDeletionVersion": "", "input": "Already prepared"}
        stale_scope = build_chat_scope(stale_payload, self.root)
        with chat_isolation(stale_scope):
            self.assertIsNone(self.save()[0])
            self.assertFalse(self.metadata.exists())
        fresh_scope = build_chat_scope({**stale_payload, "subagentDeletionVersion": "archive-deletion-1"}, self.root)
        with chat_isolation(fresh_scope):
            self.assertIsNotNone(self.save()[0])

    def test_generation_marker_cannot_follow_a_symlink(self):
        self.parent.mkdir(parents=True)
        external = self.directory / "unrelated-marker"
        external.write_text("foreign-generation")
        (self.parent / "provider-session-generation").symlink_to(external)
        with chat_isolation(self.scope()), self.assertRaises(EngineError):
            provider_runtime_env()
        self.assertEqual(external.read_text(), "foreign-generation")

    def test_explicit_chat_tag_shares_artifacts_without_provider_state_even_if_linked(self):
        contact = {"id": "other", "name": "Delfino", "identifierLabel": "Delfino"}
        paths = []
        for relative in ("native-provider-retained/auth.json", "provider-live/claude/session.jsonl",
                         "YAAM-grok-home-current/auth.json", "provider-session.json"):
            path = self.root / "YAAM-data/chats/other/tmp" / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("SYNTHETIC PRIVATE STATE")
            paths.append(path)
        artifact = self.root / "YAAM-data/chats/other/tmp/nested/table.csv"
        artifact.parent.mkdir(parents=True)
        artifact.write_text("public,artifact")
        chats = self.root / "chats"
        chats.mkdir()
        (chats / "own.json").write_text(json.dumps({"id": "own", "messages": []}))
        (chats / "other.json").write_text(json.dumps({"id": "other", "messages": [
            {"role": "user", "content": "Attached", "attachments": [{"path": str(path)} for path in paths]},
            {"role": "assistant", "content": "\n".join(f"[file]({path})" for path in paths)},
        ]}))
        scope = build_chat_scope({"conversationId": "own", "input": "Read @Delfino",
                                  "chatTargets": [contact], "chatMentionTargets": ["other"]}, self.root)
        self.assertIn(str(artifact), scope["read_paths"])
        for path in paths:
            self.assertNotIn(str(path), scope["read_paths"])


if __name__ == "__main__":
    unittest.main()
