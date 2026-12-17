import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import runtime
from engine.errors import EngineError
from engine.project_service import create
from engine.interpreter import execute_node
from engine.outputs import load_outputs, save_text_output
from engine.runs import read_state
from tests.test_print_node import workflow


class NumberExecutionModeTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.graph = workflow(
            {"name": "Value", "type": "number", "numberIndex": 1, "value": "0"},
            {"name": "Text", "type": "text", "textIndex": 1, "text": "Number: {{number_1_out}}"})
        settings = self.root / "YAAM-data" / "workflow"
        create(self.root)
        (settings / "workflow.json").write_text(json.dumps({"workflow": self.graph}), encoding="utf-8")

    def tearDown(self):
        runtime.reset()
        self.temp.cleanup()

    def cli(self, *arguments, command="run"):
        return subprocess.run([sys.executable, "-m", "engine", command, "--project", str(self.root), *arguments],
                              cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True, timeout=5)

    def test_number_cli_test_is_rejected_even_with_an_explicit_run_id(self):
        for arguments in [("--node", "vAlUe"), ("--node", "Value", "--run-id", "ValidRun")]:
            with self.subTest(arguments=arguments):
                result = self.cli(*arguments)
                self.assertEqual(result.returncode, 2)
                self.assertIn("Number can only run as part of a workflow.", result.stderr)
                self.assertEqual(result.stdout, "")
        self.assertEqual(list((self.root / "YAAM-data" / "workflow" / "runs").iterdir()), [])

    def test_cli_run_and_status_leave_old_workflows_in_place(self):
        data = self.root / "YAAM-data"
        current = data / "workflow" / "workflow.json"
        previous = data / "workflow.json"
        current.rename(previous)
        older = self.root / "YAAM-settings" / "YAAM-settings.json"
        older.parent.mkdir()
        older.write_bytes(previous.read_bytes())
        for command in ("run", "status"):
            with self.subTest(command=command):
                result = self.cli("--run-id", "Old", command=command)
                self.assertEqual(result.returncode, 2)
                self.assertIn("YAAM-settings", result.stderr + result.stdout)
                self.assertTrue(previous.is_file())
                self.assertTrue(older.is_file())
                self.assertFalse(current.exists())
                self.assertEqual(list((current.parent / "runs").iterdir()), [])

    def test_number_direct_execution_requires_valid_run_id_but_text_remains_unchanged(self):
        project = {"root": self.root, "workflow": self.graph}
        with patch("engine.nodes.number.NumberNodeExecutor.execute") as executor:
            for run_id in [None, "", False, 0, "../other", "bad-run-id", "a" * 51]:
                with self.subTest(run_id=run_id):
                    project["run_id"] = run_id
                    with self.assertRaisesRegex(EngineError, "Number can only run as part of a workflow"):
                        execute_node(project, "Value")
            executor.assert_not_called()
        project["run_id"] = "ValidRun"
        self.assertEqual(execute_node(project, "Value")["output"], "0")
        project.pop("run_id")
        with self.assertRaisesRegex(EngineError, "not available.*this execution"):
            execute_node(project, "Text")
        project["workflow"]["agents"][1]["text"] = "Standalone literal"
        self.assertEqual(execute_node(project, "Text")["code"], 0)

    def test_full_cli_workflow_preserves_zero_and_its_reference_in_text(self):
        result = self.cli("--run-id", "NumberRun")
        self.assertEqual(result.returncode, 0, result.stderr)
        state = read_state(self.root, "NumberRun")
        self.assertEqual(state["status"], "ok")
        self.assertIsNone(state["error"])
        outputs = load_outputs(self.root, "NumberRun")
        self.assertEqual(outputs["number_1_out"], "0")
        self.assertEqual(outputs["text_1_out"], "Number: 0")

    def test_decimal_comma_flows_as_a_number_into_text_and_evaluate(self):
        graph = workflow(
            {"name": "Value", "type": "number", "numberIndex": 1, "value": "3,14"},
            {"name": "Limit", "type": "number", "numberIndex": 2, "value": "10"},
            {"name": "Text", "type": "text", "textIndex": 1, "text": "Number: {{number_1_out}}"},
            {"name": "Evaluate", "type": "evaluate", "evaluateIndex": 1, "valueType": "number",
             "left": "{{number_1_out}}", "operator": "<", "right": "{{number_2_out}}"})
        settings = self.root / "YAAM-data" / "workflow" / "workflow.json"
        original = json.dumps({"workflow": graph})
        settings.write_text(original, encoding="utf-8")

        result = self.cli("--run-id", "DecimalCommaRun")

        self.assertEqual(result.returncode, 0, result.stderr)
        state = read_state(self.root, "DecimalCommaRun")
        self.assertEqual(state["status"], "ok")
        self.assertIsNone(state["error"])
        outputs = load_outputs(self.root, "DecimalCommaRun")
        self.assertEqual(outputs["number_1_out"], "3.14")
        self.assertEqual(json.loads(outputs["number_1_out"]), 3.14)
        self.assertEqual(outputs["text_1_out"], "Number: 3.14")
        # Numeric comparison is true; a lexicographic comparison with "10" is false.
        self.assertEqual(outputs["evaluate_1_out"], "true")
        self.assertEqual(settings.read_text(encoding="utf-8"), original)


class AgentTestExecutionModeTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        settings = self.root / "YAAM-data" / "workflow"
        create(self.root)
        self.settings = settings / "workflow.json"

    def tearDown(self):
        runtime.reset()
        self.temp.cleanup()

    def cli(self, *arguments):
        return subprocess.run(
            [sys.executable, "-m", "engine", "run", "--project", str(self.root), *arguments],
            cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True, timeout=5,
        )

    def write(self, graph):
        self.settings.write_text(json.dumps({"workflow": graph}), encoding="utf-8")

    def test_standalone_llm_blocks_every_output_reference_family(self):
        blocked = [
            {"preamble": "Use {{text_1_out}}"},
            {"role": "Dynamic", "roleValue": "{{text_1_out}}", "roleColor": "#123456"},
            {"role": "Dynamic", "roleValue": "Designer", "roleColor": "{{color_1_out}}"},
            {"timeout": "{{number_1_out}}"},
            {"includeName": "{{boolean_1_out}}"},
            {"includeRole": "{{boolean_1_out}}"},
            {"provider": "Dynamic", "providerValue": "{{text_1_out}}", "model": "m", "effort": "low"},
            {"provider": "Dynamic", "providerValue": "openai", "model": "{{text_1_out}}", "effort": "low"},
            {"provider": "Dynamic", "providerValue": "openai", "model": "m", "effort": "{{text_1_out}}"},
        ]
        for extra in blocked:
            node = {"name": "Agent", "type": "llm", "provider": extra.get("provider", "openai"),
                    "model": extra.get("model", "m"), "preamble": extra.get("preamble", "Hello")}
            node.update(extra)
            project = {"root": self.root, "workflow": workflow(node)}
            with self.subTest(extra=extra), patch("engine.nodes.llm.run_llm_cli") as provider:
                with self.assertRaisesRegex(EngineError, "Test Execution cannot use output references"):
                    execute_node(project, "Agent")
                provider.assert_not_called()

    def test_standalone_static_llm_still_runs_and_workflow_runs_keep_refs(self):
        static = {"name": "Agent", "type": "llm", "provider": "openai", "model": "m",
                  "preamble": "Hello", "timeout": "0", "includeName": "false", "includeRole": "false"}
        with patch("engine.nodes.llm.run_llm_cli", return_value={"code": 0, "output": "ok", "stdout": "ok"}) as provider:
            result = execute_node({"root": self.root, "workflow": workflow(static)}, "Agent")
        self.assertEqual(result["code"], 0)
        self.assertEqual(provider.call_count, 1)
        referenced = dict(static, preamble="Use {{text_1_out}}")
        graph = workflow({"name": "Text", "type": "text", "textIndex": 1, "text": "Hi"}, referenced)
        save_text_output(self.root, "AgentRun", 1, {"output": "Hi"})
        with patch("engine.nodes.llm.run_llm_cli", return_value={"code": 0, "output": "ok", "stdout": "ok"}) as provider:
            result = execute_node({"root": self.root, "run_id": "AgentRun", "workflow": graph,
                                   "_completed_outputs": {"Text"}}, "Agent")
        self.assertEqual(result["code"], 0)
        self.assertEqual(provider.call_args.args[3], "Use Hi")

    def test_cli_node_rejects_referenced_llm(self):
        self.write(workflow({"name": "Agent", "type": "llm", "provider": "openai", "model": "m",
                             "preamble": "See {{text_1_out}}"}))
        blocked = self.cli("--node", "Agent")
        self.assertEqual(blocked.returncode, 2, blocked.stderr)
        self.assertIn("Test Execution cannot use output references", blocked.stderr)
        self.assertEqual(blocked.stdout, "")


if __name__ == "__main__":
    unittest.main()
