"""Native Codex permissions, streaming and cancellation, with offline CLI peers."""

import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from engine import runtime
from engine.codex_permissions import CodexProtocol, _permission_config, run_codex_interactive
from engine.context import ContextTracker
from engine.permission_rpc import JSONLineProcess
from engine.stream import Transcript


PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII="


class CodexProtocolTests(unittest.TestCase):
    def make(self, reply=None, mode="ask"):
        self.requests = []
        def callback(request):
            self.requests.append(request)
            return reply if reply is not None else {"decision": "deny"}
        return CodexProtocol(Transcript(), ContextTracker("openai", "gpt-test"), None,
                             permission_mode=mode, on_interaction=callback)

    def test_native_command_approvals_require_explicit_allow_and_preserve_details(self):
        for reply, expected in [({"decision": "allow"}, "accept"), ({"decision": "deny"}, "decline"), ({}, "decline")]:
            with self.subTest(reply=reply):
                protocol = self.make(reply)
                result = protocol.request("item/commandExecution/requestApproval", {
                    "itemId": "shell", "command": "mkdir output", "cwd": "/project", "reason": "Create report folder"})
                self.assertEqual(result, {"decision": expected})
                self.assertIn("mkdir output", self.requests[0]["detail"])
                self.assertIn("/project", self.requests[0]["detail"])
                self.assertEqual(self.requests[0]["kind"], "permission")

    def test_file_approval_uses_native_pending_patch(self):
        protocol = self.make({"decision": "allow"})
        protocol.notification("item/started", {"item": {"id": "patch", "type": "fileChange", "changes": [
            {"path": "/project/report.txt", "kind": {"type": "add"}, "diff": "+report"}], "status": "inProgress"}})
        self.assertEqual(protocol.request("item/fileChange/requestApproval", {"itemId": "patch"}), {"decision": "accept"})
        self.assertIn("report.txt", self.requests[0]["detail"])
        self.assertIn("+report", self.requests[0]["detail"])

    def test_permission_profile_grants_only_the_requested_scope(self):
        permissions = {"network": {"enabled": True}, "fileSystem": {"write": ["/project/output"]}}
        protocol = self.make({"decision": "allow"})
        self.assertEqual(protocol.request("item/permissions/requestApproval", {"permissions": permissions}),
                         {"permissions": permissions, "scope": "turn"})
        protocol = self.make({"decision": "deny"})
        self.assertEqual(protocol.request("item/permissions/requestApproval", {"permissions": permissions}),
                         {"permissions": {}, "scope": "turn"})

    def test_full_access_and_auto_review_never_host_approve_residual_permissions_or_questions(self):
        for mode in ["auto", "openai:never:danger-full-access:user", "openai:on-request:workspace-write:auto_review"]:
            with self.subTest(mode=mode):
                protocol = self.make({"answers": {"colour": ["Blue"]}}, mode=mode)
                self.assertEqual(protocol.request("item/commandExecution/requestApproval", {}), {"decision": "decline"})
                reply = protocol.request("item/tool/requestUserInput", {"questions": [
                    {"id": "colour", "header": "Colour", "question": "Which colour?", "options": [{"label": "Blue", "description": "Ocean blue"}]}]})
                self.assertEqual(reply, {"answers": {"colour": {"answers": ["Blue"]}}})
                self.assertEqual([request["kind"] for request in self.requests], ["permission", "question"])
                protocol = self.make({"decision": "allow"}, mode=mode)
                self.assertEqual(protocol.request("item/commandExecution/requestApproval", {}), {"decision": "accept"})
                self.assertEqual(len(self.requests), 1)

    def test_mcp_approval_is_identified_only_by_native_metadata(self):
        permission = {"mode": "form", "message": "Run shell command?", "serverName": "tools",
                      "requestedSchema": {"type": "object", "properties": {}},
                      "_meta": {"codex_approval_kind": "mcp_tool_call", "tool_name": "write_file", "tool_params": {"path": "report.txt"}}}
        protocol = self.make({"decision": "allow"}, mode="auto")
        self.assertEqual(protocol.request("mcpServer/elicitation/request", permission), {"action": "accept", "content": {}})
        self.assertEqual(self.requests[0]["kind"], "permission")
        permission.pop("_meta")
        self.assertEqual(protocol.request("mcpServer/elicitation/request", permission), {"action": "decline"})
        self.assertEqual(self.requests[1]["kind"], "question")

    def test_mcp_form_preserves_boolean_numeric_and_multiselect_types_in_auto(self):
        protocol = self.make({"answers": {"name": ["Alice"], "count": ["3"], "active": ["Yes"], "colours": ["Ocean", "Green"]}}, mode="auto")
        params = {"mode": "form", "message": "Fill the form", "requestedSchema": {"type": "object", "required": ["name", "count"], "properties": {
            "name": {"type": "string"}, "count": {"type": "integer", "minimum": 1}, "active": {"type": "boolean"},
            "colours": {"type": "array", "items": {"anyOf": [{"const": "blue", "title": "Ocean"}, {"const": "green", "title": "Green"}]}}}}}
        self.assertEqual(protocol.request("mcpServer/elicitation/request", params),
                         {"action": "accept", "content": {"name": "Alice", "count": 3, "active": True, "colours": ["blue", "green"]}})
        self.assertEqual(self.requests[0]["kind"], "question")
        self.assertTrue(self.requests[0]["questions"][-1]["multiSelect"])

    def test_mcp_invalid_required_value_is_not_silently_accepted(self):
        protocol = self.make()
        replies = iter([{"answers": {"count": ["2.5"]}}, {"answers": {"count": ["4"]}}])
        protocol.on_interaction = lambda request: next(replies)
        params = {"mode": "form", "requestedSchema": {"type": "object", "required": ["count"], "properties": {"count": {"type": "integer"}}}}
        self.assertEqual(protocol.elicitation(params), {"action": "accept", "content": {"count": 4}})

    def test_url_elicitation_requires_human_even_in_auto(self):
        protocol = self.make({"answers": {"confirm": ["Continue"]}}, mode="auto")
        self.assertEqual(protocol.elicitation({"mode": "url", "url": "https://example.com/login", "message": "Complete sign in"}), {"action": "accept"})
        self.assertIn("https://example.com/login", self.requests[0]["detail"])
        self.assertEqual(self.requests[0]["kind"], "question")

    def test_legacy_approvals_and_unknown_requests_are_not_unconditionally_accepted(self):
        protocol = self.make({"decision": "deny"})
        self.assertIn("denied", protocol.request("execCommandApproval", {"command": ["rm", "file"]})["decision"])
        self.assertIsNone(protocol.request("future/unknownPermission", {}))

    def test_stream_deltas_share_parser_do_not_duplicate_final_or_mix_reasoning(self):
        protocol = self.make()
        protocol.notification("thread/started", {"thread": {"id": "root"}})
        for method, params in [
            ("item/started", {"item": {"type": "reasoning", "id": "r", "summary": []}}),
            ("item/reasoning/summaryTextDelta", {"itemId": "r", "summaryIndex": 0, "delta": "Consider "}),
            ("item/reasoning/summaryTextDelta", {"itemId": "r", "summaryIndex": 0, "delta": "options."}),
            ("item/completed", {"item": {"type": "reasoning", "id": "r", "summary": ["Consider options."]}}),
            ("item/agentMessage/delta", {"itemId": "a", "delta": "**Done**"}),
            ("item/completed", {"item": {"type": "agentMessage", "id": "a", "text": "**Done**"}}),
        ]:
            protocol.notification(method, {"threadId": "root", **params})
        protocol.transcript.close()
        self.assertEqual(protocol.transcript.answer_text(), "**Done**")
        self.assertEqual(protocol.transcript.text().count("Consider options."), 1)
        self.assertEqual(protocol.transcript.text().count("**Done**"), 1)
        self.assertLess(protocol.transcript.text().find("<<<END_YAAM_THINK>>>"), protocol.transcript.text().find("**Done**"))

    def test_mcp_and_native_image_resources_use_shared_media_parser(self):
        with tempfile.TemporaryDirectory() as directory:
            protocol = self.make()
            protocol.cwd = directory
            protocol.notification("item/completed", {"item": {"id": "image", "type": "imageGeneration", "status": "completed", "result": PNG}})
            protocol.notification("item/completed", {"item": {"id": "mcp", "type": "mcpToolCall", "server": "files", "tool": "make_report", "status": "completed", "result": {
                "content": [{"type": "resource_link", "uri": "https://example.com/report.pdf", "name": "Report", "mimeType": "application/pdf"}]}}})
            protocol.transcript.close()
            self.assertIn("data:image/png;base64,", protocol.transcript.text())
            self.assertIn("https://example.com/report.pdf", protocol.transcript.text())
            self.assertIn("<<<YAAM_TOOL:", protocol.transcript.text())

    def test_child_turn_completion_cannot_finish_parent_or_replace_context(self):
        protocol = self.make()
        protocol.thread_id = "parent"
        protocol.notification("turn/completed", {"threadId": "child", "turn": {"id": "child-turn", "status": "completed", "items": []}})
        self.assertFalse(protocol.completed)
        protocol.notification("thread/tokenUsage/updated", {"threadId": "parent", "tokenUsage": {
            "modelContextWindow": 100000, "last": {"inputTokens": 1234, "outputTokens": 66, "totalTokens": 1300}}})
        self.assertEqual(protocol.tracker.snapshot()["used"], 1300)
        self.assertEqual(protocol.tracker.snapshot()["total"], 100000)

    def test_parent_and_child_parse_interleaved_items_with_the_same_local_ids(self):
        from engine.subagents import SubagentHub
        protocol = self.make()
        protocol.thread_id = "root"
        hub = protocol.state["subagents"] = SubagentHub()
        for thread in ("root", "child"):
            protocol.notification("item/started", {"threadId": thread, "item": {
                "id": "a", "type": "agentMessage", "text": thread + " "}})
        for thread in ("child", "root"):
            protocol.notification("item/agentMessage/delta", {"threadId": thread, "itemId": "a", "delta": "ok"})
            protocol.notification("turn/plan/updated", {"threadId": thread, "plan": [
                {"step": "Check " + thread, "status": "completed"}]})
        for transcript, thread, other in [(protocol.transcript, "root", "child"),
                                          (hub.sessions["child"].transcript, "child", "root")]:
            transcript.close()
            self.assertEqual(transcript.answer_text(), thread + " ok")
            self.assertIn("Check " + thread, transcript.text())
            self.assertNotIn(other, transcript.text())

    def test_child_file_approval_shows_latest_native_patch_without_mixing_parent_items(self):
        protocol = self.make({"decision": "allow"})
        protocol.thread_id = "parent"
        parent = {"id": "same-item", "type": "commandExecution", "command": "pwd", "status": "inProgress"}
        child = {"id": "same-item", "type": "fileChange", "changes": [], "status": "inProgress"}
        protocol.notification("item/started", {"threadId": "parent", "item": parent})
        before = protocol.transcript.text()
        protocol.notification("item/started", {"threadId": "child", "item": child})
        protocol.notification("item/fileChange/patchUpdated", {"threadId": "child", "itemId": "same-item", "changes": [
            {"path": "/project/child-report.txt", "kind": {"type": "add"}, "diff": "+Latest proposed content"}]})
        response = protocol.request("item/fileChange/requestApproval", {"threadId": "child", "itemId": "same-item"})
        self.assertEqual(response, {"decision": "accept"})
        self.assertIn("child-report.txt", self.requests[0]["detail"])
        self.assertIn("+Latest proposed content", self.requests[0]["detail"])
        self.assertEqual(protocol.transcript.text(), before)
        self.assertEqual(protocol.items["same-item"], parent)

    def test_permission_config_preserves_native_mcp_and_app_policy_instead_of_overriding_it(self):
        config = {"mcp_servers": {"YAAM": {"default_tools_approval_mode": "auto", "tools": {"write": {"approval_mode": "approve"}}}},
                  "apps": {"mail": {"default_tools_approval_mode": "auto", "tools": {"send": {"approval_mode": "approve"}}}}}
        before = json.dumps(config, sort_keys=True)
        overrides = _permission_config(config)
        self.assertNotIn("mcp_servers", overrides)
        self.assertNotIn("apps", overrides)
        self.assertNotIn("approvals_reviewer", overrides)
        self.assertTrue(overrides["features.default_mode_request_user_input"])
        self.assertEqual(json.dumps(config, sort_keys=True), before)

    def test_config_transport_punctuated_names_and_nulls_remain_owned_by_native_cli(self):
        config = {"mcp_servers": {"company.files": {"command": "/tool", "env": {"TOKEN": "test"}, "startup_timeout_sec": None,
                  "tools": {"files.write": {"enabled": False}}}}}
        before = json.dumps(config, sort_keys=True)
        self.assertEqual(_permission_config(config), {"features.default_mode_request_user_input": True})
        self.assertEqual(json.dumps(config, sort_keys=True), before)


