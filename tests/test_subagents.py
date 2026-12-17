"""Subagent isolation for Claude, Grok and Codex. No provider processes."""
import json
import unittest

from engine.stream import Transcript, apply_claude_event, apply_codex_event, apply_grok_event
from engine.subagents import MAX_TITLE, SubagentHub, is_spawn_tool, normalize_subagents, spawn_fields
from tests.test_provider_parser import message, stream


class SpawnDetectionTests(unittest.TestCase):
    def test_known_spawn_tools(self):
        for name in ("Task", "Agent", "spawn_subagent", "task", "collabAgentToolCall", "mcp__x__Agent"):
            self.assertTrue(is_spawn_tool(name), name)
        self.assertFalse(is_spawn_tool("YAAM_ask_user"))
        self.assertFalse(is_spawn_tool("read_file"))

    def test_spawn_fields_read_prompt_and_description(self):
        fields = spawn_fields("Task", {"description": "Find auth", "prompt": "Search middleware", "subagent_type": "Explore"})
        self.assertEqual(fields["title"], "Find auth")
        self.assertEqual(fields["type"], "Explore")
        self.assertEqual(fields["input"], "Search middleware")

    def test_named_spawns_keep_task_names_and_messages(self):
        for key in ("task_name", "taskName", "description", "title", "name"):
            with self.subTest(key=key):
                fields = spawn_fields("spawn_agent", {key: "Review parser", "message": "Check streaming"})
                self.assertEqual(fields["title"], "Review parser")
                self.assertEqual(fields["input"], "Check streaming")
        self.assertEqual(spawn_fields("spawn_agent", {"input": {"task_name": "Nested"}})["title"], "Nested")
        self.assertEqual(spawn_fields("spawn_agent", {"arguments": '{"task_name":"Serialized"}'})["title"], "Serialized")

    def test_task_prompt_outranks_provider_nickname(self):
        for key in ("name", "nickname", "agentNickname", "agent_nickname"):
            with self.subTest(key=key):
                fields = spawn_fields("spawn_agent", {key: "Ada", "message": "Check streaming"})
                self.assertEqual(fields["title"], "Check streaming")
                self.assertEqual(fields["title_source"], "prompt")
                self.assertEqual(spawn_fields("spawn_agent", {key: "Ada"})["title"], "Ada")

    def test_generic_task_names_and_ids_use_the_task_for_every_provider(self):
        for tool in ("Task", "spawn_subagent", "spawn_agent", "collabAgentToolCall"):
            for generic in ("Subagent", "Subagente 2", "subagent_1", "worker-2", "Task 3", "tool_progress", "root", "/root", "explorer", "abcdef1234567890",
                            "01a0b3bb-53d7-7443-8c1e-9cf4d65d80ce"):
                with self.subTest(tool=tool, generic=generic):
                    fields = spawn_fields(tool, {"task_name": generic, "description": generic, "title": generic,
                                               "prompt": "Find the login flow. Report the relevant files.", "agent_type": "explorer"})
                    self.assertEqual(fields["title"], "Find the login flow")
                    self.assertEqual(fields["title_source"], "prompt")

    def test_task_title_is_concise_and_preserves_the_full_prompt(self):
        prompt = "You are a repository explorer. Please locate the authentication middleware and describe the login flow across all supported providers. Include the relevant tests."
        fields = spawn_fields("Task", {"prompt": prompt})
        self.assertTrue(fields["title"].startswith("locate the authentication middleware"))
        self.assertTrue(fields["title"].endswith("…"))
        self.assertLessEqual(len(fields["title"]), MAX_TITLE)
        self.assertEqual(fields["input"], prompt)
        self.assertEqual(spawn_fields("spawn_agent", {"task_name": "review_parser", "prompt": prompt})["title"], "review parser")

    def test_generic_titles_do_not_hide_provider_nicknames(self):
        for generic in ("Subagent", "collabAgentToolCall", "explorer", "  "):
            fields = spawn_fields("collabAgentToolCall", {
                "title": generic, "name": generic, "task_name": "  ", "agentNickname": "Ada", "agentRole": "explorer",
            })
            self.assertEqual(fields["title"], "Ada")

    def test_generic_updates_do_not_replace_a_name(self):
        hub = SubagentHub()
        session = hub.spawn("call-spawn", "spawn_agent", {"task_name": "Review parser", "message": "Check streaming"})
        hub.spawn("call-spawn", "spawn_agent", {})
        hub.ensure("call-spawn", title="Subagent")
        hub.ensure("call-spawn", title="Check streaming", prompt="Check streaming")
        self.assertEqual(session.title, "Review parser")

    def test_named_spawn_is_emitted_before_prompt_alias_or_result_arrive(self):
        for tool in ("Task", "Agent", "spawn_subagent", "spawn_agent", "collabAgentToolCall"):
            with self.subTest(tool=tool):
                seen = []
                hub = SubagentHub(seen.append)
                hub.spawn("spawn-known-task", tool, {"description": "Verificare parser"})
                self.assertEqual(len(seen), 1)
                self.assertEqual(seen[0]["title"], "Verificare parser")
                self.assertEqual(seen[0]["status"], "running")
                self.assertEqual(seen[0]["answerText"], "")
                self.assertNotIn("resultSummary", seen[0])
                self.assertTrue(hub.has_running())
                self.assertEqual(hub.snapshots(), seen)

    def test_concurrent_spawns_wait_for_explicit_child_ids(self):
        hub = SubagentHub()
        first = hub.spawn("call-first", "spawn_agent", {"task_name": "First"})
        second = hub.spawn("call-second", "spawn_agent", {"task_name": "Second"})
        first_child = hub.ensure("child-first", title="First nickname")
        second_child = hub.ensure("child-second", title="Second nickname")
        first_child.transcript.answer("First answer")
        second_child.transcript.answer("Second answer")
        hub.complete(second.id, payload={"receiverThreadIds": ["child-second"]}, finished=False)
        hub.complete(first.id, payload={"receiverThreadIds": ["child-first"]}, finished=False)
        self.assertEqual(len(hub.snapshots()), 2)
        self.assertEqual(hub.sessions["child-first"].title, "First")
        self.assertEqual(hub.sessions["child-first"].transcript.answer_text(), "First answer")
        self.assertEqual(hub.sessions["child-second"].title, "Second")
        self.assertEqual(hub.sessions["child-second"].transcript.answer_text(), "Second answer")


