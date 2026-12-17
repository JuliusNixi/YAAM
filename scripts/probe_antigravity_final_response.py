"""Isolated real AGY CLI/MCP/engine test of a native turn ending without a report.

No live app, existing chat, login or remote inference is used. A public fixture
hook ends the turn after completed tools. --never-answer also stops recovery
turns after tools to verify the bounded, visible failure.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import shlex
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT))
PROMPT = "Crea e completa il task 'Verifica sintetica', poi comunicami il risultato."
ANSWER = "Ho completato la verifica sintetica e controllato il risultato."


def record(path, value):
    with path.open("a") as stream:
        stream.write(json.dumps(value, ensure_ascii=False) + "\n")


def worker(root, never_answer=False):
    from engine import antigravity_tui
    original = antigravity_tui.AGYTUIProcess

    class Recorder(original):
        def _install_hooks(self):
            super()._install_hooks()
            path = self._home / ".gemini/config/hooks.json"
            hooks = json.loads(path.read_text())
            hooks["YAAM-fixture-silent-turn"] = {"PostInvocation": [{
                "type": "command", "command": shlex.join([sys.executable, str(root / "silent-hook.py")]),
                "timeout": 5}]}
            path.write_text(json.dumps(hooks))

        def send(self, value):
            if not never_answer and "[YAAM final response]" in value.get("message", {}).get("content", ""):
                (root / "stop-after-tools").unlink(missing_ok=True)
            record(root / "native-inputs.jsonl", {
                "pid": self.proc.pid, "nativeId": self.native_id, "input": value})
            return super().send(value)

        def __exit__(self, *args):
            native_id = self.native_id
            result = super().__exit__(*args)
            record(root / "native-exits.jsonl", {
                "pid": self.proc.pid, "nativeId": native_id, "code": self.proc.returncode})
            return result

    antigravity_tui.AGYTUIProcess = Recorder
    from engine.chat import main
    return main()


def run(args):
    root = args.output
    root.mkdir(parents=True, exist_ok=False)
    for name in ("work", "tmp", "home/.gemini/antigravity-cli"):
        (root / name).mkdir(parents=True)
    (root / "home/.gemini/antigravity-cli/settings.json").write_text('{"modelProvider":"gemini"}')
    # A public native hook ends the first turn immediately after completed work.
    # No fake transport result is substituted: the real CLI reports its Stop.
    (root / "silent-hook.py").write_text(
        "import json\nfrom pathlib import Path\n"
        + "print(json.dumps({'terminationBehavior':'terminate'} if Path("
        + repr(str(root / "stop-after-tools")) + ").exists() else {}))\n")
    from tests.fake_model_server import gemini, _tool_names
    errors = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, value):
            data = json.dumps(value).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self.reply({"models": [{"name": "models/gemini-2.5-flash", "displayName": "Fixture",
                "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
                "inputTokenLimit": 1048576, "outputTokenLimit": 65536}]})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            if ":countTokens" in self.path:
                return self.reply({"totalTokens": 10})
            record(root / "model-requests.jsonl", body)
            contents = body.get("contents", [])
            recovery = any("[YAAM final response] Host notice" in part.get("text", "")
                           for item in contents if item.get("role") == "user"
                           for part in item.get("parts", []))
            step = {"text": "Fixture title"}
            if _tool_names(body):
                try:
                    responses = [part["functionResponse"] for item in contents
                                 for part in item.get("parts", []) if "functionResponse" in part]
                    if recovery:
                        step = ({"mcp": ["YAAM_task_chat_sys", "list_tasks", {}]} if args.never_answer
                                else {"text": ANSWER})
                    elif not responses:
                        step = {"mcp": ["YAAM_task_chat_sys", "create_task", {"text": "Verifica sintetica"}]}
                    elif len(responses) == 1:
                        output = responses[0].get("response", {}).get("output", "")
                        task = json.loads(output[output.index("{"):])["task"]
                        step = {"mcp": ["YAAM_task_chat_sys", "complete_task", {"task_id": task["id"]}]}
                    else:
                        step = {"mcp": ["YAAM_task_chat_sys", "list_tasks", {}]}
                except Exception as error:
                    errors.append(str(error))
                    step = {"text": "FIXTURE_FAILED"}
            gemini(self, body, step, 1)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    env = {key: value for key, value in os.environ.items() if not key.startswith("YAAM_")}
    env.update(HOME=str(root / "home"), TMPDIR=str(root / "tmp"), PYTHONPATH=str(PROJECT),
               PYTHONDONTWRITEBYTECODE="1", AGY_CLI_DISABLE_AUTO_UPDATE="1",
               GEMINI_API_KEY="loopback-fixture-only",
               GOOGLE_GEMINI_BASE_URL=f"http://127.0.0.1:{server.server_port}")
    chat = root / "work/YAAM-data/chats/fixture/fixture.json"
    chat.parent.mkdir(parents=True)
    saved = {"id": "fixture", "messages": [{"role": "user", "content": PROMPT}], "tasks": []}
    chat.write_text(json.dumps(saved))
    events, incoming = [], queue.Queue()
    with (root / "engine-stderr.txt").open("w") as stderr:
        process = subprocess.Popen([sys.executable, str(Path(__file__).resolve()),
            "--output", str(root), "--worker", *(["--never-answer"] if args.never_answer else [])],
            cwd=PROJECT, env=env, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=stderr, text=True)

        def read():
            for line in process.stdout:
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                record(root / "host-events.jsonl", event)
                incoming.put(event)
            incoming.put(None)

        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        payload = {"provider": "antigravity", "model": "", "effort": "",
                   "permissionMode": "antigravity:request-review", "conversationId": "fixture",
                   "requestId": "initial", "cwd": str(root / "work"), "liveSession": True,
                   "holdSession": True, "timeoutMs": 90000, "prompt": PROMPT, "sourceText": PROMPT}
        process.stdin.write(json.dumps(payload) + "\n")
        process.stdin.flush()
        result = None
        try:
            deadline = time.monotonic() + 100
            while time.monotonic() < deadline:
                event = incoming.get(timeout=max(.1, deadline - time.monotonic()))
                if event is None:
                    break
                events.append(event)
                if event.get("type") == "tasks" and not event.get("conversationId"):
                    saved["tasks"] = event["tasks"]
                    chat.write_text(json.dumps(saved))
                    if saved["tasks"] and all(task["done"] for task in saved["tasks"]):
                        (root / "stop-after-tools").touch()
                if event.get("type") == "interaction":
                    errors.append("Unexpected user interaction")
                    break
                if event.get("type") == "result":
                    result = event["result"]
                    break
        except queue.Empty:
            errors.append("Engine did not finish before the deadline")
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
                errors.append("Engine required termination")
                process.terminate()
                process.wait(timeout=10)
            reader.join(timeout=5)
            process.stdout.close()
            server.shutdown()
            server.server_close()
            server_thread.join(timeout=5)
    def records(name):
        path = root / name
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
    inputs = records("native-inputs.jsonl")
    exits = records("native-exits.jsonl")
    checks = {
        "taskCompleted": len(saved["tasks"]) == 1 and saved["tasks"][0]["done"],
        "recoveryCount": sum(e.get("type") == "response_continuation" for e in events) == (2 if args.never_answer else 1),
        "sameNativeProcess": len({item["pid"] for item in inputs}) == 1,
        "sameNativeConversation": (len(exits) == 1 and
            {item["nativeId"] for item in inputs if item["nativeId"]} == {exits[0]["nativeId"]}),
        "oneHostResult": sum(e.get("type") == "result" for e in events) == 1,
        "originalRequest": bool(result and result.get("requestId") == "initial"),
        "expectedResult": bool(result and (not result["ok"] and "final response" in result.get("errorKey", "")
                              if args.never_answer else result["ok"] and result.get("output") == ANSWER)),
        "nativeExited": len(exits) == 1 and exits[0]["code"] == 0,
        "engineExitMatchesResult": process.returncode == (1 if args.never_answer else 0),
        "readersExited": not reader.is_alive() and not server_thread.is_alive(),
        "noErrorsOrApprovals": not errors,
    }
    report = {"passed": all(checks.values()), "checks": checks, "errors": errors, "result": result}
    (root / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps({key: report[key] for key in ("passed", "checks", "errors")}, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--never-answer", action="store_true")
    args = parser.parse_args()
    args.output = args.output.resolve()
    sys.exit(worker(args.output, args.never_answer) if args.worker else run(args))
