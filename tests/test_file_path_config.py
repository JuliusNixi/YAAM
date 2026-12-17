import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from engine.errors import EngineError
from engine.interpreter import execute_node
from engine.nodes.open import OpenNodeExecutor
from engine.nodes.write import WriteNodeExecutor
from engine.refs import bind_file_path, file_path_config
from tests.test_print_node import workflow


def text(name="Text", index=1, value="/tmp/file.txt"):
    return {"name": name, "type": "text", "textIndex": index, "text": value}


def number(name="Number", index=1, value="1"):
    return {"name": name, "type": "number", "numberIndex": index, "value": value}


def opener(path="{{text_1_out}}"):
    return {"name": "Open", "type": "open", "openIndex": 1, "path": path}


def writer(path="{{text_1_out}}", source="{{text_1_out}}"):
    return {"name": "Write", "type": "write", "path": path, "source": source}


class FilePathConfigTests(unittest.TestCase):
    def test_options_are_text_refs_and_static_paths_are_kept(self):
        graph = workflow(text(), number(), opener())
        listed = file_path_config(graph, node_name="Open")
        self.assertTrue(listed["ok"], listed)
        self.assertEqual([item["value"] for item in listed["options"]], ["{{text_1_out}}"])
        accepted = file_path_config(graph, {"path": "{{TEXT_1_OUT}}"}, "Open")
        self.assertTrue(accepted["ok"], accepted)
        self.assertEqual(accepted["config"]["path"], "{{text_1_out}}")
        static = file_path_config(graph, {"path": "/tmp/chosen.txt"}, "Open")
        self.assertTrue(static["ok"], static)
        self.assertEqual(static["config"]["path"], "/tmp/chosen.txt")
        self.assertEqual(static["options"][0]["value"], "/tmp/chosen.txt")
        rejected = file_path_config(graph, {"path": "{{number_1_out}}"}, "Open")
        self.assertFalse(rejected["ok"])
        later = file_path_config(workflow(opener(), text()), {"path": "{{text_1_out}}"}, "Open")
        self.assertFalse(later["ok"])

    def test_cli_lists_text_path_options(self):
        graph = workflow(text(), opener())
        proc = subprocess.run(
            [sys.executable, "-m", "engine", "file-path-config"],
            input=json.dumps({"workflow": graph, "nodeName": "Open"}),
            text=True, capture_output=True,
            cwd=Path(__file__).resolve().parents[1], timeout=10,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        self.assertTrue(result["ok"], result)
        self.assertEqual([item["value"] for item in result["options"]], ["{{text_1_out}}"])


class FilePathRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.file = self.root / "note.txt"
        self.file.write_text("hello", encoding="utf-8")

    def tearDown(self):
        self.temp.cleanup()

    def test_open_and_write_expand_text_refs_and_reject_invalid_paths(self):
        self.assertEqual(bind_file_path("{{text_1_out}}", {"text_1_out": str(self.file)}), str(self.file))
        self.assertEqual(bind_file_path(str(self.file), {}), str(self.file))
        with self.assertRaisesRegex(EngineError, "No path configured"):
            bind_file_path("{{text_1_out}}", {"text_1_out": "  "})
        graph = workflow(text(value=str(self.file)), opener())
        project = {"root": self.root, "run_id": "PathRun", "workflow": graph, "_completed_outputs": {"Text"}}
        from engine.outputs import save_text_output
        save_text_output(self.root, "PathRun", 1, {"output": str(self.file)})
        opened = execute_node(project, "Open")
        self.assertEqual(opened["code"], 0)
        self.assertIn("note.txt", opened["output"])
        missing = workflow(text(value="/no/such/file.txt"), opener())
        save_text_output(self.root, "PathRun", 1, {"output": "/no/such/file.txt"})
        with self.assertRaisesRegex(EngineError, "Could not open the file"):
            execute_node({"root": self.root, "run_id": "PathRun", "workflow": missing, "_completed_outputs": {"Text"}}, "Open")
        dest = self.root / "out.txt"
        write_graph = workflow(text(value=str(dest)), writer(source="{{text_1_out}}"))
        save_text_output(self.root, "PathRun", 1, {"output": str(dest)})
        written = execute_node(
            {"root": self.root, "run_id": "PathRun", "workflow": write_graph, "_completed_outputs": {"Text"}},
            "Write",
        )
        self.assertEqual(written["code"], 0)
        self.assertEqual(dest.read_text(encoding="utf-8"), str(dest))

    def test_static_invalid_open_path_errors(self):
        graph = workflow(opener(path=str(self.root / "missing.txt")))
        with self.assertRaisesRegex(EngineError, "Could not open the file"):
            OpenNodeExecutor().execute(
                {"path": str(self.root / "missing.txt"), "_path": str(self.root / "missing.txt"), "name": "Open"},
                {"root": self.root, "workflow": graph},
            )
        with self.assertRaisesRegex(EngineError, "Select a Text output or choose a path"):
            WriteNodeExecutor().bind_inputs(
                {"name": "Write", "type": "write", "path": "", "source": "{{text_1_out}}"},
                {"root": self.root, "workflow": workflow(text(), writer(path=""))},
                {"text_1_out": "x"},
            )


if __name__ == "__main__":
    unittest.main()
