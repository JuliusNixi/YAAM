import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace

from engine.chat_scope import _subagent_conversation_id
from engine.managed_subagents import ManagedSubagents, _Child, saved_state


class ManagedQueueViewTest(unittest.TestCase):
    def test_acknowledged_parent_messages_are_published_before_dispatch(self):
        with tempfile.TemporaryDirectory() as scratch:
            events = []
            scope = {"root": str(Path(scratch).resolve()), "chat_id": "parent"}
            bridge = SimpleNamespace(scope=scope, lock=threading.RLock(), observe=lambda record: None,
                                     on_change=events.append)
            manager = ManagedSubagents(bridge)
            agent = "managed-" + "1" * 32
            linked = _subagent_conversation_id("parent", agent)
            record = {"id": agent, "type": "managed", "continuationId": linked, "nativeStatus": "running",
                      "messages": [], "activeMessageId": "current"}
            state = {"record": record, "active": {"id": "current"}, "pending": []}
            child = _Child(manager, {"agentId": agent, "scope": scope, "childChatId": linked}, state)
            child.path.parent.mkdir(parents=True)
            child.thread = object()  # The current turn holds the queue. No provider is launched.
            manager.sessions[agent] = child
            manager.index.parent.mkdir(exist_ok=True)
            for sender in ("parent", "user"):
                result = manager.control(agent, "message", "Input " + sender, sender, sender)
                self.assertTrue(result["queued"])
            self.assertEqual([(row["id"], row["sender"]) for row in events[-1]["pendingMessages"]],
                             [("parent", "parent"), ("user", "user")])
            self.assertEqual(events[-1]["messages"], [])
            self.assertEqual(len(saved_state(manager.index.parent, linked, agent)["pending"]), 2)
            self.assertTrue(manager.control(agent, "message", "Input parent", "parent", "parent")["duplicate"])
            self.assertEqual(len(events), 2)
