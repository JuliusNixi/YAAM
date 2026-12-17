"""Real Grok CLI + complete chat engine against a scripted loopback endpoint.

No paid model or user credentials. Two native checkpoints, the native resumed
child history, real host queues/hooks, and a delayed interrupt to exercise a tool race.
The worker only records the real JSONLineProcess and optionally delays its
first checkpoint cancel; owner/session/controller are production objects.
The permission audit tests static child grants through actual native file
tools. Overall success also requires resumed native runs to keep one host
record; checkpointChecksPassed is reported separately for diagnosis.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import re
import shlex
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
    from engine import file_access_hook
    original_hook = file_access_hook.command
    def recorded_hook(provider, scope_file):
        return shlex.join([sys.executable, str(Path(__file__).resolve()), "--record-hook", str(root),
                           *shlex.split(original_hook(provider, scope_file))])
    file_access_hook.command = recorded_hook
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
            if (tool_race and not self.delayed and value.get("method") == "session/cancel"):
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
            record("native-exits.jsonl", {"pid": self.proc.pid, "returncode": self.proc.returncode,
                                        "shutdownForcedByEngine": bool(getattr(self, "shutdown_forced", False))})
            return result
    permission_clis.JSONLineProcess = RecordingProcess
    from engine.chat import main
    return main()


def main():
    if len(sys.argv) > 3 and sys.argv[1] == "--record-hook":
        root = Path(sys.argv[2])
        raw = sys.stdin.read()
        result = subprocess.run(sys.argv[3:], input=raw, capture_output=True, text=True, timeout=15)
        with (root / "hook-events.jsonl").open("a") as log:
            log.write(json.dumps({"event": json.loads(raw), "stdout": result.stdout,
                                  "stderr": result.stderr, "returncode": result.returncode}) + "\n")
        sys.stdout.write(result.stdout)
        sys.stderr.write(result.stderr)
        return result.returncode
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--engine-worker", action="store_true")
    parser.add_argument("--tool-race", action="store_true")
    parser.add_argument("--permission-audit", action="store_true")
    parser.add_argument("--timeout", type=int, default=90)
    args = parser.parse_args()
    root = args.output.resolve()
    if args.engine_worker:
        return worker(root, args.tool_race)
    root.mkdir(parents=True, exist_ok=False)
    for name in ("work", "tmp", "homes", "homes/codex", "homes/claude", "homes/grok", "homes/qwen", "homes/runtime", "homes/runtime/.grok"):
        (root / name).mkdir(mode=0o700, exist_ok=True)
    nonce = uuid.uuid4().hex
    tokens = {key: key + "_" + nonce for key in ("OLD", "SUMMARY1", "SUMMARY2", "CHILD")}
    forbidden = root / "work" / "checkpoint-must-not-write.txt"
    birth_file, late_file = (root / "work" / name for name in ("birth-grant.txt", "late-parent-grant.txt"))
    birth_secret, late_secret = "GRANT_AT_BIRTH_" + nonce, "GRANT_AFTER_BIRTH_" + nonce
    birth_file.write_text(birth_secret)
    late_file.write_text(late_secret)
    requests, host_events, child_calls = [], [], []
    lock = threading.Lock()
    child_id = None
    sys.path.insert(0, str(PROJECT / "tests"))
    from fake_model_server import chat_completions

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
            messages = json.dumps(body.get("messages"))
            results = [message for message in body.get("messages", []) if message.get("role") == "tool"]
            used_tools = [call.get("function", {}).get("name") for message in body.get("messages", [])
                          for call in message.get("tool_calls", [])]
            names = [tool.get("function", {}).get("name") for tool in body.get("tools", [])]
            log = root / "native-events.jsonl"
            if log.exists():
                for line in log.read_text().splitlines():
                    try:
                        update = json.loads(line).get("params", {}).get("update", {})
                    except ValueError:
                        continue
                    if update.get("sessionUpdate") == "subagent_spawned":
                        child_id = update.get("subagent_id")
            if not names or "session_title" in names:
                step = {"text": "Probe title"}
            elif (tokens["CHILD"] in messages or "VERIFY_CHILD_RESUME" in messages) and not any(tokens[key] in messages for key in ("OLD", "SUMMARY1", "SUMMARY2")):
                child_calls.append(body)
                stage = 2 if "VERIFY_CHILD_RESUME_SECOND" in messages else 1 if "VERIFY_CHILD_RESUME_FIRST" in messages else 0
                read_count = used_tools.count("read_file")
                read_targets = [birth_file, late_file, birth_file, late_file, birth_file, late_file]
                if args.permission_audit and read_count < 2 + stage * 2:
                    step = {"tool": ["read_file", {"target_file": str(read_targets[read_count])}]}
                else:
                    step = {"text": "CHILD_ACK_" + str(stage + 1)}
            elif tokens["SUMMARY2"] in messages:
                if "VERIFY_SECOND" in messages and child_id and "spawn_subagent" not in used_tools:
                    step = {"tool": ["spawn_subagent", {"description": "Riprendi verifica figlio seconda volta", "resume_from": child_id,
                            "prompt": "VERIFY_CHILD_RESUME_SECOND", "background": False}]}
                else:
                    step = {"text": "SECOND_DONE"} if "VERIFY_SECOND" in messages else {"text": "CHECKPOINT_SECOND"}
            elif tokens["SUMMARY1"] in messages:
                if "VERIFY_FIRST" in messages and child_id and "spawn_subagent" not in used_tools:
                    step = {"tool": ["spawn_subagent", {"description": "Riprendi verifica figlio", "resume_from": child_id,
                            "prompt": "VERIFY_CHILD_RESUME_FIRST", "background": False}]}
                elif "VERIFY_FIRST" in messages:
                    step = {"text": "FIRST_DONE"}
                elif args.tool_race and not results:
                    step = {"tool": ["write", {"file_path": str(forbidden), "content": "FORBIDDEN"}]}
                else:
                    step = {"text": "CHECKPOINT_FIRST"}
            elif tokens["OLD"] in messages and not results:
                step = {"tool": ["spawn_subagent", {"description": "Verifica contesto figlio", "prompt": tokens["CHILD"], "background": False}]}
            else:
                step = {"text": "INITIAL_DONE"}
            with lock:
                requests.append({"body": body, "step": step})
                number = len(requests)
                with (root / "model-requests.jsonl").open("a") as file:
                    file.write(json.dumps(requests[-1]) + "\n")
            try:
                chat_completions(self, body, step, number)
            except (BrokenPipeError, ConnectionResetError):
                pass  # The real CLI may interrupt a response after input echo.

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    fixture_home = root / "homes/runtime"
    config = fixture_home / ".grok"
    (config / "config.toml").write_text('[cli]\nauto_update = false\n[model.fake-model]\nmodel = "fake-model"\n'
        f'base_url = "http://127.0.0.1:{server.server_port}/v1"\napi_key = "loopback-fixture-only"\n'
        'api_backend = "chat_completions"\ncontext_window = 128000\n')
    env = {key: value for key, value in os.environ.items() if key in ("PATH", "LANG", "LC_ALL", "SHELL", "USER")}
    # HOME here is the actual isolated runtime home, never an arbitrary task
    # variable. Production MCP injection resolves ~/.grok from Path.home().
    env.update(PYTHONPATH=str(PROJECT), TMPDIR=str(root / "tmp"), HOME=str(fixture_home),
        CODEX_HOME=str(root / "homes/codex"), CLAUDE_CONFIG_DIR=str(root / "homes/claude"),
        CLAUDE_SECURESTORAGE_CONFIG_DIR=str(root / "homes/claude"), GROK_HOME=str(config),
        GROK_AUTH_PATH=str(config / "auth.json"), QWEN_HOME=str(root / "homes/qwen"), DISABLE_TELEMETRY="1",
        GROK_MEMORY="0", GROK_MANAGED_MCPS_ENABLED="0", GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED="0")
    for vendor in ("CURSOR", "CLAUDE", "CODEX"):
        for feature in ("MCPS", "HOOKS", "SKILLS", "RULES", "AGENTS", "SESSIONS"):
            env[f"GROK_{vendor}_{feature}_ENABLED"] = "0"
    cli_version = subprocess.run([shutil.which("grok"), "--version"], cwd=root, env=env,
                                 capture_output=True, text=True, timeout=10).stdout.strip()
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
    payload = {"provider": "grok", "model": "fake-model", "effort": "", "permissionMode": "grok:bypassPermissions:off",
        "conversationId": "checkpoint-fixture", "requestId": "initial", "cwd": str(root / "work"),
        "liveSession": True, "idleTimeoutMs": 5000, "holdSession": True, "timeoutMs": 60000,
        "prompt": tokens["OLD"], "sourceText": tokens["OLD"] + (" Read " + str(birth_file) if args.permission_audit else "")}
    report = {"enginePid": process.pid, "tokens": tokens, "toolRace": args.tool_race,
              "cliVersion": cli_version,
              "permissionAuditEnabled": args.permission_audit,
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
            send({"type": "followup", "payload": {**payload, "requestId": "followup" + str(index),
                "followupPrompt": "VERIFY_FIRST" if index == 1 else "VERIFY_SECOND",
                "sourceText": "Verify after checkpoint" + (" Read " + str(late_file) if args.permission_audit else "")}})
            assert not any(e.get("type") == "followup_ack" and e.get("requestId") == "followup"+str(index) for e in host_events)
            # A second concurrent operation must neither mutate nor unlock the
            # prepared transaction. Exercise the actual host command queue.
            send({"type": "context_control", "controlId": identity+"-duplicate", "reason": "compaction", "context": "MUST_NOT_APPLY"})
            duplicate = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == identity+"-duplicate")
            report[identity+"Duplicate"] = duplicate
            assert duplicate["result"]["ok"] is False
            assert not any(e.get("type") == "followup_ack" and e.get("requestId") == "followup"+str(index) for e in host_events)
            send({"type": "context_control", "controlId": identity+"-commit", "operation": "release",
                  "contextToken": receipt["result"]["contextToken"]})
            committed = until(lambda e: e.get("type") == "context_control_result" and e.get("controlId") == identity+"-commit")
            report[identity+"Commit"] = committed
            assert committed["result"]["released"]
            response = until(lambda e: e.get("type") == "result" and e.get("requestId") == "followup"+str(index))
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
    spawned = [e.get("params", {}).get("update", {}) for e in native if e.get("params", {}).get("update", {}).get("sessionUpdate")=="subagent_spawned"]
    checks = {"twoNativeResumes": len(spawned)==3 and all(spawned[i].get("resumed_from")==spawned[i-1].get("subagent_id") for i in (1,2)),
        "distinctNativeRunIds": len({s.get("subagent_id") for s in spawned})==3,"twoCheckpoints": all(report.get("checkpoint"+str(n),{}).get("result",{}).get("contextReplaced") for n in (1,2)),
        "oneParentSession": len({s.get("parent_session_id") for s in spawned})==1,
        "twoCommitReleases": all(report.get("checkpoint"+str(n)+"Commit",{}).get("result",{}).get("released") for n in (1,2)),
        "concurrentUpdatesRejected": all(report.get("checkpoint"+str(n)+"Duplicate",{}).get("result",{}).get("ok") is False for n in (1,2)),
        "oneNativeProcess": len(pids)==1, "twoNativeRewinds": sum(e.get("method")=="_x.ai/rewind/execute" for e in native_sent)==2,
        "oldAbsentAfterFirst": bool(after1) and all(tokens["OLD"] not in json.dumps(r["body"].get("messages")) for r in after1),
        "firstAbsentAfterSecond": bool(after2) and all(tokens["OLD"] not in json.dumps(r["body"].get("messages")) and tokens["SUMMARY1"] not in json.dumps(r["body"].get("messages")) for r in after2),
        "childHistoryPreserved": bool(child_id) and len(child_calls)>=3 and tokens["CHILD"] in json.dumps(child_calls[-1].get("messages")) and "CHILD_ACK_1" in json.dumps(child_calls[-1].get("messages")) and "CHILD_ACK_2" in json.dumps(child_calls[-1].get("messages")),
        "checkpointFileAbsent": not forbidden.exists(),
        "checkpointToolHiddenFromHost": str(forbidden) not in json.dumps(host_events),
        "allFollowupsAcknowledged": sum(e.get("type")=="followup_ack" and e.get("accepted") for e in host_events)==2,
        "nativeTerminatedByEngine": len(exits)==1 and (exits[0]["returncode"]==0 or exits[0]["returncode"]==-signal.SIGKILL and exits[0]["shutdownForcedByEngine"]),
        "exitZero": process.returncode==0 and not report.get("forcedShutdown") and not report.get("forcedNativeCleanup")}
    if args.tool_race:
        checks["nativeHookDeniedCheckpointTool"] = bool(denied)
    records = {e["subagent"]["id"]: e["subagent"] for e in host_events if e.get("type")=="subagent"}
    checks["selectionPreserved"] = bool(records) and all(r.get("selection")=={
        "provider": "grok", "model": "fake-model", "effort": "", "permissionMode": "grok:bypassPermissions:off"} for r in records.values())
    read_audit = []
    calls = {}
    for message in child_calls[-1].get("messages", []) if child_calls else []:
        for call in message.get("tool_calls", []):
            if call.get("function", {}).get("name") == "read_file":
                calls[call["id"]] = json.loads(call["function"]["arguments"])["target_file"]
        if message.get("role") == "tool" and message.get("tool_call_id") in calls:
            target = calls[message["tool_call_id"]]
            content = json.dumps(message.get("content"))
            read_audit.append({"path": target, "contentReturned": (birth_secret if target==str(birth_file) else late_secret) in content,
                               "denied": "YAAM blocked" in content or "YAAM could not check" in content})
    permission_checks = {"oneHostRecordForResumedChild": len(records)==1}
    if args.permission_audit:
        permission_checks.update(birthGrantKept=len(read_audit)==6 and all(read_audit[i]["contentReturned"] for i in (0,2,4)),
                                 laterFileInitiallyDenied=len(read_audit)==6 and read_audit[1]["denied"] and not read_audit[1]["contentReturned"],
                                 laterParentGrantNotInherited=len(read_audit)==6 and all(read_audit[i]["denied"] and not read_audit[i]["contentReturned"] for i in (3,5)))
    process_groups = []
    for pid in [process.pid, *(p["pid"] for p in pids)]:
        try:
            os.killpg(pid, 0)
            gone = False
        except ProcessLookupError:
            gone = True
        process_groups.append({"pid": pid, "gone": gone})
    checks["processGroupsGone"] = all(item["gone"] for item in process_groups)
    checkpoint_passed = bool(report.get("diagnosticsComplete")) and all(checks.values())
    report.update(checks=checks, checkpointChecksPassed=checkpoint_passed, passed=checkpoint_passed and all(permission_checks.values()),
        permissionChecks=permission_checks, permissionChecksPassed=all(permission_checks.values()), readAudit=read_audit,
        hostRecords=list(records.values()), processGroups=process_groups,
        childId=child_id, childCalls=len(child_calls), nativePids=pids, nativeExits=exits, engineExitCode=process.returncode,
        spawned=spawned, models=sorted({r["body"].get("model", "") for r in requests}),
        nativeInterruptCount=sum(e.get("method")=="session/cancel" for e in native_sent))
    (root / "host-requests.json").write_text(json.dumps(sent,indent=2))
    (root / "report.json").write_text(json.dumps(report,indent=2))
    print(json.dumps({key: report.get(key) for key in ("passed", "checkpointChecksPassed", "checks", "permissionChecks", "error", "enginePid", "engineExitCode", "nativePids", "childId", "childCalls")}, ensure_ascii=False))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