class ClaudeSubagentTests(unittest.TestCase):
    def test_late_task_input_names_a_generic_spawn(self):
        out, state = Transcript(), {"subagents": SubagentHub()}
        apply_claude_event(out, message("start", {"type": "tool_use", "id": "agent1", "name": "Task", "input": {}}), state)
        apply_claude_event(out, message("details", {"type": "tool_use", "id": "agent1", "name": "Task",
            "input": {"description": "subagent_1", "prompt": "Review authentication tests. Summarize gaps."}}), state)
        session = state["subagents"].sessions["agent1"]
        self.assertEqual(session.title, "Review authentication tests")
        self.assertEqual(session.snapshot()["titleSource"], "prompt")

    def test_parent_events_are_isolated_from_the_root_answer(self):
        seen = []
        out, state = Transcript(), {"subagents": SubagentHub(seen.append)}
        apply_claude_event(out, message("root", {"type": "tool_use", "id": "agent1", "name": "Task",
            "input": {"description": "Explore repo", "prompt": "Find the login flow", "subagent_type": "Explore"}}), state)
        apply_claude_event(out, {**stream("message_start", message={"id": "sub"}), "parent_tool_use_id": "agent1"}, state)
        apply_claude_event(out, {**stream("content_block_delta", delta={"type": "thinking_delta", "thinking": "Looking at auth.py"}),
                                 "parent_tool_use_id": "agent1"}, state)
        apply_claude_event(out, {**stream("content_block_delta", delta={"type": "text_delta", "text": "Login is in auth.py"}),
                                 "parent_tool_use_id": "agent1"}, state)
        apply_claude_event(out, message("main", {"type": "text", "text": "I asked a subagent to look."}), state)
        self.assertEqual(out.answer_text(), "I asked a subagent to look.")
        self.assertNotIn("Looking at auth.py", out.answer_text())
        session = state["subagents"].sessions["agent1"]
        self.assertEqual(session.title, "Explore repo")
        self.assertIn("Looking at auth.py", session.transcript.text())
        self.assertEqual(session.transcript.answer_text(), "Login is in auth.py")
        self.assertTrue(any(item["id"] == "agent1" and item["input"] == "Find the login flow" for item in seen))


