"""The mandatory per-chat task list: engine bridge, injection, prompt context and host events."""
import asyncio
import io
import json
import os
import tempfile
import unittest

from tests.mcp_inject_util import declare_no_sources
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from engine.chat import main
from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope
from engine.chat_task_mcp import (
    HINT, MAX_TASKS, MAX_TEXT, SERVER, TOKEN_ENV, TOOLS, URL_ENV, TaskBridge, current_bridge, normalize_tasks,
    prompt_with_chat_tasks, request_tasks, task_scope, tasks_for_request,
)
from engine.mcp_inject import llm_mcp
from engine.providers import _with_ask_hint
from tests.mcp_inject_util import injected_servers


def call(bridge, action, **fields):
    env = bridge.spec()["env"]
    with patch.dict(os.environ, {URL_ENV: env[URL_ENV], TOKEN_ENV: env[TOKEN_ENV]}):
        return request_tasks(action, **fields)


class TaskBridgeTests(unittest.TestCase):
    def test_tools_create_edit_complete_reopen_and_only_the_host_can_clear(self):
        changes = []
        with task_scope([], on_change=changes.append) as bridge:
            created = call(bridge, "create", text="  Scrivere   i test\n")
            self.assertTrue(created["accepted"])
            task = created["task"]
            self.assertRegex(task["id"], r"^task-[0-9a-f]{8}$")
            self.assertEqual(task["text"], "Scrivere i test")
            self.assertFalse(task["done"])
            self.assertEqual(created["tasks"], [task])
            second = call(bridge, "create", text="Aggiornare la documentazione")["task"]
            updated = call(bridge, "update", task_id=task["id"], text="Scrivere i test unitari")
            self.assertEqual(updated["task"]["text"], "Scrivere i test unitari")
            done = call(bridge, "complete", task_id=task["id"])
            self.assertTrue(done["task"]["done"])
            self.assertTrue(done["task"]["completedAt"])
            self.assertTrue(call(bridge, "complete", task_id=task["id"])["task"]["done"])
            reopened = call(bridge, "reopen", task_id=task["id"])
            self.assertFalse(reopened["task"]["done"])
            self.assertNotIn("completedAt", reopened["task"])
            listed = call(bridge, "list")
            self.assertEqual([item["id"] for item in listed["tasks"]], [task["id"], second["id"]])
            self.assertEqual(listed["total"], 2)
            for action in ("delete", "clear_completed"):
                with self.assertRaisesRegex(OSError, "Unknown task action"):
                    call(bridge, action, task_id=task["id"])
            self.assertEqual(bridge.snapshot(), listed["tasks"])
        self.assertEqual(len(changes), 6)
        self.assertEqual(changes[-1], listed["tasks"])
        for snapshot in changes:
            self.assertEqual(snapshot, normalize_tasks(snapshot))

    def test_groups_nest_subtasks_that_must_finish_first_reopen_their_group_and_move_together(self):
        changes = []
        with task_scope([], on_change=changes.append) as bridge:
            cake = call(bridge, "create", text="Fare la torta")["task"]
            apples = call(bridge, "create", text="Cuocere le mele", parent_id=cake["id"])["task"]
            dough = call(bridge, "create", text="Preparare l'impasto", parent_id=cake["id"])["task"]
            self.assertEqual((apples["parentId"], dough["parentId"]), (cake["id"], cake["id"]))
            self.assertEqual([item["id"] for item in bridge.snapshot()], [cake["id"], apples["id"], dough["id"]], "outline order")
            peel = call(bridge, "create", text="Sbucciare", parent_id=apples["id"])["task"]
            with self.assertRaisesRegex(OSError, "3 levels"):
                call(bridge, "create", text="Troppo profondo", parent_id=peel["id"])
            with self.assertRaisesRegex(OSError, "Complete its subtasks first"):
                call(bridge, "complete", task_id=cake["id"])
            with self.assertRaisesRegex(OSError, "Complete its subtasks first: " + peel["id"]):
                call(bridge, "complete", task_id=apples["id"])
            for item in (peel, apples, dough):
                call(bridge, "complete", task_id=item["id"])
            self.assertTrue(call(bridge, "complete", task_id=cake["id"])["task"]["done"])
            reopened = call(bridge, "reopen", task_id=peel["id"])
            self.assertEqual(reopened["reopened"], [apples["id"], cake["id"]], "the groups above reopen as well")
            self.assertEqual([item["done"] for item in reopened["tasks"]], [False, False, False, True])
            for item in (peel, apples, cake):
                call(bridge, "complete", task_id=item["id"])
            created = call(bridge, "create", text="Glassare", parent_id=cake["id"])
            self.assertEqual(created["reopened"], [cake["id"]], "a new open subtask reopens a completed group")
            other = call(bridge, "create", text="Apparecchiare")["task"]
            moved = call(bridge, "update", task_id=created["task"]["id"], parent_id=other["id"])
            self.assertEqual(moved["task"]["parentId"], other["id"])
            self.assertEqual([item["id"] for item in moved["tasks"]][-2:], [other["id"], created["task"]["id"]])
            top = call(bridge, "update", task_id=created["task"]["id"], parent_id="")
            self.assertNotIn("parentId", top["task"])
            with self.assertRaisesRegex(OSError, "inside itself"):
                call(bridge, "update", task_id=cake["id"], parent_id=apples["id"])
            with self.assertRaisesRegex(OSError, "inside itself"):
                call(bridge, "update", task_id=cake["id"], parent_id=cake["id"])
            with self.assertRaisesRegex(OSError, "3 levels"):
                call(bridge, "update", task_id=cake["id"], parent_id=other["id"])
            with self.assertRaisesRegex(OSError, "Provide a new text"):
                call(bridge, "update", task_id=cake["id"])
            renamed = call(bridge, "update", task_id=dough["id"], text="Impastare")
            self.assertEqual((renamed["task"]["text"], renamed["task"]["parentId"]), ("Impastare", cake["id"]))
            with self.assertRaisesRegex(OSError, "Unknown task action"):
                call(bridge, "delete", task_id=cake["id"])
            deleted = bridge.clear_completed([apples["id"], peel["id"]])
            self.assertCountEqual(deleted["cleared"], [apples["id"], peel["id"]])
            self.assertEqual([item["id"] for item in deleted["tasks"]], [cake["id"], dough["id"], other["id"], created["task"]["id"]])
        for snapshot in changes:
            self.assertEqual(snapshot, normalize_tasks(snapshot))

    def test_saved_parent_links_are_validated_and_kept_in_outline_order(self):
        raw = [{"id": "b", "text": "B", "parentId": "a"}, {"id": "a", "text": "A"}, {"id": "c", "text": "C", "parentId": "zz"},
               {"id": "d", "text": "D", "parentId": "d"}, {"id": "e", "text": "E", "parentId": "f"}, {"id": "f", "text": "F", "parentId": "e"},
               {"id": "g", "text": "G", "parentId": "b"}, {"id": "h", "text": "H", "parentId": "g"}, {"id": "i", "text": "I", "parentId": 7}]
        self.assertEqual([(item["id"], item.get("parentId")) for item in normalize_tasks(raw)],
                         [("a", None), ("b", "a"), ("g", "b"), ("c", None), ("d", None), ("e", None), ("f", "e"), ("h", None), ("i", None)])
        with task_scope(raw) as bridge:
            self.assertEqual([item["id"] for item in bridge.snapshot()], ["a", "b", "g", "c", "d", "e", "f", "h", "i"])
            prompt = prompt_with_chat_tasks("Ciao", bridge.snapshot())
            self.assertIn('"parentId": "a"', prompt)
            self.assertIn("outline order", prompt)
        self.assertIn("parent_id", HINT)

    def test_invalid_input_unknown_ids_and_limits_are_rejected_without_changing_the_list(self):
        changes = []
        with task_scope([{"id": "task-1", "text": "Existing", "done": False}], on_change=changes.append) as bridge:
            for action, fields in (("create", {"text": ""}), ("create", {"text": "x" * (MAX_TEXT + 1)}), ("create", {"text": 5}),
                                   ("update", {"task_id": "missing", "text": "New"}), ("update", {"task_id": "task-1", "text": " "}),
                                   ("delete", {"task_id": "../other"}), ("complete", {"task_id": ""}), ("reopen", {"task_id": None}),
                                   ("explode", {})):
                with self.subTest(action=action, fields=fields), self.assertRaises(OSError):
                    call(bridge, action, **fields)
            self.assertEqual(bridge.snapshot(), [{"id": "task-1", "text": "Existing", "done": False}])
            self.assertEqual(changes, [])
            with patch("engine.chat_task_mcp.MAX_TASKS", 1), self.assertRaises(OSError):
                call(bridge, "create", text="One too many")
            self.assertEqual(len(bridge.snapshot()), 1)

    def test_turns_cannot_reach_each_others_task_lists(self):
        first, second = TaskBridge(), TaskBridge()
        try:
            env = first.spec()["env"]
            with patch.dict(os.environ, {URL_ENV: env[URL_ENV], TOKEN_ENV: second.token}), self.assertRaises(OSError):
                request_tasks("create", text="Intruso")
            with patch.dict(os.environ, {URL_ENV: "http://127.0.0.1:1/other", TOKEN_ENV: env[TOKEN_ENV]}), self.assertRaises(ValueError):
                request_tasks("list")
            self.assertEqual(first.snapshot(), [])
        finally:
            first.close()
            second.close()

    def test_saved_records_are_normalized_and_capped(self):
        raw = [{"id": "task-1", "text": "  A   B ", "done": 1, "createdAt": "2026-09-22T10:00:00+00:00", "updatedAt": "\x00"},
               {"id": "bad id", "text": "x"}, {"id": "task-1", "text": "duplicate"}, {"id": "task-2", "text": "", "done": True},
               "text", None, {"id": "task-3", "text": "C", "done": True, "completedAt": "2026-09-22T11:00:00+00:00"}]
        self.assertEqual(normalize_tasks(raw), [
            {"id": "task-1", "text": "A B", "done": False, "createdAt": "2026-09-22T10:00:00+00:00"},
            {"id": "task-3", "text": "C", "done": True, "completedAt": "2026-09-22T11:00:00+00:00"},
        ])
        many = [{"id": f"task-{index}", "text": str(index)} for index in range(MAX_TASKS + 5)]
        self.assertEqual(len(normalize_tasks(many)), MAX_TASKS)
        self.assertEqual(normalize_tasks("nope"), [])


