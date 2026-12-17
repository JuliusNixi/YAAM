import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from engine import runtime
from engine.errors import EngineError
from engine.interpreter import execute_node, execute_workflow
from engine.nodes.boolean import BooleanNodeExecutor
from engine.nodes.color import ColorNodeExecutor
from engine.nodes.number import NumberNodeExecutor
from engine.nodes.text import TextNodeExecutor
from engine.outputs import apply_output_refs, copy_outputs, load_outputs, save_text_output
from engine.refs import (compute_config, find_refs, output_options, print_config,
                         require_ready_references, validate_output_refs)
from engine.roles import role_config
from engine.schema import validate_workflow
from tests.test_print_node import workflow


def text(name="Text", index=1, value="value"):
    return {"name": name, "type": "text", "textIndex": index, "text": value}


def llm(value="{{text_1_out}}"):
    return {"name": "Agent", "type": "llm", "provider": "openai", "preamble": value}


class ReferenceRuntimeTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        runtime.reset()
        self.temp.cleanup()

    def test_color_boolean_number_and_text_expand_every_output_family(self):
        keys = (
            "Agent", "text_1_out", "shell_1_stdout", "shell_1_stderr", "shell_1_exitcode",
            "evaluate_1_out", "number_1_out", "boolean_1_out", "color_1_out", "compute_1_out",
            "open_file_1_path", "open_file_1_stream",
        )
        executors = {
            "text": (TextNodeExecutor(), "text", "copied", "copied"),
            "number": (NumberNodeExecutor(), "value", "  7 \n", "7"),
            "boolean": (BooleanNodeExecutor(), "value", "FALSE", "false"),
            "color": (ColorNodeExecutor(), "value", "  #AbC \r\n", "  #AbC \r\n"),
        }
        for kind, (executor, field, produced, expected) in executors.items():
            for key in keys:
                source = "{{Agent_out}}" if key == "Agent" else "{{" + key.upper() + "}}"
                node = {"name": "Consumer", "type": kind, field: source, kind + "Index": 1}
                original = dict(node)
                outputs = {key: produced}
                snapshot = copy_outputs(outputs)
                bound = dict(node)
                executor.bind_inputs(bound, {}, snapshot)
                outputs[key] = "changed"
                with self.subTest(kind=kind, key=key):
                    self.assertEqual(executor.execute(bound, {})["output"], expected)
                    self.assertEqual(node, original)

    def test_all_execution_input_fields_require_actual_outputs_before_binding(self):
        ref = "{{text_1_out}}"
        nodes = [llm(), {"name": "Shell", "type": "shell", "command": ref, "shellIndex": 1},
                 text("Consumer", 2, ref),
                 {"name": "Write", "type": "write", "path": ref, "source": ref},
                 {"name": "Write", "type": "write", "path": "result.txt", "content": ref},
                 {"name": "Open", "type": "open", "path": ref, "openIndex": 1},
                 {"name": "Print", "type": "print", "source": ref},
                 {"name": "Evaluate", "type": "evaluate", "left": ref, "operator": "==", "right": "x", "evaluateIndex": 1},
                 {"name": "Evaluate", "type": "evaluate", "left": "x", "operator": ref, "right": "x", "evaluateIndex": 1},
                 {"name": "Evaluate", "type": "evaluate", "left": "x", "operator": "==", "right": ref, "evaluateIndex": 1}]
        nodes += [{"name": "Consumer", "type": kind, kind + "Index": 1, "value": ref}
                  for kind in ("number", "boolean", "color")]
        for node in nodes:
            executor = Mock()
            project = {"root": self.root, "run_id": "MissingRun", "workflow": workflow(text(), node)}
            with self.subTest(kind=node["type"], node=node), patch("engine.interpreter.get_executor", return_value=executor):
                with self.assertRaisesRegex(EngineError, "not available.*this execution"):
                    execute_node(project, node["name"])
                executor.bind_inputs.assert_not_called()
                executor.execute.assert_not_called()

    def test_empty_outputs_are_available_and_only_original_reference_is_checked(self):
        node = llm()
        graph = workflow(text(), node)
        for value in ("", "0", "false", "{{text_99_out}}"):
            require_ready_references(graph, node, {"text_1_out": value}, {"Text"})
        with self.assertRaisesRegex(EngineError, "not available"):
            require_ready_references(graph, node, {"text_1_out": None}, {"Text"})

    def test_old_run_files_do_not_replace_a_producer_not_completed_in_this_run(self):
        save_text_output(self.root, "ReusedRun", 1, {"output": "OLD"})
        project = {"root": self.root, "run_id": "ReusedRun", "workflow": workflow(text(), llm()),
                   "_completed_outputs": set()}
        with patch("engine.nodes.llm.run_llm_cli") as provider, self.assertRaisesRegex(EngineError, "not available.*this execution"):
            execute_node(project, "Agent")
        provider.assert_not_called()

    def test_reused_run_produces_fresh_outputs_and_merges_completed_tracking(self):
        save_text_output(self.root, "ReusedRun", 1, {"output": "OLD"})
        project = {"root": self.root, "workflow": workflow(text(value="NEW"), llm())}
        with patch("engine.nodes.llm.run_llm_cli", return_value={"code": 0, "output": "done"}) as provider:
            execute_workflow(project, "ReusedRun")
        self.assertEqual(provider.call_args.args[3], "NEW")
        self.assertEqual(project["_completed_outputs"], {"Text", "Agent"})

    def test_unproduced_file_after_successful_node_fails_before_provider(self):
        project = {"root": self.root, "workflow": workflow(text(), llm())}
        with patch("engine.interpreter.save_text_output"), patch("engine.nodes.llm.run_llm_cli") as provider:
            with self.assertRaisesRegex(EngineError, "not available.*this execution"):
                execute_workflow(project, "MissingSavedRun")
        provider.assert_not_called()

    def test_static_preflight_blocks_unsafe_refs_before_earlier_side_effects(self):
        graph = workflow({"name": "Shell", "type": "shell", "shellIndex": 1, "command": "touch side-effect"},
                         llm(), text())
        with patch("engine.interpreter.execute_node") as dispatch, self.assertRaisesRegex(EngineError, "has not run yet"):
            execute_workflow({"root": self.root, "workflow": graph}, "UnsafeRun")
        dispatch.assert_not_called()

    def test_cycles_and_unreachable_merge_inputs_fail_before_effects_without_any_refs(self):
        def edge(left, right, output="bottom", input_pin="top"):
            return {"from": {"name": left, "pin": output}, "to": {"name": right, "pin": input_pin}}
        dead_join = {"startPoint": {"x": 0, "y": 0}, "stopPoint": {"x": 0, "y": 100},
                     "agents": [text(), text("Detached", 2), {"name": "Merge", "type": "merge", "ways": 2}, llm("literal")],
                     "edges": [edge("__start__", "Text"), edge("Text", "Merge", input_pin="in1"),
                               edge("Detached", "Merge", input_pin="in2"), edge("Merge", "Agent"), edge("Agent", "__stop__")]}
        cycle = {"startPoint": {"x": 0, "y": 0}, "stopPoint": {"x": 0, "y": 100},
                 "agents": [text(), {"name": "Parallel", "type": "parallel", "ways": 2},
                            {"name": "Merge", "type": "merge", "ways": 2}],
                 "edges": [edge("__start__", "Parallel"), edge("Parallel", "Merge", "out1", "in1"),
                           edge("Parallel", "__stop__", "out2"), edge("Merge", "Text"), edge("Text", "Merge", input_pin="in2")]}
        for graph, error in ((dead_join, "all required inputs"), (cycle, "cycle")):
            with self.subTest(error=error), patch("engine.interpreter.execute_node") as dispatch:
                with self.assertRaisesRegex(EngineError, error):
                    execute_workflow({"root": self.root, "workflow": graph}, "InvalidGraphRun")
                dispatch.assert_not_called()

    def test_ambiguous_producer_is_never_selected_or_used(self):
        node = llm()
        graph = workflow(text(), text("Duplicate"), node)
        self.assertEqual(output_options(graph, "Agent")["options"], [])
        self.assertIn("ambiguous", validate_output_refs(graph)[0]["key"])
        with self.assertRaisesRegex(EngineError, "ambiguous"):
            require_ready_references(graph, node, {"text_1_out": "either"}, {"Text", "Duplicate"})

    def test_malformed_output_looking_refs_are_rejected_generic_braces_are_untouched(self):
        for value in ("{{number_0_out}}", "{{text_1000000000_out}}", "{{ text_1_out }}", "{{number_01_out}}", "{{missing_out}}"):
            with self.subTest(value=value):
                self.assertTrue(find_refs(value))
                self.assertTrue(validate_output_refs(workflow(llm(value))))
        self.assertEqual(find_refs("A generic {{template}} and {value}"), [])

    def test_parallel_threads_share_run_context_and_merge_exposes_every_branch_output(self):
        graph = {
            "startPoint": {"x": 0, "y": 0}, "stopPoint": {"x": 0, "y": 100},
            "agents": [
                {"name": "Fork", "type": "parallel", "ways": 2},
                text("Left", 1, "left"),
                text("Right", 2, "right"),
                {"name": "Join", "type": "merge", "ways": 2},
                text("After", 3, "{{text_1_out}} {{text_2_out}}"),
            ],
            "edges": [
                {"from": {"name": "__start__", "pin": "bottom"}, "to": {"name": "Fork", "pin": "top"}},
                {"from": {"name": "Fork", "pin": "out1"}, "to": {"name": "Left", "pin": "top"}},
                {"from": {"name": "Fork", "pin": "out2"}, "to": {"name": "Right", "pin": "top"}},
                {"from": {"name": "Left", "pin": "bottom"}, "to": {"name": "Join", "pin": "in1"}},
                {"from": {"name": "Right", "pin": "bottom"}, "to": {"name": "Join", "pin": "in2"}},
                {"from": {"name": "Join", "pin": "bottom"}, "to": {"name": "After", "pin": "top"}},
                {"from": {"name": "After", "pin": "bottom"}, "to": {"name": "__stop__", "pin": "top"}},
            ],
        }
        self.assertEqual(validate_output_refs(graph), [])
        barrier = threading.Barrier(2)
        ids = {}
        locks = set()
        original = TextNodeExecutor.execute

        def execute(self, node, project, on_context=None):
            name = node.get("name")
            if name in ("Left", "Right"):
                ids[name] = threading.get_ident()
                locks.add(id(project.get("_lock")))
                barrier.wait(timeout=5)
            return original(self, node, project, on_context)

        project = {"root": self.root, "workflow": graph}
        with patch.object(TextNodeExecutor, "execute", execute):
            self.assertEqual(execute_workflow(project, "ParallelMergeRun"), {"ok": True, "code": 0})
        self.assertEqual(len(ids), 2)
        self.assertEqual(len(set(ids.values())), 2)
        self.assertNotIn(threading.main_thread().ident, set(ids.values()))
        self.assertEqual(locks, {id(project["_lock"])})
        outputs = load_outputs(self.root, "ParallelMergeRun")
        self.assertEqual(outputs["text_1_out"], "left")
        self.assertEqual(outputs["text_2_out"], "right")
        self.assertEqual(outputs["text_3_out"], "left right")
        self.assertEqual(project["_completed_outputs"], {"Left", "Right", "After"})

    def test_merge_is_a_thread_barrier_and_after_waits_for_every_incoming_branch(self):
        graph = {
            "startPoint": {"x": 0, "y": 0}, "stopPoint": {"x": 0, "y": 100},
            "agents": [
                {"name": "Fork", "type": "parallel", "ways": 3},
                text("Fast", 1, "fast"),
                text("Mid", 2, "mid"),
                text("Slow", 3, "slow"),
                {"name": "Join", "type": "merge", "ways": 3},
                text("After", 4, "{{text_1_out}} {{text_2_out}} {{text_3_out}}"),
            ],
            "edges": [
                {"from": {"name": "__start__", "pin": "bottom"}, "to": {"name": "Fork", "pin": "top"}},
                {"from": {"name": "Fork", "pin": "out1"}, "to": {"name": "Fast", "pin": "top"}},
                {"from": {"name": "Fork", "pin": "out2"}, "to": {"name": "Mid", "pin": "top"}},
                {"from": {"name": "Fork", "pin": "out3"}, "to": {"name": "Slow", "pin": "top"}},
                {"from": {"name": "Fast", "pin": "bottom"}, "to": {"name": "Join", "pin": "in1"}},
                {"from": {"name": "Mid", "pin": "bottom"}, "to": {"name": "Join", "pin": "in2"}},
                {"from": {"name": "Slow", "pin": "bottom"}, "to": {"name": "Join", "pin": "in3"}},
                {"from": {"name": "Join", "pin": "bottom"}, "to": {"name": "After", "pin": "top"}},
                {"from": {"name": "After", "pin": "bottom"}, "to": {"name": "__stop__", "pin": "top"}},
            ],
        }
        original = TextNodeExecutor.execute
        marks = {}

        def execute(self, node, project, on_context=None):
            name = node.get("name")
            if name == "After":
                marks["after"] = time.perf_counter()
            if name == "Mid":
                time.sleep(0.08)
            if name == "Slow":
                time.sleep(0.16)
            result = original(self, node, project, on_context)
            if name in ("Fast", "Mid", "Slow"):
                marks[name] = time.perf_counter()
            return result

        with patch.object(TextNodeExecutor, "execute", execute):
            self.assertEqual(
                execute_workflow({"root": self.root, "workflow": graph}, "MergeBarrierRun"),
                {"ok": True, "code": 0},
            )
        self.assertEqual(set(marks), {"Fast", "Mid", "Slow", "after"})
        self.assertGreaterEqual(marks["after"], marks["Fast"])
        self.assertGreaterEqual(marks["after"], marks["Mid"])
        self.assertGreaterEqual(marks["after"], marks["Slow"])
        outputs = load_outputs(self.root, "MergeBarrierRun")
        self.assertEqual(outputs["text_4_out"], "fast mid slow")

    def test_write_legacy_content_is_checked_only_when_source_is_empty(self):
        valid = {"name": "Write", "type": "write", "path": "file.txt", "source": "{{text_1_out}}", "content": "{{missing_out}}"}
        self.assertEqual(validate_output_refs(workflow(text(), valid)), [])
        valid["source"] = ""
        self.assertIn("Unknown output reference", validate_output_refs(workflow(text(), valid))[0]["key"])

    def test_draft_validation_permits_ordering_edits_but_execution_is_strict(self):
        graph = workflow(llm(), text())
        self.assertEqual(validate_workflow(graph, refs=False), [])
        self.assertTrue(validate_workflow(graph))
        for args, succeeds in [(["validate", "--draft"], True), (["validate"], False)]:
            proc = subprocess.run([sys.executable, "-m", "engine", *args], input=json.dumps({"workflow": graph}),
                                  cwd=Path(__file__).resolve().parents[1], text=True, capture_output=True, timeout=5)
            self.assertEqual(proc.returncode, 0 if succeeds else 1, proc.stderr)
            self.assertEqual(json.loads(proc.stdout)["ok"], succeeds)

    def test_output_cli_and_all_catalogs_require_real_consumer_context(self):
        producers = [text(), {"name": "Color", "type": "color", "colorIndex": 1, "value": "#fff"},
                     {"name": "Boolean", "type": "boolean", "booleanIndex": 1, "value": "true"},
                     {"name": "Number", "type": "number", "numberIndex": 1, "value": "1"}]
        print_node = {"name": "Print", "type": "print", "source": "{{text_1_out}}"}
        compute = {"name": "Compute", "type": "compute", "computeIndex": 1,
                   "left": "{{number_1_out}}", "right": "{{number_1_out}}", "operator": "+"}
        graph = workflow(*producers, print_node, compute, llm())
        created = print_config(graph)
        self.assertTrue(created["ok"], created)
        self.assertTrue(created["options"])
        self.assertEqual([item["value"] for item in created["asyncOptions"]][:2], ["false", "true"])
        self.assertFalse(compute_config(graph)["ok"])
        self.assertFalse(role_config(graph)["ok"])
        self.assertEqual(output_options(graph)["options"], [])
        self.assertTrue(print_config(graph, node_name="Print")["ok"])
        self.assertEqual([item["value"] for item in compute_config(graph, node_name="Compute")["options"]], ["{{number_1_out}}"])
        self.assertEqual([item["value"] for item in role_config(graph, node_name="Agent")["textOptions"]], ["{{text_1_out}}"])
        proc = subprocess.run([sys.executable, "-m", "engine", "output-options"],
                              input=json.dumps({"workflow": graph, "nodeName": "Print"}),
                              cwd=Path(__file__).resolve().parents[1], text=True, capture_output=True, timeout=5)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(json.loads(proc.stdout)["options"]), 4)


if __name__ == "__main__":
    unittest.main()
