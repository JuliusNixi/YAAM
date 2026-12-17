"""Offline Claude/MCP fixtures for the shared chat artifact parser."""
import base64
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.chat_isolation import chat_isolation
from engine.chat_scope import build_chat_scope
from engine.outputs import result_output
from engine.project_layout import chat_file
from engine.stream import (
    Transcript, THINK_END, TOOL_END, _chat_previews,
    apply_claude_event, apply_codex_event, apply_grok_event, extract_files, extract_images,
)


HTML_TOOL = "mcp__YAAM_chat__show_html"
FILE_TOOL = "mcp__YAAM_chat__show_file"
VISUALIZE = "\ue200visualize\ue202"
PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII="


class ChatPreviewParserTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        # Resolved like the project roots YAAM receives: on macOS the
        # temporary folder sits behind the /var -> /private/var symlink.
        self.folder = Path(self.temp.name).resolve()
        self.project = self.folder / "project"
        self.project.mkdir()
        self.html = self.project / 'delfino "felice" è.html'
        self.html.write_text("<!doctype html><h1>PRIVATE_HTML_CONTENT</h1>", encoding="utf-8")
        self.pdf = self.project / "report.pdf"
        self.pdf.write_bytes(b"%PDF-1.7\nPRIVATE_DOCUMENT_CONTENT")
        self.png = self.project / "dolphin.png"
        self.png.write_bytes(base64.b64decode(PIXEL))
        self.out, self.state = Transcript(), {}

    def metadata(self, path=None, kind="html", **extra):
        return {"YAAM_chat_preview": {"version": 1, "path": str(path or self.html), "kind": kind, **extra}}

    def apply(self, *events, cwd=None):
        for event in events:
            apply_claude_event(self.out, event, self.state, cwd=str(cwd or self.project))

    def call(self, name=HTML_TOOL, identity="t1", message="m1"):
        self.apply({"type": "assistant", "message": {"id": message, "content": [
            {"type": "tool_use", "id": identity, "name": name, "input": {"path": str(self.html)}}
        ]}})

    def result(self, payload, identity="t1", **extra):
        self.apply({"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": identity, "content": payload, **extra}
        ]}})

    def test_html_is_visible_answer_after_reasoning_and_tool_result(self):
        self.out.thinking("Preparing the document")
        self.call()
        metadata = self.metadata(title="Delfino felice")
        self.result([{"type": "text", "text": json.dumps(metadata)}])
        answer = self.out.answer_text()
        self.assertEqual(answer.count(VISUALIZE), 1)
        decoded = json.loads(answer.split(VISUALIZE, 1)[1].split("\ue201", 1)[0])
        self.assertEqual(decoded, {"path": str(self.html.resolve())})
        self.assertLess(self.out.text().index(THINK_END), self.out.text().index(VISUALIZE))
        self.assertLess(self.out.text().rindex(TOOL_END), self.out.text().index(VISUALIZE))
        self.assertNotIn("PRIVATE_HTML_CONTENT", self.out.text())
        self.assertNotIn("YAAM_chat_preview", answer)

    def test_provider_tool_name_aliases_are_accepted(self):
        html = self.metadata()
        document = self.metadata(self.pdf, "file")
        html_path = (str(self.html.resolve()), "html")
        file_path = (str(self.pdf.resolve()), "file")
        for name in ("mcp__YAAM_chat__show_html", "YAAM_chat__show_html", "YAAM_chat · show_html", "show_html"):
            self.assertEqual(_chat_previews(html, name, self.project), [html_path], name)
        for name in ("mcp__YAAM_chat__show_file", "YAAM_chat__show_file", "YAAM_chat · show_file", "show_file"):
            self.assertEqual(_chat_previews(document, name, self.project), [file_path], name)

    def test_codex_mcp_label_publishes_html_in_the_visible_answer(self):
        metadata = self.metadata()
        apply_codex_event(self.out, {"type": "item.completed", "item": {
            "id": "t1", "type": "mcp_tool_call", "server": "YAAM_chat", "tool": "show_html",
            "result": {"content": [{"type": "text", "text": json.dumps(metadata)}], "structured_content": metadata},
        }}, self.state, cwd=str(self.project))
        self.assertEqual(self.out.answer_text().count(VISUALIZE), 1)
        decoded = json.loads(self.out.answer_text().split(VISUALIZE, 1)[1].split("\ue201", 1)[0])
        self.assertEqual(decoded["path"], str(self.html.resolve()))
        self.assertNotIn("PRIVATE_HTML_CONTENT", self.out.text())

    def test_codex_subagent_html_preview_stays_on_the_child(self):
        from engine.subagents import SubagentHub

        seen = []
        parent = Transcript()
        hub = SubagentHub(seen.append, parent_transcript=parent)
        hub.ensure("child")
        child = hub.sessions["child"]
        apply_codex_event(child.transcript, {"type": "item.completed", "item": {
            "id": "t1", "type": "mcp_tool_call", "server": "YAAM_chat", "tool": "show_html",
            "result": {"structured_content": self.metadata()},
        }}, child.event_state, cwd=str(self.project))
        self.assertEqual(child.transcript.answer_text().count(VISUALIZE), 1)
        self.assertEqual(parent.answer_text().count(VISUALIZE), 1)
        self.assertIn(VISUALIZE, child.snapshot()["output"])

    def test_mcp_structured_and_serialized_shapes_have_one_artifact(self):
        metadata = self.metadata()
        shapes = [
            metadata,
            {"structuredContent": metadata},
            {"structured_content": metadata},
            {"content": [{"type": "text", "text": json.dumps(metadata)}], "structuredContent": metadata, "isError": False},
            [{"type": "text", "text": json.dumps({"content": [{"type": "text", "text": json.dumps(metadata)}], "structured_content": metadata})}],
        ]
        for index, shape in enumerate(shapes):
            with self.subTest(shape=index):
                self.call(identity=f"t{index}", message=f"m{index}")
                self.result(shape, identity=f"t{index}")
        self.assertEqual(self.out.answer_text().count(VISUALIZE), 1)

    def test_structured_result_on_claude_block_is_preserved(self):
        self.call()
        self.result([], structuredContent=self.metadata())
        self.assertEqual(self.out.answer_text().count(VISUALIZE), 1)

    def test_stream_tool_snapshot_duplicate_result_and_final_answer(self):
        def stream(kind, **fields):
            return {"type": "stream_event", "event": {"type": kind, **fields}}

        self.apply(
            stream("message_start", message={"id": "m1"}),
            stream("content_block_start", index=0, content_block={"type": "tool_use", "id": "t1", "name": HTML_TOOL, "input": {}}),
            stream("content_block_delta", index=0, delta={"type": "input_json_delta", "partial_json": json.dumps({"path": str(self.html)})}),
            stream("content_block_stop", index=0),
        )
        self.call()
        self.result(self.metadata())
        self.result(self.metadata())
        self.apply(
            stream("message_start", message={"id": "m2"}),
            stream("content_block_delta", index=0, delta={"type": "text_delta", "text": "Here it is."}),
            {"type": "assistant", "message": {"id": "m2", "content": [{"type": "text", "text": "Here it is."}]}},
            {"type": "result", "result": "Here it is."},
        )
        self.assertEqual(self.out.answer_text().count(VISUALIZE), 1)
        self.assertEqual(self.out.answer_text().count("Here it is."), 1)
        self.assertEqual(self.out.text().count(f"YAAM_TOOL:{HTML_TOOL}"), 1)
        self.assertEqual(result_output({"type": "llm"}, {"output": self.out.answer_text(), "stdout": self.out.text()}), self.out.answer_text())
        self.assertIn(VISUALIZE, result_output({"type": "llm"}, {"stdout": self.out.text()}))

    def test_document_file_citation_is_in_final_output_without_contents(self):
        self.call(FILE_TOOL)
        self.result(self.metadata(self.pdf, "file"))
        self.apply({"type": "result", "result": "Ready."})
        expected = ':codex-file-citation{path=' + json.dumps(str(self.pdf.resolve())) + ' purpose="output"}'
        self.assertIn(expected, self.out.answer_text())
        self.assertEqual(self.out.answer_text().count(":codex-file-citation"), 1)
        self.assertNotIn("PRIVATE_DOCUMENT_CONTENT", self.out.text())
        self.assertLess(self.out.text().rindex(TOOL_END), self.out.text().index(":codex-file-citation"))

    def test_show_file_can_declare_html(self):
        self.call(FILE_TOOL)
        self.result(self.metadata())
        self.assertIn(VISUALIZE, self.out.answer_text())

    def test_image_file_card_is_not_reemitted_as_base64_on_completion(self):
        self.call(FILE_TOOL)
        self.result(self.metadata(self.png, "file"))
        self.apply({"type": "result", "result": "Ready."})
        self.assertEqual(self.out.answer_text().count(":codex-file-citation"), 1)
        self.assertNotIn(PIXEL, self.out.text())
        self.assertNotIn("![", self.out.answer_text())

    def test_failed_result_in_any_mcp_wrapper_never_promotes(self):
        metadata = self.metadata(self.png, "file")
        failures = [
            (metadata, {"is_error": True}),
            (metadata, {"isError": True}),
            ({"content": [{"type": "text", "text": json.dumps(metadata)}], "isError": True}, {}),
            ([{"type": "text", "text": json.dumps({"structured_content": metadata, "is_error": True})}], {}),
        ]
        for index, (payload, extra) in enumerate(failures):
            with self.subTest(shape=index):
                self.call(FILE_TOOL, identity=f"t{index}", message=f"m{index}")
                self.result(payload, identity=f"t{index}", **extra)
        self.apply({"type": "result", "result": ""})
        self.assertEqual(self.out.answer_text(), "")

    def test_other_tools_cannot_promote_reserved_metadata(self):
        for index, name in enumerate(("Bash", "mcp__other__show_html", "mcp__YAAM_chat__show_html_extra", "Tool")):
            with self.subTest(name=name):
                self.call(name, identity=f"t{index}", message=f"m{index}")
                self.result({"content": [{"type": "text", "text": json.dumps(self.metadata(self.png, "file"))}], "structuredContent": self.metadata(self.pdf, "file")}, identity=f"t{index}")
        self.assertEqual(self.out.answer_text(), "")
        self.assertEqual(extract_files(self.metadata(self.pdf, "file"), cwd=self.project), [])
        self.assertEqual(extract_images(self.metadata(self.png, "file"), cwd=self.project), [])

    def test_plain_paths_prose_examples_and_arbitrary_keys_are_not_previews(self):
        marker = json.dumps(self.metadata())
        for index, payload in enumerate((str(self.html), "Preview: " + marker, "```json\n" + marker + "\n```", {"arbitrary": self.metadata()}, {"path": str(self.html), "kind": "html"})):
            with self.subTest(payload=index):
                self.call(identity=f"t{index}", message=f"m{index}")
                self.result(payload, identity=f"t{index}")
        self.assertEqual(self.out.answer_text(), "")

    def test_invalid_paths_and_versions_are_not_previews(self):
        outside = self.folder / "outside.html"
        outside.write_text("outside")
        invalid = [
            self.metadata(outside),
            self.metadata(self.project / ".." / "outside.html"),
            self.metadata(self.project / "absent.html"),
            self.metadata(self.project),
            self.metadata(self.pdf),
            self.metadata("relative.html"),
            self.metadata(self.html.as_uri()),
            self.metadata("https://example.com/index.html"),
            self.metadata("//server/index.html"),
            self.metadata(str(self.html) + "\n"),
            self.metadata(kind="unsupported"),
            self.metadata(version=2),
            self.metadata(version=True),
        ]
        for index, payload in enumerate(invalid):
            with self.subTest(payload=index):
                self.assertEqual(_chat_previews(payload, HTML_TOOL, self.project), [])
        self.assertEqual(_chat_previews(self.metadata(self.pdf, "file"), HTML_TOOL, self.project), [])
        self.assertEqual(_chat_previews(self.metadata(), HTML_TOOL, None), [])

    def test_symlink_escape_is_rejected_and_internal_alias_deduplicates(self):
        outside = self.folder / "outside.html"
        outside.write_text("outside")
        alias = self.project / "alias.html"
        escape = self.project / "escape.html"
        try:
            alias.symlink_to(self.html)
            escape.symlink_to(outside)
        except OSError:
            self.skipTest("Symlinks unavailable on this platform")
        self.assertEqual(_chat_previews(self.metadata(escape), HTML_TOOL, self.project), [])
        self.call()
        self.result([self.metadata(alias), self.metadata(self.html)])
        self.assertEqual(self.out.answer_text().count(VISUALIZE), 1)

    def test_parser_bounds_serialized_and_nested_payloads(self):
        payload = self.metadata()
        for _ in range(20):
            payload = {"content": payload}
        self.assertEqual(_chat_previews(payload, HTML_TOOL, self.project), [])
        self.assertEqual(_chat_previews(" " * 262145 + json.dumps(self.metadata()), HTML_TOOL, self.project), [])
        self.assertEqual(_chat_previews([{}] * 128 + [self.metadata()], HTML_TOOL, self.project), [])

    def test_shared_grok_tool_path_uses_same_marker_contract(self):
        apply_grok_event(self.out, {"type": "MCP", "id": "t1", "tool_name": HTML_TOOL, "output": self.metadata()}, cwd=self.project, state=self.state)
        self.assertEqual(self.out.answer_text().count(VISUALIZE), 1)

    def test_grok_use_tool_show_file_publishes_citation(self):
        apply_grok_event(self.out, {
            "type": "tool_call", "toolCallId": "t1", "toolName": "use_tool",
            "rawInput": {
                "tool_name": "YAAM_chat__show_file",
                "tool_input": {"path": str(self.pdf), "title": "Hello World!"},
            },
        }, cwd=str(self.project), state=self.state)
        apply_grok_event(self.out, {
            "type": "tool_call_update", "toolCallId": "t1", "toolName": "use_tool",
            "status": "completed", "rawOutput": self.metadata(self.pdf, "file"),
        }, cwd=str(self.project), state=self.state)
        expected = ':codex-file-citation{path=' + json.dumps(str(self.pdf.resolve())) + ' purpose="output"}'
        self.assertIn(expected, self.out.answer_text())
        self.assertEqual(self.out.answer_text().count(":codex-file-citation"), 1)
        self.assertIn("YAAM_TOOL:YAAM_chat__show_file", self.out.text())
        self.assertNotIn("PRIVATE_DOCUMENT_CONTENT", self.out.text())
        self.assertEqual(_chat_previews(self.metadata(self.pdf, "file"), "use_tool", self.project), [])

    def test_grok_use_tool_show_html_publishes_visualize(self):
        apply_grok_event(self.out, {
            "type": "tool_call", "toolCallId": "t1", "toolName": "use_tool",
            "rawInput": {"tool_name": "YAAM_chat__show_html", "tool_input": {"html": "<p>Hi</p>"}},
        }, cwd=str(self.project), state=self.state)
        apply_grok_event(self.out, {
            "type": "tool_call_update", "toolCallId": "t1", "toolName": "use_tool",
            "status": "completed", "rawOutput": self.metadata(),
        }, cwd=str(self.project), state=self.state)
        self.assertEqual(self.out.answer_text().count(VISUALIZE), 1)
        decoded = json.loads(self.out.answer_text().split(VISUALIZE, 1)[1].split("\ue201", 1)[0])
        self.assertEqual(decoded["path"], str(self.html.resolve()))

    def test_show_html_again_with_the_same_title_replaces_its_page(self):
        # Case @quercia: Grok showed a draft quiz, fixed it and showed it again.
        from engine.chat_preview_mcp import publish_html
        from engine.transcript import answer_text
        pages = []

        def show(identity, title):
            apply_grok_event(self.out, {"type": "tool_call", "toolCallId": identity, "toolName": "use_tool", "rawInput": {
                "tool_name": "YAAM_html_chat_render_sys__show_html",
                "tool_input": {"html": "<p>quiz</p>", **({"title": title} if title else {})}}},
                cwd=str(self.project), state=self.state)
            metadata = publish_html(self.project, f"<p>{identity}</p>", title)
            apply_grok_event(self.out, {"type": "tool_call_update", "toolCallId": identity, "toolName": "use_tool",
                                        "status": "completed", "rawOutput": metadata}, cwd=str(self.project), state=self.state)
            pages.append(metadata["YAAM_chat_preview"]["path"])

        for identity, title in (("t1", "Quiz lampo"), ("t2", "Quiz lampo"), ("t3", " Quiz  lampo "),
                                ("t4", "Altro"), ("t5", None), ("t6", None), ("t7", "HTML preview")):
            show(identity, title)
        # show_file of an HTML file never replaces a page, whatever its title.
        self.call(FILE_TOOL, identity="f1", message="mf")
        self.result([{"type": "text", "text": json.dumps(self.metadata(title="Quiz lampo"))}], identity="f1")
        markers = [json.loads(item.split("\ue201", 1)[0]) for item in self.out.answer_text().split(VISUALIZE)[1:]]
        self.assertEqual([marker.get("replaces") for marker in markers],
                         [None, pages[0], pages[1], None, None, None, None, None])
        visible = [json.loads(item.split("\ue201", 1)[0])["path"]
                   for item in answer_text(self.out.text()).split(VISUALIZE)[1:]]
        self.assertEqual(visible, [*pages[2:], str(self.html.resolve())])

    def test_grok_use_tool_other_mcp_does_not_promote_preview_metadata(self):
        apply_grok_event(self.out, {
            "type": "tool_call", "toolCallId": "t1", "toolName": "use_tool",
            "rawInput": {"tool_name": "docs", "tool_input": {"query": "pdf"}},
        }, cwd=str(self.project), state=self.state)
        apply_grok_event(self.out, {
            "type": "tool_call_update", "toolCallId": "t1", "toolName": "use_tool",
            "status": "completed", "rawOutput": self.metadata(self.pdf, "file"),
        }, cwd=str(self.project), state=self.state)
        self.assertEqual(self.out.answer_text(), "")
        self.assertNotIn(":codex-file-citation", self.out.text())

    def test_unrelated_structured_resources_keep_existing_behavior(self):
        self.call("mcp__reports__create")
        self.result({"content": [{"type": "resource_link", "uri": self.pdf.as_uri(), "name": "Report", "mimeType": "application/pdf"}]})
        self.assertIn(self.pdf.as_uri(), self.out.answer_text())
        self.assertNotIn(":codex-file-citation", self.out.answer_text())

    def attachment_scope(self, *attachments, historical=False):
        payload = {"conversationId": "chat-own", "input": "Show my attached document."}
        if historical:
            record = chat_file(self.project, payload["conversationId"])
            record.parent.mkdir(parents=True, exist_ok=True)
            record.write_text(json.dumps({"id": payload["conversationId"], "messages": [
                {"role": "user", "content": "My documents", "attachments": list(attachments)}
            ]}), encoding="utf-8")
        else:
            payload["attachments"] = list(attachments)
        return build_chat_scope(payload, self.project)

    def provider_file_result(self, provider, out, state, path, *, identity="file-1", error=False):
        metadata = self.metadata(path, "html" if path.suffix == ".html" else "file")
        wrapped = {"content": [{"type": "text", "text": json.dumps(metadata)}],
                   "structuredContent": metadata, "isError": error}
        cwd = str(self.project)
        if provider == "claude":
            apply_claude_event(out, {"type": "assistant", "message": {"id": identity, "content": [
                {"type": "tool_use", "id": identity, "name": FILE_TOOL, "input": {"path": str(path)}}
            ]}}, state, cwd=cwd)
            event = {"type": "user", "message": {"content": [
                {"type": "tool_result", "tool_use_id": identity, "content": wrapped, "is_error": error}
            ]}}
            apply_claude_event(out, event, state, cwd=cwd)
            apply_claude_event(out, event, state, cwd=cwd)
        elif provider == "codex":
            event = {"type": "item.completed", "item": {
                "id": identity, "type": "mcp_tool_call", "server": "YAAM_chat", "tool": "show_file",
                "result": wrapped,
            }}
            apply_codex_event(out, event, state, cwd=cwd)
            apply_codex_event(out, event, state, cwd=cwd)
        else:
            apply_grok_event(out, {"type": "tool_call", "toolCallId": identity, "toolName": "use_tool",
                "rawInput": {"tool_name": "YAAM_chat__show_file", "tool_input": {"path": str(path)}}
            }, state=state, cwd=cwd)
            event = {"type": "tool_call_update", "toolCallId": identity, "toolName": "use_tool",
                "status": "completed", "rawOutput": wrapped}
            apply_grok_event(out, event, state=state, cwd=cwd)
            apply_grok_event(out, event, state=state, cwd=cwd)

    def test_external_current_and_historical_attachments_publish_once_in_all_providers(self):
        outside = self.folder / "documento allegato è.pdf"
        outside.write_bytes(b"%PDF-1.7\nEXTERNAL_PRIVATE_CONTENT")
        for historical in (False, True):
            scope = self.attachment_scope({"path": str(outside), "name": outside.name}, historical=historical)
            with patch("engine.chat_isolation._private_paths", return_value=()), chat_isolation(scope):
                for provider in ("claude", "grok", "codex"):
                    with self.subTest(provider=provider, historical=historical):
                        out, state = Transcript(), {}
                        self.provider_file_result(provider, out, state, outside)
                        self.provider_file_result(provider, out, state, outside, identity="file-2")
                        expected = ':codex-file-citation{path=' + json.dumps(str(outside.resolve())) + ' purpose="output"}'
                        self.assertEqual(out.answer_text().count(expected), 1)
                        self.assertNotIn("EXTERNAL_PRIVATE_CONTENT", out.text())
                        self.assertFalse((self.project / outside.name).exists())

    def test_external_file_without_attachment_grant_never_publishes_in_any_provider(self):
        outside = self.folder / "not-attached.pdf"
        outside.write_bytes(b"%PDF-1.7\nUNATTACHED_CONTENT")
        scope = self.attachment_scope()
        # A readable path (including a selected-chat file) alone is not a
        # current-user attachment and must not authorize external publication.
        scope["read_paths"].append(str(outside.resolve()))
        with patch("engine.chat_isolation._private_paths", return_value=()), chat_isolation(scope):
            for provider in ("claude", "grok", "codex"):
                with self.subTest(provider=provider):
                    out, state = Transcript(), {}
                    self.provider_file_result(provider, out, state, outside)
                    self.assertEqual(out.answer_text(), "")

    def test_attached_folder_allows_children_but_not_symlink_escape(self):
        folder = self.folder / "attached-folder"
        folder.mkdir()
        nested = folder / "subfolder" / "report.pdf"
        nested.parent.mkdir()
        nested.write_bytes(b"%PDF-1.7")
        unrelated = self.folder / "secret.pdf"
        unrelated.write_bytes(b"%PDF-1.7")
        escape = folder / "escape.pdf"
        escape.symlink_to(unrelated)
        scope = self.attachment_scope({"path": str(folder), "kind": "folder", "name": folder.name})
        with patch("engine.chat_isolation._private_paths", return_value=()), chat_isolation(scope):
            self.assertEqual(_chat_previews(self.metadata(nested, "file"), FILE_TOOL, self.project),
                             [(str(nested.resolve()), "file")])
            for rejected in (folder, unrelated, escape):
                self.assertEqual(_chat_previews(self.metadata(rejected, "file"), FILE_TOOL, self.project), [])

    def test_attached_html_uses_show_file_and_keeps_error_results_private(self):
        outside = self.folder / "attached.html"
        outside.write_text("<p>PRIVATE_ATTACHMENT_HTML</p>", encoding="utf-8")
        scope = self.attachment_scope({"path": str(outside), "name": outside.name})
        with patch("engine.chat_isolation._private_paths", return_value=()), chat_isolation(scope):
            self.assertEqual(_chat_previews(self.metadata(outside), HTML_TOOL, self.project), [])
            for provider in ("claude", "grok", "codex"):
                with self.subTest(provider=provider):
                    out, state = Transcript(), {}
                    self.provider_file_result(provider, out, state, outside, error=True)
                    self.assertEqual(out.answer_text(), "")
                    self.provider_file_result(provider, out, state, outside, identity="file-success")
                    self.assertEqual(out.answer_text().count(VISUALIZE), 1)
                    self.assertNotIn("PRIVATE_ATTACHMENT_HTML", out.text())

    def test_removed_attachment_and_retargeted_symlink_are_not_published(self):
        attached = self.folder / "attached.pdf"
        attached.write_bytes(b"%PDF-1.7")
        scope = self.attachment_scope({"path": str(attached), "name": attached.name})
        attached.unlink()
        with patch("engine.chat_isolation._private_paths", return_value=()), chat_isolation(scope):
            self.assertEqual(_chat_previews(self.metadata(attached, "file"), FILE_TOOL, self.project), [])
            outside = self.folder / "different.pdf"
            outside.write_bytes(b"%PDF-1.7")
            attached.symlink_to(outside)
            self.assertEqual(_chat_previews(self.metadata(attached, "file"), FILE_TOOL, self.project), [])

    def test_original_external_alias_is_preserved_and_canonical_duplicate_is_suppressed(self):
        target = self.folder / "documento originale.pdf"
        target.write_bytes(b"%PDF-1.7\nPRIVATE_EXTERNAL_ALIAS_CONTENT")
        alias = self.folder / "Allegato selezionato.pdf"
        alias.symlink_to(target)
        # The host snapshots the selected alias and its original target.
        scope = self.attachment_scope({"path": str(alias), "name": alias.name,
                                       "realPath": str(target.resolve())})
        with patch("engine.chat_isolation._private_paths", return_value=()), chat_isolation(scope):
            for provider in ("claude", "grok", "codex"):
                with self.subTest(provider=provider):
                    out, state = Transcript(), {}
                    self.provider_file_result(provider, out, state, alias)
                    self.provider_file_result(provider, out, state, target, identity="canonical")
                    expected = ':codex-file-citation{path=' + json.dumps(str(alias)) + ' purpose="output"}'
                    self.assertEqual(out.answer_text().count(expected), 1)
                    self.assertEqual(out.answer_text().count(":codex-file-citation"), 1)
                    self.assertNotIn("PRIVATE_EXTERNAL_ALIAS_CONTENT", out.text())

    def test_claude_flattened_and_serialized_external_results_publish_once(self):
        outside = self.folder / "documento Claude.pdf"
        outside.write_bytes(b"%PDF-1.7")
        scope = self.attachment_scope({"path": str(outside), "name": outside.name})
        metadata = self.metadata(outside, "file")
        shapes = [
            metadata,
            [{"type": "text", "text": json.dumps(metadata)}],
            [{"type": "text", "text": json.dumps({"structuredContent": metadata})}],
            {"structured_content": metadata, "content": []},
        ]
        with patch("engine.chat_isolation._private_paths", return_value=()), chat_isolation(scope):
            for index, shape in enumerate(shapes):
                with self.subTest(shape=index):
                    self.out, self.state = Transcript(), {}
                    self.call(FILE_TOOL)
                    self.result(shape)
                    self.result(shape)
                    self.assertEqual(self.out.answer_text().count(":codex-file-citation"), 1)
                    self.assertIn(json.dumps(str(outside)), self.out.answer_text())

    def test_codex_app_server_accepts_external_mcp_result_after_native_normalization(self):
        from engine.codex_permissions import CodexProtocol
        from engine.context import ContextTracker

        outside = self.folder / "documento Codex.pdf"
        outside.write_bytes(b"%PDF-1.7")
        scope = self.attachment_scope({"path": str(outside), "name": outside.name})
        with patch("engine.chat_isolation._private_paths", return_value=()), chat_isolation(scope):
            for error in (False, True):
                with self.subTest(error=error):
                    out = Transcript()
                    protocol = CodexProtocol(out, ContextTracker("openai", "offline-model"), str(self.project))
                    item = {"id": "file-result", "type": "mcpToolCall", "server": "YAAM_chat",
                            "tool": "show_file", "arguments": {"path": str(outside)},
                            "status": "completed", "result": {
                                "structuredContent": self.metadata(outside, "file"), "isError": error}}
                    protocol.notification("item/completed", {"item": item})
                    protocol.notification("item/completed", {"item": item})
                    self.assertEqual(out.answer_text().count(":codex-file-citation"), 0 if error else 1)

    def test_external_publication_does_not_bypass_protected_kb_or_other_chat(self):
        kb = self.project / "kb"
        kb.mkdir()
        unselected = kb / "unselected.pdf"
        unselected.write_bytes(b"%PDF-1.7")
        chats = self.project / "chats"
        chats.mkdir(exist_ok=True)
        other = chats / "other.json"
        other.write_text("{}")
        scope = self.attachment_scope()
        with patch("engine.chat_isolation._private_paths", return_value=()), chat_isolation(scope):
            for provider in ("claude", "grok", "codex"):
                for path in (unselected, other):
                    with self.subTest(provider=provider, path=path.name):
                        out, state = Transcript(), {}
                        self.provider_file_result(provider, out, state, path)
                        self.assertEqual(out.answer_text(), "")


if __name__ == "__main__":
    unittest.main()
