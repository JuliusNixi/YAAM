"""Selective AGY native history erasure using its compiled protobuf descriptors.

The field map is extracted from the hash-verified public CLI distribution (see
native_agy_schema.json). Unknown fields retain their exact bytes. No guessed
field numbers, protobuf string search/replacement, or live database writes.
"""
import json
import hashlib
import base64
import re
import sqlite3
import os
import shutil
from pathlib import Path

SCHEMA = json.loads(Path(__file__).with_name('native_agy_schema.json').read_text())['messages']
REMOVED = '[Archived subagent data deleted.]'


def varint(raw, index):
    value = 0
    for shift in range(0, 70, 7):
        if index >= len(raw):
            raise ValueError('Truncated native protobuf varint.')
        byte = raw[index]; index += 1
        value |= (byte & 127) << shift
        if byte < 128:
            if value > 2**64 - 1:
                break
            return value, index
    raise ValueError('Invalid native protobuf varint.')


def encode(value):
    out = bytearray()
    while value > 127:
        out.append((value & 127) | 128); value >>= 7
    out.append(value)
    return bytes(out)


class Message:
    """Wire-preserving reader; only schema-identified fields can be changed."""
    def __init__(self, raw, name):
        self.name, self.fields = name, []
        self.schema = SCHEMA.get(name, {})
        by_number = {v[0]: (k, v) for k, v in self.schema.items()}
        index = 0
        while index < len(raw):
            start = index
            tag, index = varint(raw, index)
            number, wire = tag >> 3, tag & 7
            if not 0 < number < 2**29:
                raise ValueError('Invalid native protobuf field.')
            if wire == 0:
                value, index = varint(raw, index)
            elif wire in (1, 5):
                size = 8 if wire == 1 else 4
                value = raw[index:index + size]; index += size
            elif wire == 2:
                size, index = varint(raw, index)
                value = raw[index:index + size]; index += size
            else:
                raise ValueError('Unsupported native protobuf wire format.')
            if index > len(raw):
                raise ValueError('Truncated native protobuf field.')
            key, spec = by_number.get(number, (None, None))
            if spec and spec[1] in (9, 11, 12) and wire != 2:
                raise ValueError('Native protobuf schema mismatch.')
            self.fields.append([key, number, wire, value, raw[start:index], False])

    def values(self, key):
        return [f[3] for f in self.fields if f[0] == key]

    def text(self, key):
        values = self.values(key)
        if len(values) > 1:
            raise ValueError('Ambiguous native protobuf singular field.')
        return values[0].decode('utf-8') if values else ''

    def children(self, key):
        return [Message(value, self.schema[key][2]) for value in self.values(key)]

    def change(self, key, transform):
        for field in self.fields:
            if field[0] != key:
                continue
            value = transform(field[3])
            if value != field[3]:
                field[3], field[5] = value, True

    def set_text(self, key, value):
        self.change(key, lambda _: value.encode())

    def visit(self, key, transform):
        def one(raw):
            child = Message(raw, self.schema[key][2]); transform(child)
            return child.bytes()
        self.change(key, one)

    def bytes(self):
        out = []
        for _, number, wire, value, original, changed in self.fields:
            if not changed:
                out.append(original)
            elif value is not None:
                if wire != 2:
                    raise ValueError('Only native length-delimited fields are editable.')
                out.append(encode(number << 3 | wire) + encode(len(value)) + value)
        return b''.join(out)

    def dump(self):
        out = {}
        for key, _, wire, value, _, _ in self.fields:
            if not key:
                continue
            spec = self.schema[key]
            if spec[1] == 11 and spec[2] in SCHEMA:
                value = Message(value, spec[2]).dump()
            elif spec[1] == 9:
                value = value.decode('utf-8')
            elif wire == 2:
                value = {'bytes': len(value)}
            out.setdefault(key, []).append(value)
        return out


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                    separators=(',', ':')).encode()).hexdigest()


def spec_key(spec):
    if isinstance(spec, Message):
        return fingerprint([spec.text(k) for k in ('type_name', 'role', 'initial_prompt')])
    if not isinstance(spec, dict):
        raise ValueError('Unknown native subagent specification.')
    return fingerprint([spec.get(k, '') for k in ('TypeName', 'Role', 'Prompt')])


def nested_steps(step):
    yield step
    for generic in step.children('generic'):
        for result in generic.children('result'):
            for payload in result.children('payload'):
                if payload.text('type_url') == 'type.googleapis.com/gemini_coder.Step':
                    for raw in payload.values('value'):
                        yield from nested_steps(Message(raw, 'gemini_coder.Step'))


def tool_calls(step):
    for metadata in step.children('metadata'):
        for key in ('tool_call', 'modified_tool_call'):
            yield from metadata.children(key)
    for response in step.children('planner_response'):
        yield from response.children('tool_calls')


