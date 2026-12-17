"""Process lifecycle through engine.chat and a local Claude protocol fixture."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import psutil
from engine import chat_checkpoint, subagent_archive
from engine.chat_scope import build_chat_scope
from engine.live_provider import has_pending_work
from engine.native_subagent_control import NativeSubagentControl
from engine.project_layout import chat_file, chats_dir
from engine.subagent_name_mcp import NameBridge, _bridge_request
from engine.subagent_scope import load_subagent_scope, native_child_scope
from engine.subagent_store import atomic_json
from engine.subagents import SubagentHub


CLI = """
import json, os, sys, time
from pathlib import Path
scratch = Path(FIXTURE_DIR)
def emit(event):
    print(json.dumps(event), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    if msg["type"] == "control_request":
        emit({"type":"control_response","response":{"request_id":msg["request_id"],"subtype":"success"}})
    elif msg["type"] == "user":
        prompt = msg["message"]["content"]
        text = prompt.split("[YAAM child message]\\n")[-1].split("\\n\\n")[0]
        spec = json.loads(Path(sys.argv[sys.argv.index("--mcp-config")+1]).read_text())["mcpServers"]
        env = spec["YAAM_conversation_isolation_sys"]["env"]
        scope = json.loads(Path(env["YAAM_CHAT_SCOPE_FILE"]).read_text())
        with (scratch / "calls").open("a") as stream:
            print(json.dumps({"prompt":prompt, "text":text, "pid":os.getpid(), "ppid":os.getppid(),
                  "model":sys.argv[sys.argv.index("--model")+1], "effort":sys.argv[sys.argv.index("--effort")+1],
                  "servers":sorted(spec), "leak":os.getenv("YAAM_PARENT_SECRET"), "allowed":scope["read_chat_ids"],
                  "scope":scope["chat_id"], "parent":scope["subagent_parent_chat_id"]}), file=stream)
        if text.startswith("hold"):
            while not (scratch / text).exists():
                time.sleep(0.01)
        if text == "crash":
            sys.exit(17)
        import asyncio
        sys.path.insert(0, spec["YAAM_references_sys"]["env"]["PYTHONPATH"])
        from tests.fixtures.title_summary_peer import submit_sources
        asyncio.run(submit_sources(sys.argv, []))
        answer = "receipt-" + text
        emit({"type":"assistant","message":{"id":"local","content":[{"type":"text","text":answer}]}})
        emit({"type":"result","subtype":"success","result":answer,"session_id":"fixture"})
"""


@unittest.skipUnless(os.name == "posix", "The protocol fixture uses a POSIX executable.")
class ManagedProcesses(unittest.TestCase):
    def setUp(self):
        area = tempfile.TemporaryDirectory()
        self.addCleanup(area.cleanup)
        self.area = Path(area.name).resolve()
        self.root = self.area / "project"
        home = self.area / "home"
        binary = home / ".local/bin/claude"
        binary.parent.mkdir(parents=True)
        binary.write_text("#!" + sys.executable + "\n" + CLI.replace("FIXTURE_DIR", repr(str(self.area))))
        binary.chmod(0o700)
        self.enterContext(patch.dict(os.environ, {"HOME":str(home), "PATH":str(binary.parent) + ":/usr/bin:/bin",
            "TMPDIR":str(self.area), "YAAM_PARENT_SECRET":"parent-only", "PYTHONDONTWRITEBYTECODE":"1"}, clear=True))
        self.parent = chat_file(self.root, "parent")
        atomic_json(self.parent, {"id":"parent", "messages":[{"role":"user","content":"secret-parent-history"}]})
        self.scope = build_chat_scope({"conversationId":"parent"}, self.root)
        self.events = []
        self.open_bridge()

    def open_bridge(self):
        self.notifications = []
        self.bridge = NameBridge(scope=self.scope, config={"provider":"claude","model":"fixture-model",
            "effort":"medium","permissionMode":"ask","mcpServers":[{"kind":"mcp","server":"YAAM","name":"YAAM_print"}]},
            on_change=self.events.append, on_notification=self.notifications.append)
        self.addCleanup(self.bridge.close)
        self.manager = self.bridge.managed
        self.hub = SubagentHub()
        self.hub.name_bridge = self.bridge
        self.state = {"subagents":self.hub}

    def create(self, text, model=None, effort=None):
        result = self.manager.create("Inspect isolated child", text, model, effort)
        self.ident = result["agentId"]
        self.path = chat_file(self.root, result["chatId"])
        return result

    def calls(self):
        path = self.area / "calls"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def until(self, predicate):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.02)
        self.fail("Timeout. Last managed child state: " + str(self.events[-1:] or []))

    def idle(self):
        self.until(lambda: self.manager.sessions[self.ident].thread is None)

    def test_scope_selection_queue_ui_and_review(self):
        result = self.create("hold-initial")
        self.until(lambda: self.calls())
        snapshot = load_subagent_scope(self.root, self.path.stem)
        self.assertEqual(snapshot["scope"]["read_chat_ids"], [self.path.stem])
        self.assertEqual(snapshot["scope"]["mcp_servers"][0]["name"], "YAAM_print")
        with self.assertRaisesRegex(ValueError, "own engine"):
            native_child_scope(self.scope, {"agent_id":self.ident})
        self.assertTrue(has_pending_work(self.state))
        url = f"http://127.0.0.1:{self.bridge.server.server_port}/name"
        queued = _bridge_request(url, self.bridge.token, {"agent_id":self.ident,"action":"message","content":"second"}, "/control")
        self.assertTrue(queued["queued"])
        replies = []
        session = SimpleNamespace(complete_subagent_control=lambda _, reply: replies.append(reply))
        ui = NativeSubagentControl("claude", None, self.state, session)
        envelope = {"controlId":"ui-1", "sourceQueueEntryId":"user-entry", "agentId":self.ident,
                    "action":"message", "content":"third", "sender":"user"}
        ui.dispatch(envelope)
        ui.dispatch(envelope)
        self.assertTrue(replies[0]["queued"])
        self.assertTrue(replies[1]["duplicate"])
        chat = json.loads(self.path.read_text())
        chat["messages"].extend([{"role":"user","sender":"user","content":"third","queueEntryId":"user-entry"},
                                 {"role":"assistant","status":"running","content":"","queueEntryId":"user-entry"}])
        atomic_json(self.path, chat)
        (self.area / "hold-initial").touch()
        self.idle()
        calls = self.calls()
        self.assertEqual([c["text"] for c in calls], ["hold-initial","second","third"])
        self.assertEqual(len({c["ppid"] for c in calls}), 3)
        for call in calls:
            self.assertNotEqual(call["ppid"], os.getpid())
            self.assertEqual((call["model"],call["effort"]), ("fixture-model","medium"))
            self.assertIsNone(call["leak"])
            self.assertIn("YAAM_conversation_isolation_sys", call["servers"])
            self.assertEqual((call["scope"],call["parent"],call["allowed"]), (self.path.stem,"parent",[self.path.stem]))
            self.assertNotIn("secret-parent-history", call["prompt"])
        self.assertIn("receipt-second", calls[-1]["prompt"])
        self.assertNotIn('"content":"third"', calls[1]["prompt"])
        self.assertNotIn(self.ident, self.hub.sessions)
        self.assertFalse(self.path.with_name("native.json").exists())
        saved = chat_checkpoint.save(str(chats_dir(self.root)), self.path.stem, chat)
        self.assertTrue(saved.get("ok"), saved)
        title = result["title"]
        self.assertEqual(saved["title"], title)
        committed = json.loads(self.path.read_text())
        self.assertEqual((committed["title"], committed["subagentOrigin"]["title"]), (title, title))
        # Early managed transcripts carried the assignment title only at the
        # top level. A stale renderer can still save one after a turn commits.
        del committed["subagentOrigin"]["title"]
        atomic_json(self.path, committed)
        chat["subagentOrigin"].pop("title", None)
        self.assertGreater(committed["subagentOrigin"]["managedRevision"], chat["subagentOrigin"]["managedRevision"])
        restored = chat_checkpoint.save(str(chats_dir(self.root)), self.path.stem, chat)
        self.assertTrue(restored.get("ok"), restored)
        self.assertEqual(restored["title"], title)
        repaired = json.loads(self.path.read_text())
        self.assertEqual((repaired["title"], repaired["subagentOrigin"]["title"]), (title, title))
        self.assertEqual(repaired["messages"], committed["messages"])
        for message in repaired["messages"]:
            self.assertTrue(message["sentAt"])
            if message["role"] == "assistant":
                self.assertEqual((message["provider"], message["model"], message["effort"]), ("claude", "fixture-model", "medium"))
        self.assertEqual(result["chatId"], self.path.stem)
        self.assertTrue(has_pending_work(self.state))
        self.assertIn("waiting", [e["status"] for e in self.bridge.poll_notifications()])
        with self.assertRaisesRegex(ValueError, "Read all"):
            self.bridge.control(self.ident, "message", "unreviewed")
        with self.assertRaisesRegex(ValueError, "Read all"):
            self.bridge.resolve(self.ident, "Parent verified the three expected receipts.")
        messages = self.bridge.read(self.ident)["messages"]
        self.assertEqual([m["content"] for m in messages], ["hold-initial","receipt-hold-initial",
                        "second","receipt-second","third","receipt-third"])
        self.bridge.resolve(self.ident, "Parent verified the three expected receipts.")
        self.assertFalse(has_pending_work(self.state))
        self.bridge.close()
        self.open_bridge()
        self.assertEqual(self.bridge.find(self.ident)["title"], title)
        reopened = json.loads(self.path.read_text())
        self.assertEqual((reopened["title"], reopened["subagentOrigin"]["title"]), (title, title))

    def test_stop_reopen_and_checkpoint(self):
        self.create("hold-stop", "selected-model", "high")
        self.until(lambda: self.calls())
        first = self.calls()[0]
        with self.assertRaisesRegex(ValueError, "Another engine"):
            NameBridge(scope=self.scope)
        self.assertEqual((first["model"], first["effort"]), ("selected-model","high"))
        self.bridge.control(self.ident, "message", "pending")
        stop = self.manager.control(self.ident, "stop", control_id="stop-1")
        self.assertEqual(stop["pausedMessages"], 1)
        self.until(lambda: not any(psutil.pid_exists(pid) for pid in (first["pid"],first["ppid"])))
        self.bridge.close()
        self.open_bridge()
        self.assertTrue(self.manager.owns(self.ident))
        self.assertEqual(len(self.calls()), 1)
        chat = json.loads(self.path.read_text())
        chat["compaction"] = {"summary":"Only the checkpoint survives.", "through":2}
        receipt = chat_checkpoint.save(str(chats_dir(self.root)), self.path.stem, chat, nativeHost=True)
        self.assertTrue(receipt.get("ok"), receipt)
        self.assertNotIn("hostOperation", receipt)
        read = self.bridge.read(self.ident)
        self.assertEqual(read["summary"], chat["compaction"]["summary"])
        self.assertEqual([(m["status"], m["content"]) for m in read["messages"]], [("queued", "pending")])
        self.bridge.control(self.ident, "message", "resume")
        self.idle()
        self.assertEqual([c["text"] for c in self.calls()], ["hold-stop","pending","resume"])
        for call in self.calls()[1:]:
            self.assertIn("Only the checkpoint survives.", call["prompt"])
            self.assertNotIn("hold-stop", call["prompt"])
        self.bridge.read(self.ident)
        self.bridge.resolve(self.ident, "Verified the queued response and the final resumed response.")
        atomic_json(self.parent, {"id":"parent","messages":[{"role":"assistant","content":"",
                                                            "subagents":[self.bridge.find(self.ident)]}]})
        self.bridge.read(self.ident)
        self.bridge.control(self.ident, "message", "hold-archive")
        self.until(lambda: self.calls()[-1]["text"] == "hold-archive")
        self.assertTrue(self.manager.control(self.ident, "stop", control_id="stop-1")["duplicate"])
        self.assertTrue(self.manager.has_running())
        preview = subagent_archive.archive(str(chats_dir(self.root)), "parent", self.ident, nativeHost=True)
        self.assertFalse(preview["ok"])
        self.assertNotIn("hostOperation", preview)
        self.assertFalse(subagent_archive.archive(str(chats_dir(self.root)), "parent", self.ident)["ok"])
        chat = json.loads(self.path.read_text())
        chat["compaction"] = {"summary":"Busy", "through":len(chat["messages"])}
        self.assertFalse(chat_checkpoint.save(str(chats_dir(self.root)), self.path.stem, chat, nativeHost=True)["ok"])
        (self.area / "hold-archive").touch()
        self.idle()
        self.bridge.read(self.ident)
        self.bridge.resolve(self.ident, "Verified completion of the last queued assignment.")
        archived = subagent_archive.archive(str(chats_dir(self.root)), "parent", self.ident)
        self.assertTrue(archived.get("ok"), archived)
        with self.assertRaises(ValueError):
            self.manager.control(self.ident, "message", "archived")
        self.bridge.close()
        self.open_bridge()
        self.assertFalse(self.manager.owns(self.ident))

    def test_engine_close_and_crash_recovery_do_not_replay(self):
        self.bridge.close()
        owner_code = """
import sys
from engine.chat_scope import build_chat_scope
from engine.subagent_name_mcp import NameBridge
bridge = NameBridge(scope=build_chat_scope({"conversationId":"parent"}, sys.argv[1]),
                    config={"provider":"claude","model":"fixture-model","effort":"medium","permissionMode":"ask"})
child = bridge.managed.create("Crash fixture", "hold-close")
bridge.control(child["agentId"], "message", "queued")
print(child["agentId"], flush=True)
sys.stdin.readline()
"""
        owner = subprocess.Popen([sys.executable, "-c", owner_code, str(self.root)],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(owner.stdout.close)
        self.addCleanup(owner.stdin.close)
        from engine.session_stream import stop
        self.addCleanup(stop, owner)
        self.ident = owner.stdout.readline().strip()
        self.until(lambda: self.calls())
        first = self.calls()[0]
        owner.kill()
        owner.wait(timeout=5)
        self.until(lambda: not any(psutil.pid_exists(pid) for pid in (first["pid"],first["ppid"])))
        self.open_bridge()
        self.assertIsNone(self.manager.sessions[self.ident].thread)
        self.assertEqual([(item["id"], item["status"]) for item in self.notifications], [(self.ident, "failed")])
        self.assertEqual(self.bridge.find(self.ident)["status"], "failed")
        self.assertEqual(len(self.calls()), 1)
        self.bridge.read(self.ident)
        self.bridge.control(self.ident, "message", "crash")
        self.idle()
        self.assertEqual(self.bridge.find(self.ident)["status"], "failed")
        self.assertEqual([c["text"] for c in self.calls()], ["hold-close","queued","crash"])

    def test_close_stops_engine_and_provider_with_queue_intact(self):
        self.create("hold-cleanup")
        self.until(lambda: self.calls())
        first = self.calls()[0]
        self.bridge.control(self.ident, "message", "retained")
        self.bridge.close()
        self.until(lambda: not any(psutil.pid_exists(pid) for pid in (first["pid"],first["ppid"])))
        self.open_bridge()
        self.assertFalse(self.manager.has_running())
        self.assertEqual(self.bridge.read(self.ident)["messages"][-1]["content"], "retained")
        self.assertEqual([call["text"] for call in self.calls()], ["hold-cleanup"])


class ManagedLeaseTests(unittest.TestCase):
    def test_shared_readers_exclude_writer_until_release(self):
        from engine.native_runtime_lease import lease
        with tempfile.TemporaryDirectory() as root:
            scope = {"root":str(Path(root).resolve()), "chat_id":"owner"}
            with lease(scope), lease(scope):
                with self.assertRaises(OSError), lease(scope, exclusive=True):
                    self.fail("A writer acquired the active runtime lease.")
            with lease(scope, exclusive=True):
                with self.assertRaises(OSError), lease(scope, exclusive=True):
                    self.fail("Another writer acquired the active runtime lease.")
