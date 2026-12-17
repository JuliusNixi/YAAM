"""Offline protocol fixtures: no provider processes, credentials or network calls.

Wire formats checked against the Claude Agent SDK streaming documentation and
OpenAI's codex/sdk/typescript/src/{events,items}.ts. Grok uses the existing
streaming-json/ACP event contract supported by this application.
"""
import base64
import json
import os
import sys
import tempfile
import time
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote

from engine.media import flatten_media_to_paths, write_output_file
from engine.outputs import result_output
from engine.providers import run_llm_cli
from engine.stream import (
    Transcript, THINK_BEGIN, THINK_END, TOOL_BEGIN, TOOL_END,
    apply_claude_event, apply_codex_event, apply_grok_event,
    attach_generated_media, extract_images, parse_json_line,
    normalize_markdown_images,
)

PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII="
URI = "data:image/png;base64," + PIXEL


def stream(kind, **values):
    return {"type": "stream_event", "event": {"type": kind, **values}}


def message(mid, *content):
    return {"type": "assistant", "message": {"id": mid, "content": list(content)}}


class TranscriptTests(unittest.TestCase):
    def test_thinking_closes_prior_tool_and_markers_have_own_lines(self):
        out = Transcript()
        out.tool("mcp__docs__search", "query")
        out.thinking("Reason")
        out.answer("Answer")
        out.close()
        text = out.text()
        self.assertLess(text.index(TOOL_END), text.index(THINK_BEGIN))
        self.assertIn("Reason\n" + THINK_END, text)
        self.assertEqual(out.answer_text(), "Answer")

    def test_code_markdown_math_are_preserved_in_answer(self):
        body = '# Title\n\n**bold** `a_b`\n```python\nprint("x")\n```\n$$x^2+\\alpha$$\n'
        out = Transcript()
        for chunk in (body[:12], body[12:27], body[27:]):
            out.answer(chunk)
        self.assertEqual(out.text(), body)
        self.assertEqual(out.answer_text(), body)

    def test_tool_details_cannot_break_out_of_their_code_fence(self):
        out = Transcript()
        out.tool("mcp\n>>>bad", '```js\nconsole.log("<<<END_YAAM_TOOL>>>");\n```')
        out.close()
        self.assertIn("````\n```js", out.text())
        self.assertIn('```\n````\n' + TOOL_END, out.text())
        self.assertNotIn("mcp\n", out.text())
        self.assertNotIn("YAAM_TOOL:mcp >>>", out.text())

    def test_tool_inline_detail_can_contain_backticks(self):
        out = Transcript()
        out.tool("Skill", "`testing` arg")
        self.assertIn("`` `testing` arg ``", out.text())

    def test_answers_separated_across_tool_calls(self):
        out = Transcript()
        out.answer("Before")
        out.tool("Skill", "test")
        out.answer("After")
        self.assertEqual(out.answer_text(), "Before\n\nAfter")

    def test_media_dedup_uses_complete_content(self):
        out = Transcript()
        a = "data:image/png;base64," + base64.b64encode(b"A" * 100 + b"x" + b"B" * 100).decode()
        b = "data:image/png;base64," + base64.b64encode(b"A" * 100 + b"y" + b"B" * 100).decode()
        self.assertTrue(out.image(a))
        self.assertFalse(out.image(a))
        self.assertTrue(out.image(b))
        self.assertEqual(out.answer_text().count("![image]"), 2)

    def test_oversized_tool_images_do_not_enter_the_transcript(self):
        huge = "data:image/jpeg;base64," + ("A" * 130000)
        out = Transcript()
        self.assertFalse(out.image(huge))
        self.assertEqual(out.answer_text(), "")
        saved = Transcript()
        self.assertTrue(saved.image(huge, "fox", "/tmp/fox.jpg"))
        self.assertIn("/tmp/fox.jpg", saved.answer_text())
        self.assertIn('![fox](</tmp/fox.jpg>', saved.answer_text())
        self.assertNotIn("base64,", saved.answer_text())
        self.assertNotIn("image: `", saved.answer_text())
        self.assertFalse(saved.image(huge, "fox", "/tmp/fox.jpg"))

    def test_already_rendered_markdown_image_not_duplicated(self):
        out = Transcript()
        out.answer(f"![Generated]({URI})")
        self.assertFalse(out.image(URI))
        self.assertEqual(out.answer_text().count("!["), 1)

    def test_image_markdown_keeps_the_disk_path_as_a_title(self):
        out = Transcript()
        self.assertTrue(out.image(URI, "Delfino", '/tmp/say "hi".png'))
        self.assertEqual(out.answer_text(), f'![Delfino]({URI} "/tmp/say hi.png")\n\n')
        self.assertFalse(out.image(URI, "Again", "/tmp/other.png"))
        self.assertEqual(out.answer_text().count("!["), 1)


