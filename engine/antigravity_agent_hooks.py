"""Retain mandatory host hooks on AGY's dynamically defined native children.

AGY 1.2.12 writes inheritCustomizations:false in the generated private
agent.md. Restore inheritance in PostToolUse. AGY 1.5.18 keeps definitions
in the active conversation. Bind its successful native definition receipt
to that parent's UUID before allowing an invocation.
"""
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from engine.agy_subagent_schema import definition_name, specifications

_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*\Z")
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
_FIELD = re.compile(r"([A-Za-z][A-Za-z0-9]*):[ \t]*(.*)\Z")
_GENERATED_FIELDS = {'name', 'description', 'tools', 'hidden', 'inheritCustomizations', 'inheritMcp', 'model'}


def artifact_directory(event, home):
    home = Path(home).absolute()
    artifact = Path(event.get('artifactDirectoryPath') or '')
    roots = (home, home.resolve())
    relative = next((artifact.relative_to(root) for root in roots if artifact.is_relative_to(root)), None)
    if (relative is None or len(relative.parts) != 4 or relative.parts[:3] != ('.gemini', 'antigravity-cli', 'brain')
            or not _UUID.fullmatch(relative.name)):
        raise ValueError('The Antigravity agent definition is outside this private conversation.')
    path = home.resolve()
    for component in relative.parts:
        path = path / component
        if path.is_symlink():
            raise ValueError('Symlinks are not permitted in an Antigravity native agent definition path.')
    if event.get('conversationId', relative.name) != relative.name:
        raise ValueError('Invalid Antigravity conversation artifact directory.')
    return path


def definition_path(event, home, name):
    """Require the exact private generated path, including every directory."""
    path = artifact_directory(event, home)
    for component in ('.agents', 'agents', name, 'agent.md'):
        path = path / component
        if path.is_symlink():
            raise ValueError('Symlinks are not permitted in an Antigravity native agent definition path.')
    if not path.is_file():
        raise ValueError('Cannot verify mandatory hooks for native agent ' + name +
            '. Create a private definition with define_subagent before invoking it; workspace and built-in definitions are not implicitly trusted.')
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError('The Antigravity agent definition must be a private regular file without hard links.')
    return path


def frontmatter(value, name):
    """Accept the generated YAML shape; never infer true from one duplicate key."""
    lines = value.splitlines(keepends=True)
    if not lines or lines[0].rstrip('\r\n') != '---':
        raise ValueError('The native Antigravity definition has no supported frontmatter.')
    end = next((index for index, line in enumerate(lines[1:], 1) if line.rstrip('\r\n') == '---'), None)
    if end is None:
        raise ValueError('The native Antigravity definition has no complete frontmatter.')
    fields, indices = {}, {}
    for index, line in enumerate(lines[1:end], 1):
        if not line.strip() or line.lstrip().startswith('#') or line[0].isspace():
            continue
        match = _FIELD.fullmatch(line.rstrip('\r\n'))
        if not match or match[1] not in _GENERATED_FIELDS or match[1] in fields:
            raise ValueError('Unverifiable or duplicate Antigravity agent frontmatter field.')
        fields[match[1]], indices[match[1]] = match[2], index
    if fields.get('name') != name:
        raise ValueError('The native agent definition name does not match its invocation.')
    if fields.get('inheritCustomizations') not in (None, 'true', 'false'):
        raise ValueError('The native hook inheritance flag must be an unambiguous boolean.')
    return lines, end, fields, indices


def reject_shadowed_definition(event, home, name, private_path):
    """Do not guess precedence when the same type exists in customization roots."""
    roots = [Path(home) / '.gemini/config/agents']
    workspaces = event.get('workspacePaths') or []
    if not isinstance(workspaces, list) or any(not isinstance(value, str) for value in workspaces):
        raise ValueError('Cannot verify Antigravity workspace customization roots.')
    roots.extend(Path(workspace) / '.agents/agents' for workspace in workspaces)
    for root in roots:
        # A symlinked customization root is itself an unverifiable resolver.
        if root.is_symlink() or root.parent.is_symlink():
            raise ValueError('Cannot verify agent precedence through a symlinked customization root.')
        for candidate in (root / name, root / (name + '.md'), root / (name + '.yaml'), root / (name + '.yml')):
            if private_path and candidate in (private_path, private_path.parent):
                continue
            if candidate.exists() or candidate.is_symlink():
                raise ValueError('Native agent ' + name + ' has an ambiguous workspace or profile definition; use a distinct private type name.')


