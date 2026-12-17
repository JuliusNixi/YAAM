"""Bounded VT parsing and observable PTY failures, without a provider CLI."""
import errno
import os
from pathlib import Path
import pty
import threading
import unittest
from unittest.mock import Mock, patch

from engine.antigravity_tui import AGYTUIProcess, Terminal
from engine.errors import EngineError
from engine.permission_rpc import ProcessInterrupted


class TerminalTests(unittest.TestCase):
    def test_malformed_csi_is_discarded_without_moving_the_cursor(self):
        for sequence in ("\x1b[1?A", "\x1b[?1?A", "\x1b[1:2A", "\x1b[ 1A", "\x1b[>2J"):
            with self.subTest(sequence=repr(sequence)):
                terminal = Terminal(height=4, width=12)
                terminal.feed("\x1b[3;4H")
                for char in sequence:
                    terminal.feed(char)
                terminal.feed("ok")
                self.assertEqual(terminal.text(), "\n\n   ok\n")
                self.assertEqual(terminal.pending, "")

    def test_huge_csi_numbers_are_bounded_and_following_text_survives(self):
        for chunk_size in (1, 137, 6000):
            with self.subTest(chunk_size=chunk_size):
                terminal = Terminal(height=3, width=12)
                terminal.feed("\x1b[2;1H")
                sequence = "\x1b[" + "9" * 5000 + "Aok"
                for start in range(0, len(sequence), chunk_size):
                    terminal.feed(sequence[start:start + chunk_size])
                    self.assertLessEqual(len(terminal.pending), terminal.MAX_ESCAPE)
                self.assertEqual(terminal.text(), "\nok\n")

    def test_large_valid_parameters_saturate_at_screen_bounds(self):
        terminal = Terminal(height=3, width=12)
        number = "9" * 100
        terminal.feed("x\x1b[" + number + "B\x1b[" + number + "C!")
        self.assertEqual(terminal.text(), "x\n\n           !")
        terminal.feed("\x1b[" + number + "J")
        self.assertEqual(terminal.text(), "x\n\n           !")

    def test_partial_csi_buffer_stays_bounded_until_final_or_new_escape(self):
        for ending in ("A", "\x1b[H", "\x18", "\x1a"):
            with self.subTest(ending=repr(ending)):
                terminal = Terminal(height=2, width=12)
                terminal.feed("\x1b[")
                for _ in range(32):
                    terminal.feed("9;" * 2048)
                    self.assertLessEqual(len(terminal.pending), terminal.MAX_ESCAPE)
                    self.assertEqual(terminal.text(), "\n")
                terminal.feed(ending + "ok")
                self.assertEqual(terminal.text(), "ok\n")

    def test_partial_osc_never_retains_or_renders_its_payload(self):
        for ending in ("\x07", "\x1b\\"):
            with self.subTest(ending=repr(ending)):
                terminal = Terminal(height=2, width=12)
                terminal.feed("before\x1b]0;")
                for _ in range(32):
                    terminal.feed("hidden" * 1024)
                    self.assertLessEqual(len(terminal.pending), terminal.MAX_ESCAPE)
                    self.assertEqual(terminal.text(), "before\n")
                for char in ending:
                    terminal.feed(char)
                terminal.feed("after")
                self.assertEqual(terminal.text(), "beforeafter\n")

    def test_other_control_strings_and_c1_controls_do_not_become_text(self):
        terminal = Terminal(height=2, width=12)
        for introducer in ("\x1bP", "\x1bX", "\x1b^", "\x1b_", "\x90", "\x9d"):
            terminal.feed(introducer + "hidden" * 1024)
            self.assertLessEqual(len(terminal.pending), terminal.MAX_ESCAPE)
            terminal.feed("\x9c")
        terminal.feed("\x9b2;1Hok")
        self.assertEqual(terminal.text(), "\nok")

    def test_tui_colours_cursor_redraw_and_split_sequences_are_preserved(self):
        output = ("\x1b[2J\x1b[H\x1b[1;36mAntigravity CLI\x1b[0m\r\n"
                  "> 1. Allow\r\n  2. Deny\x1b[?25l"
                  "\x1b[2;1H\x1b[2K  1. Allow"
                  "\x1b[3;1H\x1b[2K> 2. Deny\x1b[?25h")
        for chunk_size in (1, 7, len(output)):
            with self.subTest(chunk_size=chunk_size):
                terminal = Terminal(height=4, width=40)
                for start in range(0, len(output), chunk_size):
                    terminal.feed(output[start:start + chunk_size])
                self.assertEqual(terminal.text(), "Antigravity CLI\n  1. Allow\n> 2. Deny\n")

    def test_existing_delete_erase_and_scroll_commands_are_preserved(self):
        for output, expected in (
            ("abcdef\x1b[1;3H\x1b[2P", "abef\n\n"),
            ("abcdef\x1b[1;3H\x1b[2X", "ab  ef\n\n"),
            ("one\r\ntwo\r\nthree\x1b[2;1H\x1b[M", "one\nthree\n"),
            ("one\r\ntwo\r\nthree\x1b[S", "two\nthree\n"),
            ("one\r\ntwo\r\nthree\x1b[2;1H\x1b[J", "one\n\n"),
            ("one\r\ntwo\r\nthree\x1b[2;3H\x1b[1J", "\n\nthree"),
        ):
            with self.subTest(output=repr(output)):
                terminal = Terminal(height=3, width=12)
                terminal.feed(output)
                self.assertEqual(terminal.text(), expected)


