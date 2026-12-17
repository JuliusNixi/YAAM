"""Real Claude CLI + complete chat engine against a scripted loopback endpoint.

No paid model or user credentials. Two native checkpoints, the same native
child, real host queues/hooks, and a delayed interrupt to exercise a tool race.
The worker only records the real JSONLineProcess and optionally delays its
first checkpoint interrupt; owner/session/controller are production objects.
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
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PROJECT = Path(__file__).resolve().parents[1]


def worker(root, tool_race):
    sys.path.insert(0, str(PROJECT))
    from engine import permission_clis, permission_rpc
    original = permission_rpc.JSONLineProcess
    def record(name, value):
        with (root / name).open("a") as file:
            file.write(json.dumps(value, default=str) + "\n")
    class RecordingProcess(original):
        delayed = False
        def __enter__(self):
            result = super().__enter__()
            record("native-pids.jsonl", {"pid": self.proc.pid})
            return result
        def send(self, value):
            if (tool_race and not self.delayed and str(value.get("request_id", "")).startswith("YAAM-context-stop-")):
                self.delayed = True
                time.sleep(.7)  # Simulate slow interrupt delivery; hooks stay live.
            record("native-requests.jsonl", value)
            return super().send(value)
        def _read_stdout(self, stream):
            def lines():
                for line in stream:
                    try:
                        record("native-events.jsonl", json.loads(line))
                    except ValueError:
                        record("native-unparsed.jsonl", {"line": line})
                    yield line
            return super()._read_stdout(lines())
        def __exit__(self, *values):
            result = super().__exit__(*values)
            record("native-exits.jsonl", {"pid": self.proc.pid, "returncode": self.proc.returncode})
            return result
    permission_clis.JSONLineProcess = RecordingProcess
    from engine.chat import main
    return main()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--engine-worker", action="store_true")
    parser.add_argument("--tool-race", action="store_true")
    parser.add_argument("--timeout", type=int, default=90)
    args = parser.parse_args()
    root = args.output.resolve()
    if args.engine_worker:
        return worker(root, args.tool_race)
    root.mkdir(parents=True, exist_ok=False)
    for name in ("work", "tmp", "homes", "homes/codex", "homes/claude", "homes/grok", "homes/qwen"):
        (root / name).mkdir(mode=0o700, exist_ok=True)
    nonce = uuid.uuid4().hex
    tokens = {key: key + "_" + nonce for key in ("OLD", "SUMMARY1", "SUMMARY2", "CHILD")}
    forbidden = root / "work" / "checkpoint-must-not-write.txt"
    requests, host_events, child_calls = [], [], []
    lock = threading.Lock()
    child_id = None
    sys.path.insert(0, str(PROJECT / "tests"))
    from fake_model_server import anthropic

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
            messages = json.dumps(body.get("messages"))
            results = [part for message in body.get("messages", [])
                       for part in (message.get("content", []) if isinstance(message.get("content"), list) else [])
                       if isinstance(part, dict) and part.get("type") == "tool_result"]
            used_tools = [part.get("name") for message in body.get("messages", [])
                          for part in (message.get("content", []) if isinstance(message.get("content"), list) else [])
                          if isinstance(part, dict) and part.get("type") == "tool_use"]
            for result in results:
                found = re.search(r'agentId(?:\\?"\s*:\s*\\?"|: )([a-zA-Z0-9_-]+)', json.dumps(result))
                if found:
                    child_id = found.group(1)
            if (tokens["CHILD"] in messages or "VERIFY_CHILD_RESUME" in messages) and not any(tokens[key] in messages for key in ("OLD", "SUMMARY1", "SUMMARY2")):
                child_calls.append(body)
                step = {"text": "CHILD_ACK_" + str(len(child_calls))}
            elif tokens["SUMMARY2"] in messages:
                if "VERIFY_SECOND" in messages and child_id and "SendMessage" not in used_tools:
                    step = {"tool": ["SendMessage", {"to": child_id, "message": "VERIFY_CHILD_RESUME_SECOND"}]}
                else:
                    step = {"text": "SECOND_DONE"} if "VERIFY_SECOND" in messages else {"text": "CHECKPOINT_SECOND"}
            elif tokens["SUMMARY1"] in messages:
                if "VERIFY_FIRST" in messages and child_id and "SendMessage" not in used_tools:
                    step = {"tool": ["SendMessage", {"to": child_id, "message": "VERIFY_CHILD_RESUME"}]}
                elif "VERIFY_FIRST" in messages:
                    step = {"text": "FIRST_DONE"}
                elif args.tool_race and not results:
                    step = {"tool": ["Write", {"file_path": str(forbidden), "content": "FORBIDDEN"}]}
                else:
                    step = {"text": "CHECKPOINT_FIRST"}
            elif tokens["OLD"] in messages and not results:
                step = {"tool": ["Agent", {"description": "Verifica contesto figlio",
                        "prompt": tokens["CHILD"], "subagent_type": "general-purpose"}]}
            else:
                step = {"text": "INITIAL_DONE"}
            with lock:
                requests.append({"body": body, "step": step})
                number = len(requests)
                with (root / "model-requests.jsonl").open("a") as file:
                    file.write(json.dumps(requests[-1]) + "\n")
            try:
                anthropic(self, body, step, number)
            except (BrokenPipeError, ConnectionResetError):
                pass  # The real CLI may interrupt a response after input echo.

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    env = {key: value for key, value in os.environ.items() if key in ("PATH", "LANG", "LC_ALL", "SHELL", "USER")}
    env.update(PYTHONPATH=str(PROJECT), TMPDIR=str(root / "tmp"),
        CODEX_HOME=str(root / "homes/codex"), CLAUDE_CONFIG_DIR=str(root / "homes/claude"),
        CLAUDE_SECURESTORAGE_CONFIG_DIR=str(root / "homes/claude"), GROK_HOME=str(root / "homes/grok"),
        GROK_AUTH_PATH=str(root / "homes/grok/auth.json"), QWEN_HOME=str(root / "homes/qwen"),
        ANTHROPIC_API_KEY="loopback-fixture-only", ANTHROPIC_BASE_URL=f"http://127.0.0.1:{server.server_port}",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", CLAUDE_CODE_DISABLE_AUTO_MEMORY="1")
    command = [sys.executable, str(Path(__file__).resolve()), "--output", str(root), "--engine-worker"]
    if args.tool_race:
        command.append("--tool-race")
    stderr = (root / "engine-stderr.log").open("w")
    process = subprocess.Popen(command, cwd=PROJECT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=stderr, text=True, start_new_session=True)
    incoming = queue.Queue()
    def read():
        for line in process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            host_events.append(event)
            with (root / "host-events.jsonl").open("a") as file:
                file.write(json.dumps(event) + "\n")
            incoming.put(event)
        incoming.put(None)
    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    sent = []
    def send(value):
        sent.append(value)
        process.stdin.write(json.dumps(value) + "\n")
        process.stdin.flush()
    deadline = time.monotonic() + args.timeout
    def until(predicate):
        while time.monotonic() < deadline:
            event = incoming.get(timeout=max(.01, deadline-time.monotonic()))
            if event is None:
                raise RuntimeError("Engine exited before required receipt")
            if event.get("type") == "interaction" and event.get("interaction", {}).get("status") == "pending":
                raise RuntimeError("Unexpected user interaction: " + json.dumps(event))
            if predicate(event):
                return event
        raise TimeoutError("Engine probe deadline exceeded")
    payload = {"provider": "claude", "model": "", "effort": "", "permissionMode": "claude:bypassPermissions",
        "conversationId": "checkpoint-fixture", "requestId": "initial", "cwd": str(root / "work"),
        "liveSession": True, "idleTimeoutMs": 5000, "holdSession": True, "timeoutMs": 60000,
        "prompt": tokens["OLD"], "sourceText": tokens["OLD"]}
    report = {"enginePid": process.pid, "tokens": tokens, "toolRace": args.tool_race,
              "scope": "Full engine.chat + LiveChatSession + actual CLI, scripted loopback model"}
    try:
        send(payload)
        first = until(lambda e: e.get("type") == "result" and e.get("requestId") == "initial")
        assert first["result"]["ok"], first
        report["initialResult"] = first
        def child_stopped():
            statuses = [e["subagent"] for e in host_events if e.get("type") == "subagent"]
            return bool(statuses) and statuses[-1].get("nativeStatus") == "completed"
        if not child_stopped():
            until(lambda e: e.get("type") == "result" and child_stopped())
        for index in (1, 2):
            identity = "checkpoint" + str(index)
            for attempt in range(5):
                send({"type": "context_control", "controlId": identity, "reason": "compaction",
                      "context": tokens["SUMMARY" + str(index)], "holdUntilCommit": True})
                receipt = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == identity)
                if receipt["result"].get("contextReplaced"):
                    break
                assert "Wait for " in receipt["result"].get("detail", ""), receipt
                until(lambda e: e.get("type") == "result" and child_stopped())
            report[identity] = receipt
            assert receipt["result"].get("contextReplaced"), receipt
            followup = {**payload, "requestId": "followup" + str(index),
                "followupPrompt": "VERIFY_FIRST" if index == 1 else "VERIFY_SECOND",
                "sourceText": "Verify after checkpoint"}
            send({"type": "followup", "payload": followup})
            assert not any(e.get("type") == "followup_ack" and e.get("requestId") == "followup"+str(index) for e in host_events)
            # A second concurrent operation must neither mutate nor unlock the
            # prepared transaction. Exercise the actual host command queue.
            send({"type": "context_control", "controlId": identity+"-duplicate", "reason": "compaction", "context": "MUST_NOT_APPLY"})
            duplicate = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == identity+"-duplicate")
            assert duplicate["result"]["ok"] is False
            assert not any(e.get("type") == "followup_ack" and e.get("requestId") == "followup"+str(index) for e in host_events)
            send({"type": "context_control", "controlId": identity+"-commit", "operation": "release",
                  "contextToken": receipt["result"]["contextToken"]})
            committed = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == identity+"-commit")
            assert committed["result"]["released"]
            # The application retains an explicitly rejected queue entry while
            # an automatic child-state review finishes. Mirror that retry here.
            for attempt in range(4):
                def outcome(e):
                    return (e.get("requestId") == followup["requestId"] and (
                        e.get("type") == "result" or e.get("type") == "followup_ack" and e.get("accepted") is False))
                response = next((e for e in host_events if outcome(e)), None) or until(outcome)
                if response["type"] == "result":
                    break
                assert "remains queued" in response.get("errorKey", ""), response
                rejected_at = host_events.index(response)
                def idle(e):
                    return e.get("type") == "session" and e.get("status") in ("idle", "background")
                if not any(idle(e) for e in host_events[rejected_at + 1:]):
                    until(idle)
                followup["requestId"] = f"followup{index}-retry{attempt + 1}"
                send({"type": "followup", "payload": followup})
            assert response["result"]["ok"], response
            report["followup"+str(index)] = response
            if not child_stopped():
                until(lambda e: e.get("type") == "result" and child_stopped())
        send({"type": "close_session", "force": True})
        process.stdin.close()
        process.wait(timeout=12)
        report["diagnosticsComplete"] = True
    except Exception as error:
        report["error"] = repr(error)
    finally:
        if process.stdin and not process.stdin.closed:
            process.stdin.close()
        if process.poll() is None:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                report["forcedShutdown"] = True
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=5)
        reader.join(timeout=2)
        # JSONLineProcess owns a separate native process group. If a failed
        # worker had to be killed before its context manager ran, reap only
        # the native groups recorded by this fixture as well.
        pid_log = root / "native-pids.jsonl"
        for entry in ([json.loads(line) for line in pid_log.read_text().splitlines()] if pid_log.exists() else []):
            try:
                os.killpg(entry["pid"], 0)
            except ProcessLookupError:
                continue
            report["forcedNativeCleanup"] = True
            os.killpg(entry["pid"], signal.SIGTERM)
            cleanup_deadline = time.monotonic()+3
            while time.monotonic() < cleanup_deadline:
                try:
                    os.killpg(entry["pid"], 0)
                except ProcessLookupError:
                    break
                time.sleep(.05)
            else:
                os.killpg(entry["pid"], signal.SIGKILL)
        stderr.close()
        server.shutdown()
        server.server_close()
        server_thread.join(timeout=2)
    def read_jsonl(name):
        path = root / name
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
    native = read_jsonl("native-events.jsonl")
    native_sent = read_jsonl("native-requests.jsonl")
    pids = read_jsonl("native-pids.jsonl")
    exits = read_jsonl("native-exits.jsonl")
    after1 = [r for r in requests if tokens["SUMMARY1"] in json.dumps(r["body"].get("messages"))]
    after2 = [r for r in requests if tokens["SUMMARY2"] in json.dumps(r["body"].get("messages"))]
    denied = [r for r in requests if "Native context checkpoints cannot use tools" in json.dumps(r["body"].get("messages"))]
    checks = {"twoCheckpoints": all(report.get("checkpoint"+str(n),{}).get("result",{}).get("contextReplaced") for n in (1,2)),
        "oneNativeProcess": len(pids)==1, "twoNativeClears": sum(e.get("type")=="conversation_reset" for e in native)==2,
        "oldAbsentAfterFirst": bool(after1) and all(tokens["OLD"] not in json.dumps(r["body"].get("messages")) for r in after1),
        "firstAbsentAfterSecond": bool(after2) and all(tokens["OLD"] not in json.dumps(r["body"].get("messages")) and tokens["SUMMARY1"] not in json.dumps(r["body"].get("messages")) for r in after2),
        "oneChildPreserved": bool(child_id) and len(child_calls)>=3 and "CHILD_ACK_1" in json.dumps(child_calls[-1].get("messages")) and "CHILD_ACK_2" in json.dumps(child_calls[-1].get("messages")),
        "checkpointFileAbsent": not forbidden.exists(),
        "checkpointToolHiddenFromHost": str(forbidden) not in json.dumps(host_events),
        "allFollowupsAcknowledged": sum(e.get("type")=="followup_ack" and e.get("accepted") for e in host_events)==2,
        "nativeExitedZero": len(exits)==1 and exits[0]["returncode"]==0,
        "exitZero": process.returncode==0 and not report.get("forcedShutdown") and not report.get("forcedNativeCleanup")}
    if args.tool_race:
        checks["nativeHookDeniedCheckpointTool"] = bool(denied)
    report.update(checks=checks, passed=bool(report.get("diagnosticsComplete")) and all(checks.values()),
        childId=child_id, childCalls=len(child_calls), nativePids=pids, nativeExits=exits, engineExitCode=process.returncode,
        nativeResetResults=[e for e in native if e.get("local_command")=="clear"],
        nativeInterruptCount=sum(str(e.get("request_id", "")).startswith("YAAM-context-stop-") for e in native_sent))
    (root / "host-requests.json").write_text(json.dumps(sent,indent=2))
    (root / "report.json").write_text(json.dumps(report,indent=2))
    print(json.dumps({key: report.get(key) for key in ("passed", "checks", "error", "enginePid", "engineExitCode", "nativePids", "childId", "childCalls")}, ensure_ascii=False))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
