"""Image publication must follow provider media metadata, not command stdout."""
import base64
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.chat_isolation import chat_isolation
from engine.stream import (
    Transcript, _chat_preview_marker, _tool_result, apply_claude_event, apply_codex_event,
    apply_grok_event, attach_generated_media, extract_files, extract_images, normalize_markdown_images,
)


PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII="
URI = "data:image/png;base64," + PIXEL


def shell_result(provider, out, state, printed, root):
    command = "cat saved-chat.json"
    if provider == "codex":
        apply_codex_event(out, {"type": "item.completed", "item": {
            "id": "shell", "type": "command_execution", "command": command,
            "aggregated_output": printed, "exit_code": 0,
        }}, state, cwd=root)
    elif provider == "claude":
        apply_claude_event(out, {"type": "assistant", "message": {"content": [{
            "type": "tool_use", "id": "shell", "name": "Bash", "input": {"command": command},
        }]}}, state, cwd=root)
        apply_claude_event(out, {"type": "user", "message": {"content": [{
            "type": "tool_result", "tool_use_id": "shell", "content": [{"type": "text", "text": printed}],
        }]}}, state, cwd=root)
    else:
        fields = {"kind": "execute", "title": command} if provider == "grok_execute" else {"toolName": "run_shell_command"}
        apply_grok_event(out, {"type": "tool_call", "toolCallId": "shell", **fields,
                               "rawInput": {"command": command}}, state=state, cwd=root)
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "shell",
                               "rawOutput": {"content": [{"type": "text", "text": printed}]}}, state=state, cwd=root)