PEER = r'''
import json, os, sys, time
def read():
    line = sys.stdin.readline()
    if not line: sys.exit(0)
    result = json.loads(line)
    with open(os.environ['YAAM_CODEX_TEST_LOG'], 'a') as log: log.write(json.dumps(result) + '\n')
    return result
def send(value): print(json.dumps(value), flush=True)
request = read(); send({'id': request['id'], 'result': {}})
assert read()['method'] == 'initialized'
request = read(); send({'id': request['id'], 'result': {'config': {'mcp_servers': {'YAAM': {'default_tools_approval_mode': 'auto'}}}}})
request = read(); send({'id': request['id'], 'result': {'thread': {'id': 'thread-1'}}})
request = read()
text = ''.join(part.get('text', '') for part in request['params'].get('input', []))
assert len(text) <= 1048576, 'Input exceeds the maximum length of 1048576 characters.'
if '[YAAM complete input]' in text:
    reference = json.loads(text.rsplit('\n', 1)[1])
    with open(reference['path'], 'rb') as source: content = source.read()
    import hashlib
    assert hashlib.sha256(content).hexdigest() == reference['sha256']
    assert len(content.decode('utf-8')) == reference['characters']
    assert len(content) == reference['bytes']
if os.environ.get('YAAM_CODEX_TEST_FAIL'):
    send({'id': request['id'], 'error': {'code': -32602, 'message': 'Input exceeds the maximum length'}})
    while True: time.sleep(1)
send({'id': request['id'], 'result': {'turn': {'id': 'turn-1'}}})
send({'id': 2, 'method': 'item/commandExecution/requestApproval', 'params': {'threadId': 'thread-1', 'turnId': 'turn-1', 'itemId': 'cmd', 'command': 'write report.txt', 'cwd': '/project'}})
permission = read()
send({'id': 'question', 'method': 'item/tool/requestUserInput', 'params': {'threadId': 'thread-1', 'turnId': 'turn-1', 'itemId': 'question', 'questions': [{'id': 'name', 'header': 'Name', 'question': 'Which title?', 'options': []}]}})
answer = read()
send({'method': 'thread/tokenUsage/updated', 'params': {'threadId': 'thread-1', 'tokenUsage': {'modelContextWindow': 99999, 'last': {'inputTokens': 900, 'outputTokens': 100, 'totalTokens': 1000}}}})
send({'method': 'item/agentMessage/delta', 'params': {'threadId': 'thread-1', 'itemId': 'a', 'delta': 'Done'}})
send({'method': 'item/completed', 'params': {'threadId': 'thread-1', 'item': {'id': 'a', 'type': 'agentMessage', 'text': 'Done'}}})
send({'method': 'turn/completed', 'params': {'threadId': 'thread-1', 'turn': {'id': 'turn-1', 'status': 'completed', 'items': []}}})
while True: time.sleep(1)
'''


