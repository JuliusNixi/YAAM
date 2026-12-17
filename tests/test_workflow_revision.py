import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from engine import project_service, service


class WorkflowRevisionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = str(Path(temp.name) / "project")
        self.profile = str(Path(temp.name) / "profile")
        Path(self.profile).mkdir()
        service.dispatch("project.create", {"root": self.root})
        self.file = Path(project_service.ensure_workflow(self.root))
        self.graph = {"agents": [], "edges": [], "startPoint": None, "stopPoint": None}

    def call(self, method, **params):
        return service.dispatch("project." + method, {"root": self.root, **params})

    def test_two_editors_compete_and_the_loser_preserves_the_winner(self):
        first, second = self.call("load"), self.call("load")
        self.assertEqual(first["revision"], second["revision"])
        gate = threading.Barrier(2)

        def save(index):
            graph = dict(self.graph, startPoint={"x": index, "y": 24})
            request = {"id": index, "method": "project.save", "params": {"root": self.root,
                       "workflow": graph, "expectedRevision": (first, second)[index]["revision"]}}
            gate.wait(timeout=5)
            reply = subprocess.run([sys.executable, "-m", "engine.service"], input=json.dumps(request) + "\n",
                                   capture_output=True, check=True, text=True, timeout=10,
                                   cwd=Path(project_service.__file__).resolve().parents[1],
                                   env=dict(os.environ, HOME=self.profile, USERPROFILE=self.profile, PYTHONDONTWRITEBYTECODE="1"))
            return json.loads(reply.stdout)["result"]

        with ThreadPoolExecutor(2) as pool:
            replies = list(pool.map(save, range(2)))
        winner, loser = sorted(replies, key=lambda reply: reply["ok"], reverse=True)
        self.assertTrue(winner["ok"])
        self.assertEqual(loser, {"ok": False, "conflict": True})
        loaded = self.call("load")
        self.assertEqual(loaded["data"]["workflow"], winner["workflow"])
        self.assertEqual(loaded["revision"], winner["revision"])
        self.assertNotEqual(loaded["revision"], first["revision"])
        before = self.file.read_bytes()
        self.assertTrue(self.call("saveSettings", workflow=self.graph, expectedRevision=first["revision"])["conflict"])
        self.assertEqual(self.file.read_bytes(), before)

    def test_load_pairs_an_open_snapshot_with_its_own_revision(self):
        revision = self.call("load")["revision"]
        replacement = dict(self.graph, startPoint={"x": 5, "y": 10})
        parse = project_service.parse

        def replace_then_parse(text):
            self.assertTrue(self.call("save", workflow=replacement, expectedRevision=revision)["ok"])
            return parse(text)

        with patch.object(project_service, "parse", replace_then_parse):
            loaded = self.call("load")
        self.assertEqual(loaded["data"]["workflow"], self.graph)
        self.assertEqual(loaded["revision"], revision)
        self.assertTrue(self.call("save", workflow=loaded["data"]["workflow"], expectedRevision=revision)["conflict"])

    def test_legacy_saves_and_non_workflow_fields(self):
        self.file.write_text(json.dumps({"workflow": self.graph, "extra": "keep", "revision": "project metadata"}))
        original = self.call("load")
        legacy = self.call("saveSettings", workflow=self.graph)
        self.assertEqual(legacy, original["data"])
        self.assertTrue(self.call("save", workflow=self.graph, expectedRevision=original["revision"])["conflict"])
        self.assertTrue(self.call("save", workflow=self.graph)["ok"])
        checked = self.call("saveSettings", workflow=self.graph, expectedRevision=self.call("load")["revision"])
        self.assertEqual(checked["data"], legacy)
        self.assertEqual(checked["revision"], self.call("load")["revision"])
        self.assertEqual(json.loads(self.file.read_bytes()), legacy)

    def test_deleted_file_and_create_only_revision(self):
        revision = self.call("load")["revision"]
        self.file.unlink()
        self.assertTrue(self.call("save", workflow=self.graph, expectedRevision=revision)["conflict"])
        self.assertFalse(self.file.exists())
        self.assertTrue(self.call("save", workflow=self.graph, expectedRevision="")["ok"])
        self.assertTrue(self.call("save", workflow=self.graph, expectedRevision="")["conflict"])

    def test_validation_or_disk_failure_does_not_consume_the_revision(self):
        before = self.call("load")
        self.assertFalse(self.call("save", workflow={"agents": "bad"}, expectedRevision=before["revision"])["ok"])
        with patch.object(project_service, "atomic_json", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.call("save", workflow=self.graph, expectedRevision=before["revision"])
        self.assertEqual(self.call("load"), before)
        self.assertTrue(self.call("save", workflow=self.graph, expectedRevision=before["revision"])["ok"])
