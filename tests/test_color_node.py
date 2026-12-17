import copy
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
from engine.nodes.color import ColorNodeExecutor, parse_color
from engine.nodes.print import PrintNodeExecutor
from engine.nodes.write import WriteNodeExecutor
from engine.outputs import (
    apply_output_refs, copy_outputs, inject_output_refs, load_outputs, output_dir,
    resolve_color_index, save_color_output,
)
from engine.refs import (
    bind_file_path, compute_config, find_refs, output_reference_options, print_config,
    resolve_producer, validate_output_refs,
)
from engine.runs import read_state
from engine.schema import _run_output_name_ok, _validate_run_outputs, validate_project, validate_workflow
from engine.walk import executable_nodes, reachable_order
from tests.test_print_node import workflow


def color(name="Color", index=1, value="#12AbEf"):
    return {"name": name, "type": "color", "colorIndex": index, "value": value}


class ColorParsingTests(unittest.TestCase):
    def test_valid_rgb_and_css_hex_preserve_input_formatting(self):
        values = ["rgb(0,0,0)", "rgb(255,255,255)", "rgb(1, 2, 3)",
                  "rgb( 1 ,2 , 3 )", "RGB(255, 0, 128)", "rGb(00,001,002)",
                  "\t rgb(1,\r\n2,\t3) \r\n", "rgb(0000,000001,255)",
                  "#abc", "#ABcd", "#12AbEf", "#12AbEf80", "  #aBc\r\n",
                  "#000", "#fff", "#0000", "#FFFF", "#000000", "#FFFFFFFF"]
        for value in values:
            with self.subTest(value=value):
                self.assertEqual(parse_color(value), value)
                self.assertEqual(ColorNodeExecutor().execute(color(value=value), {}),
                                 {"code": 0, "stdout": value, "stderr": "", "output": value})

    def test_invalid_formats_ranges_and_types_are_execution_errors(self):
        values = ["", " ", "\r\n", "red", "transparent", "0xff0000", "12abef",
                  "#", "#1", "#12", "#12345", "#1234567", "#123456789", "#12abeg",
                  "#ff ff ff", "#123\0", "#１２３", "rgb(256,0,0)", "rgb(0,256,0)",
                  "rgb(0,0,256)", "rgb(-1,0,0)", "rgb(+1,0,0)", "rgb(1.0,0,0)",
                  "rgb(1e1,0,0)", "rgb(1%,0%,0%)", "rgb(0 0 0)", "rgb(0,0)",
                  "rgb(0,0,0,0)", "rgba(0,0,0,1)", "rgb (0,0,0)", "rgb(0,,0,0)",
                  "rgb(０,0,0)", "rgb(١,0,0)", "rgb(0,0,0);", "rgb(NaN,0,0)",
                  "rgb(inf,0,0)", "prefix #fff", "#fff suffix", "rgb(1,2,3) #fff",
                  None, True, False, 0, 1, 0.5, [], {}, b"#fff"]
        for value in values:
            with self.subTest(value=value):
                with self.assertRaisesRegex(EngineError, "Could not parse .* as a color"):
                    parse_color(value)
                with self.assertRaises(EngineError):
                    ColorNodeExecutor().execute(color(value=value), {})

    def test_oversized_channels_are_safe_and_zero_padding_does_not_change_value(self):
        zeros = "0" * 10000
        self.assertEqual(parse_color(f"rgb({zeros}255,0,0)"), f"rgb({zeros}255,0,0)")
        with self.assertRaises(EngineError) as error:
            parse_color("rgb(" + "9" * 10000 + ",0,0)")
        self.assertLess(len(str(error.exception)), 240)


