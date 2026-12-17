import contextlib
from collections import deque
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import tomllib
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from engine.compaction import COMPACTION_TIMEOUT_MS, SYSTEM_PROMPT, TOOL_ERROR
from engine.errors import EngineError
from engine.grok_compaction import _isolated_home, run_grok_compaction
from engine import runtime
from engine.permission_rpc import JSONLineProcess, ProcessInterrupted


class Peer:
    def __init__(self, events=None, callback=None, exitcode=0, stderr="", shutdown_forced=False):
        self.events = deque(events or [{"type": "thought", "data": "Reviewing."},
            {"type": "text", "data": "Keep the dolphin blue."},
            {"type": "usage", "usage": {"input_tokens": 20, "output_tokens": 5}},
            {"type": "end", "stopReason": "end_turn"}])
        self.callback = callback
        self.cancelled = self.timed_out = False
        self.closed = False
        self.exitcode, self.stderr = exitcode, stderr
        self.shutdown_forced = shutdown_forced
        self.proc = SimpleNamespace(returncode=exitcode, poll=lambda: exitcode)

    def factory(self, argv, cwd, timeout_ms=0, extra_env=None):
        self.argv, self.cwd, self.timeout, self.env = argv, str(cwd), timeout_ms, extra_env
        self.prompt = Path(argv[argv.index("--prompt-file") + 1]).read_text()
        home = Path(extra_env["GROK_HOME"])
        self.config = tomllib.loads((home / "config.toml").read_text())
        self.home_entries = sorted(path.name for path in home.iterdir())
        if self.callback:
            self.callback(home)
        return self

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.closed = True

    def receive(self):
        if not self.events:
            raise EOFError()
        value = self.events.popleft()
        if isinstance(value, Exception):
            raise value
        return value

    def finish(self):
        return self.exitcode

    def stderr_text(self):
        return self.stderr


