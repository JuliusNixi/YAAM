"""Exercise the real Claude CLI's /clear with a loopback model transport.

This is a protocol test, not evidence about a paid model. No credentials or
existing conversations are loaded. Requests prove which history is sent.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
import sys
import threading
import types
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
from fake_model_server import anthropic


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--with-child", action="store_true")
    parser.add_argument("--controller", action="store_true")
    args = parser.parse_args()
    root = args.output.resolve()
    root.mkdir(parents=True, exist_ok=False)
    (root / "config").mkdir()
    events, requests, incoming = [], [], queue.Queue()
    old_marker, new_marker = "BEFORE_" + uuid.uuid4().hex, "AFTER_" + uuid.uuid4().hex
    child_marker = "CHILD_ONLY_" + uuid.uuid4().hex
    child_id = None
    child_calls = []
    active_phase = "normal"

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

        def do_POST(self):
            nonlocal child_id
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            if "count_tokens" in self.path:
                return self.reply({"input_tokens": 50})
            requests.append(body)
            messages = json.dumps(body.get("messages"))
            step = {"text": "ACK"}
            if args.with_child:
                results = [part for m in body.get("messages", []) for part in
                           (m.get("content", []) if isinstance(m.get("content"), list) else [])
                           if part.get("type") == "tool_result"]
                for result in results:
                    found = re.search(r"agentId: ([a-zA-Z0-9_-]+)", json.dumps(result))
                    if found:
                        child_id = found.group(1)
                if (child_marker in messages or "VERIFY_CHILD_RESUME" in messages) and old_marker not in messages and new_marker not in messages:
                    child_calls.append(body)
                    step = {"text": "CHILD_ACK"}
                elif old_marker in messages and not results:
                    step = {"tool": ["Agent", {"description": "Verifica contesto figlio",
                            "prompt": child_marker, "subagent_type": "general-purpose"}]}
                elif new_marker in messages and not results and child_id and active_phase == "normal":
                    step = {"tool": ["SendMessage", {"to": child_id, "message": "VERIFY_CHILD_RESUME"}]}
            if step == {"text": "ACK"} and new_marker in messages:
                step = {"text": "AFTER_ACK"}
            anthropic(self, body, step, len(requests))

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG", "LC_ALL", "SHELL", "USER", "TMPDIR")}
    env.update(CLAUDE_CONFIG_DIR=str(root / "config"), ANTHROPIC_API_KEY="loopback-fixture-only",
               ANTHROPIC_BASE_URL=f"http://127.0.0.1:{server.server_port}",
               CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
    argv = [shutil.which("claude"), "--bare", "-p", "--verbose", "--input-format", "stream-json",
            "--output-format", "stream-json", "--replay-user-messages", "--setting-sources", "",
            "--permission-mode", "dontAsk", "--allowedTools", "Agent,SendMessage",
            "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}']
    if not args.with_child:
        argv.extend(["--tools", ""])
    else:
        argv.remove("--bare")
        argv.extend(["--settings", '{"disableAllHooks":true,"autoMemoryEnabled":false,"disableClaudeAiConnectors":true}'])
    process = subprocess.Popen(argv, cwd=root, env=env, stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def reader():
        for line in process.stdout:
            event = json.loads(line)
            events.append(event)
            incoming.put(event)
        incoming.put(None)

    reader_thread = threading.Thread(target=reader, daemon=True)
    reader_thread.start()
    errors = []
    error_thread = threading.Thread(target=lambda: errors.append(process.stderr.read()), daemon=True)
    error_thread.start()

    def send(value):
        process.stdin.write(json.dumps(value) + "\n")
        process.stdin.flush()

    def until(predicate):
        while True:
            event = incoming.get(timeout=25)
            if event is None:
                raise RuntimeError("CLI exited before receipt")
            if predicate(event):
                return event

    session_id, failure = "", None
    controller_results = []
    try:
        send({"type": "control_request", "request_id": "init", "request": {"subtype": "initialize"}})
        until(lambda e: e.get("type") == "control_response")
        results = []
        for content in (old_marker, "/clear", new_marker):
            if content == "/clear" and args.controller:
                sys.path.insert(0, str(ROOT))
                from engine.native_context_control import NativeContextControl
                owner = types.SimpleNamespace(provider="claude", pending={},
                    state={"claude_session_id": session_id}, process=types.SimpleNamespace(send=send),
                    session=types.SimpleNamespace(completed=True, scope=None, event=controller_results.append))
                controller = NativeContextControl(owner)
                active_phase = "checkpoint"
                controller.dispatch({"controlId": "probe", "reason": "compaction", "context": new_marker})
                while not controller_results:
                    event = incoming.get(timeout=25)
                    if event is None:
                        raise RuntimeError("CLI closed during checkpoint")
                    controller.event(event)
                if not controller_results[-1]["result"].get("ok"):
                    raise RuntimeError(str(controller_results[-1]))
                session_id = owner.state["claude_session_id"]
                active_phase = "normal"
                results.append({"is_error": False})
                continue
            if content == new_marker and args.controller:
                content = "VERIFY_AFTER_CHECKPOINT"
            send({"type": "user", "session_id": session_id, "parent_tool_use_id": None,
                  "message": {"role": "user", "content": content}})
            result = until(lambda e: e.get("type") == "result" and
                           (e.get("local_command") == "clear" if content == "/clear" else
                            e.get("result") == ("AFTER_ACK" if content in (new_marker, "VERIFY_AFTER_CHECKPOINT") else "ACK")))
            results.append(result)
            session_id = result.get("session_id", session_id)
        after_requests = [r for r in requests if new_marker in json.dumps(r.get("messages"))]
        checks = {"threeResults": len(results) == 3, "noCliErrors": all(not r.get("is_error") for r in results),
                  "sameProcessAlive": process.poll() is None,
                  "resetEvent": any(e.get("type") == "conversation_reset" for e in events),
                  "oldMarkerInitiallySent": any(old_marker in json.dumps(r.get("messages")) for r in requests),
                  "oldMarkerAbsentAfterClear": bool(after_requests) and all(old_marker not in json.dumps(r.get("messages")) for r in after_requests),
                  "newMarkerSent": bool(after_requests)}
        if args.with_child:
            checks.update(childCreated=bool(child_id), childInvokedAgain=len(child_calls) >= 2,
                          childHistoryPreserved=len(child_calls) >= 2 and "CHILD_ACK" in json.dumps(child_calls[-1].get("messages")))
        if args.controller:
            checks["controllerAcknowledged"] = bool(controller_results and controller_results[-1]["result"].get("contextReplaced"))
    except Exception as error:
        failure, checks = repr(error), {}
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
        reader_thread.join(timeout=2)
        error_thread.join(timeout=2)
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
    report = {"passed": bool(checks) and all(checks.values()) and process.returncode == 0,
              "checks": checks, "error": failure, "pid": process.pid, "exitCode": process.returncode,
              "scope": "Installed Claude CLI; scripted loopback model; native child enabled: " + str(args.with_child),
              "childId": child_id, "childCalls": len(child_calls),
              "controllerResults": controller_results,
              "version": subprocess.check_output([argv[0], "--version"], text=True).strip(),
              "events": events, "requests": requests, "stderr": "".join(errors)}
    (root / "report.json").write_text(json.dumps(report, indent=2))
    print(json.dumps({k: report[k] for k in ("passed", "checks", "error", "pid", "exitCode", "version")}))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
