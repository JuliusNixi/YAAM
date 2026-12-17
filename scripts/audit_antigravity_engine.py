"""Audit the full engine AGY fixture without repeating or changing traffic."""
import hashlib
import json
import os
from pathlib import Path
import sys

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT))
from engine.chat_scope import _subagent_conversation_id
from engine.project_layout import chat_file


def audit(root):
    def lines(path):
        return [json.loads(line) for line in path.read_text().splitlines()]
    report = json.loads((root / 'report.json').read_text())
    native, router = lines(root / 'native-events.jsonl'), lines(root / 'router.jsonl')
    parent = next(v['conversation_id'] for v in native if v.get('event') == 'init')
    children = report['children']
    pids = report['nativeProcesses']
    home = root / ('native-home-' + str(pids[0]['pid']))
    lifecycle = lines(home / 'lifecycle.jsonl')
    requests = lines(root / 'host-requests.jsonl')
    target = next(v['agentId'] for v in requests if v.get('controlId') == 'host-stop')
    transcript = home / '.gemini/antigravity-cli/brain' / target / '.system_generated/logs/transcript_full.jsonl'
    steps = lines(transcript)
    resume = next(v for v in steps if v['type'] == 'SYSTEM_MESSAGE' and 'content=ENGINE_AGY_RESUME' in v.get('content', ''))
    reply = next(v for v in steps if v['type'] == 'PLANNER_RESPONSE' and v['step_index'] > resume['step_index']
        and 'ENGINE_AGY_RESUMED_SAME_UUID' in v.get('content', ''))
    redeems = [v for v in router if v['operation'] == 'redeem']
    authorizations = [v for v in router if v['operation'] == 'authorize']
    parent_path = str(chat_file(root / 'work', 'agy-parent'))
    def own_calls(identity):
        return [v for v in redeems if v['kwargs']['ticket'].get('antigravity.google/conversation_id') == identity]
    checks = dict(report['checks'])
    checks['transportScopesDistinctAndCorrect'] = all(any(v.get('result', {}).get('result', {}).get('chatId') ==
        _subagent_conversation_id('agy-parent', identity) for v in own_calls(identity)
        if v['kwargs']['tool'] == 'get_conversation_scope') for identity in children)
    checks['parentAndSiblingReadsDeniedForEachChild'] = all(
        all(any(v.get('error') and v['kwargs']['tool'] == 'read_authorized_file' and
            v['kwargs']['arguments'].get('path') == path for v in own_calls(identity)) for path in (
                parent_path, str(chat_file(root / 'work', _subagent_conversation_id('agy-parent',
                    next(other for other in children if other != identity)))))) for identity in children)
    checks['childCannotUseParentReadControl'] = all(any(v.get('error') and v['kwargs']['event']['conversationId'] == identity
        and v['kwargs']['event']['toolCall']['args'].get('ToolName') == 'read_subagent' for v in authorizations) for identity in children)
    checks['parentReadAndResolveUseRootMetadata'] = all(any(v.get('result') == {'parent': True}
        and v['kwargs']['tool'] == tool and v['kwargs']['arguments'].get('agent_id') == identity
        and 'antigravity.google/parent_conversation_id' not in v['kwargs']['ticket'] for v in own_calls(parent))
        for identity in children for tool in ('read_subagent', 'resolve_subagent'))
    read_artifacts = []
    for path in (home / '.gemini/antigravity-cli/brain' / parent / '.system_generated/steps').glob('*/output.txt'):
        try:
            value = json.loads(path.read_text())
        except ValueError:
            continue
        if isinstance(value, dict) and value.get('agentId') in children and value.get('messages'):
            read_artifacts.append({'agentId': value['agentId'], 'path': str(path.relative_to(root)),
                'messages': len(value['messages']), 'bytes': path.stat().st_size})
    checks['parentReadReturnsBothActualTranscripts'] = {v['agentId'] for v in read_artifacts} == set(children)
    checks['nativeStopReceiptIdleWithoutError'] = any(v.get('conversationId') == target and v.get('fullyIdle') is True
        and v.get('terminationReason') == 'TERMINAL_CUSTOM_HOOK' and not v.get('error') for v in lifecycle)
    checks['sameUUIDHasNativeResumeAndNewPlannerReply'] = reply['step_index'] > resume['step_index']
    checks['nativeSendMessageReceiptMatchesHostTarget'] = any(
        (step := v.get('step_update', {})).get('conversation_id') == parent and step.get('state') == 'DONE'
        and (tool := step.get('tool_info', {})).get('name') == 'send_message'
        and tool.get('parameters') == {'Recipient': target, 'Message': 'ENGINE_AGY_RESUME'}
        and tool.get('output') and not tool.get('error') for v in native)
    settings = [v['kwargs']['event'].get('modelName') for v in authorizations]
    checks['parentAndChildrenNativeModelMatches'] = bool(settings) and len(set(settings)) == 1
    checks['oneProcessExitZero'] = len(pids) == 1 and report['nativeExits'] == [{'pid': pids[0]['pid'], 'returncode': 0}]
    remaining = []
    for pid in [report['enginePid'], *[v['pid'] for v in pids]]:
        try:
            os.killpg(pid, 0)
            remaining.append(pid)
        except ProcessLookupError:
            pass
    checks['ownedProcessGroupsEmpty'] = not remaining
    files = [root / name for name in ('report.json', 'router.jsonl', 'native-events.jsonl', 'host-events.jsonl',
        'host-requests.jsonl', 'model.jsonl')] + [transcript, home / 'lifecycle.jsonl']
    result = {'passed': all(checks.values()), 'checks': checks, 'parentNativeId': parent,
        'childNativeIds': list(children), 'stopTarget': target, 'stopSeconds': report['stopSeconds'],
        'resumeStep': resume['step_index'], 'resumedPlannerStep': reply['step_index'],
        'readArtifacts': read_artifacts, 'model': settings[0], 'remainingProcessGroups': remaining,
        'evidenceSHA256': {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in files}}
    (root / 'audit.json').write_text(json.dumps(result, indent=2)+'\n')
    return result


if __name__ == '__main__':
    value = audit(Path(sys.argv[1]).resolve())
    print(json.dumps(value, indent=2))
    sys.exit(0 if value['passed'] else 1)
