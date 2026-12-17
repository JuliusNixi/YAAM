"""Finite catalog integration: real projects, process locks, deletion and reuse."""
import concurrent.futures
import json
import tempfile
import unittest
from pathlib import Path
from engine import chat_catalog, chat_checkpoint, chat_identifiers as ids, chat_records

SPEC = dict(title="Capacity test", provider="openai", model="sample", effort="")


def create_in_process(directory):
    return chat_catalog.create(directory, SPEC)


class ChatIdentifierCapacityTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name) / "YAAM-data" / "chats"
        self.folder.mkdir(parents=True)

    def test_5000_real_slots_concurrent_last_slot_refusal_and_reuse(self):
        packs = ids.bundled()
        self.assertEqual([len(packs[k]) for k in ("en", "it")], [5000, 5000])
        for i, word in enumerate(packs["en"][:-1]):
            identity = f"chat-seed-{i}"
            file = chat_records.location(self.folder, identity)
            file.parent.mkdir()
            file.write_text(json.dumps(dict(id=identity, identifier=dict(word=word, suffix="1"), identifierColor="#123456", messages=[])))
        with concurrent.futures.ProcessPoolExecutor(max_workers=4) as pool:
            outcomes = list(pool.map(create_in_process, [str(self.folder)] * 8))
        success = [row for row in outcomes if row["ok"]]
        self.assertEqual(len(success), 1, outcomes)
        self.assertTrue(all(row["errorKey"] == ids.EXHAUSTED for row in outcomes if not row["ok"]))
        winner = success[0]
        self.assertEqual(winner["identifier"], dict(word=packs["en"][-1], suffix="1"))
        self.assertEqual(len(list(self.folder.glob("*/*.json"))), 5000)
        rows = list(chat_catalog.summaries(self.folder))
        self.assertEqual(len({ids.identifier_key(r["identifier"]) for r in rows}), 5000)
        for language in ("en", "it"):
            labels = [row["identifier"] for row in chat_catalog.catalog(str(self.folder), language)["chats"]]
            self.assertEqual(len(set(labels)), 5000)
        denied = chat_checkpoint.save(str(self.folder), "chat-denied", dict(SPEC, messages=[dict(role="user", content="First prompt")]))
        self.assertEqual(denied["errorKey"], ids.EXHAUSTED)
        self.assertFalse(chat_records.location(self.folder, "chat-denied").exists())
        self.assertTrue(chat_catalog.remove(str(self.folder), winner["id"])["ok"])
        with concurrent.futures.ProcessPoolExecutor(max_workers=1) as pool:
            replacement = pool.submit(create_in_process, str(self.folder)).result()
        self.assertTrue(replacement["ok"], replacement)
        self.assertEqual(replacement["identifier"], winner["identifier"])
        self.assertNotEqual(replacement["id"], winner["id"])
        self.assertEqual(chat_catalog.create(str(self.folder), SPEC)["errorKey"], ids.EXHAUSTED)
