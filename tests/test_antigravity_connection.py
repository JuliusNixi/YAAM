"""Antigravity connection probes never wait for input or publish account data."""
from contextlib import nullcontext
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine.antigravity import _probe, catalog, connection_status, execute_slash, list_commands, usage


class AntigravityConnectionTests(unittest.TestCase):
    def status(self, process):
        with patch("engine.providers.resolve_binary", return_value="/fixture/agy"), \
                patch("engine.antigravity._probe", return_value=process):
            return connection_status()

    def test_missing_binary_explains_installation_without_running_probe(self):
        with patch("engine.providers.resolve_binary", return_value=None), \
                patch("engine.antigravity._probe") as probe:
            result = connection_status()
        self.assertFalse(result["ok"])
        self.assertFalse(result["installed"])
        self.assertEqual(result["vars"], {"command": "agy", "name": "Google Antigravity"})
        self.assertIn("command was not found", result["errorKey"])
        probe.assert_not_called()

    def test_successful_catalog_is_connected_without_returning_cli_output(self):
        result = self.status(subprocess.CompletedProcess([], 0, "fixture\tFixture Model\n", "account-private"))
        self.assertEqual(result, {"ok": True, "installed": True, "connected": True})

    def test_tabs_in_diagnostics_and_partial_catalogs_do_not_prove_login(self):
        for output, error, code in (
            ("Not logged in\tPlease sign in", "", 0),
            ("fixture\tFixture Model", "Authentication required", 0),
            ("fixture\tFixture Model", "", 1),
            ("some diagnostic\twith a tab", "", 0),
        ):
            with self.subTest(output=output, error=error, code=code):
                self.assertFalse(self.status(subprocess.CompletedProcess([], code, output, error))["ok"])

    def test_explicit_auth_failure_gives_interactive_login_hint_without_raw_output(self):
        for diagnostic in ("Authentication required", "Not authenticated", "Not logged in", "Sign-in required",
                           "Please sign in to view available models. Launch the CLI without arguments to sign in."):
            for stream in ("stdout", "stderr"):
                with self.subTest(diagnostic=diagnostic, stream=stream):
                    output = {"stdout": "", "stderr": ""}
                    output[stream] = f"{diagnostic}: private-account@example.test secret-fixture"
                    result = self.status(subprocess.CompletedProcess([], 1, **output))
                    self.assertFalse(result["ok"])
                    self.assertTrue(result["installed"])
                    self.assertEqual(result["vars"], {"name": "Google Antigravity", "hint": "agy"})
                    self.assertIn("not logged in", result["errorKey"])
                    self.assertNotIn("private-account", json.dumps(result))
                    self.assertNotIn("secret-fixture", json.dumps(result))

    def test_model_picker_reports_explicit_logout_without_a_second_probe(self):
        proc = subprocess.CompletedProcess([], 1, "", "Authentication required: private-account")
        with patch("engine.antigravity._probe", return_value=proc) as probe:
            result = catalog()
        probe.assert_called_once_with(["models"])
        self.assertFalse(result["ok"])
        self.assertEqual(result["vars"]["hint"], "agy")
        self.assertNotIn("private-account", str(result))

    def test_ambiguous_probe_failures_do_not_claim_logout_or_expose_output(self):
        for proc in (None, subprocess.CompletedProcess([], 1, "private-output", "network failed: secret-fixture"),
                     subprocess.CompletedProcess([], 0, "", "")):
            with self.subTest(proc=proc):
                result = self.status(proc)
                self.assertFalse(result["ok"])
                self.assertEqual(result["errorKey"], "Could not determine whether {name} is logged in.")
                self.assertEqual(result["vars"], {"name": "Google Antigravity"})
                self.assertNotIn("private-output", json.dumps(result))
                self.assertNotIn("secret-fixture", json.dumps(result))

    def test_probe_closes_stdin_and_preserves_timeout_and_private_cwd(self):
        with patch("engine.providers.resolve_binary", return_value="/fixture/agy"), \
                patch("engine.providers.cli_env", return_value={}), \
                patch("engine.antigravity.isolated_environment", return_value=nullcontext({"HOME": "/private/fixture"})), \
                patch("engine.antigravity.subprocess.run") as run:
            _probe(["models"], cwd="/not-used")
        run.assert_called_once_with(["/fixture/agy", "models"], cwd="/private/fixture",
                                    env={"HOME": "/private/fixture"}, text=True,
                                    input="", capture_output=True, timeout=20)

    def test_probe_receives_eof_without_waiting_on_parent_input(self):
        with tempfile.TemporaryDirectory(dir=os.environ.get("YAAM_TEST_TMPDIR")) as directory, \
                patch("engine.providers.resolve_binary", return_value=sys.executable), \
                patch("engine.providers.cli_env", return_value={}), \
                patch("engine.antigravity.isolated_environment", return_value=nullcontext({"HOME": directory})):
            result = _probe(["-c", "import sys; print('eof' if sys.stdin.read()=='' else 'unexpected')"], timeout=2)
        self.assertIsNotNone(result)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), "eof")

    def test_stalled_probe_is_terminated_by_its_timeout(self):
        with tempfile.TemporaryDirectory(dir=os.environ.get("YAAM_TEST_TMPDIR")) as directory, \
                patch("engine.providers.resolve_binary", return_value=sys.executable), \
                patch("engine.providers.cli_env", return_value={}), \
                patch("engine.antigravity.isolated_environment", return_value=nullcontext({"HOME": directory})):
            self.assertIsNone(_probe(["-c", "import time; time.sleep(20)"], timeout=0.1))

    def test_process_start_failure_is_a_generic_probe_failure(self):
        with patch("engine.providers.resolve_binary", return_value="/fixture/agy"), \
                patch("engine.providers.cli_env", return_value={}), \
                patch("engine.antigravity.isolated_environment", return_value=nullcontext({"HOME": "/private/fixture"})), \
                patch("engine.antigravity.subprocess.run", side_effect=OSError("private diagnostic")):
            self.assertIsNone(_probe(["models"]))

    @unittest.skipUnless(os.name == "posix", "uses a standalone executable fixture")
    def test_simultaneous_signed_out_reports_never_open_browser_and_recover_after_sign_in(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {"HOME": home}):
            root = Path(home)
            cli = root / "agy"
            cli.write_text(f"#!{sys.executable}\n" + """
import json, os, stat, sys
from pathlib import Path
root = Path(__file__).parent
if not (root / "signed-in").exists():
    if stat.S_ISCHR(os.fstat(0).st_mode):
        (root / "browser-opened").touch()
    print("Error: authentication required. Run 'agy' to log in.", file=sys.stderr)
    sys.exit(1)
else:
    print(json.dumps({"status": "SUCCESS", "response": "ready",
                      "command": {"data": {"commands": [{"name": "usage"}]}}}))
""")
            cli.chmod(0o700)
            with patch("engine.providers.resolve_binary", return_value=str(cli)):
                with ThreadPoolExecutor(max_workers=3) as pool:
                    commands = pool.submit(list_commands)
                    quota = pool.submit(usage)
                    slash = pool.submit(execute_slash, "/help", home, 3000)
                    self.assertFalse(commands.result(timeout=5)["ok"])
                    self.assertTrue(quota.result(timeout=5)["unavailable"])
                    result = slash.result(timeout=5)
                self.assertFalse(result["ok"])
                self.assertIn("authentication required", result["stderr"])
                self.assertFalse((root / "browser-opened").exists())
                (root / "signed-in").touch()
                self.assertEqual(list_commands()["commands"][0]["name"], "/usage")
                self.assertEqual(execute_slash("/help", home)["output"], "ready")


if __name__ == "__main__":
    unittest.main()