class TaskContextTests(unittest.TestCase):
    def test_prompt_section_carries_the_current_list_and_the_renderer_snapshot_wins_over_disk(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "YAAM-data/chats/own").mkdir(parents=True)
            saved = [{"id": "task-disk", "text": "From disk", "done": False}]
            (root / "YAAM-data/chats/own/own.json").write_text(json.dumps({"id": "own", "messages": [], "tasks": saved}), encoding="utf-8")
            scope = build_chat_scope({"conversationId": "own", "input": "hi"}, root)
            self.assertEqual(tasks_for_request({"conversationId": "own"}, scope), saved)
            fresh = [{"id": "task-live", "text": "From renderer", "done": True}]
            self.assertEqual(tasks_for_request({"conversationId": "own", "tasks": fresh}, scope), fresh)
            self.assertEqual(tasks_for_request({"conversationId": "own", "tasks": "invalid"}, scope), saved)
            self.assertEqual(tasks_for_request({}, None), [])
            prompt = prompt_with_chat_tasks("Hello", fresh)
            self.assertTrue(prompt.startswith("Hello\n\n[YAAM chat tasks]\n"))
            self.assertIn(json.dumps(fresh, ensure_ascii=False), prompt)
            self.assertIn("[]", prompt_with_chat_tasks("Hello", []))
            # Every message carries the mandatory protocol: read and re-check, finish what was left first,
            # extract and register, no duplicates, groups, complete, do not stop with open tasks.
            for phrase in ("Mandatory at every message", "read it first", "re-check every entry", "left unfinished",
                           "oldest first, before any new work", "or take the ones the user listed", "create_task",
                           "instead of duplicating them", "parent_id", "complete_task", "a group completes only after all its subtasks",
                           "do not end your work while tasks are open", "wait_for_user", "authoritative",
                           "cleared by the user", "suspended", "agentId and agentTitle"):
                self.assertIn(phrase, prompt)

    def test_all_providers_inject_the_task_server_only_while_a_chat_turn_owns_a_list(self):
        with tempfile.TemporaryDirectory() as folder, patch("engine.mcp_inject.Path.home", return_value=Path(folder)):
            for provider in ("openai", "claude", "grok", "qwen", "antigravity"):
                with self.subTest(provider=provider):
                    with llm_mcp(provider, []) as (argv, env):
                        self.assertNotIn(SERVER, injected_servers(provider, argv, env))
                    with task_scope() as bridge, llm_mcp(provider, []) as (argv, env):
                        servers = injected_servers(provider, argv, env)
                        self.assertIn(SERVER, servers)
                        spec = servers[SERVER]
                        self.assertEqual(spec["args"], ["-m", "engine.chat_task_mcp"])
                        self.assertEqual(spec["env"][URL_ENV], bridge.spec()["env"][URL_ENV])
                        self.assertEqual(spec["env"][TOKEN_ENV], bridge.token)
                        if provider == "antigravity":
                            self.assertEqual(json.loads(env["YAAM_REQUIRED_MCP_TOOLS"])[SERVER], list(TOOLS))
                        if provider == "openai":
                            flags = "\n".join(argv)
                            self.assertIn(f'mcp_servers.{SERVER}.default_tools_approval_mode="approve"', flags)
                        if provider in ("claude", "qwen"):
                            allowed = argv[argv.index("--allowedTools" if provider == "claude" else "--allowed-tools") + 1:]
                            for tool in TOOLS:
                                self.assertIn(f"mcp__{SERVER}__{tool}", allowed)

    def test_hint_accompanies_the_tools_only_inside_a_task_scope(self):
        self.assertNotIn("[YAAM chat tasks]", _with_ask_hint("Hello", []))
        with task_scope():
            self.assertIn(HINT, _with_ask_hint("Hello", []))
            self.assertIsNotNone(current_bridge())
        self.assertIsNone(current_bridge())
        # The hint states the same protocol, principles 1-9, for every model at every message.
        for phrase in ("at every message and for every model", "never need the user's permission",
                       "(1) At every new message read the list before anything else", "extract the tasks needed to reach the whole goal",
                       "take exactly those", "creates none", "(2) Register them with create_task before starting",
                       "(2bis) When the new message changes or extends tasks", "never duplicate a task",
                       "(2tris) While you work", "(3) Mark each task with complete_task as soon as",
                       "(4) At every new message also re-check the tasks already present",
                       "(5) Finish the open tasks left by earlier messages first, oldest first (FIFO",
                       "suspend_task for work the user drops or sets aside", "(6) Organize related tasks in groups",
                       "(7) A group can be completed only after every one of its subtasks",
                       "(8) Do not end your work on a message while tasks are open", "wait_for_user(reason)",
                       "(9) When useful, and only then, assign tasks", "assign_task(task_ids, agent_id)",
                       "at most one subagent", "unassign_task"):
            self.assertIn(phrase, HINT)
        for tool in TOOLS:
            self.assertIn(tool, HINT)

    def test_chat_transport_supplies_tasks_to_the_provider_and_forwards_changes_to_the_host(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "YAAM-data/chats/own").mkdir(parents=True)
            saved = [{"id": "task-old", "text": "Leggere la richiesta", "done": True}]
            (root / "YAAM-data/chats/own/own.json").write_text(json.dumps({"id": "own", "messages": [], "tasks": saved}), encoding="utf-8")
            captured = {}

            def provider(provider_name, model, effort, prompt, cwd, **kwargs):
                declare_no_sources()
                captured["prompt"] = prompt
                bridge = current_bridge()
                captured["bridge"] = bridge is not None
                captured["initial"] = bridge.snapshot()
                # The model calls the MCP tools during its turn.
                created = call(bridge, "create", text="Rispondere all'utente")
                call(bridge, "complete", task_id=created["task"]["id"])
                return {"code": 0, "stdout": "done", "output": "done", "stderr": ""}

            payload = {"requestId": "tasks-1", "conversationId": "own", "provider": "claude", "prompt": "hello",
                       "input": "hello", "sourceText": "hello", "cwd": str(root)}
            output = io.StringIO()
            with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), \
                    patch("engine.chat.run_llm_cli", side_effect=provider):
                self.assertEqual(main(), 0)
            events = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertTrue(captured["bridge"])
            self.assertEqual(captured["initial"], saved)
            self.assertIn("[YAAM chat tasks]", captured["prompt"])
            self.assertIn("Leggere la richiesta", captured["prompt"])
            updates = [event["tasks"] for event in events if event["type"] == "tasks"]
            self.assertEqual(len(updates), 2)
            self.assertEqual([item["text"] for item in updates[-1]], ["Leggere la richiesta", "Rispondere all'utente"])
            self.assertTrue(all(item["done"] for item in updates[-1]))
            self.assertEqual(events[-1]["result"]["requestId"], "tasks-1")
            self.assertIsNone(current_bridge())
            # Without a conversation there is no task list, no tools and no prompt section.
            captured.clear()
            with patch("sys.stdin", io.StringIO(json.dumps({"requestId": "r2", "provider": "claude", "prompt": "hello", "cwd": str(root)}))), \
                    redirect_stdout(io.StringIO()), patch("engine.chat.run_llm_cli", side_effect=lambda *a, **k: (captured.setdefault("bridge", current_bridge()), {"code": 0, "stdout": "", "output": "", "stderr": ""})[1]):
                self.assertEqual(main(), 0)
            self.assertIsNone(captured["bridge"])

    def test_real_mcp_stdio_protocol_updates_the_engine_bridge(self):
        try:
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
        except ImportError:
            self.skipTest("MCP client not installed for this interpreter")

        async def exercise(spec):
            async with stdio_client(StdioServerParameters(command=spec["command"], args=spec["args"], env=spec["env"])) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    listed = await session.list_tools()
                    self.assertEqual(set(TOOLS), {tool.name for tool in listed.tools})
                    self.assertNotIn("delete_task", TOOLS)
                    created = await session.call_tool("create_task", {"text": "Verificare il protocollo"})
                    self.assertFalse(created.is_error)
                    task = json.loads(created.content[0].text)["task"]
                    step = await session.call_tool("create_task", {"text": "Un passo", "parent_id": task["id"]})
                    self.assertFalse(step.is_error)
                    step_id = json.loads(step.content[0].text)["task"]["id"]
                    blocked = await session.call_tool("complete_task", {"task_id": task["id"]})
                    self.assertTrue(blocked.is_error)
                    self.assertIn("Complete its subtasks first", blocked.content[0].text)
                    partial = await session.call_tool("complete_task", {"task_id": step_id})
                    self.assertFalse(partial.is_error)
                    self.assertNotIn("nextStep", partial.structured_content)
                    done = await session.call_tool("complete_task", {"task_id": task["id"]})
                    self.assertFalse(done.is_error)
                    self.assertNotIn("update_message", done.structured_content["nextStep"])
                    self.assertIn("ordinary final", done.structured_content["nextStep"])
                    moved = await session.call_tool("update_task", {"task_id": step_id, "parent_id": ""})
                    self.assertFalse(moved.is_error)
                    self.assertNotIn("parentId", json.loads(moved.content[0].text)["task"])
                    refused = await session.call_tool("delete_task", {"task_id": task["id"]})
                    self.assertTrue(refused.is_error)
                    listed = await session.call_tool("list_tasks", {})
                    self.assertEqual([item["done"] for item in json.loads(listed.content[0].text)["tasks"]], [True, True])
                    later = json.loads((await session.call_tool("create_task", {"text": "Rimandare"})).content[0].text)["task"]
                    suspended = await session.call_tool("suspend_task", {"task_id": later["id"]})
                    self.assertTrue(json.loads(suspended.content[0].text)["task"]["suspended"])
                    resumed = await session.call_tool("resume_task", {"task_id": later["id"]})
                    self.assertNotIn("suspended", json.loads(resumed.content[0].text)["task"])
                    assigned = await session.call_tool("assign_task", {"task_ids": later["id"], "agent_id": "agent-stdio"})
                    self.assertFalse(assigned.is_error, assigned.content[0].text)
                    self.assertEqual(json.loads(assigned.content[0].text)["task"]["agentTitle"], "Controllare lo stdio")
                    released = await session.call_tool("unassign_task", {"task_ids": [later["id"]]})
                    self.assertEqual(json.loads(released.content[0].text)["unassigned"], [later["id"]])
                    waiting = await session.call_tool("wait_for_user", {"reason": "Serve la tua scelta"})
                    self.assertTrue(json.loads(waiting.content[0].text)["waitingForUser"])

        from engine.subagent_name_mcp import naming_scope
        with naming_scope(history=[{"id": "agent-stdio", "title": "Controllare lo stdio"}]), task_scope() as bridge:
            asyncio.run(exercise(bridge.spec()))
            self.assertEqual([item["text"] for item in bridge.snapshot()], ["Verificare il protocollo", "Un passo", "Rimandare"])
            self.assertEqual(bridge.awaiting_user, "Serve la tua scelta")


