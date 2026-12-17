import json
from pathlib import Path
import tempfile
import unittest

from engine.chat_access import grant, revoke, effective_scope
from engine.chat_message_permissions import validate_delegation
from engine.chat_scope import build_chat_scope
from engine.chat_isolation import path_is_readable
from engine.file_access import Policy
from engine.project_layout import chat_file


class MessagePermissionsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        (self.root / "YAAM-data/.chat-metadata").mkdir(parents=True)
        for identity in ('a', 'b', 'pippo', 'pluto'):
            file = chat_file(self.root, identity)
            file.parent.mkdir(parents=True)
            file.write_text(json.dumps({'id': identity, 'messages': [{'role': 'user', 'content': identity + '-PRIVATE'}]}))
        self.read_file, self.write_file, self.secret = [self.root / name for name in ('read.txt', 'write.txt', 'secret.txt')]
        for file in (self.read_file, self.write_file, self.secret):
            file.write_text('fixture')
        self.contacts = [{'id': 'pippo', 'identifierLabel': 'Pippo'}, {'id': 'pluto', 'identifierLabel': 'Pluto'}]

    def scope(self, identity='a', **extra):
        return build_chat_scope({'conversationId': identity, **extra}, self.root)

    def sender(self):
        grant(self.root, 'a', [str(self.read_file)], 'read')
        grant(self.root, 'a', [str(self.write_file)], 'write')
        return self.scope(sourceText='Usa @Pippo:read e @Pluto:read', chatTargets=self.contacts, chatMentionTargets=['pippo', 'pluto'])

    def mail(self, files=(), permissions=(), **extra):
        ledger = self.root / 'YAAM-data/.chat-metadata/.chat-messages.json'
        prior = json.loads(ledger.read_text())['transfers'] if ledger.exists() else []
        record = dict(id='mail-' + str(len(prior)), sourceId='a', targetId='b', createdAt='2026-01-01T00:00:00Z',
                      status='processing', content='Only the message', attachments=list(files), chatPermissions=list(permissions), **extra)
        ledger.write_text(json.dumps({'version': 1, 'transfers': prior + [record]}))
        return record

    def test_a_selected_files_and_tags_transfer_without_context_inheritance(self):
        files, permissions = validate_delegation(self.sender(), 'Usa @Pippo',
            [{'path': str(self.read_file)}, {'path': str(self.write_file), 'access': 'write'}], contacts=self.contacts)
        self.assertEqual(permissions, [{'chatId': 'pippo', 'access': 'read'}])
        self.mail(files, permissions)
        receiver = self.scope('b')
        policy = Policy(receiver)
        self.assertTrue(policy.can_read(str(self.read_file)))
        self.assertFalse(policy.can_modify(str(self.read_file)))
        self.assertTrue(policy.can_modify(str(self.write_file)))
        self.assertFalse(policy.can_delete(str(self.write_file)))
        self.assertEqual(receiver['read_chat_ids'], ['b', 'pippo'])
        self.assertTrue(path_is_readable(chat_file(self.root, 'pippo'), receiver))
        self.assertFalse(policy.can_read(str(chat_file(self.root, 'a'))))
        self.assertFalse(policy.can_read(str(chat_file(self.root, 'pluto'))))
        self.assertFalse(policy.can_read(str(self.secret)))

    def test_a_denies_file_chat_and_delete_escalation(self):
        scope = self.sender()
        for file, access in ((self.read_file, 'write'), (self.write_file, 'delete'), (self.secret, 'read')):
            with self.subTest(path=file, access=access), self.assertRaises(ValueError):
                validate_delegation(scope, 'Message', [{'path': str(file), 'access': access}])
        for identity in ('b', 'subchat-123'):
            with self.assertRaises(ValueError):
                validate_delegation(scope, 'Message', chat_permissions=[{'chat_id': identity, 'access': 'read'}])
        with self.assertRaises(ValueError):
            validate_delegation(scope, 'Message', [{'path': str(chat_file(self.root, 'a'))}])
        for directory in (self.root, Path('/')):
            with self.subTest(directory=directory), self.assertRaises(ValueError):
                validate_delegation(scope, 'Message', [{'path': str(directory)}])

    def test_project_files_require_the_receivers_own_selection(self):
        for store in ("kb", "codebase"):
            selected = self.root / store / "selected.bin"
            selected.parent.mkdir()
            selected.write_bytes(b"data")
            sender = self.scope("a", input=str(selected))
            self.assertTrue(path_is_readable(selected, sender))
            with self.assertRaises(ValueError):
                validate_delegation(sender, "File", [{"path": str(selected), "access": "read"}])
            self.mail([{"path": str(selected), "realPath": str(selected), "access": "write"}])
            self.assertFalse(path_is_readable(selected, self.scope("b")))
            recipient = self.scope("b", input=str(selected))
            self.assertTrue(path_is_readable(selected, recipient))
            self.assertFalse(Policy(recipient).can_modify(str(selected)))

    def test_b_c_d_receipt_allows_reply_but_never_reads_either_context(self):
        mail = self.mail()
        a, b = self.scope('a'), self.scope('b')
        self.assertEqual(a['read_chat_ids'], ['a'])
        self.assertEqual(b['read_chat_ids'], ['b'])
        self.assertNotIn('a', b['message_chat_ids'])
        with self.assertRaises(ValueError):
            validate_delegation(b, 'Cannot forward a reply capability', chat_permissions=[{'chat_id': 'a'}])
        self.assertEqual(b['reply_requests'], [{'id': mail['id'], 'sourceId': 'a'}])
        for sender, receiver in ((a, 'b'), (b, 'a')):
            self.assertFalse(Policy(sender).can_read(str(chat_file(self.root, receiver))))

    def test_context_access_requires_explicit_delegation_even_for_the_sender_itself(self):
        _, permissions = validate_delegation(self.scope('a'), 'Here is the selected access',
            chat_permissions=[{'chat_id':'a', 'access':'read'}])
        self.mail(permissions=permissions)
        self.assertTrue(Policy(self.scope('b')).can_read(str(chat_file(self.root, 'a'))))

    def test_created_chat_needs_its_users_read_tag_for_its_creator_even_with_mail_grants(self):
        creator = {'id': 'a', 'identifierLabel': 'Mint'}
        (self.root / 'YAAM-data/.chat-metadata/.chat-management.json').write_text(json.dumps({
            'version': 1, 'chats': {'b': {'creatorChatId': 'a', 'createdAt': '2026-01-01'}}, 'folders': {},
        }))
        self.mail(permissions=[{'chatId': 'a', 'access': 'read'}, {'chatId': 'pluto', 'access': 'read'}])
        def tagged(source):
            return self.scope('b', sourceText=source, chatTargets=[creator], chatMentionTargets=['a'])
        untagged = self.scope('b')
        self.assertNotIn('a', untagged['message_chat_ids'])
        self.assertEqual(untagged['read_chat_ids'], ['b', 'pluto'])
        self.assertEqual(untagged['reply_requests'][0]['sourceId'], 'a')
        self.assertFalse(Policy(tagged('Scrivi a @Mint.')).can_read(str(chat_file(self.root, 'a'))))
        readable = tagged('Leggi @Mint.')
        self.assertTrue(Policy(readable).can_read(str(chat_file(self.root, 'a'))))
        revoke(self.root, 'b', chat='a')
        self.assertFalse(Policy(effective_scope(readable)).can_read(str(chat_file(self.root, 'a'))))

    def test_e_reply_delegation_is_symmetric_and_send_only_cannot_become_read(self):
        self.mail(permissions=[{'chatId': 'pippo', 'access': 'message'}])
        b = self.scope('b')
        self.assertIn('pippo', b['message_chat_ids'])
        self.assertNotIn('pippo', b['read_chat_ids'])
        self.assertEqual(validate_delegation(b, '@Pippo', contacts=self.contacts)[1], [{'chatId': 'pippo', 'access': 'message'}])
        with self.assertRaises(ValueError):
            validate_delegation(b, 'Message', chat_permissions=[{'chat_id': 'pippo', 'access': 'read'}])
        grant(self.root, 'b', [str(self.write_file)], 'write')
        files, _ = validate_delegation(self.scope('b'), 'Reply', [{'path': str(self.write_file), 'access': 'write'}])
        ledger = self.root / 'YAAM-data/.chat-metadata/.chat-messages.json'
        data = json.loads(ledger.read_text())
        data['transfers'].append({'id': 'response', 'sourceId': 'b', 'targetId': 'a', 'replyTo': 'mail-0',
            'createdAt': '2026-01-01T00:00:00Z', 'attachments': files, 'requiresReply': False, 'status': 'pending'})
        ledger.write_text(json.dumps(data))
        a = self.scope('a')
        self.assertTrue(Policy(a).can_modify(str(self.write_file)))
        self.assertEqual(a['reply_requests'], [])
        self.assertEqual(a['read_chat_ids'], ['a'])

    def test_live_revocation_repeated_snapshots_and_symlink_retargeting(self):
        files, grants = validate_delegation(self.sender(), '@Pippo', [{'path': str(self.write_file), 'access': 'write'}], contacts=self.contacts)
        self.mail(files, grants)
        scope = self.scope('b')
        for _ in range(5):
            scope = effective_scope(scope)
        self.assertEqual(len(scope['approved']), 1)
        self.assertEqual(scope['read_paths'].count(str(chat_file(self.root, 'pippo'))), 1)
        revoke(self.root, 'b', path=str(self.write_file))
        revoke(self.root, 'b', chat='pippo')
        revoke(self.root, 'b', chat='a')
        current = effective_scope(scope)
        self.assertFalse(Policy(current).can_modify(str(self.write_file)))
        self.assertNotIn('pippo', current['read_chat_ids'])
        self.assertNotIn('a', current['message_chat_ids'])
        self.assertEqual(current['reply_requests'], [])
        self.write_file.unlink()
        self.write_file.symlink_to(self.secret)
        self.assertFalse(Policy(self.scope('b')).can_read(str(self.secret)))

    def test_only_the_selected_artifact_is_available_in_either_direction(self):
        for sender, receiver in [('a', 'b'), ('b', 'a')]:
            artifact = chat_file(self.root, sender).parent / 'output' / 'result.txt'
            artifact.parent.mkdir()
            artifact.write_text('Shared result')
            sibling = artifact.with_name('local.txt')
            sibling.write_text('Local only')
            files, _ = validate_delegation(self.scope(sender), 'Result', [{'path': str(artifact), 'access': 'write'}])
            ledger = self.root / 'YAAM-data/.chat-metadata/.chat-messages.json'
            ledger.write_text(json.dumps({'version': 1, 'transfers': [{
                'sourceId': sender, 'targetId': receiver, 'id': 'result', 'attachments': files,
                'status': 'complete', 'createdAt': '2026-01-01T00:00:00Z'}]}))
            scope = self.scope(receiver)
            self.assertTrue(path_is_readable(artifact, scope))
            self.assertIn({'path': str(artifact), 'access': 'write'}, scope['approved'])
            # The persistent grant cannot override the host boundary: another
            # chat's artifact must be copied into the receiver's own output/tmp.
            self.assertFalse(Policy(scope).can_modify(str(artifact)))
            self.assertFalse(path_is_readable(sibling, scope))
            self.assertFalse(path_is_readable(chat_file(self.root, sender), scope))
            revoke(self.root, receiver, path=str(artifact))
            self.assertFalse(path_is_readable(artifact, self.scope(receiver)))

    def test_mail_ledger_cannot_be_read_or_forged_even_with_broad_approval(self):
        self.mail()
        grant(self.root, 'b', [str(self.root)], 'delete')
        scope = self.scope('b')
        ledger = self.root / 'YAAM-data/.chat-metadata/.chat-messages.json'
        self.assertFalse(Policy(scope).can_read(str(ledger)))
        self.assertFalse(Policy(scope).can_modify(str(ledger)))
        self.assertFalse(Policy(scope).can_delete(str(ledger)))
        self.assertFalse(path_is_readable(ledger, scope))
        from engine.file_access import CASE_INSENSITIVE
        if CASE_INSENSITIVE:
            self.assertFalse(path_is_readable(ledger.with_name('.CHAT-MESSAGES.JSON'), scope))


if __name__ == '__main__':
    unittest.main()
