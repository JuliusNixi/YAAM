"""A chat reads its own folder and writes in its output and tmp.

The model's own tool calls are checked by the file-access hook
(engine.file_access); YAAM's host tools by path_is_readable. Commands and
programs run without a sandbox: only the paths the model names are checked.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine.chat_isolation import chat_isolation, path_is_readable, prepare_provider_launch, provider_runtime_env
from engine.chat_scope import build_chat_scope
from engine.file_access import Policy, canonical
from engine.file_access_hook import Call, decide


class DefaultAccessTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="YAAM-default-")
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name).resolve()
        self.desktop = self.base / "Desktop"
        self.root = self.desktop / "project"
        self.memory = self.base / "home/.claude/projects/shared/memory.md"
        self.files = {name: self.write(path, name) for name, path in {
            "notes": self.root / "notes.txt",
            "workflow": self.root / "YAAM-data/workflow/workflow.json",
            "kb": self.root / "kb/secret.md",
            "codebase": self.root / "codebase/app.py",
            "other": self.root / "YAAM-data/chats/other/other.json",
            "other_output": self.root / "YAAM-data/chats/other/output/report.txt",
            "other_paste": self.root / "YAAM-data/.attachments/other-paste.png",
            "elsewhere": self.desktop / "elsewhere.txt",
            "outside": self.base / "Documents/private.txt",
            "memory": self.memory,
        }.items()}
        self.own = self.root / "YAAM-data/chats/own"
        self.save([])
        self.private = patch("engine.chat_isolation._private_paths", return_value=(self.memory.parent.parent,))
        self.private.start()
        self.addCleanup(self.private.stop)
        # Provider runtimes copy configuration from these homes, never the real ones.
        home = self.base / "home"
        environment = patch.dict(os.environ, {"HOME": str(home), "CODEX_HOME": str(home / ".codex"),
                                              "GROK_HOME": str(home / ".grok"), "CLAUDE_CONFIG_DIR": str(home / ".claude"),
                                              "CLAUDE_SECURESTORAGE_CONFIG_DIR": str(home / ".claude")})
        environment.start()
        self.addCleanup(environment.stop)
        # Git's configuration comes from this home too.
        for name in ("XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"):
            os.environ.pop(name, None)

    def write(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def save(self, messages):
        self.write(self.own / "own.json", json.dumps({"id": "own", "messages": messages}))

    def scope(self, text="Continue", **extra):
        return build_chat_scope({"conversationId": "own", "input": text, **extra}, self.root)

    def assert_reads(self, scope, expected):
        policy = Policy(scope)
        for name, allowed in expected.items():
            target = self.files[name] if name in self.files else name
            with self.subTest(target=str(target)):
                self.assertEqual(policy.can_read(canonical(target)), allowed, "hook")
                self.assertEqual(path_is_readable(target, scope), allowed, "host")

    def denial(self, scope, command, cwd=None):
        reason, _created = decide(scope, Call("Bash", {"command": command}, str(cwd or self.root)))
        return reason

    def test_by_default_only_the_own_chat_folder_is_readable_and_writable(self):
        scope = self.scope()
        own_output = self.write(self.own / "output/result.txt", "result")
        own_tmp = self.write(self.own / "tmp/work.txt", "work")
        self.assert_reads(scope, {self.own / "own.json": True, own_output: True, own_tmp: True,
                                  **{name: False for name in self.files}})
        policy = Policy(scope)
        for target in (own_output, own_tmp):
            self.assertTrue(policy.can_write(canonical(target)), target)
        for target in (self.own / "media/cache.png", self.own / "own.json", self.files["notes"], self.root / "new.txt",
                       self.root / "YAAM-data/new.txt", self.files["other_output"], self.desktop / "new.txt"):
            self.assertFalse(policy.can_write(canonical(target)), target)
        # Starting the CLI in the project is independent of permission to list it.
        self.assertFalse(policy.can_read(canonical(self.root)))
        self.assertIsNone(self.denial(scope, f"cd {self.root}"))
        self.assertIn("may not read", self.denial(scope, "ls ."))
        self.assertFalse(path_is_readable(self.root, scope))
        for target in (self.root / "YAAM-data", self.root / "YAAM-data/chats", self.root / "kb"):
            self.assertFalse(policy.can_read(canonical(target)), target)

    def test_a_typed_ancestor_folder_never_opens_other_chats_kb_codebase_or_memories(self):
        # ~/Desktop typed in the conversation contains the whole project.
        scope = self.scope(f"Look in {self.desktop}")
        self.assertEqual(scope["external_dirs"], [str(self.desktop)])
        self.assert_reads(scope, {"elsewhere": True, "notes": True, "workflow": True,
                                  "kb": False, "codebase": False, "other": False, "other_output": False,
                                  "other_paste": False, "outside": False, "memory": False})
        policy = Policy(scope)
        self.assertTrue(policy.can_create(canonical(self.desktop / "created.txt")))
        self.assertFalse(policy.can_write(canonical(self.files["kb"])))

    def test_attachments_and_typed_paths_grant_exactly_what_they_name(self):
        folder = self.desktop / "attached"
        deep = self.write(folder / "a/b/c/deep.txt", "deep")
        escape = folder / "escape.txt"
        escape.symlink_to(self.files["outside"])
        request = {"role": "user", "content": "Use these",
                   "attachments": [{"path": str(folder), "kind": "folder", "name": "attached"},
                                   {"path": str(self.files["elsewhere"]), "name": "elsewhere.txt"}]}
        scope = self.scope(f"Use these and {self.files['notes']} and {self.files['kb']}",
                           prompt="Current user message (JSON):\n\n" + json.dumps(request),
                           attachments=request["attachments"])
        self.assert_reads(scope, {deep: True, escape: False, "elsewhere": True, "notes": True,
                                  "kb": True, "workflow": False, "outside": False})
        policy = Policy(scope)
        self.assertTrue(policy.can_create(canonical(folder / "new.txt")))
        # Existing files change in place only after the user approves it.
        for target in (deep, self.files["elsewhere"], self.files["notes"], self.files["workflow"]):
            self.assertFalse(policy.can_modify(canonical(target)), target)

    def test_other_chats_and_kb_need_their_own_explicit_selection(self):
        tagged = self.scope("Read @Otter", chatTargets=[{"id": "other", "name": "Otter"}], chatMentionTargets=["other"])
        self.assert_reads(tagged, {"other": True, "other_output": True, "kb": False, "notes": False})
        selected = self.scope(kb=[{"kind": "file", "path": "secret.md"}])
        self.assert_reads(selected, {"kb": True, "other": False, "codebase": False})
        self.assertFalse(Policy(selected).can_write(canonical(self.files["kb"])))

    def test_a_path_written_by_the_model_grants_nothing(self):
        self.save([{"role": "assistant", "content": f"File: `{self.files['notes']}`\n[x]({self.files['outside']})"}])
        self.assert_reads(self.scope(), {"notes": False, "outside": False})

    def test_programs_run_and_only_the_paths_the_model_names_are_checked(self):
        scope = self.scope()
        for command in ("open -a Finder", "launchctl list", "git status", "npm test", "python3 -m unittest",
                        "osascript -e 'tell application \"Finder\" to get name of startup disk'",
                        f"cd {self.own}/tmp && python3 work.py > result.txt",
                        "sandbox-exec -p '(version 1)(allow default)' /usr/bin/true"):
            self.assertIsNone(self.denial(scope, command), command)
        for command in (f"cat {self.files['outside']}", f"ls {self.desktop}", f"open {self.files['outside']}",
                        f"cp {self.files['kb']} {self.own}/tmp/", f"echo x > {self.desktop}/new.txt",
                        f"python3 -c \"open('{self.files['memory']}').read()\""):
            self.assertIsNotNone(self.denial(scope, command), command)

    def test_other_applications_temporary_files_are_not_the_chats(self):
        scope = self.scope()
        other = self.write(self.base / "T/other-app/screenshot.png", "private")
        with patch("engine.file_access.USER_DATA_ROOTS", (*__import__("engine.file_access", fromlist=["x"]).USER_DATA_ROOTS,
                                                         str(self.base / "T"))):
            self.assertIn("may not read", self.denial(scope, f"cat {other}"))
            self.assertIn("may not create", self.denial(scope, f"echo x > {self.base}/T/new.txt"))
        self.assertIn("may not create", self.denial(scope, "echo x > /tmp/yaam-test-new.txt"))
        self.assertIsNone(self.denial(scope, f"mktemp -p {self.own}/tmp"))

    def git_home(self):
        """A home with ~/.gitconfig, an include, a conditional include and the global ignore files."""
        home = self.base / "home"
        return home, [
            self.write(home / ".gitconfig", "[user]\n\tname = YAAM Test\n\temail = yaam@example.com\n"
                                            "[include]\n\tpath = ~/.gitconfig.local\n"
                                            '[includeIf "gitdir:~/work/"]\n\tpath = work.inc\n'
                                            "[core]\n\texcludesFile = ~/.gitignore_global\n"),
            self.write(home / ".gitconfig.local", "[include]\n\tpath = nested.inc\n"),
            self.write(home / "nested.inc", "[yaam]\n\tincluded = yes\n"),
            self.write(home / "work.inc", "[user]\n\temail = work@example.com\n"),
            self.write(home / ".config/git/ignore", "*.log\n"),
            self.write(home / ".gitignore_global", ".DS_Store\n"),
        ]

    def test_git_runs_with_its_configuration_while_the_model_reads_it_only_with_a_grant(self):
        home, files = self.git_home()
        scope = self.scope()
        self.assertIsNone(self.denial(scope, "git config --get user.name"))
        for path in [*files, home / ".git-credentials", home / ".ssh/id_ed25519"]:
            with self.subTest(path=str(path)):
                self.assertIn("may not read", self.denial(scope, f"cat {path}"))
                self.assertFalse(path_is_readable(path, scope))

    @unittest.skipUnless(sys.platform == "darwin", "Provider launches need macOS")
    def test_a_provider_with_a_private_home_keeps_the_users_git_configuration(self):
        _home, files = self.git_home()
        private = self.own / "tmp/provider-home"
        private.mkdir(parents=True)
        with chat_isolation(self.scope()):
            _argv, env = prepare_provider_launch(["/usr/bin/true"], {**os.environ, "HOME": str(private)})
            self.assertEqual(env["GIT_CONFIG_GLOBAL"], str(files[0]))
            _argv, env = prepare_provider_launch(["/usr/bin/true"], dict(os.environ))
            self.assertNotIn("GIT_CONFIG_GLOBAL", env)

    def test_scripts_temporary_files_go_to_the_chat_tmp(self):
        with chat_isolation(self.scope()):
            env = provider_runtime_env()
            self.assertEqual(env["TMPDIR"], str(self.own / "tmp"))
            self.assertEqual(env["TMPPREFIX"], str(self.own / "tmp" / "zsh"))
        with chat_isolation(self.scope(mode="compact")):
            env = provider_runtime_env()
            self.assertTrue(Path(env["TMPDIR"]).is_relative_to(self.own / "tmp"))
            self.assertIn("provider-", env["TMPDIR"])

    def test_the_hook_process_answers_every_cli(self):
        """The script each CLI runs: an event on stdin, a denial on stdout or nothing."""
        with chat_isolation(self.scope()):
            from engine.chat_isolation import access_scope_file
            scope_file = access_scope_file()
            hook = Path(__file__).resolve().parents[1] / "engine/file_access_hook.py"
            secret, allowed = str(self.files["outside"]), str(self.own / "tmp/work.txt")
            events = {
                "claude": lambda command: {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(self.root)},
                "openai": lambda command: {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(self.root)},
                "qwen": lambda command: {"tool_name": "run_shell_command", "tool_input": {"command": command}, "cwd": str(self.root)},
                "grok": lambda command: {"toolName": "run_terminal_command", "toolInput": {"command": command}, "cwd": str(self.root)},
                "antigravity": lambda command: {"toolCall": {"name": "run_command", "args": {"CommandLine": command}},
                                                "workspacePaths": [str(self.root)]},
            }
            for provider, event in events.items():
                with self.subTest(provider=provider):
                    def run(command):
                        return subprocess.run([sys.executable, "-I", "-B", str(hook), "--provider", provider,
                                               "--scope", str(scope_file)], input=json.dumps(event(command)),
                                              capture_output=True, text=True, timeout=30, env={**os.environ})
                    denied, passed = run(f"cat {secret}"), run(f"cat {allowed}")
                    self.assertEqual((denied.returncode, passed.returncode), (0, 0), denied.stderr + passed.stderr)
                    self.assertEqual(passed.stdout, "")
                    answer = json.loads(denied.stdout)
                    reason = answer.get("reason") or answer["hookSpecificOutput"]["permissionDecisionReason"]
                    self.assertIn("may not read", reason)
                    self.assertIn("deny", json.dumps(answer))


if __name__ == "__main__":
    unittest.main()