def notification(message, identities):
    sender = message.text('sender')
    if sender in identities:
        return True
    content = message.text('content')
    return sender == 'system' and any(content.startswith('Subagent ' + identity + ' has ')
                                      for identity in identities)


def _maintenance_envelope(text):
    outer = '<USER_REQUEST>\n'
    offset = len(outer) if text.startswith(outer) else 0
    prefix = '[YAAM native parent context maintenance]\n'
    if not text[offset:].startswith(prefix):
        return None
    begin = offset + len(prefix)
    value, end = json.JSONDecoder().raw_decode(text, begin)
    creation = value.get('nativeCreation') if isinstance(value, dict) else None
    if isinstance(creation, dict) and creation.get('tool') == 'invoke_subagent':
        return value, creation, begin, end
    return None


def _maintenance_input(step):
    bodies = [value.text(key) for value in step.children('user_input')
              for key in ('query', 'user_response') if value.text(key)]
    envelopes = [_maintenance_envelope(body) for body in bodies]
    if not any(envelopes):
        return False
    if not all(envelopes) or any(item[1] != envelopes[0][1] for item in envelopes):
        raise ValueError('Native AGY host maintenance input is ambiguous.')
    return True


def discover(steps, identities, receipt, origins):
    """Correlate native invoke results with native spawn metadata, never prose."""
    receipt.setdefault('calls', {})
    receipt.setdefault('steps', {})
    receipt.setdefault('specs', [])
    receipt.setdefault('messages', [])
    receipt.setdefault('inputHashes', {})
    receipt.setdefault('inputs', {})
    receipt.setdefault('plannerCalls', {})
    for index, outer in steps.items():
        if outer.values('user_input') and not _maintenance_input(outer):
            # Older receipts mapped ordinary inputs too. Drop that unnecessary
            # mapping so a later deletion/retry can handle several independent
            # calls in the same user turn. Spawn ownership still comes from
            # call ID, native UUID, specification and spawnStepIndex below.
            receipt['inputs'].pop(str(index), None)
        for raw in outer.values('user_input'):
            key = hashlib.sha256(raw).hexdigest()
            receipt['inputHashes'].setdefault(key, [])
            receipt['inputHashes'][key] = sorted(set(receipt['inputHashes'][key]) | {index})
        if outer.children('planner_response'):
            receipt['plannerCalls'][str(index)] = [call.text('id') for call in tool_calls(outer)]
        for step in nested_steps(outer):
            calls = list(tool_calls(step))
            for invoke in step.children('invoke_subagent'):
                specs, results = invoke.children('subagents'), invoke.children('results')
                if not specs and not results:
                    continue
                if len(specs) != len(results) or len(calls) != 1 or calls[0].text('name') != 'invoke_subagent':
                    raise ValueError('Native AGY invocation/result correlation is ambiguous.')
                selected = []
                call_id = calls[0].text('id')
                prior = receipt['calls'].get(call_id, {})
                for spec, result in zip(specs, results):
                    identity = result.text('conversation_id')
                    if identity not in identities:
                        continue
                    origin = origins.get(identity)
                    # After a successful first pass the native origin file may
                    # already be erased. The durable hash-only receipt remains.
                    known = identity in prior.get('removed', [])
                    if not known and (not origin or origin.get('spawnStepIndex') != index or
                            (origin.get('subagentDescriptor') or {}).get('typeName') != spec.text('type_name') or
                            (origin.get('subagentDescriptor') or {}).get('role', '') != spec.text('role')):
                        raise ValueError('Native AGY child origin does not match its spawnStepIndex/specification.')
                    selected.append(identity)
                if selected:
                    identity = calls[0].text('id')
                    if not identity:
                        raise ValueError('Native AGY invocation has no call identity.')
                    version = {'specs': [spec_key(s) for s in specs],
                               'ids': [r.text('conversation_id') for r in results]}
                    versions = list(prior.get('versions', []))
                    if versions and any(ident not in versions[0]['ids'] or
                            key != versions[0]['specs'][versions[0]['ids'].index(ident)]
                            for ident, key in zip(version['ids'], version['specs'])):
                        raise ValueError('Native AGY spawn correlation changed on replay.')
                    if version not in versions:
                        versions.append(version)
                    proposal = {'kind': 'spawn', 'versions': versions,
                                'removed': sorted(set(prior.get('removed', [])) | set(selected))}
                    receipt['calls'][identity] = proposal
                    receipt['steps'][str(index)] = {'kind': 'spawn', 'call': identity}
                    previous = [i for i in steps if i < index and steps[i].values('user_input')]
                    if previous and _maintenance_input(steps[max(previous)]):
                        source = str(max(previous))
                        existing = receipt['inputs'].get(source)
                        if existing and existing != identity:
                            raise ValueError('Native AGY input maps to multiple spawn calls; erasure is ambiguous.')
                        receipt['inputs'][source] = identity
            for call in calls:
                name = call.text('name').rsplit('__', 1)[-1].lower()
                if name not in {'send_message', 'manage_subagents', 'read_subagent', 'resolve_subagent'}:
                    continue
                args = json.loads(call.text('arguments_json') or '{}')
                if not isinstance(args, dict):
                    raise ValueError('Invalid native AGY control arguments.')
                if any(args.get(k) in identities for k in ('Recipient', 'id', 'subagent_id') if isinstance(args.get(k), str)):
                    receipt['calls'][call.text('id')] = {'kind': 'control'}
                    if step.children('generic'):
                        receipt['steps'][str(index)] = {'kind': 'control', 'call': call.text('id')}
            for system in step.children('system_message'):
                for message in system.children('agent_message'):
                    if notification(message, identities):
                        receipt['steps'][str(index)] = {'kind': 'notification'}
                        receipt['messages'] = sorted(set(receipt['messages']) | {message.text('id')})
    return receipt


