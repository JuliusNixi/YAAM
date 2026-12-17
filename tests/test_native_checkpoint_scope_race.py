"""A native candidate cannot gain tool access while its scope is being bound."""
import copy
import io
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from engine import file_access_hook, native_child_generations as generations
from engine.native_mcp_routing import NativeMCPRouter
from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope, native_child_scope
from engine.subagent_store import ensure_conversation
from tests.test_file_access import Project


class NativeCheckpointScopeRaceTests(unittest.TestCase):
    def setUp(self):
        self.project = Project(self)
        self.scope = self.project.scope(enforce_native_subagent_scope=True,
            native_parent_agent_id="parent-native")
        self.original = "original-child"
        self.candidate = "11111111-1111-4111-8111-111111111111"
        self.snapshot = self.capture(self.original)
        self.entry = {"logicalId": self.original, "childChatId": self.snapshot["childChatId"],
            "provider": "antigravity", "phase": "pending", "generation": 0,
            "activeNativeId": self.original, "activeIds": [self.original], "retiredIds": [],
            "transaction": {"token": "checkpoint", "nonce": "nonce", "tool": "invoke_subagent",
                "prompt": "EXACT_SUMMARY", "snapshotHash": "host-snapshot", "arguments": {},
                "oldIds": [self.original], "candidateIds": []}}
        self.reset()

    def capture(self, identity):
        snapshot = capture_subagent_scope(self.scope, identity, provider="antigravity")
        persist_subagent_scope(self.scope["root"], snapshot["childChatId"], snapshot)
        ensure_conversation(self.scope, {"id": identity, "title": "Existing child", "input": "Task"}, snapshot)
        return snapshot

    def reset(self):
        generations.update(self.scope, self.original, lambda _: copy.deepcopy(self.entry))

    def bind_during_scope_lookup(self, scope, event):
        # The host observes the native spawn after the first boundary read,
        # immediately before the tool hook looks up the creation snapshot.
        def bind(entry):
            entry["transaction"]["candidateIds"] = [self.candidate]
            return entry
        generations.update(self.scope, self.original, bind)
        return native_child_scope(scope, event)

    def event(self, provider, identity=None):
        target = str(self.project.granted / "a.txt")
        identity = identity or self.candidate
        if provider == "antigravity":
            return {"conversationId": identity, "toolCall": {"name": "view_file", "args": {"AbsolutePath": target}},
                    "workspacePaths": [str(self.project.root)]}
        if provider == "grok":
            return {"agent_id": identity, "toolName": "read_file", "toolInput": {"file_path": target},
                    "cwd": str(self.project.root)}
        return {"agent_id": identity, "tool_name": "Read", "tool_input": {"file_path": target},
                "cwd": str(self.project.root)}

    def call_hook(self, provider, event):
        output = io.StringIO()
        with patch.object(file_access_hook, "load_scope", return_value=self.scope), \
                patch("sys.stdin", io.StringIO(json.dumps(event))), patch("sys.stdout", output):
            self.assertEqual(file_access_hook.main(["--provider", provider, "--scope", "host-scope"]), 0)
        return json.loads(output.getvalue()) if output.getvalue() else None

    def test_file_hooks_recheck_newly_bound_candidate_before_a_granted_read(self):
        for provider in ("antigravity", "claude", "openai", "qwen", "grok"):
            with self.subTest(provider=provider):
                self.reset()
                with patch("engine.subagent_scope.native_child_scope", side_effect=self.bind_during_scope_lookup), \
                        patch.object(file_access_hook, "decide", wraps=file_access_hook.decide) as decide:
                    answer = self.call_hook(provider, self.event(provider))
                self.assertIn("awaiting host commit", json.dumps(answer))
                self.assertIn("deny", json.dumps(answer))
                decide.assert_not_called()

    def test_authenticated_mcp_scope_rechecks_the_same_binding_interleaving(self):
        router = SimpleNamespace(scope=self.scope, live=None, launch_state=None)
        with patch("engine.subagent_scope.native_child_scope", side_effect=self.bind_during_scope_lookup):
            with self.assertRaisesRegex(ValueError, "awaiting host commit"):
                NativeMCPRouter._scope(router, {"agent_id": self.candidate})

    def test_active_generation_and_unrelated_existing_sibling_keep_their_access(self):
        sibling = self.capture("existing-sibling")
        self.assertIsNone(self.call_hook("claude", self.event("claude", sibling["agentId"])))
        def commit(entry):
            entry.update(phase="active", activeNativeId=self.candidate, activeIds=[self.candidate], retiredIds=[self.original])
            entry.pop("transaction")
            return entry
        generations.update(self.scope, self.original, commit)
        self.assertIsNone(self.call_hook("claude", self.event("claude")))
        router = SimpleNamespace(scope=self.scope, live=None, launch_state=None)
        result = NativeMCPRouter._scope(router, {"agent_id": self.candidate})
        self.assertEqual(result["chat_id"], self.snapshot["childChatId"])
        self.assertTrue(result["native_mcp_authenticated"])


if __name__ == "__main__":
    unittest.main()