class ClaudeFixtures(unittest.TestCase):
    def setUp(self):
        self.out, self.state = Transcript(), {}

    def apply(self, *events):
        for event in events:
            apply_claude_event(self.out, event, self.state)

    def test_partial_thinking_does_not_suppress_text_snapshot(self):
        self.apply(
            stream("message_start", message={"id": "m1"}),
            stream("content_block_delta", index=0, delta={"type": "thinking_delta", "thinking": "Reason"}),
            message("m1", {"type": "thinking", "thinking": "Reason"}, {"type": "text", "text": "Final"}),
            {"type": "result", "result": "Final"},
        )
        self.assertEqual(self.out.answer_text(), "Final")
        self.assertEqual(self.out.text().count("Reason"), 1)

    def test_text_deltas_snapshot_and_result_emit_once(self):
        self.apply(
            stream("message_start", message={"id": "m1"}),
            stream("content_block_start", index=0, content_block={"type": "text", "text": ""}),
            stream("content_block_delta", index=0, delta={"type": "text_delta", "text": "Hello "}),
            stream("content_block_delta", index=0, delta={"type": "text_delta", "text": "world"}),
            message("m1", {"type": "text", "text": "Hello world"}),
            message("m1", {"type": "text", "text": "Hello world"}),
            {"type": "result", "result": "Hello world"},
        )
        self.assertEqual(self.out.answer_text(), "Hello world")

    def test_partial_stream_without_start_reconciles_missing_final_suffix(self):
        self.apply(
            stream("content_block_delta", delta={"type": "text_delta", "text": "Hel"}),
            message("m1", {"type": "text", "text": "Hello"}),
            {"type": "result", "result": "Hello"},
        )
        self.assertEqual(self.out.answer_text(), "Hello")

    def test_next_message_without_deltas_survives_prior_stream(self):
        self.apply(
            stream("message_start", message={"id": "m1"}),
            stream("content_block_delta", index=0, delta={"type": "text_delta", "text": "Checking."}),
            message("m1", {"type": "text", "text": "Checking."}, {"type": "tool_use", "id": "t1", "name": "Skill", "input": {"skill": "pdf"}}),
            {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "Done"}]}},
            message("m2", {"type": "text", "text": "Final answer."}),
            {"type": "result", "result": "Final answer."},
        )
        self.assertEqual(self.out.answer_text(), "Checking.\n\nFinal answer.")
        self.assertIn("YAAM_TOOL:Skill", self.out.text())

    def test_partial_tool_arguments_then_snapshot_only_emit_one_call(self):
        self.apply(
            stream("message_start", message={"id": "m1"}),
            stream("content_block_start", index=0, content_block={"type": "tool_use", "id": "t1", "name": "mcp__docs__search", "input": {}}),
            stream("content_block_delta", index=0, delta={"type": "input_json_delta", "partial_json": '{"query": "hel'}),
            stream("content_block_delta", index=0, delta={"type": "input_json_delta", "partial_json": 'lo"}'}),
            stream("content_block_stop", index=0),
            message("m1", {"type": "tool_use", "id": "t1", "name": "mcp__docs__search", "input": {"query": "hello"}}),
        )
        self.assertEqual(self.out.text().count("YAAM_TOOL:mcp__docs__search"), 1)
        self.assertIn("hello", self.out.text())

    def test_mcp_result_keeps_text_and_image_and_tool_name(self):
        self.apply(
            message("m1", {"type": "tool_use", "id": "t1", "name": "mcp__images__generate_image", "input": {"prompt": "test"}}),
            {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": [
                {"type": "text", "text": "Generated successfully"},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": PIXEL}},
            ]}]}},
        )
        self.assertIn("Generated successfully", self.out.text())
        self.assertIn("Result · mcp__images__generate_image", self.out.text())
        self.assertEqual(self.out.answer_text().count(URI), 1)
        self.assertEqual(self.out.text().count(PIXEL), 1)

    def test_final_result_recovers_absent_assistant_snapshot(self):
        self.apply(
            stream("content_block_delta", delta={"type": "text_delta", "text": "Partial"}),
            {"type": "result", "result": "Partial complete."},
        )
        self.assertEqual(self.out.answer_text(), "Partial complete.")

    def test_parent_subagent_blocks_do_not_suppress_root_snapshot(self):
        self.apply(
            {**stream("message_start", message={"id": "sub"}), "parent_tool_use_id": "agent1"},
            {**stream("content_block_delta", delta={"type": "thinking_delta", "thinking": "Subreason"}), "parent_tool_use_id": "agent1"},
            message("main", {"type": "text", "text": "Main answer"}),
        )
        self.assertEqual(self.out.answer_text(), "Main answer")

    def test_structured_output_and_errors_visible(self):
        self.apply({"type": "result", "structured_output": {"ok": True}})
        self.assertIn('"ok": true', self.out.answer_text())
        self.apply({"type": "result", "is_error": True, "errors": ["No permission"]})
        self.assertIn("No permission", self.out.text())

    def test_error_result_does_not_repeat_a_streamed_oauth_message(self):
        oauth = "Failed to authenticate: OAuth session expired and could not be refreshed"
        self.apply(
            stream("message_start", message={"id": "m1"}),
            stream("content_block_delta", index=0, delta={"type": "text_delta", "text": oauth}),
            message("m1", {"type": "text", "text": oauth}),
            {"type": "result", "is_error": True, "result": oauth},
        )
        self.assertEqual(self.out.text().count(oauth), 1)
        self.assertEqual(self.out.answer_text(), oauth)

    def test_error_event_then_result_is_logged_once(self):
        oauth = "Failed to authenticate: OAuth session expired and could not be refreshed"
        self.apply(
            {"type": "error", "message": oauth},
            {"type": "result", "is_error": True, "result": oauth},
        )
        self.assertEqual(self.out.text().count(oauth), 1)

    def test_streamed_oauth_plus_error_event_and_result_is_shown_once(self):
        oauth = "Failed to authenticate: OAuth session expired and could not be refreshed"
        self.apply(
            stream("message_start", message={"id": "m1"}),
            stream("content_block_delta", index=0, delta={"type": "text_delta", "text": oauth}),
            message("m1", {"type": "text", "text": oauth}),
            {"type": "error", "error": {"type": "authentication_error", "message": oauth}},
            {"type": "result", "is_error": True, "result": oauth},
        )
        self.assertEqual(self.out.text().count(oauth), 1)
        self.assertEqual(self.out.answer_text(), oauth)


