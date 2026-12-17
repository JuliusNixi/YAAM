"""engine.grok_auth against a fake identity provider and CLI proxy on loopback.

No account, CLI or network: the credential store lives in a scratch GROK_HOME
and every HTTP call goes to the fake server started here.
"""

import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from engine import grok_auth


def _iso(seconds_from_now):
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds_from_now)).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


class FakeGrok:
    """auth.x.ai and cli-chat-proxy.grok.com, reduced to what the module uses."""

    def __init__(self):
        self.token_calls = []
        self.billing_calls = []
        self.rotation = {"rt-1": ("at-2", "rt-2")}
        self.valid = {"at-1"}
        self.reject_refresh = None
        self.fail_first = 0  # transient token-endpoint failures before a success
        self.billing = {"subscription_tier": "SuperGrok", "config": {"creditUsagePercent": 28.5, "currentPeriod": {"end": "2026-09-28T00:00:00Z"}}}
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, status, payload):
                body = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if self.path == "/.well-known/openid-configuration":
                    return self.reply(200, {"issuer": outer.issuer, "token_endpoint": f"{outer.issuer}/oauth2/token"})
                if self.path == "/v1/billing?format=credits":
                    outer.billing_calls.append({key.lower(): value for key, value in self.headers.items()})
                    bearer = self.headers.get("Authorization", "").removeprefix("Bearer ")
                    if bearer not in outer.valid or self.headers.get("X-XAI-Token-Auth") != "xai-grok-cli":
                        return self.reply(401, {"error": "unauthorized"})
                    return self.reply(200, outer.billing)
                return self.reply(404, {})

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                fields = dict(urllib.parse.parse_qsl(self.rfile.read(length).decode("utf-8")))
                outer.token_calls.append(fields)
                if self.path != "/oauth2/token" or fields.get("grant_type") != "refresh_token":
                    return self.reply(400, {"error": "unsupported_grant_type"})
                if outer.fail_first > 0:
                    outer.fail_first -= 1
                    return self.reply(503, {"error": "temporarily_unavailable"})
                if outer.reject_refresh:
                    return self.reply(400, {"error": outer.reject_refresh})
                rotated = outer.rotation.pop(fields.get("refresh_token"), None)
                if rotated is None:
                    return self.reply(400, {"error": "invalid_grant"})  # reuse detection
                access, refresh = rotated
                outer.valid.add(access)
                return self.reply(200, {"access_token": access, "refresh_token": refresh, "expires_in": 21600, "token_type": "Bearer"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.issuer = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


HOLD_LOCK = """
import fcntl, os, sys, time
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
os.write(fd, b"%d:%d" % (os.getpid(), int(time.time())))
print("held", flush=True)
time.sleep(float(sys.argv[2]))
"""


class GrokAuthTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeGrok()
        self.addCleanup(self.fake.close)
        temporary = tempfile.TemporaryDirectory(prefix="YAAM-grok-auth-")
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.path = self.home / "auth.json"
        self.scope = f"{self.fake.issuer}::client-1"
        environment = patch.dict(os.environ, {"GROK_HOME": str(self.home), "GROK_CLI_CHAT_PROXY_BASE_URL": f"{self.fake.issuer}/v1"})
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop("GROK_AUTH_PATH", None)
        grok_auth._discovery.clear()

    def entry(self, *, key="at-1", refresh="rt-1", expires_in=3600):
        return {"key": key, "auth_mode": "oidc", "create_time": _iso(-100), "user_id": "user-1", "email": "user@example.com",
                "first_name": "Utente", "last_name": "Prova", "principal_type": "User", "principal_id": "user-1", "team_id": "team-1",
                "coding_data_retention_opt_out": False, "refresh_token": refresh, "expires_at": _iso(expires_in),
                "oidc_issuer": self.fake.issuer, "oidc_client_id": "client-1"}

    def write(self, entry):
        self.path.write_text(json.dumps({self.scope: entry}, indent=2), encoding="utf-8")
        os.chmod(self.path, 0o600)
        return self.path.read_bytes()

    def stored(self):
        return json.loads(self.path.read_text(encoding="utf-8"))[self.scope]

    def hold_lock(self, seconds):
        process = subprocess.Popen([sys.executable, "-c", HOLD_LOCK, str(self.home / "auth.json.lock"), str(seconds)],
                                   stdout=subprocess.PIPE, text=True)
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        self.assertEqual(process.stdout.readline().strip(), "held")
        return process

    def test_a_valid_token_is_used_as_stored(self):
        before = self.write(self.entry())
        result = grok_auth.usage()
        self.assertEqual(result, {"ok": True, "bars": [{"kind": "weekly", "percent": 28.5, "resetsAt": "2026-09-28T00:00:00Z", "resetsText": None}],
                                  "plan": {"label": "SuperGrok", "source": "Grok billing"}})
        self.assertEqual(self.fake.token_calls, [])
        self.assertEqual(self.path.read_bytes(), before, "the store is not rewritten")
        headers = self.fake.billing_calls[0]
        self.assertEqual((headers["authorization"], headers["x-xai-token-auth"], headers["x-userid"]), ("Bearer at-1", "xai-grok-cli", "user-1"))

    def test_an_expired_token_is_renewed_the_way_the_cli_does(self):
        original = self.entry(expires_in=-10)
        self.write(original)
        result = grok_auth.usage()
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.fake.billing_calls[-1]["authorization"], "Bearer at-2")
        self.assertEqual(self.fake.token_calls, [{"grant_type": "refresh_token", "refresh_token": "rt-1", "client_id": "client-1",
                                                  "principal_type": "User", "principal_id": "user-1"}])
        renewed = self.stored()
        self.assertEqual((renewed["key"], renewed["refresh_token"]), ("at-2", "rt-2"))
        expires = grok_auth.expires_at(renewed) - datetime.now(timezone.utc)
        self.assertTrue(timedelta(hours=5, minutes=58) < expires <= timedelta(hours=6), expires)
        self.assertGreater(grok_auth._parse_time(renewed["create_time"]), grok_auth._parse_time(original["create_time"]))
        for name in ("auth_mode", "user_id", "email", "first_name", "last_name", "principal_type", "principal_id", "team_id",
                     "coding_data_retention_opt_out", "oidc_issuer", "oidc_client_id"):
            self.assertEqual(renewed[name], original[name], name)
        self.assertEqual(list(renewed), list(original), "the CLI's field order is kept")
        text = self.path.read_text(encoding="utf-8")
        self.assertTrue(text.startswith('{\n  "') and not text.endswith("\n"), "pretty-printed like serde_json")
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        stamp = (self.home / "auth.json.lock").read_text(encoding="ascii")
        self.assertRegex(stamp, r"^\d+:\d+$")
        self.assertEqual(int(stamp.split(":")[0]), os.getpid(), "the holder stamp names this process")
        self.assertEqual([name for name in os.listdir(self.home) if name.endswith(".tmp")], [], "no temporary file is left behind")

    def test_a_token_about_to_expire_is_renewed_early(self):
        self.write(self.entry(expires_in=grok_auth.EARLY_INVALIDATION - 30))
        self.assertEqual(grok_auth.fresh_credential()["key"], "at-2")
        self.write(self.entry(expires_in=grok_auth.EARLY_INVALIDATION + 60))
        self.assertEqual(grok_auth.fresh_credential()["key"], "at-1")
        self.assertEqual(len(self.fake.token_calls), 1)

    @unittest.skipUnless(os.name == "posix", "the lock helper uses fcntl")
    def test_lock_helper_cleanup_closes_output_and_reaps_process(self):
        process = self.hold_lock(30)
        self.assertIsNone(process.poll())
        self.assertFalse(process.stdout.closed)
        self.assertTrue(self.doCleanups())
        self.assertIsNotNone(process.poll())
        self.assertTrue(process.stdout.closed)

    @unittest.skipUnless(os.name == "posix", "the lock helper uses fcntl")
    def test_a_sibling_renewal_is_adopted_instead_of_spending_the_refresh_token(self):
        self.write(self.entry(expires_in=-10))
        self.hold_lock(1.2)  # a CLI process is renewing right now

        def sibling_publishes():
            time.sleep(0.3)
            self.write(self.entry(key="at-9", refresh="rt-9"))
            self.fake.valid.add("at-9")

        threading.Thread(target=sibling_publishes, daemon=True).start()
        started = time.monotonic()
        credential = grok_auth.fresh_credential()
        self.assertGreater(time.monotonic() - started, 0.9, "waited for the sibling to finish")
        self.assertEqual((credential["key"], credential["refresh_token"]), ("at-9", "rt-9"))
        self.assertEqual(self.fake.token_calls, [], "the refresh token was not presented a second time")
        self.assertEqual(self.stored()["refresh_token"], "rt-9")

    @unittest.skipUnless(os.name == "posix", "the lock helper uses fcntl")
    def test_a_lock_held_too_long_is_a_transient_failure(self):
        before = self.write(self.entry(expires_in=-10))
        self.hold_lock(3)
        with self.assertRaises(grok_auth.GrokAuthError) as caught:
            grok_auth.fresh_credential(timeout=0.3)
        self.assertFalse(caught.exception.login_required)
        self.assertEqual(self.fake.token_calls, [])
        self.assertEqual(self.path.read_bytes(), before)
        with patch.object(grok_auth, "LOCK_TIMEOUT", 0.3):
            result = grok_auth.usage()
        self.assertEqual(result["errorKey"], grok_auth.UNAVAILABLE)
        self.assertIn("renewing", result["detail"])

    def test_a_transient_failure_is_retried_like_the_cli_does(self):
        self.write(self.entry(expires_in=-10))
        self.fake.fail_first = 2
        with patch.object(grok_auth, "EXCHANGE_DELAYS", (0.01, 0.02)):
            self.assertEqual(grok_auth.fresh_credential()["key"], "at-2")
        self.assertEqual(len(self.fake.token_calls), 3, "two failures, then the successful exchange")
        self.write(self.entry(expires_in=-10))
        self.fake.fail_first = 3
        with patch.object(grok_auth, "EXCHANGE_DELAYS", (0.01, 0.02)):
            result = grok_auth.usage()
        self.assertEqual((result["ok"], result["errorKey"]), (False, grok_auth.UNAVAILABLE))
        self.assertIn("HTTP 503", result["detail"])
        self.assertEqual(len(self.fake.token_calls), 6, "three attempts and no more")
        self.fake.reject_refresh = "invalid_grant"
        self.assertEqual(grok_auth.usage()["errorKey"], grok_auth.LOGIN_REQUIRED)
        self.assertEqual(len(self.fake.token_calls), 7, "a rejection is final and not retried")

    def test_a_rejected_refresh_token_asks_for_a_new_login(self):
        before = self.write(self.entry(expires_in=-10))
        self.fake.reject_refresh = "invalid_grant"
        self.assertEqual(grok_auth.usage(), {"ok": False, "bars": [], "errorKey": grok_auth.LOGIN_REQUIRED})
        self.assertEqual(self.path.read_bytes(), before, "a dead session is left for grok login to replace")
        with patch("engine.providers.resolve_binary", return_value="/fixture/grok"):
            status = grok_auth.connection_status()
        self.assertEqual((status["ok"], status["connected"], status["error"]), (False, False, grok_auth.LOGIN_REQUIRED))
        self.assertTrue(status["installed"])

    def test_connection_requires_the_cli_even_with_saved_credentials(self):
        from engine.provider_registry import connection_status
        for expires_in in (3600, -10):
            with self.subTest(expires_in=expires_in):
                before = self.write(self.entry(expires_in=expires_in))
                with patch("engine.providers.resolve_binary", return_value=None):
                    result = connection_status("grok")
                self.assertEqual((result["ok"], result["connected"], result["installed"]), (False, False, False))
                self.assertEqual(result["vars"]["command"], "grok")
                self.assertIn("command was not found", result["errorKey"])
                self.assertEqual(self.fake.token_calls, [])
                self.assertEqual(self.path.read_bytes(), before)
        self.write(self.entry())
        with patch("engine.providers.resolve_binary", return_value="/fixture/grok"):
            self.assertEqual(connection_status("grok"), {"ok": True, "connected": True, "installed": True})

    def test_a_transient_identity_provider_error_keeps_the_stored_session(self):
        before = self.write(self.entry(expires_in=-10))
        self.fake.reject_refresh = "temporarily_unavailable"
        result = grok_auth.usage()
        self.assertEqual((result["ok"], result["errorKey"]), (False, grok_auth.UNAVAILABLE))
        self.assertIn("HTTP 400", result["detail"])
        self.assertEqual(self.path.read_bytes(), before)

    def test_a_server_rejection_renews_once_and_then_gives_up(self):
        self.write(self.entry(key="at-stale"))  # looks valid, but the proxy no longer accepts it
        result = grok_auth.usage()
        self.assertTrue(result["ok"], result)
        self.assertEqual([call["authorization"] for call in self.fake.billing_calls], ["Bearer at-stale", "Bearer at-2"])
        self.assertEqual(len(self.fake.token_calls), 1)
        self.assertEqual(self.stored()["key"], "at-2")
        self.fake.valid.clear()  # the renewed token is rejected as well, and rt-2 cannot rotate
        self.assertEqual(grok_auth.usage(), {"ok": False, "bars": [], "errorKey": grok_auth.LOGIN_REQUIRED})

    def test_a_missing_or_unusable_store_asks_for_a_login(self):
        self.assertEqual(grok_auth.usage(), {"ok": False, "bars": [], "errorKey": grok_auth.LOGIN_REQUIRED})
        self.path.write_text("{not json", encoding="utf-8")
        result = grok_auth.usage()
        self.assertEqual(result["errorKey"], grok_auth.UNAVAILABLE)
        self.assertIn("auth.json", result["detail"])
        self.path.write_text(json.dumps({self.scope: {**self.entry(), "auth_mode": "web_login"}}), encoding="utf-8")
        self.assertEqual(grok_auth.usage()["errorKey"], grok_auth.LOGIN_REQUIRED, "legacy web logins are ignored like the CLI does")

    def test_the_oidc_session_is_preferred_and_the_shared_file_is_announced(self):
        store = {"xai::api_key": {"key": "xai-key", "auth_mode": "api_key", "create_time": _iso(-100)}, self.scope: self.entry()}
        self.assertEqual(grok_auth._select(store)[0], self.scope)
        self.assertEqual(grok_auth._select({"xai::api_key": store["xai::api_key"]})[1]["key"], "xai-key")
        self.assertEqual(grok_auth.credential_env(), {"GROK_AUTH_PATH": str(self.path)})
        elsewhere = self.home / "elsewhere.json"
        elsewhere.write_text(json.dumps({self.scope: self.entry(key="at-elsewhere")}), encoding="utf-8")
        self.fake.valid.add("at-elsewhere")
        with patch.dict(os.environ, {"GROK_AUTH_PATH": str(elsewhere)}):
            self.assertEqual(grok_auth.auth_path(), elsewhere)
            self.assertEqual(grok_auth.credential_env(), {"GROK_AUTH_PATH": str(elsewhere)})
            self.assertEqual(self.fake.billing_calls, [])
            self.assertTrue(grok_auth.usage()["ok"])
            self.assertEqual(self.fake.billing_calls[-1]["authorization"], "Bearer at-elsewhere")

    def test_expiry_falls_back_to_the_token_claims_and_the_cli_ttl(self):
        def jwt(exp):
            import base64
            payload = base64.urlsafe_b64encode(json.dumps({"exp": exp}).encode()).decode().rstrip("=")
            return f"eyJhbGciOiJFUzI1NiJ9.{payload}.sig"
        soon = int(time.time()) + 60
        self.assertTrue(grok_auth.is_expiring({"key": jwt(soon)}))
        self.assertFalse(grok_auth.is_expiring({"key": jwt(soon + 7200)}))
        self.assertFalse(grok_auth.is_expiring({"key": "opaque", "create_time": _iso(-3600)}))
        self.assertTrue(grok_auth.is_expiring({"key": "opaque", "create_time": _iso(-31 * 86400)}))
        self.assertFalse(grok_auth.is_expiring({"key": "opaque"}), "unknown lifetimes are left to the server")

    def test_parse_billing_matches_the_previous_javascript_parser(self):
        plan = {"label": "SuperGrok Heavy", "source": "Grok billing"}
        self.assertEqual(grok_auth.parse_billing({"subscription_tier": "SuperGrok Heavy", "config": {"creditUsagePercent": 12}}),
                         {"ok": True, "bars": [{"kind": "weekly", "percent": 12, "resetsAt": None, "resetsText": None}], "plan": plan})
        self.assertEqual(grok_auth.parse_billing({"subscription_tier": "SuperGrok Heavy"}),
                         {"ok": False, "bars": [], "plan": plan, "errorKey": "Could not load usage."})
        for percent in (None, "", "12", float("nan"), float("inf"), -1, True):
            value = grok_auth.parse_billing({"config": {"creditUsagePercent": percent, "monthlyLimit": 20000}})
            self.assertEqual((value["ok"], value["bars"], "plan" in value), (False, [], False), repr(percent))
        for tier in (None, {}, "", "unknown", "<script>", "x" * 81):
            value = grok_auth.parse_billing({"subscription_tier": tier, "config": {"creditUsagePercent": 0}})
            self.assertEqual((value["ok"], value["bars"][0]["percent"], "plan" in value), (True, 0, False), repr(tier))
        self.assertEqual(grok_auth.parse_billing({"config": {"creditUsagePercent": 140, "billingPeriodEnd": "2026-10-01T00:00:00Z"}})["bars"][0],
                         {"kind": "weekly", "percent": 100, "resetsAt": "2026-10-01T00:00:00Z", "resetsText": None})
        self.assertEqual(grok_auth.parse_billing(None)["ok"], False)


if __name__ == "__main__":
    unittest.main()
