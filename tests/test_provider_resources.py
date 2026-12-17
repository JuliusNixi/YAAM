"""Real binary fixtures for the shared parser; no provider or network calls."""
import base64
import io
import json
import os
import tempfile
import unittest
import wave
import zipfile
from pathlib import Path

from engine.stream import Transcript, apply_claude_event, apply_codex_event, apply_grok_event, attach_generated_media, extract_files, extract_images

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=")
SVG = b'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="red"/></svg>'
# One black 16x16 MPEG-4 frame, generated offline once; tests need no encoder.
MP4 = base64.b64decode(
    "AAAAIGZ0eXBpc29tAAACAGlzb21pc282aXNvMm1wNDEAAAMsbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAAAAAQAA"
    "AQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    "AAAAAgAAAi90cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAA"
    "AAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAHLbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAAABVxAAA"
    "AAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABdm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAA"
    "AAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAATZzdGJsAAAA6nN0c2QAAAAAAAAAAQAAANptcDR2AAAA"
    "AAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABE0xhdmM2Mi4xMS4xMDAgbXBlZzQAAAAAAAAAAAAAAAAA"
    "GP//AAAAYGVzZHMAAAAAA4CAgE8AAQAEgICAQSARAAAAAAMNQAADDUAFgICALwAAAbABAAABtYkTAAABAAAAASAAxI2IAA0A"
    "hAIUYwAAAbJMYXZjNjIuMTEuMTAwBoCAgAECAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAADDUAAAw1AAAAAEHN0dHMA"
    "AAAAAAAAAAAAABBzdHNjAAAAAAAAAAAAAAAUc3RzegAAAAAAAAAAAAAAAAAAABBzdGNvAAAAAAAAAAAAAAAobXZleAAAACB0"
    "cmV4AAAAAAAAAAEAAAABAAAAAAAAAAAAAAAAAAAAYXVkdGEAAABZbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwA"
    "AAAAAAAAAAAAAAAsaWxzdAAAACSpdG9vAAAAHGRhdGEAAAABAAAAAExhdmY2Mi4zLjEwMAAAAHBtb29mAAAAEG1maGQAAAAA"
    "AAAAAQAAAFh0cmFmAAAAJHRmaGQAAAA5AAAAAQAAAAAAAANMAABAAAAAABEBAQAAAAAAFHRmZHQBAAAAAAAAAAAAAAAAAAAY"
    "dHJ1bgAAAAUAAAABAAAAeAIAAAAAAAAZbWRhdAAAAbMAEAcAAAG2FgUYI9t+AAAAQ21mcmEAAAArdGZyYQEAAAAAAAABAAAA"
    "AAAAAAEAAAAAAAAAAAAAAAAAAANMAQEBAAAAEG1mcm8AAAAAAAAAQw=="
)


def wav_bytes():
    output = io.BytesIO()
    with wave.open(output, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(8000)
        audio.writeframes(b"\0\0" * 80)
    return output.getvalue()


def pdf_bytes():
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>", b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>"]
    result, offsets = b"%PDF-1.4\n", [0]
    for number, content in enumerate(objects, 1):
        offsets.append(len(result))
        result += f"{number} 0 obj\n".encode() + content + b"\nendobj\n"
    xref = len(result)
    result += b"xref\n0 4\n0000000000 65535 f \n"
    result += b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets[1:])
    return result + f"trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()


def office_bytes(kind):
    """Minimal OOXML ZIP documents with actual document parts and relationships."""
    office_rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    package_rel = "http://schemas.openxmlformats.org/package/2006/relationships"
    if kind == "docx":
        main = "word/document.xml"
        content_type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
        parts = {main: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>YAAM resource fixture</w:t></w:r></w:p><w:sectPr/></w:body></w:document>'}
        extra_types = {}
    elif kind == "xlsx":
        main = "xl/workbook.xml"
        content_type = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"
        parts = {
            main: f'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="{office_rel}"><sheets><sheet name="Fixture" sheetId="1" r:id="rId1"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels": f'<Relationships xmlns="{package_rel}"><Relationship Id="rId1" Type="{office_rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
            "xl/worksheets/sheet1.xml": '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>YAAM resource fixture</t></is></c></row></sheetData></worksheet>',
        }
        extra_types = {"xl/worksheets/sheet1.xml": "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"}
    else:
        main = "ppt/presentation.xml"
        content_type = "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"
        parts = {
            main: f'<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="{office_rel}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>',
            "ppt/_rels/presentation.xml.rels": f'<Relationships xmlns="{package_rel}"><Relationship Id="rId1" Type="{office_rel}/slide" Target="slides/slide1.xml"/></Relationships>',
            "ppt/slides/slide1.xml": '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld name="Fixture"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>',
        }
        extra_types = {"ppt/slides/slide1.xml": "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"}
    overrides = {main: content_type, **extra_types}
    parts["[Content_Types].xml"] = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' + ''.join(f'<Override PartName="/{name}" ContentType="{mime}"/>' for name, mime in overrides.items()) + '</Types>'
    parts["_rels/.rels"] = f'<Relationships xmlns="{package_rel}"><Relationship Id="rId1" Type="{office_rel}/officeDocument" Target="{main}"/></Relationships>'
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, content in parts.items():
            archive.writestr(zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0)), content.encode())
    return output.getvalue()


