"""Native slash reports, including empty collections and selected settings."""
from contextlib import nullcontext
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from engine.antigravity import _slash_report_output, catalog as model_catalog, execute_slash, list_commands


class NativeReportProcess:
    event = None
    error = ""
    instances = []

    def __init__(self, argv, cwd, timeout, env):
        self.argv, self.cwd, self.timeout, self.env = argv, cwd, timeout, env
        self.instances.append(self)

    def __enter__(self): return self
    def __exit__(self, *args): return False
    def receive(self): return self.event
    def finish(self, grace_sec): return 0
    def stderr_text(self): return self.error


class AntigravitySlashTests(unittest.TestCase):
    def setUp(self):
        home = self.enterContext(tempfile.TemporaryDirectory(dir=os.environ.get("YAAM_TEST_TMPDIR")))
        self.enterContext(patch.dict(os.environ, {"HOME": home, "YAAM_CHAT_TEMP_DIR": home}))

    def invoke(self, event, command="/agents", **kwargs):
        NativeReportProcess.event = event
        NativeReportProcess.error = ""
        with patch("engine.providers.resolve_binary", return_value="/fixture/agy"), \
                patch("engine.antigravity.isolated_environment", return_value=nullcontext({"HOME": "/private/fixture"})), \
                patch("engine.permission_rpc.JSONLineProcess", NativeReportProcess):
            return execute_slash(command, cwd="/project/fixture", **kwargs)

    def test_empty_agents_report_is_a_visible_result(self):
        result = self.invoke({"status": "SUCCESS", "response": "",
                              "command": {"name": "agents", "data": {"agents": []}}})
        self.assertTrue(result["ok"])
        self.assertEqual(result["output"], "agents: (none)\n")

    def test_permissions_without_rules_preserve_the_reported_scopes(self):
        result = self.invoke({"event": "result", "result": {"status": "SUCCESS", "response": "",
                              "command": {"name": "permissions", "data": {"permissions": [
                                  {"scope": "project"}, {"scope": "shared"}, {"scope": "global"}]}}}}, "/permissions")
        self.assertTrue(result["ok"])
        for scope in ("project", "shared", "global"):
            self.assertIn("scope: " + scope, result["output"])
        self.assertNotIn("SUCCESS", result["output"])
        self.assertNotIn("conversation_id", result["output"])

    def test_nonempty_native_response_remains_unchanged(self):
        for name in ("changelog", "config", "settings", "credits", "effort", "help", "hooks", "model", "skills", "usage", "quota"):
            with self.subTest(command=name):
                text = "Native report\t" + name + "\n"
                result = self.invoke({"status": "SUCCESS", "response": text,
                                      "command": {"name": {"settings": "config", "quota": "usage"}.get(name, name),
                                                  "data": {"unused": "structured"}}}, "/" + name)
                self.assertEqual(result["output"], text)
                self.assertEqual(result["code"], 0)

    def test_empty_unattributed_success_does_not_hide_a_protocol_failure(self):
        result = self.invoke({"status": "SUCCESS", "response": ""})
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], 1)
        self.assertIn("empty command result", result["detail"])

    def test_invalid_arguments_are_rejected_before_launch(self):
        commands = ["/effort bad", "/plugin install demo", "/plugins validate target", "/mcp add demo",
                    "/conversations clean", "/remote-control start", "/model demo prompt",
                    "/skills script", "/models --log-file path", "/help unknown", "/open file",
                    "/conversations list --limit invalid", "/conversations list --sort size extra"]
        with patch("engine.providers.resolve_binary") as resolve:
            for command in commands:
                with self.subTest(command=command):
                    self.assertEqual(execute_slash(command)["code"], 2)
            resolve.assert_not_called()

    def test_service_unavailable_remains_an_error(self):
        error = "Eligibility check failed: UNAVAILABLE (code 503): The service is currently unavailable."
        result = self.invoke({"status": "ERROR", "response": "", "error": error}, "/help")
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], 1)
        self.assertEqual(result["detail"], error)
        self.assertEqual(result["output"], "")

    def test_service_failure_before_json_result_is_preserved_over_real_stdio(self):
        from engine import runtime
        from engine.permission_rpc import JSONLineProcess

        error = "Eligibility check failed: UNAVAILABLE (code 503): The service is currently unavailable."
        source = "import sys; print(sys.argv[1], file=sys.stderr, flush=True); sys.exit(1)"
        runtime.reset()
        self.addCleanup(runtime.reset)
        with tempfile.TemporaryDirectory() as directory, \
                patch("engine.providers.resolve_binary", return_value="/fixture/agy"), \
                patch("engine.antigravity.isolated_environment", return_value=nullcontext({"HOME": directory})), \
                patch("engine.permission_rpc.JSONLineProcess", side_effect=lambda argv, cwd, timeout, env:
                      JSONLineProcess([sys.executable, "-c", source, error], cwd, timeout, env)):
            result = execute_slash("/help", cwd=directory, timeout_ms=5000)
        self.assertFalse(result["ok"])
        self.assertNotEqual(result["code"], 0)
        self.assertEqual(result["stderr"].strip(), error)
        self.assertEqual(result["output"], "")

    def test_report_uses_selected_model_effort_and_private_settings(self):
        NativeReportProcess.event = {"status": "SUCCESS", "command": {"name": "model"}, "response": "selected\n"}
        with patch("engine.providers.resolve_binary", return_value="/fixture/agy"), \
                patch("engine.antigravity.isolated_environment", return_value=nullcontext({"HOME": "/private/fixture"})) as isolation, \
                patch("engine.permission_rpc.JSONLineProcess", NativeReportProcess):
            result = execute_slash("/model", cwd="/project/fixture", model="gemini-fixture-low", effort="low", permission_mode="antigravity:plan")
        self.assertTrue(result["ok"])
        proc = NativeReportProcess.instances[-1]
        settings = json.loads(proc.argv[proc.argv.index("--settings") + 1])
        self.assertEqual(settings, {"agentMode": "plan", "toolPermission": "strict", "enableTerminalSandbox": False})
        self.assertEqual(proc.argv[-6:], ["--mode", "plan", "--model", "gemini-fixture-low", "--effort", "low"])
        self.assertEqual(proc.cwd, "/private/fixture")
        self.assertEqual(proc.env["HOME"], "/private/fixture")
        isolation.assert_called_once_with(permission_mode="strict", report_only=True)

    def test_default_effort_is_not_passed_as_a_native_level(self):
        self.invoke({"status": "SUCCESS", "response": "report\n"}, effort="default")
        self.assertNotIn("--effort", NativeReportProcess.instances[-1].argv)

    def test_bare_plugin_runs_the_printable_list(self):
        for command in ("/plugin", " /plugin ", "/Plugin", "/plugins", "/plugin list", "/plugins list"):
            with self.subTest(command=command):
                result = self.invoke({"status": "SUCCESS", "response": "swarm\tenabled\n",
                                      "command": {"name": "plugin"}}, command)
                self.assertTrue(result["ok"])
                self.assertEqual(NativeReportProcess.instances[-1].argv[1:3], ["-p", "/plugin list"])

    def test_catalog_describes_bare_plugin_as_its_list(self):
        from subprocess import CompletedProcess
        payload = {"command": {"data": {"commands": [
            {"name": "plugin", "description": "Manage, discover, install, uninstall, enable, and disable plugins"}]}}}
        with patch("engine.antigravity._probe", return_value=CompletedProcess([], 0, json.dumps(payload), "")):
            entry = list_commands()["commands"][0]
        self.assertEqual(entry["name"], "/plugin")
        self.assertEqual(entry["description"], "List plugins and whether they are enabled")

    def test_structured_report_preserves_false_zero_and_unicode(self):
        text = _slash_report_output({"command": {"data": {"configured": False, "quota": 0,
                                    "agents": [{"name": "Analisi", "description": "Perché?"}]}}})
        self.assertIn("configured: false", text)
        self.assertIn("quota: 0", text)
        self.assertIn("Perché?", text)

    def test_catalog_describes_readonly_endpoints_honestly(self):
        from subprocess import CompletedProcess
        payload = {"command": {"data": {"commands": [
            {"name": "model", "description": "Set a model"},
            {"name": "effort", "description": "Set effort"},
            {"name": "config", "aliases": ["settings"], "description": "Open settings panel"}]}}}
        with patch("engine.antigravity._probe", return_value=CompletedProcess([], 0, json.dumps(payload), "")):
            result = list_commands()
        for entry in result["commands"]:
            self.assertTrue(entry["description"].startswith("Show "))
            self.assertEqual(entry["parameters"], [])
        self.assertEqual(result["commands"][-1]["aliases"], ["/settings"])


    def test_merge_cli_groups_aliases_and_print_reports_once(self):
        from subprocess import CompletedProcess
        from engine.slash import match_slash
        native = {"command": {"data": {"commands": [
            {"name": "config", "aliases": ["settings", "unexpected"]}, {"name": "plugin"},
            {"name": "unknown-skill"}, {"name": "agents"}]}}}
        standalone = """Usage of agy:
Available subcommands:
  agent           List agents
  agents          List agents
  help            Show help
  models          List models
  plugin          Manage plugins
  plugins         Alias for plugin
  mcp             Manage servers
  conversations   Manage conversations
  remote-control  Manage daemon
  usage           Show quotas
  mic-serve       Use the microphone
  acp             Start server
  install         Configure shell
  update          Update CLI
"""
        with patch("engine.antigravity._probe", side_effect=[
                CompletedProcess([], 0, json.dumps(native), ""), CompletedProcess([], 0, "", standalone)]):
            entries = list_commands()["commands"]
        self.assertEqual(len(entries), len({row["name"] for row in entries}))
        for alias, canonical in (("/settings", "/config"), ("/plugins", "/plugin"),
                                 ("/agent", "/agents"), ("/quota", "/usage")):
            self.assertEqual(match_slash(entries, alias)["command"]["name"], canonical)
        for option in ("mcp", "conversations", "remote-control", "help", "models"):
            self.assertIsNotNone(match_slash(entries, "/" + option))
        for option in ("clear", "new", "plan", "resume", "conversation", "compact"):
            self.assertEqual(match_slash(entries, "/" + option)["command"]["executionMode"], "composer")
        for option in ("acp", "install", "update", "mic-serve"):
            self.assertTrue(match_slash(entries, "/" + option)["command"]["helpOnly"])
        for option in ("unknown-skill", "unexpected"):
            self.assertIsNone(match_slash(entries, "/" + option))

    def test_cli_reports_use_literal_argv_and_only_the_private_cwd(self):
        for command, args in (
            ("/mcp", ["mcp", "list"]), ("/conversations list --limit 2 --sort age",
                ["conversations", "list", "--limit", "2", "--sort", "age"]),
            ("/remote-control status", ["remote-control", "status"]), ("/models", ["models"]),
            ("/plugins list --json", ["plugin", "list", "--json"]), ("/help mcp", ["help", "mcp"]),
            ("/quota --json", ["usage", "--json"]),
            ("/install --help", ["install", "--help"]), ("/acp --help", ["acp", "--help"]),
            ("/mic-serve --help", ["mic-serve", "--help"]), ("/update -h", ["update", "--help"]),
        ):
            with self.subTest(command=command), patch("engine.providers.resolve_binary", return_value="/fixture/agy"), \
                    patch("engine.antigravity.isolated_environment", return_value=nullcontext({"HOME": "/private/fixture"})), \
                    patch("engine.stream.run_streaming_process", return_value={"code": 0, "stdout": "report", "stderr": ""}) as run:
                result = execute_slash(command, cwd="/project/fixture", timeout_ms=1000)
                self.assertEqual(result["output"], "report")
                run.assert_called_once_with(["/fixture/agy", *args], "/private/fixture", 1000,
                                            extra_env={"HOME": "/private/fixture"}, stdin_text="")

    def test_signed_out_fallback_preserves_local_help_and_the_private_profile(self):
        with patch("engine.stream.run_streaming_process", return_value={
                "code": 0, "stdout": "", "stderr": "Usage of agy:\n"}) as run:
            result = self.invoke({"status": "ERROR", "error": "authentication required"}, "/help")
        self.assertTrue(result["ok"])
        self.assertEqual(result["output"], "Usage of agy:\n")
        self.assertEqual(run.call_args.args[:2], (["/fixture/agy", "--help"], "/private/fixture"))

    def test_model_prose_and_misattributed_reports_do_not_count_as_commands(self):
        for fields in ({}, {"command": {}}, {"command": {"name": "config"}}):
            result = self.invoke({"status": "SUCCESS", "response": "prose", **fields}, "/help")
            self.assertFalse(result["ok"])
            self.assertEqual(result["output"], "")

    def test_interactive_menu_help_and_limits_do_not_start_a_session(self):
        examples = (("new", "clear", "Clear conversation", "live conversation"),
                    ("plan", "plan", "Plan carefully", "model turn"),
                    ("switch", "resume", "Browse and resume", "conversation picker"))
        with patch("engine.providers.resolve_binary") as resolve:
            for alias, name, menu_text, limit in examples:
                with self.subTest(alias=alias):
                    for cmd in ("/" + alias + " --help", "/help " + alias):
                        result = execute_slash(cmd)
                        self.assertTrue(result["ok"])
                        self.assertIn("/" + name, result["output"])
                        self.assertIn(menu_text, result["output"])
                    result = execute_slash("/" + alias)
                    self.assertEqual(result["code"], 2)
                    self.assertIn(limit, result["detail"])
            resolve.assert_not_called()

    def test_update_help_displays_the_native_synopsis_and_retains_native_exit_code(self):
        with patch("engine.providers.resolve_binary", return_value="/fixture/agy"), \
                patch("engine.stream.run_streaming_process", return_value={
                    "code": 2, "stdout": "", "stderr": "Usage of update:\n"}) as run:
            result = execute_slash("/update --help")
        self.assertTrue(result["ok"])
        self.assertEqual((result["nativeCode"], result["output"]), (2, "Usage of update:\n"))
        self.assertEqual(run.call_args.args[0], ["/fixture/agy", "update", "--help"])

    def test_report_profile_denies_model_tool_calls(self):
        from engine.antigravity import isolated_environment
        with isolated_environment(report_only=True) as env:
            config = Path(env["HOME"]) / ".gemini" / "config"
            hooks = json.loads((config / "hooks.json").read_text())
            rule = hooks["YAAM-text-only"]["PreToolUse"][0]
            self.assertEqual(rule["matcher"], "*")
            for name in ("run_command", "read_file", "call_mcp_tool"):
                with self.subTest(tool=name):
                    receipt = subprocess.run(shlex.split(rule["hooks"][0]["command"]),
                        cwd=config, input=json.dumps({"toolCall": {"name": name}}),
                        text=True, capture_output=True, check=True)
                    self.assertEqual(json.loads(receipt.stdout)["decision"], "deny")

    def test_completed_native_report_can_take_more_than_a_second_to_exit(self):
        from engine.permission_rpc import JSONLineProcess
        receipt = {"status": "SUCCESS", "command": {"name": "help"}, "response": "report\n"}
        source = "import sys,time; print(sys.argv[1], flush=True); time.sleep(1.25)"
        with patch("engine.providers.resolve_binary", return_value="/fixture/agy"), \
                patch("engine.permission_rpc.JSONLineProcess", side_effect=lambda argv, cwd, timeout_ms, env:
                      JSONLineProcess([sys.executable, "-c", source, json.dumps(receipt)], cwd, timeout_ms, env)):
            result = execute_slash("/help", timeout_ms=5000)
        self.assertEqual((result["code"], result["output"]), (0, "report\n"))


