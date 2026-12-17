"""Data-preservation regressions from the independent native-erasure review.

Interleavings modify only temporary fixture files. The real deletion code and
SQLite engine run unchanged; refusing/deferring an unsafe operation is valid.
"""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from engine import native_runtime_delete as deletion


ROOT = Path(__file__).resolve().parents[1]
CHILD = "11111111-1111-4111-8111-111111111111"
SIBLING = "22222222-2222-4222-8222-222222222222"


class NativeRuntimeDeleteReviewTests(unittest.TestCase):
    def setUp(self):
        base = ROOT / ".cache/native-delete-review-tests"
        base.mkdir(parents=True, exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=base)
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.owner = self.root / "YAAM-data/chats/parent"
        self.owner.mkdir(parents=True)
        self.scope = {"root": str(self.root), "chat_id": "parent"}
        # An idle live runtime may reopen its diagnostic files. No native
        # program is launched or stopped: this test process owns the fixture.
        self.journal = self.owner / "native-child-generations.json"
        self.journal.write_text(json.dumps({"version": 1, "parentChatId": "parent", "children": {},
            "deletedNativeIds": [CHILD], "runtime": {"runtimePid": os.getpid()}}))

    def test_shared_log_preserves_sibling_append_after_last_writer_check(self):
        log = self.owner / "tmp/provider-live/grok/logs/unified.jsonl"
        log.parent.mkdir(parents=True)
        row = lambda identity, text: json.dumps({"ctx": {"subagent_id": identity}, "msg": text}) + "\n"
        erased = row(CHILD, "ERASE_CHILD")
        original = row(SIBLING, "KEEP_ORIGINAL_SIBLING")
        appended = row(SIBLING, "KEEP_NEW_SIBLING")
        log.write_text(erased + original)
        replace = os.replace
        writes = []

        def append_before_replacement(source, target, *args, **kwargs):
            if Path(target) == log:
                # The old implementation has already checked lsof/stat and
                # fsynced its replacement here. A writer now reopens the log.
                with log.open("a") as stream:
                    stream.write(appended)
                    stream.flush()
                    os.fsync(stream.fileno())
                writes.append(appended)
            return replace(source, target, *args, **kwargs)

        with patch.object(deletion, "_writers_released", return_value=True), \
                patch.object(deletion.os, "replace", side_effect=append_before_replacement):
            pending = deletion.retry(self.scope)
        actual = log.read_text()
        self.assertIn(original, actual, "Cleanup removed an existing sibling diagnostic row.")
        if writes:
            self.assertIn(appended, actual,
                "Cleanup lost the sibling append between its final writer check and os.replace.")
        else:
            # A runtime-lifetime guard may safely reject before any rewrite.
            self.assertTrue(pending, "Cleanup must defer while a live runtime can reopen the shared log.")
            self.assertEqual(actual, erased + original)

    def test_sqlite_path_swap_after_validation_cannot_modify_unrelated_database(self):
        target = self.owner / "tmp/provider-live/codex/logs_2.sqlite"
        target.parent.mkdir(parents=True)
        outside = self.root / "unrelated.sqlite"
        for path, content in ((target, "OWN_CHILD_ROW"), (outside, "KEEP_UNRELATED_ROW")):
            with closing(sqlite3.connect(path)) as connection:
                connection.execute("CREATE TABLE logs(thread_id TEXT, payload TEXT)")
                connection.executemany("INSERT INTO logs VALUES(?, ?)", [(CHILD, content), (SIBLING, "KEEP_SIBLING")])
                connection.commit()
        regular = deletion._regular
        swaps = []

        def swap_after_validation(path):
            result = regular(path)
            if path == target and not swaps:
                target.rename(target.with_name("original.sqlite"))
                target.symlink_to(outside)
                swaps.append(str(target))
            return result

        with patch.object(deletion, "_regular", side_effect=swap_after_validation):
            pending = deletion.retry(self.scope)
        with closing(sqlite3.connect(outside)) as connection:
            actual = connection.execute("SELECT thread_id, payload FROM logs ORDER BY thread_id").fetchall()
        self.assertEqual(actual, [(CHILD, "KEEP_UNRELATED_ROW"), (SIBLING, "KEEP_SIBLING")],
            "SQLite followed a path replaced after validation and deleted data outside the native home.")
        if not swaps:
            self.assertTrue(pending, "An operation rejected before path validation must remain pending.")

    def test_quiet_runtime_sqlite_connect_aba_preserves_unrelated_database(self):
        # This case must pass the runtime lease and actually open SQLite: the
        # live-runtime guard exercised above cannot stand in for safe opening.
        journal = json.loads(self.journal.read_text())
        journal.pop("runtime")
        self.journal.write_text(json.dumps(journal))
        target = self.owner / "tmp/provider-live/codex/logs_2.sqlite"
        target.parent.mkdir(parents=True)
        outside = self.root / "unrelated.sqlite"
        backup = self.root / "native-original.sqlite"
        expected = {}
        connect = sqlite3.connect
        for path, content in ((target, "OWN_CHILD_ROW"), (outside, "KEEP_UNRELATED_ROW")):
            expected[path] = [(CHILD, content), (SIBLING, "KEEP_SIBLING")]
            with closing(connect(path)) as connection:
                connection.execute("CREATE TABLE logs(thread_id TEXT, payload TEXT)")
                connection.executemany("INSERT INTO logs VALUES(?, ?)", expected[path])
                connection.commit()
        original_bytes = target.read_bytes()
        outside_bytes = outside.read_bytes()
        original_identity = (target.stat().st_dev, target.stat().st_ino)
        opens = []

        def connect_during_aba(database, *args, **kwargs):
            # Swap the ORIGINAL runtime path even if the implementation now
            # connects to a private snapshot. Returning the original inode
            # makes a second pathname stat miss an unsafe connection's target.
            self.assertFalse(opens, "This fixture expects one native database connection.")
            target.rename(backup)
            try:
                target.symlink_to(outside)
                opens.append(os.fspath(database))
                return connect(database, *args, **kwargs)
            finally:
                if target.is_symlink():
                    target.unlink()
                backup.rename(target)
                self.assertEqual((target.stat().st_dev, target.stat().st_ino), original_identity)

        with patch.object(deletion.sqlite3, "connect", side_effect=connect_during_aba):
            pending = deletion.retry(self.scope)

        self.assertEqual(len(opens), 1, "The quiet-runtime case never reached SQLite opening.")
        self.assertFalse(target.is_symlink())
        self.assertFalse(backup.exists())
        with self.subTest(preservation="external bytes"):
            self.assertEqual(outside.read_bytes(), outside_bytes,
                "An ABA during native SQLite opening changed bytes in an unrelated database.")
        with closing(connect(outside)) as connection:
            outside_rows = connection.execute("SELECT thread_id, payload FROM logs ORDER BY thread_id").fetchall()
        with self.subTest(preservation="external rows"):
            self.assertEqual(outside_rows, expected[outside],
                "An ABA during native SQLite opening deleted an unrelated database row.")
        with closing(connect(target)) as connection:
            target_rows = connection.execute("SELECT thread_id, payload FROM logs ORDER BY thread_id").fetchall()
        durable = json.loads(self.journal.read_text())
        with self.subTest(preservation="owned cleanup or durable retry"):
            self.assertIn(CHILD, durable["deletedNativeIds"])
            if pending:
                self.assertEqual(durable.get("nativeDeletionPending"), pending)
                self.assertIn(str(target.relative_to(self.owner)), [item["path"] for item in pending])
                self.assertEqual(target_rows, expected[target])
                self.assertEqual(target.read_bytes(), original_bytes)
            else:
                self.assertNotIn("nativeDeletionPending", durable)
                self.assertEqual(target_rows, [(SIBLING, "KEEP_SIBLING")],
                    "Cleanup reported success without removing the owned child row.")


if __name__ == "__main__":
    unittest.main()
