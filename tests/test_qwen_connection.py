"""Qwen connection reports a missing CLI and a missing login without account data."""
import json
import unittest
from unittest.mock import patch

from engine.errors import EngineError
from engine.qwen import connection_status


class QwenConnectionTests(unittest.TestCase):
    def test_missing_binary_explains_installation_without_probing(self):
        with patch("engine.providers.resolve_binary", return_value=None), \
                patch("engine.qwen._probe") as discovery:
            result = connection_status()
        self.assertFalse(result["ok"])
        self.assertFalse(result["installed"])
        self.assertEqual(result["vars"], {"command": "qwen", "name": "Qwen"})
        self.assertIn("command was not found", result["errorKey"])
        discovery.assert_not_called()

    def test_successful_discovery_is_connected_without_returning_cli_output(self):
        with patch("engine.providers.resolve_binary", return_value="/fixture/qwen"), \
                patch("engine.qwen._probe", return_value={"secret": "account-private"}):
            result = connection_status()
        self.assertEqual(result, {"ok": True, "installed": True, "connected": True})

    def test_cached_catalog_cannot_hide_a_subsequent_logout(self):
        with patch("engine.providers.resolve_binary", return_value="/fixture/qwen"), \
                patch("engine.qwen._discovery", return_value={"cached": True}) as cached, \
                patch("engine.qwen._probe", side_effect=EngineError("Not logged in")) as probe:
            result = connection_status()
        self.assertFalse(result["ok"])
        probe.assert_called_once_with()
        cached.assert_not_called()

    def test_explicit_auth_failure_gives_a_login_hint_without_raw_output(self):
        for diagnostic in ("Qwen authentication failed.", "Not logged in", "401 Unauthorized", "Sign-in required"):
            with self.subTest(diagnostic=diagnostic):
                with patch("engine.providers.resolve_binary", return_value="/fixture/qwen"), \
                        patch("engine.qwen._probe", side_effect=EngineError(
                            f"{diagnostic}: private-account@example.test secret-fixture")):
                    result = connection_status()
                self.assertFalse(result["ok"])
                self.assertTrue(result["installed"])
                self.assertEqual(result["vars"], {"name": "Qwen", "hint": "qwen"})
                self.assertIn("not logged in", result["errorKey"])
                self.assertNotIn("private-account", json.dumps(result))
                self.assertNotIn("secret-fixture", json.dumps(result))

    def test_ambiguous_probe_failures_do_not_claim_logout_or_expose_output(self):
        with patch("engine.providers.resolve_binary", return_value="/fixture/qwen"), \
                patch("engine.qwen._probe", side_effect=OSError("private-output secret-fixture")):
            result = connection_status()
        self.assertFalse(result["ok"])
        self.assertTrue(result["installed"])
        self.assertEqual(result["errorKey"], "Could not determine whether {name} is logged in.")
        self.assertEqual(result["vars"], {"name": "Qwen"})
        self.assertNotIn("private-output", json.dumps(result))
        self.assertNotIn("secret-fixture", json.dumps(result))


if __name__ == "__main__":
    unittest.main()
