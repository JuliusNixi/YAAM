import copy
import json
import subprocess
import sys
import unittest
from pathlib import Path

from engine.agent_config import agent_config
from engine.schema import validate_workflow


def selection(**changes):
    return {"name": "Agent1", "provider": "openai", "model": "test-model",
            "effort": "high", **changes}


def catalog(**changes):
    return {"ok": True, "models": [{"id": "test-model", "efforts": ["low", "high"]}],
            "efforts": ["medium"], **changes}


class AgentCreationConfigTests(unittest.TestCase):
    def run_config(self, config=None, *, graph=None, models=None, providers=None):
        return agent_config({"agents": []} if graph is None else graph,
                            selection() if config is None else config,
                            catalog() if models is None else models,
                            ["openai", "claude", "grok"] if providers is None else providers)

    def test_connected_providers_use_only_exact_live_model_and_effort(self):
        for provider in ("openai", "claude", "grok"):
            config = selection(provider=provider)
            result = self.run_config(config, providers=[provider])
            self.assertEqual(result, {"ok": True, "options": [], "config": config, "errors": []})
        for field, values in (("provider", ["", "OpenAI", "other", None, False, []]),
                              ("model", ["", "Test-Model", "missing", None, 3, {}]),
                              ("effort", ["", "High", "medium", "max", None, True, []])):
            for value in values:
                with self.subTest(field=field, value=value):
                    self.assertFalse(self.run_config(selection(**{field: value}))["ok"])

    def test_canonical_trimming_does_not_mutate_inputs_or_copy_extra_fields(self):
        config = selection(name="  Agent1 ", provider=" openai ", model=" test-model ", effort=" high ", role="Review")
        graph, models, providers = {"agents": []}, catalog(), ["openai"]
        original = copy.deepcopy((graph, config, models, providers))
        result = agent_config(graph, config, models, providers)
        self.assertTrue(result["ok"])
        self.assertEqual(result["config"], selection())
        self.assertEqual((graph, config, models, providers), original)

    def test_names_are_ascii_alphanumeric_1_to_50_characters_and_case_insensitively_unique(self):
        for name in ("a", "A0", "1", "a" * 50):
            self.assertTrue(self.run_config(selection(name=name))["ok"])
        for name in ("", " ", "a" * 51, "à", "Ａ", "😀", "Agent 1", "a_b", "a-b", "a\nb", "{{text_1_out}}", None, True, 1):
            with self.subTest(name=name):
                self.assertFalse(self.run_config(selection(name=name))["ok"])
        for kind in ("llm", "text", "color", "print", "number"):
            result = self.run_config(selection(name="aGeNt1"), graph={"agents": [{"name": "Agent1", "type": kind}]})
            self.assertFalse(result["ok"])
            self.assertEqual(result["errors"][0]["key"], "An agent with this name already exists.")

    def test_provider_must_be_supported_and_in_trusted_connected_list(self):
        for providers in (None, "openai", {}, [], ["claude"], ["unknown"], [None], [True], [{"id": "openai"}]):
            result = agent_config({"agents": []}, selection(), catalog(), providers)
            self.assertFalse(result["ok"])
            self.assertTrue(any(error["key"] == "Select a connected provider." for error in result["errors"]))

    def test_explicit_empty_model_efforts_never_fall_back_to_global(self):
        models = catalog(models=[{"id": "test-model", "efforts": []}], efforts=["high"])
        result = self.run_config(models=models)
        self.assertFalse(result["ok"])
        self.assertEqual(result["errors"][0]["key"], "The selected model has no available effort levels.")
        models = catalog(models=[{"id": "test-model"}], efforts=["high"])
        self.assertTrue(self.run_config(models=models)["ok"])
        models.pop("efforts")
        self.assertFalse(self.run_config(models=models)["ok"])
        models["models"][0]["efforts"] = ["high"]
        self.assertTrue(self.run_config(models=models)["ok"])

    def test_model_specific_efforts_are_authoritative(self):
        models = catalog(models=[{"id": "other", "efforts": ["medium"]},
                                 {"id": "test-model", "efforts": ["low", "high"]}], efforts=["medium"])
        self.assertTrue(self.run_config(models=models)["ok"])
        self.assertFalse(self.run_config(selection(model="other"), models=models)["ok"])
        self.assertTrue(self.run_config(selection(model="other", effort="medium"), models=models)["ok"])

    def test_missing_dead_duplicate_or_malformed_catalogs_are_rejected(self):
        invalid = [None, [], "catalog", {}, {"models": None}, {"models": {}},
                   catalog(ok=False), catalog(ok=None), catalog(ok=1), catalog(models=[]),
                   catalog(models=[None]), catalog(models=["test-model"]),
                   catalog(models=[{}]), catalog(models=[{"id": ""}]),
                   catalog(models=[{"id": True}]), catalog(models=[{"id": " test-model"}]),
                   catalog(models=[{"id": "test-model", "efforts": None}]),
                   catalog(models=[{"id": "test-model", "efforts": "high"}]),
                   catalog(models=[{"id": "test-model", "efforts": [None]}]),
                   catalog(models=[{"id": "test-model", "efforts": [""]}]),
                   catalog(models=[{"id": "test-model", "efforts": [" high"]}]),
                   catalog(efforts=None), catalog(efforts="high"), catalog(efforts=[42]),
                   catalog(models=[{"id": "test-model", "efforts": ["high"]},
                                   {"id": "test-model", "efforts": ["low"]}])]
        for models in invalid:
            with self.subTest(models=models):
                result = agent_config({"agents": []}, selection(), models, ["openai"])
                self.assertFalse(result["ok"])
                self.assertNotIn("config", result)
                self.assertEqual(result["options"], [])
        valid = catalog()
        del valid["ok"]
        self.assertTrue(self.run_config(models=valid)["ok"])

    def test_bad_workflow_and_config_shapes_cannot_create(self):
        for graph in (None, [], {}, {"agents": {}}, {"agents": [None]}, {"agents": [{"name": []}]}):
            self.assertFalse(agent_config(graph, selection(), catalog(), ["openai"])["ok"])
        for config in (None, [], "Agent1", {}, {"name": "Agent1"}):
            self.assertFalse(agent_config({"agents": []}, config, catalog(), ["openai"])["ok"])

    def test_empty_legacy_agent_configuration_remains_loadable(self):
        node = {"name": "LegacyAgent", "type": "llm", "provider": "", "model": "", "effort": ""}
        self.assertEqual(validate_workflow({"agents": [node], "edges": []}, refs=False), [])

    def test_cli_success_failure_and_malformed_json_have_structured_results(self):
        payload = {"workflow": {"agents": []}, "config": selection(),
                   "catalog": catalog(), "providers": ["openai"]}
        samples = [(json.dumps(payload), 0),
                   (json.dumps({**payload, "config": selection(effort="wrong")}), 1),
                   ("{invalid-json", 1), ("null", 1)]
        for stdin, expected in samples:
            with self.subTest(stdin=stdin):
                proc = subprocess.run([sys.executable, "-m", "engine", "agent-config"],
                                      input=stdin, text=True, capture_output=True,
                                      cwd=Path(__file__).resolve().parents[1], timeout=10)
                self.assertEqual(proc.returncode, expected, proc.stderr)
                result = json.loads(proc.stdout)
                self.assertEqual(result["ok"], expected == 0)
                self.assertIsInstance(result["errors"], list)
                self.assertEqual(proc.stderr, "")


if __name__ == "__main__":
    unittest.main()
