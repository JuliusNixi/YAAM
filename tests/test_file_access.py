"""The model's own file access: the rules, the shell analysis and the hook of every CLI."""
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine import chat_access
from engine.file_access import Policy, canonical
from engine.file_access_hook import Call, answer, decide, main, operations, parse
from engine.shell_access import analyze


class Project:
    """A project with two chats, kb and codebase, and a home with a granted folder."""

    def __init__(self, test):
        temporary = tempfile.TemporaryDirectory(prefix="YAAM-access-")
        test.addCleanup(temporary.cleanup)
        base = Path(temporary.name).resolve()
        self.home = base / "home"
        self.root = base / "home/Desktop/project"
        self.chat = self.root / "YAAM-data/chats/c1"
        self.other = self.root / "YAAM-data/chats/c2"
        self.granted = self.home / "Desktop/X"
        self.downloads = self.home / "Downloads"
        for folder in (self.chat / "output", self.chat / "tmp", self.chat / "media", self.other / "output",
                       self.root / "kb", self.root / "codebase", self.granted / "sub", self.downloads):
            folder.mkdir(parents=True, exist_ok=True)
        (self.chat / "c1.json").write_text(json.dumps({"id": "c1", "messages": []}))
        (self.other / "c2.json").write_text("{}")
        (self.root / "kb/a.md").write_text("kb")
        (self.granted / "a.txt").write_text("a")
        (self.downloads / "s.txt").write_text("secret")
        (self.granted / "dl").symlink_to(self.downloads)
        home = patch.dict(os.environ, {"HOME": str(self.home)})
        home.start()
        test.addCleanup(home.stop)
        self.env = {"HOME": str(self.home)}

    def scope(self, **extra):
        write = [str(self.chat / name) for name in ("output", "tmp", "media")]
        scope = {"root": str(self.root), "chat_id": "c1", "read_chat_ids": ["c1"],
                 "read_paths": [str(self.chat / "c1.json")], "attachment_paths": [],
                 "attachment_dirs": [str(self.granted)], "external_files": [], "external_dirs": [],
                 "external_read_dirs": [], "knowledge_base_paths": [], "knowledge_base_dirs": [],
                 "write_dirs": write, "output_dir": write[0], "temp_dir": write[1], "media_dir": write[2],
                 "granted_at": {str(self.granted): 1.0}}
        scope.update(extra)
        return scope


