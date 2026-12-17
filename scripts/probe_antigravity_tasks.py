"""Replay the nuvola task-list request through an isolated engine and installed AGY.

Default: scripted loopback Gemini endpoint, real CLI/hooks/MCP/host persistence.
--real: use the logged-in provider and the specified model/effort instead.
No existing conversation or running app is changed. Evidence stays in --output.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT))
PROMPT = ('Crea un task in tasklist con nome "Test Task 1".\n'
          'Crea un gruppo di tasks in tasklist con nome "Test Task Group 1".\n'
          'Dentro il gruppo crea un task con nome "Test Task 2".\n'
          'Dentro il gruppo crea un task con nome "Test Task 3". Questo completalo.\n'
          'Crea un task in tasklist con nome "Test Task 4".\n'
          'Crea un task in tasklist con nome "Test Task 5".')
FOLLOWUP = 'Controlla la task list senza cambiarla: lascia aperti tutti i tasks tranne Test Task 3, già completato.'


def record(path, value):
    with path.open('a') as stream:
        stream.write(json.dumps(value, ensure_ascii=False) + '\n')


def worker(args):
    from engine import antigravity_tui, mcp_inject
    original = antigravity_tui.AGYTUIProcess

    class Recorder(original):
        def __exit__(self, *values):
            (args.output / 'native-screen.txt').write_text(self.screen())
            result = super().__exit__(*values)
            # Preserve only the isolated CLI profile, without following its keychain link.
            if self.proc is not None:
                shutil.copytree(self._home, args.output / ('native-home-' + str(self.proc.pid)),
                                symlinks=True, dirs_exist_ok=True)
                record(args.output / 'native-exits.jsonl', {'pid': self.proc.pid, 'code': self.proc.returncode})
            return result

    antigravity_tui.AGYTUIProcess = Recorder
    if args.startup_delay:
        write = mcp_inject._write_claude_config

        def delayed(*values, **kwargs):
            path = write(*values, **kwargs)
            config = json.loads(Path(path).read_text())
            spec = config['mcpServers']['YAAM_task_chat_sys']
            spec['args'] = ['-c', 'import runpy,time; time.sleep(' + str(args.startup_delay)
                            + '); runpy.run_module("engine.chat_task_mcp", run_name="__main__")']
            Path(path).write_text(json.dumps(config))
            return path
        mcp_inject._write_claude_config = delayed
    from engine.chat import main
    return main()


def scripted_step(body):
    from tests.fake_model_server import _tool_names
    names = _tool_names(body)
    if not names:
        return {'text': 'Task list test'}
    assert 'call_mcp_tool' in names, 'Native model request has no MCP tool'
    # Require native tool descriptions as well as the generic dispatch function.
    native = json.dumps(body.get('systemInstruction') or body.get('system_instruction') or {})
    assert 'YAAM_task_chat_sys' in native and 'create_task' in native, 'Missing native task catalog'
    contents = body.get('contents', [])
    followup_at = next((i for i in reversed(range(len(contents))) if FOLLOWUP in json.dumps(contents[i], ensure_ascii=False)), None)
    responses = [part['functionResponse'] for content in contents[followup_at or 0:]
                 for part in content.get('parts', []) if 'functionResponse' in part]
    tasks = {}
    for response in responses:
        output = response.get('response', {}).get('output', '')
        # The CLI can append a system reminder after the JSON tool receipt.
        value, _ = json.JSONDecoder().raw_decode(output[output.index('{'):])
        assert not value.get('error'), value
        for task in value.get('tasks', []):
            tasks[task['text']] = task['id']
    if followup_at is not None:
        if not responses:
            return {'mcp': ['YAAM_task_chat_sys', 'list_tasks', {}]}
        if len(responses) == 1:
            return {'mcp': ['YAAM_task_chat_sys', 'wait_for_user', {'reason': 'L’utente ha chiesto di preservare gli stati dei tasks.'}]}
        return {'text': 'Verificato: stati invariati.'}
    group = tasks.get('Test Task Group 1', 'missing')
    script = [('list_tasks', {}), ('create_task', {'text': 'Test Task 1'}),
              ('create_task', {'text': 'Test Task Group 1'}),
              ('create_task', {'text': 'Test Task 2', 'parent_id': group}),
              ('create_task', {'text': 'Test Task 3', 'parent_id': group}),
              ('complete_task', {'task_id': tasks.get('Test Task 3', 'missing')}),
              ('create_task', {'text': 'Test Task 4'}), ('create_task', {'text': 'Test Task 5'}),
              ('wait_for_user', {'reason': 'Richieste solo modifiche alla task list; attendo ulteriori istruzioni.'}),
              ('list_tasks', {})]
    if len(responses) >= len(script):
        return {'text': 'Lista aggiornata; solo Test Task 3 è completato.'}
    tool, arguments = script[len(responses)]
    return {'mcp': ['YAAM_task_chat_sys', tool, arguments]}


def run(args):
    root = args.output
    root.mkdir(parents=True, exist_ok=False)
    for name in ('work', 'tmp', 'home/.gemini/antigravity-cli'):
        (root / name).mkdir(parents=True)
    errors, requests, events = [], [], []
    server = None
    env = {key: value for key, value in os.environ.items() if not key.startswith('YAAM_')}
    env.update(TMPDIR=str(root / 'tmp'), PYTHONPATH=str(PROJECT), AGY_CLI_DISABLE_AUTO_UPDATE='1')
    if not args.real:
        from tests.fake_model_server import gemini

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
                requests.append(body)
                record(root / 'model-requests.jsonl', body)
                try:
                    step = scripted_step(body)
                except Exception as error:
                    errors.append(str(error))
                    step = {'text': 'FIXTURE_FAILED'}
                gemini(self, body, step, len(requests))

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        (root / 'home/.gemini/antigravity-cli/settings.json').write_text('{"modelProvider":"gemini"}')
        env.update(HOME=str(root / 'home'), GEMINI_API_KEY='loopback-fixture-only',
                   GOOGLE_GEMINI_BASE_URL=f'http://127.0.0.1:{server.server_port}')
    command = [sys.executable, str(Path(__file__).resolve()), '--output', str(root), '--worker',
               '--startup-delay', str(args.startup_delay)]
    incoming = queue.Queue()
    with (root / 'engine-stderr.txt').open('w') as stderr:
        process = subprocess.Popen(command, cwd=PROJECT, env=env, stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=stderr, text=True)
        chat = root / 'work/YAAM-data/chats/fixture/fixture.json'
        chat.parent.mkdir(parents=True, exist_ok=True)
        saved = {'id': 'fixture', 'messages': [{'role': 'user', 'content': PROMPT}], 'tasks': []}
        chat.write_text(json.dumps(saved))

        def read():
            for line in process.stdout:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                record(root / 'host-events.jsonl', event)
                incoming.put(event)
            incoming.put(None)

        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        payload = {'provider': 'antigravity', 'model': args.model if args.real else '',
                   'effort': args.effort if args.real else '', 'permissionMode': 'antigravity:request-review',
                   'conversationId': 'fixture', 'requestId': 'initial', 'cwd': str(root / 'work'),
                   'liveSession': True, 'holdSession': True, 'timeoutMs': args.timeout * 1000,
                   'prompt': PROMPT, 'sourceText': PROMPT}
        process.stdin.write(json.dumps(payload) + '\n')
        process.stdin.flush()
        result, first_result, first_tasks = None, None, None
        try:
            end = time.monotonic() + args.timeout + 15
            while time.monotonic() < end:
                event = incoming.get(timeout=max(.1, end - time.monotonic()))
                if event is None:
                    break
                events.append(event)
                if errors:
                    break
                if event.get('type') == 'tasks' and not event.get('conversationId'):
                    saved['tasks'] = event['tasks']
                    chat.write_text(json.dumps(saved))
                if event.get('type') == 'interaction' and event.get('interaction', {}).get('status') == 'pending':
                    errors.append('Unexpected user approval: ' + str(event['interaction'].get('title')))
                    break
                if event.get('type') == 'result':
                    result = event.get('result')
                    if event.get('requestId') == 'initial' and result.get('ok') and not errors:
                        first_result, first_tasks = result, json.loads(json.dumps(saved['tasks']))
                        followup = {**payload, 'requestId': 'followup', 'prompt': FOLLOWUP,
                                    'sourceText': FOLLOWUP, 'followupPrompt': FOLLOWUP, 'tasks': saved['tasks']}
                        process.stdin.write(json.dumps({'type': 'followup', 'payload': followup}) + '\n')
                        process.stdin.flush()
                        continue
                    break
        except queue.Empty:
            errors.append('Engine did not finish before the deadline')
        finally:
            try:
                process.stdin.write('{"type":"close_session","force":true}\n')
                process.stdin.flush()
                process.stdin.close()
            except BrokenPipeError:
                pass
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                errors.append('Engine required termination')
                process.terminate()
                process.wait(timeout=10)
            reader.join(timeout=5)
            process.stdout.close()
            if server:
                server.shutdown()
                server.server_close()
    tasks = json.loads(chat.read_text())['tasks']
    names = [task['text'] for task in tasks]
    group = next((task['id'] for task in tasks if task['text'] == 'Test Task Group 1'), None)
    checks = {'resultOK': bool(result and result.get('ok')),
        'followupOK': bool(first_result and result and events[-1].get('requestId') == 'followup' and result.get('ok')),
        'followupPreservesTasks': first_tasks is not None and tasks == first_tasks,
        'exactOutline': names == ['Test Task 1', 'Test Task Group 1', 'Test Task 2', 'Test Task 3', 'Test Task 4', 'Test Task 5'],
        'onlyTask3Done': [t['text'] for t in tasks if t['done']] == ['Test Task 3'],
        'exactParents': len(tasks) == 6 and all(t.get('parentId') == (group if t['text'] in ('Test Task 2', 'Test Task 3') else None) for t in tasks),
        'noSuspensions': not any(t.get('suspended') for t in tasks),
        'noAutomaticContinuation': not any(e.get('type') == 'tasks_continuation' for e in events),
        'noErrorsOrApprovals': not errors, 'engineExited': process.returncode == 0, 'readerExited': not reader.is_alive()}
    report = {'realModel': args.real, 'model': args.model if args.real else 'scripted loopback',
              'startupDelay': args.startup_delay, 'checks': checks, 'errors': errors, 'tasks': tasks,
              'result': result, 'passed': all(checks.values())}
    (root / 'report.json').write_text(json.dumps(report, indent=2, ensure_ascii=False))
    print(json.dumps({key: report[key] for key in ('passed', 'checks', 'errors')}, indent=2), flush=True)
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--worker', action='store_true')
    parser.add_argument('--real', action='store_true')
    parser.add_argument('--model', default='gemini-3.8-flash-high')
    parser.add_argument('--effort', default='high')
    parser.add_argument('--startup-delay', type=float, default=0)
    parser.add_argument('--timeout', type=int, default=180)
    arguments = parser.parse_args()
    arguments.output = arguments.output.resolve()
    sys.exit(worker(arguments) if arguments.worker else run(arguments))