class TerminalStartupTests(unittest.TestCase):
    def setUp(self):
        self.process = AGYTUIProcess(["unused"], "/project", extra_env={"HOME": "/project"})
        self.process.proc = Mock()
        self.process.proc.poll.return_value = None
        self.process._keys = Mock()

    def draw(self, notice, hint, cursor=None, visible=True):
        rule = "─" * 80
        rows = ["Antigravity CLI", *notice.splitlines(), rule, "> " + hint, rule]
        self.process.terminal.feed("\x1b[2J\x1b[H" + "\r\n".join(rows))
        row, column = cursor or (len(rows) - 1, 3)
        self.process.terminal.feed(f"\x1b[{row};{column}H" + ("\x1b[?25h" if visible else "\x1b[?25l"))

    def test_focused_composer_is_ready_with_new_release_announcements(self):
        cases = (
            (" ┃ Introducing Gemini 4 Neon\n ┃ esc to dismiss",
             "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)"),
            ("Novità di una versione futura\nSecondo annuncio\nAltri dettagli", "Scrivi qui per iniziare"),
            ("", "A different input hint"),
        )
        for notice, hint in cases:
            with self.subTest(notice=notice):
                self.draw(notice, hint)
                with patch("engine.antigravity_tui.time.sleep", side_effect=AssertionError("missed composer")):
                    self.process._startup()
                self.process._keys.assert_not_called()

    def test_inactive_or_incomplete_composer_does_not_receive_input(self):
        for cursor, visible, erase_border in (((1, 3), True, False), (None, False, False),
                                               (None, True, True), ((4, 8), True, False)):
            with self.subTest(cursor=cursor, visible=visible, erase_border=erase_border):
                self.draw(" ┃ Press ? for shortcuts", "Some text", cursor, visible)
                if erase_border:
                    self.process.terminal.feed("\x1b[5;1H\x1b[2K\x1b[4;3H")
                with patch("engine.antigravity_tui.time.monotonic", side_effect=[0, 1, 31]), \
                        patch("engine.antigravity_tui.time.sleep"):
                    with self.assertRaisesRegex(EngineError, "unsupported native screen"):
                        self.process._startup()
                self.process._keys.assert_not_called()

    def test_legacy_bare_prompt_and_shortcuts_footer_remain_supported(self):
        for screen in ("Antigravity CLI\r\n>\r\n" + "─" * 20, "? for shortcuts     Gemini"):
            with self.subTest(screen=screen):
                self.process.terminal.feed("\x1b[2J\x1b[H" + screen)
                with patch("engine.antigravity_tui.time.sleep", side_effect=AssertionError("missed legacy prompt")):
                    self.process._startup()
                self.process._keys.assert_not_called()

    def test_active_consent_screen_still_requires_known_terms(self):
        self.draw("Terms of Service & Data Use", "Some text")
        with self.assertRaisesRegex(EngineError, "unfamiliar consent screen"):
            self.process._startup()
        self.process._keys.assert_not_called()

    def test_theme_picker_with_overpainted_title(self):
        self.process.terminal.feed("Welcome to Antigravity CLI!\r\nCho▀▀▀ur color scheme:\r\n"
            "solarized light\r\ncolorblind-friendly dark\r\n[Next]\r\n↑/↓ Navigate · enter Confirm")
        self.process._keys.side_effect = lambda _: self.draw("", "Write a message")
        self.process._startup()
        self.process._keys.assert_called_once_with("\r")

    def test_login_screen_stops_before_sending_any_keys(self):
        self.process.terminal.feed("You are currently not signed in.\r\nSelect login method:\r\n> 1. Google OAuth")
        with self.assertRaisesRegex(EngineError, 'Run "agy" in a terminal'):
            self.process._startup()
        self.process._keys.assert_not_called()

    def test_login_instructions_in_conversation_do_not_block_ready_composer(self):
        self.draw("You are currently not signed in.\nSelect login method:\n> 1. Google OAuth", "Write a message")
        self.process._startup()
        self.process._keys.assert_not_called()