class PolicyTests(unittest.TestCase):
    def setUp(self):
        self.project = Project(self)
        self.policy = Policy(chat_access.effective_scope(self.project.scope()))

    def test_reads_require_grants_including_system_locations(self):
        p = self.project
        for path in (p.chat / "c1.json", p.chat / "tmp/x", p.granted / "a.txt", p.granted / "sub"):
            self.assertTrue(self.policy.can_read(canonical(path)), path)
        for path in (Path("/etc/hosts"), Path("/usr/bin/env"), p.downloads / "s.txt", p.other / "c2.json", p.root / "kb/a.md", p.root / "codebase",
                     p.home, p.root / "YAAM-data/.provider-launch/x.json", Path("/tmp/other-app"),
                     p.granted / "dl/s.txt"):
            self.assertFalse(self.policy.can_read(canonical(path)), path)

    def test_the_same_file_under_another_spelling_stays_private(self):
        downloads = str(self.project.downloads / "s.txt")
        self.assertFalse(self.policy.can_read(canonical(downloads.upper())))
        self.assertFalse(self.policy.can_read(canonical("/System/Volumes/Data" + downloads)))

    def test_a_granted_folder_takes_new_files_but_keeps_its_files_unchanged(self):
        p = self.project
        self.assertTrue(self.policy.can_create(canonical(p.granted / "new.txt")))
        self.assertFalse(self.policy.can_modify(canonical(p.granted / "a.txt")))
        self.assertFalse(self.policy.can_delete(canonical(p.granted / "a.txt")))
        self.assertTrue(self.policy.can_move(canonical(p.granted / "a.txt"), canonical(p.granted / "sub/a.txt")),
                        "a file keeps its name between folders the chat may add to")
        self.assertFalse(self.policy.can_move(canonical(p.granted / "a.txt"), canonical(p.granted / "b.txt")),
                         "renaming needs consent")
        self.assertFalse(self.policy.can_move(canonical(p.granted / "a.txt"), canonical(p.downloads / "a.txt")),
                         "moving out of the granted folders needs consent")
        self.assertFalse(self.policy.can_create(canonical(p.downloads / "new.txt")))
        self.assertFalse(self.policy.can_create(canonical("/tmp/new.txt")))

    def test_archive_writes_are_confined_to_own_output_and_tmp(self):
        p = self.project
        (p.chat / "tmp/w.txt").write_text("w")
        target = canonical(p.chat / "tmp/w.txt")
        self.assertTrue(self.policy.can_modify(target))
        self.assertTrue(self.policy.can_delete(target))
        media = p.chat / "media"
        policy = Policy(p.scope(approved=[{"path": str(media), "access": "delete"}]), [str(media)])
        self.assertFalse(policy.can_create(canonical(media / "new")))
        self.assertFalse(policy.can_move(target, canonical(media / "new")))
        self.assertFalse(policy.can_move(canonical(media / "old"), canonical(p.chat / "output/old")))
        self.assertTrue(policy.can_move(target, canonical(p.chat / "output/renamed")))
        self.assertFalse(self.policy.can_delete(canonical(p.chat / "tmp")), "not the folder itself")
        for protected in (p.chat / "c1.json", p.chat / "access.json", p.chat / "access-created.txt"):
            self.assertFalse(self.policy.can_write(canonical(protected)), protected)

    def test_generation_authority_is_private_even_with_explicit_project_grants(self):
        from engine.chat_isolation import path_is_readable
        from engine.live_scope import read_selected_path
        p = self.project
        scope = p.scope(read_chat_ids=["c1", "c2"],
                        approved=[{"path": str(p.root), "access": "delete"}])
        policy = Policy(scope)
        for folder in (p.chat, p.other):
            for name in ("native-child-generations.json", ".subagent-checkpoint.tmp", "subagent-index.json"):
                target = folder / name
                target.write_text('{"phase":"pending"}')
                with self.subTest(path=str(target)):
                    self.assertFalse(policy.can_read(canonical(target)))
                    self.assertFalse(policy.can_modify(canonical(target)))
                    self.assertFalse(policy.can_delete(canonical(target)))
                    self.assertFalse(policy.can_create(canonical(target)))
                    self.assertFalse(path_is_readable(target, scope))
                    with self.assertRaises(ValueError):
                        read_selected_path(scope, str(target))
        # The reserved names do not make ordinary output files host metadata.
        output = p.chat / "output/native-child-generations.json"
        self.assertTrue(policy.can_create(canonical(output)))
        self.assertTrue(policy.can_read(canonical(output)))

        scratch = p.chat / "tmp"
        self.assertTrue(policy.can_read_tree(canonical(scratch)))
        (scratch / ".subagent-sqlite-backup.tmp").mkdir()
        self.assertFalse(policy.can_read_tree(canonical(scratch)))
        self.assertFalse(policy.can_read_tree(canonical(p.other)))

        granted = p.granted / "subagent-index.json"
        granted.touch()
        self.assertTrue(policy.can_read(canonical(granted)))
        self.assertTrue(policy.can_create(canonical(p.granted / "permission-needed.json")))

    def test_native_control_receipts_cannot_be_forged_or_read_through_grants(self):
        from engine.chat_isolation import path_is_readable
        from engine.live_scope import read_selected_path
        p = self.project
        scope = p.scope(attachment_dirs=[str(p.root)],
                        approved=[{"path": str(p.root), "access": "delete"}])
        policy = Policy(scope)
        for home in (p.chat / "tmp/provider-outer/provider-antigravity-native",
                     p.chat / "tmp/native-provider-saved"):
            for relative in ("lifecycle.py", "lifecycle.jsonl", "native-stops/child.json",
                             "native-stops/child.tmp-123", "yaam-tui/receipts.jsonl",
                             "yaam-tui/checkpoint.json"):
                target = home / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text('{"fullyIdle":true}')
                with self.subTest(path=str(target)):
                    for check in (policy.can_read, policy.can_modify, policy.can_create, policy.can_delete):
                        self.assertFalse(check(canonical(target)))
                    self.assertFalse(path_is_readable(target, scope))
                    with self.assertRaises(ValueError):
                        read_selected_path(scope, str(target))
            for relative in ("native-stops", "yaam-tui"):
                self.assertFalse(policy.can_read(canonical(home / relative)))
                self.assertFalse(policy.can_delete(canonical(home / relative)))
            artifact = home / "tool-results/ordinary.txt"
            self.assertTrue(policy.can_read(canonical(artifact)))
            self.assertTrue(policy.can_create(canonical(artifact)))
        for relative in ("lifecycle.jsonl", "yaam-tui/checkpoint.json"):
            ordinary = p.chat / "output" / relative
            self.assertTrue(policy.can_read(canonical(ordinary)))
            self.assertTrue(policy.can_create(canonical(ordinary)))

    def test_approved_requests_widen_exactly_what_the_user_approved(self):
        p = self.project
        scope = self.project.scope(approved=[{"path": str(p.downloads), "access": "read"},
                                             {"path": str(p.granted / "a.txt"), "access": "write"},
                                             {"path": str(p.granted / "sub"), "access": "delete"}])
        policy = Policy(scope)
        self.assertTrue(policy.can_read(canonical(p.downloads / "s.txt")))
        self.assertFalse(policy.can_create(canonical(p.downloads / "n.txt")))
        self.assertTrue(policy.can_modify(canonical(p.granted / "a.txt")))
        self.assertFalse(policy.can_delete(canonical(p.granted / "a.txt")))
        self.assertTrue(policy.can_delete(canonical(p.granted / "sub")))

    def test_files_the_model_created_are_its_own(self):
        p = self.project
        (p.granted / "mine.txt").write_text("m")
        policy = Policy(self.project.scope(), created=[canonical(p.granted / "mine.txt")])
        self.assertTrue(policy.can_modify(canonical(p.granted / "mine.txt")))
        self.assertFalse(policy.can_delete(canonical(p.granted / "mine.txt")))
        self.assertFalse(policy.can_move(canonical(p.granted / "mine.txt"), canonical(p.granted / "renamed.txt")))
        self.assertFalse(policy.can_move(canonical(p.granted / "mine.txt"), canonical(p.granted / "MINE.txt")))
        result = canonical(p.chat / "output/report.txt")
        self.assertFalse(policy.can_delete(result))
        self.assertFalse(policy.can_move(result, canonical(p.chat / "output/new.txt")))
        self.assertTrue(policy.can_move(result, canonical(p.granted / "report.txt")))
        approved = Policy(p.scope(approved=[{"path": result, "access": "delete"}]))
        self.assertTrue(approved.can_delete(result))
        self.assertTrue(approved.can_move(result, canonical(p.chat / "output/new.txt")))

    def test_the_logins_of_the_clis_stay_out_of_reach(self):
        p = self.project
        runtime = p.chat / "tmp/provider-abc123"
        logins = ["grok/auth.json", "qwen/oauth_creds.json", "claude/.credentials.json", "codex/auth.json",
                  "grok/auth.json.lock"]
        for relative in logins:
            target = runtime / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("{}")
        saved = p.chat / "native-provider-k2/auth.json"
        saved.parent.mkdir()
        saved.write_text("{}")
        for target in [*(runtime / relative for relative in logins), saved]:
            path = canonical(target)
            with self.subTest(path=path):
                self.assertFalse(self.policy.can_read(path))
                self.assertFalse(self.policy.can_write(path))
                self.assertFalse(self.policy.can_delete(path))
        # The rest of the runtime stays the chat's own, and so does a result that shares a name.
        session = runtime / "claude/projects/p/session.jsonl"
        session.parent.mkdir(parents=True)
        session.write_text("{}")
        self.assertTrue(self.policy.can_read(canonical(session)))
        self.assertTrue(self.policy.can_write(canonical(p.chat / "output/auth.json")))

    def test_the_clis_private_settings_and_hooks_stay_out_of_reach(self):
        # Copies of the user's settings (API keys included) and the files that install YAAM's hook.
        p = self.project
        private = ["tmp/provider-abc/provider-qwen-x/settings.json", "tmp/provider-abc/codex/config.toml",
                   "tmp/provider-abc/codex/hooks.json", "tmp/provider-abc/provider-antigravity-y/.gemini/config/hooks.json",
                   "tmp/YAAM-grok-home-z/config.toml", "tmp/YAAM-grok-home-z/hooks/yaam-file-access.json",
                   "native-provider-k/claude/settings.json"]
        for relative in private:
            (p.chat / relative).parent.mkdir(parents=True, exist_ok=True)
            (p.chat / relative).write_text("{}")
        for relative in private:
            path = canonical(p.chat / relative)
            with self.subTest(path=relative):
                self.assertFalse(self.policy.can_read(path))
                self.assertFalse(self.policy.can_write(path))
                self.assertFalse(self.policy.can_delete(path))
        self.assertFalse(self.policy.can_read(canonical(p.chat / "tmp/YAAM-grok-home-z/hooks")))
        self.assertFalse(self.policy.can_create(canonical(p.chat / "tmp/YAAM-grok-home-z/hooks/more.json")))
        # The homes stay in place, while the CLI's other files remain readable.
        for home in ("tmp/provider-abc", "tmp/provider-abc/codex", "tmp/YAAM-grok-home-z"):
            self.assertFalse(self.policy.can_delete(canonical(p.chat / home)), home)
        result = p.chat / "tmp/provider-abc/claude-tmp/tasks/t.output"
        result.parent.mkdir(parents=True)
        result.write_text("output")
        self.assertTrue(self.policy.can_read(canonical(result)))
        # A settings file of the model's own work stays its own.
        (p.chat / "tmp/settings.json").write_text("{}")
        self.assertTrue(self.policy.can_write(canonical(p.chat / "tmp/settings.json")))
        self.assertTrue(self.policy.can_delete(canonical(p.chat / "tmp/settings.json")))

    def test_the_projects_cli_settings_never_change(self):
        # The CLIs read them from their working folder: they could turn YAAM's hook off.
        p = self.project
        (p.root / ".claude").mkdir()
        (p.root / ".claude/settings.json").write_text("{}")
        policy = Policy(p.scope(attachment_dirs=[str(p.root)], approved=[{"path": str(p.root), "access": "delete"}]))
        for name in (".claude/settings.json", ".claude/settings.local.json", ".codex/hooks.json", ".mcp.json"):
            self.assertFalse(policy.can_write(canonical(p.root / name)), name)
        self.assertFalse(policy.can_delete(canonical(p.root / ".claude")))
        self.assertTrue(policy.can_read(canonical(p.root / ".claude/settings.json")))
        self.assertTrue(policy.can_create(canonical(p.root / "notes.txt")))

    def test_a_broad_grant_never_opens_the_project_stores(self):
        p = self.project
        policy = Policy(self.project.scope(attachment_dirs=[str(p.home / "Desktop")]))
        self.assertTrue(policy.can_read(canonical(p.granted / "a.txt")))
        for path in (p.other / "c2.json", p.root / "kb/a.md", p.root / "codebase"):
            self.assertFalse(policy.can_read(canonical(path)), path)
            self.assertFalse(policy.can_create(canonical(path / "x" if path.is_dir() else path.with_name("new"))))


