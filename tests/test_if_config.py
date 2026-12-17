import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from engine.errors import EngineError
from engine.interpreter import execute_node, execute_workflow
from engine.outputs import load_outputs
from engine.refs import if_config
from engine.schema import validate_workflow
from engine.walk import executable_nodes
from tests.test_print_node import workflow


def boolean(name="Flag", index=1, value="true"):
    return {"name": name, "type": "boolean", "booleanIndex": index, "value": value}


def evaluate(name="Check", index=1, left="{{boolean_1_out}}", operator="==", right="{{boolean_2_out}}"):
    return {
        "name": name, "type": "evaluate", "evaluateIndex": index, "valueType": "boolean",
        "left": left, "operator": operator, "right": right,
    }


def number(name="Number", index=1, value="1"):
    return {"name": name, "type": "number", "numberIndex": index, "value": value}


def text(name="Text", index=1, value="ok"):
    return {"name": name, "type": "text", "textIndex": index, "text": value}


def gate(source="{{boolean_1_out}}"):
    return {"name": "Gate", "type": "if", "source": source}


def if_consumer(*before, source="{{boolean_1_out}}"):
    names = ["__start__"] + [node["name"] for node in before]
    edges = [
        {"from": {"name": left, "pin": "bottom"}, "to": {"name": right, "pin": "top"}}
        for left, right in zip(names, names[1:] + ["Gate"])
    ]
    edges.extend([
        {"from": {"name": "Gate", "pin": "true"}, "to": {"name": "__stop__", "pin": "top"}},
        {"from": {"name": "Gate", "pin": "false"}, "to": {"name": "__stop__", "pin": "top"}},
    ])
    return {
        "agents": list(before) + [gate(source)],
        "startPoint": {"x": 0, "y": 0},
        "stopPoint": {"x": 0, "y": 100},
        "edges": edges,
    }


def branched(condition="true", source="{{boolean_1_out}}"):
    yes = text("Yes", 1, "yes")
    no = text("No", 2, "no")
    return {
        "startPoint": {"x": 0, "y": 0},
        "stopPoint": {"x": 0, "y": 100},
        "agents": [boolean(value=condition), gate(source), yes, no],
        "edges": [
            {"from": {"name": "__start__", "pin": "bottom"}, "to": {"name": "Flag", "pin": "top"}},
            {"from": {"name": "Flag", "pin": "bottom"}, "to": {"name": "Gate", "pin": "top"}},
            {"from": {"name": "Gate", "pin": "true"}, "to": {"name": "Yes", "pin": "top"}},
            {"from": {"name": "Gate", "pin": "false"}, "to": {"name": "No", "pin": "top"}},
            {"from": {"name": "Yes", "pin": "bottom"}, "to": {"name": "__stop__", "pin": "top"}},
            {"from": {"name": "No", "pin": "bottom"}, "to": {"name": "__stop__", "pin": "top"}},
        ],
    }


