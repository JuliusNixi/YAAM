"""B.bis/B.tris: real temporary stores, HTTP gateways and native protocol denials."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.request import Request, urlopen

from engine.chat_access import effective_scope, grant, load, record_created
from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope
from engine.child_permission_requests import deny_child_request, load_request
from engine.file_access import Policy
from engine.file_access_hook import Call, decide
from engine.project_layout import chat_file
from engine.subagent_scope import capture_subagent_scope, delegate_subagent_access, persist_subagent_scope


class ChildPermissionDelegationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="yaam-b-permissions-", dir="/private/tmp")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.path = self.root / "selected.txt"
        self.path.write_text("original")
        self.write_chat("parent", messages=[{"role": "user", "content": "Read @external",
            "chatTargets": [{"id": "external"}], "attachments": [{"path": str(self.path)}]}])
        self.write_chat("external", messages=[{"role": "user", "content": "separate transcript"}])
        self.parent = self.scope("parent")
        self.snapshot = capture_subagent_scope(self.parent, "worker", provider="openai", model="parent-model",
            permission_mode={"id": "ask"}, mcp_servers=[{"kind": "mcp", "server": "YAAM", "name": "YAAM_screenshot"}])
        self.child_id = self.snapshot["childChatId"]
        persist_subagent_scope(self.root, self.child_id, self.snapshot)
        self.write_chat(self.child_id, subagentOrigin={"chatId": "parent", "id": "worker"}, messages=[])

    def write_chat(self, identity, **fields):
        target = chat_file(self.root, identity)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps({"id": identity, **fields}))
        return target

    def scope(self, identity):
        return build_chat_scope({"conversationId": identity}, self.root)

    def host_parent(self, **fields):
        scope = self.scope("parent")
        scope.pop("derived_scope", None)
        scope.update(fields)
        return scope

    def test_creation_copies_message_rights_without_transcript_or_future_grants(self):
        parent = self.host_parent(message_chat_ids=["mail-only"], tool_grants=["Read"],
            mcp_servers=[{"kind": "mcp", "server": "YAAM", "name": "YAAM_screenshot"}])
        snapshot = capture_subagent_scope(parent, "message-worker")
        identity = snapshot["childChatId"]
        persist_subagent_scope(self.root, identity, snapshot)
        parent["message_chat_ids"].append("later-mail")
        parent["tool_grants"].append("Write")
        parent["mcp_servers"][0]["name"] = "YAAM_mouse"
        child = self.scope(identity)
        self.assertIn("mail-only", child["message_chat_ids"])
        self.assertNotIn("mail-only", child["read_chat_ids"])
        self.assertNotIn("later-mail", child["message_chat_ids"])
        self.assertEqual(child["tool_grants"], ["Read"])
        self.assertEqual(child["mcp_servers"][0]["name"], "YAAM_screenshot")
        self.assertNotIn("parent", child["read_chat_ids"])
        self.assertNotIn("messages", snapshot)
        self.assertNotIn("separate transcript", json.dumps(snapshot))

    def test_write_then_delete_delegation_requires_each_held_level(self):
        with self.assertRaises(ValueError):
            delegate_subagent_access(self.parent, self.child_id, [str(self.path)], access="write")
        grant(self.root, "parent", [str(self.path)], "write")
        delegate_subagent_access(self.scope("parent"), self.child_id, [str(self.path)], access="write")
        child = self.scope(self.child_id)
        self.assertTrue(Policy(child).can_modify(str(self.path)))
        self.assertFalse(Policy(child).can_delete(str(self.path)))
        with self.assertRaises(ValueError):
            delegate_subagent_access(self.scope("parent"), self.child_id, [str(self.path)], access="delete")
        grant(self.root, "parent", [str(self.path)], "delete")
        delegate_subagent_access(self.scope("parent"), self.child_id, [str(self.path)], access="delete")
        self.assertTrue(Policy(self.scope(self.child_id)).can_delete(str(self.path)))

    def test_delegating_selected_project_files_respects_store_write_rules(self):
        for store in ("kb", "codebase"):
            target = self.root / store / "selected"
            target.parent.mkdir()
            target.write_text("contents")
            parent = build_chat_scope({"conversationId": "parent", "input": str(target)}, self.root)
            self.assertFalse(Policy(self.scope(self.child_id)).can_read(str(target)))
            delegate_subagent_access(parent, self.child_id, [str(target)])
            child = Policy(self.scope(self.child_id))
            self.assertTrue(child.can_read(str(target)))
            self.assertFalse(child.can_write(str(target)))
            self.assertFalse(child.can_read(str(target.with_name("other"))))
            with self.assertRaises(ValueError):
                delegate_subagent_access(parent, self.child_id, [str(target)], access="write")
            if store == "codebase":
                grant(self.root, "parent", [str(target)], "write")
                delegate_subagent_access(parent, self.child_id, [str(target)], access="write")
                self.assertTrue(Policy(self.scope(self.child_id)).can_modify(str(target)))

    def test_parent_can_explicitly_delegate_an_output_folder_without_its_transcript(self):
        target = Path(self.parent["output_dir"])
        target.mkdir(parents=True)
        self.assertFalse(Policy(self.scope(self.child_id)).can_read(str(target)))
        delegate_subagent_access(self.parent, self.child_id, [str(target)], access="write")
        child = Policy(self.scope(self.child_id))
        self.assertTrue(child.can_read(str(target)))
        self.assertFalse(child.can_create(str(target / "orario.txt")))
        self.assertFalse(child.can_read(str(chat_file(self.root, "parent"))))
        with self.assertRaises(ValueError):
            delegate_subagent_access(self.parent, self.child_id, [str(target.parent)], access="read")

    def test_create_only_folder_and_listing_root_cannot_be_laundered(self):
        for target, access in ((self.root, "read"), (self.root / "new.txt", "write")):
            parent = self.host_parent(external_dirs=[str(self.root)]) if access == "write" else self.parent
            with self.subTest(target=target), self.assertRaises(ValueError):
                delegate_subagent_access(parent, self.child_id, [str(target)], access=access)
        with self.assertRaises(ValueError):
            delegate_subagent_access(self.parent, self.child_id, ["relative.txt"])

    def test_folder_creation_delegation_preserves_the_originals(self):
        target = self.root / "shared"
        target.mkdir()
        original = target / "original.txt"
        original.touch()
        parent = self.host_parent(external_dirs=[str(target)])
        delegate_subagent_access(parent, self.child_id, [str(target)], access="create")
        child = Policy(self.scope(self.child_id))
        self.assertTrue(child.can_create(str(target / "new.txt")))
        self.assertFalse(child.can_modify(str(original)))
        self.assertFalse(child.can_delete(str(original)))

    def test_message_delegation_never_adds_read_and_child_can_send_it(self):
        parent = self.host_parent(message_chat_ids=["mail-only"])
        delegate_subagent_access(parent, self.child_id, chat_ids=["mail-only"], chat_access="message")
        child = self.scope(self.child_id)
        self.assertIn("mail-only", child["message_chat_ids"])
        self.assertNotIn("mail-only", child["read_chat_ids"])
        self.assertIsNone(decide(child, Call("mcp__YAAM_chat_messages__send_chat_message",
            {"target_id": "mail-only", "content": "report"}, str(self.root)))[0])
        with self.assertRaises(ValueError):
            delegate_subagent_access(parent, self.child_id, chat_ids=["mail-only"], chat_access="read")
        self.assertFalse(Policy(child).can_read(str(chat_file(self.root, "mail-only"))))

    def test_chat_read_delegation_uses_only_held_authorization(self):
        delegate_subagent_access(self.parent, self.child_id, chat_ids=["external"])
        child = self.scope(self.child_id)
        self.assertIn("external", child["read_chat_ids"])
        self.assertIn("external", child["message_chat_ids"])
        for target in ("parent", "ungranted", self.child_id):
            with self.subTest(target=target), self.assertRaises(ValueError):
                delegate_subagent_access(self.parent, self.child_id, chat_ids=[target])

    def test_mcp_and_native_tools_require_explicit_held_delegation(self):
        extra = {"kind": "mcp", "server": "YAAM", "name": "YAAM_mouse"}
        parent = self.host_parent(mcp_servers=[extra], tool_grants=["Read", "Write"])
        self.assertNotIn(extra, self.scope(self.child_id)["mcp_servers"])
        with self.assertRaises(ValueError):
            delegate_subagent_access(self.parent, self.child_id, mcp_servers=[extra])
        delegate_subagent_access(parent, self.child_id, mcp_servers=[extra], tools=["Read"])
        child = self.scope(self.child_id)
        self.assertIn(extra, child["mcp_servers"])
        self.assertEqual(child["tool_grants"], ["Read"])
        self.assertIsNone(decide(child, Call("mcp__YAAM__YAAM_mouse", {}, str(self.root)))[0])
        self.assertIn("Necessito di", decide(child, Call("mcp__YAAM__YAAM_browser", {}, str(self.root)))[0])
        self.assertIn("Necessito di", decide(child, Call("Write", {}, str(self.root)))[0])
        with self.assertRaises(ValueError):
            delegate_subagent_access(parent, self.child_id, tools=["Shell"])
        with self.assertRaises(ValueError):
            delegate_subagent_access(child, self.child_id, tools=["Read"])

    def test_live_child_request_and_user_quote_do_not_invoke_callback(self):
        from engine.live_scope import LiveScopeBridge
        bridge = LiveScopeBridge(self.scope(self.child_id), start_server=False)
        calls = []
        bridge.ask = lambda request: (calls.append(request), {"decision": "allow"})[1]
        bridge.user_texts = ["Change the selected file in place."]
        result = bridge.request_access({"paths": [str(self.path)], "access": "write",
            "user_quote": bridge.user_texts[0]})
        self.assertTrue(result["waitingForParent"])
        self.assertFalse(result["granted"])
        self.assertEqual(calls, [])
        self.assertEqual(load(self.root, self.child_id)["grants"], [])

    def test_read_delegation_after_revocation_does_not_restore_delete(self):
        from engine.chat_access import revoke
        grant(self.root, "parent", [str(self.path)], "delete")
        delegate_subagent_access(self.parent, self.child_id, [str(self.path)], access="delete")
        revoke(self.root, self.child_id, path=str(self.path))
        grant(self.root, "parent", [str(self.path)], "read")
        delegate_subagent_access(self.parent, self.child_id, [str(self.path)])
        policy = Policy(self.scope(self.child_id))
        self.assertTrue(policy.can_read(str(self.path)))
        self.assertFalse(policy.can_modify(str(self.path)))
        self.assertFalse(policy.can_delete(str(self.path)))

    def test_creation_snapshots_received_attachment_without_mail_or_reply_rights(self):
        from engine.chat_isolation import path_is_readable
        store = chat_file(self.root, "parent").parent.parent
        attachment = store.parent / ".attachments" / "received.txt"
        attachment.parent.mkdir()
        attachment.write_text("file")
        ledger = store.parent / ".chat-metadata/.chat-messages.json"
        ledger.parent.mkdir(exist_ok=True)
        ledger.write_text(json.dumps({"version": 1, "transfers": [{"id": "message", "targetId": "parent",
            "sourceId": "sender", "status": "pending", "content": "PRIVATE-MESSAGE",
            "attachments": [{"path": str(attachment), "realPath": str(attachment), "access": "read"}]}]}))
        snapshot = capture_subagent_scope(self.scope("parent"), "mail-fixture")
        persist_subagent_scope(self.root, snapshot["childChatId"], snapshot)
        scope = self.scope(snapshot["childChatId"])
        self.assertTrue(path_is_readable(attachment, scope))
        self.assertFalse(path_is_readable(ledger, scope))
        self.assertFalse(Policy(scope).can_modify(str(attachment)))
        self.assertEqual(scope["reply_requests"], [])
        self.assertNotIn("PRIVATE-MESSAGE", json.dumps(snapshot))

    def test_kb_delegation_opens_only_the_selected_file_and_mcp(self):
        from engine.subagent_scope import apply_child_user_grants
        kb = self.root / "kb"
        kb.mkdir()
        selected, other = kb / "selected.txt", kb / "other.txt"
        selected.write_text("Selected")
        other.write_text("Private")
        mcp = {"kind": "mcp", "server": "YAAM", "name": "YAAM_mouse"}
        refs = [{"kind": "file", "path": selected.name}, mcp]
        with self.assertRaises(ValueError):
            apply_child_user_grants(self.parent, "worker", {"kb": refs})
        parent = build_chat_scope({"conversationId": "parent", "input": "Use selection", "kb": refs}, self.root)
        apply_child_user_grants(parent, "worker", {"kb": refs})
        child = self.scope(self.child_id)
        self.assertEqual(child["knowledge_base_paths"], [str(selected)])
        self.assertTrue(Policy(child).can_read(str(selected)))
        self.assertFalse(Policy(child).can_read(str(other)))
        self.assertFalse(Policy(child).can_modify(str(selected)))
        self.assertIn(mcp, child["mcp_servers"])

    def test_composer_tags_route_through_parent_and_delivery_rechecks_revocation(self):
        from engine.chat_access import revoke
        from engine.subagent_scope import apply_child_user_grants, valid_message_source
        self.write_chat("contact", messages=[])
        contact = {"id": "contact", "identifierLabel": "sole"}
        parent = build_chat_scope({"conversationId": "parent", "input": "Read @sole",
            "chatTargets": [contact], "chatMentionTargets": ["contact"]}, self.root)
        source = {"parentChatId": "parent", "chatId": self.child_id, "agentId": "worker",
                  "authorizedTargetId": "contact"}
        def deliverable():
            return valid_message_source(self.root, "parent", source, "contact")
        self.assertFalse(deliverable())
        message = {"content": "Read @sole", "sourceText": "Continue", "chatTargets": [contact]}
        apply_child_user_grants(parent, "worker", message)
        self.assertFalse(deliverable())
        message["sourceText"] = "Contact @sole"
        with self.assertRaises(ValueError):
            apply_child_user_grants(self.parent, "worker", message)
        apply_child_user_grants(parent, "worker", message)
        self.assertTrue(deliverable())
        from engine.chat_message_mcp import send_native_child_message
        resumed = {**self.scope(self.child_id), "subagent_native_id": "replacement-native-session"}
        with patch("engine.chat_message_mcp.send_message", return_value={"sent": True}) as send:
            send_native_child_message(resumed, {"target_id": "contact", "content": "Report"}, ("url", "token", "child"))
            self.assertEqual(send.call_args.kwargs["native_source"], source)
        self.assertNotIn("contact", self.scope(self.child_id)["read_chat_ids"])
        message["sourceText"] = "Read @sole"
        apply_child_user_grants(parent, "worker", message)
        self.assertIn("contact", self.scope(self.child_id)["read_chat_ids"])
        revoke(self.root, self.child_id, chat="contact")
        self.assertFalse(deliverable())

    def test_delegated_tmp_directory_hides_parent_runtime(self):
        temp = Path(self.parent["temp_dir"])
        private = temp / "native-provider-fixture" / "session.json"
        private.parent.mkdir(parents=True)
        private.write_text("private")
        delegate_subagent_access(self.parent, self.child_id, [str(temp)], access="write")
        self.assertTrue(Policy(self.scope(self.child_id)).can_read(str(temp)))
        self.assertFalse(Policy(self.scope(self.child_id)).can_read(str(private)))
        with self.assertRaises(ValueError):
            delegate_subagent_access(self.parent, self.child_id, [str(private)])

    def test_managed_child_permissions_before_parent_transcript_checkpoint(self):
        from engine.subagent_name_mcp import NameBridge
        from engine.chat_isolation import path_is_readable
        bridge = NameBridge(scope=self.parent, config={"provider": "claude", "model": "fixture"})
        self.addCleanup(bridge.close)
        with patch.object(bridge.managed, "_schedule"):
            record = bridge.managed.create("Count rows", "Count the rows")
            identity = record["chatId"]
            artifact = chat_file(self.root, identity).parent / "output" / "total"
            artifact.parent.mkdir(exist_ok=True)
            artifact.write_text("3")
            self.assertTrue(path_is_readable(artifact, self.parent))
            self.assertTrue(Policy(self.parent).can_modify(str(artifact)))
            contact = {"id": "later", "identifierLabel": "sole"}
            parent = build_chat_scope({"conversationId": "parent", "input": "Read @sole",
                "chatTargets": [contact], "chatMentionTargets": ["later"]}, self.root)
            bridge.permission_context = lambda: (parent, [])
            bridge.managed.control(record["agentId"], "message", "Contact @sole")
            scope = self.scope(identity)
            self.assertIn("later", scope["message_chat_ids"])
            self.assertNotIn("later", scope["read_chat_ids"])
            from engine.chat_message_mcp import CHILD_TOKEN_ENV
            from engine.manage_chat_mcp import ManageBridge
            child = bridge.managed.sessions[record["agentId"]]
            def relay(action, fields):
                self.assertEqual(action, "__child_chat_message")
                peer = Mock()
                peer.stdout = [json.dumps({"type": "manage_chat", "action": action,
                    "manageId": "fixture", "fields": fields})]
                bridge.managed._run(child, peer, {"requestId": "turn"})
                return json.loads(peer.stdin.write.call_args.args[0])["result"]
            with chat_isolation(scope):
                management = ManageBridge(identity, relay)
                self.addCleanup(management.close)
            with patch.dict(os.environ, {CHILD_TOKEN_ENV: "a" * 64}), \
                    patch("engine.chat_message_mcp.bridge_from_env", return_value=("http://127.0.0.1:1/send", "b" * 64, [])), \
                    patch("engine.chat_message_mcp.send_message", return_value={"sent": True, "status": "queued"}) as send:
                self.assertTrue(management.apply("write_chat_message", {"chat": "later", "content": "Report"})["sent"])
                self.assertEqual(send.call_args.kwargs["native_source"]["chatId"], identity)
                with self.assertRaises(ValueError):
                    management.apply("write_chat_message", {"chat": "parent", "content": "Report"})
                with self.assertRaises(ValueError):
                    management.apply("list_chats", {})
                send.assert_called_once()

    def test_http_child_gateway_denies_and_parent_gateway_can_approve_then_delegate(self):
        from engine.live_scope import LiveScopeBridge
        child = LiveScopeBridge(self.scope(self.child_id))
        self.addCleanup(child.close)
        calls = []
        child.ask = lambda request: (calls.append(request), {"decision": "allow"})[1]
        url = f"http://127.0.0.1:{child.server.server_port}/request"
        request = Request(url, data=json.dumps({"paths": [str(self.path)], "access": "delete"}).encode(),
            headers={"Authorization": "Bearer " + child.token}, method="POST")
        with urlopen(request, timeout=5) as response:
            result = json.load(response)
        self.assertTrue(result["waitingForParent"])
        self.assertEqual(calls, [])
        parent = LiveScopeBridge(self.scope("parent"), start_server=False)
        parent.ask = lambda request: {"decision": "allow"}
        self.assertTrue(parent.request_access({"paths": [str(self.path)], "access": "delete"})["granted"])
        self.assertFalse(Policy(self.scope(self.child_id)).can_delete(str(self.path)))
        delegate_subagent_access(self.scope("parent"), self.child_id, [str(self.path)], access="delete")
        self.assertTrue(Policy(self.scope(self.child_id)).can_delete(str(self.path)))

    def test_native_claude_grok_approvals_and_elicitations_decline_without_user(self):
        from engine.permission_clis import _claude_reply, _grok_reply
        class Peer:
            def __init__(self):
                self.sent = []
            def send(self, value):
                self.sent.append(value)
            def interact(self, callback, request):
                raise AssertionError("The child must never reach a user callback")
        with chat_isolation(self.parent):
            for subtype in ("can_use_tool", "elicitation"):
                peer = Peer()
                _claude_reply(peer, {"request_id": subtype, "agent_id": "worker", "request": {
                    "subtype": subtype, "tool_name": "Write", "input": {"path": str(self.path)}}}, "bypassPermissions", None)
                answer = peer.sent[-1]["response"]["response"]
                self.assertEqual(answer.get("behavior", answer.get("action")), "deny" if subtype == "can_use_tool" else "decline")
            for method in ("session/request_permission", "x.ai/mcp/elicit", "x.ai/ask_user_question"):
                peer = Peer()
                _grok_reply(peer, {"id": method, "method": method, "params": {"sessionId": "worker",
                    "toolCall": {"title": "Shell"}}}, "auto", None, parent_native_id="root-session")
                self.assertIn("result", peer.sent[-1])
        self.assertIsNotNone(load_request(self.scope(self.child_id)))

    def test_codex_all_native_permission_methods_and_foreign_identity_fail_closed(self):
        from engine.codex_permissions import CodexProtocol
        from engine.stream import Transcript
        callbacks = []
        protocol = CodexProtocol(Transcript(), None, str(self.root), on_interaction=lambda request: callbacks.append(request))
        protocol.thread_id = "root-thread"
        with chat_isolation(self.parent):
            for method in ("item/commandExecution/requestApproval", "execCommandApproval", "item/fileChange/requestApproval",
                           "applyPatchApproval", "item/permissions/requestApproval", "mcpServer/elicitation/request",
                           "item/tool/requestUserInput"):
                with self.subTest(method=method):
                    result = protocol.request(method, {"threadId": "worker", "permissions": {"network": {"enabled": True}}})
                    self.assertNotIn("accept", json.dumps(result))
                    if method == "item/permissions/requestApproval":
                        self.assertEqual(result["permissions"], {})
            self.assertEqual(protocol.request("item/commandExecution/requestApproval", {"threadId": "unknown"}), {"decision": "decline"})
            self.assertEqual(protocol.request("item/commandExecution/requestApproval", {"threadId": "worker", "agent_id": "another"}), {"decision": "decline"})
            self.assertEqual(protocol.request("item/commandExecution/requestApproval",
                {"agent_id": "/root", "threadId": "worker"}), {"decision": "decline"})
        self.assertEqual(callbacks, [])

    def test_native_rpc_denies_even_after_losing_context_in_worker_thread(self):
        from engine.permission_rpc import JSONLineProcess
        with chat_isolation(self.scope(self.child_id)):
            process = JSONLineProcess([sys.executable, "-c", "import time; time.sleep(1)"], self.root)
        callbacks = []
        self.assertTrue(process.interact(lambda request: callbacks.append(request), {"kind": "permission", "tool": "Shell"})["waitingForParent"])
        self.assertEqual(callbacks, [])

    def test_qwen_acp_child_permission_never_becomes_a_user_control_request(self):
        from engine.qwen_acp_transport import QwenACPProcess
        peer = Mock()
        process = QwenACPProcess(["qwen"], self.root, 0, {}, process_factory=lambda *args: peer)
        process.session_id = "root-session"
        request = {"jsonrpc": "2.0", "id": "permission", "method": "session/request_permission",
            "params": {"sessionId": "root-session", "agent_id": "worker", "toolCall": {
                "title": "Write", "rawInput": {"path": str(self.path)}},
                "options": [{"kind": "allow_once", "optionId": "once"}]}}
        with chat_isolation(self.parent):
            self.assertEqual(process._translate(request), [])
            peer.send.assert_called_once_with({"jsonrpc": "2.0", "id": "permission",
                "result": {"outcome": {"outcome": "cancelled"}}})
            self.assertEqual(process.permissions, {})
            self.assertIn(str(self.path), load_request(self.scope(self.child_id))["message"])
            request["params"].pop("agent_id")
            parent_events = process._translate(request)
            self.assertEqual(parent_events[0]["type"], "control_request")
            peer.send.reset_mock()
            request["params"]["agent_id"] = "unverified-child"
            self.assertEqual(process._translate(request), [])
            peer.send.assert_called_once()

    def test_agy_native_identity_blocks_only_child_callbacks_after_context_loss(self):
        from engine.permission_rpc import JSONLineProcess
        with chat_isolation(self.parent):
            process = JSONLineProcess(["antigravity"], self.root)
        process.native_id = "root-session"
        process.proc = Mock()
        process.proc.poll.return_value = None
        callback = Mock(return_value={"decision": "allow"})
        for identity in ("worker", "unverified-child"):
            with self.subTest(identity=identity):
                denied = process.interact(callback, {"kind": "permission", "tool": "Write",
                    "nativeAgentId": identity})
                self.assertEqual(denied["decision"], "deny")
                callback.assert_not_called()
        self.assertIsNotNone(load_request(self.scope(self.child_id)))
        self.assertEqual(process.interact(callback, {"kind": "permission", "tool": "Write",
            "nativeAgentId": "root-session"}), {"decision": "allow"})
        callback.assert_called_once()

    def test_missing_shared_native_identity_and_parent_tool_alias_cannot_prompt_user(self):
        from engine.permission_clis import _claude_reply
        from engine.subagent_name_mcp import NameBridge, naming_scope
        from engine.child_permission_requests import deny_native_interaction
        class Peer:
            def __init__(self):
                self.sent = []
            def send(self, response):
                self.sent.append(response)
            def interact(self, *args):
                raise AssertionError("Unattributed shared request reached the user")
        with chat_isolation(self.parent), naming_scope(history=[{"id": "worker", "title": "Check access"}], scope=self.parent):
            for metadata in ({}, {"parent_tool_use_id": "unknown-spawn"}):
                peer = Peer()
                _claude_reply(peer, {"request_id": "permission", **metadata, "request": {
                    "subtype": "can_use_tool", "tool_name": "Bash", "input": {"command": "echo fixture"}}}, "ask", None)
                self.assertEqual(peer.sent[-1]["response"]["response"]["behavior"], "deny")
            self.assertIsNone(deny_native_interaction({"tool": "Shell"}, event={"threadId": "root-thread"},
                parent_native_id="root-thread", require_identity=True))

    def test_child_task_mcp_native_bookkeeping_still_works_without_user_prompt(self):
        from engine.permission_clis import _claude_reply, _grok_reply
        class Peer:
            def __init__(self):
                self.sent = []
            def send(self, response):
                self.sent.append(response)
            def interact(self, *args):
                raise AssertionError("Task bookkeeping cannot prompt the user")
        with chat_isolation(self.scope(self.child_id)):
            peer = Peer()
            _claude_reply(peer, {"request_id": "task", "request": {"subtype": "can_use_tool",
                "tool_name": "mcp__YAAM_task_chat_sys__list_tasks", "input": {}}}, "ask", None)
            self.assertEqual(peer.sent[-1]["response"]["response"]["behavior"], "allow")
            peer = Peer()
            _grok_reply(peer, {"id": "task", "method": "session/request_permission", "params": {
                "toolCall": {"title": "YAAM_task_chat_sys__list_tasks"}, "options": [
                    {"kind": "allow_once", "optionId": "once"}]}}, "ask", None)
            self.assertEqual(peer.sent[-1]["result"]["outcome"]["optionId"], "once")

    def test_parent_notified_once_and_read_child_shows_need_in_output(self):
        from engine.subagent_name_mcp import NameBridge
        from engine.subagent_state import public_status
        updates = []
        bridge = NameBridge(history=[{"id": "worker", "title": "Check access", "status": "running"}],
            scope=self.parent, on_change=updates.append, on_control=lambda command: {"ok": True})
        self.addCleanup(bridge.close)
        bridge.poll_notifications()
        denied = deny_child_request(self.scope(self.child_id), {"detail": "accesso write al file selezionato"})
        events = bridge.poll_notifications()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["status"], "waiting")
        self.assertTrue(events[0]["message"].startswith("Necessito di "))
        self.assertEqual(public_status(bridge.find("worker")), "waiting")
        self.assertIn("Necessito di", json.dumps(bridge.read("worker", original=True)))
        self.assertEqual(bridge.poll_notifications(), [])
        self.assertEqual(updates[-1]["status"], "waiting")
        bridge.control("worker", "message", "Continue using the already authorized file.")
        self.assertIsNone(load_request(self.scope(self.child_id)))

    def test_permission_ledger_is_not_readable_writable_or_deletable_by_model(self):
        from engine.child_permission_requests import REQUEST_FILE
        deny_child_request(self.scope(self.child_id), {"tool": "Shell"})
        target = chat_file(self.root, self.child_id).parent / REQUEST_FILE
        for scope in (self.scope(self.child_id), self.parent):
            policy = Policy(scope)
            self.assertFalse(policy.can_read(str(target)))
            self.assertFalse(policy.can_modify(str(target)))
            self.assertFalse(policy.can_delete(str(target)))

    def test_real_hook_subprocess_checks_static_mcp_and_write_delete_grants(self):
        scope_file = self.root / "hook-scope.json"
        scope_file.write_text(json.dumps(self.scope(self.child_id)))
        script = str(Path(__file__).resolve().parents[1] / "engine/file_access_hook.py")
        def hook(tool, args):
            event = {"tool_name": tool, "tool_input": args, "cwd": str(self.root)}
            run = subprocess.run([sys.executable, "-I", "-B", script, "--provider", "claude", "--scope", str(scope_file)],
                input=json.dumps(event), capture_output=True, text=True, cwd=str(self.root), timeout=10)
            self.assertEqual(run.returncode, 0, run.stderr)
            return json.loads(run.stdout) if run.stdout.strip() else {}
        denied = hook("Write", {"file_path": str(self.path), "content": "changed"})
        self.assertIn("deny", json.dumps(denied))
        grant(self.root, "parent", [str(self.path)], "delete")
        delegate_subagent_access(self.scope("parent"), self.child_id, [str(self.path)], access="delete")
        self.assertNotIn("deny", json.dumps(hook("Write", {"file_path": str(self.path), "content": "changed"})))
        self.path.write_text("changed")
        self.assertNotIn("deny", json.dumps(hook("Bash", {"command": "rm " + str(self.path)})))
        self.path.unlink()


if __name__ == "__main__":
    unittest.main()
