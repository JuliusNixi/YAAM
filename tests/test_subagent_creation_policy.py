import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.chat_scope import build_chat_scope
from engine.file_access_hook import Call, subagent_call_boundary
from engine.project_layout import chat_file
from engine.subagent_capabilities import NATIVE_SUBAGENTS, capability, native_configuration_error
from engine.subagent_name_mcp import naming_scope, _bridge_request, TOKEN_ENV, URL_ENV
from engine.subagent_scope import load_subagent_scope
from engine.subagent_store import child_id
from engine.subagents import SubagentHub


class CreationPolicyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.payload = dict(provider="openai", model="parent-model", effort="high",
                            conversationId="parent", sourceText='Subagente "Revisione parser": modello=child-model, effort=low')
        self.scope = build_chat_scope(self.payload, self.root)

    def test_antigravity_prevents_silent_truncation_of_a_native_assignment(self):
        from engine.agy_checkpoint_blocks import SINGLE_BYTES
        scope = build_chat_scope(dict(provider="antigravity", conversationId="parent"), self.root)
        args = dict(TypeName="private", Role="Revisione parser", Model="inherit",
                    Prompt="é" * (SINGLE_BYTES // 2))
        self.assertIsNone(subagent_call_boundary(scope, Call("invoke_subagent", args, str(self.root))))
        self.assertIn("truncates", subagent_call_boundary(scope,
            Call("invoke_subagent", {**args, "Prompt": args["Prompt"] + "é"}, str(self.root))))

    def test_scoped_native_override_requires_current_user_and_exact_assignment(self):
        arguments = dict(message="[YAAM task title] Revisione parser\nControlla il parser.",
                         fork_context=False, model="child-model", reasoning_effort="low")
        def denial(scope, **changes):
            return subagent_call_boundary(scope, Call("multi_agent_v1__spawn_agent", {**arguments, **changes}, str(self.root)))
        self.assertIsNone(denial(self.scope))
        self.assertTrue(denial(self.scope, reasoning_effort="medium"))
        self.assertTrue(denial(self.scope, model=None))
        self.assertTrue(denial(self.scope, message="[YAAM task title] Secondo incarico\nAltro compito"))
        self.assertTrue(denial(build_chat_scope({**self.payload, "sender": "parent"}, self.root)))
        self.assertTrue(denial(build_chat_scope({**self.payload, "sourceText": "Continua"}, self.root)))
        natural = {**self.payload, "sourceText": 'Crea un subagente "Revisione parser" con modello child-model ed effort low.'}
        self.assertIsNone(denial(build_chat_scope(natural, self.root)))

    def test_late_codex_title_binds_only_birthday_settings_and_preserves_grants(self):
        import json
        with naming_scope(scope=self.scope, config=self.payload) as bridge:
            hub = SubagentHub()
            child = hub.ensure("native-child", correlate_spawn=False)
            hub.ensure(child.id, title="Revisione parser", title_source="task")
            linked = child_id(self.scope, child.snapshot())
            snapshot = load_subagent_scope(self.root, linked)
            self.assertEqual((snapshot["model"], snapshot["effort"]), ("child-model", "low"))
            self.assertEqual(json.loads(chat_file(self.root, linked).read_text())["model"], "child-model")
            bridge.report(child.id, "Secondo incarico")
            self.assertEqual(bridge.find(child.id)["selection"]["model"], "child-model")

    def test_managed_creation_uses_host_confirmation_and_user_selected_configuration(self):
        questions = []
        def ask(request):
            questions.append(request)
            return {"decision": "allow"}
        with naming_scope(scope=self.scope, config=self.payload, ask=ask) as bridge, patch.object(
                bridge.managed, "create", return_value={"agentId": "managed-test"}) as start:
            bridge.native_available = True
            with self.assertRaisesRegex(ValueError, "native delegation"):
                bridge.create_managed("Revisione parser", "Controlla.", "Unsupported model")
            start.assert_not_called()
            self.assertFalse(questions)
            bridge.native_available = False
            env = bridge.spec()["env"]
            response = _bridge_request(env[URL_ENV], env[TOKEN_ENV], {"title": "Revisione parser",
                       "prompt": "Controlla.", "reason": "Unsupported model"}, "/create")
            self.assertEqual(response["agentId"], "managed-test")
            self.assertEqual(len(questions), 1)
            self.assertIn("child-model / low", questions[0]["detail"])
            start.assert_called_once_with("Revisione parser", "Controlla.", "child-model", "low")
            bridge.ask = lambda _: {"decision": "deny"}
            with self.assertRaisesRegex(ValueError, "not authorized"):
                bridge.create_managed("Altro incarico", "Controlla.", "Unsupported model")
            self.assertEqual(start.call_count, 1)

    def test_explicit_managed_only_adapter_and_missing_adapter_are_distinct(self):
        with patch.dict(NATIVE_SUBAGENTS, {"claude": False}):
            self.assertEqual(capability("claude")["mode"], "managed")
            with naming_scope(scope=self.scope, config={**self.payload, "provider": "claude"}) as bridge, patch.object(
                    bridge.managed, "create", return_value={"agentId": "managed-test"}) as start:
                bridge.create_managed("Altro incarico", "Controlla.")
                start.assert_called_once_with("Altro incarico", "Controlla.", "parent-model", "high")
        with patch.dict(NATIVE_SUBAGENTS, {"claude": None}):
            self.assertIsNone(capability("claude")["native"])
        self.assertFalse(capability("claude", tools=["mcp__example__Agent"])["available"])
        self.assertTrue(native_configuration_error({"error": {"message": "Subagents not supported at this effort"}}))
        self.assertFalse(native_configuration_error({"error": "User cancelled the task"}))
