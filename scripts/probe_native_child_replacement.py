"""Test fresh native child generations on one live parent CLI.

This is a protocol feasibility probe, NOT YAAM compaction integration. The
scripted loopback model deliberately calls each CLI's native creation tool.
It proves the distinction between fresh creation and resume, and records that
creation necessarily takes a parent model turn. No existing chat is loaded.
"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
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

PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT))
from tests.fake_model_server import anthropic, chat_completions, gemini, _tool_names


def run(provider, root):
    root.mkdir(parents=True, exist_ok=False)
    for name in ("profile", "work", "tmp", "config"):
        (root / name).mkdir()
    nonce = uuid.uuid4().hex
    tokens = {name: name + "_" + nonce for name in ("PARENT", "OLD_CHILD", "SUMMARY", "REPLACE")}
    events, requests, sent, errors = [], [], [], []
    lock = threading.RLock()
    child_done = [threading.Event(), threading.Event()]
    spawned = set()

    def record(name, value):
        with lock, (root / name).open("a") as stream:
            stream.write(json.dumps(value, ensure_ascii=False) + "\n")

    def conversation(body):
        return body.get("contents") if provider == "antigravity" else body.get("messages")

    def native_creation(index):
        prompt = tokens["OLD_CHILD"] if index == 0 else tokens["SUMMARY"]
        if provider == "claude":
            return ["Agent", {"description": "Native generation " + str(index), "prompt": prompt,
                              "subagent_type": "general-purpose"}]
        if provider == "qwen":
            return ["agent", {"description": "Native generation " + str(index), "prompt": prompt,
                              "subagent_type": "general-purpose"}]
        if provider == "grok":
            return ["spawn_subagent", {"description": "Native generation " + str(index), "prompt": prompt,
                                       "subagent_type": "general-purpose", "run_in_background": False}]
        return ["invoke_subagent", {"Subagents": [{"TypeName": "replacement-probe", "Role": "Generation " + str(index),
                    "Prompt": prompt, "Model": "inherit"}], "toolAction": "Creating native generation",
                    "toolSummary": "Native generation probe"}]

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

        def do_GET(self):
            self.reply({"object": "list", "data": [{"id": "replacement-probe", "object": "model"}],
                "models": [{"name": "models/gemini-2.5-flash", "displayName": "Gemini",
                    "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
                    "inputTokenLimit": 1048576, "outputTokenLimit": 65536}]})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            if "count_tokens" in self.path or ":countTokens" in self.path:
                return self.reply({"input_tokens": 10, "totalTokens": 10})
            rendered = json.dumps(conversation(body))
            is_parent = tokens["PARENT"] in rendered
            generation = 1 if tokens["SUMMARY"] in rendered else 0
            is_child = not is_parent and (tokens["OLD_CHILD"] in rendered or tokens["SUMMARY"] in rendered)
            step = {"text": "ACK"}
            if is_child:
                step = {"text": "CHILD_GENERATION_" + str(generation) + "_DONE"}
                child_done[generation].set()
            elif is_parent and native_creation(0)[0] in _tool_names(body):
                generation = int(tokens["REPLACE"] in rendered)
                if generation not in spawned:
                    spawned.add(generation)
                    step = {"tool": native_creation(generation)}
                else:
                    child_done[generation].wait(timeout=15)
                    step = {"text": "PARENT_GENERATION_" + str(generation) + "_DONE"}
            entry = {"path": self.path, "parent": is_parent, "child": is_child,
                     "generation": generation, "body": body, "step": step}
            with lock:
                requests.append(entry)
                record("model.jsonl", entry)
                number = len(requests)
            responder = anthropic if provider == "claude" else gemini if provider == "antigravity" else chat_completions
            try:
                responder(self, body, step, number)
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    server_thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=.05))
    server_thread.start()
    base = "http://127.0.0.1:" + str(server.server_port)
    # These paths belong only to the new CLI subprocess and synthetic profile.
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG", "LC_ALL", "SHELL", "USER")}
    env.update(HOME=str(root / "profile"), TMPDIR=str(root / "tmp"))
    hook = root / "record_hook.py"
    hook.write_text("import json,sys\nevent=json.load(sys.stdin)\nwith open(sys.argv[1],'a') as out: out.write(json.dumps(event)+'\\n')\n")
    hook_command = shlex.join([sys.executable, "-I", "-B", str(hook), str(root / "hooks.jsonl")])
    if provider == "claude":
        env.update(CLAUDE_CONFIG_DIR=str(root / "config"), CLAUDE_SECURESTORAGE_CONFIG_DIR=str(root / "config"),
            ANTHROPIC_API_KEY="loopback-fixture-only", ANTHROPIC_BASE_URL=base,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", CLAUDE_CODE_DISABLE_AUTO_MEMORY="1",
            CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH="1", CLAUDE_CODE_SUBAGENT_MODEL_FORCE="1")
        settings = {"hooks": {name: [{"hooks": [{"type": "command", "command": hook_command}]}]
                              for name in ("SubagentStart", "SubagentStop")}}
        (root / "config/settings.json").write_text(json.dumps(settings))
        argv = ["claude", "--settings", str(root / "config/settings.json"), "--setting-sources", "",
                "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--verbose", "--print",
                "--input-format", "stream-json", "--output-format", "stream-json", "--permission-mode", "bypassPermissions"]
    elif provider == "qwen":
        env.update(QWEN_HOME=str(root / "config"), QWEN_RUNTIME_DIR=str(root / "runtime"), QWEN_CODE_DISABLE_UPDATE_CHECK="1")
        (root / "config/settings.json").write_text(json.dumps({"security": {"auth": {"selectedType": "openai"}},
            "env": {"OPENAI_API_KEY": "loopback-fixture-only", "OPENAI_BASE_URL": base + "/v1"}}))
        argv = ["qwen", "--input-format", "stream-json", "--output-format", "stream-json",
                "--auth-type", "openai", "--openai-api-key", "loopback-fixture-only", "--openai-base-url", base + "/v1",
                "--model", "replacement-probe", "--max-subagent-depth", "1", "--approval-mode", "default"]
    elif provider == "grok":
        env.update(GROK_HOME=str(root / "config"), GROK_AUTH_PATH=str(root / "config/auth.json"), DISABLE_TELEMETRY="1",
            GROK_MEMORY="0", GROK_MANAGED_MCPS_ENABLED="0", GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED="0")
        for vendor in ("CURSOR", "CLAUDE", "CODEX"):
            for feature in ("MCPS", "HOOKS", "SKILLS", "RULES", "AGENTS", "SESSIONS"):
                env[f"GROK_{vendor}_{feature}_ENABLED"] = "0"
        (root / "config/config.toml").write_text('[cli]\nauto_update = false\n[model.replacement-probe]\n'
            'model = "replacement-probe"\nbase_url = "' + base + '/v1"\napi_key = "loopback-fixture-only"\n'
            'api_backend = "chat_completions"\ncontext_window = 128000\n')
        argv = ["grok", "--permission-mode", "dontAsk", "agent", "--no-leader", "--model", "replacement-probe", "stdio"]
    else:
        config = root / "profile/.gemini/config"
        settings = root / "profile/.gemini/antigravity-cli"
        (config / "agents").mkdir(parents=True)
        settings.mkdir(parents=True)
        (settings / "settings.json").write_text(json.dumps({"modelProvider": "gemini", "showTips": False,
            "notifications": False, "toolPermission": "always-proceed"}))
        (config / "hooks.json").write_text(json.dumps({"replacement": {
            "PostInvocation": [{"type": "command", "command": hook_command}],
            "Stop": [{"type": "command", "command": hook_command}]}}))
        (config / "agents/replacement-probe.md").write_text("---\n" + json.dumps({"name": "replacement-probe",
            "description": "Native replacement fixture", "mainAgent": False, "subagent": True, "model": "inherit",
            "tools": []}) + "\n---\nSynthetic native child. Return the fixture answer.\n")
        env.update(AGY_CLI_DISABLE_AUTO_UPDATE="1", GEMINI_API_KEY="loopback-fixture-only", GOOGLE_GEMINI_BASE_URL=base)
        argv = ["agy", "--input-format", "stream-json", "--output-format", "stream-json",
                "--dangerously-skip-permissions", "--print-timeout", "45s"]
    argv[0] = shutil.which(argv[0])
    version_args = [argv[0], "version" if provider == "grok" else "--version"]
    version = subprocess.run(version_args, cwd=root / "work", env=env, text=True, capture_output=True, timeout=15).stdout.strip()
    process = subprocess.Popen(argv, cwd=root / "work", env=env, text=True, stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    inbox = queue.Queue()

    def read():
        for line in process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                record("unparsed.jsonl", {"line": line})
                continue
            events.append(event)
            record("events.jsonl", event)
            inbox.put(event)
        inbox.put(None)

    reader = threading.Thread(target=read)
    error_reader = threading.Thread(target=lambda: errors.append(process.stderr.read()))
    reader.start()
    error_reader.start()
    session_id = [None]

    def native_state():
        path = root / "hooks.jsonl"
        hooks = [json.loads(line) for line in path.read_text().splitlines() if line.strip()] if path.exists() else []
        if provider == "claude":
            identities = {h["agent_id"] for h in hooks if h.get("hook_event_name") == "SubagentStart" and h.get("agent_id")}
            terminal = {h["agent_id"] for h in hooks if h.get("hook_event_name") == "SubagentStop" and h.get("agent_id")}
        elif provider == "qwen":
            identities = {e["data"]["task_id"] for e in events if e.get("subtype") == "task_started" and e.get("data", {}).get("task_id")}
            terminal = {e["data"]["task_id"] for e in events if e.get("subtype") == "task_notification" and e.get("data", {}).get("task_id")}
        elif provider == "grok":
            updates = [e.get("params", {}).get("update", {}) for e in events]
            identities = {u["subagent_id"] for u in updates if u.get("sessionUpdate") == "subagent_spawned"}
            terminal = {u["subagent_id"] for u in updates if u.get("sessionUpdate") == "subagent_finished" and u.get("status") == "completed"}
        else:
            parent_ids = {e["result"]["conversation_id"] for e in events if e.get("event") == "result"}
            identities = {h["conversationId"] for h in hooks if h.get("conversationId") and h["conversationId"] not in parent_ids}
            terminal = {h["conversationId"] for h in hooks if h.get("conversationId") not in parent_ids and h.get("fullyIdle")}
        return identities, terminal

    def send(value):
        sent.append(value)
        record("sent.jsonl", value)
        process.stdin.write(json.dumps(value) + "\n")
        process.stdin.flush()

    def until(predicate, timeout=40):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            event = inbox.get(timeout=max(.01, deadline - time.monotonic()))
            if event is None:
                raise RuntimeError("CLI closed before required receipt")
            if event.get("session_id"):
                session_id[0] = event["session_id"]
            if event.get("type") == "control_request":
                request = event.get("request") or {}
                send({"type": "control_response", "response": {"subtype": "success", "request_id": event["request_id"],
                    "response": {"behavior": "allow", "updatedInput": request.get("input", {})}}})
            if event.get("method") == "session/request_permission" and "id" in event:
                option = next((o for o in event["params"].get("options", []) if o.get("kind") == "allow_once"), None)
                send({"jsonrpc": "2.0", "id": event["id"], "result": {"outcome": {"outcome": "selected",
                    "optionId": option["optionId"]} if option else {"outcome": "cancelled"}}})
            if predicate(event):
                return event
        raise TimeoutError("Native receipt deadline expired")

    def rpc(method, params):
        identity = uuid.uuid4().hex
        send({"jsonrpc": "2.0", "id": identity, "method": method, "params": params})
        event = until(lambda e: e.get("id") == identity)
        if event.get("error"):
            raise RuntimeError(json.dumps(event["error"]))
        return event.get("result") or {}

    report = {"provider": provider, "version": version, "pid": process.pid, "tokens": tokens,
        "scope": "Installed native CLI; deterministic loopback model; no YAAM replacement integration."}
    try:
        if provider == "grok":
            rpc("initialize", {"protocolVersion": 1, "clientInfo": {"name": "replacement-probe", "version": "1"},
                "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}})
            session_id[0] = rpc("session/new", {"cwd": str(root / "work"), "mcpServers": []})["sessionId"]
        elif provider in ("claude", "qwen"):
            send({"type": "control_request", "request_id": "initialize", "request": {"subtype": "initialize"}})
            report["initialize"] = until(lambda e: e.get("type") == "control_response")
        report["turns"] = []
        for index, prompt in enumerate((tokens["PARENT"], tokens["REPLACE"] + "\n" + tokens["SUMMARY"])):
            expected_result = "PARENT_GENERATION_" + str(index) + "_DONE"
            if provider == "grok":
                result = rpc("session/prompt", {"sessionId": session_id[0], "prompt": [{"type": "text", "text": prompt}]})
            elif provider == "antigravity":
                send({"event": "user", "message": {"content": prompt}})
                result = until(lambda e: e.get("event") == "result" and expected_result in json.dumps(e))
            else:
                send({"type": "user", "session_id": session_id[0], "parent_tool_use_id": None,
                      "message": {"role": "user", "content": prompt}, "uuid": str(uuid.uuid4())})
                result = until(lambda e: e.get("type") == "result" and not e.get("parent_tool_use_id") and expected_result in json.dumps(e))
            if not child_done[index].wait(timeout=5):
                raise RuntimeError("Native child never reached the model endpoint")
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                identities, terminal = native_state()
                if len(identities) == index + 1 and identities <= terminal:
                    break
                time.sleep(.02)
            else:
                raise RuntimeError("Native child terminal receipt absent")
            if index == 0:
                report["oldChildTerminalBeforeReplacement"] = True
            report["turns"].append({"result": result, "sessionId": session_id[0], "pidAlive": process.poll() is None})
        report["diagnosticsComplete"] = True
    except Exception as error:
        report["error"] = type(error).__name__ + ": " + str(error)
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            report["forcedShutdown"] = True
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=5)
        reader.join(timeout=3)
        error_reader.join(timeout=3)
        server.shutdown()
        server.server_close()
        server_thread.join(timeout=3)
        process.stdout.close()
        process.stderr.close()
    identities, terminal_ids = native_state()
    child_ids = sorted(identities)
    old = [r for r in requests if r["child"] and r["generation"] == 0]
    new = [r for r in requests if r["child"] and r["generation"] == 1]
    parents = [r for r in requests if r["parent"] and r["generation"] == 1]
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,stat=,command="], text=True).splitlines()
    remaining = [row.strip() for row in rows if len(row.split(None, 4)) == 5 and row.split(None, 4)[2] == str(process.pid)]
    checks = {"twoDifferentNativeChildren": len(child_ids) == 2,
        "bothChildrenTerminal": len(child_ids) == 2 and set(child_ids) <= terminal_ids,
        "oldTerminalBeforeReplacement": report.get("oldChildTerminalBeforeReplacement") is True,
        "originalChildObserved": bool(old), "replacementChildObserved": bool(new),
        "replacementContainsExactSummary": bool(new) and all(tokens["SUMMARY"] in json.dumps(conversation(r["body"])) for r in new),
        "replacementExcludesOldChildMemory": bool(new) and all(tokens["OLD_CHILD"] not in json.dumps(conversation(r["body"])) for r in new),
        "replacementExcludesParentMemory": bool(new) and all(tokens["PARENT"] not in json.dumps(conversation(r["body"])) for r in new),
        "parentHistoryPreserved": bool(parents) and all(tokens["PARENT"] in json.dumps(conversation(r["body"])) for r in parents),
        "parentTookReplacementModelTurn": any(r["parent"] and r["step"].get("tool") == native_creation(1) for r in requests),
        "sameParentProcessAlive": len(report.get("turns", [])) == 2 and all(t["pidAlive"] for t in report["turns"]),
        "sameChildModel": bool(old and new) and {r["path"] if provider == "antigravity" else r["body"].get("model") for r in old}
            == {r["path"] if provider == "antigravity" else r["body"].get("model") for r in new},
        "cleanShutdown": process.returncode == 0 and not report.get("forcedShutdown") and not remaining
            and not any(t.is_alive() for t in (reader, error_reader, server_thread))}
    report.update(checks=checks, passed=bool(report.get("diagnosticsComplete")) and all(checks.values()),
        childIds=child_ids, terminalIds=sorted(terminal_ids), exitCode=process.returncode, remainingProcessGroup=remaining,
        stderr="".join(errors), parentMutation="A parent model turn calls the native creation tool; parent context is appended, never reset.")
    (root / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: report.get(key) for key in ("provider", "passed", "checks", "error", "pid", "exitCode", "childIds")}), flush=True)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--provider", required=True, choices=("claude", "qwen", "grok", "antigravity"))
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    return int(not run(args.provider, args.output.resolve())["passed"])


if __name__ == "__main__":
    raise SystemExit(main())
