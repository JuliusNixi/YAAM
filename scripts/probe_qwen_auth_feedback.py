"""Real engine.chat/LiveChatSession + installed Qwen CLI (ACP) + YAAM system MCP.

Reproduces what a user sees when Qwen meets YAAM's MCP authentication
challenge, with isolated synthetic homes, chats and a scripted loopback model:

  retry      the challenged call is repeated once with its ticket (normal);
  duplicate  the model first repeats the call without the ticket, is denied
             reading a file, then retries with the latest ticket;
  no-retry   the model never repeats the challenged call.

The report records the native ACP chunks, the host transcript and result.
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

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
CHALLENGE = re.compile(r"YAAM_AUTH_CHALLENGE=(yq1\.[0-9a-f]{64}\.[0-9a-f]{64})")
FIELD = "_yaam_challenge_ticket"
TASK = ["YAAM_task_chat_sys", "create_task", {"text": "AUTH_PROBE_TASK"}]


def worker(root):
    from scripts.probe_qwen_context_engine import worker as record_native_worker
    return record_native_worker(root)


def history(body):
    """Tool results of the conversation so far, excluding discovery."""
    calls = {call.get("id"): call.get("function") or {} for message in body.get("messages", [])
             for call in message.get("tool_calls") or []}
    rows = []
    for message in body.get("messages", []):
        if message.get("role") != "tool":
            continue
        function = calls.get(message.get("tool_call_id"), {})
        name = function.get("name", "")
        if name in ("tool_search", "search_tool"):
            continue
        content = message.get("content")
        text = "\n".join(str(part.get("text", "")) for part in content if isinstance(part, dict)) \
            if isinstance(content, list) else str(content or "")
        rows.append({"name": name, "arguments": json.loads(function.get("arguments") or "{}"), "content": text})
    return rows


def decide(scenario, body, secret):
    rows = history(body)
    tasks = [row for row in rows if row["name"].endswith("__create_task")]
    challenged = [row for row in tasks if CHALLENGE.search(row["content"])]
    executed = [row for row in tasks if not CHALLENGE.search(row["content"])]
    if executed:
        return {"text": "PROBE_DONE: il task è stato creato."}
    if not tasks:
        return {"mcp": TASK}
    latest = CHALLENGE.search(challenged[-1]["content"]).group(1)
    retry = {"tool": ["mcp__YAAM_task_chat_sys__create_task", {**TASK[2], FIELD: latest}]}
    if scenario == "retry":
        return retry
    if scenario == "no-retry":
        return {"text": "PROBE_GAVE_UP: non ripeto la chiamata."}
    # duplicate: the same call without a ticket, then a real YAAM denial, then
    # the retry with the most recent ticket (the first one is never used).
    if len(tasks) == 1:
        return {"mcp": TASK}
    if not any(row["name"] in ("Read", "read_file", "view_file") for row in rows):
        return {"read": str(secret)}
    return retry


def run(root, scenario):
    from tests.fake_model_server import chat_completions
    from engine.project_layout import chat_file
    root.mkdir(parents=True, exist_ok=False)
    for name in ("work", "tmp", "homes", "homes/qwen", "homes/codex", "homes/claude", "homes/grok"):
        (root / name).mkdir(mode=0o700, exist_ok=True)
    work = root / "work"
    chat = chat_file(work, "probe")
    chat.parent.mkdir(parents=True)
    chat.write_text(json.dumps({"id": "probe", "messages": [{"role": "user", "content": "Crea il task di prova."}], "tasks": []}))
    secret = work / "kb" / "Secret.md"
    secret.parent.mkdir()
    secret.write_text("---\ntype: Incidents\n---\n\nFrase segreta!\n")
    models, events = [], []
    lock = threading.Lock()

    def record(name, value):
        with lock, (root / name).open("a") as stream:
            stream.write(json.dumps(value, ensure_ascii=False) + "\n")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, value, status=200):
            data = json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self.reply({"object": "list", "data": [{"id": "qwen-auth-probe", "object": "model"}]})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            step = decide(scenario, body, secret) if body.get("tools") else {"text": "YAAM test"}
            with lock:
                models.append(step)
                number = len(models)
            record("model.jsonl", {"number": number, "step": step, "body": body})
            try:
                chat_completions(self, body, step, number)
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=.05))
    thread.start()
    settings = {"security": {"auth": {"selectedType": "openai"}}, "model": {"name": "qwen-auth-probe"},
                "env": {"OPENAI_API_KEY": "synthetic-key", "OPENAI_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1"}}
    (root / "homes/qwen/settings.json").write_text(json.dumps(settings))
    env = {key: value for key, value in os.environ.items() if key in ("PATH", "LANG", "LC_ALL", "SHELL", "USER")}
    env.update(PYTHONPATH=str(ROOT), HOME=str(root / "homes"), TMPDIR=str(root / "tmp"),
               CODEX_HOME=str(root / "homes/codex"), CLAUDE_CONFIG_DIR=str(root / "homes/claude"),
               CLAUDE_SECURESTORAGE_CONFIG_DIR=str(root / "homes/claude"), GROK_HOME=str(root / "homes/grok"),
               GROK_AUTH_PATH=str(root / "homes/grok/auth.json"), QWEN_HOME=str(root / "homes/qwen"),
               QWEN_CODE_DISABLE_UPDATE_CHECK="1", QWEN_CODE_SUPPRESS_YOLO_WARNING="1")
    stderr = (root / "engine-stderr.log").open("w")
    process = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "--output", str(root), "--worker"],
                               cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr,
                               text=True, start_new_session=True)
    inbox = queue.Queue()

    def reader():
        for line in process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            events.append(event)
            record("host-events.jsonl", event)
            inbox.put(event)
        inbox.put(None)

    reader_thread = threading.Thread(target=reader)
    reader_thread.start()

    def send(value):
        record("host-requests.jsonl", value)
        process.stdin.write(json.dumps(value) + "\n")
        process.stdin.flush()

    payload = {"provider": "qwen", "model": "qwen-auth-probe", "effort": "", "permissionMode": "qwen:yolo",
               "conversationId": "probe", "requestId": "probe", "cwd": str(work), "liveSession": True,
               "holdSession": True, "idleTimeoutMs": 5000, "timeoutMs": 100000,
               "prompt": "Crea il task di prova.", "sourceText": "Crea il task di prova."}
    report = {"scenario": scenario, "enginePid": process.pid}
    deadline = time.monotonic() + 120
    try:
        send(payload)
        while time.monotonic() < deadline:
            event = inbox.get(timeout=max(.01, deadline - time.monotonic()))
            if event is None:
                raise RuntimeError("Engine exited before completion")
            if event.get("type") == "interaction" and event.get("interaction", {}).get("status") == "pending":
                send({"type": "interaction_response", "interactionId": event["interaction"]["id"], "decision": "allow"})
            if event.get("type") == "result":
                report["result"] = event["result"]
                break
        else:
            raise TimeoutError("Probe timed out")
        send({"type": "close_session", "force": True})
    except BaseException as error:
        report["error"] = repr(error)
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=12)
        except subprocess.TimeoutExpired:
            report["forcedShutdown"] = True
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
        reader_thread.join(timeout=3)
        process.stdout.close()
        stderr.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)

    def read(name):
        path = root / name
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    native, pids = read("native-events.jsonl"), read("native-pids.jsonl")
    for row in pids:
        try:
            os.killpg(row["pid"], 0)
        except ProcessLookupError:
            continue
        report["forcedNativeCleanup"] = True
        os.killpg(row["pid"], signal.SIGKILL)
    chunks = [((event.get("params") or {}).get("update") or {}).get("content", {}).get("text", "")
              for event in native if event.get("method") == "session/update"
              and ((event.get("params") or {}).get("update") or {}).get("sessionUpdate") == "agent_message_chunk"]
    result = report.get("result") or {}
    # The host owns the chat file; the engine publishes each task change to it.
    task_events = [event.get("tasks") for event in events if event.get("type") == "tasks" and isinstance(event.get("tasks"), list)]
    tasks = task_events[-1] if task_events else []
    report.update(
        nativeBlockedChunks=[text for text in chunks if "PreToolUse blocked" in text],
        hostShowsBlocked="PreToolUse blocked" in json.dumps(events, ensure_ascii=False),
        hostShowsCapability=bool(re.search(r"yq1\.[0-9a-f]{64}", json.dumps(events))) or FIELD in json.dumps(events),
        output=result.get("output"), stdout=result.get("stdout"), ok=result.get("ok"),
        errorKey=result.get("errorKey"), vars=result.get("vars"), detail=result.get("detail"),
        stderr=result.get("stderr"), modelSteps=models, tasks=tasks, engineExit=process.returncode)
    (root / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: report.get(key) for key in (
        "scenario", "ok", "errorKey", "vars", "detail", "hostShowsBlocked", "hostShowsCapability",
        "nativeBlockedChunks", "tasks", "error", "engineExit")}, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--scenario", choices=("retry", "duplicate", "no-retry"), default="duplicate")
    args = parser.parse_args()
    raise SystemExit(worker(args.output.resolve()) if args.worker else run(args.output.resolve(), args.scenario))
