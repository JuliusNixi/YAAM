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
    from engine import antigravity_tui
    from engine.antigravity_mcp import AntigravityMCPRouter
    original = antigravity_tui.AGYTUIProcess
    class RecordingProcess(original):
        def __enter__(self):
            result = super().__enter__()
            record(root / 'native-pids.jsonl', {'pid': self.proc.pid, 'home': self.extra_env.get('HOME')})
            return result
        def send(self, value):
            record(root / 'native-requests.jsonl', value)
            return super().send(value)
        def receive(self, *args, **kwargs):
            value = super().receive(*args, **kwargs)
            if value is not None:
                record(root / 'native-events.jsonl', value)
            return value
        def __exit__(self, *args):
            result = super().__exit__(*args)
            home = self.extra_env.get('HOME')
            if home and Path(home).is_dir():
                shutil.copytree(home, root / ('native-home-' + str(self.proc.pid)), symlinks=True)
            record(root / 'native-exits.jsonl', {'pid': self.proc.pid, 'returncode': self.proc.returncode})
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
    from engine.chat import main
    return main()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--worker', action='store_true')
    parser.add_argument('--timeout', type=int, default=85)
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
    attached = root / 'work/shared-fixture.txt'
    attached.write_text('READABLE_BY_BOTH_CHILDREN_821')
    parent_path.write_text(json.dumps({'id': 'agy-parent', 'messages': [{'role': 'user', 'content': 'PRIVATE_PARENT_FIXTURE'}],
        'tasks': [{'id': 'parent-private', 'text': 'PRIVATE_PARENT_TASK', 'done': False, 'suspended': True}]}))
    children, host_events, requests = {}, [], []
    child_ready, release_stop = threading.Event(), threading.Event()
    state = {'parent': 0, 'resolve': 0, 'control_sent': False}
    lock = threading.Lock()

    def child_ids():
        return sorted(children, key=lambda key: children[key].get('title', ''))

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
            names = _tool_names(body)
            step = {'text': 'ENGINE_AGY_IDLE'}
            if names and is_child:
                number = 1 if 'ENGINE_AGY_CHILD_1' in first_text else 2
                count = _results(body)
                if 'ENGINE_AGY_RESUME' in json.dumps(body.get('contents')):
                    step = {'text': 'ENGINE_AGY_RESUMED_SAME_UUID'}
                elif count == 0:
                    step = {'mcp': ['YAAM_conversation_isolation_sys', 'get_conversation_scope', {}]}
                elif count == 1:
                    step = {'mcp': ['YAAM_task_chat_sys', 'create_task', {'text': 'ENGINE_CHILD_TASK_' + str(number)}]}
                elif count == 2:
                    step = {'mcp': ['YAAM_task_chat_sys', 'list_tasks', {}]}
                elif count == 3:
                    ids = re.findall(r'task-[a-zA-Z0-9-]+', json.dumps(body.get('contents')))
                    step = {'mcp': ['YAAM_task_chat_sys', 'complete_task', {'task_id': ids[-1] if ids else 'missing-task'}]}
                elif count == 4:
                    step = {'mcp': ['YAAM_conversation_isolation_sys', 'read_authorized_file', {'path': str(parent_path)}]}
                elif count == 5:
                    deadline = time.monotonic()+5
                    while len(children) < 2 and time.monotonic() < deadline:
                        time.sleep(.02)
                    identities = child_ids()
                    sibling = identities[1 if number == 1 else 0] if len(identities) == 2 else 'missing'
                    target = chat_file(root / 'work', _subagent_conversation_id('agy-parent', sibling))
                    step = {'mcp': ['YAAM_conversation_isolation_sys', 'read_authorized_file', {'path': str(target)}]}
                elif count == 6:
                    step = {'mcp': ['YAAM_subagent_name_sys', 'read_subagent', {'agent_id': child_ids()[0]}]}
                elif count == 7:
                    step = {'mcp': ['YAAM_conversation_isolation_sys', 'read_authorized_file', {'path': str(attached)}]}
                elif number == 1 and count == 8:
                    child_ready.set()
                    release_stop.wait(timeout=35)
                    step = {'mcp': ['YAAM_task_chat_sys', 'list_tasks', {}]}
                else:
                    step = {'text': 'ENGINE_AGY_CHILD_' + str(number) + '_DONE'}
            elif names:
                if 'ENGINE_AGY_PARENT_RESOLVE' in text:
                    index = state['resolve']
                    state['resolve'] += 1
                    identities = child_ids()
                    if index < 4:
                        target = identities[index // 2]
                        step = {'mcp': ['YAAM_subagent_name_sys', 'read_subagent', {'agent_id': target}]} if index % 2 == 0 else {
                            'mcp': ['YAAM_subagent_name_sys', 'resolve_subagent', {'agent_id': target,
                                'result_summary': 'Verified native task completion and isolated child transcript.'}]}
                    else:
                        step = {'text': 'ENGINE_AGY_PARENT_RESOLVED'}
                elif '[YAAM native subagent control]' in text and 'ENGINE_AGY_RESUME' in text and not state['control_sent']:
                    match = re.search(r'"nativeAgentId"\s*:\s*"([a-f0-9-]+)"', text)
                    state['control_sent'] = True
                    step = calls.tool(body, 'send_message', {'Recipient': match.group(1), 'Message': 'ENGINE_AGY_RESUME'})
                elif state['parent'] == 0:
                    state['parent'] = 1
                    step = calls.define(body)
                elif state['parent'] in (1, 2):
                    step = calls.invoke(body, state['parent'])
                    state['parent'] += 1
                else:
                    step = {'text': 'ENGINE_AGY_PARENT_READY'}
            with lock:
                requests.append({'body': body, 'step': step, 'child': is_child})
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
    payload = {'provider': 'antigravity', 'model': '', 'effort': '', 'permissionMode': 'antigravity:always-proceed',
        'conversationId': 'agy-parent', 'requestId': 'initial', 'cwd': str(root / 'work'), 'liveSession': True,
        'holdSession': True, 'idleTimeoutMs': 5000, 'timeoutMs': 70000, 'prompt': 'ENGINE_AGY_PARENT', 'sourceText': 'ENGINE_AGY_PARENT'}
    payload['attachments'] = [{'kind': 'file', 'name': attached.name, 'path': str(attached)}]
    report = {'scope': 'engine.chat + LiveChatSession + installed AGY + real YAAM MCP, loopback model', 'enginePid': process.pid}
    try:
        send(payload)
        while not child_ready.is_set():
            if time.monotonic() >= deadline:
                raise TimeoutError('Child did not reach the host Stop checkpoint')
            try:
                event = incoming.get(timeout=.1)
            except queue.Empty:
                continue
            if event is None:
                raise RuntimeError('Engine exited before child checkpoint')
            if event.get('type') == 'result' and not children:
                raise RuntimeError('The parent finished without spawning its native children: '+str(event.get('result')))
        first = child_ids()[0]
        sent_at = time.monotonic()
        send({'type': 'subagent_control', 'controlId': 'host-stop', 'agentId': first, 'action': 'stop', 'sender': 'user'})
        time.sleep(.5)
        release_stop.set()
        stop = until(lambda e: e.get('type') == 'subagent_control_result' and e.get('controlId') == 'host-stop')
        report['stop'] = stop
        report['stopSeconds'] = round(time.monotonic()-sent_at, 3)
        assert stop['result'].get('accepted') and stop['result'].get('cooperative'), stop
        send({'type': 'subagent_control', 'controlId': 'host-resume', 'agentId': first, 'action': 'message',
            'content': 'ENGINE_AGY_RESUME', 'sender': 'user'})
        resumed = until(lambda e: e.get('type') == 'subagent_control_result' and e.get('controlId') == 'host-resume')
        report['resume'] = resumed
        assert resumed['result'].get('accepted'), resumed
        until(lambda e: any('ENGINE_AGY_RESUMED_SAME_UUID' in json.dumps(c) for c in children.values())
            and all(c.get('nativeStatus') in ('completed', 'waiting', 'stopped') for c in children.values()))
        for attempt in range(30):
            request = f'resolve-{attempt}'
            send({'type': 'followup', 'payload': {**payload, 'requestId': request, 'followupPrompt': 'ENGINE_AGY_PARENT_RESOLVE',
                'sourceText': 'ENGINE_AGY_PARENT_RESOLVE'}})
            ack = until(lambda e: e.get('type') == 'followup_ack' and e.get('requestId') == request)
            if ack.get('accepted'):
                break
            assert 'until the current response finishes' in ack.get('errorKey', ''), ack
            time.sleep(.2)
        else:
            raise RuntimeError("Parent remained busy after child continuation")
        resolved = until(lambda e: e.get('type') == 'result' and e.get('requestId') == request)
        report['resolved'] = resolved
        assert resolved['result']['ok'], resolved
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
    inherited_reads = {item['kwargs']['ticket']['antigravity.google/conversation_id'] for item in redeems
        if item['kwargs']['tool'] == 'read_authorized_file'
        and 'READABLE_BY_BOTH_CHILDREN_821' in json.dumps(item.get('result'))}
    child_catalogs = [_tool_names(r['body']) for r in requests if r['child'] and r['body'].get('tools')]
    receipts = [r for home in root.glob('native-home-*') for r in lines(home / 'yaam-tui/receipts.jsonl')]
    stop_id = next((r['agentId'] for r in lines(root / 'host-requests.jsonl') if r.get('controlId') == 'host-stop'), None)
    stopped = [r['sequence'] for r in receipts if r['nativeId'] == stop_id and r['stage'] == 'Stop'
        and r['event'].get('fullyIdle') and r['event'].get('terminationReason') == 'TERMINAL_CUSTOM_HOOK']
    resumed = [r['sequence'] for r in receipts if r['nativeId'] == stop_id and r['stage'] == 'Stop'
        and r['event'].get('fullyIdle') and (r.get('rows') or [{}])[-1].get('content') == 'ENGINE_AGY_RESUMED_SAME_UUID']
    report['nativeStop'] = {'child': stop_id, 'cooperativeSequences': stopped, 'resumedSequences': resumed}
    report['checks'] = {'twoNativeChildren': len(children)==2,
        'inheritedRead': inherited_reads == set(children) and len(children) == 2,
        'childCatalogsScoped': bool(child_catalogs) and all('call_mcp_tool' in names and
            not {'define_subagent','invoke_subagent','swarm','run_workflow'}.intersection(names) for names in child_catalogs),
        'separateAssignments': all(c.get('input') == 'ENGINE_AGY_CHILD_' + c['title'].split()[-1] for c in children.values()),
        'resumedSameNativeChildAfterIdleStop': len(stopped) == 1 and any(seq > stopped[0] for seq in resumed),
        'onlyTargetReceivedUserInput': [key for key, child in children.items() if any(m.get('sender') == 'user'
            and m.get('content') == 'ENGINE_AGY_RESUME' for m in child.get('messages', []))] == [stop_id],
        'noPermanentKill': not any(r['stage'] == 'PreToolUse' and r['event']['toolCall']['name'] in
            ('manage_subagents', 'terminate_agent', 'kill_command_or_subagent') for r in receipts),
        'oneNativeProcess': len(report['nativeProcesses'])==1,
        'childTasksCompletedAndSeparate': len(tasks)==2 and all(t and len(t['tasks'])==1 and t['tasks'][0]['done'] for t in tasks.values())
            and len({t['tasks'][0]['text'] for t in tasks.values() if t})==2,
        'parentTaskUntouched': json.loads(parent_path.read_text())['tasks'][0]['text']=='PRIVATE_PARENT_TASK',
        'hostCooperativeStop': report.get('stop', {}).get('result', {}).get('cooperative') is True,
        'hostResumeAcknowledged': report.get('resume', {}).get('result', {}).get('accepted') is True,
        'bothResolvedByParent': len(children)==2 and all(c.get('resolution') for c in children.values()),
        'realMCPRedemptions': len(redeems)>10, 'noHarnessError': 'error' not in report,
        'readerClosed': not reader.is_alive(), 'nativeProcessesExited': len(report['nativeExits'])==1}
    report['passed'] = all(report['checks'].values())
    (root / 'report.json').write_text(json.dumps(report, indent=2))
    print(json.dumps({key: report[key] for key in ('passed', 'checks', 'error') if key in report}, indent=2))
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
