"""Selective parent transcript cleanup. Durable correlations contain no bodies."""
import copy
import hashlib
import json
from pathlib import Path
import re

REMOVED = '[Archived subagent data deleted.]'
DROP = object()
ID_KEYS = {'agentId', 'agent_id', 'subagent_id', 'child_session_id', 'receiver_thread_id', 'receiverThreadId', 'conversationId', 'task_id'}
CALL_KEYS = {'tool_call_id', 'toolCallId', 'tool_use_id', 'call_id', 'callId'}
# These are native receipt/notification fields, not arbitrary UUID substrings.
TAG = re.compile(r'<(?:task-id|agent_id|subagent_id)>\s*([^<\s]+)\s*</|(?:^|\n)(?:agentId|subagent_id|task_id):\s*([^\s]+)')


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def nodes(value):
    if isinstance(value, dict):
        yield value
        for item in value.values():
            yield from nodes(item)
    elif isinstance(value, list):
        for item in value:
            yield from nodes(item)


def refs(value, *, native_text=False):
    found = set()
    if isinstance(value, str) and native_text:
        found.update(next(v for v in match.groups() if v) for match in TAG.finditer(value))
    elif isinstance(value, (dict, list)):
        if isinstance(value, dict):
            found.update(item for key, item in value.items() if key in ID_KEYS and isinstance(item, str))
        for item in value.values() if isinstance(value, dict) else value:
            found.update(refs(item, native_text=native_text))
        if isinstance(value, dict):
            for key in ('output', 'arguments'):
                if isinstance(value.get(key), str) and value[key].startswith('{'):
                    try:
                        found.update(refs(json.loads(value[key])))
                    except ValueError:
                        pass
    return found


def call(node):
    for key in CALL_KEYS:
        if isinstance(node.get(key), str):
            return node[key]
    if node.get('type') == 'tool_use' or 'name' in node and any(key in node for key in ('args', 'arguments', 'input', 'response')):
        return node.get('id')
    return None


def unwrap(text):
    if text.startswith('<user_query>\n') and '\n</user_query>' in text:
        end = text.index('\n</user_query>')
        return text[13:end], text[:13], text[end:]
    return text, '', ''


def texts(value):
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [item['text'] for item in value if isinstance(item, dict) and isinstance(item.get('text'), str)]
    return []


def prompts(value):
    for node in nodes(value):
        if isinstance(node.get('prompt'), str):
            yield node['prompt']
        if isinstance(node.get('arguments'), str):
            try:
                yield from prompts(json.loads(node['arguments']))
            except ValueError:
                pass


def discover(rows, receipt, identities):
    calls, patches = set(receipt.get('calls', [])), list(receipt.get('patches', []))
    notifications = set(receipt.get('notifications', []))
    eligible = set(receipt.get('eligible', []))
    from engine.subagents import is_spawn_tool
    controls = {'send_message', 'send_input', 'resume_agent', 'close_agent', 'wait_agent', 'wait', 'read_subagent', 'resolve_subagent', 'task_stop', 'sendmessage'}
    for row in rows:
        for node in nodes(row):
            name = str(node.get('name') or node.get('title') or '').lower()
            if call(node) and (is_spawn_tool(name) or name.rsplit('__', 1)[-1] in controls):
                eligible.add(call(node))
    for row in rows:
        origin = row.get('origin') if isinstance(row.get('origin'), dict) else {}
        if row.get('subtype') == 'notification' or origin.get('kind') == 'task-notification':
            message = row.get('message') or {}
            for text in texts(message.get('content', message.get('parts'))):
                if refs(text, native_text=True) & identities:
                    notifications.add(digest(text))
        for node in nodes(row):
            if call(node) in eligible and refs(node) & identities:
                calls.add(call(node))
        candidates = {call(node) for node in nodes(row)} - {None}
        # Claude places the authoritative agentId beside message.tool_result.
        if len(candidates) == 1 and candidates <= eligible and refs(row) & identities:
            calls.update(candidates)
        # Qwen's background receipt precedes any child output and identifies
        # its task in a fixed native envelope, not in the child's answer.
        if row.get('type') == 'tool_result':
            for node in nodes(row):
                response = node.get('response')
                output = response.get('output') if isinstance(response, dict) else None
                if isinstance(output, str) and output.startswith('Background agent launched successfully.\ntask_id:'):
                    if refs(output, native_text=True) & identities and call(node):
                        calls.add(call(node))
    previous = []
    for row in rows:
        if row.get('type') == 'user':
            message = row.get('message') if isinstance(row.get('message'), dict) else row
            values = texts(message.get('content', message.get('parts')))
            if values:
                previous = values
        for node in nodes(row):
            if call(node) not in calls:
                continue
            for prompt in prompts(node):
                prompt = prompt.rstrip('\r\n')
                if not prompt:
                    continue
                count = len(prompt.splitlines())
                for text in previous:
                    body = unwrap(text)[0]
                    lines = body.splitlines()
                    if any('\n'.join(lines[n:n + count]) == prompt for n in range(len(lines) - count + 1)):
                        patch = {'source': digest(body), 'fragment': digest(prompt), 'lines': count}
                        if patch not in patches:
                            patches.append(patch)
                        # Claude's last-prompt index stores whitespace-flattened
                        # copies of this exact source, not an independent turn.
                        flattened = {'source': digest(' '.join(body.split())), 'fragment': digest(' '.join(prompt.split())), 'words': len(prompt.split())}
                        if flattened not in patches:
                            patches.append(flattened)
    return {'calls': sorted(calls), 'patches': patches, 'notifications': sorted(notifications), 'eligible': sorted(eligible)}


