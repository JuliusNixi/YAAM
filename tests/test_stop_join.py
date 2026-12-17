import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import runtime
from engine.interpreter import execute_node, execute_workflow
from engine.outputs import load_outputs
from engine.schema import validate_workflow
from engine.walk import executable_nodes


def edge(left, right, output="bottom", input_pin="top"):
    return {"from": {"name": left, "pin": output}, "to": {"name": right, "pin": input_pin}}


def text(name, index, value):
    return {"name": name, "type": "text", "textIndex": index, "text": value}


def parallel_to_stop():
    return {
        "startPoint": {"x": 0, "y": 0},
        "stopPoint": {"x": 0, "y": 100},
        "agents": [
            {"name": "Fork", "type": "parallel", "ways": 2},
            text("Fast", 1, "fast"),
            text("Slow", 2, "slow"),
            text("After", 3, "after"),
        ],
        "edges": [
            edge("__start__", "Fork"),
            edge("Fork", "Fast", "out1"),
            edge("Fork", "Slow", "out2"),
            edge("Fast", "__stop__"),
            edge("Slow", "After"),
            edge("After", "__stop__"),
        ],
    }


class StopJoinTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()

    def tearDown(self):
        runtime.reset()

    def test_schema_allows_several_incoming_stop_edges(self):
        graph = parallel_to_stop()
        self.assertEqual(validate_workflow(graph), [])
        self.assertEqual(validate_workflow(graph, refs=False), [])
        self.assertEqual(
            [node["name"] for node in executable_nodes(graph)],
            ["Fork", "Fast", "Slow", "After"],
        )

    def test_a_regular_module_still_rejects_two_incoming_edges(self):
        graph = {
            "startPoint": {"x": 0, "y": 0},
            "stopPoint": {"x": 0, "y": 100},
            "agents": [
                {"name": "Fork", "type": "parallel", "ways": 2},
                text("One", 1, "a"),
                text("Two", 2, "b"),
                text("Three", 3, "c"),
            ],
            "edges": [
                edge("__start__", "Fork"),
                edge("Fork", "One", "out1"),
                edge("Fork", "Two", "out2"),
                edge("One", "Three"),
                edge("Two", "Three"),
                edge("Three", "__stop__"),
            ],
        }
        errors = validate_workflow(graph)
        self.assertTrue(any("already used" in item["key"] for item in errors), errors)

    def test_parallel_branches_all_complete_when_they_join_at_stop(self):
        graph = parallel_to_stop()
        started = threading.Event()
        release = threading.Event()
        original = execute_node
        results = []
        errors = []

        def delayed(project, name, **kwargs):
            if name == "Slow":
                started.set()
                if not release.wait(2):
                    raise AssertionError("slow branch was aborted before Stop join")
            return original(project, name, **kwargs)

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)

            def target():
                try:
                    results.append(execute_workflow({"root": root, "workflow": graph}, "StopJoin"))
                except Exception as error:
                    errors.append(error)

            with patch("engine.interpreter.execute_node", side_effect=delayed):
                worker = threading.Thread(target=target)
                worker.start()
                self.assertTrue(started.wait(2))
                time.sleep(0.05)
                release.set()
                worker.join(3)
            self.assertFalse(worker.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(results, [{"ok": True, "code": 0}])
            outputs = load_outputs(root, "StopJoin")
            self.assertEqual(outputs["text_1_out"], "fast")
            self.assertEqual(outputs["text_2_out"], "slow")
            self.assertEqual(outputs["text_3_out"], "after")

    def test_engine_blocks_when_start_path_never_reaches_stop(self):
        graph = {
            "startPoint": {"x": 0, "y": 0},
            "stopPoint": {"x": 0, "y": 100},
            "agents": [
                text("Dead", 1, "dead"),
                text("Main", 2, "main"),
            ],
            "edges": [
                edge("__start__", "Dead"),
                edge("Main", "__stop__"),
            ],
        }
        from engine.errors import EngineError
        self.assertEqual(validate_workflow(graph), [])
        with self.assertRaisesRegex(EngineError, "The workflow does not reach stop"):
            executable_nodes(graph)
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaisesRegex(EngineError, "The workflow does not reach stop"):
                execute_workflow({"root": Path(folder), "workflow": graph}, "DeadEnd")


if __name__ == "__main__":
    unittest.main()