def apply_result(provider, out, payload, root, state):
    if provider == "claude":
        event = {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "resource", "content": payload}]}}
        apply_claude_event(out, event, state, cwd=root)
    elif provider == "openai":
        event = {"type": "item.completed", "item": {"id": "resource", "type": "mcp_tool_call", "tool": "files", "result": {"content": payload}}}
        apply_codex_event(out, event, state, cwd=root)
    else:
        event = {"type": "tool_call_update", "toolCallId": "resource", "toolName": "files", "rawOutput": {"content": payload}}
        apply_grok_event(out, event, state=state, cwd=root)


class ProviderResourceTests(unittest.TestCase):
    def test_mime_identifies_opaque_images_and_rejects_nonimages(self):
        opaque = "https://example.test/asset?id=1"
        self.assertEqual(extract_images({"type": "resource_link", "uri": opaque, "mimeType": "image/png"}), [opaque])
        for mime, suffix in (("application/pdf", "pdf"), ("audio/wav", "wav"), ("video/mp4", "mp4")):
            with self.subTest(mime=mime):
                self.assertEqual(extract_images({"type": "resource_link", "uri": f"https://example.test/file.{suffix}", "mimeType": mime}), [])
                self.assertEqual(extract_images({"type": "resource_link", "uri": "https://example.test/wrong.png", "mimeType": mime}), [])
        self.assertEqual(extract_files({"type": "resource_link", "uri": "https://example.test/image.png"}), [])

    def test_mime_identifies_local_opaque_image_and_embedded_blob_wins_over_uri(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "opaque"
            path.write_bytes(PNG)
            expected = "data:image/png;base64," + base64.b64encode(PNG).decode()
            self.assertEqual(extract_images({"type": "resource_link", "uri": path.as_uri(), "mimeType": "image/png"}, cwd=folder), [expected])
            resource = {"type": "resource", "resource": {"mimeType": "image/png", "blob": base64.b64encode(PNG).decode(), "uri": "https://example.test/image.png"}}
            self.assertEqual(extract_images(resource), [expected])

    def test_real_binary_resources_survive_all_provider_adapters(self):
        samples = [("audio/wav", wav_bytes(), ".wav"), ("video/mp4", MP4, ".mp4"), ("application/pdf", pdf_bytes(), ".pdf"), ("image/svg+xml", SVG, ".svg")]
        samples.extend([
            ("application/vnd.openxmlformats-officedocument.wordprocessingml.document", office_bytes("docx"), ".docx"),
            ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", office_bytes("xlsx"), ".xlsx"),
            ("application/vnd.openxmlformats-officedocument.presentationml.presentation", office_bytes("pptx"), ".pptx"),
        ])
        for provider in ("openai", "claude", "grok"):
            with self.subTest(provider=provider), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                payload = [{"type": "resource", "resource": {"mimeType": mime, "blob": base64.b64encode(data).decode()}} for mime, data, _ext in samples]
                out, state = Transcript(), {}
                apply_result(provider, out, payload, root, state)
                before = out.text()
                apply_result(provider, out, payload, root, state)
                self.assertEqual(out.text(), before)
                self.assertNotIn("![", out.answer_text())
                self.assertNotIn(";base64,", out.text())
                for mime, data, extension in samples:
                    files = list((root / "YAAM-data" / "media").glob("*" + extension))
                    self.assertEqual(len(files), 1)
                    self.assertEqual(files[0].read_bytes(), data)
                    self.assertIn(files[0].resolve().as_uri(), out.answer_text())
                    self.assertIn(mime, out.answer_text())

    def test_audio_video_items_keep_bytes_without_image_placeholders(self):
        with tempfile.TemporaryDirectory() as folder:
            for kind, mime, content in (("audio", "audio/wav", wav_bytes()), ("video", "video/mp4", MP4)):
                out = Transcript()
                apply_grok_event(out, {"type": kind, "mimeType": mime, "data": base64.b64encode(content).decode()}, cwd=folder)
                self.assertNotIn("![", out.text())
                self.assertIn("file://", out.answer_text())
                stored = next((Path(folder) / "YAAM-data" / "media").glob("*." + ("wav" if kind == "audio" else "mp4")))
                self.assertEqual(stored.read_bytes(), content)

    def test_custom_mcp_uris_and_nonimage_http_links_remain_references(self):
        out = Transcript()
        payload = [{"type": "resource_link", "name": "Preview", "mimeType": "image/png", "uri": "mcp-resource://images/opaque"}, {"type": "resource_link", "name": "Report", "mimeType": "application/pdf", "uri": "https://example.test/download?id=1"}]
        apply_result("openai", out, payload, None, {})
        self.assertNotIn("![", out.answer_text())
        self.assertIn("`mcp-resource://images/opaque`", out.answer_text())
        self.assertIn("[Report](https://example.test/download?id=1)", out.answer_text())

    def test_generated_nonimage_file_is_a_visible_local_reference(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "videos").mkdir()
            video = root / "videos" / "clip.mp4"
            video.write_bytes(MP4)
            os.utime(video, (30, 30))
            out = Transcript()
            attach_generated_media(out, cwd=root, state={"since": 20, "generated_media": True})
            self.assertIn(video.resolve().as_uri(), out.answer_text())
            self.assertNotIn("![", out.answer_text())
            self.assertEqual(video.read_bytes(), MP4)

    def test_literal_code_paths_are_not_emitted_as_files(self):
        self.assertEqual(extract_files("```sh\ncat /tmp/document.pdf\n```\n`/tmp/song.wav`"), [])
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(extract_files("Potrei creare relazione.pdf", cwd=folder), [])
            self.assertEqual(extract_files("relazione.pdf", cwd=folder), [])

    def test_existing_paths_in_prose_or_untyped_output_are_not_attachments(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            package = root / "node_modules" / "fixture" / "package.json"
            package.parent.mkdir(parents=True)
            package.write_text('{"name":"fixture"}')
            report = root / "report.pdf"
            report.write_bytes(pdf_bytes())
            listing = f"{package}\n{report}\n"
            for payload in (
                str(package), package.as_uri(), "report.pdf", listing,
                f"Ho controllato {package} e letto {report}.",
                {"type": "text", "text": listing},
                {"stdout": listing, "output": listing, "path": str(package)},
                {"content": [{"text": listing}, {"file_path": str(report)}]},
                f'{{"path": "{package}"}}',
            ):
                with self.subTest(payload=payload):
                    self.assertEqual(extract_files(payload, cwd=root), [])

    def test_shell_listing_stays_in_tool_details_for_all_providers(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            packages = [root / "node_modules" / name / "package.json" for name in ("first", "second")]
            for package in packages:
                package.parent.mkdir(parents=True)
                package.write_text('{"name":"fixture"}')
            listing = "\n".join(map(str, packages)) + "\n"
            for provider in ("openai", "claude", "grok"):
                with self.subTest(provider=provider):
                    out, state = Transcript(), {}
                    if provider == "openai":
                        apply_codex_event(out, {"type": "item.completed", "item": {
                            "id": "listing", "type": "command_execution", "command": "find node_modules -name package.json",
                            "aggregated_output": listing, "exit_code": 0,
                        }}, state, cwd=root)
                    else:
                        apply_result(provider, out, listing, root, state)
                    self.assertIn(listing.strip(), out.text())
                    self.assertEqual(out.answer_text(), "")
                    attach_generated_media(out, cwd=root, state=state)
                    self.assertEqual(out.answer_text(), "")
                    self.assertNotIn("File: ", out.text())

    def test_shell_json_is_text_not_a_file_resource_for_all_providers(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            package = root / "node_modules" / "fixture" / "package.json"
            package.parent.mkdir(parents=True)
            package.write_text('{"name":"fixture"}')
            examples = [
                {"type": "file", "path": str(package)},
                [{"type": "resource_link", "uri": package.as_uri()}],
                {"content": [{"type": "document", "source": {"type": "file", "path": str(package)}}]},
                {"type": "resource", "resource": {"mimeType": "application/pdf", "blob": base64.b64encode(pdf_bytes()).decode()}},
            ]
            for provider in ("openai", "claude", "grok"):
                for example in examples:
                    with self.subTest(provider=provider, example=example):
                        printed = json.dumps(example)
                        out, state = Transcript(), {}
                        if provider == "openai":
                            apply_codex_event(out, {"type": "item.completed", "item": {
                                "id": "shell", "type": "command_execution", "command": "cat example.json",
                                "aggregated_output": printed, "exit_code": 0,
                            }}, state, cwd=root)
                        elif provider == "claude":
                            apply_claude_event(out, {"type": "assistant", "message": {"content": [
                                {"type": "tool_use", "id": "shell", "name": "Bash", "input": {"command": "cat example.json"}},
                            ]}}, state, cwd=root)
                            apply_claude_event(out, {"type": "user", "message": {"content": [
                                {"type": "tool_result", "tool_use_id": "shell", "content": [{"type": "text", "text": printed}]},
                            ]}}, state, cwd=root)
                        else:
                            apply_grok_event(out, {"type": "tool_call", "toolCallId": "shell", "toolName": "run_shell_command", "rawInput": {"command": "cat example.json"}}, state=state, cwd=root)
                            # The update inherits the native tool's name.
                            apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "shell", "rawOutput": {"content": [{"type": "text", "text": printed}]}}, state=state, cwd=root)
                        self.assertIn(printed, out.text())
                        attach_generated_media(out, cwd=root, state=state)
                        self.assertEqual(out.answer_text(), "")
                        self.assertNotIn("File: ", out.text())
                        self.assertFalse((root / ".YAAM").exists())
                        self.assertFalse((root / "YAAM-data" / "media").exists())

    def test_grok_execute_kind_survives_updates_with_a_command_title(self):
        printed = json.dumps({"type": "file", "path": "/tmp/example.json"})
        out, state = Transcript(), {}
        apply_grok_event(out, {"type": "tool_call", "toolCallId": "shell", "kind": "execute", "title": "cat example.json", "rawInput": {"command": "cat example.json"}}, state=state)
        apply_grok_event(out, {"type": "tool_call_update", "toolCallId": "shell", "rawOutput": printed}, state=state)
        self.assertIn(printed, out.text())
        self.assertEqual(out.answer_text(), "")

    def test_mcp_json_resource_text_still_declares_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            path = root / "report.pdf"
            path.write_bytes(pdf_bytes())
            text = json.dumps({"type": "resource_link", "uri": path.as_uri(), "name": "Report"})
            for provider in ("openai", "claude", "grok"):
                with self.subTest(provider=provider):
                    out = Transcript()
                    apply_result(provider, out, [{"type": "text", "text": text}], root, {})
                    self.assertIn(f"Report: `{path.as_uri()}`", out.answer_text())
            # A server tool named Shell is still an MCP tool, not CLI stdout.
            out = Transcript()
            apply_codex_event(out, {"type": "item.completed", "item": {
                "id": "mcp", "type": "mcp_tool_call", "tool": "Shell", "result": text,
            }}, {}, cwd=root)
            self.assertIn(f"Report: `{path.as_uri()}`", out.answer_text())

    def test_structured_resources_survive_disabled_text_inference(self):
        path = "file:///tmp/explicit-report.pdf"
        resource = {"type": "resource_link", "uri": path, "name": "Report"}
        self.assertEqual(extract_files(resource, parse_text_json=False), [(path, "Report")])
        self.assertEqual(extract_files(json.dumps(resource), parse_text_json=False), [])

    def test_explicit_typed_paths_still_become_file_references(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            path = root / "report.pdf"
            path.write_bytes(pdf_bytes())
            for payload in (
                {"type": "resource", "resource": {"uri": path.as_uri(), "mimeType": "application/pdf", "name": "Report"}},
                {"type": "resource_link", "uri": path.as_uri(), "name": "Report"},
                *({"type": "file", key: str(path), "name": "Report"} for key in ("path", "file_path", "filePath", "absolute_path", "saved_path", "savedPath")),
                {"type": "document", "source": {"type": "file", "path": str(path)}, "name": "Report"},
            ):
                with self.subTest(payload=payload):
                    self.assertEqual(extract_files(payload, cwd=root), [(path.as_uri(), "Report")])
            for provider in ("openai", "claude", "grok"):
                with self.subTest(provider=provider):
                    out = Transcript()
                    apply_result(provider, out, [{"type": "file", "path": str(path), "name": "Report"}], root, {})
                    self.assertIn(f"Report: `{path.as_uri()}`", out.answer_text())

    def test_final_transcript_does_not_reinterpret_file_examples_as_attachments(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "package.json"
            path.write_text('{"name":"fixture"}')
            text = f'{{"type":"file","path":"{path}"}}'
            out = Transcript()
            out.answer(text)
            before = out.answer_text()
            attach_generated_media(out, cwd=folder, state={})
            self.assertEqual(out.answer_text(), before)
            self.assertNotIn("File: ", out.text())

    def test_malformed_blob_reports_failure_without_partial_file_or_fake_image(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Transcript()
            apply_result("openai", out, [{"type": "resource", "resource": {"mimeType": "application/pdf", "blob": "invalid_base64"}}], folder, {})
            self.assertIn("invalid base64", out.text())
            self.assertNotIn("![", out.text())
            self.assertFalse((Path(folder) / ".YAAM").exists())
            self.assertFalse((Path(folder) / "YAAM-data").exists())


if __name__ == "__main__":
    unittest.main()