def patch_text(text, patches):
    body, prefix, suffix = unwrap(text)
    selected = [item for item in patches if item['source'] == digest(body)]
    if not selected:
        return text
    lines, erased = body.splitlines(keepends=True), set()
    for item in selected:
        if 'words' in item:
            words = body.split()
            count = item['words']
            for n in range(len(words) - count + 1):
                if digest(' '.join(words[n:n + count])) == item['fragment']:
                    return prefix + (' '.join(words[:n] + words[n + count:]) or REMOVED) + suffix
            continue
        count = item['lines']
        for n in range(len(lines) - count + 1):
            if digest(''.join(lines[n:n + count]).rstrip('\r\n')) == item['fragment']:
                erased.update(range(n, n + count))
    return prefix + (''.join(line for n, line in enumerate(lines) if n not in erased).rstrip('\r\n') or REMOVED) + suffix


def clean(value, receipt, identities, user=False, notification=False):
    if isinstance(value, str):
        if digest(value) in receipt.get('notifications', []):
            return REMOVED
        if notification and refs(value, native_text=True) & identities:
            return REMOVED
        return patch_text(value, receipt['patches']) if user else value
    if isinstance(value, list):
        return [result for item in value if (result := clean(item, receipt, identities, user, notification)) is not DROP]
    if not isinstance(value, dict):
        return value
    if call(value) in receipt['calls'] or any(isinstance(value.get(key), str) and value[key] in identities for key in ID_KEYS):
        return DROP
    user = user or value.get('type') in ('user', 'queue-operation') or value.get('sessionUpdate') == 'user_message_chunk'
    origin = value.get('origin') if isinstance(value.get('origin'), dict) else {}
    notification = notification or value.get('subtype') == 'notification' or origin.get('kind') == 'task-notification'
    result = {key: output for key, item in value.items()
              if (output := clean(item, receipt, identities, user or key in ('prompt', 'lastPrompt'), notification)) is not DROP}
    if isinstance(result.get('message'), dict):
        for key in ('content', 'parts'):
            if result['message'].get(key) == []:
                result['message'][key] = [{'type': 'text', 'text': REMOVED}] if key == 'content' else [{'text': REMOVED}]
    if value.get('method') == 'session/update' and not result.get('params', {}).get('update'):
        return DROP
    if value.get('type') in ('response_item', 'event_msg') and 'payload' not in result:
        return DROP
    if value.get('type') in ('assistant', 'tool_result') and not value.get('uuid') and not result.get('content') and not result.get('tool_calls'):
        return DROP
    return result


def layout(parts):
    from engine.native_runtime_delete import _home_parts
    for below in _home_parts(parts):
        if len(below) == 4 and below[0] == 'sessions' and below[-1] in ('chat_history.jsonl', 'updates.jsonl', 'events.jsonl'):
            return 'grok', below[2]
        if len(below) == 3 and below[0] == 'sessions' and below[-1] == 'prompt_history.jsonl':
            return 'grok-prompts', None
        if len(below) == 3 and below[0] == 'projects' and below[-1].endswith('.jsonl'):
            return 'claude', Path(below[-1]).stem
        if len(below) == 4 and below[0] == 'projects' and below[2] == 'chats' and below[-1].endswith('.jsonl'):
            return 'qwen', Path(below[-1]).stem
        if below and below[0] in ('sessions', 'archived_sessions') and below[-1].startswith('rollout-') and below[-1].endswith('.jsonl'):
            return 'codex', Path(below[-1]).stem
    return None


