import copy
import json
import subprocess
import sys
import unittest
from pathlib import Path

from engine.reference_context import insertion_options
from engine.refs import COMPUTE_OPERATORS, compute_config, find_refs, print_config, resolve_producer
from engine.schema import validate_workflow
from tests.test_print_node import workflow, print_node


def number(name="Number", index=1, value="2"):
    return {"name": name, "type": "number", "numberIndex": index, "value": value}


def compute(name="Compute", index=1, left="{{number_1_out}}", operator="+", right="{{number_1_out}}"):
    return {"name": name, "type": "compute", "computeIndex": index,
            "left": left, "operator": operator, "right": right}


def text(name="Text", index=1, value="+"):
    return {"name": name, "type": "text", "textIndex": index, "text": value}


class ComputeConfigTests(unittest.TestCase):
    def test_catalog_only_lists_number_compute_and_excludes_consumer(self):
        graph = workflow(*[number(), compute(), compute("Next", 2),
                            {"name": "Text", "type": "text", "textIndex": 1},
                            {"name": "Shell", "type": "shell", "shellIndex": 1},
                            {"name": "Evaluate", "type": "evaluate", "evaluateIndex": 1},
                            {"name": "Agent", "type": "llm", "provider": "openai"}])
        graph["agents"][1].pop("left")  # Incomplete settings can still list producers.
        original = copy.deepcopy(graph)
        result = compute_config(graph, node_name="cOmPuTe")
        self.assertTrue(result["ok"])
        self.assertEqual(result["operators"], ["+", "-", "*", "/", "^", "%"])
        self.assertEqual(result["options"], [
            {"value": "{{number_1_out}}", "label": "{{number_1_out}}"}])
        self.assertEqual(result["operators"], list(COMPUTE_OPERATORS))
        self.assertNotIn("config", result)
        self.assertEqual(graph, original)
        self.assertFalse(compute_config({"agents": [graph["agents"][3]]})["ok"])

    def test_settings_reject_number_outputs_that_run_after_compute(self):
        graph = workflow(number("Early", 1), compute(), number("Late", 2))
        original = copy.deepcopy(graph)
        listed = compute_config(graph, node_name="Compute")
        self.assertTrue(listed["ok"], listed)
        self.assertEqual([item["value"] for item in listed["options"]], ["{{number_1_out}}"])
        rejected = compute_config(graph, {
            "left": "{{number_2_out}}", "operator": "+", "right": "{{number_1_out}}",
        }, "Compute")
        self.assertFalse(rejected["ok"])
        self.assertEqual(rejected["errors"][0]["key"], "No numeric output is available for this reference.")
        self.assertNotIn("config", rejected)
        self.assertEqual(graph, original)

    def test_creating_compute_requires_an_existing_number_module(self):
        only_compute = workflow(compute("Seed", 1, "{{compute_1_out}}", "+", "{{compute_1_out}}"))
        listed = insertion_options(only_compute, "compute", "Next")
        self.assertFalse(listed["ok"])
        self.assertEqual(listed["errors"][0]["key"], "Add a Number module before creating Compute.")
        self.assertEqual(listed["options"], [])
        selected = compute_config(only_compute, {
            "left": "{{compute_1_out}}", "operator": "+", "right": "{{compute_1_out}}",
        }, context={"name": "Next", "type": "compute", "edge": only_compute["edges"][1]})
        self.assertFalse(selected["ok"])
        self.assertEqual(selected["errors"][0]["key"], "Add a Number module before creating Compute.")
        self.assertNotIn("config", selected)
        offered = insertion_options(workflow(number(), compute()), "compute", "Next")
        self.assertTrue(offered["ok"], offered)
        chained = workflow(
            compute("Seed", 1, "{{compute_1_out}}", "+", "{{compute_1_out}}"),
            compute("Next", 2, "{{compute_1_out}}", "+", "{{compute_1_out}}"),
        )
        existing = compute_config(chained, node_name="Next")
        self.assertTrue(existing["ok"], existing)
        self.assertEqual([item["value"] for item in existing["options"]], ["{{compute_1_out}}"])
        self.assertFalse(insertion_options(chained, "compute", "Third")["ok"])

    def test_operator_catalog_lists_only_earlier_text_outputs(self):
        graph = workflow(text("Early", 1, "*"), number(), compute(), text("Late", 2, "+"))
        original = copy.deepcopy(graph)
        listed = compute_config(graph, node_name="Compute")
        self.assertTrue(listed["ok"], listed)
        self.assertEqual(listed["operators"], ["+", "-", "*", "/", "^", "%", "{{text_1_out}}"])
        accepted = compute_config(graph, {
            "left": "{{number_1_out}}", "operator": " {{TEXT_1_OUT}} ", "right": "{{number_1_out}}",
        }, "Compute")
        self.assertTrue(accepted["ok"], accepted)
        self.assertEqual(accepted["config"]["operator"], "{{text_1_out}}")
        rejected = compute_config(graph, {
            "left": "{{number_1_out}}", "operator": "{{text_2_out}}", "right": "{{number_1_out}}",
        }, "Compute")
        self.assertFalse(rejected["ok"])
        self.assertEqual(rejected["errors"][0]["key"], "No Text output is available for this reference.")
        self.assertEqual(graph, original)
        missing = compute_config(workflow(number(), compute()), dict(compute(), operator="{{text_1_out}}"), "Compute")
        self.assertFalse(missing["ok"])
        self.assertEqual(missing["errors"][0]["key"], "No Text output is available for this reference.")
        legal = workflow(text(), number(), compute(operator="{{text_1_out}}"))
        self.assertEqual(validate_workflow(legal, refs=False), [])
        self.assertEqual(validate_workflow(legal, refs=True), [])
        late = workflow(number(), compute(operator="{{text_1_out}}"), text())
        self.assertEqual(validate_workflow(late, refs=False), [])
        self.assertTrue(any("has not run yet" in error["key"] for error in validate_workflow(late, refs=True)))

    def test_config_canonicalizes_references_operator_and_allows_same_operand(self):
        result = compute_config(workflow(number(), compute()), {
            "left": "  {{NuMbEr_1_OUT}} ", "operator": " ^ ", "right": "{{NUMBER_1_OUT}}"}, "Compute")
        self.assertTrue(result["ok"])
        self.assertEqual(result["config"], {
            "left": "{{number_1_out}}", "operator": "^", "right": "{{number_1_out}}"})

    def test_missing_malformed_non_numeric_deleted_and_self_references_fail(self):
        graph = workflow(number(), compute())
        invalid = [None, {}, [], False,
                   {"left": "", "operator": "+", "right": "{{number_1_out}}"}]
        invalid += [dict(compute(), left=value) for value in (
            None, False, 3.14, "3.14", "{{text_1_out}}", "{{shell_1_exitcode}}",
            "{{evaluate_1_out}}", "{{Agent_out}}", "{{number_99_out}}",
            "{{number_1_out}} + 1", "{{number_01_out}}", "{{compute_1_out}}")]
        invalid += [dict(compute(), operator=value) for value in (None, False, "", "**", "//", "eval", "{{number_1_out}}")]
        for config in invalid:
            with self.subTest(config=config):
                result = compute_config(graph, config, "Compute")
                self.assertFalse(result["ok"])
                self.assertTrue(result["errors"])
                self.assertNotIn("config", result)
        self.assertEqual(compute_config(graph, dict(compute(), left="{{compute_1_out}}"), "Compute")
                         ["errors"][0]["key"], "Compute cannot reference its own output.")

    def test_schema_always_checks_business_rules_and_checks_upstream_when_requested(self):
        for change in ({"left": ""}, {"right": "{{number_2_out}}"}, {"operator": "//"},
                       {"left": "{{compute_1_out}}"}, {"left": "{{text_1_out}}"}):
            graph = workflow(number(), dict(compute(), **change))
            with self.subTest(change=change):
                self.assertTrue(validate_workflow(graph, refs=False))
                self.assertTrue(validate_workflow(graph, refs=True))
        for value in (None, False, 0, -1, 1.0, 1.5, 1000000000):
            self.assertTrue(validate_workflow(workflow(number(), dict(compute(), computeIndex=value)), refs=False))
        duplicate = workflow(number(), compute(), compute("Copy", 1))
        self.assertIn("Compute output identifiers must be unique.",
                      [error["key"] for error in validate_workflow(duplicate, refs=False)])
        downstream = workflow(compute(), number())
        self.assertEqual(validate_workflow(downstream, refs=False), [])
        self.assertIn("has not run yet", validate_workflow(downstream, refs=True)[0]["key"])
        disconnected = workflow(compute())
        disconnected["agents"].append(number())
        self.assertIn("not on the workflow path", validate_workflow(disconnected)[0]["key"])

    def test_numeric_catalog_rejects_ambiguous_producers_and_ignores_invalid_indices(self):
        for producers, reference in [([number(), number("Other")], "{{number_1_out}}"),
                                     ([number(), compute(), compute("Other")], "{{compute_1_out}}")]:
            graph = workflow(*producers, compute("Consumer", 2))
            expected = {"key": "The numeric output reference {ref} is ambiguous.", "vars": {"ref": reference}}
            with self.subTest(reference=reference):
                self.assertEqual(compute_config(graph, node_name="Consumer")["errors"], [expected])
                selected = compute_config(graph, compute("Consumer", 2), "Consumer")
                self.assertFalse(selected["ok"])
                self.assertEqual(selected["errors"], [expected])
                self.assertNotIn("config", selected)
                self.assertIn(expected, validate_workflow(graph, refs=False))
        graph = {"agents": [number(index=1.0), compute(index=1.0)]}
        result = compute_config(graph)
        self.assertFalse(result["ok"])
        self.assertEqual(result["options"], [])

    def test_compute_reference_is_typed_and_available_to_print_and_chains(self):
        graph = workflow(number(), compute(), compute("Next", 2, left="{{compute_1_out}}"), print_node("{{compute_2_out}}"))
        self.assertEqual(validate_workflow(graph), [])
        ref = find_refs("Result {{COMPUTE_1_OUT}}.")[0]
        self.assertEqual(ref["kind"], "compute")
        self.assertEqual(resolve_producer(ref, graph)["name"], "Compute")
        self.assertEqual(print_config(graph, " {{COMPUTE_2_OUT}} ", node_name="Print")["source"], "{{compute_2_out}}")
        cycle = workflow(compute("First", 1, left="{{compute_2_out}}", right="{{compute_2_out}}"),
                         compute("Second", 2, left="{{compute_1_out}}", right="{{compute_1_out}}"))
        self.assertTrue(validate_workflow(cycle))

    def test_cli_distinguishes_omitted_and_null_config_and_emits_canonical_selection(self):
        graph = workflow(number(), compute())
        for extra, expected in [({}, True), ({"config": None}, False),
                                ({"config": dict(compute(), left=" {{NUMBER_1_OUT}} ")}, True)]:
            with self.subTest(extra=extra):
                child = subprocess.run([sys.executable, "-m", "engine", "compute-config"],
                                       input=json.dumps({"workflow": graph, "nodeName": "Compute", **extra}),
                                       cwd=Path(__file__).resolve().parents[1], text=True,
                                       capture_output=True, timeout=5)
                self.assertEqual(child.returncode, 0 if expected else 1, child.stderr)
                result = json.loads(child.stdout)
                self.assertEqual(result["ok"], expected)
                self.assertEqual(len(result["options"]), 1)
                if expected and "config" in extra:
                    self.assertEqual(result["config"]["left"], "{{number_1_out}}")


if __name__ == "__main__":
    unittest.main()
