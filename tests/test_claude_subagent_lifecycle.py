"""Claude SDK task/AgentOutput fixtures; no remote calls or transcript reads.

Contracts: @anthropic-ai/claude-agent-sdk sdk.d.ts and sdk-tools.d.ts,
SDKTask{Started,Progress,Notification,Updated}Message and AgentOutput.
"""
import json
import unittest
import contextlib
import io
import tempfile
from unittest.mock import patch

from engine.permission_clis import _claude_tasks
from engine.stream import Transcript, apply_claude_event
from engine.subagents import SubagentHub
from tests.test_permission_clis import ProtocolFixture


class ClaudeTaskLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.out = Transcript()
        self.hub = SubagentHub()
        self.state = {"subagents": self.hub}

    def apply(self, *events):
        for event in events:
            apply_claude_event(self.out, event, self.state)

    def spawn(self, identity="spawn-first", title="Verificare parser", mid="same-api-message", tool="Agent"):
        return {"type": "assistant", "message": {"id": mid, "content": [{"type": "tool_use",
            "id": identity, "name": tool, "input": {"description": title, "prompt": title + " e riferire gli esiti."}}]}}

    def task(self, subtype, identity="native-first", call="spawn-first", **fields):
        return {"type": "system", "subtype": subtype, "task_id": identity, "tool_use_id": call, **fields}

    def result(self, identity="spawn-first", child="native-first", text="Verifica riuscita.", status="completed"):
        return {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": identity,
                "content": text + "\nagentId: " + child + " (for resuming)"}]},
            "tool_use_result": {"agentId": child, "status": status, "content": [{"type": "text", "text": text}],
                                "prompt": "Verificare parser e riferire gli esiti."}}

    def test_spawn_callback_has_task_title_before_any_result_or_report(self):
        for tool in ("Task", "Agent"):
            with self.subTest(tool=tool):
                self.setUp()
                seen = []
                self.hub.on_change = seen.append
                self.apply(self.spawn(tool=tool))
                self.assertEqual(len(seen), 1)
                self.assertEqual(seen[0]["title"], "Verificare parser")
                self.assertEqual(seen[0]["status"], "running")
                self.assertEqual(seen[0]["answerText"], "")
                self.assertNotIn("resultSummary", seen[0])

    def test_complete_start_arguments_emit_title_before_block_stop(self):
        seen = []
        self.hub.on_change = seen.append
        self.apply({"type": "stream_event", "event": {"type": "content_block_start", "index": 1,
            "content_block": {"type": "tool_use", "id": "spawn-first", "name": "Agent",
                              "input": {"description": "Verificare parser"}}}})
        self.assertEqual([(r["title"], r["status"]) for r in seen], [("Verificare parser", "running")])
        self.assertEqual(seen[0]["answerText"], "")

    def test_fragmented_arguments_emit_title_as_soon_as_json_is_complete(self):
        seen = []
        self.hub.on_change = seen.append
        self.apply({"type": "stream_event", "event": {"type": "content_block_start", "index": 1,
            "content_block": {"type": "tool_use", "id": "spawn-first", "name": "Task", "input": {}}}})
        payload = json.dumps({"description": "Verificare parser", "prompt": "Controllare gli eventi."})
        for char in payload[:-1]:
            self.apply({"type": "stream_event", "event": {"type": "content_block_delta", "index": 1,
                "delta": {"type": "input_json_delta", "partial_json": char}}})
        self.assertEqual(seen, [])
        self.apply({"type": "stream_event", "event": {"type": "content_block_delta", "index": 1,
            "delta": {"type": "input_json_delta", "partial_json": payload[-1]}}})
        self.assertEqual([(r["title"], r["status"]) for r in seen], [("Verificare parser", "running")])
        self.assertEqual(seen[0]["input"], "Controllare gli eventi.")
        self.assertEqual(seen[0]["answerText"], "")
        self.apply({"type": "stream_event", "event": {"type": "content_block_stop", "index": 1}}, self.spawn())
        self.assertEqual(len(self.hub.snapshots()), 1)
        self.assertEqual(self.out.text().count("YAAM_TOOL:Task"), 1)
        self.assertTrue(all(r["title"] == "Verificare parser" and r["status"] == "running" for r in seen))

    def test_late_stream_start_enriches_title_without_reopening_completed_child(self):
        self.apply(self.task("task_started", task_type="local_agent"),
                   self.task("task_notification", status="completed"),
                   {"type": "stream_event", "event": {"type": "content_block_start", "index": 1,
                    "content_block": {"type": "tool_use", "id": "spawn-first", "name": "Agent",
                                      "input": {"description": "Verificare parser"}}}})
        record = self.hub.snapshots()[0]
        self.assertEqual((record["title"], record["status"]), ("Verificare parser", "waiting"))

    def test_unrelated_progress_does_not_create_empty_failed_children(self):
        for name in ("Bash", "Read", "Edit"):
            self.apply({"type": "tool_progress", "tool_use_id": "child-tool-" + name,
                        "tool_name": name, "parent_tool_use_id": "unobserved-parent-" + name,
                        "elapsed_time_seconds": 3})
        self.apply({"type": "system", "subtype": "status", "parent_tool_use_id": "unobserved-status"})
        self.hub.finish()
        self.assertEqual(self.hub.snapshots(), [])
        # Output with the same explicit parent relationship remains recoverable
        # even when the spawn itself was absent from this stream.
        self.apply({"type": "assistant", "parent_tool_use_id": "unobserved-parent-Read",
                    "task_description": "Verificare lettura", "message": {"id": "child-output",
                    "content": [{"type": "text", "text": "Lettura conclusa."}]}})
        self.assertEqual(self.hub.snapshots()[0]["answerText"], "Lettura conclusa.")
        self.assertEqual(self.hub.snapshots()[0]["title"], "Verificare lettura")

    def test_spawn_tool_heartbeats_do_not_create_extra_running_agents(self):
        self.apply(self.spawn("toolu_agent", "Aspettatore e Salutatore"))
        for index in (0, 1):
            self.apply({"type": "tool_progress", "tool_use_id": f"toolu_agent-heartbeat-{index}",
                        "tool_name": "Agent", "elapsed_time_seconds": 30 + index,
                        "parent_tool_use_id": "toolu_agent"})
            self.apply(self.task("task_progress", f"toolu_agent-heartbeat-{index}", f"toolu_agent-heartbeat-{index}",
                                 task_type="local_agent", description="tool_progress"))
        self.apply({"type": "assistant", "parent_tool_use_id": "toolu_agent-heartbeat-0",
                    "message": {"id": "child-beat", "content": [{"type": "text", "text": "Attesa in corso."}]}})
        self.hub.finish()
        records = self.hub.snapshots()
        self.assertEqual([record["id"] for record in records], ["toolu_agent"])
        self.assertEqual(records[0]["title"], "Aspettatore e Salutatore")
        self.assertEqual(records[0]["answerText"], "Attesa in corso.")
        self.assertFalse(any(record["status"] == "running" for record in records))
        from engine.subagent_memory import subagent_summaries
        ghost = {"id": "toolu_agent-heartbeat-0", "title": "tool_progress", "titleSource": "role",
                 "type": "tool_progress", "status": "running", "output": "", "input": ""}
        self.assertEqual(subagent_summaries([ghost]), [])
        self.assertEqual([item["id"] for item in subagent_summaries([ghost, records[0]])], ["toolu_agent"])

    def test_multiple_agent_envelopes_share_api_message_id_without_losing_names_or_completion(self):
        for tool in ("Task", "Agent"):
            with self.subTest(tool=tool):
                self.setUp()
                self.apply(self.spawn("spawn-first", "Verificare parser", tool=tool),
                           self.spawn("spawn-second", "Verificare renderer", tool=tool))
                self.apply(self.result("spawn-second", "native-second", "Renderer verificato."),
                           self.result("spawn-first", "native-first", "Parser verificato."))
                self.hub.finish()
                records = self.hub.snapshots()
                self.assertEqual(len(records), 2)
                self.assertEqual({r["title"] for r in records}, {"Verificare parser", "Verificare renderer"})
                self.assertEqual({r["status"] for r in records}, {"waiting"})
                self.assertEqual({r["answerText"] for r in records}, {"Renderer verificato.", "Parser verificato."})
                self.assertEqual(self.out.text().count("YAAM_TOOL:" + tool), 2)

    def test_later_snapshot_with_same_message_id_enriches_initial_empty_arguments(self):
        first = self.spawn()
        first["message"]["content"][0]["input"] = {}
        self.apply(first, self.spawn())
        record = self.hub.snapshots()[0]
        self.assertEqual(record["title"], "Verificare parser")
        self.assertIn("riferire", record["input"])
        self.assertEqual(self.out.text().count("YAAM_TOOL:Agent"), 1)

    def test_fragmented_inputs_after_thinking_and_text_are_named_once(self):
        self.apply({"type": "stream_event", "event": {"type": "message_start", "message": {"id": "same-api-message"}}},
                   {"type": "assistant", "message": {"id": "same-api-message", "content": [{"type": "text", "text": "Controllo."}]}})
        for index, name in ((1, "Task"), (2, "Agent")):
            data = json.dumps({"description": f"Verificare caso {index}", "prompt": "Controllare gli eventi."})
            self.apply({"type": "stream_event", "event": {"type": "content_block_start", "index": index,
                "content_block": {"type": "tool_use", "id": f"spawn-{index}", "name": name, "input": {}}}})
            for piece in (data[:20], data[20:42], data[42:]):
                self.apply({"type": "stream_event", "event": {"type": "content_block_delta", "index": index,
                    "delta": {"type": "input_json_delta", "partial_json": piece}}})
            self.apply({"type": "stream_event", "event": {"type": "content_block_stop", "index": index}},
                       self.spawn(f"spawn-{index}", f"Verificare caso {index}", tool=name))
        self.assertEqual([r["title"] for r in self.hub.snapshots()], ["Verificare caso 1", "Verificare caso 2"])

    def test_native_start_names_child_and_notification_completes_without_fake_answer(self):
        self.apply(self.task("task_started", task_type="local_agent", description="Verificare cache", prompt="Controllare cache."),
                   self.task("task_progress", description="Verificare cache", subagent_type="general-purpose", summary="Leggendo i test"),
                   self.task("task_notification", status="completed", summary="Verifica cache conclusa."))
        self.hub.finish()
        record = self.hub.snapshots()[0]
        self.assertEqual(record["title"], "Verificare cache")
        self.assertEqual(record["status"], "waiting")
        self.assertEqual(record["input"], "Controllare cache.")
        self.assertEqual(record["answerText"], "")
        self.assertEqual(record["resultSummary"], "Verifica cache conclusa.")
        self.assertEqual(record["aliases"], ["native-first"])

    def test_native_start_and_agent_output_complete_without_assistant_spawn_snapshot(self):
        self.apply(self.task("task_started", task_type="local_agent", description="Verificare parser"), self.result())
        self.hub.finish()
        record = self.hub.snapshots()[0]
        self.assertEqual(record["status"], "waiting")
        self.assertEqual(record["answerText"], "Verifica riuscita.")

    def test_unknown_tool_agent_like_payload_cannot_create_or_complete_a_child(self):
        self.apply(self.result())
        self.assertEqual(self.hub.snapshots(), [])

    def test_parallel_native_aliases_are_explicit_even_when_reversed(self):
        self.apply(self.spawn("spawn-first", "Verificare parser"), self.spawn("spawn-second", "Verificare cache"),
                   self.task("task_started", "native-second", "spawn-second", description="Verificare cache"),
                   self.task("task_started", "native-first", "spawn-first", description="Verificare parser"),
                   self.task("task_notification", "native-second", "spawn-second", status="completed"),
                   self.task("task_notification", "native-first", "spawn-first", status="failed", summary="Permesso negato"))
        self.assertEqual(self.hub.sessions["native-second"].title, "Verificare cache")
        self.assertEqual(self.hub.sessions["native-second"].status, "completed")
        self.assertEqual(self.hub.sessions["native-first"].title, "Verificare parser")
        self.assertEqual(self.hub.sessions["native-first"].status, "failed")

    def test_background_structured_receipt_stays_running_until_native_completion(self):
        receipt = self.result(status="async_launched", text="Async agent launched successfully.")
        receipt["tool_use_result"]["description"] = "Verificare parser"
        self.apply(self.spawn(), receipt)
        self.assertTrue(self.hub.has_running())
        self.assertEqual(self.hub.snapshots()[0]["answerText"], "")
        self.apply(self.task("task_notification", status="completed", summary="Concluso"), self.result(), self.result())
        record = self.hub.snapshots()[0]
        self.assertEqual(record["status"], "waiting")
        self.assertEqual(record["answerText"], "Verifica riuscita.")
        self.assertFalse(self.hub.has_running())

    def test_legacy_async_text_and_camelcase_agent_id_are_not_a_completed_result(self):
        self.apply(self.spawn(), {"type": "user", "message": {"content": [{"type": "tool_result",
            "tool_use_id": "spawn-first", "content": "Async agent launched successfully.\nagentId: native-first"}]}})
        self.assertTrue(self.hub.has_running())
        self.assertIs(self.hub.sessions["native-first"], self.hub.sessions["spawn-first"])
        self.assertEqual(self.hub.snapshots()[0]["answerText"], "")

    def test_late_start_progress_and_spawn_snapshot_do_not_reopen_completed_task(self):
        self.apply(self.task("task_started", description="Verificare parser", task_type="local_agent"),
                   self.task("task_notification", status="completed", summary="Concluso"),
                   self.spawn(), self.task("task_progress", description="Verificare parser"),
                   self.task("task_started", description="Verificare parser", task_type="local_agent"))
        self.assertEqual(self.hub.snapshots()[0]["status"], "waiting")

    def test_terminal_patch_distinguishes_failure_from_requested_stop(self):
        for status in ("killed", "failed", "stopped", "cancelled"):
            with self.subTest(status=status):
                self.setUp()
                self.apply(self.spawn(), self.task("task_started", description="Verificare parser"),
                           self.task("task_updated", patch={"status": status, "error": "Operazione interrotta"}),
                           self.task("task_progress", description="Verificare parser"))
                self.hub.finish()
                record = self.hub.snapshots()[0]
                self.assertEqual(record["status"], "failed" if status == "failed" else "waiting")
                if status == "failed":
                    self.assertIn("Operazione interrotta", record["failureReason"])
                else:
                    self.assertNotIn("failureReason", record)

    def test_native_failure_is_not_replaced_by_late_success_or_parent_summary(self):
        self.apply(self.spawn(), self.task("task_started", description="Verificare parser"),
                   self.task("task_notification", status="failed", summary="Permesso negato"),
                   self.task("task_notification", status="completed", summary="Tutto bene"),
                   self.result(), self.task("task_progress", description="Verificare parser"))
        record = self.hub.snapshots()[0]
        self.assertEqual(record["status"], "failed")
        self.assertIn("Permesso negato", record["failureReason"])
        self.assertEqual(record["resultSummary"], "Permesso negato")
        self.assertEqual(record["answerText"], "")

    def test_late_native_completion_can_repair_parent_end_fallback_failure(self):
        self.apply(self.spawn())
        self.hub.finish()
        self.assertEqual(self.hub.snapshots()[0]["status"], "failed")
        self.apply(self.result())
        self.assertEqual(self.hub.snapshots()[0]["status"], "waiting")
        self.assertNotIn("failureReason", self.hub.snapshots()[0])

    def test_background_shells_unknown_notifications_and_housekeeping_do_not_create_agents(self):
        self.apply(self.task("task_started", task_type="local_bash", description="Server"),
                   self.task("task_notification", status="completed", summary="Command finished"),
                   self.task("task_started", task_type="local_agent", skip_transcript=True, description="Internal task"))
        self.assertEqual(self.hub.snapshots(), [])

    def test_parent_claim_and_child_text_are_not_completion_evidence(self):
        self.apply(self.spawn(), {"type": "assistant", "parent_tool_use_id": "spawn-first",
            "message": {"id": "child-message", "content": [{"type": "text", "text": "Lavoro concluso."}]}},
            {"type": "result", "result": "Tutti i subagenti hanno completato il lavoro."})
        self.assertTrue(self.hub.has_running())
        self.hub.finish()
        self.assertEqual(self.hub.snapshots()[0]["status"], "failed")

    def test_distinct_parent_tool_ids_never_bind_to_last_unmatched_spawn(self):
        self.apply(self.spawn(), {"type": "assistant", "parent_tool_use_id": "spawn-second",
            "task_description": "Verificare renderer", "subagent_type": "Explore",
            "message": {"id": "child", "content": [{"type": "text", "text": "Analisi renderer."}]}})
        self.assertEqual(len(self.hub.snapshots()), 2)
        self.assertEqual(self.hub.sessions["spawn-second"].title, "Verificare renderer")
        self.assertEqual(self.hub.sessions["spawn-first"].transcript.answer_text(), "")

    def test_text_envelopes_after_thinking_and_tools_share_id_and_reconcile_stream(self):
        self.apply({"type": "stream_event", "event": {"type": "message_start", "message": {"id": "same-api-message"}}},
                   {"type": "assistant", "message": {"id": "same-api-message", "content": [{"type": "thinking", "thinking": "Analisi"}]}},
                   self.spawn(), {"type": "stream_event", "event": {"type": "content_block_start", "index": 2,
                       "content_block": {"type": "text", "text": ""}}},
                   {"type": "stream_event", "event": {"type": "content_block_delta", "index": 2,
                       "delta": {"type": "text_delta", "text": "Finito."}}})
        snapshot = {"type": "assistant", "message": {"id": "same-api-message", "content": [{"type": "text", "text": "Finito."}]}}
        self.apply(snapshot, snapshot, {"type": "result", "result": "Finito."})
        self.assertEqual(self.out.answer_text(), "Finito.")
        self.assertEqual(self.out.text().count("Analisi"), 1)

    def test_pending_tasks_accept_subagent_type_and_release_killed(self):
        pending = set()
        _claude_tasks(pending, self.task("task_started", subagent_type="Explore"))
        self.assertEqual(pending, {"native-first"})
        _claude_tasks(pending, self.task("task_updated", patch={"status": "killed"}))
        self.assertEqual(pending, set())
        _claude_tasks(pending, self.task("task_progress", subagent_type="Explore"))
        self.assertEqual(pending, {"native-first"})
        _claude_tasks(pending, self.task("task_notification", status="failed"))
        self.assertEqual(pending, set())

    def test_late_progress_does_not_reintroduce_a_terminal_pending_task(self):
        for status in ("completed", "failed", "killed", "stopped", "cancelled"):
            with self.subTest(status=status):
                pending, state = set(), {}
                _claude_tasks(pending, self.task("task_started", task_type="local_agent"), state)
                _claude_tasks(pending, self.task("task_updated", patch={"status": status}), state)
                _claude_tasks(pending, self.task("task_progress", task_type="local_agent"), state)
                _claude_tasks(pending, self.task("task_started", subagent_type="Explore"), state)
                self.assertEqual(pending, set())

    def test_single_block_snapshots_match_the_longest_streamed_prefix(self):
        self.apply({"type": "stream_event", "event": {"type": "message_start", "message": {"id": "same-api-message"}}})
        for index, text in enumerate(("Result", "Result complete")):
            self.apply({"type": "stream_event", "event": {"type": "content_block_start", "index": index,
                           "content_block": {"type": "text", "text": ""}}},
                       {"type": "stream_event", "event": {"type": "content_block_delta", "index": index,
                           "delta": {"type": "text_delta", "text": text}}},
                       {"type": "assistant", "message": {"id": "same-api-message", "content": [{"type": "text", "text": text}]}},
                       {"type": "stream_event", "event": {"type": "content_block_stop", "index": index}})
        self.assertEqual(self.out.answer_text(), "ResultResult complete")

    def test_identical_text_blocks_survive_an_intervening_tool_without_duplicate_replays(self):
        content = [{"type": "text", "text": "Ciao"},
                   {"type": "tool_use", "id": "read-call", "name": "Read", "input": {"path": "test.py"}},
                   {"type": "text", "text": "Ciao"}]
        for single in (True, False):
            with self.subTest(single=single):
                self.setUp()
                envelopes = [[block] for block in content] if single else [content]
                for blocks in envelopes:
                    event = {"type": "assistant", "message": {"id": "same-api-message", "content": blocks}}
                    self.apply(event, event)
                self.assertEqual(self.out.answer_text(), "Ciao\n\nCiao")

    def test_distinct_uuid_snapshot_blocks_keep_identical_text_without_streamed_deltas(self):
        for uuid in ("first", "second"):
            event = {"type": "assistant", "uuid": uuid, "message": {"id": "same-api-message",
                     "content": [{"type": "text", "text": "Ciao"}]}}
            self.apply(event, event)
        self.assertEqual(self.out.answer_text(), "CiaoCiao")

    def test_aggregate_snapshot_reconciles_prior_single_blocks_including_tool_positions(self):
        content = [{"type": "text", "text": "Prima"},
                   {"type": "tool_use", "id": "read-call", "name": "Read", "input": {"path": "test.py"}},
                   {"type": "text", "text": "Dopo"}]
        for blocks in [[block] for block in content] + [content]:
            self.apply({"type": "assistant", "message": {"id": "same-api-message", "content": blocks}})
        self.assertEqual(self.out.answer_text(), "Prima\n\nDopo")

    def test_native_completion_clears_pending_without_notification_and_stays_cleared_next_turn(self):
        pending = set()
        started = self.task("task_started", task_type="local_agent", description="Verificare parser")
        self.apply(started)
        _claude_tasks(pending, started, self.state)
        self.assertEqual(pending, {"native-first"})
        result = self.result()
        self.apply(result)
        _claude_tasks(pending, result, self.state)
        self.assertEqual(pending, set())
        next_turn = {"subagents": self.hub}
        _claude_tasks(pending, self.task("task_progress", task_type="local_agent"), next_turn)
        self.assertEqual(pending, set())

    def test_transport_finishes_on_agent_output_without_task_notification(self):
        from engine.permission_clis import run_claude_interactive
        from engine import runtime
        runtime.reset()
        fixture = ProtocolFixture("claude")
        records = []
        fixture.complete = lambda: fixture.events.extend([
            self.task("task_started", task_type="local_agent", description="Verificare parser"),
            self.spawn(), self.result(),
            self.task("task_progress", task_type="local_agent", description="Verificare parser"),
            {"type": "result", "is_error": False, "result": "Lavoro concluso."}])
        try:
            with tempfile.TemporaryDirectory(prefix="claude-task-transport-") as directory, \
                    patch("engine.providers.resolve_binary", return_value="/claude"), \
                    patch("engine.permission_clis.JSONLineProcess", side_effect=fixture.factory), \
                    contextlib.redirect_stdout(io.StringIO()):
                result = run_claude_interactive("claude-model", "high", "Verificare parser", directory,
                                               on_subagent=records.append)
            self.assertEqual(result["code"], 0)
            self.assertEqual(records[-1]["status"], "completed")
            self.assertEqual(records[-1]["answerText"], "Verifica riuscita.")
            self.assertFalse(fixture.events)
        finally:
            runtime.reset()


if __name__ == "__main__":
    unittest.main()
