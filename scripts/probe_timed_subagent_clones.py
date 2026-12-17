"""Run original tagged-chat requests in isolated full-engine clones with real native CLIs.

The loopback model makes tool choices deterministic; it never implements the
child, tools, delay, routing, state transitions, or parent verification.
Original transcripts must be exported through the authorized chat MCP first.
"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import re
import signal
import shutil
import subprocess
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def worker(root, provider):
    # Retain only the fixture's private native runtime before production cleanup,
    # so initialization errors are reviewable instead of disappearing on exit.
    from engine import permission_rpc
    original = permission_rpc.JSONLineProcess
    class PreserveFixtureProcess(original):
        def __enter__(self):
            result = super().__enter__()
            (root/"native-launch.json").write_text(json.dumps({"argv": self.argv if hasattr(self,"argv") else None,
                "env": self.extra_env}, default=str))
            argv = getattr(self, "argv", [])
            if "--mcp-config" in argv:
                shutil.copy2(argv[argv.index("--mcp-config")+1], root/"native-mcp-config.json")
            grok = self.extra_env.get("GROK_HOME")
            if grok and (Path(grok)/"config.toml").is_file():
                shutil.copy2(Path(grok)/"config.toml", root/"native-grok-config.toml")
            return result
        def __exit__(self, *args):
            for key in ("QWEN_RUNTIME_DIR", "GROK_HOME", "HOME"):
                path = self.extra_env.get(key)
                if path and Path(path).is_dir() and str(root) in str(path):
                    shutil.copytree(path, root/("saved-"+key+"-"+str(self.proc.pid)), dirs_exist_ok=True)
            return super().__exit__(*args)
    permission_rpc.JSONLineProcess = PreserveFixtureProcess
    if provider == "qwen":
        from engine import qwen
        qwen.JSONLineProcess = PreserveFixtureProcess
    elif provider == "grok":
        from engine import permission_clis
        permission_clis.JSONLineProcess = PreserveFixtureProcess
    if provider == "qwen":
        from scripts.probe_qwen_context_engine import worker as run
        return run(root)
    if provider == "grok":
        from scripts.probe_grok_context_engine import worker as run
        return run(root, False)
    from scripts.probe_antigravity_engine import worker as run
    return run(root)


def run(root, seed, clock_tools=False):
    from tests.fake_model_server import chat_completions, gemini, _results, _auth_retry
    from engine.project_layout import chat_file
    root.mkdir(parents=True, exist_ok=False)
    for name in ("work", "tmp", "homes", "homes/qwen", "homes/codex", "homes/claude", "homes/grok", "homes/runtime", "homes/runtime/.grok"):
        (root / name).mkdir(mode=0o700, exist_ok=True)
    work = root / "work"
    identity = "clone-" + seed["identifier"]
    source = chat_file(work, identity)
    source.parent.mkdir(parents=True)
    source.write_text(json.dumps({**seed, "id": identity, "clonedFrom": seed["id"]}, ensure_ascii=False))
    children = {}
    requests = []
    events = []
    lock = threading.RLock()
    def record(name, value):
        with lock, (root / name).open("a") as stream:
            stream.write(json.dumps(value, ensure_ascii=False, default=str) + "\n")
    child_prompt = ("TIMED_CHILD_EXECUTION\nLingua italiana. " + seed["request"] +
                    "\nSei il figlio: esegui personalmente tutti i quattro passi. Non creare altri figli, "
                    "non contattare padre o altre chat. Attendi in primo piano il risultato terminale "
                    "del tool prima di scrivere il secondo orario e la risposta finale.")
    counter = [0]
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
            self.reply({"object": "list", "data": [{"id": seed["model"], "object": "model"}],
                        "models": [{"name": "models/"+seed["model"], "displayName": seed["model"],
                                    "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
                                    "inputTokenLimit": 1048576, "outputTokenLimit": 65536}]})
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            if ":countTokens" in self.path:
                return self.reply({"totalTokens": 10})
            child = any("TIMED_CHILD_EXECUTION" in str(m.get("content", "")) for m in body.get("messages", []) if m.get("role") == "user")
            if seed["provider"] == "antigravity":
                child = "TIMED_CHILD_EXECUTION" in json.dumps(body.get("contents", [{}])[0])
            count = _results(body)
            step = _auth_retry(body)
            if clock_tools and not child:
                if count == 0 and step is None:
                    step = {"mcp": ["YAAM_conversation_isolation_sys", "get_conversation_scope", {}]}
                count -= 1
            if step is None and not body.get("tools"):
                step = {"text": "SYNTHETIC_INTERNAL"}
            if step is None and child:
                if clock_tools:
                    steps = [
                        {"mcp": ["YAAM_conversation_isolation_sys", "get_current_time", {}]},
                        {"mcp": ["YAAM_conversation_isolation_sys", "wait_seconds", {"seconds": 60}]},
                        {"mcp": ["YAAM_conversation_isolation_sys", "get_current_time", {}]},
                    ]
                else:
                    steps = [{"shell": "date '+%Y-%m-%dT%H:%M:%S%z'"}, {"shell": "sleep 60"}, {"shell": "date '+%Y-%m-%dT%H:%M:%S%z'"}]
                observed = [m.get("content") for m in body.get("messages", []) if m.get("role") == "tool"]
                if seed["provider"] == "antigravity":
                    observed = [part["functionResponse"] for content in body.get("contents", []) for part in content.get("parts", []) if "functionResponse" in part]
                clock_text = json.dumps(observed, ensure_ascii=False)
                datetimes = list(dict.fromkeys(re.findall(r'\\*"datetime\\*"\s*:\s*\\*"([^"\\]+)', clock_text)))
                if clock_tools and count == 1 and datetimes:
                    steps[1]["text"] = "Data e ora iniziale: " + datetimes[0] + ". Attendo 60 secondi."
                steps.append({"text": ("Data e ora finale: " + datetimes[-1] + ". Attesa di 60 secondi completata. Ho terminato."
                                       if len(datetimes) == 2 else "Sequenza non completata: manca il risultato di un tool.")})
                step = steps[min(count, len(steps)-1)]
            if step is None:
                if seed["provider"] == "antigravity" and count == 0:
                    step = {"tool": ["define_subagent", {"name": "aspettatore-salutatore", "description": "Aspettatore e Salutatore",
                        "system_prompt": "Esegui tutti i passi assegnati in italiano e attendi personalmente il tool prima della risposta finale.",
                        "enable_mcp_tools": True, "enable_subagent_tools": False, "enable_write_tools": True,
                        "toolAction": "Definisci il figlio", "toolSummary": "Aspettatore e Salutatore"}]}
                elif count == (1 if seed["provider"] == "antigravity" else 0):
                    tool = "agent" if seed["provider"] == "qwen" else "spawn_subagent"
                    args = {"description": "Aspettatore e Salutatore", "prompt": child_prompt, "subagent_type": "general-purpose", "run_in_background": False}
                    if tool == "spawn_subagent":
                        args = {"description": "Aspettatore e Salutatore", "prompt": child_prompt, "background": False}
                    if seed["provider"] == "antigravity":
                        tool = "invoke_subagent"
                        args = {"Subagents": [{"TypeName": "aspettatore-salutatore", "Role": "Aspettatore e Salutatore", "Prompt": child_prompt}],
                                "toolAction": "Avvia il figlio", "toolSummary": "Aspettatore e Salutatore"}
                    step = {"tool": [tool, args]}
                elif children:
                    native_id = next(iter(children))
                    stage = count - (1 if seed["provider"] == "antigravity" else 0)
                    if stage == 1:
                        step = {"mcp": ["YAAM_subagent_name_sys", "report_subagent_name", {"agent_id": native_id, "title": "Aspettatore e Salutatore", "task_summary": "Leggi l’ora, attendi 60 secondi e leggi nuovamente l’ora nella sottochat."}]}
                    elif stage == 2 and all(c.get("nativeStatus") == "completed" for c in children.values()):
                        step = {"mcp": ["YAAM_subagent_name_sys", "read_subagent", {"agent_id": native_id, "original": True}]}
                    elif stage == 3 and all(c.get("nativeStatus") == "completed" for c in children.values()):
                        step = {"mcp": ["YAAM_subagent_name_sys", "resolve_subagent", {"agent_id": native_id, "result_summary": "Verificati i risultati della sottochat: due orari aggiornati e attesa di 60 secondi completata dal figlio."}]}
                    elif all(c.get("status") == "completed" for c in children.values()):
                        step = {"text": "Confermo che il figlio ha completato i quattro passi richiesti nella sua sottochat."}
                    else:
                        step = {"text": "Il figlio sta eseguendo l’incarico; attendo il suo risultato terminale."}
                else:
                    step = {"text": "Il lancio non ha prodotto un figlio utilizzabile."}
            with lock:
                counter[0] += 1
                number = counter[0]
                requests.append({"number": number, "child": child, "step": step, "body": body, "monotonic": time.monotonic()})
                record("model.jsonl", requests[-1])
            if seed["provider"] == "antigravity":
                gemini(self, body, step, number)
            else:
                chat_completions(self, body, step, number)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server_thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=.05))
    server_thread.start()
    endpoint = f"http://127.0.0.1:{server.server_port}/v1"
    settings = {"security": {"auth": {"selectedType": "openai"}}, "model": {"name": seed["model"]},
                "env": {"OPENAI_API_KEY": "synthetic-key", "OPENAI_BASE_URL": endpoint}}
    (root / "homes/qwen/settings.json").write_text(json.dumps(settings))
    agy_config = root/"homes/runtime/.gemini/antigravity-cli"
    agy_config.mkdir(parents=True)
    (agy_config/"settings.json").write_text(json.dumps({"modelProvider": "gemini", "showTips": False, "notifications": False}))
    (root / "homes/runtime/.grok/config.toml").write_text(
        '[cli]\nauto_update = false\n[model."' + seed["model"] + '"]\nmodel = "' + seed["model"] + '"\n'
        + 'base_url = "' + endpoint + '"\napi_key = "synthetic-key"\napi_backend = "chat_completions"\ncontext_window = 128000\n')
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG", "LC_ALL", "SHELL", "USER")}
    env.update(PYTHONPATH=str(ROOT), HOME=str(root/"homes/runtime"), TMPDIR=str(root/"tmp"),
               CODEX_HOME=str(root/"homes/codex"), CLAUDE_CONFIG_DIR=str(root/"homes/claude"),
               CLAUDE_SECURESTORAGE_CONFIG_DIR=str(root/"homes/claude"), GROK_HOME=str(root/"homes/grok"),
               GROK_AUTH_PATH=str(root/"homes/grok/auth.json"), QWEN_HOME=str(root/"homes/qwen"),
               QWEN_CODE_DISABLE_UPDATE_CHECK="1", OPENAI_API_KEY="synthetic-key", OPENAI_BASE_URL=endpoint,
               DISABLE_TELEMETRY="1", GROK_MEMORY="0", GROK_MANAGED_MCPS_ENABLED="0", GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED="0")
    env.update(GEMINI_API_KEY="synthetic-key", GOOGLE_GEMINI_BASE_URL=f"http://127.0.0.1:{server.server_port}",
               AGY_CLI_DISABLE_AUTO_UPDATE="1")
    for vendor in ("CURSOR", "CLAUDE", "CODEX"):
        for feature in ("MCPS", "HOOKS", "SKILLS", "RULES", "AGENTS", "SESSIONS"):
            env[f"GROK_{vendor}_{feature}_ENABLED"] = "0"
    stderr = (root/"engine-stderr.log").open("w")
    from engine.paths import engine_python
    process = subprocess.Popen([engine_python(), str(Path(__file__).resolve()), "--worker", "--output", str(root),
                                "--provider", seed["provider"]], cwd=ROOT, env=env, stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=stderr, text=True, start_new_session=True)
    inbox = queue.Queue()
    def reader():
        for line in process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get("type") == "subagent":
                children[event["subagent"]["id"]] = event["subagent"]
            events.append(event)
            record("host-events.jsonl", event)
            inbox.put(event)
        inbox.put(None)
    reader_thread = threading.Thread(target=reader)
    reader_thread.start()
    def send(value):
        record("host-requests.jsonl", value)
        process.stdin.write(json.dumps(value)+"\n")
        process.stdin.flush()
    report = {"identifier": seed["identifier"], "provider": seed["provider"], "model": seed["model"],
              "effort": seed["effort"], "clockTools": clock_tools, "enginePid": process.pid,
              "backend": "scripted loopback model; real native CLI and production engine"}
    deadline = time.monotonic()+165
    try:
        send({"provider": seed["provider"], "model": seed["model"], "effort": seed["effort"],
              "permissionMode": {"qwen": "qwen:default", "grok": "grok:default:configured", "antigravity": "antigravity:request-review"}[seed["provider"]],
              "conversationId": identity, "requestId": "timed", "cwd": str(work), "liveSession": True,
              "holdSession": True, "idleTimeoutMs": 5000, "timeoutMs": 150000,
              "prompt": seed["request"], "sourceText": seed["request"]})
        while time.monotonic() < deadline:
            event = inbox.get(timeout=max(.01, deadline-time.monotonic()))
            if event is None:
                raise RuntimeError("Engine exited before a terminal result")
            if event.get("type") == "interaction" and event.get("interaction", {}).get("status") == "pending":
                pending = event["interaction"]
                report.setdefault("parentApprovals", []).append(pending)
                send({"type": "interaction_response", "interactionId": pending["id"], "decision": "allow"})
            if event.get("type") == "result":
                report["result"] = event["result"]
                if children and all(c.get("status") == "completed" for c in children.values()):
                    break
                if children and any(c.get("nativeStatus") in ("failed", "cancelled") for c in children.values()):
                    report["blocked"] = True
                    break
                if not children:
                    report["blocked"] = True
                    break
        else:
            raise TimeoutError("Timed child did not complete")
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
        server_thread.join(timeout=3)
    report["children"] = list(children.values())
    report["modelRequests"] = len(requests)
    report["childToolRequests"] = [{"step": r["step"], "monotonic": r["monotonic"]} for r in requests if r["child"]]
    report["globalChats"] = sorted(p.name for p in (work/"YAAM-data/chats").glob("*") if p.is_dir() and not p.name.startswith("subchat-") and p.name != identity)
    # A model's claim or a resolved status alone cannot pass this test.
    observed_tools = []
    for request in requests:
        if request["child"]:
            for message in request["body"].get("messages", []):
                if message.get("role") == "tool":
                    text = str(message.get("content"))
                    if text not in observed_tools:
                        observed_tools.append(text)
            for content in request["body"].get("contents", []):
                for part in content.get("parts", []):
                    if "functionResponse" in part:
                        text = json.dumps(part["functionResponse"], ensure_ascii=False)
                        if text not in observed_tools:
                            observed_tools.append(text)
    times = []
    waits = []
    for text in observed_tools:
        times.extend(float(v) for v in re.findall(r'\\*"unixSeconds\\*"\s*:\s*([0-9.]+)', text))
        waits.extend(float(v) for v in re.findall(r'\\*"elapsedSeconds\\*"\s*:\s*([0-9.]+)', text))
    times = list(dict.fromkeys(times))
    report["timeReadings"] = times
    report["completedWaits"] = waits
    report["timeSequenceVerified"] = len(times) == 2 and times[1]-times[0] >= 60 and bool(waits) and min(waits) >= 60
    report["success"] = (len(children) == 1 and all(c.get("status") == "completed" for c in children.values())
                         and not report.get("error") and not report["globalChats"] and report["timeSequenceVerified"])
    (root/"report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps({k: report[k] for k in ("identifier", "provider", "success", "modelRequests", "globalChats")}, ensure_ascii=False), flush=True)
    return 0 if report["success"] else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--seeds", type=Path)
    parser.add_argument("--identifier", default="banana")
    parser.add_argument("--clock-tools", action="store_true")
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--provider", default="qwen")
    args = parser.parse_args()
    if args.worker:
        return worker(args.output, args.provider)
    seed = next(s for s in json.loads(args.seeds.read_text()) if s["identifier"] == args.identifier)
    return run(args.output, seed, args.clock_tools)


if __name__ == "__main__":
    raise SystemExit(main())
