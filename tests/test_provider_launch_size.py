"""Launch files: the scope reaches every CLI's file-access hook without argv or environment space."""

import errno
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine.chat_isolation import (
    access_scope_file, chat_isolation, current_scope, path_is_readable, prepare_provider_launch,
    provider_launch_file, update_live_scope,
)
from engine.errors import EngineError

HOOK = Path(__file__).resolve().parents[1] / "engine/file_access_hook.py"


def hook_denies(scope_file, command, cwd):
    """Run the real hook process on one Claude Bash call; True when it denies."""
    event = {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(cwd)}
    result = subprocess.run([sys.executable, "-I", "-B", str(HOOK), "--provider", "claude", "--scope", str(scope_file)],
                            input=json.dumps(event), capture_output=True, text=True, timeout=30)
    if result.returncode != 0:
        raise AssertionError(result.stderr)
    return bool(result.stdout) and json.loads(result.stdout)["hookSpecificOutput"]["permissionDecision"] == "deny"


class ProviderLaunchSizeTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="YAAM-launch-test-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.home = self.root / "user"
        self.home.mkdir()
        environment = patch.dict(os.environ, {
            "HOME": str(self.home),
            "CODEX_HOME": str(self.home / ".codex"),
            "GROK_HOME": str(self.home / ".grok"),
            "CLAUDE_CONFIG_DIR": str(self.home / ".claude"),
            "YAAM_CHAT_TEMP_DIR": str(self.root / "YAAM-data/chats/own/tmp"),
        })
        environment.start()
        self.addCleanup(environment.stop)
        for identity in ("own", "tagged", "other"):
            (self.root / "YAAM-data/chats" / identity).mkdir(parents=True)
        self.own = self.root / "YAAM-data/chats/own/own.json"
        self.tagged = self.root / "YAAM-data/chats/tagged/tagged.json"
        self.other = self.root / "YAAM-data/chats/other/other.json"
        for path, content in ((self.own, "OWN"), (self.tagged, "TAGGED"),
                              (self.other, "OTHER-SECRET")):
            path.write_text(content)
        self.scope = {
            "root": str(self.root), "chat_id": "own", "read_chat_ids": ["own", "tagged"],
            "read_paths": [str(self.own), str(self.tagged)],
            "write_dirs": [str(self.root / "YAAM-data/chats/own" / base)
                           for base in ("output", "tmp", "media")],
        }

    def test_launch_files_require_a_scope(self):
        with self.assertRaisesRegex(EngineError, "scope"):
            provider_launch_file("payload", ".txt", readable=True)

    def test_launch_files_are_unique_private_and_cleaned_with_nested_scopes(self):
        with chat_isolation(self.scope):
            first = Path(provider_launch_file("FIRST", ".txt", readable=True))
            second = Path(provider_launch_file("SECOND", ".txt"))
            self.assertNotEqual(first, second)
            self.assertEqual(first.read_text(), "FIRST")
            self.assertEqual(second.read_text(), "SECOND")
            self.assertEqual(first.parent.parent, self.root / "YAAM-data/.provider-launch")
            self.assertEqual(stat.S_IMODE(first.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(first.parent.stat().st_mode), 0o700)
            for writable in self.scope["write_dirs"]:
                self.assertNotIn(Path(writable), first.parents)
            with chat_isolation(self.scope):
                nested = Path(provider_launch_file("NESTED", ".txt"))
                self.assertNotEqual(nested.parent, first.parent)
            self.assertFalse(nested.exists())
            self.assertTrue(first.exists())
        self.assertFalse(first.parent.exists())
        self.assertFalse(second.exists())

    def test_launch_files_are_cleaned_when_process_start_fails(self):
        from engine.permission_rpc import JSONLineProcess

        def fail_start(argv, **kwargs):
            raise OSError(errno.EACCES, "simulated process start failure")

        with self.assertRaisesRegex(EngineError, "Cannot start provider CLI"):
            with chat_isolation(self.scope):
                payload = Path(provider_launch_file("PAYLOAD", ".txt", readable=True))
                scope_file = Path(access_scope_file())
                with patch("engine.permission_rpc.subprocess.Popen", side_effect=fail_start):
                    with JSONLineProcess(["/usr/bin/true"], self.root):
                        self.fail("The simulated failing process must not start")
        self.assertFalse(payload.parent.exists())
        self.assertFalse(scope_file.exists())

    def test_a_scope_larger_than_arg_max_reaches_the_hook_through_its_launch_file(self):
        from engine.file_access_hook import claude_settings
        arg_max = os.sysconf("SC_ARG_MAX")
        paths = [str(self.root / "chats" / ("granted-" + str(i) + "-" + "x" * 200 + ".json"))
                 for i in range(arg_max // 150)]
        scope = {**self.scope, "read_paths": [*self.scope["read_paths"], *paths]}
        with chat_isolation(scope):
            scope_file = Path(access_scope_file())
            self.assertGreater(scope_file.stat().st_size, arg_max)
            settings = json.dumps({"hooks": claude_settings(scope_file)})
            self.assertLess(len(settings.encode()), 4096, "only the file's path travels in argv")
            argv, env = prepare_provider_launch(["claude", "--settings", settings], os.environ)
            self.assertEqual(argv, ["claude", "--settings", settings])
            self.assertTrue(hook_denies(scope_file, f"cat {self.other}", self.root))
            self.assertFalse(hook_denies(scope_file, f"cat {self.tagged}", self.root))

    def test_a_live_scope_update_reaches_the_running_hook(self):
        with chat_isolation(self.scope):
            scope_file = access_scope_file()
            self.assertTrue(hook_denies(scope_file, f"cat {self.other}", self.root))
            updated = current_scope()["derived_scope"]
            updated = {**updated, "read_paths": [*updated["read_paths"], str(self.other)],
                       "read_chat_ids": [*updated["read_chat_ids"], "other"]}
            update_live_scope(updated)
            self.assertEqual(access_scope_file(), scope_file, "the same file, rewritten")
            self.assertFalse(hook_denies(scope_file, f"cat {self.other}", self.root))
        self.assertFalse(Path(scope_file).exists())

    def test_the_model_can_neither_read_nor_change_launch_files_even_with_the_project_attached(self):
        for attachments in ([], [str(self.root)]):
            with self.subTest(attachment_dirs=attachments):
                scope = {**self.scope, "attachment_dirs": attachments}
                with chat_isolation(scope):
                    readable = Path(provider_launch_file("READABLE-PAYLOAD", ".txt", readable=True))
                    hidden = Path(provider_launch_file("HOST-ONLY-PAYLOAD", ".txt"))
                    scope_file = access_scope_file()
                    for command in (f"cat {readable}", f"cat {hidden}", f"ls {readable.parent}",
                                    f"echo changed > {scope_file}", f"echo '(allow default)' > {readable.parent}/injected.sb",
                                    f"rm {hidden}"):
                        self.assertTrue(hook_denies(scope_file, command, self.root), command)
                    self.assertFalse(path_is_readable(readable))
                self.assertFalse(readable.parent.exists())

    def test_broad_attachment_cannot_expose_another_chat_launch_files(self):
        other_scope = {
            **self.scope, "chat_id": "other", "read_chat_ids": ["other"],
            "read_paths": [str(self.other)], "attachment_dirs": [str(self.root)],
            "write_dirs": [str(self.root / "YAAM-data/chats/other" / base)
                           for base in ("output", "tmp", "media")],
        }
        with chat_isolation(self.scope):
            first_payload = Path(provider_launch_file("FIRST-CHAT-PAYLOAD", ".txt", readable=True))
            with chat_isolation(other_scope):
                self.assertFalse(path_is_readable(first_payload))
                self.assertTrue(hook_denies(access_scope_file(), f"cat {first_payload}", self.root))
            self.assertTrue(first_payload.exists())
        self.assertFalse(first_payload.exists())

    def test_relocated_launch_store_keeps_exact_reads_and_hides_aliases(self):
        from engine.live_scope import read_selected_path

        destination = self.root / "relocated-launch-store"
        destination.mkdir()
        (self.root / "YAAM-data").mkdir(exist_ok=True)
        (self.root / "YAAM-data/.provider-launch").symlink_to(destination, target_is_directory=True)
        scope = {**self.scope, "attachment_dirs": [str(self.root)]}
        with chat_isolation(scope):
            readable = Path(provider_launch_file("READABLE-PAYLOAD", ".json", readable=True))
            hidden = Path(provider_launch_file("HOST-ONLY-PAYLOAD", ".json"))
            alias = self.root / "attached-alias.json"
            alias.symlink_to(hidden)
            for target in (readable, hidden, alias):
                self.assertFalse(path_is_readable(target), str(target))
                with self.assertRaisesRegex(ValueError, "outside"):
                    read_selected_path(scope, str(target))
                self.assertTrue(hook_denies(access_scope_file(), f"cat {target}", self.root), str(target))
        self.assertFalse(readable.exists())
        self.assertFalse(hidden.exists())


if __name__ == "__main__":
    unittest.main()
