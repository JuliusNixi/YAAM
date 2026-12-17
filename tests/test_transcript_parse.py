import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine.schema import _run_output_name_ok, _validate_run_outputs
from engine.transcript import answer_text, parse_payload, parse_transcript

ROOT = Path(__file__).resolve().parents[1]


class TranscriptParseTests(unittest.TestCase):
    def test_optional_quote_ranges_refer_to_original_utf16_sections(self):
        from engine.rendering import render_content
        source = ('Prima 😀 **parte**.\n<<<YAAM_TOOL:Ripeti>>>Ripeti'
                  '<<<END_YAAM_TOOL>>>\nRipeti\n<<<YAAM_TOOL:Attesa>>>```\nin corso')
        for value in [source, source.replace('\n', '\r\n'), source.replace('\n', '\r'),
                      source + '\n<<<END_YAAM_TOOL>>>\nFine\n<<<YAAM_']:
            chunks = parse_transcript(value, source_ranges=True)
            encoded = value.encode('utf-16-le')
            for chunk in chunks:
                span = chunk['sourceRange']
                self.assertEqual(encoded[span['start']*2:span['end']*2].decode('utf-16-le').replace('\r\n', '\n').replace('\r', '\n'), chunk['text'])
                self.assertNotIn('_source_span', chunk)
            self.assertEqual([{key: val for key, val in chunk.items() if key != 'sourceRange'} for chunk in chunks],
                             parse_transcript(value))
            self.assertEqual(render_content({'op': 'transcript', 'source': value, 'options': {'sourceRanges': True}})['value'], chunks)
        self.assertEqual(parse_transcript(source, source_ranges=True)[1]['sourceRange']['start'],
                         len('Prima 😀 **parte**.\n<<<YAAM_TOOL:Ripeti>>>'.encode('utf-16-le')) // 2)
        for changed in [json.dumps([{'type': 'text', 'text': 'Answer'}])]:
            self.assertTrue(all('sourceRange' not in chunk for chunk in parse_transcript(changed, source_ranges=True)))

    def test_legacy_listing_image_is_removed_from_shared_parse_and_render(self):
        from engine.rendering import render_output
        path = "/project/src/assets/icons/provider.png"
        source = (
            "<<<YAAM_TOOL:Shell>>>\n```\nrg --files /project\n```\n<<<END_YAAM_TOOL>>>\n"
            f"<<<YAAM_TOOL:Result · Shell>>>\n```\n{path}\n/project/app.py\n```\n<<<END_YAAM_TOOL>>>\n"
            f'\n![image](data:image/png;base64,YQ== "{path}")\n\n'
            "<<<YAAM_TOOL:Shell>>>\nNext inspection\n<<<END_YAAM_TOOL>>>\nDone"
        )
        chunks = parse_transcript(source)
        self.assertEqual([chunk["type"] for chunk in chunks], ["tool", "tool", "tool", "md"])
        self.assertEqual(answer_text(source), "Done")
        self.assertIn(path, chunks[1]["text"])
        self.assertNotIn("<img", render_output(source))
        from engine.print_dialog import render_page
        labels = {"Reasoning and tools": "Ragionamento e strumenti"}
        with patch('engine.print_dialog.ui_catalog', return_value={'language': 'it', 'translations': labels}):
            page = render_page(source)
        payload = json.loads(page.rsplit("const payload = ", 1)[1].split(";\n", 1)[0])
        self.assertEqual(payload["html"], render_output(source, groupActivity=True, labels=labels))
        self.assertIn("Ragionamento e strumenti", payload["html"])
        self.assertNotIn("<img", payload["html"])
        # An unfinished next protocol marker must take the same filtered path.
        self.assertNotIn("data:image", str(parse_transcript(source + "\n<<<YAAM_")))

    def test_legacy_qwen_hook_denials_leave_the_answer_and_auth_retries_are_described(self):
        from engine.rendering import render_content
        tool = "mcp__YAAM_task_chat_sys__create_task"
        challenge = ("YAAM_AUTH_CHALLENGE=[authentication retry]; Retry this exact YAAM tool call with unchanged "
                     "arguments and add the authentication field containing this opaque value. This first call was "
                     "not executed. Use only your own challenge; if the retry fails, report the error.")
        denial = "YAAM blocked this: this chat may not read ~/kb/Secret.md. It reads only its own folder."
        authored = "✗ **PreToolUse blocked**: read_file - a quotation, not the notice of a denied call."
        # The layout of saved Qwen ACP turns: the notice sits between the call
        # and its error; with a native approval it precedes the call itself.
        source = (
            "Leggo il file.\n\n"
            f"<<<YAAM_TOOL:{tool}>>>\n```\n{{\"text\": \"A\"}}\n```\n<<<END_YAAM_TOOL>>>\n\n\n"
            f"✗ **PreToolUse blocked**: {tool} - {challenge}\n\n"
            f"<<<YAAM_TOOL:Error · {tool}>>>\n```\n{challenge}\n```\n<<<END_YAAM_TOOL>>>\n\n\n"
            f"Riprovo.\n\n✗ **PreToolUse blocked**: read_file - {denial}\n\n"
            "<<<YAAM_TOOL:read_file>>>\n`~/kb/Secret.md`\n<<<END_YAAM_TOOL>>>\n\n\n"
            f"<<<YAAM_TOOL:Error · read_file>>>\n```\n{denial}\n```\n<<<END_YAAM_TOOL>>>\n\n\n"
            f"Fatto.\n{authored}")
        chunks = parse_transcript(source)
        self.assertEqual([chunk["type"] for chunk in chunks], ["md", "tool", "tool", "md", "tool", "tool", "md"])
        self.assertEqual(chunks[2].get("note"), "yaam-auth-retry")
        self.assertNotIn("note", chunks[5])
        self.assertIn(challenge, chunks[2]["text"])
        answer = answer_text(source)
        self.assertEqual(answer.count("PreToolUse blocked"), 1)
        self.assertTrue(answer.startswith("Leggo il file.") and answer.endswith(authored))
        self.assertIn("Riprovo.", answer)
        self.assertNotIn("YAAM_AUTH_CHALLENGE", answer)
        labels = {"Reasoning and tools": "Ragionamento e strumenti", "YAAM authentication": "Autenticazione YAAM",
                  "YAAM asked the model to repeat this call with a one-time authentication code. This first attempt was not executed.":
                  "YAAM ha chiesto al modello di ripetere questa chiamata con un codice di autenticazione monouso. "
                  "Questo primo tentativo non è stato eseguito."}
        html = render_content({"op": "output", "source": source, "options": {"groupActivity": True}, "labels": labels})["value"]
        self.assertIn(f"<summary>Autenticazione YAAM · {tool}</summary>", html)
        self.assertIn("Questo primo tentativo non è stato eseguito.", html)
        self.assertNotIn("YAAM_AUTH_CHALLENGE", html)
        self.assertIn("<summary>Error · read_file</summary>", html)
        self.assertEqual(html.count("PreToolUse blocked"), 1)
        # Tool disclosure keys still count every saved tool block.
        self.assertIn('data-chat-disclosure-key="tool:3"', html)

    def test_legacy_cleanup_preserves_authored_and_generated_images(self):
        path = "/project/src/assets/icons/provider.png"
        image = f'![image](data:image/png;base64,YQ== "{path}")\n'
        for command, result, body in (
            ("python generate.py", path, image),
            ("rg --files /project", path, "Requested preview:\n" + image),
            ("rg --files /project", "File: " + path, image),
            ("rg --files /project", path, image.replace("[image]", "[Requested icon]")),
            ("rg --files /project", path, "```md\n" + image + "```"),
        ):
            with self.subTest(command=command, body=body):
                source = (f"<<<YAAM_TOOL:Shell>>>\n{command}\n<<<END_YAAM_TOOL>>>\n"
                          f"<<<YAAM_TOOL:Result · Shell>>>\n{result}\n<<<END_YAAM_TOOL>>>\n" + body)
                self.assertEqual(answer_text(source), body.strip())
        self.assertEqual(answer_text(image), image.strip())

    def test_pascal_text_json_unwraps_to_the_visible_answer(self):
        source = json.dumps({"type": "Text", "text": "**Subagent started**\n\nAll tests passed."}, indent=2)
        chunks = parse_transcript(source)
        self.assertEqual([chunk["type"] for chunk in chunks], ["md"])
        self.assertEqual(answer_text(source), "**Subagent started**\n\nAll tests passed.")
        self.assertNotIn('"type"', chunks[0]["text"])

    def test_splits_thinking_tools_and_answer(self):
        source = (
            "<<<YAAM_THINK>>>\nprivate thought\n<<<END_YAAM_THINK>>>\n"
            "<<<YAAM_TOOL:Shell>>>\nls\n<<<END_YAAM_TOOL>>>\n"
            "Ciao Luca!"
        )
        chunks = parse_transcript(source)
        kinds = [chunk["type"] for chunk in chunks]
        self.assertEqual(kinds, ["thinking", "tool", "md"])
        self.assertEqual(chunks[1]["title"], "Shell")
        self.assertEqual(answer_text(source), "Ciao Luca!")

    def test_previous_brand_markers_still_split_the_transcript(self):
        source = (
            "<<<BDNF_THINK>>>\nprivate thought\n<<<END_BDNF_THINK>>>\n"
            "<<<BDNF_TOOL:Shell>>>\nls\n<<<END_BDNF_TOOL>>>\n"
            "Ciao Luca!"
        )
        chunks = parse_transcript(source)
        self.assertEqual([chunk["type"] for chunk in chunks], ["thinking", "tool", "md"])
        self.assertEqual(chunks[1]["title"], "Shell")
        self.assertEqual(answer_text(source), "Ciao Luca!")
        fenced = "```js\n<<<BDNF_THINK>>>\nsecret\n<<<END_BDNF_THINK>>>\n```\nVisible"
        self.assertEqual([chunk["type"] for chunk in parse_transcript(fenced)], ["md"])
        self.assertIn("<<<BDNF_THINK>>>", parse_transcript(fenced)[0]["text"])

    def test_code_fence_keeps_protocol_markers_literal(self):
        source = "```js\n<<<YAAM_THINK>>>\nsecret\n<<<END_YAAM_THINK>>>\n```\nVisible"
        chunks = parse_transcript(source)
        self.assertEqual([chunk["type"] for chunk in chunks], ["md"])
        self.assertIn("<<<YAAM_THINK>>>", chunks[0]["text"])
        self.assertEqual(answer_text(source).count("Visible"), 1)

    def test_cli_parse_transcript_round_trip(self):
        payload = {"text": "<<<YAAM_THINK>>>\nhmm\n<<<END_YAAM_THINK>>>\n**ok**"}
        child = subprocess.run(
            [sys.executable, "-m", "engine", "parse-transcript"],
            cwd=ROOT,
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(child.returncode, 0, child.stderr)
        result = json.loads(child.stdout)
        self.assertTrue(result["ok"])
        self.assertEqual(result["answer"].strip(), "**ok**")
        self.assertEqual([chunk["type"] for chunk in result["chunks"]], ["thinking", "md"])

    def test_llm_transcript_sidecars_are_valid_run_outputs(self):
        self.assertTrue(_run_output_name_ok("Pietro-transcript.txt"))
        self.assertTrue(_run_output_name_ok("Agent-transcript.TXT"))
        for name in (
            "Pietro-transcript.md",
            "Pietro-transcripts.txt",
            "-transcript.txt",
            "Pietro-transcript.json",
            "Pietro--transcript.txt",
        ):
            self.assertFalse(_run_output_name_ok(name), name)
        folder = Path(tempfile.mkdtemp())
        try:
            (folder / "Pietro.txt").write_text("answer", encoding="utf-8")
            (folder / "Pietro-transcript.txt").write_text("full", encoding="utf-8")
            self.assertEqual(_validate_run_outputs(folder, "1789678651365"), [])
        finally:
            for path in folder.iterdir():
                path.unlink()
            folder.rmdir()

    def test_parse_payload_accepts_plain_text(self):
        result = parse_payload({"text": "plain"})
        self.assertEqual(result["chunks"][0]["type"], "md")
        self.assertEqual(result["answer"], "plain")

    def test_a_page_replaced_by_show_html_is_hidden_everywhere_it_is_read(self):
        from engine.rendering import render_output
        mark = lambda path, **extra: "\ue200visualize\ue202" + json.dumps({"path": path, **extra}) + "\ue201"
        draft, final, other = "/p/out/preview-a.html", "/p/out/preview-b.html", "/p/out/preview-c.html"
        tool = "<<<YAAM_TOOL:Result · show_html>>>\n```\n{}\n```\n<<<END_YAAM_TOOL>>>\n"
        source = (f"Preparo il quiz.\n\n{tool}\n{mark(draft)}\n\n<<<YAAM_THINK>>>\nFix a typo.\n<<<END_YAAM_THINK>>>\n\n"
                  f"{tool}\n{mark(final, replaces=draft)}\n\n{mark(other)}\n\n"
                  f"Esempio: `{mark(draft)}`\n\n```\n{mark(draft)}\n```\n\nEcco il quiz.")
        answer = answer_text(source)
        self.assertEqual(source.count(mark(draft)), 3)
        self.assertEqual(answer.count(mark(draft)), 2, "only the two literal examples stay")
        self.assertIn(mark(final, replaces=draft), answer)
        self.assertIn(mark(other), answer)
        html = render_output(source, groupActivity=True)
        self.assertEqual(html.count('data-preview-path="/p/out/preview-a.html"'), 0)
        self.assertEqual(html.count('data-preview-path="/p/out/preview-b.html"'), 1)
        self.assertEqual(html.count('data-preview-path="/p/out/preview-c.html"'), 1)
        # Without a replacement every page stays, including an escaped marker.
        plain = f"{mark(draft)}\n\n{mark(final)}\n\n\\{mark(other, replaces=draft)}"
        self.assertEqual(parse_transcript(plain), [{"type": "md", "text": plain, "complete": True}])
        # A chunk left with only the replaced page disappears; the others remain.
        chunks = parse_transcript(f"{mark(draft)}\n\n{tool}{mark(final, replaces=draft)}")
        self.assertEqual([chunk["type"] for chunk in chunks], ["tool", "md"])
