import copy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from engine import chat_access, chat_checkpoint, chat_records, chat_rewind, chat_scope, conversation_context
from engine.project_layout import chat_dir, chat_file, chats_dir


def user(text):
    return {"role": "user", "content": text, "queueEntryId": str(uuid4())}


class MessageRewindTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.folder = chats_dir(self.root)
        self.id = "chat-rewind"
        self.file = chat_file(self.root, self.id)

    def save(self, messages, **fields):
        return chat_checkpoint.save(self.folder, self.id, dict(id=self.id, provider="openai", model="model",
                                    permissionMode="ask", messages=copy.deepcopy(messages), **fields))

    def edit(self, before, index, replacement, **fields):
        return self.save(before[:index] + [replacement], messageEdit=dict(version=str(uuid4()),
                         previousVersion=fields.get("messageDeletionVersion", ""),
                         rewind=dict(index=index, original=before[index])), **fields)

    def test_rewind_replaces_archive_permissions_tasks_children_and_native_prompt(self):
        first, selected, later = user("prefix"), user("discarded selection"), user("late text")
        prefix = [first, {"role": "assistant", "content": "prefix answer"}]
        tasks = [dict(id="task-a", text="before", done=False), dict(id="task-b", text="removed later", done=True)]
        self.assertTrue(self.save(prefix, tasks=tasks)["ok"])
        self.assertTrue(self.save(prefix + [selected], tasks=tasks)["ok"])
        child = chat_scope._subagent_conversation_id(self.id, "late-agent")
        artifact = chat_dir(self.root, child) / "output" / "secret.txt"
        artifact.parent.mkdir(parents=True)
        artifact.write_text("hidden child data")
        origin = {"chatId": self.id, "id": "late-agent", "title": "hidden agent"}
        chat_file(self.root, child).write_text(json.dumps({"id": child, "subagentOrigin": origin, "messages": []}))
        saved_child_scope = chat_scope.build_chat_scope({"conversationId": child}, self.root)
        response = dict(role="assistant", content="discarded reply", subagents=[
            dict(id="late-agent", continuationId=child, title="hidden agent", status="completed")])
        rows = [*prefix, selected, response, later]
        path = self.root / "private.txt"
        path.touch()
        chat_access.grant(self.root, self.id, [str(path)], "write")
        self.assertTrue(self.save(rows, tasks=[dict(id="task-a", text="renamed", done=True),
                                             dict(id="task-c", text="added", done=False)])["ok"])
        native = self.file.parent / "tmp" / "native-provider-fake"
        native.mkdir()
        (native / "transcript.jsonl").write_text("discarded reply")
        previous_grok_home = self.file.parent / "YAAM-grok-home-abcd1234"
        previous_grok_home.mkdir()
        (previous_grok_home / "history.jsonl").write_text("discarded reply")
        from engine.project_layout import launch_prefix, launch_store
        launch = launch_store(self.root) / (launch_prefix(child) + "abcd1234")
        launch.mkdir(parents=True)
        (launch / "prompt.txt").write_text("discarded reply")
        new = user("replacement")
        receipt = self.edit(rows, 2, new)
        self.assertTrue(receipt["ok"], receipt)
        saved = json.loads(self.file.read_text())
        self.assertEqual([m["content"] for m in saved["messages"]], ["prefix", "prefix answer", "replacement"])
        self.assertEqual(saved["tasks"], tasks)
        self.assertEqual(receipt["rewindState"]["tasks"], tasks)
        self.assertFalse(native.exists())
        self.assertFalse(previous_grok_home.exists())
        self.assertFalse(launch.exists())
        self.assertFalse(chat_dir(self.root, child).exists())
        self.assertTrue(chat_checkpoint.save(self.folder, child, dict(messages=[], provider="openai"))["deleted"])
        self.assertFalse(chat_dir(self.root, child).exists())
        from engine.chat_isolation import chat_isolation
        from engine.errors import EngineError
        with self.assertRaises(EngineError), chat_isolation(saved_child_scope):
            self.fail("A retired child cannot open a new runtime")
        self.assertFalse(chat_dir(self.root, child).exists())
        self.assertEqual(chat_access.load(self.root, self.id)["grants"], [])
        scope = chat_scope.build_chat_scope({"conversationId": self.id, "messageDeletionVersion":saved["messageDeletionVersion"]}, self.root)
        prompt = conversation_context.prompt_with_durable_state("replacement", scope)
        self.assertNotIn(str(path), str(scope.get("approved")))
        self.assertNotIn(child, prompt)
        self.assertNotIn("hidden agent", self.file.read_text())
        self.assertTrue(path.is_file())
        self.assertTrue(self.save(rows + [user("stale worker")], tasks=[])["conflict"])
        self.assertTrue(chat_records.compose(self.folder, self.id, {"draft": {"text": "old draft"}})["conflict"])
        repeat = self.edit([*prefix, new], 2, user("second edit"), messageDeletionVersion=saved["messageDeletionVersion"])
        self.assertTrue(repeat["ok"], repeat)
        self.assertEqual(repeat["rewindState"]["tasks"], tasks)

    def test_crash_recovery_precedes_dispatch_and_does_not_restore_obsolete_rows(self):
        first, later = user("old"), user("later")
        self.assertTrue(self.save([first])["ok"])
        self.assertTrue(self.save([first, later])["ok"])
        new = user("new")
        with patch("engine.chat_rewind_context.commit", side_effect=OSError("interrupted")):
            result = self.edit([first, later], 0, new)
        self.assertTrue(result["saved"])
        with self.assertRaises(ValueError):
            chat_scope.build_chat_scope({"conversationId": self.id}, self.root)
        self.assertTrue(chat_rewind.recover(self.folder, self.id)["ok"])
        with self.file.open() as stream:
            saved = json.load(stream)
        self.assertNotIn("rewindCleanupPending", saved)
        self.assertEqual([m["content"] for m in saved["messages"]], ["new"])
        self.assertEqual(chat_records.read(self.folder, self.id)["chat"], saved)

    def test_live_followup_uses_pre_delivery_boundary_after_ack(self):
        initial, followup = user("initial"), user("immediate")
        active = dict(role="assistant", content="", status="running", queueEntryId=initial["queueEntryId"])
        self.save([initial, active])
        tasks = [dict(id="task-p", text="pending at delivery", done=False)]
        rejected = chat_rewind.live_boundary(self.folder, self.id, followup["queueEntryId"], tasks=[])
        chat_rewind.cancel_live_boundary(self.folder, self.id, followup["queueEntryId"], rejected["checkpoint"])
        chat_rewind.live_boundary(self.folder, self.id, followup["queueEntryId"], tasks=tasks, activeEntry=initial["queueEntryId"])
        chat_rewind.cancel_live_boundary(self.folder, self.id, followup["queueEntryId"], rejected["checkpoint"])
        rows = [initial, followup, active]
        self.assertTrue(self.save(rows, tasks=[dict(id="task-q", text="after delivery", done=True)])["ok"])
        self.assertEqual(self.edit(rows, 1, user("edited"))["rewindState"]["tasks"], tasks)

    def test_rejects_stale_selection_and_nonhuman_source(self):
        original = user("selected")
        self.save([original])
        stale = dict(original, content="previous content")
        self.assertFalse(self.edit([stale], 0, user("edited"))["ok"])
        transfer = dict(user("transferred text"), sourceChatId="other")
        self.save([original, transfer])
        self.assertFalse(self.edit([original, transfer], 1, user("edited"))["ok"])
