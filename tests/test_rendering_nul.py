"""Binary tool output must not hide the following reply at the QuickJS boundary."""
import json
import unittest

from engine.rendering import render_content, render_output
from engine.transcript import parse_transcript


class RenderingNulTests(unittest.TestCase):
    def test_nul_in_pdf_tool_output_preserves_final_answer_and_source_ranges(self):
        source = ("<<<YAAM_TOOL:Result · run_command>>>\n"
                  "```\nPDF stream: (\x00)Tj 😀\n```\n<<<END_YAAM_TOOL>>>\n"
                  "<<<YAAM_THINK>>>\nVerified.\n<<<END_YAAM_THINK>>>\n"
                  "Ho completato il lavoro.")
        for ending in ("\n", "\r\n"):
            value = source.replace("\n", ending)
            for ranges in (False, True):
                with self.subTest(ending=ending, ranges=ranges):
                    rendered = render_content({"op": "transcript", "source": value,
                                               "options": {"sourceRanges": ranges}})["value"]
                    self.assertEqual(rendered, parse_transcript(value, source_ranges=ranges))
            self.assertEqual(render_content({"op": "answer", "source": value})["value"],
                             "Ho completato il lavoro.")
            html = render_output(value, groupActivity=True)
            self.assertIn("Ho completato il lavoro.", html[html.rfind("</details>"):])

    def test_nul_before_thinking_tools_and_inside_answer_does_not_truncate(self):
        for source in ("Prima\x00dopo", "\x00\n<<<YAAM_THINK>>>\nPensiero\n<<<END_YAAM_THINK>>>\nFine",
                       "<<<YAAM_THINK>>>\nA\x00B\n<<<END_YAAM_THINK>>>\nFine"):
            with self.subTest(source=source):
                self.assertEqual(render_content({"op": "transcript", "source": source})["value"],
                                 parse_transcript(source))

    def test_context_estimate_requests_only_chunks_after_the_last_activity(self):
        tool = "<<<YAAM_TOOL:read>>>\nlog\n<<<END_YAAM_TOOL>>>"
        for source in ("Solo risposta", tool, "Prima\n" + tool + "\nDopo 😀", tool + "\n" + tool):
            with self.subTest(source=source):
                chunks = parse_transcript(source, source_ranges=True)
                last = max((i for i, row in enumerate(chunks) if row["type"] != "md"), default=-1)
                result = render_content({"op": "transcript", "source": source,
                                         "options": {"afterActivity": True, "sourceRanges": True}})
                self.assertEqual(result, {"ok": True, "value": chunks[last + 1:]})

    def test_context_prompt_keeps_the_answer_after_binary_tool_output(self):
        source = "<<<YAAM_TOOL:read>>>\n```\na\x00b\n```\n<<<END_YAAM_TOOL>>>\nRisultato verificato."
        result = render_content({"op": "chat_context", "messages": [
            {"role": "user", "content": "Verifica."}, {"role": "assistant", "content": source}],
            "entry": {"text": "Continua."}})["value"]
        self.assertIn("Risultato verificato.", result["prompt"])
        self.assertNotIn("a\x00b", result["prompt"])


if __name__ == "__main__":
    unittest.main()
