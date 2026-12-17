"""Strict project layout, non-destructive opening and version compatibility."""
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import project_layout as layout
from engine import project_service as project
from engine.project_version import version_key
from engine.schema import validate_project


class ProjectLayoutTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "project"
        project.create(self.root, version="1.2.3")
        self.data = layout.data_dir(self.root)
        self.workflow = layout.workflow_dir(self.root)
        self.editor = layout.editor_dir(self.root)
        self.version = self.data / "version.json"

    def open(self):
        return project.open_project(self.root, version="1.2.3")

    def test_creation_and_repair_of_all_required_entries(self):
        self.assertEqual({p.name for p in self.root.iterdir()}, {"kb", "codebase", "YAAM-data"})
        required = [self.workflow / "runs", self.workflow, self.editor, self.data / "media", self.data / "chats",
                    self.root / "kb/SKILLS"]
        for store in ("kb", "codebase"):
            (self.root / store / "arbitrary.blob").write_bytes(bytes(range(256)))
        for p in required:
            shutil.rmtree(p)
        self.assertTrue(self.open()["ok"])
        self.assertEqual(validate_project(self.root, version="1.2.3"), [])
        for p in required:
            self.assertTrue(p.is_dir(), p)
        self.assertEqual(json.loads((self.workflow / "workflow.json").read_bytes()), project.empty_project())
        self.assertEqual({p.name for p in self.editor.iterdir()}, set(layout.EDITOR_FILES))
        for p in self.editor.iterdir():
            self.assertEqual(json.loads(p.read_bytes()), {})
        saved = self.editor / "code-editor.json"
        saved.write_text('{"keep": 1}')
        for name in layout.EDITOR_FILES:
            if name != saved.name:
                (self.editor / name).unlink()
        self.assertTrue(self.open()["ok"])
        self.assertEqual(saved.read_text(), '{"keep": 1}')

    def test_finder_files_are_ignored_during_creation_and_opening(self):
        root = self.root.parent / "finder"
        root.mkdir()
        (root / ".DS_Store").write_bytes(b"Finder")
        project.create(root, version="1.2.3")
        for extra in ("kb/docs", "codebase/src", "YAAM-data/workflow/runs/Run1",
                      "YAAM-data/chats/chat-a/output/nested", "YAAM-data/chats/subchat-b/tmp",
                      "YAAM-data/chats/subchat-b/media"):
            (root / extra).mkdir(parents=True)
        metadata = [p / ".DS_Store" for p in root.rglob("*") if p.is_dir()]
        for file in metadata:
            file.write_bytes(b"Finder")
        result = project.open_project(root, version="1.2.3")
        self.assertTrue(result["ok"], result["errors"])
        for file in [root / ".DS_Store", *metadata]:
            self.assertEqual(file.read_bytes(), b"Finder", file)

    def test_finder_exception_does_not_allow_links_at_restricted_levels(self):
        chat = self.data / "chats" / "chat-a"
        chat.mkdir()
        for directory in (self.root, chat.parent, chat):
            file = directory / ".DS_Store"
            file.symlink_to(self.version)
            self.assertFalse(self.open()["ok"], file)
            file.unlink()

    def test_rejects_other_extra_entries_at_root_and_previous_data_paths(self):
        for parent, names in [(self.root, ("YAAM-settings", "chats", "output", "outputs", "tmp", ".YAAM", ".DS_Store.bak")),
                              (self.data, ("workflow.json", "YAAM-settings.json", "runs", *layout.EDITOR_FILES)),
                              (self.workflow, ("YAAM-settings.json", "extra")),
                              (self.editor, ("version.json",))]:
            for name in names:
                with self.subTest(name=name, parent=parent):
                    item = parent / name
                    item.write_text("keep")
                    self.assertFalse(self.open()["ok"])
                    self.assertEqual(item.read_text(), "keep")
                    item.unlink()

    def test_version_is_checked_before_repair(self):
        file = self.workflow / "workflow.json"
        file.unlink()
        for raw in (None, b"{", b"{}", b"null", b'{"version":7}', b'{"version":"abc"}', b'{"version":"1.10.0"}'):
            with self.subTest(raw=raw):
                self.version.unlink(missing_ok=True)
                if raw is not None:
                    self.version.write_bytes(raw)
                self.assertFalse(self.open()["ok"])
                self.assertFalse(file.exists())
                self.assertEqual(self.version.read_bytes() if self.version.exists() else None, raw)
        self.version.write_text('{"version":"0.10.0"}')
        self.assertTrue(self.open()["ok"])
        self.assertEqual(self.version.read_text(), '{"version":"0.10.0"}')

    def test_only_real_chat_directories_with_valid_names_are_allowed(self):
        chats = self.data / "chats"
        for name in ("chat-9508a96d-9a90-481b-84cf-c3f514a9c33a", "chat-m4t1z8", "subchat-" + "f" * 40):
            (chats / name).mkdir()
        self.assertTrue(self.open()["ok"])
        for name in ("chat-", "other", "subchat-a.b", ".DS_Store", "chat-a" * 20):
            p = chats / name
            p.mkdir()
            self.assertFalse(self.open()["ok"], name)
            p.rmdir()
        (chats / "chat-file").touch()
        self.assertFalse(self.open()["ok"])
        (chats / "chat-file").unlink()
        (chats / "chat-link").symlink_to(self.root / "kb", target_is_directory=True)
        self.assertFalse(self.open()["ok"])

    def test_conversation_entries_are_checked_only_at_the_first_level(self):
        for identity in ("chat-ab", "subchat-cd"):
            folder = self.data / "chats" / identity
            folder.mkdir()
            (folder / (identity + ".json")).touch()
            for name in ("tmp", "media", "output"):
                nested = folder / name / "any.name"
                nested.mkdir(parents=True)
                (nested / "anything.tmp").symlink_to(self.root / "absent")
            for name in (layout.CHILD_FILES if identity.startswith("subchat-") else layout.PARENT_FILES):
                (folder / name).touch()
            if identity.startswith("subchat-"):
                (folder / ("native-checkpoint-" + "f" * 64 + ".json")).touch()
            self.assertTrue(self.open()["ok"])
            for name in (".DS_Store.bak", "unknown.tmp", "native-checkpoint-invalid.json", "another-chat.json"):
                entry = folder / name
                entry.touch()
                self.assertFalse(self.open()["ok"], entry)
                entry.unlink()
            (folder / "access.json").unlink()
            (folder / "access.json").symlink_to(self.version)
            self.assertFalse(self.open()["ok"])
            (folder / "access.json").unlink()

    def test_wrong_types_links_and_dangling_links_are_rejected(self):
        targets = [self.root / "kb", self.root / "kb/SKILLS", self.root / "codebase", self.data, self.workflow, self.workflow / "runs",
                   self.editor, self.data / "media", self.data / "chats", self.version,
                   self.workflow / "workflow.json", *[self.editor / n for n in layout.EDITOR_FILES]]
        for path in targets:
            with self.subTest(path=path):
                parked = self.root.parent / "parked"
                path.rename(parked)
                path.symlink_to(parked, target_is_directory=parked.is_dir())
                self.assertFalse(self.open()["ok"])
                path.unlink()
                path.symlink_to(self.root.parent / "absent")
                self.assertFalse(self.open()["ok"])
                path.unlink()
                if parked.is_dir():
                    path.touch()
                    self.assertFalse(self.open()["ok"])
                    path.unlink()
                else:
                    path.mkdir()
                    self.assertFalse(self.open()["ok"])
                    path.rmdir()
                parked.rename(path)

    def test_corrupt_workflow_and_invalid_run_record_report_errors(self):
        file = self.workflow / "workflow.json"
        original = file.read_bytes()
        for raw in (b"{", b'{"workflow":{"agents":"bad"}}', b"{}", b'{"workflow":null}'):
            file.write_bytes(raw)
            self.assertFalse(self.open()["ok"])
            self.assertEqual(file.read_bytes(), raw)
        file.write_bytes(original)
        bad = self.workflow / "runs" / "demo.json"
        bad.write_text('{"id":"wrong"}')
        self.assertFalse(self.open()["ok"])

    def test_failed_initialization_reports_error_and_can_be_retried(self):
        (self.editor / "node-settings.json").unlink()
        with patch.object(project, "atomic_json", side_effect=PermissionError("denied")):
            self.assertFalse(self.open()["ok"])
        self.assertTrue(self.open()["ok"])

    def test_skills_creation_failure_prevents_opening(self):
        skills = self.root / "kb" / "SKILLS"
        skills.rmdir()
        with patch.object(Path, "mkdir", side_effect=PermissionError(f"Cannot create {skills}")):
            result = self.open()
        self.assertFalse(result["ok"])
        self.assertIn("SKILLS", str(result["errors"]))
        self.assertTrue(self.open()["ok"])

    def test_concurrent_editor_save_wins_over_a_default(self):
        file = self.editor / "code-editor.json"
        file.unlink()
        write = project.atomic_json
        def save_first(path, data, **options):
            if path == file:
                write(file, {"expanded": ["src"]})
            write(path, data, **options)
        with patch.object(project, "atomic_json", save_first):
            self.assertTrue(self.open()["ok"])
        self.assertEqual(json.loads(file.read_text()), {"expanded": ["src"]})

    def test_failed_version_write_leaves_new_directory_reusable(self):
        new_root = self.root.parent / "new"
        with patch.object(project, "atomic_json", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                project.create(new_root, version="1.2.3")
        self.assertEqual(list(new_root.iterdir()), [])
        project.create(new_root, version="1.2.3")
        self.assertEqual(validate_project(new_root, version="1.2.3"), [])

    def test_standalone_engine_uses_the_version_in_its_profile(self):
        home = self.root.parent / "profile"
        settings = home / ".YAAM" / "YAAM-general-settings.json"
        settings.parent.mkdir(parents=True)
        settings.write_text('{"version":"3.10.0"}')
        fresh = self.root.parent / "standalone"
        with patch("pathlib.Path.home", return_value=home):
            project.create(fresh)
            version = layout.data_dir(fresh) / "version.json"
            self.assertEqual(json.loads(version.read_text()), {"version": "3.10.0"})
            settings.write_text('{"version":"3.9.9"}')
            self.assertFalse(project.open_project(fresh)["ok"])
            from engine.run_service import start
            self.assertFalse(start(fresh, "Demo")["ok"])
            self.assertEqual(list((layout.workflow_dir(fresh) / "runs").iterdir()), [])

    def test_exact_version_comparison(self):
        self.assertLess(version_key("1.9.0"), version_key("1.10.0"))
        self.assertLess(version_key("1.0.0-rc.2"), version_key("1.0.0-rc.10"))
        self.assertLess(version_key("1.0.0-rc.10"), version_key("1.0.0"))
        self.assertEqual(version_key("1.0.0+a"), version_key("1.0.0+b"))