def project_grok(rows):
    users, answers, tools = [], [], []
    for row in rows:
        if row.get('type') == 'user':
            users.extend(unwrap(text)[0] for text in texts(row.get('content')) if text.startswith('<user_query>'))
        elif row.get('type') == 'assistant':
            answers.extend(texts(row.get('content')))
            tools.extend(item['name'] for item in row.get('tool_calls', []) if isinstance(item, dict) and isinstance(item.get('name'), str))
    return '\n\n'.join('\n'.join(group) for group in (users, answers, tools) if group)


def reconcile(scope, journal, targets, identities):
    from engine import native_child_generations as generations
    from engine.native_runtime_delete import _regular, _rewrite, pending_file
    from engine.project_layout import chat_dir
    from engine.subagent_store import atomic_json
    owner = chat_dir(scope['root'], scope['chat_id'])
    receipts = copy.deepcopy(journal.get('nativeDeletionReferences', {}))
    loaded, pending, projections = [], [], {}
    for kind, path in targets:
        if kind != 'parent':
            continue
        info = layout(path.relative_to(owner).parts)
        if info[1] in identities:
            continue
        try:
            _regular(path)
            raw = path.read_bytes()
            lines = raw.splitlines(keepends=True)
            rows = [json.loads(line) if line.strip() else {} for line in lines]
            if any(not isinstance(row, dict) for row in rows):
                raise ValueError('Unknown native parent transcript row.')
            if info[0] == 'codex':
                identity = next((row.get('payload', {}).get('id') for row in rows if row.get('type') == 'session_meta'), None)
                if not isinstance(identity, str):
                    raise ValueError('Codex rollout has no native session identity.')
                if identity in identities:
                    path.unlink()
                    continue
                info = 'codex', identity
            loaded.append((path, info, raw, lines, rows))
        except (OSError, ValueError) as error:
            pending.append({'path': str(path.relative_to(owner)), 'reason': str(error)})
    # Result streams and canonical history can occur in either directory order.
    for _ in range(2):
        for _, (provider, identity), _, _, rows in loaded:
            if identity:
                name = provider + ':' + identity
                receipts[name] = discover(rows, receipts.get(name, {}), identities)
    receipts = {key: value for key, value in receipts.items() if value['calls'] or value['patches'] or value.get('notifications')}
    if receipts != journal.get('nativeDeletionReferences', {}):
        journal['nativeDeletionReferences'] = receipts
        atomic_json(generations.path(scope), journal)
    failed = set()
    for path, (provider, identity), raw, lines, rows in loaded:
        result, sanitized = [], []
        for line, row in zip(lines, rows):
            name = ('grok' if provider == 'grok-prompts' else provider) + ':' + str(identity or row.get('session_id'))
            value = clean(row, receipts.get(name, {'calls': [], 'patches': []}), identities)
            if value is not DROP:
                sanitized.append(value)
                result.append(line if value == row else (json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n').encode())
        try:
            output = b''.join(result)
            if output != raw:
                _rewrite(path, raw, output, owner)
            if provider == 'grok' and path.name == 'chat_history.jsonl' and 'grok:' + identity in receipts:
                projections[(path.parents[2] / 'session_search.sqlite', identity)] = project_grok(sanitized)
        except (OSError, ValueError) as error:
            failed.add((path.parents[2] / 'session_search.sqlite', identity))
            pending.append(pending_file(owner, path, error))
    for key in failed:
        projections.pop(key, None)
    return pending, projections


def clean_codex_cache(connection, receipts, identities):
    """Projected native tool items carry the same call ID as their rollout."""
    tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    for table in ('thread_items', 'thread_realtime_items'):
        if table not in tables:
            continue
        columns = {row[1] for row in connection.execute('PRAGMA table_info("' + table + '")')}
        if not {'thread_id', 'item_id', 'item_json'} <= columns:
            continue
        for thread, identity, raw in connection.execute('SELECT thread_id,item_id,item_json FROM "' + table + '"').fetchall():
            receipt = receipts.get('codex:' + thread, {'calls': [], 'patches': []})
            item = json.loads(raw)
            # Native app-server item IDs for collab tools are call IDs.
            selected = item.get('type') == 'collabAgentToolCall' and identity in receipt['calls']
            value = DROP if selected else clean(item, receipt, identities)
            if value is DROP:
                value = {'type': 'agentMessage', 'id': identity, 'text': REMOVED}
            if value != item:
                connection.execute('UPDATE "' + table + '" SET item_json=? WHERE thread_id=? AND item_id=?',
                                   (json.dumps(value, ensure_ascii=False), thread, identity))
