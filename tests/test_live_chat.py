import io
import asyncio
import json
import os
from pathlib import Path
import queue
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

from engine import runtime
from engine.chat import main
from engine.chat_interactions import ChatInteractions
from engine.chat_isolation import chat_isolation, path_is_readable
from engine.chat_scope import build_chat_scope
from engine.live_chat import LiveChatSession
from tests.mcp_inject_util import declare_no_sources
from engine.live_scope import live_scope_bridge, request_live_scope, read_selected_path


class LiveChatTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory(prefix="YAAM-live-chat-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        (self.root / "YAAM-data/chats/current").mkdir(parents=True)
        (self.root / "YAAM-data/chats/current/current.json").write_text('{"id":"current","messages":[]}')
        self.payload = {"provider": "openai", "model": "test", "effort": "high", "permissionMode": "ask",
                        "conversationId": "current", "cwd": str(self.root), "requestId": "first",
                        "liveSession": True, "idleTimeoutMs": 20, "prompt": "FULL HISTORY", "sourceText": "hello"}

    def followup(self, **extra):
        return {**self.payload, "requestId": "second", "sourceText": "NEW INPUT",
                "followupPrompt": "NEW INPUT ONLY", **extra}

    def test_single_stdin_reader_preserves_pipelined_input_and_eof(self):
        incoming = [{"requestId": "initial"}, {"type": "followup", "payload": {"requestId": "next"}}]
        read, write = os.pipe()
        os.write(write, ("\n".join(json.dumps(x) for x in incoming) + "\n").encode())
        os.close(write)
        with os.fdopen(read) as source:
            transport = ChatInteractions(source, lambda e: None)
            self.assertEqual(transport.receive_message(1), incoming[0])
            self.assertEqual(transport.receive_message(1), incoming[1])
            self.assertIsNone(transport.receive_message(1))
            transport.close()

    def test_main_keeps_ordinary_user_input_queued_during_an_active_response(self):
        envelope = {"type": "followup", "payload": self.followup()}
        source = io.StringIO(json.dumps(self.payload) + "\n" + json.dumps(envelope) + "\n")
        output = io.StringIO()
        def provider(*args, live_session=None, **kwargs):
            self.assertIsNone(live_session.poll_followup())
            declare_no_sources()
            live_session.complete_turn({"code": 0, "output": "first answer"})
            item = live_session.wait_followup()
            from engine.post_message_editing_mcp import HINT as edit_hint
            followup = live_session.activate_followup(item)
            self.assertIn("NEW INPUT ONLY", followup)
            self.assertIn(edit_hint, followup)
            live_session.accepted_followup(item)
            declare_no_sources()
            return {"code": 0, "output": "second answer"}
        with patch("sys.stdin", source), redirect_stdout(output), patch("engine.chat.run_llm_cli", side_effect=provider) as cli:
            self.assertEqual(main(), 0)
        self.assertEqual(cli.call_count, 1)
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertTrue(next(e for e in events if e["type"] == "followup_ack")["accepted"])
        self.assertEqual([e["requestId"] for e in events if e["type"] == "result"], ["first", "second"])
        self.assertEqual(events[-1]["status"], "closed")

    def test_forced_input_at_native_boundary_preserves_host_request_and_ack_identity(self):
        from unittest.mock import Mock
        events = []
        session = LiveChatSession(self.payload, Mock(), events.append, build_chat_scope(self.payload, self.root))
        envelope = {"type": "followup", "immediate": True,
                    "payload": self.followup(activeRequestId="first")}
        item = session._prepare(envelope)
        with chat_isolation(session.scope):
            self.assertIn("NEW INPUT ONLY", session.activate_followup(item, active=False))
        session.accepted_followup(item)
        self.assertEqual(session.request_id, "first")
        self.assertEqual(events[-1]["requestId"], "second")
        session.complete_turn({"code": 0})
        envelope["payload"]["requestId"] = "late"
        self.assertIsNone(session._prepare(envelope))
        self.assertTrue(events[-1]["turnEnded"])
        self.assertFalse(events[-1]["accepted"])

    def test_editing_public_prose_keeps_immediate_followups_on_the_running_turn(self):
        from unittest.mock import Mock
        events = []
        session = LiveChatSession(self.payload, Mock(), events.append, build_chat_scope(self.payload, self.root))
        session.message_edited = True
        self.assertIsNone(session._prepare({"type": "followup", "immediate": True,
            "payload": self.followup(requestId="stale", activeRequestId="previous")}))
        self.assertTrue(events[-1]["turnEnded"])
        with chat_isolation(session.scope):
            for identity in ("second", "third"):
                envelope = {"type": "followup", "immediate": True, "payload": self.followup(
                    requestId=identity, activeRequestId="first", followupPrompt=identity)}
                item = session._prepare(envelope)
                self.assertIsNotNone(item, events)
                self.assertIn(identity, session.activate_followup(item, active=True))
                session.accepted_followup(item)
                self.assertEqual(events[-1], {"type": "followup_ack", "requestId": identity,
                                              "activeRequestId": "first", "ok": True, "accepted": True})

        # A revision still invalidates native history for the next standalone turn.
        self.assertIsNone(session._prepare({"type": "followup", "payload": self.followup(requestId="fifo")}))
        self.assertTrue(events[-1]["turnEnded"])
        self.assertFalse(events[-1]["accepted"])
        session.complete_turn({"code": 0})
        self.assertTrue(session.closed)
        self.assertTrue(session.last_result["sessionClosed"])
        self.assertEqual(session.last_result["requestId"], "first")
        self.assertIsNone(session._prepare({"type": "followup", "immediate": True,
            "payload": self.followup(requestId="late", activeRequestId="first")}))
        self.assertTrue(events[-1]["turnEnded"])
        self.assertFalse(events[-1]["accepted"])

    def test_linked_reply_preserves_pending_user_interaction_and_task_ownership(self):
        from unittest.mock import Mock
        transport, events = Mock(), []
        envelope = {"type": "followup", "immediate": True, "payload": self.followup(
            linkedChatReply=True, activeRequestId="first", followupPrompt="B replied: Gir pagina")}
        scope = build_chat_scope(self.payload, self.root)
        with chat_isolation(scope), live_scope_bridge(scope) as bridge:
            session = LiveChatSession(self.payload, transport, events.append, scope, bridge)
            session._wake_interactions(envelope)
            transport.decline_pending.assert_not_called()
            item = session._prepare(envelope)
            self.assertIsNotNone(item, events)
            self.assertIn("B replied: Gir pagina", item["message"])
            with patch.object(session, "begin_user_message") as begin:
                session.activate_followup(item, active=True)
                begin.assert_not_called()
            session.accepted_followup(item)
        self.assertEqual(events[-1]["activeRequestId"], "first")
        self.assertTrue(events[-1]["accepted"])

    def test_linked_reply_keeps_active_response_and_updates_selected_files(self):
        attachment = self.root / "YAAM-data/.attachments/new.txt"
        attachment.parent.mkdir()
        attachment.write_text("authorized new attachment")
        secret = attachment.with_name("secret.txt")
        secret.write_text("not authorized")
        next_payload = self.followup(linkedChatReply=True, attachments=[{"path": str(attachment)}])
        source = io.StringIO(json.dumps({"type": "followup", "immediate": True, "payload": next_payload}) + "\n")
        events = []
        scope = build_chat_scope(self.payload, self.root)
        with chat_isolation(scope), live_scope_bridge(scope) as bridge:
            self.assertFalse(path_is_readable(attachment))
            transport = ChatInteractions(source, events.append)
            session = LiveChatSession(self.payload, transport, events.append, scope, bridge)
            item = session.wait_followup()
            session.activate_followup(item, active=True)
            self.assertTrue(path_is_readable(attachment))
            self.assertFalse(path_is_readable(secret))
            session.accepted_followup(item)
            self.assertEqual(session.request_id, "first")
            self.assertEqual(events[-1]["activeRequestId"], "first")
            with patch.dict(os.environ, bridge.env()):
                self.assertEqual(request_live_scope("/read", {"path": str(attachment)})["text"], "authorized new attachment")
                with self.assertRaisesRegex(ValueError, "outside"):
                    request_live_scope("/read", {"path": str(secret)})
                preview = request_live_scope("/preview", {"operation": "file", "path": str(attachment)})
                self.assertIn(str(attachment), json.dumps(preview))
            transport.close()

    def test_config_changes_and_duplicate_ids_reject_without_scope_expansion(self):
        events = []
        first = {"type": "followup", "payload": self.followup(model="other")}
        duplicate = {"type": "followup", "payload": self.followup()}
        source = io.StringIO(json.dumps(first) + "\n" + json.dumps(duplicate) + "\n")
        transport = ChatInteractions(source, events.append)
        session = LiveChatSession(self.payload, transport, events.append, build_chat_scope(self.payload, self.root))
        self.assertIsNone(session.wait_followup())
        errors = [e for e in events if e["type"] == "followup_ack"]
        self.assertEqual(len(errors), 2)
        self.assertTrue(all(not e["ok"] for e in errors))

    def test_idle_deadline_announces_closing(self):
        class Transport:
            closed = threading.Event()
            def receive_message(self, timeout=0):
                return None
        events = []
        session = LiveChatSession(self.payload, Transport(), events.append, None)
        before = time.monotonic()
        self.assertIsNone(session.wait_followup())
        self.assertLess(time.monotonic() - before, 0.5)
        self.assertEqual(events[-1]["status"], "closing")

    def test_context_checkpoint_retains_native_process_until_host_commit(self):
        class Transport:
            closed = threading.Event()
            def receive_message(self, timeout=0):
                return None
        events = []
        session = LiveChatSession(self.payload, Transport(), events.append, None)
        session.complete_turn({"code": 0})
        session.set_context_mutation(True)
        waiter = threading.Thread(target=session.wait_followup, daemon=True)
        waiter.start()
        try:
            waiter.join(0.1)
            self.assertTrue(waiter.is_alive(), "a checkpoint outlives the normal 20 ms idle grace period")
            self.assertEqual(events[-1]["idleTimeoutMs"], 0)
        finally:
            session.set_context_mutation(False)
            waiter.join(1)
        self.assertFalse(waiter.is_alive())
        self.assertEqual(events[-1]["status"], "closing")

    def test_only_host_context_followup_passes_commit_barrier_and_cancelled_turn_never_replays(self):
        class Transport:
            closed = threading.Event()
            def __init__(self):
                self.messages = [{"type": "followup", "payload": self_payload}]
            def receive_message(self, timeout=0):
                return self.messages.pop(0) if self.messages else None
        self_payload = self.followup()
        transport = Transport()
        events = []
        session = LiveChatSession(self.payload, transport, events.append, build_chat_scope(self.payload, self.root))
        session.completed = True
        notice = {"automatic": True, "requestId": "first", "payload": self.payload,
                  "scope": None, "message": "Run the native replacement"}
        with self.assertRaises(ValueError):
            session.queue_context_followup(notice, "transaction")
        session.set_context_mutation(True)
        session.subagent_notifications.append({"message": "Ordinary child state notice"})
        session.queue_context_followup(notice, "cancelled")
        session.drop_context_followups("cancelled")
        self.assertIsNone(session.poll_followup())
        self.assertEqual(len(transport.messages), 1, "user input stays unread until commit")
        session.queue_context_followup(notice, "transaction")
        with self.assertRaises(ValueError):
            session.queue_context_followup(notice, "transaction")
        session.completed = False
        self.assertIsNone(session.poll_followup(), "the host turn must not interrupt the active parent turn")
        session.completed = True
        self.assertEqual(session.poll_followup(), notice)
        self.assertIsNone(session.poll_followup())
        session.queue_context_followup({**notice, "message": "Stale retry"}, "transaction")
        session.set_context_mutation(False)
        self.assertFalse(session.context_followups)
        self.assertEqual(session.poll_followup()["message"], "Ordinary child state notice")
        followup = session.poll_followup()
        self.assertEqual(followup["requestId"], "second")
        self.assertIn("NEW INPUT ONLY", followup["message"])
        self.assertNotIn("FULL HISTORY", followup["message"])

    def test_queue_hold_restarts_the_idle_deadline_when_released(self):
        class Transport:
            closed = threading.Event()
            def receive_message(self, timeout=0):
                return None
        events = []
        session = LiveChatSession({**self.payload, "holdSession": True}, Transport(), events.append, None)
        session.complete_turn({"code": 0})
        self.assertEqual(events[-1]["idleTimeoutMs"], 0)
        waiter = threading.Thread(target=session.wait_followup, daemon=True)
        waiter.start()
        try:
            waiter.join(.08)
            self.assertTrue(waiter.is_alive())
        finally:
            released = time.monotonic()
            session.set_hold(False)
            waiter.join(1)
        self.assertFalse(waiter.is_alive())
        self.assertGreaterEqual(time.monotonic() - released, session.idle_seconds)
        self.assertEqual(events[-1]["status"], "closing")

    def test_hold_message_is_consumed_while_a_turn_is_still_running(self):
        class Transport:
            closed = threading.Event()
            def __init__(self, messages):
                self.messages = list(messages)
            def receive_message(self, timeout=0):
                return self.messages.pop(0) if self.messages else None
        events = []
        session = LiveChatSession(self.payload, Transport([{"type": "hold_session", "hold": True}, {"type": "close_session"},
                                                          {"type": "close_session", "force": True}]), events.append, None)
        self.assertIsNone(session.poll_followup())
        self.assertTrue(session.hold_active)
        self.assertTrue(session.closed, "a forced close still wins")

    def test_slash_followup_does_not_reach_model_or_dismiss_permission(self):
        from unittest.mock import Mock
        for provider in ("openai", "claude", "grok", "qwen", "antigravity"):
            with self.subTest(provider=provider):
                transport = Mock()
                events = []
                initial = {**self.payload, "provider": provider}
                session = LiveChatSession(initial, transport, events.append, None)
                envelope = {"type": "followup", "immediate": True,
                            "payload": {**self.followup(sourceText="/help"), "provider": provider, "input": "/help"}}
                session._wake_interactions(envelope)
                transport.decline_pending.assert_not_called()
                self.assertIsNone(session._prepare(envelope))
                self.assertFalse(events[-1]["ok"])
                self.assertIn("queued", events[-1]["errorKey"])

    def test_final_result_announces_closed_session_before_closed_event(self):
        from unittest.mock import Mock
        events = []
        session = LiveChatSession(self.payload, Mock(), events.append, None)
        session.finish({"code": 2, "errorKey": "Invalid command arguments."})
        result = next(item["result"] for item in events if item["type"] == "result")
        self.assertTrue(result["sessionClosed"])
        self.assertFalse(result["ok"])

    def test_queued_user_input_keeps_the_pending_approval(self):
        incoming_read, incoming_write = os.pipe()
        with os.fdopen(incoming_read) as source:
            events, replies = [], []
            transport = ChatInteractions(source, events.append)
            session = LiveChatSession(self.payload, transport, events.append, None)
            waiter = threading.Thread(target=lambda: replies.append(transport.request({"kind": "permission"})))
            waiter.start()
            deadline = time.monotonic() + 1
            while not transport.pending and time.monotonic() < deadline:
                time.sleep(0.005)
            self.assertTrue(transport.pending)
            invalid = {"type": "followup", "immediate": True, "payload": self.followup(model="different")}
            os.write(incoming_write, (json.dumps(invalid) + "\n").encode())
            time.sleep(0.02)
            self.assertFalse(replies)
            valid = {"type": "followup", "immediate": False, "payload": self.followup(requestId="third")}
            os.write(incoming_write, (json.dumps(valid) + "\n").encode())
            self.assertIsNone(session.poll_followup())
            self.assertTrue(waiter.is_alive())
            os.close(incoming_write)
            waiter.join(timeout=1)
            self.assertEqual(replies, [{"decision": "deny", "answers": {}}])
            transport.close()

    def test_live_read_is_bounded_and_does_not_list_unselected_kb(self):
        selected = self.root / "kb/selected.txt"
        selected.parent.mkdir()
        selected.write_text("a" * 100000)
        unselected = selected.with_name("secret.txt")
        unselected.write_text("secret")
        payload = self.followup(kb=[{"kind": "file", "path": "selected.txt"}])
        scope = build_chat_scope(payload, self.root)
        first = read_selected_path(scope, str(selected))
        self.assertEqual(len(first["text"]), 65536)
        self.assertEqual(first["nextOffset"], 65536)
        with self.assertRaisesRegex(ValueError, "outside"):
            read_selected_path(scope, str(unselected))
        with self.assertRaisesRegex(ValueError, "outside"):
            read_selected_path(scope, str(selected.parent))

    def test_bridge_cannot_edit_scope_and_bad_tokens_fail(self):
        scope = build_chat_scope(self.payload, self.root)
        with live_scope_bridge(scope) as bridge, patch.dict(os.environ, bridge.env()):
            self.assertEqual(request_live_scope(payload={"read_paths": ["/bogus"]}), scope)
            with patch.dict(os.environ, {"YAAM_LIVE_SCOPE_TOKEN": "a" * 64}), self.assertRaises(Exception):
                request_live_scope()

    def test_large_scope_response_preserves_every_grant_and_live_update(self):
        from engine.chat_access import effective_scope
        # The grants derived from the chat's messages; the user's later decisions apply on top.
        base = build_chat_scope(self.payload, self.root)["derived_scope"]
        base["read_paths"].extend(str(self.root / "YAAM-data/.attachments" / (str(i) + "é" * 110))
                                  for i in range(11000))
        scope = effective_scope(base)
        self.assertGreater(len(json.dumps(scope, ensure_ascii=False).encode()), 3 * 1024 * 1024)
        with live_scope_bridge(scope) as bridge, patch.dict(os.environ, bridge.env()):
            self.assertEqual(request_live_scope(), scope)
            updated = effective_scope({**base, "read_paths": [*base["read_paths"], str(self.root / "last-selected.txt")]})
            bridge.update(updated)
            self.assertEqual(request_live_scope(), updated)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "POSIX FIFO required")
    def test_live_read_rejects_pipes_without_blocking(self):
        scope = build_chat_scope(self.payload, self.root)
        output = Path(scope["output_dir"])
        output.mkdir(parents=True)
        fifo = output / "not-a-file"
        os.mkfifo(fifo)
        with self.assertRaisesRegex(ValueError, "regular files"):
            read_selected_path(scope, str(fifo))

    def test_queued_declaration_does_not_widen_the_running_bridge(self):
        from engine.live_scope import access_requests
        folder = self.root / "attached"
        folder.mkdir()
        first = {**self.payload, "attachments": [{"name": "attached", "path": str(folder), "kind": "folder"}]}
        declaration = "Ora puoi modificare in place i file della cartella allegata."
        source = io.StringIO(json.dumps({"type": "followup", "immediate": False,
                                         "payload": self.followup(sourceText=declaration)}) + "\n")
        events, asked = [], []
        transport = ChatInteractions(source, events.append)
        scope = build_chat_scope(first, self.root)
        request = {"paths": [str(folder)], "access": "write",
                   "user_quote": "Ora puoi modificare in place i file della cartella allegata"}
        with chat_isolation(scope), access_requests(lambda card: asked.append(card) or {"decision": "deny"}, ["hello"]), \
                live_scope_bridge(scope) as bridge, patch.dict(os.environ, bridge.env()):
            session = LiveChatSession(first, transport, events.append, scope, bridge)
            # Not said yet: the user decides with the card (declined here).
            self.assertFalse(request_live_scope("/request", request)["granted"])
            self.assertIsNone(session.poll_followup())
            self.assertFalse(request_live_scope("/request", request)["granted"])
            session.finish({"code": 0, "stdout": "", "output": ""})
        self.assertEqual(len(asked), 2)

    def test_crash_after_activation_before_ack_reports_uncertain_delivery(self):
        events = []
        source = io.StringIO(json.dumps({"type": "followup", "immediate": True, "payload": self.followup(linkedChatReply=True)}) + "\n")
        transport = ChatInteractions(source, events.append)
        scope = build_chat_scope(self.payload, self.root)
        with chat_isolation(scope):
            session = LiveChatSession(self.payload, transport, events.append, scope)
            item = session.wait_followup()
            session.activate_followup(item, active=True)
            session.finish({"code": -1, "errorKey": "CLI disconnected"})
        ack = next(e for e in events if e["type"] == "followup_ack")
        self.assertFalse(ack["ok"])
        self.assertTrue(ack["deliveryUncertain"])

    def test_unicode_html_under_preview_limit_survives_live_bridge(self):
        scope = build_chat_scope(self.payload, self.root)
        with live_scope_bridge(scope) as bridge, patch.dict(os.environ, bridge.env()):
            html = "<html><body>" + "漢" * 550000 + "</body></html>"
            result = request_live_scope("/preview", {"operation": "html", "html": html})
            self.assertTrue(result)

    def test_running_mcp_reads_new_selection_without_restarting_or_widening_other_files(self):
        async def exercise():
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
            from engine.conversation_isolation_mcp import server_spec
            scope = build_chat_scope(self.payload, self.root)
            selected = self.root / "YAAM-data/.attachments/added-later.txt"
            selected.parent.mkdir()
            selected.write_text("late selected contents")
            secret = selected.with_name("unselected.txt")
            secret.write_text("private")
            with live_scope_bridge(scope) as bridge:
                spec = server_spec(scope)
                async with stdio_client(StdioServerParameters(command=spec["command"], args=spec["args"], env=spec["env"])) as (read, write):
                    async with ClientSession(read, write) as session:
                        await session.initialize()
                        denied = await session.call_tool("read_authorized_file", {"path": str(selected)})
                        self.assertTrue(denied.is_error)
                        bridge.update(build_chat_scope(self.followup(linkedChatReply=True, attachments=[{"path": str(selected)}]), self.root))
                        updated = await session.call_tool("get_conversation_scope", {})
                        self.assertIn(str(selected), updated.structured_content["attachmentFiles"])
                        result = await session.call_tool("read_authorized_file", {"path": str(selected)})
                        self.assertFalse(result.is_error)
                        self.assertEqual(result.structured_content["text"], "late selected contents")
                        still_denied = await session.call_tool("read_authorized_file", {"path": str(secret)})
                        self.assertTrue(still_denied.is_error)
        asyncio.run(exercise())


if __name__ == "__main__":
    unittest.main()
