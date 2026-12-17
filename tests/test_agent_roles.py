import copy
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import runtime
from engine.errors import EngineError
from engine.interpreter import execute_node, execute_workflow
from engine.nodes.llm import LlmNodeExecutor
from engine.outputs import load_outputs
from engine.roles import AGENT_ROLES, role_config
from engine.runs import list_states, read_state, reconcile
from engine.schema import _run_agents_ok, validate_workflow
from tests.test_print_node import workflow


def text_node(value="Designer", name="RoleText", index=1):
    return {"name": name, "type": "text", "textIndex": index, "text": value}


def color_node(value="rgb(12, 34, 56)", name="RoleColor", index=1):
    return {"name": name, "type": "color", "colorIndex": index, "value": value}


def agent(role="Dynamic", **fields):
    result = {"name": "StableAgent", "type": "llm", "provider": "openai",
              "model": "test", "role": role, "preamble": "Do the task.",
              "includeName": True, "includeRole": True}
    if role == "Dynamic":
        result.update(roleValue="{{text_1_out}}", roleColor="{{color_1_out}}")
    elif role == "Custom":
        result.update(roleValue="Designer", roleColor="#123456")
    result.update(fields)
    return result


class RoleConfigTests(unittest.TestCase):
    def test_catalog_preserves_presets_then_custom_dynamic_and_has_typed_outputs(self):
        graph = workflow(text_node(), color_node(), agent("Review"),
                         {"name": "Number", "type": "number", "numberIndex": 1})
        original = copy.deepcopy(graph)
        result = role_config(graph, node_name="StableAgent")
        self.assertTrue(result["ok"])
        self.assertEqual([item["value"] for item in result["options"]], list(AGENT_ROLES))
        self.assertEqual(result["textOptions"], [{"value": "{{text_1_out}}", "label": "{{text_1_out}}"}])
        self.assertEqual(result["colorOptions"], [{"value": "{{color_1_out}}", "label": "{{color_1_out}}"}])
        self.assertEqual(result["booleanOptions"], [
            {"value": "false", "label": "false"}, {"value": "true", "label": "true"}])
        self.assertEqual(graph, original)
        self.assertFalse(role_config({"agents": []})["ok"])

    def test_invalid_workflow_and_config_are_structured_errors(self):
        for graph in (None, [], {}, {"agents": {}}):
            with self.subTest(graph=graph):
                self.assertFalse(role_config(graph)["ok"])
        for config in (None, [], "Custom", {"role": None}, {"role": []}, {"role": "Unknown"}):
            with self.subTest(config=config):
                self.assertFalse(role_config({"agents": []}, config)["ok"])

    def test_custom_unicode_limits_control_characters_references_and_picker_colors(self):
        for value in ("Designer", "à" * 50, "🎨" * 50, "  Quality checker  "):
            result = role_config({"agents": []}, agent("Custom", roleValue=value))
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["config"]["roleValue"], value.strip())
        for value in ("", " ", "a" * 51, "🎨" * 51, None, True, 42,
                      "{{text_1_out}}", "Role {{unknown}}", "{{", "}}",
                      "Designer\n", "a\tb", "a\0b", "a\u2028b", "a\u202eb"):
            with self.subTest(value=value):
                self.assertFalse(role_config({"agents": []}, agent("Custom", roleValue=value))["ok"])
        for color in ("#Ab12fF", "#000000", "#ffffff"):
            self.assertTrue(role_config({"agents": []}, agent("Custom", roleColor=color))["ok"])
        for color in ("#fff", "#12345678", "rgb(1,2,3)", "red", "{{color_1_out}}",
                      "#123456 ", "", None, True, 123456):
            self.assertFalse(role_config({"agents": []}, agent("Custom", roleColor=color))["ok"])

    def test_presets_ignore_optional_string_details_but_reject_wrong_types(self):
        for role in AGENT_ROLES[:-2]:
            self.assertEqual(role_config({"agents": []}, {"role": role})["config"],
                             {"role": role, "roleValue": "", "roleColor": ""})
            self.assertTrue(role_config({"agents": []}, {"role": role, "roleValue": "ignored", "roleColor": "ignored"})["ok"])
            self.assertFalse(role_config({"agents": []}, {"role": role, "roleValue": None})["ok"])

    def test_dynamic_requires_typed_existing_unambiguous_producers(self):
        graph = workflow(text_node(), color_node(), agent())
        result = role_config(graph, agent(roleValue=" {{TEXT_1_OUT}} ", roleColor=" {{COLOR_1_OUT}} "), "StableAgent")
        self.assertEqual(result["config"], {
            "role": "Dynamic", "roleValue": "{{text_1_out}}", "roleColor": "{{color_1_out}}",
            "includeName": "true", "includeRole": "true"})
        for producer in (text_node(), color_node()):
            failed = role_config(workflow(producer, agent()), agent(), "StableAgent")
            self.assertIn("Dynamic role requires", failed["errors"][0]["key"])
        for field, values in (("roleValue", ["", "Designer", "{{color_1_out}}", "{{number_1_out}}", "{{text_2_out}}", None]),
                              ("roleColor", ["", "#123456", "{{text_1_out}}", "{{color_2_out}}", 2])):
            for value in values:
                self.assertFalse(role_config(graph, agent(**{field: value}))["ok"])
        graph["agents"].append(text_node(name="Duplicate"))
        failed = role_config(graph, agent(), "StableAgent")
        self.assertFalse(failed["textOptions"])
        self.assertTrue(any("ambiguous" in item["key"] for item in failed["errors"]))

    def test_catalog_excludes_invalid_indices_and_invalid_node_names(self):
        for index in (True, 1.0, 0, -1, 1000000000, None, "1"):
            graph = workflow(text_node(index=index), color_node(index=index))
            result = role_config(graph)
            self.assertEqual(result["textOptions"], [])
            self.assertEqual(result["colorOptions"], [])
        result = role_config({"agents": [None, {"name": []}, text_node(name="Invalid name")]})
        self.assertEqual(result["textOptions"], [])

    def test_schema_is_authoritative_for_drafts_and_runtime_dependencies(self):
        graph = workflow(text_node(), color_node(), agent())
        self.assertEqual(validate_workflow(graph), [])
        self.assertEqual(validate_workflow(workflow(agent("Custom"))), [])
        for node in (agent("Custom", roleValue="{{text_1_out}}"), agent(roleColor="red")):
            invalid = workflow(text_node(), color_node(), node)
            self.assertTrue(validate_workflow(invalid, refs=False))
        downstream = workflow(agent(), text_node(), color_node())
        self.assertFalse(validate_workflow(downstream, refs=False))
        self.assertTrue(any("has not run yet" in error["key"] for error in validate_workflow(downstream)))
        disconnected = workflow(agent())
        disconnected["agents"].extend([text_node(), color_node()])
        self.assertTrue(any("not on the workflow path" in error["key"] for error in validate_workflow(disconnected)))

    def test_cli_catalog_and_validation_preserve_structured_errors(self):
        def call(payload):
            payload["nodeName"] = "StableAgent"
            proc = subprocess.run([sys.executable, "-m", "engine", "role-config"],
                                  input=json.dumps(payload), text=True, capture_output=True,
                                  cwd=Path(__file__).resolve().parents[1], timeout=10)
            return proc.returncode, json.loads(proc.stdout)
        graph = workflow(text_node(), color_node(), agent())
        self.assertEqual(call({"workflow": graph})[0], 0)
        self.assertEqual(call({"workflow": graph, "config": agent()})[0], 0)
        code, data = call({"workflow": graph, "config": agent(roleValue="bad")})
        self.assertEqual(code, 1)
        self.assertTrue(data["errors"])


class RoleExecutionTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.folder = tempfile.TemporaryDirectory()
        self.root = Path(self.folder.name)

    def tearDown(self):
        runtime.reset()
        self.folder.cleanup()

    def test_snapshot_binding_uses_role_and_color_once_preserving_identity_and_body(self):
        node = agent(preamble="Body: {{text_2_out}}")
        graph = workflow(text_node(), color_node(), node)
        outputs = {"text_1_out": "Designer", "color_1_out": "rgb(1, 2, 3)",
                   "text_2_out": "{{text_1_out}}"}
        LlmNodeExecutor().bind_inputs(node, {"workflow": graph}, outputs)
        outputs.update(text_1_out="Later", color_1_out="#abcdef")
        self.assertEqual(node["name"], "StableAgent")
        self.assertEqual(node["roleValue"], "{{text_1_out}}")
        self.assertEqual(node["preamble"], "Your name is StableAgent.\nYou are an agent of type Designer.\nBody: {{text_1_out}}")
        self.assertEqual(node["_role_appearance"]["roleColor"], "rgb(1, 2, 3)")

    def test_dynamic_rejects_missing_ambiguous_nonstring_and_invalid_runtime_values(self):
        valid = {"text_1_out": "Designer", "color_1_out": "#123456"}
        invalid = [{}, {**valid, "text_1_out": ""}, {**valid, "text_1_out": "a" * 51},
                   {**valid, "text_1_out": "Role\nvalue"}, {**valid, "text_1_out": "{{text_2_out}}"},
                   {**valid, "text_1_out": False}, {**valid, "color_1_out": "red"},
                   {**valid, "color_1_out": "rgb(256,2,3)"},
                   {**valid, "TEXT_1_OUT": "Ambiguous"}]
        for outputs in invalid:
            node = agent()
            node["_role_appearance"] = {"roleValue": "Stale"}
            with self.subTest(outputs=outputs), self.assertRaises(EngineError):
                LlmNodeExecutor().bind_inputs(node, {"workflow": workflow(text_node(), color_node(), node)}, outputs)
            self.assertNotIn("_role_appearance", node)

    def test_custom_standalone_supports_both_prefix_flags_and_presets_stay_unchanged(self):
        for include_name in (True, False):
            for include_role in (True, False):
                node = agent("Custom", includeName=include_name, includeRole=include_role)
                with patch("engine.nodes.llm.run_llm_cli", return_value={"code": 0, "stdout": "ok"}) as provider:
                    result = execute_node({"root": self.root, "workflow": workflow(node)}, node["name"])
                prompt = provider.call_args.args[3]
                self.assertEqual("Your name is StableAgent." in prompt, include_name)
                self.assertEqual("You are an agent of type Designer." in prompt, include_role)
                self.assertNotIn("Custom", prompt)
                self.assertEqual(result["roleAppearance"]["roleValue"], "Designer")
        node = agent("Review", preamble="Sei un agente di tipo Revisione.\nExisting body.")
        with patch("engine.nodes.llm.run_llm_cli", return_value={"code": 0}) as provider:
            result = execute_node({"root": self.root, "workflow": workflow(node)}, node["name"])
        self.assertEqual(provider.call_args.args[3], node["preamble"])
        self.assertNotIn("roleAppearance", result)

    def test_standalone_dynamic_fails_before_provider(self):
        graph = workflow(text_node(), color_node(), agent())
        with patch("engine.nodes.llm.run_llm_cli") as provider, self.assertRaisesRegex(
            EngineError, "Test Execution cannot use output references"
        ):
            execute_node({"root": self.root, "workflow": graph}, "StableAgent")
        provider.assert_not_called()

    def test_complete_workflow_publishes_before_provider_and_merges_usage(self):
        graph = workflow(text_node("Architect"), color_node(" #aBc "), agent())
        def provider(*args, on_context=None, **kwargs):
            state = read_state(self.root, "RolesRun")
            appearance = state["agents"]["StableAgent"]
            self.assertEqual(appearance["roleValue"], "Architect")
            self.assertEqual(appearance["roleColor"], " #aBc ")
            self.assertIn("type Architect.", args[3])
            on_context(12, 100)
            self.assertEqual(read_state(self.root, "RolesRun")["agents"]["StableAgent"]["roleColor"], " #aBc ")
            return {"code": 0, "output": "Result", "context": {"used": 15, "total": 100}}
        original = copy.deepcopy(graph)
        with patch("engine.nodes.llm.run_llm_cli", side_effect=provider):
            result = execute_workflow({"root": self.root, "workflow": graph}, "RolesRun")
        self.assertTrue(result["ok"])
        state = read_state(self.root, "RolesRun")
        entry = state["agents"]["StableAgent"]
        self.assertEqual(entry["used"], 15)
        self.assertEqual(entry["total"], 100)
        self.assertEqual(entry["roleConfig"], {"role": "Dynamic", "roleValue": "{{text_1_out}}", "roleColor": "{{color_1_out}}"})
        self.assertGreater(entry["roleResolvedAt"], 1000000000000)
        self.assertEqual(load_outputs(self.root, "RolesRun")["StableAgent"], "Result")
        self.assertEqual(graph, original)
        self.assertEqual(reconcile(self.root, "RolesRun")["agents"], state["agents"])
        self.assertEqual(list_states(self.root)[0]["agents"], state["agents"])
        self.assertTrue(_run_agents_ok(state["agents"]))

    def test_provider_failure_retains_valid_resolved_appearance(self):
        graph = workflow(text_node(), color_node(), agent())
        with patch("engine.nodes.llm.run_llm_cli", side_effect=EngineError("Provider failed")), self.assertRaisesRegex(EngineError, "Provider failed"):
            execute_workflow({"root": self.root, "workflow": graph}, "FailureRun")
        state = read_state(self.root, "FailureRun")
        self.assertEqual(state["status"], "error")
        self.assertEqual(state["agents"]["StableAgent"]["roleValue"], "Designer")

    def test_parallel_context_updates_preserve_each_nodes_appearance(self):
        first = agent(name="First")
        second = agent(name="Second", roleValue="{{text_2_out}}", roleColor="{{color_2_out}}")
        graph = workflow(text_node("Architect"), color_node("#123456"),
                         text_node("Reviewer", "OtherText", 2),
                         color_node("#654321", "OtherColor", 2),
                         {"name": "Parallel", "type": "parallel", "ways": 2})
        graph["agents"].extend([first, second, {"name": "Merge", "type": "merge", "ways": 2}])
        graph["edges"].pop()
        for left, output, right, input_pin in [
            ("Parallel", "out1", "First", "top"),
            ("Parallel", "out2", "Second", "top"),
            ("First", "bottom", "Merge", "in1"),
            ("Second", "bottom", "Merge", "in2"),
            ("Merge", "bottom", "__stop__", "top"),
        ]:
            graph["edges"].append({"from": {"name": left, "pin": output},
                                   "to": {"name": right, "pin": input_pin}})
        self.assertEqual(validate_workflow(graph), [])
        barrier = threading.Barrier(2)
        def provider(*args, on_context=None, **kwargs):
            barrier.wait(timeout=5)
            on_context(10, 100)
            barrier.wait(timeout=5)
            return {"code": 0, "output": "Result", "context": {"used": 20, "total": 100}}
        with patch("engine.nodes.llm.run_llm_cli", side_effect=provider):
            execute_workflow({"root": self.root, "workflow": graph}, "ParallelRun")
        entries = read_state(self.root, "ParallelRun")["agents"]
        self.assertEqual(entries["First"]["roleValue"], "Architect")
        self.assertEqual(entries["Second"]["roleValue"], "Reviewer")
        self.assertEqual(entries["First"]["roleColor"], "#123456")
        self.assertEqual(entries["Second"]["roleColor"], "#654321")
        self.assertEqual(entries["First"]["used"], 20)
        self.assertEqual(entries["Second"]["used"], 20)
        self.assertTrue(_run_agents_ok(entries))

    def test_invalid_runtime_role_never_publishes_or_calls_provider(self):
        graph = workflow(text_node("{{unknown}}"), color_node(), agent())
        with patch("engine.nodes.llm.run_llm_cli") as provider, self.assertRaises(EngineError):
            execute_workflow({"root": self.root, "workflow": graph}, "InvalidRun")
        provider.assert_not_called()
        self.assertNotIn("roleValue", read_state(self.root, "InvalidRun")["agents"]["StableAgent"])

    def test_run_schema_rejects_partial_or_malformed_appearance_and_accepts_legacy(self):
        self.assertTrue(_run_agents_ok({"Agent": {"used": 0, "total": 0}}))
        good = {"used": 1, "total": 2, "roleValue": "Designer", "roleColor": "rgb(1,2,3)",
                "roleConfig": {"role": "Dynamic", "roleValue": "{{text_1_out}}", "roleColor": "{{color_1_out}}"},
                "roleResolvedAt": 1234567890123.5}
        self.assertTrue(_run_agents_ok({"Agent": good}))
        for field in ("roleValue", "roleColor", "roleConfig", "roleResolvedAt"):
            item = {key: value for key, value in good.items() if key != field}
            self.assertFalse(_run_agents_ok({"Agent": item}))
        for field, values in (("roleValue", ["", "a" * 51, "{{ref}}"]),
                              ("roleColor", ["red", None]),
                              ("roleResolvedAt", [-1, True, float("nan"), float("inf")]),
                              ("roleConfig", [None, {}, {"role": "Review", "roleValue": "x", "roleColor": "#123456"}])):
            for value in values:
                self.assertFalse(_run_agents_ok({"Agent": {**good, field: value}}))


