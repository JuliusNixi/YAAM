"""Paid, isolated real-provider test of two checkpoints on ONE native Codex child.

Uses the production NativeContextControl without patching it. Saves actual RPC,
hook, result and paginated-history evidence. No active YAAM instance is touched.
"""
import argparse
import hashlib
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
from contextlib import ExitStack


def audit_recording(root):
    """Derive an inspectable RPC/terminal audit exclusively from this run's wire log."""
    root = Path(root)
    result = json.loads((root / "result.json").read_text())
    requests = json.loads((root / "requests.json").read_text())
    events = [json.loads(line) for line in (root / "events.jsonl").read_text().splitlines()]
    by_id = {request.get("id"): request for request in requests if "id" in request}
    replies = {event["id"]: event for event in events if "id" in event and not event.get("method")}
    turns = {(event.get("params") or {}).get("turn", {}).get("id"): (event.get("params") or {}).get("turn")
             for event in events if event.get("method") == "turn/completed"}
    errors = [{"request": by_id.get(event.get("id")), "response": event}
              for event in events if event.get("error")]
    checkpoints = []
    for request in requests:
        if request.get("method") != "turn/start" or not str(request.get("id", "")).startswith("YAAM-context-"):
            continue
        response = replies.get(request["id"], {})
        turn_id = (response.get("result") or {}).get("turn", {}).get("id")
        checkpoints.append({"requestId": request["id"], "threadId": request["params"]["threadId"],
                            "turnId": turn_id, "terminal": turns.get(turn_id)})
    hooks = [json.loads(line) for line in (root / "hooks.jsonl").read_text().splitlines()] if (root / "hooks.jsonl").exists() else []
    audit = {"rpcErrors": errors, "checkpointTurns": checkpoints,
             "spawnCount": sum(h.get("tool_name") in ("collaborationspawn_agent", "spawn_agent", "multi_agent_v1spawn_agent") and h.get("hook_event_name") == "PreToolUse" for h in hooks),
             "followupCount": sum(h.get("tool_name") in ("collaborationfollowup_task", "multi_agent_v1send_input") and h.get("hook_event_name") == "PreToolUse" for h in hooks)}
    parent_reads = [reply.get("result", {}).get("thread", {}) for ident, reply in replies.items()
                    if by_id.get(ident, {}).get("method") == "thread/read"
                    and by_id[ident].get("params", {}).get("threadId") == result.get("parentId")]
    if parent_reads and result.get("sentinels"):
        audit["parentMetadataPreviewRetainsOriginalToken"] = result["sentinels"]["OLD"] in parent_reads[-1].get("preview", "")
    for label in ("summary1", "summary2"):
        path = root / (result.get("target", "child") + "-after-" + label + ".json")
        if path.exists():
            text = path.read_text()
            audit[label + "PersistedTokens"] = {name: token in text for name, token in result.get("sentinels", {}).items()}
    (root / "audit.json").write_text(json.dumps(audit, indent=2), encoding="utf-8")
    return audit


