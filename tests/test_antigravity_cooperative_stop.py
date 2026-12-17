import json
from pathlib import Path
import tempfile
import time
import unittest
import uuid
from unittest.mock import patch

from engine.antigravity_stop import AntigravityStopControl, native_hook, STOP_TIMEOUT_SECONDS
from engine.subagents import SubagentHub
from tests.test_antigravity_native_stop import Process, Session


class CooperativeStopTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="agy-native-stop-")
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.hub = SubagentHub()
        self.identity = str(uuid.uuid4())
        self.child = self.hub.ensure(self.identity, title="Test nativo", prompt="Original task")
        self.process, self.session = Process(), Session()
        self.control = AntigravityStopControl(self.process, {"subagents": self.hub}, self.session, self.directory)
        self.addCleanup(self.control.close)
        self.item = {"controlId": "stop-1", "agentId": self.identity, "action": "stop", "sender": "user"}
        self.event = {"conversationId": self.identity, "invocationNum": 2}

    def test_stop_requires_native_idle_receipt_and_preserves_same_child(self):
        self.control.dispatch(self.item)
        self.control.pump()
        self.assertEqual(self.session.results, [])
        self.assertEqual(native_hook(self.directory, "post", self.event), {"terminationBehavior": "terminate"})
        self.control.pump()
        self.assertEqual(self.session.results, [])
        native_hook(self.directory, "stop", {**self.event, "fullyIdle": False, "terminationReason": "TERMINAL_CUSTOM_HOOK"})
        self.control.pump()
        self.assertEqual(self.session.results, [])
        native_hook(self.directory, "stop", {**self.event, "fullyIdle": True, "terminationReason": "TERMINAL_CUSTOM_HOOK", "error": ""})
        self.control.pump()
        self.assertTrue(self.session.results[-1][1]["accepted"])
        self.assertTrue(self.session.results[-1][1]["cooperative"])
        self.assertIs(self.hub.sessions[self.identity], self.child)
        self.assertEqual(self.child.input, "Original task")
        self.assertFalse(getattr(self.child, "native_terminated", False))
        self.assertEqual(self.process.sent, [])
        self.assertFalse(self.session.subagent_notifications)

    def test_natural_stop_error_wrong_identity_and_repeated_post_do_not_ack(self):
        self.control.dispatch(self.item)
        native_hook(self.directory, "stop", {**self.event, "fullyIdle": True, "terminationReason": "NO_TOOL_CALL"})
        self.assertEqual(native_hook(self.directory, "post", {"conversationId": str(uuid.uuid4())}), {})
        native_hook(self.directory, "post", self.event)
        self.assertEqual(native_hook(self.directory, "post", self.event), {})
        native_hook(self.directory, "stop", {**self.event, "fullyIdle": True, "terminationReason": "TERMINAL_CUSTOM_HOOK", "error": "failure"})
        self.control.pump()
        self.assertFalse(self.session.results)

    def test_timeout_revokes_unconsumed_stop_without_claiming_success(self):
        self.control.dispatch(self.item)
        item, started = self.control.stop_pending[self.identity]
        self.control.stop_pending[self.identity] = (item, started - 31)
        self.control.pump()
        self.assertFalse(self.session.results[-1][1]["accepted"])
        self.assertFalse(self.session.results[-1][1]["deliveryUncertain"])
        self.assertEqual(native_hook(self.directory, "post", self.event), {})

    def test_explicit_failure_arrives_before_thirty_second_host_deadline(self):
        self.control.dispatch(self.item)
        item, started = self.control.stop_pending[self.identity]
        with patch('engine.antigravity_stop.time.monotonic', return_value=started + STOP_TIMEOUT_SECONDS - .1):
            self.control.pump()
        self.assertEqual(self.session.results, [])
        with patch('engine.antigravity_stop.time.monotonic', return_value=started + STOP_TIMEOUT_SECONDS):
            self.control.pump()
        self.assertLessEqual(STOP_TIMEOUT_SECONDS, 25)
        self.assertFalse(self.session.results[-1][1]['accepted'])
        self.assertIn('Stop timeout', self.session.results[-1][1]['error'])
        self.assertEqual(native_hook(self.directory, 'post', self.event), {})

    def test_timeout_after_emission_reports_uncertainty_and_close_revokes(self):
        self.control.dispatch(self.item)
        native_hook(self.directory, "post", self.event)
        item, started = self.control.stop_pending[self.identity]
        self.control.stop_pending[self.identity] = (item, started - 31)
        self.control.pump()
        self.assertTrue(self.session.results[-1][1]["deliveryUncertain"])
        self.control.dispatch({**self.item, "controlId": "stop-2"})
        self.control.close()
        self.assertEqual(native_hook(self.directory, "post", self.event), {})


if __name__ == "__main__":
    unittest.main()