class CodexFixtures(unittest.TestCase):
    def setUp(self):
        self.out, self.state = Transcript(), {}

    def item(self, kind, item_type, identity, **fields):
        apply_codex_event(self.out, {"type": kind, "item": {"id": identity, "type": item_type, **fields}}, self.state)

    def test_message_snapshots_and_completion_do_not_duplicate(self):
        self.item("item.started", "agent_message", "a1", text="")
        self.item("item.updated", "agent_message", "a1", text="Hello")
        self.item("item.updated", "agent_message", "a1", text="Hello world")
        self.item("item.completed", "agent_message", "a1", text="Hello world")
        self.item("item.completed", "agent_message", "a1", text="Hello world")
        self.assertEqual(self.out.answer_text(), "Hello world")

    def test_mcp_lifecycle_keeps_mixed_result_once(self):
        fields = {"server": "images", "tool": "generate_image", "arguments": {"prompt": "test"}}
        self.item("item.started", "mcp_tool_call", "t1", **fields)
        self.item("item.updated", "mcp_tool_call", "t1", **fields)
        self.item("item.completed", "mcp_tool_call", "t1", **fields, result={"content": [
            {"type": "text", "text": "Image ready"}, {"type": "image", "mimeType": "image/png", "data": PIXEL},
        ]})
        self.assertEqual(self.out.text().count("YAAM_TOOL:images · generate_image"), 1)
        self.assertIn("Image ready", self.out.text())
        self.assertEqual(self.out.answer_text().count(URI), 1)

    def test_mcp_and_command_failure_details_visible(self):
        self.item("item.completed", "mcp_tool_call", "t1", tool="search", error={"message": "MCP unavailable"}, status="failed")
        self.item("item.completed", "command_execution", "t2", command="false", exit_code=1, aggregated_output="")
        self.assertIn("MCP unavailable", self.out.text())
        self.assertIn("Exit code: 1", self.out.text())
        self.assertEqual(self.out.answer_text(), "")

    def test_mcp_text_and_its_structured_copy_show_once(self):
        result = {"accepted": True, "task": {"id": "task-1", "text": "Verify"}}
        self.item("item.completed", "mcp_tool_call", "t1", server="YAAM_task_chat_sys", tool="create_task",
                  result={"content": [{"type": "text", "text": json.dumps(result)}], "structured_content": result})
        self.assertEqual(self.out.text().count("task-1"), 1)

    def test_item_error_and_structured_tool_output(self):
        self.item("item.completed", "error", "e1", message="Tool schema mismatch")
        self.item("item.completed", "mcp_tool_call", "t1", tool="query", result={"content": [], "structured_content": {"count": 4}})
        self.assertIn("Tool schema mismatch", self.out.text())
        self.assertIn('"count": 4', self.out.text())

    def test_separate_messages_keep_paragraph_boundary(self):
        self.item("item.completed", "agent_message", "a1", text="First")
        self.item("item.completed", "agent_message", "a2", text="Second")
        self.assertEqual(self.out.answer_text(), "First\n\nSecond")