def clean_args(name, args, receipt, rule=None):
    if not isinstance(args, dict):
        raise ValueError('Unknown native AGY argument object.')
    rule = rule or {}
    if name == 'invoke_subagent' and rule.get('kind') == 'spawn' and isinstance(args.get('Subagents'), list):
        keys = [spec_key(spec) for spec in args['Subagents']]
        versions = list(rule['versions'])
        for version in list(versions):
            kept = [(key, identity) for key, identity in zip(version['specs'], version['ids']) if identity not in rule['removed']]
            versions.append({'specs': [v[0] for v in kept], 'ids': [v[1] for v in kept]})
        matches = {tuple(version['ids']) for version in versions if version['specs'] == keys}
        if len(matches) != 1:
            raise ValueError('Native AGY spawn arguments do not match their call/UUID positions.')
        return {**args, 'Subagents': [spec for spec, identity in zip(args['Subagents'], next(iter(matches))) if identity not in rule['removed']]}
    if rule.get('kind') == 'control':
        return {key: value if key in ('Recipient', 'id', 'subagent_id') else REMOVED for key, value in args.items()}
    return args


def clean_call(call, receipt):
    rule = receipt['calls'].get(call.text('id'))
    if not rule:
        return
    for key in ('arguments_json', 'original_arguments_json'):
        value = call.text(key)
        if value:
            args = json.loads(value)
            cleaned = clean_args(call.text('name'), args, receipt, rule)
            if cleaned != args:
                call.set_text(key, json.dumps(cleaned, ensure_ascii=False, separators=(',', ':')))


def spawn_result(text, identities):
    """Native fixed envelope; parse each receipt separately for batched spawns."""
    prefix = 'Created the following subagents:\n'
    start = text.find(prefix)
    if start < 0:
        return text
    # Only native result fields call this function. Preserve timestamps and
    # sibling JSON verbatim instead of deleting a whole multi-child result.
    cursor = start + len(prefix); pieces = [text[:cursor]]
    decoder = json.JSONDecoder()
    while cursor < len(text):
        match = re.match(r'\s*', text[cursor:]); begin = cursor + len(match[0])
        if begin >= len(text) or text[begin] != '{':
            pieces.append(text[cursor:]); break
        value, end = decoder.raw_decode(text, begin)
        if not isinstance(value, dict) or not isinstance(value.get('conversationId'), str):
            raise ValueError('Unknown native AGY creation receipt.')
        if value['conversationId'] not in identities:
            pieces.append(text[cursor:end])
        cursor = end
    return ''.join(pieces)


def host_input(text, receipt, identities, index):
    # YAAM maintenance envelopes are host-authored. User prose merely quoting
    # a child UUID (or an identical fragment elsewhere) must remain unchanged.
    outer = '<USER_REQUEST>\n'
    offset = len(outer) if text.startswith(outer) else 0
    body = text[offset:]
    envelope = _maintenance_envelope(text)
    if envelope:
        value, creation, begin, end = envelope
        args = creation.get('arguments')
        rule = receipt['calls'].get(receipt['inputs'].get(str(index)), {})
        cleaned = clean_args('invoke_subagent', args, receipt, rule)
        if cleaned != args:
            creation['arguments'] = cleaned
            return text[:begin] + json.dumps(value, ensure_ascii=False) + text[end:]
    prefix = '[YAAM subagent state changes]\n'
    if body.startswith(prefix):
        begin = offset + len(prefix)
        rows, end = json.JSONDecoder().raw_decode(text, begin)
        if isinstance(rows, list):
            kept = [row for row in rows if not isinstance(row, dict) or row.get('id') not in identities]
            if kept != rows:
                return text[:begin] + json.dumps(kept, ensure_ascii=False) + text[end:]
    return text


