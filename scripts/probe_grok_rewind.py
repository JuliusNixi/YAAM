"""Probe official Grok conversation-only rewind on a real isolated CLI.

The model API is a scripted loopback fixture. No user credentials/config are
loaded; requests, native ACKs and subsequent history are persisted as evidence.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import threading
import uuid
from types import SimpleNamespace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
from fake_model_server import chat_completions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--with-child", action="store_true")
    parser.add_argument("--controller", action="store_true")
    args = parser.parse_args()
    root = args.output.resolve()
    root.mkdir(parents=True, exist_ok=False)
    config = root / "config"
    config.mkdir()
    events, requests, incoming = [], [], queue.Queue()
    markers = [name + uuid.uuid4().hex for name in ("OLD_", "SUMMARY1_", "SUMMARY2_")]
    child_marker = "CHILD_" + uuid.uuid4().hex
    fixture_state = {"spawned": False, "resume": False, "child": None}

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
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            requests.append(body)
            rendered = json.dumps(body.get("messages", []))
            step = {"text": "ACK"}
            names = [t.get("function", {}).get("name") for t in body.get("tools", [])]
            if args.with_child and "spawn_subagent" in names and markers[0] in rendered and not fixture_state["spawned"]:
                fixture_state["spawned"] = True
                step = {"tool": ["spawn_subagent", {"description": "Verifica contesto figlio", "prompt": child_marker,
                    "subagent_type": "general-purpose", "run_in_background": False}]}
            elif names and "session_title" not in names and "VERIFY_CHILD_RESUME" in rendered and fixture_state["child"] and not fixture_state["resume"]:
                fixture_state["resume"] = True
                step = {"tool": ["spawn_subagent", {"description": "Riprendi verifica figlio", "resume_from": fixture_state["child"],
                    "prompt": "CHILD_RESUMED", "background": False}]}
            chat_completions(self, body, step, len(requests))

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    (config / "config.toml").write_text('[cli]\nauto_update = false\n[model.fake-model]\nmodel = "fake-model"\n'
        f'base_url = "http://127.0.0.1:{server.server_port}/v1"\napi_key = "loopback-fixture-only"\n'
        'api_backend = "chat_completions"\ncontext_window = 128000\n')
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG", "LC_ALL", "SHELL", "USER", "TMPDIR")}
    env.update(GROK_HOME=str(config), GROK_AUTH_PATH=str(config / "auth.json"), DISABLE_TELEMETRY="1")
    env.update(GROK_MEMORY="0", GROK_MANAGED_MCPS_ENABLED="0", GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED="0")
    for vendor in ("CURSOR", "CLAUDE", "CODEX"):
        for feature in ("MCPS", "HOOKS", "SKILLS", "RULES", "AGENTS", "SESSIONS"):
            env[f"GROK_{vendor}_{feature}_ENABLED"] = "0"
    argv = [shutil.which("grok"),
            "--permission-mode", "dontAsk", "agent", "--no-leader", "--model", "fake-model", "stdio"]
    process = subprocess.Popen(argv, cwd=root, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, text=True)

    def reader():
        for line in process.stdout:
            event = json.loads(line)
            events.append(event)
            update = event.get("params", {}).get("update", {})
            if update.get("sessionUpdate") == "subagent_spawned":
                fixture_state["child"] = update.get("subagent_id")
            incoming.put(event)
        incoming.put(None)

    reader_thread = threading.Thread(target=reader, daemon=True)
    reader_thread.start()
    errors = []
    error_thread = threading.Thread(target=lambda: errors.append(process.stderr.read()), daemon=True)
    error_thread.start()

    def rpc(method, params):
        identity = uuid.uuid4().hex
        process.stdin.write(json.dumps({"jsonrpc": "2.0", "id": identity, "method": method, "params": params}) + "\n")
        process.stdin.flush()
        while True:
            event = incoming.get(timeout=20)
            if event is None:
                raise RuntimeError("CLI exited before receipt")
            if event.get("method") == "session/request_permission" and "id" in event:
                options = event.get("params", {}).get("options", [])
                option = next((o for o in options if o.get("kind") == "allow_once"), None)
                process.stdin.write(json.dumps({"jsonrpc": "2.0", "id": event["id"], "result": {
                    "outcome": {"outcome": "selected", "optionId": option["optionId"]} if option else {"outcome": "cancelled"}}}) + "\n")
                process.stdin.flush()
            if event.get("id") == identity:
                if event.get("error"):
                    raise RuntimeError(json.dumps(event["error"]))
                return event.get("result") or {}

    failure, checks, receipts = None, {}, []
    try:
        rpc("initialize", {"protocolVersion": 1, "clientInfo": {"name": "YAAM-probe", "version": "1"},
                           "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}})
        session_id = rpc("session/new", {"cwd": str(root), "mcpServers": []})["sessionId"]
        if args.controller:
            sys.path.insert(0, str(ROOT))
            from engine.native_context_control import NativeContextControl
            control_results = []
            def send(event):
                process.stdin.write(json.dumps(event) + "\n")
                process.stdin.flush()
            owner = SimpleNamespace(provider="grok", pending={}, state={"thread_id": session_id},
                process=SimpleNamespace(send=send, cwd=str(root)), session=SimpleNamespace(completed=True,
                scope=None, event=control_results.append, context_mutation_active=False))
            control = NativeContextControl(owner)
        for index, marker in enumerate(markers):
            if index:
                before = rpc("_x.ai/rewind/points", {"sessionId": session_id})
                if args.controller:
                    control_results.clear()
                    control.dispatch({"controlId": "probe-" + str(index), "reason": "compaction",
                                      "context": marker, "holdUntilCommit": True})
                    while not control_results:
                        try:
                            event = incoming.get(timeout=0.1)
                        except queue.Empty:
                            control.pump()
                            continue
                        if event is None:
                            raise RuntimeError("Grok exited during native context control")
                        control.event(event)
                        control.pump()
                    result = control_results[-1]["result"]
                    if not result.get("ok"):
                        raise RuntimeError(json.dumps(result))
                    checks[f"controller{index}HeldUntilCommit"] = bool(owner.session.context_mutation_active)
                    control.dispatch({"operation": "release", "contextToken": result["contextToken"],
                                      "controlId": "release-" + str(index)})
                    checks[f"controller{index}ReleasedAfterCommit"] = not owner.session.context_mutation_active
                else:
                    result = rpc("_x.ai/rewind/execute", {"sessionId": session_id,
                                 "targetPromptIndex": 0, "mode": "conversation_only", "force": True})
                after = rpc("_x.ai/rewind/points", {"sessionId": session_id})
                receipts.append({"before": before, "result": result, "after": after})
            rpc("session/prompt", {"sessionId": session_id, "prompt": [{"type": "text", "text":
                "VALIDATE_CHECKPOINT" if index and args.controller else marker}]})
            observed = requests[-1].get("messages", [])
            checks[f"marker{index}Present"] = marker in json.dumps(observed)
            checks[f"previousMarkers{index}Absent"] = all(previous not in json.dumps(observed) for previous in markers[:index])
        checks["twoConfirmedRewinds"] = len(receipts) == 2 and all(
            r["result"].get("contextReplaced") if args.controller else r["result"].get("success") and
            r["result"].get("mode") == "conversation_only" and not r["result"].get("reverted_files") for r in receipts)
        checks["sameProcessAlive"] = process.poll() is None
        updates = rpc("_x.ai/session/updates", {"sessionId": session_id, "cwd": str(root), "limit": 1000})
        receipts.append({"updatesAfterRewind": updates})
        checks["historyHasOnlyCurrentCheckpoint"] = markers[2] in json.dumps(updates) and all(
            marker not in json.dumps(updates) for marker in markers[:2])
        if args.with_child:
            checks["nativeChildCreated"] = bool(fixture_state["child"])
            rpc("session/prompt", {"sessionId": session_id, "prompt": [{"type": "text", "text": "VERIFY_CHILD_RESUME"}]})
            checks["childResumed"] = any("CHILD_RESUMED" in json.dumps(r.get("messages", [])) and
                child_marker in json.dumps(r.get("messages", [])) for r in requests)
            if fixture_state["child"]:
                child_id = fixture_state["child"]
                try:
                    points = rpc("_x.ai/rewind/points", {"sessionId": child_id})
                    child_reset = rpc("_x.ai/rewind/execute", {"sessionId": child_id,
                        "targetPromptIndex": 0, "mode": "conversation_only", "force": True})
                    receipts.append({"childPoints": points, "childReset": child_reset})
                    rpc("session/prompt", {"sessionId": child_id,
                        "prompt": [{"type": "text", "text": "CHILD_CHECKPOINT"}]})
                    checks["childCheckpointApplied"] = "CHILD_CHECKPOINT" in json.dumps(requests[-1]) and child_marker not in json.dumps(requests[-1])
                except Exception as child_error:
                    receipts.append({"childError": repr(child_error)})
    except Exception as error:
        failure = repr(error)
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.terminate()
            process.wait(timeout=5)
        reader_thread.join(timeout=2)
        error_thread.join(timeout=2)
        server.shutdown()
        server.server_close()
        server_thread.join(timeout=2)
    checks["cleanExit"] = process.returncode == 0
    report = {"passed": bool(checks) and all(checks.values()) and failure is None,
              "checks": checks, "error": failure, "pid": process.pid, "exitCode": process.returncode,
              "scope": "Installed Grok CLI; scripted loopback model; conversation-only native rewind.",
              "events": events, "requests": requests, "rewinds": receipts, "stderr": "".join(errors)}
    (root / "report.json").write_text(json.dumps(report, indent=2))
    print(json.dumps({k: report[k] for k in ("passed", "checks", "error", "pid", "exitCode")}))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
