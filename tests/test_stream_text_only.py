"""Offline safeguards for summary transcripts; ordinary rendering stays enabled."""
import unittest
from contextlib import ExitStack
from unittest.mock import patch

from engine.stream import (
    Transcript, _emit_chat_previews, _emit_payload_media, _tool_result,
    apply_claude_event, apply_codex_event, apply_grok_event, attach_generated_media,
)


class TextOnlyTranscriptTests(unittest.TestCase):
    def test_plain_summary_does_not_materialize_local_images_or_scan_generated_files(self):
        out = Transcript(render_media=False)
        out.media_context = {"cwd": "/offline/project"}
        pieces = ["Summary with ![", "literal](images/dolphin.png)", " and **Markdown**."]
        with ExitStack() as stack:
            guarded = [stack.enter_context(patch("engine.stream." + name, side_effect=AssertionError(name)))
                       for name in ("_resolve_image", "_resolve_image_src", "extract_images", "extract_files", "_provider_image_dirs", "_codex_image_dir")]
            for piece in pieces:
                out.answer(piece)
            self.assertFalse(out.image("/offline/project/dolphin.png"))
            self.assertFalse(out.file("/offline/project/report.pdf"))
            _emit_payload_media(out, {"type": "image", "path": "images/dolphin.png"}, {})
            self.assertEqual(attach_generated_media(out, state={"since": 1, "generated_media": True}), 0)
            for operation in guarded:
                operation.assert_not_called()
        out.close()
        self.assertEqual(out.answer_text(), "".join(pieces))

    def test_generic_and_preview_tool_results_skip_all_media_extraction(self):
        for name in ("Tool", "mcp__YAAM_chat__show_html", "mcp__YAAM_chat__show_file",
                     "mcp__YAAM_help_studying_docs__YAAM_help_studying_docs"):
            with self.subTest(name=name), ExitStack() as stack:
                guarded = [stack.enter_context(patch("engine.stream." + operation, side_effect=AssertionError(operation)))
                           for operation in ("extract_images", "extract_files", "_chat_previews")]
                out = Transcript(render_media=False)
                _tool_result(out, {}, "result-1", name, {"content": [{"type": "text", "text": "Tool status"}]}, {"cwd": "/offline/project"})
                self.assertIn("Tool status", out.text())
                self.assertEqual(out.answer_text(), "")
                for operation in guarded:
                    operation.assert_not_called()

    def test_validated_previews_cannot_bypass_the_transcript_media_switch(self):
        out, state = Transcript(render_media=False), {}
        _emit_chat_previews(out, state, [("/offline/project/chart.html", "html"), ("/offline/project/report.pdf", "file")])
        self.assertEqual(out.answer_text(), "")
        self.assertEqual(out.text(), "")
        self.assertEqual(state, {})
        self.assertEqual(out._image_files, set())

    def test_grok_media_events_do_not_discover_sessions_or_extract_files(self):
        events = [
            {"type": "image_generation", "session_id": "offline-thread", "path": "images/dolphin.png"},
            {"type": "MCP", "tool_name": "generate_image", "id": "mcp", "content": "Image result"},
            {"type": "tool_call_update", "toolName": "generate_image", "toolCallId": "image-tool", "rawOutput": "Image result"},
        ]
        for event in events:
            with self.subTest(event=event["type"]), ExitStack() as stack:
                guarded = [stack.enter_context(patch("engine.stream." + name, side_effect=AssertionError(name)))
                           for name in ("_remember_grok_image_session", "_grok_media_kwargs", "extract_images", "extract_files", "_chat_previews")]
                out = Transcript(render_media=False)
                apply_grok_event(out, event, cwd="/offline/project", state={})
                apply_grok_event(out, {"type": "text", "data": "Final text summary."}, cwd="/offline/project", state={})
                self.assertEqual(out.answer_text(), "Final text summary.")
                for operation in guarded:
                    operation.assert_not_called()

    def test_claude_and_codex_tool_events_keep_text_without_extracting_media(self):
        events = [
            (apply_claude_event, {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "tool", "content": "Tool status"}]}}),
            (apply_codex_event, {"type": "item.completed", "item": {"type": "mcp_tool_call", "id": "tool", "tool": "fetch", "result": {"content": [{"type": "text", "text": "Tool status"}]}}}),
        ]
        for apply, event in events:
            with self.subTest(provider=apply.__name__), ExitStack() as stack:
                guarded = [stack.enter_context(patch("engine.stream." + name, side_effect=AssertionError(name)))
                           for name in ("extract_images", "extract_files", "_chat_previews")]
                out = Transcript(render_media=False)
                apply(out, event, {}, cwd="/offline/project")
                self.assertIn("Tool status", out.text())
                self.assertEqual(out.answer_text(), "")
                for operation in guarded:
                    operation.assert_not_called()

    def test_default_transcripts_still_extract_media_and_emit_validated_previews(self):
        out = Transcript()
        self.assertTrue(out.render_media)
        with patch("engine.stream._resolved_images_from_payload", return_value=[("https://example.invalid/dolphin.png", None)]) as images, \
                patch("engine.stream.extract_files", return_value=[("https://example.invalid/report.pdf", "Report")]) as files:
            _tool_result(out, {}, "tool", "Tool", "Completed", {})
            images.assert_called_once()
            files.assert_called_once()
        self.assertIn("![image](https://example.invalid/dolphin.png)", out.answer_text())
        self.assertIn("[Report](https://example.invalid/report.pdf)", out.answer_text())
        _emit_chat_previews(out, {}, [("/offline/project/chart.html", "html")])
        self.assertIn("\ue200visualize\ue202", out.answer_text())


if __name__ == "__main__":
    unittest.main()
