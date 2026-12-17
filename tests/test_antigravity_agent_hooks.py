import json
import os
from pathlib import Path
import tempfile
import subprocess
import sys
import unittest
import uuid

from engine.antigravity_agent_hooks import preserve_hooks, remember_definition, validate_invocation


class AntigravityAgentHookTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="agy-hook-inherit-")
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.artifact = self.home / ".gemini/antigravity-cli/brain" / str(uuid.uuid4())
        self.path = self.artifact / ".agents/agents/child/agent.md"
        self.path.parent.mkdir(parents=True)
        self.event = {"artifactDirectoryPath": str(self.artifact), "error": "", "toolCall": {
            "name": "define_subagent", "args": {"name": "child"}}}

    def invocation(self, names=('child',)):
        return {**self.event, 'toolCall': {'name': 'invoke_subagent',
            'args': {'Subagents': [{'TypeName': name} for name in names]}}}

    def test_flat_invocation_requires_this_parents_successful_mcp_enabled_definition(self):
        scope = {'root': str(self.home), 'chat_id': 'parent', 'native_parent_agent_id': self.artifact.name}
        scope_file = self.home / 'scope.json'
        scope_file.write_text(json.dumps(scope))
        args = {'Name': 'child', 'Description': 'Review changes', 'SystemPrompt': 'Review the patch',
                'EnableMCPTools': True, 'EnableSubagentTools': False, 'EnableWriteTools': False}
        definition = {**self.event, 'conversationId': self.artifact.name,
            'toolCall': {'name': 'define_subagent', 'args': args}}
        invocation = {**definition, 'toolCall': {'name': 'invoke_subagent',
            'args': {'TypeName': 'child', 'Role': 'Review changes', 'Prompt': 'Check tests'}}}
        remember_definition({**definition, 'error': 'refused'}, self.home, scope_file)
        with self.assertRaisesRegex(ValueError, 'verified private definition'):
            validate_invocation(invocation, self.home, scope)
        remember_definition(definition, self.home, scope_file)
        validate_invocation(invocation, self.home, scope)
        other = self.artifact.with_name(str(uuid.uuid4()))
        other.mkdir()
        with self.assertRaisesRegex(ValueError, 'verified private definition'):
            validate_invocation({**invocation, 'conversationId': other.name, 'artifactDirectoryPath': str(other)}, self.home, scope)

    def test_missing_workspace_and_builtin_definitions_are_not_implicitly_trusted(self):
        workspace = self.home / 'work/.agents/agents/custom/agent.md'
        workspace.parent.mkdir(parents=True)
        workspace.write_text('---\nname: custom\ninheritCustomizations: false\n---\nTask\n')
        for name in ('missing', 'custom', 'self', 'research'):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, 'verify'):
                validate_invocation({**self.invocation((name,)), 'workspacePaths': [str(self.home / 'work')]}, self.home)
        for name in ('self', 'research'):
            path = self.path.parent.parent / name / 'agent.md'
            path.parent.mkdir()
            path.write_text('---\nname: '+name+'\ninheritCustomizations: true\n---\nTask\n')
            with self.assertRaisesRegex(ValueError, 'built-in'):
                validate_invocation(self.invocation((name,)), self.home)

    def test_redefinition_is_rechecked_and_requires_repair_again(self):
        original = '---\nname: child\ninheritCustomizations: false\n---\nTask\n'
        self.path.write_text(original)
        preserve_hooks(self.event, self.home)
        validate_invocation(self.invocation(), self.home)
        self.path.write_text(original.replace('Task', 'Redefined task'))
        with self.assertRaisesRegex(ValueError, 'mandatory hooks'):
            validate_invocation(self.invocation(), self.home)
        preserve_hooks(self.event, self.home)
        validate_invocation(self.invocation(), self.home)
        self.assertTrue(self.path.read_text().endswith('Redefined task\n'))
        self.path.unlink()
        with self.assertRaisesRegex(ValueError, 'verify'):
            validate_invocation(self.invocation(), self.home)

    def test_ambiguous_frontmatter_cannot_hide_false_or_override_hooks(self):
        headers = (
            'name: child\ninheritCustomizations: true\ninheritCustomizations: false\n',
            'name: child\ninheritCustomizations: true\n"inheritCustomizations": false\n',
            'name: child\ninheritCustomizations: true\n<<: {inheritCustomizations: false}\n',
            'name: child\ninheritCustomizations: true\nhooks: {}\n',
            'name: other\ninheritCustomizations: true\n',
            'name: child\ninheritCustomizations: "true"\n',
        )
        for header in headers:
            with self.subTest(header=header):
                self.path.write_text('---\n'+header+'---\nTask\n')
                with self.assertRaises(ValueError):
                    validate_invocation(self.invocation(), self.home)
                with self.assertRaises(ValueError):
                    preserve_hooks(self.event, self.home)
        self.path.write_text('---\nname: child\n---\ninheritCustomizations: true\n')
        with self.assertRaisesRegex(ValueError, 'mandatory hooks'):
            validate_invocation(self.invocation(), self.home)

    def test_broken_leaf_symlink_is_denied_before_missing_definition_fallback(self):
        self.path.symlink_to(self.home / 'missing.md')
        for operation, event in ((preserve_hooks, self.event), (validate_invocation, self.invocation())):
            with self.assertRaisesRegex(ValueError, 'Symlinks'):
                operation(event, self.home)

    def test_symlinked_directory_is_denied_even_when_target_stays_inside_artifact(self):
        self.path.parent.rmdir()
        target = self.artifact / 'real-definition'
        target.mkdir()
        (target / 'agent.md').write_text('---\nname: child\ninheritCustomizations: true\n---\nTask\n')
        self.path.parent.symlink_to(target, target_is_directory=True)
        for operation, event in ((preserve_hooks, self.event), (validate_invocation, self.invocation())):
            with self.assertRaisesRegex(ValueError, 'Symlinks'):
                operation(event, self.home)

    def test_hard_link_and_predictable_staging_symlink_cannot_redirect_write(self):
        original = self.home / 'original.md'
        original.write_text('---\nname: child\ninheritCustomizations: false\n---\nTask\n')
        os.link(original, self.path)
        with self.assertRaisesRegex(ValueError, 'hard links'):
            preserve_hooks(self.event, self.home)
        self.path.unlink()
        self.path.write_text(original.read_text())
        old_stage = self.path.with_name('agent.md.yaam-hooks-' + str(os.getpid()))
        old_stage.symlink_to(original)
        preserve_hooks(self.event, self.home)
        self.assertIn('inheritCustomizations: false', original.read_text())
        validate_invocation(self.invocation(), self.home)

    def test_every_invocation_target_must_be_verifiable(self):
        self.path.write_text('---\nname: child\ninheritCustomizations: true\n---\nTask\n')
        for names in ((), ('child', 'missing')):
            with self.subTest(names=names), self.assertRaises(ValueError):
                validate_invocation(self.invocation(names), self.home)

    def test_workspace_or_profile_shadow_is_rejected_even_with_valid_private_copy(self):
        value = '---\nname: child\ninheritCustomizations: true\n---\nTask\n'
        self.path.write_text(value)
        workspace = self.home / 'work'
        event = {**self.invocation(), 'workspacePaths': [str(workspace)]}
        for target in (workspace / '.agents/agents/child/agent.md', self.home / '.gemini/config/agents/child.md'):
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(value.replace('true', 'false'))
            with self.subTest(target=target), self.assertRaisesRegex(ValueError, 'ambiguous'):
                validate_invocation(event, self.home)
            target.unlink()
            if target.name == 'agent.md':
                target.parent.rmdir()
        validate_invocation(event, self.home)

    def test_generated_native_definition_retains_model_prompt_and_mcp(self):
        self.path.write_text("---\nname: child\nmodel: inherit\ninheritCustomizations: false\ninheritMcp: true\n---\nOriginal task\n")
        self.assertTrue(preserve_hooks(self.event, self.home))
        value = self.path.read_text()
        self.assertIn("inheritCustomizations: true\n", value)
        self.assertIn("model: inherit\n", value)
        self.assertIn("inheritMcp: true\n", value)
        self.assertTrue(value.endswith("Original task\n"))
        self.assertFalse(preserve_hooks(self.event, self.home))

    def test_error_foreign_path_and_symlink_never_modify_definition(self):
        self.path.write_text("---\nname: child\ninheritCustomizations: false\n---\nOriginal\n")
        before = self.path.read_text()
        self.assertFalse(preserve_hooks({**self.event, "error": "failed"}, self.home))
        for artifact in (str(self.home), str(self.home.parent)):
            with self.assertRaises(ValueError):
                preserve_hooks({**self.event, "artifactDirectoryPath": artifact}, self.home)
        self.assertEqual(self.path.read_text(), before)
        self.path.unlink()
        outside = self.home / "other.md"
        outside.write_text(before)
        self.path.symlink_to(outside)
        with self.assertRaises(ValueError):
            preserve_hooks(self.event, self.home)
        self.assertEqual(outside.read_text(), before)

    def test_invocation_requires_repaired_private_definition(self):
        self.path.write_text("---\nname: child\ninheritCustomizations: false\n---\nTask\n")
        event = {**self.event, "toolCall": {"name": "invoke_subagent", "args": {"Subagents": [{"TypeName": "child"}]}}}
        with self.assertRaises(ValueError):
            validate_invocation(event, self.home)
        preserve_hooks(self.event, self.home)
        validate_invocation(event, self.home)
        script = Path(__file__).resolve().parents[1] / 'engine/antigravity_agent_hooks.py'
        result = subprocess.run([sys.executable, str(script), '--validate'], input=json.dumps(event),
            text=True, capture_output=True, env={**os.environ, 'HOME': str(self.home)}, timeout=5, check=True)
        self.assertEqual(json.loads(result.stdout), {'decision': 'allow'})


if __name__ == "__main__":
    unittest.main()
