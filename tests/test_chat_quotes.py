import asyncio
import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from engine.chat_quotes import normalize, read_quote, resolve, utf16
from engine.chat_scope import build_chat_scope
from engine.conversation_isolation_mcp import SERVER, TOOLS, server_spec
from engine.project_layout import chat_file


class ChatQuoteTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="YAAM-quotes-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.message = {"id": "message-source", "role": "assistant", "content": "start 😀 selected end"}
        self.ref = self.make_ref("current", self.message, "😀 selected")
        self.own = {"id": "current", "messages": [self.message,
            {"id": "message-user", "role": "user", "content": "", "promptText": "", "quotes": [self.ref]}]}
        self.write(self.own)
        self.scope = build_chat_scope({"conversationId": "current"}, self.root)

    def write(self, chat):
        target = chat_file(self.root, chat["id"])
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(chat))
        return target

    def make_ref(self, identity, message, text, field="content"):
        start = len(utf16(message[field][:message[field].index(text)])) // 2
        return {"version": 1, "chatId": identity, "messageId": message["id"], "field": field,
                "parts": [{"start": start, "end": start + len(utf16(text)) // 2}],
                "digest": "sha256:" + hashlib.sha256(utf16(text)).hexdigest()}

    def test_resolver_and_normalizer_match_browser_digest_parts_and_code_units(self):
        js = Path(__file__).resolve().parents[1] / "src/renderer/js/chat-quotes.js"
        for text in ("one **two** [three](https://secret.invalid)", "😀 emoji", "\ud800 literal", "    indented 😀\n", " trailing space "):
            message = {"id": "native-answer:child", "role": "assistant", "content": text}
            selected = "one two three" if "**" in text else text
            script = "const q=require(process.argv[1]);const m=JSON.parse(process.argv[2]);process.stdout.write(JSON.stringify(q.create(m,'current',JSON.parse(process.argv[3]))));"
            output = subprocess.run(["node", "-e", script, str(js), json.dumps(message), json.dumps(selected)],
                                    check=True, capture_output=True, text=True)
            ref = json.loads(output.stdout)
            self.assertEqual(normalize(ref), ref)
            self.assertEqual(resolve(ref, {"id": "current", "messages": [message]}), selected)
        invalid = copy.deepcopy(self.ref)
        invalid["parts"] = [{"separator": "copied text"}]
        self.assertIsNone(normalize(invalid))
        self.assertIsNone(normalize({**self.ref, "version": True}))
        self.assertIsNone(normalize({**self.ref, "parts": [{"start": 2, "end": 4}, {"start": 3, "end": 5}]}))

    def test_long_quote_and_source_whitespace_roundtrip_across_utf16_pages(self):
        text = "    PASSAGGIO_LUNGO_UNICO " + "parole da consultare su richiesta " * 1500
        message = {**self.message, "content": text}
        ref = self.make_ref("current", message, text)
        self.write({"id": "current", "messages": [message, {"role": "user", "quotes": [ref]}]})
        pages, offset = [], 0
        while True:
            page = read_quote(self.scope, ref, offset)
            self.assertLessEqual(len(utf16(page["text"])) // 2, 8000)
            pages.append(page["text"])
            if page["nextOffset"] is None:
                break
            offset = page["nextOffset"]
        self.assertEqual("".join(pages), text)

    def test_shared_subselection_ranges_and_separators_resolve_against_original_source(self):
        js = Path(__file__).resolve().parents[1] / "src/renderer/js/chat-quotes.js"
        message = {"id": "original", "role": "assistant", "content": "**alpha**\n\n**beta**"}
        script = ("const q=require(process.argv[1]);const m=JSON.parse(process.argv[2]);"
                  "const ref=q.create(m,'current','alpha beta');"
                  "process.stdout.write(JSON.stringify(q.select(ref,'alpha beta',' beta')));")
        output = subprocess.run(["node", "-e", script, str(js), json.dumps(message)], check=True, capture_output=True, text=True)
        ref = json.loads(output.stdout)
        self.assertEqual(normalize(ref), ref)
        self.assertEqual(resolve(ref, {"id": "current", "messages": [message]}), " beta")

    def test_current_quote_is_readable_only_with_exact_registration(self):
        self.assertEqual(read_quote(self.scope, self.ref)["text"], "😀 selected")
        unregistered = self.make_ref("current", self.message, "start")
        with self.assertRaisesRegex(ValueError, "not authorized"):
            read_quote(self.scope, unregistered)
        for field in ("digest", "field", "messageId", "chatId"):
            ref = {**self.ref, field: {"digest": "sha256:" + "0" * 64, "field": "answerText",
                                     "messageId": "another-message", "chatId": "other"}[field]}
            with self.assertRaisesRegex(ValueError, "not authorized"):
                read_quote(self.scope, ref)

    def test_cross_chat_broadcast_permits_only_registered_excerpt_without_granting_source(self):
        foreign = {"id": "foreign", "messages": [self.message, {"id": "secret", "role": "user", "content": "PRIVATE"}]}
        self.write(foreign)
        ref = self.make_ref("foreign", self.message, "selected")
        own = copy.deepcopy(self.own)
        own["messages"][-1]["quotes"] = [ref]
        self.write(own)
        from engine.chat_isolation import path_is_readable
        self.assertFalse(path_is_readable(chat_file(self.root, "foreign"), self.scope))
        self.assertNotIn("foreign", self.scope["read_chat_ids"])
        self.assertEqual(read_quote(self.scope, ref)["text"], "selected")
        with self.assertRaisesRegex(ValueError, "not authorized"):
            read_quote(self.scope, self.make_ref("foreign", foreign["messages"][-1], "PRIVATE"))
        self.assertFalse(path_is_readable(chat_file(self.root, "foreign"), self.scope))

    def test_pagination_is_capped_at_8000_utf16_units_and_does_not_split_surrogates(self):
        text = "a" * 7999 + "😀" + "b" * 8100
        message = {**self.message, "content": text}
        ref = self.make_ref("current", message, text)
        own = {"id": "current", "messages": [message, {"role": "user", "quotes": [ref]}]}
        self.write(own)
        first = read_quote(self.scope, ref, limit=100000)
        self.assertEqual(first["nextOffset"], 7999)
        self.assertEqual(first["text"], "a" * 7999)
        second = read_quote(self.scope, ref, offset=first["nextOffset"])
        self.assertTrue(second["text"].startswith("😀"))
        third = read_quote(self.scope, ref, offset=second["nextOffset"])
        self.assertEqual(first["text"] + second["text"] + third["text"], text)
        self.assertIsNone(third["nextOffset"])
        for offset, limit in ((8000, 10), (-1, 10), (0, 0), (0, True), (99999, 10), (7999, 1)):
            with self.assertRaises(ValueError):
                read_quote(self.scope, ref, offset, limit)

    def test_compaction_retains_descriptors_but_deletion_and_changed_source_stay_unavailable(self):
        own = copy.deepcopy(self.own)
        own["compaction"] = {"summary": "earlier", "through": 2, "references": {"quotes": [self.ref]}}
        own["messages"][-1].pop("quotes")
        self.write(own)
        self.assertEqual(read_quote(self.scope, self.ref)["text"], "😀 selected")
        own["messages"][0]["content"] = "start 😀 modified end"
        self.write(own)
        with self.assertRaisesRegex(ValueError, "text changed"):
            read_quote(self.scope, self.ref)
        own["messages"].pop(0)
        self.write(own)
        with self.assertRaisesRegex(ValueError, "missing"):
            read_quote(self.scope, self.ref)

    def test_duplicate_message_ids_and_redirected_source_namespaces_fail_closed(self):
        own = copy.deepcopy(self.own)
        own["messages"].append(self.message)
        self.write(own)
        with self.assertRaisesRegex(ValueError, "missing"):
            read_quote(self.scope, self.ref)
        target = self.write(self.own)
        target.unlink()
        secret = self.root / "private.json"
        secret.write_text(json.dumps(self.own))
        target.symlink_to(secret)
        with self.assertRaisesRegex(ValueError, "symbolic link"):
            read_quote(self.scope, self.ref)

    def test_missing_canonical_message_is_not_recovered_from_stale_legacy_copy(self):
        target = chat_file(self.root, "current")
        legacy = self.root / "chats/current.json"
        legacy.parent.mkdir(parents=True)
        legacy.write_text(json.dumps(self.own))
        target.unlink()
        with self.assertRaisesRegex(ValueError, "no longer available"):
            read_quote(self.scope, self.ref)

    def test_current_host_prompt_and_pending_queue_authorize_followups_before_user_save(self):
        own = {"id": "current", "messages": [self.message]}
        self.write(own)
        request = {"role": "user", "content": "", "quotes": [self.ref]}
        payload = {"conversationId": "current", "prompt": "Current user message (JSON):\n\n" + json.dumps(request)}
        transient = build_chat_scope(payload, self.root)
        self.assertEqual(transient["allowedQuotes"], [self.ref])
        self.assertEqual(read_quote(transient, self.ref)["text"], "😀 selected")
        followup = build_chat_scope({"conversationId": "current", "followupPrompt": payload["prompt"]}, self.root)
        self.assertEqual(followup["allowedQuotes"], [self.ref])
        self.assertEqual(read_quote(followup, self.ref)["text"], "😀 selected")
        # An explicit history change revokes descriptors held by the old turn.
        own["subagentDeletionVersion"] = "new-generation"
        self.write(own)
        with self.assertRaisesRegex(ValueError, "not authorized"):
            read_quote(transient, self.ref)
        own.pop("subagentDeletionVersion")
        own["messageDeletionVersion"] = "message-generation"
        self.write(own)
        with self.assertRaisesRegex(ValueError, "not authorized"):
            read_quote(transient, self.ref)
        own["composerState"] = {"queue": {"pending": [{"quotes": [self.ref]}]}}
        self.write(own)
        self.assertEqual(read_quote(self.scope, self.ref)["text"], "😀 selected")
        history = {"conversationId": "current", "prompt": "Conversation history (JSON):\n\n" + json.dumps([request])}
        self.assertNotIn("allowedQuotes", build_chat_scope(history, self.root))

    def test_live_quote_endpoint_uses_latest_registration_and_source_after_followup(self):
        from engine.live_scope import live_scope_bridge, request_live_scope
        with live_scope_bridge(self.scope) as bridge, patch.dict(os.environ, bridge.env()):
            self.assertEqual(request_live_scope("/quote", {"ref": self.ref})["text"], "😀 selected")
            own = {"id": "current", "messages": [self.message]}
            self.write(own)
            with self.assertRaisesRegex(ValueError, "not authorized"):
                request_live_scope("/quote", {"ref": self.ref})

    def test_deletion_generation_allows_fresh_runtime_but_blocks_old_live_followups(self):
        import io
        from engine.chat_interactions import ChatInteractions
        from engine.live_chat import LiveChatSession
        from engine.errors import EngineError
        payload = {"conversationId": "current", "cwd": str(self.root), "requestId": "first",
                   "provider": "openai", "model": "fixture", "effort": "high", "permissionMode": "ask"}
        events = []
        transport = ChatInteractions(io.StringIO(""), events.append)
        self.addCleanup(transport.close)
        session = LiveChatSession(payload, transport, events.append, self.scope)
        request = {"role": "user", "content": "", "quotes": [self.ref]}
        followup = {**payload, "linkedChatReply": True, "requestId": "second", "prompt": "Current user message (JSON):\n\n" + json.dumps(request),
                    "followupPrompt": "New message with a linked quote"}
        item = session._prepare({"type": "followup", "immediate": True, "payload": followup})
        self.assertIsNotNone(item)
        own = {**self.own, "messageDeletionVersion": "message-generation"}
        self.write(own)
        directory = chat_file(self.root, "current").parent / "tmp"
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "provider-session-generation").write_text("message-generation")
        fresh = build_chat_scope(payload, self.root)
        self.assertEqual(fresh["provider_session_generation"], "message-generation")
        self.assertEqual(fresh["message_deletion_generation"], "message-generation")
        self.assertIsNone(session._prepare({"type": "followup", "immediate": True, "payload": {**followup, "requestId": "third"}}))
        self.assertIn("history changed", events[-1]["errorKey"].lower())
        with self.assertRaisesRegex(EngineError, "history changed"):
            session.activate_followup(item)

    def test_real_stdio_mcp_catalog_read_quote_pages_and_missing_source_errors(self):
        async def exercise():
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
            spec = server_spec(self.scope)
            async with stdio_client(StdioServerParameters(command=spec["command"], args=spec["args"], env=spec["env"])) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    listed = await session.list_tools()
                    # MCP catalog order does not affect tool availability.
                    self.assertCountEqual([tool.name for tool in listed.tools], TOOLS)
                    tool = next(tool for tool in listed.tools if tool.name == "read_quote")
                    self.assertTrue(tool.annotations.read_only_hint)
                    result = await session.call_tool("read_quote", {"ref": self.ref, "limit": 2})
                    self.assertFalse(result.is_error)
                    self.assertEqual(result.structured_content["text"], "😀")
                    self.assertEqual(result.structured_content["nextOffset"], 2)
                    self.write({**self.own, "messages": self.own["messages"][1:]})
                    unavailable = await session.call_tool("read_quote", {"ref": self.ref})
                    self.assertTrue(unavailable.is_error)
        asyncio.run(exercise())

    def test_native_child_call_routes_own_continuation_without_reading_parent_or_siblings(self):
        from engine.native_mcp_routing import NativeMCPRouter, TICKET_FIELD
        from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope
        parent = {"id": "parent", "messages": []}
        self.write(parent)
        parent_scope = build_chat_scope({"conversationId": "parent"}, self.root)
        children = []
        for agent in ("child-one", "child-two"):
            snapshot = capture_subagent_scope(parent_scope, agent, provider="openai", model="fixture", effort="high")
            identity = snapshot["childChatId"]
            persist_subagent_scope(self.root, identity, snapshot)
            message = {**self.message, "id": "native-answer:" + agent}
            ref = self.make_ref(identity, message, "selected")
            self.write({"id": identity, "subagentOrigin": {"chatId": "parent", "id": agent},
                        "messages": [message, {"role": "user", "content": "", "quotes": [ref]}]})
            children.append(ref)
        router = NativeMCPRouter(parent_scope, "openai")
        self.addCleanup(router.close)
        def call(agent, ref):
            event = {"agent_id": agent, "tool_name": "mcp__" + SERVER + "__read_quote",
                     "tool_input": {"ref": ref}, "cwd": str(self.root)}
            args = dict(router.authorize("openai", event)["arguments"])
            ticket = args.pop(TICKET_FIELD)
            return router.redeem(SERVER, "read_quote", args, ticket)
        self.assertEqual(call("child-one", children[0])["result"]["text"], "selected")
        with self.assertRaisesRegex(ValueError, "not authorized"):
            call("child-two", children[0])
        # Even an exact descriptor saved in a child turn cannot open its
        # parent's transcript, an ungranted global chat, or another child.
        for origin in ("parent", "ungranted", children[0]["chatId"]):
            if origin == children[0]["chatId"]:
                ref = children[0]
            else:
                self.write({"id": origin, "messages": [self.message]})
                ref = self.make_ref(origin, self.message, "selected")
            ident = children[1]["chatId"]
            self.write({"id": ident, "messages": [{"role": "user", "content": "quote", "quotes": [ref]}]})
            with self.assertRaisesRegex(ValueError, "not authorized"):
                call("child-two", ref)


if __name__ == "__main__":
    unittest.main()
