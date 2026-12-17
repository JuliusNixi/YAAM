"""Deferred workflow starts: parsing, waiting on the system clock, run states and CLI."""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path

from engine import project_service, runtime
from engine.errors import EngineError
from engine.interpreter import execute_workflow
from engine.outputs import load_outputs
from engine.runs import read_state, reconcile, write_state
from engine.schedule import (
    INVALID_START_AT,
    PAST_START_AT,
    START_AT_GRACE_SECONDS,
    format_start_at,
    is_past,
    parse_start_at,
    wait_until,
)
from engine.schema import _run_record_ok, validate_project

ROOT = Path(__file__).resolve().parents[1]
UTC = timezone.utc


def edge(left, right, output="bottom", input_pin="top"):
    return {"from": {"name": left, "pin": output}, "to": {"name": right, "pin": input_pin}}


def workflow():
    return {
        "startPoint": {"x": 0, "y": 0},
        "stopPoint": {"x": 0, "y": 100},
        "agents": [{"name": "Text", "type": "text", "textIndex": 1, "text": "hello"}],
        "edges": [edge("__start__", "Text"), edge("Text", "__stop__")],
    }


def in_seconds(delta):
    return format_start_at(datetime.fromtimestamp(time.time() + delta, UTC))


def wait_for(predicate, timeout=3.0):
    end = time.time() + timeout
    while time.time() < end:
        value = predicate()
        if value:
            return value
        time.sleep(0.02)
    return predicate()


class ParseStartAtTests(unittest.TestCase):
    def test_none_means_start_now(self):
        self.assertIsNone(parse_start_at(None))

    def test_utc_offsets_fractions_and_separators_resolve_to_the_same_instant(self):
        expected = datetime(2026, 9, 22, 15, 0, tzinfo=UTC)
        for text in ("2026-09-22T15:00:00Z", "2026-09-22T15:00:00z", "2026-09-22T15:00Z",
                     "2026-09-22T17:00:00+02:00", "2026-09-22T17:00:00+0200",
                     "2026-09-22T10:30:00-04:30", "2026-09-22 15:00:00Z",
                     "  2026-09-22T15:00:00.000Z  "):
            with self.subTest(text=text):
                parsed = parse_start_at(text)
                self.assertEqual(parsed, expected)
                self.assertEqual(parsed.tzinfo, UTC)
        self.assertEqual(parse_start_at("2026-09-22T15:00:00.25Z").microsecond, 250000)
        self.assertEqual(parse_start_at("2026-09-22T15:00:00.1234567Z").microsecond, 123456)

    def test_naive_values_are_read_as_local_system_time(self):
        local = datetime(2026, 9, 22, 15, 0, 30)
        self.assertEqual(parse_start_at("2026-09-22T15:00:30"), local.astimezone(UTC))

    def test_invalid_values_are_rejected(self):
        for value in ("", "   ", "tomorrow", "2026-09-22", "2026-13-01T00:00:00Z",
                      "2026-02-30T00:00:00Z", "2026-09-22T25:00:00Z", "2026-09-22T15:60:00Z",
                      "2026-09-22T15:00:00+25:00", "2026-09-22T15:00:00 UTC", 12345, 1.5, [], {}):
            with self.subTest(value=value):
                with self.assertRaisesRegex(EngineError, INVALID_START_AT):
                    parse_start_at(value)

    def test_canonical_form_is_utc_with_second_precision(self):
        self.assertEqual(format_start_at(parse_start_at("2026-09-22T17:00:00.9+02:00")),
                         "2026-09-22T15:00:00Z")
        self.assertEqual(parse_start_at(format_start_at(parse_start_at("2026-01-01T00:00:00-05:00"))),
                         datetime(2026, 1, 1, 5, 0, tzinfo=UTC))

    def test_past_check_allows_only_the_spawn_grace(self):
        now = 1_000_000.0
        moment = lambda stamp: datetime.fromtimestamp(stamp, UTC)
        self.assertFalse(is_past(moment(now + 60), now=lambda: now))
        self.assertFalse(is_past(moment(now), now=lambda: now))
        self.assertFalse(is_past(moment(now - START_AT_GRACE_SECONDS + 0.5), now=lambda: now))
        self.assertTrue(is_past(moment(now - START_AT_GRACE_SECONDS - 0.5), now=lambda: now))
        self.assertTrue(is_past(moment(now - 3600), now=lambda: now))

    def test_wait_re_reads_the_clock_and_stops_on_request(self):
        clock = {"now": 0.0}
        sleeps = []

        def sleep(seconds):
            sleeps.append(seconds)
            clock["now"] += seconds

        moment = datetime.fromtimestamp(2.5, UTC)
        self.assertTrue(wait_until(moment, now=lambda: clock["now"], sleep=sleep, step=1.0))
        self.assertEqual(sleeps, [1.0, 1.0, 0.5])
        self.assertEqual(clock["now"], 2.5)

        clock["now"] = 0.0
        sleeps.clear()
        checks = []
        self.assertFalse(wait_until(moment, should_stop=lambda: checks.append(1) or len(checks) >= 2,
                                    now=lambda: clock["now"], sleep=sleep, step=1.0))
        self.assertEqual(sleeps, [1.0])
        self.assertEqual(len(checks), 2)

        # A clock that jumps forward (sleep, suspend, manual adjustment) ends the wait at once.
        clock["now"] = 0.0
        sleeps.clear()
        self.assertTrue(wait_until(moment, now=lambda: clock["now"],
                                   sleep=lambda seconds: clock.__setitem__("now", 500.0), step=1.0))
        self.assertTrue(wait_until(datetime.fromtimestamp(-5, UTC), now=lambda: 0.0,
                                   sleep=lambda _seconds: self.fail("must not sleep")))


class ScheduledWorkflowTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.graph = workflow()
        project_service.create(self.root)
        (self.root / "YAAM-data" / "workflow" / "workflow.json").write_text(
            json.dumps({"workflow": self.graph}), encoding="utf-8")

    def tearDown(self):
        runtime.reset()
        self.temp.cleanup()

    def project(self):
        return {"root": self.root, "workflow": json.loads(json.dumps(self.graph))}

    def run_in_thread(self, run_id, start_at, color="#123456"):
        box = {}

        def target():
            try:
                box["result"] = execute_workflow(self.project(), run_id, color, start_at)
            except Exception as error:  # pragma: no cover - surfaced by the assertions
                box["error"] = error
            box["finished"] = time.time()

        worker = threading.Thread(target=target)
        worker.start()
        return worker, box

    def test_future_start_time_records_a_scheduled_state_then_runs(self):
        start_at = in_seconds(1.5)
        target = parse_start_at(start_at).timestamp()
        worker, box = self.run_in_thread("Later", start_at)
        scheduled = wait_for(lambda: (read_state(self.root, "Later") or {}).get("status") == "scheduled"
                             and read_state(self.root, "Later"))
        self.assertTrue(scheduled, read_state(self.root, "Later"))
        self.assertEqual(scheduled["start_at"], start_at)
        self.assertEqual(scheduled["pid"], os.getpid())
        self.assertEqual(scheduled["color"], "#123456")
        self.assertIsNone(scheduled["node"])
        self.assertEqual(scheduled["nodes"], [])
        self.assertEqual(validate_project(self.root), [])
        self.assertFalse((self.root / "YAAM-data" / "workflow" / "runs" / "Later").exists())
        live = reconcile(self.root, "Later")
        self.assertEqual((live["status"], live["start_at"]), ("scheduled", start_at))
        worker.join(6)
        self.assertFalse(worker.is_alive())
        self.assertNotIn("error", box, box.get("error"))
        self.assertEqual(box["result"], {"ok": True, "code": 0})
        self.assertGreaterEqual(box["finished"], target)
        final = read_state(self.root, "Later")
        self.assertEqual(final["status"], "ok")
        self.assertEqual(final["start_at"], start_at)
        self.assertIsNone(final["error"])
        self.assertEqual(load_outputs(self.root, "Later")["text_1_out"], "hello")
        self.assertEqual(validate_project(self.root), [])

    def test_missing_start_time_keeps_the_immediate_semantics(self):
        began = time.time()
        for start_at in (None, ""):
            with self.subTest(start_at=start_at):
                runtime.reset()
                run_id = "Now" if start_at is None else "NowEmpty"
                if start_at == "":
                    with self.assertRaisesRegex(EngineError, INVALID_START_AT):
                        execute_workflow(self.project(), run_id, None, start_at)
                    continue
                self.assertEqual(execute_workflow(self.project(), run_id, None, start_at),
                                 {"ok": True, "code": 0})
                state = read_state(self.root, run_id)
                self.assertEqual(state["status"], "ok")
                self.assertNotIn("start_at", state)
        self.assertLess(time.time() - began, 1.0)

    def test_past_start_time_is_rejected_before_anything_runs(self):
        with self.assertRaisesRegex(EngineError, PAST_START_AT):
            execute_workflow(self.project(), "Past", "#abcdef", in_seconds(-30))
        state = read_state(self.root, "Past")
        self.assertEqual(state["status"], "error")
        self.assertEqual(state["error"], PAST_START_AT)
        self.assertEqual(state["color"], "#abcdef")
        self.assertNotIn("start_at", state)
        self.assertFalse((self.root / "YAAM-data" / "workflow" / "runs" / "Past").exists())
        self.assertEqual(validate_project(self.root), [])

    def test_start_time_inside_the_spawn_grace_runs_immediately(self):
        began = time.time()
        self.assertEqual(execute_workflow(self.project(), "Grace", None, in_seconds(-1)),
                         {"ok": True, "code": 0})
        self.assertLess(time.time() - began, 1.0)
        state = read_state(self.root, "Grace")
        self.assertEqual(state["status"], "ok")
        self.assertIn("start_at", state)

    def test_invalid_start_time_is_rejected(self):
        with self.assertRaisesRegex(EngineError, INVALID_START_AT):
            execute_workflow(self.project(), "Bad", None, "next tuesday")
        self.assertEqual(read_state(self.root, "Bad")["status"], "error")
        self.assertEqual(read_state(self.root, "Bad")["error"], INVALID_START_AT)

    def test_stop_while_waiting_cancels_without_running(self):
        worker, box = self.run_in_thread("Waiting", in_seconds(30))
        self.assertTrue(wait_for(lambda: (read_state(self.root, "Waiting") or {}).get("status") == "scheduled"))
        # The designer's Stop button rewrites the record exactly like this.
        write_state(self.root, "Waiting", status="stopped", error="Stopped.")
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertNotIn("error", box, box.get("error"))
        self.assertEqual(box["result"], {"ok": False, "code": 130, "cancelled": True})
        state = read_state(self.root, "Waiting")
        self.assertEqual((state["status"], state["error"]), ("stopped", "Stopped."))
        self.assertFalse((self.root / "YAAM-data" / "workflow" / "runs" / "Waiting").exists())

    def test_deleted_record_while_waiting_cancels_and_is_not_recreated(self):
        worker, box = self.run_in_thread("Gone", in_seconds(30))
        path = self.root / "YAAM-data" / "workflow" / "runs" / "Gone.json"
        self.assertTrue(wait_for(lambda: path.is_file() and json.loads(path.read_text())["status"] == "scheduled"))
        path.unlink()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(box.get("result"), {"ok": False, "code": 130, "cancelled": True})
        self.assertFalse(path.exists())

    def test_dead_scheduled_process_is_reported_as_an_error(self):
        probe = subprocess.Popen([sys.executable, "-c", "pass"])
        self.assertEqual(probe.wait(timeout=20), 0)
        write_state(self.root, "Ghost", status="scheduled", node=None, pid=probe.pid,
                    error=None, color="#112233", agents={}, start_at="2030-01-01T00:00:00Z")
        state = reconcile(self.root, "Ghost")
        self.assertEqual(state["status"], "error")
        self.assertEqual(state["error"], "Process ended unexpectedly.")
        self.assertEqual(state["start_at"], "2030-01-01T00:00:00Z")
        write_state(self.root, "Alive", status="scheduled", node=None, pid=os.getpid(),
                    error=None, color="#112233", agents={}, start_at="2030-01-01T00:00:00Z")
        self.assertEqual(reconcile(self.root, "Alive")["status"], "scheduled")
        self.assertEqual(validate_project(self.root), [])

    def test_run_records_validate_the_start_time(self):
        base = {"id": "Rec", "status": "scheduled", "pid": 1, "color": "#000000"}
        self.assertTrue(_run_record_ok({**base, "start_at": "2030-01-01T00:00:00Z"}, "Rec"))
        self.assertTrue(_run_record_ok({**base, "status": "ok", "start_at": None}, "Rec"))
        self.assertTrue(_run_record_ok({**base, "status": "running"}, "Rec"))
        self.assertFalse(_run_record_ok({**base, "start_at": "soon"}, "Rec"))
        self.assertFalse(_run_record_ok({**base, "start_at": 1700000000}, "Rec"))
        self.assertFalse(_run_record_ok({**base, "status": "pending"}, "Rec"))
        (self.root / "YAAM-data" / "workflow" / "runs").mkdir(exist_ok=True)
        (self.root / "YAAM-data" / "workflow" / "runs" / "Rec.json").write_text(
            json.dumps({**base, "start_at": "soon"}), encoding="utf-8")
        self.assertEqual(validate_project(self.root),
                         [{"key": 'Invalid run file "{name}".', "vars": {"name": "Rec.json"}}])


class ScheduledCliTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        project_service.create(self.root)
        (self.root / "YAAM-data" / "workflow" / "workflow.json").write_text(
            json.dumps({"workflow": workflow()}), encoding="utf-8")

    def tearDown(self):
        self.temp.cleanup()

    def cli(self, *arguments, timeout=20):
        return subprocess.run([sys.executable, "-m", "engine", "run", "--project", str(self.root), *arguments],
                              cwd=ROOT, capture_output=True, text=True, timeout=timeout)

    def test_start_time_is_only_accepted_for_full_workflow_runs(self):
        result = self.cli("--node", "Text", "--start-at", in_seconds(60))
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("A start time can only be used with --run-id.", result.stderr)
        self.assertEqual(list((self.root / "YAAM-data" / "workflow" / "runs").glob("*")), [])

    def test_cli_waits_for_the_start_time_and_records_it(self):
        start_at = in_seconds(2.5)
        target = parse_start_at(start_at).timestamp()
        child = subprocess.Popen([sys.executable, "-m", "engine", "run", "--project", str(self.root),
                                  "--run-id", "CliLater", "--color", "#aabbcc", "--start-at", start_at],
                                 cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            scheduled = wait_for(lambda: (read_state(self.root, "CliLater") or {}).get("status") == "scheduled"
                                 and read_state(self.root, "CliLater"), timeout=10)
            self.assertTrue(scheduled, read_state(self.root, "CliLater"))
            self.assertEqual((scheduled["pid"], scheduled["start_at"]), (child.pid, start_at))
            self.assertEqual(reconcile(self.root, "CliLater")["status"], "scheduled")
            self.assertLess(time.time(), target)
            _stdout, stderr = child.communicate(timeout=20)
        finally:
            if child.poll() is None:
                child.kill()
        self.assertEqual(child.returncode, 0, stderr)
        self.assertGreaterEqual(time.time(), target)
        state = read_state(self.root, "CliLater")
        self.assertEqual((state["status"], state["start_at"], state["color"]), ("ok", start_at, "#aabbcc"))
        self.assertEqual(load_outputs(self.root, "CliLater")["text_1_out"], "hello")
        self.assertEqual(validate_project(self.root), [])

    def test_cli_rejects_past_and_invalid_start_times(self):
        result = self.cli("--run-id", "CliPast", "--start-at", "2020-01-01T00:00:00Z")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn(PAST_START_AT, result.stderr)
        self.assertEqual(read_state(self.root, "CliPast")["status"], "error")
        result = self.cli("--run-id", "CliBad", "--start-at", "noon")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn(INVALID_START_AT, result.stderr)
        self.assertEqual(read_state(self.root, "CliBad")["status"], "error")
        self.assertEqual(validate_project(self.root), [])


if __name__ == "__main__":
    unittest.main()