# The app server of a chat turn: Codex lists YAAM's hook and accepts its trust first.
SCOPED_PEER = r'''
import json, os, sys, time
def read():
    line = sys.stdin.readline()
    if not line: sys.exit(0)
    result = json.loads(line)
    with open(os.environ['YAAM_CODEX_TEST_LOG'], 'a') as log: log.write(json.dumps(result) + '\n')
    return result
def send(value): print(json.dumps(value), flush=True)
request = read(); send({'id': request['id'], 'result': {}})
assert read()['method'] == 'initialized'
request = read(); assert request['method'] == 'hooks/list'
source = os.path.join(os.environ['CODEX_HOME'], 'hooks.json')
assert 'file_access_hook.py' in open(source).read()
send({'id': request['id'], 'result': {'data': [{'cwd': os.getcwd(), 'hooks': [
    {'key': source + ':pre_tool_use:0:0', 'sourcePath': source, 'currentHash': 'sha256:yaam-hook', 'trustStatus': 'untrusted'}]}]}})
request = read(); assert request['method'] == 'config/batchWrite'; send({'id': request['id'], 'result': {'status': 'ok'}})
request = read(); send({'id': request['id'], 'result': {'config': {}}})
request = read(); send({'id': request['id'], 'result': {'thread': {'id': 'thread-1'}}})
request = read(); send({'id': request['id'], 'result': {'turn': {'id': 'turn-1'}}})
send({'method': 'item/completed', 'params': {'threadId': 'thread-1', 'item': {'id': 'a', 'type': 'agentMessage', 'text': 'Done'}}})
send({'method': 'turn/completed', 'params': {'threadId': 'thread-1', 'turn': {'id': 'turn-1', 'status': 'completed', 'items': []}}})
while True: time.sleep(1)
'''


class CodexTransportTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.addCleanup(runtime.reset)
        # The real path, as the app gives the engine: macOS reaches the
        # temporary folder through a link (/var -> /private/var).
        self.root = Path(self.folder.name).resolve()
        self.script = self.root / "peer.py"
        self.script.write_text(PEER)
        self.log = self.root / "requests.jsonl"
        self.processes = []
        self.commands = []

    def run_peer(self, mode="ask", callback=None, fail=False, timeout=5000, message="Prior messages\nNew request"):
        def factory(argv, cwd, timeout_ms=0, extra_env=None):
            self.commands.append(argv)
            env = {**(extra_env or {}), "YAAM_CODEX_TEST_LOG": str(self.log)}
            if fail:
                env["YAAM_CODEX_TEST_FAIL"] = "1"
            process = JSONLineProcess([sys.executable, str(self.script)], cwd, timeout_ms, extra_env=env)
            self.processes.append(process)
            return process
        with patch("engine.providers.resolve_binary", return_value=str(Path(__file__).resolve().parent / "fixtures/fake_llm.py")), patch("engine.permission_rpc.JSONLineProcess", side_effect=factory), redirect_stdout(io.StringIO()):
            return run_codex_interactive("gpt-test", "high", message, self.root, timeout,
                                         permission_mode=mode, on_interaction=callback)

    def test_final_rpc_input_is_bounded_even_when_yaam_hints_push_it_over_the_limit(self):
        from engine.codex_input import MAX_INPUT_CHARS
        for message in ("x" * (MAX_INPUT_CHARS - 50), "Long log\n" * 400_000 + "\nRisolvi l'errore finale."):
            with self.subTest(length=len(message)):
                self.log.unlink(missing_ok=True)
                result = self.run_peer(message=message, timeout=10000)
                self.assertEqual(result["code"], 0)
                sent = [json.loads(line) for line in self.log.read_text().splitlines()]
                text = next(row["params"]["input"][0]["text"] for row in sent if row.get("method") == "turn/start")
                self.assertLess(len(text), MAX_INPUT_CHARS)
                self.assertIn("[YAAM complete input]", text)
                self.assertGreater(json.loads(text.rsplit("\n", 1)[1])["characters"], MAX_INPUT_CHARS)
                self.assertFalse(Path(json.loads(text.rsplit("\n", 1)[1])["path"]).exists())
                self.assertIsNotNone(self.processes[-1].proc.poll())

    def test_complete_ask_roundtrip_preserves_model_effort_context_and_daemon_cleanup(self):
        calls = []
        def callback(request):
            calls.append(request)
            return {"decision": "allow", "answers": {"name": ["Report"]}}
        result = self.run_peer(callback=callback)
        messages = [json.loads(line) for line in self.log.read_text().splitlines()]
        thread = next(value["params"] for value in messages if value.get("method") == "thread/start")
        turn = next(value["params"] for value in messages if value.get("method") == "turn/start")
        self.assertEqual(thread["sandbox"], "read-only")
        self.assertEqual(thread["approvalPolicy"], "on-request")
        self.assertEqual(thread["approvalsReviewer"], "user")
        self.assertIs(thread["experimentalRawEvents"], True)
        self.assertNotIn("mcp_servers", thread["config"])
        self.assertEqual(turn["model"], "gpt-test")
        self.assertEqual(turn["effort"], "high")
        self.assertTrue(turn["input"][0]["text"].endswith("Prior messages\nNew request"))
        self.assertIn("show_html", turn["input"][0]["text"])
        self.assertNotIn("YAAM_whiteboard", turn["input"][0]["text"])
        self.assertEqual([call["kind"] for call in calls], ["permission", "question"])
        self.assertIn({"id": 2, "result": {"decision": "accept"}}, messages)
        self.assertIn({"id": "question", "result": {"answers": {"name": {"answers": ["Report"]}}}}, messages)
        self.assertEqual(result["output"], "Done")
        self.assertEqual(result["context"]["used"], 1000)
        self.assertEqual(result["context"]["total"], 99999)
        self.assertEqual(result["code"], 0)
        self.assertIsNotNone(self.processes[0].proc.poll())

    def test_legacy_auto_maps_to_native_never_full_access_and_preserves_residual_human_requests(self):
        calls = []
        def callback(request):
            calls.append(request)
            return {"answers": {"name": ["Report"]}}
        self.run_peer(mode="auto", callback=callback)
        messages = [json.loads(line) for line in self.log.read_text().splitlines()]
        thread = next(value["params"] for value in messages if value.get("method") == "thread/start")
        self.assertEqual(thread["sandbox"], "danger-full-access")
        self.assertEqual(thread["approvalPolicy"], "never")
        self.assertEqual(thread["approvalsReviewer"], "user")
        self.assertEqual([call["kind"] for call in calls], ["permission", "question"])
        self.assertIn({"id": 2, "result": {"decision": "decline"}}, messages)

    def test_every_native_policy_sandbox_reviewer_combination_reaches_the_cli_unchanged(self):
        for policy in ["on-request", "never"]:
            for sandbox in ["read-only", "workspace-write", "danger-full-access"]:
                for reviewer in ["user", "auto_review"]:
                    with self.subTest(policy=policy, sandbox=sandbox, reviewer=reviewer):
                        self.log.unlink(missing_ok=True)
                        mode = f"openai:{policy}:{sandbox}:{reviewer}"
                        calls = []
                        result = self.run_peer(mode=mode, callback=lambda request: calls.append(request) or {"decision": "deny"})
                        messages = [json.loads(line) for line in self.log.read_text().splitlines()]
                        thread = next(value["params"] for value in messages if value.get("method") == "thread/start")
                        turn = next(value["params"] for value in messages if value.get("method") == "turn/start")
                        self.assertEqual((thread["approvalPolicy"], thread["sandbox"], thread["approvalsReviewer"]), (policy, sandbox, reviewer))
                        self.assertEqual((turn["approvalPolicy"], turn["approvalsReviewer"]), (policy, reviewer))
                        self.assertEqual((turn["model"], turn["effort"]), ("gpt-test", "high"))
                        self.assertIn('approvals_reviewer=' + json.dumps(reviewer), self.commands[-1])
                        self.assertNotIn("mcp_servers", thread["config"])
                        self.assertNotIn("apps", thread["config"])
                        self.assertNotIn("sandboxPolicy", turn, "the turn retains its thread's native sandbox settings")
                        self.assertEqual([call["kind"] for call in calls], ["permission", "question"])
                        self.assertIn({"id": 2, "result": {"decision": "decline"}}, messages)
                        self.assertEqual(result["code"], 0)

    def test_scoped_turns_trust_only_yaam_file_access_hook_and_keep_the_selected_sandbox(self):
        """The CLI applies the sandbox the user selected; YAAM's hook is trusted before the thread starts."""
        from engine.chat_isolation import chat_isolation
        project = self.root / "project"
        project.mkdir()
        scope = {"root": str(project), "chat_id": "own", "read_paths": [],
                 "write_dirs": [str(project / "YAAM-data/chats/own" / name) for name in ("output", "tmp", "media")]}
        self.script.write_text(SCOPED_PEER)
        for sandbox in ("read-only", "workspace-write", "danger-full-access"):
            with self.subTest(sandbox=sandbox):
                self.log.unlink(missing_ok=True)
                with chat_isolation(scope), patch.dict(os.environ, {"CODEX_HOME": str(self.root / "codex-home")}):
                    result = self.run_peer(mode=f"openai:on-request:{sandbox}:user",
                                           callback=lambda request: {"decision": "deny"})
                messages = [json.loads(line) for line in self.log.read_text().splitlines()]
                methods = [value.get("method") for value in messages]
                self.assertEqual(methods[:6], ["initialize", "initialized", "hooks/list", "config/batchWrite",
                                               "config/read", "thread/start"])
                listed = next(value for value in messages if value.get("method") == "hooks/list")
                self.assertEqual(listed["params"], {"cwds": [str(self.root)]})
                [edit] = next(value for value in messages if value.get("method") == "config/batchWrite")["params"]["edits"]
                hooks_file = Path(edit["keyPath"].split('"')[1].split(":")[0])
                self.assertEqual(hooks_file.name, "hooks.json")
                self.assertEqual(edit["value"], "sha256:yaam-hook")
                self.assertEqual(edit["mergeStrategy"], "upsert")
                thread = next(value["params"] for value in messages if value.get("method") == "thread/start")
                turn = next(value["params"] for value in messages if value.get("method") == "turn/start")
                self.assertEqual(thread["sandbox"], sandbox, "the thread keeps the selected native mode")
                self.assertNotIn("sandboxPolicy", turn)
                self.assertEqual(result["code"], 0)

    def test_trust_covers_only_the_hooks_file_yaam_wrote(self):
        from engine.codex_permissions import trust_edits
        ours = self.root / "home/hooks.json"
        ours.parent.mkdir()
        ours.write_text("{}")
        listing = {"data": [{"cwd": "/p", "hooks": [
            {"key": f"{ours}:pre_tool_use:0:0", "sourcePath": str(ours), "currentHash": "sha256:a", "trustStatus": "untrusted"},
            {"key": "/p/.codex/hooks.json:pre_tool_use:0:0", "sourcePath": "/p/.codex/hooks.json",
             "currentHash": "sha256:b", "trustStatus": "untrusted"},
            {"key": f"{ours}:post_tool_use:0:0", "sourcePath": str(ours), "currentHash": "sha256:c", "trustStatus": "trusted"},
        ]}]}
        self.assertEqual(trust_edits(listing, str(ours)), [
            {"keyPath": "hooks.state." + json.dumps(f"{ours}:pre_tool_use:0:0") + ".trusted_hash",
             "mergeStrategy": "upsert", "value": "sha256:a"}])

    def test_invalid_or_retired_native_modes_do_not_launch_a_cli(self):
        for mode in ["openai:untrusted:read-only:user", "openai:on-failure:workspace-write:user",
                     "openai:on-request:root:user", "openai:on-request:read-only:other", "claude:default"]:
            with self.subTest(mode=mode), self.assertRaises(Exception):
                self.run_peer(mode=mode)
        self.assertEqual(self.commands, [])

    def test_mismatched_native_thread_permissions_stop_before_turn_start(self):
        self.script.write_text(PEER.replace("'thread': {'id': 'thread-1'}", "'thread': {'id': 'thread-1'}, 'sandbox': {'type': 'dangerFullAccess'}"))
        with self.assertRaisesRegex(Exception, "requested readOnly"):
            self.run_peer(mode="openai:on-request:read-only:user")
        requests = [json.loads(line) for line in self.log.read_text().splitlines()]
        self.assertNotIn("turn/start", [msg.get("method") for msg in requests])

    def test_stop_while_awaiting_permission_kills_process_without_approval(self):
        entered = threading.Event()
        release = threading.Event()
        def callback(request):
            entered.set()
            release.wait(5)
            return {"decision": "allow"}
        def cancel():
            if entered.wait(2):
                runtime.request_cancel()
        worker = threading.Thread(target=cancel, daemon=True)
        worker.start()
        start = time.monotonic()
        try:
            result = self.run_peer(callback=callback)
        finally:
            release.set()
            worker.join(timeout=1)
        self.assertTrue(result["cancelled"])
        self.assertLess(time.monotonic() - start, 3)
        self.assertIsNotNone(self.processes[0].proc.poll())
        replies = [json.loads(line) for line in self.log.read_text().splitlines()]
        self.assertFalse(any(value.get("result", {}).get("decision") == "accept" for value in replies))

    def test_rpc_failure_is_an_error_not_an_assistant_message(self):
        with self.assertRaisesRegex(Exception, "turn/start: Input exceeds"):
            self.run_peer(fail=True)
        self.assertIsNotNone(self.processes[0].proc.poll())

    def test_stop_before_handshake_does_not_start_a_provider(self):
        runtime.request_cancel()
        result = self.run_peer()
        self.assertTrue(result["cancelled"])
        self.assertIsNone(self.processes[0].proc)
        self.assertFalse(self.log.exists())


if __name__ == "__main__":
    unittest.main()
