import copy
import json
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from engine import runtime
from engine.errors import EngineError
from engine.project_service import create
from engine.interpreter import execute_node, execute_workflow
from engine.nodes.compute import ComputeNodeExecutor, MAX_OPERAND_CHARS, compute_expression
from engine.outputs import (apply_output_refs, inject_output_refs, load_outputs, output_dir,
                            resolve_compute_index, save_compute_output, save_number_output)
from engine.runs import read_state
from engine.schema import _validate_run_outputs, _run_output_name_ok
from engine.walk import executable_nodes, reachable_order
from tests.test_compute_config import compute, number, text
from tests.test_print_node import workflow


class ComputeArithmeticTests(unittest.TestCase):
    def test_all_operators_and_real_power_return_finite_json_numbers(self):
        cases = [("2", "+", "3", 5), ("2", "-", "3", -1),
                 ("2.5", "*", "4", 10), ("7", "/", "2", 3.5),
                 ("2", "^", "3", 8), ("9", "^", "0.5", 3),
                 ("2", "^", "-3", 0.125), ("-2", "^", "3", -8),
                 ("0", "^", "0", 1), ("1e2", "+", "2.5e-1", 100.25),
                 ("7", "%", "3", 1), ("7.5", "%", "2", 1.5),
                 ("-7", "%", "3", 2), ("7", "%", "-3", -2),
                 ("-7", "%", "-3", -1), ("6", "%", "3", 0),
                 ("0", "%", "3", 0), ("1e2", "%", "3", 1)]
        for left, operator, right, expected in cases:
            with self.subTest(left=left, operator=operator, right=right):
                actual = compute_expression(left, operator, right)
                self.assertEqual(json.loads(actual), expected)
                self.assertNotIn(",", actual)
                self.assertIsInstance(actual, str)

    def test_invalid_arithmetic_fails_without_large_integer_allocation(self):
        for left, operator, right, message in [
            ("1", "/", "0", "Cannot divide by zero"),
            ("1", "%", "0", "Cannot divide by zero"),
            ("1", "%", "-0.0", "Cannot divide by zero"),
            ("0", "^", "-1", "Cannot divide by zero"),
            ("-4", "^", "0.5", "complex number"),
            ("1e308", "*", "2", "supported numeric range"),
            ("1e308", "+", "1e308", "supported numeric range"),
            ("2", "^", "1e308", "supported numeric range"),
            ("2", "**", "3", "valid Compute operator"),
            ("2", "__import__", "3", "valid Compute operator"),
        ]:
            with self.subTest(left=left, operator=operator, right=right):
                with self.assertRaisesRegex(EngineError, message):
                    compute_expression(left, operator, right)
        for value in (None, False, 3.14, {}, [], "", "NaN", "Infinity", "1e309",
                      "3,14", "1+2", "{{number_1_out}}", "true", "0x10", "01", "9" * (MAX_OPERAND_CHARS + 1)):
            with self.subTest(value=value):
                with self.assertRaisesRegex(EngineError, "finite numbers"):
                    compute_expression(value, "+", "1")


class ComputeExecutionTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.graph = workflow(number(value="3,14"), compute(operator="+"),
                              compute("Next", 2, left="{{compute_1_out}}", operator="*"),
                              {"name": "Text", "type": "text", "textIndex": 1,
                               "text": "First {{compute_1_out}}; next {{compute_2_out}}"})
        self.project = {"root": self.root, "run_id": "ComputeRun", "workflow": self.graph}
        settings = self.root / "YAAM-data" / "workflow"
        create(self.root)
        self.settings = settings / "workflow.json"
        self.settings.write_text(json.dumps({"workflow": self.graph}), encoding="utf-8")

    def tearDown(self):
        runtime.reset()
        self.temp.cleanup()

    def cli(self, *arguments):
        return subprocess.run([sys.executable, "-m", "engine", "run", "--project", str(self.root), *arguments],
                              cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True, timeout=5)

    def test_full_cli_chain_persists_numeric_outputs_and_references_without_mutating_settings(self):
        original = self.settings.read_bytes()
        result = self.cli("--run-id", "ComputeRun")
        self.assertEqual(result.returncode, 0, result.stderr)
        state = read_state(self.root, "ComputeRun")
        self.assertEqual(state["status"], "ok")
        self.assertIsNone(state["error"])
        outputs = load_outputs(self.root, "ComputeRun")
        self.assertEqual(outputs["number_1_out"], "3.14")
        self.assertAlmostEqual(json.loads(outputs["compute_1_out"]), 6.28)
        self.assertAlmostEqual(json.loads(outputs["compute_2_out"]), 19.7192)
        self.assertEqual(outputs["text_1_out"], f"First {outputs['compute_1_out']}; next {outputs['compute_2_out']}")
        self.assertEqual(self.settings.read_bytes(), original)
        self.assertEqual(_validate_run_outputs(output_dir(self.root, "ComputeRun"), "ComputeRun"), [])
        self.assertTrue(_run_output_name_ok("compute_999999999_out.txt"))
        self.assertFalse(_run_output_name_ok("compute_0_out.txt"))
        self.assertFalse(_run_output_name_ok("compute_1_out.exe"))

    def test_cli_modulo_chains_numeric_results_and_zero_divisor_stops_downstream(self):
        for divisor, successful in (("2", True), ("0", False)):
            graph = workflow(number(value="7,5"), number("Divisor", 2, divisor),
                             compute(operator="%", right="{{number_2_out}}"),
                             compute("Next", 2, left="{{compute_1_out}}", operator="*",
                                     right="{{number_2_out}}"))
            self.settings.write_text(json.dumps({"workflow": graph}), encoding="utf-8")
            run_id = "Modulo" + divisor
            with self.subTest(divisor=divisor):
                result = self.cli("--run-id", run_id)
                outputs = load_outputs(self.root, run_id)
                state = read_state(self.root, run_id)
                if successful:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(state["status"], "ok")
                    self.assertEqual(outputs["compute_1_out"], "1.5")
                    self.assertEqual(outputs["compute_2_out"], "3")
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("Cannot divide by zero", result.stderr)
                    self.assertEqual(state["status"], "error")
                    self.assertNotIn("compute_1_out", outputs)
                    self.assertNotIn("compute_2_out", outputs)

    def test_compute_is_workflow_only_even_with_explicit_run_id_on_cli(self):
        for arguments in [("--node", "Compute"), ("--node", "cOmPuTe", "--run-id", "ComputeRun")]:
            result = self.cli(*arguments)
            self.assertEqual(result.returncode, 2)
            self.assertIn("Compute can only run as part of a workflow.", result.stderr)
        with patch("engine.nodes.compute.ComputeNodeExecutor.execute") as run:
            for run_id in (None, "", False, 0, "../other", "bad-run", "a" * 51):
                self.project["run_id"] = run_id
                with self.assertRaisesRegex(EngineError, "Compute can only run as part of a workflow"):
                    execute_node(self.project, "Compute")
            run.assert_not_called()

    def test_runtime_checks_selectors_before_binding_and_missing_or_corrupt_outputs(self):
        for value in ("1", "{{text_1_out}}", "{{number_99_out}}", "{{compute_1_out}}"):
            self.graph["agents"][1]["left"] = value
            with patch("engine.nodes.compute.ComputeNodeExecutor.execute") as run:
                with self.assertRaises(EngineError):
                    execute_node(self.project, "Compute")
                run.assert_not_called()
        self.graph["agents"][1]["left"] = "{{number_1_out}}"
        with self.assertRaisesRegex(EngineError, "not available.*this execution"):
            execute_node(self.project, "Compute")
        save_number_output(self.root, "ComputeRun", 1, {"output": "not a number"})
        with self.assertRaisesRegex(EngineError, "finite numbers"):
            execute_node(self.project, "Compute")

    def test_integral_float_index_is_rejected_consistently_without_writing_output(self):
        node = self.graph["agents"][1]
        node["computeIndex"] = 1.0
        with self.assertRaisesRegex(EngineError, "Invalid module Compute"):
            resolve_compute_index(node, self.graph)
        with patch("engine.nodes.compute.ComputeNodeExecutor.bind_inputs") as bind:
            with self.assertRaisesRegex(EngineError, "Invalid module Compute"):
                execute_node(self.project, "Compute")
            bind.assert_not_called()
        save_compute_output(self.root, "FloatIndex", 1.0, {"output": "4"})
        self.assertFalse(output_dir(self.root, "FloatIndex").exists())
        node["computeIndex"] = 1
        self.assertEqual(resolve_compute_index(node, self.graph), 1)
        save_compute_output(self.root, "IntegerIndex", 1, {"output": "4"})
        self.assertEqual(load_outputs(self.root, "IntegerIndex")["compute_1_out"], "4")

    def test_full_workflow_print_receives_compute_result_and_errors_stop_downstream(self):
        self.project["workflow"] = workflow(number(value="2"), compute(operator="^"),
                                            compute("Next", 2, left="{{compute_1_out}}", operator="*"),
                                            {"name": "Print", "type": "print", "source": "{{compute_2_out}}"})
        show = Mock(return_value={"ok": True, "acknowledged": True})
        with patch.dict("sys.modules", {"engine.print_message": types.SimpleNamespace(print_message_dialog=show)}):
            result = execute_workflow(self.project, "PrintCompute")
        self.assertEqual(result["code"], 0)
        show.assert_called_once_with("8", project_root=self.project["root"])
        self.assertEqual([item["name"] for item in executable_nodes(self.project["workflow"])],
                         ["Number", "Compute", "Next", "Print"])
        self.assertEqual(executable_nodes(self.project["workflow"]), reachable_order(self.project["workflow"]))
        self.project["workflow"] = workflow(number(value="0"), compute(operator="/"),
                                            {"name": "Print", "type": "print", "source": "{{compute_1_out}}"})
        show.reset_mock()
        with patch.dict("sys.modules", {"engine.print_message": types.SimpleNamespace(print_message_dialog=show)}):
            with self.assertRaisesRegex(EngineError, "Cannot divide by zero"):
                execute_workflow(self.project, "BadCompute")
        show.assert_not_called()
        self.assertEqual(read_state(self.root, "BadCompute")["status"], "error")
        self.assertNotIn("compute_1_out", load_outputs(self.root, "BadCompute"))

    def test_text_operator_resolves_to_a_static_operator_or_fails(self):
        graph = workflow(number(value="2"), text(value="  *  "), compute(operator="{{text_1_out}}"))
        self.project["workflow"] = graph
        result = execute_workflow(self.project, "TextOp")
        self.assertEqual(result["code"], 0)
        self.assertEqual(load_outputs(self.root, "TextOp")["compute_1_out"], "4")
        graph["agents"][1]["text"] = "plus"
        with self.assertRaisesRegex(EngineError, "not a valid Compute operator"):
            execute_workflow(self.project, "BadTextOp")
        self.assertEqual(read_state(self.root, "BadTextOp")["status"], "error")
        self.assertNotIn("compute_1_out", load_outputs(self.root, "BadTextOp"))
        node = copy.deepcopy(graph["agents"][2])
        node["operator"] = "{{text_1_out}}"
        ComputeNodeExecutor().bind_inputs(node, {"workflow": workflow(number(), text(value="+"), compute(operator="{{text_1_out}}"))},
                                          {"number_1_out": "3", "text_1_out": "+"})
        self.assertEqual(node["operator"], "+")
        with self.assertRaisesRegex(EngineError, "No Text output is available"):
            ComputeNodeExecutor().bind_inputs(copy.deepcopy(graph["agents"][2]), {"workflow": graph}, {"number_1_out": "2"})

    def test_binding_is_a_snapshot_and_reference_identity_uses_compute_index_not_name(self):
        graph = workflow(number(), compute("Renamed", 7))
        node = copy.deepcopy(graph["agents"][1])
        outputs = {"number_1_out": "3.5", "compute_7_out": "7"}
        ComputeNodeExecutor().bind_inputs(node, {"workflow": graph}, outputs)
        outputs["number_1_out"] = "100"
        self.assertEqual(ComputeNodeExecutor().execute(node, {})["output"], "7")
        self.assertEqual(graph["agents"][1]["left"], "{{number_1_out}}")
        self.assertEqual(inject_output_refs("{{COMPUTE_7_OUT}} / {{Renamed_out}}", outputs), "7 / {{Renamed_out}}")
        text = {"type": "text", "text": "{{compute_7_out}}"}
        apply_output_refs(text, outputs)
        self.assertEqual(text["text"], "7")


if __name__ == "__main__":
    unittest.main()