class ShellAnalysisTests(unittest.TestCase):
    def ops(self, command, cwd="/work"):
        return analyze(command, cwd, env={"HOME": "/Users/u"})

    def test_the_users_examples(self):
        self.assertEqual(self.ops("cd ~/Desktop/YAAM"), [("cd", "/Users/u/Desktop/YAAM")])
        self.assertEqual(self.ops("ls ~/Downloads"), [("read", "/Users/u/Downloads")])
        self.assertEqual(self.ops("python3 ~/Desktop/YAAM/xxx"), [("read", "/Users/u/Desktop/YAAM/xxx")])
        self.assertEqual(self.ops('echo "banana" > ~/Desktop/YAAM/test.py'), [("write", "/Users/u/Desktop/YAAM/test.py")])

    def test_sequences_pipes_redirections_and_cd(self):
        self.assertEqual(self.ops("cd /a && cat ./x | grep y > out.txt 2>/dev/null; ls"),
                         [("cd", "/a"), ("read", "/a/x"), ("write", "/a/out.txt"), ("write", "/dev/null"),
                          ("read", "/a")])
        self.assertEqual(self.ops("(cd /a; ls) && ls"), [("cd", "/a"), ("read", "/a"), ("read", "/work")])

    def test_nested_code_is_read_too(self):
        self.assertIn(("read", "/Users/u/.ssh/id_rsa"), self.ops('bash -c "cat ~/.ssh/id_rsa"'))
        self.assertIn(("read", "/Users/u/.zshrc"), self.ops("diff <(cat ~/.zshrc) /etc/hosts"))
        self.assertIn(("read", "/Users/u/x"), self.ops("echo $(cat ~/x)"))
        self.assertIn(("read", "/Users/u/Downloads/My File.txt"),
                      self.ops("python3 -c \"print(open('/Users/u/Downloads/My File.txt').read())\""))
        self.assertIn(("read", "/Users/u/Downloads"), self.ops("d=~/Downloads; ls $d"))

    def test_programs_with_their_own_argument_rules(self):
        self.assertEqual(self.ops("mv a.txt sub/"), [("move", "/work/a.txt", "/work/sub/a.txt")])
        self.assertEqual(self.ops("cp -r src dest"), [("copy", "/work/src", "/work/dest")])
        self.assertEqual(self.ops("rm -rf build"), [("delete", "/work/build")])
        self.assertEqual(self.ops("sed -i 's/a/b/' f.py"), [("modify", "/work/f.py")])
        self.assertEqual(self.ops("grep -rn pattern"), [("read", "/work")])
        self.assertEqual(self.ops("find . -name '*.pyc' -delete"), [("read", "/work"), ("delete", "/work")])
        self.assertEqual(self.ops("curl -o /tmp/f https://example.com/a/b"), [("write", "/tmp/f")])
        self.assertEqual(self.ops("git -C /repo status"), [("read", "/repo")])
        self.assertEqual(self.ops("tar -xzf a.tgz -C out"), [("read", "/work/a.tgz"), ("write", "/work/out/extracted")])

    def test_words_that_are_not_files(self):
        self.assertEqual(self.ops("git log origin/main && npm test && python3 -m http.server 8000"), [])
        self.assertEqual(self.ops("echo /Users/u/Downloads is private"), [])
        self.assertEqual(self.ops("cat <<'EOF' > note.txt\n/Users/u/secret\nEOF"), [("write", "/work/note.txt")])
        # Patterns, settings and names that do not exist read nothing.
        self.assertEqual(self.ops("grep -n -A 3 'def main' missing.py && awk -F ',' '{print $1}' data.csv"), [])

    def test_o_is_an_output_only_where_it_names_one(self):
        self.assertEqual(self.ops("ps -o pid,ppid,etime,command -p 123"), [])
        self.assertEqual(self.ops("ssh -o StrictHostKeyChecking=no host uptime && mount -o ro"), [])
        self.assertEqual(self.ops("aws s3 ls --output json"), [])
        self.assertEqual(self.ops("sort -o sorted.txt ./data.txt"),
                         [("write", "/work/sorted.txt"), ("read", "/work/data.txt")])
        self.assertEqual(self.ops("gcc -o app ./main.c"), [("write", "/work/app"), ("read", "/work/main.c")])
        self.assertEqual(self.ops("somecli --output report.pdf"), [("write", "/work/report.pdf")])
        # A switch: the next word is what the program reads.
        self.assertEqual(self.ops("grep -o secret /Users/u/Downloads/s.txt"), [("read", "/Users/u/Downloads/s.txt")])
        self.assertEqual(self.ops("od -o /etc/hosts"), [("read", "/etc/hosts")])
        self.assertEqual(self.ops("rsync -a --exclude .venv --exclude-from ./skip src/ /backup/"),
                         [("read", "/work/skip"), ("read", "/work/src"), ("write", "/backup")])
        self.assertEqual(self.ops("docker run -v ~/Downloads:/data:ro -v ./src:/app image"),
                         [("read", "/Users/u/Downloads"), ("read", "/work/src")])

    def test_links_and_file_urls_name_what_they_open(self):
        self.assertEqual(self.ops("ln -s ~/Downloads/s.txt /work/link"),
                         [("read", "/Users/u/Downloads/s.txt"), ("write", "/work/link")])
        self.assertEqual(self.ops("ln -s ../secret /work/sub/link"),
                         [("read", "/work/secret"), ("write", "/work/sub/link")])
        self.assertEqual(self.ops("ln ~/Downloads/s.txt copy"),
                         [("read", "/Users/u/Downloads/s.txt"), ("write", "/work/copy")])
        self.assertEqual(self.ops("curl -s file:///Users/u/Downloads/s.txt"), [("read", "/Users/u/Downloads/s.txt")])
        self.assertEqual(self.ops("open 'file:///Users/u/My%20File.txt'"), [("read", "/Users/u/My File.txt")])
        self.assertIn(("read", "/Users/u/x"),
                      self.ops("python3 -c \"import urllib.request as u; u.urlopen('file:///Users/u/x')\""))


