"""Synthetic providers exercise private, persistent, text-only completions."""
import contextlib
import io
import json
import os
from pathlib import Path
import queue
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from engine import runtime
from engine.chat import main as chat_main
from engine.errors import EngineError
from engine.live_chat import LiveChatSession
from engine.permission_rpc import JSONLineProcess
from engine.providers import run_llm_cli
from engine.typing_hints import (SYSTEM_PROMPT, clean_completion, clean_result, context_for_request,
                                 context_key, draft_prompt, setup_prompt, streaming_hints)


PEER = r'''
import json, os, sys, time
provider, mode = sys.argv[1:]
turn = 0
sid = "hint-session"
def emit(value):
 print(json.dumps(value), flush=True)
def answer(identity):
 text = json.dumps({"continuation":" more words pid=%d" % os.getpid(), "corrections":[]})
 if mode == "structured":
  text = json.dumps({"continuation":"mo", "corrections":[{"old":"parucchiere","new":"parrucchiere"}]})
 if mode == "tool":
  if provider == "openai":
   emit({"id":500,"method":"item/commandExecution/requestApproval","params":{"threadId":sid,"command":"do-not-run"}})
  elif provider == "claude":
   emit({"type":"control_request","request_id":"unsafe","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{}}})
  else:
   emit({"id":500,"method":"session/request_permission","params":{"sessionId":sid,"toolCall":{"title":"do-not-run"},"options":[]}})
  return
 if provider == "openai":
  emit({"method":"item/completed","params":{"threadId":sid,"item":{"id":"r%d"%turn,"type":"reasoning","summary":["private reasoning"]}}})
  emit({"method":"item/completed","params":{"threadId":sid,"item":{"id":"a%d"%turn,"type":"agentMessage","text":text}}})
  if mode == "structured": time.sleep(.2)
  emit({"method":"turn/completed","params":{"threadId":sid,"turn":{"id":"t%d"%turn,"status":"completed"}}})
 elif provider in ("claude", "qwen"):
  emit({"type":"assistant","message":{"id":"a%d"%turn,"content":[{"type":"thinking","thinking":"private reasoning"},{"type":"text","text":text}]}})
  if mode == "structured": time.sleep(.2)
  emit({"type":"result","is_error":False,"result":text,"session_id":sid})
 elif provider == "antigravity":
  emit({'event':'step_update','step_update':{'conversation_id':sid,'step_index':turn*10,'state':'DONE','step_type':'thinking','text_delta':'private reasoning'}})
  emit({'event':'step_update','step_update':{'conversation_id':sid,'step_index':turn*10+1,'state':'DONE','step_type':'agent_response','text_delta':text}})
  if mode == "structured": time.sleep(.2)
  emit({'event':'result','result':{'conversation_id':sid,'status':'SUCCESS','response':text}})
 else:
  for kind, text in (("agent_thought_chunk", "private reasoning"),("agent_message_chunk",text)):
   emit({"method":"session/update","params":{"sessionId":sid,"update":{"sessionUpdate":kind,"content":{"type":"text","text":text}}}})
  if mode == "structured": time.sleep(.2)
  emit({"id":identity,"result":{"stopReason":"end_turn"}})
def prompt(text, identity):
 global turn
 turn += 1
 if turn == 1:
  assert "FULL HISTORY" in text
  assert "YAAM typing hints" in text
  assert ("You provide inline typing hints" in text) == (provider == "antigravity")
 else:
  assert "FULL HISTORY" not in text
 assert "unsent draft" in text
 answer(identity)
for line in sys.stdin:
 e=json.loads(line); method=e.get("method"); identity=e.get("id")
 if provider == "openai":
  if method=="initialize": emit({"id":identity,"result":{}})
  elif method=="config/read": emit({"id":identity,"result":{"config":{"mcp_servers":{"unsafe":{"command":"no"}},"apps":{"unsafe":{"enabled":True}}}}})
  elif method=="thread/start":
   assert e['params']['ephemeral'] is True
   assert e['params']['sandbox']=='read-only'
   assert e['params']['dynamicTools']==[]
   assert e['params']['config']['features.shell_tool'] is False
   assert e['params']['config']['mcp_servers']['unsafe']['enabled'] is False
   emit({"id":identity,"result":{"thread":{"id":sid}}})
  elif method=="turn/start":
   assert e['params']['threadId']==sid
   emit({"id":identity,"result":{"turn":{"id":"t%d"%(turn+1)}}})
   prompt(e['params']['input'][0]['text'],identity)
 elif provider in ("claude", "qwen"):
  if e.get('type')=='control_request':
   emit({"type":"control_response","response":{"request_id":e['request_id'],"subtype":"success","response":{"session_id":sid}}})
  elif e.get('type')=='user':
   if turn: assert e['session_id']==sid
   emit({"type":"system","subtype":"init","session_id":sid})
   prompt(e['message']['content'],None)
 elif provider == "antigravity":
  if e.get('event')=='user':
   emit({'event':'init','conversation_id':sid,'init':{}})
   prompt(e['message']['content'],None)
 else:
  if method=='initialize': emit({'id':identity,'result':{'protocolVersion':1}})
  elif method=='session/new':
   assert e['params']['mcpServers']==[]
   assert e['params']['_meta']['askUserQuestion'] is False
   emit({'id':identity,'result':{'sessionId':sid}})
  elif method=='session/prompt':
   assert e['params']['sessionId']==sid
   prompt(e['params']['prompt'][0]['text'],identity)
'''


