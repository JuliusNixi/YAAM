import copy
import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.errors import EngineError
from engine.nodes.evaluate import EvaluateNodeExecutor, evaluate_expression
from engine.refs import evaluate_config
from tests.test_print_node import workflow


def text(name="Text", index=1, value="=="):
    return {"name": name, "type": "text", "textIndex": index, "text": value}


def number(name="Number", index=1, value="2"):
    return {"name": name, "type": "number", "numberIndex": index, "value": value}


def boolean(name="Boolean", index=1, value="true"):
    return {"name": name, "type": "boolean", "booleanIndex": index, "value": value}


def color(name="Color", index=1, value="#fff"):
    return {"name": name, "type": "color", "colorIndex": index, "value": value}


def evaluate(name="Evaluate", value_type="number", left="{{number_1_out}}", operator="==", right="{{number_2_out}}"):
    return {
        "name": name, "type": "evaluate", "evaluateIndex": 1, "valueType": value_type,
        "left": left, "operator": operator, "right": right,
    }


class EvaluateConfigTests(unittest.TestCase):
    def test_operands_are_same_type_and_exclude_forward_refs(self):
        graph = workflow(number("One", 1), number("Two", 2), text(), evaluate())
        listed = evaluate_config(graph, {"valueType": "number"}, "Evaluate")
        self.assertTrue(listed["ok"], listed)
        self.assertEqual([item["value"] for item in listed["options"]], ["{{number_1_out}}", "{{number_2_out}}"])
        self.assertNotIn("{{text_1_out}}", [item["value"] for item in listed["options"]])
        accepted = evaluate_config(graph, {
            "valueType": "number", "left": "{{NUMBER_1_OUT}}", "operator": ">", "right": "{{number_2_out}}",
        }, "Evaluate")
        self.assertTrue(accepted["ok"], accepted)
        self.assertEqual(accepted["config"]["left"], "{{number_1_out}}")
        later = evaluate_config(
            workflow(evaluate(left="{{number_1_out}}", right="{{number_1_out}}"), number()),
            {"valueType": "number", "left": "{{number_1_out}}", "operator": "==", "right": "{{number_1_out}}"},
            "Evaluate",
        )
        self.assertFalse(later["ok"])

    def test_boolean_and_color_allow_only_equality(self):
        graph = workflow(boolean(), boolean("Other", 2, "false"), color(), color("OtherColor", 2, "#000"), evaluate())
        for value_type, left, right in (
            ("boolean", "{{boolean_1_out}}", "{{boolean_2_out}}"),
            ("color", "{{color_1_out}}", "{{color_2_out}}"),
        ):
            with self.subTest(value_type=value_type):
                listed = evaluate_config(graph, {"valueType": value_type}, "Evaluate")
                static = [item["value"] for item in listed["operators"] if item["value"] in (">", "<", "<=", ">=", "==")]
                self.assertEqual(static, ["=="])
                self.assertTrue(all(not item.get("disabled") for item in listed["operators"]))
                bad = evaluate_config(graph, {
                    "valueType": value_type, "left": left, "operator": ">", "right": right,
                }, "Evaluate")
                self.assertFalse(bad["ok"])
                self.assertTrue(any("cannot be used with" in error["key"] for error in bad["errors"]), bad)
                ok = evaluate_config(graph, {
                    "valueType": value_type, "left": left, "operator": "==", "right": right,
                }, "Evaluate")
                self.assertTrue(ok["ok"], ok)

    def test_text_operator_refs_are_runtime_checked(self):
        graph = workflow(text("Op", 1, ">"), boolean(), boolean("Other", 2, "false"), evaluate(value_type="boolean"))
        listed = evaluate_config(graph, {"valueType": "boolean"}, "Evaluate")
        self.assertIn("{{text_1_out}}", [item["value"] for item in listed["operators"]])
        saved = evaluate_config(graph, {
            "valueType": "boolean", "left": "{{boolean_1_out}}", "operator": "{{text_1_out}}", "right": "{{boolean_2_out}}",
        }, "Evaluate")
        self.assertTrue(saved["ok"], saved)
        node = evaluate(value_type="boolean", left="{{boolean_1_out}}", operator="{{text_1_out}}", right="{{boolean_2_out}}")
        with self.assertRaisesRegex(EngineError, "cannot be used with"):
            EvaluateNodeExecutor().bind_inputs(copy.deepcopy(node), {"workflow": graph}, {
                "boolean_1_out": "true", "boolean_2_out": "false", "text_1_out": ">",
            })
        with self.assertRaisesRegex(EngineError, "not a valid Evaluate operator"):
            EvaluateNodeExecutor().bind_inputs(copy.deepcopy(node), {"workflow": graph}, {
                "boolean_1_out": "true", "boolean_2_out": "false", "text_1_out": "contains",
            })

    def test_runtime_compares_by_selected_type(self):
        self.assertTrue(evaluate_expression("10", "<", "2", "text"))
        self.assertFalse(evaluate_expression("10", "<", "2", "number"))
        self.assertTrue(evaluate_expression("true", "==", "true", "boolean"))
        self.assertTrue(evaluate_expression("#fff", "==", "#ffffff", "color"))
        self.assertTrue(evaluate_expression("rgb(255, 0, 0)", "==", "#ff0000", "color"))
        with self.assertRaisesRegex(EngineError, "cannot be used with"):
            evaluate_expression("true", ">", "false", "boolean")
        outputs = {"number_1_out": "3.14", "number_2_out": "10"}
        node = evaluate(operator="<")
        graph = workflow(number("One", 1, "3.14"), number("Two", 2, "10"), node)
        EvaluateNodeExecutor().bind_inputs(node, {"workflow": graph}, outputs)
        self.assertEqual(EvaluateNodeExecutor().execute(node, {})["output"], "true")

    def test_cli_lists_typed_evaluate_options(self):
        graph = workflow(number(), number("Two", 2), text(), evaluate())
        proc = subprocess.run(
            [sys.executable, "-m", "engine", "evaluate-config"],
            input=json.dumps({"workflow": graph, "nodeName": "Evaluate", "config": {"valueType": "number"}}),
            text=True, capture_output=True,
            cwd=Path(__file__).resolve().parents[1], timeout=10,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertTrue(result["ok"], result)
        self.assertEqual([item["value"] for item in result["options"]], ["{{number_1_out}}", "{{number_2_out}}"])
        self.assertTrue(any(item["value"] == "{{text_1_out}}" for item in result["operators"]))


if __name__ == "__main__":
    unittest.main()
