import copy
import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.errors import EngineError
from engine.nodes.shell import ShellNodeExecutor
from engine.refs import bind_shell_kind, bind_text_command, shell_config, validate_output_refs
from engine.schema import validate_workflow
from tests.test_print_node import workflow


SHELLS = {
    "ok": True,
    "default": "zsh",
    "shells": [
        {"id": "zsh", "name": "zsh", "path": "/bin/zsh"},
        {"id": "bash", "name": "bash", "path": "/bin/bash"},
        {"id": "sh", "name": "sh", "path": "/bin/sh"},
    ],
}


def text(name="Text", index=1, value="bash"):
    return {"name": name, "type": "text", "textIndex": index, "text": value}


def number(name="Number", index=1, value="1500"):
    return {"name": name, "type": "number", "numberIndex": index, "value": value}


def shell(name="Shell", index=1, kind="", command="{{text_1_out}}"):
    node = {"name": name, "type": "shell", "shellIndex": index, "command": command}
    if kind:
        node["shell"] = kind
    return node


class ShellConfigTests(unittest.TestCase):
    def test_options_include_catalog_shells_and_earlier_text_outputs(self):
        graph = workflow(text(), shell())
        with patch("engine.shells.list_shells", return_value=SHELLS):
            listed = shell_config(graph, node_name="Shell")
        self.assertTrue(listed["ok"], listed)
        values = [item["value"] for item in listed["options"]]
        self.assertEqual(values[:3], ["zsh", "bash", "sh"])
        self.assertIn("{{text_1_out}}", values)
        self.assertEqual([item["value"] for item in listed["commandOptions"]], ["{{text_1_out}}"])
        self.assertTrue(shell_config(graph, "bash", "Shell")["ok"])
        self.assertEqual(shell_config(graph, "{{TEXT_1_OUT}}", "Shell")["config"]["shell"], "{{text_1_out}}")
        self.assertTrue(shell_config(graph, "", "Shell")["ok"])

    def test_later_or_unknown_text_outputs_cannot_be_selected(self):
        graph = workflow(shell(), text())
        original = copy.deepcopy(graph)
        with patch("engine.shells.list_shells", return_value=SHELLS):
            later = shell_config(graph, "{{text_1_out}}", "Shell")
            missing = shell_config(graph, "{{text_99_out}}", "Shell")
            bogus = shell_config(graph, "not a shell", "Shell")
        self.assertFalse(later["ok"])
        self.assertTrue(any("has not run yet" in error["key"] or "No Text output" in error["key"] for error in later["errors"]), later)
        self.assertFalse(missing["ok"])
        self.assertTrue(any("No Text output" in error["key"] for error in missing["errors"]))
        self.assertFalse(bogus["ok"])
        self.assertEqual(graph, original)

    def test_schema_accepts_text_shell_refs_and_rejects_other_selectors(self):
        self.assertEqual(validate_workflow(workflow(text(), shell(kind="{{text_1_out}}"))), [])
        self.assertTrue(validate_output_refs(workflow(shell(kind="{{text_99_out}}"))))
        self.assertTrue(validate_workflow(workflow(shell(kind="{{color_1_out}}"))))

    def test_runtime_text_must_match_a_catalog_shell(self):
        outputs = {"text_1_out": "  BASH \n"}
        with patch("engine.shells.list_shells", return_value=SHELLS):
            self.assertEqual(bind_shell_kind("zsh", outputs), "zsh")
            self.assertEqual(bind_shell_kind("{{text_1_out}}", outputs), "bash")
            self.assertEqual(bind_shell_kind("", outputs), "")
            with self.assertRaisesRegex(EngineError, "not a valid shell type"):
                bind_shell_kind("{{text_1_out}}", {"text_1_out": "fish"})
            node = shell(kind="{{text_1_out}}")
            ShellNodeExecutor().bind_inputs(node, {"workflow": workflow(text(), node)}, outputs)
            self.assertEqual(node["shell"], "bash")

    def test_cli_lists_and_validates_shell_type(self):
        graph = workflow(text(), shell())
        proc = subprocess.run(
            [sys.executable, "-m", "engine", "shell-config"],
            input=json.dumps({"workflow": graph, "nodeName": "Shell", "shell": "{{text_1_out}}"}),
            text=True, capture_output=True,
            cwd=Path(__file__).resolve().parents[1], timeout=10,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["config"]["shell"], "{{text_1_out}}")
        self.assertTrue(any(item["value"] == "{{text_1_out}}" for item in result["options"]))
        self.assertEqual([item["value"] for item in result["commandOptions"]], ["{{text_1_out}}"])

    def test_command_is_only_earlier_text_outputs(self):
        graph = workflow(text(), shell())
        with patch("engine.shells.list_shells", return_value=SHELLS):
            listed = shell_config(graph, node_name="Shell")
            accepted = shell_config(graph, {"shell": "zsh", "command": "{{TEXT_1_OUT}}"}, "Shell")
            later = shell_config(workflow(shell(), text()), {"command": "{{text_1_out}}"}, "Shell")
            missing = shell_config(graph, {"command": "{{text_99_out}}"}, "Shell")
            literal = shell_config(graph, {"command": "echo 1"}, "Shell")
        self.assertEqual([item["value"] for item in listed["commandOptions"]], ["{{text_1_out}}"])
        self.assertTrue(accepted["ok"], accepted)
        self.assertEqual(accepted["config"]["command"], "{{text_1_out}}")
        self.assertFalse(later["ok"])
        self.assertFalse(missing["ok"])
        self.assertFalse(literal["ok"])
        self.assertTrue(any("Select a Text output for the command." in error["key"] for error in literal["errors"]))

    def test_runtime_command_copies_the_text_output(self):
        outputs = {"text_1_out": "echo hello"}
        with patch("engine.shells.list_shells", return_value=SHELLS):
            self.assertEqual(bind_text_command("{{text_1_out}}", outputs), "echo hello")
            node = shell(kind="zsh")
            ShellNodeExecutor().bind_inputs(node, {"workflow": workflow(text(value="echo hello"), node)}, outputs)
            self.assertEqual(node["command"], "echo hello")
            self.assertEqual(node["shell"], "zsh")
            self.assertEqual(node["timeout"], 0)

    def test_unwired_shell_still_lists_text_and_number_refs_that_are_not_forward(self):
        graph = {
            "startPoint": {"x": 0, "y": 0},
            "stopPoint": {"x": 0, "y": 100},
            "agents": [text(), number(), text("Later", 2, "zsh"), shell()],
            "edges": [
                {"from": {"name": "__start__", "pin": "bottom"}, "to": {"name": "Text", "pin": "top"}},
                {"from": {"name": "Text", "pin": "bottom"}, "to": {"name": "Number", "pin": "top"}},
                {"from": {"name": "Number", "pin": "bottom"}, "to": {"name": "__stop__", "pin": "top"}},
                {"from": {"name": "Shell", "pin": "bottom"}, "to": {"name": "Later", "pin": "top"}},
            ],
        }
        with patch("engine.shells.list_shells", return_value=SHELLS):
            listed = shell_config(graph, node_name="Shell")
        values = [item["value"] for item in listed["options"]]
        self.assertIn("{{text_1_out}}", values)
        self.assertNotIn("{{text_2_out}}", values)
        self.assertEqual([item["value"] for item in listed["commandOptions"]], ["{{text_1_out}}"])
        timeout = [item["value"] for item in listed["timeoutOptions"]]
        self.assertEqual(timeout[0], "0")
        self.assertIn("{{number_1_out}}", timeout)
        accepted = shell_config(
            graph, {"shell": "{{text_1_out}}", "command": "{{text_1_out}}", "timeout": "{{number_1_out}}"}, "Shell"
        )
        self.assertTrue(accepted["ok"], accepted)
        blocked = shell_config(graph, {"command": "{{text_2_out}}"}, "Shell")
        self.assertFalse(blocked["ok"])
        isolated = {"agents": [text(), number(), shell()], "startPoint": {"x": 0, "y": 0}}
        with patch("engine.shells.list_shells", return_value=SHELLS):
            listed = shell_config(isolated, node_name="Shell")
        self.assertIn("{{text_1_out}}", [item["value"] for item in listed["options"]])
        self.assertIn("{{number_1_out}}", [item["value"] for item in listed["timeoutOptions"]])

    def test_timeout_matches_the_agent_number_selector(self):
        graph = workflow(number(), text(), shell())
        with patch("engine.shells.list_shells", return_value=SHELLS):
            listed = shell_config(graph, node_name="Shell")
            accepted = shell_config(graph, {"command": "{{text_1_out}}", "timeout": "{{NUMBER_1_OUT}}"}, "Shell")
            later = shell_config(workflow(text(), shell(), number()), {"command": "{{text_1_out}}", "timeout": "{{number_1_out}}"}, "Shell")
            missing = shell_config(graph, {"command": "{{text_1_out}}", "timeout": "{{number_99_out}}"}, "Shell")
            zero = shell_config(graph, {"command": "{{text_1_out}}", "timeout": "0"}, "Shell")
        self.assertEqual([item["value"] for item in listed["timeoutOptions"][:1]], ["0"])
        self.assertIn("{{number_1_out}}", [item["value"] for item in listed["timeoutOptions"]])
        self.assertTrue(accepted["ok"], accepted)
        self.assertEqual(accepted["config"]["timeout"], "{{number_1_out}}")
        self.assertTrue(zero["ok"], zero)
        self.assertEqual(zero["config"]["timeout"], "0")
        self.assertFalse(later["ok"])
        self.assertFalse(missing["ok"])
        outputs = {"text_1_out": "echo hi", "number_1_out": "2500"}
        with patch("engine.shells.list_shells", return_value=SHELLS):
            node = {**shell(kind="zsh"), "timeout": "{{number_1_out}}"}
            ShellNodeExecutor().bind_inputs(node, {"workflow": graph}, outputs)
            self.assertEqual(node["timeout"], 2500)


if __name__ == "__main__":
    unittest.main()