class TaskProtocolTests(unittest.TestCase):
    """The principles the engine can enforce: duplicates, FIFO, suspension, subagents, waiting, emptying."""

    def test_an_open_duplicate_is_refused_but_a_rewrite_a_completed_twin_or_another_group_is_accepted(self):
        with task_scope([]) as bridge:
            first = call(bridge, "create", text="Scrivere i test")["task"]
            with self.assertRaisesRegex(OSError, "already exists: " + first["id"]):
                call(bridge, "create", text="  scrivere   I TEST ")
            group = call(bridge, "create", text="Gruppo")["task"]
            self.assertTrue(call(bridge, "create", text="Scrivere i test", parent_id=group["id"])["accepted"])
            call(bridge, "complete", task_id=first["id"])
            self.assertTrue(call(bridge, "create", text="Scrivere i test")["accepted"], "a completed twin is history, not a duplicate")
            self.assertEqual(call(bridge, "update", task_id=first["id"], text="Scrivere i test di integrazione")["task"]["text"],
                             "Scrivere i test di integrazione")

    def test_duplicate_edits_moves_and_reopens_are_atomic(self):
        model = TaskBridge(start_server=False)
        first = model.create("First")["task"]["id"]
        other = model.create("Other")["task"]["id"]
        child = model.create("First", other)["task"]["id"]
        for identity, change in [(other, {"text": "  FIRST "}), (child, {"parent_id": ""})]:
            before = model.snapshot()
            with self.assertRaisesRegex(ValueError, first):
                model.update(identity, **change)
            self.assertEqual(model.snapshot(), before)
        model.complete(first)
        twin = model.create("First")["task"]["id"]
        before = model.snapshot()
        with self.assertRaisesRegex(ValueError, twin):
            model.reopen(first)
        with self.assertRaisesRegex(ValueError, twin):
            model.create("Nested", first)
        self.assertEqual(model.snapshot(), before)

    def test_new_work_and_reparenting_cannot_jump_the_fifo_queue(self):
        model = TaskBridge(start_server=False)
        group = model.create("Finished group")["task"]["id"]
        model.complete(group)
        first = model.create("Earlier work")["task"]["id"]
        second = model.create("Second")["task"]["id"]
        model.begin_message()
        new = model.create("New step", group)["task"]["id"]
        model.update(second, parent_id=group)
        self.assertEqual([item["id"] for item in model.actionable()], [first, second, new])
        for identity in (new, second):
            with self.assertRaisesRegex(ValueError, first):
                model.complete(identity)
        for identity in (first, second, new, group):
            model.complete(identity)

    def test_open_tasks_of_earlier_messages_complete_first_in_list_order_unless_suspended(self):
        with task_scope([]) as bridge:
            old_a = call(bridge, "create", text="Vecchio A")["task"]
            old_group = call(bridge, "create", text="Vecchio gruppo")["task"]
            old_step = call(bridge, "create", text="Passo vecchio", parent_id=old_group["id"])["task"]
            old_b = call(bridge, "create", text="Vecchio B")["task"]
            # Within the message that created them, the model orders its own work freely.
            call(bridge, "complete", task_id=old_b["id"])
            call(bridge, "reopen", task_id=old_b["id"])
            bridge.begin_message()  # a new user message arrives with four open tasks
            new = call(bridge, "create", text="Nuovo lavoro")["task"]
            with self.assertRaisesRegex(OSError, r"FIFO\): " + old_a["id"]) as refused:
                call(bridge, "complete", task_id=new["id"])
            for item in (old_step, old_b):
                self.assertIn(item["id"], str(refused.exception))
            with self.assertRaisesRegex(OSError, "FIFO"):
                call(bridge, "complete", task_id=old_b["id"])  # oldest first among the earlier ones too
            call(bridge, "complete", task_id=old_a["id"])
            # A step added now to an earlier group is earlier work as well, and precedes Vecchio B.
            added = call(bridge, "create", text="Passo aggiunto", parent_id=old_group["id"])["task"]
            with self.assertRaisesRegex(OSError, old_step["id"]):
                call(bridge, "complete", task_id=added["id"])
            call(bridge, "complete", task_id=old_step["id"])
            with self.assertRaisesRegex(OSError, added["id"]):
                call(bridge, "complete", task_id=old_b["id"])
            call(bridge, "complete", task_id=added["id"])
            call(bridge, "complete", task_id=old_group["id"])
            # The user explicitly set Vecchio B aside: the new work can complete.
            self.assertTrue(call(bridge, "suspend", task_id=old_b["id"])["task"]["suspended"])
            self.assertTrue(call(bridge, "complete", task_id=new["id"])["task"]["done"])
            resumed = call(bridge, "resume", task_id=old_b["id"])["task"]
            self.assertNotIn("suspended", resumed)
            done = call(bridge, "complete", task_id=old_b["id"])["task"]
            self.assertTrue(done["done"])
            with self.assertRaisesRegex(OSError, "cannot be suspended"):
                call(bridge, "suspend", task_id=old_b["id"])

    def test_a_suspended_group_sets_its_subtasks_aside_and_completing_a_suspended_task_clears_it(self):
        from engine.chat_task_mcp import actionable_tasks, suspended_ids
        with task_scope([]) as bridge:
            group = call(bridge, "create", text="Gruppo")["task"]
            step = call(bridge, "create", text="Passo", parent_id=group["id"])["task"]
            other = call(bridge, "create", text="Altro")["task"]
            call(bridge, "suspend", task_id=group["id"])
            snapshot = bridge.snapshot()
            self.assertEqual(suspended_ids(snapshot), {group["id"], step["id"]})
            self.assertEqual([item["id"] for item in actionable_tasks(snapshot)], [other["id"]])
            self.assertEqual(call(bridge, "resume", task_id=step["id"])["task"]["id"], step["id"])
            self.assertEqual(call(bridge, "suspend", task_id=step["id"])["task"]["suspended"], True)
            done = call(bridge, "complete", task_id=step["id"])["task"]
            self.assertTrue(done["done"])
            self.assertNotIn("suspended", done)
            self.assertNotIn("suspendedAt", done)
            # Its only subtask is done: the suspended group is actionable once resumed.
            call(bridge, "resume", task_id=group["id"])
            self.assertEqual([item["id"] for item in bridge.actionable()], [group["id"], other["id"]])

    def test_tasks_are_assigned_moved_and_unassigned_one_subagent_at_a_time(self):
        from engine.subagent_name_mcp import naming_scope
        history = [{"id": "agent-a", "title": "Verificare i test", "aliases": ["call-a"]}]
        with naming_scope(history=history) as names, task_scope([]) as bridge:
            one = call(bridge, "create", text="Uno")["task"]
            two = call(bridge, "create", text="Due")["task"]
            assigned = call(bridge, "assign", task_ids=[one["id"], two["id"], one["id"]], agent_id="call-a")
            self.assertEqual(assigned["assigned"], [one["id"], two["id"]])
            self.assertEqual(assigned["agent"], {"id": "agent-a", "title": "Verificare i test"}, "an alias resolves to the agent")
            self.assertEqual([(item["agentId"], item["agentTitle"]) for item in assigned["tasks"]], [("agent-a", "Verificare i test")] * 2)
            self.assertTrue(all(item["assignedAt"] for item in assigned["tasks"]))
            # A title alone is not evidence of a native spawn.
            names.report("agent-b", "Scrivere la documentazione")
            with self.assertRaisesRegex(OSError, "Unknown subagent ID"):
                call(bridge, "assign", task_ids=two["id"], agent_id="agent-b")
            from engine.subagent_name_mcp import attach_hub
            from engine.subagents import SubagentHub
            hub = SubagentHub()
            attach_hub(hub)
            hub.ensure("agent-b", prompt="Scrivere la documentazione")
            moved = call(bridge, "assign", task_ids=two["id"], agent_id="agent-b")
            self.assertEqual(moved["moved"], [{"taskId": two["id"], "fromAgentId": "agent-a"}])
            listed = {item["id"]: item for item in call(bridge, "list")["tasks"]}
            self.assertEqual((listed[one["id"]]["agentId"], listed[two["id"]]["agentId"]), ("agent-a", "agent-b"))
            with self.assertRaisesRegex(OSError, "Unknown subagent ID"):
                call(bridge, "assign", task_ids=[one["id"]], agent_id="nobody")
            with self.assertRaisesRegex(OSError, "Unknown task ID"):
                call(bridge, "assign", task_ids=[one["id"], "task-missing"], agent_id="agent-a")
            self.assertEqual(bridge.snapshot()[0]["agentId"], "agent-a", "a refused assignment changes nothing")
            for fields in ({"task_ids": [], "agent_id": "agent-a"}, {"task_ids": 5, "agent_id": "agent-a"},
                           {"task_ids": [one["id"]], "agent_id": ""}, {"task_ids": [one["id"]], "agent_id": "a\nb"}):
                with self.subTest(fields=fields), self.assertRaises(OSError):
                    call(bridge, "assign", **fields)
            released = call(bridge, "unassign", task_ids=[one["id"], two["id"]])
            self.assertEqual(released["unassigned"], [one["id"], two["id"]])
            self.assertTrue(all("agentId" not in item and "agentTitle" not in item and "assignedAt" not in item
                                for item in released["tasks"]))
            self.assertEqual(call(bridge, "unassign", task_ids=one["id"])["unassigned"], [])
        with task_scope([]) as bridge:
            task = call(bridge, "create", text="Senza subagenti")["task"]
            with self.assertRaisesRegex(OSError, "Only the chat that spawned"):
                call(bridge, "assign", task_ids=[task["id"]], agent_id="agent-a")

    def test_waiting_for_the_user_lasts_until_the_next_user_message(self):
        with task_scope([]) as bridge:
            task = call(bridge, "create", text="Chiedere il nome del file")["task"]
            with self.assertRaisesRegex(OSError, "what you need"):
                call(bridge, "wait", reason="  ")
            waiting = call(bridge, "wait", reason="Quale file devo usare?")
            self.assertEqual((waiting["waitingForUser"], waiting["openTasks"]), (True, [task["id"]]))
            self.assertEqual(bridge.awaiting_user, "Quale file devo usare?")
            bridge.begin_message()
            self.assertEqual(bridge.awaiting_user, "")

    def test_the_user_empties_only_completed_tasks_and_their_completed_subtrees(self):
        from engine.chat_task_mcp import removable_completed
        changes = []
        with task_scope([], on_change=changes.append) as bridge:
            done = call(bridge, "create", text="Fatto")["task"]
            group = call(bridge, "create", text="Gruppo aperto")["task"]
            step_done = call(bridge, "create", text="Passo fatto", parent_id=group["id"])["task"]
            step_open = call(bridge, "create", text="Passo aperto", parent_id=group["id"])["task"]
            closed = call(bridge, "create", text="Gruppo chiuso")["task"]
            inner = call(bridge, "create", text="Interno", parent_id=closed["id"])["task"]
            for item in (done, step_done, inner, closed):
                call(bridge, "complete", task_id=item["id"])
            snapshot = bridge.snapshot()
            self.assertEqual(removable_completed(snapshot), {done["id"], step_done["id"], closed["id"], inner["id"]})
            self.assertEqual(removable_completed(snapshot, {closed["id"]}), set(), "a group goes only with its whole subtree")
            before = len(changes)
            partial = bridge.clear_completed([done["id"], "task-unknown", 7])
            self.assertEqual(partial["cleared"], [done["id"]])
            self.assertEqual(len(changes), before + 1)
            result = bridge.clear_completed(None)
            self.assertEqual(sorted(result["cleared"]), sorted([step_done["id"], closed["id"], inner["id"]]))
            self.assertEqual([item["id"] for item in bridge.snapshot()], [group["id"], step_open["id"]])
            self.assertEqual(changes[-1], bridge.snapshot())
            self.assertEqual(bridge.clear_completed([])["cleared"], [])
            self.assertEqual(len(changes), before + 2, "nothing to empty sends no change")

    def test_saved_suspensions_and_assignments_are_normalized_and_a_done_group_with_open_steps_reopens(self):
        raw = [{"id": "g", "text": "Gruppo", "done": True, "completedAt": "2026-09-29T10:00:00+00:00"},
               {"id": "s", "text": "Passo", "done": False, "parentId": "g", "suspended": True, "suspendedAt": "2026-09-29T10:01:00+00:00",
                "agentId": "agent-1", "agentTitle": "  Verificare   i test ", "assignedAt": "2026-09-29T10:02:00+00:00"},
               {"id": "d", "text": "Fatto", "done": True, "suspended": True, "suspendedAt": "x", "agentId": " spaced ", "assignedAt": "y"},
               {"id": "e", "text": "Senza titolo", "agentId": "agent-2", "agentTitle": 5, "suspended": "yes"}]
        self.assertEqual(normalize_tasks(raw), [
            {"id": "g", "text": "Gruppo", "done": False},
            {"id": "s", "text": "Passo", "done": False, "parentId": "g", "suspended": True, "suspendedAt": "2026-09-29T10:01:00+00:00",
             "agentId": "agent-1", "agentTitle": "Verificare i test", "assignedAt": "2026-09-29T10:02:00+00:00"},
            {"id": "d", "text": "Fatto", "done": True},
            {"id": "e", "text": "Senza titolo", "done": False, "agentId": "agent-2"},
        ])


