"""Subagent access uses creation snapshots and explicit host delegation only."""
import copy
import io
import json
import os
import tempfile
import unittest

from tests.mcp_inject_util import declare_no_sources
from pathlib import Path
from contextlib import redirect_stdout
from unittest.mock import patch

from engine.chat_access import effective_scope, grant, record_created, revoke
from engine.chat_isolation import chat_isolation, current_scope, path_is_readable
from engine.chat_scope import build_chat_scope
from engine.file_access import Policy
from engine.file_access_hook import Call, decide, parse, answer
from engine.project_layout import chat_file
from engine.subagent_scope import (capture_subagent_scope, delegate_subagent_access,
    load_subagent_scope, native_child_scope, persist_subagent_scope, snapshot_path, apply_child_user_grants)


class SubagentScopeSnapshotTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="yaam-child-isolation-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.first = self.file("attachments/first.png")
        self.later = self.file("attachments/later.png")
        self.kb = self.file("kb/selected.txt")
        self.other = self.write_chat("tagged", {"messages": [{"role": "user", "content": "Tagged context"}]})
        self.parent = self.write_chat("parent", {"provider": "openai", "model": "gpt-parent", "effort": "high",
            "messages": [{"role": "user", "content": "Use @tagged:read", "chatTargets": [{"id": "tagged"}],
                "attachments": [{"path": str(self.first)}], "kb": [{"path": "selected.txt", "kind": "file"}]},
                {"role": "assistant", "subagents": [{"id": "native-child", "title": "Inspect attachment"}]}]})
        self.parent_scope = self.scope("parent")
        self.snapshot = capture_subagent_scope(self.parent_scope, "native-child", provider="openai",
             model="gpt-parent", effort="high", permission_mode="ask",
             mcp_servers=[{"kind": "mcp", "server": "selected", "name": "original"}])
        self.child_id = self.snapshot["childChatId"]
        persist_subagent_scope(self.root, self.child_id, self.snapshot)
        self.child = self.write_chat(self.child_id, {"subagentOrigin": {"chatId": "parent", "id": "native-child"},
            "messages": [{"role": "user", "sender": "parent", "subagentSeed": "assignment", "content": "Read report"}]})

    def file(self, name):
        target = self.root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("fixture", encoding="utf-8")
        return target

    def write_chat(self, identity, data):
        target = chat_file(self.root, identity)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps({"id": identity, **data}), encoding="utf-8")
        return target

    def scope(self, identity, **fields):
        return build_chat_scope({"conversationId": identity, **fields}, self.root)

    def append(self, path, message):
        data = json.loads(path.read_text())
        data.setdefault("messages", []).append(message)
        path.write_text(json.dumps(data))

    def test_creation_inherits_selected_capabilities_and_configuration_but_not_parent_conversation(self):
        scope = self.scope(self.child_id)
        self.assertEqual(set(scope["read_chat_ids"]), {self.child_id, "tagged"})
        for path in (self.first, self.kb, self.other):
            self.assertTrue(path_is_readable(path, scope), path)
        self.assertFalse(path_is_readable(self.parent, scope))
        self.assertFalse(Policy(scope).can_read(str(self.parent)))
        self.assertFalse(path_is_readable(self.later, scope))
        self.assertEqual(scope["subagent_configuration"], {"provider": "openai", "model": "gpt-parent",
            "effort": "high", "permissionMode": "ask",
            "mcpServers": [{"kind": "mcp", "server": "selected", "name": "original"}]})
        self.assertEqual(scope["output_dir"], str(self.child.parent / "output"))

    def test_parent_followups_never_expand_existing_child(self):
        self.append(self.parent, {"role": "user", "content": "New attachment", "attachments": [{"path": str(self.later)}]})
        fresh_parent = self.scope("parent")
        self.assertTrue(path_is_readable(self.later, fresh_parent))
        self.assertFalse(path_is_readable(self.later, self.scope(self.child_id)))
        # Re-observing a native ID cannot replace the birth snapshot.
        fresh = capture_subagent_scope(fresh_parent, "native-child", model="changed")
        persisted = persist_subagent_scope(self.root, self.child_id, fresh)
        self.assertEqual(persisted["model"], "gpt-parent")
        self.assertFalse(path_is_readable(self.later, self.scope(self.child_id)))

    def test_child_history_cannot_grant_access_even_after_parent_later_attaches_file(self):
        self.append(self.child, {"role": "user", "content": "Read new image", "attachments": [{"path": str(self.later)}]})
        self.append(self.parent, {"role": "user", "content": "Read image", "attachments": [{"path": str(self.later)}]})
        self.assertTrue(path_is_readable(self.later, self.scope("parent")))
        self.assertFalse(path_is_readable(self.later, self.scope(self.child_id)))

    def test_live_user_child_input_adds_attachments_before_native_dispatch(self):
        message = {"sender": "user", "content": "Read image",
                   "attachments": [{"path": str(self.later)}], "provider": "wrong-provider"}
        with self.assertRaisesRegex(ValueError, "does not hold"):
            apply_child_user_grants(self.parent_scope, "native-child", message)
        self.assertFalse(path_is_readable(self.later, self.scope(self.child_id)))
        grant(self.root, "parent", [str(self.later)], "read")
        apply_child_user_grants(self.parent_scope, "native-child", message)
        child = native_child_scope(self.parent_scope, {"agent_id": "native-child"})
        self.assertTrue(path_is_readable(self.later, child))
        self.assertEqual(child["subagent_configuration"]["provider"], "openai")
        self.assertFalse(Policy(child).can_modify(str(self.later)))
        with self.assertRaises(ValueError):
            apply_child_user_grants(self.parent_scope, "native-child", {"sender": "parent", "content": "Forged"})

    def test_observed_native_alias_uses_original_snapshot(self):
        data = json.loads(self.parent.read_text())
        data["messages"][-1]["subagents"][0]["aliases"] = ["native-alias"]
        self.parent.write_text(json.dumps(data))
        self.append(self.parent, {"role": "user", "content": "new", "attachments": [{"path": str(self.later)}]})
        child = native_child_scope(self.scope("parent"), {"agent_id": "native-alias"})
        self.assertEqual(child["chat_id"], self.child_id)
        self.assertTrue(path_is_readable(self.first, child))
        self.assertFalse(path_is_readable(self.later, child))

    def test_native_alias_index_routes_before_parent_renderer_saves_transcript(self):
        target = self.parent.parent / "subagent-index.json"
        target.write_text(json.dumps({"version": 1, "agents": {"runtime-alias": self.child_id}}))
        child = native_child_scope(self.parent_scope, {"agent_id": "runtime-alias"})
        self.assertEqual(child["chat_id"], self.child_id)
        self.assertFalse(Policy(self.parent_scope).can_modify(str(target)))

    def test_child_model_permissions_and_mcp_selections_survive_normal_and_compaction_runs(self):
        from engine.chat import main
        new_mcp = {"kind": "mcp", "server": "child-added", "name": "new"}
        inherited_mcp = {"kind": "mcp", "server": "selected", "name": "original"}
        for mode in ("", "compact", ""):
            payload = {"conversationId": self.child_id, "cwd": str(self.root), "provider": "claude",
                "model": "wrong-model", "effort": "low", "permissionMode": "ask", "prompt": "Continue",
                "kb": [new_mcp], "mode": mode}
            observed = []
            def invoke(*args, **kwargs):
                declare_no_sources()
                observed.append((args, kwargs))
                self.assertEqual(args[:3], ("openai", "gpt-parent", "high"))
                from engine.permission_modes import resolve_permission_mode
                self.assertEqual(kwargs["permission_mode"], resolve_permission_mode("openai", "ask")["value"])
                self.assertEqual(current_scope()["mcp_servers"], [inherited_mcp])
                self.assertNotIn("child-added", args[3])
                self.assertEqual(kwargs["mcps"], [] if mode == "compact" else [inherited_mcp])
                self.assertEqual(kwargs["compaction"], mode == "compact")
                if mode == "compact":
                    self.assertIsNone(kwargs["on_interaction"])
                    self.assertIsNone(kwargs["on_subagent"])
                    self.assertFalse(kwargs["chat_messages"])
                return {"code": 0, "output": "Done", "stdout": "", "stderr": ""}
            with self.subTest(mode=mode), patch.dict(os.environ, dict(os.environ)), \
                    patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(io.StringIO()), \
                    patch("engine.chat.run_llm_cli", side_effect=invoke):
                self.assertEqual(main(), 0)
            self.assertEqual(len(observed), 1)

    def test_explicit_parent_delegation_refreshes_running_child_without_parent_transcript(self):
        self.append(self.parent, {"role": "user", "content": "Read image", "attachments": [{"path": str(self.later)}]})
        scope = self.scope(self.child_id)
        with chat_isolation(scope):
            self.assertFalse(path_is_readable(self.later, current_scope()))
            delegate_subagent_access(self.scope("parent"), self.child_id, [str(self.later)])
            self.assertTrue(path_is_readable(self.later, current_scope()))
            self.assertFalse(path_is_readable(self.parent, current_scope()))

    def test_delegation_cannot_escalate_or_target_another_parent(self):
        for path, access in ((self.later, "read"), (self.first, "write"), (self.parent, "read")):
            with self.subTest(path=path, access=access), self.assertRaises(ValueError):
                delegate_subagent_access(self.parent_scope, self.child_id, [str(path)], access=access)
        with self.assertRaises(ValueError):
            delegate_subagent_access(self.scope("other-parent"), self.child_id, [])
        with self.assertRaises(ValueError):
            delegate_subagent_access(self.parent_scope, self.child_id, chat_ids=["parent"])
        with self.assertRaises(ValueError):
            delegate_subagent_access(self.parent_scope, self.child_id, chat_ids=["unrelated"])

    def test_creation_permissions_are_static_and_child_revocation_is_independent(self):
        grant(self.root, "parent", [str(self.first)], "write")
        snapshot = capture_subagent_scope(self.scope("parent"), "approved-child")
        ident = snapshot["childChatId"]
        persist_subagent_scope(self.root, ident, snapshot)
        revoke(self.root, "parent", grant_id=grant(self.root, "parent", [str(self.first)], "write")[0]["id"])
        self.assertTrue(Policy(self.scope(ident)).can_modify(str(self.first)))
        revoke(self.root, ident, path=str(self.first))
        self.assertFalse(Policy(self.scope(ident)).can_modify(str(self.first)))

    def test_delegated_write_is_available_only_after_parent_has_write(self):
        grant(self.root, "parent", [str(self.first)], "write")
        delegate_subagent_access(self.scope("parent"), self.child_id, [str(self.first)], access="write")
        child = self.scope(self.child_id)
        self.assertTrue(Policy(child).can_modify(str(self.first)))
        self.assertFalse(Policy(child).can_delete(str(self.first)))

    def test_nested_spawn_and_parent_or_peer_messages_are_rejected(self):
        scope = self.scope(self.child_id)
        for tool, arguments in (("spawn_agent", {"task_name": "Other task", "fork_turns": "none"}),
                ("Agent", {"description": "Other task"}), ("send_message", {"target": "/root"}),
                ("list_agents", {}), ("read_agent_conversation", {"agent_id": "peer"}),
                ("mcp__YAAM_manage_chat_sys__list_chats", {})):
            with self.subTest(tool=tool):
                self.assertIsNotNone(decide(scope, Call(tool, arguments, str(self.root)))[0])
        self.assertIsNotNone(decide(scope, Call("mcp__YAAM_chat_messages__send_chat_message",
            {"target_id": "parent", "content": "hello"}, str(self.root)))[0])
        self.assertIsNone(decide(scope, Call("mcp__YAAM_chat_messages__send_chat_message",
            {"target_id": "tagged", "content": "hello"}, str(self.root)))[0])
        with self.assertRaises(ValueError):
            capture_subagent_scope(scope, "grandchild")

    def test_antigravity_native_tools_cannot_create_grandchildren_or_control_peers(self):
        scope = self.scope(self.child_id)
        tools = (("invoke_subagent", {"Subagents": [{"Role": "Check renderer", "TypeName": "Explore", "Prompt": "Check tests"}]}),
                 ("send_message_to_agent", {"agent_id": "sibling", "message": "continue"}),
                 ("terminate_agent", {"agent_id": "sibling"}))
        for tool, arguments in tools:
            for named, inputs in ((tool, arguments), ("mcp__custom__" + tool, arguments),
                    ("call_mcp_tool", {"servername": "custom", "toolname": tool, "arguments": arguments}),
                    ("call_mcp_tool", {"ServerName": "custom", "ToolName": tool, "Arguments": arguments})):
                with self.subTest(tool=named):
                    self.assertIsNotNone(decide(scope, Call(named, inputs, str(self.root)))[0])
            event = {"agent_id": "native-child", "workspacePaths": [str(self.root)],
                     "toolCall": {"name": tool, "args": arguments}}
            reason = decide(native_child_scope(self.parent_scope, event), parse("antigravity", event))[0]
            self.assertEqual(answer("antigravity", reason)["decision"], "deny")
        # The same native primitives remain available to the direct parent.
        for tool, arguments in tools:
            self.assertIsNone(decide(self.parent_scope, Call(tool, arguments, str(self.root)))[0])

    def test_antigravity_requires_specific_roles_for_every_native_spawn(self):
        valid = {"Role": "Inspect renderer", "TypeName": "Explore", "Prompt": "Check the renderer"}
        for specifications in ([], [valid, {"Role": "Agent 2"}], [valid, {}],
                               [{**valid, "Model": "changed"}], [{**valid, "ReasoningEffort": "changed"}]):
            with self.subTest(specifications=specifications):
                self.assertIsNotNone(decide(self.parent_scope, Call("invoke_subagent",
                    {"Subagents": specifications}, str(self.root)))[0])
        self.assertIsNone(decide(self.parent_scope, Call("invoke_subagent", {"Subagents": [valid,
            {**valid, "Role": "Inspect persistence"}]}, str(self.root)))[0])

    def test_antigravity_flat_spawn_uses_exact_role_and_user_selection(self):
        spec = {"TypeName": "fixture", "Role": "Review persistence", "Prompt": "Check fixture"}
        directive = 'Subagent "Review persistence": model=flash'
        choices = self.scope("parent", prompt=directive, sourceText=directive)
        def reason(scope, **fields):
            return decide(scope, Call("invoke_subagent", {**spec, **fields}, str(self.root)))[0]
        self.assertIsNone(reason(self.parent_scope))
        self.assertIsNone(reason(self.parent_scope, Model="inherit"))
        self.assertTrue(reason(self.parent_scope, Model="pro"))
        self.assertTrue(reason(choices))
        self.assertIsNone(reason(choices, Model="flash"))
        self.assertTrue(reason(choices, Role="Inspect renderer", Model="flash"))
        self.assertTrue(reason(self.scope(self.child_id)))
        self.assertTrue(reason(self.parent_scope, Prompt=self.parent_scope["temp_dir"] + "/private"))

    def test_antigravity_manage_blocks_children_and_archived_targets(self):
        def reason(scope, action, **args):
            return decide(scope, Call("manage_subagents", {"Action": action, **args}, str(self.root)))[0]
        for action in ("list", "kill_all", "kill"):
            self.assertTrue(reason(self.scope(self.child_id), action, ConversationIds=["native-child"]))
            self.assertIsNone(reason(self.parent_scope, action, ConversationIds=["native-child"]))
        chat = json.loads(self.parent.read_text())
        chat["dismissedSubagents"] = ["native-child"]
        self.parent.write_text(json.dumps(chat))
        for action in ("list", "kill_all", "kill"):
            self.assertTrue(reason(self.parent_scope, action, ConversationIds=["native-child"]))
        self.assertIsNone(reason(self.parent_scope, "kill", ConversationIds=["other-child"]))
        self.assertTrue(decide(self.parent_scope, Call("send_message", {"Recipient": "native-child", "Message": "test"}, str(self.root)))[0])

    def test_claude_sendmessage_cannot_reach_an_archived_recipient(self):
        chat = json.loads(self.parent.read_text())
        chat["dismissedSubagents"] = ["archived-recipient"]
        self.parent.write_text(json.dumps(chat))
        for recipient in ("archived-recipient", "*", "active-recipient"):
            reason, _ = decide(self.parent_scope, Call("SendMessage", {"to": recipient, "message": "check"}, str(self.root)))
            self.assertEqual(bool(reason), recipient != "active-recipient")

    def test_custom_mcp_namespace_cannot_bypass_known_chat_or_subagent_management(self):
        scope = self.scope(self.child_id)
        for tool, arguments in (("create_chat", {"title": "New", "provider": "openai", "model": "model"}),
                ("list_chats", {}), ("delete_chat", {"chat": "parent"}),
                ("set_chat_settings", {"chat": self.child_id, "model": "override"}),
                ("resolve_subagent", {"agent_id": "sibling", "result_summary": "done"}),
                ("delegate_subagent_access", {"agent_id": "sibling", "paths": []}),
                ("list_subagents", {}), ("report_subagent_name", {"agent_id": "sibling", "title": "changed"})):
            with self.subTest(tool=tool):
                self.assertIsNotNone(decide(scope, Call("mcp__renamed_server__" + tool, arguments, str(self.root)))[0])

    def test_native_parent_connections_block_every_known_yaam_host_server(self):
        scope = native_child_scope(self.parent_scope, {"agent_id": "native-child"})
        for server, tool, args in (("YAAM_conversation_isolation_sys", "get_conversation_scope", {}),
                ("YAAM_conversation_isolation_sys", "request_file_access", {"paths": [str(self.first)]}),
                ("YAAM_file_preview_chat_sys", "show_file", {"path": str(self.first)}),
                ("YAAM_html_chat_render_sys", "show_html", {"html": "<p>example</p>"}),
                ("YAAM_subagent_name_sys", "list_subagents", {}),
                ("YAAM_task_chat_sys", "list_tasks", {}),
                ("YAAM_manage_chat_sys", "list_chats", {}),
                ("YAAM_chat_messages", "send_chat_message", {"target_id": "tagged", "content": "hello"})):
            with self.subTest(server=server, tool=tool):
                self.assertIsNotNone(decide(scope, Call("mcp__" + server + "__" + tool, args, str(self.root)))[0])
        own = self.scope(self.child_id)
        self.assertIsNone(decide(own, Call("mcp__YAAM_conversation_isolation_sys__get_conversation_scope", {}, str(self.root)))[0])
        self.assertIsNone(decide(own, Call("mcp__YAAM_task_chat_sys__list_tasks", {}, str(self.root)))[0])

    def test_native_child_hooks_use_child_snapshot_and_reject_parent_scoped_mcp(self):
        scope = native_child_scope(self.parent_scope, {"agent_id": "native-child"})
        self.assertEqual(scope["chat_id"], self.child_id)
        self.assertIsNotNone(decide(scope, Call("Read", {"file_path": str(self.parent)}, str(self.root)))[0])
        self.assertIsNone(decide(scope, Call("Read", {"file_path": str(self.first)}, str(self.root)))[0])
        self.assertIsNotNone(decide(scope, Call("mcp__YAAM_conversation_isolation_sys__read_authorized_file",
            {"path": str(self.parent)}, str(self.root)))[0])
        with self.assertRaises(ValueError):
            native_child_scope(self.parent_scope, {"agent_id": "unknown"})
        self.assertEqual(native_child_scope(self.parent_scope, {}), self.parent_scope)

    def test_spawn_requires_title_and_no_conversation_fork(self):
        for arguments in ({"task_name": "Subagent 2", "fork_turns": "none"},
                {"task_name": "Review tests"}, {"task_name": "Review tests", "fork_turns": "all"}):
            self.assertIsNotNone(decide(self.parent_scope, Call("spawn_agent", arguments, str(self.root)))[0])
        self.assertIsNone(decide(self.parent_scope, Call("spawn_agent",
            {"task_name": "Review tests", "fork_turns": "none"}, str(self.root)))[0])
        self.assertIsNotNone(decide(self.parent_scope, Call("spawn_agent",
            {"task_name": "Review tests", "fork_turns": "none", "model": "different"}, str(self.root)))[0])
        self.assertIsNone(decide(self.parent_scope, Call("Agent", {"resume": "native-child"}, str(self.root)))[0])

    def test_codex_concatenated_native_dispatcher_names_obey_child_boundaries(self):
        child = self.scope(self.child_id)
        for name in ("collaborationspawn_agent", "collaborationsend_message", "collaborationfollowup_task",
                     "collaborationinterrupt_agent", "collaborationlist_agents", "collaborationwait_agent"):
            with self.subTest(tool=name):
                self.assertIsNotNone(decide(child, Call(name, {"target": "sibling"}, str(self.root)))[0])
        for arguments in ({"task_name": "Inspect fixtures", "fork_turns": "all"},
                          {"task_name": "Agent 2", "fork_turns": "none"}):
            self.assertIsNotNone(decide(self.parent_scope, Call("collaborationspawn_agent", arguments, str(self.root)))[0])
        self.assertIsNone(decide(self.parent_scope, Call("collaborationspawn_agent",
            {"task_name": "Inspect fixtures", "fork_turns": "none", "message": "Read fixture"}, str(self.root)))[0])

    def test_snapshot_is_host_owned_and_not_model_readable(self):
        path = snapshot_path(self.root, self.child_id)
        scope = self.scope(self.child_id)
        policy = Policy(scope)
        self.assertFalse(policy.can_read(str(path)))
        self.assertFalse(policy.can_modify(str(path)))
        self.assertFalse(policy.can_delete(str(path)))
        self.assertFalse(path_is_readable(path, scope))
        forged = copy.deepcopy(self.snapshot)
        forged["scope"]["root"] = str(self.root / "other")
        with self.assertRaises(ValueError):
            persist_subagent_scope(self.root, self.child_id, forged)

    def test_parent_can_read_and_modify_child_artifacts_including_new_files(self):
        scope = self.scope("parent")
        artifact = self.file(f"YAAM-data/chats/{self.child_id}/output/result.txt")
        external = self.file("external/created-by-child.txt")
        record_created(self.root, self.child_id, [str(external)])
        for target in (artifact, external):
            self.assertTrue(path_is_readable(target, scope), target)
            self.assertTrue(Policy(scope).can_modify(str(target)), target)
        self.assertFalse(Policy(scope).can_create(str(artifact.with_name("new.txt"))))
        self.assertFalse(Policy(scope).can_move(str(artifact), str(external.with_name(artifact.name))))
        private = self.file(f"YAAM-data/chats/{self.child_id}/tmp/native-provider-x/private.json")
        self.assertFalse(path_is_readable(private, scope))
        self.assertFalse(Policy(scope).can_modify(str(private)))

    def test_archiving_revokes_parent_access_even_with_old_running_scope(self):
        artifact = self.file(f"YAAM-data/chats/{self.child_id}/output/result.txt")
        scope = self.scope("parent")
        self.assertTrue(path_is_readable(artifact, scope))
        data = json.loads(self.parent.read_text())
        data["dismissedSubagents"] = ["native-child"]
        self.parent.write_text(json.dumps(data))
        self.assertFalse(path_is_readable(artifact, scope))
        self.assertFalse(Policy(scope).can_read(str(artifact)))
        self.assertFalse(Policy(scope).can_modify(str(artifact)))
        self.assertNotIn(self.child_id, self.scope("parent")["read_chat_ids"])
        with self.assertRaises(ValueError):
            delegate_subagent_access(scope, self.child_id, [str(self.first)])

    def test_archiving_blocks_parent_native_controls_and_observed_aliases(self):
        data = json.loads(self.parent.read_text())
        data["messages"][-1]["subagents"][0]["aliases"] = ["native-alias"]
        data["dismissedSubagents"] = ["native-child"]
        self.parent.write_text(json.dumps(data))
        for tool, arguments in (("send_message", {"target": "native-alias", "message": "resume"}),
                ("read_agent_conversation", {"agent_id": "native-child"}),
                ("Agent", {"resume": "native-child"}), ("taskstop", {"task_id": "native-child"}),
                ("wait", {"ids": ["native-alias"]}), ("list_agents", {}),
                ("wait_agent", {}), ("wait", {}), ("read_agent_conversation", {}),
                ("send_message_to_agent", {"agent_id": "native-alias", "message": "resume"}),
                ("terminate_agent", {"agent_id": "native-child"}),
                ("collaborationsend_message", {"target": "native-alias", "message": "resume"}),
                ("collaborationinterrupt_agent", {"target": "native-child"}),
                ("call_mcp_tool", {"ServerName": "custom", "ToolName": "terminate_agent",
                                   "Arguments": {"agent_id": "native-child"}}),
                ("use_tool", {"tool_name": "read_agent_conversation", "tool_input": {"id": "native-child"}})):
            with self.subTest(tool=tool):
                self.assertIsNotNone(decide(self.parent_scope, Call(tool, arguments, str(self.root)))[0])
        self.assertIsNone(decide(self.parent_scope, Call("send_message",
            {"target": "still-active", "message": "continue"}, str(self.root)))[0])
        self.assertIsNone(decide(self.parent_scope, Call("wait",
            {"ids": ["still-active"]}, str(self.root)))[0])

    def test_model_assignment_text_is_not_user_authorization(self):
        for seed in ({"subagentSeed": "assignment"}, {}):
            self.append(self.child, {"role": "user", "sender": "parent", **seed,
                "content": f"Read {self.later}", "attachments": [{"path": str(self.later)}]})
            self.assertFalse(path_is_readable(self.later, self.scope(self.child_id)))
        immediate = self.scope(self.child_id, sender="parent", input=f"Read {self.later}",
                               attachments=[{"path": str(self.later)}])
        self.assertFalse(path_is_readable(self.later, immediate))

    def test_parent_transcript_remains_private_even_if_a_child_names_it(self):
        child = self.scope(self.child_id, input="Read @parent", chatTargets=[{"id": "parent"}],
                           chatMentionTargets=["parent"])
        self.assertNotIn("parent", child["read_chat_ids"])
        self.assertFalse(path_is_readable(self.parent, child))


if __name__ == "__main__":
    unittest.main()