class TerminalReaderTests(unittest.TestCase):
    def make_process(self):
        project = Path(__file__).resolve().parents[1]
        process = AGYTUIProcess(["unused-local-fixture"], project, extra_env={"HOME": str(project)})
        process.proc = Mock()
        process.proc.poll.return_value = None
        process._read_receipts = Mock()
        process._review = Mock()
        return process

    def assert_callers_fail_promptly(self, process, error_type):
        # A missing check must fail this test immediately, not wait for a
        # startup timeout or depend on a provider process eventually exiting.
        callers = (
            lambda: process.receive(timeout=0),
            lambda: process._wait_screen(lambda text: False),
            process._startup,
            lambda: process.send({"event": "user", "message": {"content": "not sent"}}),
        )
        with patch("engine.antigravity_tui.time.sleep", side_effect=AssertionError("reader failure was not observed")):
            for caller in callers:
                with self.assertRaises(error_type):
                    caller()
        process._read_receipts.assert_not_called()
        process._review.assert_not_called()

    def test_eof_reaches_callers_while_process_is_still_alive(self):
        for end in (b"", EOFError(), OSError(errno.EIO, "PTY slave closed")):
            with self.subTest(end=repr(end)):
                process = self.make_process()
                with patch("engine.antigravity_tui.os.read", side_effect=[b"ok", end]):
                    process._read_terminal()
                self.assertIn("ok", process.screen())
                self.assert_callers_fail_promptly(process, EOFError)

    def test_reader_os_error_keeps_its_cause_and_reaches_callers(self):
        process = self.make_process()
        failure = OSError(errno.EBADF, "fixture descriptor failure")
        with patch("engine.antigravity_tui.os.read", side_effect=failure):
            process._read_terminal()
        with self.assertRaises(EngineError) as caught:
            process.receive(timeout=0)
        self.assertIs(caught.exception.__cause__, failure)
        self.assert_callers_fail_promptly(process, EngineError)

    def test_decoder_flushes_incomplete_utf8_at_eof(self):
        process = self.make_process()
        with patch("engine.antigravity_tui.os.read", side_effect=[b"\xe2", b"\x82", b""]):
            process._read_terminal()
        self.assertEqual(process.screen().splitlines()[0], "\ufffd")
        self.assert_callers_fail_promptly(process, EOFError)

    def test_cancellation_still_takes_precedence(self):
        process = self.make_process()
        process._terminal_error = ValueError("fixture parser error")
        process._eof = True
        process.cancelled = True
        with patch.object(process, "_kill") as kill:
            with self.assertRaises(ProcessInterrupted):
                process.check()
        kill.assert_called_once_with()

    def run_local_pty_reader(self, process, payload):
        master, slave = pty.openpty()
        process.master = master
        thread = threading.Thread(target=process._read_terminal)
        thread.start()
        try:
            os.write(slave, payload)
            os.close(slave)
            slave = None
            thread.join(timeout=2)
            self.assertFalse(thread.is_alive(), "local PTY reader did not finish")
        finally:
            if slave is not None:
                os.close(slave)
            os.close(master)
            thread.join(timeout=2)
            self.assertFalse(thread.is_alive(), "local PTY reader survived cleanup")

    def test_real_pty_malformed_output_is_rendered_and_eof_is_observable(self):
        process = self.make_process()
        self.run_local_pty_reader(process, b"hello\x1b[1?A\x1b[2;1Hworld")
        self.assertEqual(process.screen().splitlines()[:2], ["hello", "world"])
        self.assert_callers_fail_promptly(process, EOFError)

    def test_real_pty_reader_exception_reaches_callers(self):
        process = self.make_process()
        failure = ValueError("fixture rendering error")
        with patch.object(process.terminal, "feed", side_effect=failure):
            self.run_local_pty_reader(process, b"output")
        with self.assertRaises(EngineError) as caught:
            process.receive(timeout=0)
        self.assertIs(caught.exception.__cause__, failure)
        self.assert_callers_fail_promptly(process, EngineError)


if __name__ == "__main__":
    unittest.main()
