import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from engine import chat, chat_records, runtime
from engine.chat_scope import build_chat_scope
from engine.chat_title_summary_mcp import HINT, MISSING
from engine.live_chat import LiveChatSession
from engine.manage_chat_mcp import current_bridge, manage_scope
from engine.project_layout import chat_file, chats_dir
from engine.slash import parse_help


class ChatTitleSummaryTests(unittest.TestCase):
    def setUp(self):
        runtime.reset()
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.file = chat_file(self.root, "mine")
        self.file.parent.mkdir(parents=True)
        self.payload = dict(conversationId="mine", cwd=str(self.root), sourceQueueEntryId="first",
                            provider="claude", prompt="Confronta i due documenti", input="Confronta i due documenti")
        self.message = dict(role="user", queueEntryId="first", content=self.payload["input"])
        self.save()

    def save(self, **fields):
        self.file.write_text(json.dumps({"id": "mine", "title": self.payload["input"],
                                         "messages": [self.message], **fields}))

    def test_only_current_first_message_is_eligible_including_attachment_only(self):
        def scope(**fields):
            return build_chat_scope({**self.payload, **fields}, self.root)
        self.assertEqual(scope()["title_summary_entry"], "first")
        for fields in ({"sourceQueueEntryId": "second"}, {"mode": "compact"}, {"typingHints": True}):
            self.assertNotIn("title_summary_entry", scope(**fields))
        self.save(messages=[dict(self.message, content="", attachments=[{"name": "Rapporto.pdf"}])])
        self.assertEqual(scope(input="")["title_summary_entry"], "first")
        self.save(titleEdited=True)
        self.assertNotIn("title_summary_entry", scope())
        self.save(messages=[{"role": "user", "content": "Legacy message without an entry ID"}])
        self.assertNotIn("title_summary_entry", scope())

    def test_first_entry_and_manual_rename_are_checked_under_the_record_lock(self):
        def submit(entry, title):
            return chat_records.change(chats_dir(self.root), "mine", "title_summary", dict(entry=entry, title=title))
        self.assertFalse(submit("later", "Titolo")["ok"])
        for invalid in ("", "due\nrighe", "🔎" * 61):
            self.assertFalse(submit("first", invalid)["ok"])
        self.assertTrue(submit("first", "Confronto documenti")["applied"])
        self.assertFalse(submit("first", "Altro titolo")["applied"])
        self.save(title="Titolo scelto da me", titleEdited=True)
        self.assertFalse(submit("first", "Confronto documenti")["applied"])
        self.assertEqual(json.loads(self.file.read_text())["title"], "Titolo scelto da me")

    def test_host_binds_chat_project_and_entry_and_reuses_a_successful_receipt(self):
        host = Mock(return_value={"ok": True, "title": "Résumé des documents"})
        with manage_scope("mine", host) as bridge:
            bridge.context = lambda: ({"chat_id": "mine", "root": str(self.root)}, [])
            bridge.title_entry = "first"
            args = {"title": "Résumé des documents", "actor_chat_id": "other", "entry": "other"}
            self.assertEqual(bridge.apply("__summarize_title", args), host.return_value)
            self.assertEqual(bridge.apply("__summarize_title", args), host.return_value)
            host.assert_called_once_with("__summarize_title", {"title": args["title"], "actor_chat_id": "mine",
                                        "actor_project_root": str(self.root), "entry": "first"})
            bridge.context = lambda: ({"chat_id": "child", "subagent_parent_chat_id": "mine"}, [])
            with self.assertRaises(ValueError):
                bridge.apply("__summarize_title", args)

    def test_missing_call_gets_one_reminder_preserves_answer_and_reports_failure(self):
        for performed in (False, True):
            with self.subTest(performed=performed):
                session = LiveChatSession(self.payload, Mock(), Mock(), build_chat_scope(self.payload, self.root))
                bridge = session.title_bridge = Mock(title_entry="first", title_result=None)
                answer = {"code": 0, "output": "Risposta originale"}
                reminder = session.title_continuation(answer)
                self.assertIn(HINT, reminder["message"])
                self.assertTrue(reminder["automatic"])
                if performed:
                    bridge.title_result = {"ok": True}
                self.assertIsNone(session.title_continuation({"code": 0}))
                session.complete_turn({"code": 0})
                self.assertEqual(session.last_result["output"], answer["output"])
                self.assertEqual(session.last_result["ok"], performed)
                if not performed:
                    self.assertEqual(session.last_result["errorKey"], MISSING)

    def test_first_local_command_keeps_native_output_and_uses_model_only_for_title(self):
        self.payload.update(prompt="/help", input="/help")
        self.save(messages=[dict(self.message, content="/help")])
        def summarize(provider, model, effort, prompt, cwd, **options):
            self.assertIn("set_chat_title", prompt)
            self.assertIn('"/help"', prompt)
            current_bridge().apply("__summarize_title", {"title": "Guida ai comandi"})
            return {"code": 0}
        def host(_, action, fields):
            return chat_records.change(chats_dir(self.root), fields["actor_chat_id"], "title_summary", fields)
        output = io.StringIO()
        with (patch("sys.stdin", io.StringIO(json.dumps(self.payload))), redirect_stdout(output),
              patch("engine.slash.list_commands", return_value={"commands": parse_help("/help  Native help")}),
              patch("engine.slash.execute_slash", return_value={"code": 0, "output": "Native help"}) as command,
              patch("engine.chat.run_llm_cli", side_effect=summarize) as model,
              patch("engine.chat_interactions.ChatInteractions.request_manage", host)):
            self.assertEqual(chat.main(), 0)
        command.assert_called_once()
        model.assert_called_once()
        self.assertEqual(json.loads(output.getvalue().splitlines()[-1])["result"]["output"], "Native help")
        self.assertEqual(json.loads(self.file.read_text())["title"], "Guida ai comandi")
