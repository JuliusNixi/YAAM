import io
import json
import os
import re
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.chat import main
from engine.errors import EngineError
from engine.slash import (
    execute_slash,
    filter_commands,
    find_command,
    is_slash_prompt,
    list_commands,
    match_slash,
    missing_parameters,
    parameters_from_help,
    parse_help,
    parse_invocation,
    slash_source,
)
from engine.transcript import parse_command_help

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures" / "slash"

EXPECTED = {
    "claude": {
        "help": "claude-help.txt",
        "slash": "claude-slash-help.txt",
        "cli": [
            "/agents", "/attach", "/auth", "/auto-mode", "/doctor", "/gateway", "/import",
            "/install", "/logs", "/mcp", "/plugin", "/project", "/respawn", "/rm",
            "/setup-token", "/stop", "/ultrareview", "/update",
        ],
        "slash_names": [
            "/add-dir", "/agents", "/bug", "/clear", "/compact", "/config", "/context",
            "/cost", "/doctor", "/exit", "/export", "/help", "/init", "/login", "/logout",
            "/mcp", "/memory", "/model", "/permissions", "/plan", "/review", "/status",
            "/usage",
        ],
        "binary": "claude",
    },
    "openai": {
        "help": "codex-help.txt",
        "slash": "codex-slash-help.txt",
        "cli": [
            "/agents", "/app", "/app-server", "/apply", "/archive", "/cloud", "/completion",
            "/debug", "/delete", "/doctor", "/exec", "/exec-server", "/features", "/fork",
            "/help", "/login", "/logout", "/mcp", "/migrate-rollouts", "/plugin", "/queue",
            "/remote-control", "/resume", "/review", "/sandbox", "/unarchive", "/update",
        ],
        "slash_names": [
            "/clear", "/compact", "/copy", "/diff", "/exit", "/feedback", "/fork", "/help",
            "/init", "/logout", "/mcp", "/mention", "/model", "/new", "/permissions",
            "/plan", "/quit", "/resume", "/review", "/status",
        ],
        "binary": "codex",
    },
    "grok": {
        "help": "grok-help.txt",
        "slash": "grok-slash-help.txt",
        "cli": [
            "/agent", "/clone", "/completions", "/cursor-worker", "/dashboard", "/doctor",
            "/du", "/export", "/help", "/inspect", "/leader", "/login", "/logout", "/mcp",
            "/memory", "/models", "/plugin", "/sessions", "/setup", "/trace", "/update",
            "/usage", "/version", "/worktree", "/wrap",
        ],
        "slash_names": [
            "/doctor", "/export", "/help", "/login", "/logout", "/mcp", "/memory",
            "/models", "/sessions", "/update", "/usage",
        ],
        "binary": "grok",
    },
}


def names(commands):
    return {item["name"] for item in commands}


def load_help(filename):
    return (FIXTURES / filename).read_text(encoding="utf-8")


def advertised_cli_names(text):
    """Read the native command-column names independently of YAAM's parser."""
    from engine.slash import plain_terminal_output
    section = plain_terminal_output(text).partition("Commands:\n")[2]
    section = re.split(r"\n(?=\S)", section, maxsplit=1)[0]
    return {"/" + name for name in re.findall(r"^  ([A-Za-z][\w-]*)", section, re.M)}