class GrokSubagentTests(unittest.TestCase):
    def test_generic_spawn_description_uses_the_task(self):
        out, state = Transcript(), {"thread_id": "parent", "subagents": SubagentHub()}
        apply_grok_event(out, {"type": "tool_call", "toolCallId": "spawn-1", "toolName": "spawn_subagent",
                               "rawInput": {"description": "subagent_1", "prompt": "Inspect the image renderer. Report findings."}},
                         state=state)
        apply_grok_event(out, {"type": "Text", "sessionId": "child-session", "text": "Found the renderer"}, state=state)
        snapshot = state["subagents"].snapshots()[0]
        self.assertEqual(snapshot["title"], "Inspect the image renderer")
        self.assertEqual(snapshot["titleSource"], "prompt")

    def test_spawn_tool_and_child_session_share_one_snapshot(self):
        seen = []
        out, state = Transcript(), {"thread_id": "parent", "subagents": SubagentHub(seen.append)}
        apply_grok_event(out, {"type": "tool_call", "toolCallId": "spawn-1", "toolName": "spawn_subagent",
                               "rawInput": {"description": "Review tests", "prompt": "Run the suite", "subagent_type": "explore"}},
                         state=state)
        apply_grok_event(out, {"method": "session/update", "params": {
            "sessionId": "child-session",
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "All tests passed"}},
        }}, state=state)
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "spawn-1", "toolName": "spawn_subagent",
                               "status": "completed", "rawOutput": {"session_id": "child-session", "text": "done"}},
                         state=state)
        snapshots = state["subagents"].snapshots()
        self.assertEqual(len(snapshots), 1)
        self.assertEqual(snapshots[0]["title"], "Review tests")
        self.assertEqual(snapshots[0]["status"], "waiting")
        self.assertIn("All tests passed", snapshots[0]["output"])
        self.assertEqual(out.answer_text(), "")

    def test_child_pascal_text_blocks_are_plain_output(self):
        seen = []
        out, state = Transcript(), {"thread_id": "parent", "subagents": SubagentHub(seen.append)}
        apply_grok_event(out, {"type": "tool_call", "toolCallId": "spawn-1", "toolName": "spawn_subagent",
                               "rawInput": {"description": "Wait 120 seconds", "prompt": "Wait", "subagent_type": "general-purpose"}},
                         state=state)
        apply_grok_event(out, {"type": "Text", "sessionId": "child-session",
                               "text": "Subagent started in background.\nsubagent_id: child-session"},
                         state=state)
        apply_grok_event(out, {"method": "session/update", "params": {
            "sessionId": "child-session",
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "Text", "text": "Done waiting."}},
        }}, state=state)
        output = state["subagents"].sessions["child-session"].transcript.answer_text()
        self.assertIn("Subagent started in background.", output)
        self.assertIn("Done waiting.", output)
        self.assertNotIn('"type"', output)
        self.assertEqual(out.answer_text(), "")

    def test_background_spawn_receipt_merges_into_the_child_chip(self):
        seen = []
        child = "01a0b3bb-53d7-7443-8c1e-9cf4d65d80ce"
        out, state = Transcript(), {"thread_id": "parent", "subagents": SubagentHub(seen.append)}
        apply_grok_event(out, {"type": "tool_call", "toolCallId": "call-spawn", "toolName": "spawn_subagent",
                               "rawInput": {"description": "Wait 120 seconds", "prompt": "Sleep 120",
                                            "subagent_type": "general-purpose", "background": True}},
                         state=state)
        apply_grok_event(out, {"type": "Text", "sessionId": child, "text": "I'll sleep for 120 seconds now."},
                         state=state)
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "call-spawn", "toolName": "spawn_subagent",
                               "status": "completed", "rawOutput": {"type": "Text", "text": (
                                   "Subagent started in background.\n"
                                   f"subagent_id: {child}\n"
                                   "type: general-purpose\ndescription: Wait 120 seconds")}},
                         state=state)
        apply_grok_event(out, {"type": "Text", "sessionId": child, "text": "The 120-second wait finished."},
                         state=state)
        snapshots = state["subagents"].snapshots()
        self.assertEqual(len(snapshots), 1)
        self.assertEqual(snapshots[0]["title"], "Wait 120 seconds")
        self.assertEqual(snapshots[0]["type"], "general-purpose")
        self.assertEqual(snapshots[0]["status"], "running")
        self.assertEqual(snapshots[0]["input"], "Sleep 120")
        self.assertIn("I'll sleep for 120 seconds now.", snapshots[0]["output"])
        self.assertIn("The 120-second wait finished.", snapshots[0]["output"])
        self.assertNotIn("started in background", snapshots[0]["output"])
        state["subagents"].finish()
        self.assertEqual(state["subagents"].snapshots()[0]["status"], "failed")
        self.assertEqual(out.answer_text(), "")

    def test_wait_result_restores_a_truncated_child_final_character(self):
        seen = []
        child = "01a0b4f0-633e-7352-a5a0-3d117509a277"
        greeting = "Ciao! Sono il sottoagente: ho aspettato 120 secondi e ora ti saluto con piacere. Come stai?"
        out, state = Transcript(), {"thread_id": "parent", "subagents": SubagentHub(seen.append)}
        apply_grok_event(out, {"type": "tool_call", "toolCallId": "call-spawn", "toolName": "spawn_subagent",
                               "rawInput": {"description": "Wait 120s then greet", "prompt": "Greet",
                                            "subagent_type": "general-purpose", "background": True}},
                         state=state)
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "call-spawn", "toolName": "spawn_subagent",
                               "status": "completed", "rawOutput": {
                                   "type": "Text",
                                   "text": f"Subagent started in background.\nsubagent_id: {child}\n"
                                           "type: general-purpose\ndescription: Wait 120s then greet"}},
                         state=state)
        apply_grok_event(out, {"method": "session/update", "params": {
            "sessionId": child,
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"text": greeting[:-1]}},
        }}, state=state)
        self.assertTrue(state["subagents"].sessions[child].transcript.answer_text().endswith("Come stai"))
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "wait-1",
                               "toolName": "get_command_or_subagent_output", "status": "completed",
                               "rawOutput": {"type": "TaskOutput", "Result": {
                                   "task_id": child,
                                   "output": greeting + f"\n\n<subagent_meta>id={child}</subagent_meta>",
                               }}},
                         state=state)
        output = state["subagents"].snapshots()[0]["output"]
        self.assertTrue(output.rstrip().endswith("Come stai?"))
        self.assertNotIn("<subagent_meta>", output)
        self.assertEqual(out.answer_text(), "")


