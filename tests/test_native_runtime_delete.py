"""Physical child erasure with live sibling writers and durable deferred work."""
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import unittest

from engine.chat_isolation import chat_isolation
from engine.native_runtime_delete import DATABASES, retry
from tests.test_file_access import Project

CHILD = "11111111-1111-4111-8111-111111111111"
SIBLING = "22222222-2222-4222-8222-222222222222"
ERASE = "ERASE_NATIVE_CHILD_PAYLOAD_674abdca"
KEEP = "KEEP_NATIVE_SIBLING_PAYLOAD_7734fadc"


class NativeRuntimeDeleteTests(unittest.TestCase):
    def setUp(self):
        self.p = Project(self)
        self.scope = self.p.scope()
        self.journal = self.p.chat / "native-child-generations.json"
        self.journal.write_text(json.dumps({"version": 1, "parentChatId": "c1", "children": {}, "deletedNativeIds": [CHILD]}))

    def file(self, relative, text=ERASE):
        path = self.p.chat / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def writer(self, path, append=KEEP):
        script = "import sys\nf=open(sys.argv[1],'a');print('ready',flush=True);sys.stdin.readline();f.write(sys.argv[2]);f.flush();f.close();print('closed',flush=True)"
        process = subprocess.Popen([sys.executable, '-u', '-c', script, str(path), append], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        def close():
            if process.poll() is None:
                process.kill()
            process.communicate(timeout=5)
        self.addCleanup(close)
        self.assertEqual(process.stdout.readline().strip(), 'ready')
        return process

    def test_all_five_dedicated_layouts_in_live_and_saved_homes_are_physically_removed(self):
        layouts = [f"provider-antigravity-native/.gemini/antigravity-cli/brain/{CHILD}/.system_generated/logs/transcript_full.jsonl",
                   f"claude/projects/work/parent/subagents/agent-{CHILD}.jsonl",
                   f"claude/projects/work/parent/subagents/agent-{CHILD}.meta.json",
                   f"provider-qwen-test/runtime/projects/work/subagents/parent/agent-{CHILD}.jsonl",
                   f"grok/sessions/work/{CHILD}/chat_history.jsonl",
                   f"grok/sessions/work/parent/subagents/{CHILD}/output.json",
                   f"codex/sessions/2026/09/28/rollout-2026-09-28T00-00-00-{CHILD}.jsonl",
                   f"codex/archived_sessions/rollout-{CHILD}.jsonl", f"claude-tmp/tasks/{CHILD}.output"]
        targets, kept = [], []
        for home in ('tmp/provider-live', 'tmp/native-provider-saved'):
            for layout in layouts:
                targets.append(self.file(home + '/' + layout))
                content = KEEP
                if layout.startswith('grok/sessions/work/'):
                    content = json.dumps({'type': 'assistant', 'content': KEEP}) + '\n'
                elif layout.startswith('codex/'):
                    content = json.dumps({'type': 'session_meta', 'payload': {'id': SIBLING}}) + '\n' + json.dumps({'content': KEEP}) + '\n'
                kept.append(self.file(home + '/' + layout.replace(CHILD, SIBLING), content))
        ordinary = self.file('tmp/provider-live/tool-results/ordinary.txt', KEEP)
        before = {path: path.read_bytes() for path in [*kept, ordinary]}
        journal = json.loads(self.journal.read_text())
        journal['deletedNativeIds'].extend(['222222222222', 'work', 'ChildCaseSensitive'])
        self.journal.write_text(json.dumps(journal))
        targets.append(self.file('tmp/provider-live/claude/projects/work/parent/subagents/agent-ChildCaseSensitive.jsonl'))
        self.assertEqual(retry(self.scope), [])
        self.assertTrue(all(not path.exists() for path in targets))
        self.assertTrue(all(path.read_bytes() == before[path] for path in [*kept, ordinary]))
        self.assertFalse(any(ERASE.encode() in path.read_bytes() for path in self.p.chat.rglob('*') if path.is_file()))

    def test_open_dedicated_descriptor_cannot_recreate_unlinked_child_and_sibling_writer_continues(self):
        target = self.file(f'tmp/provider-live/grok/sessions/work/{CHILD}/chat_history.jsonl')
        row = json.dumps({'type': 'assistant', 'content': KEEP}) + '\n'
        sibling = self.file(f'tmp/provider-live/grok/sessions/work/{SIBLING}/chat_history.jsonl', row)
        child_writer, sibling_writer = self.writer(target, ERASE), self.writer(sibling, row)
        self.assertEqual(retry(self.scope), [])
        self.assertIsNone(child_writer.poll())
        self.assertIsNone(sibling_writer.poll())
        for process in (child_writer, sibling_writer):
            output, error = process.communicate('\n', timeout=5)
            self.assertEqual(process.returncode, 0, error)
            self.assertIn('closed', output)
        self.assertFalse(target.exists())
        self.assertEqual(sibling.read_text(), row + row)

    def test_shared_log_waits_for_actual_writer_release_and_keeps_sibling_rows_byte_for_byte(self):
        own = json.dumps({'msg': 'subagent completed', 'ctx': {'subagent_id': CHILD, 'output_preview': ERASE}}) + '\n'
        other = json.dumps({'msg': 'subagent completed', 'ctx': {'subagent_id': SIBLING, 'output_preview': KEEP}}) + '\n'
        path = self.file('tmp/provider-live/grok/logs/unified.jsonl', own + other)
        writer = self.writer(path, other)
        pending = retry(self.scope)
        self.assertEqual(len(pending), 1)
        self.assertIn('open writer', pending[0]['reason'])
        self.assertEqual(path.read_text(), own + other)
        self.assertEqual(json.loads(self.journal.read_text())['nativeDeletionPending'], pending)
        writer.communicate('\n', timeout=5)
        self.assertEqual(writer.returncode, 0)
        self.assertEqual(retry(self.scope), [])
        self.assertEqual(path.read_text(), other + other)
        self.assertNotIn('nativeDeletionPending', json.loads(self.journal.read_text()))

    def test_grok_fts_database_with_live_reader_defers_wal_erasure_then_preserves_sibling(self):
        path = self.file('tmp/provider-live/grok/sessions/session_search.sqlite', '')
        writer = sqlite3.connect(path)
        writer.execute('PRAGMA journal_mode=WAL')
        writer.executescript('CREATE TABLE session_docs (session_id TEXT PRIMARY KEY,cwd TEXT,updated_at INTEGER,title TEXT,content TEXT,content_hash TEXT);'
            "CREATE VIRTUAL TABLE session_docs_fts USING fts5(title,content,content='session_docs',content_rowid='rowid');"
            "CREATE TRIGGER session_docs_ai AFTER INSERT ON session_docs BEGIN INSERT INTO session_docs_fts(rowid,title,content) VALUES(new.rowid,new.title,new.content); END;"
            "CREATE TRIGGER session_docs_ad AFTER DELETE ON session_docs BEGIN INSERT INTO session_docs_fts(session_docs_fts,rowid,title,content) VALUES('delete',old.rowid,old.title,old.content); END;")
        writer.executemany('INSERT INTO session_docs VALUES(?,?,?,?,?,?)', [(CHILD, '/work', 1, ERASE, ERASE, 'hash1'), (SIBLING, '/work', 2, KEEP, KEEP, 'hash2')])
        writer.commit()
        reader = sqlite3.connect(path)
        self.addCleanup(reader.close); self.addCleanup(writer.close)
        reader.execute('BEGIN'); reader.execute('SELECT * FROM session_docs').fetchall()
        pending = retry(self.scope)
        self.assertTrue(pending)
        self.assertEqual(len(writer.execute('SELECT session_id,content FROM session_docs').fetchall()), 2)
        self.assertEqual(len(reader.execute('SELECT * FROM session_docs').fetchall()), 2, 'old native reader remains alive with its snapshot')
        reader.close(); writer.close()
        self.assertEqual(retry(self.scope), [])
        writer = sqlite3.connect(path)
        self.addCleanup(writer.close)
        self.assertEqual(writer.execute('SELECT session_id,content FROM session_docs').fetchall(), [(SIBLING, KEEP)])
        self.assertEqual(writer.execute('SELECT content FROM session_docs_fts').fetchall(), [(KEEP,)])
        for candidate in (path, Path(str(path) + '-wal')):
            if candidate.exists():
                self.assertNotIn(ERASE.encode(), candidate.read_bytes())

    def test_open_antigravity_summary_database_defers_erasure_without_blocking_the_parent(self):
        path = self.file('tmp/provider-live/.gemini/antigravity-cli/conversation_summaries.db', '')
        writer = sqlite3.connect(path)
        self.addCleanup(writer.close)
        writer.execute('CREATE TABLE conversation_summaries(conversation_id TEXT, summary TEXT)')
        writer.executemany('INSERT INTO conversation_summaries VALUES(?,?)', [(CHILD, ERASE), (SIBLING, KEEP)])
        writer.commit()
        with chat_isolation(self.scope):
            pending = json.loads(self.journal.read_text())['nativeDeletionPending']
            self.assertEqual(pending[0]['deferred'], 'writer')
            self.assertEqual(writer.execute('SELECT count(*) FROM conversation_summaries').fetchone()[0], 2)
            writer.close()
        self.assertNotIn('nativeDeletionPending', json.loads(self.journal.read_text()))
        with sqlite3.connect(path) as reader:
            self.addCleanup(reader.close)
            self.assertEqual(reader.execute('SELECT * FROM conversation_summaries').fetchall(), [(SIBLING, KEEP)])
        self.assertNotIn(ERASE.encode(), path.read_bytes())

    def test_codex_schema_owned_rows_are_removed_without_changing_sibling_payloads(self):
        for filename, mapping in DATABASES.items():
            if filename == 'session_search.sqlite':
                continue
            path = self.file('tmp/provider-live/codex/' + filename, '')
            connection = sqlite3.connect(path)
            for table, columns in mapping.items():
                connection.execute(f'CREATE TABLE "{table}" ({",".join(column + " TEXT" for column in columns)}, payload TEXT)')
                for identity, payload in ((CHILD, ERASE), (SIBLING, KEEP)):
                    connection.execute(f'INSERT INTO "{table}" VALUES({",".join("?" for _ in range(len(columns) + 1))})', [identity] * len(columns) + [payload])
            connection.commit()
            connection.close()
            self.assertEqual(retry(self.scope), [])
            connection = sqlite3.connect(path)
            for table in mapping:
                self.assertEqual(connection.execute(f'SELECT payload FROM "{table}"').fetchall(), [(KEEP,)])
            connection.close()
            self.assertNotIn(ERASE.encode(), path.read_bytes())

    def test_late_provider_recreation_is_reconciled_at_launch_and_release(self):
        relative = f'tmp/provider-live/grok/sessions/work/{CHILD}/chat_history.jsonl'
        target = self.file(relative)
        row = json.dumps({'type': 'assistant', 'content': KEEP}) + '\n'
        sibling = self.file(f'tmp/provider-live/grok/sessions/work/{SIBLING}/chat_history.jsonl', row)
        with chat_isolation(self.scope):
            self.assertFalse(target.exists())
            self.file(relative)
        self.assertFalse(target.exists())
        self.assertEqual(sibling.read_text(), row)
        self.file(relative)
        with chat_isolation(self.scope):
            self.assertFalse(target.exists())

    def test_unrecognized_database_stays_pending_and_external_runtime_link_is_never_followed(self):
        path = self.file('tmp/provider-live/codex/state_5.sqlite', '')
        connection = sqlite3.connect(path)
        connection.execute('CREATE TABLE new_schema (payload TEXT)')
        connection.execute('INSERT INTO new_schema VALUES(?)', (ERASE,)); connection.commit(); connection.close()
        self.assertIn('Unknown native database schema', retry(self.scope)[0]['reason'])
        self.assertIn(ERASE.encode(), path.read_bytes())
        newer = self.file('tmp/provider-live/codex/state_6.sqlite', ERASE)
        self.assertTrue(any('compatible schema' in item['reason'] for item in retry(self.scope)))
        self.assertEqual(newer.read_text(), ERASE)
        outside = self.p.granted / 'foreign'
        outside.mkdir(); (outside / 'keep.txt').write_text(KEEP)
        (self.p.chat / 'tmp/provider-foreign').symlink_to(outside)
        with self.assertRaises(ValueError):
            retry(self.scope)
        self.assertEqual((outside / 'keep.txt').read_text(), KEEP)


if __name__ == '__main__':
    unittest.main()
