"""Correlate public AGY permission panels with authoritative native tools."""
import copy
import json
from pathlib import Path
import tempfile
import textwrap
import unittest
from unittest.mock import Mock, patch

from engine.antigravity_tui import AGYTUIProcess
from engine.errors import EngineError


ROOT = Path(__file__).resolve().parents[1]
COMMAND = "printf 'AGY_COMMAND_OK " + "long native command " * 15 + "'"


def panel(command, width=160):
    # The public native panel indents its first command line, then wraps at
    # words or within long words. Its permanent rules occupy choices 2 and 3.
    rendered = textwrap.fill(command, width, initial_indent="   ", replace_whitespace=False)
    return ("Requesting permission for:\n" + rendered + "\n\nRun this command?\n"
            "> 1. Yes, run command\n"
            "  2. Yes, and always allow in this conversation\n"
            "  3. Yes, and always allow (Persist to settings.json)\n"
            "  4. No, cancel\n\n"
            "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command")


def file_panel(target, reason="outside workspace"):
    return (f"File access\n{'─' * 40}\n\nRead: {target}\nReason: {reason}\n\n"
            "Allow access to this file?\n> 1. Yes, allow access\n"
            "  2. Yes, and always allow non-workspace access\n  3. No, deny access\n\n"
            "  ↑/↓ Navigate\nesc to cancel               Gemini")


