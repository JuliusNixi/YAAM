"""Audit the isolated AGY loopback probe from native transcripts, tool hooks and HTTP bodies."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from audit_agy_serialized_child_history import conversation_id
from agy_probe_calls import long_text


def lines(path):
    return [json.loads(line) for line in path.read_bytes().split(b'\n') if line]


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def transcript(root, identity):
    paths = list(root.glob(f'native-home-*/.gemini/antigravity-cli/brain/{identity}/.system_generated/logs/transcript_full.jsonl'))
    assert len(paths) == 1, (identity, paths)
    return paths[0]


def direct(root, kib, wire):
    expected = 'ENGINE_AGY_CHILD_1\n' + long_text(kib)
    first = next(r for r in wire if r['child'])
    identity = conversation_id(first['body'])
    actual = first['body']['contents'][0]['parts'][0]['text']
    native = lines(transcript(root, identity))[0]['content']
    hooks = [r for p in root.glob('native-home-*/yaam-tui/receipts.jsonl') for r in lines(p)
             if r['event'].get('toolCall', {}).get('name') == 'invoke_subagent']
    assert {r['stage'] for r in hooks} == {'PreToolUse', 'PostToolUse'}
    assert all(r['event']['toolCall']['args']['Prompt'] == expected for r in hooks)
    envelope = actual.split(' content=', 1)[0] + ' content=' + expected + '\n</SYSTEM_MESSAGE>'
    prefix, omitted = re.fullmatch(r'(.*)\n<truncated (\d+) bytes>', actual, re.S).groups()
    assert envelope.encode().startswith(prefix.encode()) and len(envelope.encode()) - len(prefix.encode()) == int(omitted)
    assert 'YAAM_LONG_INPUT_END_71ad39' not in json.dumps(first['body']) and native.startswith(actual)
    return {'nativeId': identity, 'submittedBytes': len(expected.encode()), 'submittedSha256': sha(expected),
            'nativeEnvelopeBytes': len(envelope.encode()), 'retainedEnvelopeBytes': len(prefix.encode()),
            'omittedBytes': int(omitted), 'firstHttpTextBytes': len(actual.encode()),
            'firstTranscriptTextBytes': len(native.encode()), 'markerInParentHooks': True, 'markerInChildRequest': False}


BLOCK = re.compile(r'[^\n]*\n\n<SYSTEM_MESSAGE>\n\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content='
    r'\[YAAM native checkpoint ([0-9a-f]+) block (\d+)/(\d+) sha256=([0-9a-f]{64})\]\n(.*)\n</SYSTEM_MESSAGE>', re.S)


def collect(texts, expected):
    matches = [m for text in texts if (m := BLOCK.fullmatch(text))]
    assert len(matches) > 1
    count = len(matches)
    assert len({(m[1], m[2]) for m in matches}) == 1
    assert all((int(m[3]), int(m[4]), m[5]) == (i, count, sha(expected)) for i, m in enumerate(matches, 1))
    assert ''.join(m[6] for m in matches) == expected
    return count, matches[0][1]


def restored(root, kib, wire):
    report = json.loads((root/'report.json').read_bytes())
    assert report['passed'] and len(report['cycles']) == 2
    user_checkpoint = 'ENGINE_AGY_CHILD_CHECKPOINT 1\n' + long_text(kib)
    assert any(r.get('context') == user_checkpoint for r in lines(root/'host-requests.jsonl'))
    proposal = lines(root/'prepared-originals.jsonl')[0]['proposal']
    child, = [c for c in proposal['children'] if c['logicalId'] == report['initialChild']]
    exported = child['history']
    native_raw = transcript(root, exported['native_id']).read_bytes()
    assert hashlib.sha256(native_raw).hexdigest() == exported['source_sha256']
    envelope = json.loads(exported['prompt'].split('\n', 2)[-1])
    assert envelope['transcript_jsonl'].encode() == native_raw
    audits = [json.loads(p.read_bytes()) for p in root.glob('work/YAAM-data/chats/*/native-checkpoint-*.json')]
    evidence = []
    for cycle, source in zip(report['cycles'], (user_checkpoint, exported['prompt'])):
        verified, = [c for c in cycle['continuations'] if c['logicalId'] == report['initialChild']]
        identity = verified['nativeId']
        audit, = [a for a in audits if a['nativeId'] == identity]
        expected = audit['input']
        assert expected.startswith('[YAAM subagent boundary]') and expected.endswith('\n\n' + source)
        rows = lines(transcript(root, identity))
        count, sender = collect([row.get('content', '') for row in rows if row['type'] == 'SYSTEM_MESSAGE'], expected)
        if 'antigravityImport' in audit:
            proof = audit['antigravityImport']
            receipts = transcript(root, identity).parents[6] / 'yaam-tui/receipts.jsonl'
            with receipts.open() as stream:
                stop = next(r for line in stream if (r := json.loads(line))['sequence'] == proof['idleSequence'])
            assert stop['stage'] == 'Stop' and stop['event']['fullyIdle'] and stop['nativeId'] == identity
            assert proof == {'parentId': sender, 'blocks': count, 'inputBytes': len(expected.encode()),
                'inputSha256': sha(expected), 'idleSequence': stop['sequence'], 'transcriptSha256': stop['transcriptSha256']}
        # At the subsequent ordinary turn all blocks must still coexist on the actual model wire.
        continuation = [r for r in wire if r['child'] and conversation_id(r['body']) == identity
            and r['step'].get('mcp', [])[:2] == ['YAAM_task_chat_sys', 'list_tasks']]
        assert len(continuation) == 1
        texts = [p['text'] for c in continuation[0]['body']['contents'] for p in c['parts'] if 'text' in p]
        assert collect(texts, expected) == (count, sender)
        assert verified['terminal']['result']['conversation_id'] == identity
        evidence.append({'nativeId': identity, 'parent': sender, 'blocks': count, 'scopedBytes': len(expected.encode()),
            'scopedSha256': sha(expected), 'sourceBytes': len(source.encode()), 'sourceSha256': sha(source),
            'transcriptAndSubsequentHttpRequestExact': True, 'savedIdleReceiptChecked': 'antigravityImport' in audit})
    target_ids = {e['nativeId'] for e in evidence}
    peers = [r for r in wire if r['child'] and conversation_id(r['body']) not in target_ids | {report['initialChild']}]
    assert all('YAAM_LONG_INPUT_END_71ad39' not in json.dumps(r['body']) for r in peers)
    return {'generations': evidence, 'exportedNativeBytes': len(native_raw), 'exportedNativeSha256': exported['source_sha256'],
        'peerHttpRequestsChecked': len(peers),
        'marker': 'YAAM_LONG_INPUT_END_71ad39', 'coldReopen': 'reopenedPrepared' in report}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('fixture', type=Path)
    which = parser.add_mutually_exclusive_group(required=True)
    which.add_argument('--assignment-kib', type=int)
    which.add_argument('--checkpoint-kib', type=int)
    args = parser.parse_args()
    wire = lines(args.fixture/'model.jsonl')
    evidence = (direct(args.fixture, args.assignment_kib, wire) if args.assignment_kib
        else restored(args.fixture, args.checkpoint_kib, wire))
    output = json.dumps({'passed': True, **evidence}, indent=2)
    (args.fixture/'block-audit.json').write_text(output + '\n')
    print(output)
