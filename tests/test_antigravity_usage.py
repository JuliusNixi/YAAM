"""Account plans must come from native metadata, independently of quotas."""
import json
import subprocess
import threading
import unittest
from unittest.mock import patch

from engine import antigravity, qwen


def report(name, data, *, code=0, status="SUCCESS", **extra):
    return subprocess.CompletedProcess([], code, json.dumps({
        "status": status, "command": {"name": name, "data": data}, **extra,
    }), "")


QUOTA = {"groups": [{"name": "Gemini", "buckets": [{
    "id": "gemini-5h", "window": "5h", "remaining_fraction": .75,
}]}]}

# The report of agy 1.3 (/usage --output-format json), trimmed.
NATIVE_QUOTA = {"description": "Within each group, models share a weekly limit and a 5-hour limit.", "groups": [
    {"name": "Gemini Models", "description": "Models within this group: Gemini Flash, Gemini Pro", "buckets": [
        {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly",
         "remaining_fraction": 0.9841098785400391, "reset_time": "2026-10-11T18:21:46Z",
         "description": "You have used some of your weekly limit, it will fully refresh in 5 days, 8 hours."},
        {"id": "gemini-5h", "name": "Five Hour Limit Remaining", "window": "5h",
         "remaining_fraction": 1, "reset_time": "2026-10-06T15:06:55Z"}]},
    {"name": "Claude and GPT models", "buckets": [
        {"id": "3p-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0.25},
        {"id": "3p-daily", "name": "Daily Limit Remaining", "window": "daily", "remaining_fraction": 0.5}]}]}


class AntigravityUsageTests(unittest.TestCase):
    def usage(self, quota=None, credits=None):
        def probe(argv):
            self.assertEqual(argv, ["-p", argv[1], "--output-format", "json"])
            self.assertIn(argv[1], ("/usage", "/credits"))
            return quota if argv[1] == "/usage" else credits
        with patch("engine.antigravity._probe", side_effect=probe) as call:
            result = antigravity.usage()
        self.assertEqual(call.call_count, 2)
        return result

    def test_native_plan_and_quota_return_only_public_metadata(self):
        result = self.usage(report("usage", QUOTA), report("credits", {
            "plan_name": "Google AI Ultra", "remaining_credits": 2000,
            "upgrade_uri": "https://example.invalid/private-account",
            "email": "private@example.invalid", "access_token": "private-token",
        }))
        self.assertTrue(result["ok"])
        self.assertEqual(result["bars"], [{"kind": "session", "percent": 25, "resetsAt": None,
                                           "resetsText": None, "group": "Gemini"}])
        self.assertEqual(result["plan"], {"label": "Google AI Ultra", "source": "cli"})
        self.assertEqual(result["stats"], [{"kind": "credits", "value": 2000}])
        self.assertNotIn("private", json.dumps(result))

    def test_remaining_fractions_become_used_percentages_per_model_group(self):
        result = self.usage(report("usage", NATIVE_QUOTA), report("credits", {"remaining_credits": 0}))
        self.assertTrue(result["ok"])
        self.assertEqual([(bar["group"], bar["kind"], round(bar["percent"], 2), bar["resetsAt"]) for bar in result["bars"]], [
            ("Gemini Models", "weekly", 1.59, "2026-10-11T18:21:46Z"),
            ("Gemini Models", "session", 0, "2026-10-06T15:06:55Z"),
            ("Claude and GPT models", "weekly", 75, None),
            ("Claude and GPT models", "window", 50, None),
        ])
        # The CLI's "Remaining" names would contradict a used percentage: only unknown windows keep a name.
        self.assertEqual([bar.get("label") for bar in result["bars"]], [None, None, None, "Daily Limit"])
        self.assertEqual(result["stats"], [{"kind": "credits", "value": 0}])
        self.assertNotIn("plan", result)

    def test_plan_survives_unavailable_quota(self):
        for quota in (None, report("usage", {}, code=1), report("usage", {})):
            with self.subTest(quota=quota):
                result = self.usage(quota, report("credits", {"plan_name": "Google AI Pro"}))
                self.assertFalse(result["ok"])
                self.assertTrue(result["unavailable"])
                self.assertEqual(result["bars"], [])
                self.assertEqual(result["plan"]["label"], "Google AI Pro")

    def test_quota_survives_missing_or_timed_out_credits(self):
        result = self.usage(report("usage", QUOTA), None)
        self.assertTrue(result["ok"])
        self.assertEqual(len(result["bars"]), 1)
        self.assertNotIn("plan", result)

    def test_nonzero_failed_or_wrong_native_report_cannot_claim_a_plan(self):
        for credits in (
            report("credits", {"plan_name": "Google AI Pro"}, code=1),
            report("credits", {"plan_name": "Google AI Pro"}, status="ERROR"),
            report("model", {"plan_name": "Google AI Pro"}),
            report("credits", [], response="Google AI Pro"),
        ):
            with self.subTest(credits=credits):
                self.assertNotIn("plan", self.usage(report("usage", QUOTA), credits))

    def test_no_plan_inference_from_models_quota_links_or_response(self):
        result = self.usage(report("usage", {
            **QUOTA, "plan_name": "Unsupported quota field", "model": "gemini-pro",
        }), report("credits", {
            "remaining_credits": 25000, "upgrade_uri": "https://example.invalid/pro",
            "authType": "oauth", "plan": "Guess", "subscription": "Guess",
        }, response="Your plan is Google AI Ultra"))
        self.assertNotIn("plan", result)

    def test_malformed_or_unknown_plan_is_not_displayed(self):
        for value in (None, True, 5, [], {}, "", " ", "unknown", "N/A", "none",
                      "a" * 121, "Google\nAI Pro", "Google\x1bAI Pro"):
            with self.subTest(value=value):
                result = self.usage(None, report("credits", {"plan_name": value}))
                self.assertNotIn("plan", result)

    def test_plan_not_cached_across_account_refresh(self):
        first = self.usage(None, report("credits", {"plan_name": "Google AI Pro"}))
        second = self.usage(None, report("credits", {}))
        self.assertIn("plan", first)
        self.assertNotIn("plan", second)

    def test_reports_share_a_single_timeout_window(self):
        ready = threading.Barrier(2)
        def probe(argv):
            # Sequential requests would break the barrier and lose the report.
            ready.wait(timeout=2)
            return report(argv[1][1:], QUOTA if argv[1] == "/usage" else {})
        with patch("engine.antigravity._probe", side_effect=probe):
            self.assertTrue(antigravity.usage()["ok"])

    def test_malformed_envelope_cannot_crash_usage(self):
        for payload in ({"result": []}, {"command": []}, {"command": {"data": "bad"}}):
            with self.subTest(payload=payload):
                proc = subprocess.CompletedProcess([], 0, json.dumps(payload), "")
                result = self.usage(proc, proc)
                self.assertTrue(result["unavailable"])
                self.assertNotIn("plan", result)

    def test_malformed_quota_buckets_do_not_discard_a_valid_plan(self):
        for groups in (4, "bad", {}, [None], [{"buckets": 5}], [{"buckets": {}}]):
            with self.subTest(groups=groups):
                result = self.usage(report("usage", {"groups": groups}),
                                    report("credits", {"plan_name": "Google AI Pro"}))
                self.assertTrue(result["unavailable"])
                self.assertEqual(result["bars"], [])
                self.assertEqual(result["plan"]["label"], "Google AI Pro")


if __name__ == "__main__":
    unittest.main()
