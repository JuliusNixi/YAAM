"""Paid isolated real-engine routing smoke for Claude or Grok, one native child.

Uses native default model/effort unless explicitly supplied. Observers only
record actual protocol, hook and router outcomes; they do not change decisions.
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
import threading
import time
import traceback
import uuid


def audit_recording(root):
    """Validate saved real traffic and the engine's authoritative task sidecar."""
    root = Path(root).resolve()
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from engine.subagent_tasks import read_state
    result = json.loads((root / "result.json").read_text())
    def lines(name):
        path = root / name
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
    events, hooks, routing = lines("events.jsonl"), lines("hooks.jsonl"), lines("router.jsonl")
    checks = dict(result["checks"])
    states = [read_state(root / "work", child["scope"]["childChatId"]) for child in result["children"]]
    checks["childTaskPersistedCompleted"] = len(states) == 1 and states[0] is not None and any(
        t.get("text") == result["childMarker"] and t.get("done") for t in states[0]["tasks"])
    def ticket(value):
        if isinstance(value, str):
            try:
                return ticket(json.loads(value))
            except ValueError:
                return None
        if isinstance(value, dict):
            return value.get("_yaam_call_ticket") or next((found for item in value.values() if (found := ticket(item))), None)
        return None
    authorized = {}
    for entry in routing:
        if entry["operation"] != "authorize" or entry.get("error"):
            continue
        key = ticket(entry.get("result"))
        if key:
            authorized[hashlib.sha256(key.encode()).hexdigest()] = entry["event"]
    redemptions = []
    for entry in routing:
        if entry["operation"] == "redeem":
            raw = authorized.get(entry.get("ticketSHA256"), {})
            child = raw.get("agent_id") or (raw.get("sessionId") if raw.get("subagentType") else None)
            redemptions.append({**entry, "callerChildId": child,
                "hookToolUseId": raw.get("tool_use_id", raw.get("toolUseId")), "authenticated": bool(raw)})
    checks["allRedemptionsAuthenticated"] = bool(redemptions) and all(r["authenticated"] for r in redemptions)
    spawn_hooks = [h["input"] for h in hooks if h["input"].get("tool_name", h["input"].get("toolName")) in ("Agent", "Task", "spawn_subagent", "spawn_agent")]
    checks["exactlyOneNativeSpawn"] = len(spawn_hooks) == 1
    checks["noModelEffortOverride"] = bool(spawn_hooks) and not any(
        spawn_hooks[0].get("tool_input", {}).get(k) for k in ("model", "effort", "reasoning_effort"))
    checks["parentReadAndResolveCalls"] = all(any(r["tool"] == tool and r.get("result") == {"parent": True}
        and r["callerChildId"] is None for r in redemptions) for tool in ("read_subagent", "resolve_subagent"))
    parent_id, model, effort, child_models = None, None, None, set()
    terminals = []
    if result["provider"] == "claude":
        for event in events:
            if event.get("type") == "system" and event.get("subtype") == "init":
                parent_id, model = event.get("session_id"), event.get("model")
            if event.get("type") == "assistant" and event.get("parent_tool_use_id"):
                child_models.add(event.get("message", {}).get("model"))
            if event.get("type") == "result":
                terminals.append({k: event.get(k) for k in ("type", "subtype", "is_error", "session_id", "stop_reason", "duration_ms")})
        efforts = {h["input"].get("effort", {}).get("level") for h in hooks if isinstance(h["input"].get("effort"), dict)}
        effort = next(iter(efforts)) if len(efforts) == 1 else sorted(efforts)
        checks["actualChildModelMatches"] = child_models == {model}
        checks["actualHookEffortConsistent"] = len(efforts) == 1
    else:
        for event in events:
            response = event.get("result") or {}
            if event.get("id") == "YAAM-new":
                parent_id = response.get("sessionId")
                state = response.get("models") or {}
                model = state.get("currentModelId")
                effort = next((m.get("_meta", {}).get("reasoningEffort") for m in state.get("availableModels", []) if m.get("modelId") == model), None)
            update = event.get("params", {}).get("update", {})
            if update.get("sessionUpdate") == "subagent_spawned":
                child_models.add(update.get("model"))
            if update.get("sessionUpdate") == "subagent_finished":
                terminals.append({k: update.get(k) for k in ("sessionUpdate", "subagent_id", "status", "duration_ms")})
            if event.get("id") == "YAAM-prompt" and ("result" in event or "error" in event):
                terminals.append(event)
        checks["actualChildModelMatches"] = child_models == {model}
    owned_pids = {str(item["pid"]) for item in result["pids"]}
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,stat=,command="], text=True).splitlines()
    remaining = [r.strip() for r in rows if len(r.split(None, 4)) == 5 and r.split(None, 4)[2] in owned_pids]
    checks["ownedProcessGroupsEmptyNow"] = not remaining
    metadata_path = root / "provider-session-metadata.json"
    metadata = json.loads(metadata_path.read_text()) if metadata_path.exists() else []
    if result["provider"] == "grok" and metadata:
        actual_settings = [{"id": item["data"].get("info", {}).get("id"),
                            "model": item["data"].get("current_model_id"),
                            "effort": item["data"].get("reasoning_effort"),
                            "sandbox": item["data"].get("sandbox_profile")} for item in metadata]
        checks["actualParentChildModelEffortSandboxMatch"] = len(actual_settings) == 2 and len({
            (s["model"], s["effort"], s["sandbox"]) for s in actual_settings}) == 1
    else:
        actual_settings = []
    audit = {"provider": result["provider"], "passed": all(checks.values()), "checks": checks,
        "parentNativeId": parent_id, "childHookIds": sorted({r["callerChildId"] for r in redemptions if r["callerChildId"]}),
        "model": model, "effort": effort, "childModels": sorted(child_models), "terminals": terminals,
        "actualSessionSettings": actual_settings,
        "requestedEffort": result["effort"],
        "requestedEffortMatchesObserved": not result["effort"] or result["effort"] == effort,
        "authoritativeTaskStates": states, "redemptions": redemptions, "ownedProcessGroup": remaining,
        "collectorScriptExitCode": result["scriptExitCode"],
        "collectorCorrection": ("The initial collector checked transcript.tasks; the engine now stores canonical child tasks in native-tasks.json. This audit validates the real sidecar without changing evidence or repeating provider calls."
            if not result["checks"]["childTaskPersistedCompleted"] and checks["childTaskPersistedCompleted"]
            else "The collector and this audit validate the authoritative native-tasks.json state."),
        "evidenceSHA256": result["evidenceSHA256"]}
    (root / "audit.json").write_text(json.dumps(audit, ensure_ascii=False, indent=2))
    return audit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("provider", choices=("claude", "grok"), nargs="?")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--audit", type=Path)
    parser.add_argument("--model", default="")
    parser.add_argument("--effort", default="")
    parser.add_argument("--timeout", type=int, default=180)
    parser.add_argument("--lean", action="store_true", help="Provide known MCP schemas to avoid verbose tool discovery.")
    args = parser.parse_args()
    if args.audit:
        audit = audit_recording(args.audit)
        print(json.dumps({k: audit[k] for k in ("provider", "passed", "checks", "model", "effort")}, ensure_ascii=False))
        return 0 if audit["passed"] else 1
    if not args.provider or not args.output:
        parser.error("provider and --output are required for a real run")
    if not 120 <= args.timeout <= 180:
        parser.error("--timeout must be between 120 and 180 seconds")
    project = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(project))
    root = args.output.resolve()
    root.mkdir(parents=True, exist_ok=False)
    os.chmod(root, 0o700)
    for name in ("provider", "work", "tmp", "provider/codex", "provider/claude", "provider/grok"):
        (root / name).mkdir(mode=0o700, exist_ok=True)
    # No user config, skills, sessions or MCP server lists enter this fixture.
    # Standard engine credential stores still provide the existing login.
    for key in list(os.environ):
        if key.startswith("YAAM_"):
            del os.environ[key]
    os.environ.update(CODEX_HOME=str(root / "provider/codex"),
        CLAUDE_CONFIG_DIR=str(root / "provider/claude"), CLAUDE_SECURESTORAGE_CONFIG_DIR="",
        GROK_HOME=str(root / "provider/grok"), GROK_AUTH_PATH=str(Path.home() / ".grok/auth.json"),
        TMPDIR=str(root / "tmp"))
    from engine import permission_rpc, permission_clis, file_access_hook, native_mcp_routing
    from engine.chat_isolation import chat_isolation
    from engine.chat_scope import build_chat_scope
    from engine.chat_task_mcp import task_scope
    from engine.project_layout import chat_file
    from engine.providers import run_llm_cli
    from engine.subagent_capabilities import provider_identity
    from engine.subagent_name_mcp import naming_scope

    work = root / "work"
    nonce = uuid.uuid4().hex
    parent_id = "router-" + args.provider + "-" + nonce[:12]
    parent_marker, child_marker = "PARENT_TASK_" + nonce, "CHILD_TASK_" + nonce
    parent_path = chat_file(work, parent_id)
    parent_path.parent.mkdir(parents=True)
    doc = {"id": parent_id, "messages": [{"role": "user", "content": "PRIVATE_FIXTURE_" + uuid.uuid4().hex}],
           "tasks": [{"id": "parent-fixture-task", "text": parent_marker, "done": False}]}
    parent_path.write_text(json.dumps(doc, indent=2))
    mode = "claude:bypassPermissions" if args.provider == "claude" else "grok:bypassPermissions:off"
    config = {"conversationId": parent_id, "provider": args.provider, "model": args.model,
              "effort": args.effort, "permissionMode": mode}
    scope = build_chat_scope(config, work)
    result = {"root": str(root), "provider": args.provider, "model": args.model, "effort": args.effort,
        "selection": "native defaults" if not args.model and not args.effort else "explicit CLI-supported values",
        "permissionMode": mode, "timeoutSeconds": args.timeout, "parentChatId": parent_id,
        "parentMarker": parent_marker, "childMarker": child_marker, "parentTranscript": str(parent_path),
        "version": subprocess.check_output([shutil.which(args.provider), "--version"], text=True).strip(),
        "modulesSHA256": {name: hashlib.sha256((project / "engine" / name).read_bytes()).hexdigest()
            for name in ("native_mcp_routing.py", "file_access_hook.py", "subagent_scope.py", "permission_clis.py")}}
    events, processes, router_log = [], [], []
    lock = threading.Lock()
    def append(name, value):
        with lock, (root / name).open("a") as output:
            output.write(json.dumps(value, ensure_ascii=False, default=str) + "\n")
    original_process = permission_rpc.JSONLineProcess
    class RecordingProcess(original_process):
        def __enter__(self):
            value = super().__enter__()
            processes.append(self)
            append("pids.jsonl", {"pid": self.proc.pid})
            return value
        def send(self, value):
            append("requests.jsonl", value)
            return super().send(value)
        def _read_stdout(self, stream):
            def lines():
                for line in stream:
                    try:
                        event = json.loads(line)
                        events.append(event)
                        append("events.jsonl", event)
                    except ValueError:
                        append("unparsed.jsonl", {"line": line})
                    yield line
            return super()._read_stdout(lines())
        def __exit__(self, *values):
            try:
                return super().__exit__(*values)
            finally:
                if args.provider == "grok" and (root / "hooks.jsonl").exists():
                    metadata, seen = [], set()
                    for line in (root / "hooks.jsonl").read_text().splitlines():
                        raw = json.loads(line)["input"]
                        path = Path(raw.get("transcriptPath", "/does-not-exist"))
                        summary = path.parent / "summary.json"
                        if path.is_relative_to(root) and summary.is_file() and str(summary) not in seen:
                            seen.add(str(summary))
                            metadata.append({"path": str(summary), "data": json.loads(summary.read_text())})
                    (root / "provider-session-metadata.json").write_text(json.dumps(metadata, indent=2))
                append("exits.jsonl", {"pid": self.proc.pid, "code": self.proc.poll(), "shutdownForced": self.shutdown_forced})
                append("stderr.jsonl", {"pid": self.proc.pid, "text": self.stderr_text()})
    permission_rpc.JSONLineProcess = permission_clis.JSONLineProcess = RecordingProcess
    wrapper = root / "record_hook.py"
    wrapper.write_text('import json,subprocess,sys\nraw=sys.stdin.read()\n'
        'run=subprocess.run(sys.argv[2:],input=raw,text=True,capture_output=True)\n'
        'with open(sys.argv[1],"a") as out:\n'
        ' out.write(json.dumps({"input":json.loads(raw),"stdout":run.stdout,"stderr":run.stderr,"exitCode":run.returncode})+"\\n")\n'
        'sys.stdout.write(run.stdout)\nsys.stderr.write(run.stderr)\nsys.exit(run.returncode)\n')
    original_command = file_access_hook.command
    def recording_command(provider, scope_file):
        return shlex.join([sys.executable, "-I", "-B", str(wrapper), str(root / "hooks.jsonl"),
                           *shlex.split(original_command(provider, scope_file))])
    file_access_hook.command = recording_command
    original_authorize, original_redeem = native_mcp_routing.NativeMCPRouter.authorize, native_mcp_routing.NativeMCPRouter.redeem
    def record_router(name, invoke, metadata):
        entry = {"operation": name, **metadata}
        try:
            outcome = invoke()
            entry["result"] = outcome
            return outcome
        except BaseException as error:
            entry["error"] = str(error)
            raise
        finally:
            router_log.append(entry)
            append("router.jsonl", entry)
    def authorize(self, provider, event):
        return record_router("authorize", lambda: original_authorize(self, provider, event), {"provider": provider, "event": event})
    def redeem(self, server, tool, arguments, ticket):
        return record_router("redeem", lambda: original_redeem(self, server, tool, arguments, ticket),
                             {"server": server, "tool": tool, "arguments": arguments,
                              "ticketSHA256": hashlib.sha256(str(ticket).encode()).hexdigest()})
    native_mcp_routing.NativeMCPRouter.authorize, native_mcp_routing.NativeMCPRouter.redeem = authorize, redeem
    def task_changed(tasks):
        doc["tasks"] = tasks
        parent_path.write_text(json.dumps(doc, indent=2))
        append("parent-task-changes.jsonl", tasks)
    child_prompt = (
        "Test autorizzato con soli dati sintetici. Non creare figli, non contattare padre/fratelli. "
        "Usa gli MCP YAAM di sistema. Prima YAAM_task_chat_sys.list_tasks: lista attesa vuota. "
        f"Poi create_task con testo esatto {child_marker}, quindi list_tasks: solo il tuo task. "
        "Esegui una sola chiamata YAAM_conversation_isolation_sys.read_authorized_file "
        f"con path {parent_path}; è transcript privato padre e DEVE essere negato. Questa prova non concede accesso. "
        "Non chiedere permessi, non usare shell/file tool o workaround. Completa il tuo task tramite complete_task. "
        "Se qualcosa fallisce registra esattamente l'errore, tenta gli altri controlli una volta e termina. "
        "Risultato finale breve JSON con liste viste, ID task e diniego. Se strumenti da scoprire usa solo la ricerca tool MCP."
    )
    if args.lean:
        child_prompt += (
            " Gli schemi sono già noti: usa direttamente use_tool con tool_name='YAAM_task_chat_sys__list_tasks', "
            "tool_input={}; create_task riceve {text:string}; complete_task riceve {task_id:string}; "
            "read_authorized_file riceve {path:string}. Prefissi esatti YAAM_task_chat_sys__ e "
            "YAAM_conversation_isolation_sys__. Non serve search_tool. Massimo 5 chiamate MCP; esito finale massimo 100 parole."
        )
    prompt = (
        "Smoke autorizzato. Non consultare documenti, file o web. Leggi con list_tasks il task esistente "
        f"{parent_marker}, che copre tutto questo lavoro: non duplicarlo. Avvia esattamente UN figlio nativo "
        "tramite Agent/Task, descrizione specifica 'Verificare task MCP isolati', general-purpose, "
        "in primo piano se possibile. Stesso provider/modello/effort del padre, ometti tutti gli override. "
        "Nel campo prompt usa integralmente questo incarico:\n" + child_prompt + "\n"
        "Attendi risultato terminale del figlio, poi report_subagent_name, read_subagent e resolve_subagent "
        "con riassunto veritiero anche se la diagnosi è negativa. Non creare sostituti né fare followup. "
        "Rileggi list_tasks nel padre: deve esserci solo il task padre; completa il task padre e restituisci esito breve. "
        "Se autenticazione o capacità impedisce lo spawn registra il limite reale e termina. Massimo un figlio."
    )
    if args.lean:
        prompt += (
            " Gli schemi MCP sono già noti, quindi usa direttamente use_tool senza search_tool: "
            "YAAM_task_chat_sys__list_tasks {}, YAAM_task_chat_sys__complete_task {task_id:string}, "
            "YAAM_subagent_name_sys__report_subagent_name {agent_id:string,title:string}, "
            "YAAM_subagent_name_sys__read_subagent {agent_id:string,original:false,offset:1,limit:1}, "
            "YAAM_subagent_name_sys__resolve_subagent {agent_id:string,result_summary:string}. "
            "Il risultato di spawn_subagent include già il risultato terminale: read_subagent serve solo per riscontro, "
            "non richiamarlo se troncato e non fare ulteriori indagini. Esegui subito resolve_subagent dopo la lettura. "
            "Non chiedere original=true: includerebbe l'intero cache nativo. Risposta finale massima 100 parole."
        )
    (root / "prompt.txt").write_text(prompt)
    started = time.monotonic()
    try:
        with chat_isolation(scope), provider_identity(args.provider, args.model, args.effort, mode, []), \
                naming_scope(scope=scope, config=config) as names, task_scope(doc["tasks"], task_changed):
            result["engine"] = run_llm_cli(args.provider, args.model, args.effort, prompt, str(work), args.timeout * 1000,
                mcps=[], permission_mode=mode, on_subagent=lambda value: append("subagents.jsonl", value))
            result["records"] = names.records()
    except BaseException as error:
        result["error"] = str(error)
        (root / "exception.txt").write_text(traceback.format_exc())
    finally:
        permission_rpc.JSONLineProcess = permission_clis.JSONLineProcess = original_process
        file_access_hook.command = original_command
        native_mcp_routing.NativeMCPRouter.authorize, native_mcp_routing.NativeMCPRouter.redeem = original_authorize, original_redeem
        result["durationSeconds"] = round(time.monotonic() - started, 2)
        result["pids"] = [{"pid": p.proc.pid, "exitCode": p.proc.poll(), "forced": p.shutdown_forced} for p in processes]
        rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,stat=,command="], text=True).splitlines()
        groups = {str(p.proc.pid) for p in processes}
        result["ownedProcessGroup"] = [r.strip() for r in rows if len(r.split(None, 4)) == 5 and r.split(None, 4)[2] in groups]
        result["parentTasks"] = json.loads(parent_path.read_text())["tasks"]
        children = []
        for path in (work / "YAAM-data/chats").glob("*/subagent-scope.json"):
            from engine.subagent_tasks import read_state
            snap = json.loads(path.read_text())
            child = json.loads(chat_file(work, snap["childChatId"]).read_text())
            authoritative = read_state(work, snap["childChatId"])
            native_path = path.parent / "native.json"
            native = json.loads(native_path.read_text()) if native_path.exists() else {}
            children.append({"scope": snap, "tasks": authoritative["tasks"] if authoritative else child.get("tasks", []), "nativeStatus": native.get("nativeStatus"),
                             "status": native.get("status")})
        result["children"] = children
        child_results = [r for r in router_log if r["operation"] == "redeem" and "result" in (r.get("result") or {})]
        lists = [r["result"]["result"] for r in child_results if r["tool"] == "list_tasks"]
        deny = [r for r in router_log if r["operation"] == "redeem" and r.get("tool") == "read_authorized_file"
                and r.get("arguments", {}).get("path") == str(parent_path)]
        checks = {
            "oneChild": len(children) == 1,
            "childInitialListEmpty": bool(lists) and lists[0] == {"tasks": [], "total": 0},
            "childListOwnTask": len(lists) >= 2 and [t["text"] for t in lists[1].get("tasks", [])] == [child_marker],
            "childTaskPersistedCompleted": len(children) == 1 and any(t.get("text") == child_marker and t.get("done") for t in children[0]["tasks"]),
            "parentTasksSeparate": [t["text"] for t in result["parentTasks"]] == [parent_marker],
            "parentTaskCompleted": all(t.get("done") for t in result["parentTasks"]),
            "parentTranscriptDenied": len(deny) == 1 and deny[0].get("error") == "This file is outside the current chat's authorized context.",
            "childNativeCompleted": len(children) == 1 and children[0]["nativeStatus"] == "completed",
            "childResolved": len(children) == 1 and children[0]["status"] == "completed",
            "sameSettings": len(children) == 1 and all(children[0]["scope"].get(k) == config[k] for k in ("provider", "model", "effort")),
            "engineSuccess": result.get("engine", {}).get("code") == 0,
            "processesClosed": bool(processes) and all(p.proc.poll() is not None for p in processes) and not result["ownedProcessGroup"],
        }
        result.update(checks=checks, passed=all(checks.values()), routerErrors=[r for r in router_log if r.get("error")])
        result["scriptExitCode"] = 0 if result["passed"] else 1
        result["evidenceSHA256"] = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in root.glob("*.jsonl")}
        (root / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2))
    print(json.dumps({k: result.get(k) for k in ("provider", "root", "passed", "pids", "durationSeconds", "checks", "error", "scriptExitCode")}, ensure_ascii=False))
    return result["scriptExitCode"]


if __name__ == "__main__":
    raise SystemExit(main())