def boolean_node(value="true", name="Flag", index=1):
    return {"name": name, "type": "boolean", "booleanIndex": index, "value": value}


class IncludeFlagTests(unittest.TestCase):
    def test_boolean_catalog_and_canonical_include_flags(self):
        graph = workflow(boolean_node(), agent("Review"))
        result = role_config(graph, node_name="StableAgent")
        self.assertTrue(result["ok"])
        self.assertEqual(result["booleanOptions"], [
            {"value": "false", "label": "false"}, {"value": "true", "label": "true"},
            {"value": "{{boolean_1_out}}", "label": "{{boolean_1_out}}"}])
        selected = role_config(
            graph,
            {"role": "Review", "includeName": "  {{BOOLEAN_1_OUT}}  ", "includeRole": "true"},
            "StableAgent",
        )
        self.assertTrue(selected["ok"], selected)
        self.assertEqual(selected["config"]["includeName"], "{{boolean_1_out}}")
        self.assertEqual(selected["config"]["includeRole"], "true")
        legacy = role_config(graph, {"role": "Review", "includeName": True, "includeRole": False}, "StableAgent")
        self.assertTrue(legacy["ok"], legacy)
        self.assertEqual(legacy["config"]["includeName"], "true")
        self.assertEqual(legacy["config"]["includeRole"], "false")

    def test_invalid_include_flags_fail_role_config_and_schema(self):
        graph = workflow(boolean_node(), agent("Review"))
        invalid = [None, 0, 1, [], {}, "", " \n", "TRUE", "False", "yes",
                   "{{text_1_out}}", "{{evaluate_1_out}}", "{{boolean_0_out}}",
                   "{{boolean_2_out}}", "prefix {{boolean_1_out}}"]
        for field in ("includeName", "includeRole"):
            for value in invalid:
                with self.subTest(field=field, value=value):
                    config = {"role": "Review", field: value}
                    self.assertFalse(role_config(graph, config, "StableAgent")["ok"])
                    node = agent("Review", **{field: value})
                    self.assertTrue(validate_workflow(workflow(boolean_node(), node), refs=False))

    def test_custom_runtime_boolean_refs_compose_prefixes(self):
        node = agent("Custom", includeName="{{boolean_1_out}}", includeRole="{{boolean_1_out}}")
        graph = workflow(boolean_node(), node)
        LlmNodeExecutor().bind_inputs(node, {"workflow": graph}, {"boolean_1_out": "true"})
        self.assertEqual(
            node["preamble"],
            "Your name is StableAgent.\nYou are an agent of type Designer.\nDo the task.",
        )
        node = agent("Custom", includeName="{{boolean_1_out}}", includeRole="{{boolean_1_out}}")
        LlmNodeExecutor().bind_inputs(node, {"workflow": graph}, {"boolean_1_out": "false"})
        self.assertEqual(node["preamble"], "Do the task.")

    def test_preset_runtime_boolean_refs_prepend_without_doubling_static_prefixes(self):
        node = agent(
            "Review",
            includeName="{{boolean_1_out}}",
            includeRole="false",
            preamble="Existing body.",
        )
        graph = workflow(boolean_node(), node)
        LlmNodeExecutor().bind_inputs(node, {"workflow": graph}, {"boolean_1_out": "true"})
        self.assertEqual(node["preamble"], "Your name is StableAgent.\nExisting body.")
        static = agent("Review", includeName=True, includeRole=False, preamble="Your name is StableAgent.\nExisting body.")
        LlmNodeExecutor().bind_inputs(static, {"workflow": workflow(static)}, {})
        self.assertEqual(static["preamble"], "Your name is StableAgent.\nExisting body.")


if __name__ == "__main__":
    unittest.main()
