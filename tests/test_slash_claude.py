"""Claude menu discovery, overlapping CLI commands and scoped local execution."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from engine.errors import EngineError
from engine.slash import find_command, parse_invocation
from engine import slash_claude as claude


def initialize(version=claude._TUI_VERSION):
    def row(name, aliases=(), hint=""):
        return dict(name=name, aliases=list(aliases), builtin=True, description=name, argumentHint=hint)
    rows = [row("code-review", ["review"]), row("clear", ["reset", "new"]), row("config", ["settings"]),
            row("insights"), row("output-style"), row("usage", ["cost", "stats"]), row("mcp"), row("doctor"),
            row("agents"), row("heapdump"), row("future-native"), row("__remote-workflow"),
            dict(name="user-skill", builtin=False), None]
    return [{"type": "control_response", "response": {"subtype": "success", "request_id": "yaam-menu",
             "response": {"claude_code_version": version, "commands": rows}}}]


class ClaudeSlashTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=os.environ.get("YAAM_CHAT_TEMP_DIR"))
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.bin = self.root / "claude"
        self.bin.touch()
        self.folder = self.root / "YAAM-data" / "chats" / "own"
        self.output = self.folder / "output"
        self.folder.mkdir(parents=True)
        self.chat = self.folder / "own.json"
        self.chat.write_text(json.dumps({"id": "own", "messages": [
            {"role": "user", "content": "messaggio di prova"},
            {"role": "assistant", "content": "risposta", "context": {
                "provider": "claude", "model": "sonnet", "usedKnown": True, "used": 827}},
        ]}))
        self.scope = {"root": str(self.root), "chat_id": "own", "read_paths": [str(self.chat)],
                      "output_dir": str(self.output), "write_dirs": [str(self.output), str(self.folder / "tmp")],
                      "mcp_servers": [{"server": "fixture"}]}
        self.enterContext(patch("engine.chat_isolation.current_scope", return_value=self.scope))
        self.sdk = self.enterContext(patch.object(claude, "_sdk_events", return_value=initialize()))
        claude._inventory.cache_clear()
        self.addCleanup(claude._inventory.cache_clear)

    def call(self, cmd, **ctx):
        return claude.execute_native_command(self.bin, parse_invocation(cmd), self.root, 1200,
                                             {"model": "sonnet", "payload": {}, **ctx})

    def test_inventory_merges_aliases_and_filters_nonbuiltin_or_private_commands(self):
        records = claude.list_native_commands(self.bin, self.root)
        self.assertEqual(find_command(records, "review")["name"], "/code-review")
        self.assertEqual(find_command(records, "new")["aliases"].count("/new"), 1)
        self.assertEqual(find_command(records, "marketplace")["name"], "/plugin")
        self.assertEqual(find_command(records, "bashes")["name"], "/tasks")
        for token in ("user-skill", "__remote-workflow"):
            self.assertIsNone(find_command(records, token))
        find_command(records, "clear")["aliases"].clear()
        self.assertIsNotNone(find_command(claude.list_native_commands(self.bin, self.root), "reset"))
        self.sdk.assert_called_once()

    def test_unverified_version_does_not_inherit_this_terminals_menu_or_prompt_allowlist(self):
        self.sdk.return_value = initialize(version="2.1.999")
        rows = claude.list_native_commands(self.bin, self.root)
        self.assertIsNone(find_command(rows, "exit"))
        self.assertNotEqual(find_command(rows, "review")["executionMode"], "prompt")

    def test_every_spelling_has_help_and_explicit_mode(self):
        records = claude.list_native_commands(self.bin, self.root)
        for row in records:
            for spelling in (row["name"], *row["aliases"]):
                with self.subTest(spelling=spelling):
                    self.assertEqual(self.call("/help " + spelling)["code"], 0)
                    self.assertTrue(row["usage"].startswith(row["name"]))
                    self.assertIn(row["executionMode"], ("composer", "prompt", "session", "local", "tui", "yaam"))

    def test_true_turns_terminal_and_composer_actions_cannot_become_subprocess_argv(self):
        for command, mode in (("/review", "prompt"), ("/rewind", "tui"), ("/undo", "tui"),
                              ("/settings arbitrary=value", "session"), ("/new", "composer"),
                              ("/name fixture", "composer"), ("/quit", "composer"), ("/cost", "session")):
            with self.subTest(command=command), patch.object(claude, "_isolated") as run:
                result = self.call(command)
                self.assertEqual(result["executionMode"], mode)
                self.assertNotEqual(result["code"], 0)
                run.assert_not_called()
        rows = claude.list_native_commands(self.bin, self.root)
        self.assertEqual(find_command(rows, "insights")["nativeKind"], "prompt")
        self.assertNotEqual(find_command(rows, "insights")["executionMode"], "prompt")

    def test_distinct_cli_shapes_remain_for_scoped_cli_dispatch(self):
        for cmd in ("/mcp list", "/mcp list --help", "/plugin list", "/plugins list", "/attach", "/doctor --version"):
            with self.subTest(cmd=cmd):
                with patch("engine.chat_isolation.current_scope", return_value=None):
                    self.assertIsNone(self.call(cmd))
        with patch.object(claude, "_isolated", return_value=(0, "Usage: claude mcp", "")) as run:
            self.assertEqual(self.call("/mcp --help")["executionMode"], "help")
            self.assertEqual(run.call_args.args[1], ("mcp", "--help"))
        self.assertEqual(self.call("/mcp reconnect all")["code"], 2)

    def test_scoped_cli_arguments_stay_out_of_unrestricted_legacy_dispatch(self):
        for cmd in ("/mcp add demo executable", "/plugins install example", "/agents --cwd unselected",
                    "/doctor --settings other.json", "/mcp list --other"):
            with self.subTest(cmd=cmd), patch.object(claude, "_isolated") as run:
                self.assertEqual(self.call(cmd)["executionMode"], "scope")
                run.assert_not_called()
        self.assertIn("fixture", self.call("/mcp list")["output"])
        with patch.object(claude, "_isolated") as run:
            bad = claude.execute_scoped_cli_command(self.bin, parse_invocation("/import --settings file --help"),
                                                    self.root, 3000, {})
            self.assertEqual(bad["code"], 2)
            run.assert_not_called()

    def test_local_command_requires_native_receipt(self):
        claude.list_native_commands(self.bin, self.root)
        self.sdk.return_value = [{"type": "result", "local_command": "config", "is_error": False, "result": "Usage"}]
        self.assertEqual(self.call("/settings --help")["output"], "Usage")
        self.assertEqual(self.call("/output-style")["code"], 2)
        self.sdk.return_value = [{"type": "result", "local_command": "output_style", "is_error": False, "result": "default"}]
        self.assertIn("default", self.call("/output-style")["output"])
        self.assertNotEqual(self.call("/output-style my-style")["code"], 0)

    def test_host_lists_only_chat_mcps_and_matching_context_measurements(self):
        self.assertIn("fixture", self.call("/mcp")["output"])
        self.assertIn("827 token", self.call("/context all")["output"])
        self.assertNotIn("827 token", self.call("/context", model="opus")["output"])
        self.assertNotIn("827 token", self.call("/usage")["output"])

    def test_export_is_exclusive_and_anchored_to_this_chat(self):
        exported = self.call('/export "nome con spazi.txt"')
        path = self.output / "nome con spazi.txt"
        self.assertEqual(exported["code"], 0, exported)
        self.assertEqual(Path(exported["path"]), path)
        self.assertIn("messaggio di prova", path.read_text())
        self.assertNotEqual(self.call('/export "nome con spazi.txt"')["code"], 0)
        self.assertNotEqual(self.call("/export ../outside.txt")["code"], 0)
        (self.output / "link").symlink_to(self.root, target_is_directory=True)
        self.assertNotEqual(self.call("/export link/outside.txt")["code"], 0)
        self.assertFalse((self.root / "outside.txt").exists())
        self.scope["read_paths"] = []
        self.assertNotEqual(self.call("/export")["code"], 0)

    def test_cannot_read_other_agent_lists_from_a_child(self):
        self.scope["subagent_parent_chat_id"] = "private-parent"
        for name in ("/list-agents", "/tasks"):
            self.assertNotEqual(self.call(name)["code"], 0)

    def test_history_precedes_the_verbatim_command_in_the_native_user_envelope(self):
        raw = '/debug   "two  spaces" --arg=literal'
        self.assertEqual(claude.native_prompt_content("old context", raw), [
            {"type": "text", "text": "old context"}, {"type": "text", "text": raw}])
        with self.assertRaises(EngineError):
            claude.native_prompt_content("old context", "ordinary message")

    def test_terminal_only_descriptions_and_chat_equivalents(self):
        rows = claude.list_native_commands(self.bin, self.root)
        for row in rows:
            if row["executionMode"] == "tui":
                self.assertIn("terminal only", row["description"])
        self.assertIn("claude.ai/mobile", self.call("/android")["output"])
        self.assertIn("v2.1.328", self.call("/release-notes")["output"])
        self.assertEqual(self.call("/plan")["permissionMode"], "claude:plan")

    def test_failed_discovery_does_not_cache_empty_or_invent_entries(self):
        self.sdk.return_value = []
        self.assertEqual(claude.list_native_commands(self.bin, self.root), [])
        self.sdk.return_value = [{"type": "control_response", "response": "incompatible"}]
        self.assertEqual(claude.list_native_commands(self.bin, self.root), [])
        broken = initialize()
        broken[0]["response"]["response"]["commands"] = None
        self.sdk.return_value = broken
        self.assertEqual(claude.list_native_commands(self.bin, self.root), [])
        self.sdk.return_value = initialize()
        self.assertTrue(claude.list_native_commands(self.bin, self.root))
