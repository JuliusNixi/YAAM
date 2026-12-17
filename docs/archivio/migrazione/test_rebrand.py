"""Offline migration regressions on synthetic, isolated data."""
from contextlib import closing
import importlib.util
import hashlib
import io
import json
from pathlib import Path
import signal
import sqlite3
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile
import zlib

spec = importlib.util.spec_from_file_location('brand_migration', Path(__file__).parents[1] / 'scripts/rebrand.py')
brand = importlib.util.module_from_spec(spec)
spec.loader.exec_module(brand)
OLD = brand.OLD


class RebrandTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'installation'
        self.root.mkdir()

    def test_contents_names_utf16_permissions_and_external_symlink(self):
        folder = self.root / (OLD + '-data')
        folder.mkdir()
        data = folder / (OLD.lower() + '.json')
        data.write_text(json.dumps({'brand': OLD, OLD + 'Compactions': [{'message': OLD.lower()}]}))
        script = folder / 'run.sh'
        script.write_text('#!/bin/sh\necho ' + OLD + '\n')
        script.chmod(0o755)
        (folder / 'wide.txt').write_bytes(OLD.encode('utf-16'))
        outside = Path(self.temp.name) / 'outside.txt'
        outside.write_text(OLD)
        (folder / 'outside').symlink_to(outside)
        (folder / 'reference').symlink_to('/original/' + OLD + '/file')
        brand.migrate_tree(self.root)
        result = self.root / 'YAAM-data'
        self.assertEqual(json.loads((result / 'yaam.json').read_text()), {'brand': 'YAAM', 'YAAMCompactions': [{'message': 'yaam'}]})
        self.assertEqual((result / 'run.sh').stat().st_mode & 0o777, 0o755)
        self.assertEqual((result / 'wide.txt').read_bytes().decode('utf-16'), 'YAAM')
        self.assertEqual(outside.read_text(), OLD)
        self.assertEqual(str((result / 'reference').readlink()), '/original/YAAM/file')
        self.assertEqual(brand.migrate_tree(self.root).get('files', 0), 0)

    def test_collision_is_rejected_before_writing(self):
        (self.root / (OLD + '.txt')).write_text(OLD)
        (self.root / 'YAAM.txt').write_text('existing')
        with self.assertRaisesRegex(RuntimeError, 'collision'):
            brand.migrate_tree(self.root)
        self.assertEqual((self.root / (OLD + '.txt')).read_text(), OLD)
        self.assertEqual((self.root / 'YAAM.txt').read_text(), 'existing')

    def test_database_wal_and_fts_keep_records_and_integrity(self):
        path = self.root / 'history.sqlite'
        db = sqlite3.connect(path)
        db.executescript('PRAGMA journal_mode=WAL; CREATE TABLE chats(id TEXT PRIMARY KEY, body TEXT, n INTEGER, picture BLOB); CREATE VIRTUAL TABLE search USING fts5(body,content=chats,content_rowid=rowid);')
        db.execute('INSERT INTO chats VALUES(?,?,?,?)', ('chat-fixed', OLD + '/message', 3, b'\x01\x00\x02'))
        db.execute("INSERT INTO search(search) VALUES('rebuild')")
        db.commit()
        # Keep the WAL by suppressing the checkpoint on this final close.
        db.close()
        brand.migrate_tree(self.root)
        with closing(sqlite3.connect(path)) as migrated:
            self.assertEqual(migrated.execute('SELECT * FROM chats').fetchall(), [('chat-fixed', 'YAAM/message', 3, b'\x01\x00\x02')])
            self.assertEqual(migrated.execute('PRAGMA integrity_check').fetchone(), ('ok',))
            self.assertEqual(migrated.execute("SELECT count(*) FROM search WHERE search MATCH 'YAAM'").fetchone(), (1,))
        self.assertNotIn(OLD.encode(), path.read_bytes())

    def test_database_preserves_ciphertext_inside_structured_rows(self):
        path = self.root / 'native.sqlite'
        with closing(sqlite3.connect(path)) as db, db:
            db.execute('CREATE TABLE history(payload TEXT, encrypted_content TEXT)')
            db.execute('INSERT INTO history VALUES(?,?)', (json.dumps({'text': OLD, 'encrypted_content': OLD}), OLD))
        brand.migrate_tree(self.root)
        with closing(sqlite3.connect(path)) as db, db:
            payload, encrypted = db.execute('SELECT * FROM history').fetchone()
        self.assertEqual(json.loads(payload), {'text': 'YAAM', 'encrypted_content': OLD})
        self.assertEqual(encrypted, OLD)

    def test_archives_rename_entries_and_recompute_checksums(self):
        path = self.root / 'document.zip'
        with zipfile.ZipFile(path, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(OLD + '/notes.xml', '<name>' + OLD + '</name>')
            archive.writestr('pixels.bin', b'\x00\x01\x02')
        brand.migrate_tree(self.root)
        with zipfile.ZipFile(path) as archive:
            self.assertIsNone(archive.testzip())
            self.assertEqual(archive.read('YAAM/notes.xml'), b'<name>YAAM</name>')
            self.assertEqual(archive.read('pixels.bin'), b'\x00\x01\x02')

    def test_binary_pixel_matches_are_not_text(self):
        def chunk(kind, value):
            return struct.pack('>I', len(value)) + kind + value + struct.pack('>I', zlib.crc32(kind + value))
        data = b'\x89PNG\r\n\x1a\n' + chunk(b'tEXt', b'Title\0' + OLD.encode()) + chunk(b'IDAT', OLD.encode()) + chunk(b'IEND', b'')
        result = brand.migrate_png(data)
        self.assertIn(b'Title\0YAAM', result)
        self.assertIn(chunk(b'IDAT', OLD.encode()), result)

    def test_generated_bytecode_is_invalidated(self):
        path = self.root / 'compiled.pyc'
        path.write_bytes(b'\0' + OLD.encode())
        report = brand.migrate_tree(self.root)
        self.assertFalse(path.exists())
        self.assertEqual(report['regenerated_caches'], 1)

    def test_source_maps_and_encoded_payloads_preserve_opaque_bytes(self):
        value = {'sources': [OLD + '/app.js'], 'mappings': OLD,
                 'encrypted_content': OLD, 'image': 'data:image/png;base64,' + OLD}
        result = json.loads(brand.structured_replacement(json.dumps(value).encode(), 'app.js.map'))
        self.assertEqual(result['sources'], ['YAAM/app.js'])
        for key in ('mappings', 'encrypted_content', 'image'):
            self.assertEqual(result[key], value[key])
        self.assertEqual(brand.replace('getArtilleryAmmo'), 'getArtilleryAmmo')
        html = '<p>' + OLD + '</p><audio src="data:audio/wav;base64,' + OLD + '"></audio>'
        self.assertEqual(brand.replace(html), '<p>YAAM</p><audio src="data:audio/wav;base64,' + OLD + '"></audio>')

    def test_json_key_collision_preserves_original(self):
        path = self.root / 'settings.json'
        data = json.dumps({OLD: 1, 'YAAM': 2})
        path.write_text(data)
        with self.assertRaisesRegex(RuntimeError, 'JSON key collision'):
            brand.migrate_tree(self.root)
        self.assertEqual(path.read_text(), data)

    def test_contentless_fts_is_rebuilt_from_stored_chunks(self):
        path = self.root / 'memory.sqlite'
        with closing(sqlite3.connect(path)) as db, db:
            db.executescript("CREATE TABLE chunks(rowid INTEGER PRIMARY KEY,text TEXT); CREATE VIRTUAL TABLE chunks_fts USING fts5(text,content='');")
            db.execute('INSERT INTO chunks VALUES(?,?)', (1, OLD))
            db.execute('INSERT INTO chunks_fts(rowid,text) VALUES(?,?)', (1, OLD))
        brand.migrate_tree(self.root)
        with closing(sqlite3.connect(path)) as db, db:
            self.assertEqual(db.execute("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH 'YAAM'").fetchall(), [(1,)])

    def test_unsupported_binary_fails_explicitly(self):
        path = self.root / 'unknown.bin'
        path.write_bytes(b'\0' + OLD.encode())
        with self.assertRaisesRegex(RuntimeError, 'Unsupported binary'):
            brand.migrate_tree(self.root)
        self.assertEqual(path.read_bytes(), b'\0' + OLD.encode())

    def test_cli_refuses_live_installation_before_backup(self):
        backup = Path(self.temp.name) / 'backup'
        with patch.object(brand, 'active_processes', return_value=[4321]), patch.object(brand, 'process_executable', return_value='/app/Electron'), patch('sys.argv', ['rebrand.py', '--root', str(self.root), '--apply', '--backup', str(backup)]):
            with self.assertRaises(SystemExit):
                brand.main()
        self.assertFalse(backup.exists())

    def test_notification_helper_requires_exact_executable_from_this_installation(self):
        for name in (OLD, brand.NEW):
            executable = self.root / 'node_modules' / ('.' + name.lower()) / (name + ' Notifications.app') / 'Contents/MacOS' / (name + 'Notifications')
            with patch.object(brand, 'process_executable', return_value=str(executable)):
                self.assertTrue(brand.is_notification_helper(self.root, 4321))
            for unrelated in (str(executable) + ' --argument', '/another' + str(executable), '/bin/sh ' + str(executable), ''):
                with patch.object(brand, 'process_executable', return_value=unrelated):
                    self.assertFalse(brand.is_notification_helper(self.root, 4321))

    def test_leftover_notification_helper_is_stopped_and_exit_is_observed(self):
        with patch.object(brand, 'active_processes', side_effect=[[4321], [4321], []]), patch.object(brand, 'is_notification_helper', return_value=True), patch.object(brand.os, 'kill') as kill, patch.object(brand.time, 'sleep'):
            brand.prepare_processes(self.root, stop_notification_helper=True)
        kill.assert_called_once_with(4321, signal.SIGTERM)

    def test_live_app_prevents_helper_termination_and_backup(self):
        backup = Path(self.temp.name) / 'backup'
        args = ['rebrand.py', '--root', str(self.root), '--apply', '--stop-notification-helper', '--backup', str(backup)]
        with patch.object(brand, 'active_processes', return_value=[4321, 4322]), patch.object(brand, 'is_notification_helper', side_effect=lambda root, pid: pid == 4321), patch.object(brand, 'process_executable', return_value='/app/Electron'), patch.object(brand.os, 'kill') as kill, patch.object(sys, 'argv', args):
            with self.assertRaises(SystemExit):
                brand.main()
        kill.assert_not_called()
        self.assertFalse(backup.exists())

    def test_notification_helper_that_does_not_exit_still_blocks_migration(self):
        with patch.object(brand, 'active_processes', return_value=[4321]), patch.object(brand, 'is_notification_helper', return_value=True), patch.object(brand, 'process_executable', return_value='/app/Notifications'), patch.object(brand.os, 'kill') as kill:
            with self.assertRaisesRegex(RuntimeError, '4321.*\\n.*Notifications'):
                brand.prepare_processes(self.root, stop_notification_helper=True, timeout=0)
        kill.assert_called_once_with(4321, signal.SIGTERM)

    def test_helper_exiting_before_signal_is_harmless(self):
        with patch.object(brand, 'active_processes', side_effect=[[4321], []]), patch.object(brand, 'is_notification_helper', return_value=True), patch.object(brand.os, 'kill', side_effect=ProcessLookupError):
            brand.prepare_processes(self.root, stop_notification_helper=True)

    def test_pid_reused_for_another_executable_is_not_signalled(self):
        with patch.object(brand, 'active_processes', return_value=[4321]), patch.object(brand, 'is_notification_helper', side_effect=[True, False]), patch.object(brand, 'process_executable', return_value='/app/Electron'), patch.object(brand.os, 'kill') as kill:
            with self.assertRaisesRegex(RuntimeError, 'Electron'):
                brand.prepare_processes(self.root, stop_notification_helper=True)
        kill.assert_not_called()

    def test_signal_failure_is_reported(self):
        with patch.object(brand, 'active_processes', return_value=[4321]), patch.object(brand, 'is_notification_helper', return_value=True), patch.object(brand.os, 'kill', side_effect=PermissionError('denied')):
            with self.assertRaisesRegex(RuntimeError, 'Cannot stop notification helper 4321'):
                brand.prepare_processes(self.root, stop_notification_helper=True)

    def test_check_mode_never_stops_processes_even_with_stop_flag(self):
        args = ['rebrand.py', '--root', str(self.root), '--check', '--stop-notification-helper']
        with patch.object(brand, 'active_processes', return_value=[4321]), patch.object(brand.os, 'kill') as kill, patch.object(sys, 'argv', args):
            brand.main()
        kill.assert_not_called()

    def test_app_reopened_during_collision_check_blocks_backup(self):
        backup = Path(self.temp.name) / 'backup'
        args = ['rebrand.py', '--root', str(self.root), '--apply', '--stop-notification-helper', '--backup', str(backup)]
        with patch.object(brand, 'active_processes', side_effect=[[], [4321]]), patch.object(brand, 'process_executable', return_value='/app/Electron'), patch.object(brand.os, 'kill') as kill, patch.object(sys, 'argv', args):
            with self.assertRaises(SystemExit):
                brand.main()
        kill.assert_not_called()
        self.assertFalse(backup.exists())

    @unittest.skipUnless(sys.platform == 'darwin', 'macOS helper executable detection')
    def test_cli_migrates_after_stopping_real_isolated_helper_process(self):
        installation = self.root / OLD
        executable = installation / 'node_modules' / ('.' + OLD.lower()) / (OLD + ' Notifications.app') / 'Contents/MacOS' / (OLD + 'Notifications')
        executable.parent.mkdir(parents=True)
        # A harmless native process at the expected path exercises real ps,
        # signalling and waiting without starting or touching the actual app.
        subprocess.run(['cc', '-x', 'c', '-o', str(executable), '-'],
                       input='#include <unistd.h>\nint main(void) { sleep(30); return 0; }\n',
                       text=True, capture_output=True, check=True, timeout=30)
        (installation / 'title.txt').write_text(OLD)
        backup = Path(self.temp.name) / 'backup'
        process = subprocess.Popen([str(executable), '30'])
        try:
            self.assertIn(process.pid, brand.active_processes(installation))
            result = subprocess.run([sys.executable, brand.__file__, '--root', str(installation), '--apply', '--stop-notification-helper', '--backup', str(backup)], capture_output=True, text=True, timeout=20)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(process.wait(timeout=5), -signal.SIGTERM)
            self.assertIn(f'PID {process.pid}', result.stdout)
            self.assertTrue(json.loads((backup / 'report.json').read_text())['complete'])
            self.assertFalse(installation.exists())
            self.assertEqual((self.root / 'YAAM/title.txt').read_text(), 'YAAM')
            self.assertEqual((backup / '0/title.txt').read_text(), OLD)
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=5)

    def test_failed_conversion_restores_originals_and_retains_backup(self):
        (self.root / 'a.txt').write_text(OLD)
        (self.root / 'z.bin').write_bytes(b'\0' + OLD.encode())
        backup = Path(self.temp.name) / 'backup'
        with self.assertRaisesRegex(RuntimeError, 'Unsupported binary'):
            brand.apply_with_backup([self.root], backup)
        self.assertEqual((self.root / 'a.txt').read_text(), OLD)
        self.assertEqual((backup / '0/a.txt').read_text(), OLD)
        self.assertEqual((backup / 'failed-0/a.txt').read_text(), 'YAAM')
        report = json.loads((backup / 'report.json').read_text())
        self.assertFalse(report['complete'])
        self.assertEqual(report['restored'], [str(self.root)])

    def test_success_renames_installation_and_preserves_backup(self):
        installation = self.root / OLD
        installation.mkdir()
        (installation / 'title.txt').write_text(OLD)
        (installation / 'link').symlink_to(installation / 'title.txt')
        backup = Path(self.temp.name) / 'backup'
        report = brand.apply_with_backup([installation], backup)
        self.assertTrue(report['complete'])
        self.assertFalse(installation.exists())
        self.assertEqual((self.root / 'YAAM/title.txt').read_text(), 'YAAM')
        self.assertEqual((self.root / 'YAAM/link').read_text(), 'YAAM')
        self.assertFalse((self.root / 'YAAM/link').readlink().is_absolute())
        self.assertEqual((backup / '0/title.txt').read_text(), OLD)

    def test_quote_hashes_keep_exact_partial_selections_and_do_not_repair_invalid_refs(self):
        chats = self.root / (OLD + '-data') / 'chats'
        source = {'id': 'chat-source', 'messages': [{'id': 'm1', 'role': 'assistant', 'content': '🙂' + OLD + '!'}]}
        excerpt = OLD[-2:]
        digest = 'sha256:' + hashlib.sha256(excerpt.encode('utf-16-le')).hexdigest()
        ref = {'version': 1, 'chatId': 'chat-source', 'messageId': 'm1', 'field': 'content',
               'parts': [{'start': 4, 'end': 6}], 'digest': digest}
        invalid = {**ref, 'digest': 'sha256:' + '0' * 64}
        recipient = {'id': 'chat-target', 'messages': [{'id': 'm2', 'role': 'user', 'content': 'Use this', 'quotes': [ref, invalid]}]}
        for chat in (source, recipient):
            p = chats / chat['id'] / (chat['id'] + '.json'); p.parent.mkdir(parents=True)
            p.write_text(json.dumps(chat))
        report = brand.migrate_tree(self.root)
        self.assertEqual(report['quote_digests'], 1)
        result = json.loads((self.root / 'YAAM-data/chats/chat-target/chat-target.json').read_text())
        quotes = result['messages'][0]['quotes']
        expected = 'sha256:' + hashlib.sha256('AM'.encode('utf-16-le')).hexdigest()
        self.assertEqual(quotes[0]['digest'], expected)
        self.assertEqual(quotes[0]['parts'], ref['parts'])
        self.assertEqual(quotes[1]['digest'], invalid['digest'])


if __name__ == '__main__':
    unittest.main()
