import copy
import itertools
import json
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from engine import project_service, runtime
from engine.errors import EngineError
from engine.interpreter import execute_node, execute_workflow
from engine.nodes.boolean import BooleanNodeExecutor, parse_boolean
from engine.nodes.print import PrintNodeExecutor
from engine.nodes.write import WriteNodeExecutor
from engine.outputs import (
    apply_output_refs, copy_outputs, inject_output_refs, load_outputs, output_dir,
    resolve_boolean_index, save_boolean_output, save_text_output,
)
from engine.refs import (
    compute_config, find_refs, output_reference_options, print_config,
    resolve_producer, validate_output_refs,
)
from engine.runs import read_state
from engine.schema import _run_output_name_ok, _validate_run_outputs, validate_project, validate_workflow
from engine.walk import executable_nodes, reachable_order
from tests.test_print_node import workflow


TRUE_TOKENS = ("y", "Y", "yes", "YES", "Yes", "t", "T", "true", "TRUE", "True")
FALSE_TOKENS = ("n", "N", "no", "NO", "No", "f", "F", "false", "FALSE", "False")


def boolean(name="Boolean", index=1, value="true"):
    return {"name": name, "type": "boolean", "booleanIndex": index, "value": value}


class BooleanParsingTests(unittest.TestCase):
    def test_exact_whitelist_returns_real_booleans_and_canonical_json_output(self):
        for tokens, expected in ((TRUE_TOKENS, True), (FALSE_TOKENS, False)):
            for token in tokens:
                with self.subTest(token=token):
                    self.assertIs(parse_boolean(token), expected)
                    result = BooleanNodeExecutor().execute(boolean(value=token), {})
                    self.assertEqual(result, {"code": 0, "stdout": json.dumps(expected),
                                              "stderr": "", "output": json.dumps(expected)})
                    self.assertIs(json.loads(result["output"]), expected)

    def test_every_other_case_permutation_fails(self):
        supported = set(TRUE_TOKENS + FALSE_TOKENS)
        for word in ("yes", "true", "no", "false"):
            for characters in itertools.product(*[(char.lower(), char.upper()) for char in word]):
                token = "".join(characters)
                if token not in supported:
                    with self.subTest(token=token), self.assertRaises(EngineError):
                        parse_boolean(token)

    def test_blank_spaces_numbers_unrecognized_strings_and_nonstring_values_fail(self):
        invalid = ["", " ", "\t\n", "0", "1", "-1", "0.0", "1.0", "on", "off",
                   "null", "None", "[]", "{}", "sí", "vero", "falso", "true false",
                   "true\0", "true\n", None, True, False, 0, 1, 0.0, 1.0, [], {}, b"true"]
        for token in TRUE_TOKENS + FALSE_TOKENS:
            invalid.extend((" " + token, token + " ", "\t" + token, token + "\n"))
        for token in invalid:
            with self.subTest(token=token):
                with self.assertRaisesRegex(EngineError, "Could not parse .* as a boolean"):
                    parse_boolean(token)
                with self.assertRaises(EngineError):
                    BooleanNodeExecutor().execute(boolean(value=token), {})


