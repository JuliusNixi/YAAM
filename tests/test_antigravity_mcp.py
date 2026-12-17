"""AGY request metadata crosses real stdio and authenticated HTTP transports."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
import uuid

from engine.antigravity_mcp import AntigravityMCPRouter, CONVERSATION, PARENT, request_metadata, authorize_from_hook
from engine.native_mcp_routing import HOOK_FIELD
from engine.chat_scope import build_chat_scope
from engine.project_layout import chat_file
from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope

ISOLATION = "YAAM_conversation_isolation_sys"
TASKS = "YAAM_task_chat_sys"


class AntigravityMetadataTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="yaam-agy-meta-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.parent_id = str(uuid.uuid4())
        self.parent = self.write_chat("parent", messages=[], tasks=[{"id": "private", "text": "Private parent task"}])
        self.scope = build_chat_scope({"conversationId": "parent"}, self.root)
        self.scope["native_parent_agent_id"] = self.parent_id
        self.children = {}
        for _ in range(2):
            native = str(uuid.uuid4())
            snapshot = capture_subagent_scope(self.scope, native, provider="antigravity")
            child = snapshot["childChatId"]
            persist_subagent_scope(self.root, child, snapshot)
            self.write_chat(child, subagentOrigin={"chatId": "parent", "id": native}, messages=[], tasks=[])
            self.children[native] = child
        self.router = AntigravityMCPRouter(self.scope)
        self.addCleanup(self.router.close)

    def write_chat(self, identity, **fields):
        path = chat_file(self.root, identity)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"id": identity, **fields}))
        return path

    def meta(self, identity=None):
        identity = identity or self.parent_id
        return {CONVERSATION: identity, "progressToken": str(uuid.uuid4()) + ":2",
            **({PARENT: self.parent_id} if identity != self.parent_id else {})}

    def call(self, identity=None, tool="get_conversation_scope", arguments=None, server=ISOLATION, metadata=None):
        return self.router.redeem(server, tool, arguments or {}, metadata or self.meta(identity))

    def test_concurrent_identical_calls_keep_all_three_scopes_separate(self):
        callers = [self.parent_id, *self.children] * 8
        with ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(self.call, callers))
        for identity, result in zip(callers, results):
            if identity == self.parent_id:
                self.assertEqual(result, {"parent": True})
            else:
                self.assertEqual(result["result"]["chatId"], self.children[identity])

    def test_missing_unknown_foreign_and_root_with_parent_are_rejected(self):
        child = next(iter(self.children))
        candidates = ({}, {CONVERSATION: child}, {**self.meta(child), PARENT: str(uuid.uuid4())},
            self.meta(str(uuid.uuid4())), {**self.meta(), PARENT: self.parent_id})
        for metadata in candidates:
            with self.subTest(metadata=metadata), self.assertRaises(ValueError):
                self.router.redeem(ISOLATION, "get_conversation_scope", {}, metadata)
        self.router.scope.pop("native_parent_agent_id")
        with self.assertRaisesRegex(ValueError, "init"):
            self.call()

    def test_replay_rejected_and_parent_transcript_remains_private(self):
        child = next(iter(self.children))
        metadata = self.meta(child)
        self.call(child, metadata=metadata)
        with self.assertRaisesRegex(ValueError, "consumed"):
            self.call(child, metadata=metadata)
        with self.assertRaises(ValueError):
            self.call(child, "read_authorized_file", {"path": str(self.parent)})

    def test_child_task_mutation_does_not_change_parent_or_sibling(self):
        first, second = self.children
        result = self.call(first, "create_task", {"text": "Native child task"}, server=TASKS)["result"]
        self.assertTrue(result["accepted"])
        self.assertEqual(self.call(second, "list_tasks", server=TASKS)["result"]["tasks"], [])
        self.assertEqual(json.loads(self.parent.read_text())["tasks"][0]["text"], "Private parent task")
        self.assertEqual(self.call(first, "list_tasks", server=TASKS)["result"]["tasks"][0]["text"], "Native child task")

    def test_context_metadata_has_no_model_arguments_fallback(self):
        native = self.meta(next(iter(self.children)))
        self.assertEqual(request_metadata(SimpleNamespace(request_context=SimpleNamespace(meta=native))), native)
        for invalid in (None, {"_meta": native}, SimpleNamespace(arguments={"_meta": native})):
            with self.assertRaises(ValueError):
                request_metadata(invalid)

    def test_archived_child_is_rechecked_before_each_call(self):
        child = next(iter(self.children))
        self.call(child)
        self.write_chat(self.children[child], archived=True, messages=[])
        with self.assertRaises(ValueError):
            self.call(child)

    def test_native_hook_admission_uses_own_scope_and_has_no_rewrite(self):
        child = next(iter(self.children))
        event = {"conversationId": child, "toolCall": {"name": "call_mcp_tool", "args": {
            "ServerName": ISOLATION, "ToolName": "get_conversation_scope", "Arguments": {}}}}
        scope = {**self.scope, HOOK_FIELD: self.router.hook_config()}
        self.assertEqual(authorize_from_hook(scope, event), {"decision": "allow"})
        event["conversationId"] = str(uuid.uuid4())
        with self.assertRaises(ValueError):
            authorize_from_hook(scope, event)

    def test_real_stdio_context_metadata_routes_interleaved_calls(self):
        # The shared guard's integration is a separate, reviewable patch. The
        # actual dedicated adapter is loaded around a real SDK server here.
        observed = []
        redeem = self.router.redeem
        def capture(**kwargs):
            observed.append(kwargs)
            return redeem(**kwargs)
        self.router.redeem = capture
        bootstrap = self.root / "server.py"
        bootstrap.write_text(
            "import sys\n" + f"sys.path.insert(0,{str(Path(__file__).resolve().parents[1])!r})\n" +
            "from mcp.server import MCPServer\nfrom engine.antigravity_mcp import guard_server\n" +
            "from mcp_types import CallToolResult, TextContent\n" +
            f"server=MCPServer({ISOLATION!r})\n" +
            "@server.tool()\ndef get_conversation_scope() -> CallToolResult:\n return CallToolResult(content=[TextContent(type='text',text='parent')], structured_content={'chatId':'parent'})\n" +
            "guard_server(server).run()\n")

        async def exercise():
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
            async with stdio_client(StdioServerParameters(command=sys.executable, args=[str(bootstrap)],
                    env=self.router.env())) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    missing = await session.call_tool("get_conversation_scope", {})
                    self.assertTrue(missing.is_error)
                    identities = [self.parent_id, *self.children] * 3
                    results = await asyncio.gather(*(session.call_tool("get_conversation_scope", {},
                        meta=self.meta(identity)) for identity in identities))
                    for identity, result in zip(identities, results):
                        self.assertFalse(result.is_error, (result, observed))
                        self.assertEqual(result.structured_content["chatId"], self.children.get(identity, "parent"))
                    spoof = await session.call_tool("get_conversation_scope", {"_meta": self.meta()},
                        meta=self.meta(next(iter(self.children))))
                    self.assertTrue(spoof.is_error)
        asyncio.run(asyncio.wait_for(exercise(), timeout=30))


if __name__ == "__main__":
    unittest.main()