class TaskContinuationTests(unittest.TestCase):
    """Principle 8: a user message's work does not end while its task list has open work."""

    class Transport:
        def __init__(self):
            import queue
            import threading
            self.closed = threading.Event()
            self.messages = queue.Queue()

        def receive_message(self, timeout=0):
            return None

    def setUp(self):
        from engine import runtime
        runtime.reset()
        self.addCleanup(runtime.reset)
        self.events = []

    def session(self, bridge):
        from engine.live_chat import LiveChatSession
        session = LiveChatSession({"requestId": "turn-1"}, self.Transport(), self.events.append, None)
        session.task_bridge = bridge
        return session

    def test_list_only_request_preserves_open_tasks_and_group_after_requested_completion(self):
        with task_scope([]) as bridge:
            call(bridge, "create", text="Test Task 1")
            group = call(bridge, "create", text="Test Task Group 1")["task"]
            call(bridge, "create", text="Test Task 2", parent_id=group["id"])
            third = call(bridge, "create", text="Test Task 3", parent_id=group["id"])["task"]
            call(bridge, "complete", task_id=third["id"])
            call(bridge, "create", text="Test Task 4")
            call(bridge, "create", text="Test Task 5")
            call(bridge, "wait", reason="Richieste solo modifiche alla lista; attendo ulteriori istruzioni.")
            session = self.session(bridge)
            self.assertIsNone(session.task_continuation({"code": 0}, {}))
            saved = bridge.snapshot()
            self.assertEqual(len(saved), 6)
            self.assertEqual([task["id"] for task in saved if task["done"]], [third["id"]])
            self.assertEqual([task["parentId"] for task in saved if "parentId" in task], [group["id"], group["id"]])
            self.assertFalse(any(task.get("suspended") for task in saved))
            session.begin_user_message()
            self.assertIsNotNone(session.task_continuation({"code": 0}, {}), "The pause must not disable later work")

    def test_open_tasks_continue_the_same_message_until_done_then_the_turn_completes_with_all_output(self):
        from engine.live_provider import next_idle
        with task_scope([]) as bridge:
            first = call(bridge, "create", text="Primo passo")["task"]
            second = call(bridge, "create", text="Secondo passo")["task"]
            call(bridge, "complete", task_id=first["id"])
            session = self.session(bridge)
            item = next_idle(session, {"code": 0, "stdout": "Parte 1", "output": "Parte 1", "stderr": ""}, object(), state={})
            self.assertEqual((item["automatic"], item["requestId"], item["taskContinuation"]), (True, "turn-1", 1))
            self.assertIn("[YAAM open tasks]", item["message"])
            self.assertIn(second["id"], item["message"])
            self.assertNotIn(first["id"], item["message"])
            self.assertIn("automatic continuation 1", item["message"])
            self.assertIn("wait_for_user", item["message"])
            self.assertFalse(session.completed, "the turn is still running for the host")
            self.assertEqual(self.events, [{"requestId": "turn-1", "type": "chunk", "text": "\n\n"},
                                           {"requestId": "turn-1", "type": "tasks_continuation", "attempt": 1,
                                            "openTaskIds": [second["id"]]}])
            session.activate_followup(item, active=False)
            self.assertEqual(session.request_id, "turn-1")
            call(bridge, "complete", task_id=second["id"])
            self.assertIsNone(session.task_continuation({"code": 0}, {}))
            session.complete_turn({"code": 0, "stdout": "Parte 2", "output": "Parte 2", "stderr": "diagnostica"})
            result = [event for event in self.events if event.get("type") == "result"][-1]["result"]
            self.assertEqual((result["stdout"], result["output"], result["stderr"]), ("Parte 1\n\nParte 2", "Parte 1\n\nParte 2", "diagnostica"))
            self.assertTrue(result["ok"])

    def test_open_task_waits_for_its_native_child_in_the_original_request(self):
        from engine.live_provider import next_idle
        from engine.subagents import SubagentHub
        hub = SubagentHub()
        hub.ensure("child", prompt="Work")
        with task_scope([]) as bridge:
            bridge.create("Verify child")
            session = self.session(bridge)
            def child_finished():
                self.assertFalse(session.completed)
                hub.complete("child", output="Done")
            item = next_idle(session, {"code": 0}, object(), on_tick=child_finished, state={"subagents": hub})
            self.assertEqual(item["requestId"], session.request_id)
            self.assertTrue(item["automatic"])
            self.assertFalse(any(event["type"] == "result" for event in self.events))

    def test_continuation_ends_on_wait_failure_stop_or_new_input(self):
        from engine.subagents import SubagentHub
        with task_scope([]) as bridge:
            call(bridge, "create", text="Aperto")
            session = self.session(bridge)
            for result in ({"code": 1}, {"code": 0, "cancelled": True}):
                with self.subTest(result=result):
                    self.assertIsNone(session.task_continuation(result, {}))
            hub = SubagentHub()
            hub.ensure("child", prompt="Lavora")
            self.assertIsNone(session.task_continuation({"code": 0}, {"subagents": hub}), "YAAM wakes the parent on child changes")
            hub.complete("child", output="Fatto")
            self.assertTrue(hub.has_unresolved())
            self.assertIsNotNone(session.task_continuation({"code": 0}, {"subagents": hub}),
                                 "a stopped child awaiting review does not wake the parent: its open tasks do")
            session.interactions.messages.put({"type": "followup", "payload": {}})
            self.assertIsNone(session.task_continuation({"code": 0}, {}), "the user's new message comes first")
            session.interactions.messages.get()
            self.assertIsNotNone(session.task_continuation({"code": 0}, {}))
            for attempt in range(3, 8):
                call(bridge, "update", task_id=bridge.snapshot()[0]["id"], text=f"Passo {attempt}")
                self.assertEqual(session.task_continuation({"code": 0}, {})["taskContinuation"], attempt)
            for _ in range(2):
                self.assertIsNotNone(session.task_continuation({"code": 0}, {}))
            stalled = {"code": 0}
            self.assertIsNone(session.task_continuation(stalled, {}))
            self.assertEqual(stalled["code"], 1)
            self.assertIn("Retry", stalled["errorKey"])
            self.assertFalse(bridge.snapshot()[0]["done"])
            session.activate_followup({"requestId": "turn-2", "scope": None, "message": "Nuovo messaggio"}, active=False)
            self.assertEqual(session.task_continuations, 0, "a new user message has its own continuations")
            call(bridge, "wait", reason="Serve una decisione")
            self.assertIsNone(session.task_continuation({"code": 0}, {}))
            session.activate_followup({"requestId": "turn-3", "scope": None, "message": "Ecco la decisione"}, active=False)
            self.assertIsNotNone(session.task_continuation({"code": 0}, {}), "the wait ends with the user's answer")
            call(bridge, "suspend", task_id=bridge.snapshot()[0]["id"])
            session.activate_followup({"requestId": "turn-4", "scope": None, "message": "Sospendilo"}, active=False)
            self.assertIsNone(session.task_continuation({"code": 0}, {}), "suspended work is not open work")
            session.typing_hints = True
            self.assertIsNone(session.task_continuation({"code": 0}, {}))
        self.assertIsNone(self.session(None).task_continuation({"code": 0}, {}), "no task list, no continuation")

    def test_host_empties_completed_tasks_through_the_engine_pipe_before_later_messages(self):
        import threading
        from engine.chat_interactions import ChatInteractions
        read, write = os.pipe()
        source = os.fdopen(read, "r")
        self.addCleanup(source.close)
        interactions = ChatInteractions(source, lambda event: None)
        received = threading.Event()
        with task_scope([{"id": "task-done", "text": "Fatto", "done": True}, {"id": "task-open", "text": "Aperto"}]) as bridge:
            def apply(message):
                bridge.clear_completed(message.get("taskIds"))
                received.set()
            with os.fdopen(write, "w") as pipe:
                pipe.write(json.dumps({"type": "tasks_control", "action": "clear_completed", "taskIds": ["task-done"]}) + "\n")
                pipe.write(json.dumps({"type": "followup", "payload": {"requestId": "later"}}) + "\n")
                pipe.flush()
                self.assertEqual(interactions.receive_message(timeout=5)["type"], "followup", "the control is not a message")
                interactions.bind_tasks_control(apply)
                self.assertTrue(received.is_set(), "a click received during startup was applied before the prompt")
            self.assertEqual([item["id"] for item in bridge.snapshot()], ["task-open"])
        self.assertIsNone(interactions.receive_message(timeout=5), "the reader ends with the pipe")
        interactions.close()

    def test_chat_turn_wires_the_task_list_to_the_host_pipe_and_to_its_live_session(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "YAAM-data/chats/own").mkdir(parents=True)
            saved = [{"id": "task-done", "text": "Fatto", "done": True}, {"id": "task-open", "text": "Aperto", "done": False}]
            (root / "YAAM-data/chats/own/own.json").write_text(json.dumps({"id": "own", "messages": [], "tasks": saved}), encoding="utf-8")
            captured = {}
            import engine.chat as chat_module
            original = chat_module.ChatInteractions

            class Recorder(original):
                def __init__(self, *args, **kwargs):
                    super().__init__(*args, **kwargs)
                    captured["interactions"] = self

            def provider(provider_name, model, effort, prompt, cwd, **kwargs):
                declare_no_sources()
                captured["interactions"].on_tasks_control({"type": "tasks_control", "action": "clear_completed", "taskIds": ["task-done"]})
                captured["interactions"].on_tasks_control({"type": "tasks_control", "action": "unknown"})
                captured["snapshot"] = current_bridge().snapshot()
                return {"code": 0, "stdout": "ok", "output": "ok", "stderr": ""}

            payload = {"requestId": "tasks-2", "conversationId": "own", "provider": "claude", "prompt": "hello",
                       "input": "hello", "sourceText": "hello", "cwd": str(root)}
            output = io.StringIO()
            with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), \
                    patch("engine.chat.ChatInteractions", Recorder), patch("engine.chat.run_llm_cli", side_effect=provider):
                self.assertEqual(main(), 0)
            self.assertEqual([item["id"] for item in captured["snapshot"]], ["task-open"])
            updates = [json.loads(line)["tasks"] for line in output.getvalue().splitlines() if json.loads(line)["type"] == "tasks"]
            self.assertEqual([[item["id"] for item in update] for update in updates], [["task-open"]])


if __name__ == "__main__":
    unittest.main()