def clean_step(step, index, receipt, identities):
    rule = receipt['steps'].get(str(index), {})
    step.visit('metadata', lambda metadata: [metadata.visit(key, lambda call: clean_call(call, receipt))
                                          for key in ('tool_call', 'modified_tool_call')])
    step.visit('planner_response', lambda response: response.visit('tool_calls', lambda call: clean_call(call, receipt)))
    def user(value):
        for key in ('query', 'user_response'):
            value.set_text(key, host_input(value.text(key), receipt, identities, index))
        value.visit('items', lambda item: item.set_text('text', host_input(item.text('text'), receipt, identities, index)))
    step.visit('user_input', user)
    if rule.get('kind') == 'notification':
        # This entire system payload is a native child notification, not the
        # planner response which follows it. Keep step indices/timing intact.
        step.change('system_message', lambda _: b'')
    def invoke(value):
        specs, results = value.children('subagents'), value.children('results')
        if len(specs) != len(results):
            raise ValueError('Native AGY invocation list lengths differ.')
        flags = iter([result.text('conversation_id') in identities for result in results])
        value.change('subagents', lambda raw: None if next(flags) else raw)
        value.change('results', lambda raw: None if Message(raw, 'exa.cortex_pb.SubagentResult').text('conversation_id') in identities else raw)
    step.visit('invoke_subagent', invoke)
    def generic(value):
        def arg(entry):
            key, text = entry.text('key'), entry.text('value')
            if rule.get('kind') == 'spawn' and key == 'Subagents':
                specs = json.loads(text)
                cleaned = clean_args('invoke_subagent', {'Subagents': specs}, receipt, receipt['calls'][rule['call']])['Subagents']
                if cleaned != specs:
                    entry.set_text('value', json.dumps(cleaned, ensure_ascii=False, separators=(',', ':')))
            elif rule.get('kind') == 'control' and key not in ('Recipient', 'id', 'subagent_id'):
                entry.set_text('value', REMOVED)
        value.visit('args', arg)
        def result(result):
            if rule.get('kind') == 'spawn':
                result.set_text('result', spawn_result(result.text('result'), identities))
            elif rule.get('kind') == 'control':
                result.set_text('result', REMOVED)
                result.change('step_render_info', lambda _: b'')
                result.change('media', lambda _: None)
            def payload(payload):
                if payload.text('type_url') == 'type.googleapis.com/gemini_coder.Step':
                    def rewrite(raw):
                        inner = Message(raw, 'gemini_coder.Step'); clean_step(inner, index, receipt, identities)
                        return inner.bytes()
                    payload.change('value', rewrite)
                elif rule:
                    raise ValueError('Unknown native AGY result payload schema; erasure is pending.')
            result.visit('payload', payload)
        value.visit('result', result)
    step.visit('generic', generic)
    return step


def clean_prompt(value, receipt, identities):
    index = (value.values('step_idx') or [0])[0]
    rule = receipt['steps'].get(str(index), {})
    value.visit('tool_calls', lambda call: clean_call(call, receipt))
    source = (value.values('source') or [0])[0]
    text = value.text('prompt')
    if rule.get('kind') == 'notification' and source == 1:
        value.set_text('prompt', REMOVED)
    elif source == 4 and value.text('tool_call_id') in receipt['calls']:
        kind = receipt['calls'][value.text('tool_call_id')]['kind']
        value.set_text('prompt', spawn_result(text, identities) if kind == 'spawn' else REMOVED)
    elif source == 1:
        value.set_text('prompt', host_input(text, receipt, identities, index))


