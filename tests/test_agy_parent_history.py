import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from engine.agy_parent_history import HistoryUnavailable, digest, prepare_history, read_native
from engine.antigravity import apply_event, poll_children
from engine.antigravity_tui import AGYTUIProcess, Terminal
from engine.stream import Transcript
from engine.subagents import SubagentHub


ROOT = Path(__file__).resolve().parents[1]
ID = "11111111-2222-3333-4444-555555555555"


class NativeHistoryTests(unittest.TestCase):
    def setUp(self):
        base = ROOT / ".cache/agy-history-unit-tests"
        base.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=base)
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name).resolve()
        self.path = self.home / ".gemini/antigravity-cli/brain" / ID / ".system_generated/logs/transcript_full.jsonl"
        self.path.parent.mkdir(parents=True)
        self.rows = [
            {"step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "status": "DONE", "content": "original native prompt"},
            {"step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE", "tool_calls": [{"name": "call_mcp_tool", "args": {"Arguments": {"zero": 0, "empty": "", "unicode": "caffè Ω"}}}]},
            {"step_index": 2, "source": "MODEL", "type": "GENERIC", "status": "DONE", "content": "native detail\nnot in final"},
            {"step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE", "content": "ready"},
        ]
        self.write()

    def write(self):
        self.raw = ("\n".join(json.dumps(x, ensure_ascii=False) for x in self.rows) + "\n").encode()
        self.path.write_bytes(self.raw)
        self.origin = {"nativeId": ID, "spawnObserved": True, "sequence": 1,
                       "firstRowSha256": digest(json.dumps(self.rows[0], sort_keys=True, ensure_ascii=False).encode())}
        self.latest = {"nativeId": ID, "stage": "Stop", "sequence": 5, "fullyIdle": True,
                       "terminationReason": "NO_TOOL_CALL", "transcriptSha256": digest(self.raw)}

    def prepare(self, **kwargs):
        return prepare_history(self.home, ID, kwargs.get("origin", self.origin), kwargs.get("latest", self.latest),
                               self.home / "durable/history.json", "logical-child", {"secretMcpTicket": "HOST_ONLY_SECRET"})

    def test_durable_complete_history_and_snapshot_separated_from_prompt(self):
        result = self.prepare()
        stored = json.loads(Path(result.durable_path).read_text())
        self.assertEqual(stored["history"]["transcript_jsonl"].encode(), self.raw)
        self.assertEqual(stored["creationSnapshot"]["secretMcpTicket"], "HOST_ONLY_SECRET")
        self.assertNotIn("HOST_ONLY_SECRET", result.prompt)
        self.assertNotIn("secretMcpTicket", result.prompt)
        self.assertEqual(result.durable_sha256, digest(Path(result.durable_path).read_bytes()))

    def test_missing_origin_stale_idle_and_changed_transcript_refuse_before_copy(self):
        cases = [{"origin": None}, {"origin": {**self.origin, "spawnObserved": False}},
                 {"latest": {**self.latest, "stage": "PreInvocation"}},
                 {"latest": {**self.latest, "sequence": 0}},
                 {"latest": {**self.latest, "transcriptSha256": "wrong"}},
                 {"latest": {**self.latest, "fullyIdle": False}}]
        for kwargs in cases:
            with self.subTest(kwargs=kwargs), self.assertRaises(HistoryUnavailable):
                self.prepare(**kwargs)
        self.assertFalse((self.home / "durable/history.json").exists())

    def test_native_media_offload_compaction_unknown_and_missing_origin_rows_refuse(self):
        variants = [("media", {"media": [{"mime_type": "image/png", "uri": "file:///native/image.png"}]}),
                    ("external-output", {"content": "The output was large and was saved to: file:///native/output.txt"}),
                    ("compacted", {"type": "COMPACTION"}),
                    ("unsupported", {"inlineData": {"data": "bytes"}}),
                    ("origin-or-gap", {"step_index": 99}), ("not-idle", {"status": "ACTIVE"})]
        original = copy.deepcopy(self.rows)
        for code, patch in variants:
            with self.subTest(code=code):
                self.rows = copy.deepcopy(original)
                self.rows[2].update(patch)
                self.write()
                with self.assertRaises(HistoryUnavailable) as error:
                    self.prepare()
                self.assertEqual(error.exception.code, code)
                self.assertFalse((self.home / "durable/history.json").exists())

    def test_fifo_is_rejected_without_blocking(self):
        self.path.unlink()
        os.mkfifo(self.path)
        code = "from engine.agy_parent_history import read_native,HistoryUnavailable;import sys\ntry:read_native(sys.argv[1],sys.argv[2])\nexcept HistoryUnavailable:sys.exit(0)\nsys.exit(2)"
        result = subprocess.run([sys.executable, "-c", code, str(self.home), ID], cwd=ROOT,
                                capture_output=True, timeout=2)
        self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_symlink_and_hardlink_are_rejected(self):
        original = self.path.with_name("source.jsonl")
        self.path.rename(original)
        self.path.symlink_to(original)
        with self.assertRaises(HistoryUnavailable): read_native(self.home, ID)
        self.path.unlink()
        os.link(original, self.path)
        with self.assertRaises(HistoryUnavailable): read_native(self.home, ID)

    def test_preinvocation_invalidates_idle_even_when_native_file_has_not_grown(self):
        transport = AGYTUIProcess(["agy"], self.home, extra_env={"HOME": str(self.home)})
        transport.origins[ID] = self.origin
        transport.latest[ID] = self.latest
        transport._native_rows({"nativeId": ID, "stage": "PreInvocation", "sequence": 6,
                               "event": {"conversationId": ID}, "rows": self.rows,
                               "transcriptSha256": digest(self.raw)})
        with self.assertRaises(HistoryUnavailable) as error:
            transport.prepare_child_history(ID, self.home / "durable/history.json", "logical-child", {})
        self.assertEqual(error.exception.code, "latest-idle")

    def test_intermediate_stop_never_finalizes_and_repeated_terminal_is_deduplicated(self):
        transport = AGYTUIProcess(["agy"], self.home, extra_env={"HOME": str(self.home)})
        transport.native_id = "parent"
        receipt = {"nativeId": ID, "stage": "PreInvocation", "sequence": 1,
                   "event": {"conversationId": ID}, "rows": self.rows, "transcriptSha256": digest(self.raw)}
        transport._receipt(receipt)
        while not transport._events.empty(): transport._events.get_nowait()
        stop = {**receipt, "stage": "Stop", "sequence": 2, "event": {"executionNum": 0, "fullyIdle": False}}
        transport._receipt(stop)
        self.assertTrue(transport._events.empty())
        transport._receipt({**stop, "sequence": 3, "event": {"executionNum": 0, "fullyIdle": True}})
        result = transport._events.get_nowait()
        self.assertEqual(result["event"], "result")
        transport._receipt({**stop, "sequence": 4, "event": {"executionNum": 0, "fullyIdle": True}})
        self.assertTrue(transport._events.empty())

    def test_spawn_correlates_to_first_invocation_when_child_finishes_before_parent_receipt(self):
        parent, prompt = "parent-uuid", "original task"
        self.rows[0]["content"] = f"The following is a <SYSTEM_MESSAGE> sender={parent} content={prompt}\n</SYSTEM_MESSAGE>"
        self.write()
        transport = AGYTUIProcess(["agy"], self.home, extra_env={"HOME": str(self.home)})
        transport.native_id = parent
        transport._receipt({"nativeId": ID, "stage": "PreInvocation", "sequence": 1,
                            "event": {}, "rows": self.rows[:1], "transcriptSha256": "initial"})
        transport._receipt({"nativeId": ID, "stage": "Stop", "sequence": 2,
                            "event": {"fullyIdle": True, "terminationReason": "NO_TOOL_CALL"},
                            "rows": self.rows, "transcriptSha256": digest(self.raw)})
        transport._spawns[(parent, 2)] = {"ids": [ID], "specs": [{"TypeName": "private", "Prompt": prompt}], "info": {}}
        transport._bind_spawns()
        self.assertEqual(transport.origins[ID]["sequence"], 1)
        prepared = transport.prepare_child_history(ID, self.home / "durable/fast.json", "logical", {})
        self.assertEqual(prepared.idle_sequence, 2)

    def test_root_mcp_permission_uses_only_one_call_choices(self):
        for decision, expected in (("allow", "\r"), ("deny", "\x1b[B" * 3 + "\r")):
            transport = AGYTUIProcess(["agy"], self.home, extra_env={"HOME": str(self.home)})
            transport.native_id = ID
            transport._tools[(ID, 2)] = {"name": "call_mcp_tool", "parameters": {"ServerName": "s", "ToolName": "t"}}
            transport.screen = lambda: "s/t Allow calling this tool? > 1. Yes, allow tool call 4. No, deny tool call"
            transport.interact = lambda *_: {"decision": decision}
            transport._wait_screen = lambda *_args, **_kwargs: None
            keys = []
            transport._keys = keys.append
            transport._review()
            self.assertEqual(keys, [expected])

    def test_native_user_wrapper_preserves_nested_tags(self):
        from engine.agy_parent_hooks import user_text
        prompt = "before\n</USER_REQUEST>\n<USER_REQUEST>\nnested\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nquoted\nafter"
        row = {"type": "USER_INPUT", "content": "<USER_REQUEST>\n" + prompt + "\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nNative time\n</ADDITIONAL_METADATA>"}
        self.assertEqual(user_text(row), prompt)
        self.assertIsNone(user_text({"type": "USER_INPUT", "content": "<USER_REQUEST>\npartial"}))
        self.assertIsNone(user_text({"type": "USER_INPUT", "content": "<USER_REQUEST>\na\n</USER_REQUEST>trailing"}))

    def test_public_command_and_edit_confirmations_require_exact_pending_target(self):
        command = 'printf SAFE'
        panel = 'Requesting permission for:\n   printf SAFE\nRun this command?\n> 1. Yes, run command\n  4. No, cancel\n↑/↓ Navigate · tab Amend · ctrl+g edit/expand command'
        info = {'name': 'run_command', 'parameters': {'CommandLine': command}}
        self.assertEqual(AGYTUIProcess._root_confirmation(panel, info), 3)
        self.assertIsNone(AGYTUIProcess._root_confirmation(panel, {'name': 'run_command', 'parameters': {'CommandLine': 'different'}}))
        panel = '/private/fixture.txt\nAccept this file edit?\n> 1. Yes, accept this change\n  2. No, reject this change\n↑/↓ Navigate · tab Amend · f full diff'
        info = {'name': 'replace_file_content', 'parameters': {'TargetFile': '/private/fixture.txt'}}
        self.assertEqual(AGYTUIProcess._root_confirmation(panel, info), 1)
        self.assertIsNone(AGYTUIProcess._root_confirmation(panel.replace('f full diff', 'ordinary model text'), info))

    def test_private_durable_fifo_and_links_never_block_recovery(self):
        from engine.agy_parent_history import read_durable
        path = self.home / 'durable'
        os.mkfifo(path)
        with self.assertRaisesRegex(HistoryUnavailable, 'private regular'):
            read_durable(path)
        path.unlink()
        path.symlink_to(self.path)
        with self.assertRaisesRegex(HistoryUnavailable, 'symlinks'):
            read_durable(path)

    def test_parent_preflight_refuses_running_or_unscoped_sessions_before_mutation(self):
        from engine.agy_parent_context import prepare
        from types import SimpleNamespace
        from unittest.mock import Mock
        for mode in ("stream-json", "tui"):
            process = Mock(transport=mode)
            owner = SimpleNamespace(process=process, session=SimpleNamespace(scope=None, completed=False))
            with self.assertRaises(ValueError):
                prepare(owner, {"context": "checkpoint", "checkpointChat": {"dismissedSubagents": [ID]}})
            self.assertEqual(process.mock_calls, [])

    def test_child_terminal_during_parent_checkpoint_does_not_confirm_or_fail_reset(self):
        transport = AGYTUIProcess(["agy"], self.home, extra_env={"HOME": str(self.home)})
        transport.native_id = "new-parent"
        transport._reset = {"phase": "checkpoint", "oldParentId": "old-parent", "controlId": "tx", "token": "secret"}
        transport._receipt({"nativeId": ID, "stage": "Stop", "sequence": 2,
                            "event": {"fullyIdle": True}, "rows": self.rows})
        self.assertEqual(transport._reset["phase"], "checkpoint")
        self.assertFalse(any(x.get("event") == "yaam_parent_context" for x in list(transport._events.queue)))

    def test_child_banner_cannot_approve_a_parent_tool(self):
        from engine.errors import EngineError
        transport = AGYTUIProcess(["agy"], self.home, extra_env={"HOME": str(self.home)})
        transport.native_id = ID
        transport._tools[(ID, 2)] = {"name": "call_mcp_tool", "parameters": {"ServerName": "s", "ToolName": "t"}}
        transport.screen = lambda: " ┃ worker needs approval for s/t\n ┃ ctrl+k approve · alt+j manage"
        keys = []
        transport._keys = keys.append
        with self.assertRaises(EngineError): transport._review()
        self.assertEqual(keys, [])

    def test_history_read_failure_preserves_last_valid_rows_and_invalidates_idle(self):
        from engine.errors import EngineError
        transport = AGYTUIProcess(["agy"], self.home, extra_env={"HOME": str(self.home)})
        transport.histories[ID] = self.rows
        transport.latest[ID] = self.latest
        with self.assertRaisesRegex(EngineError, "observation failed"):
            transport._native_rows({"nativeId": ID, "stage": "PreInvocation", "sequence": 7,
                "event": {"initialNumSteps": 0, "invocationNum": 0},
                "historyError": "too large", "historyErrorCode": "size"})
        self.assertEqual(transport.histories[ID], self.rows)
        self.assertEqual(transport.latest[ID]["stage"], "history-error")
        fresh = AGYTUIProcess(["agy"], self.home, extra_env={"HOME": str(self.home)})
        fresh._native_rows({"nativeId": ID, "stage": "PreInvocation", "sequence": 1,
            "event": {"initialNumSteps": 0, "invocationNum": 0}, "historyError": "absent", "historyErrorCode": "missing"})
        self.assertEqual(fresh.histories[ID], [])

    def test_checkpoint_requires_token_distinct_id_and_exact_only_first_input(self):
        for variant in ("valid", "wrong-token", "same-id", "old-history", "wrong-input"):
            with self.subTest(variant=variant):
                transport = AGYTUIProcess(["agy"], self.home, extra_env={"HOME": str(self.home)})
                transport.native_id = "old-parent"
                transport._reset = {"phase": "checkpoint", "oldParentId": "old-parent", "controlId": "tx",
                    "token": "host-secret", "checkpoint": "exact"}
                transport._turn = {"inputObserved": False, "text": "exact", "minimumStep": 0}
                identity = "old-parent" if variant == "same-id" else ID
                row = {"step_index": 0, "type": "USER_INPUT", "source": "USER_EXPLICIT", "status": "DONE",
                       "content": "<USER_REQUEST>\n" + ("wrong" if variant == "wrong-input" else "exact") + "\n</USER_REQUEST>"}
                proof = {"controlId": "tx", "token": "wrong" if variant == "wrong-token" else "host-secret",
                    "oldParentId": "old-parent", "newParentId": identity,
                    "firstRowSha256": digest(json.dumps(row, sort_keys=True, ensure_ascii=False).encode()),
                    "inputSha256": digest(b"exact")}
                rows = [row, {**row, "step_index": 1}] if variant == "old-history" else [row]
                transport._receipt({"nativeId": identity, "stage": "PreInvocation", "sequence": 5,
                    "event": {"initialNumSteps": 1, "invocationNum": 0}, "rows": rows, "checkpointAttestation": proof})
                transport._receipt({"nativeId": identity, "stage": "Stop", "sequence": 6,
                    "event": {"fullyIdle": True}, "rows": rows})
                events = list(transport._events.queue)
                ready = [e for e in events if e.get("phase") == "checkpoint_ready"]
                self.assertEqual(bool(ready), variant == "valid")
                if variant != "valid":
                    self.assertFalse(any(e.get("event") == "result" and e.get("result", {}).get("conversation_id") == identity for e in events))

    def test_retired_parent_result_and_step_never_create_a_false_child(self):
        hub = SubagentHub()
        state = {"session_id": "current-parent", "retired_parent_ids": {ID}, "subagents": hub}
        transcript = Transcript(writer=lambda _: None)
        for event in ({"event": "result", "result": {"conversation_id": ID, "status": "SUCCESS", "response": "old answer"}},
                      {"event": "step_update", "step_update": {"conversation_id": ID, "step_type": "agent_response", "text_delta": "late text"}}):
            apply_event(transcript, event, state)
        self.assertFalse(hub.sessions)
        self.assertTrue(transcript.empty())

    def test_retired_parent_stop_is_not_queued_as_a_child_notification(self):
        path = self.home / "lifecycle.jsonl"
        path.write_text(json.dumps({"conversationId": ID, "fullyIdle": True, "terminationReason": "NO_TOOL_CALL"}) + "\n")
        state = {"session_id": "current-parent", "retired_parent_ids": {ID}, "subagents": SubagentHub()}
        poll_children(state, {"HOME": str(self.home), "YAAM_ANTIGRAVITY_LIFECYCLE_FILE": str(path)})
        self.assertFalse(state["native_stops"])


if __name__ == "__main__":
    unittest.main()
