"""Opt-in, paid native Codex assignment visibility probe; never reads chat history.

Every run creates a new home/work directory. Only the standard login file is
linked, never copied or printed. All protocol/hook evidence belongs to this run.
Run with the project's Python: python scripts/smoke_codex_assignment.py.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default="gpt-6-astra")
    parser.add_argument("--effort", default="ultra")
    parser.add_argument("--timeout", type=int, default=180)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--schema-only", action="store_true")
    args = parser.parse_args()
    project = Path(__file__).resolve().parents[1]
    root = (args.output or project / ".cache" / ("codex-assignment-" + uuid.uuid4().hex)).resolve()
    root.mkdir(parents=True, exist_ok=False)
    home, work, temp = (root / name for name in ("provider", "work", "tmp"))
    for path in (home, work, temp):
        path.mkdir(mode=0o700)
    env = dict(os.environ, CODEX_HOME=str(home), TMPDIR=str(temp))
    # No inherited YAAM bridge, chat home or scope reaches this independent probe.
    env = {key: value for key, value in env.items() if not key.startswith("YAAM_")}
    binary = shutil.which("codex")
    version = subprocess.check_output([binary, "--version"], env=env, text=True).strip()
    subprocess.run([binary, "app-server", "generate-json-schema", "--experimental", "--out", str(root / "schema")],
                   env=env, cwd=work, check=True, capture_output=True)
    if args.schema_only:
        print(json.dumps({"root": str(root), "version": version}), flush=True)
        return 0
    login = Path.home() / ".codex" / "auth.json"
    if login.is_file():
        (home / "auth.json").symlink_to(login)
    (home / "config.toml").write_text(
        'cli_auth_credentials_store = "file"\n[features]\nhooks = true\nmulti_agent = true\n'
        'memories = false\n[analytics]\nenabled = false\n', encoding="utf-8")
    hook = root / "capture_hook.py"
    hook.write_text('import json, sys\nfrom pathlib import Path\n'
                    'payload = sys.stdin.read()\n'
                    f'with Path({str(root / "hooks.jsonl")!r}).open("a") as out:\n'
                    '    out.write(json.dumps(json.loads(payload)) + "\\n")\n', encoding="utf-8")
    import shlex
    hook_command = shlex.join([sys.executable, "-I", "-B", str(hook)])
    hooks = {"hooks": {event: [{"matcher": "*", "hooks": [{"type": "command", "command": hook_command, "timeout": 10}]}]
                      for event in ("PreToolUse", "PostToolUse")}}
    (home / "hooks.json").write_text(json.dumps(hooks), encoding="utf-8")
    events, requests, pending, completed, children = queue.Queue(), [], {}, set(), set()
    stderr_file = (root / "stderr.log").open("w")
    wire_file = (root / "events.jsonl").open("w")
    proc = subprocess.Popen([binary, "app-server", "--listen", "stdio://"], cwd=work, env=env,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr_file,
                            text=True, bufsize=1, start_new_session=True)
    def read():
        for line in proc.stdout:
            wire_file.write(line)
            wire_file.flush()
            events.put(json.loads(line))
        events.put(None)
    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    sys.path.insert(0, str(project))
    from engine.codex_permissions import CodexProtocol
    from engine.context import ContextTracker
    from engine.stream import Transcript
    from engine.subagents import SubagentHub
    from engine.subagent_store import save_native, conversation
    protocol = CodexProtocol(Transcript(), ContextTracker("openai", args.model), str(work))
    hub = protocol.state["subagents"] = SubagentHub()
    serial = 0
    def send(method, params=None):
        nonlocal serial
        serial += 1
        value = {"id": serial, "method": method, "params": params or {}}
        requests.append(value)
        pending[serial] = method
        proc.stdin.write(json.dumps(value) + "\n")
        proc.stdin.flush()
        return serial
    parent = None
    read_requested = False
    started = time.monotonic()
    result = {"root": str(root), "version": version, "pid": proc.pid, "model": args.model, "effort": args.effort}
    try:
        send("initialize", {"clientInfo": {"name": "yaam_assignment_probe", "version": "1.0.0"},
                            "capabilities": {"experimentalApi": True}})
        while time.monotonic() - started < args.timeout:
            try:
                event = events.get(timeout=.1)
            except queue.Empty:
                continue
            if event is None:
                raise RuntimeError("CLI closed before terminal result")
            method, params = event.get("method"), event.get("params") or {}
            if method:
                if "id" in event:
                    raise RuntimeError("Unexpected client request: " + method)
                protocol.notification(method, params)
                if method == "thread/started":
                    thread = params.get("thread") or {}
                    if parent and thread.get("id") != parent:
                        children.add(thread["id"])
                if method in ("item/started", "item/completed"):
                    item = params.get("item") or {}
                    if item.get("type") == "subAgentActivity" and item.get("agentThreadId") != parent:
                        children.add(item["agentThreadId"])
                if method == "turn/completed":
                    completed.add(params.get("threadId"))
                    if params.get("threadId") == parent:
                        result["parentTurn"] = params.get("turn")
                    if parent in completed and children and children <= completed and not read_requested:
                        read_requested = True
                        for child in sorted(children):
                            send("thread/read", {"threadId": child, "includeTurns": True})
                            send("thread/turns/list", {"threadId": child, "limit": 100, "itemsView": "full"})
                            send("thread/items/list", {"threadId": child, "limit": 100})
                continue
            operation = pending.pop(event.get("id"), "")
            if event.get("error"):
                if operation in ("thread/turns/list", "thread/items/list"):
                    continue
                raise RuntimeError(operation + ": " + json.dumps(event["error"]))
            data = event.get("result") or {}
            if operation == "initialize":
                proc.stdin.write(json.dumps({"method": "initialized"}) + "\n")
                proc.stdin.flush()
                send("hooks/list", {"cwds": [str(work)]})
            elif operation == "hooks/list":
                from engine.codex_permissions import trust_edits
                edits = trust_edits(data, str(home / "hooks.json"))
                if not edits:
                    raise RuntimeError("No hook trust edits: hook probe cannot run unchecked")
                send("config/batchWrite", {"edits": edits, "filePath": str(home / "config.toml")})
            elif operation == "config/batchWrite":
                send("thread/start", {"cwd": str(work), "model": args.model, "approvalPolicy": "never",
                                      "sandbox": "danger-full-access", "experimentalRawEvents": True})
            elif operation == "thread/start":
                parent = data["thread"]["id"]
                result["parentId"] = parent
                assignment = ("In questa prova isolata rispondi esattamente YAAM_ASSIGNMENT_ORIGINAL_20260927. "
                              "Non usare strumenti, non creare figli, non leggere file e non mandare messaggi.")
                result["requestedAssignment"] = assignment
                prompt = ("Test di integrazione isolato: crea esattamente un figlio nativo con task_name=verifica_originale "
                          "e fork_turns=none. Il parametro message deve essere ESATTAMENTE questa stringa JSON: "
                          + json.dumps(assignment, ensure_ascii=False) + ". Attendi il suo risultato terminale. "
                          "Non creare altri figli, non leggere file, non usare altri strumenti. "
                          "Quando il figlio è finito rispondi YAAM_ASSIGNMENT_PARENT_DONE.")
                send("turn/start", {"threadId": parent, "input": [{"type": "text", "text": prompt}], "effort": args.effort})
            if parent in completed and children and children <= completed and not pending:
                result["completedChildren"] = sorted(children)
                assert len(children) == 1, "Expected exactly one real native child"
                final = [item.get("text") for item in result["parentTurn"].get("items", [])
                         if item.get("type") == "agentMessage" and item.get("phase") == "final_answer"]
                assert final == ["YAAM_ASSIGNMENT_PARENT_DONE"], "Parent final result did not match"
                child = hub.sessions[next(iter(children))]
                assert child.transcript.answer_text().strip() == "YAAM_ASSIGNMENT_ORIGINAL_20260927"
                assert child.status == "completed", "Child has no successful terminal result"
                assert getattr(child, "original_assignment", None), "Original native envelope was not captured"
                hooks_seen = [json.loads(line) for line in (root / "hooks.jsonl").read_text().splitlines()]
                before = [hook for hook in hooks_seen if hook.get("tool_name") == "collaborationspawn_agent"
                          and hook.get("hook_event_name") == "PreToolUse"]
                assert len(before) == 1 and before[0]["tool_use_id"] == child.input_capture["toolCallId"]
                content = child.original_assignment["content"]
                encrypted = [part["encrypted_content"] for part in content if part.get("type") == "encrypted_content"]
                if encrypted:
                    assert encrypted == [before[0]["tool_input"]["message"]]
                    assert child.input == "" and child.input_capture["availability"] == "encrypted"
                else:
                    assert child.original_input == before[0]["tool_input"]["message"] == assignment
                scope = {"root": str(root / "recorded"), "chat_id": parent}
                save_native(scope, child.snapshot(), child)
                persisted = conversation(scope, child.snapshot(), original=True)
                assert persisted["native"]["originalAssignment"] == child.original_assignment
                result["inputCapture"] = child.input_capture
                result["childAnswer"] = child.transcript.answer_text()
                result["originalMatchesHook"] = True
                break
        else:
            raise TimeoutError("No terminal parent and child result before deadline")
    except Exception as error:
        result["error"] = type(error).__name__ + ": " + str(error)
    finally:
        (root / "requests.json").write_text(json.dumps(requests, indent=2), encoding="utf-8")
        proc.stdin.close()
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=5)
            result["forcedShutdown"] = True
        reader.join(timeout=2)
        wire_file.close()
        stderr_file.close()
        result.update(returncode=proc.returncode, durationSeconds=round(time.monotonic() - started, 2))
        (root / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
        print(json.dumps(result, ensure_ascii=False), flush=True)
    return 1 if "error" in result or result.get("forcedShutdown") else 0


if __name__ == "__main__":
    raise SystemExit(main())
