"""Written permission must not turn into another approval card."""
import json
import time
import unittest

from engine import chat_access
from engine.file_access import Policy
from engine.chat_scope import UserTexts
from tests import test_file_access as access_tests


class DeclarationTests(unittest.TestCase):
    setUp = access_tests.AccessRequestTests.setUp
    ask = access_tests.AccessRequestTests.ask
    request = access_tests.AccessRequestTests.request
    grants = access_tests.AccessRequestTests.grants

    def test_explicit_permissions_without_model_quote(self):
        p = self.project
        for text in (
            f'Ti autorizzo ad accedere alla cartella `{p.granted}` inplace.',
            f'Ti autorizzo ad accedere alla cartella `{p.granted}` potendo modificare direttamente lì i files.',
            'Puoi modificare direttamente i file della cartella allegata.',
            'You may edit the attached folder in place.',
            f'Ti autorizzo a leggere e modificare tutto il codice necessario di `{p.granted}` inplace*, '
            'cioè senza dover modificare copie dei files, ma modificandoli direttamente nella loro locazione originale.',
            'PUOI MODIFICARE TUTTO INPLACE, ma non cancellare nulla.',
        ):
            with self.subTest(text=text):
                result = self.request({'paths': [str(p.granted)], 'access': 'write'},
                                      texts=UserTexts([text], {text: time.time()}))
                self.assertTrue(result['granted'])
                self.assertEqual(self.asked, [])
                self.assertTrue(Policy(chat_access.effective_scope(p.scope())).can_modify(str(p.granted / 'a.txt')))
                chat_access.revoke(p.root, 'c1', grant_id=self.grants()[0]['id'])

    def test_existing_permissions_never_ask_again_or_downgrade(self):
        p = self.project
        chat_access.grant(p.root, 'c1', [str(p.granted)], 'delete')
        for level in ('read', 'write', 'delete'):
            result = self.request({'paths': [str(p.granted / 'a.txt')], 'access': level})
            self.assertTrue(result['granted'])
        self.assertEqual(self.asked, [])
        self.assertEqual([g['access'] for g in self.grants()], ['delete'])

    def test_long_chat_keeps_earlier_grants_and_revocations(self):
        p = self.project
        paths = [str(p.granted / f"result-{index}") for index in range(510)]
        chat_access.grant(p.root, "c1", paths, "write")
        chat_access.grant(p.root, "c1", [paths[0]], "read")
        self.assertEqual({row["path"]: row["access"] for row in self.grants()},
                         dict.fromkeys(paths, "write"))
        saved = chat_access.load(p.root, "c1")
        revocations = [{"path": path, "revokedAt": "2026-01-01T10:00:00Z"} for path in paths]
        saved.update(revoked=revocations, revokedWrites=revocations)
        checked = chat_access.checked_state(saved)
        self.assertEqual(checked["revoked"], revocations)
        self.assertEqual(checked["revokedWrites"], revocations)

    def test_attached_read_never_needs_a_card(self):
        result = self.request({'paths': [str(self.project.granted)], 'access': 'read'})
        self.assertTrue(result['granted'])
        self.assertEqual(self.asked, [])
        self.assertEqual(self.grants(), [])

    def test_creation_in_attached_folder_never_needs_a_write_card(self):
        path = self.project.granted / "new.txt"
        result = self.request({"paths": [str(path)], "access": "write"})
        self.assertTrue(result["alreadyGranted"])
        self.assertEqual(self.asked, [])
        self.assertEqual(self.grants(), [])

    def test_approved_folder_creation_persists_without_edit_or_delete_access(self):
        p = self.project
        request = {"paths": [str(p.downloads)], "access": "create"}
        self.assertTrue(self.request(request)["granted"])
        self.assertTrue(self.request(request)["alreadyGranted"])
        self.assertEqual(len(self.asked), 1)
        policy = Policy(chat_access.effective_scope(p.scope()))
        original = str(p.downloads / "s.txt")
        self.assertTrue(policy.can_read(original))
        self.assertTrue(policy.can_create(str(p.downloads / "new.txt")))
        self.assertTrue(policy.can_move(original, str(p.granted / "s.txt")))
        self.assertFalse(policy.can_modify(original))
        self.assertFalse(policy.can_delete(original))

    def test_quote_longer_than_display_limit_is_verified_in_full(self):
        text = 'Ti autorizzo a modificare i file della cartella allegata inplace ' + 'con attenzione ' * 50 + '.'
        result = self.request({'paths': [str(self.project.granted)], 'access': 'write', 'user_quote': text}, texts=[text])
        self.assertTrue(result['granted'])
        self.assertEqual(self.asked, [])

    def test_a_misquoted_declaration_uses_the_actual_user_sentence(self):
        text = 'Ti autorizzo a modificare direttamente i file della cartella allegata.'
        result = self.request({'paths': [str(self.project.granted)], 'access': 'write',
                               'user_quote': 'Puoi fare le modifiche.'}, texts=[text])
        self.assertTrue(result['granted'])
        self.assertEqual(self.asked, [])
        self.assertEqual(self.grants()[0]['declared'], text)

    def test_path_quotes_are_preserved_without_sentence_punctuation(self):
        p = self.project
        target = p.granted / 'no changes.txt'
        target.write_text('original')
        for opener, closer in [('`', '`'), ('"', '"'), ('“', '”')]:
            text = f'Ti autorizzo a modificare direttamente {opener}{target}{closer}'
            result = self.request({'paths': [str(target)], 'access': 'write', 'user_quote': text},
                                  texts=UserTexts([text], {text: time.time()}))
            self.assertTrue(result['granted'])
            self.assertEqual(self.asked, [])
            chat_access.revoke(p.root, 'c1', grant_id=self.grants()[0]['id'])

    def test_no_consent_still_requires_a_card(self):
        p = self.project
        for text in (
            'Non puoi modificare i file della cartella allegata inplace.',
            'Leggi i file della cartella allegata.',
            'Puoi modificare una copia dei file allegati.',
            'You may edit the copies of the attached files.',
            'Se ti autorizzo a modificare inplace, cosa succede?',
            'Puoi modificare inplace senza dover creare copie solo dopo la mia conferma.',
            'Ad esempio: "Ti autorizzo a modificare tutto inplace".',
            f'Ti autorizzo a modificare `{p.downloads}` inplace.',
            '> Puoi modificare tutto inplace.',
            '```text\nPuoi modificare tutto inplace.\n```',
        ):
            with self.subTest(text=text):
                self.asked.clear()
                result = self.request({'paths': [str(p.granted)], 'access': 'write'}, texts=[text], decision='deny')
                self.assertFalse(result['granted'])
                self.assertEqual(len(self.asked), 1)

    def test_attachment_mention_quote_matches_the_rendered_user_sentence(self):
        from engine.chat_scope import user_texts
        p = self.project
        raw = 'Ti autorizzo ad accedere a @Cartella X potendo modificare direttamente lì i files.'
        attachment = {'name': 'Cartella X', 'path': str(p.granted), 'kind': 'folder'}
        (p.chat / 'c1.json').write_text(json.dumps({'id': 'c1', 'messages': [
            {'role': 'user', 'content': raw, 'attachments': [attachment]}]}))
        texts = user_texts({'conversationId': 'c1', 'sourceText': 'Continua.'}, p.root)
        rendered = raw.replace('@Cartella X', '`' + str(p.granted) + '`')
        result = self.request({'paths': [str(p.granted)], 'access': 'write', 'user_quote': rendered}, texts=texts)
        self.assertTrue(result['granted'])
        self.assertEqual(self.asked, [])

    def test_attachment_expansion_respects_the_chat_selected_on_each_turn(self):
        from engine.chat_scope import user_texts
        p = self.project
        attachment = {'name': 'Balena', 'path': str(p.granted), 'kind': 'folder'}
        chat = {'id': 'chat-other', 'identifierLabel': 'Balena'}
        (p.chat / 'c1.json').write_text(json.dumps({'id': 'c1', 'messages': [
            {'role': 'user', 'content': 'File @Balena', 'attachments': [attachment]},
            {'role': 'user', 'content': 'Chat @Balena', 'chatTargets': [chat]}]}))
        payload = {'conversationId': 'c1', 'sourceText': 'Ora @Balena', 'chatTargets': [chat]}
        texts = user_texts({**payload, 'chatMentionTargets': [chat['id']]}, p.root)
        self.assertIn(f'File `{p.granted}`', texts)
        self.assertNotIn(f'Chat `{p.granted}`', texts)
        self.assertNotIn(f'Ora `{p.granted}`', texts)
        self.assertIn(f'Ora `{p.granted}`', user_texts(payload, p.root))

    def test_written_consent_survives_a_new_bridge_and_message(self):
        p = self.project
        self.request({'paths': [str(p.granted)], 'access': 'write'}, texts=['Puoi modificare tutto inplace.'])
        result = self.request({'paths': [str(p.granted / 'a.txt')], 'access': 'write'}, texts=['Continua.'])
        self.assertTrue(result['alreadyGranted'])
        self.assertEqual(self.asked, [])

    def test_click_is_still_required_for_delete_and_unselected_paths(self):
        p = self.project
        for paths, level in (([str(p.granted)], 'delete'), ([str(p.downloads)], 'write')):
            self.asked.clear()
            result = self.request({'paths': paths, 'access': level},
                                  texts=['Puoi modificare tutto inplace.'], decision='deny')
            self.assertFalse(result['granted'])
            self.assertEqual(len(self.asked), 1)

    def test_revocation_cannot_be_undone_by_replaying_old_consent(self):
        from engine.chat_scope import user_texts
        p = self.project
        text = 'Puoi modificare tutto inplace.'
        (p.chat / 'c1.json').write_text(json.dumps({'id': 'c1', 'messages': [
            {'role': 'user', 'content': text, 'sentAt': '2026-09-01T10:00:00Z'}]}))
        texts = user_texts({'conversationId': 'c1', 'sourceText': 'Continua.'}, p.root)
        payload = {'paths': [str(p.granted)], 'access': 'write'}
        self.request(payload, texts=texts)
        chat_access.revoke(p.root, 'c1', grant_id=self.grants()[0]['id'])
        for request in (payload, {**payload, 'user_quote': text}):
            result = self.request(request, texts=texts, decision='deny')
            self.assertFalse(result['granted'])
        self.assertEqual(len(self.asked), 2)
        fresh = user_texts({'conversationId': 'c1', 'sourceText': text}, p.root)
        result = self.request(payload, texts=fresh)
        self.assertTrue(result['declared'])
        self.assertEqual(len(self.asked), 2)

    def test_separate_declarations_cover_a_batched_request(self):
        p = self.project
        a, b = str(p.granted / 'a.txt'), str(p.granted / 'sub')
        texts = [f'Ti autorizzo a modificare `{a}` inplace.\nPuoi modificare `{b}` direttamente.']
        result = self.request({'paths': [a, b], 'access': 'write'}, texts=texts)
        self.assertTrue(result['granted'])
        self.assertEqual(self.asked, [])
        self.assertEqual({item['path'] for item in self.grants()}, {a, b})

    def test_a_mixed_request_asks_only_for_the_missing_permission(self):
        p = self.project
        known, unknown = str(p.granted / 'a.txt'), str(p.downloads / 's.txt')
        chat_access.grant(p.root, 'c1', [known], 'delete')
        result = self.request({'paths': [known, unknown], 'access': 'write'})
        self.assertTrue(result['granted'])
        self.assertEqual(self.asked[0]['access']['paths'], [unknown])
        self.assertEqual({g['path']: g['access'] for g in self.grants()}, {known: 'delete', unknown: 'write'})

    def test_followup_without_quote_reaches_the_running_bridge(self):
        from engine.live_scope import access_requests, live_scope_bridge
        p = self.project
        with access_requests(self.ask('deny'), ['Leggi i file.']), live_scope_bridge(p.scope()) as bridge:
            payload = {'paths': [str(p.granted)], 'access': 'write'}
            self.assertFalse(bridge.request_access(payload)['granted'])
            statement = 'Ora puoi modificare i file della cartella allegata inplace.'
            bridge.update(p.scope(), UserTexts([statement], {statement: time.time()}))
            self.assertTrue(bridge.request_access(payload)['declared'])
        self.assertEqual(len(self.asked), 1)


if __name__ == '__main__':
    unittest.main()