class ColorConfigTests(unittest.TestCase):
    def test_schema_allows_empty_and_invalid_editable_strings_but_not_nonstrings(self):
        for value in ("", "not a color", " #ABC ", "{{color_2_out}}"):
            self.assertEqual(validate_workflow(workflow(color(value=value)), refs=False), [])
        omitted = color()
        omitted.pop("value")
        self.assertEqual(validate_workflow(workflow(omitted)), [])
        for value in (None, True, False, 0, 1, 1.5, [], {}):
            with self.subTest(value=value):
                self.assertTrue(validate_workflow(workflow(color(value=value)), refs=False))

    def test_index_is_required_bounded_integer_and_unique(self):
        omitted = color()
        omitted.pop("colorIndex")
        self.assertTrue(validate_workflow(workflow(omitted), refs=False))
        for index in (None, False, True, 0, -1, 1.0, 1.5, "1", [], {}, 1000000000):
            node = color(index=index)
            with self.subTest(index=index):
                self.assertTrue(validate_workflow(workflow(node), refs=False))
                self.assertEqual(output_reference_options(workflow(node)), [])
                with self.assertRaisesRegex(EngineError, "Invalid module Color"):
                    resolve_color_index(node, workflow(node))
        for index in (1, 999999999):
            node = color(index=index)
            self.assertEqual(validate_workflow(workflow(node)), [])
            self.assertEqual(resolve_color_index(node, workflow(node)), index)
        self.assertIn("Color output identifiers must be unique.",
                      [e["key"] for e in validate_workflow(workflow(color(), color("Copy")), refs=False)])

    def test_reference_is_typed_case_insensitive_index_based_and_print_selectable(self):
        producer = color("Renamed", 7)
        graph = workflow(producer, color("Consumer", 8, "{{COLOR_7_OUT}}"))
        original = copy.deepcopy(graph)
        ref = find_refs("Value {{COLOR_7_OUT}}")[0]
        self.assertEqual(ref, {"raw": "{{COLOR_7_OUT}}", "kind": "color", "index": 7})
        self.assertIs(resolve_producer(ref, graph), producer)
        self.assertIsNone(resolve_producer(find_refs("{{Renamed_out}}")[0], graph))
        self.assertEqual(validate_workflow(graph), [])
        self.assertEqual(graph, original)
        self.assertEqual(print_config(graph, " {{COLOR_7_OUT}} ", node_name="Consumer")["source"], "{{color_7_out}}")
        self.assertEqual(output_reference_options(graph, "Consumer"), [
            {"value": "{{color_7_out}}", "label": "{{color_7_out}}"}])

    def test_color_is_neither_numeric_compute_operand_nor_async_boolean(self):
        graph = workflow(color(), {"name": "Number", "type": "number", "numberIndex": 1, "value": "1"},
                         {"name": "Boolean", "type": "boolean", "booleanIndex": 1, "value": "true"})
        self.assertEqual(compute_config(graph, structural=True)["options"],
                         [{"value": "{{number_1_out}}", "label": "{{number_1_out}}"}])
        config = {"left": "{{color_1_out}}", "operator": "+", "right": "{{number_1_out}}"}
        self.assertFalse(compute_config(graph, config, structural=True)["ok"])
        self.assertEqual(compute_config(workflow(color()))["options"], [])
        result = print_config(graph, "{{color_1_out}}", structural=True)
        self.assertEqual([item["value"] for item in result["asyncOptions"]],
                         ["false", "true", "{{boolean_1_out}}"])
        self.assertFalse(print_config(graph, "{{color_1_out}}", "{{color_1_out}}", structural=True)["ok"])

    def test_reference_validation_rejects_missing_downstream_disconnected_and_self(self):
        consumer = color("Consumer", 2, "{{color_1_out}}")
        disconnected = workflow(consumer)
        disconnected["agents"].append(color())
        cases = [(workflow(consumer), "Unknown output reference"),
                 (workflow(consumer, color()), "has not run yet"),
                 (disconnected, "not on the workflow path"),
                 (workflow(color(value="{{color_1_out}}")), "has not run yet")]
        for graph, message in cases:
            with self.subTest(message=message):
                self.assertIn(message, validate_output_refs(graph)[0]["key"])

    def test_input_snapshots_all_common_outputs_and_does_not_recursively_expand(self):
        keys = ("Agent", "text_1_out", "shell_1_stdout", "shell_1_stderr", "shell_1_exitcode",
                "evaluate_1_out", "number_1_out", "boolean_1_out", "color_1_out", "compute_1_out",
                "open_file_1_path", "open_file_1_stream")
        for key in keys:
            source = "{{Agent_out}}" if key == "Agent" else "{{" + key.upper() + "}}"
            node = color(value=source)
            original = copy.deepcopy(node)
            outputs = {key: "  #AbC \r\n"}
            snapshot = copy_outputs(outputs)
            bound = copy.deepcopy(node)
            ColorNodeExecutor().bind_inputs(bound, {}, snapshot)
            outputs[key] = "#000"
            with self.subTest(key=key):
                self.assertEqual(ColorNodeExecutor().execute(bound, {})["output"], "  #AbC \r\n")
                self.assertEqual(node, original)
        node = color(value="{{text_1_out}}")
        apply_output_refs(node, {"text_1_out": "{{color_1_out}}", "color_1_out": "#abc"})
        self.assertEqual(node["value"], "{{color_1_out}}")
        with self.assertRaises(EngineError):
            ColorNodeExecutor().execute(node, {})
        node = color(value="rgb({{number_1_out}}, {{compute_1_out}}, 0)")
        apply_output_refs(node, {"number_1_out": "255", "compute_1_out": "128"})
        self.assertEqual(ColorNodeExecutor().execute(node, {})["output"], "rgb(255, 128, 0)")

    def test_color_output_substitutes_into_all_template_consumers(self):
        for kind, field in (("llm", "preamble"), ("text", "text"),
                            ("number", "value"), ("boolean", "value"), ("color", "value")):
            node = {"type": kind, field: "prefix {{COLOR_1_OUT}} suffix"}
            with self.subTest(kind=kind, field=field):
                apply_output_refs(node, {"color_1_out": "#AbC"})
                self.assertEqual(node[field], "prefix #AbC suffix")
        # Write/Open path is a typed selector (a static path or one Text output), not a template.
        for kind in ("write", "open"):
            node = {"type": kind, "path": "prefix {{COLOR_1_OUT}} suffix"}
            with self.subTest(kind=kind, field="path"):
                apply_output_refs(node, {"color_1_out": "#AbC"})
                self.assertEqual(node["path"], "prefix {{COLOR_1_OUT}} suffix")
                with self.assertRaisesRegex(EngineError, "Select a Text output or choose a path"):
                    bind_file_path(node["path"], {"color_1_out": "#AbC"})

    def test_cli_catalog_and_validate_support_color_without_numeric_coercion(self):
        graph = workflow(color(), {"name": "Print", "type": "print", "source": "{{color_1_out}}"})
        for command, extra, expected in (("print-config", {}, True),
                                         ("print-config", {"source": "{{COLOR_1_OUT}}"}, True),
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
                                     [{"value": "{{color_1_out}}", "label": "{{color_1_out}}"}])


class ColorWorkflowTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.graph = workflow({"name": "Input", "type": "text", "textIndex": 1, "text": "#aBcD"},
                              color(value="{{text_1_out}}"),
                              color("Chained", 2, "{{color_1_out}}"),
                              {"name": "Text", "type": "text", "textIndex": 2,
                               "text": "{{color_1_out}} / {{COLOR_2_OUT}}"})
        self.project = {"root": self.root, "run_id": "ColorRun", "workflow": self.graph}
        project_service.create(self.root)
        self.settings = self.root / "YAAM-data" / "workflow" / "workflow.json"
        self.settings.write_text(json.dumps({"workflow": self.graph}), encoding="utf-8")

    def tearDown(self):
        runtime.reset()
        self.temp.cleanup()

    def cli(self, *arguments):
        return subprocess.run([sys.executable, "-m", "engine", "run", "--project", str(self.root), *arguments],
                              cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True, timeout=5)

    def test_full_cli_workflow_persists_chains_and_keeps_settings_unchanged(self):
        original = self.settings.read_bytes()
        result = self.cli("--run-id", "ColorRun")
        self.assertEqual(result.returncode, 0, result.stderr)
        state = read_state(self.root, "ColorRun")
        self.assertEqual(state["status"], "ok")
        self.assertIsNone(state["error"])
        outputs = load_outputs(self.root, "ColorRun")
        self.assertEqual(outputs["color_1_out"], "#aBcD")
        self.assertEqual(outputs["color_2_out"], "#aBcD")
        self.assertEqual(outputs["text_2_out"], "#aBcD / #aBcD")
        self.assertNotIn("Color", outputs)
        self.assertEqual(self.settings.read_bytes(), original)
        self.assertEqual(validate_project(self.root), [])
        self.assertEqual(_validate_run_outputs(output_dir(self.root, "ColorRun"), "ColorRun"), [])
        self.assertEqual(executable_nodes(self.graph), reachable_order(self.graph))
        self.assertEqual([node["name"] for node in executable_nodes(self.graph)],
                         ["Input", "Color", "Chained", "Text"])

    def test_standalone_is_disabled_even_with_explicit_cli_run_id(self):
        for arguments in (("--node", "Color"), ("--node", "cOlOr", "--run-id", "ColorRun")):
            result = self.cli(*arguments)
            self.assertEqual(result.returncode, 2)
            self.assertIn("Color can only run as part of a workflow.", result.stderr)
        with patch("engine.nodes.color.ColorNodeExecutor.execute") as execute:
            for run_id in (None, "", False, 0, "../other", "bad-run", "a" * 51):
                self.project["run_id"] = run_id
                with self.assertRaisesRegex(EngineError, "Color can only run as part of a workflow"):
                    execute_node(self.project, "Color")
            execute.assert_not_called()
        self.assertFalse(output_dir(self.root, "ColorRun").exists())

    def test_invalid_index_fails_before_binding_or_output_and_invalid_save_is_ignored(self):
        for index in (None, False, True, 0, -1, 1.0, 1.5, "1", 1000000000):
            with self.subTest(index=index):
                self.graph["agents"][1]["colorIndex"] = index
                with patch("engine.nodes.color.ColorNodeExecutor.bind_inputs") as bind:
                    with self.assertRaisesRegex(EngineError, "Invalid module Color"):
                        execute_node(self.project, "Color")
                    bind.assert_not_called()
                save_color_output(self.root, "ColorRun", index, {"output": "#abc"})
                self.assertFalse(output_dir(self.root, "ColorRun").exists())

    def test_saved_outputs_preserve_newlines_are_snapshots_and_have_valid_names(self):
        original = "  RGB(1,\r\n 2,\t3)\r\n"
        save_color_output(self.root, "ColorRun", 7, {"output": original})
        previous = load_outputs(self.root, "ColorRun")
        self.assertEqual((output_dir(self.root, "ColorRun") / "color_7_out.txt").read_bytes(), original.encode())
        save_color_output(self.root, "ColorRun", 7, {"output": "#000"})
        self.assertEqual(previous["color_7_out"], original)
        self.assertEqual(load_outputs(self.root, "ColorRun")["color_7_out"], "#000")
        self.assertEqual(inject_output_refs("{{COLOR_7_OUT}} / {{color_8_out}}", previous),
                         original + " / {{color_8_out}}")
        for name in ("color_1_out.txt", "color_999999999_out.md"):
            self.assertTrue(_run_output_name_ok(name))
        for name in ("color_0_out.txt", "color_01_out.txt", "color_1000000000_out.txt",
                     "color_1_out.exe", "color_1_out.json", "color_1_other.txt"):
            self.assertFalse(_run_output_name_ok(name))

    def test_blank_and_invalid_input_write_error_json_and_stop_downstream(self):
        for index, value in enumerate(("", "red", "rgb(256,0,0)", "#12345", "{{color_2_out}}")):
            with self.subTest(value=value):
                graph = workflow(color(value=value),
                                 {"name": "After", "type": "text", "textIndex": 1, "text": "must not run"})
                self.settings.write_text(json.dumps({"workflow": graph}), encoding="utf-8")
                run_id = f"Error{index}"
                result = self.cli("--run-id", run_id)
                self.assertEqual(result.returncode, 2)
                state = read_state(self.root, run_id)
                self.assertEqual(state["status"], "error")
                if value.startswith("{{"):
                    self.assertIn("Unknown output reference", state["error"])
                else:
                    self.assertEqual(state["node"], "Color")
                    self.assertIn("Could not parse", state["error"])
                    self.assertIn("as a color", state["error"])
                self.assertEqual(load_outputs(self.root, run_id), {})

    def test_full_workflow_print_and_write_receive_exact_rgb_or_hex_text(self):
        for index, expected in enumerate(("#AbCd", "rgb(1, 2, 3)", "  RGB(1,\r\n 2,\t3)\r\n")):
            with self.subTest(expected=expected):
                destination = self.root / f"color{index}.txt"
                graph = workflow(color(value=expected), color("Chained", 2, "{{color_1_out}}"),
                                 {"name": "Write", "type": "write", "path": str(destination),
                                  "source": "{{color_2_out}}"},
                                 {"name": "Print", "type": "print", "source": "{{COLOR_2_OUT}}"})
                original = copy.deepcopy(graph)
                self.project["workflow"] = graph
                show = Mock(return_value={"ok": True, "acknowledged": True})
                with patch.dict("sys.modules", {"engine.print_message": types.SimpleNamespace(print_message_dialog=show)}):
                    self.assertEqual(execute_workflow(self.project, f"Print{index}"), {"ok": True, "code": 0})
                show.assert_called_once_with(expected, project_root=self.project["root"])
                self.assertEqual(destination.read_bytes(), expected.encode())
                self.assertEqual(graph, original)
                self.assertNotIn("Print", load_outputs(self.root, f"Print{index}"))

    def test_print_and_write_binding_preserve_snapshot_after_producer_changes(self):
        expected = "#aBc \r\n"
        save_color_output(self.root, "ColorRun", 1, {"output": expected})
        outputs = load_outputs(self.root, "ColorRun")
        print_node = {"type": "print", "source": "{{color_1_out}}"}
        destination = self.root / "snapshot.txt"
        write_node = {"type": "write", "source": "{{color_1_out}}", "path": str(destination)}
        PrintNodeExecutor().bind_inputs(print_node, self.project, outputs)
        WriteNodeExecutor().bind_inputs(write_node, self.project, outputs)
        save_color_output(self.root, "ColorRun", 1, {"output": "#000"})
        outputs["color_1_out"] = "#000"
        show = Mock(return_value={"ok": True, "acknowledged": True})
        with patch.dict("sys.modules", {"engine.print_message": types.SimpleNamespace(print_message_dialog=show)}):
            PrintNodeExecutor().execute(print_node, self.project)
        WriteNodeExecutor().execute(write_node, self.project)
        show.assert_called_once_with(expected, project_root=self.project["root"])
        self.assertEqual(destination.read_bytes(), expected.encode())


if __name__ == "__main__":
    unittest.main()
