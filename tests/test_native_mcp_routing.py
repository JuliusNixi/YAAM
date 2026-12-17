"""Real hook subprocess + shared MCP stdio/HTTP, with temporary chat fixtures."""
import asyncio
import copy
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from engine.chat_access import grant, revoke
from engine.chat_isolation import access_scope_file, chat_isolation, current_scope, update_live_scope
from engine.chat_scope import build_chat_scope
from engine.file_access_hook import Call, decide
from engine.native_mcp_routing import (HOOK_FIELD, NativeMCPRouter, TICKET_FIELD, TOKEN_ENV, URL_ENV,
                                      _request, guard_server, rewrite_from_hook, routing_scope)
from engine.project_layout import chat_file
from engine.subagent_scope import capture_subagent_scope, native_child_scope, persist_subagent_scope

ISOLATION = "YAAM_conversation_isolation_sys"
TASKS = "YAAM_task_chat_sys"


class NativeMCPRoutingTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="yaam-native-mcp-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.file = self.root / "selected.txt"
        self.file.write_text("inherited attachment")
        self.parent = self.write_chat("parent", messages=[{"role": "user", "content": "Read selection",
                     "attachments": [{"path": str(self.file)}]}], tasks=[{"id": "parent-task", "text": "Private parent task"}])
        self.scope = build_chat_scope({"conversationId": "parent"}, self.root)
        self.children = {}
        for agent in ("first", "second"):
            snapshot = capture_subagent_scope(self.scope, agent, provider="openai", model="same", effort="high")
            child = snapshot["childChatId"]
            persist_subagent_scope(self.root, child, snapshot)
            self.write_chat(child, subagentOrigin={"chatId": "parent", "id": agent}, messages=[], tasks=[])
            self.children[agent] = child
        self.router = NativeMCPRouter(self.scope, "openai")
        self.addCleanup(self.router.close)

    def write_chat(self, identity, **fields):
        path = chat_file(self.root, identity)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"id": identity, **fields}))
        return path

    def event(self, agent="first", tool="get_conversation_scope", arguments=None, server=ISOLATION):
        result = {"tool_name": f"mcp__{server}__{tool}", "tool_input": arguments or {}, "cwd": str(self.root)}
        if agent is not None:
            result["agent_id"] = agent
        return result

    def ticket(self, event):
        return self.router.authorize("openai", event)["arguments"]

    def redeem(self, tool, args, server=ISOLATION):
        args = dict(args)
        return self.router.redeem(server, tool, args, args.pop(TICKET_FIELD))

    def test_native_notification_child_is_routed_to_the_parent_notification_bridge(self):
        from engine.notification_mcp import notification_scope, SERVER
        seen = []
        with notification_scope("parent", lambda action, fields: seen.append(fields) or {"shown": True}):
            router = NativeMCPRouter(self.scope, "openai")
            try:
                event = self.event("first", "send_notification", {"body": "Child ready", "actor_chat_id": "second"}, SERVER)
                arguments = router.authorize("openai", event)["arguments"]
                result = router.redeem(SERVER, "send_notification", arguments, arguments.pop(TICKET_FIELD))
                self.assertEqual(result["result"], {"shown": True})
                self.assertEqual(seen[0]["actor_chat_id"], "parent")
                self.assertEqual(seen[0]["actor_project_root"], str(self.root))
            finally:
                router.close()

    def test_native_child_citations_cannot_supply_the_parents_receipt(self):
        from engine.references_mcp import MISSING_CALL, SERVER
        from engine.subagent_name_mcp import NameBridge
        from engine.subagents import SubagentHub, SubagentSession
        names = NameBridge(scope=self.scope)
        self.addCleanup(names.close)
        names.child_references = {}
        self.router.naming = names
        hub = SubagentHub()
        hub.name_bridge = names
        def session_for(agent, answer):
            session = SubagentSession(agent, hub=hub)
            session.creation_snapshot = {"childChatId": self.children[agent]}
            session.terminal_answer = answer
            session.complete_native()
            return session

        args = {"sources": [{"kind": "mcp", "source": "archive/search"}]}
        child = self.ticket(self.event("first", "cite_sources", args, SERVER))
        markers = self.redeem("cite_sources", child, SERVER)["result"]["citations"]
        self.assertIn("archive/search", markers[0])
        answer = "Dato verificato. " + markers[0]
        first = session_for("first", answer)
        self.assertEqual(first.status, "completed")
        self.assertEqual(session_for("second", answer).failure_reason, MISSING_CALL)
        names.clear_result_for(first, new_assignment=True)
        self.assertEqual(session_for("first", answer).failure_reason, MISSING_CALL)
        empty = self.ticket(self.event("second", "cite_sources", {"sources": []}, SERVER))
        self.redeem("cite_sources", empty, SERVER)
        self.assertEqual(session_for("second", "Ciao!").status, "completed")
        parent = self.ticket(self.event(None, "cite_sources", args, SERVER))
        self.assertEqual(self.redeem("cite_sources", parent, SERVER), {"parent": True})

    def test_same_connection_and_same_arguments_keep_parent_and_children_distinct(self):
        inputs = [(agent, self.ticket(self.event(agent))) for agent in ("first", None, "second") for _ in range(8)]
        with ThreadPoolExecutor(max_workers=12) as pool:
            results = list(pool.map(lambda item: self.redeem("get_conversation_scope", item[1]), reversed(inputs)))
        for (agent, _), result in zip(reversed(inputs), results):
            if agent is None:
                self.assertEqual(result, {"parent": True})
            else:
                self.assertEqual(result["result"]["chatId"], self.children[agent])

    def test_ticket_is_single_use_bound_to_server_tool_and_arguments_and_expires(self):
        event = self.event(tool="read_authorized_file", arguments={"path": str(self.file)})
        args = self.ticket(event)
        self.assertEqual(self.redeem("read_authorized_file", args)["result"]["text"], "inherited attachment")
        with self.assertRaisesRegex(ValueError, "invalid"):
            self.redeem("read_authorized_file", args)
        for change in (lambda value: value.update(path=str(self.parent)), lambda value: None):
            args = self.ticket(event)
            change(args)
            with self.assertRaisesRegex(ValueError, "different call"):
                self.redeem("read_authorized_file" if args.get("path") == str(self.parent) else "get_conversation_scope", args)
        args = self.ticket(event)
        with self.assertRaisesRegex(ValueError, "different call"):
            self.redeem("read_authorized_file", args, TASKS)
        args = self.ticket(event)
        with patch("engine.native_mcp_routing.time.monotonic", return_value=1e20), self.assertRaisesRegex(ValueError, "expired"):
            self.redeem("read_authorized_file", args)

    def test_missing_forged_identity_and_cross_endpoint_credentials_fail_closed(self):
        with self.assertRaisesRegex(ValueError, "required"):
            self.router.redeem(ISOLATION, "get_conversation_scope", {}, None)
        with self.assertRaisesRegex(ValueError, "never by the model"):
            self.ticket(self.event(arguments={TICKET_FIELD: "forged"}))
        for agent in ("unknown", [], ""):
            with self.subTest(agent=agent), self.assertRaises(ValueError):
                self.ticket(self.event(agent))
        event = self.event()
        event["agentId"] = "/root"
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            self.ticket(event)
        with self.assertRaises(ValueError):
            _request(self.router.url, self.router.server_token, "/authorize", {"provider": "openai", "event": self.event()})
        with self.assertRaises(ValueError):
            _request(self.router.url, self.router.hook_token, "/redeem", {})

    def test_model_argument_does_not_select_parent_scope(self):
        args = self.ticket(self.event(tool="create_task", arguments={"text": "Own work", "agent_id": "/root"}, server=TASKS))
        result = self.redeem("create_task", args, TASKS)["result"]
        self.assertEqual(result["task"]["text"], "Own work")
        self.assertEqual(json.loads(self.parent.read_text())["tasks"][0]["id"], "parent-task")
        self.assertEqual(json.loads(chat_file(self.root, self.children["second"]).read_text())["tasks"], [])

    def test_parent_followups_do_not_expand_child_and_revocations_apply_at_redemption(self):
        later = self.root / "later.txt"
        later.write_text("private later attachment")
        parent = build_chat_scope({"conversationId": "parent", "attachments": [{"path": str(later)}]}, self.root)
        self.router.scope = parent
        for path in (self.parent, chat_file(self.root, self.children["second"]), later):
            args = self.ticket(self.event(tool="read_authorized_file", arguments={"path": str(path)}))
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "outside"):
                self.redeem("read_authorized_file", args)
        args = self.ticket(self.event(tool="read_authorized_file", arguments={"path": str(self.file)}))
        revoke(self.root, self.children["first"], path=str(self.file))
        with self.assertRaisesRegex(ValueError, "outside"):
            self.redeem("read_authorized_file", args)

    def test_archiving_after_hook_revokes_ticket_and_closes_future_authorization(self):
        args = self.ticket(self.event())
        self.write_chat(self.children["first"], archived=True, messages=[])
        with self.assertRaisesRegex(ValueError, "snapshot"):
            self.redeem("get_conversation_scope", args)
        with self.assertRaisesRegex(ValueError, "snapshot"):
            self.ticket(self.event())

    def test_child_management_parent_messages_and_nested_spawn_still_denied(self):
        for server, tool, arguments in (
                ("YAAM_subagent_name_sys", "list_subagents", {}),
                ("YAAM_manage_chat_sys", "list_chats", {}),
                ("YAAM_manage_chat_sys", "create_chat", {"title": "Global fallback", "provider": "openai",
                    "model": "same", "effort": "high", "user_quote": "Create a global chat."}),
                ("YAAM_manage_chat_sys", "write_chat_message", {"chat": "parent", "content": "No"}),
                ("YAAM_chat_messages", "send_chat_message", {"target_id": "parent", "content": "No"})):
            with self.subTest(tool=tool), self.assertRaises(ValueError):
                self.ticket(self.event(server=server, tool=tool, arguments=arguments))
        scope = native_child_scope(self.scope, {"agent_id": "first"})
        scope["native_mcp_authenticated"] = True
        scope["derived_scope"]["native_mcp_authenticated"] = True
        for tool in ("spawn_agent", "collaborationspawn_agent", "send_message", "list_agents"):
            self.assertIsNotNone(decide(scope, Call(tool, {}, str(self.root)))[0])
        with self.assertRaisesRegex(ValueError, "another native agent"):
            native_child_scope(scope, {"agent_id": "second"})

    def test_tasks_are_persistent_isolated_and_complete_only_child_items(self):
        args = self.ticket(self.event(tool="create_task", arguments={"text": "Child task"}, server=TASKS))
        task = self.redeem("create_task", args, TASKS)["result"]["task"]
        args = self.ticket(self.event(tool="complete_task", arguments={"task_id": task["id"]}, server=TASKS))
        self.assertTrue(self.redeem("complete_task", args, TASKS)["result"]["task"]["done"])
        args = self.ticket(self.event(tool="list_tasks", server=TASKS))
        self.assertEqual(self.redeem("list_tasks", args, TASKS)["result"]["tasks"][0]["id"], task["id"])
        for agent in ("first", "second"):
            args = self.ticket(self.event(agent, "complete_task", {"task_id": "parent-task"}, TASKS))
            with self.assertRaisesRegex(ValueError, "Unknown task"):
                self.redeem("complete_task", args, TASKS)

    def test_html_preview_uses_child_output_directory(self):
        server = "YAAM_html_chat_render_sys"
        args = self.ticket(self.event(server=server, tool="show_html", arguments={"html": "<h1>Child result</h1>"}))
        result = self.redeem("show_html", args, server)["result"]
        self.assertIn(self.children["first"], json.dumps(result))
        self.assertTrue(any((chat_file(self.root, self.children["first"]).parent / "output").iterdir()))

    def test_task_events_target_child_and_stale_transcript_cannot_replace_authoritative_tasks(self):
        from engine.chat_task_mcp import TaskBridge, tasks_for_request, task_scope
        from engine.subagent_tasks import read_state
        events, parent_changes = [], []
        self.router.tasks = TaskBridge([{"id": "parent-task", "text": "Parent"}], parent_changes.append, start_server=False)
        self.router.tasks.on_scoped_change = events.append
        args = self.ticket(self.event(tool="create_task", arguments={"text": "Durable child"}, server=TASKS))
        result = self.redeem("create_task", args, TASKS)["result"]
        child = self.children["first"]
        self.assertEqual(events[0]["conversationId"], child)
        self.assertEqual(events[0]["parentConversationId"], "parent")
        self.assertEqual(events[0]["tasksRevision"], 1)
        self.assertEqual(parent_changes, [])
        self.assertEqual(self.router.tasks.snapshot()[0]["id"], "parent-task")
        self.write_chat(child, subagentOrigin={"chatId": "parent", "id": "first"}, messages=[], tasks=[])
        scope = native_child_scope(self.scope, {"agent_id": "first"})
        self.assertEqual(tasks_for_request({"tasks": []}, scope), result["tasks"])
        with chat_isolation(scope), task_scope([], on_scoped_change=events.append) as bridge:
            self.assertEqual(bridge.snapshot(), result["tasks"])
            with self.assertRaisesRegex(ValueError, "Unknown task action"):
                bridge.apply("delete", {"task_id": result["task"]["id"]})
            bridge.apply("complete", {"task_id": result["task"]["id"]})
            bridge.clear_completed([result["task"]["id"]])
            self.assertEqual(bridge.snapshot(), [])
        self.assertEqual(read_state(self.root, child)["tasks"], [])
        self.assertEqual(events[-1]["tasksRevision"], 3)
        self.assertEqual(tasks_for_request({"tasks": result["tasks"]}, scope), [])

    def test_child_task_tools_route_to_its_own_list_refuse_assignment_and_the_host_empties_completed(self):
        import sys
        from engine.chat_task_mcp import TaskBridge
        from engine.subagent_tasks import clear_completed, read_state
        events = []
        self.router.tasks = TaskBridge([{"id": "parent-task", "text": "Parent"}], None, start_server=False)
        self.router.tasks.on_scoped_change = events.append

        def run(tool, arguments):
            return self.redeem(tool, self.ticket(self.event(tool=tool, arguments=arguments, server=TASKS)), TASKS)["result"]

        first = run("create_task", {"text": "Primo"})["task"]
        second = run("create_task", {"text": "Secondo"})["task"]
        self.assertTrue(run("suspend_task", {"task_id": second["id"]})["task"]["suspended"])
        self.assertNotIn("suspended", run("resume_task", {"task_id": second["id"]})["task"])
        with self.assertRaisesRegex(ValueError, "Only the chat that spawned"):
            run("assign_task", {"task_ids": [first["id"]], "agent_id": "second"})
        self.assertFalse(run("wait_for_user", {"reason": "Serve una decisione"})["waitingForUser"])
        run("complete_task", {"task_id": first["id"]})
        self.assertEqual(self.router.tasks.snapshot(), [{"id": "parent-task", "text": "Parent", "done": False}])
        child = self.children["first"]
        revision = read_state(self.root, child)["revision"]
        cleared = clear_completed(self.root, child, {first["id"]}, events.append)
        self.assertEqual(cleared["cleared"], [first["id"]])
        self.assertEqual([task["id"] for task in read_state(self.root, child)["tasks"]], [second["id"]])
        self.assertEqual((read_state(self.root, child)["revision"], events[-1]["tasksRevision"]), (revision + 1, revision + 1))
        # The host's entry point: the renderer's trash button on a subagent conversation.
        run("complete_task", {"task_id": second["id"]})
        repository = Path(__file__).resolve().parents[1]
        completed = subprocess.run([sys.executable, "-m", "engine.subagent_tasks"], cwd=repository, capture_output=True, text=True,
                                   input=json.dumps({"root": str(self.root), "chatId": child, "taskIds": [second["id"]]}), timeout=60)
        receipt = json.loads(completed.stdout)
        self.assertEqual((completed.returncode, receipt["ok"], receipt["cleared"], receipt["tasks"]), (0, True, [second["id"]], []))
        self.assertEqual(read_state(self.root, child)["tasks"], [])
        refused = subprocess.run([sys.executable, "-m", "engine.subagent_tasks"], cwd=repository, capture_output=True, text=True,
                                 input=json.dumps({"root": str(self.root), "chatId": "parent", "taskIds": []}), timeout=60)
        self.assertEqual((refused.returncode, json.loads(refused.stdout)["ok"]), (1, False))

    def test_child_sender_comes_from_authenticated_scope_and_external_tag_is_required(self):
        from engine.subagent_scope import delegate_subagent_access
        from engine.chat_message_mcp import send_native_child_message
        self.write_chat("external", messages=[])
        parent = copy.deepcopy(self.scope)
        for value in (parent, parent["derived_scope"]):
            value["read_chat_ids"].append("external")
        args = {"target_id": "external", "content": "Child result"}
        with self.assertRaises(ValueError):
            self.ticket(self.event(tool="send_chat_message", arguments=args, server="YAAM_chat_messages"))
        delegate_subagent_access(parent, self.children["first"], chat_ids=["external"])
        self.router.message_transport = ("http://127.0.0.1:1/send", "a" * 64, "b" * 64)
        with patch("engine.chat_message_mcp.send_message", return_value={"sent": True}) as send:
            ticket = self.ticket(self.event(tool="send_chat_message", arguments=args, server="YAAM_chat_messages"))
            self.assertTrue(self.redeem("send_chat_message", ticket, "YAAM_chat_messages")["result"]["sent"])
            self.assertEqual(send.call_args.kwargs["native_source"], {"chatId": self.children["first"],
                "parentChatId": "parent", "agentId": "first", "authorizedTargetId": "external"})
            self.assertEqual(send.call_args.kwargs["child_token"], "b" * 64)
        scope = native_child_scope(self.scope, {"agent_id": "first"})
        scope["read_chat_ids"] += ["parent", self.children["second"]]
        for target in ("parent", self.children["second"]):
            with self.assertRaisesRegex(ValueError, "never its parent or sibling"):
                send_native_child_message(scope, {**args, "target_id": target}, self.router.message_transport)
        with self.assertRaises(ValueError):
            send_native_child_message(scope, {**args, "native_source": {"chatId": "parent"}}, self.router.message_transport)
        revoke(self.root, self.children["first"], chat="external")
        with self.assertRaises(ValueError):
            self.ticket(self.event(tool="send_chat_message", arguments=args, server="YAAM_chat_messages"))

    def test_private_hook_key_survives_live_updates_but_never_enters_mcp_scope(self):
        with chat_isolation(self.scope), routing_scope(current_scope(), "openai") as router:
            file = access_scope_file()
            self.assertEqual(json.loads(file.read_text())[HOOK_FIELD], router.hook_config())
            self.assertNotIn(HOOK_FIELD, current_scope())
            update_live_scope(self.scope)
            self.assertEqual(json.loads(file.read_text())[HOOK_FIELD], router.hook_config())
            self.assertNotEqual(router.env()[TOKEN_ENV], router.hook_config()["token"])
        self.assertFalse(router.thread.is_alive())

    def test_actual_hook_subprocess_produces_accepted_rewrite_for_each_supported_envelope(self):
        from engine.file_access_hook import command
        import shlex
        for provider in ("openai", "claude", "grok"):
            with self.subTest(provider=provider), chat_isolation(self.scope), routing_scope(current_scope(), provider):
                commandline = shlex.split(command(provider, access_scope_file()))
                result = subprocess.run(commandline, input=json.dumps(self.event()), text=True,
                                        capture_output=True, timeout=15, cwd=self.root)
                self.assertEqual(result.returncode, 0, result.stderr)
                output = json.loads(result.stdout)["hookSpecificOutput"]
                self.assertIn(TICKET_FIELD, output["updatedInput"])
                if provider == "openai":
                    self.assertEqual(output["permissionDecision"], "allow")

    def test_unsupported_provider_keeps_connection_denial(self):
        from engine.file_access_hook import command
        import shlex
        for provider in ("qwen",):
            with chat_isolation(self.scope), routing_scope(current_scope(), provider) as router:
                self.assertIsNone(router)
                self.assertNotIn(HOOK_FIELD, json.loads(access_scope_file().read_text()))
                event = self.event()
                result = subprocess.run(shlex.split(command(provider, access_scope_file())),
                    input=json.dumps(event), text=True, capture_output=True, timeout=15, cwd=self.root)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("parent-scoped MCP connection", result.stdout)
                self.assertNotIn("updatedInput", result.stdout)

    def test_antigravity_dispatch_uses_transport_metadata_and_rejects_unbound_parent(self):
        from engine.antigravity_mcp import AntigravityMCPRouter, MODE_ENV
        with chat_isolation(self.scope), routing_scope(current_scope(), "antigravity") as router:
            self.assertIsInstance(router, AntigravityMCPRouter)
            self.assertEqual(router.env()[MODE_ENV], "antigravity")
            self.assertIn(HOOK_FIELD, json.loads(access_scope_file().read_text()))
            with self.assertRaisesRegex(ValueError, "bound native identity"):
                rewrite_from_hook(json.loads(access_scope_file().read_text()), "antigravity", {
                    "conversationId": "00000000-0000-0000-0000-000000000001",
                    "toolCall": {"name": "mcp__YAAM_task_chat_sys__list_tasks", "args": {}},
                    "workspacePaths": [str(self.root)]})

    def test_grok_native_session_identity_and_wrapped_input_keep_child_scope(self):
        from engine.subagent_scope import native_hook_event
        self.router.provider = "grok"
        event = {"sessionId": "first", "subagentType": "worker", "toolName": ISOLATION + "__get_conversation_scope",
                 "toolInput": {"tool_name": ISOLATION + "__get_conversation_scope", "tool_input": {}}}
        result = self.router.authorize("grok", event)
        args = result["arguments"]["tool_input"]
        self.assertEqual(self.redeem("get_conversation_scope", args)["result"]["chatId"], self.children["first"])
        event["toolInput"]["tool_input"] = "{}"
        args = json.loads(self.router.authorize("grok", event)["arguments"]["tool_input"])
        self.assertEqual(self.redeem("get_conversation_scope", args)["result"]["chatId"], self.children["first"])
        event["toolInputTruncated"] = True
        with self.assertRaisesRegex(ValueError, "truncated"):
            self.router.authorize("grok", event)
        with self.assertRaisesRegex(ValueError, "session identity"):
            native_hook_event({"subagentType": "worker", "tool_input": {"sessionId": "first"}}, "grok")

    def test_antigravity_init_binds_real_conversation_envelope_without_assuming_agent_id(self):
        from engine.antigravity import apply_event
        from engine.chat_isolation import bind_native_parent_identity
        from engine.file_access_hook import command
        from engine.subagent_scope import native_hook_event
        import shlex
        with chat_isolation(self.scope):
            path = access_scope_file()
            event = {"conversationId": "first", "workspacePaths": [str(self.root)],
                     "toolCall": {"name": "call_mcp_tool", "args": {"ServerName": ISOLATION,
                                     "ToolName": "get_conversation_scope", "Arguments": {}}}}
            with self.assertRaisesRegex(ValueError, "before its native parent init"):
                native_hook_event(event, "antigravity", json.loads(path.read_text()))
            apply_event(None, {"event": "init", "conversation_id": "native-parent"}, {})
            update_live_scope(self.scope)
            saved = json.loads(path.read_text())
            self.assertEqual(saved["native_parent_agent_id"], "native-parent")
            normalized = native_hook_event(event, "antigravity", saved)
            self.assertEqual(native_child_scope(saved, normalized)["chat_id"], self.children["first"])
            result = subprocess.run(shlex.split(command("antigravity", path)), input=json.dumps(event),
                                    text=True, capture_output=True, timeout=15, cwd=self.root)
            self.assertIn("parent-scoped MCP connection", result.stdout)
            event["conversationId"] = "native-parent"
            self.assertEqual(native_child_scope(saved, native_hook_event(event, "antigravity", saved))["chat_id"], "parent")
            with self.assertRaisesRegex(Exception, "cannot change"):
                bind_native_parent_identity("unrelated")

    def test_context_checkpoint_denies_all_hook_tools_and_outstanding_tickets(self):
        from engine.file_access_hook import command
        from engine.subagent_scope import native_context_checkpoint_boundary
        import shlex
        args = self.ticket(self.event())
        self.router.scope["native_context_locked_ids"] = ["first"]
        with self.assertRaisesRegex(ValueError, "Native context checkpoints cannot use tools"):
            self.redeem("get_conversation_scope", args)
        locked = copy.deepcopy(self.scope)
        locked["native_context_locked_ids"] = ["first"]
        locked["derived_scope"]["native_context_locked_ids"] = ["first"]
        for provider in ("openai", "claude", "qwen", "grok", "antigravity"):
            with self.subTest(provider=provider), chat_isolation(locked):
                envelope = self.event(tool="arbitrary_unknown_tool")
                result = subprocess.run(shlex.split(command(provider, access_scope_file())),
                    input=json.dumps(envelope), text=True, capture_output=True, timeout=15, cwd=self.root)
                self.assertIn("Native context checkpoints cannot use tools.", result.stdout)
        self.assertIsNone(native_context_checkpoint_boundary(locked, {"agent_id": "second", "tool_input": {"agent_id": "first"}}))
        self.assertIsNotNone(native_context_checkpoint_boundary(locked, {"session_id": "first"}))
        index = self.parent.parent / "subagent-index.json"
        index.write_text(json.dumps({"version": 1, "agents": {"trusted-alias": self.children["first"]}}))
        self.assertIsNotNone(native_context_checkpoint_boundary(locked, {"agent_id": "trusted-alias"}))

    def test_broad_file_grants_never_authorize_parent_or_untagged_sibling_conversations(self):
        from engine.chat_isolation import path_is_readable
        from engine.chat_access import effective_scope
        from engine.file_access import Policy
        grant(self.root, self.children["first"], [str(self.root)], "write", "fixture broad access")
        scope = native_child_scope(self.scope, {"agent_id": "first"})
        artifact = self.parent.parent / "output" / "parent.txt"
        artifact.parent.mkdir(exist_ok=True)
        artifact.write_text("parent artifact")
        for path in (self.parent, self.parent.parent, chat_file(self.root, self.children["second"]), artifact):
            with self.subTest(path=path):
                self.assertFalse(Policy(scope).can_read(str(path)))
                self.assertFalse(Policy(scope).can_write(str(path)))
                self.assertFalse(path_is_readable(path, scope))

    def test_live_checkpoint_state_revokes_existing_ticket_without_live_bridge_update(self):
        from engine.live_scope import LiveScopeBridge, _CURRENT
        bridge = LiveScopeBridge(self.scope, start_server=False)
        with chat_isolation(self.scope):
            token = _CURRENT.set(bridge)
            try:
                with routing_scope(current_scope(), "grok") as router:
                    event = {"toolName": f"mcp__{ISOLATION}__get_conversation_scope", "toolInput": {},
                             "sessionId": "native-parent", "cwd": str(self.root)}
                    args = router.authorize("grok", event)["arguments"]
                    locked = current_scope()
                    locked["native_context_locked_ids"] = ["native-parent"]
                    locked["derived_scope"]["native_context_locked_ids"] = ["native-parent"]
                    update_live_scope(locked)
                    self.assertNotIn("native_context_locked_ids", bridge.scope)
                    with self.assertRaisesRegex(ValueError, "Native context checkpoints cannot use tools"):
                        router.redeem(ISOLATION, "get_conversation_scope", {}, args[TICKET_FIELD])
                    with self.assertRaisesRegex(ValueError, "Native context checkpoints cannot use tools"):
                        router.authorize("grok", event)
            finally:
                _CURRENT.reset(token)

    def test_routing_is_injected_without_exposing_the_hook_minting_credential(self):
        from engine.mcp_inject import llm_mcp
        from tests.mcp_inject_util import injected_servers
        for provider in ("openai", "claude", "grok"):
            with self.subTest(provider=provider), patch.dict(os.environ, {"HOME": str(self.root)}), chat_isolation(self.scope):
                with llm_mcp(provider, [], chat_preview_root=self.root) as (argv, env):
                    servers = injected_servers(provider, argv, env)
                    config = json.loads(access_scope_file().read_text())[HOOK_FIELD]
                    for name, spec in servers.items():
                        if name.startswith("YAAM_"):
                            self.assertIn(URL_ENV, spec["env"])
                            self.assertNotIn(config["token"], json.dumps(spec))

    def test_native_child_message_credential_is_scrubbed_from_every_provider_environment(self):
        from engine.chat_message_mcp import CHILD_TOKEN_ENV, URL_ENV as MSG_URL, TOKEN_ENV as MSG_TOKEN, TARGETS_ENV
        from engine.mcp_inject import llm_mcp
        from tests.mcp_inject_util import injected_servers
        contacts = self.root / "contacts.json"
        contacts.write_text("[]")
        env = {"HOME": str(self.root), MSG_URL: "http://127.0.0.1:1/send", MSG_TOKEN: "a" * 64,
               CHILD_TOKEN_ENV: "b" * 64, TARGETS_ENV: str(contacts)}
        for provider in ("openai", "claude", "grok", "qwen", "antigravity"):
            with self.subTest(provider=provider), patch.dict(os.environ, env), chat_isolation(self.scope):
                with llm_mcp(provider, [], chat_messages=True) as (argv, extra):
                    self.assertEqual(extra[CHILD_TOKEN_ENV], "")
                    self.assertNotIn("b" * 64, json.dumps(injected_servers(provider, argv, extra)))

    def test_child_request_waits_for_parent_without_showing_user_approval(self):
        from engine.live_scope import LiveScopeBridge
        from engine.chat_access import effective_scope
        from engine.child_permission_requests import load_request
        extra = self.root / "extra.txt"
        extra.write_text("extra permission")
        asks = []
        bridge = LiveScopeBridge(self.scope, start_server=False)
        bridge.ask = lambda value: (asks.append(value), {"decision": "allow"})[1]
        self.router.live = bridge
        with self.assertRaisesRegex(ValueError, "Necessito di"):
            self.ticket(self.event(tool="request_file_access", arguments={"paths": [str(extra)], "access": "read"}))
        self.assertEqual(asks, [])
        child = native_child_scope(self.scope, {"agent_id": "first"})
        self.assertEqual(load_request(child)["status"], "waiting")
        self.assertEqual(effective_scope(child)["approved"], [])
        self.assertIsNone(load_request(native_child_scope(self.scope, {"agent_id": "second"})))

    def test_parent_user_quote_cannot_approve_child_at_any_request_gateway(self):
        from engine.live_scope import LiveScopeBridge
        from engine.chat_access import effective_scope
        quote = "Change the selection in place."
        bridge = LiveScopeBridge(self.scope, start_server=False)
        bridge.user_texts = [quote]
        requests = []
        bridge.ask = lambda request: (requests.append(request), {"decision": "allow"})[1]
        self.router.live = bridge
        arguments = {"paths": [str(self.file)], "access": "write", "user_quote": quote}
        with self.assertRaisesRegex(ValueError, "Necessito di"):
            self.ticket(self.event(tool="request_file_access", arguments=arguments))
        child = native_child_scope(self.scope, {"agent_id": "first"})
        # A caller cannot bypass the hook by reaching the router's backend.
        result = self.router._child_access_request(child, arguments)
        self.assertFalse(result["granted"])
        self.assertTrue(result["waitingForParent"])
        self.assertEqual(requests, [])
        self.assertEqual(effective_scope(child)["approved"], [])

    def test_real_stdio_mcp_connection_routes_interleaved_children_and_parent(self):
        from engine.conversation_isolation_mcp import server_spec
        spec = server_spec(self.scope)
        spec["env"].update(self.router.env())

        async def run():
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
            async with stdio_client(StdioServerParameters(**spec)) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    tools = await session.list_tools()
                    self.assertNotIn(TICKET_FIELD, json.dumps([tool.model_dump() for tool in tools.tools]))
                    missing = await session.call_tool("get_conversation_scope", {})
                    self.assertTrue(missing.is_error)
                    agents = ["first", None, "second"] * 3
                    results = await asyncio.gather(*(session.call_tool("get_conversation_scope", self.ticket(self.event(agent))) for agent in agents))
                    for agent, result in zip(agents, results):
                        self.assertFalse(result.is_error, result)
                        self.assertEqual(result.structured_content["chatId"], self.children.get(agent, "parent"))
                    denied = await session.call_tool("read_authorized_file", self.ticket(self.event(tool="read_authorized_file", arguments={"path": str(self.parent)})))
                    self.assertTrue(denied.is_error)
        asyncio.run(asyncio.wait_for(run(), timeout=30))

    def test_parent_12_independent_read_subagent_calls_keep_per_call_authentication(self):
        from engine.subagent_name_mcp import NameBridge, SERVER
        bridge = NameBridge(scope=self.scope, history=[{"id": "fixture-" + str(index),
            "title": "Inspect fixture " + str(index), "status": "waiting", "input": "Assigned fixture",
            "output": "Result " + str(index)} for index in range(12)])
        self.addCleanup(bridge.close)
        spec = bridge.spec()
        spec["env"].update(self.router.env())
        calls = [self.ticket(self.event(None, "read_subagent", {"agent_id": "fixture-" + str(index),
                  "original": True}, SERVER)) for index in range(12)]

        async def run():
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
            async with stdio_client(StdioServerParameters(**spec)) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    results = await asyncio.gather(*(session.call_tool("read_subagent", call) for call in calls))
                    for index, result in enumerate(results):
                        self.assertFalse(result.is_error, result)
                        self.assertEqual(result.structured_content["agentId"], "fixture-" + str(index))
                    replay = await session.call_tool("read_subagent", calls[0])
                    self.assertTrue(replay.is_error)
                    # Missing hook proof remains rejected even for a parent batch.
                    missing = await asyncio.gather(*(session.call_tool("read_subagent",
                        {"agent_id": "fixture-" + str(index), "original": True}) for index in range(12)))
                    self.assertTrue(all(result.is_error for result in missing))
        asyncio.run(asyncio.wait_for(run(), timeout=30))
        with self.assertRaises(ValueError):
            self.ticket(self.event("first", "read_subagent", {"agent_id": "fixture-0"}, SERVER))


if __name__ == "__main__":
    unittest.main()
