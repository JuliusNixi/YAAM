import unittest
from unittest.mock import patch

from engine.errors import EngineError
from engine.model_catalog import match_ignore_case, match_model
from engine.nodes.llm import LlmNodeExecutor
from engine.roles import bind_dynamic_provider, role_config
from engine.schema import validate_workflow
from tests.test_agent_roles import agent, text_node, color_node
from tests.test_print_node import workflow


def catalog():
    return {"ok": True, "models": [
        {"id": "gpt-4", "label": "GPT-4", "efforts": ["low", "medium", "high"]},
        {"id": "o3", "label": "o3", "efforts": ["medium", "high"]},
    ], "efforts": ["medium"]}


def dynamic_agent(**fields):
    defaults = {"provider": "Dynamic", "providerValue": "{{text_1_out}}",
                "model": "{{text_2_out}}", "effort": "{{text_3_out}}"}
    defaults.update(fields)
    return agent("Review", **defaults)


class DynamicProviderConfigTests(unittest.TestCase):
    def test_catalog_and_canonical_text_refs(self):
        graph = workflow(text_node("openai", "ProviderText", 1),
                         text_node("gpt-4", "ModelText", 2),
                         text_node("high", "EffortText", 3),
                         dynamic_agent())
        listed = role_config(graph, node_name="StableAgent")
        self.assertTrue(listed["ok"])
        self.assertEqual([item["value"] for item in listed["textOptions"]],
                         ["{{text_1_out}}", "{{text_2_out}}", "{{text_3_out}}"])
        selected = role_config(graph, {
            "role": "Review", "provider": "Dynamic",
            "providerValue": " {{TEXT_1_OUT}} ", "model": "{{TEXT_2_OUT}}",
            "effort": " {{text_3_out}} ",
        }, "StableAgent")
        self.assertTrue(selected["ok"], selected)
        self.assertEqual(selected["config"]["provider"], "Dynamic")
        self.assertEqual(selected["config"]["providerValue"], "{{text_1_out}}")
        self.assertEqual(selected["config"]["model"], "{{text_2_out}}")
        self.assertEqual(selected["config"]["effort"], "{{text_3_out}}")

    def test_invalid_or_downstream_refs_fail_config_and_schema(self):
        graph = workflow(text_node(), dynamic_agent(model="{{text_2_out}}", effort="{{text_1_out}}"))
        self.assertFalse(role_config(graph, dynamic_agent(model="{{text_2_out}}"), "StableAgent")["ok"])
        self.assertTrue(validate_workflow(graph, refs=False))
        valid = workflow(text_node("openai", "ProviderText", 1),
                         text_node("gpt-4", "ModelText", 2),
                         text_node("high", "EffortText", 3),
                         dynamic_agent())
        self.assertEqual(validate_workflow(valid, refs=False), [])
        downstream = workflow(dynamic_agent(), text_node("openai", "ProviderText", 1),
                              text_node("gpt-4", "ModelText", 2),
                              text_node("high", "EffortText", 3))
        self.assertTrue(any("has not run yet" in error["key"] for error in validate_workflow(downstream)))
        self.assertFalse(role_config({"agents": [dynamic_agent()]}, dynamic_agent(), "StableAgent")["ok"])


class DynamicProviderBindTests(unittest.TestCase):
    def test_case_insensitive_provider_model_effort_match(self):
        node = dynamic_agent()
        graph = workflow(text_node("openai", "ProviderText", 1),
                         text_node("gpt-4", "ModelText", 2),
                         text_node("high", "EffortText", 3), node)
        outputs = {"text_1_out": "OpenAI", "text_2_out": "GPT-4", "text_3_out": "HIGH"}
        bind_dynamic_provider(node, outputs, list_models=lambda provider: catalog())
        self.assertEqual(node["provider"], "openai")
        self.assertEqual(node["model"], "gpt-4")
        self.assertEqual(node["effort"], "high")

    def test_unknown_provider_model_or_effort_is_an_error(self):
        graph = workflow(text_node("openai", "ProviderText", 1),
                         text_node("gpt-4", "ModelText", 2),
                         text_node("high", "EffortText", 3), dynamic_agent())
        cases = [
            {"text_1_out": "unknown", "text_2_out": "gpt-4", "text_3_out": "high"},
            {"text_1_out": "openai", "text_2_out": "missing", "text_3_out": "high"},
            {"text_1_out": "openai", "text_2_out": "gpt-4", "text_3_out": "ultra"},
            {"text_1_out": "", "text_2_out": "gpt-4", "text_3_out": "high"},
        ]
        for outputs in cases:
            node = dynamic_agent()
            with self.subTest(outputs=outputs), self.assertRaises(EngineError):
                bind_dynamic_provider(node, outputs, list_models=lambda provider: catalog())
            self.assertEqual(node["provider"], "Dynamic")

    def test_catalog_failure_and_missing_outputs_fail_before_execute(self):
        node = dynamic_agent()
        with self.assertRaises(EngineError):
            bind_dynamic_provider(node, {}, list_models=lambda provider: catalog())
        node = dynamic_agent()
        outputs = {"text_1_out": "openai", "text_2_out": "gpt-4", "text_3_out": "high"}
        with self.assertRaises(EngineError):
            bind_dynamic_provider(node, outputs, list_models=lambda provider: {"ok": False})

    def test_llm_bind_resolves_dynamic_provider_from_the_output_snapshot(self):
        node = dynamic_agent(preamble="Do the task.")
        graph = workflow(text_node("claude", "ProviderText", 1),
                         text_node("gpt-4", "ModelText", 2),
                         text_node("medium", "EffortText", 3),
                         color_node(), node)
        outputs = {"text_1_out": "CLAUDE", "text_2_out": "o3", "text_3_out": "Medium",
                   "color_1_out": "#123456"}
        with patch("engine.model_catalog.list_provider_models", lambda provider: catalog()):
            LlmNodeExecutor().bind_inputs(node, {"workflow": graph}, outputs)
        self.assertEqual(node["provider"], "claude")
        self.assertEqual(node["model"], "o3")
        self.assertEqual(node["effort"], "medium")

    def test_match_helpers_require_a_unique_case_insensitive_hit(self):
        self.assertEqual(match_ignore_case("OpenAI", ("openai", "claude", "grok")), "openai")
        self.assertIsNone(match_ignore_case("openai", ("OpenAI", "openai")))
        self.assertEqual(match_model("gpt-4", [{"id": "gpt-4", "label": "GPT-4"}]), "gpt-4")
        self.assertEqual(match_model("GPT-4", [{"id": "gpt-4", "label": "GPT-4"}]), "gpt-4")
        self.assertIsNone(match_model("gpt-4", [{"id": "other"}]))


if __name__ == "__main__":
    unittest.main()
