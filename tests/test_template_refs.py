import copy
import json
import subprocess
import sys
import unittest
from pathlib import Path

from engine.refs import template_refs_config
from tests.test_print_node import workflow


def text(name="Text", index=1, value="hello"):
    return {"name": name, "type": "text", "textIndex": index, "text": value}


def number(name="Number", index=1, value="1"):
    return {"name": name, "type": "number", "numberIndex": index, "value": value}


def boolean(name="Boolean", index=1, value="true"):
    return {"name": name, "type": "boolean", "booleanIndex": index, "value": value}


def color(name="Color", index=1, value="#12AbEf"):
    return {"name": name, "type": "color", "colorIndex": index, "value": value}


def llm(name="Agent", preamble="Do the task."):
    return {"name": name, "type": "llm", "provider": "openai", "preamble": preamble}


def shell(name="Shell", index=1):
    return {"name": name, "type": "shell", "shellIndex": index, "command": "echo 1"}


def evaluate(name="Evaluate", index=1):
    return {"name": name, "type": "evaluate", "evaluateIndex": index, "left": "1", "operator": "==", "right": "1"}


def compute(name="Compute", index=1):
    return {"name": name, "type": "compute", "computeIndex": index,
            "left": "{{number_1_out}}", "operator": "+", "right": "{{number_1_out}}"}


def open_file(name="Open", index=1):
    return {"name": name, "type": "open", "openIndex": index, "path": "/tmp/x"}


UPSTREAM_OUTPUT_REFS = (
    "{{Agent_out}}",
    "{{shell_1_stdout}}", "{{shell_1_stderr}}", "{{shell_1_exitcode}}",
    "{{text_1_out}}",
    "{{evaluate_1_out}}",
    "{{number_1_out}}",
    "{{boolean_1_out}}",
    "{{color_1_out}}",
    "{{compute_1_out}}",
    "{{open_file_1_path}}", "{{open_file_1_stream}}",
)


def producer_graph(*consumers):
    return workflow(
        llm(), shell(), text(), evaluate(), number(), boolean(), color(), compute(), open_file(),
        *consumers,
    )


