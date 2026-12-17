"""Parent inventories and manual compaction, with isolated chat stores."""
import io
import json
import os
import tempfile
import threading
import unittest

from tests.mcp_inject_util import declare_no_sources
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from engine import runtime
from engine.chat import main
from engine.chat_scope import build_chat_scope
from engine.live_chat import LiveChatSession
from engine.subagent_memory import history_for_request
from engine.subagent_name_mcp import naming_scope


class SubagentPromptClarificationsTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        self.temp = tempfile.TemporaryDirectory(prefix="YAAM-subagent-prompt-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = self.root / "YAAM-data/chats/current/current.json"
        self.path.parent.mkdir(parents=True)
        self.parent = {"id": "current", "messages": []}
        self.save_parent()
        self.records = [
            {"id": "busy", "title": "Esamina parser", "status": "running", "task": "Verifica token",
             "result": "UNCONFIRMED_RESULT"},
            {"id": "done", "title": "Verifica renderer", "status": "completed", "task": "Verifica colori",
             "result": "Colori verificati", "output": "PRIVATE_RAW_LOG"},
            {"id": "failed", "title": "Controlla accessi", "status": "failed", "task": "Verifica permessi",
             "failureReason": "CLI disconnessa"},
            {"id": "archived", "title": "ARCHIVED_CHILD", "status": "completed", "archived": True},
        ]
        self.payload = {"provider": "openai", "model": "test", "effort": "high", "permissionMode": "ask",
                        "conversationId": "current", "cwd": str(self.root), "requestId": "first",
                        "prompt": "Richiesta corrente", "subagentSummaries": self.records}

    def save_parent(self):
        self.path.write_text(json.dumps(self.parent))

    def run_main(self, payload):
        captured = []
        def invoke(*args, **kwargs):
            declare_no_sources()
            captured.append(args[3])
            return {"code": 0, "output": "Sintesi principale", "stdout": "", "stderr": ""}
        output = io.StringIO()
        with patch("sys.stdin", io.StringIO(json.dumps(payload))), redirect_stdout(output), \
             patch.dict(os.environ, {"YAAM_CHAT_MESSAGE_URL": "", "YAAM_CHAT_MESSAGE_TOKEN": ""}), \
             patch("engine.chat.run_llm_cli", side_effect=invoke):
            self.assertEqual(main(), 0)
        result = [json.loads(line)["result"] for line in output.getvalue().splitlines()
                  if json.loads(line).get("type") == "result"][-1]
        return captured[0], result

    def test_reconstructed_parent_prompts_have_inventory_on_every_provider(self):
        for provider in ("openai", "claude", "grok", "qwen", "antigravity"):
            with self.subTest(provider=provider):
                runtime.reset()
                prompt, _ = self.run_main({**self.payload, "provider": provider})
                inventory = json.loads(prompt.split("[YAAM past subagent work]")[1].split("\n")[-1])
                self.assertEqual([item["id"] for item in inventory], ["busy", "done", "failed"])
                # A fresh parent cannot keep an orphaned child running.
                self.assertEqual([item["status"] for item in inventory], ["failed", "waiting", "failed"])
                self.assertNotIn("Verifica token", prompt)
                self.assertNotIn("Colori verificati", prompt)
                self.assertNotIn("ARCHIVED_CHILD", prompt)

    def test_manual_compaction_preserves_factual_ledger_without_mutating_children(self):
        child = self.root / "YAAM-data/chats/untouched/untouched.json"
        child.parent.mkdir(parents=True)
        child.write_text('{"compaction":{"summary":"Contesto del figlio"}}')
        before = child.read_bytes()
        for provider in ("openai", "claude", "grok", "qwen", "antigravity"):
            with self.subTest(provider=provider):
                runtime.reset()
                prompt, result = self.run_main({**self.payload, "provider": provider, "mode": "compact"})
                self.assertIn("[YAAM mandatory subagent summary records]", prompt)
                self.assertIn("Verifica token", prompt)
                self.assertIn("Colori verificati", prompt)
                self.assertIn("CLI disconnessa", result["output"])
                self.assertEqual([item["id"] for item in result["subagentLedger"]], ["busy", "done", "failed"])
                self.assertNotIn("UNCONFIRMED_RESULT", result["output"])
                self.assertNotIn("PRIVATE_RAW_LOG", prompt)
                self.assertNotIn("ARCHIVED_CHILD", prompt)
                self.assertEqual(child.read_bytes(), before)

    def test_rolling_compaction_returns_ledger_separately_and_drops_archives(self):
        prompt, result = self.run_main({**self.payload, "mode": "compact", "compactionStep": True})
        self.assertEqual(result["output"], "Sintesi principale")
        self.assertNotIn("mandatory subagent", prompt)
        self.assertEqual(len(result["subagentLedger"]), 3)
        self.parent["dismissedSubagents"] = ["busy", "done", "failed"]
        self.save_parent()
        runtime.reset()
        _, result = self.run_main({**self.payload, "mode": "compact", "compactionStep": True})
        self.assertEqual(result["subagentLedger"], [])
        self.assertEqual(result["output"], "Sintesi principale")

    def test_child_compaction_cannot_import_parent_inventory(self):
        scope = {"root": str(self.root), "chat_id": "child", "subagent_parent_chat_id": "current"}
        self.assertEqual(history_for_request(self.payload, scope), [])
        with patch("engine.chat.build_chat_scope", return_value=scope):
            prompt, result = self.run_main({**self.payload, "mode": "compact"})
        self.assertNotIn("mandatory subagent", prompt)
        self.assertEqual(result["subagentLedger"], [])
        self.assertEqual(result["output"], "Sintesi principale")

    def test_parent_compaction_recovers_indexed_results_and_omits_hidden_children_after_restart(self):
        from engine.project_layout import chat_dir, chat_file
        from engine.subagent_store import atomic_json, child_id, save_native
        from engine.chat_native_context import build

        scope = build_chat_scope(self.payload, self.root)
        complete, hidden = self.records[1], self.records[2]
        self.parent["messages"] = [{"role": "assistant", "subagents": [hidden]},
                                   {"role": "assistant", "subagents": [{**hidden, "hidden": True}]}]
        self.save_parent()
        save_native(scope, complete)
        ident = child_id(scope, complete)
        child_path = chat_file(self.root, ident)
        child = {"id": ident, "subagentOrigin": {"id": complete["id"], "chatId": "current"},
                 "messages": [{"role": "user", "content": "Istruzione privata del figlio"},
                              {"role": "assistant", "content": "Seguito", "subagents": [hidden]}],
                 "compaction": {"through": 1, "summary": "Sintesi del figlio"}}
        atomic_json(child_path, child)
        files = [child_path, chat_dir(self.root, ident) / "native.json"]
        before = [p.read_bytes() for p in files]
        payload = {**self.payload, "subagentSummaries": [hidden]}
        prompt, result = self.run_main({**payload, "mode": "compact"})
        ledger = result["subagentLedger"]
        self.assertEqual([(r["title"], r["task"], r["status"], r["result"]) for r in ledger],
                         [("Verifica renderer", "Verifica colori", "waiting", "Colori verificati")])
        self.assertIn("Colori verificati", result["output"])
        self.assertNotIn("Controlla accessi", prompt)
        self.assertNotIn("Istruzione privata del figlio", prompt)
        self.assertEqual(before, [p.read_bytes() for p in files])
        runtime.reset()
        next_prompt, _ = self.run_main(payload)
        inventory = json.loads(next_prompt.split("[YAAM past subagent work]")[1].split("\n")[-1])
        self.assertEqual([(r["title"], r["status"]) for r in inventory], [("Verifica renderer", "waiting")])
        self.assertNotIn("Colori verificati", next_prompt)
        self.assertNotIn("Controlla accessi", build(child))
        for bad in ({"summary": "Vecchia sintesi", "through": 99}, {"summary": [], "through": 2}):
            self.assertIn("Istruzione privata del figlio", build({**child, "compaction": bad}))
        old_ledger = {"summary": "Riepilogo storico\n\n[YAAM subagent ledger]\n" + json.dumps([hidden]), "through": 1}
        rebuilt = build({**self.parent, "compaction": old_ledger})
        self.assertIn("Riepilogo storico", rebuilt)
        self.assertNotIn("Controlla accessi", rebuilt)

    def test_released_user_message_rebuilds_the_inventory_after_archive(self):
        done = {**self.records[1], "resolution": {"source": "llm", "summary": "Verificato il risultato",
                "resolvedAt": "2026-10-01T10:00:00Z", "previousStatus": "completed"}}
        scope = build_chat_scope(self.payload, self.root)
        with naming_scope(history=[self.records[0], done], scope=scope) as bridge:
            review = bridge.prepare_request("Richiesta sospesa", self.payload, include_inventory=True)
            self.assertIn("Esamina parser", review)
            self.assertIn("Verifica renderer", review)
            self.assertNotIn("Richiesta sospesa", review)
            bridge.read("busy")
            bridge.resolve("busy", "Il padre ha verificato il risultato completato altrove.")
            self.parent["dismissedSubagents"] = ["done"]
            self.save_parent()
            released = bridge.reviewed_request()
        self.assertIn("Richiesta sospesa", released)
        self.assertIn("Esamina parser", released)
        self.assertNotIn("Verifica renderer", released)

    def test_parent_reads_managed_compaction_without_claiming_the_child(self):
        from engine.subagent_store import INDEX
        from engine.project_layout import chat_file
        from engine.subagent_store import atomic_json, child_id, conversation
        scope = build_chat_scope(self.payload, self.root)
        agent = "managed-" + "a" * 32
        ident = child_id(scope, {"id": agent})
        target = chat_file(self.root, ident)
        item = {**self.records[1], "id": agent, "continuationId": ident, "nativeStatus": "completed", "status": "waiting"}
        state = {"record": item, "pending": [{"id": "new", "sender": "user", "content": "In coda"}], "paused": True}
        turns = [{"role": "user", "content": "Input precedente"}, {"role": "assistant", "content": "Risposta"}]
        atomic_json(target, {"id": ident, "subagentOrigin": {"id": agent, "chatId": "current"}, "messages": turns,
                             "compaction": {"summary": "Contesto gestito", "through": 2}})
        index = self.path.with_name(INDEX)
        atomic_json(index, {"version": 1, "agents": {agent: ident}, "managed": {agent: state}})
        before = [p.read_bytes() for p in (target, index)]
        _, result = self.run_main({**self.payload, "mode": "compact", "subagentSummaries": []})
        self.assertEqual([r["id"] for r in result["subagentLedger"]], [agent])
        compact = conversation(scope, item)
        self.assertEqual(compact["summary"], "Contesto gestito")
        self.assertEqual([m["content"] for m in compact["messages"]], ["In coda"])
        self.assertEqual(conversation(scope, item, original=True)["messages"][:2], turns)
        self.assertEqual(before, [p.read_bytes() for p in (target, index)])

    def test_live_followups_refresh_all_names_and_states_and_remove_archives(self):
        class Transport:
            closed = threading.Event()
        session = LiveChatSession(self.payload, Transport(), lambda _: None,
                                  build_chat_scope(self.payload, self.root))
        next_payload = {**self.payload, "linkedChatReply": True, "requestId": "second", "followupPrompt": "Nuovo messaggio"}
        fresh = [{**self.records[0], "status": "failed", "title": "Parser aggiornato"}, self.records[1]]
        with naming_scope(history=fresh, scope=session.scope):
            item = session._prepare({"type": "followup", "immediate": True, "payload": next_payload})
            self.assertIsNotNone(item)
            self.assertIn("Parser aggiornato", item["message"])
            self.assertIn("Verifica renderer", item["message"])
            self.assertIn('"status": "failed"', item["message"])
            self.assertNotIn("Colori verificati", item["message"])
            self.parent["dismissedSubagents"] = ["busy", "done", "failed"]
            self.save_parent()
            item = session._prepare({"type": "followup", "immediate": True, "payload": {**next_payload, "requestId": "third"}})
            self.assertIsNotNone(item)
            self.assertIn("Current unarchived subagents of this conversation:\n[]", item["message"])
            self.assertNotIn("Parser aggiornato", item["message"])
            self.assertNotIn("Verifica renderer", item["message"])

    def test_automatic_notification_lists_unchanged_siblings_too(self):
        class Transport:
            closed = threading.Event()
        session = LiveChatSession(self.payload, Transport(), lambda _: None,
                                  build_chat_scope(self.payload, self.root))
        with naming_scope(history=self.records[:3], scope=session.scope) as bridge, \
             patch.object(bridge, "poll_notifications", return_value=[{"id": "busy", "status": "waiting"}]):
            session.poll_subagent_notifications()
        self.assertEqual(len(session.subagent_notifications), 1)
        self.assertIn("Verifica renderer", session.subagent_notifications[0]["message"])
        self.assertIn("Controlla accessi", session.subagent_notifications[0]["message"])

    def test_task_continuation_refreshes_inventory_from_the_native_bridge(self):
        class Transport:
            closed = threading.Event()
            def has_followup(self):
                return False
        class Tasks:
            awaiting_user = False
            def actionable(self):
                return [{"id": "open", "text": "Completa verifica", "done": False}]
        session = LiveChatSession(self.payload, Transport(), lambda _: None,
                                  build_chat_scope(self.payload, self.root))
        session.task_bridge = Tasks()
        fresh = [{**self.records[0], "status": "waiting", "title": "Parser in attesa"}, self.records[1]]
        with naming_scope(history=fresh, scope=session.scope):
            item = session.task_continuation({"code": 0, "output": "Primo risultato"})
        self.assertIsNotNone(item)
        self.assertIn("Parser in attesa", item["message"])
        self.assertIn("Verifica renderer", item["message"])
        self.assertNotIn("UNCONFIRMED_RESULT", item["message"])


if __name__ == "__main__":
    unittest.main()
