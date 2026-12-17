import contextlib
import io
import json
import sys
import tempfile
import threading
import time
import unittest
from collections import deque
from pathlib import Path
from unittest.mock import patch

from engine import runtime
from engine.errors import EngineError
from engine.permission_clis import (
    GROK_SANDBOX_REFUSED, _claude_reply, _grok_reply, run_claude_interactive, run_grok_interactive,
)
from engine.permission_rpc import JSONLineProcess, ProcessInterrupted


class ProtocolFixture:
    """Synthetic native peer: it cannot complete until the host replies."""
    def __init__(self, provider, native_request=None):
        self.provider = provider
        self.native_request = native_request
        self.events = deque()
        self.sent = []
        self.requests = []
        self.cancelled = self.timed_out = False
        self.argv = []
        self.proc = None

    def factory(self, argv, cwd, timeout_ms=0, extra_env=None):
        self.argv = argv
        self.cwd = cwd
        self.extra_env = extra_env
        if "--mcp-config" in argv:
            self.mcp_config = json.loads(Path(argv[argv.index("--mcp-config") + 1]).read_text())
        return self

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def stderr_text(self):
        return ""

    def interact(self, callback, request):
        self.requests.append(request)
        return callback(request) if callback else {"decision": "deny"}

    def send(self, event):
        self.sent.append(event)
        text = (event.get("message") or {}).get("content", "")
        if event.get("type") == "user" and "[YAAM subagent state changes]" in text:
            from engine.subagent_name_mcp import current_bridge
            bridge = current_bridge()
            for change in json.loads(text.split("\n")[1]):
                if change["status"] in ("waiting", "failed"):
                    record = bridge.read(change["id"], original=True)
                    assert record["native"]["status"] in ("waiting", "failed")
                    bridge.resolve(change["id"], "The synthetic parent inspected native terminal state and all recorded messages.")
            self.events.append({"type": "result", "uuid": "review-" + str(len(self.sent)), "is_error": False, "result": "**Done.**"})
            return
        if self.provider == "claude":
            if event.get("type") == "control_request":
                self.events.append({"type": "control_response", "response": {
                    "subtype": "success", "request_id": event["request_id"], "response": {},
                }})
            elif event.get("type") == "user":
                if self.native_request:
                    self.events.append(self.native_request)
                else:
                    self.complete()
            elif event.get("type") == "control_response":
                self.complete()
        else:
            method = event.get("method")
            if method == "initialize":
                self.events.append({"jsonrpc": "2.0", "id": event["id"], "result": {"protocolVersion": 1, "_meta": {
                    "modelState": {"currentModelId": "grok-model", "availableModels": [
                        {"modelId": "grok-model", "_meta": {"totalContextTokens": 500000}},
                    ]},
                }}})
            elif method == "session/new":
                self.events.append({"jsonrpc": "2.0", "id": event["id"], "result": {"sessionId": "mock-session"}})
            elif method == "session/prompt":
                if self.native_request:
                    self.events.append(self.native_request)
                else:
                    self.complete()
            elif "id" in event and not method:
                self.complete()

    def complete(self):
        if self.provider == "claude":
            self.events.extend([
                {"type": "assistant", "message": {"id": "answer-1", "model": "claude-model",
                    "usage": {"input_tokens": 23, "output_tokens": 7},
                    "content": [{"type": "thinking", "thinking": "Checking."}, {"type": "text", "text": "**Done.**"}]}},
                {"type": "result", "is_error": False, "result": "**Done.**"},
            ])
        else:
            self.events.extend([
                {"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "mock-session", "update": {
                    "sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Checking."}}}},
                {"jsonrpc": "2.0", "method": "x.ai/session/update", "params": {"sessionId": "mock-session", "update": {
                    "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "**Done.**"}}}},
                {"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "mock-session", "update": {
                    "sessionUpdate": "usage", "usage": {"input_tokens": 23, "output_tokens": 7}}}},
                {"jsonrpc": "2.0", "id": "YAAM-prompt", "result": {"stopReason": "end_turn"}},
            ])

    def receive(self):
        if not self.events:
            raise AssertionError("The provider is still waiting for its native permission response")
        return self.events.popleft()

    def poll(self):
        return self.events.popleft() if self.events else None


class PermissionAdapterTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()

    def tearDown(self):
        runtime.reset()

    def run_adapter(self, provider, request=None, mode="ask", callback=None, message="Generate a dolphin", fixture=None):
        fixture = fixture or ProtocolFixture(provider, request)
        fn = run_claude_interactive if provider == "claude" else run_grok_interactive
        with tempfile.TemporaryDirectory(prefix="YAAM-permission-test-") as directory:
            with patch("engine.providers.resolve_binary", return_value=f"/{provider}"), \
                    patch("engine.permission_clis.JSONLineProcess", side_effect=fixture.factory), \
                    contextlib.redirect_stdout(io.StringIO()):
                result = fn(f"{provider}-model", "high", message, directory,
                            permission_mode=mode, on_interaction=callback)
        return fixture, result

    def claude_request(self, name="Write", tool_input=None):
        return {"type": "control_request", "request_id": "native-approval-7", "request": {
            "subtype": "can_use_tool", "tool_name": name, "tool_use_id": "tool-7",
            "input": tool_input or {"file_path": "/tmp/dolphin.svg", "content": "<svg/>"},
            "description": "Save the dolphin", "decision_reason": "A file write needs permission",
        }}

    def grok_request(self):
        return {"jsonrpc": "2.0", "id": 75, "method": "session/request_permission", "params": {
            "sessionId": "mock-session", "toolCall": {"toolCallId": "write-3", "title": "Write dolphin.svg",
                "kind": "edit", "rawInput": {"path": "/tmp/dolphin.svg", "contents": "<svg/>"}},
            "options": [{"optionId": "remember", "kind": "allow_always", "name": "Always allow"},
                        {"optionId": "once", "kind": "allow_once", "name": "Allow once"},
                        {"optionId": "no", "kind": "reject_once", "name": "Reject"}],
        }}

    def test_claude_manual_uses_native_pending_input_and_selected_cli_options(self):
        native = self.claude_request()
        fixture, result = self.run_adapter("claude", native, callback=lambda request: {"decision": "allow"})
        self.assertIn("--permission-prompt-tool", fixture.argv)
        self.assertNotIn("dontAsk", fixture.argv)
        self.assertIn("manual", fixture.argv)
        self.assertEqual(fixture.argv[fixture.argv.index("--model") + 1], "claude-model")
        self.assertEqual(fixture.argv[fixture.argv.index("--effort") + 1], "high")
        response = fixture.sent[-1]["response"]
        self.assertEqual(response["request_id"], "native-approval-7")
        self.assertEqual(response["response"], {"behavior": "allow", "updatedInput": native["request"]["input"]})
        self.assertEqual(len(fixture.requests), 1)
        self.assertEqual(fixture.requests[0]["kind"], "permission")
        self.assertEqual(result["output"], "**Done.**")
        self.assertEqual(result["context"]["used"], 23)
        self.assertEqual(result["code"], 0)
        self.assertEqual(sum(event.get("type") == "user" for event in fixture.sent), 1)

    def test_claude_deny_or_missing_handler_never_grants_permission(self):
        for callback in (None, lambda request: {"decision": "deny"}):
            fixture, _ = self.run_adapter("claude", self.claude_request(), callback=callback)
            self.assertEqual(fixture.sent[-1]["response"]["response"]["behavior"], "deny")

    def test_claude_legacy_auto_preserves_native_bypass_and_residual_approval(self):
        fixture, _ = self.run_adapter("claude", self.claude_request(), "auto",
                                      lambda request: {"decision": "allow"})
        self.assertIn("bypassPermissions", fixture.argv)
        self.assertEqual(fixture.sent[-1]["response"]["response"]["behavior"], "allow")
        self.assertEqual(len(fixture.requests), 1)

    def test_claude_chat_loads_preview_mcp_without_knowledge_base_selection(self):
        for mode in ("ask", "auto"):
            fixture, result = self.run_adapter("claude", mode=mode)
            self.assertEqual(set(fixture.mcp_config["mcpServers"]), {"YAAM_file_preview_chat_sys", "YAAM_html_chat_render_sys", "YAAM_subagent_name_sys", "YAAM_references_sys"})
            spec = fixture.mcp_config["mcpServers"]["YAAM_file_preview_chat_sys"]
            self.assertEqual(spec["type"], "stdio")
            self.assertEqual(spec["args"], ["-m", "engine.chat_preview_mcp", "file"])
            self.assertEqual(spec["env"]["YAAM_CHAT_PROJECT_ROOT"], str(Path(fixture.cwd).resolve()))
            hint = fixture.argv[fixture.argv.index("--append-system-prompt") + 1]
            self.assertIn("show_html(html, title)", hint)
            self.assertIn("show_file(path)", hint)
            self.assertNotIn("YAAM_whiteboard", hint)
            self.assertFalse(Path(fixture.argv[fixture.argv.index("--mcp-config") + 1]).exists())
            self.assertEqual(result["code"], 0)

    def test_claude_preview_tools_obey_selected_native_permissions(self):
        request = self.claude_request("mcp__YAAM_chat__show_html", {"html": "<h1>Hello</h1>"})
        fixture, _ = self.run_adapter("claude", request, callback=lambda _: {"decision": "deny"})
        self.assertEqual(fixture.requests[0]["tool"], "mcp__YAAM_chat__show_html")
        self.assertEqual(fixture.sent[-1]["response"]["response"]["behavior"], "deny")
        fixture, _ = self.run_adapter("claude", request, mode="auto",
            callback=lambda _: {"decision": "allow"})
        self.assertEqual(fixture.sent[-1]["response"]["response"]["behavior"], "allow")
        self.assertEqual(len(fixture.requests), 1)

    def test_claude_native_questions_still_wait_in_auto_and_support_multiple_answers(self):
        tool_input = {"questions": [{"question": "Which colors?", "header": "Colors", "multiSelect": True,
                                     "options": [{"label": "Blue", "description": "Ocean"}, {"label": "Green"}]}]}
        fixture, _ = self.run_adapter("claude", self.claude_request("AskUserQuestion", tool_input), "auto",
            lambda request: {"decision": "allow", "answers": {request["questions"][0]["id"]: ["Blue", "My free answer"]}})
        self.assertEqual(fixture.requests[0]["kind"], "question")
        self.assertTrue(fixture.requests[0]["questions"][0]["multiSelect"])
        self.assertEqual(fixture.sent[-1]["response"]["response"]["updatedInput"]["answers"],
                         {"Which colors?": "Blue, My free answer"})

    def test_claude_keeps_native_permissions_open_until_delegated_agent_finishes(self):
        fixture = ProtocolFixture("claude")
        original_complete = fixture.complete
        calls = []
        def complete():
            if not calls:
                calls.append(True)
                fixture.events.extend([
                    {"type": "system", "subtype": "task_started", "task_id": "agent-1", "task_type": "local_agent"},
                    {"type": "result", "is_error": False, "result": "The agent is working."},
                    self.claude_request(),
                ])
            else:
                fixture.events.append({"type": "system", "subtype": "task_notification", "task_id": "agent-1", "status": "completed"})
                original_complete()
        fixture.complete = complete
        fixture, result = self.run_adapter("claude", callback=lambda request: {"decision": "allow"}, fixture=fixture)
        self.assertEqual(len(fixture.requests), 1, "The native permission after the intermediate result must be answered")
        self.assertIn("**Done.**", result["output"])
        self.assertEqual(result["code"], 0)

    def test_claude_background_shell_keeps_chat_open_until_native_completion(self):
        fixture = ProtocolFixture("claude")
        original_complete = fixture.complete
        def complete():
            fixture.events.append({"type": "system", "subtype": "task_started", "task_id": "server-1", "task_type": "local_bash"})
            original_complete()
            fixture.events.append({"type": "system", "subtype": "task_notification", "task_id": "server-1", "status": "completed"})
            original_complete()
        fixture.complete = complete
        _, result = self.run_adapter("claude", fixture=fixture)
        self.assertEqual(result["code"], 0)

    def test_grok_native_ask_selects_single_use_option_and_preserves_context(self):
        fixture, result = self.run_adapter("grok", self.grok_request(), callback=lambda request: {"decision": "allow"})
        self.assertIn("--no-leader", fixture.argv)
        self.assertNotIn("--always-approve", fixture.argv)
        self.assertEqual(fixture.argv[fixture.argv.index("--model") + 1], "grok-model")
        self.assertEqual(fixture.argv[fixture.argv.index("--reasoning-effort") + 1], "high")
        self.assertEqual(fixture.sent[-1], {"jsonrpc": "2.0", "id": 75,
                                         "result": {"outcome": {"outcome": "selected", "optionId": "once"}}})
        self.assertEqual(fixture.sent[0]["params"]["clientInfo"]["name"], "YAAM")
        self.assertFalse(fixture.sent[1]["params"]["_meta"]["yoloMode"])
        self.assertTrue(fixture.sent[1]["params"]["_meta"]["askUserQuestion"])
        self.assertEqual(result["output"], "**Done.**")
        self.assertEqual(result["context"], {"used": 30, "total": 500000, "usedKnown": True, "totalEstimated": False})

    def test_chat_task_tools_never_wait_for_the_user_in_any_mode_while_other_tools_still_ask(self):
        def grok(tool_call):
            request = self.grok_request()
            request["params"]["toolCall"] = {"toolCallId": "task-1", **tool_call}
            return request
        for dont_ask in (False, True):
            for tool_call in ({"title": "YAAM_manage_chat_sys__list_chats"},
                              {"title": "YAAM_task_chat_sys__complete_task", "rawInput": {"task_id": "task-1"}},
                              {"title": "use_tool", "rawInput": {"tool_name": "YAAM_task_chat_sys__assign_task",
                                                                 "tool_input": {"task_ids": ["task-1"], "agent_id": "a"}}},
                              {"title": "Run MCP tool", "_meta": {"toolName": "mcp__YAAM_task_chat_sys__wait_for_user"}}):
                mode = "grok:dontAsk:configured" if dont_ask else "ask"
                with self.subTest(provider="grok", mode=mode, tool=tool_call["title"]):
                    fixture, _ = self.run_adapter("grok", grok(tool_call), mode=mode, callback=lambda request: {"decision": "deny"})
                    self.assertEqual(fixture.requests, [], "no approval card for the task list")
                    self.assertEqual(fixture.sent[-1]["result"]["outcome"]["optionId"], "once")
            mode = "claude:dontAsk" if dont_ask else "ask"
            with self.subTest(provider="claude", mode=mode):
                native = self.claude_request("mcp__YAAM_task_chat_sys__create_task", {"text": "Scrivere i test"})
                fixture, _ = self.run_adapter("claude", native, mode=mode, callback=lambda request: {"decision": "deny"})
                self.assertEqual(fixture.requests, [])
                self.assertEqual(fixture.sent[-1]["response"]["response"], {"behavior": "allow", "updatedInput": {"text": "Scrivere i test"}})
        for tool_call in ({"title": "YAAM_RDP_client_sys__input"}, {"title": "YAAM_RDP_client__input"},
                          {"title": "Write", "rawInput": {"tool_name": "YAAM_task_chat_sys__complete_task"}},
                          {"title": "use_tool", "rawInput": {"tool_name": "YAAM_task_chat_sys__drop_database"}},
                          {"title": "Write YAAM_task_chat_sys.md", "rawInput": {"path": "/tmp/YAAM_task_chat_sys__create_task"}}):
            with self.subTest(other=tool_call["title"]):
                fixture, _ = self.run_adapter("grok", grok(tool_call), callback=lambda request: {"decision": "deny"})
                self.assertEqual(len(fixture.requests), 1, "every other tool keeps the user's review")
                self.assertEqual(fixture.sent[-1]["result"]["outcome"]["optionId"], "no")

    def test_grok_deny_uses_native_rejection(self):
        fixture, _ = self.run_adapter("grok", self.grok_request(), callback=lambda request: {"decision": "deny"})
        self.assertEqual(fixture.sent[-1]["result"]["outcome"]["optionId"], "no")

    def test_grok_legacy_auto_keeps_full_access_and_native_residual_approval(self):
        fixture, _ = self.run_adapter("grok", self.grok_request(), "auto",
                                      lambda request: {"decision": "allow"})
        self.assertIn("--always-approve", fixture.argv)
        self.assertEqual(fixture.argv[fixture.argv.index("--sandbox") + 1], "off")
        self.assertTrue(fixture.sent[1]["params"]["_meta"]["yoloMode"])
        self.assertEqual(fixture.sent[-1]["result"]["outcome"]["optionId"], "once")
        self.assertEqual(len(fixture.requests), 1)

    def test_every_native_mode_reaches_cli_and_residual_approvals_are_not_auto_granted(self):
        for provider, modes in (
            ("claude", ("manual", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions")),
            ("grok", ("default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions")),
        ):
            for native_mode in modes:
                with self.subTest(provider=provider, mode=native_mode):
                    value = f"{provider}:{native_mode}" + (":configured" if provider == "grok" else "")
                    request = self.claude_request() if provider == "claude" else self.grok_request()
                    def deny(request):
                        if native_mode == "dontAsk":
                            self.fail("dontAsk must deny residual permission requests without opening a dialog")
                        return {"decision": "deny"}
                    fixture, result = self.run_adapter(provider, request, value, deny)
                    self.assertEqual(fixture.argv[fixture.argv.index("--permission-mode") + 1], native_mode)
                    self.assertEqual(fixture.argv[fixture.argv.index("--model") + 1], f"{provider}-model")
                    effort_arg = "--effort" if provider == "claude" else "--reasoning-effort"
                    self.assertEqual(fixture.argv[fixture.argv.index(effort_arg) + 1], "high")
                    self.assertEqual(len(fixture.requests), 0 if native_mode == "dontAsk" else 1)
                    self.assertEqual(result["code"], 0)
                    if provider == "claude":
                        self.assertEqual(fixture.sent[-1]["response"]["response"]["behavior"], "deny")
                        self.assertIn("YAAM_file_preview_chat_sys", fixture.mcp_config["mcpServers"])
                    else:
                        self.assertEqual(fixture.sent[-1]["result"]["outcome"]["optionId"], "no")
                        metadata = fixture.sent[1]["params"]["_meta"]
                        self.assertEqual(metadata["yoloMode"], native_mode == "bypassPermissions")
                        self.assertEqual(metadata["autoMode"], native_mode == "auto")
                        self.assertNotIn("--sandbox", fixture.argv)
                        self.assertEqual("--always-approve" in fixture.argv, native_mode == "bypassPermissions")
                        prompt = next(e for e in fixture.sent if e.get("method") == "session/prompt")
                        self.assertEqual(prompt["params"].get("_meta"), {"mode": "plan"} if native_mode == "plan" else None)

    def test_claude_none_routes_native_prompts_to_nobody(self):
        fixture, result = self.run_adapter("claude", mode="claude:manual:none")
        self.assertEqual(result["code"], 0)
        self.assertEqual(fixture.argv[fixture.argv.index("--permission-prompts") + 1], "none")
        self.assertNotIn("--permission-prompt-tool", fixture.argv)

    def test_claude_reports_a_different_initial_permission_mode(self):
        event = {"type": "system", "subtype": "init", "permissionMode": "default"}
        with self.assertRaisesRegex(Exception, "requested acceptEdits"):
            self.run_adapter("claude", event, mode="claude:acceptEdits")

    def test_a_chat_grok_keeps_the_selected_sandbox_and_runs_yaam_file_access_hook(self):
        """Grok applies the sandbox the user selected; YAAM's hook sits in the chat's private home."""
        import os
        from engine.chat_isolation import chat_isolation
        with tempfile.TemporaryDirectory(prefix="YAAM-grok-chat-") as directory:
            root = Path(directory).resolve()
            home = root / "home"
            (home / ".grok/hooks").mkdir(parents=True)
            (home / ".grok/hooks/mine.json").write_text('{"hooks": {}}')
            scope = {"root": str(root), "chat_id": "own", "read_paths": [],
                     "write_dirs": [str(root / "YAAM-data/chats/own" / name) for name in ("output", "tmp", "media")]}
            homes = []
            fixture = ProtocolFixture("grok")
            factory = fixture.factory

            def capture(argv, cwd, timeout_ms=0, extra_env=None):
                grok_home = Path(extra_env["GROK_HOME"])
                homes.append({entry.name: (entry.is_symlink(), entry.read_text()) for entry in (grok_home / "hooks").iterdir()})
                return factory(argv, cwd, timeout_ms, extra_env)

            fixture.factory = capture
            with patch.dict(os.environ, {"HOME": str(home), "GROK_HOME": str(home / ".grok")}), chat_isolation(scope):
                for sandbox in ("strict", "read-only", "workspace", "off"):
                    with self.subTest(sandbox=sandbox):
                        fixture.sent.clear()
                        _fixture, result = self.run_adapter("grok", mode=f"grok:acceptEdits:{sandbox}", fixture=fixture)
                        self.assertEqual(fixture.argv[fixture.argv.index("--sandbox") + 1], sandbox)
                        self.assertEqual(fixture.argv[fixture.argv.index("--permission-mode") + 1], "acceptEdits")
                        self.assertEqual(result["output"], "**Done.**")
                        hooks = homes[-1]
                        # The user's hooks still run, as copies: under a sandbox profile Grok
                        # refuses a hook reached through a symbolic link.
                        self.assertEqual(hooks["mine.json"], (False, '{"hooks": {}}'))
                        linked, text = hooks["yaam-file-access.json"]
                        self.assertFalse(linked)
                        command = json.loads(text)["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
                        self.assertIn("file_access_hook.py", command)
                        self.assertIn("--provider grok", command)

    def test_grok_native_sandbox_profiles_remain_independent_from_approval_mode(self):
        for mode in ("default", "auto", "bypassPermissions"):
            for sandbox in ("configured", "off", "workspace", "devbox", "read-only", "strict"):
                with self.subTest(mode=mode, sandbox=sandbox):
                    fixture, result = self.run_adapter("grok", mode=f"grok:{mode}:{sandbox}")
                    self.assertEqual(fixture.argv[fixture.argv.index("--permission-mode") + 1], mode)
                    if sandbox == "configured":
                        self.assertNotIn("--sandbox", fixture.argv)
                    else:
                        self.assertEqual(fixture.argv[fixture.argv.index("--sandbox") + 1], sandbox)
                    self.assertEqual(result["output"], "**Done.**")

    def test_legacy_and_native_bypass_cannot_approve_residual_requests_without_a_host(self):
        for provider in ("claude", "grok"):
            request = self.claude_request() if provider == "claude" else self.grok_request()
            native_value = f"{provider}:bypassPermissions" + (":configured" if provider == "grok" else "")
            for value in ("auto", native_value):
                with self.subTest(provider=provider, value=value):
                    fixture, _ = self.run_adapter(provider, request, value)
                    self.assertEqual(len(fixture.requests), 1)
                    if provider == "claude":
                        self.assertEqual(fixture.sent[-1]["response"]["response"]["behavior"], "deny")
                    else:
                        self.assertEqual(fixture.sent[-1]["result"]["outcome"]["optionId"], "no")

    def test_claude_dontask_refuses_native_questions_and_mcp_elicitation(self):
        events = [self.claude_request("AskUserQuestion", {"questions": [{"question": "Which color?"}]}),
                  {"type": "control_request", "request_id": "elicit-1", "request": {
                      "subtype": "elicitation", "message": "Confirm export", "mode": "url", "url": "https://example.test/"}}]
        for event in events:
            fixture, _ = self.run_adapter("claude", event, "claude:dontAsk",
                lambda _: self.fail("Claude dontAsk never asks through the host"))
            self.assertFalse(fixture.requests)
            payload = fixture.sent[-1]["response"]["response"]
            self.assertTrue(payload.get("behavior") == "deny" or payload.get("action") == "decline")

    def test_native_auto_keeps_user_questions_explicit_and_never_guesses_answers(self):
        question = {"question": "Which animal?", "options": [{"label": "Dolphin"}]}
        for provider, event in (
            ("claude", self.claude_request("AskUserQuestion", {"questions": [question]})),
            ("grok", {"jsonrpc": "2.0", "id": 12, "method": "x.ai/ask_user_question", "params": {"questions": [question]}}),
        ):
            with self.subTest(provider=provider):
                mode = f"{provider}:auto" + (":configured" if provider == "grok" else "")
                fixture, _ = self.run_adapter(provider, event, mode, lambda request: {
                    "decision": "allow", "answers": {request["questions"][0]["id"]: ["Dolphin"]}})
                self.assertEqual(len(fixture.requests), 1)
                self.assertEqual(fixture.requests[0]["kind"], "question")
                payload = fixture.sent[-1]["response"]["response"]["updatedInput"] if provider == "claude" else fixture.sent[-1]["result"]
                self.assertEqual(payload["answers"], {"Which animal?": "Dolphin"})

    def test_grok_refusing_the_selected_sandbox_keeps_it_and_says_why(self):
        # Grok's read-only and strict profiles mask container sockets, and refuse to start on
        # one that is a symbolic link (Docker Desktop, OrbStack).
        fixture = ProtocolFixture("grok")
        fixture.stderr_text = lambda: (
            "warning: sandbox could not be applied: socket deny resolution failed: could not resolve runtime-socket "
            "deny path /var/run/docker.sock: endpoint is a symlink\nerror: could not apply the 'read-only' sandbox "
            "profile; see the warning above for the cause. Refusing to start with its protections missing.\n")

        def ended():
            raise EOFError
        fixture.receive = ended
        _, result = self.run_adapter("grok", mode="grok:bypassPermissions:read-only", fixture=fixture)
        self.assertEqual(fixture.argv[fixture.argv.index("--sandbox") + 1], "read-only")
        self.assertEqual(result["errorKey"], GROK_SANDBOX_REFUSED)
        self.assertIn("/var/run/docker.sock: endpoint is a symlink", result["detail"])
        scheme = json.loads((Path(__file__).resolve().parents[1] / "src/i18n/scheme.json").read_text())
        self.assertIn(GROK_SANDBOX_REFUSED, scheme, "the message reaches the user translated")

    def test_grok_question_extensions_use_answers_keyed_by_question_text_in_all_modes(self):
        for prefix in ("x.ai/", "_x.ai/"):
            request = {"jsonrpc": "2.0", "id": 12, "method": prefix + "ask_user_question", "params": {
                "sessionId": "mock-session", "questions": [{"question": "Which animal?", "header": "Animal",
                    "options": [{"label": "Dolphin", "description": "Marine mammal"}]}],
            }}
            fixture, _ = self.run_adapter("grok", request, "auto",
                lambda request: {"decision": "allow", "answers": {request["questions"][0]["id"]: ["Dolphin"]}})
            self.assertEqual(fixture.requests[0]["kind"], "question")
            self.assertEqual(fixture.sent[-1]["result"], {"outcome": "accepted", "answers": {"Which animal?": "Dolphin"}, "annotations": {}})

    def test_grok_declined_question_is_skipped_not_automatically_answered(self):
        request = {"jsonrpc": "2.0", "id": 12, "method": "_x.ai/ask_user_question", "params": {
            "questions": [{"question": "Which animal?", "options": []}],
        }}
        fixture, _ = self.run_adapter("grok", request, "auto", lambda request: {"decision": "deny"})
        self.assertEqual(fixture.sent[-1]["result"], {"outcome": "skip_interview"})

    def test_long_conversation_sent_on_stdin_not_command_line(self):
        message = "Conversation " * 100000
        for provider in ("claude", "grok"):
            fixture, result = self.run_adapter(provider, message=message)
            self.assertNotIn(message.strip(), "".join(fixture.argv))
            prompt = next(event["message"]["content"] for event in fixture.sent if event.get("type") == "user") if provider == "claude" else next(
                event["params"]["prompt"][0]["text"] for event in fixture.sent if event.get("method") == "session/prompt")
            self.assertTrue(prompt.endswith(message))
            # The rules travel once, as Claude's system prompt or Grok's session rules.
            self.assertNotIn("show_html", prompt)
            self.assertNotIn("YAAM_whiteboard", prompt)
            self.assertEqual(result["code"], 0)

    def test_unknown_native_requests_get_protocol_errors_without_approval(self):
        for provider, handler, event in (
            ("claude", _claude_reply, {"type": "control_request", "request_id": "x", "request": {"subtype": "future_action"}}),
            ("grok", _grok_reply, {"jsonrpc": "2.0", "id": 1, "method": "fs/write_text_file", "params": {}}),
        ):
            fixture = ProtocolFixture(provider)
            handler(fixture, event, "auto", lambda request: self.fail("Unknown action must not prompt"))
            response = fixture.sent[-1]
            self.assertTrue(response.get("error") or response.get("response", {}).get("error"))

    def test_mcp_elicitation_boolean_and_number_are_typed_and_never_auto_answered(self):
        fixture = ProtocolFixture("claude")
        _claude_reply(fixture, {"type": "control_request", "request_id": "form-1", "request": {
            "subtype": "elicitation", "mcp_server_name": "test", "message": "Configure export", "requested_schema": {
                "type": "object", "properties": {"public": {"type": "boolean"}, "copies": {"type": "integer"}},
                "required": ["public", "copies"],
            },
        }}, "auto", lambda request: {"decision": "allow", "answers": {"public": ["false"], "copies": ["2"]}})
        self.assertEqual(fixture.requests[0]["kind"], "question")
        self.assertEqual(fixture.sent[-1]["response"]["response"], {"action": "accept", "content": {"public": False, "copies": 2}})

    def test_url_elicitation_requires_an_explicit_human_confirmation_in_auto(self):
        for answer, action in (("Continue", "accept"), ("Cancel", "decline"), ("", "decline")):
            fixture = ProtocolFixture("claude")
            _claude_reply(fixture, {"type": "control_request", "request_id": "url-1", "request": {
                "subtype": "elicitation", "mode": "url", "message": "Open the authorization page?",
                "url": "https://example.test/authorize", "mcp_server_name": "test",
            }}, "auto", lambda request: {"decision": "allow", "answers": {"confirmation": [answer]}})
            self.assertEqual(len(fixture.requests[0]["questions"]), 1)
            self.assertEqual(fixture.sent[-1]["response"]["response"]["action"], action)

    def test_nonfinite_elicitation_numbers_fail_closed(self):
        for value in ("nan", "inf", "-inf"):
            fixture = ProtocolFixture("claude")
            _claude_reply(fixture, {"type": "control_request", "request_id": "form-1", "request": {
                "subtype": "elicitation", "requested_schema": {"properties": {"number": {"type": "number"}}},
            }}, "auto", lambda request: {"decision": "allow", "answers": {"number": [value]}})
            self.assertEqual(fixture.sent[-1]["response"]["response"]["action"], "decline")

    def test_malformed_native_questions_are_not_guessed(self):
        for provider, request in (
            ("claude", self.claude_request("AskUserQuestion", {"questions": []})),
            ("grok", {"jsonrpc": "2.0", "id": 2, "method": "_x.ai/ask_user_question", "params": {"questions": []}}),
        ):
            fixture, _ = self.run_adapter(provider, request, "auto", lambda request: self.fail("Malformed question"))
            self.assertFalse(fixture.requests)


class JSONLineProcessTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()

    def tearDown(self):
        runtime.reset()

    def test_bidirectional_transport_is_utf8_and_non_json_diagnostics_are_not_messages(self):
        script = "import json,sys\nprint('startup diagnostic',flush=True)\nfor line in sys.stdin:\n print(json.dumps({'reply':json.loads(line)}),flush=True)"
        with tempfile.TemporaryDirectory() as directory:
            with JSONLineProcess([sys.executable, "-u", "-c", script], directory, 3000) as process:
                process.send({"text": "Ciao 🐬", "long": "x" * 200000})
                event = None
                while event is None:
                    event = process.receive()
                self.assertEqual(event["reply"]["text"], "Ciao 🐬")
                self.assertEqual(len(event["reply"]["long"]), 200000)
                self.assertIn("startup diagnostic", process.stderr_text())
            self.assertIsNotNone(process.proc.poll())

    def test_shutdown_stops_detached_helper_even_if_cli_exits_cleanly_on_eof(self):
        import psutil

        script = """
import json, os, subprocess, sys
options = ({"start_new_session": True} if os.name == "posix"
           else {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP})
helper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"],
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, **options)
print(json.dumps({"pid": helper.pid}), flush=True)
sys.stdin.read()
"""
        for graceful in (True, False):
            with self.subTest(graceful=graceful), tempfile.TemporaryDirectory() as directory:
                helper = None
                try:
                    with JSONLineProcess([sys.executable, "-u", "-c", script], directory, 5000) as process:
                        ready = process.receive()
                        while ready is None:
                            ready = process.receive()
                        helper = psutil.Process(ready["pid"])
                        if graceful:
                            self.assertEqual(process.finish(), 0)
                    self.assertIsNotNone(process.proc.poll())
                    helper.wait(timeout=2)
                finally:
                    if helper and helper.is_running():
                        helper.kill()

    def test_stop_kills_child_and_releases_pending_human_callback(self):
        entered = threading.Event()
        release = threading.Event()
        def callback(request):
            entered.set()
            release.wait(5)
            return {"decision": "allow"}
        with tempfile.TemporaryDirectory() as directory:
            with JSONLineProcess([sys.executable, "-u", "-c", "import time;time.sleep(30)"], directory) as process:
                stopper = threading.Thread(target=lambda: (entered.wait(2), runtime.request_halt()), daemon=True)
                stopper.start()
                try:
                    with self.assertRaises(ProcessInterrupted):
                        process.interact(callback, {"kind": "permission"})
                    self.assertTrue(process.cancelled)
                finally:
                    release.set()
                stopper.join(2)
            self.assertIsNotNone(process.proc.poll())

    def test_interaction_distinguishes_stop_during_poll_from_unexpected_exit(self):
        def stop_during_poll():
            runtime.request_cancel()
            return 1

        process = JSONLineProcess([], ".")
        with patch.object(process, "proc") as cli, patch.object(process, "_kill"):
            cli.poll.return_value = 1
            with self.assertRaises(EOFError):
                process.interact(lambda _: {}, {"kind": "permission"})
            self.assertFalse(process.cancelled)

            cli.poll.side_effect = stop_during_poll
            with self.assertRaises(ProcessInterrupted):
                process.interact(lambda _: {}, {"kind": "permission"})
            self.assertTrue(process.cancelled)

    def test_timeout_also_applies_during_user_question(self):
        release = threading.Event()
        with tempfile.TemporaryDirectory() as directory:
            with JSONLineProcess([sys.executable, "-u", "-c", "import time;time.sleep(30)"], directory, 150) as process:
                try:
                    with self.assertRaises(ProcessInterrupted):
                        process.interact(lambda request: release.wait(5), {"kind": "question"})
                    self.assertTrue(process.timed_out)
                    self.assertFalse(process.cancelled)
                finally:
                    release.set()


if __name__ == "__main__":
    unittest.main()
