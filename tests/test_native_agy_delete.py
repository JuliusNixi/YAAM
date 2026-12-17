"""Schema-directed deletion, mixed siblings and durable derived-copy recovery."""
import base64
import copy
import hashlib
import json
from pathlib import Path
import sqlite3
import unittest
from unittest.mock import patch

from engine.native_agy_delete import SCHEMA, Message, encode
from engine.native_runtime_delete import retry
from tests.test_file_access import Project
from tests.test_native_runtime_delete import CHILD, SIBLING

PARENT = '33333333-3333-4333-8333-333333333333'
PRIVATE = 'ORIGINAL_CHILD_MCP_OUTPUT_7c44e5'
KEEP = 'SIBLING_MCP_OUTPUT_34c36d'
PROSE = 'Parent autonomous prose mentions ' + CHILD + ', keep it verbatim.'


def wire(type_name, /, **values):
    result = b''
    for key, value in values.items():
        number, kind, _ = SCHEMA[type_name][key]
        for item in value if isinstance(value, list) else [value]:
            if kind in (9, 11, 12):
                raw = item.encode() if isinstance(item, str) else item
                result += encode(number << 3 | 2) + encode(len(raw)) + raw
            else:
                result += encode(number << 3) + encode(item)
    return result


def fixture(case, identical=False):
    project = Project(case)
    home = project.chat / 'tmp/provider-proof/provider-antigravity-native'
    native = home / '.gemini/antigravity-cli'
    brain = native / 'brain' / PARENT / '.system_generated'
    specs = [{'TypeName': 'worker', 'Role': 'deleted', 'Prompt': PRIVATE},
             {'TypeName': 'worker', 'Role': 'retained', 'Prompt': KEEP}]
    if identical:
        specs[1] = dict(specs[0])
    args = {'Subagents': specs}
    call = wire('exa.codeium_common_pb.ChatToolCall', id='native-call', name='invoke_subagent', arguments_json=json.dumps(args))
    results = [wire('exa.cortex_pb.SubagentResult', conversation_id=i, log_absolute_uri='file:///native/' + i) for i in (CHILD, SIBLING)]
    invoke = wire('exa.cortex_pb.CortexStepInvokeSubagent',
                  subagents=[wire('exa.cortex_pb.SubagentSpec', type_name=s['TypeName'], role=s['Role'], initial_prompt=s['Prompt']) for s in specs], results=results)
    meta = wire('exa.cortex_pb.CortexStepMetadata', source=2, tool_call=call)
    inner = wire('gemini_coder.Step', type=127, status=3, metadata=meta, invoke_subagent=invoke)
    result_text = 'Created the following subagents:\n' + '\n'.join(json.dumps({'conversationId': i, 'logAbsoluteUri': 'file:///native/' + i}, indent=2) for i in (CHILD, SIBLING)) + '\nThe subagents will send you a message.'
    maintenance = '[YAAM native parent context maintenance]\n' + json.dumps({'nativeCreation': {'tool': 'invoke_subagent', 'arguments': args}}) + '\nCall exactly this native tool.'
    user = wire('exa.cortex_pb.CortexStepUserInput', user_response=maintenance, items=wire('exa.codeium_common_pb.TextOrScopeItem', text=maintenance))
    steps = [wire('gemini_coder.Step', type=14, status=3, metadata=wire('exa.cortex_pb.CortexStepMetadata', source=4), user_input=user),
             wire('gemini_coder.Step', type=15, status=3, metadata=wire('exa.cortex_pb.CortexStepMetadata', source=2), planner_response=wire('exa.cortex_pb.CortexStepPlannerResponse', response=PROSE, tool_calls=call)),
             wire('gemini_coder.Step', type=132, status=3, metadata=meta, generic=wire('exa.cortex_pb.CortexStepGeneric', args=wire('exa.cortex_pb.CortexStepGeneric.ArgsEntry', key='Subagents', value=json.dumps(specs)), result=wire('exa.cortex_pb.GenericStepResult', result=result_text, payload=wire('google.protobuf.Any', type_url='type.googleapis.com/gemini_coder.Step', value=inner))))]
    rows = [{'step_index': 0, 'source': 'USER_EXPLICIT', 'type': 'USER_INPUT', 'content': maintenance},
            {'step_index': 1, 'source': 'MODEL', 'type': 'PLANNER_RESPONSE', 'content': PROSE, 'tool_calls': [{'name': 'invoke_subagent', 'args': args}]},
            {'step_index': 2, 'source': 'MODEL', 'type': 'GENERIC', 'content': result_text}]
    for index, (identity, detail) in enumerate(((CHILD, PRIVATE), (SIBLING, KEEP)), 3):
        message = {'id': f'message-{index}', 'recipient': PARENT, 'sender': 'system', 'content': f'Subagent {identity} has gone idle. This was the subagent\'s most recent response: {detail}'}
        system = wire('exa.cortex_pb.CortexStepSystemMessage', message=message['content'], agent_message=wire('exa.cortex_pb.AgentMessage', **message))
        steps.append(wire('gemini_coder.Step', type=101, status=3, metadata=wire('exa.cortex_pb.CortexStepMetadata', source=5), system_message=system))
        rows.append({'step_index': index, 'source': 'SYSTEM', 'type': 'SYSTEM_MESSAGE', 'content': message['content']})
        (brain/'messages').mkdir(parents=True, exist_ok=True)
        (brain/'messages'/f'message-{index}.json').write_text(json.dumps(message))
    (brain/'messages'/'user-message.json').write_text(json.dumps({'id': 'user-message', 'recipient': PARENT, 'sender': 'user', 'stepPayload': base64.b64encode(steps[0]).decode()}))
    for identity, spec in zip((CHILD, SIBLING), specs):
        (brain/'subagents').mkdir(exist_ok=True)
        (brain/'subagents'/f'{identity}.json').write_text(json.dumps({'conversationId': identity, 'spawnStepIndex': 2, 'subagentDescriptor': {'typeName': spec['TypeName'], 'role': spec['Role']}}))
    (brain/'steps/2').mkdir(parents=True)
    (brain/'steps/2/output.txt').write_text(result_text)
    for name in ('transcript_full', 'transcript'):
        rendered = copy.deepcopy(rows)
        if name == 'transcript':
            rendered[1]['tool_calls'][0]['args'] = {'Subagents': json.dumps(specs, ensure_ascii=False, separators=(',', ':'))}
        raw = b''.join(json.dumps(row).encode() + b'\n' for row in rendered)
        path = brain/'logs'/f'{name}.jsonl'; path.parent.mkdir(exist_ok=True); path.write_bytes(raw)
        chunks = brain/'logs/chunks'/name; chunks.mkdir(parents=True)
        for n in range(0, len(raw), 512):
            (chunks/f'{n//512:08d}.jsonl').write_bytes(raw[n:n+512])
    (home/'yaam-tui').mkdir()
    (home/'yaam-tui/receipts.jsonl').write_text(json.dumps({'nativeId': CHILD, 'rows': [{'content': PRIVATE}]}) + '\n' + json.dumps({'nativeId': PARENT, 'rows': rows, 'transcriptSha256': 'old-proof'}) + '\n')
    db = native/'conversations'/f'{PARENT}.db'; db.parent.mkdir()
    c = sqlite3.connect(db)
    c.executescript('CREATE TABLE trajectory_meta(cascade_id TEXT);CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_payload BLOB,metadata BLOB);CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB,size INTEGER);')
    c.execute('INSERT INTO trajectory_meta VALUES(?)', (PARENT,))
    for index, raw in enumerate(steps):
        m = Message(raw, 'gemini_coder.Step');c.execute('INSERT INTO steps VALUES(?,?,?,?,?)', (index, m.values('type')[0], 3, raw, m.values('metadata')[0]))
    prompts = []
    for row in rows:
        prompts.append(wire('exa.chat_pb.ChatMessagePrompt', step_idx=row['step_index'], source=4 if row['step_index']==2 else 2 if row['step_index']==1 else 1, prompt=row['content'], tool_call_id='native-call' if row['step_index']==2 else ''))
    gen = wire('exa.cortex_pb.CortexStepGeneratorMetadata', chat_model=wire('exa.cortex_pb.ChatModelMetadata', message_prompts=prompts))
    c.execute('INSERT INTO gen_metadata VALUES(0,?,?)', (gen,len(gen)));c.commit();c.close()
    for identity, value in ((CHILD, PRIVATE), (SIBLING, KEEP)):
        child = native/'brain'/identity/'output.txt';child.parent.mkdir(parents=True);child.write_text(value)
    canonical = project.chat/'c1.json'; canonical.write_text(json.dumps({'content': PROSE}))
    (project.chat/'native-child-generations.json').write_text(json.dumps({'version':1,'parentChatId':'c1','children':{},'deletedNativeIds':[CHILD]}))
    return project, db, brain, steps, rows