def edit_database(path, identities, receipt, origins, persist):
    """Called exclusively on native_sqlite_delete's private durable stage."""
    connection = sqlite3.connect(path.as_uri() + '?mode=rw', uri=True)
    try:
        tables = {r[0] for r in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {'steps', 'trajectory_meta', 'gen_metadata'} <= tables:
            raise ValueError('Unknown AGY protobuf database schema; erasure is pending.')
        owners = {row[0] for row in connection.execute('SELECT cascade_id FROM trajectory_meta')}
        if owners != {path.stem}:
            raise ValueError('Native AGY parent conversation/database identity mismatch.')
        records = list(connection.execute('SELECT idx,step_type,status,step_payload,metadata FROM steps ORDER BY idx'))
        steps = {}
        for index, step_type, status, raw, metadata in records:
            step = Message(raw, 'gemini_coder.Step')
            if step.values('type') != [step_type] or step.values('status') != [status]:
                raise ValueError('Native AGY protobuf step/schema identity mismatch.')
            if metadata is not None and step.values('metadata') != [metadata]:
                raise ValueError('Native AGY duplicate step metadata differs.')
            steps[index] = step
        discover(steps, identities, receipt, origins)
        persist()  # identity/hash-only correlations BEFORE any publication
        connection.execute('PRAGMA secure_delete=ON')
        connection.execute('BEGIN IMMEDIATE')
        for index, _, _, raw, metadata in records:
            step = clean_step(steps[index], index, receipt, identities)
            if step.bytes() != raw:
                connection.execute('UPDATE steps SET step_payload=?,metadata=? WHERE idx=?',
                                   (step.bytes(), (step.values('metadata') or [None])[0], index))
        for index, raw in list(connection.execute('SELECT idx,data FROM gen_metadata')):
            value = Message(raw, 'exa.cortex_pb.CortexStepGeneratorMetadata')
            value.visit('chat_model', lambda chat: chat.visit('message_prompts', lambda item: clean_prompt(item, receipt, identities)))
            if value.text('prompt_debug_str'):
                raise ValueError('AGY prompt_debug_str has no step ownership; erasure remains pending.')
            if value.bytes() != raw:
                connection.execute('UPDATE gen_metadata SET data=?,size=? WHERE idx=?', (value.bytes(), len(value.bytes()), index))
        connection.commit()
        connection.execute('VACUUM')
        if connection.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0]:
            raise BlockingIOError('AGY private SQLite checkpoint is busy.')
    finally:
        connection.close()


def projection(short, full):
    """Verify a native truncation is an exact prefix/suffix projection."""
    if short == full:
        return True
    if not isinstance(short, str) or not isinstance(full, str):
        return False
    match = re.search(r'\n<truncated (\d+) bytes>(?:\n)?', short)
    if not match:
        return False
    prefix, suffix = short[:match.start()], short[match.end():]
    return (full.startswith(prefix) and full.endswith(suffix) and
            len(full.encode()) == len(prefix.encode()) + len(suffix.encode()) + int(match[1]))


def verify_projection(short, full):
    short = dict(short)
    truncated = short.pop('truncated_fields', [])
    if not isinstance(truncated, list) or not set(truncated) <= {'content', 'tool_calls'}:
        raise ValueError('Unknown native AGY truncation metadata.')
    if set(short) != set(full):
        raise ValueError('Native AGY short/full transcript fields differ.')
    for key in short:
        if short[key] == full[key]:
            continue
        if key == 'content' and projection(short[key], full[key]):
            continue
        if key == 'tool_calls' and len(short[key]) == len(full[key]):
            for brief, complete in zip(short[key], full[key]):
                if set(brief) != set(complete) or brief.get('name') != complete.get('name') or set(brief['args']) != set(complete['args']):
                    raise ValueError('Native AGY short/full tool identity differs.')
                for arg, value in complete['args'].items():
                    variants = [json.dumps(value, ensure_ascii=ascii_, sort_keys=sorted_, separators=(',', ':'))
                                for ascii_ in (False, True) for sorted_ in (False, True)]
                    if not any(projection(brief['args'][arg], encoded) for encoded in variants):
                        raise ValueError('Native AGY truncated argument is not an exact native full projection.')
            continue
        raise ValueError('Native AGY short/full transcript projection is unverified.')


