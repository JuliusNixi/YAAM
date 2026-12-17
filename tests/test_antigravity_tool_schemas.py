"""The @chickpea schema read uses infrastructure, never a parent file grant."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from engine.antigravity_tool_schemas import catalog
from engine.chat_scope import build_chat_scope
from engine.child_permission_requests import load_request
from engine.file_access import Policy
from engine.project_layout import chat_file, chat_tmp_dir
from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope


ROOT = Path(__file__).resolve().parents[1]
PARENT = "00000000-0000-4000-8000-000000000001"
CHILD = "00000000-0000-4000-8000-000000000002"


class NativeSchemaTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="chickpea-schemas-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        parent = chat_file(self.root, "parent")
        parent.parent.mkdir(parents=True)
        parent.write_text(json.dumps({"id": "parent", "messages": [{"role": "assistant",
            "subagents": [{"id": CHILD, "title": "Aspettatore e Salutatore"}]}]}))
        self.scope = build_chat_scope({"conversationId": "parent"}, self.root)
        self.scope.update(enforce_native_subagent_scope=True, native_parent_agent_id=PARENT)
        snapshot = capture_subagent_scope(self.scope, CHILD, provider="antigravity")
        persist_subagent_scope(self.root, snapshot["childChatId"], snapshot)
        self.child = snapshot["scope"]
        self.home = chat_tmp_dir(self.root, "parent") / "provider-fixture"
        self.schema = self.home / ".gemini/antigravity-cli/mcp/YAAM_subagent_name_sys/report_subagent_name.json"
        self.schema.parent.mkdir(parents=True)
        self.raw = json.dumps({"name": self.schema.stem, "description": "Report the child title.", "parameters": {}})
        self.schema.write_text(self.raw)
        self.scope["native_tool_schema_reads"] = catalog({self.schema: "YAAM_subagent_name_sys"})
        self.launch = self.root / "scope.json"

    def hook(self, *, path=None, tool="view_file", identity=CHILD, changes=None):
        scope = {**self.scope, **(changes or {})}
        self.launch.write_text(json.dumps(scope))
        event = {"conversationId": identity, "workspacePaths": [str(self.root)], "stepIdx": 2,
                 "toolCall": {"name": tool, "args": {"Path" if tool == "read_file" else "AbsolutePath": str(path or self.schema)}}}
        result = subprocess.run([sys.executable, "-I", "-B", str(ROOT / "engine/file_access_hook.py"),
            "--provider", "antigravity", "--scope", str(self.launch)], input=json.dumps(event),
            capture_output=True, text=True, timeout=10, env={**os.environ, "HOME": str(self.home)})
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout) if result.stdout else None

    def test_child_reads_exact_inherited_system_schema_without_requesting_access(self):
        self.assertFalse(Policy(self.child).can_read(str(self.schema)))
        self.assertEqual(self.hook(), {"decision": "allow"})
        self.assertEqual(self.hook(tool="read_file"), {"decision": "allow"})
        self.assertIsNone(load_request(self.child))
        self.assertNotIn("native_tool_schema_reads", self.child)
        self.assertEqual(self.hook(identity=PARENT), {"decision": "allow"})

    def test_parent_history_runtime_and_other_schemas_remain_private(self):
        paths = [chat_file(self.root, "parent"), self.home / "auth.json",
                 self.home / ".gemini/antigravity-cli/mcp/optional/extra.json",
                 self.schema.with_name("unlisted.json")]
        for path in paths:
            path.parent.mkdir(parents=True, exist_ok=True)
            if not path.exists():
                path.write_text(self.raw)
            with self.subTest(path=path):
                self.assertEqual(self.hook(path=path)["decision"], "deny")

    def test_mutated_schema_symlink_hardlink_fifo_and_oversize_never_allow(self):
        original = self.schema.with_name("original.txt")
        original.write_text(self.raw)
        for case in ("changed", "symlink", "hardlink", "fifo", "oversize"):
            with self.subTest(case=case):
                self.schema.unlink()
                if case == "changed":
                    self.schema.write_text(self.raw.replace("Report", "Altered"))
                elif case == "symlink":
                    self.schema.symlink_to(original)
                elif case == "hardlink":
                    os.link(original, self.schema)
                elif case == "fifo":
                    os.mkfifo(self.schema)
                else:
                    self.schema.write_text(" " * (512 * 1024 + 1))
                self.assertEqual(self.hook()["decision"], "deny")

    def test_missing_capability_checkpoint_unknown_caller_and_tool_revocation_deny(self):
        for changes, identity in (({"native_tool_schema_reads": {}}, CHILD),
                ({"native_context_locked_ids": [CHILD]}, CHILD),
                ({}, "00000000-0000-4000-8000-000000000099")):
            with self.subTest(changes=changes, identity=identity):
                self.assertEqual(self.hook(changes=changes, identity=identity)["decision"], "deny")
        from engine.subagent_scope import snapshot_path
        snapshot = snapshot_path(self.root, self.child["chat_id"])
        data = json.loads(snapshot.read_text())
        data["scope"]["tool_grants"] = []
        snapshot.write_text(json.dumps(data))
        self.assertEqual(self.hook()["decision"], "deny")

    def test_no_general_read_or_write_permission_and_parent_cannot_modify_schemas(self):
        self.assertEqual(self.hook(tool="write_to_file")["decision"], "deny")
        self.assertFalse(Policy(self.scope).can_modify(str(self.schema)))
        self.assertFalse(Policy(self.scope).can_delete(str(self.schema)))
        self.assertFalse(Policy(self.scope).can_create(str(self.schema.with_name("new.json"))))
        self.assertFalse(Policy(self.child).can_read(str(self.schema.parent)))

    def test_catalog_contains_only_system_servers_and_valid_native_definitions(self):
        self.assertEqual(catalog({self.schema: "optional"}), {})
        for value in ({"name": "impostor", "parameters": {}},
                {"name": self.schema.stem, "parameters": {}, "privateHistory": "SECRET"}):
            with self.subTest(value=value):
                self.schema.write_text(json.dumps(value))
                with self.assertRaises(ValueError):
                    catalog({self.schema: "YAAM_subagent_name_sys"})

    def test_prompt_exposes_exact_published_schemas_without_shell_discovery(self):
        from engine.antigravity_tool_schemas import prompt
        self.assertEqual(prompt({}), "")
        text = prompt(self.scope["native_tool_schema_reads"])
        self.assertIn(str(self.schema.parent), text)
        self.assertIn(self.schema.stem, text)
        self.assertIn("ServerName, ToolName and Arguments", text)
        self.assertIn("Do not run shell commands or list directories", text)
        self.assertNotIn(self.scope["native_tool_schema_reads"][str(self.schema)], text)
        self.assertNotIn("auth.json", text)

    def test_native_child_approval_routes_to_parent_without_prompt_and_parent_continues(self):
        from engine.antigravity_tui import AGYTUIProcess
        from test_antigravity_tui_permissions import panel
        callback = Mock(return_value={"decision": "allow"})
        process = AGYTUIProcess(["fixture"], self.root, extra_env={"HOME": str(self.home)},
                                on_interaction=callback)
        process.proc = Mock()
        process.proc.poll.return_value = None
        process.check = Mock()
        process.permission_scope = self.scope
        process.native_id = PARENT
        process.origins[CHILD] = {"parentId": PARENT, "specification": {"TypeName": "worker"}}
        process._tools[(CHILD, 2)] = {"name": "view_file", "parameters": {"AbsolutePath": str(self.schema)}}
        process._turn = {"inputObserved": True, "text": "Wait for the worker"}
        banner = " ┃ worker needs approval for ViewFile\n ┃ ctrl+k approve · alt+j manage"
        detail = (f"ID: {CHILD}\n⚠ Approval Required\nViewFile\n> 1. Yes, approve\n  2. No, deny\n"
                  "↑/↓ navigate · / select · enter confirm · esc cancel")
        process.screen = Mock(return_value=banner)
        process._read_receipts = Mock()
        process._keys = Mock()
        def wait_screen(predicate, **_):
            process.screen.return_value = detail if process._wait_screen.call_count == 1 else ">\n" + "─" * 20
            self.assertTrue(predicate(process.screen()))
        process._wait_screen = Mock(side_effect=wait_screen)
        rows = [{"step_index": 2, "type": "GENERIC", "status": "ERROR", "error": "user denied permission"}]
        with patch("engine.antigravity_tui.read_native", return_value=(None, b"", rows)):
            process._review()
        callback.assert_not_called()
        self.assertIsNotNone(load_request(self.child))
        self.assertIsNotNone(process._turn)
        self.assertEqual([event["result"]["conversation_id"] for event in process._events.queue], [CHILD])
        process._tools[(PARENT, 3)] = {"name": "run_command", "parameters": {"CommandLine": "printf safe"}}
        process.screen.return_value = panel("printf safe")
        process._wait_screen.side_effect = None
        process._review()
        callback.assert_called_once()
        self.assertEqual(callback.call_args.args[0]["nativeAgentId"], PARENT)
        self.assertEqual(process._keys.call_args.args, ("\r",))


if __name__ == "__main__":
    unittest.main()
