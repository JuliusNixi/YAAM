"""Native envelopes preserve the shared preview and attachment boundary."""
import json
import tempfile
import unittest
from pathlib import Path

from engine.antigravity import apply_antigravity_event
from engine.qwen import apply_qwen_event
from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope
from engine.stream import Transcript


def native_events(provider, identity, target, metadata, *, tool="show_file", failed=False):
    server = "YAAM_file_preview_chat_sys" if tool == "show_file" else "YAAM_html_chat_render_sys"
    name = f"mcp__{server}__{tool}"
    payload = {"content": [{"type": "text", "text": json.dumps(metadata)}],
               "structuredContent": metadata, "isError": failed}
    if provider == "qwen":
        return [
            {"type": "assistant", "message": {"id": "a" + identity, "content": [
                {"type": "tool_use", "id": identity, "name": name, "input": {"path": str(target)}}]}},
            {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": identity,
                "content": payload, "is_error": failed}]}},
        ]
    return [{"event": "step_update", "step_update": {
        "conversation_id": "main-session", "step_index": identity, "step_type": "tool", "state": "DONE",
        "tool_info": {"name": "call_mcp_tool", "parameters": {"ServerName": server, "ToolName": tool,
            "Arguments": {"path": str(target)}}, "output": payload, **({"error": "denied"} if failed else {})},
    }}]


class NewProviderPublicationTests(unittest.TestCase):
    def test_original_attached_formats_publish_once_and_other_files_stay_private(self):
        # File decoding/rendering is tested by the shared Electron document and
        # media suites. Here native envelopes must deliver the original paths.
        formats = ("pdf", "docx", "doc", "xlsx", "xls", "pptx", "png", "jpg", "svg", "mov", "mp4", "mp3", "md", "json", "rtf", "zip")
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            root, external = base / "project", base / "attached"
            root.mkdir(); external.mkdir()
            files = [external / ("original." + extension) for extension in formats]
            for file in files:
                file.write_bytes(b"synthetic file, contents must stay private")
            secret = external / "unattached.pdf"
            secret.write_bytes(b"private")
            # A page shown by show_html lives in the chat's own output folder.
            html = root / "YAAM-data/chats/own/output/chart.html"
            html.parent.mkdir(parents=True)
            html.write_text("<!doctype html><p>Private source</p>")
            scope = build_chat_scope({"conversationId": "own", "input": "Show authorized fixtures",
                                      "attachments": [{"path": str(file)} for file in files]}, root)
            for provider, apply in (("qwen", apply_qwen_event), ("antigravity", apply_antigravity_event)):
                with self.subTest(provider=provider), chat_isolation(scope):
                    transcript, state = Transcript(), {"session_id": "main-session"}
                    for index, file in enumerate(files):
                        metadata = {"YAAM_chat_preview": {"version": 1, "path": str(file), "kind": "file"}}
                        events = native_events(provider, str(index), file, metadata)
                        for event in [*events, events[-1]]:
                            apply(transcript, event, state, cwd=root)
                        self.assertEqual(transcript.answer_text().count(json.dumps(str(file))), 1)
                    self.assertEqual(transcript.answer_text().count(":codex-file-citation"), len(formats))
                    for target, failed in ((secret, False), (files[0], True)):
                        meta = {"YAAM_chat_preview": {"version": 1, "path": str(target), "kind": "file"}}
                        for event in native_events(provider, "denied" + str(failed), target, meta, failed=failed):
                            apply(transcript, event, state, cwd=root)
                    self.assertNotIn(str(secret), transcript.answer_text())
                    self.assertEqual(transcript.answer_text().count(":codex-file-citation"), len(formats))
                    meta = {"YAAM_chat_preview": {"version": 1, "path": str(html), "kind": "html"}}
                    events = native_events(provider, "html", html, meta, tool="show_html")
                    for event in [*events, events[-1]]:
                        apply(transcript, event, state, cwd=root)
                    self.assertEqual(transcript.answer_text().count("\ue200visualize\ue202"), 1)
                    self.assertNotIn("Private source", transcript.text())
                    self.assertNotIn("contents must stay private", transcript.text())


if __name__ == "__main__":
    unittest.main()
