"""Native v1 selection preserves metadata and exact verified assignments."""
import copy
import json
from pathlib import Path
import tempfile
import subprocess
import sys
import unittest
from unittest.mock import patch

from engine.codex_catalog import native_catalog, select_native_v1
from engine.codex_permissions import CodexProtocol
from engine.context import ContextTracker
from engine.errors import EngineError
from engine.file_access_hook import Call, subagent_call_boundary
from engine.stream import Transcript
from engine.subagents import SubagentHub


class CatalogTests(unittest.TestCase):
    def catalog(self):
        return {"metadata": {"unchanged": True}, "models": [
            {"slug": "same-model", "multi_agent_version": "v2", "multi_agent_reasoning_effort": "xhigh",
             "instructions": "original", "tools": ["native"]},
            {"slug": "other", "multi_agent_version": "v2"}]}

    def test_only_selected_protocol_changes_no_effort_or_model_fallback(self):
        original = self.catalog()
        result, diagnostics = select_native_v1(original, "same-model")
        expected = copy.deepcopy(original)
        expected["models"][0]["multi_agent_version"] = "v1"
        self.assertEqual(result, expected)
        self.assertEqual(original, self.catalog())
        self.assertEqual(diagnostics[0]["catalogMultiAgentReasoningEffort"], "xhigh")
        with self.assertRaises(EngineError):
            select_native_v1(original, "unavailable")
        with self.assertRaises(EngineError):
            select_native_v1({"models": []})

    def test_cli_catalog_used_and_private_override_removed_after_launch(self):
        with tempfile.TemporaryDirectory() as directory:
            reply = type("Result", (), {"returncode": 0, "stdout": json.dumps(self.catalog())})()
            with patch("engine.codex_catalog.subprocess.run", return_value=reply) as run, \
                    patch("engine.chat_isolation.provider_runtime_env", return_value={"TMPDIR": directory}):
                with native_catalog("codex", "same-model", directory) as (argv, info):
                    path = Path(json.loads(argv[1].split("=", 1)[1]))
                    self.assertTrue(path.is_file())
                    self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                    self.assertEqual(info["protocol"], "v1")
                    self.assertEqual(json.loads(path.read_text())["models"][0]["instructions"], "original")
                self.assertFalse(path.exists())
            self.assertEqual(run.call_args.args[0], ["codex", "debug", "models"])
            self.assertEqual(run.call_args.kwargs["stdin"], subprocess.DEVNULL)

    def test_failed_or_invalid_discovery_closes_stdin_and_never_yields_override(self):
        for reply in (type("Reply", (), {"returncode": 1, "stderr": "catalog unavailable"})(),
                      type("Reply", (), {"returncode": 0, "stdout": "not json"})()):
            with patch("engine.codex_catalog.subprocess.run", return_value=reply) as run, \
                    patch("engine.chat_isolation.provider_runtime_env", return_value={}):
                with self.assertRaises(EngineError):
                    with native_catalog("codex", "same-model", "."):
                        self.fail("Failed discovery must not launch an app-server")
                self.assertEqual(run.call_args.kwargs["stdin"], subprocess.DEVNULL)

    def test_disabled_text_only_never_queries_or_enables_agents(self):
        with patch("engine.codex_catalog.subprocess.run") as run:
            with native_catalog("codex", "same-model", ".", enabled=False) as result:
                self.assertEqual(result, ([], None))
            run.assert_not_called()

    def test_discovery_failure_does_not_consume_a_real_host_followup_pipe(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / "catalog-peer"
            driver = (
                "import sys\nfrom engine.codex_catalog import native_catalog\n"
                "from engine.errors import EngineError\n"
                "try:\n with native_catalog(sys.argv[1], 'same-model', sys.argv[2]): pass\n"
                "except EngineError: pass\n"
                "print(sys.stdin.read(), end='')\n")
            for exit_code in (0, 1):
                binary.write_text("#!" + sys.executable + "\nimport sys\nsys.stdin.read()\n"
                                  + "print('invalid catalog')\nraise SystemExit(" + str(exit_code) + ")\n")
                binary.chmod(0o700)
                completed = subprocess.run([sys.executable, "-c", driver, str(binary), directory],
                    cwd=Path(__file__).resolve().parents[1], input="HOST_FOLLOWUP_UNCONSUMED\n",
                    text=True, capture_output=True, timeout=5, check=True)
                self.assertEqual(completed.stdout, "HOST_FOLLOWUP_UNCONSUMED\n")


class V1BoundaryTests(unittest.TestCase):
    def setUp(self):
        self.scope = {"subagent_parent_configuration": {"model": "same-model", "effort": "ultra"}}

    def boundary(self, name, args, child=False):
        scope = {**self.scope, **({"subagent_parent_chat_id": "parent"} if child else {})}
        return subagent_call_boundary(scope, Call(name, args, "."))

    def test_plain_and_namespaced_v1_require_explicit_no_fork_and_matching_settings(self):
        for name in ("spawn_agent", "multi_agent_v1__spawn_agent", "multi_agent_v1spawn_agent"):
            args = {"message": "[YAAM task title] Inspect original assignment\nRead exact input.", "fork_context": False}
            self.assertIsNone(self.boundary(name, args))
            for message in ("Inspect the original assignment", "[YAAM task title] Agent\nRead input.",
                            "[YAAM task title] " + "a" * 81 + "\nRead input.", "[YAAM task title] Inspect logs"):
                self.assertIn("first message line", self.boundary(name, {**args, "message": message}))
            for bad in (True, None, "false", 0):
                self.assertIn("fork_context", self.boundary(name, {**args, "fork_context": bad}))
            for override in ({"model": "other"}, {"reasoning_effort": "high"}):
                self.assertIn("parent's model and effort", self.boundary(name, {**args, **override}))
            self.assertIsNone(self.boundary(name, {**args, "model": "same-model", "reasoning_effort": "ultra"}))
            self.assertIn("cannot create", self.boundary(name, args, child=True))
        self.assertIn("fork_turns", self.boundary("collaborationspawn_agent", {"task_name": "inspect_logs"}))

    def test_child_cannot_use_concatenated_v1_controls(self):
        for name in ("send_input", "wait_agent", "list_agents", "close_agent", "interrupt_agent"):
            self.assertIn("cannot read", self.boundary("multi_agent_v1" + name, {"target": "parent"}, child=True))


class V1AssignmentTests(unittest.TestCase):
    def test_first_child_input_and_spawn_share_one_assignment_in_either_order(self):
        prompt = "[YAAM task title] Titolo originale\n  Verifica il parser.\n"
        for echo_first in (True, False):
            with self.subTest(echo_first=echo_first):
                protocol = CodexProtocol(Transcript(), ContextTracker("openai", "test"), ".")
                protocol.thread_id = "parent"
                hub = protocol.state["subagents"] = SubagentHub()
                def echo(identity, sender="parent"):
                    protocol.notification("item/completed", {"threadId": "child", "item": {
                        "id": identity, "type": "userMessage", "sender": sender,
                        "content": [{"type": "inputText", "text": prompt}]}})
                if echo_first:
                    echo("wire-id")
                protocol.notification("item/completed", {"threadId": "parent", "item": {
                    "type": "collabAgentToolCall", "tool": "spawnAgent", "id": "call", "status": "completed",
                    "senderThreadId": "parent", "receiverThreadIds": ["child"], "prompt": prompt}})
                echo("wire-id")
                echo("follow-up", "user")
                child = hub.sessions["child"]
                self.assertEqual([(row["id"], row["sender"]) for row in child.messages],
                                 [("assignment:child", "parent"), ("follow-up", "user")])
                self.assertEqual(child.original_assignment["prompt"], prompt)
                self.assertEqual(child.title, "Titolo originale")

    def test_exact_completed_native_spawn_association_replay_and_followup(self):
        protocol = CodexProtocol(Transcript(), ContextTracker("openai", "same-model"), ".")
        protocol.thread_id = "parent"
        hub = protocol.state["subagents"] = SubagentHub()
        original = {"type": "collabAgentToolCall", "id": "spawn-exact", "tool": "spawnAgent",
                    "senderThreadId": "parent", "receiverThreadIds": ["child-native"], "status": "completed",
                    "prompt": "[YAAM task title] Verify exact input\nOriginal task.\n  Preserve whitespace.\n"}
        capture = protocol.assignment_capture
        for invalid in ({"senderThreadId": "unrelated"}, {"tool": "sendInput"},
                        {"status": "inProgress"}, {"receiverThreadIds": []}, {"prompt": None}):
            self.assertIsNone(capture.collab(hub, "parent", {**original, **invalid}))
        protocol.notification("item/started", {"threadId": "parent", "item": {
            **original, "receiverThreadIds": [], "status": "inProgress"}})
        self.assertFalse(hub.sessions)
        protocol.notification("item/completed", {"threadId": "parent", "item": original})
        child = hub.sessions["child-native"]
        self.assertEqual(child.id, "child-native")
        self.assertEqual(child.title, "Verify exact input")
        self.assertEqual(child.title_source, "task")
        self.assertIs(hub.sessions["spawn-exact"], child)
        self.assertEqual(child.original_input, original["prompt"])
        self.assertEqual(child.input_capture["nativeAgentId"], "child-native")
        self.assertEqual(child.input_capture["toolCallId"], "spawn-exact")
        self.assertEqual(child.original_assignment, original)
        capture.collab(hub, "parent", {**original, "prompt": "Later replay"})
        self.assertEqual(child.original_input, original["prompt"])


if __name__ == "__main__":
    unittest.main()
