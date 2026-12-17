"""Opt-in remote catalog-v1 smoke using Codex's ordinary login and ephemeral exec.

No login file is named, opened, copied, or linked. The CLI handles its own
authentication. --ignore-user-config and per-command overrides avoid changing
global configuration. App-server reset is NOT tested by this exec-only smoke.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import time
import uuid

PROJECT = Path(__file__).resolve().parents[1]


def audit(root):
    result = json.loads((root / "execution.json").read_text())
    events = []
    for line in (root / "events.jsonl").read_text().splitlines():
        try:
            events.append(json.loads(line))
        except ValueError:
            pass
    spawn_items, finals = [], []
    for event in events:
        item = event.get("item", {})
        if item.get("tool") in ("spawn_agent", "spawnAgent") or item.get("name") == "spawn_agent":
            spawn_items.append({"eventType": event.get("type"), "item": item})
        if event.get("type") == "item.completed" and item.get("type") in ("agent_message", "agentMessage"):
            finals.append(item.get("text", ""))
    result["spawnItems"] = spawn_items
    result["agentMessages"] = finals
    result["exactNativeAssignmentObserved"] = any(
        item["item"].get("prompt", item["item"].get("message")) == result["assignment"] for item in spawn_items)
    completed_spawns = [e["item"] for e in spawn_items if e["eventType"] == "item.completed"
                        and e["item"].get("status") == "completed"]
    child_ids = sorted({child for item in completed_spawns for child in item.get("receiver_thread_ids", [])})
    result["completedSpawnCount"] = len(completed_spawns)
    result["childIds"] = child_ids
    waits = [event["item"] for event in events if event.get("type") == "item.completed"
             and event.get("item", {}).get("tool") == "wait"]
    result["childTerminalStates"] = {child: item.get("agents_states", {}).get(child)
                                      for item in waits for child in child_ids
                                      if child in item.get("agents_states", {})}
    result["singleChildVerified"] = len(completed_spawns) == len(child_ids) == 1
    result["childExactTokenVerified"] = result["singleChildVerified"] and result["childTerminalStates"].get(child_ids[0]) == {
        "status": "completed", "message": result["expectedChildToken"]}
    result["parentTerminalMarkerObserved"] = any(t.strip() == "YAAM_LIVE_CATALOG_DONE" for t in finals)
    result["childModelEffortMetadataAvailable"] = False
    result["resetTested"] = False
    result["successfulExecution"] = (result["exitCode"] == 0 and not result["forcedShutdown"]
                                      and result["processGroupAbsent"] and result["parentTerminalMarkerObserved"]
                                      and result["exactNativeAssignmentObserved"] and result["childExactTokenVerified"])
    (root / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--live", action="store_true")
    mode.add_argument("--audit-existing", type=Path)
    parser.add_argument("--catalog", type=Path, default=PROJECT / ".cache/codex-input-catalog-v1/catalog.json")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.audit_existing:
        print(json.dumps(audit(args.audit_existing), ensure_ascii=False))
        return 0
    root = (args.output or PROJECT / ".cache" / ("codex-catalog-exec-" + uuid.uuid4().hex)).absolute()
    root.mkdir(parents=True, exist_ok=False)
    work, temp = root / "work", root / "tmp"
    work.mkdir()
    temp.mkdir()
    catalog = args.catalog.absolute()
    models = json.loads(catalog.read_text())["models"]
    assert next(m for m in models if m["slug"] == "gpt-6-astra")["multi_agent_version"] == "v1"
    token, private = "ORIGINAL_" + uuid.uuid4().hex, "PARENT_" + uuid.uuid4().hex
    assignment = ("Prova isolata del protocollo nativo. Memorizza " + token + ". "
                  "Non usare strumenti, non leggere file, non creare figli né inviare messaggi. "
                  "Rispondi solo con quel token esatto.")
    prompt = ("Prova nativa autorizzata e isolata. Non leggere file e non eseguire shell. "
              "Token privato del padre: " + private + ". Crea esattamente un figlio usando spawn_agent nativo "
              "(se necessario scopri ALL_TOOLS in functions.exec e usa multi_agent_v1__spawn_agent). "
              "Imposta fork_context=false oppure fork_turns=none secondo lo schema; non specificare modello o effort. "
              "message deve essere ESATTAMENTE questa stringa JSON: " + json.dumps(assignment, ensure_ascii=False) + ". "
              "Attendi con il wait nativo il risultato terminale del figlio, senza creare altri figli. "
              "Usa functions.exec solo per queste primitive native. Non cambiare configurazione. "
              "Se le primitive native mancano rispondi NO_NATIVE_SPAWN. "
              "Dopo il risultato del figlio rispondi esattamente YAAM_LIVE_CATALOG_DONE.")
    config = {"model_provider": "openai", "model_reasoning_effort": "ultra", "model_catalog_json": str(catalog),
              "features.multi_agent": True, "features.multi_agent_v2": False, "features.memories": False,
              "features.skip_host_skill_discovery": True, "project_root_markers": [], "analytics.enabled": False}
    cmd = ["codex", "exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--json",
           "--color", "never", "--sandbox", "read-only", "--model", "gpt-6-astra", "--cd", str(work)]
    for key, value in config.items():
        cmd += ["-c", key + "=" + json.dumps(value)]
    cmd.append("-")
    env = {k: v for k, v in os.environ.items() if not k.startswith("YAAM_")
           and k not in ("CODEX_HOME", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_AUTH_TOKEN", "OPENAI_BASE_URL")}
    env["TMPDIR"] = str(temp)
    (root / "prompt.txt").write_text(prompt)
    (root / "command.json").write_text(json.dumps(cmd, indent=2) + "\n")
    version = subprocess.check_output(["codex", "--version"], cwd=work, env=env, text=True).strip()
    result = {"root": str(root), "inference": "remote", "transport": "ordinary_ephemeral_exec",
              "version": version, "provider": "openai", "model": "gpt-6-astra", "configuredEffort": "ultra",
              "catalogSha256": hashlib.sha256(catalog.read_bytes()).hexdigest(), "assignment": assignment,
              "expectedChildToken": token, "parentPrivateToken": private, "configuration": config,
              "directAuthFileAccess": False, "globalConfigMutationRequested": False, "forcedShutdown": False}
    started = time.monotonic()
    with (root / "events.jsonl").open("w") as out, (root / "stderr.log").open("w") as err:
        proc = subprocess.Popen(cmd, cwd=work, env=env, stdin=subprocess.PIPE, stdout=out, stderr=err,
                                text=True, start_new_session=True)
        result["pid"] = proc.pid
        try:
            proc.communicate(prompt, timeout=180)
        except subprocess.TimeoutExpired:
            result["forcedShutdown"] = True
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=5)
        result["exitCode"] = proc.returncode
    try:
        os.killpg(proc.pid, 0)
        result["processGroupAbsent"] = False
    except ProcessLookupError:
        result["processGroupAbsent"] = True
    result["durationSeconds"] = round(time.monotonic() - started, 3)
    (root / "execution.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    result = audit(root)
    print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0 if result["successfulExecution"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