class HookTests(unittest.TestCase):
    def setUp(self):
        self.project = Project(self)
        self.scope = self.project.scope()

    def decide(self, tool, arguments, cwd=None):
        return decide(self.scope, Call(tool, arguments, cwd or str(self.project.root)), env=self.project.env)

    def test_each_cli_format_reaches_the_same_tool_call(self):
        command = {"command": "ls ~/Downloads"}
        events = {
            "claude": {"tool_name": "Bash", "tool_input": command, "cwd": "/w"},
            "openai": {"tool_name": "Bash", "tool_input": command, "cwd": "/w"},
            "qwen": {"tool_name": "run_shell_command", "tool_input": command, "cwd": "/w"},
            "grok": {"toolName": "run_terminal_command", "toolInput": command, "cwd": "/w"},
            "antigravity": {"toolCall": {"name": "run_command", "args": {"CommandLine": "ls ~/Downloads"}},
                            "workspacePaths": ["/w"]},
        }
        for provider, event in events.items():
            call = parse(provider, event)
            self.assertEqual(call.cwd, "/w", provider)
            self.assertIn(("read", str(self.project.downloads)), operations(call, self.project.env), provider)

    def test_agy_edit_file_checks_the_file_path_and_preserves_literal_target_text(self):
        granted = str(self.project.granted / "a.txt")
        denied = str(self.project.downloads / "s.txt")
        for path, target in ((granted, denied), (denied, granted)):
            args = {"Path": path, "Target": target, "Replacement": "updated"}
            native = parse("antigravity", {"toolCall": {"name": "edit_file", "args": args}})
            self.assertEqual(operations(native), [("modify", path)])

    def test_denials_use_each_cli_answer_and_nothing_approves(self):
        self.assertIsNone(answer("claude", None))
        self.assertEqual(answer("grok", "no"), {"decision": "deny", "reason": "no"})
        self.assertEqual(answer("antigravity", "no"), {"decision": "deny", "reason": "no"})
        for provider in ("claude", "openai", "qwen"):
            self.assertEqual(answer(provider, "no")["hookSpecificOutput"]["permissionDecision"], "deny")

    def test_file_tools_of_every_cli(self):
        p = self.project
        denied = str(p.downloads / "s.txt")
        for tool, arguments in (("Read", {"file_path": denied}), ("read_file", {"target_file": denied}),
                                ("read_file", {"file_path": denied}), ("view_file", {"AbsolutePath": denied}),
                                ("view_image", {"path": denied}), ("list_dir", {"target_directory": str(p.downloads)}),
                                ("mcp__YAAM__YAAM_to_pdf", {"source": denied, "path": str(p.chat / "output/x.pdf")}),
                                ("YAAM__YAAM_to_pdf", {"source": denied, "path": str(p.chat / "output/x.pdf")})):
            reason, _ = self.decide(tool, arguments)
            self.assertIsNotNone(reason, tool)
            self.assertIn("request_file_access", reason)
        existing = str(p.granted / "a.txt")
        for tool, arguments in (("Edit", {"file_path": existing, "old_string": "a", "new_string": "b"}),
                                ("search_replace", {"file_path": existing}), ("edit", {"file_path": existing}),
                                ("replace_file_content", {"TargetFile": existing}),
                                ("Write", {"file_path": existing, "content": "x"})):
            reason, _ = self.decide(tool, arguments)
            self.assertIn("in place", reason or "", tool)
        reason, created = self.decide("write_to_file", {"TargetFile": str(p.granted / "new.txt"), "CodeContent": "n"})
        self.assertIsNone(reason)
        self.assertEqual(created, [canonical(p.granted / "new.txt")])

    def test_yaam_system_tools_check_their_paths_on_the_host(self):
        from engine.file_access_hook import _HOST_SERVERS
        from engine.mcp_inject import SYSTEM_SERVERS
        self.assertEqual(set(_HOST_SERVERS), {name.lower() for name in SYSTEM_SERVERS} | {"yaam_chat_messages", "yaam_rdp_client"})
        denied = str(self.project.downloads / "s.txt")
        for tool in ("mcp__YAAM_conversation_isolation_sys__request_file_access",
                     "YAAM_conversation_isolation_sys__request_file_access",
                     "YAAM_conversation_isolation_sys · request_file_access"):
            self.assertEqual(self.decide(tool, {"paths": [denied], "access": "read"}), (None, []), tool)
        for tool, arguments in (("mcp__YAAM_file_preview_chat_sys__show_file", {"path": denied}),
                                ("mcp__YAAM_conversation_isolation_sys__read_authorized_file", {"path": denied})):
            self.assertEqual(self.decide(tool, arguments), (None, []), tool)
        # Another server's tool with the same arguments is still checked here.
        reason, _ = self.decide("mcp__other__read_file", {"path": denied})
        self.assertIn("may not read", reason)

    def test_mcp_wrappers_are_checked_as_the_tool_they_call(self):
        p = self.project
        denied = str(p.downloads / "s.txt")
        # Antigravity's call_mcp_tool, with its arguments as an object or as JSON text.
        self.assertEqual(self.decide("call_mcp_tool", {"ServerName": "YAAM_conversation_isolation_sys",
                                                       "ToolName": "request_file_access",
                                                       "Arguments": {"paths": [denied]}}), (None, []))
        for arguments in ({"source": denied}, json.dumps({"source": denied})):
            reason, _ = self.decide("call_mcp_tool", {"ServerName": "YAAM", "ToolName": "YAAM_to_pdf",
                                                      "Arguments": arguments, "toolAction": "Converting"})
            self.assertIn("may not read", reason)
        # Grok's use_tool: its hook names the tool use_tool calls, with use_tool's arguments.
        for outer in ("use_tool", "YAAM_conversation_isolation_sys__request_file_access"):
            self.assertEqual(self.decide(outer, {"tool_name": "YAAM_conversation_isolation_sys__request_file_access",
                                                 "tool_input": {"paths": [denied]}}), (None, []))
        for outer in ("use_tool", "YAAM__YAAM_to_pdf"):
            reason, _ = self.decide(outer, {"tool_name": "YAAM__YAAM_to_pdf",
                                            "tool_input": {"source": denied, "path": str(p.chat / "output/x.pdf")}})
            self.assertIn("may not read", reason)
        # The JSON file it reads the call from: checked, then read for the call it holds.
        reason, _ = self.decide("use_tool", {"tool_name": "other__lookup", "tool_input_file": denied})
        self.assertIn("may not read", reason)
        request = p.chat / "tmp/call.json"
        request.write_text(json.dumps({"tool_name": "other__read_file", "tool_input": {"path": denied}}))
        reason, _ = self.decide("use_tool", {"file": str(request)})
        self.assertIn("may not read", reason)
        request.write_text(json.dumps({"tool_name": "other__read_file",
                                       "tool_input": {"path": str(p.granted / "a.txt")}}))
        self.assertEqual(self.decide("use_tool", {"file": str(request)}), (None, []))

    def test_codex_patches_add_change_delete_and_move(self):
        p = self.project
        patch_text = ("*** Begin Patch\n*** Add File: new.txt\n+x\n*** Update File: a.txt\n*** Move to: b.txt\n"
                      "@@\n-a\n+b\n*** End Patch\n")
        self.assertEqual(operations(Call("apply_patch", {"command": patch_text}, str(p.granted))),
                         [("write", str(p.granted / "new.txt")), ("modify", str(p.granted / "a.txt")),
                          ("move", str(p.granted / "a.txt"), str(p.granted / "b.txt"))])
        reason, _ = self.decide("apply_patch", {"command": patch_text}, str(p.granted))
        self.assertIn("in place", reason)

    def test_the_hook_process_records_what_the_model_creates(self):
        p = self.project
        scope_file = p.chat / "tmp/scope.json"
        scope_file.write_text(json.dumps(chat_access.effective_scope(self.scope)))
        event = {"tool_name": "Bash", "tool_input": {"command": f"mkdir {p.granted}/built && touch {p.granted}/built/x"},
                 "cwd": str(p.root)}
        with patch("sys.stdin", io.StringIO(json.dumps(event))), patch("sys.stdout", new_callable=io.StringIO) as out:
            self.assertEqual(main(["--provider", "claude", "--scope", str(scope_file)]), 0)
        self.assertEqual(out.getvalue(), "", "an allowed call gets no answer, so the CLI decides as usual")
        self.assertIn(canonical(p.granted / "built"), chat_access.load_created(p.root, "c1"))
        reason, _ = self.decide("Bash", {"command": f"rm -rf {p.granted}/built"})
        self.assertIn("consent", reason)

    def test_a_broken_check_denies_instead_of_letting_the_call_through(self):
        with patch("sys.stdin", io.StringIO("{}")), patch("sys.stdout", new_callable=io.StringIO) as out:
            main(["--provider", "grok", "--scope", "/nonexistent/scope.json"])
        self.assertEqual(json.loads(out.getvalue())["decision"], "deny")