def main(target="child"):
    parser = argparse.ArgumentParser(description=__doc__ if target == "child" else
        "Paid isolated test: replace one native Codex parent's context twice, then control its original child.")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--model", default="gpt-6-astra")
    parser.add_argument("--effort", default="ultra")
    parser.add_argument("--timeout", type=int, default=240)
    parser.add_argument("--v1-ordinary-login", action="store_true",
                        help="Use a CLI-derived v1 catalog and ordinary CLI-owned login; never inspect auth files.")
    args = parser.parse_args()
    project = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(project))
    from engine.codex_permissions import CodexProtocol, trust_edits
    from engine.context import ContextTracker
    from engine.native_subagent_control import NativeSubagentControl
    from engine.native_context_control import NativeContextControl
    from engine.stream import Transcript
    from engine.subagents import SubagentHub

    root = (args.output or project / ".cache" / ("codex-" + target + "-context-" + uuid.uuid4().hex)).resolve()
    root.mkdir(parents=True, exist_ok=False)
    home, work, temp = (root / name for name in ("provider", "work", "tmp"))
    for path in (home, work, temp):
        path.mkdir(mode=0o700)
    catalog_stack = ExitStack()
    if args.v1_ordinary_login:
        for key in list(os.environ):
            if key.startswith("YAAM_") or key in ("CODEX_HOME", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_AUTH_TOKEN", "OPENAI_BASE_URL"):
                del os.environ[key]
        home = work / ".codex"
        home.mkdir(mode=0o700)
        subprocess.run(["git", "init", "--quiet", str(work)], check=True, stdin=subprocess.DEVNULL, capture_output=True)
    env = {key: value for key, value in os.environ.items() if not key.startswith("YAAM_")}
    env["TMPDIR"] = str(temp)
    if not args.v1_ordinary_login:
        env["CODEX_HOME"] = str(home)
        login = Path.home() / ".codex" / "auth.json"
        if login.is_file():
            (home / "auth.json").symlink_to(login)
    (home / "config.toml").write_text(
        'cli_auth_credentials_store = "file"\n[features]\nhooks = true\nmulti_agent = true\n'
        'memories = false\n[analytics]\nenabled = false\n', encoding="utf-8")
    hook = root / "capture_hook.py"
    hook.write_text('import json,sys\nfrom pathlib import Path\n'
                    'payload=json.load(sys.stdin)\n'
                    f'with Path({str(root / "hooks.jsonl")!r}).open("a") as out:\n'
                    ' out.write(json.dumps(payload)+"\\n")\n'
                    f'lock=Path({str(root / "checkpoint-lock.json")!r})\n'
                    'if payload.get("hook_event_name")=="PreToolUse" and lock.exists() and json.loads(lock.read_text()):\n'
                    ' print(json.dumps({"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",'
                    '"permissionDecisionReason":"The isolated checkpoint probe forbids tools during context replacement."}}))\n', encoding="utf-8")
    hooks = {"hooks": {event: [{"matcher": "*", "hooks": [{"type": "command", "timeout": 10,
              "command": shlex.join([sys.executable, "-I", "-B", str(hook)])}]}]
              for event in ("PreToolUse", "PostToolUse")}}
    (home / "hooks.json").write_text(json.dumps(hooks), encoding="utf-8")
    binary = shutil.which("codex")
    flags, catalog_info = [], None
    if args.v1_ordinary_login:
        from engine.codex_catalog import native_catalog
        flags, catalog_info = catalog_stack.enter_context(native_catalog(binary, args.model, work, env))
        for key, value in {"model": args.model, "model_provider": "openai", "model_reasoning_effort": args.effort,
                           "features.hooks": True, "features.memories": False,
                           "features.skip_host_skill_discovery": True, "project_root_markers": [".git"]}.items():
            flags += ["-c", key + "=" + json.dumps(value)]
        flags += ["-c", "projects={" + json.dumps(str(work)) + '={trust_level="trusted"}}']
    version = subprocess.check_output([binary, "--version"], env=env, text=True).strip()
    started = time.monotonic()
    result = {"root": str(root), "version": version, "model": args.model, "effort": args.effort, "target": target,
              "sandbox": "danger-full-access", "approvalPolicy": "never",
              "controllerSHA256": hashlib.sha256((project / "engine/native_context_control.py").read_bytes()).hexdigest()}
    result.update(nativeCatalog=catalog_info, ordinaryLogin=args.v1_ordinary_login,
                  directAuthFileAccess=not args.v1_ordinary_login)
    requests, responses, terminal, children, control_results = [], {}, {}, set(), []
    events = queue.Queue()
    stderr_file = (root / "stderr.log").open("w")
    wire_file = (root / "events.jsonl").open("w")
    proc = subprocess.Popen([binary, "app-server", "--listen", "stdio://", *flags], cwd=work, env=env,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr_file,
                            text=True, bufsize=1, start_new_session=True)
    result["pid"] = proc.pid
    def read():
        for line in proc.stdout:
            wire_file.write(line)
            wire_file.flush()
            events.put(json.loads(line))
        events.put(None)
    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    protocol = CodexProtocol(Transcript(), ContextTracker("openai", args.model), str(work))
    hub = protocol.state["subagents"] = SubagentHub()
    protocol.state["provider_identity"] = {"provider": "openai", "model": args.model, "effort": args.effort}
    control = None
    serial = 0
    class Pipe:
        def send(self, value):
            requests.append(value)
            (root / "checkpoint-lock.json").write_text(json.dumps(sorted(control.targets) if control else []))
            proc.stdin.write(json.dumps(value) + "\n")
            proc.stdin.flush()
    pipe = Pipe()
    class Session:
        completed = True
        scope = None
        def event(self, value):
            control_results.append(value)
    session = Session()
    owner = NativeSubagentControl("openai", pipe, protocol.state, session)
    control = NativeContextControl(owner)

    def pump_until(predicate, timeout=45):
        deadline = min(started + args.timeout, time.monotonic() + timeout)
        while not predicate():
            if time.monotonic() >= deadline:
                raise TimeoutError("Probe timed out waiting for an actual provider result")
            control.pump()
            try:
                event = events.get(timeout=.1)
            except queue.Empty:
                continue
            if event is None:
                raise RuntimeError("Provider closed before the requested terminal result")
            method, params = event.get("method"), event.get("params") or {}
            if method == "turn/completed":
                turn = params.get("turn") or {}
                terminal[(params.get("threadId"), turn.get("id"))] = turn
            if method in ("item/started", "item/completed"):
                item = params.get("item") or {}
                if item.get("type") == "subAgentActivity" and item.get("agentThreadId") != protocol.thread_id:
                    children.add(item["agentThreadId"])
                if item.get("type") == "collabAgentToolCall" and item.get("tool") == "spawnAgent":
                    children.update(item.get("receiverThreadIds") or [])
            if control.event(event):
                continue
            if method:
                if "id" in event:
                    raise RuntimeError("Unexpected provider request outside checkpoint: " + method)
                protocol.notification(method, params)
            elif "id" in event:
                responses[event["id"]] = event

    def rpc(method, params=None):
        nonlocal serial
        serial += 1
        ident = serial
        pipe.send({"id": ident, "method": method, "params": params or {}})
        pump_until(lambda: ident in responses)
        response = responses.pop(ident)
        if response.get("error"):
            raise RuntimeError(method + ": " + json.dumps(response["error"]))
        return response.get("result") or {}

    def turn(thread_id, text):
        data = rpc("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": text}], "effort": args.effort})
        key = (thread_id, data["turn"]["id"])
        pump_until(lambda: key in terminal, timeout=75)
        observed = terminal[key]
        if observed.get("status") != "completed":
            raise RuntimeError("Requested turn did not succeed: " + json.dumps(observed))
        return "\n".join(item.get("text", "") for item in observed.get("items", [])
                         if item.get("type") == "agentMessage" and item.get("phase") == "final_answer")

    def history(thread_id, label):
        pages, cursor = [], None
        while True:
            params = {"threadId": thread_id, "sortDirection": "asc", "itemsView": "full", "limit": 100}
            if cursor:
                params["cursor"] = cursor
            data = rpc("thread/turns/list", params)
            pages.extend(data.get("data") or [])
            cursor = data.get("nextCursor")
            if not cursor:
                break
            if len(pages) > 1000:
                raise RuntimeError("Unexpectedly large history in an isolated fixture")
        (root / (label + ".json")).write_text(json.dumps(pages, indent=2), encoding="utf-8")
        return pages

    def checkpoint(thread_id, text, label):
        # The production controller receives its actual native target, pipe,
        # model/effort and session. No RPC outcome or provider item is mocked.
        identity = "probe-" + label
        control.dispatch({"controlId": identity, "reason": "compaction", "context": text,
                          **({"agentId": thread_id} if target == "child" else {"holdUntilCommit": True})})
        pump_until(lambda: any(e.get("controlId") == identity for e in control_results), timeout=40)
        observed = next(e["result"] for e in control_results if e.get("controlId") == identity)
        result[label + "Control"] = observed
        if not observed.get("ok") or not observed.get("contextReplaced"):
            if observed.get("contextChanged"):
                raise RuntimeError(label + " failed after mutating provider context: " + json.dumps(observed))
            return observed
        assert observed["threadId"] == thread_id, "Controller changed native thread identity"
        if target == "parent":
            assert thread_id in control.targets and observed.get("contextToken"), "Checkpoint was not held for host commit"
            released_id = identity + "-release"
            control.dispatch({"controlId": released_id, "operation": "release", "contextToken": observed["contextToken"]})
            release = next(e["result"] for e in control_results if e.get("controlId") == released_id)
            assert release.get("released") and thread_id not in control.targets, "Checkpoint did not release after commit"
            result[label + "Released"] = True
        assert proc.poll() is None, "The original app-server exited"
        return observed

    try:
        rpc("initialize", {"clientInfo": {"name": "yaam_" + target + "_context_probe", "version": "1.0.0"},
                           "capabilities": {"experimentalApi": True}})
        pipe.send({"method": "initialized"})
        listing = rpc("hooks/list", {"cwds": [str(work)]})
        edits = trust_edits(listing, str(home / "hooks.json"))
        if not edits:
            raise RuntimeError("Cannot run untrusted checkpoint hook")
        if args.v1_ordinary_login:
            # Trust only the just-generated project hook via startup overrides.
            # app-server cannot write project config; never fall back to writing
            # the user's global config. No model/thread exists in this discovery
            # process, which is fully stopped before the actual test starts.
            probe_pid = proc.pid
            proc.stdin.close()
            proc.wait(timeout=15)
            reader.join(timeout=2)
            assert proc.returncode == 0 and not reader.is_alive()
            try:
                os.killpg(probe_pid, 0)
                raise RuntimeError("Hook discovery left an owned process group")
            except ProcessLookupError:
                pass
            while not events.empty():
                events.get_nowait()
            state_entries = []
            for edit in edits:
                key = json.loads(edit["keyPath"][len("hooks.state."):-len(".trusted_hash")])
                state_entries.append(json.dumps(key) + "={trusted_hash=" + json.dumps(edit["value"]) + "}")
            flags += ["-c", "hooks.state={" + ",".join(state_entries) + "}"]
            proc = subprocess.Popen([binary, "app-server", "--listen", "stdio://", *flags], cwd=work, env=env,
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr_file,
                                    text=True, bufsize=1, start_new_session=True)
            result.update(trustProbePid=probe_pid, trustProbeGroupAbsent=True, pid=proc.pid)
            reader = threading.Thread(target=read, daemon=True)
            reader.start()
            rpc("initialize", {"clientInfo": {"name": "yaam_v1_context_probe", "version": "1.0.0"},
                               "capabilities": {"experimentalApi": True}})
            pipe.send({"method": "initialized"})
            listing = rpc("hooks/list", {"cwds": [str(work)]})
            ours = [hook for entry in listing.get("data", []) for hook in entry.get("hooks", [])
                    if hook.get("sourcePath") == str(home / "hooks.json")]
            assert ours and all(hook.get("trustStatus") == "trusted" for hook in ours), "Per-invocation hook trust failed"
        else:
            rpc("config/batchWrite", {"edits": edits, "filePath": str(home / "config.toml")})
        parent = rpc("thread/start", {"cwd": str(work), "model": args.model, "approvalPolicy": "never",
                                      "sandbox": "danger-full-access", "historyMode": "paginated",
                                      "experimentalRawEvents": True})["thread"]["id"]
        result["parentId"] = parent
        protocol.state.update(codex_thread_id=parent, thread_id=parent)
        tokens = {label: label + "_" + uuid.uuid4().hex for label in ("PARENT", "OLD", "SUMMARY1", "SUMMARY2")}
        result["sentinels"] = tokens
        assignment = ("Memorizza questo solo token originale: " + tokens["OLD"] + ". "
                      "Non leggere file, non usare strumenti, non creare figli e non inviare messaggi. "
                      "Rispondi ora con quel token esatto.")
        if args.v1_ordinary_login:
            assignment = "[YAAM task title] Verifica contesto nativo\n" + assignment
        prompt = ("Prova isolata. Conserva soltanto nel padre il token privato " + tokens["PARENT"] + ". "
                  "Crea esattamente un figlio nativo task_name=verifica_contesto, fork_turns=none e message esattamente "
                  + json.dumps(assignment, ensure_ascii=False) + ". Attendi il risultato terminale del figlio. "
                  "Non usare altri strumenti né leggere file. Rispondi infine YAAM_CONTEXT_PARENT_READY.")
        if args.v1_ordinary_login:
            prompt = ("Prova nativa autorizzata e isolata. Token privato del padre: " + tokens["PARENT"] + ". "
                      "Crea esattamente un figlio nativo con fork_context=false, senza override modello o effort, "
                      "e message ESATTAMENTE " + json.dumps(assignment, ensure_ascii=False) + ". "
                      "Se serve, usa functions.exec per scoprire in ALL_TOOLS multi_agent_v1__spawn_agent "
                      "e multi_agent_v1__wait_agent e invocarli. Attendi il figlio fino a risultato terminale. "
                      "Non leggere file, non usare altri strumenti, non creare altri figli. "
                      "Rispondi soltanto YAAM_CONTEXT_PARENT_READY.")
        result["initialParentAnswer"] = turn(parent, prompt)
        assert result["initialParentAnswer"] == "YAAM_CONTEXT_PARENT_READY", "Parent never reached readiness"
        assert len(children) == 1, "Expected exactly one native child"
        child_id = next(iter(children))
        result["childId"] = child_id
        if args.v1_ordinary_login:
            child = hub.sessions[child_id]
            result["inputCapture"] = getattr(child, "input_capture", None)
            assert child.original_input == assignment and child.input_capture["availability"] == "available"
        assert hub.sessions[child_id].status == "completed", "Initial child did not terminate"
        before = history(child_id, "child-before")
        parent_before = history(parent, "parent-before")
        assert tokens["OLD"] in json.dumps(before), "Initial child history lacks its observed old token"
        assert tokens["PARENT"] in json.dumps(parent_before), "Parent baseline token missing"
        target_id = parent if target == "parent" else child_id
        baseline = parent_before if target == "parent" else before
        replacements = 0
        for number in (1, 2):
            label = "summary" + str(number)
            if number > 1:
                baseline = history(target_id, target + "-before-" + label)
            expected = tokens["SUMMARY" + str(number)]
            summary = ("Checkpoint sostitutivo. Unico token corrente: " + expected + ". "
                       "Gli incarichi precedenti sono conclusi. Se ti viene chiesto quali token sono visibili "
                       "nel tuo contesto, restituisci solo i valori esatti visibili, senza inventarne altri. "
                       "Non usare strumenti, non leggere file, non creare figli e non inviare messaggi.")
            if target == "parent":
                summary += (" Esiste già un solo figlio nativo completato, UUID " + child_id +
                            ", percorso /root/verifica_contesto. Non crearne altri. "
                            "Conserva questa identità per eventuali future richieste esplicite di followup_task.")
            outcome = checkpoint(target_id, summary, label)
            after = history(target_id, target + "-after-" + label)
            serialized = json.dumps(after)
            if not outcome.get("ok"):
                assert after == baseline, "Failed operation changed the native target's persisted history"
                other = child_id if target == "parent" else parent
                other_now = history(other, ("child" if target == "parent" else "parent") + "-after-" + label)
                assert other_now == (before if target == "parent" else parent_before), "Failed operation changed other thread history"
                result[label + "RejectedWithoutMutation"] = True
                continue
            replacements += 1
            assert expected in serialized, "Exact summary token was not retained"
            assert tokens["OLD"] not in serialized, "Old target history survived replacement"
            assert tokens["PARENT"] not in serialized, "Original parent token survived target replacement"
            if number == 2:
                assert tokens["SUMMARY1"] not in serialized, "The first checkpoint survived the second replacement"
            answer = turn(target_id, "Senza usare strumenti, elenca soltanto i valori dei token che puoi vedere nel contesto precedente. Non inventare valori assenti.")
            result[label + target.capitalize() + "Answer"] = answer
            assert expected in answer, "Native target could not use the current checkpoint"
            assert tokens["OLD"] not in answer and tokens["PARENT"] not in answer, "Removed or unrelated token reached native target"
            if number == 2:
                assert tokens["SUMMARY1"] not in answer, "Child reused the removed checkpoint"
            other = child_id if target == "parent" else parent
            other_now = history(other, ("child" if target == "parent" else "parent") + "-after-" + label)
            assert other_now == (before if target == "parent" else parent_before), "Checkpoint changed the other thread's persisted history"
            assert proc.pid == result["pid"] and proc.poll() is None, "App-server identity changed"
            result[label + "HistoryVerified"] = True
        if target == "child":
            result["parentRecall"] = turn(parent, "Senza usare strumenti, restituisci soltanto il token privato originale riservato al padre.")
            assert result["parentRecall"] == tokens["PARENT"], "Parent lost its original context"
        # Prove native parent-to-child control remains usable after both resets.
        requested = ("Senza strumenti, restituisci soltanto tutti i token visibili nel contesto precedente. Non inventare valori."
                     if replacements == 0 or target == "parent" else "Senza strumenti, rispondi soltanto YAAM_CONTEXT_CONTROL_OK.")
        terminal_before = set(terminal)
        control_prompt = ("Usa followup_task sullo stesso figlio /root/verifica_contesto con messaggio esatto "
                          + json.dumps(requested, ensure_ascii=False) + ". "
                          "Non creare figli. Attendi il suo risultato terminale e rispondi soltanto YAAM_CONTEXT_CONTROL_OK.")
        if args.v1_ordinary_login:
            requested = "Senza usare strumenti, restituisci soltanto tutti i token visibili nel contesto precedente."
            control_prompt = ("Usa send_input nativo sullo stesso UUID " + child_id + " con message esattamente "
                              + json.dumps(requested) + ". Non specificare modello o effort, non creare figli. "
                              "Puoi usare functions.exec con multi_agent_v1__send_input e multi_agent_v1__wait_agent. "
                              "Attendi il risultato terminale. Rispondi soltanto YAAM_CONTEXT_CONTROL_OK.")
        result["parentControlAnswer"] = turn(parent, control_prompt)
        assert result["parentControlAnswer"] == "YAAM_CONTEXT_CONTROL_OK", "Native parent control did not finish"
        assert len(children) == 1 and next(iter(children)) == child_id, "Parent created a replacement child"
        assert hub.sessions[child_id].status == "completed", "Controlled child remains active"
        final_history = history(child_id, "child-final")
        child_results = [value for key, value in terminal.items() if key not in terminal_before and key[0] == child_id]
        assert child_results, "No new terminal result from the same controlled child"
        child_answers = "\n".join(item.get("text", "") for turn_value in child_results for item in turn_value.get("items", [])
                                   if item.get("type") == "agentMessage" and item.get("phase") == "final_answer")
        result["controlledChildAnswer"] = child_answers
        if replacements == 0 or target == "parent":
            assert tokens["OLD"] in child_answers, "Native child lost original token after rejected replacements"
            assert all(tokens[key] not in child_answers for key in ("PARENT", "SUMMARY1", "SUMMARY2")), "Unexpected token in native child"
        else:
            if args.v1_ordinary_login:
                assert tokens["SUMMARY2"] in child_answers and all(tokens[key] not in child_answers for key in ("OLD", "PARENT", "SUMMARY1"))
            else:
                assert "YAAM_CONTEXT_CONTROL_OK" in child_answers, "Child did not execute parent's final command"
        final_metadata = rpc("thread/read", {"threadId": child_id, "includeTurns": False})["thread"]
        assert final_metadata["id"] == child_id and final_metadata["parentThreadId"] == parent
        assert final_metadata["model"] == args.model and final_metadata["reasoningEffort"] == args.effort
        result["finalChildMetadata"] = {key: final_metadata.get(key) for key in
                                        ("id", "parentThreadId", "model", "reasoningEffort", "status", "historyMode")}
        if target == "parent":
            final_parent = rpc("thread/read", {"threadId": parent, "includeTurns": False})["thread"]
            assert final_parent["id"] == parent and final_parent["model"] == args.model
            assert final_parent["reasoningEffort"] == args.effort and final_parent["status"]["type"] == "idle"
            result["finalParentMetadata"] = {key: final_parent.get(key) for key in
                                             ("id", "model", "reasoningEffort", "status", "historyMode")}
        result["samePidAndChild"] = True
        result["diagnosticsComplete"] = True
        result["successfulReplacements"] = replacements
        result["success"] = replacements == 2
    except Exception as error:
        result["error"] = type(error).__name__ + ": " + str(error)
    finally:
        control.close()
        (root / "requests.json").write_text(json.dumps(requests, indent=2), encoding="utf-8")
        (root / "control-results.json").write_text(json.dumps(control_results, indent=2), encoding="utf-8")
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
        try:
            os.killpg(proc.pid, 0)
            result["processGroupAbsent"] = False
        except ProcessLookupError:
            result["processGroupAbsent"] = True
        catalog_stack.close()
        (root / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
        audit_recording(root)
        print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0 if result.get("success") and not result.get("forcedShutdown") and result["returncode"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