@unittest.skipUnless(os.environ.get("YAAM_RUN_ANTIGRAVITY_SLASH_LOCAL") == "1",
                     "Set YAAM_RUN_ANTIGRAVITY_SLASH_LOCAL=1 for the disposable-profile CLI audit")
class AntigravityDisposableProfileTests(unittest.TestCase):
    def test_chat_dispatch_for_each_printable_command_and_alias(self):
        from engine.antigravity_login import KEYRING_MARKERS
        from engine.providers import resolve_binary
        binary = resolve_binary("agy")
        self.assertIsNotNone(binary, "Install the agy CLI to run its local audit")
        with tempfile.TemporaryDirectory(dir=os.environ.get("YAAM_TEST_TMPDIR")) as directory:
            root = Path(directory)
            code = root / "code"
            shutil.copytree(Path(__file__).resolve().parents[1] / "engine", code / "engine",
                            ignore=shutil.ignore_patterns(".*", "__pycache__"))

            def invoke(gemini, command=None):
                with tempfile.TemporaryDirectory(dir=root) as case:
                    case = Path(case)
                    project, home = case / "project", case / "profile"
                    project.mkdir()
                    for relative in KEYRING_MARKERS:
                        marker = home / relative
                        marker.parent.mkdir(parents=True, exist_ok=True)
                        marker.touch()
                    env = {key: os.environ[key] for key in ("PATH", "SystemRoot") if key in os.environ}
                    env.update(PATH=str(Path(binary).parent) + os.pathsep + env.get("PATH", ""),
                               PYTHONPATH=str(code), PYTHONDONTWRITEBYTECODE="1",
                               HOME=str(home), USERPROFILE=str(home), CFFIXED_USER_HOME=str(home),
                               TMP=str(case), TEMP=str(case), TMPDIR=str(case), YAAM_CHAT_TEMP_DIR=str(case),
                               AGY_CLI_DISABLE_AUTO_UPDATE="1")
                    if gemini:
                        (home / ".gemini/antigravity-cli/settings.json").write_text('{"modelProvider":"gemini"}')
                        env.update(GEMINI_API_KEY="yaam-local-fixture", GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:1")
                    payload = {"provider": "antigravity", "cwd": str(project), "timeoutMs": 15000}
                    if command:
                        payload.update(input=command, prompt=command)
                        if command in ("/context", "/tasks"):
                            chat = project / "YAAM-data" / "chats" / "audit"
                            chat.mkdir(parents=True)
                            (chat / "audit.json").write_text(json.dumps({"id": "audit", "messages": []}))
                            payload.update(conversationId="audit", tasks=[])
                    args = ["-m", "engine.chat"] if command else ["-m", "engine", "slash-commands"]
                    proc = subprocess.run([sys.executable, *args], input=json.dumps(payload) + "\n",
                                          cwd=project, env=env, text=True, capture_output=True, timeout=60)
                    self.assertTrue(proc.stdout.strip(), proc.stderr)
                    event = json.loads(proc.stdout.splitlines()[-1])
                    return event["result"] if command else event

            for gemini in (False, True):
                entries = invoke(gemini)["commands"]
                self.assertIn("/models", [entry["name"] for entry in entries])
                cases = []
                for entry in entries:
                    for command in [entry["name"], *entry["aliases"]]:
                        cases.append((entry, command))
                        if entry.get("helpOnly") and gemini:
                            cases.append((entry, command + " --help"))
                with ThreadPoolExecutor(max_workers=4) as pool:
                    reports = pool.map(lambda case: invoke(gemini, case[1]), cases)
                    for (entry, command), result in zip(cases, reports):
                        with self.subTest(gemini=gemini, command=command):
                            self.assertTrue(result.get("slash") and result.get("sessionClosed"), result)
                            if command.endswith(" --help"):
                                self.assertTrue(result["ok"], result)
                                self.assertTrue(result["output"].strip())
                            elif entry.get("helpOnly") or entry.get("executionMode") == "composer":
                                self.assertEqual(result["code"], 2)
                                self.assertTrue(result["detail"])
                            elif entry.get("executionMode") == "context":
                                self.assertTrue(result["ok"], result)
                                self.assertTrue(result["output"].strip())
                            elif entry["name"] in ("/usage", "/credits") or (not gemini and entry["name"] not in {
                                    "/agents", "/help", "/plugin", "/changelog", "/conversations", "/mcp", "/remote-control"}):
                                self.assertFalse(result["ok"])
                                diagnostic = str(result.get("detail") or result.get("stderr")).lower()
                                self.assertRegex(diagnostic, r"api key|authenticat|sign in")
                            else:
                                self.assertTrue(result["ok"], result.get("detail") or result.get("stderr"))
                                self.assertTrue(result["output"].strip())


def _live_audit_enabled():
    """Online account checks require opt-in, even when the CLI is installed."""
    return os.environ.get("YAAM_RUN_ANTIGRAVITY_SLASH_LIVE") == "1"


class AntigravitySlashLiveTests(unittest.TestCase):
    def setUp(self):
        if not _live_audit_enabled():
            self.skipTest("Online Antigravity audit is opt-in: npm run test:antigravity-live")

    def test_every_advertised_command_and_alias_returns_visible_content(self):
        # Each adapter call creates its own private provider home. No global
        # sessions/configuration are loaded and no mutating TUI command is used.
        with tempfile.TemporaryDirectory(prefix="agy-slash-audit-", dir=os.environ.get("YAAM_TEST_TMPDIR")) as project:
            catalog = list_commands()
            self.assertTrue(catalog["ok"])
            self.assertTrue(catalog["commands"])
            # A retired model makes even /help fail before the CLI can run it.
            # Exercise an explicit effort from the signed-in account's catalog.
            available = model_catalog()
            self.assertTrue(available["ok"], available.get("errorKey"))
            choices = [(entry["id"], level) for entry in available["models"]
                       for level in entry["efforts"] if level != "default"]
            self.assertTrue(choices, "The CLI did not advertise a model with a selectable reasoning effort")
            model, effort = min(choices, key=lambda pair: pair[1] != "low")
            observations = []
            output_path = os.environ.get("YAAM_ANTIGRAVITY_SLASH_AUDIT_PATH")
            for item in catalog["commands"]:
                for command in (item["name"], *item.get("aliases", [])):
                    with self.subTest(command=command):
                        started = time.monotonic()
                        result = execute_slash(command, cwd=project, timeout_ms=30000,
                                               model=model, effort=effort)
                        observations.append({"command": command, "canonical": item["name"],
                                             "mode": "real CLI, private home and project", "ok": result["ok"],
                                             "code": result["code"], "nonempty": bool(result["output"].strip()),
                                             "outputCharacters": len(result["output"]),
                                             "seconds": round(time.monotonic() - started, 3),
                                             "error": result.get("stderr") or result.get("detail") or result.get("errorKey") or ""})
                        if output_path:
                            Path(output_path).write_text(json.dumps({"provider": "antigravity",
                                "model": model, "effort": effort,
                                "commandCount": len(catalog["commands"]), "observations": observations}, indent=2))
                        if item.get("helpOnly") or item.get("executionMode") in ("composer", "context"):
                            self.assertEqual(result["code"], 2)
                            self.assertTrue(result["detail"])
                            help_result = execute_slash(command + " --help", cwd=project, timeout_ms=30000)
                            self.assertTrue(help_result["ok"], help_result)
                            self.assertTrue(help_result["output"].strip())
                            continue
                        if item["name"] in ("/usage", "/credits") and not result["ok"]:
                            detail = result.get("detail") or result.get("stderr") or ""
                            if "not available with a Gemini API key" in detail:
                                continue
                        self.assertTrue(result["ok"], result.get("stderr") or result.get("detail") or result.get("errorKey"))
                        self.assertTrue(result["output"].strip())
                        if command == "/model":
                            self.assertIn(model, result["output"])
                        elif command == "/effort":
                            self.assertEqual(result["output"].strip(), effort)


class AntigravitySlashLivePolicyTests(unittest.TestCase):
    def run_audit(self, flag, result):
        environment = {"YAAM_ANTIGRAVITY_SLASH_AUDIT_PATH": ""}
        if flag is not None:
            environment["YAAM_RUN_ANTIGRAVITY_SLASH_LIVE"] = flag
        with patch.dict(os.environ, environment):
            if flag is None:
                os.environ.pop("YAAM_RUN_ANTIGRAVITY_SLASH_LIVE", None)
            available = {"ok": True, "models": [{"id": "custom", "efforts": ["default"]},
                                               {"id": "current-low", "efforts": ["low"]}]}
            with patch("engine.providers.resolve_binary", return_value="/fixture/agy"), \
                    patch(__name__ + ".model_catalog", return_value=available) as models, \
                    patch(__name__ + ".list_commands", return_value={"ok": True, "commands": [{"name": "/help"}]}) as catalog, \
                    patch(__name__ + ".execute_slash", return_value=result) as execute:
                outcome = unittest.TestResult()
                AntigravitySlashLiveTests("test_every_advertised_command_and_alias_returns_visible_content").run(outcome)
        if flag == "1":
            models.assert_called_once_with()
            self.assertEqual(execute.call_args.kwargs["model"], "current-low")
            self.assertEqual(execute.call_args.kwargs["effort"], "low")
        else:
            models.assert_not_called()
        return outcome, catalog, execute

    def test_installed_cli_does_not_enable_online_audit(self):
        for flag in (None, "", "0", "true"):
            with self.subTest(flag=flag):
                outcome, catalog, execute = self.run_audit(flag, {})
                self.assertEqual(outcome.testsRun, 1)
                self.assertEqual(len(outcome.skipped), 1)
                self.assertTrue(outcome.wasSuccessful())
                catalog.assert_not_called()
                execute.assert_not_called()

    def test_explicit_online_audit_keeps_service_failures_visible(self):
        error = "Eligibility check failed: UNAVAILABLE (code 503): The service is currently unavailable."
        outcome, catalog, execute = self.run_audit("1", {"ok": False, "code": 1, "output": "", "stderr": error})
        self.assertEqual(outcome.skipped, [])
        self.assertEqual(outcome.errors, [])
        self.assertEqual(len(outcome.failures), 1)
        self.assertIn(error, outcome.failures[0][1])
        catalog.assert_called_once_with()
        execute.assert_called_once()

    def test_explicit_online_audit_accepts_visible_success(self):
        outcome, catalog, execute = self.run_audit("1", {"ok": True, "code": 0, "output": "Available commands\n"})
        self.assertEqual(outcome.skipped, [])
        self.assertTrue(outcome.wasSuccessful(), outcome.errors or outcome.failures)
        catalog.assert_called_once_with()
        execute.assert_called_once()


if __name__ == "__main__":
    unittest.main()
