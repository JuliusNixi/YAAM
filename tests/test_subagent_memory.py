import json
import tempfile
import unittest

from tests.mcp_inject_util import declare_no_sources
import io
import os
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from engine.subagent_memory import history_for_request, normalize_resolution, plain_answer, prompt_with_subagent_summaries, subagent_summaries
from engine.subagent_name_mcp import naming_scope, _bridge_request, URL_ENV, TOKEN_ENV
from engine.subagents import SubagentHub


class SubagentMemoryTests(unittest.TestCase):
    def test_current_native_child_generation_survives_late_old_snapshot(self):
        current = {"id": "logical-child", "title": "Verifica dati", "status": "running", "task": "CURRENT_TASK",
                   "nativeActiveId": "second-native", "nativeGeneration": 2,
                   "retiredNativeIds": ["original-native", "first-native"], "contextUpdating": False}
        stale = {**current, "nativeActiveId": "first-native", "nativeGeneration": 1,
                 "retiredNativeIds": ["original-native"], "contextUpdating": True, "status": "completed",
                 "task": "OLD_TASK", "result": "OLD_RESULT", "resolution": {"source": "llm", "summary": "Old task verified",
                    "previousStatus": "completed", "resolvedAt": "2026-09-27T10:00:00Z"}}
        summary = subagent_summaries([current, stale])
        self.assertEqual(len(summary), 1)
        self.assertEqual(summary[0]["id"], "logical-child")
        self.assertEqual(summary[0]["nativeActiveId"], "second-native")
        self.assertEqual(summary[0]["nativeGeneration"], 2)
        self.assertFalse(summary[0]["contextUpdating"])
        self.assertEqual(summary[0]["retiredNativeIds"], current["retiredNativeIds"])
        self.assertEqual(summary[0]["status"], "running")
        self.assertEqual(summary[0]["task"], "CURRENT_TASK")
        self.assertNotIn("OLD_RESULT", json.dumps(summary))
        self.assertNotIn("resolution", summary[0])
        malformed = subagent_summaries([{**current, "nativeActiveId": "first-native"}])[0]
        self.assertNotIn("nativeActiveId", malformed)

    def test_saved_parent_activity_does_not_become_failed_subagent_memory(self):
        parent = {"id": "parent-thread", "title": "root", "type": "subAgentActivity", "status": "failed",
                  "input": "", "output": "", "aliases": ["/root"]}
        child = {"id": "real-child", "title": "root", "status": "failed", "aliases": ["/root/root"],
                 "taskSummary": "Check root detection", "failureReason": "Parser error"}
        early = {"id": "parent-thread", "title": "Subagent", "status": "failed", "failureReason": "Early parent update"}
        late = {"id": "parent-thread", "title": "Root reply", "status": "completed", "result": "Late parent update"}
        summaries = subagent_summaries([early, parent, late, child])
        self.assertEqual([record["id"] for record in summaries], ["real-child"])
        self.assertEqual(subagent_summaries([late, parent, early, child]), summaries)
        canonical_parent = {**parent, "id": "/root", "aliases": ["parent-thread"]}
        self.assertEqual(subagent_summaries([late, canonical_parent, early, child]), summaries)
        alias_update = {**late, "id": "parent-call", "aliases": ["parent-thread"]}
        self.assertEqual(subagent_summaries([alias_update, canonical_parent, child]), summaries)
        self.assertEqual(summaries[0]["task"], "Check root detection")
        self.assertEqual(summaries[0]["failureReason"], "Parser error")
        self.assertNotIn("parent-thread", prompt_with_subagent_summaries("Current request", summaries))
        with naming_scope(history=[early, parent, late, child]) as bridge:
            self.assertEqual(bridge.summaries()["total"], 1)
            self.assertEqual(bridge.summaries()["summaries"], summaries)

    def test_all_three_chat_providers_receive_the_same_history_and_mcp_scope(self):
        from engine.chat import main
        from engine.subagent_name_mcp import _current
        from engine import runtime

        for provider in ("claude", "grok", "openai"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as folder:
                payload = {"provider": provider, "conversationId": "current", "cwd": folder, "prompt": "Current request",
                           "subagentSummaries": [{"id": "past-child", "title": "Inspect parser", "task": "Review parsing",
                                                  "status": "completed", "result": "Parser verified"}]}

                def invoke(*args, **kwargs):
                    declare_no_sources()
                    self.assertEqual(args[0], provider)
                    self.assertIn("[YAAM past subagent work]", args[3])
                    self.assertNotIn("Parser verified", args[3])
                    self.assertIn("Inspect parser", args[3])
                    self.assertEqual(_current.get().summaries()["summaries"][0]["id"], "past-child")
                    return {"code": 0, "stdout": "", "output": "", "stderr": ""}

                runtime.reset()
                output = io.StringIO()
                with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), \
                     patch.dict(os.environ, {"YAAM_CHAT_MESSAGE_URL": "", "YAAM_CHAT_MESSAGE_TOKEN": ""}), \
                     patch("engine.chat.run_llm_cli", side_effect=invoke):
                    self.assertEqual(main(), 0)
                self.assertIsNone(_current.get())

    def test_old_outputs_omit_reasoning_tools_code_and_embedded_media(self):
        output = """<<<YAAM_THINK>>>
Private reasoning
<<<END_YAAM_THINK>>>
<<<YAAM_TOOL:Shell>>>
```
cat secret.txt
```
<<<END_YAAM_TOOL>>>
Created the report at /project/outputs/report.md.
```python
secret_code = 123
```
Tests passed.
"""
        summaries = subagent_summaries([{"id": "child", "title": "Create report", "input": "Check the parser", "output": output, "status": "completed"}])
        self.assertEqual(summaries[0]["task"], "Check the parser")
        self.assertEqual(summaries[0]["result"], "Created the report at /project/outputs/report.md. Tests passed.")
        self.assertNotIn("secret", json.dumps(summaries))
        self.assertNotIn("reasoning", json.dumps(summaries))

    def test_explicit_summaries_take_precedence_and_incomplete_work_is_not_success(self):
        records = [
            {"id": "complete", "title": "Parser", "status": "completed", "taskSummary": "Check parser",
             "input": "Large original request", "resultSummary": "Fixed parser", "answerText": "Long answer"},
            {"id": "running", "status": "running", "resultSummary": "Not confirmed"},
            {"id": "failed", "status": "failed", "input": "Check video", "answerText": "Partial response"},
        ]
        summaries = subagent_summaries(records)
        self.assertEqual([record["id"] for record in summaries], ["complete", "running", "failed"])
        self.assertEqual(summaries[0]["task"], "Check parser")
        self.assertEqual(summaries[0]["result"], "Fixed parser")
        self.assertNotIn("result", summaries[1])
        self.assertTrue(summaries[1]["needsReview"])
        self.assertTrue(summaries[2]["needsReview"])
        self.assertEqual(subagent_summaries(summaries), summaries)

    def test_unfinished_history_keeps_task_status_activity_and_exact_ids_for_review(self):
        statuses = ("running", "pending", "blocked", "waiting", "queued", "idle", "paused", "in_progress")
        records = [{"id": "native-" + status, "aliases": ["/root/check", "native-" + status, "/root/check", "bad\n", {}, 1],
                    "status": status, "taskSummary": "Check parser", "activitySummary": "Read /project/parser.py",
                    "resultSummary": "NOT_A_CONFIRMED_RESULT"} for status in statuses]
        summaries = subagent_summaries(records)
        self.assertEqual([entry["nativeStatus"] for entry in summaries], list(statuses))
        self.assertEqual([entry["status"] for entry in summaries],
                         ["running", "running", "waiting", "waiting", "running", "waiting", "waiting", "running"])
        self.assertEqual([entry["id"] for entry in summaries], [entry["id"] for entry in records])
        for entry in summaries:
            self.assertEqual(entry["task"], "Check parser")
            self.assertEqual(entry["activity"], "Read /project/parser.py")
            self.assertEqual(entry["aliases"], ["/root/check"])
            self.assertTrue(entry["needsReview"])
            self.assertNotIn("result", entry)
            self.assertNotIn("failureReason", entry)
        self.assertEqual(subagent_summaries(summaries), summaries)
        prompt = prompt_with_subagent_summaries("Continue", summaries)
        self.assertIn("resolve_subagent", prompt)
        self.assertIn("not proof of success", prompt)
        self.assertNotIn("NOT_A_CONFIRMED_RESULT", prompt)

    def test_new_unfinished_assignment_replaces_old_result_for_same_id(self):
        records = [{"id": "child", "status": "completed", "result": "OLD_RESULT"},
                   {"id": "child", "status": "running", "task": "New assignment"}]
        summaries = subagent_summaries(records)
        self.assertEqual(len(summaries), 1)
        self.assertEqual(summaries[0]["status"], "running")
        self.assertTrue(summaries[0]["needsReview"])
        self.assertNotIn("OLD_RESULT", json.dumps(summaries))

    def test_verified_resolution_preserves_original_failure_without_inventing_native_success(self):
        resolution = {"source": "llm", "summary": "Parent fixed parser; /project/parser.py passes regression.",
                      "previousStatus": "failed", "resolvedAt": "2026-09-20T19:00:00Z"}
        summary = subagent_summaries([{"id": "child", "status": "completed", "taskSummary": "Fix parser",
            "failureReason": "CLI stopped before completion", "resolution": resolution}])[0]
        self.assertEqual(summary["resolution"], resolution)
        self.assertEqual(summary["failureReason"], "CLI stopped before completion")
        self.assertNotIn("result", summary)
        self.assertNotIn("needsReview", summary)
        self.assertEqual(subagent_summaries([summary]), [summary])
        native = subagent_summaries([{**summary, "resultSummary": "Worker's partial verified result"}])[0]
        self.assertNotIn("result", native)
        self.assertEqual(native["resolution"], resolution)
        completed = subagent_summaries([{**summary, "resultSummary": "Worker's verified result",
                                       "resolution": {**resolution, "previousStatus": "completed"}}])[0]
        self.assertEqual(completed["result"], "Worker's verified result")
        self.assertEqual(completed["failureReason"], "CLI stopped before completion")

    def test_native_failure_arriving_after_verified_resolution_survives_memory(self):
        resolution = {"source": "llm", "summary": "Fixed elsewhere and verified.",
                      "previousStatus": "running", "resolvedAt": "2026-09-20T19:00:00Z"}
        record = {"id": "child", "status": "completed", "resolution": resolution,
                  "failureReason": "Provider disconnected after parent verified the task."}
        summary = subagent_summaries([record])[0]
        self.assertEqual(summary["resolution"], resolution)
        self.assertEqual(summary["failureReason"], record["failureReason"])
        self.assertEqual(subagent_summaries([summary]), [summary])
        self.assertNotIn("needsReview", summary)
        self.assertNotIn("result", summary)
        for missing in (None, "", "   "):
            without_diagnostic = subagent_summaries([{**record, "failureReason": missing}])[0]
            self.assertNotIn("failureReason", without_diagnostic)

    def test_resolving_unfinished_task_does_not_promote_its_progress_to_a_final_answer(self):
        resolution = {"source": "llm", "summary": "Fixed elsewhere and verified.",
                      "previousStatus": "running", "resolvedAt": "2026-09-20T19:00:00Z"}
        summary = subagent_summaries([{"id": "child", "status": "completed", "answerText": "PROGRESS_ONLY",
                                      "resultSummary": "STALE_REPORTED_RESULT", "resolution": resolution}])[0]
        self.assertEqual(summary["resolution"], resolution)
        self.assertNotIn("result", summary)
        self.assertNotIn("PROGRESS_ONLY", json.dumps(summary))
        self.assertNotIn("STALE_REPORTED_RESULT", json.dumps(summary))

    def test_invalid_or_stale_resolutions_do_not_hide_unresolved_work(self):
        resolution = {"source": "llm", "summary": "Verified", "previousStatus": "running",
                      "resolvedAt": "2026-09-20T19:00:00+00:00"}
        for invalid in (None, {}, {**resolution, "source": "automatic"}, {**resolution, "summary": ""},
                        {**resolution, "previousStatus": []}, {**resolution, "resolvedAt": "today"},
                        {**resolution, "resolvedAt": "2026-09-20T19:00:00"}):
            with self.subTest(value=invalid):
                self.assertIsNone(normalize_resolution(invalid))
        for value in (None, resolution):
            summary = subagent_summaries([{"id": "child", "status": "running", "resolution": value}])[0]
            self.assertNotIn("resolution", summary)
            self.assertTrue(summary["needsReview"])

    def test_empty_explicit_answer_does_not_fall_back_to_tool_logs(self):
        record = {"id": "legacy", "status": "completed", "answerText": "", "output": "Tool output must stay private"}
        summary = subagent_summaries([record])[0]
        self.assertEqual(summary["result"], "[No final result captured]")

    def test_legacy_marker_variants_use_the_canonical_transcript_parser(self):
        for private in ("YAAM:THINK\nprivate\nYAAM:/THINK\n", "\x1eYAAM:TOOL:Shell\nprivate\n\x1eYAAM:/TOOL\n",
                        "<<<YAAM_THINK>>>private<<<END_YAAM_THINK>>>"):
            with self.subTest(private=private):
                summary = subagent_summaries([{"id": "legacy", "status": "completed", "output": private + "Final result"}])[0]
                self.assertEqual(summary["result"], "Final result")

    def test_latest_completed_record_wins_over_saved_summary_for_same_id(self):
        summaries = subagent_summaries([{"id": "child", "status": "completed", "result": "Old result"},
                                       {"id": "child", "status": "completed", "result": "New result"}])
        self.assertEqual(len(summaries), 1)
        self.assertEqual(summaries[0]["result"], "New result")

    def test_reused_task_path_never_merges_distinct_native_ids_across_turns(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "YAAM-data/chats/own").mkdir(parents=True)
            records = [{"id": ident, "aliases": ["/root/research"], "title": "Research",
                        "input": "Research " + ident, "status": "completed", "answerText": "Result " + ident}
                       for ident in ("native-turn-one", "native-turn-two")]
            (root / "YAAM-data/chats/own/own.json").write_text(json.dumps({"id": "own", "messages": [
                {"subagents": [record]} for record in records]}))
            history = history_for_request({}, {"root": str(root.resolve()), "chat_id": "own"})
            self.assertEqual([record["id"] for record in history], ["native-turn-one", "native-turn-two"])
            with naming_scope(history=history) as bridge:
                hub = SubagentHub()
                child = hub.native_activity({"agentThreadId": "native-turn-three", "agentPath": "/root/research", "kind": "started"})
                child.transcript.answer("Result native-turn-three")
                hub.complete(child.id)
                bridge.report("/root/research", "Research third task")
                summaries = bridge.summaries()["summaries"]
                self.assertEqual([record["id"] for record in summaries],
                                 ["native-turn-one", "native-turn-two", "native-turn-three"])
                self.assertEqual([record["title"] for record in summaries], ["Research", "Research", "Research third task"])

    def test_resumed_child_does_not_reuse_previous_reported_or_native_result(self):
        with naming_scope() as bridge:
            hub = SubagentHub()
            child = hub.native_activity({"agentThreadId": "child", "agentPath": "/root/check_parser", "kind": "started"})
            child.transcript.answer("Original result")
            hub.complete(child.id)
            bridge.report("/root/check_parser", "Check parser", result_summary="Original reported result")
            hub.native_activity({"agentThreadId": "child", "agentPath": "/root/check_parser", "kind": "interacted"})
            self.assertEqual(child.result_summary, "")
            self.assertEqual(child.snapshot()["answerText"], "")
            child.transcript.answer("New task result")
            hub.complete(child.id)
            self.assertEqual(bridge.summaries()["summaries"][0]["result"], "New task result")

    def test_unclosed_private_blocks_and_data_urls_are_not_replayed(self):
        self.assertEqual(plain_answer("Visible\n<<<YAAM_THINK>>>\nHidden"), "Visible")
        self.assertNotIn("base64", plain_answer("![media](data:image/png;base64,SECRET)"))
        self.assertEqual(plain_answer('\ue200visualize\ue202{"path":"/output/file.pdf"}\ue201'), "/output/file.pdf")

    def test_latest_payload_precedes_saved_own_chat_and_no_tagged_chat_is_read(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "YAAM-data/chats/own").mkdir(parents=True)
            (root / "YAAM-data/chats/own/own.json").write_text(json.dumps({"id": "own", "messages": [
                {"subagents": [{"id": "saved", "title": "Saved task", "status": "completed", "answerText": "Done"}]}]}))
            (root / "YAAM-data/chats/tagged").mkdir(parents=True)
            (root / "YAAM-data/chats/tagged/tagged.json").write_text("must not be read")
            scope = {"root": str(root.resolve()), "chat_id": "own", "read_chat_ids": ["own", "tagged"]}
            saved = history_for_request({}, scope)
            self.assertEqual([record["id"] for record in saved], ["saved"])
            fresh = history_for_request({"subagentSummaries": [{"id": "fresh", "title": "Latest", "task": "Latest task",
                                                               "status": "completed", "result": "Latest result"}]}, scope)
            self.assertEqual([record["id"] for record in fresh], ["fresh"])
            self.assertEqual(history_for_request({"subagentSummaries": []}, scope), [])
            self.assertNotIn("Latest result", prompt_with_subagent_summaries("Current request", fresh))
            self.assertIn("Latest", prompt_with_subagent_summaries("Current request", fresh))
            self.assertEqual(prompt_with_subagent_summaries("Current request", []), "Current request")

    def test_mcp_pages_history_and_live_completed_summaries_from_the_same_bridge(self):
        history = [{"id": "saved-child", "task": "Check saved data", "status": "completed", "result": "Verified"}]
        with naming_scope(history=history) as bridge:
            hub = SubagentHub()
            child = hub.spawn("live-child", "Agent", {"description": "Check live data", "prompt": "Validate current records"})
            child.transcript.thinking("Private reasoning")
            child.transcript.tool("Shell", "Secret tool data")
            child.transcript.answer("Current records valid")
            hub.complete(child.id)
            env = bridge.spec()["env"]
            first = _bridge_request(env[URL_ENV], env[TOKEN_ENV], {"offset": 0, "limit": 1}, "/summaries")
            self.assertEqual(first["total"], 2)
            self.assertEqual(first["nextOffset"], 1)
            second = _bridge_request(env[URL_ENV], env[TOKEN_ENV], {"offset": 1, "limit": 1}, "/summaries")
            self.assertEqual(second["summaries"][0]["result"], "Current records valid")
            self.assertIsNone(second["nextOffset"])
            self.assertNotIn("Secret", json.dumps(second))
            for offset, limit in ((-1, 1), (0, 101), (True, 2)):
                with self.assertRaises(ValueError):
                    bridge.summaries(offset, limit)


if __name__ == "__main__":
    unittest.main()
