"""Revocation of native child history inside a parent's own provider homes.

These checks never open provider transcripts. Identities come from the host's
archive and generation records; ordinary runtime artifacts remain readable.
The native CLI keeps ownership of its live files: this is access revocation,
not a claim that an open provider log has been physically erased.
"""
import os
from pathlib import Path
import re


def _runtime_path(path, scope):
    from engine.file_access import canonical, key, RUNTIME_HOMES
    from engine.project_layout import chats_dir
    store = key(canonical(chats_dir(scope["root"]))) + "/"
    candidate = key(path)
    if not candidate.startswith(store):
        return None
    parts = candidate[len(store):].split("/")
    if len(parts) < 3:
        return None
    for index, part in enumerate(parts[1:], 1):
        if part.startswith(tuple(key(name) for name in RUNTIME_HOMES)):
            return parts[0], parts[index:]
    return None


def _identities(scope, owner):
    return _authority(scope, owner)[0]


def _authority(scope, owner):
    """Archived and surviving canonical IDs, never aliases inferred from output.

    This is read authority only. The eraser receives its own host-attested
    identities and deliberately continues to use the narrower _blocked below.
    """
    from engine.file_access import canonical, key
    from engine.chat_scope import _read_chat, _transcript_path, _items
    from engine.native_child_generations import load
    from engine.subagent_store import archived
    parent = {"root": canonical(scope["root"]), "chat_id": owner}
    own = _read_chat(_transcript_path(Path(parent['root']), owner), owner)
    journal = load(parent)
    revoked, surviving = set(), set()
    def add(target, values):
        target.update(key(value) for value in values if isinstance(value, str) and value and '/' not in value)
    for value in [*(own.get('dismissedSubagents') or []), *(own.get('deletedSubagents') or []),
                  *(journal.get('deletedNativeIds') or [])]:
        add(revoked, [value if isinstance(value, str) else value.get('id') if isinstance(value, dict) else None])
    for message in _items(own.get('messages')):
        for child in _items(message.get('subagents')):
            # Do not pass aliases to archived(): output-derived aliases could
            # otherwise revoke or whitelist a different child's native store.
            primary = {name: child[name] for name in ('id', 'continuationId', 'archived', 'archivedAt') if name in child}
            target = revoked if archived(parent, primary) else surviving
            add(target, [child.get('id'), child.get('nativeActiveId')])
    for child in journal['children'].values():
        primary = {'id': child['logicalId'], 'continuationId': child['childChatId']}
        target = revoked if archived(parent, primary) else surviving
        add(target, [child['logicalId'], child['activeNativeId'], *child['retiredIds']])
        if target is revoked:
            transaction = child.get('transaction') or {}
            add(target, [*transaction.get('oldIds', []), *transaction.get('candidateIds', [])])
    return revoked, surviving - revoked


def _blocked(parts, identities):
    from engine.file_access import RUNTIME_HOMES, key
    prefixes = tuple(key(name) for name in RUNTIME_HOMES)
    for index, part in enumerate(parts):
        if not part.startswith(prefixes):
            continue
        below = parts[index + 1:]
        # Known provider homes within YAAM's outer provider runtime.
        if below and below[0] in ("codex", "claude", "grok", "qwen", "runtime"):
            below = below[1:]
        if below[:3] == [".gemini", "antigravity-cli", "brain"] and len(below) >= 4:
            if below[3] in identities and (len(below) == 4 or below[4] == ".system_generated"):
                return True
        if below[:2] == ['.gemini', 'antigravity-cli'] and len(below) == 4 and below[2] in ('conversations', 'annotations'):
            name = re.sub(r'\.(?:db(?:-(?:wal|shm|journal))?|pbtxt)$', '', below[3])
            if name in identities:
                return True
        if not below:
            continue
        if len(below) == 3 and below[:2] == ["claude-tmp", "tasks"] and below[2].endswith(".output"):
            if below[2][:-7] in identities:
                return True
        # Claude and Qwen native transcripts and their prompt-bearing metadata.
        if below[0] == "projects" and "subagents" in below:
            name = below[-1]
            if name.startswith("agent-"):
                identity = re.sub(r"(?:\.meta)?\.jsonl?$", "", name[6:])
                if identity in identities:
                    return True
        if below[0] in ("sessions", "archived_sessions"):
            # Grok stores each native session and child result under its ID.
            if len(below) >= 3 and below[2] in identities or any(
                    component == "subagents" and index + 1 < len(below) and below[index + 1] in identities
                    for index, component in enumerate(below)):
                return True
            # Codex's dated rollout filenames end in the complete native UUID.
            name = below[-1]
            if name.endswith(".jsonl"):
                stem = name[:-6]
                native = re.sub(r"^rollout-(?:\d{4}-\d{2}-\d{2}[Tt]\d{2}-\d{2}-\d{2}(?:\.\d+)?-)?", "", stem)
                if stem in identities or stem.startswith("rollout-") and native in identities:
                    return True
            # This index can contain multiple children's transcript text.
            if len(below) == 2 and below[1].startswith("session_search.sqlite"):
                return True
        # Grok's shared diagnostic stream may include native child messages.
        if below == ["logs", "unified.jsonl"]:
            return True
    return False


