"""Regression coverage for actual non-TTY command failures.

The native probes in the task's private directory independently exercise the
installed binaries. These tests verify that dispatch preserves arguments and
does not mask unsupported operations with an unrelated successful help call.
"""
import unittest

from engine.slash_legacy import prepare_command


class LegacySlashPreparationTests(unittest.TestCase):
    def test_claude_agents_uses_its_noninteractive_listing(self):
        for args in ([], ["--all"], ["--cwd", "/a path/project"]):
            with self.subTest(args=args):
                invocation = {"name": "agents", "args": args, "raw": "/agents"}
                result = prepare_command("claude", invocation)
                self.assertEqual(result["args"], [*args, "--json"])
                self.assertIsNot(result["args"], args)
                self.assertEqual(invocation["args"], args)

    def test_explicit_agent_help_and_json_are_preserved(self):
        for args in (["--help"], ["-h"], ["--json", "--all"]):
            with self.subTest(args=args):
                self.assertEqual(prepare_command("claude", {"name": "agents", "args": args})["args"], args)

    def test_empty_groups_execute_the_verified_inspection_subcommand(self):
        cases = {
            "claude": {"mcp": "list", "plugin": "list", "plugins": "list", "auto-mode": "config"},
            "grok": {"mcp": "list", "plugin": "list", "sessions": "list", "leader": "list", "worktree": "list"},
        }
        for provider, groups in cases.items():
            for name, default in groups.items():
                with self.subTest(provider=provider, name=name):
                    result = prepare_command(provider, {"name": name, "args": []})
                    self.assertEqual(result["args"], [default])

    def test_explicit_group_arguments_are_never_replaced(self):
        for provider in ("claude", "grok"):
            for args in (["--help"], ["add", "sample", "/bin/cat"], ["remove", "sample"], ["list"]):
                with self.subTest(provider=provider, args=args):
                    self.assertEqual(prepare_command(provider, {"name": "mcp", "args": args})["args"], args)

    def test_protocol_services_mutations_and_missing_identifiers_are_not_disguised(self):
        for provider, names in {
            "claude": ("attach", "gateway", "install", "import", "logs", "project", "respawn", "rm", "setup-token", "stop", "ultrareview", "update"),
            "grok": ("agent", "clone", "cursor-worker", "dashboard", "export", "login", "logout", "memory", "setup", "trace", "update", "usage", "wrap"),
        }.items():
            for name in names:
                with self.subTest(provider=provider, name=name):
                    result = prepare_command(provider, {"name": name, "args": []})
                    self.assertEqual(result["args"], [])

    def test_other_providers_are_not_changed(self):
        self.assertEqual(prepare_command("openai", {"name": "agents", "args": []})["args"], [])


if __name__ == "__main__":
    unittest.main()
