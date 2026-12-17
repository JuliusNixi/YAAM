"""Offline coverage for Codex exec and native app-server web snapshots."""

import unittest
from unittest.mock import patch

from engine.codex_permissions import CodexProtocol
from engine.context import ContextTracker
from engine.stream import Transcript, apply_codex_event


class CodexWebSearchTests(unittest.TestCase):
    def setUp(self):
        self.out, self.state = Transcript(), {}

    def event(self, phase, identity="search", **fields):
        apply_codex_event(self.out, {
            "type": "item." + phase,
            "item": {"id": identity, "type": "web_search", **fields},
        }, self.state)

    def test_empty_start_does_not_consume_completed_query(self):
        self.event("started", query="", action=None)
        self.assertEqual(self.out.text(), "")
        self.event("completed", query="Minecraft Primis skins", action={
            "type": "search", "queries": ["Dempsey skin", "Takeo skin"],
        })
        self.out.close()
        text = self.out.text()
        self.assertEqual(text.count("<<<YAAM_TOOL:Web search>>>"), 1)
        for query in ("Minecraft Primis skins", "Dempsey skin", "Takeo skin"):
            self.assertIn(query, text)
        self.assertEqual(self.out.answer_text(), "")

    def test_exec_query_only_and_repeated_snapshots_remain_deduplicated(self):
        for phase in ("started", "updated", "completed", "completed"):
            self.event(phase, query="Minecraft Primis skins")
        self.out.close()
        self.assertEqual(self.out.text().count("Minecraft Primis skins"), 1)

    def test_later_action_details_are_not_discarded_after_nonempty_start(self):
        self.event("started", query="Primis skins")
        action = {"type": "search", "query": "Primis skins", "queries": ["Nikolai", "Richtofen"]}
        self.event("updated", query="Primis skins", action=action)
        self.event("completed", query="Primis skins", action=action)
        self.out.close()
        self.assertEqual(self.out.text().count("Nikolai"), 1)
        self.assertEqual(self.out.text().count("Richtofen"), 1)

    def test_open_and_find_actions_preserve_url_and_pattern(self):
        for identity, action in [
            ("open", {"type": "openPage", "url": "https://example.invalid/skins"}),
            ("find", {"type": "findInPage", "url": "https://example.invalid/skins", "pattern": "Takeo"}),
        ]:
            self.event("started", identity, query="", action=None)
            self.event("completed", identity, query="", action=action)
        self.out.close()
        text = self.out.text()
        self.assertIn("openPage", text)
        self.assertIn("findInPage", text)
        self.assertIn("Takeo", text)
        self.assertEqual(text.count("https://example.invalid/skins"), 2)

    def test_structured_results_preserve_metadata_without_emitting_attachments(self):
        results = [{
            "title": "Skin guide", "url": "https://example.invalid/guide.pdf",
            "content": "Preview of the guide", "score": 0.9,
            "futureField": {"uri": "https://example.invalid/skin.png"},
        }]
        with patch("engine.stream.extract_images", side_effect=AssertionError("image extraction")), \
                patch("engine.stream.extract_files", side_effect=AssertionError("file extraction")):
            self.event("started", query="", results=None)
            self.event("updated", query="", results=results)
            self.event("completed", query="", results=results)
        self.out.close()
        text = self.out.text()
        for detail in ("Skin guide", "guide.pdf", "Preview of the guide", "0.9", "futureField", "skin.png"):
            self.assertIn(detail, text)
        self.assertEqual(text.count("<<<YAAM_TOOL:Result · Web search>>>"), 1)
        self.assertNotIn("<<<YAAM_TOOL:Web search>>>", text)
        self.assertEqual(self.out.answer_text(), "")

    def test_no_details_retains_only_one_completed_action_without_inventing_results(self):
        for phase in ("started", "updated", "completed", "completed"):
            self.event(phase, query="", action=None, results=None)
        self.out.close()
        self.assertEqual(self.out.text().strip(), "<<<YAAM_TOOL:Web search>>>\n<<<END_YAAM_TOOL>>>")
        self.assertEqual(self.out.answer_text(), "")

    def test_explicit_empty_results_remain_distinguishable_from_unavailable_results(self):
        self.event("completed", query="", results=[])
        self.out.close()
        self.assertIn("<<<YAAM_TOOL:Result · Web search>>>\n`[]`", self.out.text())
        self.assertNotIn("<<<YAAM_TOOL:Web search>>>", self.out.text())

    def test_native_app_server_mapping_keeps_completion_details_and_final_answer_separate(self):
        protocol = CodexProtocol(self.out, ContextTracker("openai", "gpt-test"), None)
        protocol.notification("item/started", {"item": {
            "type": "webSearch", "id": "native-search", "query": "", "action": None,
        }})
        item = {
            "type": "webSearch", "id": "native-search", "query": "Primis",
            "action": {"type": "search", "queries": ["Minecraft Primis"]},
            "results": [{"title": "Guide", "url": "https://example.invalid/guide", "content": "Skin reference"}],
        }
        protocol.notification("item/completed", {"item": item})
        protocol.notification("turn/completed", {"turn": {"id": "turn", "status": "completed", "items": [item, {
            "type": "agentMessage", "id": "answer", "text": "Here is the generated image.",
        }]}})
        self.out.close()
        text = self.out.text()
        self.assertEqual(text.count("Minecraft Primis"), 1)
        self.assertEqual(text.count("Skin reference"), 1)
        self.assertEqual(self.out.answer_text(), "Here is the generated image.")
        self.assertTrue(protocol.completed)


if __name__ == "__main__":
    unittest.main()