class StreamImageProvenanceTests(unittest.TestCase):
    def test_image_inspection_results_do_not_publish_structured_media(self):
        for name in ("Read", "functions.view_image", "mcp__files__read_image", "screenshot"):
            for payload in ({"content": [{"type": "image", "source": {
                    "type": "base64", "media_type": "image/png", "data": PIXEL}}]},
                    {"image_url": URI}, {"type": "resource", "resource": {
                        "mimeType": "image/png", "blob": PIXEL}}):
                with self.subTest(name=name, payload=payload), patch("engine.stream._resolve_image") as resolve:
                    out = Transcript()
                    _tool_result(out, {}, "inspect", name, payload, {})
                    self.assertEqual(out.answer_text(), "")
                    resolve.assert_not_called()
                    # Inspection does not blacklist an explicitly published answer.
                    out.answer(f"![Requested image]({URI})")
                    self.assertIn(URI, out.answer_text())

    def test_native_codex_image_view_is_private_in_parent_and_child_sessions(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker
        from engine.subagents import SubagentHub
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "provider.png"
            path.write_bytes(base64.b64decode(PIXEL))
            out = Transcript()
            protocol = CodexProtocol(out, ContextTracker("openai", "gpt-test"), folder)
            protocol.state["subagents"] = SubagentHub()
            with patch("engine.stream._resolve_image") as resolve:
                for phase in ("started", "completed"):
                    item = {"id": "view-1", "type": "imageView", "path": str(path)}
                    protocol.apply_item(phase, item)
                    protocol._subagent_notification("child", "item/" + phase, {"item": item})
                self.assertEqual(out.answer_text(), "")
                self.assertEqual(protocol.state["subagents"].sessions["child"].transcript.answer_text(), "")
                resolve.assert_not_called()

    def test_claude_tool_arguments_cannot_publish_images(self):
        out, state = Transcript(), {}
        apply_claude_event(out, {"type": "assistant", "message": {"content": [{
            "type": "tool_use", "id": "read", "name": "Read", "input": {"image_url": URI},
        }]}}, state)
        self.assertEqual(out.answer_text(), "")
        apply_claude_event(out, {"type": "user", "message": {"content": [{
            "type": "tool_result", "tool_use_id": "read", "content": [{"type": "image_url", "image_url": URI}],
        }]}}, state)
        self.assertEqual(out.answer_text(), "")

    def test_grok_inspection_is_private_but_generation_still_publishes(self):
        out, state = Transcript(), {}
        apply_grok_event(out, {"type": "tool_call", "toolCallId": "read", "toolName": "use_tool",
            "rawInput": {"tool_name": "mcp__files__read_image", "tool_input": {"path": "icon.png"}}}, state=state)
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "read", "toolName": "use_tool",
            "rawOutput": {"content": [{"type": "image", "data": PIXEL}]}}, state=state)
        self.assertEqual(out.answer_text(), "")
        apply_grok_event(out, {"type": "image_view", "path": "/tmp/icon.png"}, state=state)
        self.assertNotIn("generated_media", state)
        self.assertEqual(out.answer_text(), "")
        apply_grok_event(out, {"type": "ImageGen", "image_url": URI}, state=state)
        self.assertEqual(out.answer_text().count(URI), 1)

    def test_native_input_images_do_not_become_generated_outputs(self):
        for kind in ("input_image", "image_view"):
            with self.subTest(kind=kind):
                self.assertEqual(extract_images({"type": kind, "image_url": URI}), [])
                self.assertEqual(extract_images({"content": [{"type": kind, "image_url": URI}]}), [])

    def test_claude_reasoning_snapshot_never_publishes_an_inspected_path(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "icon.png"
            path.write_bytes(base64.b64decode(PIXEL))
            out = Transcript()
            with patch("engine.stream._resolve_image") as resolve:
                apply_claude_event(out, {"type": "assistant", "message": {"content": [{
                    "type": "thinking", "thinking": str(path),
                }]}}, {}, cwd=folder)
                self.assertEqual(out.answer_text(), "")
                self.assertIn(str(path), out.text())
                resolve.assert_not_called()

    def test_shell_paths_and_printed_history_never_publish_images(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            path = root / "private-hand.png"
            path.write_bytes(base64.b64decode(PIXEL))
            outputs = [
                str(path), f"Read attachment: {path}\n",
                json.dumps({"messages": [{"role": "user", "attachments": [{"path": str(path)}]}]}),
                json.dumps({"type": "image", "path": str(path)}),
                json.dumps({"content": [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": PIXEL}}]}),
                URI, "https://example.invalid/private-hand.png",
            ]
            for provider in ("claude", "codex", "grok", "grok_execute"):
                for printed in outputs:
                    with self.subTest(provider=provider, printed=printed), patch("engine.stream._resolve_image") as resolve:
                        out, state = Transcript(), {}
                        shell_result(provider, out, state, printed, root)
                        self.assertIn(printed.strip(), out.text())
                        self.assertEqual(out.answer_text(), "")
                        self.assertEqual(attach_generated_media(out, cwd=root, state=state), 0)
                        self.assertEqual(out.answer_text(), "")
                        resolve.assert_not_called()

    def test_structured_images_remain_valid_when_stdout_inference_is_disabled(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "deliberate.png"
            path.write_bytes(base64.b64decode(PIXEL))
            payloads = [
                {"type": "image", "path": str(path)},
                {"type": "image", "source": {"type": "file", "path": str(path)}},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": PIXEL}},
                {"type": "resource", "resource": {"mimeType": "image/png", "blob": PIXEL}},
                {"type": "resource_link", "uri": path.as_uri()},
                {"image_url": URI},
            ]
            for payload in payloads:
                with self.subTest(payload=payload):
                    self.assertEqual(extract_images(payload, cwd=folder, parse_text_json=False), [URI])
                    self.assertEqual(extract_images(json.dumps(payload), cwd=folder, parse_text_json=False), [])
                    out = Transcript()
                    _tool_result(out, {}, "image", "Bash", {"content": [payload]}, {"cwd": folder})
                    self.assertEqual(out.answer_text().count(URI), 1)

    def test_read_and_other_tool_text_cannot_declare_copied_history_images(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "private-hand.png"
            path.write_bytes(base64.b64decode(PIXEL))
            copied = json.dumps({"messages": [{"content": [
                {"type": "image", "path": str(path)},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": PIXEL}},
            ]}]})
            for name in ("Read", "Grep", "mcp__history__get_chat", "Tool"):
                for payload in (str(path), copied, {"content": [{"type": "text", "text": copied}]}):
                    with self.subTest(name=name, payload=payload), patch("engine.stream._resolve_image") as resolve:
                        out = Transcript()
                        _tool_result(out, {}, "read", name, payload, {"cwd": folder})
                        self.assertEqual(out.answer_text(), "")
                        self.assertEqual(attach_generated_media(out, cwd=folder, state={}), 0)
                        resolve.assert_not_called()

    def test_image_generation_tool_keeps_explicit_path_output(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "generated.png"
            path.write_bytes(base64.b64decode(PIXEL))
            for payload in (str(path), json.dumps({"path": str(path)}), {"image_url": URI}):
                with self.subTest(payload=payload):
                    out = Transcript()
                    _tool_result(out, {}, "generation", "mcp__images__generate_image", payload, {"cwd": folder})
                    self.assertEqual(out.answer_text().count(URI), 1)

    def test_completion_does_not_publish_image_paths_from_reasoning_or_logs(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "private-hand.png"
            path.write_bytes(base64.b64decode(PIXEL))
            for section in ("thinking", "log", "tool"):
                with self.subTest(section=section):
                    out = Transcript()
                    if section == "tool":
                        out.tool("Bash", str(path))
                    else:
                        getattr(out, section)(str(path))
                    self.assertEqual(attach_generated_media(out, cwd=folder, state={}), 0)
                    self.assertEqual(out.answer_text(), "")

    def test_scoped_media_and_previews_refuse_another_chats_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            own, other = root / "YAAM-data/chats/current/output", root / "YAAM-data/chats/other/output"
            other.mkdir(parents=True)
            scope = {"root": str(root), "chat_id": "current", "read_paths": [], "write_dirs": [str(own)]}
            image = other / "private-hand.png"
            image.write_bytes(base64.b64decode(PIXEL))
            html = other / "private.html"
            html.write_text("<p>Private</p>")
            pdf = other / "private.pdf"
            pdf.write_bytes(b"%PDF-private")
            with chat_isolation(scope):
                self.assertEqual(extract_images({"type": "image", "path": str(image)}, cwd=root), [])
                self.assertEqual(extract_files({"type": "file", "path": str(pdf)}, cwd=root), [])
                self.assertEqual(extract_files({"type": "resource_link", "uri": pdf.as_uri()}, cwd=root), [])
                for target, kind in ((image, "file"), (html, "html"), (pdf, "file")):
                    out = Transcript()
                    _tool_result(out, {}, "preview", "mcp__YAAM_chat__show_file", {
                        "YAAM_chat_preview": {"version": 1, "kind": kind, "path": str(target)},
                    }, {"cwd": root})
                    self.assertEqual(out.answer_text(), "")
                own_image = own / "generated.png"
                own_image.write_bytes(base64.b64decode(PIXEL))
                self.assertEqual(extract_images({"type": "image", "path": str(own_image)}, cwd=root), [URI])
                own_html = own / "generated.html"
                own_html.write_text("<p>Current</p>")
                out = Transcript()
                _tool_result(out, {}, "preview", "mcp__YAAM_chat__show_html", {
                    "YAAM_chat_preview": {"version": 1, "kind": "html", "path": str(own_html)},
                }, {"cwd": root})
                self.assertIn(_chat_preview_marker(str(own_html), "html"), out.answer_text())

    def test_scoped_answer_images_and_split_preview_markers_are_filtered(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            own, other = root / "YAAM-data/chats/current/output", root / "YAAM-data/chats/other/output"
            other.mkdir(parents=True)
            scope = {"root": str(root), "chat_id": "current", "read_paths": [], "write_dirs": [str(own)]}
            image = other / "private.png"
            image.write_bytes(base64.b64decode(PIXEL))
            with chat_isolation(scope):
                for target in (str(image), image.as_uri(), str(image.relative_to(root)),
                               image.as_uri().replace("file:", "FILE:"), str(image).replace("outputs", "outpu&#116;s")):
                    self.assertEqual(normalize_markdown_images(f"![private]({target})", cwd=root), "[Image unavailable]")
                for kind in ("html", "file"):
                    for allowed in (True, False):
                        target = str((own if allowed else other) / "artifact.html")
                        marker = _chat_preview_marker(target, kind)
                        for split in range(len(marker) + 1):
                            with self.subTest(kind=kind, allowed=allowed, split=split):
                                emitted = []
                                out = Transcript(writer=emitted.append)
                                out.media_context = {"cwd": root}
                                out.answer(marker[:split])
                                out.answer(marker[split:])
                                out.close()
                                expected = marker if allowed else "[File unavailable]"
                                self.assertEqual(out.answer_text(), expected)
                                self.assertEqual("".join(emitted), expected)
                encoded = ':codex-file-citation{purpose="output" path=' + repr(str(other / "private.pdf")) + '}'
                out = Transcript()
                out.media_context = {"cwd": root}
                for char in encoded:
                    out.answer(char)
                out.close()
                self.assertEqual(out.answer_text(), "[File unavailable]")

    def test_scoped_alternate_file_syntax_is_safe_at_every_chunk_boundary(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            own, other = root / "YAAM-data/chats/current/output", root / "YAAM-data/chats/other/output"
            scope = {"root": str(root), "chat_id": "current", "read_paths": [], "write_dirs": [str(own)]}
            with chat_isolation(scope):
                for allowed in (True, False):
                    target = own if allowed else other
                    pdf, png = target / "report.pdf", target / "hand.png"
                    cases = [
                        (f"Image: `{png}`", "Image: [File unavailable]"),
                        (f"Image: ``{png.as_uri()}``", "Image: [File unavailable]"),
                        (f"[Report]({pdf})", "[File unavailable]"),
                        (f"[Report]({pdf.as_uri()})", "[File unavailable]"),
                        (f"[Report](sandbox:{pdf})", "[File unavailable]"),
                        (f"[Report]({pdf.relative_to(root)})", "[File unavailable]"),
                        (f"[Report](<{target / 'report (final).pdf'}> 'Report')", "[File unavailable]"),
                        (f"[Report]({target / 'report(one(two)).pdf'})", "[File unavailable]"),
                        (f"[See [report]({pdf})](https://example.test)", "[File unavailable]"),
                        (f"![Hand]({png})", "[Image unavailable]"),
                        (f'![Hand](https://example.test/hand.png "{png}")', "[Image unavailable]"),
                        (f'![Hand]({URI} "{png}")', "[Image unavailable]"),
                    ]
                    for body, denied in cases:
                        source = "Before\n" + body + "\nAfter"
                        expected = source if allowed else "Before\n" + denied + "\nAfter"
                        for split in range(len(source) + 1):
                            with self.subTest(allowed=allowed, body=body, split=split):
                                emitted = []
                                out = Transcript(writer=emitted.append)
                                out.media_context = {"cwd": root}
                                out.answer(source[:split])
                                if not allowed:
                                    self.assertNotIn(str(target), "".join(emitted))
                                out.answer(source[split:])
                                out.close()
                                self.assertEqual(out.answer_text(), expected)
                                self.assertEqual("".join(emitted), expected)
                        out = Transcript()
                        out.media_context = {"cwd": root}
                        for char in source:
                            out.answer(char)
                        out.close()
                        self.assertEqual(out.answer_text(), expected)
                out = Transcript()
                out.media_context = {"cwd": root}
                out.answer(_chat_preview_marker("sandbox:" + str(other / "private.html"), "html"))
                self.assertEqual(out.answer_text(), "[File unavailable]")


if __name__ == "__main__":
    unittest.main()
