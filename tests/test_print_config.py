import copy
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.errors import EngineError
from engine.project_service import create
from engine.interpreter import execute_node, execute_workflow
from engine.outputs import save_text_output
from engine.refs import print_config
from engine.schema import validate_workflow
from tests.test_print_node import print_node, workflow

ROOT = Path(__file__).resolve().parents[1]
TEXT = {"name": "Text", "type": "text", "textIndex": 1, "text": ""}


def cli(*arguments, payload=None):
    return subprocess.run([sys.executable, "-m", "engine", *arguments], cwd=ROOT,
                          input=json.dumps(payload), text=True, capture_output=True, timeout=5)


class PrintConfigurationTests(unittest.TestCase):
    def test_internal_structural_catalog_is_distinct_from_contextual_public_catalog(self):
        graph = {"agents": [
            {"name": "Agent", "type": "llm"},
            {"name": "Shell", "type": "shell", "shellIndex": 2}, TEXT,
            {"name": "Evaluate", "type": "evaluate", "evaluateIndex": 3},
            {"name": "Number", "type": "number", "numberIndex": 4, "value": "0"},
            {"name": "Boolean", "type": "boolean", "booleanIndex": 6, "value": "true"},
            {"name": "Color", "type": "color", "colorIndex": 7, "value": "#000000"},
            {"name": "Compute", "type": "compute", "computeIndex": 8,
             "left": "{{number_4_out}}", "operator": "+", "right": "{{number_4_out}}"},
            {"name": "Open", "type": "open", "openIndex": 5},
            print_node(), {"name": "Write", "type": "write"},
            {"name": "Parallel", "type": "parallel"}, {"name": "Merge", "type": "merge"},
        ], "edges": []}
        original = copy.deepcopy(graph)
        expected = ["{{Agent_out}}", "{{shell_2_stdout}}", "{{shell_2_stderr}}", "{{shell_2_exitcode}}",
                    "{{text_1_out}}", "{{number_4_out}}", "{{boolean_6_out}}", "{{color_7_out}}",
                    "{{compute_8_out}}"]
        response = cli("print-config", payload={"workflow": graph})
        self.assertEqual(response.returncode, 0, response.stderr)
        self.assertEqual([item["value"] for item in json.loads(response.stdout)["options"]], expected)
        result = print_config(graph, structural=True)
        self.assertEqual(result, {"ok": True, "options": [{"value": ref, "label": ref} for ref in expected],
                                  "asyncOptions": [{"value": value, "label": value}
                                                   for value in ("false", "true", "{{boolean_6_out}}")],
                                  "asyncPrint": "false", "errors": []})
        for ref in expected:
            with self.subTest(ref=ref):
                selected = print_config(graph, " \t" + ref.upper() + "\n", structural=True)
                self.assertTrue(selected["ok"])
                self.assertEqual(selected["source"], ref)
        for ref in ("{{evaluate_3_out}}", "{{open_file_5_path}}", "{{open_file_5_stream}}"):
            with self.subTest(excluded=ref):
                self.assertFalse(print_config(graph, ref, structural=True)["ok"])
        self.assertEqual(graph, original)

    def test_source_omission_lists_but_present_null_false_or_blank_rejects(self):
        graph = workflow(TEXT, print_node())
        self.assertTrue(print_config(graph, node_name="Print")["ok"])
        for source in [None, False, True, 0, 1, [], {}, "", " \n\t"]:
            with self.subTest(source=source):
                result = cli("print-config", payload={"workflow": graph, "nodeName": "Print", "source": source})
                self.assertEqual(result.returncode, 1)
                payload = json.loads(result.stdout)
                self.assertFalse(payload["ok"])
                self.assertNotIn("source", payload)
                self.assertEqual(payload["errors"][0]["key"], "No output selected.")

    def test_missing_producers_and_invalid_selector_cannot_be_configured(self):
        for nodes in [[], [print_node()], [{"name": "Write", "type": "write"}],
                      [{"name": "Parallel", "type": "parallel"}, {"name": "Merge", "type": "merge"}],
                      [{"name": "Evaluate", "type": "evaluate", "evaluateIndex": 1}],
                      [{"name": "Open", "type": "open", "openIndex": 1}]]:
            with self.subTest(nodes=nodes):
                result = print_config({"agents": nodes}, structural=True)
                self.assertFalse(result["ok"])
                self.assertEqual(result["options"], [])
                self.assertEqual(result["errors"][0]["key"], "Add an output-producing module before creating Print.")
        shell_only = print_config({"agents": [{"name": "Shell", "type": "shell", "shellIndex": 1}]}, structural=True)
        self.assertTrue(shell_only["ok"], shell_only)
        self.assertEqual([item["value"] for item in shell_only["options"]],
                         ["{{shell_1_stdout}}", "{{shell_1_stderr}}", "{{shell_1_exitcode}}"])
        for source in ["text_1_out", "prefix {{text_1_out}}", "{{text_1_out}} {{text_1_out}}", "{{text_0_out}}", "{{../x_out}}"]:
            with self.subTest(source=source):
                result = print_config({"agents": [TEXT]}, source, structural=True)
                self.assertFalse(result["ok"])
                self.assertEqual(result["errors"][0]["key"], "Select a valid output reference for Print.")
        for source in ["{{Print_out}}", "{{Write_out}}", "{{text_2_out}}", "{{Removed_out}}"]:
            with self.subTest(source=source):
                self.assertEqual(print_config({"agents": [TEXT]}, source, structural=True)["errors"][0]["key"],
                                 "No output is available for this reference.")

    def test_catalog_never_invents_unresolvable_indexes_or_duplicate_options(self):
        nodes = [TEXT, dict(TEXT, name="AnotherText"),
                 {"name": "Legacy", "type": "text"},
                 {"name": "BadBool", "type": "number", "numberIndex": True},
                 {"name": "BadZero", "type": "number", "numberIndex": 0},
                 {"name": "TooLarge", "type": "number", "numberIndex": 1000000000},
                 {"name": "BadString", "type": "number", "numberIndex": "1"},
                 {"name": "MalformedType", "type": []}, {"name": "FalseType", "type": False}]
        self.assertEqual(print_config({"agents": nodes}, structural=True)["options"], [])
        self.assertTrue(any("ambiguous" in error["key"] for error in
                            print_config({"agents": nodes}, "{{text_1_out}}", structural=True)["errors"]))

    def test_schema_and_cli_validation_require_source_even_with_graph_checks_disabled(self):
        invalid = [print_node(None), print_node(False), print_node(""), print_node("  "),
                   print_node("text_1_out"), print_node("{{text_2_out}}"), print_node("{{Print_out}}")]
        missing = print_node()
        missing.pop("source")
        invalid.append(missing)
        for node in invalid:
            with self.subTest(node=node):
                graph = workflow(TEXT, node)
                original = copy.deepcopy(graph)
                self.assertTrue(validate_workflow(graph, refs=False))
                self.assertTrue(validate_workflow(graph, refs=True))
                result = cli("validate", payload={"workflow": graph})
                self.assertEqual(result.returncode, 1)
                self.assertFalse(json.loads(result.stdout)["ok"])
                self.assertEqual(graph, original)
        graph = workflow(print_node(), TEXT)
        self.assertEqual(validate_workflow(graph, refs=False), [])
        self.assertTrue(any("has not run yet" in error["key"] for error in validate_workflow(graph)))

    def test_creation_lists_allowed_families_and_settings_exclude_forward_refs(self):
        graph = workflow(
            {"name": "Agent", "type": "llm"}, TEXT,
            {"name": "Number", "type": "number", "numberIndex": 1, "value": "0"},
            {"name": "Boolean", "type": "boolean", "booleanIndex": 1, "value": "true"},
            {"name": "Color", "type": "color", "colorIndex": 1, "value": "#000000"},
            {"name": "Compute", "type": "compute", "computeIndex": 1,
             "left": "{{number_1_out}}", "operator": "+", "right": "{{number_1_out}}"},
            {"name": "Shell", "type": "shell", "shellIndex": 1},
            {"name": "Evaluate", "type": "evaluate", "evaluateIndex": 1},
            {"name": "Open", "type": "open", "openIndex": 1},
            print_node("{{text_1_out}}"),
            {"name": "Later", "type": "text", "textIndex": 2, "text": "later"},
            {"name": "LaterShell", "type": "shell", "shellIndex": 2},
        )
        created = print_config(graph)
        self.assertTrue(created["ok"], created)
        self.assertEqual([item["value"] for item in created["options"]], [
            "{{Agent_out}}", "{{text_1_out}}", "{{number_1_out}}", "{{boolean_1_out}}",
            "{{color_1_out}}", "{{compute_1_out}}", "{{shell_1_stdout}}", "{{shell_1_stderr}}",
            "{{shell_1_exitcode}}", "{{text_2_out}}", "{{shell_2_stdout}}", "{{shell_2_stderr}}",
            "{{shell_2_exitcode}}",
        ])
        settings = print_config(graph, node_name="Print")
        self.assertTrue(settings["ok"], settings)
        self.assertEqual([item["value"] for item in settings["options"]], [
            "{{Agent_out}}", "{{text_1_out}}", "{{number_1_out}}", "{{boolean_1_out}}",
            "{{color_1_out}}", "{{compute_1_out}}", "{{shell_1_stdout}}", "{{shell_1_stderr}}",
            "{{shell_1_exitcode}}",
        ])
        self.assertFalse(print_config(graph, "{{text_2_out}}", node_name="Print")["ok"])
        self.assertFalse(print_config(graph, "{{shell_2_stdout}}", node_name="Print")["ok"])
        for ref in ("{{shell_1_stdout}}", "{{shell_1_stderr}}", "{{shell_1_exitcode}}"):
            with self.subTest(ref=ref):
                self.assertTrue(print_config(graph, ref, node_name="Print")["ok"])

    def test_settings_use_graph_ancestors_even_when_print_is_not_on_the_start_path(self):
        graph = {
            "agents": [
                {"name": "Color", "type": "color", "colorIndex": 1, "value": "#000000"},
                {"name": "Boolean", "type": "boolean", "booleanIndex": 1, "value": "true"},
                TEXT,
                {"name": "Pietro", "type": "llm"},
                print_node("{{Pietro_out}}", "Print2"),
                {"name": "Later", "type": "text", "textIndex": 2, "text": "later"},
            ],
            "startPoint": {"x": 0, "y": 0}, "stopPoint": {"x": 0, "y": 100},
            "edges": [
                {"from": {"name": "__start__", "pin": "bottom"}, "to": {"name": "Color", "pin": "top"}},
                {"from": {"name": "Color", "pin": "bottom"}, "to": {"name": "Boolean", "pin": "top"}},
                {"from": {"name": "Text", "pin": "bottom"}, "to": {"name": "Pietro", "pin": "top"}},
                {"from": {"name": "Pietro", "pin": "bottom"}, "to": {"name": "Print2", "pin": "top"}},
                {"from": {"name": "Print2", "pin": "bottom"}, "to": {"name": "Later", "pin": "top"}},
                {"from": {"name": "Later", "pin": "bottom"}, "to": {"name": "__stop__", "pin": "top"}},
            ],
        }
        original = copy.deepcopy(graph)
        listed = print_config(graph, node_name="Print2")
        self.assertTrue(listed["ok"], listed)
        self.assertEqual([item["value"] for item in listed["options"]],
                         ["{{text_1_out}}", "{{Pietro_out}}"])
        self.assertEqual([item["value"] for item in listed["asyncOptions"]],
                         ["false", "true", "{{boolean_1_out}}"])
        self.assertFalse(any("not reachable from Start" in error["key"] for error in listed["errors"]))
        selected = print_config(graph, " {{PIETRO_OUT}} ", " {{BOOLEAN_1_OUT}} ", "Print2")
        self.assertTrue(selected["ok"], selected)
        self.assertEqual(selected["source"], "{{Pietro_out}}")
        self.assertEqual(selected["asyncPrint"], "{{boolean_1_out}}")
        self.assertFalse(print_config(graph, "{{color_1_out}}", "false", "Print2")["ok"])
        self.assertFalse(print_config(graph, "{{text_2_out}}", "false", "Print2")["ok"])
        unwired = copy.deepcopy(graph)
        unwired["edges"] = [edge for edge in unwired["edges"] if edge["to"]["name"] != "Print2"
                            and edge["from"]["name"] != "Print2"]
        unwired["edges"].append(
            {"from": {"name": "Pietro", "pin": "bottom"}, "to": {"name": "Later", "pin": "top"}})
        detached = print_config(unwired, "{{Pietro_out}}", "false", "Print2")
        self.assertFalse(detached["ok"])
        self.assertEqual(detached["options"], [])
        self.assertFalse(any("not reachable from Start" in error["key"] for error in detached["errors"]))
        self.assertEqual(graph, original)

    def test_creation_lists_async_literals_and_unique_boolean_outputs(self):
        graph = {"agents": [TEXT, {"name": "Boolean", "type": "boolean", "booleanIndex": 1, "value": "true"},
                            print_node()]}
        created = print_config(graph, "{{text_1_out}}", "true")
        self.assertTrue(created["ok"], created)
        self.assertEqual(created["asyncPrint"], "true")
        self.assertEqual([item["value"] for item in created["asyncOptions"]],
                         ["false", "true", "{{boolean_1_out}}"])
        referenced = print_config(graph, "{{text_1_out}}", " {{BOOLEAN_1_OUT}} ")
        self.assertTrue(referenced["ok"], referenced)
        self.assertEqual(referenced["asyncPrint"], "{{boolean_1_out}}")

    def test_settings_list_boolean_outputs_that_finish_before_print(self):
        graph = workflow(
            {"name": "Boolean", "type": "boolean", "booleanIndex": 1, "value": "true"},
            TEXT,
            print_node("{{text_1_out}}"),
            {"name": "LaterBool", "type": "boolean", "booleanIndex": 2, "value": "false"},
        )
        result = print_config(graph, node_name="Print")
        self.assertTrue(result["ok"], result)
        self.assertEqual([item["value"] for item in result["asyncOptions"]],
                         ["false", "true", "{{boolean_1_out}}"])
        self.assertTrue(print_config(graph, "{{text_1_out}}", "{{boolean_1_out}}", "Print")["ok"])
        self.assertFalse(print_config(graph, "{{text_1_out}}", "{{boolean_2_out}}", "Print")["ok"])

    def test_zero_false_and_empty_output_values_do_not_remove_producers(self):
        for producer, source in [(TEXT, "{{text_1_out}}"),
                                 ({"name": "Number", "type": "number", "numberIndex": 1, "value": "0"}, "{{number_1_out}}"),
                                 ({"name": "Boolean", "type": "boolean", "booleanIndex": 1, "value": "false"}, "{{boolean_1_out}}")]:
            with self.subTest(source=source):
                self.assertTrue(print_config(workflow(producer, print_node(source)), source, node_name="Print")["ok"])
                self.assertEqual(validate_workflow(workflow(producer, print_node(source))), [])

    def test_invalid_workflow_payload_returns_structured_error_without_crashing(self):
        for payload in [None, {}, {"workflow": None}, {"workflow": []}, {"workflow": {"agents": None}}]:
            with self.subTest(payload=payload):
                result = cli("print-config", payload=payload)
                self.assertEqual(result.returncode, 1)
                self.assertFalse(json.loads(result.stdout)["ok"])
                self.assertEqual(result.stderr, "")

    def test_run_node_print_is_blocked_even_with_run_id_before_dispatch(self):
        with tempfile.TemporaryDirectory() as folder:
            settings = Path(folder) / "YAAM-data" / "workflow"
            create(folder)
            (settings / "workflow.json").write_text(json.dumps({"workflow": workflow(TEXT, print_node())}))
            for suffix in [[], ["--run-id", "ValidRun"]]:
                with self.subTest(suffix=suffix):
                    result = cli("run", "--project", folder, "--node", "pRiNt", *suffix)
                    self.assertEqual(result.returncode, 2)
                    self.assertIn("Print can only run as part of a workflow.", result.stderr)
                    self.assertEqual(result.stdout, "")
            self.assertEqual(sorted(item.name for item in settings.iterdir()), ["runs", "workflow.json"])

    def test_direct_execution_and_full_workflow_cannot_bypass_required_configuration(self):
        with tempfile.TemporaryDirectory() as folder, patch("engine.print_message.print_message_dialog") as dialog:
            project = {"root": Path(folder), "workflow": workflow(TEXT, print_node())}
            for run_id in [None, "", False, 123, "../other", "a" * 51]:
                with self.subTest(run_id=run_id):
                    project["run_id"] = run_id
                    with self.assertRaisesRegex(EngineError, "Print can only run as part of a workflow"):
                        execute_node(project, "Print")
            # Materialized stale output does not stand in for a deleted producer.
            project["run_id"] = "ValidRun"
            save_text_output(folder, "ValidRun", 1, {"output": "stale"})
            project["workflow"] = workflow(print_node())
            with self.assertRaisesRegex(EngineError, "No output is available"):
                execute_node(project, "Print")
            for source in [None, "", False, "{{text_2_out}}"]:
                project["workflow"] = workflow(TEXT, print_node(source))
                with self.subTest(source=source), self.assertRaises(EngineError):
                    execute_workflow(project, "InvalidRun")
            dialog.assert_not_called()


if __name__ == "__main__":
    unittest.main()
