"""The chat's isolation context: its scope, its provider runtimes and what its launches receive."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from engine.chat_isolation import (
    chat_isolation, current_scope, path_is_readable, prepare_provider_launch,
    provider_runtime_directory, provider_runtime_env,
)
from engine.errors import EngineError
from engine.file_access import Policy, canonical
from engine.file_access_hook import Call, decide


class ChatIsolationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="YAAM-isolation-test-")
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name).resolve()
        self.home = self.root / "user"
        self.home.mkdir()
        self.environment = patch.dict(os.environ, {"HOME": str(self.home),
            "CODEX_HOME": str(self.home / ".codex"), "GROK_HOME": str(self.home / ".grok"),
            "CLAUDE_CONFIG_DIR": str(self.home / ".claude"),
            "YAAM_CHAT_TEMP_DIR": str(self.root / "YAAM-data/chats/own/tmp")})
        self.environment.start()
        self.addCleanup(self.environment.stop)
        # Inside a Claude session this override points at its real login.
        os.environ.pop("CLAUDE_SECURESTORAGE_CONFIG_DIR", None)
        for identity in ("own", "tagged", "other"):
            (self.root / "YAAM-data/chats" / identity).mkdir(parents=True)
        self.own = self.root / "YAAM-data/chats/own/own.json"
        self.tagged = self.root / "YAAM-data/chats/tagged/tagged.json"
        self.other = self.root / "YAAM-data/chats/other/other.json"
        self.own.write_text("OWN-CONTEXT")
        self.tagged.write_text("TAGGED-CONTEXT")
        self.other.write_text("UNAUTHORIZED-SECRET")
        self.memory = self.home / ".claude/projects/shared/memory/MEMORY.md"
        self.memory.parent.mkdir(parents=True)
        self.memory.write_text("SHARED-MEMORY-SECRET")
        self.scope = {"root": str(self.root), "chat_id": "own", "read_chat_ids": ["own", "tagged"],
                      "read_paths": [str(self.own), str(self.tagged)],
                      "write_dirs": [str(self.root / "YAAM-data/chats/own" / path) for path in ("output", "tmp", "media")]}

    def test_context_is_copied_and_resets(self):
        self.assertIsNone(current_scope())
        with chat_isolation(self.scope):
            self.scope["read_paths"].append(str(self.other))
            current_scope()["read_paths"].append(str(self.other))
            self.assertFalse(path_is_readable(self.other))
        self.assertIsNone(current_scope())
        self.assertTrue(path_is_readable(self.other))

    def test_host_reader_resolves_symlinks_and_blocks_shared_memory(self):
        alias = self.root / "picture.png"
        alias.symlink_to(self.other)
        with chat_isolation(self.scope):
            self.assertTrue(path_is_readable(self.own))
            self.assertTrue(path_is_readable(self.tagged))
            self.assertFalse(path_is_readable(alias))
            self.assertFalse(path_is_readable(self.memory))
            self.assertTrue(path_is_readable(self.root / "YAAM-data/chats/own/output/new.png"))
            self.assertFalse(path_is_readable(self.root / "YAAM-data/chats/other/output/new.png"))

    def test_replacing_a_granted_path_cannot_promote_a_new_target(self):
        with chat_isolation(self.scope):
            self.own.unlink()
            self.own.symlink_to(self.other)
            self.assertFalse(path_is_readable(self.own))
            self.assertFalse(path_is_readable(self.other))

    def test_scoped_grok_home_does_not_link_shared_sessions(self):
        from engine.mcp_inject import _write_grok_home
        import shutil
        source = self.home / ".grok"
        (source / "sessions").mkdir(parents=True)
        (source / "sessions/other.json").write_text("OTHER")
        (source / "auth.json").write_text("{}")
        with chat_isolation(self.scope):
            home = _write_grok_home(include_YAAM=False)
            self.addCleanup(lambda: shutil.rmtree(home, ignore_errors=True))
            self.assertTrue((home / "auth.json").exists())
            self.assertFalse((home / "sessions").exists())

    def test_grok_homes_keep_the_users_sandbox_profiles(self):
        # ~/.grok/sandbox.toml defines the user's own profiles, which the CLI configuration may select.
        from engine.mcp_inject import _write_grok_home
        import shutil
        source = self.home / ".grok"
        source.mkdir(parents=True, exist_ok=True)
        (source / "sandbox.toml").write_text("[profiles.mine]\n")
        with chat_isolation(self.scope):
            turn = _write_grok_home(include_YAAM=False)
            self.addCleanup(lambda: shutil.rmtree(turn, ignore_errors=True))
            runtime = Path(provider_runtime_env()["GROK_HOME"])
            for home in (turn, runtime):
                self.assertEqual((home / "sandbox.toml").resolve(), (source / "sandbox.toml").resolve(), home)

    def test_grok_turn_home_copies_the_users_hooks(self):
        # Under a sandbox profile Grok refuses a hook reached through a symbolic link.
        from engine.mcp_inject import _write_grok_home
        import shutil
        source = self.home / ".grok/hooks"
        (source / "scripts").mkdir(parents=True)
        (source / "notify.json").write_text('{"hooks": {}}')
        (source / "scripts/notify.sh").write_text("#!/bin/sh\n")
        with chat_isolation(self.scope):
            home = _write_grok_home(include_YAAM=False)
            self.addCleanup(lambda: shutil.rmtree(home, ignore_errors=True))
            hooks = home / "hooks"
            for path in (hooks, hooks / "notify.json", hooks / "scripts", hooks / "scripts/notify.sh"):
                self.assertTrue(path.exists() and not path.is_symlink(), path)
            self.assertEqual((hooks / "notify.json").read_text(), '{"hooks": {}}')
            self.assertTrue((hooks / "yaam-file-access.json").is_file())

    def test_writable_directory_cannot_alias_another_chat(self):
        path = self.root / "YAAM-data/chats/own/output"
        path.parent.mkdir(parents=True, exist_ok=True)
        destination = self.root / "YAAM-data/chats/other/output"
        destination.mkdir()
        path.symlink_to(destination, target_is_directory=True)
        with self.assertRaises(EngineError):
            with chat_isolation(self.scope):
                pass

    def test_launches_start_the_command_as_is_on_every_system(self):
        with chat_isolation(self.scope):
            for platform in ("darwin", "linux"):
                with patch("sys.platform", platform):
                    argv, env = prepare_provider_launch(["/bin/cat", str(self.own)], os.environ)
                    self.assertEqual(argv, ["/bin/cat", str(self.own)])
                    self.assertIn("CODEX_HOME", env)

    def test_runtime_state_does_not_reuse_history_or_memory(self):
        source = self.home / ".codex"
        (source / "sessions").mkdir(parents=True)
        (source / "sessions/secret.jsonl").write_text("OTHER-CHAT")
        (source / "auth.json").write_text('{"fixture":true}')
        with chat_isolation(self.scope):
            env = provider_runtime_env()
            runtime = Path(env["CODEX_HOME"])
            self.assertEqual(json.loads((runtime / "auth.json").read_text()), {"fixture": True})
            # A saved session copies these modes: other users never read the chat's state.
            self.assertEqual(runtime.stat().st_mode & 0o777, 0o700)
            # The login is the user's own file, linked: never a copy.
            self.assertTrue((runtime / "auth.json").is_symlink())
            self.assertEqual((runtime / "auth.json").resolve(), (source / "auth.json").resolve())
            self.assertFalse((runtime / "sessions").exists())
            self.assertEqual(env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"], "1")
            self.assertNotEqual(env["GROK_HOME"], str(self.home / ".grok"))
            claude_tmp = Path(env["CLAUDE_CODE_TMPDIR"])
            self.assertEqual(claude_tmp, runtime.parent / "claude-tmp")
            self.assertTrue(claude_tmp.is_dir())
            self.assertFalse(claude_tmp.is_symlink())
            self.assertEqual(claude_tmp.stat().st_mode & 0o777, 0o700)
        self.assertFalse(runtime.exists())

    def test_codex_home_stays_outside_its_tmpdir_and_commands_keep_the_chat_one(self):
        # Codex creates no apply_patch helpers when CODEX_HOME is inside TMPDIR.
        from engine.project_layout import chat_tmp_dir
        chat_tmp = chat_tmp_dir(self.root, "own").resolve()
        self.scope["write_dirs"].append(str(chat_tmp))
        codex = "/opt/codex/bin/codex"
        with chat_isolation(self.scope):
            argv, env = prepare_provider_launch([codex, "app-server", "--listen", "stdio://"], os.environ)
            own = Path(env["TMPDIR"])
            self.assertEqual(own.name, "codex-tmp")
            self.assertEqual(own.stat().st_mode & 0o777, 0o700)
            self.assertNotIn(own, [Path(env["CODEX_HOME"]), *Path(env["CODEX_HOME"]).parents])
            self.assertEqual(argv, [codex, "app-server",
                                        "-c", f"shell_environment_policy.set.TMPDIR={json.dumps(str(chat_tmp))}",
                                        "-c", f"shell_environment_policy.set.TMPPREFIX={json.dumps(str(chat_tmp / 'zsh'))}",
                                        "--listen", "stdio://"])
            argv, env = prepare_provider_launch([codex, "login", "status"], os.environ)
            self.assertEqual((argv, env["TMPDIR"]), ([codex, "login", "status"], str(chat_tmp)))
            argv, env = prepare_provider_launch(["/opt/bin/grok", "agent", "stdio"], os.environ)
            self.assertEqual((argv, env["TMPDIR"]), (["/opt/bin/grok", "agent", "stdio"], str(chat_tmp)))

    def test_kb_file_and_folder_grants_allow_reading_only_the_selected_branch(self):
        kb = self.root / "kb"
        chosen = kb / "chosen.md"
        selected = kb / "selected"
        selected.mkdir(parents=True)
        chosen.write_text("SELECTED FILE")
        nested = selected / "detail.md"
        nested.write_text("SELECTED FOLDER CONTENT")
        hidden = kb / "hidden.md"
        hidden.write_text("UNSELECTED")
        self.scope.update(knowledge_base_paths=[str(chosen)], knowledge_base_dirs=[str(selected)])
        self.scope["read_paths"].append(str(chosen))
        with chat_isolation(self.scope):
            for path in (chosen, selected, nested):
                self.assertTrue(path_is_readable(path), path)
            for path in (kb, hidden):
                self.assertFalse(path_is_readable(path), path)
            policy = Policy(current_scope())
            # + selections are read-only.
            for path in (chosen, nested, kb / "new.md"):
                self.assertFalse(policy.can_write(canonical(path)), path)
            for path in (chosen, nested, selected):
                self.assertTrue(policy.can_read(canonical(path)), path)
            for path in (hidden, kb):
                self.assertFalse(policy.can_read(canonical(path)), path)

    def test_kb_directory_scope_rejects_other_roots_and_replaced_symlinks(self):
        kb = self.root / "kb"
        selected = kb / "selected"
        hidden = kb / "hidden"
        hidden.mkdir(parents=True)
        selected.symlink_to(hidden, target_is_directory=True)
        for directory in (kb, selected, self.root / "chats", self.root.parent):
            with self.subTest(directory=directory), self.assertRaises(EngineError):
                with chat_isolation({**self.scope, "knowledge_base_dirs": [str(directory)]}):
                    pass

    def test_claude_uses_the_users_login_where_it_is(self):
        """Without a sandbox Claude reads and refreshes its login in the user's own secure store."""
        (self.home / ".claude").mkdir(parents=True, exist_ok=True)
        (self.home / ".claude/.credentials.json").write_text('{"claudeAiOauth": {"refreshToken": "single-use"}}')
        (self.home / ".claude/settings.json").write_text("{}")
        with chat_isolation(self.scope):
            argv, env = prepare_provider_launch(["claude", "-p"], os.environ)
            self.assertEqual(argv, ["claude", "-p"])
            # The login keeps the user's secure-store namespace, not the private config's.
            self.assertEqual(env["CLAUDE_SECURESTORAGE_CONFIG_DIR"], str(self.home / ".claude"))
            self.assertNotEqual(env["CLAUDE_CONFIG_DIR"], str(self.home / ".claude"))
            # A renewal consumes the refresh token: no chat keeps a copy of the login.
            private = Path(env["CLAUDE_CONFIG_DIR"])
            self.assertTrue((private / "settings.json").is_file())
            self.assertFalse((private / ".credentials.json").exists())
            # No stub of the keychain tool shadows the real one.
            self.assertEqual(env.get("PATH"), os.environ.get("PATH"))

    def test_codex_renews_the_users_own_login_through_a_link(self):
        (self.home / ".codex").mkdir(parents=True, exist_ok=True)
        login = self.home / ".codex/auth.json"
        login.write_text('{"tokens": {"refresh_token": "first"}}')
        with chat_isolation(self.scope):
            env = provider_runtime_env({})
            private = Path(env["CODEX_HOME"]) / "auth.json"
            self.assertTrue(private.is_symlink())
            self.assertEqual(private.resolve(), login.resolve())
            # Codex writes a renewal in place: the user's file receives it.
            private.write_text('{"tokens": {"refresh_token": "second"}}')
        self.assertEqual(login.read_text(), '{"tokens": {"refresh_token": "second"}}')

    def test_claude_login_store_is_the_users_own_even_inside_a_chat(self):
        from engine.chat_isolation import claude_secure_store
        # "" is Claude's default store (~/.claude and its Keychain entry).
        self.assertEqual(claude_secure_store({}), "")
        self.assertEqual(claude_secure_store({"CLAUDE_CONFIG_DIR": "/Users/u/work-claude"}), "/Users/u/work-claude")
        self.assertEqual(claude_secure_store({"CLAUDE_SECURESTORAGE_CONFIG_DIR": "",
                                              "CLAUDE_CONFIG_DIR": "/Users/u/work-claude"}), "")
        # YAAM running inside a chat inherits that chat's private home: never a store.
        nested = "/Users/u/p/YAAM-data/chats/c1/tmp/provider-k2j4/claude"
        self.assertEqual(claude_secure_store({"CLAUDE_CONFIG_DIR": nested,
                                              "CLAUDE_SECURESTORAGE_CONFIG_DIR": nested}), "")
        self.assertEqual(claude_secure_store({"CLAUDE_CONFIG_DIR": nested}), "")

    def test_claude_settings_temp_stays_inside_the_active_runtime(self):
        with chat_isolation(self.scope):
            poisoned = provider_runtime_env({"CLAUDE_CODE_TMPDIR": "/tmp"})
            private = Path(poisoned["CLAUDE_CODE_TMPDIR"])
            self.assertNotEqual(private, Path("/tmp"))
            self.assertFalse(str(private).startswith("/private/tmp"))
            self.assertTrue(private.is_relative_to(Path(poisoned["CLAUDE_CONFIG_DIR"]).parent))
            saved = private.parent.parent / "native-provider-resume"
            saved.mkdir()
            from engine.chat_isolation import provider_session_environment
            with provider_session_environment({"CLAUDE_CONFIG_DIR": str(saved), "CLAUDE_CODE_TMPDIR": "/tmp"}, saved):
                resumed = provider_runtime_env()
            self.assertEqual(Path(resumed["CLAUDE_CODE_TMPDIR"]), (saved / "claude-tmp").resolve())
            self.assertEqual(resumed["CLAUDE_CONFIG_DIR"], str(saved))

    def denial(self, command, cwd=None):
        with chat_isolation(self.scope):
            reason, _created = decide(current_scope(), Call("Bash", {"command": command}, str(cwd or self.root)))
        return reason

    def test_the_model_reads_its_own_and_the_tagged_chat_but_not_another_chat(self):
        self.assertIsNone(self.denial(f"cat {self.own} {self.tagged}"))
        alias = self.root / "alias"
        alias.symlink_to(self.other)
        for command in (f"cat {self.other}", f"cat {alias}", f"bash -c 'cat \"$1\"' bash {self.other}",
                        f"cat {self.root}/YAAM-data/chats/own/../other/other.json", f"cat {self.memory}",
                        f"ls {self.root}/chats", f"ln {self.other} {self.root}/YAAM-data/chats/own/output/hardlink"):
            self.assertIsNotNone(self.denial(command), command)

    def test_symlinked_chat_store_does_not_escape_boundary(self):
        external = self.root / "moved-chats"
        (self.root / "YAAM-data/chats").rename(external)
        (self.root / "YAAM-data/chats").symlink_to(external, target_is_directory=True)
        with self.assertRaises(EngineError), chat_isolation(self.scope):
            self.fail("A redirected chat store cannot grant writable directories")
        self.assertFalse(path_is_readable(external / "other/other.json", self.scope))

    def test_the_model_writes_only_its_own_artifacts_never_transcripts(self):
        with chat_isolation(self.scope):
            policy = Policy(current_scope())
        self.assertTrue(policy.can_write(canonical(self.root / "YAAM-data/chats/own/output/result.txt")))
        for path in (self.own, self.tagged, self.other, self.memory):
            self.assertFalse(policy.can_write(canonical(path)), path)

    def test_host_reads_follow_a_read_restricting_sandbox_selected_for_the_cli(self):
        from engine.live_scope import native_read_limit, read_selected_path
        attached = Path(tempfile.mkdtemp(prefix="YAAM-attached-")).resolve()
        self.addCleanup(lambda: __import__("shutil").rmtree(attached, ignore_errors=True))
        (attached / "doc.txt").write_text("ATTACHED-DOC")
        scope = {**self.scope, "attachment_dirs": [str(attached)]}
        self.assertEqual(native_read_limit("grok", "grok:default:strict", self.root), [str(self.root)])
        self.assertIsNone(native_read_limit("grok", "grok:default:workspace", self.root))
        self.assertEqual(native_read_limit("antigravity", "antigravity:proceed-in-sandbox", self.root), [str(self.root)])
        with chat_isolation(scope):
            self.assertEqual(read_selected_path(current_scope(), str(attached / "doc.txt"))["text"], "ATTACHED-DOC")
            with self.assertRaisesRegex(ValueError, "permission mode"):
                read_selected_path(current_scope(), str(attached / "doc.txt"), readable_roots=[str(self.root)])
            self.assertEqual(read_selected_path(current_scope(), str(self.own), readable_roots=[str(self.root)])["text"],
                             "OWN-CONTEXT")

    def test_transports_run_commands_with_the_chats_environment(self):
        from engine.permission_rpc import JSONLineProcess
        from engine.stream import run_streaming_process
        code = "import json,os\nprint(json.dumps({'tmp': os.environ.get('TMPDIR'), 'codex': os.environ.get('CODEX_HOME')}),flush=True)"
        with chat_isolation(self.scope):
            with JSONLineProcess([sys.executable, "-c", code], self.root) as process:
                # receive() waits 0.1 s at most: a loaded machine starts Python more slowly.
                seen, deadline = None, time.monotonic() + 10
                while seen is None and time.monotonic() < deadline:
                    seen = process.receive()
            streamed = run_streaming_process([sys.executable, "-c", code], self.root, 0)
            runtime = provider_runtime_directory()
        self.assertTrue(Path(seen["codex"]).is_relative_to(runtime))
        self.assertEqual(json.loads(streamed["stdout"])["codex"], seen["codex"])

    def test_scoped_appkit_initialization_preserves_gui_tool_support(self):
        if sys.platform != "darwin":
            self.skipTest("AppKit requires macOS")
        import importlib.util
        if importlib.util.find_spec("AppKit") is None:
            self.skipTest("AppKit is unavailable in this Python environment")
        from engine.providers import run_command
        with chat_isolation(self.scope):
            result = run_command([sys.executable, "-c",
                                  "import AppKit; app = AppKit.NSApplication.sharedApplication(); print('APPKIT_OK')"],
                                 self.root, timeout_ms=10000)
        self.assertEqual(result["code"], 0, result["stderr"])
        self.assertEqual(result["stdout"].strip(), "APPKIT_OK")


if __name__ == "__main__":
    unittest.main()
