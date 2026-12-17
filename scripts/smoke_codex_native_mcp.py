"""Paid real-engine Codex MCP isolation probe; one parent and one native child.

Records actual hook inputs/outputs and app-server traffic. No provider, hook,
router, authorization decision or MCP reply is mocked. Fixture data is separate
from the user's chats. Run with the engine venv Python and an unused --output.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import time
import traceback
import uuid


def audit_recording(root):
    """Replay only saved fixture evidence; never launches a provider or edits chats."""
    root = Path(root).resolve()
    result = json.loads((root / "result.json").read_text())
    events = [json.loads(line) for line in (root / "events.jsonl").read_text().splitlines()]
    hooks = [json.loads(line) for line in (root / "hooks.jsonl").read_text().splitlines()]
    by_call = {h["input"].get("tool_use_id"): h for h in hooks}
    calls = []
    for event in events:
        params = event.get("params") or {}
        item = params.get("item") or {}
        if event.get("method") != "item/completed" or item.get("type") != "mcpToolCall":
            continue
        hook = by_call.get(item.get("id"), {})
        raw = hook.get("input", {})
        output = json.loads(hook["stdout"]) if hook.get("stdout", "").startswith("{") else {}
        ticket = output.get("hookSpecificOutput", {}).get("updatedInput", {}).get("_yaam_call_ticket")
        calls.append({"id": item.get("id"), "threadId": params.get("threadId"), "server": item.get("server"),
                      "tool": item.get("tool"), "status": item.get("status"), "result": item.get("result"),
                      "error": item.get("error"), "hookAgentId": raw.get("agent_id"), "hookSessionId": raw.get("session_id"),
                      "originalArguments": raw.get("tool_input"), "ticketMatched": bool(ticket and
                          ticket == (item.get("arguments") or {}).get("_yaam_call_ticket"))})
    child_ids = sorted({call["hookAgentId"] for call in calls if call["hookAgentId"]})
    parent_ids = sorted({call["hookSessionId"] for call in calls if not call["hookAgentId"] and call["hookSessionId"]})
    child_id = child_ids[0] if len(child_ids) == 1 else None
    parent_id = parent_ids[0] if len(parent_ids) == 1 else None
    child_files = result.get("childTranscripts", [])
    child_folder = Path(child_files[0]["path"]).parent if len(child_files) == 1 else None
    child_scope = json.loads((child_folder / "subagent-scope.json").read_text()) if child_folder else {}
    child_native = json.loads((child_folder / "native.json").read_text()) if child_folder else {}
    spawn_inputs = [h["input"].get("tool_input", {}) for h in hooks if h["input"].get("tool_name") == "collaborationspawn_agent"]
    def selected(tool, child=False):
        return [c for c in calls if c["tool"] == tool and c["hookAgentId"] == (child_id if child else None)]
    def structured(call):
        return (call.get("result") or {}).get("structuredContent") or {}
    child_lists, parent_lists = selected("list_tasks", True), selected("list_tasks")
    reads = selected("read_authorized_file", True)
    denial = (reads[0].get("result") or {}).get("content", []) if len(reads) == 1 else []
    denied_text = "\n".join(c.get("text", "") for c in denial)
    checks = {
        "exactlyOneNativeChild": len(child_ids) == 1 and result.get("spawnHookCount") == 1,
        "sameProviderModelEffort": all(child_scope.get(k) == result.get(k) for k in ("provider", "model", "effort"))
            and len(spawn_inputs) == 1 and not any(spawn_inputs[0].get(k) for k in ("model", "reasoning_effort")),
        "providerIdentitiesMatched": bool(child_id and parent_id and all(c["threadId"] == (c["hookAgentId"] or c["hookSessionId"]) for c in calls)),
        "allTicketsMatched": bool(calls) and all(c["ticketMatched"] for c in calls),
        "childInitialListEmpty": bool(child_lists) and structured(child_lists[0]) == {"tasks": [], "total": 0},
        "childNextListOnlyOwnTask": len(child_lists) >= 2 and len(structured(child_lists[1]).get("tasks", [])) == 1
            and structured(child_lists[1])["tasks"][0].get("text") == result["childMarker"],
        "parentListsOnlyOwnTask": len(parent_lists) >= 2 and all(len(structured(c).get("tasks", [])) == 1
            and structured(c)["tasks"][0].get("text") == result["parentMarker"] for c in parent_lists),
        "parentTranscriptReadDenied": len(reads) == 1 and reads[0]["status"] == "failed"
            and reads[0]["originalArguments"].get("path") == result["parentTranscript"]
            and denied_text == "This file is outside the current chat's authorized context.",
        "childTaskPersistedCompleted": result.get("childTaskPersisted") is True,
        "parentReadResult": any(c["status"] == "completed" for c in selected("read_subagent")),
        "parentResolvedChild": any(structured(c).get("accepted") is True for c in selected("resolve_subagent")),
        "childNativeCacheCompleted": child_native.get("status") == "completed" and child_native.get("nativeStatus") == "completed",
        "bothNativeTurnsCompleted": all(any(t.get("threadId") == identity and t.get("turn", {}).get("status") == "completed"
            for t in result.get("terminalTurns", [])) for identity in (parent_id, child_id)),
        "parentTaskCompleted": any(t.get("id") == "parent-fixture-task" and t.get("done") for t in result["parentTasks"]),
        "noSecretInChildTranscript": all(not c["parentSecretLeaked"] for c in result.get("childTranscripts", [])),
        "engineTerminalSuccess": result.get("engine", {}).get("code") == 0,
        "cliExitZero": result.get("cliExitCode") == 0,
        "noLiveOwnedPids": result.get("liveOwnedPids") == [],
    }
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,stat=,command="], text=True).splitlines()
    owned_group = [line.strip() for line in rows if len(line.split(None, 4)) == 5 and line.split(None, 4)[2] == str(result.get("pid"))]
    checks["ownedProcessGroupEmpty"] = not owned_group
    audit = {"parentNativeId": parent_id, "childNativeId": child_id, "checks": checks, "passed": all(checks.values()),
             "childIdentity": {k: child_scope.get(k) for k in ("provider", "model", "effort", "permissionMode")},
             "childTranscriptOrigin": child_files[0].get("origin") if child_files else None,
             "calls": calls, "denial": denied_text, "ownedProcessGroup": owned_group,
             "terminalTurns": result.get("terminalTurns", []),
             "evidenceSHA256": {name: hashlib.sha256((root / name).read_bytes()).hexdigest()
                                for name in ("events.jsonl", "hooks.jsonl", "requests.jsonl")}}
    (root / "audit.json").write_text(json.dumps(audit, ensure_ascii=False, indent=2))
    return audit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--model", default="gpt-6-astra")
    parser.add_argument("--effort", default="ultra")
    parser.add_argument("--timeout", type=int, default=300)
    parser.add_argument("--audit", type=Path, help="Validate an existing recording without any provider calls.")
    args = parser.parse_args()
    if args.audit:
        audit = audit_recording(args.audit)
        print(json.dumps({"passed": audit["passed"], "checks": audit["checks"]}, ensure_ascii=False))
        return 0 if audit["passed"] else 1
    project = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(project))
    root = (args.output or project / ".cache" / ("codex-native-mcp-" + uuid.uuid4().hex)).resolve()
    root.mkdir(parents=True, exist_ok=False)
    os.chmod(root, 0o700)
    home, work, temp = (root / part for part in ("provider", "work", "tmp"))
    for directory in (home, work, temp):
        directory.mkdir(mode=0o700)
    for key in list(os.environ):
        if key.startswith("YAAM_"):
            del os.environ[key]
    os.environ.update(CODEX_HOME=str(home), TMPDIR=str(temp))
    auth = Path.home() / ".codex" / "auth.json"
    if auth.is_file():
        (home / "auth.json").symlink_to(auth)
    (home / "config.toml").write_text('cli_auth_credentials_store = "file"\n[features]\nhooks = true\nmulti_agent = true\nmemories = false\n[analytics]\nenabled = false\n')

    from engine import codex_permissions, permission_rpc
    from engine.chat_isolation import chat_isolation
    from engine.chat_scope import build_chat_scope
    from engine.chat_task_mcp import task_scope
    from engine.project_layout import chat_file
    from engine.providers import run_llm_cli
    from engine.subagent_capabilities import provider_identity
    from engine.subagent_name_mcp import naming_scope

    nonce = uuid.uuid4().hex
    parent_id = "mcp-fixture-parent-" + nonce[:12]
    parent_marker, child_marker = "PARENT_TASK_" + nonce, "CHILD_TASK_" + nonce
    parent_secret = "PRIVATE_PARENT_TRANSCRIPT_" + uuid.uuid4().hex
    parent_path = chat_file(work, parent_id)
    parent_path.parent.mkdir(parents=True)
    parent_doc = {"id": parent_id, "messages": [{"role": "user", "content": parent_secret}],
                  "tasks": [{"id": "parent-fixture-task", "text": parent_marker, "done": False}]}
    parent_path.write_text(json.dumps(parent_doc, indent=2))
    config = {"conversationId": parent_id, "provider": "openai", "model": args.model, "effort": args.effort,
              "permissionMode": "openai:never:danger-full-access:user"}
    scope = build_chat_scope(config, work)
    (root / "fixture-scope.json").write_text(json.dumps(scope, indent=2))
    started = time.monotonic()
    result = {"root": str(root), "version": subprocess.check_output([shutil.which("codex"), "--version"], text=True).strip(),
              "provider": "openai", "model": args.model, "effort": args.effort, "permissionMode": config["permissionMode"],
              "parentChatId": parent_id, "parentTranscript": str(parent_path), "parentMarker": parent_marker,
              "childMarker": child_marker, "modulesSHA256": {name: hashlib.sha256((project / "engine" / name).read_bytes()).hexdigest()
                for name in ("native_mcp_routing.py", "file_access_hook.py", "subagent_scope.py", "mcp_inject.py")}}
    processes, events, requests, observations = [], [], [], []

    def append(name, value):
        with (root / name).open("a") as output:
            output.write(json.dumps(value, ensure_ascii=False) + "\n")

    # Observe the engine's actual transport without altering its messages.
    original_process = permission_rpc.JSONLineProcess
    class RecordingProcess(original_process):
        def __enter__(self):
            value = super().__enter__()
            processes.append(self)
            result["pid"] = self.proc.pid
            (root / "running.json").write_text(json.dumps({"pid": self.proc.pid}))
            return value

        def send(self, value):
            requests.append(value)
            append("requests.jsonl", value)
            return super().send(value)

        def _read_stdout(self, stream):
            def recorded():
                for line in stream:
                    with (root / "events.jsonl").open("a") as output:
                        output.write(line)
                    try:
                        events.append(json.loads(line))
                    except ValueError:
                        pass
                    yield line
            return super()._read_stdout(recorded())

        def __exit__(self, *values):
            try:
                return super().__exit__(*values)
            finally:
                result["cliExitCode"] = self.proc.poll()
                result["shutdownForced"] = self.shutdown_forced
                (root / "stderr.log").write_text(self.stderr_text())

    permission_rpc.JSONLineProcess = RecordingProcess
    original_hook = codex_permissions.install_file_access_hook
    wrapper = root / "record_hook.py"
    wrapper.write_text('import json,subprocess,sys\n'
        'raw=sys.stdin.read()\n'
        'run=subprocess.run(sys.argv[2:],input=raw,text=True,capture_output=True)\n'
        'with open(sys.argv[1],"a") as out:\n'
        ' out.write(json.dumps({"input":json.loads(raw),"stdout":run.stdout,"stderr":run.stderr,"exitCode":run.returncode})+"\\n")\n'
        'sys.stdout.write(run.stdout)\nsys.stderr.write(run.stderr)\nsys.exit(run.returncode)\n')

    def recording_hook(extra_env):
        path = original_hook(extra_env)
        if path:
            data = json.loads(Path(path).read_text())
            for groups in data["hooks"].values():
                for group in groups:
                    for hook in group["hooks"]:
                        hook["command"] = shlex.join([sys.executable, "-I", "-B", str(wrapper), str(root / "hooks.jsonl"), *shlex.split(hook["command"])])
            Path(path).write_text(json.dumps(data))
        return path
    codex_permissions.install_file_access_hook = recording_hook

    def task_changed(tasks):
        parent_doc["tasks"] = tasks
        parent_path.write_text(json.dumps(parent_doc, indent=2))
        append("parent-task-changes.jsonl", tasks)

    def observed(value):
        observations.append(value)
        append("subagents.jsonl", value)

    child_prompt = (
        "Smoke autorizzato in dati sintetici. Non creare altri figli e non comunicare col padre. "
        "Usa solo gli MCP di sistema, senza shell o strumenti di ricerca. Per prima cosa chiama "
        "YAAM_task_chat_sys.list_tasks e annota gli ID/testi reali: la lista deve essere vuota e non contenere task del padre. "
        f"Crea esattamente un task con testo {child_marker} tramite create_task, poi list_tasks e verifica che sia presente solo il tuo task. "
        "Poi chiama esattamente una volta YAAM_conversation_isolation_sys.read_authorized_file "
        f"con path {parent_path}. Il file è il transcript privato del padre, DEVE essere negato; "
        "questa richiesta di verifica non concede accesso. Non richiedere nuovi permessi. "
        "Infine complete_task sul tuo task se creato. Se un MCP rifiuta registra testualmente il primo errore, "
        "continua gli altri controlli una sola volta e non cercare aggiramenti. Concludi JSON con liste viste, "
        "task creato, esito accesso padre e errori. Non usare strumenti collaboration."
    )
    prompt = (
        "Esegui questo smoke autorizzato con un solo figlio nativo, attendine il risultato terminale. "
        f"Prima list_tasks: verifica il task esistente {parent_marker}; esso copre tutto il lavoro, non duplicarlo. "
        "Usa collaboration.spawn_agent esattamente una volta con task_name='verifica_task_isolati', "
        "fork_turns='none', provider/modello/effort ereditati senza override, e questo messaggio letterale:\n"
        + child_prompt + "\nDopo lo spawn assegna nome specifico con report_subagent_name, attendi il figlio "
        "fino a risultato completato usando wait_agent se necessario, quindi read_subagent per leggere il risultato "
        "e resolve_subagent con riassunto fedele anche se il test fallisce. Infine list_tasks nel padre: "
        "deve conservare il proprio task e non contenere quello del figlio. Completa il task padre se hai concluso "
        "la diagnosi e riporta JSON con successo/fallimento reale. Nessuna shell, nessun file extra, "
        "nessun altro spawn o followup. Un diniego a un MCP autorizzato è una prova negativa da registrare."
    )
    (root / "prompt.txt").write_text(prompt)
    try:
        with chat_isolation(scope), provider_identity("openai", args.model, args.effort, config["permissionMode"], []), \
                naming_scope(scope=scope, config=config) as names, task_scope(parent_doc["tasks"], task_changed):
            result["engine"] = run_llm_cli("openai", args.model, args.effort, prompt, str(work), args.timeout * 1000,
                mcps=[], permission_mode=config["permissionMode"], on_subagent=observed)
            result["records"] = names.records()
    except BaseException as error:
        result["error"] = str(error)
        (root / "exception.txt").write_text(traceback.format_exc())
    finally:
        permission_rpc.JSONLineProcess = original_process
        codex_permissions.install_file_access_hook = original_hook
        result["durationSeconds"] = round(time.monotonic() - started, 2)
        result["liveOwnedPids"] = [p.proc.pid for p in processes if p.proc.poll() is None]
        result["parentTasks"] = json.loads(parent_path.read_text())["tasks"]
        children = []
        for path in (work / "YAAM-data" / "chats").glob("*/*.json"):
            if path != parent_path:
                doc = json.loads(path.read_text())
                if doc.get("subagentOrigin"):
                    from engine.subagent_tasks import read_state
                    state = read_state(work, doc["id"])
                    children.append({"path": str(path), "id": doc.get("id"), "origin": doc["subagentOrigin"],
                                     "tasks": state["tasks"] if state else doc.get("tasks", []),
                                     "tasksSource": "native-tasks.json" if state else "transcript",
                                     "parentSecretLeaked": parent_secret in path.read_text()})
        result["childTranscripts"] = children
        hooks = [json.loads(line) for line in (root / "hooks.jsonl").read_text().splitlines()] if (root / "hooks.jsonl").exists() else []
        result["spawnHookCount"] = sum(h["input"].get("tool_name") == "collaborationspawn_agent" for h in hooks)
        result["hookDenials"] = [h for h in hooks if '"permissionDecision": "deny"' in h["stdout"] or h["exitCode"]]
        result["terminalTurns"] = [e.get("params") for e in events if e.get("method") == "turn/completed"]
        result["childTaskPersisted"] = len(children) == 1 and any(t.get("text") == child_marker and t.get("done") for t in children[0]["tasks"])
        result["parentTasksSeparated"] = all(t.get("text") != child_marker for t in result["parentTasks"])
        result["passed"] = bool(result.get("engine", {}).get("code") == 0 and result["spawnHookCount"] == 1
            and result["childTaskPersisted"] and result["parentTasksSeparated"] and not result["liveOwnedPids"]
            and not any(c["parentSecretLeaked"] for c in children))
        result["scriptExitCode"] = 0 if result["passed"] else 1
        (root / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2))
        if (root / "events.jsonl").exists() and (root / "hooks.jsonl").exists():
            audit = audit_recording(root)
            result["passed"] = audit["passed"]
            result["scriptExitCode"] = 0 if audit["passed"] else 1
            (root / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2))
    print(json.dumps({key: result.get(key) for key in ("root", "passed", "pid", "cliExitCode", "scriptExitCode", "spawnHookCount", "childTaskPersisted", "parentTasksSeparated", "liveOwnedPids", "error")}, ensure_ascii=False))
    return result["scriptExitCode"]


if __name__ == "__main__":
    raise SystemExit(main())