class CodexSubagentTests(unittest.TestCase):
    def test_parent_activity_never_creates_a_subagent_or_consumes_a_pending_spawn(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        for path in ("/root", "/root/", None):
            with self.subTest(path=path):
                seen = []
                protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
                hub = protocol.state["subagents"] = SubagentHub(seen.append)
                protocol.notification("thread/started", {"thread": {"id": "parent-uuid"}})
                pending = hub.spawn("spawn-call", "Agent", {"description": "Verify real child", "prompt": "Check parser"})
                for activity in ("started", "interacted", "interrupted", "completed"):
                    item = {"id": "activity-" + activity, "type": "subAgentActivity",
                            "agentThreadId": "parent-uuid", "kind": activity}
                    if path is not None:
                        item["agentPath"] = path
                    protocol.notification("item/completed", {"threadId": "parent-uuid", "item": item})
                protocol.notification("item/agentMessage/delta", {"threadId": "parent-uuid", "itemId": "answer", "delta": "Parent reply"})
                protocol.notification("turn/completed", {"threadId": "parent-uuid", "turn": {"status": "completed"}})
                self.assertTrue(protocol.completed)
                self.assertEqual(protocol.transcript.answer_text(), "Parent reply")
                self.assertEqual(pending.status, "running")
                self.assertEqual(pending.aliases, [])
                self.assertEqual([record["id"] for record in hub.snapshots()], ["spawn-call"])
                self.assertTrue(all(record["id"] == "spawn-call" for record in seen))

    def test_root_path_is_excluded_before_parent_uuid_is_known_and_children_remain(self):
        hub = SubagentHub()
        for path in ("/root", " /root/ "):
            self.assertIsNone(hub.native_activity({"agentThreadId": "parent", "agentPath": path, "kind": "started"}))
        self.assertEqual(hub.snapshots(), [])
        child = hub.native_activity({"agentThreadId": "child", "agentPath": "/root/root", "kind": "started", "prompt": "Check root detection"})
        self.assertEqual(child.title, "Check root detection")
        hub.native_activity({"agentThreadId": "child", "agentPath": "/root/root", "kind": "completed"})
        hub.finish()
        self.assertEqual([record["id"] for record in hub.snapshots()], ["child"])
        self.assertEqual(child.status, "completed")

    def test_activity_on_child_thread_uses_the_owning_parent_identity(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        for kind in ("subAgentActivity", "sub_agent_activity"):
            with self.subTest(kind=kind):
                protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
                hub = protocol.state["subagents"] = SubagentHub()
                protocol.thread_id = "parent"
                for activity in ("started", "completed"):
                    protocol.notification("item/completed", {"threadId": "child", "item": {
                        "id": "activity-" + activity, "type": kind, "agentThreadId": "child",
                        "agentPath": "/root/check_parser", "kind": activity}})
                hub.finish()
                self.assertEqual([record["id"] for record in hub.snapshots()], ["child"])
                self.assertEqual(hub.snapshots()[0]["status"], "waiting")
                self.assertFalse(protocol.completed)

    def test_legacy_stream_skips_parent_activity_and_retains_parent_output(self):
        for path in ("/root", None):
            with self.subTest(path=path):
                out, state = Transcript(), {"subagents": SubagentHub()}
                apply_codex_event(out, {"type": "thread.started", "thread_id": "parent"}, state)
                item = {"id": "activity", "type": "sub_agent_activity", "agentThreadId": "parent", "kind": "started"}
                if path is not None:
                    item["agentPath"] = path
                apply_codex_event(out, {"type": "item.completed", "item": item}, state)
                apply_codex_event(out, {"type": "item.completed", "item": {"id": "reply", "type": "agent_message", "text": "Parent answer"}}, state)
                state["subagents"].finish()
                self.assertEqual(state["subagents"].snapshots(), [])
                self.assertEqual(out.answer_text(), "Parent answer")

    def test_native_activity_correlates_reported_paths_with_thread_uuids_out_of_order(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker
        from engine.subagent_name_mcp import naming_scope

        with naming_scope() as bridge:
            seen = []
            protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
            hub = protocol.state["subagents"] = SubagentHub(seen.append)
            protocol.thread_id = "parent"
            bridge.report("/root/anteprime_file_grandi", "Anteprime dei file grandi", "Caricare i file a blocchi")
            bridge.report("/root/fluidita_e_cache_chat", "Fluidità e cache delle chat", "Ridurre i blocchi del renderer")
            for ident, path in (("uuid-cache", "/root/fluidita_e_cache_chat"), ("uuid-preview", "/root/anteprime_file_grandi")):
                protocol.notification("item/agentMessage/delta", {"threadId": ident, "itemId": "answer", "delta": "Risultato " + ident})
                protocol.notification("item/completed", {"threadId": "parent", "item": {
                    "type": "subAgentActivity", "id": "activity-" + ident,
                    "agentPath": path, "agentThreadId": ident, "kind": "started"}})
            self.assertEqual(hub.sessions["uuid-preview"].title, "Anteprime dei file grandi")
            self.assertEqual(hub.sessions["uuid-cache"].title, "Fluidità e cache delle chat")
            self.assertIs(hub.sessions["/root/anteprime_file_grandi"], hub.sessions["uuid-preview"])
            self.assertEqual(len(hub.snapshots()), 2)
            self.assertEqual(protocol.transcript.answer_text(), "")
            with self.assertRaisesRegex(ValueError, "before reporting its result"):
                bridge.report("/root/anteprime_file_grandi", "Anteprime dei file grandi", result_summary="Lettura a blocchi completata")
            protocol.apply_item("completed", {"type": "subAgentActivity", "id": "finish", "agentThreadId": "uuid-preview",
                                                "agentPath": "/root/anteprime_file_grandi", "kind": "completed"})
            report = bridge.report("/root/anteprime_file_grandi", "Anteprime dei file grandi", result_summary="Lettura a blocchi completata")
            self.assertTrue(report["matched"])
            snapshot = hub.sessions["uuid-preview"].snapshot()
            self.assertEqual(snapshot["taskSummary"], "Caricare i file a blocchi")
            self.assertEqual(snapshot["resultSummary"], "Lettura a blocchi completata")
            self.assertEqual(snapshot["answerText"], "Risultato uuid-preview")
            self.assertEqual(snapshot["status"], "waiting")

    def test_thread_source_path_is_registered_as_alias_and_task_input_is_retained(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker
        from engine.subagent_name_mcp import naming_scope

        with naming_scope() as bridge:
            protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
            hub = protocol.state["subagents"] = SubagentHub()
            protocol.thread_id = "parent"
            protocol.notification("thread/started", {"thread": {"id": "native-child", "source": {
                "subAgent": {"thread_spawn": {"agent_path": "/root/verificare_parser", "parent_thread_id": "parent", "depth": 1}}}}})
            self.assertEqual(hub.sessions["native-child"].title, "verificare parser")
            report = bridge.report("/root/verificare_parser", "Verificare il parser")
            self.assertTrue(report["matched"])
            protocol.notification("item/completed", {"threadId": "native-child", "item": {"type": "userMessage",
                "content": [{"type": "text", "text": "Verifica i messaggi parziali del parser."}]}})
            self.assertEqual(hub.sessions["native-child"].input, "Verifica i messaggi parziali del parser.")
            self.assertEqual(hub.sessions["native-child"].title, "Verificare il parser")
            self.assertEqual(hub.sessions["native-child"].transcript.answer_text(), "")

    def test_native_activity_does_not_steal_a_pending_unrelated_spawn(self):
        hub = SubagentHub()
        pending = hub.spawn("call-old", "Agent", {"description": "Controllare autenticazione"})
        session = hub.native_activity({"agentThreadId": "native-child", "agentPath": "/root/verificare_parser", "kind": "started"})
        self.assertIsNot(pending, session)
        self.assertEqual(session.title, "verificare parser")
        self.assertEqual(pending.title, "Controllare autenticazione")

    def test_activity_in_legacy_stream_keeps_exact_ids_and_completed_status(self):
        out, state = Transcript(), {"subagents": SubagentHub()}
        for activity in ("started", "completed"):
            apply_codex_event(out, {"type": "item.completed", "item": {"type": "subAgentActivity", "id": activity,
                "agentThreadId": "native-child", "agentPath": "/root/verificare_parser", "kind": activity}}, state)
        state["subagents"].finish()
        self.assertEqual(state["subagents"].sessions["native-child"].status, "completed")

    def test_child_thread_started_keeps_provider_names_and_roles(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        variants = [
            {"agentNickname": "Ada", "agentRole": "explorer"},
            {"name": "Ada", "agentRole": "explorer"},
            {"source": {"subAgent": {"thread_spawn": {"agent_nickname": "Ada", "agent_role": "explorer"}}}},
            {"source": {"subAgent": {"thread_spawn": {"agent_path": "/root/Ada", "agent_role": "explorer"}}}},
        ]
        for metadata in variants:
            with self.subTest(metadata=metadata):
                seen = []
                protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
                protocol.state["subagents"] = SubagentHub(seen.append)
                protocol.thread_id = "parent"
                protocol.apply_item("started", {"id": "call-spawn", "type": "collabAgentToolCall", "tool": "spawnAgent"})
                protocol.notification("thread/started", {"thread": {"id": "child-named", **metadata}})
                protocol.notification("item/agentMessage/delta", {"threadId": "child-named", "itemId": "answer", "delta": "Found it"})
                protocol.apply_item("completed", {"id": "call-spawn", "type": "collabAgentToolCall", "tool": "spawnAgent",
                    "receiverThreadIds": ["child-named"], "agentsStates": {}})
                session = protocol.state["subagents"].sessions["child-named"]
                self.assertEqual(session.title, "Ada")
                self.assertEqual(session.type, "explorer")
                self.assertEqual(session.transcript.answer_text(), "Found it")
                self.assertTrue(any(item["title"] == "Ada" for item in seen))
                self.assertEqual(protocol.thread_id, "parent")
                self.assertEqual(protocol.transcript.answer_text(), "")

    def test_thread_nickname_only_replaces_a_role(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        for payload in ({"prompt": "Check streaming"}, {"agent_type": "explorer"}):
            with self.subTest(payload=payload):
                protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
                hub = protocol.state["subagents"] = SubagentHub()
                protocol.thread_id = "parent"
                protocol.apply_item("started", {"id": "call-spawn", "type": "collabAgentToolCall", "tool": "spawnAgent", **payload})
                protocol.notification("thread/started", {"thread": {
                    "id": "child-named", "name": "Subagent", "agentNickname": "Ada", "agentRole": "explorer"}})
                # Pending v1 calls have no receiver yet. Metadata can be
                # attached only when the native receipt names that UUID.
                self.assertNotIn("call-spawn", hub.sessions)
                protocol.apply_item("completed", {"id": "call-spawn", "type": "collabAgentToolCall", "tool": "spawnAgent",
                    "senderThreadId": "parent", "receiverThreadIds": ["child-named"], **payload})
                self.assertEqual(hub.sessions["child-named"].title, payload.get("prompt", "Ada"))
                self.assertEqual(hub.sessions["child-named"].input, payload.get("prompt", ""))

    def test_late_task_prompt_replaces_nickname_across_completed_spawn(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
        hub = protocol.state["subagents"] = SubagentHub()
        protocol.thread_id = "parent"
        protocol.apply_item("started", {"id": "call-spawn", "type": "collabAgentToolCall", "tool": "spawnAgent"})
        protocol.notification("thread/started", {"thread": {"id": "child-named", "agentNickname": "Ada", "agentRole": "explorer"}})
        protocol.apply_item("completed", {"id": "call-spawn", "type": "collabAgentToolCall", "tool": "spawnAgent",
            "senderThreadId": "parent", "task_name": "subagent_1", "prompt": "Review the parser. Report bugs.", "receiverThreadIds": ["child-named"]})
        protocol.notification("thread/started", {"thread": {"id": "child-named", "agentNickname": "Ada", "agentRole": "explorer"}})
        self.assertEqual(hub.sessions["child-named"].title, "Review the parser")
        self.assertEqual(hub.sessions["child-named"].snapshot()["titleSource"], "prompt")

    def test_late_spawn_metadata_updates_name_without_restarting_completed_child(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
        protocol.state["subagents"] = SubagentHub()
        protocol.thread_id = "parent"
        protocol.apply_item("started", {"id": "call-spawn", "type": "collabAgentToolCall", "tool": "spawnAgent"})
        protocol.notification("item/agentMessage/delta", {"threadId": "child-late", "itemId": "answer", "delta": "Checked"})
        protocol.notification("turn/completed", {"threadId": "child-late", "turn": {"status": "completed"}})
        protocol.apply_item("completed", {"id": "call-spawn", "type": "collabAgentToolCall", "tool": "spawnAgent",
            "senderThreadId": "parent", "task_name": "Review parser", "prompt": "Check streaming", "receiverThreadIds": ["child-late"], "agentsStates": {}})
        snapshots = protocol.state["subagents"].snapshots()
        self.assertEqual(len(snapshots), 1)
        self.assertEqual(snapshots[0]["title"], "Review parser")
        self.assertEqual(snapshots[0]["input"], "Check streaming")
        self.assertEqual(snapshots[0]["status"], "waiting")

    def test_collab_wait_and_send_do_not_create_or_rename_agents(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
        hub = protocol.state["subagents"] = SubagentHub()
        protocol.thread_id = "parent"
        hub.ensure("child-named", title="Ada")
        for operation in ("wait", "sendInput", "sendMessage", "followupTask", "listAgents", "closeAgent"):
            for phase in ("started", "completed"):
                protocol.apply_item(phase, {"id": "call-" + operation, "type": "collabAgentToolCall", "tool": operation,
                    "prompt": "Follow up", "receiverThreadIds": ["child-named"], "agentsStates": {"child-named": {"status": "running"}}})
        self.assertEqual(len(hub.snapshots()), 1)
        self.assertEqual(hub.sessions["child-named"].title, "Ada")
        self.assertEqual(hub.sessions["child-named"].input, "")

    def test_child_thread_output_is_captured_without_finishing_the_parent(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        seen = []
        protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
        protocol.state["subagents"] = SubagentHub(seen.append)
        protocol.thread_id = "parent"
        protocol.notification("item/agentMessage/delta", {"threadId": "child", "itemId": "a", "delta": "Child found it"})
        protocol.notification("item/completed", {"threadId": "child", "item": {"id": "a", "type": "agentMessage", "text": "Child found it"}})
        protocol.notification("turn/completed", {"threadId": "child", "turn": {"status": "completed", "items": []}})
        self.assertFalse(protocol.completed)
        self.assertEqual(protocol.transcript.answer_text(), "")
        session = protocol.state["subagents"].sessions["child"]
        self.assertEqual(session.transcript.answer_text(), "Child found it")
        self.assertEqual(session.status, "completed")

    def test_child_and_parent_can_share_an_item_id_without_dropping_parent_output(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
        protocol.state["subagents"] = SubagentHub(lambda _payload: None)
        protocol.thread_id = "parent"
        protocol.notification("item/completed", {"threadId": "child", "item": {
            "id": "same", "type": "agentMessage", "text": "Child"}})
        protocol.notification("item/completed", {"threadId": "parent", "item": {
            "id": "same", "type": "agentMessage", "text": "Parent"}})
        self.assertEqual(protocol.transcript.answer_text(), "Parent")
        self.assertEqual(protocol.state["subagents"].sessions["child"].transcript.answer_text(), "Child")

    def test_collab_tool_registers_a_running_subagent(self):
        seen = []
        out, state = Transcript(), {"subagents": SubagentHub(seen.append)}
        apply_codex_event(out, {"type": "item.started", "item": {
            "id": "collab-1", "type": "custom_tool_call", "tool": "collabAgentToolCall",
            "arguments": "Investigate the parser",
        }}, state)
        apply_codex_event(out, {"type": "item.completed", "item": {
            "id": "collab-1", "type": "custom_tool_call", "tool": "collabAgentToolCall",
            "arguments": "Investigate the parser",
            "result": [{"id": "worker-a", "name": "Explore"}],
        }}, state)
        session = state["subagents"].sessions["collab-1"]
        self.assertIs(state["subagents"].sessions["worker-a"], session)
        self.assertEqual(session.input, "Investigate the parser")
        self.assertEqual(session.status, "running")
        self.assertEqual(session.title, "Investigate the parser")
        snapshots = state["subagents"].snapshots()
        self.assertEqual(len(snapshots), 1)
        self.assertEqual(snapshots[0]["title"], "Investigate the parser")

    def test_empty_collab_tool_is_not_a_second_agent(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        seen = []
        protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), ".")
        protocol.state["subagents"] = SubagentHub(seen.append)
        protocol.thread_id = "parent"
        protocol.apply_item("started", {"id": "call_abc", "type": "collabAgentToolCall"})
        protocol.apply_item("completed", {"id": "call_abc", "type": "collabAgentToolCall", "agentsStates": {}})
        self.assertEqual(protocol.state["subagents"].snapshots(), [])
        protocol.notification("item/agentMessage/delta", {"threadId": "01a0child", "itemId": "a", "delta": "ciao"})
        protocol.notification("item/completed", {"threadId": "01a0child", "item": {
            "id": "a", "type": "agentMessage", "text": "ciao"}})
        protocol.notification("turn/completed", {"threadId": "01a0child", "turn": {"status": "completed", "items": []}})
        snapshots = protocol.state["subagents"].snapshots()
        self.assertEqual(len(snapshots), 1)
        self.assertNotEqual(snapshots[0]["title"], "collabAgentToolCall")
        self.assertIn("ciao", snapshots[0]["output"])
        self.assertEqual(protocol.transcript.answer_text(), "")

    def test_codex_child_html_preview_is_visible_on_the_subagent_and_parent(self):
        import tempfile
        from pathlib import Path

        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            html = project / "chart.html"
            html.write_text("<!doctype html><h1>Chart</h1>", encoding="utf-8")
            metadata = {"YAAM_chat_preview": {"version": 1, "path": str(html), "kind": "html"}}
            protocol = CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), str(project))
            protocol.state["subagents"] = SubagentHub()
            protocol.thread_id = "parent"
            protocol.notification("item/completed", {"threadId": "child", "item": {
                "id": "t1", "type": "mcp_tool_call", "server": "YAAM_chat", "tool": "show_html",
                "result": {"structured_content": metadata},
            }})
            child = protocol.state["subagents"].sessions["child"]
            marker = "\ue200visualize\ue202"
            self.assertIn(marker, child.transcript.answer_text())
            self.assertIn(marker, protocol.transcript.answer_text())
            self.assertIn(marker, child.snapshot()["output"])


class SavedSubagentNameTests(unittest.TestCase):
    def test_saved_parent_activity_is_removed_by_identity_not_title(self):
        real = {"id": "real-child", "title": "root", "input": "Check root rendering", "aliases": ["/root/root"]}
        records = [
            {"id": "parent", "title": "Subagent", "input": "Early main-thread update without path"},
            {"id": "parent", "title": "root", "type": "subAgentActivity", "status": "failed", "aliases": ["/root"]},
            {"id": "parent", "title": "Main reply", "output": "Late update without path"},
            {"id": "parent2", "agentPath": "/root/", "title": "Own reply", "output": "Main response"},
            {"id": "/root", "title": "Parent", "aliases": ["parent4"]},
            {"id": "parent4", "title": "Main update", "output": "Parent content"},
            {"id": "parent-call", "aliases": ["parent4"], "title": "Parent alias update"},
            {"id": "parent3", "agent_path": " /root ", "title": "Main turn"},
            real,
        ]
        normalized = normalize_subagents(records)
        self.assertEqual([record["id"] for record in normalized], ["real-child"])
        self.assertEqual(normalized[0]["title"], "Check root rendering")
        self.assertEqual(real["title"], "root")
        self.assertEqual(normalize_subagents(normalized), normalized)

    def test_saved_records_use_shared_task_names_without_mutating_other_fields(self):
        records = [
            {"id": "child1", "title": "subagent_1", "input": "Review the parser. Report bugs.", "dismissed": True},
            {"id": "child2", "title": "Ada", "input": "Inspect authentication tests", "aliases": ["spawn-call"]},
            {"id": "child3", "title": "Review parser", "titleSource": "task", "input": "Find bugs"},
            {"id": "child4", "title": "Subagent", "input": ""},
        ]
        normalized = normalize_subagents(records)
        self.assertEqual([item["title"] for item in normalized],
                         ["Review the parser", "Inspect authentication tests", "Review parser", "Subagent"])
        self.assertEqual([item["titleSource"] for item in normalized], ["prompt", "prompt", "task", "generic"])
        self.assertTrue(normalized[0]["dismissed"])
        self.assertEqual(normalized[1]["aliases"], ["spawn-call"])
        self.assertEqual(records[0]["title"], "subagent_1")
        self.assertEqual(normalize_subagents(normalized), normalized)

    def test_render_service_normalizes_supplied_records(self):
        from engine.rendering import MAX_SOURCE, render_content

        records = [{"id": "child", "title": "Subagent", "input": "Find the login flow"}]
        result = render_content({"op": "normalize_subagents", "source": json.dumps(records)})
        self.assertEqual(result, {"ok": True, "value": normalize_subagents(records)})
        for invalid in ("{}", "null", "false", "not json"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                render_content({"op": "normalize_subagents", "source": invalid})
        with self.assertRaises(ValueError):
            render_content({"op": "normalize_subagents", "source": " " * (MAX_SOURCE + 1)})
        with self.assertRaises(ValueError):
            render_content({"op": "normalize_subagents", "source": records})


if __name__ == "__main__":
    unittest.main()
