import unittest

from engine.errors import EngineError
from engine.nodes.llm import LlmNodeExecutor
from engine.refs import bind_timeout_flag, number_timeout_catalog
from engine.roles import role_config
from engine.schema import validate_workflow
from tests.test_agent_roles import agent
from tests.test_print_node import workflow


def number_node(value="5000", name="Wait", index=1):
    return {"name": name, "type": "number", "numberIndex": index, "value": value}


class AgentTimeoutConfigTests(unittest.TestCase):
    def test_catalog_starts_with_zero_then_unique_number_refs(self):
        graph = workflow(number_node(), agent("Review"))
        result = role_config(graph, node_name="StableAgent")
        self.assertTrue(result["ok"])
        self.assertEqual(result["timeoutOptions"], [
            {"value": "0", "label": "0"},
            {"value": "{{number_1_out}}", "label": "{{number_1_out}}"},
        ])
        selected = role_config(graph, {"role": "Review", "timeout": "  {{NUMBER_1_OUT}}  "}, "StableAgent")
        self.assertTrue(selected["ok"], selected)
        self.assertEqual(selected["config"]["timeout"], "{{number_1_out}}")
        self.assertEqual(role_config(graph, {"role": "Review", "timeout": 0}, "StableAgent")["config"]["timeout"], "0")
        self.assertEqual(role_config(graph, {"role": "Review", "timeout": 60}, "StableAgent")["config"]["timeout"], 60)

    def test_invalid_timeout_fails_config_and_schema(self):
        graph = workflow(number_node(), agent("Review"))
        invalid = [None, True, False, -1, "", " ", "TRUE", "{{text_1_out}}",
                   "{{number_0_out}}", "{{number_2_out}}", "prefix {{number_1_out}}"]
        for value in invalid:
            with self.subTest(value=value):
                self.assertFalse(role_config(graph, {"role": "Review", "timeout": value}, "StableAgent")["ok"])
                node = agent("Review", timeout=value)
                if isinstance(value, str) or (type(value) is int and value >= 0):
                    self.assertTrue(validate_workflow(workflow(number_node(), node), refs=False))


class AgentTimeoutBindTests(unittest.TestCase):
    def test_literal_zero_and_legacy_milliseconds(self):
        self.assertEqual(bind_timeout_flag(0, {}, empty_key="e", invalid_key="i", output_key="o"), 0)
        self.assertEqual(bind_timeout_flag("0", {}, empty_key="e", invalid_key="i", output_key="o"), 0)
        self.assertEqual(bind_timeout_flag(1500, {}, empty_key="e", invalid_key="i", output_key="o"), 1500)

    def test_number_output_becomes_timeout_milliseconds(self):
        node = agent("Review", timeout="{{number_1_out}}")
        graph = workflow(number_node("1500"), node)
        LlmNodeExecutor().bind_inputs(node, {"workflow": graph}, {"number_1_out": "1500"})
        self.assertEqual(node["timeout"], 1500)
        node = agent("Review", timeout="{{number_1_out}}")
        LlmNodeExecutor().bind_inputs(node, {"workflow": graph}, {"number_1_out": "3.14"})
        self.assertEqual(node["timeout"], 3)

    def test_missing_or_negative_number_output_is_an_error(self):
        for outputs in ({}, {"number_1_out": "-1"}, {"number_1_out": "true"}, {"number_1_out": ""}):
            with self.subTest(outputs=outputs), self.assertRaises(EngineError):
                bind_timeout_flag("{{number_1_out}}", outputs, empty_key="e", invalid_key="i",
                                  output_key="The Timeout output must be a non-negative number.")

    def test_catalog_excludes_downstream_and_ambiguous_numbers(self):
        catalog = number_timeout_catalog(
            workflow(agent("Review"), number_node()), "StableAgent")
        self.assertEqual(catalog["options"], [{"value": "0", "label": "0"}])
        duplicate = workflow(number_node(), number_node("1", "Other"), agent("Review"))
        listed = number_timeout_catalog(duplicate, "StableAgent")
        self.assertEqual(listed["options"], [{"value": "0", "label": "0"}])


if __name__ == "__main__":
    unittest.main()