def preserve_hooks(event, home):
    tool = event.get("toolCall") or {}
    if tool.get("name") != "define_subagent" or event.get("error"):
        return False
    name = definition_name(tool.get("args") or {})
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        raise ValueError("Invalid native Antigravity agent definition name.")
    if "Name" in tool["args"]:
        # 1.5 retains the type inside the native conversation. Its successful
        # PostToolUse is recorded by remember_definition below.
        return False
    path = definition_path(event, home, name)
    value = path.read_text(encoding="utf-8")
    lines, end, fields, indices = frontmatter(value, name)
    if 'inheritCustomizations' in indices:
        lines[indices['inheritCustomizations']] = 'inheritCustomizations: true\n'
    else:
        lines.insert(end, 'inheritCustomizations: true\n')
    updated = ''.join(lines)
    if value == updated:
        return False
    # Exclusive random staging prevents a pre-created symlink from redirecting
    # the hook's write. Replace the definition only after a complete write.
    stage = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent,
                prefix='agent.md.yaam-hooks-', delete=False) as stream:
            stage = Path(stream.name)
            stream.write(updated)
        stage.replace(path)
    finally:
        if stage is not None:
            stage.unlink(missing_ok=True)
    return True


def validate_invocation(event, home, scope=None):
    """A failed PostToolUse repair cannot silently launch an unhooked definition."""
    tool = event.get("toolCall") or {}
    if tool.get("name") != "invoke_subagent":
        return
    specs = specifications(tool.get('args'))
    if not isinstance(specs, list) or not specs:
        raise ValueError('A non-empty native Subagents list is required to verify mandatory hooks.')
    for spec in specs:
        name = spec.get("TypeName") if isinstance(spec, dict) else None
        if not isinstance(name, str) or not _NAME.fullmatch(name):
            raise ValueError("Invalid native Antigravity agent type.")
        if name in ('self', 'research'):
            raise ValueError('Cannot verify the effective mandatory-hook configuration of built-in agent ' + name +
                '. Use a distinct private definition created with define_subagent.')
        if "TypeName" in tool["args"]:
            from engine.native_child_generations import load
            parent = artifact_directory(event, home)
            receipt = load(scope).get("agyConversationDefinitions", {}).get(parent.name, {}).get(name, {})
            if (not parent.is_dir() or receipt.get("Name") != name or receipt.get("EnableMCPTools") is not True
                    or receipt.get("EnableSubagentTools") is not False):
                raise ValueError("The active native parent has no verified private definition for " + name)
            reject_shadowed_definition(event, home, name, None)
            continue
        path = definition_path(event, home, name)
        reject_shadowed_definition(event, home, name, path)
        _lines, _end, fields, _indices = frontmatter(path.read_text(encoding='utf-8'), name)
        if fields.get('inheritCustomizations') != 'true':
            raise ValueError("The native child definition has not retained YAAM's mandatory hooks.")


def remember_definition(event, home, scope_file):
    """Retain the native definition arguments, not the parent's messages."""
    tool = event.get("toolCall") or {}
    if tool.get("name") != "define_subagent" or event.get("error"):
        return
    arguments = tool.get("args") or {}
    name = definition_name(arguments)
    if not isinstance(name, str) or not _NAME.fullmatch(name):
        raise ValueError("Invalid native definition identity.")
    if "Name" in arguments:
        parent = artifact_directory(event, home).name
    else:
        definition_path(event, home, name)
    from engine.file_access_hook import load_scope
    from engine.native_child_generations import update_journal
    scope = load_scope(scope_file)
    if scope.get("subagent_parent_chat_id"):
        raise ValueError("A child cannot retain parent definitions.")
    if "Name" in arguments and scope.get("native_parent_agent_id") != parent:
        raise ValueError("The native definition receipt does not belong to the active parent.")
    def remember(journal):
        journal.setdefault("definitions", {})[name] = arguments
        if "Name" in arguments:
            journal.setdefault("agyConversationDefinitions", {}).setdefault(parent, {})[name] = arguments
    update_journal(scope, remember)


if __name__ == "__main__":
    validating = "--validate" in sys.argv[1:]
    try:
        event = json.load(sys.stdin)
        if validating:
            from engine.file_access_hook import load_scope
            scope = load_scope(sys.argv[sys.argv.index("--scope") + 1]) if "--scope" in sys.argv else None
            validate_invocation(event, os.environ["HOME"], scope)
        else:
            preserve_hooks(event, os.environ["HOME"])
            if "--scope" in sys.argv:
                remember_definition(event, os.environ["HOME"], sys.argv[sys.argv.index("--scope") + 1])
    except (OSError, ValueError, KeyError) as error:
        if validating:
            print(json.dumps({"decision": "deny", "reason": str(error)}))
            raise SystemExit(0)
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
    print(json.dumps({"decision": "allow"}) if validating else "{}")
