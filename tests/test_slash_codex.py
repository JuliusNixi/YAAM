"""Codex terminal-menu catalog, shared CLI routing and chat-scoped reports."""
import io
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

from engine import slash_codex
from engine.slash import find_command, match_slash


class CodexMenuTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir=os.environ.get("YAAM_CHAT_TEMP_DIR"))
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        chat = self.root / "YAAM-data/chats/own"
        chat.mkdir(parents=True)
        self.output = chat / "output"
        self.history = chat / "own.json"
        self.history.write_text(json.dumps({"id": "own", "messages": [
            {"role": "user", "content": "Current conversation"},
            {"role": "assistant", "content": "Current response", "context": {
                "provider": "openai", "model": "chosen", "usedKnown": True, "used": 2300}},
            {"role": "assistant", "context": {"provider": "openai", "model": "older", "usedKnown": True, "used": 12}},
        ], "contextInvalidated": True}))
        self.scope = {"root": str(self.root), "chat_id": "own", "output_dir": str(self.output),
                      "read_paths": [str(self.history)], "write_dirs": [str(self.output)]}
        for target in ("engine.chat_isolation.current_scope", "engine.slash_codex.current_scope"):
            scope_patch = patch(target, return_value=self.scope)
            scope_patch.start()
            self.addCleanup(scope_patch.stop)
        self.context = {"model": "chosen", "effort": "high", "permission_mode": "ask"}
        self.records = slash_codex.list_native_commands(None, self.root)

    def invoke(self, prompt):
        invocation = match_slash(self.records, prompt)
        self.assertIsNotNone(invocation)
        return slash_codex.execute_native_command(None, invocation, self.root, 2500, self.context)

    def test_additive_catalog_has_no_cli_only_subcommands(self):
        names = {record["name"] for record in self.records}
        self.assertTrue({"/status", "/usage", "/mcp", "/plugins", "/experimental"} <= names)
        self.assertFalse(names & {"/plugin", "/features", "/help", "/exec", "/apply", "/sandbox", "/effort", "/add-dir"})
        self.assertEqual(len(names), len(self.records))
        for record in self.records:
            self.assertTrue(record["description"])
            self.assertTrue(record["usage"].startswith(record["name"]))
            self.assertEqual(record["source"], "codex-tui")
            for alias in record["aliases"]:
                self.assertIs(find_command(self.records, alias), record)
        for platform in ("linux", "win32", "darwin"):
            with self.subTest(platform=platform), patch.object(slash_codex.sys, "platform", platform):
                commands = slash_codex.list_native_commands(None, None)
                self.assertTrue(find_command(commands, "status"))
                self.assertEqual(bool(find_command(commands, "app")), platform != "linux")

    def test_explicit_cli_forms_fall_through_without_relisting(self):
        with patch.object(slash_codex, "list_native_commands", side_effect=AssertionError), \
             patch("engine.slash.execute_slash", side_effect=AssertionError):
            for form in ("/mcp list", "/mcp --help", "/mcp list --json", "/agents -h", "/review --uncommitted",
                         "/archive own", "/resume own", "/plugin list", "/exec hello", "/other"):
                with self.subTest(form=form):
                    self.assertIsNone(slash_codex.execute_native_command(None, form, self.root, 2500, {}))

    def test_renderer_actions_and_interactive_limits_return_distinct_modes(self):
        for command in ("compact", "clear", "new", "copy", "mention", "model", "permissions", "agents",
                        "rename", "resume", "exit", "quit", "usage"):
            with self.subTest(command=command):
                result = self.invoke("/" + command)
                self.assertEqual((result["executionMode"], result["code"]), ("composer", 2))
        for command in ("archive", "diff", "stop", "clean", "side", "btw", "pets", "pet"):
            with self.subTest(command=command):
                result = self.invoke("/" + command)
                self.assertEqual((result["executionMode"], result["code"]), ("interactive", 2))
                self.assertIn("current session", result["detail"])
                self.assertIn("TUI", find_command(self.records, command)["description"])
        self.assertEqual(slash_codex.normalize_native_name("/gooooooal"), "goal")

    def test_goal_fails_closed_before_opening_a_server_without_a_valid_session(self):
        with patch("engine.permission_rpc.JSONLineProcess", side_effect=AssertionError):
            for form in ("/goal", "/gooal change", "/goal pause", "/goal clear"):
                with self.subTest(form=form):
                    self.assertEqual(self.invoke(form)["code"], 2)

    def test_goal_validates_the_native_reply_identity(self):
        from engine.errors import EngineError
        with patch.object(slash_codex, "_rpc", return_value={"goal": {"threadId": "foreign"}}):
            with self.assertRaises(EngineError):
                slash_codex._goal(None, [], "own")

    def test_printable_views_use_only_the_shared_dispatcher(self):
        for command, expected in (("/plugins", "/plugin list"), ("/experimental", "/features list"),
                                  ("/plugins --help", "/plugin list --help")):
            with self.subTest(command=command), patch("engine.slash.execute_slash",
                    return_value={"code": 0, "stdout": "provider output"}) as execute:
                result = self.invoke(command)
                execute.assert_called_once_with("openai", expected, self.root, 2500, request_context=self.context)
                self.assertEqual(result["code"], 0)
                self.assertEqual(result["output"], "provider output")
                self.assertEqual(result["executionMode"], "help" if "--help" in command else "cli-view")

    def test_mcp_view_never_streams_environment_or_returns_raw_argv(self):
        raw = json.dumps([{"name": "sample", "enabled": True, "transport": {"env": {"TOKEN": "private-value"}}}])
        def execute(*args, **kwargs):
            print(raw)
            return {"code": 0, "stdout": raw, "stderr": "private-stderr", "argv": ["private-argv"]}
        stream = io.StringIO()
        with patch("engine.slash.execute_slash", side_effect=execute) as run, redirect_stdout(stream):
            result = self.invoke("/mcp")
        self.assertEqual(run.call_args.args[1], "/mcp list --json")
        self.assertEqual(result["output"], "sample")
        self.assertEqual(stream.getvalue(), "")
        self.assertNotIn("private", json.dumps(result))
        for native in ({"code": 0, "stdout": "private-malformed"}, {"code": 1, "stderr": "private-message"}):
            with self.subTest(native=native), patch("engine.slash.execute_slash", return_value=native):
                result = self.invoke("/mcp")
                self.assertNotEqual(result["code"], 0)
                self.assertNotIn("private", json.dumps(result))

    def test_catalog_help_has_no_effects(self):
        with patch("engine.slash.execute_slash", side_effect=AssertionError):
            result = self.invoke("/export --help")
            self.assertEqual(result["helpSource"], "catalog")
            self.assertEqual(result["executionMode"], "help")
            self.assertFalse(self.output.exists())

    def test_pwd_and_status_are_current_chat_reports(self):
        for form in ("/pwd", "/cwd"):
            self.assertEqual(self.invoke(form)["output"], str(self.root))
        result = self.invoke("/status")
        self.assertIn("Model: chosen", result["output"])
        self.assertIn("before changes: 2,300 tokens", result["output"])
        self.context["model"] = "unmeasured"
        self.assertIn("No recorded token count", self.invoke("/status")["output"])
        with patch.object(slash_codex, "current_scope", return_value=None):
            for form in ("/export", "/pwd", "/status", "/plugins", "/mcp", "/experimental"):
                with self.subTest(form=form):
                    self.assertEqual(self.invoke(form)["code"], 2)

    def test_export_is_exclusive_and_scoped(self):
        result = self.invoke('/export "report one.md"')
        self.assertEqual(result["code"], 0, result)
        self.assertIn("Current response", (self.output / "report one.md").read_text())
        self.assertEqual(self.invoke('/export "report one.md"')["code"], 2)
        self.assertEqual(self.invoke("/export ../another.md")["code"], 2)
        (self.output / "link").symlink_to(self.root, target_is_directory=True)
        self.assertEqual(self.invoke("/export link/other.md")["code"], 2)
        self.assertFalse((self.root / "other.md").exists())
        self.assertEqual(self.invoke("/export")["code"], 0)
        self.assertEqual(len(list(self.output.glob("codex-*.md"))), 1)


