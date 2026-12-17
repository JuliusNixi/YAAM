"""Full engine.chat/LiveChatSession, installed AGY and real YAAM MCP servers.

Only the model is scripted over loopback. Observers record production calls;
no routing, controls, hook, permission or result is substituted.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT))


def record(path, value):
    with path.open('a') as stream:
        stream.write(json.dumps(value, default=str) + '\n')


def lines(path):
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


def worker(root):
    import hashlib
    files = ['engine/antigravity.py', 'engine/antigravity_tui.py', 'engine/agy_parent_context.py',
        'engine/agy_parent_history.py', 'engine/agy_parent_hooks.py', 'engine/agy_parent_editor.py',
        'engine/native_context_control.py', 'engine/native_child_generations.py', 'engine/native_child_replacement.py',
        'engine/file_access_hook.py', 'engine/native_mcp_routing.py']
    record(root / 'engine-source-hashes.jsonl', {'pid': os.getpid(), 'observedNs': time.time_ns(),
        'hashes': {name: hashlib.sha256((PROJECT / name).read_bytes()).hexdigest() for name in files}})
    from engine import permission_rpc
    from engine.antigravity_mcp import AntigravityMCPRouter
    from engine import antigravity_tui
    original = antigravity_tui.AGYTUIProcess
    class RecordingProcess(original):
        def __enter__(self):
            result = super().__enter__()
            record(root / 'native-pids.jsonl', {'pid': self.proc.pid, 'home': self.extra_env.get('HOME'), 'observedNs': time.time_ns()})
            return result
        def send(self, value):
            record(root / 'native-requests.jsonl', value)
            return super().send(value)
        def receive(self, *args, **kwargs):
            value = super().receive(*args, **kwargs)
            if value is not None:
                record(root / 'native-events.jsonl', {**value, 'observedNs': time.time_ns()})
            return value
        def _read_stdout(self, stream):
            def recorded():
                for line in stream:
                    try:
                        record(root / 'native-events.jsonl', json.loads(line))
                    except ValueError:
                        pass
                    yield line
            return super()._read_stdout(recorded())
        def __exit__(self, *args):
            (root / 'native-screen.txt').write_text(self.screen())
            result = super().__exit__(*args)
            home = self.extra_env.get('HOME')
            if home and Path(home).is_dir():
                shutil.copytree(home, root / ('native-home-' + str(self.proc.pid)), symlinks=True)
            record(root / 'native-exits.jsonl', {'pid': self.proc.pid, 'returncode': self.proc.returncode, 'observedNs': time.time_ns()})
            return result
    antigravity_tui.AGYTUIProcess = RecordingProcess
    for name in ('authorize', 'redeem'):
        original_method = getattr(AntigravityMCPRouter, name)
        def wrapped(self, *args, _name=name, _original=original_method, **kwargs):
            entry = {'operation': _name, 'args': args, 'kwargs': kwargs}
            try:
                result = _original(self, *args, **kwargs)
                entry['result'] = result
                return result
            except Exception as error:
                entry['error'] = str(error)
                raise
            finally:
                record(root / 'router.jsonl', entry)
        setattr(AntigravityMCPRouter, name, wrapped)
    from engine import agy_parent_context as parent_context, native_child_generations as generations
    fault = json.loads((root / 'fixture.json').read_text()).get('fault')
    injected = set()
    original_prepare = parent_context.prepare
    def capture(owner, item):
        from engine.chat_access import grant, effective_scope
        from engine.chat_isolation import update_live_scope
        from engine.file_access import Policy
        parent_only = root / 'work/parent-only-grant.txt'
        if not parent_only.exists():
            parent_only.write_text('PRIVATE_PARENT_GRANT_DETAIL_NEVER_TRANSFERRED')
            grant(owner.session.scope['root'], owner.session.scope['chat_id'], [str(parent_only)], 'read',
                reason='Isolated fixture: grant added to parent only after native child creation')
            update_live_scope(owner.session.scope)
            policy = Policy(effective_scope(owner.session.scope))
            record(root / 'parent-grant.jsonl', {'path': str(parent_only), 'parentRead': policy.can_read(parent_only)})
        result = original_prepare(owner, item)
        record(root / 'prepared-originals.jsonl', {'observedNs': time.time_ns(), 'proposal': result})
        for child in result['children']:
            target = root / ('durable-' + result['token'] + '-' + child['logicalId'] + '.json')
            shutil.copyfile(child['history']['durable_path'], target)
        return result
    parent_context.prepare = capture
    original_release = parent_context.release
    def releasing(context, item):
        result = original_release(context, item)
        if result:
            records = {c.id: {'nativeTerminated': bool(getattr(c, 'native_terminated', False)),
                'nativeActiveId': getattr(c, 'native_active_id', None), 'status': c.status}
                for c in context.owner.state['subagents'].sessions.values()}
            record(root / 'logical-native-state.jsonl', records)
            assert all(not c['nativeTerminated'] for c in records.values()), records
        return result
    parent_context.release = releasing
    original_retire = parent_context._retire_next
    def retiring(context):
        if fault == 'after-kill' and 'fault' not in injected and context.owner.process._killed:
            injected.add('fault'); record(root / 'injected.jsonl', {'kind': fault})
            raise ValueError('Injected failure after first confirmed native kill')
        return original_retire(context)
    parent_context._retire_next = retiring
    original_maintenance = parent_context._maintenance
    def maintenance(context, tool, args):
        if fault == 'after-checkpoint' and 'fault' not in injected and tool == 'define_subagent':
            injected.add('fault'); record(root / 'injected.jsonl', {'kind': fault})
            raise ValueError('Injected failure after confirmed native parent checkpoint')
        return original_maintenance(context, tool, args)
    parent_context._maintenance = maintenance
    original_update = generations.update_journal
    def update(scope, callback):
        if fault == 'host-commit' and 'fault' not in injected and callback.__name__ == 'activate_all':
            injected.add('fault'); record(root / 'injected.jsonl', {'kind': fault})
            raise OSError('Injected host atomic journal save failure')
        return original_update(scope, callback)
    generations.update_journal = update
    from engine.chat import main
    return main()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--worker', action='store_true')
    parser.add_argument('--timeout', type=int, default=120)
    parser.add_argument('--reopen', action='store_true')
    parser.add_argument('--host-reopen', action='store_true')
    parser.add_argument('--children', type=int, choices=(1, 2), default=1)
    parser.add_argument('--child-model', choices=('flash_lite', 'flash', 'pro'))
    parser.add_argument('--assignment-kib', type=int, default=0, help='Append marked synthetic data to the initial assignment')
    parser.add_argument('--checkpoint-kib', type=int, default=0, help='Append marked synthetic data to child-only checkpoints')
    target = parser.add_mutually_exclusive_group()
    target.add_argument('--child-only', action='store_true')
    target.add_argument('--child-first', action='store_true', help='Checkpoint the child, then its parent')
    parser.add_argument('--fault', choices=('after-kill', 'after-checkpoint', 'host-commit', 'host-abort'))
    args = parser.parse_args()
    root = args.output.resolve()
    if args.worker:
        return worker(root)
    root.mkdir(parents=True, exist_ok=False)
    os.chmod(root, 0o700)
    for directory in ('work', 'tmp', 'home/.gemini/antigravity-cli'):
        (root / directory).mkdir(parents=True)
    (root / 'home/.gemini/antigravity-cli/settings.json').write_text(json.dumps({'modelProvider': 'gemini'}))
    from engine.project_layout import chat_file
    from engine.chat_scope import _subagent_conversation_id
    from tests.fake_model_server import gemini, _tool_names, _results
    import agy_probe_calls as calls
    parent_path = chat_file(root / 'work', 'agy-parent')
    parent_path.parent.mkdir(parents=True)
    parent_path.write_text(json.dumps({'id': 'agy-parent', 'provider': 'antigravity', 'model': '', 'effort': '',
        'messages': [{'role': 'user', 'content': 'PRIVATE_PARENT_FIXTURE'}],
        'tasks': [{'id': 'parent-private', 'text': 'PRIVATE_PARENT_TASK', 'done': False, 'suspended': True}]}))
    children, host_events, requests = {}, [], []
    child_ready, release_stop = threading.Event(), threading.Event()
    state = {'parent': 0, 'resolve': 0, 'control_sent': False}
    lock = threading.Lock()

    def child_ids():
        return sorted(children, key=lambda key: children[key].get('title', ''))

    startup_delayed = []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def reply(self, value):
            data = json.dumps(value).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        def do_GET(self):
            self.reply({'models': [{'name': 'models/gemini-2.5-flash', 'displayName': 'Gemini',
                'supportedGenerationMethods': ['generateContent', 'streamGenerateContent'],
                'inputTokenLimit': 1048576, 'outputTokenLimit': 65536}]})
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))) or b'{}')
            if ':countTokens' in self.path:
                return self.reply({'totalTokens': 10})
            text = '\n'.join(part.get('text', '') for content in body.get('contents', [])
                if content.get('role') == 'user' for part in content.get('parts', []))
            first_text = '\n'.join(part.get('text', '') for part in (body.get('contents') or [{}])[0].get('parts', []))
            is_child = 'ENGINE_AGY_CHILD_' in first_text
            if not startup_delayed and not is_child and body.get('tools'):
                startup_delayed.append(True)
                time.sleep(2)  # Let the real native MCP startup finish before instant loopback inference.
            names = _tool_names(body)
            step = {'text': 'ENGINE_AGY_IDLE'}
            if names and is_child:
                restored = ('transcript_jsonl' in first_text and 'creationSnapshotSha256' in first_text
                            or 'ENGINE_AGY_CHILD_CHECKPOINT' in first_text)
                continuation = any(re.fullmatch(r'[^\n]*\n\n<SYSTEM_MESSAGE>\n\[Message\] timestamp=\S+ sender=\S+ '
                    r'priority=\S+ content=ENGINE_AGY_VERIFY\n</SYSTEM_MESSAGE>', part.get('text', ''))
                    for content in body.get('contents', [])[1:] for part in content.get('parts', []))
                if restored and not continuation:
                    step = {'text': 'INTEGRAL_CHECKPOINT_READY'}
                elif not restored and _results(body) == 0:
                    step = {'mcp': ['YAAM_task_chat_sys', 'create_task', {'text': 'ORIGINAL_DETAIL_719_COBALT'}]}
                elif not restored and _results(body) == 1:
                    ids = re.findall(r'task-[a-zA-Z0-9-]+', json.dumps(body.get('contents')))
                    step = {'mcp': ['YAAM_task_chat_sys', 'update_task', {'task_id': ids[-1], 'text': 'Verify checkpoint'}]} if ids else {'text': 'FIXTURE_MCP_DENIED'}
                elif not restored and _results(body) == 2:
                    ids = re.findall(r'task-[a-zA-Z0-9-]+', json.dumps(body.get('contents')))
                    step = {'mcp': ['YAAM_task_chat_sys', 'complete_task', {'task_id': ids[-1]}]} if ids else {'text': 'FIXTURE_MCP_DENIED'}
                elif restored and continuation and _results(body) == 0:
                    step = {'mcp': ['YAAM_conversation_isolation_sys', 'read_authorized_file', {'path': str(root / 'work/parent-only-grant.txt')}]}
                elif restored and continuation and _results(body) == 1:
                    step = {'mcp': ['YAAM_task_chat_sys', 'list_tasks', {}]}
                else:
                    step = {'text': 'MEMORY_PRESENT' if 'ORIGINAL_DETAIL_719_COBALT' in json.dumps(body) else 'CHILD_READY'}
                    if args.reopen:
                        step['text'] += '\n\nWhich fixture label should I verify next?'
            elif names:
                user_parts = [(i, part['text']) for i, content in enumerate(body.get('contents', [])) if content.get('role') == 'user'
                    for part in content.get('parts', []) if isinstance(part.get('text'), str) and (
                        part['text'].startswith('<USER_REQUEST>') or
                        re.search(r'(?m)^(?:ENGINE_AGY_(?:PARENT|VERIFY|RESOLVE|REOPEN)\b|\[YAAM parent recovery\]|\[YAAM native (?:parent context maintenance|child context replacement)\])', part['text']))]
                last_index, last_text = user_parts[-1] if user_parts else (0, '')
                recent_calls = [part for content in body.get('contents', [])[last_index:] for part in content.get('parts', []) if 'functionCall' in part]
                maintenance = re.search(r'(?m)^\[YAAM native (?:parent context maintenance|child context replacement)\]\n([^\n]+)', last_text)
                if maintenance and not recent_calls:
                    native = json.loads(maintenance[1])['nativeCreation']
                    step = {'tool': [native['tool'], native['arguments']]}
                elif '[YAAM parent recovery] The host is holding' in last_text:
                    inventory = last_text.split('[YAAM past subagent work]', 1)[1]
                    records, _ = json.JSONDecoder().raw_decode(inventory[inventory.index('\n[') + 1:])
                    unfinished = [r['id'] for r in records if r.get('needsReview')]
                    if len(recent_calls) < len(unfinished):
                        step = {'mcp': ['YAAM_subagent_name_sys', 'read_subagent', {'agent_id': unfinished[len(recent_calls)]}]}
                    elif len(recent_calls) < 2 * len(unfinished) and 'wait_subagent_for_user' in last_text:
                        step = {'mcp': ['YAAM_subagent_name_sys', 'wait_subagent_for_user', {
                            'agent_id': unfinished[len(recent_calls) - len(unfinished)],
                            'reason': 'The fixture child asked which label to verify next.'}]}
                    else:
                        step = {'text': 'ENGINE_AGY_REVIEW_COMPLETE'}
                elif 'ENGINE_AGY_RESOLVE' in last_text and len(recent_calls) < 2:
                    match = re.search(r'ENGINE_AGY_RESOLVE ([a-f0-9-]+)', last_text)
                    if recent_calls:
                        step = {'mcp': ['YAAM_subagent_name_sys', 'resolve_subagent', {'agent_id': match[1],
                            'result_summary': 'Verified native MCP task creation and completion in the child transcript.'}]}
                    else:
                        step = {'mcp': ['YAAM_subagent_name_sys', 'read_subagent', {'agent_id': match[1]}]}
                elif 'ENGINE_AGY_VERIFY' in last_text and not recent_calls:
                    match = re.search(r'ENGINE_AGY_VERIFY ([a-f0-9-]+)', last_text)
                    step = calls.tool(body, 'send_message', {'Recipient': match[1], 'Message': 'ENGINE_AGY_VERIFY'})
                elif 'ENGINE_AGY_PARENT' in last_text and not recent_calls:
                    step = calls.define(body)
                elif 'ENGINE_AGY_PARENT' in last_text and 1 <= len(recent_calls) <= args.children:
                    step = calls.invoke(body, len(recent_calls), args.child_model if len(recent_calls) == 1 else None,
                        calls.long_text(args.assignment_kib) if args.assignment_kib else '')
                else:
                    step = {'text': 'ENGINE_AGY_PARENT_READY'}
            with lock:
                requests.append({'body': body, 'step': step, 'child': is_child, 'observedNs': time.time_ns()})
                record(root / 'model.jsonl', requests[-1])
                request_number = len(requests)
            try:
                gemini(self, body, step, request_number)
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.daemon_threads = True
    server_thread = threading.Thread(target=server.serve_forever)
    server_thread.start()
    env = {k: os.environ[k] for k in ('PATH', 'LANG', 'LC_ALL', 'SYSTEMROOT') if k in os.environ}
    env.update(HOME=str(root / 'home'), TMPDIR=str(root / 'tmp'), PYTHONPATH=str(PROJECT),
        GEMINI_API_KEY='loopback-fixture-only', GOOGLE_GEMINI_BASE_URL=f'http://127.0.0.1:{server.server_port}',
        AGY_CLI_DISABLE_AUTO_UPDATE='1')
    (root / 'fixture.json').write_text(json.dumps({'fault': args.fault, 'children': args.children}))
    stderr = (root / 'engine-stderr.txt').open('w')
    process = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), '--output', str(root), '--worker'],
        cwd=PROJECT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True, start_new_session=True)
    incoming = queue.Queue()
    def read():
        for line in process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            host_events.append(event)
            record(root / 'host-events.jsonl', event)
            if event.get('type') == 'subagent':
                child = event['subagent']
                children[child['id']] = child
            incoming.put(event)
        incoming.put(None)
    reader = threading.Thread(target=read)
    reader.start()
    def send(value):
        record(root / 'host-requests.jsonl', value)
        process.stdin.write(json.dumps(value)+'\n')
        process.stdin.flush()
    deadline = time.monotonic()+args.timeout
    def until(predicate):
        while time.monotonic()<deadline:
            event = incoming.get(timeout=max(.01, deadline-time.monotonic()))
            if event is None:
                raise RuntimeError('Engine exited before receipt')
            if event.get('type') == 'interaction' and event.get('interaction', {}).get('status') == 'pending':
                raise RuntimeError('Unexpected interaction: '+json.dumps(event))
            if predicate(event):
                return event
        raise TimeoutError('Engine probe deadline')
    payload = {'provider': 'antigravity', 'model': '', 'effort': '', 'permissionMode': 'antigravity:request-review',
        'conversationId': 'agy-parent', 'requestId': 'initial', 'cwd': str(root / 'work'), 'liveSession': True,
        'holdSession': True, 'idleTimeoutMs': 5000, 'timeoutMs': 70000, 'prompt': 'ENGINE_AGY_PARENT', 'sourceText': 'ENGINE_AGY_PARENT'}
    report = {'scope': 'engine.chat + LiveChatSession + installed AGY + real YAAM MCP, loopback model', 'enginePid': process.pid}
    if args.child_model:
        payload['sourceText'] += '\nSubagent "Engine fixture 1": model=' + args.child_model
        payload['prompt'] = payload['sourceText']
    recovered = False
    try:
        send(payload)
        until(lambda e: e.get('type') == 'result' and len(children) == args.children and all(c.get('nativeStatus') in ('completed', 'waiting', 'stopped') for c in children.values()))
        report['initialChild'] = next(iter(children))
        if args.children == 2:
            send({'type': 'followup', 'payload': {**payload, 'requestId': 'resolve',
                'followupPrompt': 'ENGINE_AGY_RESOLVE ' + report['initialChild'], 'sourceText': 'Resolve fixture'}})
            until(lambda e: e.get('type') == 'result' and e.get('requestId') == 'resolve')
            assert children[report['initialChild']]['status'] == 'completed'
        report['initialStates'] = {key: {'status': c['status'], 'resolution': c.get('resolution')} for key, c in children.items()}
        report['cycles'] = []
        for phase in (1, 2):
            key = 'parent-reset-' + str(phase)
            before = {k: {'status': c['status'], 'resolution': c.get('resolution')} for k, c in children.items()}
            request = {'type': 'context_control', 'controlId': key, 'reason': 'compaction',
                'context': 'EXACT_PARENT_CHECKPOINT_' + str(phase), 'holdUntilCommit': True,
                'checkpointChat': {**json.loads(parent_path.read_text()), 'dismissedSubagents': [],
                    'compaction': {'summary': 'EXACT_PARENT_CHECKPOINT_' + str(phase), 'through': 1}}}
            for attempt in range(20):
                if args.child_only or args.child_first and phase == 1:
                    request.update(agentId=report['initialChild'], context='ENGINE_AGY_CHILD_CHECKPOINT ' + str(phase))
                    if args.checkpoint_kib:
                        request['context'] += '\n' + calls.long_text(args.checkpoint_kib)
                send(request)
                ready = until(lambda e: e.get('type') == 'context_control_result' and e.get('controlId') == key)
                detail = ready['result'].get('detail', '')
                if ready['result'].get('contextChanged') or ready['result'].get('contextReplaced') or not any(
                        message in detail for message in ('become idle', 'Wait for the current parent response')):
                    break
                time.sleep(.2)
            reopened = False
            if ready['result'].get('recoveryRequired') and args.reopen and not recovered:
                report['recoveryFailure'] = ready
                send({'type': 'close_session', 'force': True})
                process.stdin.close()
                process.wait(timeout=15)
                reader.join(timeout=5)
                assert not reader.is_alive()
                process.stdout.close()
                report['stoppedEnginePid'] = process.pid
                (root / 'fixture.json').write_text(json.dumps({'fault': None, 'children': args.children}))
                command = (['node', str(PROJECT / 'scripts/probe_agy_host_reopen.cjs'), str(root)] if args.host_reopen
                    else [sys.executable, str(Path(__file__).resolve()), '--output', str(root), '--worker'])
                process = subprocess.Popen(command,
                    cwd=PROJECT, env={**env, 'YAAM_PROBE_PYTHON': sys.executable}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True, start_new_session=True)
                report['reopenedEnginePid'] = process.pid
                incoming = queue.Queue()
                reader = threading.Thread(target=read)
                reader.start()
                send({**payload, 'requestId': 'reopened', 'prompt': 'OLD_RECONSTRUCTED_HISTORY_MUST_NOT_RETURN\nENGINE_AGY_REOPEN', 'sourceText': 'ENGINE_AGY_REOPEN'})
                prepared = until(lambda e: e.get('type') == 'context_recovery_prepared')
                # Exercise the production host storage before the same ACK the
                # live runner sends. The native parent cannot see the new turn
                # while this durable host commit remains outstanding.
                time.sleep(.5)
                assert not any('ENGINE_AGY_REOPEN' in json.dumps(r['body']) for r in requests)
                commit_script = """const fs=require('node:fs');
