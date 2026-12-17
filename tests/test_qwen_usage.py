"""Qwen usage comes from the qwen CLI's own /stats records, never from a model call."""
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch

from engine import qwen
from engine.errors import EngineError

TOKEN_PLAN = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"
CODING_PLAN_CN = "https://coding.dashscope.aliyuncs.com/v1"


def settings(env_key="BAILIAN_TOKEN_PLAN_API_KEY", base=TOKEN_PLAN, model="qwen3.7-plus", auth="openai"):
    return {"security": {"auth": {"selectedType": auth}}, "model": {"name": model, "baseUrl": ""},
            "env": {env_key: "sk-private"},
            "modelProviders": {"openai": [
                {"id": "other", "envKey": "OPENAI_API_KEY", "baseUrl": "https://example.invalid/v1"},
                {"id": "qwen3.7-plus", "name": "[ModelStudio] qwen3.7-plus", "envKey": env_key, "baseUrl": base}]}}


def record(day, total, **extra):
    return {"schemaVersion": 1, "id": f"r-{day}-{total}", "timestamp": f"{day}T08:00:00.000Z", "localDate": day,
            "localMonth": day[:7], "sessionId": "s", "model": "qwen3.7-plus", "authType": "openai", "source": "main",
            "inputTokens": total - 10, "outputTokens": 10, "cachedTokens": 0, "thoughtsTokens": 0,
            "totalTokens": total, "apiDurationMs": 5, **extra}


# A stand-in for the qwen executable: it answers /stats export from the
# records in QWEN_RUNTIME_DIR, like qwen 0.24, and logs how it was started.
FAKE_QWEN = r'''
import json, os, sys, datetime
from pathlib import Path
log = Path(os.environ["YAAM_FAKE_QWEN_LOG"])
with log.open("a") as out:
    out.write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd(), "home": os.environ.get("QWEN_HOME"),
                          "runtime": os.environ.get("QWEN_RUNTIME_DIR"),
                          "settings": Path(os.environ["QWEN_HOME"], "settings.json").read_text()}) + "\n")
mode = os.environ.get("YAAM_FAKE_QWEN_MODE", "")
command = sys.argv[-1].split()
period = command[2]
if mode == "error":
    print(json.dumps([{"type": "result", "is_error": True, "error": {"message": "No auth type is selected."}}]))
    sys.exit(1)
if mode == "hang":
    import time; time.sleep(30)
today = datetime.date.today()
value = today.isoformat() if period == "daily" else today.isoformat()[:7]
records = []
usage = Path(os.environ["QWEN_RUNTIME_DIR"], "usage", f"token-usage-{today.isoformat()[:7]}.jsonl")
if usage.exists():
    records = [json.loads(line) for line in usage.read_text().splitlines() if line.strip()]
records = [r for r in records if (r["localDate"] if period == "daily" else r["localMonth"]) == value]
totals = {key: sum(r[key] for r in records) for key in ("inputTokens", "outputTokens", "cachedTokens", "thoughtsTokens", "totalTokens", "apiDurationMs")}
totals["requests"] = len(records)
Path(command[command.index("--output") + 1]).write_text(json.dumps({"period": "day" if period == "daily" else "month", "value": value, "totals": totals}))
print(json.dumps([{"type": "result", "subtype": "success", "result": "Exported"}]))
'''


class QwenUsageTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp(prefix="YAAM-qwen-usage-test-")).resolve()
        self.runtime = self.folder / "user-qwen"
        self.binary = self.folder / "qwen"
        self.binary.write_text(f"#!{sys.executable}\n{FAKE_QWEN}")
        self.binary.chmod(self.binary.stat().st_mode | stat.S_IXUSR)
        self.log = self.folder / "calls.jsonl"
        self.env = patch.dict(os.environ, {"HOME": str(self.folder), "YAAM_FAKE_QWEN_LOG": str(self.log), "QWEN_RUNTIME_DIR": str(self.runtime)})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        import shutil
        shutil.rmtree(self.folder, ignore_errors=True)

    def usage(self, config=None):
        with patch("engine.providers.resolve_binary", return_value=str(self.binary)), \
                patch("engine.qwen._settings", return_value=config if config is not None else settings()):
            return qwen.usage()

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_today_and_month_come_from_the_cli_statistics_with_the_configured_plan(self):
        import datetime
        today = datetime.date.today().isoformat()
        month_day = today[:8] + ("01" if today[8:] != "01" else "02")
        (self.runtime / "usage").mkdir(parents=True)
        (self.runtime / "usage" / f"token-usage-{today[:7]}.jsonl").write_text(
            "\n".join(json.dumps(item) for item in (record(today, 1000), record(today, 250), record(month_day, 5000))) + "\n")
        result = self.usage()
        self.assertEqual(result["ok"], True)
        self.assertEqual(result["bars"], [])
        self.assertEqual([(item["kind"], item["tokens"], item["requests"]) for item in result["stats"]],
                         [("tokens-today", 1250, 2), ("tokens-month", 6250, 3)])
        self.assertEqual(result["plan"], {"label": "ModelStudio Token Plan (Global/Intl)", "source": "qwen settings", "configured": True})
        self.assertNotIn("sk-private", json.dumps(result))
        calls = self.calls()
        self.assertEqual(sorted(call["argv"][-1].split()[2] for call in calls), ["daily", "monthly"])
        for call in calls:
            # Local report only: an unreachable endpoint, a throwaway home, the user's statistics.
            self.assertIn("--safe-mode", call["argv"])
            self.assertIn("http://127.0.0.1:9/v1", call["argv"])
            self.assertEqual(Path(call["runtime"]), Path(call["home"]) / "runtime")
            self.assertEqual(call["settings"], "{}")
            self.assertNotEqual(Path(call["home"]), self.runtime)
            self.assertFalse(Path(call["home"]).exists(), "the throwaway home is removed")

    def test_plans_are_named_only_for_known_modelstudio_endpoints(self):
        cases = [
            (settings(), "ModelStudio Token Plan (Global/Intl)"),
            (settings("BAILIAN_CODING_PLAN_API_KEY", CODING_PLAN_CN), "ModelStudio Coding Plan"),
            (settings(base="https://example.invalid/v1"), None),
            (settings("OPENAI_API_KEY"), None),
            (settings(model="other-model"), None),
            (settings(auth="anthropic"), None),
            ({}, None), ({"model": "x", "modelProviders": []}, None),
        ]
        for config, label in cases:
            with self.subTest(label=label, config=config):
                plan = qwen._configured_plan(config)
                self.assertEqual(plan and plan["label"], label)

    def test_cli_failures_and_timeouts_are_reported_without_inventing_usage(self):
        with patch.dict(os.environ, {"YAAM_FAKE_QWEN_MODE": "error"}):
            result = self.usage()
        self.assertEqual(result["ok"], False)
        self.assertEqual(result["errorKey"], "Could not load usage.")
        self.assertEqual(result["detail"], "No auth type is selected.")
        self.assertEqual(result["plan"]["label"], "ModelStudio Token Plan (Global/Intl)")
        with patch.dict(os.environ, {"YAAM_FAKE_QWEN_MODE": "hang"}), patch("engine.qwen._STATS_TIMEOUT", 1):
            with self.assertRaises(EngineError) as raised:
                qwen._token_usage(str(self.binary), "daily")
        self.assertEqual(str(raised.exception), "The CLI did not answer in time.")
        with patch("engine.providers.resolve_binary", return_value=None):
            self.assertEqual(qwen.usage()["vars"], {"command": "qwen", "name": "Qwen"})

    def test_chat_records_stay_in_yaam(self):
        private = self.folder / "chat-home" / "runtime"
        (private / "usage").mkdir(parents=True)
        good = [record("2026-10-06", 100), record("2026-10-06", 50)]
        (private / "usage" / "token-usage-2026-10.jsonl").write_text(
            "\n".join([json.dumps(good[0]), "{broken", json.dumps(record("2026-09-30", 7)), json.dumps(good[1])]) + "\n")
        (private / "usage" / "notes.txt").write_text("not statistics")
        (self.runtime / "usage").mkdir(parents=True)
        existing = json.dumps(record("2026-10-01", 1)) + "\n"
        (self.runtime / "usage" / "token-usage-2026-10.jsonl").write_text(existing)
        self.assertEqual(qwen.publish_token_usage(private), 2)
        lines = (self.runtime / "usage" / "token-usage-2026-10.jsonl").read_text().splitlines()
        self.assertEqual(lines, [existing.rstrip()])
        lines = (qwen._yaam_usage_directory() / "token-usage-2026-10.jsonl").read_text().splitlines()
        self.assertEqual([json.loads(line)["totalTokens"] for line in lines], [100, 50])
        self.assertFalse((self.runtime / "usage" / "notes.txt").exists())
        self.assertEqual(qwen.publish_token_usage(self.folder / "missing"), 0)

    def test_a_live_chat_publishes_each_new_complete_record_once(self):
        private = self.folder / "chat-home" / "runtime"
        (private / "usage").mkdir(parents=True)
        source = private / "usage" / "token-usage-2026-10.jsonl"
        target = qwen._yaam_usage_directory() / "token-usage-2026-10.jsonl"
        totals = lambda: [json.loads(line)["totalTokens"] for line in target.read_text().splitlines()]
        second = json.dumps(record("2026-10-06", 20))
        # The CLI is still writing the second record when the first answer ends.
        source.write_text(json.dumps(record("2026-10-06", 10)) + "\n" + second[:25])
        self.assertEqual(qwen.publish_token_usage(private), 1)
        self.assertEqual(qwen.publish_token_usage(str(private)), 0, "nothing new: nothing is copied again")
        self.assertEqual(totals(), [10])
        with source.open("a") as output:
            output.write(second[25:] + "\n" + json.dumps(record("2026-10-06", 30)) + "\n")
        self.assertEqual(qwen.publish_token_usage(private), 2)
        self.assertEqual(totals(), [10, 20, 30])
        self.assertEqual(qwen.publish_token_usage(private, final=True), 0)
        self.assertEqual(totals(), [10, 20, 30])
        self.assertNotIn(os.path.normpath(str(private)), qwen._PUBLISHED_USAGE, "an ended chat leaves no state")

    def test_a_symlinked_usage_folder_is_not_followed(self):
        outside = self.folder / "outside"
        outside.mkdir()
        (outside / "token-usage-2026-10.jsonl").write_text(json.dumps(record("2026-10-06", 9)) + "\n")
        private = self.folder / "chat-home" / "runtime"
        private.mkdir(parents=True)
        (private / "usage").symlink_to(outside, target_is_directory=True)
        self.assertEqual(qwen.publish_token_usage(private), 0)
        self.assertFalse((self.runtime / "usage").exists())

    def test_qwen_environment_publishes_its_records_when_the_chat_ends(self):
        source = self.folder / "source-home"
        source.mkdir()
        (source / "settings.json").write_text(json.dumps(settings()))
        with patch.dict(os.environ, {"QWEN_HOME": str(source)}), \
                patch("engine.chat_isolation.provider_runtime_directory", return_value=None), \
                patch("engine.chat_isolation.access_scope_file", return_value=None):
            with qwen.qwen_environment(True) as (_args, env):
                usage = Path(env["QWEN_RUNTIME_DIR"]) / "usage"
                usage.mkdir(parents=True)
                (usage / "token-usage-2026-10.jsonl").write_text(json.dumps(record("2026-10-06", 42)) + "\n")
                # An answer of a live chat: published at once, then never again.
                self.assertEqual(qwen.publish_token_usage(env["QWEN_RUNTIME_DIR"]), 1)
                with (usage / "token-usage-2026-10.jsonl").open("a") as output:
                    output.write(json.dumps(record("2026-10-06", 80)) + "\n")
                key = os.path.normpath(env["QWEN_RUNTIME_DIR"])
        self.assertFalse(self.runtime.exists())
        lines = (qwen._yaam_usage_directory() / "token-usage-2026-10.jsonl").read_text().splitlines()
        self.assertEqual([json.loads(line)["totalTokens"] for line in lines], [42, 80])
        self.assertNotIn(key, qwen._PUBLISHED_USAGE)


if __name__ == "__main__":
    unittest.main()