class TemplateRefsConfigTests(unittest.TestCase):
    def test_literals_without_refs_are_accepted(self):
        graph = workflow(color(), text())
        original = copy.deepcopy(graph)
        for name, fields in (
            ("Color", {"value": "#fff"}),
            ("Text", {"text": "plain"}),
            ("Color", {"value": ""}),
        ):
            result = template_refs_config(graph, name, fields)
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["errors"], [])
        self.assertEqual(graph, original)

    def test_color_boolean_number_and_text_accept_every_upstream_output_family(self):
        graph = producer_graph(
            text("TextLater", 2), number("NumberLater", 2), boolean("BooleanLater", 2), color("ColorLater", 2),
        )
        original = copy.deepcopy(graph)
        consumers = (
            ("TextLater", "text"),
            ("NumberLater", "value"),
            ("BooleanLater", "value"),
            ("ColorLater", "value"),
        )
        for name, key in consumers:
            mixed = template_refs_config(graph, name, {key: " ".join(UPSTREAM_OUTPUT_REFS)})
            self.assertTrue(mixed["ok"], (name, mixed))
            for ref in UPSTREAM_OUTPUT_REFS:
                result = template_refs_config(graph, name, {key: f"x {ref} y"})
                self.assertTrue(result["ok"], (name, ref, result))
        self.assertEqual(graph, original)
        later = workflow(text("First", 1), text("Second", 2, "keep"))
        self.assertTrue(template_refs_config(later, "Second", {"text": "x {{text_1_out}} y"})["ok"])

    def test_downstream_text_refs_are_rejected(self):
        graph = workflow(color(), text())
        original = copy.deepcopy(graph)
        result = template_refs_config(graph, "Color", {"value": "{{text_1_out}}"})
        self.assertFalse(result["ok"])
        self.assertTrue(any("has not run yet" in error["key"] for error in result["errors"]))
        self.assertEqual(graph, original)
        for builder, name, fields in (
            (lambda: workflow(boolean(), text()), "Boolean", {"value": "{{text_1_out}}"}),
            (lambda: workflow(number(), text()), "Number", {"value": "{{text_1_out}}"}),
            (lambda: workflow(text("First", 1), text("Second", 2)), "First", {"text": "{{text_2_out}}"}),
        ):
            rejected = template_refs_config(builder(), name, fields)
            self.assertFalse(rejected["ok"], (name, rejected))
            self.assertTrue(any("has not run yet" in error["key"] for error in rejected["errors"]))

    def test_unknown_refs_are_rejected_and_on_path_self_refs_fail(self):
        graph = workflow(color())
        original = copy.deepcopy(graph)
        for fields in (
            {"value": "{{text_1_out}}"},
            {"value": "{{color_99_out}}"},
            {"value": "{{color_100020102012010102_out}}"},
        ):
            unknown = template_refs_config(graph, "Color", fields)
            self.assertFalse(unknown["ok"], fields)
            self.assertTrue(any("Unknown output reference" in error["key"] for error in unknown["errors"]), unknown)
        self_ref = template_refs_config(graph, "Color", {"value": "{{color_1_out}}"})
        self.assertFalse(self_ref["ok"])
        self.assertTrue(any("has not run yet" in error["key"] for error in self_ref["errors"]))
        self.assertEqual(graph, original)

    def test_agent_preamble_rejects_downstream_output_refs(self):
        graph = workflow(llm("Writer"), text())
        original = copy.deepcopy(graph)
        result = template_refs_config(graph, "Writer", {"preamble": "Use {{text_1_out}} now."})
        self.assertFalse(result["ok"])
        self.assertTrue(any("has not run yet" in error["key"] for error in result["errors"]))
        self.assertEqual(graph, original)
        later = workflow(llm("First"), llm("Second", "{{First_out}}"))
        self.assertFalse(template_refs_config(later, "First", {"preamble": "See {{Second_out}}"})["ok"])
        upstream = workflow(text(), llm("Writer"))
        self.assertTrue(template_refs_config(upstream, "Writer", {"preamble": "Use {{text_1_out}}"})["ok"])
        self.assertTrue(template_refs_config(graph, "Writer", {"preamble": "plain body"})["ok"])
        missing = template_refs_config(graph, "Writer", {"preamble": "{{text_99_out}}"})
        self.assertFalse(missing["ok"], missing)
        self.assertTrue(any("Unknown output reference" in error["key"] for error in missing["errors"]))
        self.assertFalse(template_refs_config(graph, "Writer", {"preamble": "{{Writer_out}}"})["ok"])

    def test_shell_open_and_evaluate_fields_reject_unknown_output_refs(self):
        graph = workflow(text(), llm(), shell(), open_file(), evaluate())
        original = copy.deepcopy(graph)
        cases = (
            ("Shell", {"command": "echo {{color_99_out}}"}),
            ("Open", {"path": "/tmp/{{missing_out}}.txt"}),
            ("Evaluate", {"left": "{{number_99_out}}", "operator": "==", "right": "1"}),
        )
        for name, fields in cases:
            result = template_refs_config(graph, name, fields)
            self.assertFalse(result["ok"], (name, result))
            self.assertTrue(any("Unknown output reference" in error["key"] for error in result["errors"]), result)
        accepted = template_refs_config(graph, "Shell", {"command": "echo {{text_1_out}}"})
        self.assertTrue(accepted["ok"], accepted)
        self.assertEqual(graph, original)

    def test_cli_rejects_forward_color_text_refs(self):
        graph = workflow(color(), text())
        payload = {"workflow": graph, "nodeName": "Color", "fields": {"value": "{{TEXT_1_OUT}}"}}
        proc = subprocess.run(
            [sys.executable, "-m", "engine", "template-refs-config"],
            input=json.dumps(payload), text=True, capture_output=True,
            cwd=Path(__file__).resolve().parents[1], timeout=10,
        )
        self.assertEqual(proc.returncode, 1, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertFalse(result["ok"])
        self.assertTrue(any("has not run yet" in error["key"] for error in result["errors"]))
        self.assertEqual(proc.stderr, "")


if __name__ == "__main__":
    unittest.main()