class IfConfigTests(unittest.TestCase):
    def test_options_are_boolean_and_evaluate_only_without_forward_refs(self):
        graph = if_consumer(boolean(), evaluate(), number())
        listed = if_config(graph, node_name="Gate")
        self.assertTrue(listed["ok"], listed)
        self.assertEqual(
            [item["value"] for item in listed["options"]],
            ["{{boolean_1_out}}", "{{evaluate_1_out}}"],
        )
        later = if_config(
            {
                "startPoint": {"x": 0, "y": 0}, "stopPoint": {"x": 0, "y": 100},
                "agents": [gate(), boolean()],
                "edges": [
                    {"from": {"name": "__start__", "pin": "bottom"}, "to": {"name": "Gate", "pin": "top"}},
                    {"from": {"name": "Gate", "pin": "true"}, "to": {"name": "Flag", "pin": "top"}},
                    {"from": {"name": "Flag", "pin": "bottom"}, "to": {"name": "__stop__", "pin": "top"}},
                    {"from": {"name": "Gate", "pin": "false"}, "to": {"name": "__stop__", "pin": "top"}},
                ],
            },
            {"source": "{{boolean_1_out}}"},
            "Gate",
        )
        self.assertFalse(later["ok"])
        self.assertTrue(
            any("has not run yet" in error["key"] or "No Boolean or Evaluate" in error["key"]
                for error in later["errors"]),
            later,
        )

    def test_number_and_text_refs_are_rejected(self):
        graph = if_consumer(boolean(), number(), text(), source="{{number_1_out}}")
        listed = if_config(graph, node_name="Gate")
        self.assertEqual([item["value"] for item in listed["options"]], ["{{boolean_1_out}}"])
        rejected = if_config(graph, {"source": "{{number_1_out}}"}, "Gate")
        self.assertFalse(rejected["ok"])
        self.assertTrue(
            any("Boolean or Evaluate" in error["key"] for error in rejected["errors"]),
            rejected,
        )

    def test_cli_lists_if_options(self):
        graph = if_consumer(boolean(), evaluate())
        proc = subprocess.run(
            [sys.executable, "-m", "engine", "if-config"],
            input=json.dumps({"workflow": graph, "nodeName": "Gate"}),
            text=True, capture_output=True,
            cwd=Path(__file__).resolve().parents[1], timeout=10,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertTrue(result["ok"], result)
        self.assertEqual(
            [item["value"] for item in result["options"]],
            ["{{boolean_1_out}}", "{{evaluate_1_out}}"],
        )


class IfExecutionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_true_follows_right_pin_and_skips_else(self):
        graph = branched("true")
        self.assertEqual(validate_workflow(graph), [])
        self.assertEqual([node["name"] for node in executable_nodes(graph)], ["Flag", "Gate", "No", "Yes"])
        project = {"root": self.root, "workflow": graph}
        self.assertEqual(execute_workflow(project, "IfTrue"), {"ok": True, "code": 0})
        outputs = load_outputs(self.root, "IfTrue")
        self.assertEqual(outputs["boolean_1_out"], "true")
        self.assertEqual(outputs["text_1_out"], "yes")
        self.assertNotIn("text_2_out", outputs)
        self.assertFalse(any(path.name.startswith("Gate") for path in (self.root / "YAAM-data" / "workflow" / "runs" / "IfTrue").iterdir()))

    def test_false_follows_left_pin_and_skips_if_true(self):
        graph = branched("false")
        project = {"root": self.root, "workflow": graph}
        self.assertEqual(execute_workflow(project, "IfFalse"), {"ok": True, "code": 0})
        outputs = load_outputs(self.root, "IfFalse")
        self.assertEqual(outputs["boolean_1_out"], "false")
        self.assertEqual(outputs["text_2_out"], "no")
        self.assertNotIn("text_1_out", outputs)

    def test_evaluate_condition_and_missing_branch_and_test_execution(self):
        graph = workflow(boolean("Left", 1, "true"), boolean("Right", 2, "false"), evaluate(), gate("{{evaluate_1_out}}"))
        graph["agents"].extend([text("Yes", 1, "yes"), text("No", 2, "no")])
        graph["edges"] = [
            {"from": {"name": "__start__", "pin": "bottom"}, "to": {"name": "Left", "pin": "top"}},
            {"from": {"name": "Left", "pin": "bottom"}, "to": {"name": "Right", "pin": "top"}},
            {"from": {"name": "Right", "pin": "bottom"}, "to": {"name": "Check", "pin": "top"}},
            {"from": {"name": "Check", "pin": "bottom"}, "to": {"name": "Gate", "pin": "top"}},
            {"from": {"name": "Gate", "pin": "true"}, "to": {"name": "Yes", "pin": "top"}},
            {"from": {"name": "Gate", "pin": "false"}, "to": {"name": "No", "pin": "top"}},
            {"from": {"name": "Yes", "pin": "bottom"}, "to": {"name": "__stop__", "pin": "top"}},
            {"from": {"name": "No", "pin": "bottom"}, "to": {"name": "__stop__", "pin": "top"}},
        ]
        project = {"root": self.root, "workflow": graph}
        self.assertEqual(execute_workflow(project, "IfEval"), {"ok": True, "code": 0})
        outputs = load_outputs(self.root, "IfEval")
        self.assertEqual(outputs["evaluate_1_out"], "false")
        self.assertEqual(outputs["text_2_out"], "no")
        self.assertNotIn("text_1_out", outputs)
        with self.assertRaisesRegex(EngineError, "If can only run as part of a workflow"):
            execute_node({"root": self.root, "workflow": graph}, "Gate")
        incomplete = branched("true")
        incomplete["edges"] = [
            edge for edge in incomplete["edges"] if edge["from"].get("pin") != "false"
        ]
        with self.assertRaisesRegex(EngineError, "IF \\(true\\) and ELSE \\(false\\)"):
            executable_nodes(incomplete)


if __name__ == "__main__":
    unittest.main()