def clean_row(row, receipt, identities, full=None):
    if not isinstance(row, dict) or not isinstance(row.get('step_index'), int):
        raise ValueError('Unknown native AGY transcript row.')
    if full is not None:
        complete = clean_row(full, receipt, identities)
        if complete == full:
            return row  # parent prose and sibling rows keep their exact bytes
        verify_projection(row, full)
        result = dict(complete)
        if 'tool_calls' in result:
            result['tool_calls'] = [{**call, 'args': {key: json.dumps(value, ensure_ascii=False, separators=(',', ':'))
                                                    for key, value in call['args'].items()}}
                                    for call in result['tool_calls']]
        return result
    rule = receipt['steps'].get(str(row['step_index']), {})
    result = dict(row)
    if row.get('type') == 'PLANNER_RESPONSE':
        calls = []
        for position, call in enumerate(row.get('tool_calls', [])):
            if not isinstance(call, dict) or not isinstance(call.get('args'), dict):
                raise ValueError('Unknown native AGY transcript tool call.')
            name, args = call.get('name'), call['args']
            # transcript.jsonl uses JSON-encoded argument values; the full
            # transcript uses their actual types. Preserve the native shape.
            encoded = name == 'invoke_subagent' and isinstance(args.get('Subagents'), str)
            actual = {key: json.loads(value) for key, value in args.items()} if encoded else args
            kind = None
            if name in ('send_message', 'read_subagent', 'resolve_subagent'):
                for key in ('Recipient', 'id', 'subagent_id'):
                    value = actual.get(key)
                    if isinstance(value, str) and value.startswith('"'):
                        try:
                            value = json.loads(value)
                        except ValueError:
                            pass
                    if value in identities if isinstance(value, str) else False:
                        kind = 'control'
            ids = receipt.get('plannerCalls', {}).get(str(row['step_index']), [])
            rule = receipt['calls'].get(ids[position], {}) if position < len(ids) else {}
            cleaned = clean_args(name, actual, receipt, rule or {'kind': kind})
            if cleaned != actual:
                cleaned = {key: json.dumps(value, ensure_ascii=False, separators=(',', ':')) for key, value in cleaned.items()} if encoded else cleaned
                calls.append({**call, 'args': cleaned})
            else:
                calls.append(call)
        if calls != row.get('tool_calls', []):
            result['tool_calls'] = calls
    text = row.get('content')
    if isinstance(text, str):
        if rule.get('kind') == 'notification' and row.get('type') == 'SYSTEM_MESSAGE':
            result['content'] = REMOVED
        elif rule.get('kind') == 'control' and row.get('type') == 'GENERIC':
            result['content'] = REMOVED
        elif rule.get('kind') == 'spawn' and row.get('type') == 'GENERIC':
            result['content'] = spawn_result(text, identities)
        elif row.get('type') == 'USER_INPUT':
            result['content'] = host_input(text, receipt, identities, row['step_index'])
    return result


def clean_message(row, receipt, identities, parent):
    if not isinstance(row, dict):
        raise ValueError('Unknown AGY native message.')
    if row.get('recipient') != parent:
        raise ValueError('Native AGY message belongs to a different parent conversation.')
    result = dict(row)
    selected = (row.get('id') in receipt['messages'] or row.get('sender') in identities or
                row.get('sender') == 'system' and isinstance(row.get('content'), str) and
                any(row['content'].startswith('Subagent ' + identity + ' has ') for identity in identities))
    if selected:
        result['content'] = REMOVED
        result.pop('stepPayload', None)
        result.pop('renderDetails', None)
    elif 'stepPayload' in row:
        # Native message payloads retain sourceMetadata.tool.stepIndex. A
        # missing origin is not permission to guess at a step's ownership.
        source = row.get('sourceMetadata') or {}
        origin = source.get('tool') if isinstance(source, dict) else None
        if isinstance(origin, dict) and origin.get('conversationId') not in (None, parent):
            raise ValueError('Native AGY message payload belongs to a different source conversation.')
        raw = base64.b64decode(row['stepPayload'], validate=True)
        step = Message(raw, 'gemini_coder.Step')
        if isinstance(origin, dict) and isinstance(origin.get('stepIndex'), int):
            index = origin['stepIndex']
        elif row.get('sender') == 'user' and len(step.values('user_input')) == 1:
            matches = receipt.get('inputHashes', {}).get(hashlib.sha256(step.values('user_input')[0]).hexdigest(), [])
            if len(matches) != 1:
                raise ValueError('Native AGY message input payload has no unique authoritative source step.')
            index = matches[0]
        else:
            raise ValueError('Native AGY message stepPayload has no authoritative source step.')
        clean_step(step, index, receipt, identities)
        if step.bytes() != raw:
            result['stepPayload'] = base64.b64encode(step.bytes()).decode()
    return result


