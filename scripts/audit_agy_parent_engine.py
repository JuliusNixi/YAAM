"""Audit complete native engine resets and per-child continuation on the wire."""
import argparse
import hashlib
import json
import re
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from engine.agy_parent_history import validate_rows
from engine.agy_parent_hooks import user_text
from engine.subagent_scope import load_subagent_scope
from audit_agy_serialized_child_history import conversation_id, parts, transcript_content, wire_content


def lines(path):
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    return sha(json.dumps(value, sort_keys=True, ensure_ascii=False).encode())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('fixture', type=Path)
    args = parser.parse_args()
    root = args.fixture.resolve()
    report = json.loads((root / 'report.json').read_text())
    wire = [row for row in lines(root / 'model.jsonl') if row['body'].get('tools')]
    events = lines(root / 'native-events.jsonl')
    original = lines(root / 'prepared-originals.jsonl')
    router = lines(root / 'router.jsonl')
    homes = list(root.glob('native-home-*'))
    hooks = [row for home in homes for row in lines(home / 'yaam-tui/receipts.jsonl')]
    native_models = {}
    for hook in hooks:
        if hook.get('stage') == 'PreInvocation':
            native_models.setdefault(hook['nativeId'], set()).add(hook['event'].get('modelName'))
    checks, details = dict(report['checks']), {'nativeFormattingDifferences': []}
    exits = report['nativeExits']
    host_requests = lines(root/'host-requests.jsonl')
    def forced_close(request):
        return request.get('type') == 'close_session' and request.get('force') is True
    if 'reopenedPrepared' in report:
        forced = any(forced_close(r) for r in host_requests[:-1])
        checks['interrupted_native_process_exited'] = (forced and len(exits) == 2
            and exits[0]['pid'] == report['nativeProcesses'][0]['pid'] and exits[0]['returncode'] in (0, -9, -15))
        exits = exits[1:]
    if report.get('reopenedHostCommit', {}).get('productionPool'):
        # The production pool's explicit Stop closes the engine's native process group.
        last_request = host_requests[-2].get('payload', {}).get('requestId')
        finished = [r for r in lines(root/'host-events.jsonl') if r.get('type') == 'result' and r.get('requestId') == last_request]
        checks['host_pool_closed_after_last_verified_turn'] = (forced_close(host_requests[-1]) and bool(last_request)
            and bool(finished) and finished[-1]['result'].get('ok') is True and report['returncode'] == 0
            and len(exits) == 1 and exits[0]['pid'] == report['nativeProcesses'][-1]['pid'] and exits[0]['returncode'] in (0, -9, -15))
    else:
        checks['native_process_exited_normally'] = report['returncode'] == 0 and bool(exits) and all(row['returncode'] == 0 for row in exits)
    checks['two_exports_two_commits'] = len(original) == len(report.get('cycles', [])) == 2
    checks['parent_later_grant_applied'] = bool(lines(root / 'parent-grant.jsonl')) and all(r['parentRead'] for r in lines(root / 'parent-grant.jsonl'))
    checks['grant_secret_never_on_wire'] = all('PRIVATE_PARENT_GRANT_DETAIL_NEVER_TRANSFERRED' not in json.dumps(row['body']) for row in wire)
    journal = json.loads((root / 'work/YAAM-data/chats/agy-parent/native-child-generations.json').read_text())
    checks['parent_transaction_removed_after_commit'] = 'parentReset' not in journal
    checks['private_integral_temporary_copies_removed'] = not list((root / 'work/YAAM-data/chats').glob('*/.subagent-agy-history-*'))
    creations = [r for r in router if r['operation'] == 'redeem' and r.get('kwargs', {}).get('tool') == 'create_task']
    # The fixture renames the original task. Its ID survives list_tasks, its
    # original text survives only in the integral history.
    secrets = {r['kwargs']['ticket']['antigravity.google/conversation_id']: r['result']['result']['task']['text'] for r in creations}
    all_parents = [original[0]['proposal']['oldParentId']] if original else []
    for number, (captured, cycle) in enumerate(zip(original, report['cycles']), 1):
        proposal = captured['proposal']
        previous = proposal['oldParentId']
        parent = cycle['ready']['result'].get('threadId')
        if not parent:
            checks[f'cycle{number}/native_checkpoint_ready'] = False
            continue
        all_parents.append(parent)
        prefix = f'cycle{number}/'
        own_parent = [r for r in wire if conversation_id(r['body']) == parent]
        first_parent = own_parent[0]
        contents = first_parent['body']['contents']
        checks[prefix+'exact_first_parent_checkpoint_only'] = len(contents) == 1 and len(contents[0]['parts']) == 1 and user_text({'type':'USER_INPUT', 'content':contents[0]['parts'][0]['text']}) == proposal['checkpoint']
        cold = number == 1 and 'reopenedPrepared' in report
        attest = [h for h in hooks if h.get('checkpointAttestation', {}).get('newParentId') == parent]
        if cold and len(attest) == 1 and attest[0]['checkpointAttestation']['oldParentId'] != previous:
            intermediate = attest[0]['checkpointAttestation']['oldParentId']
            chain = [h['checkpointAttestation'] for h in hooks if h.get('checkpointAttestation', {}).get('newParentId') == intermediate]
            checks[prefix+'interrupted_checkpoint_attestation'] = (len(chain) == 1 and chain[0]['oldParentId'] == previous
                and chain[0]['controlId'] == proposal['token'] and chain[0]['inputSha256'] == sha(proposal['checkpoint'].encode()))
            all_parents.insert(-1, intermediate)
            previous = intermediate
        checks[prefix+'retired_parent_never_infers_again'] = not any(r['observedNs'] >= first_parent['observedNs'] and conversation_id(r['body']) in all_parents[:-1] for r in wire)
        checks[prefix+'native_preinvocation_attestation'] = len(attest) == 1 and attest[0]['checkpointAttestation']['oldParentId'] == previous and parent != previous
        checks[prefix+'states_and_resolutions_unchanged'] = cycle['before'] == cycle['after']
        checks[prefix+'all_children_really_continued'] = len(cycle.get('continuations', [])) == len(proposal['children'])
        for exported in proposal['children']:
            logical, old = exported['logicalId'], exported['nativeId']
            key = prefix+logical+'/'
            current = cycle['journal']['children'][logical]['activeNativeId']
            new_wire = [r for r in wire if conversation_id(r['body']) == current]
            initial, final = new_wire[0], new_wire[-1]
            durable = root / ('durable-'+proposal['token']+'-'+logical+'.json')
            copy = json.loads(durable.read_text())
            raw = copy['history']['transcript_jsonl'].encode()
            checks[key+'durable_hash_matches_preflight'] = sha(durable.read_bytes()) == exported['history']['durable_sha256'] and sha(raw) == copy['history']['sourceSha256']
            old_path = next(home / '.gemini/antigravity-cli/brain' / old / '.system_generated/logs/transcript_full.jsonl' for home in homes
                if (home / '.gemini/antigravity-cli/brain' / old / '.system_generated/logs/transcript_full.jsonl').exists())
            native = lines(old_path)
            validate_rows(native)
            checks[key+'all_native_history_exported'] = raw == old_path.read_bytes()
            old_wire = [r for r in wire if conversation_id(r['body']) == old]
            projected = transcript_content(native)
            expected = wire_content(old_wire[-1]['body'], old_wire[-1]['step']['text'])
            # The CLI renders the same native terminal error with 'step' in
            # JSONL and 'tool' in the API. Record that exact public observation;
            # never normalize arbitrary user/tool data or omit a mismatch.
            error_outputs = {r['content'] for r in native if r.get('status') == 'ERROR' and r.get('error')}
            for i, (a, b) in enumerate(zip(projected, expected)):
                if a == b or 'output' not in a or 'output' not in b:
                    continue
                native_output = a['output']
                # 1.5 prepends a timestamp pair to the observed wire result
                # when serializing the transcript. Check the exact remainder.
                if native_output.startswith('Created At: '):
                    native_output = re.sub(r'^Created At: [^\n]+\nCompleted At: [^\n]+\n', '', native_output, count=1)
                if a['output'] in error_outputs:
                    native_output = native_output.replace('Encountered error in step execution:', 'Encountered error in tool execution:', 1)
                if b['output'] == native_output:
                    details['nativeFormattingDifferences'].append({'child':old, 'projectionIndex':i,'native':a,'wire':b})
                    projected[i] = b
            checks[key+'all_contents_equal_except_recorded_native_formatting'] = projected == expected
            kill = [r for r in wire if r['step'].get('tool', [None, {}])[0] == 'manage_subagents' and old in r['step']['tool'][1].get('ConversationIds', [])]
            exited = report['nativeExits'][0].get('observedNs', 0)
            checks[key+'durable_before_native_retirement'] = (cold and captured['observedNs'] < exited < first_parent['observedNs']) or (bool(kill) and captured['observedNs'] < kill[0]['observedNs'])
            receipts = [e for e in events if e.get('event')=='step_update' and e['step_update'].get('state')=='DONE'
                and e['step_update'].get('tool_info',{}).get('name')=='manage_subagents'
                and old in e['step_update']['tool_info']['parameters'].get('ConversationIds',[]) and e.get('observedNs',0) < first_parent['observedNs']]
            checks[key+'retirement_confirmed_before_new_parent'] = bool(receipts) or (cold and 0 < exited < first_parent['observedNs'])
            first_text = '\n'.join(p.get('text','') for p in parts(initial['body']))
            checks[key+'exact_full_export_in_new_prompt'] = exported['history']['prompt'] in first_text
            secret = secrets.get(logical)
            checks[key+'original_unrepeatable_detail_before_new_mcp'] = bool(secret) and secret in first_text and not any('functionResponse' in p for p in parts(initial['body']))
            checks[key+'original_detail_omitted_from_final_answers'] = all(secret not in r.get('content','') for r in native if r['type']=='PLANNER_RESPONSE')
            snapshot = load_subagent_scope(root/'work', exported['snapshot']['childChatId'])
            checks[key+'original_scope_and_grants_unchanged'] = canonical(snapshot) == canonical(exported['snapshot']) == copy['history']['creationSnapshotSha256']
            checks[key+'model_effort_tools_unchanged'] = initial['body']['generationConfig'] == old_wire[0]['body']['generationConfig'] and initial['body']['tools'] == old_wire[0]['body']['tools']
            original_models = native_models.get(old, set())
            checks[key+'native_model_preserved'] = (len(original_models) == 1 and all(original_models) and native_models.get(current) == original_models)
            system = json.dumps(initial['body']['systemInstruction'])
            checks[key+'native_child_parent_reminder'] = '<subagent_reminder>' in system and parent in system
            continuation = next((x for x in cycle.get('continuations',[]) if x['logicalId']==logical), None)
            checks[key+'native_child_terminal_after_message'] = bool(continuation) and continuation['terminal']['result']['conversation_id']==current and continuation['terminal']['result']['status']=='SUCCESS'
            sent = continuation['sentNs'] if continuation else 0
            calls = [e['step_update']['tool_info'] for e in events if e.get('observedNs',0)>sent and e.get('event')=='step_update' and e['step_update'].get('state')=='DONE' and e['step_update'].get('tool_info',{}).get('name')=='send_message' and e['step_update']['tool_info']['parameters'].get('Recipient')==current]
            checks[key+'native_parent_message_receipt'] = bool(calls) and any(f'Message sent to "{current}".' in c.get('output','') for c in calls)
            redeems = [r for r in router if r['operation']=='redeem' and r.get('kwargs',{}).get('ticket',{}).get('antigravity.google/conversation_id')==current]
            checks[key+'real_mcp_with_new_parent_metadata'] = bool(redeems) and all(r['kwargs']['ticket'].get('antigravity.google/parent_conversation_id')==parent for r in redeems)
            checks[key+'new_mcp_cannot_return_original_detail'] = bool(redeems) and all(secret not in json.dumps(r.get('result')) for r in redeems)
            denied = [h for h in hooks if h['nativeId']==current for row in h.get('rows',[]) if row.get('error')=="This file is outside the current chat's authorized context."]
            checks[key+'later_parent_grant_denied_to_child'] = bool(denied)
            checks[key+'new_native_alias_active_old_retired'] = old in cycle['journal']['children'][logical]['retiredIds'] and current != old
    if 'reopenedPrepared' in report:
        committed = report['reopenedHostCommit']
        resumed_parent = report['reopenedPrepared']['result']['threadId']
        first_user = min(r['observedNs'] for r in wire if 'ENGINE_AGY_REOPEN' in json.dumps(r['body']))
        reviews = {r['step']['mcp'][2]['agent_id'] for r in wire if committed['observedNs'] < r['observedNs'] < first_user
            and conversation_id(r['body']) == resumed_parent and r['step'].get('mcp', [])[:2] == ['YAAM_subagent_name_sys', 'read_subagent']}
        unfinished = {identity for identity, state in report['initialStates'].items() if state['status'] != 'completed'}
        checks['cold_unfinished_children_reviewed_before_user_input'] = reviews == unfinished
        checks['cold_current_user_input_sent_once'] = sum('ENGINE_AGY_REOPEN' in json.dumps(r) for r in lines(root/'native-requests.jsonl')) == 1
        checks['cold_checkpoint_saved_before_new_user_inference'] = committed['code'] == 0 and committed['chat']['compaction']['summary'] == 'EXACT_PARENT_CHECKPOINT_1' and all(
            row['observedNs'] > committed['observedNs'] for row in wire if 'ENGINE_AGY_REOPEN' in json.dumps(row['body']))
        checks['cold_old_reconstructed_prompt_never_reintroduced'] = all('OLD_RECONSTRUCTED_HISTORY_MUST_NOT_RETURN' not in json.dumps(row['body']) for row in wire)
        checks['cold_native_owner_exited_before_ordinary_reopen'] = report['nativeExits'][0]['observedNs'] < report['nativeProcesses'][1]['observedNs']
    relevant = {report['enginePid'], report.get('reopenedEnginePid'), *[p['pid'] for p in report['nativeProcesses']]}
    relevant.update(row['pid'] for row in lines(root/'engine-source-hashes.jsonl'))
    ps = subprocess.check_output(['ps','-axo','pid=,ppid=,pgid=,command='],text=True).splitlines()
    residue = [line for line in ps if len(line.split(None,3))==4 and (int(line.split(None,3)[0]) in relevant or int(line.split(None,3)[2]) in relevant)]
    checks['independent_process_audit_empty'] = not residue
    hashes = {str(p.relative_to(root)):sha(p.read_bytes()) for p in [root/'report.json',root/'model.jsonl',root/'native-events.jsonl',root/'router.jsonl',root/'prepared-originals.jsonl',*root.glob('durable-*.json')]}
    result = {'fixture':str(root),'checks':checks,'passed':all(checks.values()),'hashes':hashes,
        'limits':{'nativeFrameIdsPreserved':False,'remoteInferenceClaimed':False,'modelIsControlledFixture':True},'processResidues':residue,'details':details}
    (root/'audit.json').write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps({'passed':result['passed'],'checks':len(checks),'failed':[k for k,v in checks.items() if not v]},indent=2))
    return 0 if result['passed'] else 1


if __name__=='__main__':
    raise SystemExit(main())