class GrokFixtures(unittest.TestCase):
    def test_generated_image_hint_visible_without_raw_base64_tool_detail(self):
        out = Transcript()
        apply_grok_event(out, {"type": "tool_call_update", "toolName": "image_gen", "rawOutput": {"image_url": URI, "output_hint": "Generated preview"}})
        self.assertIn("Generated preview", out.text())
        self.assertEqual(out.text().count(PIXEL), 1)

    def test_exclamation_at_chunk_boundary_does_not_hold_normal_prose(self):
        out = Transcript()
        apply_grok_event(out, {"type": "text", "data": "Great!"})
        apply_grok_event(out, {"type": "text", "data": " Continue now."})
        self.assertEqual(out.text(), "Great! Continue now.")

    def test_tool_name_and_text_plus_image_survive_updates(self):
        out, state = Transcript(), {}
        for event in (
            {"type": "tool_call", "toolCallId": "t1", "toolName": "image_gen", "rawInput": {"prompt": "test"}},
            {"type": "tool_call_update", "toolCallId": "t1", "status": "completed", "rawOutput": {"content": [
                {"type": "text", "text": "Image ready"}, {"type": "image", "mimeType": "image/png", "data": PIXEL},
            ]}},
        ):
            apply_grok_event(out, event, state=state)
        self.assertIn("YAAM_TOOL:image_gen", out.text())
        self.assertIn("Image ready", out.text())
        self.assertIn("Result · image_gen", out.text())
        self.assertEqual(out.answer_text().count(URI), 1)

    def test_shell_command_shows_once_the_text_the_model_read(self):
        # Grok restates the call, streams partial output, then sends terminal bytes.
        out, state = Transcript(), {}
        call = {"command": "cat kb/secret.md", "description": "Read the secret"}
        final = {"type": "Bash", "output": list(b"\x1b[31mcat: kb/secret.md: Operation not permitted\x1b[0m\n"),
                 "output_for_prompt": "exit: 1\ncat: kb/secret.md: Operation not permitted\n", "exit_code": 1}
        updates = [
            {"sessionUpdate": "tool_call", "toolCallId": "c1", "title": "run_terminal_command", "rawInput": call,
             "_meta": {"x.ai/tool": {"name": "run_terminal_command", "kind": "execute"}}},
            {"sessionUpdate": "tool_call_update", "toolCallId": "c1", "kind": "execute", "rawInput": call,
             "content": [{"type": "content", "content": {"type": "text", "text": "Read the secret"}}]},
            {"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "in_progress",
             "rawOutput": {**final, "exit_code": None}},
            {"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed", "rawOutput": final},
        ]
        for update in updates:
            apply_grok_event(out, {"method": "session/update", "params": {"sessionId": "s", "update": update}}, state=state)
        apply_grok_event(out, {"method": "_x.ai/session/update", "params": {"sessionId": "s", "update": {
            "sessionUpdate": "hook_execution", "event_name": "post_tool_use", "tool_name": "run_terminal_command",
            "runs": [{"name": "global/status", "status": {"status": "success"}}]}}}, state=state)
        text = out.text()
        self.assertEqual(text.count("Result · ") + text.count("Error · "), 1)
        self.assertIn("Error · run_terminal_command", text)
        self.assertIn("cat: kb/secret.md: Operation not permitted\n\nExit code: 1", text)
        self.assertNotIn("\x1b", text)
        self.assertNotIn("\n99\n", text)
        self.assertNotIn("post_tool_use", text)

    def test_shell_bytes_without_the_model_text_are_decoded(self):
        out = Transcript()
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "c2", "toolName": "run_terminal_command",
                               "status": "completed", "rawOutput": {
                                   "type": "Bash", "output": list("\x1b[34mkb\x1b[39;49m\x1b[0m\nnotes.txt\n".encode()),
                                   "exit_code": 0}})
        self.assertIn("Result · run_terminal_command", out.text())
        self.assertIn("kb\nnotes.txt", out.text())
        self.assertNotIn("\x1b", out.text())

    def test_mcp_okay_output_unwraps_nested_content(self):
        out = Transcript()
        apply_grok_event(out, {"type": "MCP", "tool_name": "docs", "output": {"OkayOutput": '{"content":[{"type":"text","text":"Found docs"}]}'}})
        self.assertIn("Found docs", out.text())
        self.assertNotIn("OkayOutput", out.text())

    def test_text_chunks_remain_deltas_even_when_identical(self):
        out = Transcript()
        for chunk in ("ha", "ha"):
            apply_grok_event(out, {"type": "text", "data": chunk})
        self.assertEqual(out.answer_text(), "haha")

    def test_pascal_text_blocks_unwrap_like_plain_messages(self):
        out = Transcript()
        apply_grok_event(out, {"type": "Text", "text": "Subagent started in background."})
        apply_grok_event(out, {"type": "text", "data": {"type": "Text", "text": " All tests passed."}})
        self.assertEqual(out.answer_text(), "Subagent started in background. All tests passed.")
        self.assertNotIn('"type"', out.text())