def brain_edits(brain, receipt, identities):
    """Preflight every derived copy before writing; return exact byte rewrites."""
    from engine.native_sqlite_delete import read_private
    edits = []
    system = brain / '.system_generated'
    for directory in (brain, system, system / 'logs', system / 'messages', system / 'steps',
                      system / 'logs/chunks', system / 'logs/chunks/transcript', system / 'logs/chunks/transcript_full'):
        if directory.exists() and (directory.resolve() != directory or not directory.is_dir()):
            raise ValueError('Unsafe native AGY derived-copy directory.')
    try:
        full_raw, _ = read_private(system / 'logs' / 'transcript_full.jsonl')
        full_rows = [json.loads(line) for line in full_raw.splitlines() if line.strip()]
        full = {row['step_index']: row for row in full_rows}
        if len(full) != len(full_rows):
            raise ValueError('Native AGY full transcript repeats step indices.')
    except FileNotFoundError:
        full = {}
    for name in ('transcript', 'transcript_full'):
        path = system / 'logs' / (name + '.jsonl')
        try:
            raw, _ = read_private(path)
        except FileNotFoundError:
            continue
        output = []
        for line in raw.splitlines(keepends=True):
            if not line.strip():
                output.append(line); continue
            row = json.loads(line)
            cleaned = clean_row(row, receipt, identities, full.get(row.get('step_index')) if name == 'transcript' else None)
            output.append(line if cleaned == row else json.dumps(cleaned, ensure_ascii=False, separators=(',', ':')).encode() + b'\n')
        output = b''.join(output)
        if output != raw:
            edits.append((path, raw, output))
        directory = system / 'logs' / 'chunks' / name
        if directory.exists():
            chunks = sorted(directory.iterdir())
            if any(not re.fullmatch(r'\d{8}\.jsonl', p.name) for p in chunks):
                raise ValueError('Unknown native AGY transcript chunk layout.')
            copies = [read_private(p)[0] for p in chunks]
            joined = b''.join(copies)
            # On retry the main transcript may already have been published.
            # Reparse the original complete chunk stream independently.
            chunk_output = b''.join(line if (clean := clean_row(json.loads(line), receipt, identities,
                                    full.get(json.loads(line).get('step_index')) if name == 'transcript' else None)) == json.loads(line)
                                    else json.dumps(clean, ensure_ascii=False, separators=(',', ':')).encode() + b'\n'
                                    for line in joined.splitlines(keepends=True) if line.strip())
            if chunk_output != output:
                raise ValueError('Native AGY transcript chunks disagree with their authoritative transcript.')
            cursor = 0
            for path, previous in zip(chunks, copies):
                piece = chunk_output[cursor:cursor + len(previous)]; cursor += len(previous)
                if piece != previous:
                    edits.append((path, previous, piece))
            if cursor < len(chunk_output):
                raise ValueError('Native AGY sanitized transcript unexpectedly grew beyond chunk capacity.')
    messages = system / 'messages'
    if messages.exists():
        for path in sorted(messages.glob('*.json')):
            if path.name == 'read.json':
                continue  # native message identity index, no content
            raw, _ = read_private(path); row = json.loads(raw)
            cleaned = clean_message(row, receipt, identities, brain.name)
            if cleaned != row:
                edits.append((path, raw, json.dumps(cleaned, ensure_ascii=False).encode()))
    for index, rule in receipt['steps'].items():
        path = system / 'steps' / index / 'output.txt'
        try:
            raw, _ = read_private(path)
        except FileNotFoundError:
            continue
        if rule['kind'] == 'spawn':
            output = spawn_result(raw.decode(), identities).encode()
        elif rule['kind'] == 'control':
            output = REMOVED.encode()
        else:
            continue
        if output != raw:
            edits.append((path, raw, output))
    return edits


def observer_edits(home, parent, receipt, identities):
    from engine.native_sqlite_delete import read_private
    path = home / 'yaam-tui' / 'receipts.jsonl'
    try:
        raw, _ = read_private(path)
    except FileNotFoundError:
        return []
    out = []
    for line in raw.splitlines(keepends=True):
        if not line.strip():
            out.append(line); continue
        row = json.loads(line)
        if not isinstance(row, dict):
            raise ValueError('Unknown AGY host observation format.')
        if row.get('nativeId') in identities:
            continue
        cleaned = dict(row)
        if row.get('nativeId') == parent:
            if isinstance(row.get('rows'), list):
                cleaned['rows'] = [clean_row(value, receipt, identities) for value in row['rows']]
            event = row.get('event')
            if isinstance(event, dict) and isinstance(event.get('toolCall'), dict):
                call = event['toolCall']; rule = receipt['steps'].get(str(event.get('stepIdx')), {})
                args = call.get('args')
                if isinstance(args, dict):
                    cleaned['event'] = {**event, 'toolCall': {**call, 'args': clean_args(call.get('name'), args, receipt, receipt['calls'].get(rule.get('call'), {}))}}
            if cleaned != row:
                # Hashes attest the old transcript and must never authenticate
                # this redacted historical observation after a later replay.
                cleaned.pop('transcriptSha256', None)
                cleaned.pop('firstRowSha256', None)
                cleaned['archivedDataDeleted'] = True
        out.append(line if cleaned == row else json.dumps(cleaned, ensure_ascii=False, separators=(',', ':')).encode() + b'\n')
    result = b''.join(out)
    return [(path, raw, result)] if result != raw else []


