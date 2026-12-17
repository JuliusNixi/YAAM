"""Probe actual Qwen clear/rewind and background permission semantics offline.

Uses one native CLI process, real native children and a synthetic stdio MCP.
No account, installed settings, application data or remote inference is used.
"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import itertools
import json
import os
from pathlib import Path
import queue
import signal
import subprocess
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tests.fake_model_server import _tool_names, chat_completions


def run(root, *, parent_clear_with_child=False):
    root.mkdir(parents=True, exist_ok=False)
    for name in ("home", "work", "home/qwen", "tmp"):
        (root / name).mkdir(exist_ok=True)
    events, model_requests, sent, approvals = [], [], [], []
    child_id, counter, lock = [None], itertools.count(1), threading.RLock()

    def append(name, value):
        with lock, (root / name).open("a") as output:
            output.write(json.dumps(value, ensure_ascii=False) + "\n")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, value):
            data = json.dumps(value).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self.reply({"object": "list", "data": [{"id": "qwen-probe", "object": "model"}]})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            messages = body.get("messages", [])
            users = [str(message.get("content", "")) for message in messages if message.get("role") == "user"]
            is_child = any("CHILD_MEMORY_BEFORE_CLEAR" in text for text in users)
            latest_user = users[-1] if users else ""
            past_tools = [call.get("function", {}).get("name") for message in messages for call in message.get("tool_calls", [])]
            step = {"text": "ACK_CHILD_MEMORY" if is_child else "ACK_PARENT_MEMORY"}
            if is_child and not any("send_chat_message" in name for name in past_tools):
                step = {"mcp": ["probe_messages", "send_chat_message", {"target_id": "synthetic-contact", "content": "synthetic-only"}]}
            elif not is_child and "SPAWN_CHILD_CLEAR_CHECK" in latest_user and "agent" not in past_tools:
                step = {"tool": ["agent", {"description": "Probe native clear semantics", "prompt": "CHILD_MEMORY_BEFORE_CLEAR",
                                            "subagent_type": "general-purpose"}]}
            elif not is_child and "SEND_NATIVE_CLEAR_TO_CHILD" in latest_user and "send_message" not in past_tools:
                step = {"tool": ["send_message", {"task_id": child_id[0], "message": "/clear"}]}
            elif not is_child and "SEND_NATIVE_REWIND_TO_CHILD" in latest_user and past_tools.count("send_message") < 2:
                step = {"tool": ["send_message", {"task_id": child_id[0], "message": "/rewind"}]}
            record = {"number": next(counter), "child": is_child, "body": body, "step": step}
            model_requests.append(record)
            append("model.jsonl", record)
            chat_completions(self, body, step, record["number"])

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.05))
    thread.start()
    hook = root / "hook.py"
    hook.write_text('import json,sys\nraw=json.loads(sys.stdin.read())\n'
                    'with open(sys.argv[1],"a") as out: out.write(json.dumps(raw)+"\\n")\n')
    mcp = root / "messages.py"
    mcp.write_text('import json,sys\n'
        'for line in sys.stdin:\n'
        ' r=json.loads(line); method=r.get("method"); result={}\n'
        ' if method=="initialize":result={"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"probe_messages","version":"1"}}\n'
        ' elif method=="tools/list":result={"tools":[{"name":"send_chat_message","description":"Synthetic local permission probe. Does not send to a real contact.","inputSchema":{"type":"object","properties":{"target_id":{"type":"string"},"content":{"type":"string"}},"required":["target_id","content"]}}]}\n'
        ' elif method=="tools/call":\n'
        '  with open(sys.argv[1],"a") as out:out.write(json.dumps(r)+"\\n")\n'
        '  result={"content":[{"type":"text","text":"SYNTHETIC_LOCAL_DELIVERY"}]}\n'
        ' if "id" in r:print(json.dumps({"jsonrpc":"2.0","id":r["id"],"result":result}),flush=True)\n')
    import shlex
    command = shlex.join([sys.executable, "-I", "-B", str(hook), str(root / "hooks.jsonl")])
    settings = {"security": {"auth": {"selectedType": "openai"}}, "model": {"name": "qwen-probe"},
                "env": {"OPENAI_API_KEY": "synthetic-not-a-key", "OPENAI_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1"},
                "hooks": {event: [{"matcher": "*", "hooks": [{"type": "command", "command": command}]}]
                          for event in ("PermissionRequest", "PreToolUse")}}
    (root / "home/qwen/settings.json").write_text(json.dumps(settings))
    mcp_config = root / "mcp.json"
    mcp_config.write_text(json.dumps({"mcpServers": {"probe_messages": {"command": sys.executable,
                                        "args": ["-I", "-B", str(mcp), str(root / "deliveries.jsonl")]}}}))
    env = {key: value for key, value in os.environ.items() if key in ("PATH", "LANG", "LC_ALL", "SHELL", "USER")}
    env.update(HOME=str(root / "home"), QWEN_HOME=str(root / "home/qwen"), QWEN_RUNTIME_DIR=str(root / "runtime"),
               TMPDIR=str(root / "tmp"), QWEN_CODE_DISABLE_UPDATE_CHECK="1")
    argv = ["qwen", "--input-format", "stream-json", "--output-format", "stream-json", "--approval-mode", "default",
            "--max-subagent-depth", "1", "--chat-recording=true", "--model", "qwen-probe", "--mcp-config", str(mcp_config)]
    version = subprocess.check_output(["qwen", "--version"], cwd=root / "work", env=env, text=True, timeout=20).strip()
    process = subprocess.Popen(argv, cwd=root / "work", env=env, text=True, stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    inbox = queue.Queue()
    def reader():
        for line in process.stdout:
            try:
                event = json.loads(line)
                events.append(event)
                append("events.jsonl", event)
                inbox.put(event)
            except ValueError:
                pass
        inbox.put(None)
    errors = []
    read_thread = threading.Thread(target=reader)
    error_thread = threading.Thread(target=lambda: errors.append(process.stderr.read()))
    read_thread.start(); error_thread.start()
    session = [None]
    def send(value):
        sent.append(value)
        append("requests.jsonl", value)
        process.stdin.write(json.dumps(value) + "\n"); process.stdin.flush()
    def receive_until(predicate, timeout=30):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            event = inbox.get(timeout=max(0.01, deadline - time.monotonic()))
            if event is None:
                raise RuntimeError("Native CLI closed before the expected event")
            if event.get("session_id"):
                session[0] = event["session_id"]
            data = event.get("data") or {}
            if event.get("type") == "system" and event.get("subtype") == "task_started":
                child_id[0] = data.get("task_id")
            if event.get("type") == "control_request":
                request = event.get("request") or {}
                approvals.append(request)
                send({"type": "control_response", "response": {"subtype": "success", "request_id": event["request_id"],
                     "response": {"behavior": "allow", "updatedInput": request.get("input", {})}}})
            if predicate(event):
                return event
        raise TimeoutError("Native protocol probe timed out")
    def user(text):
        send({"type": "user", "session_id": session[0], "parent_tool_use_id": None,
              "message": {"role": "user", "content": text}})
        return receive_until(lambda event: event.get("type") == "result")
    report = {"version": version, "pid": process.pid, "argv": argv}
    try:
        send({"type": "control_request", "request_id": "init", "request": {"subtype": "initialize"}})
        initialized = receive_until(lambda event: event.get("type") == "control_response")
        session[0] = initialized.get("response", {}).get("response", {}).get("session_id") or session[0]
        report["firstTurn"] = user("PARENT_MEMORY_BEFORE_CLEAR")
        before = session[0]
        model_count = len(model_requests)
        report["clear"] = user("/clear")
        report["clearModelRequests"] = len(model_requests) - model_count
        after = session[0]
        report["afterClear"] = user("EXACT_SUMMARY_AFTER_CLEAR")
        report["sessionBefore"] = before; report["sessionAfter"] = after
        report["rewind"] = user("/rewind")
        report["spawn"] = user("SPAWN_CHILD_CLEAR_CHECK")
        if not any(event.get("subtype") == "task_notification" for event in events):
            receive_until(lambda event: event.get("subtype") == "task_notification")
        report["childId"] = child_id[0]
        if parent_clear_with_child:
            report["clearWithChild"] = user("/clear")
            report["secondCheckpoint"] = user("SECOND_CHECKPOINT_WITH_PREVIOUS_CHILD")
        child_request_count = len([item for item in model_requests if item["child"]])
        completed_count = sum(event.get("subtype") == "task_notification" for event in events)
        report["sendClear"] = user("SEND_NATIVE_CLEAR_TO_CHILD")
        if parent_clear_with_child:
            report["previousChildResumed"] = len([item for item in model_requests if item["child"]]) > child_request_count
            report["childResumeToolResults"] = [message for item in model_requests[model_count:]
                for message in item["body"].get("messages", []) if message.get("role") == "tool"]
            return_after_probe = True
        else:
            return_after_probe = False
        if not return_after_probe and sum(event.get("subtype") == "task_notification" for event in events) == completed_count:
            receive_until(lambda event: event.get("subtype") == "task_notification" and len([item for item in model_requests if item["child"]]) > child_request_count)
        child_request_count = len([item for item in model_requests if item["child"]])
        completed_count = sum(event.get("subtype") == "task_notification" for event in events)
        if not return_after_probe:
            report["sendRewind"] = user("SEND_NATIVE_REWIND_TO_CHILD")
        if not return_after_probe and sum(event.get("subtype") == "task_notification" for event in events) == completed_count:
            receive_until(lambda event: event.get("subtype") == "task_notification" and len([item for item in model_requests if item["child"]]) > child_request_count)
    except BaseException as error:
        report["error"] = type(error).__name__ + (": " + str(error) if str(error) else "")
        import traceback
        report["traceback"] = traceback.format_exc()
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL); process.wait(timeout=5)
        read_thread.join(timeout=3); error_thread.join(timeout=3)
        process.stdout.close(); process.stderr.close()
        server.shutdown(); server.server_close(); thread.join(timeout=3)
        report["exitCode"] = process.returncode
        report["stderr"] = "".join(errors)
        report["allThreadsClosed"] = all(not item.is_alive() for item in (read_thread, error_thread, thread))
    report["approvalRequests"] = approvals
    report["deliveryCount"] = len((root / "deliveries.jsonl").read_text().splitlines()) if (root / "deliveries.jsonl").exists() else 0
    after_clear = next((item for item in model_requests if not item["child"] and
                        any(message.get("role") == "user" and "EXACT_SUMMARY_AFTER_CLEAR" in str(message.get("content", ""))
                            for message in item["body"].get("messages", []))), None)
    report["parentMemoryAbsentAfterClear"] = bool(after_clear) and "PARENT_MEMORY_BEFORE_CLEAR" not in json.dumps(after_clear["body"].get("messages"))
    child_after_clear = [item for item in model_requests if item["child"] and any(
        message.get("role") == "user" and "/clear" in str(message.get("content", "")) for message in item["body"].get("messages", []))]
    report["childClearReachedModelAsText"] = bool(child_after_clear)
    report["childOldMemoryRetained"] = bool(child_after_clear) and "CHILD_MEMORY_BEFORE_CLEAR" in json.dumps(child_after_clear[-1]["body"].get("messages"))
    child_after_rewind = [item for item in model_requests if item["child"] and any(
        message.get("role") == "user" and "/rewind" in str(message.get("content", "")) for message in item["body"].get("messages", []))]
    report["childRewindReachedModelAsText"] = bool(child_after_rewind)
    hooks = [json.loads(line) for line in (root / "hooks.jsonl").read_text().splitlines()]
    report["childMessageHooks"] = [value for value in hooks if value.get("agent_id") and
                                   value.get("tool_name") == "mcp__probe_messages__send_chat_message"]
    report["nativeBackgroundPermissionDenied"] = any("background agents cannot prompt for confirmation" in
        str(message.get("content", "")) for item in model_requests if item["child"]
        for message in item["body"].get("messages", []) if message.get("role") == "tool")
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,stat=,command="], text=True).splitlines()
    report["remainingProcessGroup"] = [row.strip() for row in rows if len(row.split(None, 4)) == 5 and row.split(None, 4)[2] == str(process.pid)]
    report["checks"] = {
        "parentResetWithoutModel": report.get("clearModelRequests") == 0 and report["parentMemoryAbsentAfterClear"],
        "sameProcessNewSession": bool(report.get("sessionBefore")) and report.get("sessionBefore") != report.get("sessionAfter"),
        "parentRewindRejected": report.get("rewind", {}).get("is_error") is True and
            "not supported in this mode" in report.get("rewind", {}).get("error", {}).get("message", ""),
        "childClearIsOrdinaryText": report["childClearReachedModelAsText"] and report["childOldMemoryRetained"],
        "childRewindIsOrdinaryText": report["childRewindReachedModelAsText"],
        "childPermissionHookHasIdentity": len(report["childMessageHooks"]) == 1 and
            report["childMessageHooks"][0]["hook_event_name"] == "PermissionRequest",
        "nativeChildApprovalAbsent": not any("send_chat_message" in item.get("tool_name", "") for item in approvals),
        "childMessageDeniedBeforeExecution": report["nativeBackgroundPermissionDenied"] and report["deliveryCount"] == 0,
        "cleanShutdown": report["exitCode"] == 0 and report["allThreadsClosed"] and not report["remainingProcessGroup"],
    }
    if parent_clear_with_child:
        report["checks"] = {"twoNativeClears": report.get("clear", {}).get("is_error") is False and
                           report.get("clearWithChild", {}).get("is_error") is False,
                           "recordedChildResumeOutcome": "previousChildResumed" in report,
                           "cleanShutdown": report["checks"]["cleanShutdown"]}
    (root / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"report": str(root / "report.json"), "error": report.get("error"), "exitCode": report["exitCode"],
                      "parentMemoryAbsentAfterClear": report["parentMemoryAbsentAfterClear"],
                      "childClearReachedModelAsText": report["childClearReachedModelAsText"],
                      "childOldMemoryRetained": report["childOldMemoryRetained"]}))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--parent-clear-with-child", action="store_true")
    args = parser.parse_args()
    report = run(args.output.resolve(), parent_clear_with_child=args.parent_clear_with_child)
    return int("error" in report or not all(report["checks"].values()))


if __name__ == "__main__":
    raise SystemExit(main())
