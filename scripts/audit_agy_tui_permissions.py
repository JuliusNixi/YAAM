"""Audit the native public permission fixtures without issuing any new call."""
import hashlib
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / '.cache/parent-reset-native-review'
CASES = ('command-allow-final', 'command-deny-final', 'edit-allow-final', 'edit-deny-final', 'child-deny-final-2')


def lines(path):
    return [json.loads(row) for row in path.read_text().splitlines()] if path.exists() else []


def main():
    checks, hashes, pids, exits = {}, {}, [], {}
    for case in CASES:
        root = BASE / ('agy-tui-' + case)
        report = json.loads((root / 'report.json').read_text())
        pids.append(report['pid']); exits[case] = report['exitCode']
        events = lines(root / 'transport-events.jsonl')
        rows = [row for path in (root / 'profile/.gemini/antigravity-cli/brain').glob('*/.system_generated/logs/transcript_full.jsonl') for row in lines(path)]
        checks[case+'/no_error_or_residue'] = not report['error'] and not report['remainingProcesses'] and report['threadsClosed'] and report['exitCode'] == 0
        checks[case+'/one_correlated_review'] = len(report['reviews']) == 1 and bool(report['reviews'][0]['nativeAgentId'])
        checks[case+'/same_parent_pid'] = all(s['pid'] == report['pid'] and s['alive'] for s in report['snapshots'])
        if 'deny' in case:
            checks[case+'/native_denial'] = any(row.get('status') == 'ERROR' and 'user denied permission' in row.get('error', '') for row in rows)
            checks[case+'/subsequent_native_control'] = any(row.get('type') == 'GENERIC' and row.get('status') == 'DONE' and 'active subagent(s)' in row.get('content', '') for row in rows)
            checks[case+'/explicit_error_not_false_idle'] = any(e.get('result', {}).get('native_tui_declined') and e['result']['status'] == 'ERROR' and e['result']['fully_idle'] is False for e in events)
        else:
            checks[case+'/native_tool_success'] = any(e.get('step_update', {}).get('state') == 'DONE' and e['step_update'].get('tool_info', {}).get('name') in ('run_command', 'replace_file_content') for e in events)
        if case.startswith('command-allow'):
            checks[case+'/actual_command_output'] = any('Output:\nAGY_COMMAND_OK' in row.get('content', '') for row in rows)
        if case.startswith('command-deny'):
            checks[case+'/no_command_execution'] = not any('Output:\nAGY_COMMAND_OK' in row.get('content', '') for row in rows)
        if case.startswith('edit-'):
            checks[case+'/actual_file'] = (root / 'work/edit.txt').read_text().strip() == ('AFTER' if 'allow' in case else 'BEFORE')
        if case.startswith('child-'):
            checks[case+'/no_mcp_redemption'] = not lines(root / 'mcp-results.jsonl')
        for path in [root/'report.json', root/'transport-events.jsonl', *list((root/'profile/.gemini/antigravity-cli/brain').glob('*/.system_generated/logs/transcript_full.jsonl'))]:
            hashes[str(path.relative_to(ROOT))] = hashlib.sha256(path.read_bytes()).hexdigest()
    ps = subprocess.check_output(['ps', '-axo', 'pid=,ppid=,pgid=,command='], text=True).splitlines()
    residues = [line for line in ps if len(line.split(None, 3)) == 4 and any(int(line.split(None, 3)[i]) in pids for i in (0, 2))]
    checks['independent_process_audit_empty'] = not residues
    result = {'checks': checks, 'passed': all(checks.values()), 'pids': pids, 'exitCodes': exits, 'residues': residues, 'hashes': hashes,
        'scope': 'Installed native AGY CLI and transport; controlled loopback inference, no remote reasoning claim.'}
    (ROOT/'docs/evidence/agy-tui-permission-final.json').write_text(json.dumps(result, indent=2)+'\n')
    print(json.dumps({'passed':result['passed'], 'checks':len(checks), 'failed':[k for k,v in checks.items() if not v]}, indent=2))
    return int(not result['passed'])


if __name__ == '__main__':
    raise SystemExit(main())