class NativeAGYDeleteTests(unittest.TestCase):
    def separate_spawns(self, text):
        steps = {0: Message(wire('gemini_coder.Step', type=14, status=3,
            user_input=wire('exa.cortex_pb.CortexStepUserInput', user_response=text)), 'gemini_coder.Step')}
        origins = {}
        for index, (identity, prompt) in enumerate(((CHILD, PRIVATE), (SIBLING, KEEP)), 1):
            spec = {'TypeName': 'worker', 'Role': 'task ' + str(index), 'Prompt': prompt}
            call = wire('exa.codeium_common_pb.ChatToolCall', id='call-' + str(index), name='invoke_subagent',
                        arguments_json=json.dumps({'Subagents': [spec]}))
            invoke = wire('exa.cortex_pb.CortexStepInvokeSubagent',
                subagents=wire('exa.cortex_pb.SubagentSpec', type_name=spec['TypeName'], role=spec['Role'], initial_prompt=prompt),
                results=wire('exa.cortex_pb.SubagentResult', conversation_id=identity))
            steps[index] = Message(wire('gemini_coder.Step', type=127, status=3,
                metadata=wire('exa.cortex_pb.CortexStepMetadata', tool_call=call), invoke_subagent=invoke), 'gemini_coder.Step')
            origins[identity] = {'conversationId': identity, 'spawnStepIndex': index,
                                 'subagentDescriptor': {'typeName': spec['TypeName'], 'role': spec['Role']}}
        return steps, origins

    def test_ordinary_input_separate_native_spawns_are_deleted_and_replayed(self):
        from engine.native_agy_delete import discover, clean_step
        for ordinary in ('Create two children in separate calls.',
                         'A quoted marker: [YAAM native parent context maintenance]\n{"nativeCreation":{}}'):
            with self.subTest(input=ordinary):
                steps, origins = self.separate_spawns(ordinary)
                original = steps[0].bytes()
                # Older successful deletions may have left this unnecessary
                # mapping behind. It must not block a subsequent archive.
                receipt = {'inputs': {'0': 'call-1'}}
                discover(steps, {CHILD, SIBLING}, receipt, origins)
                self.assertEqual(receipt['inputs'], {})
                self.assertEqual(set(receipt['calls']), {'call-1', 'call-2'})
                for index, step in steps.items():
                    clean_step(step, index, receipt, {CHILD, SIBLING})
                self.assertEqual(steps[0].bytes(), original)
                self.assertFalse(any(PRIVATE.encode() in step.bytes() or KEEP.encode() in step.bytes() for step in steps.values()))
                replay = {index: Message(step.bytes(), 'gemini_coder.Step') for index, step in steps.items()}
                discover(replay, {CHILD, SIBLING}, receipt, {})
                self.assertEqual(receipt['inputs'], {})
                for index, step in replay.items():
                    self.assertEqual(clean_step(step, index, receipt, {CHILD, SIBLING}).bytes(), steps[index].bytes())

    def test_host_maintenance_input_still_rejects_two_distinct_spawn_calls(self):
        from engine.native_agy_delete import discover
        envelope = '[YAAM native parent context maintenance]\n' + json.dumps({'nativeCreation': {
            'tool': 'invoke_subagent', 'arguments': {'Subagents': []}}})
        for text in (envelope, '<USER_REQUEST>\n' + envelope + '\n</USER_REQUEST>'):
            with self.subTest(wrapped=text.startswith('<USER_REQUEST>')):
                steps, origins = self.separate_spawns(text)
                with self.assertRaisesRegex(ValueError, 'multiple spawn calls'):
                    discover(steps, {CHILD, SIBLING}, {}, origins)

    def assert_clean(self, project, db, steps):
        files = [p for p in project.chat.rglob('*') if p.is_file()]
        self.assertFalse([str(p) for p in files if PRIVATE.encode() in p.read_bytes()])
        c = sqlite3.connect(db)
        self.assertEqual(c.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
        after = dict(c.execute('SELECT idx,step_payload FROM steps'));c.close()
        self.assertEqual(after[4], steps[4], 'sibling step must retain its original bytes')
        self.assertEqual(Message(after[1], 'gemini_coder.Step').children('planner_response')[0].text('response'), PROSE)
        self.assertEqual(json.loads((project.chat/'c1.json').read_text())['content'], PROSE)
        self.assertIn(KEEP.encode(), db.read_bytes())
        self.assertFalse(list(project.chat.glob('tmp/.subagent-agy-delete-*.tmp')))
        self.assertFalse(list(project.chat.glob('tmp/.subagent-sqlite-*.tmp')))

    def test_mixed_native_steps_caches_json_chunks_payload_and_observer(self):
        project, db, _, steps, _ = fixture(self)
        self.assertEqual(retry(project.scope()), [])
        self.assert_clean(project, db, steps)
        self.assertEqual(retry(project.scope()), [])
        self.assert_clean(project, db, steps)

    def test_every_derived_copy_publication_failure_recovers_from_durable_clean_stage(self):
        # Discover the actual production rewrite count rather than assuming
        # main/chunk ordering or hiding a later failure in the collector.
        p, db, _, steps, _ = fixture(self)
        from engine import native_runtime_delete as runtime
        original = runtime._rewrite
        count = []
        with patch.object(runtime, '_rewrite', side_effect=lambda *args: (count.append(args[0]), original(*args))[1]):
            self.assertEqual(retry(p.scope()), [])
        for fail_at in range(1, len(count) + 1):
            with self.subTest(publication=fail_at):
                project, db, _, steps, _ = fixture(self)
                calls = 0
                def crash(*args):
                    nonlocal calls
                    calls += 1
                    if calls == fail_at:
                        raise OSError('simulated derived-copy publication interruption')
                    return original(*args)
                with patch.object(runtime, '_rewrite', side_effect=crash):
                    self.assertTrue(retry(project.scope()))
                self.assertTrue(list(project.chat.glob('tmp/.subagent-agy-delete-*.tmp')))
                self.assertEqual(retry(project.scope()), [])
                self.assert_clean(project, db, steps)

    def test_ambiguous_origin_refuses_before_database_or_derived_publication(self):
        project, db, brain, _, _ = fixture(self)
        origin = brain/'subagents'/f'{CHILD}.json'
        data = json.loads(origin.read_text());data['spawnStepIndex'] = 1;origin.write_text(json.dumps(data))
        before = {p: p.read_bytes() for p in (db, brain/'logs/transcript_full.jsonl', brain/'steps/2/output.txt')}
        pending = retry(project.scope())
        self.assertIn('spawnStepIndex', pending[0]['reason'])
        for p, content in before.items():self.assertEqual(p.read_bytes(), content)
        self.assertTrue(origin.exists())

    def test_unknown_wire_fields_round_trip_and_unrelated_parent_text_preserved(self):
        raw = wire('gemini_coder.Step', type=15, status=3) + encode(190<<3|2) + encode(5) + b'abcde'
        self.assertEqual(Message(raw, 'gemini_coder.Step').bytes(), raw)
        for raw in (b'\x00',b'\x0a\xff',b'\x0a\x07abc',b'\x08'+b'\xff'*10):
            with self.subTest(raw=raw), self.assertRaises(ValueError):Message(raw,'gemini_coder.Step')

    def test_distinct_native_uuids_with_identical_specs_keep_the_surviving_position(self):
        project, db, _, _, _ = fixture(self, identical=True)
        self.assertEqual(retry(project.scope()), [])
        c=sqlite3.connect(db);raw=c.execute('SELECT step_payload FROM steps WHERE idx=2').fetchone()[0];c.close()
        from engine.native_agy_delete import nested_steps
        inner=list(nested_steps(Message(raw,'gemini_coder.Step')))[1].children('invoke_subagent')[0]
        self.assertEqual(len(inner.children('subagents')),1)
        self.assertEqual(inner.children('subagents')[0].text('initial_prompt'),PRIVATE)
        self.assertEqual([v.text('conversation_id') for v in inner.children('results')],[SIBLING])
        self.assertEqual(retry(project.scope()), [])
        journal=project.chat/'native-child-generations.json';value=json.loads(journal.read_text())
        value['deletedNativeIds'].append(SIBLING);journal.write_text(json.dumps(value))
        self.assertEqual(retry(project.scope()), [])
        self.assertFalse(any(PRIVATE.encode() in p.read_bytes() or KEEP.encode() in p.read_bytes()
                             for p in project.chat.rglob('*') if p.is_file()))

    def test_unknown_native_schema_parent_identity_and_debug_prompt_refuse(self):
        for change, expected in (("UPDATE trajectory_meta SET cascade_id='other'", 'identity'),
                                 (None, 'prompt_debug_str')):
            project, db, brain, _, _ = fixture(self)
            c=sqlite3.connect(db)
            if change:c.execute(change)
            else:
                raw=c.execute('SELECT data FROM gen_metadata').fetchone()[0]+wire('exa.cortex_pb.CortexStepGeneratorMetadata',prompt_debug_str=PRIVATE)
                c.execute('UPDATE gen_metadata SET data=?',(raw,))
            c.commit();c.close();before=db.read_bytes()
            pending=retry(project.scope());self.assertIn(expected,pending[0]['reason']);self.assertEqual(db.read_bytes(),before)

    def test_expanded_deletion_finishes_the_old_copy_publication_before_new_erasure(self):
        project, db, _, _, _ = fixture(self)
        with patch('engine.native_runtime_delete._rewrite', side_effect=OSError('interrupted publication')):
            self.assertTrue(retry(project.scope()))
        journal=project.chat/'native-child-generations.json';value=json.loads(journal.read_text())
        value['deletedNativeIds'].append(SIBLING);journal.write_text(json.dumps(value))
        self.assertEqual(retry(project.scope()), [])
        self.assertFalse(any(PRIVATE.encode() in p.read_bytes() or KEEP.encode() in p.read_bytes()
                             for p in project.chat.rglob('*') if p.is_file()))

    def test_foreign_message_parent_and_invalid_chunks_refuse_before_publication(self):
        for case in ('recipient', 'chunks'):
            project, db, brain, _, _ = fixture(self)
            if case=='recipient':
                path=brain/'messages/user-message.json';value=json.loads(path.read_text());value['recipient']=SIBLING;path.write_text(json.dumps(value))
            else:
                path=brain/'logs/chunks/transcript_full/00000000.jsonl';path.write_bytes(path.read_bytes().replace(PRIVATE.encode(), b'not-the-authoritative-copy'))
            before=db.read_bytes();self.assertTrue(retry(project.scope()));self.assertEqual(db.read_bytes(),before)


if __name__ == '__main__':unittest.main()
