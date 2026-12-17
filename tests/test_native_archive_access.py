"""Native child copies remain revoked inside an already-running parent's home."""
import json
from pathlib import Path
import shlex
import subprocess
import sys
import unittest

from engine.chat_isolation import path_is_readable
from engine.file_access import Policy, canonical
from engine.file_access_hook import Call, decide
from engine.live_scope import read_selected_path
from tests.test_file_access import Project

CHILD = "11111111-1111-4111-8111-111111111111"
SIBLING = "22222222-2222-4222-8222-222222222222"
RETIRED = "33333333-3333-4333-8333-333333333333"
NATIVE_PARENT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
SENTINEL = "ARCHIVED_NATIVE_TRANSCRIPT_SENTINEL"


class NativeArchiveAccessTests(unittest.TestCase):
    def setUp(self):
        self.project = Project(self)
        self.p = self.project
        self.scope = self.p.scope(approved=[{"path": str(self.p.root), "access": "delete"}])
        self.parent = {"id": "c1", "messages": [{"role": "assistant", "subagents": [
            {"id": CHILD, "status": "completed"}, {"id": SIBLING, "status": "running"}]}]}
        self.save_parent()

    def save_parent(self):
        (self.p.chat / "c1.json").write_text(json.dumps(self.parent))

    def archive(self):
        self.parent["dismissedSubagents"] = [CHILD]
        self.save_parent()

    def file(self, relative, text=SENTINEL):
        path = self.p.chat / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def agy(self, identity=CHILD):
        return self.file(f"tmp/provider-outer/provider-antigravity-fixture/.gemini/antigravity-cli/brain/{identity}"
                         "/.system_generated/logs/transcript_full.jsonl")

    def test_live_revocation_reproduces_antigravity_leak_without_erasing_provider_files(self):
        target, sibling = self.agy(), self.agy(SIBLING)
        policy = Policy(self.scope)
        self.assertTrue(policy.can_read(canonical(target)))
        self.assertIn(SENTINEL, str(read_selected_path(self.scope, str(target))))
        self.archive()
        for method in (policy.can_read, policy.can_modify, policy.can_delete, policy.can_create):
            self.assertFalse(method(canonical(target)))
        self.assertFalse(path_is_readable(target, self.scope))
        with self.assertRaises(ValueError):
            read_selected_path(self.scope, str(target))
        self.assertTrue(policy.can_read(canonical(sibling)))
        self.assertTrue(path_is_readable(sibling, self.scope))
        self.assertEqual(target.read_text(), SENTINEL, "access revocation does not pretend to erase a live CLI log")
        link = self.p.chat / "output/native-log-link"
        link.symlink_to(target)
        self.assertFalse(policy.can_read(canonical(link)))
        self.assertFalse(path_is_readable(link, self.scope))
        root_alias = self.p.home / "project-alias"
        root_alias.symlink_to(self.p.root)
        aliased_scope = {**self.scope, "root": str(root_alias)}
        self.assertFalse(Policy(aliased_scope).can_read(canonical(target)))
        self.assertFalse(path_is_readable(target, aliased_scope))

    def test_native_layouts_and_saved_homes_are_matched_by_exact_child_identity(self):
        paths = [
            f"claude/projects/work/parent/subagents/agent-{CHILD}.jsonl",
            f"claude/projects/work/parent/subagents/agent-{CHILD}.meta.json",
            f"provider-qwen-test/runtime/projects/work/subagents/parent/agent-{CHILD}.jsonl",
            f"grok/sessions/work/{CHILD}/chat_history.jsonl",
            f"grok/sessions/work/parent/subagents/{CHILD}/output.json",
            f"codex/sessions/2026/09/28/rollout-2026-09-28T00-00-00-{CHILD}.jsonl",
            f"codex/archived_sessions/rollout-{CHILD}.jsonl",
            f"claude-tmp/tasks/{CHILD}.output",
        ]
        self.archive()
        for home in ("tmp/provider-live", "tmp/native-provider-saved"):
            for relative in paths:
                target = self.file(home + "/" + relative)
                sibling = self.file(home + "/" + relative.replace(CHILD, SIBLING), "SIBLING")
                with self.subTest(path=relative, home=home):
                    self.assertFalse(Policy(self.scope).can_read(canonical(target)))
                    self.assertFalse(path_is_readable(target, self.scope))
                    self.assertTrue(Policy(self.scope).can_read(canonical(sibling)))
        # Saved provider homes contain the selected provider directly.
        direct = self.file(f"tmp/native-provider-direct/sessions/work/{CHILD}/summary.json")
        self.assertFalse(Policy(self.scope).can_read(canonical(direct)))

    def test_generation_aliases_and_deletion_tombstones_survive_parent_reopening(self):
        self.parent["messages"][0]["subagents"][0]["id"] = "logical-child"
        self.parent["dismissedSubagents"] = ["logical-child"]
        self.save_parent()
        entry = {"logicalId": "logical-child", "provider": "antigravity", "childChatId": "subchat-child",
                 "activeNativeId": CHILD, "activeIds": [CHILD], "retiredIds": [RETIRED], "phase": "active", "generation": 2}
        journal = {"version": 1, "parentChatId": "c1", "children": {"logical-child": entry}}
        path = self.p.chat / "native-child-generations.json"
        path.write_text(json.dumps(journal))
        for identity in (CHILD, RETIRED):
            self.assertFalse(Policy(self.scope).can_read(canonical(self.agy(identity))))
        self.parent.update(messages=[], dismissedSubagents=[], deletedSubagents=["logical-child"])
        self.save_parent()
        path.write_text(json.dumps({"version": 1, "parentChatId": "c1", "children": {}, "deletedNativeIds": [CHILD, RETIRED]}))
        for identity in (CHILD, RETIRED):
            self.assertFalse(Policy(self.scope).can_read(canonical(self.agy(identity))))
            self.assertFalse(path_is_readable(self.agy(identity), self.p.scope()))

    def test_tool_results_and_plain_directory_listing_stay_available(self):
        self.agy()
        sibling = self.agy(SIBLING)
        self.archive()
        for relative in ("tmp/provider-outer/tool-results/ordinary.txt", "tmp/provider-outer/claude-tmp/tasks/tool.output",
                         f"output/.gemini/antigravity-cli/brain/{CHILD}/.system_generated/logs/transcript_full.jsonl",
                         f"tmp/provider-outer/tool-results/agent-{CHILD}.jsonl"):
            ordinary = self.file(relative, "ORDINARY_TOOL_RESULT")
            self.assertTrue(Policy(self.scope).can_read(canonical(ordinary)))
            self.assertTrue(path_is_readable(ordinary, self.scope))
        runtime = self.p.chat / "tmp/provider-outer"
        self.assertTrue(Policy(self.scope).can_read(canonical(runtime)))
        self.assertIsNone(decide(self.scope, Call("Bash", {"command": "ls " + shlex.quote(str(runtime))}, str(self.p.root)))[0])
        brain = sibling.parents[3]
        visible = read_selected_path(self.scope, str(brain))["entries"]
        self.assertNotIn(CHILD, [entry["name"] for entry in visible])
        self.assertIn(SIBLING, [entry["name"] for entry in visible])

    def test_hook_blocks_direct_and_recursive_reads_and_copies_but_allows_sibling_search(self):
        target, sibling = self.agy(), self.agy(SIBLING)
        self.archive()
        runtime = self.p.chat / "tmp/provider-outer"
        quoted = shlex.quote(str(runtime))
        linked = self.p.chat / "output/linked-logs"
        linked.symlink_to(target.parents[3])
        calls = [Call("Read", {"file_path": str(target)}, str(self.p.root)),
                 Call("grep_search", {"path": str(runtime), "pattern": SENTINEL}, str(self.p.root)),
                 Call("python", {"code": f"from pathlib import Path; print([p.read_text() for p in Path({str(runtime)!r}).rglob('*.jsonl')])"}, str(self.p.root))]
        for command in (f"cat {shlex.quote(str(target))}", f"rg {SENTINEL} {quoted}", f"grep -R {SENTINEL} {quoted}",
                        f"cp -R {quoted} {shlex.quote(str(self.p.chat / 'output/copied'))}",
                        f"tar -cf {shlex.quote(str(self.p.chat / 'output/logs.tar'))} {quoted}",
                        f"cat {quoted}/**/transcript_full.jsonl",
                        f"rg -L {SENTINEL} {shlex.quote(str(linked.parent))}",
                        f"find {quoted} -type f -exec cat '{{}}' ';'"):
            calls.append(Call("Bash", {"command": command}, str(self.p.root)))
        for call in calls:
            with self.subTest(call=call):
                self.assertIsNotNone(decide(self.scope, call)[0])
        call = Call("Bash", {"command": f"rg SIBLING {shlex.quote(str(sibling.parent))}"}, str(self.p.root))
        self.assertIsNone(decide(self.scope, call)[0])

    def test_shared_native_search_index_is_private_only_while_archive_exists(self):
        index = self.file("tmp/provider-live/grok/sessions/session_search.sqlite", "MIXED_PROVIDER_INDEX")
        log = self.file("tmp/provider-live/grok/logs/unified.jsonl", "MIXED_PROVIDER_LOG")
        self.assertTrue(Policy(self.scope).can_read(canonical(index)))
        self.archive()
        for target in (index, log):
            self.assertFalse(Policy(self.scope).can_read(canonical(target)))
            self.assertFalse(path_is_readable(target, self.scope))
        self.assertEqual(index.read_text(), "MIXED_PROVIDER_INDEX")

    def test_installed_hook_entrypoint_denies_all_five_provider_protocols(self):
        target = self.agy()
        self.archive()
        scope_file = self.p.chat / "tmp/hook-scope.json"
        scope_file.write_text(json.dumps(self.scope))
        shell = {"command": "cat " + shlex.quote(str(target))}
        events = {
            "claude": {"tool_name": "Bash", "tool_input": shell, "cwd": str(self.p.root)},
            "openai": {"tool_name": "Bash", "tool_input": shell, "cwd": str(self.p.root)},
            "qwen": {"tool_name": "run_shell_command", "tool_input": shell, "cwd": str(self.p.root)},
            "grok": {"toolName": "run_terminal_command", "toolInput": shell, "cwd": str(self.p.root)},
            "antigravity": {"toolCall": {"name": "run_command", "args": {"CommandLine": shell["command"]}},
                            "workspacePaths": [str(self.p.root)]}}
        hook = Path(__file__).resolve().parents[1] / "engine/file_access_hook.py"
        for provider, event in events.items():
            with self.subTest(provider=provider):
                result = subprocess.run([sys.executable, "-I", "-B", str(hook), "--provider", provider,
                                         "--scope", str(scope_file)], input=json.dumps(event), capture_output=True,
                                        text=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                receipt = json.loads(result.stdout)
                self.assertIn("deny", json.dumps(receipt))
                self.assertIn("YAAM blocked this: this chat may not read", json.dumps(receipt))

    def test_parent_mixed_native_histories_are_revoked_while_files_remain(self):
        paths = [
            f'tmp/provider-outer/provider-antigravity-fixture/.gemini/antigravity-cli/conversations/{NATIVE_PARENT}.db',
            f'tmp/provider-outer/provider-antigravity-fixture/.gemini/antigravity-cli/brain/{NATIVE_PARENT}/.system_generated/logs/transcript_full.jsonl',
            'tmp/provider-outer/codex/thread_history_1.sqlite',
            'tmp/provider-outer/claude/projects/work/parent.jsonl',
        ]
        targets = [self.file(relative) for relative in paths]
        for target in targets:
            self.assertTrue(Policy(self.scope).can_read(canonical(target)))
            self.assertTrue(path_is_readable(target, self.scope))
            self.assertIn(SENTINEL, str(read_selected_path(self.scope, str(target))))
        self.archive()
        from engine.native_archive_access import _blocked, _runtime_path
        for target in targets:
            with self.subTest(path=target.relative_to(self.p.chat)):
                self.assertFalse(Policy(self.scope).can_read(canonical(target)))
                self.assertFalse(path_is_readable(target, self.scope))
                with self.assertRaises(ValueError):
                    read_selected_path(self.scope, str(target))
                self.assertEqual(target.read_text(), SENTINEL)
                self.assertFalse(_blocked(_runtime_path(str(target), self.scope)[1], {CHILD}),
                                 'Access revocation must never classify the parent as a dedicated deletion target.')

    def test_mixed_stores_for_all_providers_and_saved_homes_are_denied_without_affecting_artifacts(self):
        mixed = [
            f'provider-antigravity-fixture/.gemini/antigravity-cli/conversations/{NATIVE_PARENT}.db-wal',
            'provider-antigravity-fixture/.gemini/antigravity-cli/conversation_summaries.db',
            f'provider-antigravity-fixture/.gemini/antigravity-cli/brain/{NATIVE_PARENT}/.system_generated/messages/event.json',
            f'provider-antigravity-fixture/.gemini/antigravity-cli/brain/{NATIVE_PARENT}/.system_generated/logs/chunks/transcript_full/00000000.jsonl',
            f'provider-antigravity-fixture/.gemini/antigravity-cli/brain/{NATIVE_PARENT}/.system_generated/steps/2/output.txt',
            'claude/projects/work/parent.jsonl', 'claude/projects/work/sessions-index.json', 'claude/history.jsonl',
            'provider-qwen-fixture/runtime/projects/work/chats/parent.jsonl',
            'provider-qwen-fixture/runtime/projects/work/chats/parent.json',
            'grok/sessions/work/parent/chat_history.jsonl', 'grok/sessions/work/parent/updates.jsonl',
            'grok/sessions/work/prompt_history.jsonl', 'grok/sessions/session_search.sqlite-shm',
            'codex/thread_history_1.sqlite', 'codex/state_5.sqlite-wal', 'codex/logs_2.sqlite',
            'codex/memories_1.sqlite-journal', 'codex/queue_1.sqlite', 'codex/goals_1.sqlite',
            f'codex/sessions/2026/09/28/rollout-2026-09-28T00-00-00-{NATIVE_PARENT}.jsonl',
        ]
        self.archive()
        for home in ('tmp/provider-live', 'tmp/native-provider-saved'):
            for relative in mixed:
                with self.subTest(home=home, path=relative):
                    target = self.file(home + '/' + relative)
                    policy = Policy(self.scope)
                    for method in (policy.can_read, policy.can_modify, policy.can_create, policy.can_delete):
                        self.assertFalse(method(canonical(target)))
                    self.assertFalse(path_is_readable(target, self.scope))
                    with self.assertRaises(ValueError):
                        read_selected_path(self.scope, str(target))
                    self.assertEqual(target.read_text(), SENTINEL)
            ordinary = self.file(home + '/tool-results/ordinary.jsonl', 'ORDINARY_RESULT')
            self.assertTrue(Policy(self.scope).can_read(canonical(ordinary)))
            self.assertIn('ORDINARY_RESULT', str(read_selected_path(self.scope, str(ordinary))))

    def test_surviving_canonical_histories_remain_readable_but_text_aliases_never_authorize_or_revoke(self):
        archived, sibling = self.parent['messages'][0]['subagents']
        archived.update(output='subagent_id: ' + SIBLING, aliases=[SIBLING])
        sibling.update(output='subagent_id: ' + NATIVE_PARENT, aliases=[NATIVE_PARENT])
        self.archive()
        native = [
            f'provider-antigravity-fixture/.gemini/antigravity-cli/conversations/{SIBLING}.db',
            f'provider-antigravity-fixture/.gemini/antigravity-cli/brain/{SIBLING}/.system_generated/logs/transcript_full.jsonl',
            f'claude/projects/work/parent/subagents/agent-{SIBLING}.jsonl',
            f'provider-qwen-fixture/runtime/projects/work/subagents/parent/agent-{SIBLING}.jsonl',
            f'grok/sessions/work/{SIBLING}/chat_history.jsonl',
            f'codex/sessions/2026/09/28/rollout-2026-09-28T00-00-00-{SIBLING}.jsonl',
        ]
        for relative in native:
            with self.subTest(path=relative):
                survivor = self.file('tmp/provider-live/' + relative, 'SURVIVING_CHILD_RESULT')
                self.assertTrue(Policy(self.scope).can_read(canonical(survivor)))
                self.assertTrue(path_is_readable(survivor, self.scope))
                self.assertIn('SURVIVING_CHILD_RESULT', str(read_selected_path(self.scope, str(survivor))))
        forged = self.file(f'tmp/provider-live/grok/sessions/work/{NATIVE_PARENT}/chat_history.jsonl')
        self.assertFalse(Policy(self.scope).can_read(canonical(forged)))
        self.assertFalse(path_is_readable(forged, self.scope))

    def test_recursive_mixed_only_reads_and_copies_are_denied_but_sibling_search_and_listing_work(self):
        self.archive()
        target = self.file('tmp/provider-mixed/claude/projects/work/parent.jsonl')
        runtime = self.p.chat / 'tmp/provider-mixed'
        sibling = self.file(f'tmp/provider-sibling/claude/projects/work/parent/subagents/agent-{SIBLING}.jsonl', 'SURVIVOR')
        policy = Policy(self.scope)
        self.assertFalse(policy.can_read_tree(canonical(runtime)))
        self.assertTrue(policy.can_read_tree(canonical(sibling.parent)))
        quoted = shlex.quote(str(runtime))
        for command in (f'rg {SENTINEL} {quoted}', f'grep -R {SENTINEL} {quoted}',
                        f'cp -R {quoted} {shlex.quote(str(self.p.chat / "output/copied"))}',
                        f'tar -cf {shlex.quote(str(self.p.chat / "output/logs.tar"))} {quoted}',
                        f'find {quoted} -type f -exec cat {{}} \\;'):
            with self.subTest(command=command):
                self.assertIsNotNone(decide(self.scope, Call('Bash', {'command': command}, str(self.p.root)))[0])
        self.assertIsNotNone(decide(self.scope, Call('grep_search', {'path': str(runtime), 'pattern': SENTINEL}, str(self.p.root)))[0])
        self.assertIsNone(decide(self.scope, Call('Bash', {'command': 'ls ' + quoted}, str(self.p.root)))[0])
        self.assertIsNone(decide(self.scope, Call('Bash', {'command': 'rg SURVIVOR ' + shlex.quote(str(sibling.parent))}, str(self.p.root)))[0])
        linked = self.p.chat / 'output/mixed-link'
        linked.symlink_to(target.parent)
        self.assertFalse(policy.can_read_tree(canonical(linked)))
        self.assertFalse(path_is_readable(linked / target.name, self.scope))
        self.assertNotIn(target.name, [entry['name'] for entry in read_selected_path(self.scope, str(target.parent))['entries']])

    def test_mixed_history_stays_revoked_after_archive_folder_removal_and_reopening(self):
        target = self.file('tmp/native-provider-saved/claude/projects/work/parent.jsonl')
        self.parent.update(messages=[], dismissedSubagents=[], deletedSubagents=['logical-child'])
        self.save_parent()
        (self.p.chat / 'native-child-generations.json').write_text(json.dumps(
            {'version': 1, 'parentChatId': 'c1', 'children': {}, 'deletedNativeIds': [CHILD],
             'nativeDeletionPending': [{'path': str(target.relative_to(self.p.chat)), 'reason': 'Provider still owns the file.'}]}))
        self.assertFalse(Policy(self.p.scope()).can_read(canonical(target)))
        self.assertFalse(path_is_readable(target, self.p.scope()))
        with self.assertRaises(ValueError):
            read_selected_path(self.p.scope(), str(target))
        self.assertEqual(target.read_text(), SENTINEL)

    def test_host_generation_identity_keeps_surviving_native_history_readable(self):
        self.parent['messages'][0]['subagents'][1]['id'] = 'logical-survivor'
        self.archive()
        entry = {'logicalId': 'logical-survivor', 'provider': 'grok', 'childChatId': 'subchat-survivor',
                 'activeNativeId': SIBLING, 'activeIds': [SIBLING, NATIVE_PARENT], 'retiredIds': [], 'phase': 'active', 'generation': 1}
        (self.p.chat / 'native-child-generations.json').write_text(json.dumps(
            {'version': 1, 'parentChatId': 'c1', 'children': {'logical-survivor': entry}}))
        survivor = self.file(f'tmp/provider-live/grok/sessions/work/{SIBLING}/chat_history.jsonl', 'SURVIVING_GENERATION')
        parent = self.file(f'tmp/provider-live/grok/sessions/work/{NATIVE_PARENT}/chat_history.jsonl')
        self.assertTrue(Policy(self.scope).can_read(canonical(survivor)))
        self.assertIn('SURVIVING_GENERATION', str(read_selected_path(self.scope, str(survivor))))
        self.assertFalse(Policy(self.scope).can_read(canonical(parent)), 'Loose activeIds aliases are not canonical access authority.')

    def test_installed_hooks_revoke_mixed_parent_files_for_each_provider(self):
        self.archive()
        mixed = {
            'claude': 'claude/projects/work/parent.jsonl',
            'openai': 'codex/thread_history_1.sqlite',
            'qwen': 'provider-qwen-fixture/runtime/projects/work/chats/parent.jsonl',
            'grok': 'grok/sessions/work/parent/chat_history.jsonl',
            'antigravity': f'provider-antigravity-fixture/.gemini/antigravity-cli/conversations/{NATIVE_PARENT}.db',
        }
        scope_file = self.p.chat / 'tmp/mixed-hook-scope.json'
        scope_file.write_text(json.dumps(self.scope))
        hook = Path(__file__).resolve().parents[1] / 'engine/file_access_hook.py'
        for provider, relative in mixed.items():
            with self.subTest(provider=provider):
                target = self.file('tmp/provider-mixed/' + relative)
                command = 'cat ' + shlex.quote(str(target))
                if provider == 'antigravity':
                    event = {'toolCall': {'name': 'run_command', 'args': {'CommandLine': command}}, 'workspacePaths': [str(self.p.root)]}
                elif provider == 'grok':
                    event = {'toolName': 'run_terminal_command', 'toolInput': {'command': command}, 'cwd': str(self.p.root)}
                else:
                    event = {'tool_name': 'run_shell_command' if provider == 'qwen' else 'Bash', 'tool_input': {'command': command}, 'cwd': str(self.p.root)}
                result = subprocess.run([sys.executable, '-I', '-B', str(hook), '--provider', provider, '--scope', str(scope_file)],
                                        input=json.dumps(event), capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('deny', json.dumps(json.loads(result.stdout)))
                self.assertEqual(target.read_text(), SENTINEL)


if __name__ == "__main__":
    unittest.main()