class GrokImageFixtures(unittest.TestCase):
    def session(self, root, thread="current-session"):
        project = root / "project"
        project.mkdir(exist_ok=True)
        home = root / "grok"
        session = home / "sessions" / quote(str(project.resolve()), safe="") / thread
        (session / "images").mkdir(parents=True, exist_ok=True)
        image = session / "images" / "1.jpg"
        image.write_bytes(base64.b64decode(PIXEL))
        return project, home, session, image

    def test_image_gen_literal_encoded_session_path_and_relative_final_show_once(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            project, home, session, image = self.session(root)
            self.session(root, "unrelated-session")
            (project / "images").mkdir()
            (project / "images" / "1.jpg").write_bytes(b"wrong project-local image")
            expected = "data:image/jpeg;base64," + PIXEL
            payloads = [
                str(image) + '\n' + json.dumps({"type": "ImageGen", "filename": "1.jpg", "session_folder": "images"}),
                {"type": "ImageGen", "path": str(image), "filename": "1.jpg", "session_folder": "images"},
            ]
            for payload in payloads:
                with self.subTest(payload=type(payload).__name__):
                    out, state = Transcript(), {}
                    env = {"GROK_HOME": str(home)}
                    apply_grok_event(out, {"type": "tool_call", "toolCallId": "image-call", "title": "image_gen", "rawInput": {"prompt": "Happy dolphin"}}, cwd=project, extra_env=env, state=state)
                    apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "image-call", "status": "completed", "rawOutput": payload}, cwd=project, extra_env=env, state=state)
                    for piece in ("Ecco: ![Delfino", " felice](images/", "1.jpg)"):
                        apply_grok_event(out, {"type": "text", "data": piece}, cwd=project, extra_env=env, state=state)
                    out.close()
                    self.assertEqual(state["thread_id"], session.name)
                    self.assertEqual(out.answer_text().count(expected), 1)
                    self.assertEqual(out.answer_text().count("!["), 1)
                    self.assertIn(f' "{image.resolve()}"', out.answer_text())
                    self.assertNotIn("](images/1.jpg)", out.answer_text())
                    self.assertNotIn(str(project / "images" / "images"), state.get("media_roots", []))

    def test_acp_session_updates_resolve_typed_imagegen_without_absolute_path(self):
        with tempfile.TemporaryDirectory() as folder:
            project, home, session, _ = self.session(Path(folder))
            out, state = Transcript(), {}
            updates = [
                {"sessionUpdate": "tool_call_update", "toolCallId": "image-call", "title": "Generating a picture", "_meta": {"x.ai/tool": {"name": "image_gen"}},
                 "rawOutput": {"type": "ImageGen", "filename": "1.jpg", "session_folder": "images"}},
                {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "![Delfino felice](images/1.jpg)"}},
            ]
            for update in updates:
                apply_grok_event(out, {"method": "session/update", "params": {"sessionId": session.name, "update": update}}, cwd=project, extra_env={"GROK_HOME": str(home)}, state=state)
            self.assertEqual(state["thread_id"], session.name)
            self.assertEqual(out.answer_text().count("data:image/jpeg;base64," + PIXEL), 1)
            self.assertIn(f' "{(session / "images" / "1.jpg").resolve()}"', out.answer_text())
            self.assertNotIn("](images/1.jpg)", out.answer_text())

    def test_missing_session_never_searches_neighbor_sessions_or_another_project(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            project, home, _, _ = self.session(root)
            _, _, _, other = self.session(root, "unrelated-session")
            out, state = Transcript(), {}
            apply_grok_event(out, {"type": "ImageGen", "filename": "1.jpg", "session_folder": "images"}, cwd=project, extra_env={"GROK_HOME": str(home)}, state=state)
            self.assertEqual(out.answer_text(), "")
            self.assertNotIn("thread_id", state)
            different_project = root / "different-project"
            different_project.mkdir()
            apply_grok_event(out, {"type": "ImageGen", "path": str(other)}, cwd=different_project, extra_env={"GROK_HOME": str(home)}, state=state)
            self.assertNotIn("thread_id", state)
            before = out.answer_text()
            apply_grok_event(out, {"type": "text", "data": "![unknown](images/1.jpg)"}, cwd=different_project, extra_env={"GROK_HOME": str(home)}, state=state)
            self.assertEqual(out.answer_text()[len(before):], "![unknown](images/1.jpg)")

    def test_recovery_helper_uses_exact_session_and_leaves_tool_fences_literal(self):
        with tempfile.TemporaryDirectory() as folder:
            project, _, session, image = self.session(Path(folder))
            fenced = f"<<<YAAM_TOOL:Result · image_gen>>>\n```\n{image}\n![literal](images/1.jpg)\n```\n<<<END_YAAM_TOOL>>>\n\n"
            source = fenced + "Ecco ![Delfino felice](images/1.jpg). `![literal](images/1.jpg)`"
            result = normalize_markdown_images(source, cwd=project, extra_roots=[session])
            expected = f'![Delfino felice](data:image/jpeg;base64,{PIXEL} "{image.resolve()}")'
            self.assertEqual(result, source.replace("![Delfino felice](images/1.jpg)", expected))
            self.assertEqual(normalize_markdown_images(result, cwd=project, extra_roots=[session]), result)


class MediaFixtures(unittest.TestCase):
    def test_literal_percent_names_win_and_file_urls_decode_only_once(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            literal = root / "literal%20folder" / "image.png"
            decoded = root / "literal folder" / "image.png"
            for image, data in ((literal, base64.b64decode(PIXEL)), (decoded, b"different image")):
                image.parent.mkdir()
                image.write_bytes(data)
            for reference in (str(literal), literal.as_uri()):
                self.assertEqual(extract_images({"type": "image", "path": reference}, cwd=root), [URI])
                source = f"![Generated]({reference})"
                written = write_output_file(root / "result", source, base_dir=root)
                self.assertEqual(written[0].read_bytes(), literal.read_bytes())
                self.assertEqual(flatten_media_to_paths(source, root), str(literal.resolve()))
            encoded = root / "%2Fproject" / "image.png"
            alternate = root / "project" / "image.png"
            alternate.parent.mkdir()
            alternate.write_bytes(base64.b64decode(PIXEL))
            self.assertEqual(extract_images({"type": "image", "path": str(encoded)}, cwd=root), [])
            encoded.parent.mkdir()
            encoded.write_bytes(base64.b64decode(PIXEL))
            self.assertEqual(extract_images({"type": "image", "path": str(encoded)}, cwd=root), [URI])
            self.assertEqual(extract_images({"type": "image", "path": encoded.as_uri()}, cwd=root), [URI])

    def test_local_markdown_is_normalized_at_every_possible_stream_split(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "images").mkdir()
            path = root / "images" / "my image (1).png"
            path.write_bytes(base64.b64decode(PIXEL))
            source = "Here: ![Generated](<images/my image (1).png>) done."
            for cut in range(1, len(source)):
                with self.subTest(cut=cut):
                    out, state = Transcript(), {}
                    for chunk in (source[:cut], source[cut:]):
                        apply_claude_event(out, stream("content_block_delta", delta={"type": "text_delta", "text": chunk}), state, cwd=root)
                    apply_claude_event(out, message("m1", {"type": "text", "text": source}), state, cwd=root)
                    out.close()
                    expected = f'Here: ![Generated]({URI} "{path.resolve()}") done.'
                    self.assertEqual(out.text(), expected)
                    self.assertEqual(out.answer_text(), expected)

    def test_streamed_local_markdown_inside_code_or_math_stays_literal(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            path = root / "image.png"
            path.write_bytes(base64.b64decode(PIXEL))
            for source in ("```md\n![x](image.png)\n```", "`![x](image.png)`", r"\[![x](image.png)\]", r"\![x](image.png)"):
                with self.subTest(source=source):
                    out, state = Transcript(), {}
                    for chunk in source:
                        apply_claude_event(out, stream("content_block_delta", delta={"type": "text_delta", "text": chunk}), state, cwd=root)
                    out.close()
                    self.assertEqual(out.text(), source)

    def test_codex_complete_local_markdown_normalizes_without_generation_tool(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            path = root / "image.png"
            path.write_bytes(base64.b64decode(PIXEL))
            out = Transcript()
            apply_codex_event(out, {"type": "item.completed", "item": {"id": "a1", "type": "agent_message", "text": f"![x]({path})"}}, {}, cwd=root)
            self.assertEqual(out.text(), f'![x]({URI} "{path.resolve()}")')

    def test_base64_url_blocks_embedded_resources_and_short_valid_images(self):
        gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
        fixtures = [
            ({"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": PIXEL}}, URI),
            ({"b64_json": PIXEL}, URI),
            ({"type": "image_generation_call", "result": PIXEL}, URI),
            ({"type": "resource", "resource": {"mimeType": "image/png", "blob": PIXEL}}, URI),
            ({"type": "image_url", "image_url": {"url": "https://example.test/asset?id=1"}}, "https://example.test/asset?id=1"),
            ({"type": "image", "mimeType": "image/gif", "data": gif}, "data:image/gif;base64," + gif),
        ]
        for payload, expected in fixtures:
            with self.subTest(payload=payload):
                self.assertEqual(extract_images(payload), [expected])
        self.assertEqual(extract_images({"type": "image", "data": "not_base64"}), [])

    def test_file_uri_and_spaces_parentheses_survive_materialization(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            path = root / "image (one).png"
            path.write_bytes(base64.b64decode(PIXEL))
            self.assertEqual(extract_images({"type": "image", "path": path.as_uri()}, cwd=root), [URI])
            out = Transcript()
            out.image(str(path))
            self.assertIn("image%20%28one%29.png", out.answer_text())
            written = write_output_file(root / "result", out.answer_text(), base_dir=root)
            self.assertEqual(len(written), 1)
            self.assertEqual(written[0].read_bytes(), path.read_bytes())

    def test_missing_absolute_image_never_resolves_an_unrelated_same_name(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "images").mkdir()
            (root / "images" / "image.png").write_bytes(base64.b64decode(PIXEL))
            missing = root / "missing" / "image.png"
            self.assertEqual(extract_images({"type": "image", "path": str(missing)}, cwd=root), [])

    def test_code_math_paths_are_not_materialized_or_attached(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            path = root / "image.png"
            path.write_bytes(base64.b64decode(PIXEL))
            source = f'```md\n![example]({path})\n```\n\n`{path}`\n\n\\[{path}\\]\n'
            written = write_output_file(root / "code.md", source, base_dir=root)
            self.assertEqual(len(written), 1)
            self.assertEqual(written[0].read_text(), source)
            self.assertEqual(flatten_media_to_paths(source, root), source)
            self.assertEqual(extract_images(source, cwd=root), [])

    def test_markdown_media_in_answer_is_not_attached_twice(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "image.png"
            path.write_bytes(base64.b64decode(PIXEL))
            out = Transcript()
            out.answer(f"![Generated]({path})")
            attach_generated_media(out, cwd=folder, state={})
            self.assertEqual(out.answer_text().count("!["), 1)

    def test_generated_media_only_current_thread_and_request(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            codex_home = root / "codex"
            current = codex_home / "generated_images" / "current"
            other = codex_home / "generated_images" / "other"
            current.mkdir(parents=True)
            other.mkdir(parents=True)
            for target, timestamp, data in ((current / "old.png", 10, b"old"), (current / "new.png", 30, b"new"), (other / "other.png", 30, b"other")):
                target.write_bytes(data)
                os.utime(target, (timestamp, timestamp))
            out = Transcript()
            state = {"thread_id": "current", "since": 20, "generated_media": True}
            attach_generated_media(out, cwd=root, extra_env={"CODEX_HOME": str(codex_home)}, state=state)
            self.assertEqual(len(out._image_files), 1)
            self.assertEqual(out._image_files, {str((current / "new.png").resolve())})
            self.assertEqual(attach_generated_media(out, cwd=root, extra_env={"CODEX_HOME": str(codex_home)}, state=state), 0)

    def test_codex_image_saved_without_json_image_event_is_attached(self):
        # Regression: exec emitted thread.started, the imagegen skill read and
        # "Ecco il delfino felice!", but no image event or image URI. The built-in
        # tool still saved the PNG under generated_images/<this thread>.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            codex_home = root / "codex"
            current = codex_home / "generated_images" / "current-thread"
            other = codex_home / "generated_images" / "other-thread"
            project = root / "project"
            for directory in (current, other, project / "images"):
                directory.mkdir(parents=True)
            targets = (
                (current / "exec-generated.png", 30),
                (current / "previous.png", 10),
                (current / "future.png", time.time() + 1000),
                (other / "unrelated.png", 30),
                (project / "images" / "unrelated.png", 30),
            )
            for target, timestamp in targets:
                target.write_bytes(base64.b64decode(PIXEL))
                os.utime(target, (timestamp, timestamp))
            (current / "linked.png").symlink_to(other / "unrelated.png")
            chunks = []
            out, state = Transcript(writer=chunks.append), {"since": 20}
            env = {"CODEX_HOME": str(codex_home)}
            events = [
                {"type": "thread.started", "thread_id": "current-thread"},
                {"type": "item.completed", "item": {
                    "id": "skill", "type": "command_execution", "status": "completed", "exit_code": 0,
                    "command": "cat /skills/imagegen/SKILL.md", "aggregated_output": "Use the built-in image_gen tool.",
                }},
                {"type": "item.completed", "item": {"id": "answer", "type": "agent_message", "text": "Ecco il delfino felice!"}},
                {"type": "turn.completed", "usage": {}},
            ]
            for event in events:
                apply_codex_event(out, event, state, cwd=project, extra_env=env)
            self.assertFalse(state.get("generated_media"))
            self.assertEqual(attach_generated_media(out, cwd=project, extra_env=env, state=state), 1)
            saved = (current / "exec-generated.png").resolve()
            self.assertEqual(out._image_files, {str(saved)})
            self.assertIn(URI, out.answer_text())
            self.assertIn(f' "{saved}"', out.answer_text())
            self.assertIn(URI, "".join(chunks))
            self.assertEqual(attach_generated_media(out, cwd=project, extra_env=env, state=state), 0)

    def test_codex_cli_completion_delivers_hidden_image_to_shared_output(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            binary = root / "fake-codex"
            binary.write_text(f"#!{sys.executable}\n" + """
import base64, json, os, sys
from pathlib import Path
if sys.argv[1:]==['debug','models']:
 print(json.dumps({'models':[{'slug':'fixture','multi_agent_version':'v2'}]}))
 raise SystemExit(0)
for line in sys.stdin:
 event=json.loads(line)
 method=event.get('method')
 result={}
 if method=='thread/start':result={'thread':{'id':'fixture-thread'}}
 if 'id' in event:print(json.dumps({'id':event['id'],'result':result}),flush=True)
 if method=='turn/start':
  assert 'delfino' in json.dumps(event['params']['input'])
  target = Path(os.environ['CODEX_HOME']) / 'generated_images' / 'fixture-thread' / 'exec-generated.png'
  target.parent.mkdir(parents=True)
  target.write_bytes(base64.b64decode('""" + PIXEL + """'))
  print(json.dumps({'method':'item/completed','params':{'threadId':'fixture-thread','item':{'id':'answer','type':'agentMessage','text':'Ecco il delfino felice!'}}}),flush=True)
  print(json.dumps({'method':'turn/completed','params':{'threadId':'fixture-thread','turn':{'status':'completed'}}}),flush=True)
""", encoding="utf-8")
            binary.chmod(0o700)
            chunks = []
            with patch("engine.providers.resolve_binary", return_value=str(binary)), \
                    patch("engine.mcp_inject.llm_mcp", return_value=nullcontext(([], {"CODEX_HOME": str(root / "codex")}))), \
                    patch("engine.stream._flush_write", side_effect=chunks.append):
                result = run_llm_cli("openai", "fixture", "", "Un delfino felice", root, timeout_ms=5000)
            self.assertEqual(result["code"], 0, result["stderr"])
            self.assertIn(URI, result["output"])
            self.assertIn(URI, result["stdout"])
            self.assertEqual("".join(chunks), result["stdout"])
            self.assertEqual(result_output({"type": "llm"}, result), result["output"])

    def test_codex_image_fallback_needs_its_own_thread_and_start_time(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            image_dir = root / "generated_images" / "current"
            image_dir.mkdir(parents=True)
            (image_dir / "generated.png").write_bytes(base64.b64decode(PIXEL))
            for state in ({"since": 20}, {"thread_id": "current", "since": 20}, {"codex_thread_id": "current"}):
                with self.subTest(state=state):
                    out = Transcript()
                    self.assertEqual(attach_generated_media(out, extra_env={"CODEX_HOME": str(root)}, state=state), 0)
                    self.assertEqual(out.answer_text(), "")

    def test_codex_image_fallback_does_not_follow_thread_directory_links(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "generated_images").mkdir()
            unrelated = root / "unrelated"
            unrelated.mkdir()
            (unrelated / "generated.png").write_bytes(base64.b64decode(PIXEL))
            (root / "generated_images" / "linked").symlink_to(unrelated, target_is_directory=True)
            for identity in ("linked", "../unrelated", str(unrelated)):
                with self.subTest(identity=identity):
                    self.assertEqual(attach_generated_media(Transcript(), extra_env={"CODEX_HOME": str(root)}, state={"since": 20, "codex_thread_id": identity}), 0)

    def test_grok_explicit_nested_generation_folder_scanned_after_request_start(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            images = root / "session" / "images"
            images.mkdir(parents=True)
            path = images / "generated.png"
            path.write_bytes(base64.b64decode(PIXEL))
            os.utime(path, (30, 30))
            out = Transcript()
            event = {"type": "tool_call_update", "toolName": "image_gen", "rawOutput": {"output": {"session_folder": str(images.parent)}}}
            apply_grok_event(out, event, cwd=root, state={"since": 20})
            self.assertEqual(out.answer_text().count(URI), 1)

    def test_no_media_scan_without_timestamp_and_generation_signal(self):
        for state in ({}, {"since": 20}, {"generated_media": True}):
            with self.subTest(state=state), patch("engine.stream._provider_image_dirs") as scan:
                attach_generated_media(Transcript(), state=state)
                scan.assert_not_called()

    def test_workflow_empty_answer_is_authoritative(self):
        raw = "<<<YAAM_TOOL:Skill>>>\nTool only\n<<<END_YAAM_TOOL>>>"
        self.assertEqual(result_output({"type": "llm"}, {"output": "", "stdout": raw}), "")
        code = "```\n<<<YAAM_THINK>>>literal<<<END_YAAM_THINK>>>\n```"
        self.assertEqual(result_output({"type": "llm"}, {"output": code, "stdout": code}), code)

    def test_workflow_legacy_folds_do_not_eat_literal_code_or_partial_tool(self):
        code = "```txt\n<<<YAAM_THINK>>>literal<<<END_YAAM_THINK>>>\n```"
        raw = code + "\n\n<<<YAAM_TOOL:Skill>>>\n````\n<<<END_YAAM_TOOL>>>\n````\n<<<END_YAAM_TOOL>>>\nAnswer"
        self.assertEqual(result_output({"type": "llm"}, {"stdout": raw}), code + "\n\nAnswer")
        raw = "Answer\n\n<<<YAAM_TOOL:Skill>>>\nStill running"
        self.assertEqual(result_output({"type": "llm"}, {"stdout": raw}), "Answer")

    def test_jsonl_unescapes_newline_inside_tool_result(self):
        event = parse_json_line('{"type":"MCP","output":"line 1\\nline 2"}\n')
        self.assertEqual(event["output"], "line 1\nline 2")
        self.assertIsNone(parse_json_line("{bad json"))
        self.assertIsNone(parse_json_line("[]"))


if __name__ == "__main__":
    unittest.main()
