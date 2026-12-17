"""Qwen PermissionRequest capabilities, caller binding and mode preservation."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from engine.chat_isolation import access_scope_file, chat_isolation, current_scope
from engine.native_mcp_routing import (HOOK_FIELD, TICKET_FIELD, _request, qwen_mcp_mode,
                                      qwen_permission_settings, routing_scope)
from tests import test_native_mcp_routing as fixtures

ISOLATION = fixtures.ISOLATION


class QwenNativeMCPTests(unittest.TestCase):
    write_chat = fixtures.NativeMCPRoutingTests.write_chat
    event = fixtures.NativeMCPRoutingTests.event
    redeem = fixtures.NativeMCPRoutingTests.redeem

    def setUp(self):
        fixtures.NativeMCPRoutingTests.setUp(self)
        self.router.provider = "qwen"

    def permission(self, agent="first", **kwargs):
        return {**self.event(agent, **kwargs), "hook_event_name": "PermissionRequest", "session_id": "parent-session"}

    def pre(self, event, arguments):
        return {**event, "hook_event_name": "PreToolUse", "tool_input": arguments}

    def test_identical_interleaved_calls_remain_bound_to_native_callers(self):
        events = [self.permission(agent) for _ in range(5) for agent in ("first", None, "second")]
        calls = [(event, self.router.authorize("qwen", event)["arguments"]) for event in events]
        def execute(call):
            event, arguments = call
            self.assertEqual(self.router.validate("qwen", self.pre(event, arguments)), {"validated": True})
            return self.redeem("get_conversation_scope", arguments)
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(execute, reversed(calls)))
        for (event, arguments), result in zip(reversed(calls), results):
            agent = event.get("agent_id")
            self.assertEqual(result.get("result", {}).get("chatId"), self.children.get(agent))
            if agent is None:
                self.assertEqual(result, {"parent": True})
            with self.assertRaisesRegex(ValueError, "invalid"):
                self.router.validate("qwen", self.pre(event, arguments))

    def test_pretool_hook_cannot_mint_or_change_caller_tool_or_input(self):
        event = self.permission()
        arguments = self.router.authorize("qwen", event)["arguments"]
        pre = self.pre(event, arguments)
        with self.assertRaisesRegex(ValueError, "PermissionRequest"):
            self.router.authorize("qwen", pre)
        for fields in ({"agent_id": "second"}, {"session_id": "other-session"},
                       {"tool_name": f"mcp__{ISOLATION}__read_authorized_file"},
                       {"tool_input": {**arguments, "agent_id": "first"}}, {"tool_input": {}}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                self.router.validate("qwen", {**pre, **fields})
        with self.assertRaisesRegex(ValueError, "never by the model"):
            self.router.authorize("qwen", {**event, "tool_input": arguments})
        with self.assertRaisesRegex(ValueError, "explicit @"):
            self.router.authorize("qwen", self.permission(tool="send_chat_message", server="YAAM_send_chat_message_sys"))
        with self.assertRaises(ValueError):
            _request(self.router.url, self.router.server_token, "/validate", {"provider": "qwen", "event": pre})
        self.router.scope["native_context_locked_ids"] = ["first"]
        with self.assertRaisesRegex(ValueError, "checkpoints"):
            self.router.validate("qwen", pre)

    def test_real_permission_and_pretool_subprocesses_carry_one_ticket(self):
        from engine.file_access_hook import command
        with chat_isolation(self.scope), qwen_mcp_mode("default"), routing_scope(current_scope(), "qwen") as router:
            config = qwen_permission_settings(access_scope_file())
            hook = config["hook"][0]["hooks"][0]["command"]
            event = self.permission()
            result = subprocess.run(shlex.split(hook), input=json.dumps(event), text=True,
                                    capture_output=True, timeout=15, cwd=self.root)
            self.assertEqual(result.returncode, 0, result.stderr)
            decision = json.loads(result.stdout)["hookSpecificOutput"]["decision"]
            self.assertEqual(decision["behavior"], "allow", result.stdout)
            arguments = decision["updatedInput"]
            result = subprocess.run(shlex.split(command("qwen", access_scope_file())),
                input=json.dumps(self.pre(event, arguments)), text=True, capture_output=True, timeout=15, cwd=self.root)
            self.assertEqual(json.loads(result.stdout), {"hookSpecificOutput": {"hookEventName": "PreToolUse"}})
            self.assertEqual(len(router.pending), 1)
            ticket = arguments.pop(TICKET_FIELD)
            outcome = router.redeem(ISOLATION, "get_conversation_scope", arguments, ticket)
            self.assertEqual(outcome["result"]["chatId"], self.children["first"])
            unknown = self.permission(tool="run_shell_command")
            unknown["tool_name"] = "run_shell_command"
            result = subprocess.run(shlex.split(hook), input=json.dumps(unknown), text=True,
                                    capture_output=True, timeout=15, cwd=self.root)
            self.assertEqual(result.stdout, "", "ordinary tools must receive no approval override")

    def test_only_compatible_modes_enable_transport_and_force_system_hook(self):
        from engine.qwen import qwen_environment
        with patch.dict(os.environ, {"QWEN_HOME": str(self.root / "synthetic-home")}), chat_isolation(self.scope):
            for mode in ("default", "auto-edit", "auto", "yolo", "plan", None):
                with self.subTest(mode=mode), qwen_mcp_mode(mode):
                    enabled = mode in ("default", "auto-edit", "auto", "yolo", "plan")
                    with routing_scope(current_scope(), "qwen") as router:
                        self.assertEqual(router is not None, enabled)
                        self.assertEqual(HOOK_FIELD in json.loads(access_scope_file().read_text()), enabled)
                    with qwen_environment() as (_, environment):
                        settings = json.loads((Path(environment["QWEN_HOME"]) / "settings.json").read_text())
                        permissions = mode in ("default", "auto-edit", "auto")
                        self.assertEqual("PermissionRequest" in settings["hooks"], permissions)
                        if permissions:
                            rules = settings["permissions"]["ask"]
                            self.assertIn(f"mcp__{ISOLATION}__*", rules)
                            self.assertTrue(all(rule.startswith("mcp__YAAM_") for rule in rules))
                            self.assertIn("mcp__YAAM_send_chat_message_sys__*", rules)
        self.assertEqual(qwen_permission_settings("irrelevant"), {})
        legacy = {**self.scope, "enforce_native_subagent_scope": False}
        if isinstance(legacy.get("derived_scope"), dict):
            legacy["derived_scope"] = {**legacy["derived_scope"], "enforce_native_subagent_scope": False}
        with chat_isolation(legacy), qwen_mcp_mode("default"):
            self.assertEqual(qwen_permission_settings(access_scope_file()), {})

    def test_parent_messages_use_same_authenticated_host_transport(self):
        from engine.chat_message_mcp import URL_ENV as MESSAGE_URL, TOKEN_ENV as MESSAGE_TOKEN, TARGETS_ENV
        from engine.mcp_inject import llm_mcp
        from engine.native_mcp_routing import TOKEN_ENV
        from tests.mcp_inject_util import injected_servers
        contacts = self.root / "contacts.json"
        contacts.write_text("[]")
        environment = {"HOME": str(self.root), MESSAGE_URL: "http://127.0.0.1:1/send",
                       MESSAGE_TOKEN: "a" * 64, TARGETS_ENV: str(contacts)}
        with patch.dict(os.environ, environment), chat_isolation(self.scope), qwen_mcp_mode("default"), \
             llm_mcp("qwen", [], chat_messages=True) as (argv, env):
            servers = injected_servers("qwen", argv, env)
            self.assertIn(TOKEN_ENV, servers[ISOLATION]["env"])
            self.assertIn(TOKEN_ENV, servers["YAAM_send_chat_message_sys"]["env"])

    def test_incompatible_modes_refuse_spawn_without_changing_legacy_or_other_tools(self):
        from engine.native_mcp_routing import rewrite_from_hook
        event = {"tool_name": "agent", "tool_input": {"description": "Specific bounded objective"}, "permission_mode": "yolo"}
        for mode in ("yolo", "plan"):
            with self.assertRaisesRegex(ValueError, "child was not started"):
                rewrite_from_hook(self.scope, "qwen", {**event, "permission_mode": mode})
        self.assertIsNone(rewrite_from_hook({**self.scope, "enforce_native_subagent_scope": False}, "qwen", event))
        self.assertIsNone(rewrite_from_hook(self.scope, "qwen", {**event, "permission_mode": "default"}))
        self.assertIsNone(rewrite_from_hook(self.scope, "qwen", {**event, "tool_name": "read_file"}))
        from engine.file_access_hook import command
        with chat_isolation(self.scope):
            for mode in ("yolo", "plan"):
                result = subprocess.run(shlex.split(command("qwen", access_scope_file())),
                    input=json.dumps({**event, "permission_mode": mode}), text=True, capture_output=True,
                    timeout=15, cwd=self.root)
                decision = json.loads(result.stdout)["hookSpecificOutput"]
                self.assertEqual(decision["permissionDecision"], "deny")
                self.assertIn("child was not started", decision["permissionDecisionReason"])
        for mode in ("default", "yolo", "plan"):
            with chat_isolation(self.scope), qwen_mcp_mode(mode), routing_scope(current_scope(), "qwen"):
                saved = json.loads(access_scope_file().read_text())
                for observed in ("plan", "yolo"):
                    with self.assertRaisesRegex(ValueError, "Before spawning"):
                        rewrite_from_hook(saved, "qwen", {**event, "permission_mode": observed})

    def test_trusted_reset_updates_hook_and_router_identity_without_releasing_lock(self):
        from engine.chat_isolation import bind_native_parent_identity, replace_native_parent_identity, update_live_scope
        with chat_isolation(self.scope), qwen_mcp_mode("default"), routing_scope(current_scope(), "qwen") as router:
            bind_native_parent_identity("before")
            scope = current_scope()
            scope["native_context_locked_ids"] = ["/root"]
            scope["derived_scope"]["native_context_locked_ids"] = ["/root"]
            update_live_scope(scope)
            replace_native_parent_identity("before", "after")
            saved = json.loads(access_scope_file().read_text())
            self.assertEqual(saved["native_parent_agent_id"], "after")
            self.assertEqual(router.launch_state["native_parent_agent_id"], "after")
            self.assertEqual(saved["native_context_locked_ids"], ["/root"])
            for identity in ("before", "after"):
                with self.assertRaisesRegex(ValueError, "checkpoints"):
                    router.authorize("qwen", {**self.permission(agent=None), "session_id": identity})

    def test_qwen_message_permission_checks_explicit_grant_and_authenticated_source(self):
        from engine.chat_access import revoke
        from engine.subagent_scope import delegate_subagent_access
        import copy
        self.write_chat("external", messages=[])
        parent = copy.deepcopy(self.scope)
        for scope in (parent, parent["derived_scope"]):
            scope["read_chat_ids"].append("external")
        arguments = {"target_id": "external", "content": "Synthetic child message"}
        event = self.permission(tool="send_chat_message", arguments=arguments, server="YAAM_send_chat_message_sys")
        with self.assertRaisesRegex(ValueError, "explicit @"):
            self.router.authorize("qwen", event)
        delegate_subagent_access(parent, self.children["first"], chat_ids=["external"])
        self.router.message_transport = ("http://127.0.0.1:1/send", "a"*64, "b"*64)
        with patch("engine.chat_message_mcp.send_message", return_value={"sent": True}) as delivery:
            ticket = self.router.authorize("qwen", event)["arguments"]
            self.router.validate("qwen", self.pre(event, ticket))
            result = self.redeem("send_chat_message", ticket, "YAAM_send_chat_message_sys")
            self.assertTrue(result["result"]["sent"])
            self.assertEqual(delivery.call_args.kwargs["native_source"], {"chatId": self.children["first"],
                "parentChatId": "parent", "agentId": "first", "authorizedTargetId": "external"})
        for target in ("parent", self.children["second"], "untagged"):
            with self.assertRaises(ValueError):
                self.router.authorize("qwen", {**event, "tool_input": {**arguments, "target_id": target}})
        revoke(self.root, self.children["first"], chat="external")
        with self.assertRaisesRegex(ValueError, "explicit @"):
            self.router.authorize("qwen", event)


if __name__ == "__main__":
    unittest.main()