class ChatAccessTests(unittest.TestCase):
    def setUp(self):
        self.project = Project(self)

    def test_a_removal_voids_an_earlier_grant_until_the_user_grants_it_again(self):
        p = self.project
        scope = p.scope(granted_at={str(p.granted): chat_access.timestamp("2026-01-01T00:00:00Z")})
        chat_access.revoke(p.root, "c1", path=str(p.granted))
        self.assertEqual(chat_access.effective_scope(scope)["attachment_dirs"], [])
        again = p.scope(granted_at={str(p.granted): chat_access.timestamp("2099-01-01T00:00:00Z")})
        self.assertEqual(chat_access.effective_scope(again)["attachment_dirs"], [str(p.granted)])

    def test_approvals_persist_and_can_be_removed(self):
        p = self.project
        [record] = chat_access.grant(p.root, "c1", [str(p.downloads)], "read", "a config file")
        scope = chat_access.effective_scope(p.scope())
        self.assertEqual(scope["approved"], [{"path": str(p.downloads), "access": "read"}])
        self.assertEqual(chat_access.effective_scope(scope)["approved"], scope["approved"], "idempotent")
        chat_access.revoke(p.root, "c1", grant_id=record["id"])
        self.assertEqual(chat_access.effective_scope(scope)["approved"], [])

    def test_the_access_list_shows_every_grant_of_the_chat(self):
        p = self.project
        messages = [{"role": "user", "content": f"look at {p.downloads}", "sentAt": "2026-09-01T10:00:00Z",
                     "attachments": [{"name": "X", "path": str(p.granted), "kind": "folder"}]}]
        (p.chat / "c1.json").write_text(json.dumps({"id": "c1", "messages": messages}))
        chat_access.grant(p.root, "c1", [str(p.home / "notes.txt")], "write", "notes")
        entries = chat_access.list_grants(p.root, "c1")
        kinds = {(entry.get("source"), entry.get("path")) for entry in entries}
        self.assertIn(("attachment", str(p.granted)), kinds)
        self.assertIn(("typed", str(p.downloads)), kinds)
        self.assertIn(("request", str(p.home / "notes.txt")), kinds)
        chat_access.revoke(p.root, "c1", path=str(p.downloads))
        self.assertNotIn(("typed", str(p.downloads)), {(e.get("source"), e.get("path"))
                                                        for e in chat_access.list_grants(p.root, "c1")})

    def test_the_access_list_leaves_out_what_a_removal_would_not_change(self):
        p = self.project
        messages = [{"role": "user", "sentAt": "2026-09-01T10:00:00Z",
                     "content": f"see {p.chat / 'output/report.txt'}, /usr/bin/python3, {p.granted} and {p.downloads}",
                     "attachments": [{"name": "X", "path": str(p.granted), "kind": "folder"}]}]
        (p.chat / "output/report.txt").write_text("r")
        (p.chat / "c1.json").write_text(json.dumps({"id": "c1", "messages": messages}))
        entries = chat_access.list_grants(p.root, "c1")
        self.assertEqual({(entry["path"], entry["source"], entry["access"]) for entry in entries},
                         {(str(p.downloads), "typed", "create"), (str(p.granted), "attachment", "create"),
                          (canonical("/usr/bin/python3"), "typed", "read")})
        self.assertEqual(len(entries), 3, entries)

    def test_the_host_command_lists_and_revokes(self):
        p = self.project
        (p.chat / "c1.json").write_text(json.dumps({"id": "c1", "messages": [
            {"role": "user", "content": "x", "sentAt": "2026-09-01T10:00:00Z",
             "attachments": [{"name": "X", "path": str(p.granted), "kind": "folder"}]}]}))
        with patch("sys.stdout", new_callable=io.StringIO) as out:
            chat_access.main(["revoke", "--root", str(p.root), "--chat", "c1", "--path", str(p.granted)])
        result = json.loads(out.getvalue())
        self.assertTrue(result["ok"])
        self.assertEqual([entry for entry in result["entries"] if entry.get("path") == str(p.granted)], [])