class TUIPermissionTests(unittest.TestCase):
    def process(self, screen=None):
        process = AGYTUIProcess(["unused-local-fixture"], ROOT, extra_env={"HOME": str(ROOT)})
        process.native_id = "parent"
        process._tools[("parent", 2)] = {"name": "run_command", "parameters": {"CommandLine": COMMAND}}
        process.screen = Mock(return_value=screen or panel(COMMAND))
        process.interact = Mock(return_value={"decision": "allow"})
        process._read_receipts = Mock()
        process._wait_screen = Mock()
        process._keys = Mock()
        return process

    def test_external_file_read_panel_routes_the_decision_for_the_exact_tool(self):
        path = "/attachments/CleanShot exercise@2x.png"
        for name, argument in (("read_file", "Path"), ("view_file", "AbsolutePath")):
            for decision, keys in (("allow", "\r"), ("deny", "\x1b[B\x1b[B\r")):
                with self.subTest(name=name, decision=decision):
                    process = self.process(file_panel("/attachments/CleanShot\nexercise@2x.png"))
                    info = {"name": name, "parameters": {argument: path}}
                    process._tools[("parent", 2)] = info
                    process.interact.return_value = {"decision": decision}
                    process._review()
                    self.assertEqual(json.loads(process.interact.call_args.args[1]["detail"]), info["parameters"])
                    process._keys.assert_called_once_with(keys)

        for screen in (file_panel(path) + "\n" + file_panel(path + ".bak"),
                       file_panel(path).split("Reason: ", 1)[1],
                       file_panel(path).replace("3. No, deny access", "3. Other"),
                       file_panel(path).replace("Read: ", "Write: ")):
            with self.subTest(screen=screen):
                process = self.process(screen)
                process._tools[("parent", 2)] = {"name": "read_file", "parameters": {"Path": path}}
                with patch("engine.antigravity_tui.time.monotonic", side_effect=[10, 12]):
                    process._review()
                    with self.assertRaises(EngineError):
                        process._review()
                process.interact.assert_not_called()
                process._keys.assert_not_called()

    def test_attachment_grant_answers_only_the_current_workspace_read(self):
        from engine.chat_access import revoke
        from engine.chat_isolation import chat_isolation
        from engine.chat_scope import build_chat_scope
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve() / "project"
            root.mkdir()
            attachment = root.parent / "figure [1].png"
            attachment.write_bytes(b"fixture")
            scope = build_chat_scope({"conversationId": "own", "input": "Read the attached file",
                                      "attachments": [{"path": str(attachment)}]}, root)
            with chat_isolation(scope):
                def review(reason="outside workspace"):
                    process = self.process(file_panel(attachment, reason))
                    process._tools[("parent", 2)] = {"name": "read_file", "parameters": {"Path": str(attachment)}}
                    return process

                process = review()
                process._review()
                process.interact.assert_not_called()
                process._keys.assert_called_once_with("\r")

                process = review("another native protection")
                process._review()
                process.interact.assert_called_once()

                process = review()
                process._read_receipts.side_effect = lambda: revoke(root, "own", path=str(attachment))
                with self.assertRaisesRegex(EngineError, "changed"):
                    process._review()
                process._keys.assert_not_called()

    def test_pre_tool_denial_closes_only_its_pending_call(self):
        process = self.process()
        other = ("other", 2)
        process._tools[other] = process._tools[("parent", 2)]
        error = "tool call denied by pre-tool hook: read access required"
        receipt = {"stage": "PostInvocation", "nativeId": "parent", "sequence": 3, "event": {}, "rows": [
            {"step_index": 2, "type": "GENERIC", "status": "ERROR", "error": error}]}
        process._receipt(receipt)
        process._receipt(receipt)
        self.assertEqual(list(process._tools), [other])
        terminal = process._events.get_nowait()["step_update"]
        self.assertEqual((terminal["conversation_id"], terminal["step_index"], terminal["state"],
                          terminal["tool_info"]["error"]), ("parent", 2, "ERROR", error))
        self.assertTrue(process._events.empty())

    def test_wrapped_native_commands_allow_or_deny_only_the_current_call(self):
        self.assertNotIn(COMMAND, panel(COMMAND))
        for decision, keys in (("allow", "\r"), ("deny", "\x1b[B" * 3 + "\r")):
            with self.subTest(decision=decision):
                process = self.process()
                process.interact.return_value = {"decision": decision}
                process._review()
                process.interact.assert_called_once()
                self.assertEqual(process.interact.call_args.args[1]["detail"],
                                 json.dumps({"CommandLine": COMMAND}, ensure_ascii=False, indent=2))
                process._keys.assert_called_once_with(keys)

    def test_hard_wraps_and_native_newlines_preserve_the_full_command(self):
        for command, rendered in (
            ("printf '" + "x" * 200 + "'", textwrap.fill("printf '" + "x" * 200 + "'", width=80)),
            ("printf one\nprintf two", "printf one\nprintf two"),
            ("printf 'two  spaces'", "printf 'two  spaces'"),
        ):
            with self.subTest(command=command):
                self.assertTrue(AGYTUIProcess._wrapped_text_matches(rendered, command))

    def test_changed_commands_prefixes_and_inline_quoted_spaces_never_match(self):
        for expected, actual in (
            (COMMAND, COMMAND.replace("AGY_COMMAND_OK", "DIFFERENT")),
            ("printf SAFE", "printf SAFE; printf DIFFERENT"),
            ("printf 'two  spaces'", "printf 'two spaces'"),
            ("printf 'ab'", "printf 'a b'"),
        ):
            with self.subTest(expected=expected, actual=actual):
                info = {"name": "run_command", "parameters": {"CommandLine": expected}}
                self.assertIsNone(AGYTUIProcess._root_confirmation(panel(actual), info))

    def test_an_earlier_matching_tool_summary_cannot_approve_a_different_command(self):
        info = {"name": "run_command", "parameters": {"CommandLine": "printf SAFE"}}
        self.assertIsNone(AGYTUIProcess._root_confirmation("● Bash(printf SAFE)\n" + panel("printf OTHER"), info))

    def test_native_file_review_matches_the_full_diff_header(self):
        path = "/project/output/a long.txt"
        for name, question, yes, no in (
                ("write_file", "Allow creation of this file?", "allow creation", "deny creation"),
                ("edit_file", "Accept this file edit?", "accept this change", "reject this change")):
            info = {"name": name, "parameters": {"Path": path}}
            def screen(header):
                return (f"{path}\nPending edit\n" + "─" * 50 + f"\n\n{header}  +1 -1\n"
                        f"  1  +  {path}\n\n{question}\n> 1. Yes, {yes}\n  2. No, {no}\n\n"
                        "  ↑/↓ Navigate · f full diff")
            for header in (path, "/project/output/a\nlong.txt"):
                self.assertEqual(AGYTUIProcess._root_confirmation(screen(header), info), 1)
            for header in (path + ".bak", "/other/file"):
                self.assertIsNone(AGYTUIProcess._root_confirmation(screen(header), info))

    def test_partial_redraw_waits_for_the_complete_panel_without_sending_keys(self):
        process = self.process("Requesting permission for:\n   printf\nRun this command?\n")
        with patch("engine.antigravity_tui.time.monotonic", side_effect=[10, 10.1]):
            process._review()
            process._review()
        process.interact.assert_not_called()
        process._keys.assert_not_called()
        process.screen.return_value = panel(COMMAND)
        process._review()
        process._keys.assert_called_once_with("\r")
        self.assertIsNone(process._review_wait_since)

    def test_a_delayed_native_receipt_can_complete_the_panel_correlation(self):
        process = self.process()
        pending = copy.deepcopy(process._tools)
        process._tools.clear()
        process._review()
        process._keys.assert_not_called()
        process._tools.update(pending)
        process._review()
        process._keys.assert_called_once_with("\r")

    def test_persistent_mismatch_or_concurrent_requests_fail_after_a_bounded_wait(self):
        for case in ("mismatch", "concurrent", "child", "missing-footer"):
            with self.subTest(case=case):
                process = self.process()
                if case == "mismatch":
                    process.screen.return_value = panel("printf OTHER")
                elif case == "concurrent":
                    process._tools[("parent", 3)] = copy.deepcopy(process._tools[("parent", 2)])
                elif case == "child":
                    process._tools[("child", 2)] = process._tools.pop(("parent", 2))
                else:
                    process.screen.return_value = panel(COMMAND).replace("ctrl+g edit/expand command", "ordinary text")
                with patch("engine.antigravity_tui.time.monotonic", side_effect=[10, 12]):
                    process._review()
                    with self.assertRaises(EngineError):
                        process._review()
                process.interact.assert_not_called()
                process._keys.assert_not_called()

    def test_changing_arguments_at_the_same_native_step_invalidates_the_reply(self):
        process = self.process()
        def changed(*_):
            process._tools[("parent", 2)]["parameters"]["CommandLine"] = "printf OTHER"
        process._read_receipts.side_effect = changed
        with self.assertRaisesRegex(EngineError, "target changed"):
            process._review()
        process._keys.assert_not_called()

    def test_a_changed_panel_after_review_invalidates_the_reply(self):
        process = self.process()
        process.screen.side_effect = [panel(COMMAND), panel("printf OTHER")]
        with self.assertRaisesRegex(EngineError, "confirmation changed"):
            process._review()
        process._keys.assert_not_called()

    def test_replacing_the_native_parent_invalidates_the_reply(self):
        process = self.process()
        def changed(*_):
            process.native_id = "replacement-parent"
        process._read_receipts.side_effect = changed
        with self.assertRaisesRegex(EngineError, "target changed"):
            process._review()
        process._keys.assert_not_called()

    def test_an_already_reviewed_step_is_not_approved_again_during_redraw(self):
        process = self.process()
        process._review()
        process._review()
        process.interact.assert_called_once()
        process._keys.assert_called_once_with("\r")

    def test_the_post_tool_receipt_clears_review_state(self):
        process = self.process()
        process._review()
        process._native_rows = Mock()
        process._flush_post_tools = Mock()
        process._receipt({"nativeId": "parent", "stage": "PostToolUse", "sequence": 3,
                          "event": {"stepIdx": 2, "toolCall": {"name": "run_command", "args": {"CommandLine": COMMAND}}}})
        self.assertNotIn(("parent", 2), process._reviewed_tools)
        self.assertNotIn(("parent", 2), process._tools)

    def child_process(self, name="view_file", args=None, label=None):
        process = self.process()
        info = {"name": name, "parameters": args or {"AbsolutePath": "/private/schema.json"}}
        process._tools = {("child", 2): info}
        process.origins["child"] = {"parentId": "parent", "specification": {"TypeName": "worker"}}
        label = label or process._child_permission_labels(info)[0]
        banner = " ┃ worker needs approval for " + label + "\n ┃ ctrl+k approve · alt+j manage"
        detail = ("ID: child\n⚠ Approval Required\n" + label + "\n> 1. Yes, approve\n  2. No, deny\n"
                  "↑/↓ navigate · / select · enter confirm · esc cancel")
        process.screen = Mock(return_value=banner)
        process._turn = {"inputObserved": True, "text": "Complete the child task"}
        def wait_screen(predicate, **_):
            count = process._wait_screen.call_count
            process.screen.return_value = detail if count == 1 else ">\n" + "─" * 20
            self.assertTrue(predicate(process.screen()))
        process._wait_screen.side_effect = wait_screen
        return process, banner

    def test_native_file_command_and_mcp_child_banners_match_their_hook_tool(self):
        cases = [("view_file", {"AbsolutePath": "/private/schema.json"}, "read_file(/private/schema.json)"),
                 ("view_file", {"AbsolutePath": "/private/schema.json"}, "ViewFile"),
                 ("run_command", {"CommandLine": "printf safe"}, "RunCommand"),
                 ("call_mcp_tool", {"ServerName": "s", "ToolName": "t"}, "s/t")]
        for name, args, label in cases:
            with self.subTest(name=name, label=label):
                process, banner = self.child_process(name, args, label)
                self.assertTrue(process._child_confirmation(banner, "child", process._tools[("child", 2)]))
                self.assertFalse(process._child_confirmation(banner, "parent", process._tools[("child", 2)]))
                self.assertFalse(process._child_confirmation(banner.replace("worker needs", "other needs"),
                                                            "child", process._tools[("child", 2)]))

    def test_child_permission_wait_keeps_parent_turn_and_real_native_failure(self):
        for waiting in (True, False):
            with self.subTest(waiting=waiting):
                process, _ = self.child_process()
                process.interact.return_value = {"decision": "deny", "waitingForParent": waiting}
                rows = [{"step_index": 2, "type": "GENERIC", "status": "ERROR",
                         "error": "user denied permission for read_file(/private/schema.json)"}]
                with patch("engine.antigravity_tui.read_native", return_value=(None, b"", rows)):
                    process._review()
                events = list(process._events.queue)
                self.assertEqual(events[0]["result"]["status"], "ERROR")
                self.assertEqual(events[0]["result"]["conversation_id"], "child")
                self.assertEqual(events[0]["result"]["waiting_for_parent"], waiting)
                self.assertEqual(len(events), 1 if waiting else 2)
                self.assertEqual(process._turn is not None, waiting)
                self.assertEqual([call.args[0] for call in process._keys.call_args_list],
                                 ["\x1bj", "\x1b[B\r", "\x1b"])

    def test_changed_child_target_never_sends_a_denial_choice(self):
        process, _ = self.child_process()
        process.interact.return_value = {"decision": "deny", "waitingForParent": True}
        def changed(*_):
            if process._read_receipts.call_count == 2:
                process._tools[("child", 2)]["parameters"]["AbsolutePath"] = "/private/different.json"
        process._read_receipts.side_effect = changed
        with self.assertRaisesRegex(EngineError, "denial target changed"):
            process._review()
        process._keys.assert_called_once_with("\x1bj")


if __name__ == "__main__":
    unittest.main()