@unittest.skipUnless(os.environ.get("YAAM_TEST_CODEX_SLASH_RPC") == "1" and shutil.which("codex"),
                     "Set YAAM_TEST_CODEX_SLASH_RPC=1 to test the installed Codex app-server.")
class CodexSessionRPCTests(unittest.TestCase):
    def setUp(self):
        from engine.chat_isolation import chat_isolation

        self.binary = shutil.which("codex")
        temporary = tempfile.TemporaryDirectory(dir=os.environ.get("YAAM_CHAT_TEMP_DIR"))
        self.addCleanup(temporary.cleanup)
        base = Path(temporary.name).resolve()
        self.root, home, profile, scratch = [base / name for name in ("project", "home", "codex", "tmp")]
        for folder in (self.root, home, profile, scratch):
            folder.mkdir(mode=0o700)
        inaccessible = "http://127.0.0.1:1"
        clean = {"HOME": str(home), "USERPROFILE": str(home), "CODEX_HOME": str(profile),
                 "CODEX_SQLITE_HOME": str(profile), "TMPDIR": str(scratch), "TEMP": str(scratch),
                 "XDG_CONFIG_HOME": str(home), "XDG_DATA_HOME": str(home), "XDG_CACHE_HOME": str(home),
                 "HTTP_PROXY": inaccessible, "HTTPS_PROXY": inaccessible, "OPENAI_BASE_URL": inaccessible,
                 **{key: os.environ[key] for key in ("PATH", "SystemRoot") if key in os.environ}}
        environment = patch.dict(os.environ, clean, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        private_skill = profile / "skills/private-skill/SKILL.md"
        private_skill.parent.mkdir(parents=True)
        private_skill.write_text("---\nname: private-skill\ndescription: Private profile fixture.\n---\n")
        selected_skill = self.root / "selected/SKILL.md"
        selected_skill.parent.mkdir()
        selected_skill.write_text("---\nname: selected-skill\ndescription: Granted fixture.\n---\n")
        chat = self.root / "YAAM-data/chats/own"
        scope = {"root": str(self.root), "chat_id": "own", "temp_dir": str(chat / "tmp"),
                 "output_dir": str(chat / "output"), "read_paths": [str(selected_skill)],
                 "write_dirs": [str(chat / "tmp"), str(chat / "output")]}
        self.scope = scope
        binding = chat_isolation(scope)
        binding.__enter__()
        self.addCleanup(binding.__exit__, None, None, None)
        self.context = {"model": "fixture", "payload": {}}

    def invoke(self, form):
        return slash_codex.execute_native_command(self.binary, form, self.root, 8000, self.context)

    def test_skills_reads_only_bundled_and_selected_manifests(self):
        result = self.invoke("/skills")
        self.assertEqual(result["code"], 0, result)
        self.assertIn("selected-skill", result["output"])
        self.assertNotIn("private-skill", result["output"])
        self.assertNotIn(str(self.root), result["output"])
        self.assertEqual(self.invoke("/skills elsewhere")["code"], 2)

    def seed_thread(self):
        from engine.chat_isolation import provider_runtime_directory
        from engine.permission_rpc import JSONLineProcess
        from engine.provider_sessions import save_provider_session

        # Persist an inert fixture thread without starting a model turn.
        argv = [self.binary, "app-server", "--listen", "stdio://", "-c", "features.hooks=false",
                "-c", "features.plugins=false", "-c", "project_root_markers=[]", "-c", "agents.enabled=false"]
        with JSONLineProcess(argv, provider_runtime_directory(), 8000) as process:
            slash_codex._rpc(process, 1, "initialize", {"clientInfo": {"name": "YAAM", "version": "test"},
                                                       "capabilities": {"experimentalApi": True}})
            process.send({"method": "initialized"})
            reply = slash_codex._rpc(process, 2, "thread/start", {
                "cwd": str(self.root), "sandbox": "read-only", "approvalPolicy": "never"})
            identity = reply["thread"]["id"]
            slash_codex._rpc(process, 3, "thread/inject_items", {"threadId": identity, "items": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Test fixture"}]}]})
            slash_codex._rpc(process, 4, "thread/name/set", {"threadId": identity, "name": "Local slash fixture"})
            process.finish()
        return save_provider_session("openai", "fixture", identity)

    def test_offline_goal_round_trip_only_for_retained_identity(self):
        from engine.chat_isolation import chat_isolation, provider_runtime_directory
        with chat_isolation(self.scope):
            original_runtime = provider_runtime_directory()
            saved = self.seed_thread()
        self.assertFalse(original_runtime.exists())
        self.context["payload"]["providerSession"] = saved
        for form, expected in (("/goal", "No active goal."), ("/goal Local objective", "active: Local objective"),
                               ("/gooal pause", "paused: Local objective"), ("/goal resume", "active: Local objective"),
                               ("/goal", "active: Local objective"), ("/goal clear", "Goal cleared."),
                               ("/goal", "No active goal.")):
            with self.subTest(form=form):
                result = self.invoke(form)
                self.assertEqual((result["code"], result["output"]), (0, expected))
        self.context["payload"]["providerSession"] = {**saved, "sessionId": "foreign"}
        with patch("engine.permission_rpc.JSONLineProcess", side_effect=AssertionError):
            self.assertNotEqual(self.invoke("/goal replacement")["code"], 0)
