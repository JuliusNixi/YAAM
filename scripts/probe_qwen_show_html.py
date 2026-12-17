"""Real engine.chat/LiveChatSession + installed Qwen CLI (ACP, yolo) + YAAM system MCP.

A scripted loopback model asks for an interactive quiz with show_html. With
the default no-retry scenario it never repeats a challenged call with its
authentication field, like glm-5.2 in the chat of 28 September 2026. Without
native children the parent is not challenged: the page must be published.
Isolated synthetic homes, chats and model; the report lists the model steps,
challenges sent, preview markers and the result.

Usage: python scripts/probe_qwen_show_html.py --output <new dir> [--scenario no-retry|retry]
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

CHALLENGE = re.compile(r"YAAM_AUTH_CHALLENGE=(yq1\.[0-9a-f]{64}\.[0-9a-f]{64})")
FIELD = "_yaam_challenge_ticket"
QUIZ = ('<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Quiz</title></head><body>'
        '<h1>Quiz lampo</h1><form id="q"><p>Quanto fa 6 x 7?</p>'
        '<label><input type="radio" name="a" value="42"> 42</label>'
        '<label><input type="radio" name="a" value="36"> 36</label>'
        '<button type="submit">Consegna</button></form><p id="r"></p>'
        '<script>document.getElementById("q").onsubmit=e=>{e.preventDefault();'
        'const v=new FormData(e.target).get("a");document.getElementById("r").textContent='
        'v==="42"?"Giusto!":"Riprova";};</script></body></html>')
SHOW = ["YAAM_html_chat_render_sys", "show_html", {"title": "Quiz lampo", "html": QUIZ}]


def history(body):
    calls = {call.get("id"): call.get("function") or {} for message in body.get("messages", [])
             for call in message.get("tool_calls") or []}
    rows = []
    for message in body.get("messages", []):
        if message.get("role") != "tool":
            continue
        function = calls.get(message.get("tool_call_id"), {})
        if function.get("name", "") in ("tool_search", "search_tool"):
            continue
        content = message.get("content")
        text = "\n".join(str(part.get("text", "")) for part in content if isinstance(part, dict)) \
            if isinstance(content, list) else str(content or "")
        rows.append({"name": function.get("name", ""), "arguments": json.loads(function.get("arguments") or "{}"),
                     "content": text})
    return rows


def decide(scenario, body):
    rows = [row for row in history(body) if row["name"].endswith("__show_html")]
    if any(not CHALLENGE.search(row["content"]) for row in rows):
        return {"text": "PROBE_DONE: ecco il quiz."}
    if not rows:
        return {"mcp": SHOW}
    if scenario == "no-retry" or len(rows) > 3:
        return {"text": "PROBE_GAVE_UP: non posso aggiungere un argomento che non conosco."}
    latest = CHALLENGE.search(rows[-1]["content"]).group(1)
    return {"tool": [rows[-1]["name"], {**SHOW[2], FIELD: latest}]}


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def worker(root):
    from scripts.probe_qwen_context_engine import worker as record_native_worker
    return record_native_worker(root)


def run(root, scenario):
    yaam = ROOT
    from tests.fake_model_server import chat_completions
    from engine.project_layout import chat_file
    root.mkdir(parents=True, exist_ok=False)
    for name in ("work", "tmp", "homes", "homes/qwen", "homes/codex", "homes/claude", "homes/grok"):
        (root / name).mkdir(mode=0o700, exist_ok=True)
    work = root / "work"
    request = "Genera un piccolo quiz interattivo con contenuto casuale e mostramelo per farmelo compilare qui in chat."
    chat = chat_file(work, "probe")
    chat.parent.mkdir(parents=True)
    chat.write_text(json.dumps({"id": "probe", "messages": [{"role": "user", "content": request}], "tasks": []}))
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
            self.reply({"object": "list", "data": [{"id": "qwen-como-probe", "object": "model"}]})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            step = decide(scenario, body) if body.get("tools") else {"text": "YAAM test"}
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
    settings = {"security": {"auth": {"selectedType": "openai"}}, "model": {"name": "qwen-como-probe"},
                "env": {"OPENAI_API_KEY": "synthetic-key", "OPENAI_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1"}}
    (root / "homes/qwen/settings.json").write_text(json.dumps(settings))
    env = {key: value for key, value in os.environ.items() if key in ("PATH", "LANG", "LC_ALL", "SHELL", "USER")}
    env.update(PYTHONPATH=str(yaam), HOME=str(root / "homes"), TMPDIR=str(root / "tmp"),
               CODEX_HOME=str(root / "homes/codex"), CLAUDE_CONFIG_DIR=str(root / "homes/claude"),
               CLAUDE_SECURESTORAGE_CONFIG_DIR=str(root / "homes/claude"), GROK_HOME=str(root / "homes/grok"),
               GROK_AUTH_PATH=str(root / "homes/grok/auth.json"), QWEN_HOME=str(root / "homes/qwen"),
               QWEN_CODE_DISABLE_UPDATE_CHECK="1", QWEN_CODE_SUPPRESS_YOLO_WARNING="1")
    stderr = (root / "engine-stderr.log").open("w")
    process = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "--output", str(root), "--worker"],
                               cwd=yaam, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr,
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

    payload = {"provider": "qwen", "model": "qwen-como-probe", "effort": "", "permissionMode": "qwen:yolo",
               "conversationId": "probe", "requestId": "probe", "cwd": str(work), "liveSession": True,
               "holdSession": True, "idleTimeoutMs": 5000, "timeoutMs": 100000,
               "prompt": request, "sourceText": request}
    report = {"scenario": scenario, "enginePid": process.pid}
    deadline = time.monotonic() + 150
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
    pids = [json.loads(line) for line in (root / "native-pids.jsonl").read_text().splitlines()] \
        if (root / "native-pids.jsonl").exists() else []
    for row in pids:
        try:
            os.killpg(row["pid"], 0)
        except ProcessLookupError:
            continue
        report["forcedNativeCleanup"] = True
        os.killpg(row["pid"], signal.SIGKILL)
    result = report.get("result") or {}
    transcript = "".join(event.get("text", "") for event in events if event.get("type") == "chunk")
    markers = re.findall("\ue200visualize\ue202(.*?)\ue201", transcript)
    previews = [json.loads(marker) for marker in markers]
    sent = "".join(json.dumps(row["body"]) for row in
                   (json.loads(line) for line in (root / "model.jsonl").read_text().splitlines()))
    report.update(
        ok=result.get("ok"), code=result.get("code"), errorKey=result.get("errorKey"), vars=result.get("vars"),
        output=result.get("output"), modelSteps=[step if "mcp" not in step else {"mcp": step["mcp"][:2]} for step in models],
        challengesSentToModel=len(set(CHALLENGE.findall(sent))),
        retryFieldListedInSchema='"' + FIELD + '": {' in sent,
        previewMarkers=previews,
        previewFilesExist=[Path(item["path"]).is_file() for item in previews],
        engineExit=process.returncode)
    (root / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: report.get(key) for key in (
        "scenario", "ok", "code", "errorKey", "vars", "output", "modelSteps", "challengesSentToModel",
        "retryFieldListedInSchema", "previewMarkers", "previewFilesExist", "error", "engineExit")},
        ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--scenario", choices=("retry", "no-retry"), default="no-retry")
    args = parser.parse_args()
    raise SystemExit(worker(args.output.resolve()) if args.worker else run(args.output.resolve(), args.scenario))
