import concurrent.futures
import json
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from engine import chat_actions, chat_catalog, chat_records
from engine.chat_scope import _subagent_conversation_id


class ChatCatalogServiceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name) / "YAAM-data" / "chats"
        self.directory.mkdir(parents=True)
        self.spec = dict(title="Una chat", provider="openai", model="sample", effort="")
        self.words = dict(en=["lake", "dog", "cat", "tree", "sun", "moon"], it=["lago", "cane", "gatto", "albero", "sole", "luna"])

    def create(self):
        record = chat_catalog.create(str(self.directory), self.spec, self.words)
        self.assertTrue(record["ok"], record)
        return record

    def test_listing_unidentified_chats_preserves_transcript_bytes(self):
        originals = {}
        for i in range(6):
            identity = f"chat-legacy-{i}"
            file = chat_records.location(self.directory, identity)
            file.parent.mkdir()
            raw = ('  {\n  "id": "%s",\n  "messages": [{"role": "user", "content": "caffè {…}"}]\n}\n' % identity).encode()
            file.write_bytes(raw)
            originals[file] = raw
        records = chat_catalog.catalog(str(self.directory), "it", self.words)["chats"]
        self.assertEqual(len(records), len(originals))
        self.assertTrue(all(row["identifier"] == "" for row in records))
        for file, original in originals.items():
            self.assertEqual(file.read_bytes(), original)

    def test_project_record_writes_accept_only_reopenable_names(self):
        from engine import project_service, project_layout
        from engine.service import dispatch
        root = self.directory.parent.parent / "project"
        project_service.create(root, "1.0.0")
        store = project_layout.chats_dir(root)
        state = dict(version=1, draft=dict(text="Draft", provider="openai", model="sample"),
                     queue=dict(paused=False, pending=[]))
        for identity in ["arbitrary", "chat-", "chat-a_b", "chat-a--b", "chat-" + "a" * 76]:
            params = dict(directory=str(store), id=identity)
            for method, fields in [("records.save", dict(payload=self.spec)), ("records.compose", dict(state=state)),
                                   ("records.commit", dict(stage=f".{identity}.json.{uuid4()}.tmp", expectedRevision=""))]:
                with self.subTest(id=identity, method=method):
                    self.assertFalse(dispatch(method, dict(params, **fields))["ok"])
                    self.assertFalse((store / identity).exists())
        for identity in ["chat-123abc", "chat-" + str(uuid4()), _subagent_conversation_id("chat-parent", "agent"),
                         "chat-" + "a" * 75]:
            self.assertTrue(dispatch("records.save", dict(directory=str(store), id=identity, payload=self.spec))["ok"])
        created = chat_catalog.create(str(store), self.spec, self.words)
        self.assertTrue(created["ok"], created)
        self.assertTrue(project_service.open_project(root, "1.0.0")["ok"])
        standalone = root.parent / "standalone"
        self.assertTrue(dispatch("records.save", dict(directory=str(standalone), id="arbitrary", payload=self.spec))["ok"])

    def test_headless_snapshot_and_stale_revision(self):
        from engine.service import dispatch
        path = str(self.directory)
        row = dict(role="user", id="message-42", content="Primo messaggio")
        payload = dict(id="chat-sample", messages=[row], provider="openai", model="sample")
        params = dict(directory=path, id="chat-sample")
        self.assertIsNone(dispatch("records.read", params)["chat"])
        first = dispatch("records.save", dict(**params, payload=payload, expectedRevision="", lists=self.words))
        self.assertEqual(first["title"], "Primo messaggio")
        read = dispatch("records.read", params)
        self.assertEqual(read["revision"], first["revision"])
        self.assertEqual(read["chat"]["messages"], [row])
        removed = dispatch("records.save", dict(**params, payload=dict(payload, messages=[]), expectedRevision=first["revision"]))
        self.assertTrue(removed["ok"])
        self.assertTrue(dispatch("records.save", dict(**params, payload=payload, expectedRevision=first["revision"]))["conflict"])
        retry = dispatch("records.save", dict(**params, payload=payload, expectedRevision=removed["revision"]))
        self.assertTrue(retry["ok"])
        chat = dispatch("records.read", params)["chat"]
        self.assertEqual(chat["messages"], [])
        self.assertEqual(chat["deletedMessageIds"], [row["id"]])
        self.assertEqual(chat["title"], "Chat")
        self.assertNotIn(row["content"], chat_records.location(self.directory, params["id"]).read_text())
        self.assertTrue(chat["contextInvalidated"])
        self.assertEqual(chat["identifier"], first["identifier"])
        from engine.chat_scope import build_chat_scope
        request = dict(conversationId=params["id"], messageDeletionVersion="")
        with self.assertRaisesRegex(ValueError, "Conversation history changed"):
            build_chat_scope(request, self.directory.parent.parent)
        request["messageDeletionVersion"] = chat["messageDeletionVersion"]
        self.assertEqual(build_chat_scope(request, self.directory.parent.parent)["message_deletion_generation"],
                         chat["messageDeletionVersion"])

    def test_deleting_first_turn_retires_its_generated_title_and_preserves_a_manual_rename(self):
        from engine import chat_checkpoint
        for renamed in (False, True):
            identity = "chat-rename" if renamed else "chat-summary"
            rows = [dict(role="user", queueEntryId="one", content="Original prompt"),
                    dict(role="user", queueEntryId="two", content="Surviving prompt")]
            params = dict(directory=str(self.directory), id=identity)
            self.assertTrue(chat_checkpoint.save(**params, payload=dict(messages=rows))["ok"])
            self.assertTrue(chat_records.change(**params, action="title_summary",
                                                value=dict(entry="one", title="Generated summary"))["ok"])
            if renamed:
                self.assertTrue(chat_records.change(**params, action="appearance", value=dict(title="Manual title"))["ok"])
            result = chat_checkpoint.save(**params, payload=dict(messages=rows[1:], contextInvalidated=True))
            self.assertEqual(result["title"], "Manual title" if renamed else "Surviving prompt")
            saved = json.loads(chat_records.location(self.directory, identity).read_text())
            self.assertEqual(bool(saved.get("titleEdited")), renamed)
            self.assertNotIn("titleSummaryEntryId", saved)

    def test_archive_and_remove_verify_the_review_and_current_revision(self):
        from engine.service import dispatch
        directory = str(self.directory)
        identity = self.create()["id"]
        params = dict(directory=directory, id=identity)
        finished = dict(id="child-done", title="Review", status="completed",
                        resolution=dict(source="llm", summary="Reviewed the result", resolvedAt="2026-09-27T10:00:00Z"))
        unreviewed = dict(id="child-wait", status="completed")
        messages = [dict(role="assistant", subagents=[finished, unreviewed])]
        self.assertTrue(dispatch("records.save", dict(**params, payload=dict(self.spec, messages=messages)))["ok"])
        def archive(agent, **options):
            return dispatch("records.archiveChild", dict(**params, agentId=agent, **options))
        self.assertFalse(archive(unreviewed["id"])["ok"])
        plan = archive(finished["id"], preview=True, nativeHost=True)
        self.assertEqual(plan["hostOperation"], "archive")
        self.assertTrue(archive(finished["id"], expectedRevision=plan["revision"], nativeHost=True,
                                acknowledged="wrong")["conflict"])
        self.assertTrue(archive(finished["id"], expectedRevision=plan["revision"], nativeHost=True,
                                acknowledged=plan["generation"])["ok"])
        remove = dict(**params, requestedIds=[finished["id"]])
        preview = dispatch("records.removeChildren", dict(**remove, preview=True))
        self.assertIn(finished["id"], preview["deletedIds"])
        self.assertTrue(dispatch("records.removeChildren", dict(**remove, expected="wrong"))["conflict"])
        self.assertTrue(dispatch("records.removeChildren", dict(**remove, expected=preview["revision"]))["ok"])
        chat = dispatch("records.read", params)["chat"]
        self.assertEqual([r["id"] for r in chat["messages"][0]["subagents"]], [unreviewed["id"]])

    def test_native_checkpoint_requires_acknowledgement_of_exact_revision_and_context(self):
        from engine.service import dispatch
        directory = str(self.directory)
        identity = self.create()["id"]
        params = dict(directory=directory,id=identity,nativeHost=True)
        payload = dict(self.spec, messages=[dict(role="user",content="First",id="m")])
        written = dispatch("records.save",dict(**params,payload=payload))
        payload["compaction"] = dict(summary="Saved summary",through=1)
        plan = dispatch("records.save",dict(**params,payload=payload))
        self.assertEqual(plan["hostOperation"],"compaction")
        self.assertEqual(plan["revision"],written["revision"])
        self.assertNotIn("compaction",dispatch("records.read",dict(directory=directory,id=identity))["chat"])
        ack = dict(expectedRevision=plan["revision"],acknowledged=plan["acknowledgement"])
        wrong = dict(payload,compaction=dict(summary="Unacknowledged",through=1))
        self.assertTrue(dispatch("records.save",dict(**params,**ack,payload=wrong))["conflict"])
        self.assertTrue(dispatch("records.save",dict(**params,**ack,payload=payload))["ok"])
        self.assertTrue(dispatch("records.save",dict(**params,**ack,payload=payload))["conflict"])
        saved = dispatch("records.read",dict(directory=directory,id=identity))["chat"]
        self.assertTrue(saved["contextInvalidated"])
        self.assertEqual(saved["compaction"]["summary"],"Saved summary")

    def test_concurrent_clients_and_translated_catalog(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            records = list(pool.map(lambda _: self.create(), range(6)))
        self.assertEqual({r["identifier"]["word"] for r in records}, set(self.words["en"]))
        id = records[0]["id"]
        catalog = chat_catalog.catalog(str(self.directory), "it", self.words)
        self.assertEqual({r["identifier"] for r in catalog["chats"]}, set(self.words["it"]))
        self.assertTrue(all("identifierColor" not in r for r in catalog["chats"]))
        collision = self.words["it"][self.words["en"].index(records[1]["identifier"]["word"])]
        self.assertFalse(chat_catalog.rename(str(self.directory), id, "Nuova", dict(identifier=collision), self.words, False)["ok"])
        self.assertTrue(chat_catalog.rename(str(self.directory), id, "Nuova", dict(identifier="Viola"), self.words, False)["ok"])
        self.assertTrue(any(r["identifier"] == "Viola" and r["title"] == "Nuova" for r in
                            chat_catalog.catalog(str(self.directory), "it", self.words)["chats"]))

    def test_headless_management_and_single_use_native_hook(self):
        actor = "chat-owner"
        directory = str(self.directory)
        def manage(action, fields, **kw):
            return chat_actions.begin(directory=directory, actor=actor, action=action, fields=fields, **kw)
        created = manage("create_chat_folder", {"name": "Lavoro"})["outcome"]["result"]
        self.assertTrue(created["ownedByCaller"])
        pinned = manage("set_chat_folder_pinned", {"folder": created["id"], "pinned": True})["outcome"]
        self.assertTrue(pinned["result"]["pinned"])
        step = manage("create_chat", self.spec, authorization=dict(createChatAuthorized=True, userQuote="Crea una chat."),
                      hooks=["models"], lists=self.words)
        self.assertEqual(step["operation"], "models")
        result = chat_actions.resume(step["ticket"], step["cursor"], dict(connected=True, catalog=dict(
            ok=True, models=[dict(id="sample", efforts=[])])))["outcome"]["result"]
        self.assertTrue(result["ownedByCaller"])
        with self.assertRaises(ValueError):
            chat_actions.resume(step["ticket"], step["cursor"])
        moved = manage("move_chat_item", dict(kind="chat", item=result["id"], parent=created["id"]))["outcome"]
        self.assertEqual(moved["result"]["folderId"], created["id"])
        self.assertEqual(manage("read_chat_messages", dict(chat=result["id"]))["outcome"]["result"]["entries"], [])

    def test_delete_owns_nested_native_files_legacy_images_and_sidecars(self):
        from engine import chat_archive_paths, project_layout
        from engine.subagent_store import INDEX
        from unittest.mock import patch
        parent, other = self.create()["id"], self.create()["id"]
        root = self.directory.parent.parent
        peer = self.directory / other
        owner = self.directory / parent
        child = _subagent_conversation_id(parent, "worker")
        nested = _subagent_conversation_id(child, "reviewer")
        child_dir, nested_dir = (self.directory / key for key in (child, nested))
        child_dir.mkdir()
        absent = _subagent_conversation_id(parent, "missing-worker")
        orphan = _subagent_conversation_id(absent, "analyst")
        orphan_dir = self.directory / orphan
        orphan_dir.mkdir()
        (orphan_dir / "subagent-scope.json").write_text(json.dumps(dict(parentChatId=absent, agentId="analyst")))
        (owner / INDEX).write_text(json.dumps(dict(version=1, agents={
            "worker": child, "missing-worker": absent, "forged": other})))
        nested_dir.mkdir()
        # A crash can leave a receipt and files before the child's transcript.
        (nested_dir / "native.json").write_text(json.dumps(dict(id="reviewer", parentChatId=child, chatId=nested)))
        external = root / "original.txt"
        external.write_text("original")
        for home in (owner, child_dir, nested_dir):
            for name in ("output", "tmp", "media"):
                dest = home / name / "nested"
                dest.mkdir(parents=True, exist_ok=True)
                (dest / "artifact").write_bytes(b"data")
            (home / "external-link").symlink_to(external)
        legacy = project_layout.attachments_dir(root)
        legacy.mkdir()
        shared, private = [legacy / (str(uuid4()) + ".png") for _ in range(2)]
        for image in (shared, private):
            image.write_bytes(b"image")
        def attach(home, paths):
            file = home / (home.name + ".json")
            data = json.loads(file.read_text())
            data["messages"] = [dict(role="user", attachments=[dict(path=str(path)) for path in paths])]
            file.write_text(json.dumps(data))
        attach(owner, [private, shared, external])
        attach(peer, [shared])
        meta = chat_archive_paths.metadata_dir(self.directory, create=True)
        sidecar = meta / (".subagent-delete-" + child + ".json")
        sidecar.write_text("{}")
        stage = meta / ("." + nested + ".json." + str(uuid4()) + ".tmp")
        stage.write_text("unfinished transcript")
        python_stage = meta / ("." + nested + ".json0123abcd")
        python_stage.write_text("unfinished transcript")
        from engine.chat_rewind_children import digest
        trash = meta / "fixture-trash"
        trash.mkdir()
        (trash / "partial-output").write_bytes(b"partial")
        inode = trash.stat()
        row = dict(id=nested, parentId=child, agentId="reviewer", inode=[str(inode.st_dev), str(inode.st_ino)])
        rewind_trash = meta / (".rewind-trash-" + digest([parent, row]))
        trash.rename(rewind_trash)
        (meta / (parent + "-rewind.json")).write_text(json.dumps(dict(plan=dict(children=[row]))))
        from engine import chat_deletion
        actual = chat_deletion.shutil.rmtree
        def interrupted(path):
            if path == child_dir:
                raise PermissionError()
            return actual(path)
        with patch.object(chat_deletion.shutil, "rmtree", side_effect=interrupted):
            self.assertFalse(chat_catalog.remove(str(self.directory), parent)["ok"])
        self.assertEqual(set(chat_catalog.remove(str(self.directory), parent)["removedIds"]), {parent, child, nested, absent, orphan})
        self.assertTrue(chat_catalog.remove(str(self.directory), parent)["ok"])
        for target in (owner, child_dir, nested_dir, orphan_dir, private, stage, python_stage, sidecar, rewind_trash):
            self.assertFalse(target.exists(), target)
        self.assertEqual(external.read_text(), "original")
        self.assertTrue(peer.is_dir())
        self.assertTrue(shared.is_file())

    def test_snapshot_retains_unread_errors_and_compaction_events(self):
        from engine import chat_snapshot
        identity = self.create()["id"]
        stamp = "2026-03-03T11:00:00.000Z"
        self.assertTrue(chat_records.change(self.directory, identity, "unread", True)["ok"])
        chat = chat_records.read(self.directory, identity)["chat"]
        events = [dict(id=str(n), through=1, status="completed", timestamp=stamp, trigger="manual", summary=str(n))
                  for n in range(110)]
        error = dict(id="e", kind="error", through=1, timestamp=stamp, error=dict(key="Execution failed."))
        facts = dict(hasUser=True, messageCount=1, incomingCount=1, fallbackTitle="Example")
        previous = dict(chat, YAAMCompactions=events, chatEvents=[error])
        saved = chat_snapshot.fields(identity, previous, dict(unread=False, YAAMCompactions=events[:1],
            compaction=dict(summary="automatic summary", through=1, trigger="auto")), facts, stamp)
        self.assertTrue(saved["unread"])
        self.assertEqual(saved["chatEvents"], [error])
        self.assertEqual(saved["YAAMCompactions"][:-1], events)
        self.assertEqual(saved["YAAMCompactions"][-1]["trigger"], "auto")

    def test_deleted_tree_rejects_another_clients_uncommitted_snapshot(self):
        parent = self.create()["id"]
        child = _subagent_conversation_id(parent, "agent-child")
        child_file = chat_records.location(self.directory, child)
        child_file.parent.mkdir()
        child_file.write_text(json.dumps(dict(id=child, subagentOrigin=dict(chatId=parent, id="agent-child"))))
        self.assertEqual(chat_catalog.remove(str(self.directory), parent)["removedIds"], [parent, child])
        for id in (parent, child):
            file = chat_records.location(self.directory, id)
            self.assertFalse(file.exists())
            file.parent.mkdir()
            stage = "." + file.name + "." + str(uuid4()) + ".tmp"
            file.with_name(stage).write_text(json.dumps(dict(id=id)))
            self.assertTrue(chat_records.commit(str(self.directory), id, stage, "")["deleted"])
            self.assertFalse(file.exists())
