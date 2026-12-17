"""Regression coverage for the actual Write selector's legacy fallback rules."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from engine import runtime
from engine.errors import EngineError
from engine.interpreter import execute_node, execute_workflow
from engine.nodes.write import _source_selector
from engine.refs import find_refs, node_fields, require_ready_references, validate_output_refs
from tests.test_reference_availability import edge, graph, text


def write(source, content="{{text_2_out}}"):
    return {"type": "write", "name": "Write", "x": 0, "y": 100,
            "path": "legacy.txt", "source": source, "content": content}


def before_future(node):
    return graph([text("Prior", 1), node, text("Future", 2)],
                 [edge("__start__", "Prior"), edge("Prior", "Write"),
                  edge("Write", "Future"), edge("Future", "__stop__")])


class WriteLegacyReferenceTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        runtime.reset()
        self.temp.cleanup()

    def test_preflight_source_selection_matches_the_executor_for_whitespace_and_nonstring_values(self):
        for source in ("", " ", "\t\r\n", None, False, True, 0, 1, [], {}, {"ignored": True}):
            with self.subTest(source=source):
                node = write(source)
                self.assertEqual(_source_selector(node), "{{text_2_out}}")
                refs = [item["raw"] for field in node_fields(node) for item in find_refs(field)]
                self.assertEqual(refs, ["{{text_2_out}}"])
                errors = validate_output_refs(before_future(node))
                self.assertTrue(errors)
                self.assertEqual(errors[0]["vars"]["ref"], "{{text_2_out}}")

    def test_valid_primary_source_ignores_stale_or_unsafe_legacy_content(self):
        for source in ("{{text_1_out}}", " \t{{TEXT_1_OUT}} \n"):
            with self.subTest(source=source):
                node = write(source, "{{missing_out}}")
                workflow = before_future(node)
                self.assertEqual(validate_output_refs(workflow), [])
                require_ready_references(workflow, node, {"text_1_out": "READY"}, {"Prior"})
                refs = [item["raw"] for field in node_fields(node) for item in find_refs(field)]
                self.assertEqual(refs, [_source_selector(node)])

    def test_unsafe_legacy_reference_halts_the_whole_workflow_before_any_node_effect(self):
        for source in ("", " ", "\t\r\n"):
            with self.subTest(source=source), patch("engine.interpreter.execute_node") as dispatch:
                with self.assertRaisesRegex(EngineError, "has not run yet"):
                    execute_workflow({"root": self.root, "workflow": before_future(write(source))}, "LegacyUnsafe")
                dispatch.assert_not_called()
                self.assertFalse((self.root / "legacy.txt").exists())

    def test_runtime_cannot_bind_unavailable_legacy_content_even_when_its_old_output_exists(self):
        for source in (" \t", None, False, {"ignored": True}):
            with self.subTest(source=source):
                node = write(source)
                workflow = before_future(node)
                with self.assertRaisesRegex(EngineError, "has not run yet"):
                    require_ready_references(workflow, node,
                                             {"text_1_out": "READY", "text_2_out": "STALE"},
                                             {"Prior", "Future"})

    def test_missing_legacy_output_is_rejected_before_bind_inputs_or_execute(self):
        for source in (" ", "\t\n", None, False, []):
            with self.subTest(source=source):
                node = write(source, "{{text_1_out}}")
                executor = Mock()
                project = {"root": self.root, "workflow": before_future(node),
                           "run_id": "MissingLegacy", "_completed_outputs": {"Prior"}}
                with patch("engine.interpreter.get_executor", return_value=executor):
                    with self.assertRaisesRegex(EngineError, "not available.*this execution"):
                        execute_node(project, "Write")
                executor.bind_inputs.assert_not_called()
                executor.execute.assert_not_called()

    def test_valid_whitespace_fallback_still_writes_the_completed_upstream_output(self):
        node = write(" \t\r\n", " {{text_1_out}} ")
        workflow = before_future(node)
        workflow["agents"][0]["text"] = "Legacy body 🐬"
        result = execute_workflow({"root": self.root, "workflow": workflow}, "LegacyValid")
        self.assertTrue(result["ok"])
        self.assertEqual((self.root / "legacy.txt").read_text(encoding="utf-8"), "Legacy body 🐬")

    def test_case_insensitive_agent_and_indexed_tags_resolve_canonical_output_files(self):
        for index, (source, content) in enumerate((
                ("{{wRiTeRa_out}}", "{{missing_out}}"),
                (" \t", " {{wRiTeRa_out}} "),
                ("{{TEXT_1_OUT}}", "{{missing_out}}"))):
            with self.subTest(source=source, content=content):
                runtime.reset()
                node = write(source, content)
                if index < 2:
                    producer = {"type": "llm", "name": "WriterA", "x": 0, "y": 0,
                                "provider": "openai", "preamble": "literal"}
                else:
                    producer = text("WriterA", 1, "Canonical body 🐬")
                workflow = graph([producer, node], [edge("__start__", "WriterA"),
                                  edge("WriterA", "Write"), edge("Write", "__stop__")])
                with patch("engine.nodes.llm.run_llm_cli",
                           return_value={"code": 0, "output": "Canonical body 🐬"}):
                    result = execute_workflow({"root": self.root, "workflow": workflow},
                                              f"CanonicalWrite{index}")
                self.assertTrue(result["ok"])
                self.assertEqual((self.root / "legacy.txt").read_text(encoding="utf-8"),
                                 "Canonical body 🐬")


if __name__ == "__main__":
    unittest.main()