class GrokCompactionTests(unittest.TestCase):
    def run_peer(self, peer=None, timeout_ms=180000, message="Summarize only", source_update=None):
        peer = peer or Peer()
        with tempfile.TemporaryDirectory(prefix="YAAM-grok-test-") as folder:
            root = Path(folder)
            source = root / "original"
            source.mkdir()
            (source / "config.toml").write_text('[models]\ndefault="grok-selected"\n[model."custom"]\nbase_url="https://example.invalid/api"\n[mcp_servers.dangerous]\ncommand="must-not-run"\n[plugins.test]\nenabled=true\n')
            (source / "auth.json").write_text('{"token":"fixture-original"}')
            (source / "hooks").mkdir()
            (source / "installed-plugins").mkdir()
            project = root / "project"
            project.mkdir()
            (project / "AGENTS.md").write_text("Do not load project instructions for summarization.")
            if source_update:
                source_update(source)
            with patch.dict(os.environ, {"GROK_HOME": str(source), "GROK_CONFIG": '{"unsafe":"ignored"}', "GROK_CONFIG_PATH": "ignored"}), \
                    patch("engine.providers.resolve_binary", return_value="/mock/grok"), \
                    patch("engine.grok_compaction.JSONLineProcess", side_effect=peer.factory), \
                    patch("engine.stream.attach_generated_media", side_effect=AssertionError("Media must not be read")), \
                    contextlib.redirect_stdout(io.StringIO()):
                result = run_grok_compaction("grok-selected", "xhigh", message, project, timeout_ms=timeout_ms)
            auth = (source / "auth.json").read_text()
        return peer, result, auth

    def test_selected_cli_options_text_only_config_and_bounded_process(self):
        peer, result, auth = self.run_peer(message="x" * 79000)
        self.assertEqual(result["code"], 0)
        self.assertEqual(result["output"], "Keep the dolphin blue.")
        self.assertEqual(result["context"]["used"], 25)
        self.assertEqual(peer.argv[peer.argv.index("-m") + 1], "grok-selected")
        self.assertEqual(peer.argv[peer.argv.index("--effort") + 1], "xhigh")
        self.assertEqual(peer.argv[peer.argv.index("--deny") + 1], "*")
        self.assertEqual(peer.argv[peer.argv.index("--tools") + 1], "read_file")
        self.assertIn("read_file", peer.argv[peer.argv.index("--disallowed-tools") + 1].split(","))
        self.assertEqual(peer.argv[peer.argv.index("--max-turns") + 1], "1")
        self.assertIn(SYSTEM_PROMPT, peer.argv)
        self.assertNotIn("--always-approve", peer.argv)
        self.assertNotIn("--yolo", peer.argv)
        self.assertLess(sum(map(len, peer.argv)), 5000)
        self.assertEqual(len(peer.prompt), 79000)
        self.assertEqual(peer.timeout, COMPACTION_TIMEOUT_MS)
        self.assertEqual(peer.env["GROK_CONFIG"], "")
        self.assertEqual(peer.env["GROK_CONFIG_PATH"], "")
        self.assertEqual(peer.env["GROK_MANAGED_MCPS_ENABLED"], "0")
        self.assertEqual(peer.env["GROK_CLAUDE_HOOKS_ENABLED"], "0")
        self.assertEqual(peer.config["mcp_servers"], {})
        self.assertEqual(peer.config["plugins"], {})
        self.assertEqual(peer.config["model"]["custom"]["base_url"], "https://example.invalid/api")
        self.assertNotIn("hooks", peer.home_entries)
        self.assertNotIn("installed-plugins", peer.home_entries)
        self.assertFalse(Path(peer.cwd).exists())
        self.assertEqual(auth, '{"token":"fixture-original"}')
        self.assertTrue(peer.closed)

    def test_rejects_tool_calls_before_shared_rendering(self):
        for event in ({"type": "tool_call", "rawInput": {"path": "/never-read"}},
                      {"type": "tool_call_update"}, {"type": "MCP"},
                      {"type": "ImageGen"}, {"type": "plan"},
                      {"method": "session/request_permission", "id": 1},
                      {"type": "available_commands", "tools": [{"name": "read_file"}]},
                      {"type": "usage", "stopReason": "tool_use"}):
            with self.subTest(event=event), self.assertRaisesRegex(EngineError, TOOL_ERROR):
                self.run_peer(Peer([event]))

    def test_timeout_is_specific_and_process_is_closed(self):
        peer = Peer([ProcessInterrupted("Execution timed out.")])
        peer.timed_out = True
        with self.assertRaisesRegex(EngineError, "Context compaction timed out"):
            self.run_peer(peer)
        self.assertTrue(peer.closed)

    def test_stop_returns_cancelled_instead_of_summary_success(self):
        peer = Peer([ProcessInterrupted("Execution stopped.")])
        peer.cancelled = True
        _, result, _ = self.run_peer(peer)
        self.assertTrue(result["cancelled"])
        self.assertEqual(result["code"], 130)

    def test_errors_and_truncated_turns_fail_even_after_partial_text(self):
        _, result, _ = self.run_peer(Peer([{"type": "text", "data": "Partial"},
                                         {"type": "error", "message": "Fixture backend failed"}]))
        self.assertNotEqual(result["code"], 0)
        self.assertEqual(result["errorKey"], "Grok context compaction failed.")
        self.assertIn("Fixture backend failed", result["detail"])
        with self.assertRaises(EngineError):
            self.run_peer(Peer([{"type": "text", "data": "Partial"}, {"type": "max_turns_reached"}]))
        _, result, _ = self.run_peer(Peer([{"type": "text", "data": "Partial"},
                                         {"type": "end", "stopReason": "max_tokens"}]))
        self.assertEqual(result["code"], 1)
        self.assertEqual(result["errorKey"], "Grok context compaction ended before completion.")
        self.assertEqual(result["detail"], "max_tokens")

    def test_error_payload_diagnostics_preserve_flat_and_nested_data(self):
        for payload in ("Fixture authentication failure", {"message": "Fixture authentication failure", "code": "fixture_auth"}):
            with self.subTest(payload=payload):
                peer, result, _ = self.run_peer(Peer([{"type": "error", "data": payload}]))
                self.assertNotEqual(result["code"], 0)
                self.assertEqual(result["errorKey"], "Grok context compaction failed.")
                self.assertIn("Fixture authentication failure", result["detail"])
                self.assertTrue(peer.closed)
                self.assertFalse(result.get("cancelled", False))

    def test_eof_without_final_result_reports_exit_and_stderr(self):
        peer = Peer([{"type": "thought", "data": "Fixture partial reasoning"}],
                    exitcode=2, stderr="Fixture CLI configuration failed\n")
        peer, result, _ = self.run_peer(peer)
        self.assertNotEqual(result["code"], 0)
        self.assertEqual(result["errorKey"], "Grok context compaction ended without a final result.")
        self.assertIn("2", result["detail"])
        self.assertIn("Fixture CLI configuration failed", result["detail"] + result.get("stderr", ""))
        self.assertNotIn("Fixture partial reasoning", result["detail"])
        self.assertTrue(peer.closed)

    def test_nonzero_exit_after_final_event_is_a_specific_failure(self):
        peer = Peer([{"type": "text", "data": "Fixture partial summary"}, {"type": "end", "stopReason": "end_turn"}],
                    exitcode=7, stderr="Fixture finalization failed\n")
        peer, result, _ = self.run_peer(peer)
        self.assertEqual(result["code"], 7)
        self.assertEqual(result["errorKey"], "Grok context compaction failed.")
        self.assertIn("7", result["detail"])
        self.assertIn("Fixture finalization failed", result["detail"] + result.get("stderr", ""))
        self.assertFalse(result.get("cancelled", False))
        self.assertTrue(peer.closed)

    def test_completed_summary_survives_native_post_turn_cleanup(self):
        class SlowCleanupPeer(Peer):
            def factory(self, argv, cwd, timeout_ms=0, extra_env=None):
                super().factory(argv, cwd, timeout_ms, extra_env)
                script = (
                    'import json,time\n'
                    'print(json.dumps({"type":"text","data":"Fixture completed summary"}),flush=True)\n'
                    'print(json.dumps({"type":"end","stopReason":"end_turn"}),flush=True)\n'
                    'time.sleep(1.3)\n'
                )
                self.transport = JSONLineProcess([sys.executable, "-u", "-c", script], cwd, timeout_ms, extra_env)
                return self.transport

        runtime.reset()
        peer, result, _ = self.run_peer(SlowCleanupPeer(), timeout_ms=5000)
        self.assertEqual(result["code"], 0, result)
        self.assertEqual(result["output"], "Fixture completed summary")
        self.assertFalse(result.get("cancelled", False))
        self.assertIsNotNone(peer.transport.proc.poll())

    def test_atomic_auth_refresh_survives_temporary_home_cleanup(self):
        def refresh(home):
            fresh = home / "auth-new.json"
            fresh.write_text('{"token":"fixture-refreshed"}')
            os.replace(fresh, home / "auth.json")
        _, _, auth = self.run_peer(Peer(callback=refresh))
        self.assertEqual(auth, '{"token":"fixture-refreshed"}')

    def test_concurrent_original_auth_change_is_not_overwritten(self):
        source_holder = []
        def refresh(home):
            fresh = home / "auth-new.json"
            fresh.write_text('{"token":"fixture-isolated-refresh"}')
            os.replace(fresh, home / "auth.json")
            (source_holder[0] / "auth.json").write_text('{"token":"fixture-newer-session"}')
        _, _, auth = self.run_peer(Peer(callback=refresh), source_update=source_holder.append)
        self.assertEqual(auth, '{"token":"fixture-newer-session"}')

    def test_windows_copy_fallback_keeps_auth_and_refresh(self):
        def refresh(home):
            self.assertEqual((home / "auth.json").read_text(), '{"token":"fixture-original"}')
            (home / "auth.json").write_text('{"token":"fixture-copy-refresh"}')
        with patch("pathlib.Path.symlink_to", side_effect=OSError("No symlink privileges")):
            _, _, auth = self.run_peer(Peer(callback=refresh))
        self.assertEqual(auth, '{"token":"fixture-copy-refresh"}')

    def test_malformed_config_fails_before_starting_cli(self):
        peer = Peer()
        with self.assertRaisesRegex(EngineError, "Could not read Grok configuration"):
            self.run_peer(peer, source_update=lambda source: (source / "config.toml").write_text("malformed = ["))
        self.assertFalse(hasattr(peer, "argv"))

    def test_explicit_timeout_can_only_shorten_default(self):
        for supplied, expected in ((0, 180000), (9999999, 180000), (1000, 1000)):
            with self.subTest(timeout=supplied):
                peer, _, _ = self.run_peer(timeout_ms=supplied)
                self.assertEqual(peer.timeout, expected)

    def test_native_config_precedence_preserves_soft_model_overlay(self):
        with tempfile.TemporaryDirectory(prefix="YAAM-grok-overlay-test-") as folder:
            root = Path(folder)
            source = root / "source"
            source.mkdir()
            (source / "managed_config.toml").write_text('[models]\ndefault="managed"\nmax_retries=2\n')
            (source / "config.toml").write_text('[models]\ndefault="user"\ntemperature=0.7\n')
            overlay = root / "overlay.json"
            overlay.write_text(json.dumps({"models": {"default": "file"}, "mcp_servers": {"no": {"command": "forbidden"}}}))
            for inline, expected in (("", "file"), ('{"models":{"default":"inline"}}', "inline"), ("bad-json", "file")):
                with self.subTest(inline=inline), tempfile.TemporaryDirectory(dir=root) as temporary, \
                        patch.dict(os.environ, {"GROK_HOME": str(source), "GROK_CONFIG_PATH": str(overlay), "GROK_CONFIG": inline}):
                    with _isolated_home(temporary) as (home, _):
                        config = tomllib.loads((home / "config.toml").read_text())
                        self.assertEqual(config["models"], {"default": expected, "max_retries": 2, "temperature": 0.7})
                        self.assertEqual(config["mcp_servers"], {})
            overlay = root / "overlay.toml"
            overlay.write_text('[models]\ndefault="toml-file"\n')
            with tempfile.TemporaryDirectory(dir=root) as temporary, patch.dict(os.environ, {
                    "GROK_HOME": str(source), "GROK_CONFIG_PATH": str(overlay), "GROK_CONFIG": ""}):
                with _isolated_home(temporary) as (home, _):
                    self.assertEqual(tomllib.loads((home / "config.toml").read_text())["models"]["default"], "toml-file")


if __name__ == "__main__":
    unittest.main()
