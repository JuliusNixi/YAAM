import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import unittest
from unittest.mock import patch

from engine.native_runtime_delete import retry
from engine.native_runtime_lease import lease
from engine.chat_isolation import chat_isolation
from engine.errors import EngineError
from tests.test_native_runtime_delete import CHILD, SIBLING, ERASE, KEEP
from tests.test_file_access import Project


class NativeParentDeleteTests(unittest.TestCase):
    def setUp(self):
        self.p = Project(self)
        self.scope = self.p.scope()
        self.journal = self.p.chat / 'native-child-generations.json'
        self.journal.write_text(json.dumps({'version': 1, 'parentChatId': 'c1', 'children': {}, 'deletedNativeIds': [CHILD]}))

    def file(self, name, rows):
        path = self.p.chat / ('tmp/provider-native/' + name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        return path

    def grok(self):
        user = {'type': 'user', 'content': [{'type': 'text', 'text': '<user_query>\nKEEP_PARENT_REQUEST\n' + ERASE + '\n</user_query>'}]}
        task = {'type': 'assistant', 'content': '', 'tool_calls': [{'id': 'call_1', 'name': 'spawn_subagent', 'arguments': json.dumps({'prompt': ERASE})},
            {'id': 'call_2', 'name': 'spawn_subagent', 'arguments': json.dumps({'prompt': KEEP})}]}
        own = {'type': 'tool_result', 'tool_call_id': 'call_1', 'content': ERASE}
        other = {'type': 'tool_result', 'tool_call_id': 'call_2', 'content': KEEP}
        parent = {'type': 'assistant', 'content': 'PARENT_OWN_ANSWER ' + ERASE}
        history = self.file('grok/sessions/work/parent/chat_history.jsonl', [user, task, own, other, parent])
        updates = self.file('grok/sessions/work/parent/updates.jsonl', [
            {'method': 'session/update', 'params': {'update': {'sessionUpdate': 'tool_call_update', 'toolCallId': 'call_1', 'rawOutput': {'subagent_id': CHILD, 'output': ERASE}}}},
            {'method': 'session/update', 'params': {'update': {'sessionUpdate': 'tool_call_update', 'toolCallId': 'call_2', 'rawOutput': {'subagent_id': SIBLING, 'output': KEEP}}}}])
        prompt = self.file('grok/sessions/work/prompt_history.jsonl', [{'session_id': 'parent', 'prompt': 'KEEP_PARENT_REQUEST\n' + ERASE}])
        path = history.parents[2] / 'session_search.sqlite'
        connection = sqlite3.connect(path)
        connection.execute('CREATE TABLE session_docs(session_id TEXT PRIMARY KEY, content TEXT, content_hash TEXT)')
        connection.executemany('INSERT INTO session_docs VALUES(?,?,?)', [('parent', 'OLD_INDEX ' + ERASE, 'old'), (SIBLING, KEEP, 'sibling')])
        connection.commit(); connection.close()
        return history, updates, prompt, path, parent

    def test_grok_correlations_preserve_sibling_and_autonomous_parent_prose(self):
        history, updates, prompt, database, parent = self.grok()
        self.assertEqual(retry(self.scope), [])
        rows = [json.loads(line) for line in history.read_text().splitlines()]
        self.assertEqual(rows[-1], parent)
        self.assertNotIn(ERASE, prompt.read_text())
        self.assertNotIn(ERASE, updates.read_text())
        self.assertIn(KEEP, history.read_text())
        self.assertEqual(rows[1]['tool_calls'][0]['id'], 'call_2')
        self.assertNotIn(ERASE, json.dumps(rows[:-1]))
        connection = sqlite3.connect(database)
        content = connection.execute('SELECT content FROM session_docs WHERE session_id="parent"').fetchone()[0]
        self.assertIn('KEEP_PARENT_REQUEST', content)
        self.assertNotIn('OLD_INDEX', content)
        self.assertIn(parent['content'], content, 'autonomous parent answer must not be censored')
        self.assertEqual(connection.execute('SELECT content FROM session_docs WHERE session_id=?', (SIBLING,)).fetchone(), (KEEP,))
        connection.close()
        self.assertNotIn(ERASE, self.journal.read_text(), 'durable receipts contain only identities/hashes')

    def test_runtime_lease_defers_then_replay_from_original_copies_uses_durable_call_receipt(self):
        history, updates, prompt, database, _ = self.grok()
        originals = {path: path.read_bytes() for path in (history, updates, prompt)}
        with lease(self.scope):
            self.assertTrue(retry(self.scope))
            self.assertEqual(history.read_bytes(), originals[history])
        self.assertEqual(retry(self.scope), [])
        # Crash/late saved snapshot: the result that attested call_1 is already
        # gone. Hash-only durable correlations must still remove its prompt.
        history.write_bytes(originals[history]); prompt.write_bytes(originals[prompt])
        self.assertEqual(retry(self.scope), [])
        self.assertNotIn(ERASE, prompt.read_text())
        self.assertEqual(retry(self.scope), [])

    def test_quiet_sqlite_aba_connect_never_opens_external_database_and_crash_recovers(self):
        path = self.file('codex/logs_2.sqlite', [])
        outside = self.p.granted / 'outside.sqlite'
        for target, content in ((path, ERASE), (outside, KEEP)):
            connection = sqlite3.connect(target)
            connection.execute('CREATE TABLE logs(thread_id TEXT, payload TEXT)')
            connection.executemany('INSERT INTO logs VALUES(?,?)', [(CHILD, content), (SIBLING, KEEP)])
            connection.commit(); connection.close()
        connect, calls = sqlite3.connect, []
        def aba(database, *args, **kwargs):
            original = path.with_suffix('.original')
            path.rename(original); path.symlink_to(outside)
            try:
                result = connect(database, *args, **kwargs)
                calls.append(str(database))
            finally:
                path.unlink(); original.rename(path)
            return result
        with patch('engine.native_runtime_delete.sqlite3.connect', side_effect=aba):
            self.assertEqual(retry(self.scope), [])
        self.assertTrue(calls and all('.subagent-sqlite-' in item for item in calls))
        connection = connect(outside)
        self.assertEqual(connection.execute('SELECT payload FROM logs WHERE thread_id=?', (CHILD,)).fetchone(), (KEEP,))
        connection.close()
        self.assertNotIn(ERASE.encode(), path.read_bytes())
        # Restore one deleted row and fail after the recovery receipt is fsynced.
        connection = connect(path); connection.execute('INSERT INTO logs VALUES(?,?)', (CHILD, ERASE)); connection.commit(); connection.close()
        replace = os.replace
        def fail(source, target):
            if Path(target) == path:
                raise OSError('Injected publish failure')
            return replace(source, target)
        with patch('engine.native_sqlite_delete.os.replace', side_effect=fail):
            self.assertTrue(retry(self.scope))
        self.assertTrue(list(self.p.chat.glob('tmp/.subagent-sqlite-*.tmp')))
        self.assertEqual(retry(self.scope), [])
        self.assertFalse(list(self.p.chat.glob('tmp/.subagent-sqlite-*.tmp')))
        self.assertNotIn(ERASE.encode(), path.read_bytes())

    def test_claude_native_notifications_queue_and_flattened_index_preserve_parent_and_sibling(self):
        notice = '<task-notification>\n<task-id>' + CHILD + '</task-id>\n<tool-use-id>call_a</tool-use-id>\n<result>' + ERASE + '</result>\n</task-notification>'
        rows = [
            {'type': 'user', 'uuid': 'u', 'message': {'content': 'KEEP_PARENT\n' + ERASE}},
            {'type': 'assistant', 'uuid': 'a', 'message': {'content': [
                {'type': 'tool_use', 'id': 'call_a', 'name': 'Agent', 'input': {'prompt': ERASE}},
                {'type': 'tool_use', 'id': 'call_b', 'name': 'Agent', 'input': {'prompt': KEEP}}]}},
            {'type': 'user', 'uuid': 'r', 'message': {'content': [{'type': 'tool_result', 'tool_use_id': 'call_a', 'content': ERASE}]}, 'toolUseResult': {'agentId': CHILD, 'prompt': ERASE}},
            {'type': 'queue-operation', 'operation': 'enqueue', 'content': notice},
            {'type': 'user', 'uuid': 'n', 'origin': {'kind': 'task-notification'}, 'message': {'content': notice}},
            {'type': 'last-prompt', 'lastPrompt': 'KEEP_PARENT ' + ERASE},
            {'type': 'assistant', 'uuid': 'answer', 'message': {'content': [{'type': 'text', 'text': KEEP}]}},
            {'type': 'user', 'uuid': 'quoted', 'message': {'content': 'A parent quotation: <task-id>' + CHILD + '</task-id>'}},
        ]
        path = self.file('claude/projects/work/parent.jsonl', rows)
        self.assertEqual(retry(self.scope), [])
        text = path.read_text()
        self.assertNotIn(ERASE, text)
        actual = list(map(json.loads, text.splitlines()))
        self.assertEqual(actual[1]['message']['content'], [rows[1]['message']['content'][1]])
        self.assertEqual(actual[-2:], rows[-2:])
        self.assertEqual(actual[5]['lastPrompt'], 'KEEP_PARENT')

    def test_codex_native_call_and_projection_are_selectively_erased(self):
        rows = [{'type': 'session_meta', 'payload': {'id': 'parent'}},
                {'type': 'response_item', 'payload': {'type': 'function_call', 'name': 'spawn_agent', 'call_id': 'c1', 'arguments': json.dumps({'message': ERASE})}},
                {'type': 'response_item', 'payload': {'type': 'function_call_output', 'call_id': 'c1', 'output': json.dumps({'agent_id': CHILD})}},
                {'type': 'response_item', 'payload': {'type': 'message', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': KEEP}]}}]
        path = self.file('codex/sessions/2026/09/28/rollout-parent.jsonl', rows)
        database = self.file('codex/thread_history_1.sqlite', [])
        connection = sqlite3.connect(database)
        connection.execute('CREATE TABLE thread_items(thread_id TEXT,item_id TEXT,item_json TEXT)')
        connection.execute('INSERT INTO thread_items VALUES(?,?,?)', ('parent', 'c1', json.dumps({'type': 'collabAgentToolCall', 'id': 'c1', 'prompt': ERASE})))
        connection.execute('INSERT INTO thread_items VALUES(?,?,?)', ('parent', 'answer', json.dumps({'type': 'agentMessage', 'id': 'answer', 'text': KEEP})))
        connection.commit(); connection.close()
        self.assertEqual(retry(self.scope), [])
        self.assertNotIn(ERASE, path.read_text()); self.assertIn(KEEP, path.read_text())
        self.assertNotIn(ERASE.encode(), database.read_bytes())
        connection = sqlite3.connect(database)
        self.assertIn(KEEP, connection.execute('SELECT item_json FROM thread_items WHERE item_id="answer"').fetchone()[0]); connection.close()

    def test_antigravity_correlated_opaque_parent_database_stays_explicitly_pending(self):
        parent = self.file('provider-antigravity-native/.gemini/antigravity-cli/conversations/parent.db', [])
        parent.write_bytes(b'opaque native protobuf ' + CHILD.encode() + b' ' + KEEP.encode())
        own = self.file('provider-antigravity-native/.gemini/antigravity-cli/conversations/' + CHILD + '.db', [])
        own.write_bytes(ERASE.encode())
        pending = retry(self.scope)
        self.assertFalse(own.exists())
        self.assertEqual(len(pending), 1)
        self.assertIn('protobuf', pending[0]['reason'])
        self.assertIn(KEEP.encode(), parent.read_bytes())

    def test_sqlite_source_and_recovery_fifo_are_rejected_without_blocking(self):
        target = self.p.chat / 'source.sqlite'
        os.mkfifo(target)
        script = 'import sys\nfrom pathlib import Path\nfrom engine.native_sqlite_delete import read_private\ntry: read_private(Path(sys.argv[1]))\nexcept ValueError: print("rejected")\n'
        process = subprocess.run([sys.executable, '-c', script, str(target)], capture_output=True, text=True, timeout=3)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(process.stdout.strip(), 'rejected')

    def test_crash_after_wal_removal_blocks_launch_until_recovery_publishes_clean_snapshot(self):
        origin = self.p.granted / 'wal-source.sqlite'
        writer = sqlite3.connect(origin)
        writer.execute('PRAGMA journal_mode=WAL')
        writer.execute('CREATE TABLE logs(thread_id TEXT,payload TEXT)')
        writer.executemany('INSERT INTO logs VALUES(?,?)', [(CHILD, ERASE), (SIBLING, KEEP)])
        writer.commit()
        target = self.file('codex/logs_2.sqlite', [])
        target.write_bytes(origin.read_bytes())
        wal = Path(str(target) + '-wal'); wal.write_bytes(Path(str(origin) + '-wal').read_bytes())
        writer.close()
        replace = os.replace
        def fail(source, destination):
            if Path(destination) == target:
                raise OSError('Publish interrupted after WAL unlink')
            return replace(source, destination)
        entered = False
        with patch('engine.native_sqlite_delete.os.replace', side_effect=fail):
            self.assertTrue(retry(self.scope))
            self.assertFalse(wal.exists())
            with self.assertRaises(EngineError):
                with chat_isolation(self.scope):
                    entered = True
        self.assertFalse(entered)
        with chat_isolation(self.scope):
            connection = sqlite3.connect(target)
            self.assertEqual(connection.execute('SELECT * FROM logs').fetchall(), [(SIBLING, KEEP)])
            self.assertEqual(connection.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
            connection.close()
        self.assertFalse(list(self.p.chat.glob('tmp/.subagent-sqlite-*.tmp')))

if __name__ == '__main__':
    unittest.main()
