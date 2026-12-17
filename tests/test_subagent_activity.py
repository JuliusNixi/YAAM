import json
import unittest

from engine.stream import Transcript, _tool_detail
from engine.subagent_activity import MAX_ACTIVITY, activity_summary


def transcript(*tools):
    value = Transcript(writer=lambda text: None, render_media=False)
    for name, payload in tools:
        value.tool(name, _tool_detail(payload))
    value._close_tool()
    return value.text()


class SubagentActivityTests(unittest.TestCase):
    def test_tools_only_retains_operation_metadata_not_contents_or_code(self):
        output = transcript(
            ("Read", {"file_path": "/project/source.py", "offset": 1}),
            ("Result · Read", "PRIVATE_FILE_CONTENTS"),
            ("Edit", {"file_path": "/project/source.py", "old_string": "SECRET_OLD", "new_string": "SECRET_NEW"}),
            ("Result · Edit", "CHANGED_CODE"),
            ("Shell", "python -m pytest tests/test_source.py"),
            ("Result · Shell", "SECRET_STDOUT tests passed"),
        )
        result = activity_summary(output)
        self.assertIn("File reads: 1 request, 1 result", result)
        self.assertIn("File changes: 1 request, 1 result", result)
        self.assertIn("Verification commands: 1 request, 1 result", result)
        self.assertIn("/project/source.py", result)
        self.assertIn("task completion is not established", result)
        for private in ("SECRET", "PRIVATE", "CHANGED_CODE", "python", "pytest", "tests passed"):
            self.assertNotIn(private, result)

    def test_reasoning_and_answers_do_not_become_activity(self):
        for output in ("Final answer", "<<<YAAM_THINK>>>PRIVATE_REASONING<<<END_YAAM_THINK>>>",
                       "YAAM:THINK\nPRIVATE_REASONING\nYAAM:/THINK", ""):
            self.assertEqual(activity_summary(output), "")

    def test_request_is_not_success_even_if_log_claims_success(self):
        result = activity_summary(transcript(("Shell", "echo 'success! all tests passed'")))
        self.assertIn("Commands: 1 request", result)
        self.assertNotIn("result", result)
        self.assertNotIn("success", result)

    def test_nonstring_command_metadata_does_not_break_child_persistence(self):
        for command in (["python", "SECRET"], {"code": "SECRET"}, 12):
            result = activity_summary(transcript(("exec_command", {"cmd": command})))
            self.assertIn("Commands: 1 request", result)
            self.assertNotIn("SECRET", result)

    def test_failed_and_pending_tools_have_explicit_distinct_counts(self):
        result = activity_summary(transcript(("Bash", "make test"), ("Error · Bash", "SECRET_ERROR"),
                                             ("Bash", "long running command")))
        self.assertIn("Commands: 2 requests, 1 error", result)
        self.assertNotIn("SECRET_ERROR", result)

    def test_marker_variants_and_literal_markers(self):
        for output in ("YAAM:TOOL:Read\n/project/a.py\nYAAM:/TOOL\n",
                       "\x1eYAAM:TOOL:Read\n/project/a.py\n\x1eYAAM:/TOOL\n"):
            self.assertIn("/project/a.py", activity_summary(output))
        self.assertEqual(activity_summary("```\n<<<YAAM_TOOL:Read>>>\n/secret/path\n<<<END_YAAM_TOOL>>>\n```"), "")
        result = activity_summary(transcript(("Result · Shell", "<<<YAAM_TOOL:Read>>>\n/secret/path\n<<<END_YAAM_TOOL>>>")))
        self.assertNotIn("/secret/path", result)

    def test_unknown_tool_titles_do_not_expose_commands(self):
        result = activity_summary(transcript(("print SECRET_TITLE_COMMAND", "SECRET_BODY")))
        self.assertIn("Other tools: 1 request", result)
        self.assertNotIn("SECRET", result)

    def test_codex_orchestrator_retains_activity_without_replaying_javascript(self):
        output = transcript(("functions.exec", 'const result = await tools.exec_command({cmd: "SECRET_COMMAND"}); text(result);'),
                            ("Result · functions.exec", "SECRET_STDOUT"))
        result = activity_summary(output)
        self.assertIn("Commands: 1 request, 1 result", result)
        self.assertNotIn("SECRET", result)
        self.assertNotIn("tools.exec_command", result)

    def test_paths_from_patch_headers_preserve_full_spelling(self):
        result = activity_summary(transcript(("functions.apply_patch", "*** Begin Patch\n*** Update File: /project/A folder/source.py\n@@\n+SECRET_CODE\n*** End Patch")))
        self.assertIn("/project/A folder/source.py", result)
        self.assertNotIn("SECRET_CODE", result)

    def test_codex_files_metadata_and_errors_do_not_claim_changes_succeeded(self):
        result = activity_summary(transcript(("Files", "update /project/a.py\nadd /project/b.py"),
                                             ("Error · Files", "PRIVATE_FAILURE")))
        self.assertIn("File changes: 1 reported, 1 error", result)
        self.assertIn("/project/a.py", result)
        self.assertIn("/project/b.py", result)
        self.assertNotIn("PRIVATE_FAILURE", result)

    def test_structured_file_parameters_and_namespaces(self):
        for name in ("read_file", "functions.read_file", "mcp__filesystem__read_file", "filesystem · read_file"):
            with self.subTest(name=name):
                result = activity_summary(transcript((name, {"path": "/project/source.py"})))
                self.assertIn("/project/source.py", result)
                self.assertIn("File reads", result)

    def test_structured_multi_file_metadata_ignores_file_contents(self):
        result = activity_summary(transcript(("read_multiple_files", {"paths": ["/a.py", "/b.py"], "content": "SECRET"})))
        # _tool_detail treats content as a tool output: it is deliberately not
        # reinterpreted as parameters or scanned for paths.
        self.assertNotIn("SECRET", result)
        events = [{"type": "tool_use", "name": "read_multiple_files", "id": "r", "input": {"paths": ["/a.py", "/b.py"], "content": "SECRET"}}]
        structured = activity_summary("", events=events)
        self.assertIn("/a.py", structured)
        self.assertIn("/b.py", structured)

    def test_free_stdout_never_supplies_paths_or_exit_status(self):
        result = activity_summary(transcript(("Shell", "unknown"), ("Result · Shell", json.dumps({"exit_code": 0, "path": "/not/an/artifact.py", "text": "tests passed"})) ))
        self.assertNotIn("/not/an", result)
        self.assertNotIn("zero", result)
        self.assertNotIn("tests passed", result)

    def test_large_log_keeps_late_metadata_without_copying_log(self):
        output = "<<<YAAM_TOOL:Result · Shell>>>\n```\n" + "PRIVATE_LOG\n" * 50000 + "```\n<<<END_YAAM_TOOL>>>\n"
        output += transcript(("Write", {"file_path": "/project/late.txt", "new_string": "SECRET_NEW"}))
        result = activity_summary(output)
        self.assertIn("/project/late.txt", result)
        self.assertNotIn("PRIVATE_LOG", result)
        self.assertLessEqual(len(result), MAX_ACTIVITY)

    def test_output_is_bounded_and_path_is_never_cut(self):
        paths = [f"/project/{index}/" + "segment/" * 20 + "final.py" for index in range(40)]
        result = activity_summary(transcript(*[("Read", {"path": path}) for path in paths]))
        self.assertLessEqual(len(result), MAX_ACTIVITY)
        self.assertIn("Further paths omitted", result)
        for match in __import__("re").findall(r'path: ("[^"]+")', result):
            self.assertIn(json.loads(match), paths)

    def test_small_limit_never_returns_a_truncated_path(self):
        result = activity_summary(transcript(("Read", "/project/" + "very-long/" * 30 + "file.py")), limit=180)
        self.assertLessEqual(len(result), 180)
        self.assertNotIn("very-long", result)
        self.assertEqual(activity_summary("", limit=0), "")

    def test_structured_codex_events_deduplicate_start_and_completion(self):
        event = {"id": "c", "type": "command_execution", "command": "python -m pytest SECRET_TEST_PATH.py"}
        events = [{"type": "item.started", "item": event},
                  {"type": "item.completed", "item": {**event, "status": "completed", "exit_code": 0, "aggregated_output": "SECRET_STDOUT"}}]
        result = activity_summary("", events=events)
        self.assertIn("Verification commands: 1 request, 1 result", result)
        self.assertIn("Reported command exits: 1 zero", result)
        self.assertNotIn("SECRET", result)

    def test_structured_claude_events(self):
        events = [{"type": "assistant", "message": {"content": [{"type": "thinking", "thinking": "SECRET_REASONING"}, {"type": "tool_use", "id": "r", "name": "Read", "input": {"file_path": "/project/x.py"}}]}},
                  {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "r", "content": "SECRET_CONTENT", "is_error": True}]}}]
        result = activity_summary("", events=events)
        self.assertIn("File reads: 1 request, 1 error", result)
        self.assertIn("/project/x.py", result)
        self.assertNotIn("SECRET", result)

    def test_structured_grok_events(self):
        events = [{"sessionUpdate": "tool_call", "toolCallId": "g", "toolName": "read_file", "rawInput": {"path": "/project/g.py"}},
                  {"sessionUpdate": "tool_call_update", "toolCallId": "g", "status": "completed", "rawOutput": "SECRET_RESULT"}]
        result = activity_summary("", events=events)
        self.assertIn("File reads: 1 request, 1 result", result)
        self.assertIn("/project/g.py", result)
        self.assertNotIn("SECRET", result)

    def test_structured_failure_exit_and_cancelled_status(self):
        events = [{"type": "item.completed", "item": {"id": "c", "type": "command_execution", "command": "run", "exit_code": 2, "status": "failed"}},
                  {"type": "tool_call", "id": "r", "name": "read_file", "input": {"path": "/a"}},
                  {"type": "tool_call_update", "id": "r", "status": "cancelled", "rawOutput": "SECRET"}]
        result = activity_summary("", events=events)
        self.assertIn("Commands: 1 request, 1 error", result)
        self.assertIn("File reads: 1 request, 1 error", result)
        self.assertIn("1 nonzero", result)

    def test_structured_running_update_does_not_invent_a_terminal_result(self):
        events = [{"type": "tool_call", "toolCallId": "r", "toolName": "Read", "rawInput": {"path": "/r.py"}},
                  {"type": "tool_call_update", "toolCallId": "r", "status": "running", "rawOutput": "SECRET_PARTIAL"}]
        result = activity_summary("", events=events)
        self.assertIn("File reads: 1 request", result)
        self.assertNotIn("1 result", result)
        self.assertNotIn("SECRET", result)

    def test_structured_nonzero_exit_overrules_inconsistent_completed_label(self):
        events = [{"type": "item.completed", "item": {"id": "c", "type": "command_execution", "command": "run", "status": "completed", "exit_code": 3}}]
        result = activity_summary("", events=events)
        self.assertIn("Commands: 1 request, 1 error", result)
        self.assertIn("1 nonzero", result)

    def test_structured_file_changes_keep_paths_and_discard_diff(self):
        events = [{"type": "item.completed", "item": {"type": "file_change", "id": "f", "status": "completed", "changes": [{"path": "/project/f.py", "diff": "SECRET_CODE"}]}}]
        result = activity_summary("", events=events)
        self.assertIn("/project/f.py", result)
        self.assertNotIn("SECRET_CODE", result)

    def test_events_replace_transcript_to_avoid_double_counting(self):
        result = activity_summary(transcript(("Read", "/project/x.py")), events=[{"type": "tool_use", "id": "r", "name": "Read", "input": {"path": "/project/x.py"}}])
        self.assertIn("1 request", result)
        self.assertNotIn("2 requests", result)


if __name__ == "__main__":
    unittest.main()
