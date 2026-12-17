import copy
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from unittest.mock import Mock, patch

from engine import print_dialog, runtime
from engine.errors import EngineError
from engine.interpreter import execute_node, execute_workflow
from engine.nodes.print import PrintNodeExecutor
from engine.outputs import apply_output_refs, load_outputs, output_dir, save_open_output
from engine.print_message import print_message_dialog_async
from engine.refs import print_config, validate_output_refs
from engine.runs import read_state
from engine.schema import validate_workflow
from tests.test_print_config import cli
from tests.test_print_message import _GuiExited
from tests.test_print_node import print_node, workflow

TEXT = {"name": "Text", "type": "text", "textIndex": 1, "text": "message"}
BOOLEAN = {"name": "Boolean", "type": "boolean", "booleanIndex": 1, "value": "true"}


def configured(value="true", source="{{text_1_out}}"):
    return dict(print_node(source), asyncPrint=value)


class AsyncPrintConfigurationTests(unittest.TestCase):
    def test_default_catalog_and_canonical_selectors(self):
        graph = workflow(TEXT, BOOLEAN, configured())
        original = copy.deepcopy(graph)
        result = print_config(graph, node_name="Print")
        self.assertEqual(result["asyncPrint"], "false")
        self.assertEqual(result["asyncOptions"], [
            {"value": value, "label": value} for value in ("false", "true", "{{boolean_1_out}}")])
        selected = print_config(graph, " {{TEXT_1_OUT}} ", " \t{{BOOLEAN_1_OUT}}\n", "Print")
        self.assertTrue(selected["ok"])
        self.assertEqual(selected["source"], "{{text_1_out}}")
        self.assertEqual(selected["asyncPrint"], "{{boolean_1_out}}")
        created = print_config(graph, "{{text_1_out}}", "true")
        self.assertTrue(created["ok"], created)
        self.assertEqual(created["asyncPrint"], "true")
        self.assertEqual([item["value"] for item in created["asyncOptions"]],
                         ["false", "true", "{{boolean_1_out}}"])
        self.assertEqual(graph, original)
        response = cli("print-config", payload={"workflow": graph, "nodeName": "Print", "asyncPrint": "{{BOOLEAN_1_OUT}}"})
        self.assertEqual(response.returncode, 0, response.stderr)
        self.assertEqual(json.loads(response.stdout)["asyncPrint"], "{{boolean_1_out}}")

    def test_invalid_async_values_fail_cli_schema_and_direct_execution(self):
        invalid = [None, True, False, 0, 1, [], {}, "", " \n", "TRUE", "False", "yes",
                   "{{text_1_out}}", "{{evaluate_1_out}}", "{{number_1_out}}", "{{compute_1_out}}",
                   "boolean_1_out", "{{boolean_0_out}}", "{{boolean_2_out}}", "prefix {{boolean_1_out}}",
                   "{{boolean_1_out}} {{boolean_1_out}}"]
        with tempfile.TemporaryDirectory() as folder, patch("engine.print_message.print_message_dialog") as sync, \
                patch("engine.print_message.print_message_dialog_async") as asynchronous:
            for value in invalid:
                with self.subTest(value=value):
                    graph = workflow(TEXT, BOOLEAN, configured(value))
                    self.assertFalse(print_config(graph, "{{text_1_out}}", value, "Print")["ok"])
                    self.assertTrue(validate_workflow(graph, refs=False))
                    self.assertTrue(validate_workflow(graph, refs=True))
                    response = cli("print-config", payload={"workflow": graph, "nodeName": "Print", "source": "{{text_1_out}}", "asyncPrint": value})
                    self.assertEqual(response.returncode, 1)
                    self.assertFalse(json.loads(response.stdout)["ok"])
                    self.assertEqual(response.stderr, "")
                    with self.assertRaises(EngineError):
                        execute_node({"root": Path(folder), "run_id": "Run", "workflow": graph}, "Print")
            sync.assert_not_called()
            asynchronous.assert_not_called()

    def test_boolean_catalog_rejects_ambiguity_and_invalid_indices(self):
        nodes = [TEXT, BOOLEAN, dict(BOOLEAN, name="Duplicate"),
                 dict(BOOLEAN, name="Valid", booleanIndex=2),
                 dict(BOOLEAN, name="BoolIndex", booleanIndex=True),
                 dict(BOOLEAN, name="FloatIndex", booleanIndex=3.0),
                 dict(BOOLEAN, name="StringIndex", booleanIndex="4")]
        graph = {"agents": nodes}
        self.assertEqual([item["value"] for item in print_config(graph, structural=True)["asyncOptions"]],
                         ["false", "true", "{{boolean_2_out}}"])
        result = print_config(graph, "{{text_1_out}}", "{{BOOLEAN_1_OUT}}", structural=True)
        self.assertFalse(result["ok"])
        self.assertEqual(result["errors"][0]["key"], "The Boolean output reference {ref} is ambiguous.")
        for value in ("false", "true", "{{boolean_2_out}}"):
            self.assertTrue(print_config(graph, "{{text_1_out}}", value, structural=True)["ok"])

    def test_async_reference_requires_upstream_boolean_even_when_message_is_available(self):
        reference = "{{boolean_1_out}}"
        upstream = workflow(TEXT, BOOLEAN, configured(reference))
        self.assertEqual(validate_workflow(upstream), [])
        downstream = workflow(TEXT, configured(reference), BOOLEAN)
        self.assertEqual(validate_workflow(downstream, refs=False), [])
        self.assertIn("has not run yet", validate_output_refs(downstream)[0]["key"])
        disconnected = workflow(TEXT, configured(reference))
        disconnected["agents"].append(BOOLEAN)
        self.assertEqual(validate_workflow(disconnected, refs=False), [])
        self.assertIn("not on the workflow path", validate_output_refs(disconnected)[0]["key"])


class AsyncPrintBindingTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.project = {"root": Path(self.temp.name), "run_id": "Run"}
        self.sync = Mock(return_value={"ok": True, "acknowledged": True})
        self.asynchronous = Mock(return_value={"ok": True, "acknowledged": False, "launched": True})
        self.patches = [patch("engine.print_message.print_message_dialog", self.sync),
                        patch("engine.print_message.print_message_dialog_async", self.asynchronous)]
        for item in self.patches:
            item.start()

    def tearDown(self):
        for item in reversed(self.patches):
            item.stop()
        runtime.reset()
        self.temp.cleanup()

    def test_literals_and_boolean_refs_choose_only_the_expected_dialog(self):
        for value, output, is_async in [("true", None, True), ("false", None, False),
                                        ("{{boolean_1_out}}", "true", True),
                                        ("{{BOOLEAN_1_OUT}}", "false", False)]:
            with self.subTest(value=value, output=output):
                self.sync.reset_mock()
                self.asynchronous.reset_mock()
                node = configured(value)
                executor = PrintNodeExecutor()
                executor.bind_inputs(node, self.project, {"text_1_out": "literal {{other_out}}", "BOOLEAN_1_OUT": output})
                result = executor.execute(node, self.project)
                (self.asynchronous if is_async else self.sync).assert_called_once_with("literal {{other_out}}", project_root=self.project["root"])
                (self.sync if is_async else self.asynchronous).assert_not_called()
                self.assertEqual(result["code"], 0)
                self.assertIs(result["acknowledged"], not is_async)

    def test_boolean_binding_is_strict_immutable_and_never_a_template(self):
        executor = PrintNodeExecutor()
        node = configured("{{BOOLEAN_1_OUT}}")
        outputs = {"text_1_out": "original", "boolean_1_out": "true"}
        apply_output_refs(node, outputs)
        self.assertEqual(node["asyncPrint"], "{{BOOLEAN_1_OUT}}")
        executor.bind_inputs(node, self.project, outputs)
        outputs.update({"text_1_out": "changed", "boolean_1_out": "false"})
        executor.execute(node, self.project)
        self.asynchronous.assert_called_once_with("original", project_root=self.project["root"])
        for invalid in (None, False, True, 0, 1, "", "True", "FALSE", "yes", " true", "false\n", {}, [], '{"output":"true"}'):
            with self.subTest(value=invalid), self.assertRaisesRegex(EngineError, "must be true or false"):
                executor.bind_inputs(node, self.project, {"text_1_out": "message", "boolean_1_out": invalid})
            self.assertNotIn("_bound_async_print", node)
            self.assertNotIn("_bound_message", node)
        with self.assertRaisesRegex(EngineError, "No Boolean output"):
            executor.bind_inputs(node, self.project, {"text_1_out": "message"})

    def test_stream_message_binds_async_boolean_in_same_snapshot(self):
        save_open_output(self.project["root"], "Run", 1, {"path": "/unused", "bytes": b"stream"})
        node = configured("{{boolean_1_out}}", "{{open_file_1_stream}}")
        outputs = {"boolean_1_out": "true"}
        executor = PrintNodeExecutor()
        executor.bind_inputs(node, self.project, outputs)
        outputs["boolean_1_out"] = "false"
        executor.execute(node, self.project)
        self.asynchronous.assert_called_once_with("stream", project_root=self.project["root"])

    def test_full_workflow_boolean_true_and_false_and_invalid_materialized_output(self):
        for literal in ("true", "false"):
            graph = workflow(TEXT, dict(BOOLEAN, value=literal), configured("{{boolean_1_out}}"),
                             {"name": "After", "type": "text", "textIndex": 2, "text": "done"})
            self.project["workflow"] = graph
            self.sync.reset_mock()
            self.asynchronous.reset_mock()
            self.assertEqual(execute_workflow(self.project, "Run"), {"ok": True, "code": 0})
            (self.asynchronous if literal == "true" else self.sync).assert_called_once_with("message", project_root=self.project["root"])
            self.assertEqual(load_outputs(self.project["root"], "Run")["text_2_out"], "done")
        for text in ('{"output":"true"}', "TRUE", "", "not JSON"):
            (output_dir(self.project["root"], "Run") / "boolean_1_out.txt").write_text(text)
            with self.subTest(text=text), self.assertRaisesRegex(EngineError, "must be true or false"):
                execute_node(self.project, "Print")
        folder = output_dir(self.project["root"], "Run")
        (folder / "boolean_1_out.txt").unlink()
        (folder / "boolean_1_out.json").write_text('{"error":"upstream failed"}')
        with self.assertRaisesRegex(EngineError, "must be true or false"):
            execute_node(self.project, "Print")

    def test_false_literal_and_false_reference_still_block_until_acknowledged(self):
        for index, value in enumerate(("false", "{{boolean_1_out}}")):
            entered, release = threading.Event(), threading.Event()
            result, errors = [], []
            run_id = "Blocking" + str(index)
            self.project["workflow"] = workflow(TEXT, dict(BOOLEAN, value="false"), configured(value),
                                               {"name": "After", "type": "text", "textIndex": 2, "text": "after OK"})
            def dialog(message, project_root=None):
                entered.set()
                if not release.wait(3):
                    raise AssertionError("dialog was not acknowledged")
                return {"ok": True, "acknowledged": True}
            def run():
                try:
                    result.append(execute_workflow(self.project, run_id))
                except Exception as error:
                    errors.append(error)
            self.sync.side_effect = dialog
            worker = threading.Thread(target=run)
            worker.start()
            try:
                self.assertTrue(entered.wait(3))
                self.assertNotIn("text_2_out", load_outputs(self.project["root"], run_id))
                self.assertEqual(read_state(self.project["root"], run_id)["nodes"], ["Print"])
            finally:
                release.set()
                worker.join(3)
            self.assertFalse(worker.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(result, [{"ok": True, "code": 0}])
            self.assertEqual(load_outputs(self.project["root"], run_id)["text_2_out"], "after OK")
        self.asynchronous.assert_not_called()

    def test_async_startup_failure_and_cancel_are_never_reported_as_success(self):
        self.project["workflow"] = workflow(TEXT, configured())
        self.asynchronous.return_value = {"ok": False, "error": "Startup failed"}
        with self.assertRaisesRegex(EngineError, "Startup failed"):
            execute_workflow(self.project, "Failed")
        self.assertEqual(read_state(self.project["root"], "Failed")["status"], "error")
        self.asynchronous.return_value = {"ok": True, "acknowledged": True}
        with self.assertRaisesRegex(EngineError, "Could not display"):
            execute_workflow(self.project, "Invalid")
        self.asynchronous.return_value = {"ok": True, "cancelled": True}
        self.assertEqual(execute_workflow(self.project, "Cancelled"), {"ok": False, "code": 130, "cancelled": True})


class AsyncPrintProcessTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.processes = []
        self.sessions = []
        self.real_popen = subprocess.Popen

    def tearDown(self):
        for process in self.processes:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=3)
        runtime.reset()
        self.temp.cleanup()

    def launch_stub(self, mode="ready"):
        script = "\n".join([
            "import json, pathlib, sys, time",
            "folder = pathlib.Path(sys.argv[1])",
            "payload = json.loads((folder / 'payload.json').read_text())",
            "assert isinstance(payload['message'], str)",
            "mode = sys.argv[2]",
            "status = folder / 'status.json'",
            "if mode == 'ready': status.write_text(json.dumps({'ok': True, 'ready': True}))",
            "if mode == 'error': status.write_text(json.dumps({'ok': False, 'error': 'Fixture GUI unavailable'}))",
            "if mode == 'invalid': status.write_text('not JSON')",
            "if mode == 'oversized': status.write_text('x' * 20000)",
            "if mode == 'exit': sys.exit(1)",
            "time.sleep(30)",
        ])

        def start(arguments, **kwargs):
            self.assertEqual(arguments[-2], "--async-session")
            self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
            self.assertEqual(kwargs["stdout"], subprocess.DEVNULL)
            self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
            self.assertTrue(kwargs["close_fds"])
            self.assertNotIn("start_new_session", kwargs)
            self.assertNotIn("creationflags", kwargs)
            self.sessions.append(Path(arguments[-1]))
            process = self.real_popen([sys.executable, "-c", script, arguments[-1], mode], **kwargs)
            self.processes.append(process)
            return process
        return patch("engine.print_message.subprocess.Popen", side_effect=start)

    def test_real_stub_window_survives_downstream_completion_and_normal_stop(self):
        project = {"root": self.root, "workflow": workflow(TEXT, configured(),
                   {"name": "After", "type": "text", "textIndex": 2, "text": "downstream finished"})}
        with self.launch_stub():
            self.assertEqual(execute_workflow(project, "AsyncRun"), {"ok": True, "code": 0})
        self.assertEqual(load_outputs(self.root, "AsyncRun")["text_2_out"], "downstream finished")
        self.assertEqual(read_state(self.root, "AsyncRun")["status"], "ok")
        self.assertIsNone(self.processes[0].poll(), "normal Stop must preserve the ready window")
        self.assertEqual(runtime._procs, set())
        self.assertTrue(all(thread.daemon for thread in threading.enumerate() if thread.name == "YAAM-print-reaper"))
        self.assertTrue(all(not folder.exists() for folder in self.sessions))

    def test_active_stop_kills_ready_window_and_reaps_without_waiting_for_ok(self):
        with self.launch_stub():
            result = print_message_dialog_async("message")
        self.assertEqual(result, {"ok": True, "acknowledged": False, "launched": True})
        self.assertIn(self.processes[0], runtime._procs)
        runtime.request_halt()
        self.processes[0].wait(timeout=3)
        deadline = time.monotonic() + 2
        while runtime._procs and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(runtime._procs, set())

    def test_cli_parent_exits_with_pipes_closed_while_window_stays_alive(self):
        child = "\n".join([
            "import json, os, pathlib, sys, time",
            "session, root = map(pathlib.Path, sys.argv[1:])",
            "json.loads((session / 'payload.json').read_text())",
            "(root / 'window.pid').write_text(str(os.getpid()))",
            "(session / 'status.json').write_text(json.dumps({'ok': True, 'ready': True}))",
            "while not (root / 'close').exists(): time.sleep(0.025)",
            "(root / 'closed').write_text('closed')",
        ])
        driver = "\n".join([
            "import json, pathlib, subprocess, sys",
            "from unittest.mock import patch",
            "from engine.interpreter import execute_workflow",
            "from tests.test_print_node import workflow",
            "root = pathlib.Path(sys.argv[1])",
            "real_popen = subprocess.Popen",
            "def launch(argv, **kwargs):",
            "    return real_popen([sys.executable, '-c', " + repr(child) + ", argv[-1], str(root)], **kwargs)",
            "project = {'root': root, 'workflow': workflow(" + repr(TEXT) + ", " + repr(configured()) + ")}",
            "with patch('engine.print_message.subprocess.Popen', side_effect=launch):",
            "    print(json.dumps(execute_workflow(project, 'ParentExitRun')))",
        ])
        pid = None
        try:
            result = subprocess.run([sys.executable, "-c", driver, str(self.root)],
                                    cwd=Path(__file__).resolve().parents[1], capture_output=True,
                                    text=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout), {"ok": True, "code": 0})
            pid = int((self.root / "window.pid").read_text())
            os.kill(pid, 0)
        finally:
            (self.root / "close").touch()
            deadline = time.monotonic() + 3
            while not (self.root / "closed").exists() and time.monotonic() < deadline:
                time.sleep(0.025)
            if not (self.root / "closed").exists():
                if pid is None and (self.root / "window.pid").exists():
                    pid = int((self.root / "window.pid").read_text())
                if pid is not None:
                    try:
                        os.kill(pid, signal.SIGTERM)
                    except OSError:
                        pass
        self.assertTrue((self.root / "closed").exists(), "the surviving window still accepts its own close action")

    def test_failed_missing_malformed_and_timed_out_startups_cleanup(self):
        for mode, expected in [("error", "Fixture GUI unavailable"), ("invalid", "invalid data"),
                               ("oversized", "invalid data"), ("exit", "closed before"),
                               ("wait", "did not become ready")]:
            with self.subTest(mode=mode), self.launch_stub(mode), \
                    patch("engine.print_message._ASYNC_STARTUP_TIMEOUT", 0.25):
                result = print_message_dialog_async("message")
            self.assertFalse(result["ok"])
            self.assertIn(expected, result["error"])
            self.assertIsNotNone(self.processes[-1].poll())
            self.assertFalse(self.sessions[-1].exists())
            self.assertEqual(runtime._procs, set())

    def test_launch_failure_removes_private_payload_and_invalid_text_never_launches(self):
        sessions = []
        def unavailable(arguments, **kwargs):
            sessions.append(Path(arguments[-1]))
            raise OSError("Fixture launch failure")
        with patch("engine.print_message.subprocess.Popen", side_effect=unavailable):
            result = print_message_dialog_async("message")
        self.assertFalse(result["ok"])
        self.assertIn("Fixture launch failure", result["error"])
        self.assertFalse(sessions[0].exists())
        with patch("engine.print_message.subprocess.Popen") as popen:
            self.assertFalse(print_message_dialog_async(False)["ok"])
            popen.assert_not_called()

    def test_cancelled_before_and_during_startup_cleans_process(self):
        runtime.request_cancel()
        with patch("engine.print_message.subprocess.Popen") as popen:
            self.assertTrue(print_message_dialog_async("message")["cancelled"])
            popen.assert_not_called()
        runtime.reset()
        def stop():
            deadline = time.monotonic() + 2
            while not runtime._procs and time.monotonic() < deadline:
                time.sleep(0.01)
            runtime.request_halt()
        stopper = threading.Thread(target=stop, daemon=True)
        stopper.start()
        with self.launch_stub("wait"):
            self.assertTrue(print_message_dialog_async("message")["cancelled"])
        stopper.join(3)
        self.assertFalse(stopper.is_alive())
        self.assertIsNotNone(self.processes[0].poll())
        self.assertEqual(runtime._procs, set())


class AsyncPrintDialogTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.folder = Path(self.temp.name)
        print_dialog._async_session = self.folder
        print_dialog._sent.clear()
        print_dialog._ready.clear()

    def tearDown(self):
        print_dialog._async_session = None
        print_dialog._sent.clear()
        print_dialog._ready.clear()
        self.temp.cleanup()

    def test_ready_handshake_then_ok_or_close_does_not_cancel_workflow_or_need_files(self):
        for acknowledge in (True, False):
            print_dialog._sent.clear()
            print_dialog._ready.clear()
            print_dialog._Api().ready()
            status = self.folder / "status.json"
            self.assertEqual(json.loads(status.read_text()), {"ok": True, "ready": True})
            status.unlink()
            output = io.StringIO()
            with self.subTest(acknowledge=acknowledge), redirect_stdout(output), \
                    patch("engine.print_dialog.os._exit", side_effect=_GuiExited) as finish:
                with self.assertRaises(_GuiExited):
                    print_dialog._Api().acknowledge() if acknowledge else print_dialog._finish(False)
            self.assertEqual(output.getvalue(), "")
            self.assertFalse(status.exists())
            finish.assert_called_once_with(0)

    def test_close_before_ready_is_failed_startup_and_errors_use_status_file(self):
        with patch("engine.print_dialog.os._exit", side_effect=_GuiExited):
            with self.assertRaises(_GuiExited):
                print_dialog._finish(False)
        self.assertFalse(json.loads((self.folder / "status.json").read_text())["ok"])
        (self.folder / "payload.json").write_text(json.dumps({"message": "payload"}))
        output = io.StringIO()
        with redirect_stdout(output), patch("engine.print_dialog.run_dialog", side_effect=ImportError):
            self.assertEqual(print_dialog.main(["--async-session", str(self.folder)]), 1)
        status = json.loads((self.folder / "status.json").read_text())
        self.assertFalse(status["ok"])
        self.assertIn("pywebview", status["error"])
        self.assertEqual(output.getvalue(), "")
        self.assertFalse((self.folder / "payload.json").exists())


if __name__ == "__main__":
    unittest.main()