def stage_copies(owner, path, edits=None, selection=()):
    """Crash-safe derived-copy publication, containing only sanitized bytes."""
    from engine.native_sqlite_delete import read_private, sync_folder
    from engine.native_runtime_delete import _rewrite
    tag = hashlib.sha256(str(path.relative_to(owner)).encode()).hexdigest()[:32]
    from engine.project_layout import chat_scratch
    stage = chat_scratch(owner) / ('.subagent-agy-delete-' + tag + '.tmp')
    if stage.exists() and (stage.resolve() != stage or not stage.is_dir()):
        raise ValueError('Unsafe AGY derived-copy recovery directory.')
    manifest = stage / 'receipt.json'
    if edits is not None:
        if manifest.exists():
            return  # finish the already prepared transaction first
        if callable(edits):
            edits = edits()
        if stage.exists():
            shutil.rmtree(stage)
        stage.mkdir(mode=0o700)
        proposal = {'source': str(path.relative_to(owner)), 'selection': sorted(selection), 'files': []}
        for n, (target, before, after) in enumerate(edits):
            current, identity = read_private(target)
            if current != before:
                raise BlockingIOError('Native AGY derived copy changed during preflight.')
            with (stage / str(n)).open('xb') as stream:
                stream.write(after); stream.flush(); os.fsync(stream.fileno())
            proposal['files'].append({'path': str(target.relative_to(owner)), 'original': identity,
                                     'before': hashlib.sha256(before).hexdigest(), 'after': hashlib.sha256(after).hexdigest()})
        with manifest.open('x') as stream:
            json.dump(proposal, stream); stream.flush(); os.fsync(stream.fileno())
        sync_folder(stage); sync_folder(stage.parent)
        return
    if not manifest.exists():
        raise ValueError('AGY derived-copy deletion recovery receipt is missing.')
    proposal = json.loads(read_private(manifest)[0])
    if proposal.get('source') != str(path.relative_to(owner)):
        raise ValueError('AGY derived-copy deletion recovery source changed.')
    for n, item in enumerate(proposal['files']):
        relative = Path(item['path'])
        if relative.is_absolute() or '..' in relative.parts:
            raise ValueError('Invalid AGY derived-copy recovery path.')
        target = owner / relative
        after, _ = read_private(stage / str(n))
        if hashlib.sha256(after).hexdigest() != item['after']:
            raise ValueError('AGY sanitized derived-copy snapshot changed.')
        before, identity = read_private(target)
        digest = hashlib.sha256(before).hexdigest()
        if digest == item['after']:
            continue
        if digest != item['before'] or identity != item['original']:
            raise BlockingIOError('Native AGY derived copy changed before publication.')
        _rewrite(target, before, after, owner)
        sync_folder(target.parent)
    shutil.rmtree(stage); sync_folder(stage.parent)


def reconcile_database(path, scope, journal, identities):
    from engine.native_sqlite_delete import erase, read_private
    from engine.native_runtime_delete import NativeFileInUse
    from engine.project_layout import chat_dir
    from engine.subagent_store import atomic_json
    from engine import native_child_generations as generations
    owner = chat_dir(scope['root'], scope['chat_id'])
    tag = hashlib.sha256(str(path.relative_to(owner)).encode()).hexdigest()[:32]
    recovery = owner / 'tmp' / ('.subagent-agy-delete-' + tag + '.tmp') / 'receipt.json'
    if recovery.exists():
        previous = json.loads(read_private(recovery)[0])
        selected = set(previous.get('selection', []))
        if not selected or not selected <= identities:
            raise ValueError('Native AGY recovery selection changed.')
        if selected != identities:
            # Complete the old publication before broadening the archive
            # deletion. Never reuse its sanitized copies for a larger set.
            reconcile_database(path, scope, journal, selected)
    brain = path.parent.parent / 'brain' / path.stem
    origins = {}
    directory = brain / '.system_generated' / 'subagents'
    if directory.exists():
        if directory.resolve() != directory or not directory.is_dir():
            raise ValueError('Unsafe native AGY origin directory.')
        for file in directory.glob('*.json'):
            raw, _ = read_private(file); value = json.loads(raw)
            if not isinstance(value, dict) or value.get('conversationId') != file.stem:
                raise ValueError('Native AGY origin file identity mismatch.')
            origins[file.stem] = value
    key = str(path.relative_to(owner))
    receipt = journal.setdefault('nativeAGYDeletionReferences', {}).setdefault(key, {})
    def persist():
        atomic_json(generations.path(scope), journal)
    def edit(private, selected, _):
        edit_database(private, selected, receipt, origins, persist)
        # A malformed derived copy must fail before the private DB publishes.
        stage_copies(owner, path, lambda: brain_edits(brain, receipt, identities) +
                     observer_edits(path.parent.parent.parent.parent, path.stem, receipt, identities), selection=identities)
    try:
        erase(path, identities, {}, owner, edit)
        stage_copies(owner, path)
    except NativeFileInUse as error:
        if recovery.exists():
            # The DB and its derived transcripts must finish the same publication.
            raise BlockingIOError('Native AGY recovery is waiting for open handles.') from error
        raise
    except sqlite3.DatabaseError as error:
        raise ValueError('Native AGY protobuf/SQLite schema is unsupported: ' + str(error)) from error
