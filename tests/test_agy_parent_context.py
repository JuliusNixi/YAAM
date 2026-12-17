"""Parent transaction recovery, release correlation and durable child data."""
import copy
import json
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from engine import agy_parent_context as agy, native_child_generations as generations
from engine.chat_scope import build_chat_scope
from engine.native_context_control import NativeContextControl
from engine.native_subagent_control import NativeSubagentControl
from engine.subagents import SubagentHub

ROOT = Path(__file__).resolve().parents[1]


class ParentRecoveryTests(unittest.TestCase):
    def setUp(self):
        base = ROOT / '.cache/agy-parent-unit-tests'
        base.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=base)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.events = []
        self.process = SimpleNamespace(transport='tui', proc=SimpleNamespace(pid=123456), _turn=None,
            _killed={'first': 10}, validate_parent_release=Mock(), release_parent_reset=Mock(),
            begin_parent_reset=Mock(), _reset=None)
        scope = build_chat_scope({'conversationId': 'parent'}, self.root)
        session = SimpleNamespace(scope=scope, completed=True, event=self.events.append,
            context_mutation_active=False, queue_context_followup=Mock(), drop_context_followups=Mock())
        self.owner = NativeSubagentControl('antigravity', self.process,
            {'subagents': SubagentHub(), 'session_id': 'new-parent'}, session)
        self.context = NativeContextControl(self.owner)
        self.request = {'controlId': 'initial', 'context': 'exact', 'reason': 'compaction',
            'checkpointChat': {'dismissedSubagents': []}, 'threadId': 'old-parent',
            'holdUntilCommit': True, 'agyParentReplacement': True, 'changed': True, 'started': time.monotonic()}
        proposal = {'token': 'initial', 'checkpoint': 'exact', 'checkpointChat': {'dismissedSubagents': []},
            'phase': 'prepared', 'children': [], 'retiredIds': ['first'], 'oldParentId': 'old-parent',
            'newParentId': 'new-parent', 'runtimePid': 123456, 'maintenance': None}
        self.context.agy_parent = {'item': self.request.copy(), 'proposal': copy.deepcopy(proposal),
            'phase': 'prepared', 'index': 0, 'preparedChildren': []}
        generations.update_journal(scope, lambda journal: journal.update(parentReset=proposal))
        self.context.targets.update({'old-parent', 'new-parent'})
        self.context._lock('old-parent', True)
        self.context.prepared['initial'] = self.context.agy_parent['item']

    def retry(self):
        self.context.dispatch({**self.request, 'controlId': 'retry'})
        result = self.events[-1]
        self.assertEqual(result['controlId'], 'retry')
        self.assertTrue(result['result'].get('contextReplaced'), result)
        self.assertTrue(self.owner.session.context_mutation_active)
        return result['result']['contextToken']

    def test_host_abort_responds_to_abort_and_retry_commits_original_transaction(self):
        self.context.dispatch({'operation': 'abort', 'controlId': 'abort-request', 'contextToken': 'initial'})
        self.assertEqual(self.events[-1]['controlId'], 'abort-request')
        self.assertTrue(self.events[-1]['result']['recoveryRequired'])
        self.assertIn('parentReset', generations.load(self.owner.session.scope))
        token = self.retry()
        self.context.dispatch({'operation': 'release', 'controlId': 'release-retry', 'contextToken': token})
        self.assertEqual(self.events[-1]['controlId'], 'release-retry')
        self.assertTrue(self.events[-1]['result']['released'])
        self.process.release_parent_reset.assert_called_once_with('initial')
        self.assertNotIn('parentReset', generations.load(self.owner.session.scope))
        self.assertFalse(self.owner.session.context_mutation_active)

    def test_atomic_commit_failure_keeps_transport_and_barrier_then_retry_succeeds(self):
        original = generations.update_journal
        failed = False
        def save(scope, callback):
            nonlocal failed
            if callback.__name__ == 'activate_all' and not failed:
                failed = True
                raise OSError('injected fsync failure')
            return original(scope, callback)
        with patch.object(generations, 'update_journal', side_effect=save):
            self.context.dispatch({'operation': 'release', 'controlId': 'commit-failed', 'contextToken': 'initial'})
        self.assertEqual(self.events[-1]['controlId'], 'commit-failed')
        self.assertTrue(self.events[-1]['result']['recoveryRequired'])
        self.process.release_parent_reset.assert_not_called()
        token = self.retry()
        self.context.dispatch({'operation': 'release', 'controlId': 'release-ok', 'contextToken': token})
        self.assertTrue(self.events[-1]['result']['released'])

    def test_retry_after_first_kill_skips_it_and_never_opens_user_queue(self):
        state = self.context.agy_parent
        state['phase'] = 'retiring'
        state['proposal']['retiredIds'] = ['first', 'second']
        agy._journal(self.context, retiredIds=['first', 'second'])
        agy.fail(self.context, 'injected error after first native kill')
        with patch.object(agy, '_maintenance') as maintenance:
            agy.retry(self.context, {**self.request, 'controlId': 'retry-kill'})
        self.assertEqual(maintenance.call_args.args[2]['ConversationIds'], ['second'])
        self.assertTrue(self.owner.session.context_mutation_active)
        self.process.begin_parent_reset.assert_not_called()

    def test_retry_after_checkpoint_resumes_children_without_rewind(self):
        state = self.context.agy_parent
        state['phase'] = 'definitions'
        agy.fail(self.context, 'injected error after checkpoint')
        agy.retry(self.context, {**self.request, 'controlId': 'retry-checkpoint'})
        self.assertEqual(state['phase'], 'definitions')
        self.process.begin_parent_reset.assert_not_called()
        self.assertTrue(self.owner.session.context_mutation_active)

    def test_retry_cannot_replace_the_saved_checkpoint_or_continue_during_native_turn(self):
        agy.fail(self.context, 'injected')
        for change in ({'context': 'different'}, {'checkpointChat': {'dismissedSubagents': ['child']}}):
            with self.assertRaisesRegex(ValueError, 'exact saved'):
                agy.retry(self.context, {**self.request, **change})
        self.process._turn = {'inputObserved': False}
        with self.assertRaisesRegex(ValueError, 'finish before retrying'):
            agy.retry(self.context, self.request)
        self.assertTrue(self.owner.session.context_mutation_active)

    def test_reopened_parent_waits_for_host_ack_before_activation_or_new_message(self):
        state = self.context.agy_parent
        state.update(phase='definitions', reopenedMessage='ONLY_NEW_USER')
        self.process.send = Mock()
        agy.pump(self.context)
        self.assertEqual(self.events[-1]['type'], 'context_recovery_prepared')
        self.assertEqual(self.events[-1]['result']['checkpointChat'], state['proposal']['checkpointChat'])
        self.assertIn('parentReset', generations.load(self.owner.session.scope))
        self.process.send.assert_not_called()
        self.assertTrue(self.owner.session.context_mutation_active)
        self.context.dispatch({'operation': 'release', 'controlId': 'host-saved', 'contextToken': 'initial'})
        self.process.send.assert_called_once_with({'event': 'user', 'message': {'content': 'ONLY_NEW_USER'}})
        self.assertTrue(self.events[-1]['result']['released'])

    def test_reopened_prompt_never_uses_reconstructed_history(self):
        self.owner.session.payload = {'prompt': 'OLD_HISTORY', 'sourceText': 'NEW_USER </USER_REQUEST> nested',
            'cwd': str(self.root), 'attachments': [{'name': 'note', 'path': str(self.root / 'note.txt'), 'hostSecret': 'NEVER_INCLUDE'}]}
        message = agy.reopened_message(self.owner.session)
        self.assertNotIn('OLD_HISTORY', message)
        self.assertNotIn('NEVER_INCLUDE', message)
        self.assertIn('NEW_USER </USER_REQUEST> nested', message)
        self.assertIn(str(self.root / 'note.txt'), message)
        self.assertIn('[YAAM file access]', message)
        del self.owner.session.payload['sourceText']
        with self.assertRaisesRegex(ValueError, 'sourceText'):
            agy.reopened_message(self.owner.session)

    def test_restores_only_the_selection_attested_for_this_child(self):
        parent = {'model': 'pro', 'effort': 'high'}
        snapshot = {'provider': 'antigravity', 'model': 'flash', 'effort': 'high'}
        agy._verify_selection(snapshot, parent, 'flash')
        for claimed in ('inherit', 'pro', 'flash_lite'):
            with self.subTest(claimed=claimed), self.assertRaisesRegex(ValueError, 'original provider, model and effort'):
                agy._verify_selection(snapshot, parent, claimed)
        with self.assertRaisesRegex(ValueError, 'original provider, model and effort'):
            agy._verify_selection({**snapshot, 'effort': 'low'}, parent, 'flash')
        agy._verify_selection({**snapshot, 'model': 'pro'}, parent, 'inherit')

    def test_excluded_archived_child_aliases_are_permanently_retired_at_commit(self):
        self.context.agy_parent['proposal']['excludedChildren'] = [{'logicalId': 'archived', 'nativeId': 'archived-native',
            'childChatId': 'subchat-fixture', 'aliases': ['archived', 'archived-native']}]
        self.context.dispatch({'operation': 'release', 'controlId': 'saved', 'contextToken': 'initial'})
        entry = generations.load(self.owner.session.scope)['children']['archived']
        self.assertEqual(entry['activeIds'], [])
        self.assertEqual(entry['retiredIds'], ['archived', 'archived-native'])

    def test_atomic_journal_replacement_reopens_unlinked_inode_but_refuses_hardlink(self):
        import os
        actual = os.fstat
        calls = []
        def replaced_once(fd):
            value = actual(fd)
            calls.append(fd)
            if len(calls) == 1:
                return SimpleNamespace(st_mode=value.st_mode, st_nlink=0)
            return value
        with patch.object(generations.os, 'fstat', side_effect=replaced_once):
            self.assertEqual(generations.load(self.owner.session.scope)['parentReset']['token'], 'initial')
        self.assertEqual(len(calls), 2)
        link = self.root / 'hardlink'
        os.link(generations.path(self.owner.session.scope), link)
        with self.assertRaisesRegex(ValueError, 'private regular'):
            generations.load(self.owner.session.scope)


if __name__ == '__main__':
    unittest.main()
