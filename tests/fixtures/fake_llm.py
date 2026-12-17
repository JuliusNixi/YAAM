#!/usr/bin/env python3
"""Offline provider stub: records transport and returns representative events."""
import json
import os
import signal
import subprocess
import time
import sys
import urllib.request
from pathlib import Path

args = sys.argv[1:]
if args[:2] == ["debug", "models"]:
    # Discovery is a separate native command; never consume the host's live
    # stdin or write over the subsequent app-server capture.
    print(json.dumps({"models": [{"slug": model, "display_name": model,
        "multi_agent_version": "v2", "multi_agent_reasoning_effort": "high",
        "supported_reasoning_levels": [{"effort": effort, "description": effort}
                                       for effort in ("low", "medium", "high", "xhigh", "ultra")],
        "context_window": 200000, "effective_context_window_percent": 95,
        "instructions": "Offline native model fixture"}
        for model in ("fake-model", "chosen-openai-model", "gpt-test", "fixture-openai", "test-model",
                      "synthetic-model", "synthetic", "fixture")]}))
    raise SystemExit(0)
native = "codex" if "app-server" in args else "grok" if "agent" in args and "stdio" in args else "claude" if "--input-format" in args else None
protocol = []

def emit(event):
    print(json.dumps(event, ensure_ascii=False), flush=True)

if native:
    for line in sys.stdin:
        event = json.loads(line)
        protocol.append(event)
        if native == "claude":
            if event.get("type") == "control_request":
                emit({"type": "control_response", "response": {"subtype": "success", "request_id": event["request_id"], "response": {}}})
            elif event.get("type") == "user":
                prompt = event["message"]["content"]
                break
        else:
            method = event.get("method")
            if method == "initialize":
                emit({"id": event["id"], "result": {"protocolVersion": 1}})
            elif method == "config/read":
                emit({"id": event["id"], "result": {"config": {}}})
            elif method == "hooks/list":
                # Like Codex: the hooks.json of CODEX_HOME, not trusted yet.
                source = os.path.join(os.environ.get("CODEX_HOME", ""), "hooks.json")
                hooks = [{"key": source + ":pre_tool_use:0:0", "sourcePath": source, "currentHash": "sha256:fixture",
                          "trustStatus": "untrusted"}] if os.path.isfile(source) else []
                emit({"id": event["id"], "result": {"data": [{"cwd": os.getcwd(), "hooks": hooks}]}})
            elif method == "config/batchWrite":
                emit({"id": event["id"], "result": {"status": "ok"}})
            elif method == "thread/start":
                emit({"id": event["id"], "result": {"thread": {"id": "fixture-thread"}}})
            elif method == "session/new":
                emit({"id": event["id"], "result": {"sessionId": "fixture-thread"}})
            elif method in ("session/prompt", "turn/start"):
                prompt = event["params"]["prompt" if native == "grok" else "input"][0]["text"]
                if native == "codex":
                    emit({"id": event["id"], "result": {"turn": {"id": "fixture-turn"}}})
                break
elif "--prompt-file" in args:
    prompt = Path(args[args.index("--prompt-file") + 1]).read_text()
else:
    prompt = sys.stdin.read()
if os.environ.get("YAAM_TEST_CAPTURE") or os.environ.get("YAAM_TEST_CAPTURE_URL"):
    record = {"args": args, "prompt": prompt, "cwd": os.getcwd(), "protocol": protocol}
    if "--mcp-config" in args:
        config = args[args.index("--mcp-config") + 1]
        record["mcp_config"] = json.loads(config if config.lstrip().startswith("{") else Path(config).read_text())
    if os.environ.get("YAAM_TEST_CAPTURE"):
        Path(os.environ["YAAM_TEST_CAPTURE"]).write_text(json.dumps(record))
    else:
        # A sandboxed text-only run can write only its own runtime, removed at exit.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        opener.open(os.environ["YAAM_TEST_CAPTURE_URL"], json.dumps(record).encode(), timeout=10).close()
if "slow-provider" in prompt:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    child = subprocess.Popen([sys.executable, "-c", "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(300)"], start_new_session=True)
    Path(os.environ["YAAM_TEST_CAPTURE"] + ".pid").write_text(str(child.pid))
    print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "ready"}]}}), flush=True)
    while True:
        time.sleep(0.1)
text = "Messaggio ricevuto: caffè ☕\n\n```python\nprint('ok')\n```\n\n$E=mc^2$"
context_mode = prompt.rstrip().endswith("context-provenance")
if native == "codex":
    emit({"method": "item/completed", "params": {"threadId": "fixture-thread", "turnId": "fixture-turn",
          "item": {"id": "answer-1", "type": "agentMessage", "text": text}}})
    if context_mode:
        emit({"method": "thread/tokenUsage/updated", "params": {"threadId": "fixture-thread", "tokenUsage": {
            "total": {"totalTokens": 910000}, "last": {"totalTokens": 1050}, "modelContextWindow": 500000}}})
    emit({"method": "turn/completed", "params": {"threadId": "fixture-thread", "turn": {"id": "fixture-turn", "status": "completed"}}})
elif "--json" in args:
    print(json.dumps({"type": "item.completed", "item": {"id": "answer-1", "type": "agent_message", "text": text}}))
    if context_mode:
        # codex exec exposes a turn bill, not app-server's per-request snapshot.
        print(json.dumps({"type": "turn.completed", "usage": {"input_tokens": 900000, "output_tokens": 10000}}))
elif "stream-json" in args:
    message = {"content": [{"type": "text", "text": text}]}
    if context_mode:
        message.update({"id": "response-1", "model": "fixture-claude", "usage": {
            "input_tokens": 100, "cache_read_input_tokens": 900, "output_tokens": 50}})
    print(json.dumps({"type": "assistant", "message": message}))
    if context_mode:
        print(json.dumps({"type": "result", "result": text, "usage": {"total_tokens": 910000},
                          "modelUsage": {"fixture-claude": {"contextWindow": 500000}}}))
    elif native == "claude":
        emit({"type": "result", "result": text, "is_error": False})
else:
    if context_mode:
        print(json.dumps({"type": "usage", "messageId": "response-1", "usage": {
            "input_tokens": 100, "cache_read_input_tokens": 900, "output_tokens": 50}}))
    print(json.dumps({"type": "text", "data": text}))
    if context_mode:
        print(json.dumps({"type": "end", "usage": {"total_tokens": 910000},
                          "modelUsage": {"fixture-grok": {"contextWindow": 500000}}}))
    elif not native:
        emit({"type": "end", "stopReason": "end_turn"})
    if native == "grok":
        emit({"id": "YAAM-prompt", "result": {"stopReason": "end_turn"}})

if native:
    sys.stdout.flush()
    # Real interactive CLIs remain alive until the host closes their session.
    for _line in sys.stdin:
        pass