class SlashParseTests(unittest.TestCase):
    def test_help_dumps_expose_every_cli_command_for_all_providers(self):
        for provider, spec in EXPECTED.items():
            parsed = parse_command_help(load_help(spec["help"]))
            with self.subTest(provider=provider):
                self.assertEqual(names(parsed), set(spec["cli"]), parsed)
                self.assertEqual(advertised_cli_names(load_help(spec["help"])), set(spec["cli"]))
                for item in parsed:
                    self.assertTrue(item["name"].startswith("/"), item)
                    self.assertTrue(item["usage"].startswith(item["name"]), item)
                    self.assertTrue(item["description"], item)
                    self.assertIsInstance(item["parameters"], list)
                    for parameter in item["parameters"]:
                        self.assertTrue(parameter["name"], parameter)
                        self.assertIsInstance(parameter["optional"], bool)

    def test_slash_help_exposes_every_repl_command_and_parameters(self):
        for provider, spec in EXPECTED.items():
            parsed = parse_help(load_help(spec["slash"]))
            with self.subTest(provider=provider):
                self.assertEqual(names(parsed), set(spec["slash_names"]), parsed)
                for item in parsed:
                    self.assertTrue(item["description"], item)
                    if "[" in item["usage"] or "<" in item["usage"]:
                        self.assertTrue(item["parameters"], item)
        compact = next(item for item in parse_help(load_help("claude-slash-help.txt"))
                       if item["name"] == "/compact")
        self.assertEqual(compact["usage"], "/compact [instructions]")
        self.assertEqual(compact["parameters"], [{"name": "instructions", "optional": True}])
        attach = next(item for item in parse_help(load_help("claude-help.txt"))
                      if item["name"] == "/attach")
        self.assertEqual(attach["parameters"][0]["name"], "id")
        self.assertFalse(attach["parameters"][0]["optional"])
        plugin = next(item for item in parse_help(load_help("claude-help.txt"))
                      if item["name"] == "/plugin")
        self.assertIn("/plugins", plugin["aliases"])
        stop = next(item for item in parse_help(load_help("claude-help.txt"))
                    if item["name"] == "/stop")
        self.assertIn("/kill", stop["aliases"])
        exec_cmd = next(item for item in parse_help(load_help("codex-help.txt"))
                        if item["name"] == "/exec")
        self.assertIn("/e", exec_cmd["aliases"])
        apply_cmd = next(item for item in parse_help(load_help("codex-help.txt"))
                         if item["name"] == "/apply")
        self.assertIn("/a", apply_cmd["aliases"])
        du = next(item for item in parse_help(load_help("grok-help.txt")) if item["name"] == "/du")
        self.assertIn("/disk-usage", du["aliases"])
        version = next(item for item in parse_help(load_help("grok-help.txt"))
                       if item["name"] == "/version")
        self.assertIn("/v", version["aliases"])

    def test_filter_matches_prefix_aliases_and_descriptions(self):
        commands = parse_help(load_help("codex-help.txt"))
        self.assertIn("/login", names(filter_commands(commands, "/log")))
        self.assertIn("/logout", names(filter_commands(commands, "out")))
        self.assertIn("/exec", names(filter_commands(commands, "/e")))
        self.assertTrue(all(item["name"].startswith("/mcp") or "mcp" in item["description"].lower()
                            for item in filter_commands(commands, "mcp")))

    def test_listing_stops_after_the_first_successful_help_probe(self):
        calls = []

        def fake(_binary, args, _cwd, _timeout):
            calls.append(args)
            if args == ("--help",):
                return load_help("claude-help.txt")
            return "Commands:\n  ignored        should not be parsed"

        with patch("engine.slash.resolve_binary", return_value="/bin/claude"), \
                patch("engine.slash._native_adapter", return_value=None), \
                patch("engine.slash._run_help", side_effect=fake), \
                patch("engine.slash.command_help", return_value=""):
            result = list_commands("claude")
        self.assertEqual(calls, [("--help",)])
        self.assertEqual(names(result["commands"]), set(EXPECTED["claude"]["cli"]))

    def test_probe_passthrough_does_not_spawn_a_cli(self):
        text = load_help("grok-help.txt")
        with patch("engine.slash.subprocess.run") as run:
            result = list_commands("grok", probe=text)
        run.assert_not_called()
        self.assertTrue(result["ok"])
        self.assertEqual(result["errors"], [])
        self.assertEqual(names(result["commands"]), set(EXPECTED["grok"]["cli"]))

    def test_catalog_tracks_commands_added_and_removed_by_cli_updates(self):
        original = load_help("claude-help.txt")
        updated = re.sub(r"^  project[^\n]*", "  purge [options] [path]                Delete project state", original, flags=re.M)
        for text, expected in (
            (original, set(EXPECTED["claude"]["cli"])),
            (updated, (set(EXPECTED["claude"]["cli"]) - {"/project"}) | {"/purge"}),
        ):
            with self.subTest(expected=sorted(expected)), \
                    patch("engine.slash._native_adapter", return_value=None), \
                    patch("engine.slash.resolve_binary", return_value="/fixture/claude"), \
                    patch("engine.slash._run_help", return_value=text), \
                    patch("engine.slash.command_help", return_value=""):
                result = list_commands("claude")
            self.assertEqual(names(result["commands"]), expected)
            self.assertEqual(advertised_cli_names(text), expected)

    def test_cli_lists_commands_from_a_help_probe(self):
        text = load_help("claude-help.txt")
        proc = subprocess.run(
            [sys.executable, "-m", "engine", "slash-commands"],
            input=json.dumps({"provider": "claude", "probe": text, "query": "/doc"}),
            text=True, capture_output=True, cwd=ROOT, timeout=10,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["errors"], [])
        self.assertEqual(names(result["commands"]), {"/doctor"})

    def test_cli_lists_every_command_when_query_is_empty(self):
        for provider, spec in EXPECTED.items():
            with self.subTest(provider=provider):
                proc = subprocess.run(
                    [sys.executable, "-m", "engine", "slash-commands"],
                    input=json.dumps({"provider": provider, "probe": load_help(spec["help"])}),
                    text=True, capture_output=True, cwd=ROOT, timeout=10,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                result = json.loads(proc.stdout)
                self.assertEqual(names(result["commands"]), set(spec["cli"]))


class SlashExecuteTests(unittest.TestCase):
    def test_prompt_detection_and_invocation(self):
        self.assertTrue(is_slash_prompt("/doctor"))
        self.assertTrue(is_slash_prompt("  /mcp add foo"))
        self.assertFalse(is_slash_prompt("please /doctor"))
        self.assertFalse(is_slash_prompt("/"))
        self.assertEqual(parse_invocation("/mcp add 'my server'")["args"], ["add", "my server"])
        stuffed = "Continue this conversation\nCurrent user message (JSON):\n{\"content\": \"/doctor\"}"
        self.assertFalse(is_slash_prompt(stuffed))
        self.assertEqual(slash_source({"prompt": stuffed, "input": "/doctor"}), "/doctor")
        self.assertEqual(slash_source({"prompt": stuffed}), stuffed)
        self.assertEqual(slash_source({"input": "> a quote\n\n/doctor", "sourceText": "/doctor"}), "/doctor")
        self.assertTrue(is_slash_prompt("/plugin:action"))

    def test_match_requires_a_catalog_command_or_alias(self):
        commands = parse_help(load_help("claude-help.txt"))
        self.assertEqual(match_slash(commands, "/doctor")["name"], "doctor")
        self.assertEqual(match_slash(commands, "/plugins")["command"]["name"], "/plugin")
        self.assertEqual(match_slash(commands, "/kill abc")["name"], "kill")
        self.assertIsNone(match_slash(commands, "/my-skill"))
        self.assertIsNone(match_slash(commands, "/my-skill what's new?"))
        self.assertIsNone(find_command(commands, "unknown"))

    def test_subcommand_help_exposes_required_and_optional_arguments(self):
        usage = parameters_from_help(load_help("grok-usage-help.txt"), "usage")
        self.assertEqual(usage, [
            {"name": "SESSION_ID", "optional": False},
            {"name": "TURN", "optional": True},
        ])
        self.assertEqual(missing_parameters({"parameters": usage}, []), ["<SESSION_ID>"])
        self.assertEqual(missing_parameters({"parameters": usage}, ["sess-1"]), [])
        self.assertEqual(missing_parameters({"parameters": usage}, ["sess-1", "2"]), [])
        attach = parameters_from_help(load_help("claude-attach-help.txt"), "attach")
        self.assertEqual(attach, [{"name": "id", "optional": False}])
        apply_cmd = parameters_from_help(load_help("codex-apply-help.txt"), "apply")
        self.assertEqual(apply_cmd, [{"name": "TASK_ID", "optional": False}])
        clone = parameters_from_help(load_help("grok-clone-help.txt"), "clone")
        self.assertEqual(clone, [
            {"name": "URL", "optional": False},
            {"name": "DIR", "optional": True},
        ])
        queue = parameters_from_help(load_help("codex-queue-help.txt"), "queue")
        self.assertEqual(queue, [
            {"name": "thread", "optional": False, "flag": True},
            {"name": "message", "optional": False, "flag": True},
        ])
        self.assertEqual(missing_parameters({"parameters": queue}, []), ["--thread", "--message"])
        self.assertEqual(missing_parameters({"parameters": queue}, ["--thread", "abc", "--message", "hi"]), [])

    def test_execute_refuses_missing_required_arguments_without_spawning(self):
        with patch("engine.slash.resolve_binary", return_value="/bin/grok"), \
                patch("engine.slash.command_help", return_value=load_help("grok-usage-help.txt")), \
                patch("engine.slash.run_streaming_process") as run:
            result = execute_slash("grok", "/usage")
        run.assert_not_called()
        self.assertEqual(result["code"], 2)
        self.assertEqual(result["errorKey"], "Missing required arguments: {args}.")
        self.assertEqual(result["vars"]["args"], "<SESSION_ID>")
        self.assertEqual(result["detail"], "/usage <SESSION_ID> [TURN]")
        self.assertFalse(result["stdout"])
        self.assertFalse(result["output"])

    def test_execute_forwards_required_arguments_and_flags(self):
        with patch("engine.slash.resolve_binary", return_value="/bin/grok"), \
                patch("engine.slash.command_help", return_value=load_help("grok-usage-help.txt")), \
                patch("engine.slash.run_streaming_process",
                      return_value={"code": 0, "stdout": "tokens\n", "stderr": ""}) as run:
            result = execute_slash("grok", "/usage sess-1 2")
        self.assertEqual(run.call_args.args[0], ["/bin/grok", "usage", "sess-1", "2"])
        self.assertEqual(result["output"], "tokens")
        with patch("engine.slash.resolve_binary", return_value="/bin/codex"), \
                patch("engine.slash.command_help", return_value=load_help("codex-queue-help.txt")), \
                patch("engine.slash.run_streaming_process",
                      return_value={"code": 0, "stdout": "queued\n", "stderr": ""}) as run:
            result = execute_slash("openai", "/queue --thread abc --message hello")
        self.assertEqual(run.call_args.args[0], ["/bin/codex", "queue", "--thread", "abc", "--message", "hello"])
        self.assertEqual(result["output"], "queued")
        with patch("engine.slash.resolve_binary", return_value="/bin/claude"), \
                patch("engine.slash.command_help", return_value=load_help("claude-attach-help.txt")), \
                patch("engine.slash.run_streaming_process") as run:
            missing = execute_slash("claude", "/attach")
        run.assert_not_called()
        self.assertEqual(missing["vars"]["args"], "<id>")

    def test_execute_forwards_the_raw_command_to_each_provider_binary(self):
        for provider, binary, prompt, argv in (
            ("claude", "/bin/claude", "/doctor", ["/bin/claude", "doctor"]),
            ("grok", "/bin/grok", "/usage", ["/bin/grok", "usage"]),
            ("openai", "/bin/codex", "/mcp list", ["/bin/codex", "mcp", "list"]),
        ):
            with self.subTest(provider=provider), \
                    patch("engine.slash.resolve_binary", return_value=binary), \
                    patch("engine.slash.command_help", return_value=""), \
                    patch("engine.slash.run_streaming_process",
                          return_value={"code": 0, "stdout": "ok from cli\n", "stderr": ""}) as run:
                result = execute_slash(provider, prompt, cwd="/tmp/project")
            self.assertEqual(result["code"], 0)
            self.assertEqual(result["output"], "ok from cli")
            self.assertTrue(result["slash"])
            self.assertEqual(result["argv"], argv)
            self.assertEqual(run.call_args.args[0], argv)
            self.assertEqual(str(run.call_args.args[1]), "/tmp/project")

    def test_execute_dispatch_covers_every_cli_command_for_all_providers(self):
        for provider, spec in EXPECTED.items():
            binary = f"/bin/{spec['binary']}"
            parsed = parse_help(load_help(spec["help"]))
            self.assertEqual(names(parsed), set(spec["cli"]))
            for item in parsed:
                prompt = item["name"]
                from engine.slash_legacy import prepare_command
                prepared = prepare_command(provider, {"name": item["name"][1:], "args": []})
                expected_argv = [binary, item["name"][1:], *prepared["args"]]
                if provider == "openai" and item["name"] == "/exec":
                    expected_argv.append("--skip-git-repo-check")
                with self.subTest(provider=provider, command=item["name"]), \
                        patch("engine.slash.resolve_binary", return_value=binary), \
                        patch("engine.slash.command_help", return_value=""), \
                        patch("engine.slash.run_streaming_process",
                              return_value={"code": 0, "stdout": f"{item['name']} ok\n", "stderr": ""}) as run:
                    result = execute_slash(provider, prompt, cwd="/tmp/project")
                self.assertEqual(run.call_args.args[0], expected_argv)
                self.assertEqual(result["argv"], expected_argv)
                self.assertTrue(result["slash"])
                self.assertEqual(result["output"], f"{item['name']} ok")

    def test_unknown_provider_and_missing_binary_error(self):
        with self.assertRaisesRegex(EngineError, "Unknown provider"):
            list_commands("gemini")
        with patch("engine.slash.resolve_binary", return_value=None):
            with self.assertRaisesRegex(EngineError, "codex CLI was not found"):
                execute_slash("openai", "/doctor")

    def test_chat_matching_slash_input_is_forwarded_not_the_stuffed_prompt(self):
        catalog = parse_help(load_help("claude-help.txt"))
        payload = {
            "requestId": "slash-doctor",
            "provider": "claude",
            "prompt": "Continue this conversation\nCurrent user message (JSON):\n{\"content\":\"/doctor\"}",
            "input": "/doctor",
            "cwd": str(ROOT),
        }
        output = io.StringIO()
        with patch("engine.slash.list_commands", return_value={"ok": True, "commands": catalog, "errors": []}), \
                patch("engine.slash.execute_slash", return_value={
                    "code": 0, "stdout": "healthy\n", "output": "healthy", "stderr": "",
                    "slash": True, "argv": ["claude", "doctor"],
                }) as execute, \
                patch("engine.chat.run_llm_cli") as llm, \
                patch("sys.stdin", io.StringIO(json.dumps(payload))), \
                patch("sys.stdout", output):
            self.assertEqual(main(), 0)
        execute.assert_called_once()
        self.assertEqual(execute.call_args.args[1], "/doctor")
        llm.assert_not_called()
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertTrue(events[-1]["result"]["ok"])
        self.assertTrue(events[-1]["result"]["slash"])

    def test_unknown_slash_token_stays_an_llm_prompt(self):
        catalog = parse_help(load_help("claude-help.txt"))
        payload = {
            "requestId": "slash-skill",
            "provider": "claude",
            "prompt": "Continue this conversation",
            "input": "/my-skill",
            "cwd": str(ROOT),
        }
        output = io.StringIO()
        with patch.dict(os.environ, {"YAAM_CHAT_MESSAGE_URL": "", "YAAM_CHAT_MESSAGE_TOKEN": ""}), \
                patch("engine.slash.list_commands", return_value={"ok": True, "commands": catalog, "errors": []}), \
                patch("engine.slash.execute_slash") as execute, \
                patch("engine.chat.run_llm_cli", return_value={
                    "code": 0, "stdout": "skill ran", "output": "skill ran", "stderr": "",
                }) as llm, \
                patch("sys.stdin", io.StringIO(json.dumps(payload))), \
                patch("sys.stdout", output):
            self.assertEqual(main(), 0)
        execute.assert_not_called()
        llm.assert_called_once()
        self.assertEqual(llm.call_args.args[3], "Continue this conversation")

    def test_live_cli_catalog_matches_the_installed_versions_help(self):
        from engine.providers import cli_env, resolve_binary

        for provider, spec in EXPECTED.items():
            binary = resolve_binary(spec["binary"]) or shutil.which(spec["binary"])
            with self.subTest(provider=provider):
                if not binary:
                    self.skipTest(f"{spec['binary']} CLI was not found")
                native = subprocess.run([binary, "--help"], cwd=ROOT, env=cli_env(),
                                        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=10)
                self.assertEqual(native.returncode, 0, native.stderr)
                expected = advertised_cli_names(native.stdout + "\n" + native.stderr)
                self.assertTrue(expected, "The installed CLI did not advertise any commands")
                result = list_commands(provider, cwd=ROOT)
                self.assertTrue(result["ok"], result)
                cli = [item for item in result["commands"] if item.get("cliCommand")] if provider in ("claude", "openai") else result["commands"]
                found = names(cli)
                # Saved help fixtures test historical formats separately. A
                # CLI update may legitimately add or remove public commands.
                self.assertEqual(found, expected)
                for item in result["commands"]:
                    self.assertTrue(item["description"], item)


if __name__ == "__main__":
    unittest.main()