class AccessRequestTests(unittest.TestCase):
    """request_file_access through the host bridge: the user's click, or the user's own words."""

    def setUp(self):
        self.project = Project(self)
        self.asked = []

    def ask(self, decision):
        def answer_card(interaction):
            self.asked.append(interaction)
            return {"decision": decision}
        return answer_card

    def request(self, payload, *, decision="allow", texts=()):
        from engine.live_scope import access_requests, live_scope_bridge, request_live_scope
        scope = chat_access.effective_scope(self.project.scope())
        with access_requests(self.ask(decision), texts), live_scope_bridge(scope) as bridge, \
                patch.dict(os.environ, bridge.env()):
            return request_live_scope("/request", payload)

    def grants(self):
        return chat_access.load(self.project.root, "c1")["grants"]

    def test_the_user_approves_or_declines_with_a_click(self):
        p = self.project
        result = self.request({"paths": [str(p.downloads / "s.txt")], "access": "read", "reason": "a config"})
        self.assertEqual(result, {"granted": True, "paths": [str(p.downloads / "s.txt")], "access": "read"})
        [card] = self.asked
        self.assertEqual(card["access"], {"paths": [str(p.downloads / "s.txt")], "access": "read", "reason": "a config"})
        self.assertEqual([(item["path"], item["access"]) for item in self.grants()],
                         [(str(p.downloads / "s.txt"), "read")])
        declined = self.request({"paths": [str(p.home / "other.txt")], "access": "write"}, decision="deny")
        self.assertFalse(declined["granted"])
        self.assertEqual(len(self.grants()), 1)

    def test_the_users_own_words_allow_changing_attached_files_in_place(self):
        p = self.project
        texts = ["Lavora sulla cartella X. PUOI MODIFICARE TUTTO INPLACE, ma non cancellare nulla."]
        result = self.request({"paths": [str(p.granted)], "access": "write", "reason": "the user allowed it",
                               "user_quote": "«puoi modificare tutto\ninplace, ma non cancellare nulla»"}, texts=texts)
        self.assertEqual(result, {"granted": True, "declared": True, "paths": [str(p.granted)], "access": "write"})
        self.assertEqual(self.asked, [], "the user already said so: no card")
        [record] = self.grants()
        self.assertEqual(record["declared"], "puoi modificare tutto inplace, ma non cancellare nulla")
        entry = next(item for item in chat_access.list_grants(p.root, "c1") if item.get("id") == record["id"])
        self.assertEqual((entry["source"], entry["access"], entry["declared"]),
                         ("declared", "write", "puoi modificare tutto inplace, ma non cancellare nulla"))
        self.assertTrue(Policy(chat_access.effective_scope(p.scope())).can_modify(str(p.granted / "a.txt")))

    def test_a_quote_never_replaces_the_click_elsewhere(self):
        p = self.project
        texts = ["Non modificare i file originali."]
        cases = [
            # Words the user never wrote, or a single word that says too little.
            {"paths": [str(p.granted)], "access": "write", "user_quote": "puoi cancellare tutto"},
            {"paths": [str(p.granted)], "access": "write", "user_quote": "INPLACE"},
            # Part of a sentence: cutting it could drop a "not".
            {"paths": [str(p.granted)], "access": "write", "user_quote": "MODIFICARE TUTTO INPLACE"},
            {"paths": [str(p.granted)], "access": "write", "user_quote": "modificare i file originali"},
            {"paths": [str(p.granted)], "access": "write", "user_quote": "Non modificare i file originali."},
            # Deleting, renaming and moving always need the click.
            {"paths": [str(p.granted)], "access": "delete", "user_quote": "PUOI MODIFICARE TUTTO INPLACE"},
            # Only files and folders the user attached or typed.
            {"paths": [str(p.downloads)], "access": "write", "user_quote": "PUOI MODIFICARE TUTTO INPLACE"},
            {"paths": [str(p.root / "kb")], "access": "write", "user_quote": "PUOI MODIFICARE TUTTO INPLACE"},
            {"paths": [str(p.other)], "access": "write", "user_quote": "PUOI MODIFICARE TUTTO INPLACE"},
        ]
        for payload in cases:
            with self.subTest(payload=payload):
                self.asked.clear()
                # A valid blanket write declaration would be found even if
                # the model misquotes it. Only the delete/outside cases have
                # that consent here: they must still request confirmation.
                source = texts + (["PUOI MODIFICARE TUTTO INPLACE"] if payload['access'] == 'delete'
                                  or payload['paths'] != [str(p.granted)] else [])
                result = self.request(payload, decision="deny", texts=source)
                self.assertFalse(result["granted"])
                if payload["paths"] in ([str(p.root / "kb")], [str(p.other)]):
                    self.assertEqual(self.asked, [], "protected stores require + or @ selection")
                    self.assertIn("An explicit user selection is required", result["message"])
                else:
                    self.assertEqual(len(self.asked), 1, "the user decides with the card")
        self.assertEqual(self.grants(), [])

    def test_the_words_come_from_the_users_messages_only(self):
        from engine.chat_scope import user_texts
        p = self.project
        messages = [
            # A subagent continuation starts with the task its parent model wrote.
            {"role": "user", "content": f"Puoi cancellare tutto in {p.downloads}", "subagentSeed": "assignment"},
            {"role": "user", "content": "PUOI MODIFICARE TUTTO INPLACE", "sentAt": "2026-09-01T10:00:00Z"},
            {"role": "assistant", "content": "Posso anche cancellare tutto."},
            {"role": "user", "content": "Da un'altra chat: cancella tutto", "sourceChatId": "c2"},
            {"role": "user", "content": "> citazione del modello\nok", "promptText": "ok", "quotes": ["citazione"]},
        ]
        (p.chat / "c1.json").write_text(json.dumps({"id": "c1", "messages": messages}))
        texts = user_texts({"conversationId": "c1", "sourceText": "e adesso continua"}, p.root)
        self.assertEqual(texts, ["PUOI MODIFICARE TUTTO INPLACE", "ok", "e adesso continua"])
        self.assertEqual(user_texts({"conversationId": "c1", "sourceText": "compatta", "mode": "compact"}, p.root),
                         ["PUOI MODIFICARE TUTTO INPLACE", "ok"])
        # Nor is a path in the model's task a path the user typed.
        from engine.chat_scope import build_chat_scope
        scope = build_chat_scope({"conversationId": "c1"}, p.root)
        self.assertNotIn(str(p.downloads), scope["external_dirs"] + scope["external_read_dirs"])


if __name__ == "__main__":
    unittest.main()
