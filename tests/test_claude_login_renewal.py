"""A Claude turn that loses its login goes on in a new CLI resuming the same session.

Claude reports a login it could not renew as an API error message (error
"authentication_failed") followed by a failed result. It happens when the user
answers a question after a long wait: the access token expired meanwhile and
the refresh failed. A new CLI reads the login again from the user's store.
"""
import contextlib
from collections import deque
import io
import tempfile
import unittest
from unittest.mock import patch

from engine import runtime
from engine.permission_clis import LOGIN_EXPIRED, run_claude_interactive
from engine.permission_rpc import ProcessInterrupted

FAILURE = "Failed to authenticate: OAuth session expired and could not be refreshed"


def text(value):
    return {"type": "assistant", "message": {"id": "message", "model": "claude-model", "role": "assistant",
                                             "usage": {"input_tokens": 10, "output_tokens": 2},
                                             "content": [{"type": "text", "text": value}]}}


class FakeClaude:
    """One Claude CLI of the turn: it follows the script of its launch."""

    def __init__(self, turn, argv, index):
        self.turn, self.argv, self.index = turn, argv, index
        self.events, self.sent = deque(), []
        self.cancelled = self.timed_out = False
        self.proc = None
        self.finished = False

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def stderr_text(self):
        return ""

    def check(self):
        # Like JSONLineProcess: Stop marks the CLI cancelled and interrupts the turn.
        if runtime.is_cancelled():
            self.cancelled = True
            raise ProcessInterrupted("Execution stopped.")

    def finish(self, grace_sec=1):
        self.finished = True

    def send(self, event):
        self.sent.append(event)
        if event.get("type") == "control_request":
            self.events.append({"type": "control_response", "response": {
                "subtype": "success", "request_id": event["request_id"], "response": {}}})
        elif event.get("type") == "user":
            failing = self.index < self.turn.failures
            if not (failing and self.turn.early):
                self.events.append({"type": "system", "subtype": "init", "session_id": "session-7"})
                self.events.append(text("Controllo i file. " if failing else "Fatto."))
            if failing:
                self.events.append({"type": "assistant", "error": "authentication_failed",
                                    "message": {"role": "assistant", "content": [{"type": "text", "text": FAILURE}]}})
                self.events.append({"type": "result", "is_error": True, "result": FAILURE})
            else:
                self.events.append({"type": "result", "is_error": False, "result": "Fatto.",
                                    "session_id": "session-7"})

    def receive(self, timeout=0.1):
        return self.events.popleft() if self.events else None

    def user_messages(self):
        return [event["message"]["content"] for event in self.sent if event.get("type") == "user"]


class Turn:
    def __init__(self, failures=1, early=False):
        self.failures, self.early = failures, early
        self.launches = []

    def factory(self, argv, cwd, timeout_ms=0, extra_env=None):
        process = FakeClaude(self, list(argv), len(self.launches))
        self.launches.append(process)
        return process


class ClaudeLoginRenewalTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.addCleanup(runtime.reset)

    def run_turn(self, turn, **options):
        with tempfile.TemporaryDirectory(prefix="YAAM-claude-login-") as directory, \
                patch("engine.providers.resolve_binary", return_value="/claude"), \
                patch("engine.permission_clis.JSONLineProcess", side_effect=turn.factory), \
                patch("engine.permission_clis.LOGIN_RETRY_DELAYS", (0.0, 0.0)), \
                contextlib.redirect_stdout(io.StringIO()):
            return run_claude_interactive("claude-model", "high", "Rispondi alle domande", directory,
                                          permission_mode="claude:bypassPermissions", **options)

    def test_native_skill_preserves_user_context_and_raw_arguments(self):
        turn = Turn(failures=0)
        raw = "/simplify l'architettura"
        result = self.run_turn(turn, native_prompt=raw)
        self.assertEqual(result["code"], 0)
        blocks, = turn.launches[0].user_messages()
        self.assertIn("Rispondi alle domande", blocks[0]["text"])
        self.assertEqual(blocks[1:], [{"type": "text", "text": raw}])

    def test_a_lost_login_resumes_the_same_session_in_a_new_cli(self):
        turn = Turn(failures=1)
        result = self.run_turn(turn)
        self.assertEqual(result["code"], 0, result)
        self.assertNotIn("errorKey", result)
        # The answer goes on in the same message; the failure is not shown.
        self.assertIn("Controllo i file.", result["stdout"])
        self.assertIn("Fatto.", result["stdout"])
        self.assertNotIn(FAILURE, result["stdout"] + result["output"])
        first, second = turn.launches
        self.assertTrue(first.finished)
        self.assertNotIn("--resume", first.argv)
        self.assertEqual(second.argv[-2:], ["--resume", "session-7"])
        self.assertEqual(second.argv[:-2], first.argv)
        [notice] = second.user_messages()
        self.assertTrue(notice.startswith("[YAAM host notice, not written by the user]"))
        self.assertIn(FAILURE, notice)
        self.assertIn("do not repeat", notice)

    def test_a_login_lost_before_the_session_started_sends_the_message_again(self):
        turn = Turn(failures=1, early=True)
        result = self.run_turn(turn)
        self.assertEqual(result["code"], 0, result)
        first, second = turn.launches
        self.assertNotIn("--resume", second.argv)
        self.assertEqual(second.user_messages(), first.user_messages())
        self.assertIn("Rispondi alle domande", second.user_messages()[0])

    def test_a_login_that_stays_expired_says_what_to_do(self):
        turn = Turn(failures=5)
        result = self.run_turn(turn)
        # The first CLI and two new ones, then the failure reaches the user.
        self.assertEqual(len(turn.launches), 3)
        self.assertEqual(result["code"], 1)
        self.assertEqual(result["errorKey"], LOGIN_EXPIRED)
        self.assertEqual(result["detail"], FAILURE)
        self.assertEqual(result["stdout"].count(FAILURE), 1)

    def test_stop_during_the_wait_cancels_instead_of_starting_a_new_cli(self):
        turn = Turn(failures=1)

        def stop_now(_delay):
            runtime.request_cancel()
            return False

        with patch("engine.permission_clis._wait_before_relaunch", side_effect=stop_now):
            result = self.run_turn(turn)
        self.assertEqual(len(turn.launches), 1)
        self.assertEqual(result["code"], -1)
        self.assertTrue(result["cancelled"])


if __name__ == "__main__":
    unittest.main()
