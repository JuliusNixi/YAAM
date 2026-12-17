"""Esercita gli entry point del rewind esclusivamente in progetti fittizi."""
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from engine import chat_rewind_context as rewind, chat_rewind_children as children, mailbox
from engine.chat_archive_paths import metadata_dir
from engine.chat_scope import _subagent_conversation_id as child_id
from engine.chat_task_mcp import tasks_for_request
from engine.conversation_context import prompt_with_durable_state
from engine.project_layout import chats_dir


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


def user(entry, **fields):
    return dict(role="user", queueEntryId=entry, content=entry, **fields)


def assistant(**fields):
    return dict(role="assistant", **fields)


def task(identity, text, **fields):
    return dict(id=identity, text=text, done=False, **fields)


class RewindContextTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.store = chats_dir(self.root)
        self.chat = dict(id="chat-a", messages=[user("first")], tasks=[task("t1", "Prima")])
        self.save(self.chat)

    def home(self, chat):
        return self.store / chat["id"]

    def save(self, chat):
        write(self.home(chat) / (chat["id"] + ".json"), chat)

    def capture(self, entry, chat=None):
        rewind.capture_turn(self.store, chat or self.chat, entry)

    def child(self, parent, agent, **fields):
        identity = child_id(parent["id"], agent)
        chat = dict(id=identity, messages=[], subagentOrigin=dict(chatId=parent["id"], id=agent, **fields))
        self.save(chat)
        index = self.home(parent) / children.INDEX
        data = children.read_index(index)
        data["agents"][agent] = identity
        write(index, data)
        return chat

    def apply(self, before, position, plan=None):
        plan = plan or rewind.prepare(self.store, before, position)
        after = {k: v for k, v in before.items() if k not in plan["remove"]}
        after.update(plan["patch"], messages=[*before["messages"][:position], user("replacement")])
        self.save(after)
        rewind.commit(self.store, after, plan)
        return after, plan

    def mail(self, identity, source, target, entry):
        result = mailbox.execute("send", str(self.store), dict(sourceId=source, targetId=target,
            sourceRequestId=entry, sourceQueueEntryId=entry, content=identity),
            identity=identity, snapshots={k: {"id": k} for k in (source, target)})
        self.assertTrue(result["ok"], result)

    def test_exact_task_rollback_redaction_and_checkpoint_gc(self):
        before = self.chat
        before["tasks"].append(task("t2", "Task poi cancellato", parentId="t1"))
        self.capture("second")
        self.capture("not-yet-delivered")
        path = rewind._history_path(self.store, before["id"])
        self.assertEqual(len(json.loads(path.read_text())["states"]), 1)
        before.update(tasks=[task("t1", "CODA-RISCRITTA", suspended=True)], composerState={"queue": "CODA-CODA"})
        before["messages"] += [user("second"), assistant(content="CODA-CONTENUTO")]
        self.capture("third")
        before["messages"].append(user("third"))
        self.capture("second")  # Ritrasmissione dopo la mutazione.
        old = path.read_bytes()
        plan = rewind.prepare(self.store, before, 1)
        self.assertEqual(path.read_bytes(), old)
        self.assertNotIn("CODA-", json.dumps(plan))
        after, plan = self.apply(before, 1, plan)
        self.assertEqual(after["tasks"], [task("t1", "Prima"), task("t2", "Task poi cancellato", parentId="t1")])
        self.assertNotIn("composerState", after)
        history = json.loads(path.read_text())
        self.assertEqual(history["turns"], {})
        self.assertEqual(history["states"], {})
        rewind.commit(self.store, after, json.loads(json.dumps(plan)))
        self.capture("replacement", after)
        self.assertIn("replacement", json.loads(path.read_text())["turns"])

    def test_recursive_archive_erasure_keeps_prefix_sibling_and_external_target(self):
        good = self.child(self.chat, "keep")
        detached = dict(id="keep", title="Conservato", status="waiting", input="Compito precedente")
        self.chat["subagents"] = [detached]
        self.capture("cut")
        gone = self.child(self.chat, "drop")
        grand = self.child(gone, "same-alias")
        sibling = self.child(good, "same-alias")
        from engine.chat_rewind import related_sessions
        candidates = [sibling["id"], grand["id"], self.chat["id"]]
        self.assertEqual(related_sessions(self.store, gone["id"], candidates), [grand["id"]])
        self.capture("child-entry", grand)
        secret = self.root / "esterno.txt"
        secret.write_text("originale")
        out = self.home(grand) / "output"
        out.mkdir()
        (out / "link").symlink_to(secret)
        (out / "coda.txt").write_text("CODA-FIGLIO")
        self.chat["messages"].extend([user("cut"), assistant(subagents=[dict(id="drop", resultSummary="CODA")])])
        after, plan = self.apply(self.chat, 1)
        self.assertEqual({r["id"] for r in plan["children"]}, {gone["id"], grand["id"]})
        self.assertEqual(set(after["deletedSubagentContinuations"]), {gone["id"], grand["id"]})
        self.assertEqual(after["subagents"][0]["id"], "keep")
        self.assertEqual(after["subagents"][0]["taskSummary"], "Compito precedente")
        self.assertEqual(children.read_index(self.home(self.chat) / children.INDEX)["agents"], {"keep": good["id"]})
        self.assertTrue(self.home(good).is_dir())
        self.assertTrue(self.home(sibling).is_dir())
        self.assertFalse(self.home(gone).exists())
        self.assertFalse(self.home(grand).exists())
        self.assertFalse(rewind._history_path(self.store, grand["id"]).exists())
        self.assertEqual(secret.read_text(), "originale")
        self.assertTrue((self.store.parent / ".deleted-chats" / grand["id"]).is_file())
        rewind.commit(self.store, after, plan)

    def test_preexisting_changed_child_fails_before_deletion(self):
        kept = self.child(self.chat, "keep")
        self.capture("cut")
        removed = self.child(self.chat, "removed")
        kept["messages"].append(user("new-work"))
        self.save(kept)
        self.chat["messages"].extend([user("cut"), assistant(subagents=[dict(id="removed")])])
        with self.assertRaisesRegex(ValueError, kept["id"]):
            rewind.prepare(self.store, self.chat, 1)
        self.assertTrue(self.home(kept).is_dir())
        self.assertTrue(self.home(removed).is_dir())
        self.assertIn("keep", children.read_index(self.home(self.chat) / children.INDEX)["agents"])

    def test_scoped_orphan_at_crash_between_creation_and_indexing(self):
        def orphan(parent, agent):
            linked = child_id(parent, agent)
            path = self.store / linked
            write(path / "subagent-scope.json", dict(version=1, parentChatId=parent, agentId=agent,
                  childChatId=linked, createdAt=time.time(), scope=dict(root=str(self.root), chat_id=linked,
                  subagent_parent_chat_id=parent)))
            return path
        prefix = orphan(self.chat["id"], "earlier")
        with patch.object(children, "unindexed_receipts", side_effect=AssertionError("scansione nel turno")):
            self.capture("cut")
        lost = orphan(self.chat["id"], "dopo")
        nested = orphan(lost.name, "nipote")
        other = orphan("chat-other", "dopo")
        self.chat["messages"].append(user("cut"))
        _, plan = self.apply(self.chat, 1)
        self.assertEqual({r["id"] for r in plan["children"]}, {lost.name, nested.name})
        self.assertTrue(prefix.exists())
        self.assertTrue(other.exists())
        self.assertFalse(lost.exists())
        self.assertFalse(nested.exists())

    def test_forged_ownership_and_symlink_are_rejected(self):
        self.capture("cut")
        victim = self.child(self.chat, "possibly-mine")
        self.chat["messages"] += [user("cut"), assistant(subagents=[dict(id="possibly-mine")])]
        plan = rewind.prepare(self.store, self.chat, 1)
        victim["subagentOrigin"]["chatId"] = "chat-other"
        self.save(victim)
        with self.assertRaisesRegex(ValueError, "Proprietà"):
            self.apply(self.chat, 1, plan)
        self.assertTrue(self.home(victim).is_dir())
        actual = self.home(victim).rename(self.root / "external-folder")
        self.home(victim).symlink_to(actual, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "simbolico"):
            self.apply(self.chat, 1, plan)
        self.assertTrue(actual.is_dir())

    def test_retry_after_interrupted_directory_deletion(self):
        self.capture("cut")
        victim = self.child(self.chat, "drop")
        self.chat["messages"].append(user("cut"))
        plan = rewind.prepare(self.store, self.chat, 1)
        with patch.object(children.shutil, "rmtree", side_effect=OSError("interruption")):
            with self.assertRaisesRegex(OSError, "interruption"):
                self.apply(self.chat, 1, plan)
        self.assertFalse(self.home(victim).exists())
        self.apply(self.chat, 1, plan)
        self.assertFalse(list(metadata_dir(self.store).glob(".rewind-trash-*")))

    def test_mail_ledger_shared_but_presentation_and_delivery_scoped(self):
        a,b = "chat-a","chat-b"
        self.save(dict(id=b, messages=[]))
        self.mail("retained", b, a, "old")
        self.capture("cut")
        self.mail("removed", a, b, "cut")
        self.mail("pending-for-a", b, a, "more")
        self.chat["messages"].extend([user("cut"), assistant(content="private")])
        ledger = metadata_dir(self.store) / mailbox.FILE
        original = ledger.read_bytes()
        after, _ = self.apply(self.chat, 1)
        self.assertEqual(ledger.read_bytes(), original)
        def ids(identity):
            return {r["id"] for r in mailbox.execute("list", str(self.store), {"id":identity})["transfers"]}
        self.assertEqual(ids(a), {"retained"})
        self.assertEqual(ids(b), {"retained","removed","pending-for-a"})
        self.assertFalse(mailbox.execute("claim", str(self.store),
            dict(id="pending-for-a", targetId=a, requestId="r"))["ok"])
        self.assertTrue(mailbox.execute("claim", str(self.store), dict(id="removed", targetId=b, requestId="r"))["ok"])
        self.assertTrue(mailbox.execute("settle", str(self.store), dict(id="removed", targetId=b, requestId="r",
            status="complete", replyContent="CODA-TARDIVA"), identity="reply")["ok"])
        self.assertNotIn("reply", ids(a))
        self.mail("new-branch", b, a, "fresh")
        self.assertEqual(ids(a), {"retained","new-branch"})

    def test_durable_prompt_hides_discarded_paths_preserves_originals(self):
        from engine.chat_scope import build_chat_scope
        home = self.home(self.chat)
        out = home / "output"
        out.mkdir()
        old = out / "prefisso.txt"
        old.write_text("before")
        external = self.root / "CODA-esterna.txt"
        external.write_text("file originale")
        self.capture("cut")
        for area in ("output", "tmp", "media"):
            (home / area).mkdir(exist_ok=True)
            (home / area / "CODA-locale").write_text("file originale")
        (home / "access-created.txt").write_text(str(external) + "\n")
        self.chat["messages"].append(user("cut", attachments=[{"path":str(external)}]))
        after, _ = self.apply(self.chat, 1)
        new = out / "nuovo.txt"
        new.touch()
        scope = build_chat_scope({"conversationId":after["id"], "sourceText":"continua"}, self.root)
        prompt = prompt_with_durable_state("continua", scope)
        self.assertNotIn("CODA", prompt)
        self.assertIn(str(old), prompt)
        self.assertIn(str(new), prompt)
        self.assertTrue(external.exists())
        self.assertTrue((home / "media" / "CODA-locale").exists())

    def test_child_canonical_tasks_win_and_native_receipt_rebuilt(self):
        chat = self.child(self.chat, "worker")
        home = self.home(chat)
        path = home / "native-tasks.json"
        state = dict(chatId=chat["id"], version=1, revision=3, parentChatId=self.chat["id"], agentId="worker",
                     tasks=[task("keep", "Ripristinato")])
        write(path, state)
        self.capture("cut", chat)
        write(path, {**state, "tasks":[task("tail", "CODA")], "revision":7})
        write(home / "native.json", dict(parentChatId=self.chat["id"], id="worker", output="CODA", terminalAnswer="CODA"))
        chat["messages"] = [user("cut"), assistant(content="CODA")]
        after, plan = self.apply(chat, 0)
        scope = dict(root=str(self.root), chat_id=chat["id"], subagent_parent_chat_id=self.chat["id"])
        self.assertEqual(tasks_for_request({"tasks":[]}, scope), state["tasks"])
        self.assertEqual(json.loads(path.read_text())["revision"], 8)
        self.assertNotIn("CODA", (home / "native.json").read_text())
        rewind.commit(self.store, after, plan)
        self.assertEqual(json.loads(path.read_text())["revision"], 8)

    def test_managed_queue_rebuilt_only_for_edited_child(self):
        agent = "managed-" + "0" * 32
        edited = self.child(self.chat, agent, type="managed", managedRevision=1, title="Figlio")
        sibling = self.child(self.chat, "managed-" + "1" * 32, type="managed")
        path = self.home(self.chat) / children.INDEX
        index = children.read_index(path)
        index["managed"] = {}
        for doc in (edited, sibling):
            key = doc["subagentOrigin"]["id"]
            index["managed"][key] = dict(pending=[dict(id="queued",content="CODA")],active=None,
                record=dict(id=key,continuationId=doc["id"],selection={"provider":"openai"},
                            managedRevision=5,nativeStatus="waiting",output="CODA",messages=[]))
        write(path, index)
        self.capture("cut", edited)
        edited["messages"].append(user("cut"))
        after, plan = self.apply(edited, 0)
        rewind.commit(self.store, after, plan)
        managed = children.read_index(path)["managed"]
        self.assertNotIn("CODA", json.dumps(managed[agent]))
        self.assertEqual(managed[agent]["pending"], [])
        self.assertEqual(managed[agent]["record"]["managedRevision"], 6)
        sibling_agent = sibling["subagentOrigin"]["id"]
        self.assertEqual(managed[sibling_agent], index["managed"][sibling_agent])

    def test_removed_native_generation_is_pruned_with_its_offline_context(self):
        self.capture("cut")
        child = self.child(self.chat, "native-id")
        journal = self.home(self.chat) / children.GENERATIONS
        write(journal,dict(version=1,parentChatId=self.chat["id"],children={"native-id":dict(
            logicalId="native-id",childChatId=child["id"],activeNativeId="restarted", activeIds=["restarted"],
            retiredIds=["old"],offlineCheckpoint=dict(context="CODA"))},
            definitions={"agent":dict(description="CODA")},codexRollouts={"restarted":"CODA"}))
        self.chat["messages"].append(user("cut"))
        self.apply(self.chat, 1)
        saved = json.loads(journal.read_text())
        self.assertEqual(saved["children"], {})
        self.assertEqual(set(saved["deletedNativeIds"]), {"native-id","old","restarted"})
        self.assertNotIn("CODA", json.dumps(saved))

    def test_legacy_task_creation_and_mutation_have_different_outcomes(self):
        self.chat["messages"] += [user("cut",sentAt="2026-01-03T00:00:00Z")]
        self.chat["tasks"] = [task("old", "Provato", createdAt="2026-01-01T22:00:00Z",updatedAt="2026-01-02T00:00:00Z"),
                             task("tail","Nuovo", createdAt="2026-01-04T00:00:00Z")]
        after, plan = self.apply(self.chat, 1)
        self.assertEqual(plan["taskSource"], "legacy")
        self.assertEqual([x["id"] for x in after["tasks"]], ["old"])
        for task_row in [task("mutato", "Riscritto", createdAt="2026-01-02T00:00:00Z",
                              updatedAt="2026-01-04T00:00:00Z"), task("ambiguo", "Senza data")]:
            self.chat["tasks"] = [task_row]
            with self.assertRaisesRegex(ValueError, task_row["id"]):
                rewind.prepare(self.store, self.chat, 1)
        self.chat["tasks"] = []
        prior = assistant(content='<<<YAAM_TOOL:Result · list_tasks>>>\n{"tasks":[{"id":"task-01234567"}]}\n<<<END_YAAM_TOOL>>>')
        self.chat["messages"].insert(1, prior)
        with self.assertRaisesRegex(ValueError, "rimosso"):
            rewind.prepare(self.store, self.chat, 2)

    def test_status_only_child_change_restores_previous_state_and_keeps_child(self):
        kept = self.child(self.chat, "keep", status="waiting", nativeStatus="waiting")
        target = self.home(kept)
        native = dict(id="keep", parentChatId=self.chat["id"], chatId=kept["id"],
                      status="waiting", nativeStatus="waiting", answerText="Risultato originario")
        write(target / "native.json", native)
        self.capture("cut")
        kept["subagentOrigin"].update(status="completed", nativeStatus="completed")
        kept.update(pinned=True, readingPosition={"offset":2})
        self.save(kept)
        write(target / "native.json", {**native, "status":"completed", "nativeStatus":"completed"})
        self.chat["messages"].append(user("cut"))
        after, plan = self.apply(self.chat, 1)
        self.assertEqual(plan["children"], [])
        self.assertFalse(after.get("deletedSubagents"))
        rewind.commit(self.store, after, plan)
        self.assertEqual(json.loads((target / "native.json").read_text()), native)
        child = json.loads((target / (kept["id"] + ".json")).read_text())
        self.assertTrue(child["pinned"])
        self.assertEqual(child["subagentOrigin"]["nativeStatus"], "waiting")

    def test_mother_uses_authoritative_rewound_child_on_cold_compact_and_supplied_inventory(self):
        from engine.subagent_memory import history_for_request
        from engine.chat_rewind_parent_view import overrides
        child = self.child(self.chat, "worker", title="Titolo")
        old = dict(id="worker", status="completed", nativeStatus="completed", input="CODA",
                   resultSummary="CODA", terminalAnswer="CODA", activitySummary="CODA")
        self.chat["messages"].append(assistant(subagents=[old]))
        self.save(self.chat)
        child["messages"] = [user("inizio"), assistant(content="Risultato valido", status="complete")]
        self.capture("cut", child)
        child["messages"].extend([user("cut"), assistant(content="CODA", status="complete")])
        after, _ = self.apply(child, 2)
        scope = dict(root=str(self.root), chat_id=self.chat["id"], subagent_continuation_chat_ids=[child["id"]])
        for fresh, mode in [(False, "chat"), (True,"chat"), (False,"compact")]:
            history = history_for_request(dict(subagentSummaries=[old],mode=mode), scope, fresh_parent=fresh)
            self.assertEqual([v["id"] for v in history], ["worker"])
            self.assertNotIn("CODA", json.dumps(history))
        views = overrides(str(self.store), self.chat["id"], [old])
        self.assertEqual(views["worker"]["answerText"], "Risultato valido")
        after["messages"].append(assistant(content="Risultato nuovo", status="complete"))
        self.save(after)
        self.assertEqual(overrides(self.store, self.chat["id"], [old])["worker"]["resultSummary"], "Risultato nuovo")


if __name__ == "__main__":
    unittest.main()
