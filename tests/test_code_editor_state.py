"""Project validation accepts the Code section's workspace memory.

Run: engine/.venv/bin/python -m unittest tests.test_code_editor_state -v
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from engine import project_service
from engine.errors import EngineError
from engine.loader import load_workflow
from engine.schema import validate_project


class CodeEditorStateValidation(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        project_service.create(self.root)
        self.data = self.root / "YAAM-data"
        self.settings = self.data / "editor"

    def tearDown(self):
        self.temp.cleanup()

    def test_new_editor_settings_are_empty_objects(self):
        for name in ("code-editor", "terminal-sessions", "notebook-settings", "python-settings", "c-settings", "node-settings"):
            with self.subTest(name=name):
                self.assertEqual(json.loads((self.settings / f"{name}.json").read_text(encoding="utf-8")), {})
        self.assertEqual(validate_project(self.root), [])

    def test_editor_state_file_is_allowed_in_the_editor_folder(self):
        (self.settings / "code-editor.json").write_text(
            json.dumps({"version": 1, "expanded": ["src"], "layout": {"file": "src/main.c"}, "active": "src/main.c", "views": {}}),
            encoding="utf-8",
        )
        self.assertEqual(validate_project(self.root), [])

    def test_damaged_editor_state_never_blocks_the_project(self):
        (self.settings / "code-editor.json").write_text("{ not json", encoding="utf-8")
        (self.settings / ".code-editor.json.tmp").write_text("partial", encoding="utf-8")
        self.assertEqual(validate_project(self.root), [])

    def test_editor_state_must_be_a_file(self):
        file = self.settings / "code-editor.json"
        file.unlink()
        file.mkdir()
        self.assertEqual(
            validate_project(self.root),
            [{"key": '"{name}" must be a file in "{folder}".', "vars": {"name": "code-editor.json", "folder": "YAAM-data/editor"}}],
        )

    def test_notebook_settings_content_does_not_block_project_opening(self):
        for content in ('{"lesson.ipynb":{"mode":"remote","serverUrl":"http://localhost:8888/"}}', '{ damaged json'):
            with self.subTest(content=content):
                (self.settings / "notebook-settings.json").write_text(content, encoding="utf-8")
                self.assertEqual(validate_project(self.root), [])

    def test_notebook_settings_must_be_a_file(self):
        file = self.settings / "notebook-settings.json"
        file.unlink()
        file.mkdir()
        self.assertEqual(
            validate_project(self.root),
            [{"key": '"{name}" must be a file in "{folder}".', "vars": {"name": "notebook-settings.json", "folder": "YAAM-data/editor"}}],
        )

    def test_python_settings_do_not_block_project_opening(self):
        for content in ('{"executable":"/usr/bin/python3"}', '{ damaged json'):
            with self.subTest(content=content):
                (self.settings / "python-settings.json").write_text(content, encoding="utf-8")
                self.assertEqual(validate_project(self.root), [])

    def test_c_settings_do_not_block_project_opening(self):
        for content in ('{"executable":"/usr/bin/clang"}', '{ damaged json'):
            with self.subTest(content=content):
                (self.settings / "c-settings.json").write_text(content, encoding="utf-8")
                self.assertEqual(validate_project(self.root), [])

    def test_terminal_sessions_file_is_allowed_in_the_editor_folder(self):
        (self.settings / "terminal-sessions.json").write_text(
            json.dumps({"version": 1, "sessions": [{"id": "tabc123", "shell": "zsh", "name": "zsh", "cwd": "codebase", "history": ""}]}),
            encoding="utf-8",
        )
        (self.settings / ".terminal-sessions.json.tmp").write_text("partial", encoding="utf-8")
        self.assertEqual(validate_project(self.root), [])

    def test_terminal_sessions_must_be_a_file(self):
        file = self.settings / "terminal-sessions.json"
        file.unlink()
        file.mkdir()
        self.assertEqual(
            validate_project(self.root),
            [{"key": '"{name}" must be a file in "{folder}".', "vars": {"name": "terminal-sessions.json", "folder": "YAAM-data/editor"}}],
        )

    def test_old_workflow_locations_are_ignored_by_the_loader(self):
        data = self.root / "YAAM-data"
        current = data / "workflow" / "workflow.json"
        contents = current.read_bytes()
        current.unlink()
        for old in (data / "workflow.json", data / "YAAM-settings.json", data / "workflow" / "YAAM-settings.json"):
            old.write_bytes(contents)
        with self.assertRaises(EngineError) as missing:
            load_workflow(self.root)
        self.assertIn(str(current.resolve()), str(missing.exception))
        self.assertFalse(current.exists())

    def test_validation_reports_a_missing_workflow_and_open_restores_it(self):
        workflow = self.data / "workflow" / "workflow.json"
        workflow.unlink()
        self.assertEqual(
            validate_project(self.root),
            [{"key": 'Missing file "{name}" in "{folder}".', "vars": {"name": "workflow.json", "folder": "YAAM-data/workflow"}}],
        )
        self.assertFalse(workflow.exists())
        self.assertTrue(project_service.open_project(self.root)["ok"])
        self.assertEqual(load_workflow(self.root)["workflow"], project_service.empty_project()["workflow"])

    def test_project_version_file_is_allowed(self):
        (self.data / "version.json").write_text('{"version": "0.0.1"}\n', encoding="utf-8")
        self.assertEqual(validate_project(self.root), [])

    def test_project_version_must_be_a_file(self):
        file = self.data / "version.json"
        file.unlink()
        file.mkdir()
        self.assertEqual(
            validate_project(self.root),
            [{"key": '"{name}" must be a file in "{folder}".', "vars": {"name": "version.json", "folder": "YAAM-data"}}],
        )

    def test_other_items_are_still_rejected(self):
        (self.settings / "code-editor.json").write_text("{}", encoding="utf-8")
        (self.data / "notes.txt").write_text("stray", encoding="utf-8")
        self.assertEqual(
            validate_project(self.root),
            [{"key": 'Unexpected item "{name}" in "{folder}".', "vars": {"name": "notes.txt", "folder": "YAAM-data"}}],
        )


if __name__ == "__main__":
    unittest.main()