def _mixed_history(parts, surviving):
    """Access-only classification of native mixed history; never an erase rule.

    Parent and unknown native histories may contain child prompts/results.
    A known surviving child's dedicated history remains readable. Match only
    native layouts, not a whole runtime or ordinary tool-result directories.
    """
    from engine.file_access import RUNTIME_HOMES, key
    prefixes = tuple(key(name) for name in RUNTIME_HOMES)
    for index, part in enumerate(parts):
        if not part.startswith(prefixes):
            continue
        below = parts[index + 1:]
        if below and below[0] in ('codex', 'claude', 'grok', 'qwen', 'runtime'):
            below = below[1:]
        if not below:
            continue
        name = below[-1]
        if below[:2] == ['.gemini', 'antigravity-cli']:
            relative = below[2:]
            if len(relative) == 1 and (re.fullmatch(r'conversation_summaries\.db(?:-(?:wal|shm|journal))?', name)
                    or name in ('jetbox_summaries_proto.pb', 'cli.log')):
                return True
            if len(relative) == 2 and relative[0] == 'log' and name.endswith('.log'):
                return True
            if len(relative) == 2 and relative[0] in ('conversations', 'annotations'):
                identity = re.sub(r'\.(?:db(?:-(?:wal|shm|journal))?|pbtxt)$', '', name)
                if identity != name:
                    return identity not in surviving
            if len(relative) >= 5 and relative[0] == 'brain' and relative[2] == '.system_generated':
                if relative[3] in ('logs', 'messages', 'steps', 'subagents'):
                    return relative[1] not in surviving
        if len(below) == 1:
            if re.fullmatch(r'(?:state|thread_history|logs|goals|queue|memories)_\d+\.sqlite(?:-(?:wal|shm|journal))?', name):
                return True
            if name in ('history.jsonl', 'session_index.jsonl'):
                return True
        if below[0] == 'projects':
            if 'subagents' in below and name.startswith('agent-') and name.endswith(('.jsonl', '.meta.json')):
                identity = re.sub(r'(?:\.meta)?\.jsonl?$', '', name[6:])
                return identity not in surviving
            if len(below) == 3 and name == 'sessions-index.json':
                return True
            if len(below) == 3 and name.endswith('.jsonl'):
                return name[:-6] not in surviving
            if len(below) == 4 and below[2] == 'chats' and name.endswith(('.jsonl', '.json')):
                return re.sub(r'\.jsonl?$', '', name) not in surviving
        if below[0] in ('sessions', 'archived_sessions'):
            if len(below) == 2 and name.startswith('session_search.sqlite'):
                return True
            if name.startswith('rollout-') and name.endswith('.jsonl'):
                native = re.sub(r'^rollout-(?:\d{4}-\d{2}-\d{2}[Tt]\d{2}-\d{2}-\d{2}(?:\.\d+)?-)?', '', name[:-6])
                # Saved native Codex exports can append a clone UUID.
                original = native.split('_', 1)[0]
                return native not in surviving and original not in surviving
            if len(below) == 3 and name == 'prompt_history.jsonl':
                return True
            if 'subagents' in below:
                index = below.index('subagents')
                if index + 1 < len(below) and name in ('output.json', 'chat_history.jsonl'):
                    return below[index + 1] not in surviving
            if len(below) == 4 and name in ('chat_history.jsonl', 'updates.jsonl', 'events.jsonl',
                                           'rewind_points.jsonl', 'summary.json', 'prompt_context.json'):
                return below[2] not in surviving
        if below == ['logs', 'unified.jsonl']:
            return True
    return False


def archived_native_path(path, scope):
    """Revoke dedicated child data and native mixed copies while archives exist."""
    location = _runtime_path(path, scope)
    if location is None:
        return False
    owner, parts = location
    try:
        identities, surviving = _authority(scope, owner)
    except (OSError, ValueError, TypeError):
        # Invalid authority cannot grant provider-history access. Ordinary
        # artifacts still do not match any of the native history layouts.
        identities = {part for part in parts if part}
        surviving = set()
    return bool(identities) and (_blocked(parts, identities) or _mixed_history(parts, surviving))


def contains_archived_native_history(path, scope):
    """Guard recursive searches/copies without denying ordinary directory lists.

    Inspect names only within the addressed chat. Resolve aliases inside that
    same chat, without following a link into another chat or a global home.
    """
    from engine.file_access import canonical, within
    from engine.project_layout import chat_dir
    target = Path(path)
    owner = chat_dir(canonical(scope["root"]), scope["chat_id"])
    if not (within(target, owner) or within(owner, target)):
        return False
    try:
        identities, surviving = _authority(scope, scope['chat_id'])
    except (OSError, ValueError, TypeError):
        # An invalid host journal cannot authorize recursive native history.
        # Ordinary artifacts still fail to match the access-only layouts.
        identities, surviving = {'invalid-native-authority'}, set()
    if not identities:
        return False
    pending = [target if within(target, owner) else owner]
    visited = set()
    while pending:
        directory = canonical(pending.pop())
        if directory in visited or not within(directory, owner):
            continue
        visited.add(directory)
        if not os.path.isdir(directory):
            continue
        with os.scandir(directory) as entries:
            for entry in entries:
                candidate = canonical(entry.path)
                if not within(candidate, owner):
                    continue
                location = _runtime_path(candidate, scope)
                if location and (_blocked(location[1], identities) or _mixed_history(location[1], surviving)):
                    return True
                if entry.is_dir():
                    pending.append(candidate)
    return False
