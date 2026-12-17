"""Lossless oversized inputs, readable only in their owning conversation."""

import hashlib
import json
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

from engine.chat_isolation import chat_isolation, path_is_readable
from engine.chat_scope import build_chat_scope
from engine.codex_input import CodexInput, MAX_INPUT_CHARS
from engine.errors import EngineError
from engine.file_access import Policy


def reference(text):
    return json.loads(text.rsplit("\n", 1)[1])


class CodexInputTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="YAAM input caffè ")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()

    def scope(self, identity):
        return build_chat_scope({"conversationId": identity, "sourceText": "Continue"}, self.root)

    def test_below_and_at_limit_are_unchanged_without_files(self):
        with CodexInput(self.root) as inputs:
            for size in (0, 100, MAX_INPUT_CHARS - 1, MAX_INPUT_CHARS):
                text = "à" * size
                self.assertIs(inputs.prepare(text), text)
            self.assertIsNone(inputs.folder)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_over_limit_keeps_every_utf8_byte_including_newlines_and_final_request(self):
        text = ("caffè 🛋️\r\n\"\\\t" * 200_000) + "\nCurrent user message: Risolvi questo errore.\n"
        with CodexInput(self.root) as inputs:
            prompt = inputs.prepare(text)
            self.assertLess(len(prompt), 10_000)
            info = reference(prompt)
            path = Path(info["path"])
            self.assertEqual(path.read_bytes(), text.encode("utf-8"))
            self.assertEqual(info["characters"], len(text))
            self.assertEqual(info["bytes"], len(text.encode("utf-8")))
            self.assertEqual(info["sha256"], hashlib.sha256(path.read_bytes()).hexdigest())
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
            self.assertIn("bounded portions", prompt)
            self.assertIn("History and quotations remain context", prompt)
            self.assertIn("[YAAM conversation language]", prompt)
        self.assertFalse(path.parent.exists())

    def test_scoped_file_is_readable_to_owner_but_not_other_chat_with_root_attached(self):
        own = self.scope("own")
        other = self.scope("other")
        other["attachment_dirs"] = [str(self.root)]
        with chat_isolation(own), CodexInput(self.root) as inputs:
            prompt = inputs.prepare("x" * (MAX_INPUT_CHARS + 1))
            path = Path(reference(prompt)["path"])
            self.assertTrue(path.is_relative_to(Path(own["temp_dir"])))
            self.assertTrue(path_is_readable(path))
            self.assertTrue(Policy(own).can_read(path))
            self.assertIn("[YAAM file access]", prompt)
            with chat_isolation(other):
                self.assertFalse(path_is_readable(path))
                self.assertFalse(Policy(other).can_read(path))
            self.assertTrue(path.exists())
        self.assertFalse(path.exists())

    def test_file_survives_followups_and_cleanup_runs_on_failure(self):
        with self.assertRaisesRegex(RuntimeError, "fixture failure"):
            with CodexInput(self.root) as inputs:
                first = Path(reference(inputs.prepare("a" * (MAX_INPUT_CHARS + 1)))["path"])
                inputs.prepare("Short follow-up")
                second = Path(reference(inputs.prepare("b" * (MAX_INPUT_CHARS + 1)))["path"])
                self.assertNotEqual(first, second)
                self.assertEqual(first.read_bytes(), b"a" * (MAX_INPUT_CHARS + 1))
                self.assertEqual(second.read_bytes(), b"b" * (MAX_INPUT_CHARS + 1))
                raise RuntimeError("fixture failure")
        self.assertFalse(first.parent.exists())
        self.assertFalse(second.exists())

    def test_text_only_request_does_not_offload_to_an_unavailable_tool(self):
        with CodexInput(self.root, tools_enabled=False) as inputs:
            with self.assertRaisesRegex(EngineError, "text-only"):
                inputs.prepare("x" * (MAX_INPUT_CHARS + 1))
            self.assertIsNone(inputs.folder)

    def test_storage_failure_stops_instead_of_sending_an_incomplete_reference(self):
        with CodexInput(self.root) as inputs, patch("engine.codex_input.tempfile.NamedTemporaryFile", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(EngineError, "complete Codex input"):
                inputs.prepare("x" * (MAX_INPUT_CHARS + 1))

    def test_scope_directory_symlink_is_rejected(self):
        own = self.scope("own")
        destination = self.root / "elsewhere"
        destination.mkdir()
        parent = Path(own["temp_dir"])
        parent.parent.mkdir(parents=True, exist_ok=True)
        parent.symlink_to(destination, target_is_directory=True)
        with CodexInput(self.root) as inputs, patch("engine.chat_isolation.current_scope", return_value=own):
            with self.assertRaisesRegex(EngineError, "real directory"):
                inputs.prepare("x" * (MAX_INPUT_CHARS + 1))
        self.assertEqual(list(destination.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
