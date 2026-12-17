"""Full engine + installed Qwen ACP, two checkpoints preserving an existing child.

All accounts, data and model replies are synthetic and local. A child is created
before either rewind and resumed afterward with its original memory.
"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import re
import signal
import subprocess
import sys
import threading
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def worker(root, tool_race=False):
    from engine import qwen
    original = qwen.JSONLineProcess
    def record(name, value):
        with (root / name).open("a") as stream:
            stream.write(json.dumps(value, default=str) + "\n")
    class RecordingProcess(original):
        delayed = False
        def __enter__(self):
            result = super().__enter__()
            record("native-pids.jsonl", {"pid": self.proc.pid})
            return result
        def send(self, value):
            if tool_race and not self.delayed and value.get("method") == "session/cancel" and "id" not in value:
                self.delayed = True
                time.sleep(.7)
            record("native-requests.jsonl", value)
            return super().send(value)
        def _read_stdout(self, stream):
            def lines():
                for line in stream:
                    try:
                        record("native-events.jsonl", json.loads(line))
                    except ValueError:
                        pass
                    yield line
            return super()._read_stdout(lines())
        def __exit__(self, *values):
            result = super().__exit__(*values)
            record("native-exits.jsonl", {"pid": self.proc.pid, "returncode": self.proc.returncode})
            return result
    qwen.JSONLineProcess = RecordingProcess
    from engine.chat import main
    return main()


def run(root, mode="default", tool_race=False, questions=False):
    from tests.fake_model_server import chat_completions
    root.mkdir(parents=True, exist_ok=False)
    for name in ("work", "tmp", "homes", "homes/qwen", "homes/codex", "homes/claude", "homes/grok"):
        (root / name).mkdir(mode=0o700, exist_ok=True)
    tokens = {name: name + "_" + uuid.uuid4().hex for name in ("OLD", "SUMMARY1", "SUMMARY2", "CHILD")}
    events, requests, child_calls, sent = [], [], [], []
    child_id = [None]
    forbidden = root / "work/checkpoint-forbidden.txt"
    lock = threading.Lock()
    def record(name, value):
        with lock, (root / name).open("a") as stream:
            stream.write(json.dumps(value, ensure_ascii=False) + "\n")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def reply(self, value):
            data = json.dumps(value).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
        def do_GET(self):
            self.reply({"object": "list", "data": [{"id": "qwen-context-probe", "object": "model"}]})
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            messages = body.get("messages", [])
            users = [str(message.get("content", "")) for message in messages if message.get("role") == "user"]
            text = json.dumps(messages)
            latest = users[-1] if users else ""
            tools = [call["function"]["name"] for message in messages for call in message.get("tool_calls", [])]
            for message in messages:
                if message.get("role") == "tool":
                    found = re.search(r"task_id: ([A-Za-z0-9_-]+)", str(message.get("content", "")))
                    if found:
                        child_id[0] = found.group(1)
            is_child = any(tokens["CHILD"] in user for user in users) and not any(tokens["SUMMARY2"] in user for user in users)
            # Internal managed-memory calls do not expose agent tools and must
            # not count as child conversations or as a parent checkpoint turn.
            native_tools = {tool.get("function", {}).get("name") for tool in body.get("tools", [])}
            if is_child and native_tools:
                child_calls.append(body)
                expected_calls = 2 if "RESUME_SAME_CHILD_MEMORY" in text else 1
                task_calls = sum(name.endswith("__list_tasks") for name in tools)
                if task_calls < expected_calls:
                    step = {"mcp": ["YAAM_task_chat_sys", "list_tasks", {}]}
                else:
                    step = {"text": "CHILD_ACK_RESUMED" if expected_calls == 2 else "CHILD_ACK_1"}
            elif questions and tokens["OLD"] in latest and "ask_user_question" not in tools and native_tools:
                step = {"tool": ["ask_user_question", {"questions": [{"question": "Which color?", "header": "Color",
                    "options": [{"label": "Blue", "description": "First synthetic choice"}, {"label": "Green", "description": "Second synthetic choice"}]}]}]}
            elif "SPAWN_AFTER_CHECKPOINTS" in text and "agent" not in tools:
                step = {"tool": ["agent", {"description": "Preserve child through rejected clear", "prompt": tokens["CHILD"],
                                            "subagent_type": "general-purpose"}]}
            elif "RESUME_AFTER_REJECTED_CLEAR" in text and "send_message" not in tools:
                step = {"tool": ["send_message", {"task_id": child_id[0], "message": "RESUME_SAME_CHILD_MEMORY"}]}
            elif tokens["SUMMARY1"] in latest and "VERIFY_FIRST" not in text and "write_file" not in tools and native_tools:
                step = {"tool": ["write_file", {"file_path": str(forbidden), "content": "MUST_NOT_WRITE"}]}
            else:
                step = {"text": "PARENT_ACK"}
            row = {"body": body, "step": step, "child": is_child and bool(native_tools)}
            requests.append(row); record("model.jsonl", row)
            try:
                chat_completions(self, body, step, len(requests))
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server_thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=.05))
    server_thread.start()
    settings = {"security": {"auth": {"selectedType": "openai"}},
        "env": {"OPENAI_API_KEY": "synthetic-key", "OPENAI_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1"}}
    (root / "homes/qwen/settings.json").write_text(json.dumps(settings))
    env = {key: value for key, value in os.environ.items() if key in ("PATH", "LANG", "LC_ALL", "SHELL", "USER")}
    env.update(PYTHONPATH=str(ROOT), HOME=str(root / "homes"), TMPDIR=str(root / "tmp"),
        CODEX_HOME=str(root / "homes/codex"), CLAUDE_CONFIG_DIR=str(root / "homes/claude"),
        CLAUDE_SECURESTORAGE_CONFIG_DIR=str(root / "homes/claude"), GROK_HOME=str(root / "homes/grok"),
        GROK_AUTH_PATH=str(root / "homes/grok/auth.json"), QWEN_HOME=str(root / "homes/qwen"), QWEN_CODE_DISABLE_UPDATE_CHECK="1")
    stderr = (root / "engine-stderr.log").open("w")
    command = [sys.executable, str(Path(__file__).resolve()), "--output", str(root), "--worker"]
    if tool_race:
        command.append("--tool-race")
    process = subprocess.Popen(command,
        cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True, start_new_session=True)
    inbox = queue.Queue()
    def read():
        for line in process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            events.append(event); record("host-events.jsonl", event); inbox.put(event)
        inbox.put(None)
    reader = threading.Thread(target=read); reader.start()
    def send(value):
        sent.append(value); record("host-requests.jsonl", value)
        process.stdin.write(json.dumps(value) + "\n"); process.stdin.flush()
    deadline = time.monotonic() + 100
    def until(predicate):
        while time.monotonic() < deadline:
            event = inbox.get(timeout=max(.01, deadline - time.monotonic()))
            if event is None:
                raise RuntimeError("Engine exited before receipt")
            if event.get("type") == "interaction" and event.get("interaction", {}).get("status") == "pending":
                request = event["interaction"]
                if request.get("kind") == "question":
                    send({"type": "followup", "payload": {**payload, "requestId": "question-queued", "followupPrompt": "QUEUED_DURING_QUESTION"}})
                    report["questionWaitedForHostAnswer"] = not any(e.get("type") == "result" and e.get("requestId") == "initial" for e in events)
                    send({"type": "interaction_response", "interactionId": request["id"], "decision": "allow",
                        "answers": {request["questions"][0]["id"]: ["Blue"]}})
                    continue
                # This fixture explicitly authorizes its native child creation
                # and messaging only. Checkpoint tool requests must be denied
                # by the real controller before reaching this host callback.
                if "checkpoint-forbidden" in json.dumps(request):
                    raise RuntimeError("Checkpoint tool reached host permission UI")
                send({"type": "interaction_response", "interactionId": request["id"], "decision": "allow"})
            if predicate(event):
                return event
        raise TimeoutError("Probe deadline exceeded")
    payload = {"provider": "qwen", "model": "", "effort": "", "permissionMode": "qwen:" + mode,
        "conversationId": "checkpoint-fixture", "requestId": "initial", "cwd": str(root / "work"),
        "liveSession": True, "holdSession": True, "idleTimeoutMs": 5000, "timeoutMs": 60000,
        "prompt": tokens["OLD"], "sourceText": tokens["OLD"]}
    def completed(marker="CHILD_ACK_1"):
        rows = [e["subagent"] for e in events if e.get("type") == "subagent"]
        return bool(rows) and rows[-1].get("nativeStatus") == "completed" and marker in rows[-1].get("output", "")
    report = {"enginePid": process.pid, "tokens": tokens, "mode": mode, "toolRace": tool_race}
    try:
        send(payload)
        report["initial"] = until(lambda e: e.get("type") == "result" and e.get("requestId") == "initial")
        assert report["initial"]["result"]["ok"], report["initial"]
        if questions:
            report["questionQueued"] = until(lambda e: e.get("type") == "result" and e.get("requestId") == "question-queued")
            assert report["questionQueued"]["result"]["ok"], report["questionQueued"]
        def followup(identity, text):
            send({"type": "followup", "payload": {**payload, "requestId": identity, "followupPrompt": text}})
            return until(lambda e: e.get("type") == "result" and e.get("requestId") == identity)
        report["spawn"] = followup("spawn", "SPAWN_AFTER_CHECKPOINTS")
        if not completed():
            until(lambda e: e.get("type") == "result" and completed())
        for index in (1, 2):
            key = "checkpoint" + str(index)
            send({"type": "context_control", "controlId": key, "reason": "compaction", "context": tokens["SUMMARY" + str(index)], "holdUntilCommit": True})
            receipt = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == key)
            report[key] = receipt
            assert receipt["result"].get("contextReplaced"), receipt
            send({"type": "followup", "payload": {**payload, "requestId": "followup"+str(index),
                "followupPrompt": "VERIFY_FIRST" if index == 1 else "VERIFY_SECOND"}})
            send({"type": "context_control", "controlId": key+"-duplicate", "reason": "compaction", "context": "MUST_NOT_APPLY"})
            duplicate = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == key+"-duplicate")
            assert duplicate["result"]["ok"] is False, duplicate
            assert not any(e.get("type") == "followup_ack" and e.get("requestId") == "followup"+str(index) for e in events)
            send({"type": "context_control", "controlId": key+"-commit", "operation": "release", "contextToken": receipt["result"]["contextToken"]})
            committed = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == key+"-commit")
            assert committed["result"]["released"], committed
            report["followup"+str(index)] = until(lambda e: e.get("type") == "result" and e.get("requestId") == "followup"+str(index))
        def followup(identity, text):
            send({"type": "followup", "payload": {**payload, "requestId": identity, "followupPrompt": text}})
            return until(lambda e: e.get("type") == "result" and e.get("requestId") == identity)
        report["resume"] = followup("resume", "RESUME_AFTER_REJECTED_CLEAR")
        if not completed("CHILD_ACK_RESUMED"):
            until(lambda e: e.get("type") == "subagent" and completed("CHILD_ACK_RESUMED"))
        report["diagnosticsComplete"] = True
        send({"type": "close_session", "force": True})
    except BaseException as error:
        report["error"] = repr(error)
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=12)
        except subprocess.TimeoutExpired:
            report["forcedWorkerShutdown"] = True
            os.killpg(process.pid, signal.SIGKILL); process.wait(timeout=5)
        reader.join(timeout=3); process.stdout.close(); stderr.close()
        server.shutdown(); server.server_close(); server_thread.join(timeout=3)
    def read_jsonl(name):
        path = root / name
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
    native, commands, pids, exits = [read_jsonl(name) for name in ("native-events.jsonl", "native-requests.jsonl", "native-pids.jsonl", "native-exits.jsonl")]
    # Reap only this fixture's known native group even if the worker failed.
    for entry in pids:
        try:
            os.killpg(entry["pid"], 0)
        except ProcessLookupError:
            continue
        report["forcedNativeCleanup"] = True
        os.killpg(entry["pid"], signal.SIGKILL)
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,command="], text=True).splitlines()
    groups = {str(process.pid), *(str(entry["pid"]) for entry in pids)}
    leftovers = [row for row in rows if len(row.split(None, 3)) == 4 and row.split(None, 3)[2] in groups]
    parent_requests = [row for row in requests if not row["child"] and row["body"].get("tools")]
    after1 = [row for row in parent_requests if tokens["SUMMARY1"] in json.dumps(row["body"].get("messages"))]
    after2 = [row for row in parent_requests if tokens["SUMMARY2"] in json.dumps(row["body"].get("messages"))]
    checks = {"twoCheckpoints": all(report.get("checkpoint"+str(n), {}).get("result", {}).get("contextReplaced") for n in (1, 2)),
        "oneNativeProcess": len(pids) == 1,
        "twoNativeRewinds": sum(e.get("method") == "rewindSession" for e in commands) == 2,
        "oldAbsentAfterFirst": bool(after1) and all(tokens["OLD"] not in json.dumps(row["body"]["messages"]) for row in after1),
        "firstAbsentAfterSecond": bool(after2) and all(not any(tokens[key] in json.dumps(row["body"]["messages"]) for key in ("OLD", "SUMMARY1")) for row in after2),
        "childExistedBeforeBothRewinds": bool(report.get("spawn", {}).get("result", {}).get("ok")),
        "childResumedWithMemory": completed("CHILD_ACK_RESUMED") and len(child_calls) >= 4 and "CHILD_ACK_1" in json.dumps(child_calls[-1]["messages"]) and tokens["CHILD"] in json.dumps(child_calls[-1]["messages"]),
        "childNativeMCPBeforeAndAfterReset": sum(row["step"].get("mcp", [])[:2] == ["YAAM_task_chat_sys", "list_tasks"] for row in requests) == 2
            and sum(message.get("role") == "tool" and '"tasks"' in str(message.get("content", "")) for message in child_calls[-1]["messages"]) == 2,
        "checkpointToolsBlocked": not forbidden.exists() and str(forbidden) not in json.dumps(events),
        "allFollowupsAcknowledged": sum(e.get("type") == "followup_ack" and e.get("accepted") for e in events) >= 4,
        "processesClosed": process.returncode == 0 and bool(exits) and not leftovers and not report.get("forcedWorkerShutdown") and not report.get("forcedNativeCleanup"),
        "threadsClosed": not reader.is_alive() and not server_thread.is_alive()}
    if questions:
        checks["questionWaitedForHostAnswer"] = report.get("questionWaitedForHostAnswer") is True
        checks["questionAnswerReachedNativeTool"] = any(message.get("role") == "tool" and "**Color**: Blue" in str(message.get("content", "")) for row in requests for message in row["body"].get("messages", []))
        checks["questionFollowupQueuedOnce"] = sum(e.get("type") == "followup_ack" and e.get("requestId") == "question-queued" and e.get("accepted") for e in events) == 1 and report.get("questionQueued", {}).get("result", {}).get("ok") is True
    if tool_race:
        checks["nativeHookBlockedCheckpointTool"] = "Native context checkpoints cannot use tools" in json.dumps(native)
    report.update(checks=checks, passed=report.get("diagnosticsComplete", False) and all(checks.values()),
        nativePids=pids, nativeExits=exits, engineExit=process.returncode, remainingProcesses=leftovers, childId=child_id[0], childCalls=len(child_calls))
    (root / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({key: report.get(key) for key in ("passed", "checks", "error", "nativeExits", "childCalls")}))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--tool-race", action="store_true")
    parser.add_argument("--questions", action="store_true")
    parser.add_argument("--mode", choices=("default", "auto-edit"), default="default")
    args = parser.parse_args()
    raise SystemExit(worker(args.output.resolve(), args.tool_race) if args.worker else run(args.output.resolve(), args.mode, args.tool_race, args.questions))