class BooleanConfigTests(unittest.TestCase):
    def test_schema_allows_empty_editable_values_but_rejects_nonstrings(self):
        for value in ("", "bad token", " true ", "{{boolean_2_out}}"):
            self.assertEqual(validate_workflow(workflow(boolean(value=value)), refs=False), [])
        omitted = boolean()
        omitted.pop("value")
        self.assertEqual(validate_workflow(workflow(omitted)), [])
        for value in (None, True, False, 0, 1, 1.5, [], {}):
            with self.subTest(value=value):
                self.assertTrue(validate_workflow(workflow(boolean(value=value)), refs=False))

    def test_index_is_required_bounded_integer_and_unique(self):
        omitted = boolean()
        omitted.pop("booleanIndex")
        self.assertTrue(validate_workflow(workflow(omitted), refs=False))
        for index in (None, False, True, 0, -1, 1.0, 1.5, "1", [], {}, 1000000000):
            node = boolean(index=index)
            with self.subTest(index=index):
                self.assertTrue(validate_workflow(workflow(node), refs=False))
                self.assertEqual(output_reference_options(workflow(node)), [])
                with self.assertRaisesRegex(EngineError, "Invalid module Boolean"):
                    resolve_boolean_index(node, workflow(node))
        for index in (1, 999999999):
            node = boolean(index=index)
            self.assertEqual(validate_workflow(workflow(node)), [])
            self.assertEqual(resolve_boolean_index(node, workflow(node)), index)
        duplicate = workflow(boolean(), boolean("Copy"))
        self.assertIn("Boolean output identifiers must be unique.",
                      [error["key"] for error in validate_workflow(duplicate, refs=False)])

    def test_boolean_reference_is_typed_case_insensitive_and_index_based(self):
        producer = boolean("Renamed", 7)
        graph = workflow(producer, boolean("Consumer", 8, "{{BOOLEAN_7_OUT}}"))
        original = copy.deepcopy(graph)
        ref = find_refs("Value {{BOOLEAN_7_OUT}}")[0]
        self.assertEqual(ref, {"raw": "{{BOOLEAN_7_OUT}}", "kind": "boolean", "index": 7})
        self.assertIs(resolve_producer(ref, graph), producer)
        self.assertIsNone(resolve_producer(find_refs("{{Renamed_out}}")[0], graph))
        self.assertEqual(validate_workflow(graph), [])
        self.assertEqual(graph, original)
        self.assertEqual(print_config(graph, " {{BOOLEAN_7_OUT}} ", node_name="Consumer")["source"], "{{boolean_7_out}}")
        self.assertEqual(output_reference_options(graph, "Consumer"), [
            {"value": "{{boolean_7_out}}", "label": "{{boolean_7_out}}"}])

    def test_boolean_is_not_a_numeric_compute_operand(self):
        graph = workflow(boolean(), {"name": "Number", "type": "number", "numberIndex": 1, "value": "1"})
        self.assertEqual(compute_config(graph, structural=True)["options"],
                         [{"value": "{{number_1_out}}", "label": "{{number_1_out}}"}])
        config = {"left": "{{boolean_1_out}}", "operator": "+", "right": "{{number_1_out}}"}
        self.assertFalse(compute_config(graph, config, structural=True)["ok"])
        self.assertEqual(compute_config(workflow(boolean()))["options"], [])

    def test_reference_validation_rejects_missing_downstream_disconnected_and_self(self):
        consumer = boolean("Consumer", 2, "{{boolean_1_out}}")
        disconnected = workflow(consumer)
        disconnected["agents"].append(boolean())
        cases = [(workflow(consumer), "Unknown output reference"),
                 (workflow(consumer, boolean()), "has not run yet"),
                 (disconnected, "not on the workflow path"),
                 (workflow(boolean(value="{{boolean_1_out}}")), "has not run yet")]
        for graph, message in cases:
            with self.subTest(message=message):
                self.assertIn(message, validate_output_refs(graph)[0]["key"])

    def test_binding_snapshots_common_outputs_and_does_not_recursively_expand(self):
        for key in ("Agent", "text_1_out", "shell_1_stdout", "evaluate_1_out", "boolean_1_out"):
            source = "{{Agent_out}}" if key == "Agent" else "{{" + key.upper() + "}}"
            node = boolean(value=source)
            original = copy.deepcopy(node)
            outputs = {key: "False"}
            snapshot = copy_outputs(outputs)
            bound = copy.deepcopy(node)
            BooleanNodeExecutor().bind_inputs(bound, {}, snapshot)
            outputs[key] = "true"
            self.assertEqual(BooleanNodeExecutor().execute(bound, {})["output"], "false")
            self.assertEqual(node, original)
        node = boolean(value="{{text_1_out}}")
        apply_output_refs(node, {"text_1_out": "{{boolean_1_out}}", "boolean_1_out": "true"})
        self.assertEqual(node["value"], "{{boolean_1_out}}")
        with self.assertRaises(EngineError):
            BooleanNodeExecutor().execute(node, {})

    def test_cli_print_catalog_and_validate_support_boolean_without_compute_coercion(self):
        graph = workflow(boolean(), {"name": "Print", "type": "print", "source": "{{boolean_1_out}}"})
        for command, extra, expected in (("print-config", {}, True),
                                         ("print-config", {"source": "{{BOOLEAN_1_OUT}}"}, True),
                                         ("compute-config", {}, False), ("validate", {}, True)):
            with self.subTest(command=command, extra=extra):
                child = subprocess.run([sys.executable, "-m", "engine", command],
                                       input=json.dumps({"workflow": graph, "nodeName": "Print", **extra}),
                                       cwd=Path(__file__).resolve().parents[1], capture_output=True,
                                       text=True, timeout=5)
                self.assertEqual(child.returncode, 0 if expected else 1, child.stderr)
                result = json.loads(child.stdout)
                self.assertEqual(result["ok"], expected)
                if command == "print-config":
                    self.assertEqual(result["options"],
                                     [{"value": "{{boolean_1_out}}", "label": "{{boolean_1_out}}"}])


class BooleanWorkflowTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.graph = workflow({"name": "Input", "type": "text", "textIndex": 1, "text": "No"},
                              boolean(value="{{text_1_out}}"),
                              boolean("Chained", 2, "{{boolean_1_out}}"),
                              {"name": "Text", "type": "text", "textIndex": 2,
                               "text": "{{boolean_1_out}} / {{BOOLEAN_2_OUT}}"})
        self.project = {"root": self.root, "run_id": "BooleanRun", "workflow": self.graph}
        project_service.create(self.root)
        self.settings = self.root / "YAAM-data" / "workflow" / "workflow.json"
        self.settings.write_text(json.dumps({"workflow": self.graph}), encoding="utf-8")

    def tearDown(self):
        runtime.reset()
        self.temp.cleanup()

    def cli(self, *arguments):
        return subprocess.run([sys.executable, "-m", "engine", "run", "--project", str(self.root), *arguments],
                              cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True, timeout=5)

    def test_full_cli_workflow_persists_false_chains_and_keeps_settings_unchanged(self):
        original = self.settings.read_bytes()
        result = self.cli("--run-id", "BooleanRun")
        self.assertEqual(result.returncode, 0, result.stderr)
        state = read_state(self.root, "BooleanRun")
        self.assertEqual(state["status"], "ok")
        self.assertIsNone(state["error"])
        outputs = load_outputs(self.root, "BooleanRun")
        self.assertEqual(outputs["boolean_1_out"], "false")
        self.assertEqual(outputs["boolean_2_out"], "false")
        self.assertEqual(outputs["text_2_out"], "false / false")
        self.assertIs(json.loads(outputs["boolean_1_out"]), False)
        self.assertNotIn("Boolean", outputs)
        self.assertEqual(self.settings.read_bytes(), original)
        self.assertEqual(validate_project(self.root), [])
        self.assertEqual(_validate_run_outputs(output_dir(self.root, "BooleanRun"), "BooleanRun"), [])
        self.assertEqual(executable_nodes(self.graph), reachable_order(self.graph))
        self.assertEqual([node["name"] for node in executable_nodes(self.graph)],
                         ["Input", "Boolean", "Chained", "Text"])

    def test_standalone_is_disabled_even_with_explicit_cli_run_id(self):
        for arguments in (("--node", "Boolean"), ("--node", "bOoLeAn", "--run-id", "BooleanRun")):
            result = self.cli(*arguments)
            self.assertEqual(result.returncode, 2)
            self.assertIn("Boolean can only run as part of a workflow.", result.stderr)
        with patch("engine.nodes.boolean.BooleanNodeExecutor.execute") as execute:
            for run_id in (None, "", False, 0, "../other", "bad-run", "a" * 51):
                self.project["run_id"] = run_id
                with self.assertRaisesRegex(EngineError, "Boolean can only run as part of a workflow"):
                    execute_node(self.project, "Boolean")
            execute.assert_not_called()
        self.assertFalse(output_dir(self.root, "BooleanRun").exists())

    def test_invalid_index_fails_before_binding_or_output_and_invalid_save_is_ignored(self):
        for index in (None, False, True, 0, -1, 1.0, 1.5, "1", 1000000000):
            with self.subTest(index=index):
                self.graph["agents"][1]["booleanIndex"] = index
                with patch("engine.nodes.boolean.BooleanNodeExecutor.bind_inputs") as bind:
                    with self.assertRaisesRegex(EngineError, "Invalid module Boolean"):
                        execute_node(self.project, "Boolean")
                    bind.assert_not_called()
                save_boolean_output(self.root, "BooleanRun", index, {"output": "true"})
                self.assertFalse(output_dir(self.root, "BooleanRun").exists())

    def test_saved_outputs_remain_snapshots_are_overwritten_and_have_valid_names(self):
        save_boolean_output(self.root, "BooleanRun", 7, {"output": "false"})
        previous = load_outputs(self.root, "BooleanRun")
        save_boolean_output(self.root, "BooleanRun", 7, {"output": "true"})
        self.assertEqual(previous["boolean_7_out"], "false")
        self.assertEqual(load_outputs(self.root, "BooleanRun")["boolean_7_out"], "true")
        self.assertEqual(inject_output_refs("{{BOOLEAN_7_OUT}} / {{boolean_8_out}}", previous),
                         "false / {{boolean_8_out}}")
        for name in ("boolean_1_out.txt", "boolean_999999999_out.md"):
            self.assertTrue(_run_output_name_ok(name))
        for name in ("boolean_0_out.txt", "boolean_01_out.txt", "boolean_1000000000_out.txt",
                     "boolean_1_out.exe", "boolean_1_out.json", "boolean_1_other.txt"):
            self.assertFalse(_run_output_name_ok(name))

    def test_blank_and_invalid_input_write_error_json_and_stop_downstream(self):
        for index, value in enumerate(("", " true ", "tRuE", "1", "perhaps")):
            with self.subTest(value=value):
                graph = workflow(boolean(value=value),
                                 {"name": "After", "type": "text", "textIndex": 1, "text": "must not run"})
                self.settings.write_text(json.dumps({"workflow": graph}), encoding="utf-8")
                run_id = f"Error{index}"
                result = self.cli("--run-id", run_id)
                self.assertEqual(result.returncode, 2)
                state = read_state(self.root, run_id)
                self.assertEqual(state["status"], "error")
                self.assertEqual(state["node"], "Boolean")
                self.assertIn("Could not parse", state["error"])
                self.assertIn("as a boolean", state["error"])
                self.assertEqual(load_outputs(self.root, run_id), {})

    def test_full_workflow_print_and_write_receive_canonical_true_and_false(self):
        for token, expected in (("Yes", "true"), ("NO", "false")):
            with self.subTest(token=token):
                destination = self.root / f"{expected}.txt"
                graph = workflow(boolean(value=token),
                                 {"name": "Write", "type": "write", "path": str(destination),
                                  "source": "{{boolean_1_out}}"},
                                 {"name": "Print", "type": "print", "source": "{{BOOLEAN_1_OUT}}"})
                original = copy.deepcopy(graph)
                self.project["workflow"] = graph
                show = Mock(return_value={"ok": True, "acknowledged": True})
                with patch.dict("sys.modules", {"engine.print_message": types.SimpleNamespace(print_message_dialog=show)}):
                    self.assertEqual(execute_workflow(self.project, expected), {"ok": True, "code": 0})
                show.assert_called_once_with(expected, project_root=self.project["root"])
                self.assertEqual(destination.read_text(), expected)
                self.assertEqual(graph, original)
                self.assertNotIn("Print", load_outputs(self.root, expected))

    def test_print_and_write_binding_preserve_false_snapshot_after_producer_changes(self):
        save_boolean_output(self.root, "BooleanRun", 1, {"output": "false"})
        outputs = load_outputs(self.root, "BooleanRun")
        print_node = {"type": "print", "source": "{{boolean_1_out}}"}
        destination = self.root / "snapshot.txt"
        write_node = {"type": "write", "source": "{{boolean_1_out}}", "path": str(destination)}
        PrintNodeExecutor().bind_inputs(print_node, self.project, outputs)
        WriteNodeExecutor().bind_inputs(write_node, self.project, outputs)
        save_boolean_output(self.root, "BooleanRun", 1, {"output": "true"})
        outputs["boolean_1_out"] = "true"
        show = Mock(return_value={"ok": True, "acknowledged": True})
        with patch.dict("sys.modules", {"engine.print_message": types.SimpleNamespace(print_message_dialog=show)}):
            PrintNodeExecutor().execute(print_node, self.project)
        WriteNodeExecutor().execute(write_node, self.project)
        show.assert_called_once_with("false", project_root=self.project["root"])
        self.assertEqual(destination.read_text(), "false")

    def test_interpolated_invalid_text_cannot_be_coerced_to_boolean(self):
        save_text_output(self.root, "BooleanRun", 1, {"output": "1"})
        with self.assertRaisesRegex(EngineError, "Could not parse .* as a boolean"):
            execute_node(self.project, "Boolean")
        self.assertNotIn("boolean_1_out", load_outputs(self.root, "BooleanRun"))


if __name__ == "__main__":
    unittest.main()