const {createChatStorage}=require('./src/main/chat-storage');
const input=JSON.parse(fs.readFileSync(0,'utf8'));
createChatStorage({useWorker:false}).recoverNativeCheckpoint(input.folder,input.id,input.proposal)
.then(result=>{console.log(JSON.stringify(result));process.exit(result.ok?0:1)});"""
                if args.host_reopen:
                    (root / 'release-host-commit').write_text('ready')
                    committed = until(lambda e: e.get('type') == 'host_recovery_commit')
                    report['reopenedHostCommit'] = {'code': 0 if committed['result'].get('ok') else 1,
                        **{k: committed[k] for k in ('observedNs', 'chat', 'result')}, 'productionPool': True}
                    assert committed['result'].get('ok'), committed
                    reopened_release = until(lambda e: e.get('type') == 'context_control_result' and e.get('result', {}).get('released'))
                else:
                    commit = subprocess.run(['node', '-e', commit_script], cwd=PROJECT, input=json.dumps({
                        'folder': str(parent_path.parent.parent), 'id': 'agy-parent', 'proposal': prepared['result']}),
                        text=True, capture_output=True, timeout=15)
                    report['reopenedHostCommit'] = {'code': commit.returncode, 'stdout': commit.stdout, 'stderr': commit.stderr,
                        'observedNs': time.time_ns(), 'chat': json.loads(parent_path.read_text())}
                    assert commit.returncode == 0, report['reopenedHostCommit']
                    send({'type': 'context_control', 'controlId': key+'-reopen-release', 'operation': 'release',
                        'contextToken': prepared['result']['contextToken']})
                    reopened_release = until(lambda e: e.get('type') == 'context_control_result' and e.get('controlId') == key+'-reopen-release')
                reopened_turn = until(lambda e: e.get('type') == 'result' and e.get('requestId') == 'reopened')
                assert reopened_turn.get('ok', reopened_turn.get('result', {}).get('ok')), reopened_turn
                assert any('ENGINE_AGY_REOPEN' in json.dumps(r['body']) for r in requests)
                assert not any('OLD_RECONSTRUCTED_HISTORY_MUST_NOT_RETURN' in json.dumps(r['body']) for r in requests)
                ready = prepared
                report['reopenedPrepared'] = prepared
                recovered = reopened = True
            if ready['result'].get('recoveryRequired') and args.fault in ('after-kill', 'after-checkpoint') and not recovered:
                report['recoveryFailure'] = ready
                request['controlId'] = key + '-retry'
                send(request)
                ready = until(lambda e: e.get('type') == 'context_control_result' and e.get('controlId') == request['controlId'])
                recovered = True
            report['cycles'].append({'ready': ready, 'before': before})
            assert ready['result'].get('contextReplaced'), ready
            if args.fault == 'host-abort' and not recovered:
                send({'type': 'context_control', 'controlId': key+'-abort', 'operation': 'abort', 'contextToken': ready['result']['contextToken']})
                report['recoveryFailure'] = until(lambda e: e.get('controlId') == key+'-abort')
                assert report['recoveryFailure']['result'].get('recoveryRequired')
                request['controlId'] = key + '-retry'
                send(request)
                ready = until(lambda e: e.get('type') == 'context_control_result' and e.get('controlId') == request['controlId'])
                recovered = True
            if reopened:
                released = reopened_release
            else:
                send({'type': 'context_control', 'controlId': key+'-release', 'operation': 'release', 'contextToken': ready['result']['contextToken']})
                released = until(lambda e: e.get('type') == 'context_control_result' and e.get('controlId') == key+'-release')
            if released['result'].get('recoveryRequired') and args.fault == 'host-commit' and not recovered:
                report['recoveryFailure'] = released
                request['controlId'] = key + '-retry'
                send(request)
                ready = until(lambda e: e.get('type') == 'context_control_result' and e.get('controlId') == request['controlId'])
                assert ready['result'].get('contextReplaced'), ready
                send({'type': 'context_control', 'controlId': key+'-release-retry', 'operation': 'release', 'contextToken': ready['result']['contextToken']})
                released = until(lambda e: e.get('controlId') == key+'-release-retry')
                recovered = True
            report['cycles'][-1]['released'] = released
            report['cycles'][-1]['after'] = {k: {'status': c['status'], 'resolution': c.get('resolution')} for k, c in children.items()}
            assert report['cycles'][-1]['after'] == before, report['cycles'][-1]
            assert released['result'].get('released'), released
            journal_path = root / 'work/YAAM-data/chats/agy-parent/native-child-generations.json'
            journal = json.loads(journal_path.read_text())
            report['cycles'][-1]['continuations'] = []
            for logical, child_entry in journal['children'].items():
                active = child_entry['activeNativeId']
                verification_id = 'verify-' + str(phase) + '-' + logical
                sent = time.time_ns()
                send({'type': 'followup', 'payload': {**payload, 'requestId': verification_id,
                    'followupPrompt': 'ENGINE_AGY_VERIFY '+active, 'sourceText': 'ENGINE_AGY_VERIFY '+active}})
                until(lambda e: e.get('type') == 'result' and e.get('requestId') == verification_id)
                while time.monotonic() < deadline:
                    native = lines(root / 'native-events.jsonl')
                    completed = [e for e in native if e.get('observedNs', 0) > sent and e.get('event') == 'result'
                        and e.get('result', {}).get('conversation_id') == active and e['result'].get('fully_idle')]
                    redeemed = [e for e in lines(root / 'router.jsonl') if e['operation'] == 'redeem'
                        and e.get('kwargs', {}).get('tool') == 'list_tasks'
                        and e['kwargs'].get('ticket', {}).get('antigravity.google/conversation_id') == active]
                    if completed and redeemed:
                        break
                    time.sleep(.05)
                assert completed and redeemed, {'active': active, 'terminal': completed, 'redeemed': redeemed}
                report['cycles'][-1]['continuations'].append({'logicalId': logical, 'nativeId': active,
                    'sentNs': sent, 'terminal': completed[-1], 'redeemed': redeemed[-1]})
            report['cycles'][-1]['journal'] = journal
        time.sleep(.5)
        send({'type': 'close_session', 'force': True})
        process.stdin.close()
        process.wait(timeout=12)
    except Exception as error:
        report['error'] = repr(error)
    finally:
        release_stop.set()
        if not process.stdin.closed:
            process.stdin.close()
        if process.poll() is None:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=5)
                report['forcedShutdown'] = True
        for item in lines(root / 'native-pids.jsonl'):
            try:
                os.killpg(item['pid'], signal.SIGKILL)
                report['forcedNativeCleanup'] = True
            except ProcessLookupError:
                pass
        reader.join(timeout=5)
        process.stdout.close()
        stderr.close()
        server.shutdown()
        server.server_close()
        server_thread.join(timeout=5)
    from engine.subagent_tasks import read_state
    tasks = {key: read_state(root / 'work', _subagent_conversation_id('agy-parent', key)) for key in children}
    report.update(children=children, taskStates=tasks, nativeProcesses=lines(root / 'native-pids.jsonl'),
        nativeExits=lines(root / 'native-exits.jsonl'), returncode=process.returncode)
    router = lines(root / 'router.jsonl')
    redeems = [item for item in router if item['operation'] == 'redeem']
    report['checks'] = {'nativeProcessCountAsExpected': len(report['nativeProcesses']) == (2 if args.reopen else 1),
        'twoCheckpointCycles': len(report.get('cycles', [])) == 2 and all(c.get('released', {}).get('result', {}).get('released') for c in report.get('cycles', [])),
        'logicalChildStable': len(children) == args.children,
        'recoveryCompleted': not args.fault or recovered,
        'taskStatesPreserved': all(c.get('before') == c.get('after') for c in report.get('cycles', [])),
        'logicalChildrenNotTerminated': len(lines(root / 'logical-native-state.jsonl')) == (0 if args.child_only else 1 if args.child_first else 2)
            and all(not c.get('nativeTerminated') for c in children.values()),
        'realMCPRedemptions': len(redeems) >= 2,
        'noHarnessError': 'error' not in report, 'readerClosed': not reader.is_alive(),
        'nativeProcessesExited': len(report['nativeExits']) == (2 if args.reopen else 1)}
    report['passed'] = all(report['checks'].values())
    (root / 'report.json').write_text(json.dumps(report, indent=2))
    print(json.dumps({key: report[key] for key in ('passed', 'checks', 'error') if key in report}, indent=2))
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
