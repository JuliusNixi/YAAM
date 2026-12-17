"""Isolated installed Qwen ACP rewind with native children and a loopback model.

No model/effort/approval override, user profile, global install change or running
YAAM instance is used. This probes an alternate startup transport, not an attach
to an existing stream-json process.
"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import re
import signal
import shlex
import subprocess
import sys
import threading
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tests.fake_model_server import chat_completions
from engine.qwen_acp_parent_context import replace_parent_context


def run(root, *, running_child=False):
    root.mkdir(parents=True, exist_ok=False)
    for name in ("home", "home/qwen", "work", "tmp"):
        (root / name).mkdir(exist_ok=True)
    markers = [label + uuid.uuid4().hex for label in ("OLD_PARENT_", "CHECKPOINT_ONE_", "CHECKPOINT_TWO_")]
    child_marker = "INDEPENDENT_CHILD_" + uuid.uuid4().hex
    state = {"spawned": False, "resumed": False, "child": None}
    requests, events, sent, checks, receipts, errors = [], [], [], {}, [], []
    inbox = queue.Queue()
    child_done = threading.Event()
    child_terminal = threading.Event()
    release_child = threading.Event()
    if not running_child:
        release_child.set()
    io_lock = threading.Lock()

    def append(name, item):
        with io_lock, (root / name).open("a") as stream:
            stream.write(json.dumps(item, ensure_ascii=False) + "\n")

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
            self.reply({"object": "list", "data": []})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            messages = body.get("messages", [])
            users = [str(m.get("content", "")) for m in messages if m.get("role") == "user"]
            is_child = any(child_marker in text for text in users)
            latest = users[-1] if users else ""
            step = {"text": "CHILD_ACK" if is_child else "PARENT_ACK"}
            if not is_child:
                for message in messages:
                    if message.get("role") == "tool":
                        found = re.search(r"general-purpose-call_[0-9]+", str(message.get("content")))
                        if found:
                            state["child"] = found.group()
            if is_child:
                child_done.set()
                if not release_child.wait(timeout=35):
                    raise TimeoutError("Probe did not release the native child model response")
            elif markers[0] in latest and not state["spawned"]:
                state["spawned"] = True
                step = {"tool": ["agent", {"description": "Verify independent child context", "prompt": child_marker,
                                             "subagent_type": "general-purpose"}]}
            elif "RESUME_ORIGINAL_CHILD" in latest and not state["resumed"] and state["child"]:
                state["resumed"] = True
                step = {"tool": ["send_message", {"task_id": state["child"], "message": "CHILD_RESUMED_SAME_ID"}]}
            record = {"body": body, "child": is_child, "step": step, "number": len(requests) + 1}
            requests.append(record)
            append("model.jsonl", record)
            chat_completions(self, body, step, record["number"])

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server_thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.05))
    server_thread.start()
    hook = root / "checkpoint_guard.py"
    barrier_path = root / "checkpoint.lock"
    hook.write_text('import json,sys\nfrom pathlib import Path\nevent=json.load(sys.stdin)\n'
        'if Path(sys.argv[1]).exists():\n'
        ' print(json.dumps({"decision":"block","reason":"Checkpoint tools are locked by the host."}))\n'
        'else: print("{}")\n')
    (root / "home/qwen/settings.json").write_text(json.dumps({
        "security": {"auth": {"selectedType": "openai"}},
        "hooks": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command":
            shlex.join([sys.executable, "-I", "-B", str(hook), str(barrier_path)])}]}]},
        "env": {"OPENAI_API_KEY": "loopback-fixture-only", "OPENAI_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1"}}))
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG", "LC_ALL")}
    env.update(HOME=str(root / "home"), QWEN_HOME=str(root / "home/qwen"), QWEN_RUNTIME_DIR=str(root / "runtime"),
               TMPDIR=str(root / "tmp"), QWEN_CODE_DISABLE_UPDATE_CHECK="1")
    argv = ["qwen", "--acp", "--chat-recording=true"]
    process = subprocess.Popen(argv, cwd=root / "work", env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, text=True, start_new_session=True)

    def read():
        for line in process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                append("non-json.jsonl", {"line": line})
                continue
            events.append(event)
            append("events.jsonl", event)
            update = event.get("params", {}).get("update", {})
            background = (update.get("_meta") or {}).get("backgroundTask") or {}
            if background.get("status") == "completed" and background.get("taskId") == state["child"]:
                child_terminal.set()
            inbox.put(event)
        inbox.put(None)

    reader = threading.Thread(target=read)
    stderr = threading.Thread(target=lambda: errors.append(process.stderr.read()))
    reader.start()
    stderr.start()

    def send(item):
        sent.append(item)
        append("sent.jsonl", item)
        process.stdin.write(json.dumps(item) + "\n")
        process.stdin.flush()

    def rpc(method, params):
        identity = uuid.uuid4().hex
        send({"jsonrpc": "2.0", "id": identity, "method": method, "params": params})
        deadline = time.monotonic() + 35
        while True:
            event = inbox.get(timeout=max(0.01, deadline - time.monotonic()))
            if event is None:
                raise RuntimeError("Native ACP process closed before receipt")
            if event.get("method") == "session/request_permission" and "id" in event:
                options = event.get("params", {}).get("options", [])
                once = None if barrier_path.exists() else next((option for option in options if option.get("kind") == "allow_once"), None)
                send({"jsonrpc": "2.0", "id": event["id"], "result": {"outcome":
                    {"outcome": "selected", "optionId": once["optionId"]} if once else {"outcome": "cancelled"}}})
            elif event.get("id") == identity:
                if "error" in event:
                    raise RuntimeError(json.dumps(event["error"]))
                return event.get("result", {})
            if time.monotonic() >= deadline:
                raise TimeoutError("ACP receipt timed out")

    failure, session = None, None
    try:
        receipts.append({"initialize": rpc("initialize", {"protocolVersion": 1,
            "clientInfo": {"name": "YAAM-context-probe", "version": "1"},
            "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}})})
        session = rpc("session/new", {"cwd": str(root / "work"), "mcpServers": []})["sessionId"]
        for index, marker in enumerate(markers):
            if index:
                marker += "\nRiepilogo esatto – accenti: è, à.\nFiglio non archiviato: " + str(state["child"])
                markers[index] = marker
                barrier_path.write_text("active")
                receipt = replace_parent_context(rpc, session_id=session, cwd=root / "work", checkpoint=marker,
                    parent_idle=lambda: True, barrier_active=barrier_path.exists)
                receipts.append({"checkpoint": receipt.__dict__})
                checks[f"checkpoint{index}BarrierHeldForHostCommit"] = barrier_path.exists()
                barrier_path.unlink()
                checks[f"turn{index}Terminal"] = True  # Validated by the protocol helper.
            else:
                result = rpc("session/prompt", {"sessionId": session, "prompt": [{"type": "text", "text": marker}]})
                checks[f"turn{index}Terminal"] = result.get("stopReason") == "end_turn"
            observed = next((r["body"].get("messages", []) for r in reversed(requests) if not r["child"]), [])
            checks[f"checkpoint{index}Present"] = json.dumps(marker, ensure_ascii=False)[1:-1] in json.dumps(observed, ensure_ascii=False)
            checks[f"previous{index}AbsentFromModel"] = all(m not in json.dumps(observed, ensure_ascii=False) for m in markers[:index])
            if index == 0:
                if not child_done.wait(timeout=15):
                    raise RuntimeError("Native child did not reach its model")
                if not running_child and not child_terminal.wait(timeout=15):
                    raise RuntimeError("Native child did not report completion")
                receipts.append({"afterSpawn": rpc("qwen/session/loadUpdates", {"sessionId": session, "cwd": str(root / "work")})})
        if running_child:
            checks["childStillRunningDuringBothRewinds"] = not child_terminal.is_set() and not release_child.is_set()
            release_child.set()
            if not child_terminal.wait(timeout=15):
                raise RuntimeError("Native child did not complete after release")
        readback = rpc("qwen/session/loadUpdates", {"sessionId": session, "cwd": str(root / "work")})
        receipts.append({"finalReadback": readback})
        checks["persistedLatestCheckpointOnly"] = json.dumps(markers[2], ensure_ascii=False)[1:-1] in json.dumps(readback, ensure_ascii=False) and all(m not in json.dumps(readback, ensure_ascii=False) for m in markers[:2])
        checks["sameProcessStillAlive"] = process.poll() is None
        checks["nativeChildIdentified"] = bool(state["child"])
        child_done.clear()
        child_terminal.clear()
        resume = rpc("session/prompt", {"sessionId": session, "prompt": [{"type": "text", "text": "RESUME_ORIGINAL_CHILD"}]})
        checks["resumeParentTerminal"] = resume.get("stopReason") == "end_turn"
        child_done.wait(timeout=10)
        checks["resumedChildNativeTerminal"] = child_terminal.wait(timeout=15)
        checks["sameChildMemoryRetainedAfterResume"] = any(r["child"] and "CHILD_RESUMED_SAME_ID" in json.dumps(r["body"].get("messages", []))
            and child_marker in json.dumps(r["body"].get("messages", [])) for r in requests)
        checks["onlyOneNativeChildCreation"] = sum(r["step"].get("tool", [None])[0] == "agent" for r in requests) == 1
    except BaseException as error:
        import traceback
        failure = repr(error)
        append("failure.jsonl", {"error": failure, "traceback": traceback.format_exc()})
    finally:
        release_child.set()
        process.stdin.close()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=5)
        reader.join(timeout=3)
        stderr.join(timeout=3)
        process.stdout.close()
        process.stderr.close()
        server.shutdown()
        server.server_close()
        server_thread.join(timeout=3)
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,stat=,command="], text=True).splitlines()
    remaining = [row.strip() for row in rows if len(row.split(None, 4)) == 5 and row.split(None, 4)[2] == str(process.pid)]
    checks["cleanShutdown"] = process.returncode == 0 and not remaining and not any(t.is_alive() for t in (reader, stderr, server_thread))
    report = {"passed": bool(checks) and all(checks.values()) and failure is None, "checks": checks, "error": failure,
        "pid": process.pid, "exitCode": process.returncode, "argv": argv, "sessionId": session, "childId": state["child"],
        "markers": markers, "childMarker": child_marker, "receipts": receipts, "remainingProcessGroup": remaining,
        "stderr": "".join(errors), "modelNames": sorted({r["body"].get("model", "") for r in requests}),
        "scope": "Installed Qwen ACP; native children; deterministic loopback inference; no YAAM integration."}
    report["runningChildScenario"] = running_child
    (root / "report.json").write_text(json.dumps(report, indent=2))
    print(json.dumps({k: v for k, v in report.items() if k not in ("receipts", "stderr")}))
    return int(not report["passed"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--running-child", action="store_true")
    args = parser.parse_args()
    raise SystemExit(run(args.output.resolve(), running_child=args.running_child))
