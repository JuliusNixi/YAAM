"""A local long-running engine with detached descendants for stop tests."""
import json
import signal
import subprocess
import sys
import time
from pathlib import Path

payload = json.loads(sys.stdin.readline())
mode = payload.get("prompt")
if mode in ("permission", "question"):
    interaction = {"id": "0123456789abcdef0123456789abcdef", "kind": mode,
                   "title": "Write a file" if mode == "permission" else "Choose the output", "detail": "notes.txt"}
    if mode == "question":
        interaction["questions"] = [{"id": "format", "question": "Which format?", "options": [{"label": "PDF"}]}]
    print(json.dumps({"type": "interaction", "interaction": interaction}), flush=True)
    for line in sys.stdin:
        response = json.loads(line)
        if response.get("type") != "interaction_response" or response.get("interactionId") != interaction["id"]:
            continue
        print(json.dumps({"type": "interaction", "interaction": {"id": interaction["id"], "status": "resolved"}}), flush=True)
        print(json.dumps({"type": "result", "result": {"ok": True, "code": 0, "stdout": json.dumps(response), "stderr": ""}}), flush=True)
        raise SystemExit(0)
    raise SystemExit(1)
if mode in ("context-quick", "context-exit", "context-stop"):
    if mode == "context-stop":
        signal.signal(signal.SIGTERM, lambda *args: sys.exit(0))
    for context in ({"used": 0, "total": 200000, "usedKnown": False, "totalEstimated": False},
                    {"used": 1200, "total": 200000, "usedKnown": True, "totalEstimated": False},
                    {"used": 1350, "total": 200000, "usedKnown": True, "totalEstimated": False}):
        print(json.dumps({"type": "context", "context": context}), flush=True)
    # Malformed metadata must never replace the latest valid counters.
    print(json.dumps({"type": "context", "context": {"used": "oops", "total": -1}}), flush=True)
    if mode == "context-exit":
        raise SystemExit(1)
    print(json.dumps({"type": "chunk", "text": "caffè ☕"}), flush=True)
    if mode == "context-quick":
        print(json.dumps({"type": "result", "result": {"ok": True, "code": 0, "stdout": "caffè ☕", "stderr": "", "context": {"used": 1400, "total": 200000, "usedKnown": True, "totalEstimated": False}}}), flush=True)
        raise SystemExit(0)
    while True:
        time.sleep(0.1)
if mode == "tasks":
    # The model changed the chat's task list through its MCP: the engine sends
    # the complete list after each accepted change, then the final result.
    print(json.dumps({"type": "chunk", "text": "Aggiorno i task"}), flush=True)
    print(json.dumps({"type": "tasks", "tasks": [{"id": "task-one", "text": "Scrivere i test", "done": False}]}), flush=True)
    print(json.dumps({"type": "tasks", "tasks": "not a list"}), flush=True)
    print(json.dumps({"type": "tasks", "tasks": [{"id": "task-one", "text": "Scrivere i test", "done": True, "completedAt": "2026-09-22T12:00:00+00:00"}]}), flush=True)
    print(json.dumps({"type": "result", "result": {"ok": True, "code": 0, "stdout": "Aggiorno i task", "stderr": "",
                                                    "received": {"tasks": payload.get("tasks"), "conversationId": payload.get("conversationId")}}}), flush=True)
    raise SystemExit(0)
if mode == "quick":
    print(json.dumps({"type": "chunk", "text": "caffè ☕"}), flush=True)
    print(json.dumps({"type": "result", "result": {"ok": True, "code": 0, "stdout": "caffè ☕", "stderr": ""}}), flush=True)
    raise SystemExit(0)
if mode == "graceful":
    signal.signal(signal.SIGTERM, lambda *args: sys.exit(0))
else:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    child = subprocess.Popen([sys.executable, "-c", "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(300)"], start_new_session=True)
    Path(payload["pidFile"]).write_text(str(child.pid))
print(json.dumps({"type": "chunk", "text": "ready"}), flush=True)
while True:
    time.sleep(0.1)
