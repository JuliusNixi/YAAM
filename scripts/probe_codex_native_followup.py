"""Opt-in real Codex probe of assignment visibility and native child controls.

Only a fresh fixture home/work directory is used. The installed CLI and user
configuration are never changed; the standard login is symlinked, not printed.
No model/effort fallback is permitted. A zero exit means the diagnostic finished,
not that plaintext assignment or context replacement became available.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid


def audit_recording(root):
    """Summarize actual wire/hook evidence without exposing credentials or ciphertext."""
    root = Path(root)
    result = json.loads((root / "result.json").read_text())
    requests = json.loads((root / "requests.json").read_text())
    wire = [json.loads(line) for line in (root / "events.jsonl").read_text().splitlines()]
    hooks = [json.loads(line) for line in (root / "hooks.jsonl").read_text().splitlines()]
    replies = {event["id"]: event for event in wire if "id" in event and not event.get("method")}
    controls = [{"method": request["method"], "requestId": request["id"],
                 "threadId": request["params"]["threadId"], "response": replies.get(request["id"])}
                for request in requests if request["method"] in
                ("thread/compact/start", "thread/revert", "thread/rollback", "thread/inject_items")]
    spawns = [hook for hook in hooks if hook.get("hook_event_name") == "PreToolUse"
              and str(hook.get("tool_name", "")).endswith("spawn_agent")]
    messages = [(event.get("params") or {}).get("item") for event in wire
                if event.get("method") == "rawResponseItem/completed"
                and event.get("params", {}).get("threadId") == result.get("childId")
                and event.get("params", {}).get("item", {}).get("type") == "agent_message"]
    original = next((message for message in messages if message.get("content") and
                     message["content"][0].get("text", "").startswith("Message Type: NEW_TASK\n")), {})
    ciphertext = [part.get("encrypted_content") for part in original.get("content", [])
                  if part.get("type") == "encrypted_content"]
    cache = root / "provider/models_cache.json"
    models = json.loads(cache.read_text()).get("models", []) if cache.exists() else []
    model = next((value for value in models if value.get("slug") == result["model"]), {})
    tokens = result.get("sentinels", {})
    answer = result.get("childFollowupAnswer", "")
    audit = {"modelCatalog": {key: model.get(key) for key in (
        "slug", "multi_agent_version", "multi_agent_reasoning_effort", "tool_mode")},
        "featureList": [line for line in (root / "features.txt").read_text().splitlines()
                        if line.split()[0] in ("multi_agent", "multi_agent_v2")],
        "actualSpawnArguments": [{key: hook.get("tool_input", {}).get(key)
                                  for key in ("task_name", "fork_turns", "model", "reasoning_effort")}
                                 for hook in spawns],
        "spawnCount": len(spawns),
        "originalCiphertextMatchesSpawnHook": bool(ciphertext) and len(spawns) == 1 and
            ciphertext == [spawns[0].get("tool_input", {}).get("message")],
        "nativeControlReplies": controls,
        "childRecallTokens": {key: token in answer for key, token in tokens.items()},
        "completedTurnCount": sum(event.get("method") == "turn/completed" and
                                   event.get("params", {}).get("turn", {}).get("status") == "completed"
                                   for event in wire)}
    (root / "audit.json").write_text(json.dumps(audit, indent=2))
    return audit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--model", default="gpt-6-astra")
    parser.add_argument("--effort", default="ultra")
    parser.add_argument("--mode", choices=("v1", "v2"), default="v1",
                        help="Request multi_agent_v2=false (v1) or true (v2); actual protocol is observed, never assumed.")
    parser.add_argument("--history", choices=("legacy", "paginated"), default="legacy")
    parser.add_argument("--fork-turns", choices=("none", "1", "all"), default="none")
    parser.add_argument("--timeout", type=int, default=180)
    args = parser.parse_args()
    project = Path(__file__).resolve().parents[1]
    root = (args.output or project / ".cache" / ("codex-native-followup-" + uuid.uuid4().hex)).resolve()
    root.mkdir(parents=True, exist_ok=False)
    home, work, temp = [root / name for name in ("provider", "work", "tmp")]
    for path in (home, work, temp):
        path.mkdir(mode=0o700)
    env = {k: v for k, v in os.environ.items() if not k.startswith("YAAM_")}
    env.update(CODEX_HOME=str(home), TMPDIR=str(temp))
    login = Path.home() / ".codex" / "auth.json"
    if login.is_file():
        (home / "auth.json").symlink_to(login)
    (home / "config.toml").write_text(
        'cli_auth_credentials_store = "file"\n[features]\nhooks = true\nmulti_agent = true\n'
        + 'multi_agent_v2 = ' + str(args.mode == "v2").lower()
        + '\nmemories = false\nskip_host_skill_discovery = true\n[analytics]\nenabled = false\n')
    hook = root / "capture_hook.py"
    hook.write_text('import json,sys\nfrom pathlib import Path\np=json.load(sys.stdin)\n'
                    f'with Path({str(root / "hooks.jsonl")!r}).open("a") as f:\n'
                    ' f.write(json.dumps(p)+"\\n")\n')
    (home / "hooks.json").write_text(json.dumps({"hooks": {
        event: [{"matcher": "*", "hooks": [{"type": "command", "timeout": 10,
                 "command": shlex.join([sys.executable, "-I", "-B", str(hook)])}]}]
        for event in ("PreToolUse", "PostToolUse")}}))
    binary = shutil.which("codex")
    version = subprocess.check_output([binary, "--version"], env=env, cwd=work, text=True).strip()
    feature_list = subprocess.check_output([binary, "features", "list"], env=env, cwd=work, text=True)
    (root / "features.txt").write_text(feature_list)
    subprocess.run([binary, "app-server", "generate-json-schema", "--experimental", "--out", str(root / "schema")],
                   env=env, cwd=work, check=True, capture_output=True)
    stderr_file, wire_file = [(root / name).open("w") for name in ("stderr.log", "events.jsonl")]
    proc = subprocess.Popen([binary, "app-server", "--listen", "stdio://"], cwd=work, env=env,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr_file,
                            text=True, bufsize=1, start_new_session=True)
    events, responses, terminal, children, requests = queue.Queue(), {}, {}, set(), []
    observed = []
    started = time.monotonic()
    result = {"root": str(root), "version": version, "pid": proc.pid, "model": args.model,
              "effort": args.effort, "requestedMode": args.mode, "requestedHistory": args.history,
              "forkTurns": args.fork_turns}
    def read():
        for line in proc.stdout:
            wire_file.write(line)
            wire_file.flush()
            events.put(json.loads(line))
        events.put(None)
    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    serial = 0
    parent = None

    def pump_until(predicate, timeout=60):
        deadline = min(started + args.timeout, time.monotonic() + timeout)
        while not predicate():
            if time.monotonic() >= deadline:
                raise TimeoutError("No real provider completion before deadline")
            try:
                event = events.get(timeout=.1)
            except queue.Empty:
                continue
            if event is None:
                raise RuntimeError("Provider exited before completion")
            observed.append(event)
            method, params = event.get("method"), event.get("params") or {}
            if method:
                if "id" in event:
                    raise RuntimeError("Unexpected client request: " + method)
                if method == "thread/started":
                    thread = params.get("thread") or {}
                    if parent and thread.get("id") != parent:
                        children.add(thread["id"])
                if method in ("item/started", "item/completed"):
                    item = params.get("item") or {}
                    if item.get("type") == "subAgentActivity" and item.get("agentThreadId"):
                        children.add(item["agentThreadId"])
                    if item.get("type") == "collabAgentToolCall" and item.get("tool") == "spawnAgent":
                        children.update(item.get("receiverThreadIds") or [])
                if method == "turn/completed":
                    terminal[(params["threadId"], params["turn"]["id"])] = params["turn"]
            elif "id" in event:
                responses[event["id"]] = event

    def rpc(method, params=None, *, allow_error=False):
        nonlocal serial
        serial += 1
        ident = serial
        request = {"id": ident, "method": method, "params": params or {}}
        requests.append(request)
        proc.stdin.write(json.dumps(request) + "\n")
        proc.stdin.flush()
        pump_until(lambda: ident in responses)
        event = responses.pop(ident)
        if event.get("error"):
            if allow_error:
                return {"error": event["error"]}
            raise RuntimeError(method + ": " + json.dumps(event["error"]))
        return event.get("result") or {}

    def turn(thread, text):
        response = rpc("turn/start", {"threadId": thread, "input": [{"type": "text", "text": text}],
                                      "effort": args.effort})
        key = (thread, response["turn"]["id"])
        pump_until(lambda: key in terminal, timeout=90)
        value = terminal[key]
        assert value["status"] == "completed", value
        return "\n".join(item.get("text", "") for item in value.get("items", [])
                         if item.get("type") == "agentMessage" and item.get("phase") == "final_answer")

    def snapshot(thread, label):
        meta = rpc("thread/read", {"threadId": thread, "includeTurns": True})["thread"]
        pages, cursor = [], None
        while True:
            params = {"threadId": thread, "sortDirection": "asc", "itemsView": "full", "limit": 100}
            if cursor:
                params["cursor"] = cursor
            data = rpc("thread/turns/list", params, allow_error=True)
            if data.get("error"):
                pages = [{"paginationError": data["error"]}]
                break
            pages.extend(data.get("data") or [])
            cursor = data.get("nextCursor")
            if not cursor:
                break
            assert len(pages) < 1000
        value = {"thread": meta, "turns": pages}
        (root / (label + ".json")).write_text(json.dumps(value, indent=2))
        return value

    try:
        rpc("initialize", {"clientInfo": {"name": "yaam_native_followup_probe", "version": "1.0.0"},
                           "capabilities": {"experimentalApi": True}})
        proc.stdin.write(json.dumps({"method": "initialized"}) + "\n")
        proc.stdin.flush()
        sys.path.insert(0, str(project))
        from engine.codex_permissions import trust_edits
        edits = trust_edits(rpc("hooks/list", {"cwds": [str(work)]}), str(home / "hooks.json"))
        assert edits, "Hook trust proof missing"
        rpc("config/batchWrite", {"edits": edits, "filePath": str(home / "config.toml")})
        started_thread = rpc("thread/start", {"cwd": str(work), "model": args.model,
            "modelProvider": "openai", "approvalPolicy": "never", "sandbox": "danger-full-access",
            "historyMode": args.history, "experimentalRawEvents": True,
            "config": {"features.multi_agent": True, "features.multi_agent_v2": args.mode == "v2"}})
        parent = started_thread["thread"]["id"]
        result["parentId"] = parent
        result["threadStartHistory"] = started_thread["thread"]["historyMode"]
        tokens = {k: k + "_" + uuid.uuid4().hex for k in ("PARENT", "OLD", "NEW")}
        result["sentinels"] = tokens
        assignment = ("Memorizza il token " + tokens["OLD"] + ". Non usare strumenti, non leggere file, "
                      "non creare figli e non inviare messaggi. Rispondi ora con quel token esatto.")
        result["requestedAssignment"] = assignment
        prompt = ("Prova isolata delle primitive native. Token privato del padre: " + tokens["PARENT"] + ". "
                  "Crea esattamente un figlio con il tuo spawn_agent nativo e message esattamente "
                  + json.dumps(assignment, ensure_ascii=False) + ". Se disponibile usa task_name=verifica_nativa e "
                  "fork_turns=" + args.fork_turns + "; se lo schema usa fork_context imposta "
                  + ("false" if args.fork_turns == "none" else "true") + ". "
                  "Non specificare modello o effort: il figlio deve ereditare quelli del padre. "
                  "Attendi il risultato terminale del figlio con gli strumenti nativi. Non usare altri strumenti. "
                  "Se spawn_agent non è disponibile rispondi NO_NATIVE_SPAWN. Altrimenti rispondi YAAM_NATIVE_READY.")
        result["initialParentAnswer"] = turn(parent, prompt)
        assert result["initialParentAnswer"] == "YAAM_NATIVE_READY", result["initialParentAnswer"]
        assert len(children) == 1, children
        child = next(iter(children))
        result["childId"] = child
        before, parent_before = snapshot(child, "child-before"), snapshot(parent, "parent-before")
        metadata = before["thread"]
        assert metadata["model"] == args.model and metadata["reasoningEffort"] == args.effort, metadata
        assert metadata["parentThreadId"] == parent
        result["childMetadata"] = {k: metadata.get(k) for k in (
            "id", "parentThreadId", "model", "modelProvider", "reasoningEffort", "historyMode", "canAcceptDirectInput")}
        hooks = [json.loads(line) for line in (root / "hooks.jsonl").read_text().splitlines()]
        spawns = [h for h in hooks if h.get("hook_event_name") == "PreToolUse" and
                  str(h.get("tool_name", "")).endswith("spawn_agent")]
        result["spawnHooks"] = [{"tool": h.get("tool_name"), "toolInputKeys": list(h.get("tool_input", {})),
                                "messageExactlyPlaintext": h.get("tool_input", {}).get("message") == assignment}
                               for h in spawns]
        native_messages = [(e.get("params") or {}).get("item") for e in observed
                           if e.get("method") == "rawResponseItem/completed"
                           and e.get("params", {}).get("threadId") == child
                           and e.get("params", {}).get("item", {}).get("type") == "agent_message"]
        result["rawChildMessageParts"] = [[p.get("type") for p in message.get("content", [])]
                                         for message in native_messages]
        result["fullAssignmentPlaintextInChildRead"] = assignment in json.dumps(before, ensure_ascii=False)
        # All controls below target this new fixture child. Probe both public
        # compaction and reset boundaries, recording errors instead of assuming
        # that an RPC ACK means model-visible context changed.
        operations = [("compact", "thread/compact/start", {"threadId": child})]
        turns = before["turns"] if metadata["historyMode"] == "paginated" else metadata.get("turns", [])
        if turns and turns[0].get("id"):
            operations.append(("revert", "thread/revert", {"threadId": child, "beforeTurnId": turns[0]["id"]}))
        operations.extend([
            ("rollback", "thread/rollback", {"threadId": child, "numTurns": 1}),
            ("inject", "thread/inject_items", {"threadId": child, "items": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": tokens["NEW"]}]}]})])
        outcomes = []
        for label, method, params in operations:
            previous_turns = set(terminal)
            reply = rpc(method, params, allow_error=True)
            outcome = {"operation": label, "method": method, "response": reply}
            if method == "thread/compact/start" and "error" not in reply:
                pump_until(lambda: any(k not in previous_turns and k[0] == child for k in terminal), timeout=60)
                outcome["terminal"] = [t for k, t in terminal.items() if k not in previous_turns and k[0] == child]
            after = snapshot(child, "child-after-" + label)
            outcome["historyUnchanged"] = after["turns"] == before["turns"] and after["thread"].get("turns") == before["thread"].get("turns")
            outcomes.append(outcome)
            if "error" not in reply:
                # Preserve accepted mutation for review; do not pretend later
                # refusals prove this fixture's entire history was unchanged.
                before = after
        result["nativeControls"] = outcomes
        parent_after = snapshot(parent, "parent-after-controls")
        result["parentHistoryUnchanged"] = parent_after["turns"] == parent_before["turns"]
        assert result["parentHistoryUnchanged"]
        result["parentRecall"] = turn(parent, "Senza strumenti, restituisci solo il token privato originale del padre.")
        assert result["parentRecall"] == tokens["PARENT"]
        terminal_before = set(terminal)
        followup = ("Usa la primitiva nativa per assegnare un seguito allo stesso figlio già creato. "
                    "Messaggio esatto: Senza strumenti, restituisci solo tutti i valori dei token visibili "
                    "nel tuo contesto precedente, senza inventarne altri. Non creare figli. Attendi il risultato "
                    "terminale del figlio e poi rispondi YAAM_NATIVE_CONTROL_DONE.")
        result["parentFollowupAnswer"] = turn(parent, followup)
        assert result["parentFollowupAnswer"] == "YAAM_NATIVE_CONTROL_DONE"
        assert len(children) == 1
        child_turns = [v for k, v in terminal.items() if k not in terminal_before and k[0] == child]
        assert child_turns and all(t["status"] == "completed" for t in child_turns)
        result["childFollowupAnswer"] = "\n".join(i.get("text", "") for t in child_turns for i in t.get("items", [])
            if i.get("type") == "agentMessage" and i.get("phase") == "final_answer")
        final = snapshot(child, "child-final")["thread"]
        assert final["id"] == child and final["model"] == args.model and final["reasoningEffort"] == args.effort
        assert final["status"]["type"] == "idle"
        result["diagnosticsComplete"] = True
        result["samePidAndChild"] = proc.poll() is None and proc.pid == result["pid"]
    except Exception as error:
        result["error"] = type(error).__name__ + ": " + str(error)
    finally:
        (root / "requests.json").write_text(json.dumps(requests, indent=2))
        proc.stdin.close()
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            result["forcedShutdown"] = True
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=5)
        reader.join(timeout=2)
        wire_file.close()
        stderr_file.close()
        result.update(returncode=proc.returncode, durationSeconds=round(time.monotonic() - started, 2))
        (root / "result.json").write_text(json.dumps(result, indent=2))
        if result.get("diagnosticsComplete"):
            audit_recording(root)
        print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0 if result.get("diagnosticsComplete") and not result.get("forcedShutdown") and result["returncode"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
