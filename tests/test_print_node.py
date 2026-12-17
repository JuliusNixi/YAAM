import base64
import copy
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from engine import runtime
from engine.errors import EngineError
from engine.interpreter import execute_node, execute_workflow
from engine.nodes.print import PrintNodeExecutor
from engine.outputs import (apply_output_refs, load_outputs, output_dir, save_node_output,
                            save_open_output, save_shell_output, save_text_output,
                            save_evaluate_output, save_number_output)
from engine.refs import validate_output_refs
from engine.runs import read_state
from engine.schema import validate_workflow
from engine.walk import executable_nodes, reachable_order


def workflow(*nodes):
    names = ["__start__"] + [node["name"] for node in nodes] + ["__stop__"]
    return {"agents": list(nodes), "startPoint": {"x": 0, "y": 0},
            "stopPoint": {"x": 0, "y": 100}, "edges": [
                {"from": {"name": left, "pin": "bottom"},
                 "to": {"name": right, "pin": "top"}}
                for left, right in zip(names, names[1:])]}


def print_node(source="{{text_1_out}}", name="Print"):
    return {"name": name, "type": "print", "x": 20, "y": 30, "source": source}


class PrintNodeTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.project = {"root": self.root, "run_id": "PrintRun", "workflow": workflow()}
        self.dialog = Mock(return_value={"ok": True, "acknowledged": True})
        self.bridge = patch.dict("sys.modules", {
            "engine.print_message": types.SimpleNamespace(print_message_dialog=self.dialog)})
        self.bridge.start()

    def tearDown(self):
        self.bridge.stop()
        runtime.reset()
        self.temp.cleanup()

    def run_print(self, source):
        node = print_node(source)
        self.project["workflow"] = workflow(
            {"name": "Agent", "type": "llm", "provider": "openai"},
            {"name": "Text", "type": "text", "textIndex": 1},
            {"name": "Shell", "type": "shell", "shellIndex": 1},
            {"name": "Evaluate", "type": "evaluate", "evaluateIndex": 1},
            {"name": "Number", "type": "number", "numberIndex": 1},
            {"name": "Open", "type": "open", "openIndex": 1}, node)
        return execute_node(self.project, node["name"])

    def test_schema_traversal_and_all_typed_reference_families(self):
        producers = [
            ({"name": "Agent", "type": "llm", "provider": "openai"}, "{{Agent_out}}"),
            ({"name": "Text", "type": "text", "textIndex": 1}, "{{text_1_out}}"),
            ({"name": "Number", "type": "number", "numberIndex": 1}, "{{number_1_out}}"),
            ({"name": "Boolean", "type": "boolean", "booleanIndex": 1, "value": "true"}, "{{boolean_1_out}}"),
            ({"name": "Color", "type": "color", "colorIndex": 1, "value": "#123456"}, "{{color_1_out}}"),
            ({"name": "Shell", "type": "shell", "shellIndex": 1}, "{{shell_1_stdout}}"),
            ({"name": "Shell", "type": "shell", "shellIndex": 1}, "{{shell_1_stderr}}"),
            ({"name": "Shell", "type": "shell", "shellIndex": 1}, "{{shell_1_exitcode}}"),
        ]
        for producer, source in producers:
            with self.subTest(source=source):
                graph = workflow(producer, print_node(source))
                original = copy.deepcopy(graph)
                self.assertEqual(validate_workflow(graph), [])
                self.assertEqual([node["name"] for node in executable_nodes(graph)], [producer["name"], "Print"])
                self.assertEqual([node["name"] for node in reachable_order(graph)], [producer["name"], "Print"])
                self.assertEqual(graph, original)
        self.assertTrue(validate_workflow(workflow(print_node(42))))

    def test_reference_errors_cover_missing_downstream_disconnected_and_print_is_not_producer(self):
        text = {"name": "Text", "type": "text", "textIndex": 1}
        checks = [
            (workflow(print_node()), "Unknown output reference"),
            (workflow(print_node(), text), "has not run yet"),
            (workflow(print_node("{{Print_out}}")), "Unknown output reference"),
        ]
        disconnected = workflow(print_node())
        disconnected["agents"].append(text)
        checks.append((disconnected, "not on the workflow path"))
        for graph, expected in checks:
            with self.subTest(expected=expected):
                errors = validate_output_refs(graph)
                self.assertEqual(len(errors), 1)
                self.assertIn(expected, errors[0]["key"])

    def test_scalars_and_llm_text_use_shared_outputs_verbatim(self):
        root, run = self.root, self.project["run_id"]
        save_node_output(root, run, "Agent", "# Risultato\n\nCaffè 🐬\n")
        save_text_output(root, run, 1, {"output": "  Riga uno\n{{not_a_template_out}}\t  "})
        save_shell_output(root, run, 1, {"stdout": "shell out\n", "stderr": "shell err\n", "code": 0})
        save_number_output(root, run, 1, {"output": "0"})
        save_evaluate_output(root, run, 1, {"output": "false"})
        save_open_output(root, run, 1, {"path": "/display/path only.txt", "bytes": b"stream"})
        outputs = load_outputs(root, run)
        for source, key in [("{{AGENT_out}}", "Agent"), ("{{TEXT_1_OUT}}", "text_1_out"),
                            ("{{number_1_out}}", "number_1_out"),
                            ("{{SHELL_1_STDOUT}}", "shell_1_stdout"),
                            ("{{shell_1_stderr}}", "shell_1_stderr"),
                            ("{{shell_1_exitcode}}", "shell_1_exitcode")]:
            with self.subTest(source=source):
                result = self.run_print(source)
                self.assertEqual(result["code"], 0)
                self.assertTrue(result["acknowledged"])
                self.dialog.assert_called_with(outputs[key], project_root=self.project["root"])
        self.assertNotIn("Print", load_outputs(root, run))
        self.assertFalse(any(path.stem == "Print" for path in output_dir(root, run).iterdir()))

    def test_empty_output_is_available_and_not_confused_with_missing(self):
        save_text_output(self.root, "PrintRun", 1, {"output": ""})
        self.run_print("{{text_1_out}}")
        self.dialog.assert_called_once_with("", project_root=self.project["root"])
        with self.assertRaisesRegex(EngineError, "No output is available"):
            self.run_print("{{text_2_out}}")

    def test_only_a_complete_selector_is_accepted(self):
        for source in ["", "hello", "before {{text_1_out}}", "{{text_1_out}} {{text_2_out}}", "{{../secret_out}}", None]:
            with self.subTest(source=source), self.assertRaisesRegex(EngineError, "No output selected|Select a valid output reference"):
                self.run_print(source)
        self.dialog.assert_not_called()

    def test_source_binding_is_immutable_and_does_not_expand_output_as_template(self):
        node = print_node()
        outputs = {"text_1_out": "literal {{Agent_out}}", "Agent": "must not expand"}
        apply_output_refs(node, outputs)
        self.assertEqual(node["source"], "{{text_1_out}}")
        executor = PrintNodeExecutor()
        executor.bind_inputs(node, self.project, outputs)
        outputs["text_1_out"] = "later write"
        executor.execute(node, self.project)
        self.dialog.assert_called_once_with("literal {{Agent_out}}", project_root=self.project["root"])

    def test_open_stream_reads_owned_snapshot_as_utf8_or_full_base64(self):
        for data, expected in [("\ufeffCaffè 🐬 👩‍💻\r\nline two\t".encode(), "\ufeffCaffè 🐬 👩‍💻\r\nline two\t"),
                               (b"", ""), (bytes(range(256)) * 2048, None), (b"a\0b", None)]:
            with self.subTest(size=len(data)):
                save_open_output(self.root, "PrintRun", 1, {"path": "/not/read/by/Print.bin", "bytes": data})
                node = print_node("{{open_file_1_stream}}")
                executor = PrintNodeExecutor()
                # A poisoned textual mapping must never become a file to read.
                executor.bind_inputs(node, self.project, {"open_file_1_stream": "/not/read/by/Print.bin"})
                for path in output_dir(self.root, "PrintRun").glob("open_file_1_stream*"):
                    path.write_bytes(b"modified after binding")
                executor.execute(node, self.project)
                message = self.dialog.call_args.args[0]
                if expected is not None:
                    self.assertEqual(message, expected)
                else:
                    self.assertTrue(message.startswith("Base64:\n"))
                    self.assertEqual(base64.b64decode(message.split("\n", 1)[1], validate=True), data)

    def test_missing_stream_fails_before_opening_dialog(self):
        with self.assertRaisesRegex(EngineError, "No output is available"):
            self.run_print("{{open_file_1_stream}}")
        self.dialog.assert_not_called()

    def test_workflow_waits_for_acknowledgement_and_tracks_print_as_running(self):
        entered, release = threading.Event(), threading.Event()
        results, errors = [], []
        text = {"name": "Text", "type": "text", "textIndex": 1, "text": "Visible"}
        after = {"name": "After", "type": "text", "textIndex": 2, "text": "after OK"}
        self.project["workflow"] = workflow(text, print_node(), after)

        def dialog(message, project_root=None):
            entered.set()
            if not release.wait(3):
                raise AssertionError("test did not release the dialog")
            return {"ok": True, "acknowledged": True}

        def run():
            try:
                results.append(execute_workflow(self.project, "AckRun"))
            except Exception as error:
                errors.append(error)

        self.dialog.side_effect = dialog
        worker = threading.Thread(target=run)
        worker.start()
        try:
            self.assertTrue(entered.wait(3))
            state = read_state(self.root, "AckRun")
            self.assertEqual(state["status"], "running")
            self.assertEqual(state["nodes"], ["Print"])
            self.assertNotIn("text_2_out", load_outputs(self.root, "AckRun"))
        finally:
            release.set()
            worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual(results, [{"ok": True, "code": 0}])
        self.assertEqual(read_state(self.root, "AckRun")["status"], "ok")
        self.assertEqual(load_outputs(self.root, "AckRun")["text_2_out"], "after OK")
        self.assertNotIn("Print", load_outputs(self.root, "AckRun"))

    def test_closed_dialog_stops_workflow_without_running_downstream_or_error(self):
        self.dialog.return_value = {"ok": True, "acknowledged": False, "cancelled": True}
        self.project["workflow"] = workflow(
            {"name": "Text", "type": "text", "textIndex": 1, "text": "before"}, print_node(),
            {"name": "After", "type": "text", "textIndex": 2, "text": "must not run"})
        self.assertEqual(execute_workflow(self.project, "CancelRun"), {"ok": False, "code": 130, "cancelled": True})
        state = read_state(self.root, "CancelRun")
        self.assertEqual(state["status"], "stopped")
        self.assertIsNone(state["error"])
        self.assertEqual(state["nodes"], [])
        self.assertNotIn("text_2_out", load_outputs(self.root, "CancelRun"))
        self.assertFalse(runtime.is_cancelled(), "workflow runtime is reset after termination")

    def test_cancelled_print_halts_other_parallel_branch(self):
        waiting, halted = threading.Event(), threading.Event()
        graph = workflow(
            {"name": "Text", "type": "text", "textIndex": 1, "text": "close"},
            {"name": "Text2", "type": "text", "textIndex": 2, "text": "wait"},
            {"name": "Parallel", "type": "parallel", "ways": 2})
        graph["edges"].pop()
        graph["agents"].extend([
            print_node("{{text_1_out}}", "Print"), print_node("{{text_2_out}}", "Print2"),
            {"name": "After", "type": "text", "textIndex": 3, "text": "must not run"}])
        for start, pin, end in [("Parallel", "out1", "Print"), ("Parallel", "out2", "Print2"),
                                ("Print", "bottom", "__stop__"), ("Print2", "bottom", "After"),
                                ("After", "bottom", "__stop__")]:
            graph["edges"].append({"from": {"name": start, "pin": pin}, "to": {"name": end, "pin": "top"}})
        self.project["workflow"] = graph

        def dialog(message, project_root=None):
            if message == "wait":
                waiting.set()
                if not halted.wait(3):
                    raise AssertionError("parallel branch was not halted")
            elif not waiting.wait(3):
                raise AssertionError("parallel branch did not start")
            return {"ok": True, "acknowledged": False, "cancelled": True}

        def halt():
            runtime.request_halt()
            halted.set()

        self.dialog.side_effect = dialog
        with patch("engine.interpreter.request_halt", side_effect=halt):
            result = execute_workflow(self.project, "ParallelRun")
        self.assertTrue(result["cancelled"])
        self.assertEqual(self.dialog.call_count, 2)
        self.assertNotIn("text_3_out", load_outputs(self.root, "ParallelRun"))
        self.assertEqual(read_state(self.root, "ParallelRun")["status"], "stopped")

    def test_dialog_failure_records_error_and_does_not_claim_acknowledgement(self):
        self.dialog.return_value = {"ok": False, "acknowledged": False, "error": "Dialog unavailable"}
        self.project["workflow"] = workflow(
            {"name": "Text", "type": "text", "textIndex": 1, "text": "before"}, print_node())
        with self.assertRaisesRegex(EngineError, "Dialog unavailable"):
            execute_workflow(self.project, "ErrorRun")
        self.assertEqual(read_state(self.root, "ErrorRun")["status"], "error")
        self.assertNotIn("Print", load_outputs(self.root, "ErrorRun"))
        self.dialog.return_value = {"ok": True, "acknowledged": False}
        with self.assertRaisesRegex(EngineError, "Could not display the message"):
            self.run_print("{{text_1_out}}")


if __name__ == "__main__":
    unittest.main()