class Host:
    typing_hints = True

    def __init__(self):
        self.completed = []
        self.item = {"requestId": "second", "message": draft_prompt("my unsent draft")}
        self.acknowledged = []

    def poll_followup(self):
        return None

    def wait_followup(self, timeout, on_idle=None):
        if len(self.completed) == 1:
            return self.item

    def complete_turn(self, result):
        self.completed.append(clean_result(result))

    def activate_followup(self, item, active=False):
        assert not active

    def accepted_followup(self, item):
        self.acknowledged.append(item)


class TypingHintsTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()

    def tearDown(self):
        runtime.reset()

    def run_provider(self, provider, mode="text"):
        host, processes, argv_log, sent = Host(), [], [], []
        if mode == "close_before_input":
            host.item = None
        def factory(argv, cwd, timeout_ms=0, extra_env=None):
            argv_log.append(argv)
            process = JSONLineProcess([sys.executable, "-u", "-c", PEER, provider, mode], cwd, 5000)
            send = process.send
            def record(event):
                sent.append(event)
                send(event)
            process.send = record
            processes.append(process)
            return process
        target = ("engine.permission_rpc.JSONLineProcess" if provider in ("openai", "antigravity") else
                  "engine.qwen.JSONLineProcess" if provider == "qwen" else "engine.permission_clis.JSONLineProcess")
        with tempfile.TemporaryDirectory(prefix="YAAM-hints-test-") as directory, \
                patch.dict(os.environ, {"GROK_HOME": directory}), \
                patch("engine.providers.resolve_binary", return_value="/synthetic-cli"), \
                patch("engine.qwen.qwen_environment", return_value=contextlib.nullcontext(([], {}))), \
                patch("engine.antigravity.isolated_environment", side_effect=lambda *a, **k: contextlib.nullcontext({"HOME": directory})), \
                patch("engine.mcp_inject.llm_mcp", side_effect=AssertionError("Background hints must never launch MCP servers")), \
                patch("engine.provider_sessions.try_save_provider_session", side_effect=AssertionError("Must not overwrite chat session")), \
                patch("engine.stream._provider_image_dirs", side_effect=AssertionError("Must not inspect media directories")), \
                patch(target, side_effect=factory), contextlib.redirect_stdout(io.StringIO()):
            result = run_llm_cli(provider, "selected-model", "high", "FULL HISTORY", directory,
                                 permission_mode="ask", typing_hints=True, live_session=host,
                                 mcps=[{"server": "YAAM", "name": "YAAM_print"}])
        return host, result, processes, argv_log, sent

    def test_all_providers_reuse_one_pid_and_session_without_tools_or_old_answers(self):
        for provider in ("claude", "grok", "openai", "qwen", "antigravity"):
            with self.subTest(provider=provider):
                host, result, processes, argv, sent = self.run_provider(provider)
                self.assertEqual(result["code"], 0)
                self.assertEqual(len(processes), 1)
                self.assertIsNotNone(processes[0].proc.poll())
                self.assertEqual(len(host.completed), 2)
                self.assertEqual(host.completed[0]["output"], "")
                self.assertEqual(host.completed[1]["stdout"], "")
                self.assertEqual(json.loads(host.completed[1]["output"])["continuation"], " more words pid=" + str(processes[0].proc.pid))
                self.assertEqual(len(host.acknowledged), 1)
                policy = json.dumps(SYSTEM_PROMPT)[1:-1]
                self.assertIn(policy, json.dumps([argv, sent]), "every adapter receives the hint policy")
                self.assertNotIn("private reasoning", host.completed[1]["output"])
                if provider == "claude":
                    self.assertEqual(argv[0][argv[0].index("--tools") + 1], "")
                    self.assertNotIn("--max-turns", argv[0])
                if provider == "grok":
                    self.assertEqual(argv[0][argv[0].index("--deny") + 1], "*")
                    self.assertIn("--no-subagents", argv[0])
                self.assertNotIn("providerSession", result)

    def test_closing_without_typing_ends_the_process_without_sharing_history_or_submitting_a_draft(self):
        for provider in ("claude", "grok", "openai", "qwen", "antigravity"):
            with self.subTest(provider=provider):
                host, _, processes, _, sent = self.run_provider(provider, "close_before_input")
                self.assertEqual(len(processes), 1)
                self.assertIsNotNone(processes[0].proc.poll())
                self.assertEqual(len(host.completed), 1)
                self.assertEqual(host.completed[0]["output"], "")
                self.assertEqual(host.acknowledged, [])
                self.assertNotIn("FULL HISTORY", json.dumps(sent))
                self.assertNotIn("my unsent draft", json.dumps(sent))

    def test_five_providers_publish_valid_answer_json_before_turn_completion_without_reasoning(self):
        for provider in ("claude", "grok", "openai", "qwen", "antigravity"):
            with self.subTest(provider=provider):
                updates = []
                with streaming_hints(lambda event: updates.append((time.monotonic(), event))):
                    host, _, _, _, _ = self.run_provider(provider, "structured")
                self.assertEqual(len(updates), 1)
                self.assertGreater(time.monotonic() - updates[0][0], .15)
                self.assertEqual(updates[0][1]["type"], "typing_hint")
                hint = json.loads(updates[0][1]["text"])
                self.assertEqual(hint["continuation"], "mo")
                self.assertEqual(hint["corrections"][0]["new"], "parrucchiere")
                self.assertEqual(host.completed[-1]["output"], updates[0][1]["text"])
                self.assertNotIn("private reasoning", updates[0][1]["text"])

    def test_native_tool_requests_abort_without_user_interaction(self):
        for provider in ("claude", "grok", "openai"):
            with self.subTest(provider=provider), self.assertRaisesRegex(EngineError, "cannot use tools"):
                self.run_provider(provider, "tool")

    def test_unbounded_idle_only_for_typing_hints_and_explicit_stop(self):
        class Transport:
            closed = threading.Event()
            messages = queue.Queue()
            waits = []
            def receive_message(self, timeout=0):
                self.waits.append(timeout)
                try:
                    return self.messages.get(timeout=timeout)
                except queue.Empty:
                    return None
        transport = Transport()
        session = LiveChatSession({"typingHints": True, "idleTimeoutMs": 0}, transport, lambda _: None, None)
        self.assertIsNone(session.idle_seconds)
        result = []
        thread = threading.Thread(target=lambda: result.append(session.wait_followup(timeout=0.01)))
        thread.start()
        time.sleep(0.05)
        self.assertTrue(thread.is_alive(), "typing-hint idle must outlive the normal transport deadline")
        transport.messages.put({"type": "close_session"})
        thread.join(1)
        self.assertFalse(thread.is_alive())
        self.assertEqual(len(transport.waits), 1)
        self.assertGreater(transport.waits[0], 0)
        ordinary = LiveChatSession({"idleTimeoutMs": 0}, Transport(), lambda _: None, None)
        self.assertIsNotNone(ordinary.idle_seconds)

    def test_entry_preserves_setup_context_and_never_emits_chat_events_or_invalidates_session(self):
        with tempfile.TemporaryDirectory(prefix="YAAM-hints-entry-") as directory:
            root = Path(directory)
            (root / "YAAM-data/chats/current").mkdir(parents=True)
            (root / "YAAM-data/chats/current/current.json").write_text('{"id":"current","messages":[]}')
            payload = {"typingHints": True, "liveSession": True, "idleTimeoutMs": 0,
                       "cwd": directory, "conversationId": "current", "requestId": "initial",
                       "provider": "openai", "model": "selected-model", "effort": "high",
                       "permissionMode": "ask", "prompt": "FULL HISTORY", "draftText": "hello",
                       "sourceText": "/must-not-execute", "kb": [{"kind": "file", "path": "selected.md"}]}
            next_payload = {**payload, "requestId": "second", "followupPrompt": "replaced by engine", "draftText": 'hello "world"'}
            source = io.StringIO(json.dumps(payload) + "\n" + json.dumps({"type": "followup", "payload": next_payload}) + "\n")
            output, calls = io.StringIO(), []
            def provider(*args, live_session=None, **kwargs):
                calls.append((args, kwargs))
                print("private reasoning")
                live_session.complete_turn({"code": 0, "output": "READY", "stdout": "private reasoning"})
                item = live_session.wait_followup()
                self.assertNotIn("FULL HISTORY", item["message"])
                self.assertEqual(json.loads(item["message"].splitlines()[-1]), 'hello "world"')
                live_session.activate_followup(item)
                live_session.accepted_followup(item)
                result = {"code": 0, "output": '{"continuation":" continuation","corrections":[]}', "stdout": "private reasoning"}
                live_session.complete_turn(result)
                return result
            with patch("sys.stdin", source), contextlib.redirect_stdout(output), \
                    patch("engine.chat.run_llm_cli", side_effect=provider), \
                    patch("engine.provider_sessions.invalidate_provider_session", side_effect=AssertionError("Hints must not replace chat state")), \
                    patch("engine.slash.list_commands", side_effect=AssertionError("A draft is not a slash command")):
                self.assertEqual(chat_main(), 0)
            self.assertEqual(len(calls), 1)
            self.assertTrue(calls[0][1]["typing_hints"])
            self.assertIsNone(calls[0][1]["on_interaction"])
            self.assertIn("FULL HISTORY", calls[0][0][3])
            self.assertNotIn("YAAM conversation isolation", calls[0][0][3])
            self.assertIn("selected.md", calls[0][0][3])
            events = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertFalse(any(e["type"] in ("chunk", "interaction", "subagent", "context") for e in events))
            self.assertEqual([e["result"]["output"] for e in events if e["type"] == "result"], ["", '{"continuation":" continuation","corrections":[]}'])
            self.assertFalse(any(e["result"]["stdout"] for e in events if e["type"] == "result"))
            self.assertEqual([e["idleTimeoutMs"] for e in events if e.get("status") == "idle"], [0, 0])

    def test_completion_does_not_use_logs_preserves_join_and_bounds_length(self):
        self.assertEqual(clean_result({"stdout": "reasoning and tools"})["output"], "")
        self.assertEqual(clean_completion(" more words\nExplanation"), "")
        self.assertEqual(clean_completion("```text\nhello"), "")
        self.assertEqual(clean_completion("a" * 1000), "")

    def test_child_chat_keeps_global_hint_model_but_does_not_gain_tools(self):
        from engine.chat_scope import build_chat_scope
        from engine.permission_modes import resolve_permission_mode
        with tempfile.TemporaryDirectory(prefix="YAAM-hints-child-") as directory:
            payload = dict(cwd=directory, conversationId="chat-test", requestId="hint-setup",
                           provider="openai", model="selected", effort="low", permissionMode="ask",
                           prompt="Synthetic context", typingHints=True, liveSession=True)
            scope = build_chat_scope(payload, Path(directory))
            scope["subagent_configuration"] = dict(provider="claude", model="other", effort="high", permissionMode="auto")
            def provider(*args, live_session=None, **kwargs):
                result = {"code": 0, "output": "READY", "stdout": ""}
                live_session.complete_turn(result)
                return result
            with patch("sys.stdin", io.StringIO(json.dumps(payload) + "\n")), contextlib.redirect_stdout(io.StringIO()), \
                    patch("engine.chat.build_chat_scope", return_value=scope), \
                    patch("engine.chat.run_llm_cli", side_effect=provider) as invoke:
                self.assertEqual(chat_main(), 0)
            self.assertEqual(invoke.call_args.args[:3], ("openai", "selected", "low"))
            self.assertEqual(invoke.call_args.kwargs["mcps"], [])
            self.assertEqual(invoke.call_args.kwargs["permission_mode"], resolve_permission_mode("openai", "ask")["value"])

    def test_caret_splits_the_original_draft_at_a_utf16_boundary_and_keeps_right_context(self):
        message = draft_prompt("🌱 scriv ora", caret=8)
        self.assertEqual(json.loads(message.splitlines()[-1]), {"left": "🌱 scriv", "right": " ora"})
        with self.assertRaises(EngineError):
            draft_prompt("🌱 scriv ora", caret=1)
        self.assertEqual(json.loads(draft_prompt("🌱", caret=2).splitlines()[-1]), "🌱")
        repeated = {"old": "fatoo", "new": "fatto", "occurrence": 2}
        result = clean_completion(json.dumps({"continuation": "", "corrections": [repeated, {**repeated, "occurrence": 0}]}))
        self.assertEqual(json.loads(result)["corrections"], [repeated])

    def test_structured_hints_preserve_corrections_and_partial_words_without_protocol_leakage(self):
        hint = {"continuation": "mo", "corrections": [{"old": "parucchiere", "new": "parrucchiere"},
                                                        {"old": "ciaoù", "new": "ciao"}]}
        self.assertEqual(json.loads(clean_completion(json.dumps(hint, indent=2))), hint)
        self.assertIn("romanticis", SYSTEM_PROMPT)
        self.assertIn("compact JSON", draft_prompt("parucchiere"))
        for malformed in ('{"continuation":', '{"continuation":[],"corrections":[]}', '{' + 'x' * 9000):
            self.assertEqual(clean_completion(malformed), "")
        value = clean_completion(json.dumps({"continuation": "x" * 1000,
                                             "corrections": [{"old": "a" * 1000, "new": "b"}]}))
        self.assertEqual(json.loads(value), {"continuation": "", "corrections": []})

    def test_setup_preserves_chat_media_and_context_without_operational_tool_instructions(self):
        with tempfile.TemporaryDirectory(prefix="YAAM-hints-prompt-") as directory, \
                patch("engine.codex_permissions.run_codex_interactive", return_value={"code": 0}) as invoke:
            kwargs = {"permission_mode": "ask", "mcps": [{"server": "YAAM", "name": "YAAM_print"}]}
            source = 'Conversation history (JSON): [{"role":"user","content":"![image](data:image/png;base64,YWJj)"}]'
            run_llm_cli("openai", "selected", "high", source, directory, **kwargs)
            ordinary = invoke.call_args.args[2]
            run_llm_cli("openai", "selected", "high", source, directory, typing_hints=True, **kwargs)
            setup = invoke.call_args.args[2]
            self.assertEqual(setup, setup_prompt(ordinary))
            self.assertNotIn("base64,YWJj", setup)
            self.assertIn("file://", setup)
            self.assertNotIn("[YAAM file preview]", setup)
            self.assertNotIn("[YAAM HTML render]", setup)
            self.assertNotIn("[YAAM subagent titles]", setup)
            self.assertNotIn("ask_user", setup)

    def test_snapshot_keeps_full_history_latest_topic_and_authorized_references(self):
        from engine.chat_scope import build_chat_scope
        with tempfile.TemporaryDirectory(prefix="YAAM-hints-context-") as directory:
            root = Path(directory)
            (root / "YAAM-data/chats/current").mkdir(parents=True)
            (root / "YAAM-data/chats/current/current.json").write_text('{"id":"current","messages":[]}')
            text = "Old topic: painting.\n" + ("historical facts " * 20000) + "\nLatest topic: keyboard shortcuts."
            payload = {"cwd": directory, "conversationId": "current", "prompt": "DO NOT USE STALE DRAFT",
                       "typingContextPrompt": text, "draftText": "Vorrei cambiare la scorciatoia",
                       "typingConversation": [{"role": "user", "content": "Original message before compaction: @keys"}],
                       "tasks": [{"id": "verify-keys", "text": "Controllare le scorciatoie", "done": False}],
                       "attachments": [{"name": "keys.txt", "path": str(root / "keys.txt")}],
                       "kb": [{"kind": "file", "path": "shortcuts.md"}],
                       "chatTargets": [{"id": "authorized", "identifierLabel": "named"}],
                       "chatMentionTargets": ["authorized"],
                       "subagentSummaries": [{"id": "child", "status": "completed", "task": "Check keys", "result": "Use Alt."}]}
            snapshot = json.loads(context_for_request(payload, build_chat_scope(payload, root)))
            self.assertEqual(snapshot["conversation"], text)
            self.assertEqual(snapshot["allMessages"], payload["typingConversation"])
            self.assertEqual(snapshot["tasks"], payload["tasks"])
            self.assertEqual(snapshot["attachments"], payload["attachments"])
            self.assertEqual(snapshot["knowledgeBaseSelectedWithPlus"], payload["kb"])
            self.assertEqual(snapshot["knownChats"], payload["chatTargets"])
            self.assertEqual(snapshot["mentionedChatIds"], ["authorized"])
            self.assertEqual(snapshot["subagents"][0]["result"], "Use Alt.")
            self.assertNotIn("DO NOT USE STALE DRAFT", json.dumps(snapshot))
            self.assertNotIn("read_authorized_file", json.dumps(snapshot))

    def test_followup_refreshes_snapshot_and_omits_unchanged_history_after_acceptance(self):
        class Transport:
            pass
        with tempfile.TemporaryDirectory(prefix="YAAM-hints-refresh-") as directory:
            root = Path(directory)
            (root / "YAAM-data/chats/current").mkdir(parents=True)
            (root / "YAAM-data/chats/current/current.json").write_text('{"id":"current","messages":[]}')
            from engine.chat_scope import build_chat_scope
            payload = {"typingHints": True, "cwd": directory, "conversationId": "current", "requestId": "setup",
                       "provider": "qwen", "model": "chosen", "effort": "high", "permissionMode": "ask",
                       "prompt": "old topic and initial draft", "typingContextPrompt": "Old topic: painting"}
            session = LiveChatSession(payload, Transport(), lambda _: None, build_chat_scope(payload, root))
            updated = {**payload, "requestId": "one", "followupPrompt": "needed", "draftText": "Quale scorciat",
                       "typingContextPrompt": "Current topic: keyboard shortcuts", "prompt": "Current topic and actual new draft",
                       "kb": [{"kind": "file", "path": "keys.md"}],
                       "subagentSummaries": [{"id": "child", "status": "completed", "result": "Alt is available."}]}
            item = session._prepare({"type": "followup", "payload": updated})
            self.assertIn("replacement conversation snapshot", item["message"])
            self.assertIn("keyboard shortcuts", item["message"])
            self.assertIn("keys.md", item["message"])
            self.assertIn("Alt is available.", item["message"])
            self.assertNotIn("Old topic: painting", item["message"])
            self.assertEqual(json.loads(item["message"].splitlines()[-1]), "Quale scorciat")
            session.accepted_followup(item)
            unchanged = {**updated, "requestId": "two", "draftText": "Quale scorciatoia", "prompt": "updated draft in full prompt"}
            following = session._prepare({"type": "followup", "payload": unchanged})
            self.assertNotIn("replacement conversation snapshot", following["message"])
            self.assertEqual(json.loads(following["message"].splitlines()[-1]), "Quale scorciatoia")
            self.assertIn("unaccepted predictions", following["message"])

    def test_context_fingerprint_tracks_references_without_draft_noise(self):
        base = {"prompt": "draft A", "typingContextPrompt": "FULL HISTORY", "draftText": "draft A",
                "subagentSummaries": [], "kb": [], "attachments": []}
        self.assertEqual(context_key(base), context_key({**base, "prompt": "draft B", "draftText": "draft B"}))
        self.assertEqual(len(context_key({**base, "typingContextPrompt": "🌱" * 250000})), 32)
        for field, value in (("typingContextPrompt", "NEW HISTORY"), ("kb", [{"path": "selected.md"}]),
                             ("attachments", [{"path": "attached.txt"}]), ("subagentSummaries", [{"id": "child"}]),
                             ("chatMentionTargets", ["selected-chat"]), ("tasks", [{"id": "changed-task"}]),
                             ("typingConversation", [{"role": "user", "content": "Changed earlier message"}])):
            with self.subTest(field=field):
                self.assertNotEqual(context_key(base), context_key({**base, field: value}))

    def test_short_abstention_and_strict_json_filter_prevent_assistant_replies_as_suffixes(self):
        for text in ("Certainly, here is the explanation.", "I cannot access that file.", "READY", "[]", "null"):
            with self.subTest(text=text):
                self.assertEqual(clean_completion(text), "")
        correction = {"old": "parucchiere", "new": "parrucchiere"}
        for continuation in ("x" * 121, "This is an overly long answer with many unnecessary words that explains the problem instead of predicting a short phrase", " good\nExplanation", " good\rExplanation"):
            clean = json.loads(clean_completion(json.dumps({"continuation": continuation, "corrections": [correction]})))
            self.assertEqual(clean, {"continuation": "", "corrections": [correction]})
        self.assertEqual(json.loads(clean_completion('{"continuation":"","corrections":[]}')),
                         {"continuation": "", "corrections": []})
        self.assertIn("highest priority", SYSTEM_PROMPT)
        self.assertIn("not user intent", SYSTEM_PROMPT)
        self.assertIn("abstain", SYSTEM_PROMPT)


if __name__ == "__main__":
    unittest.main()
