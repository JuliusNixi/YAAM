"""Probe the installed AGY CLI against a local scripted Gemini model.

All configuration, transcripts and MCP logs stay in a new output directory.
No login, user configuration, remote-control daemon or existing process is used.
"""
import argparse
import json
import os
import re
from pathlib import Path
import selectors
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tests.fake_model_server import gemini, _tool_names, _tool_schema, _results


def record(path, value):
    with path.open("a") as stream:
        stream.write(json.dumps(value, ensure_ascii=False) + "\n")


def hook(directory, post_invocation=False):
    event = json.load(sys.stdin)
    record(directory / "hooks.jsonl", {**event, **({"probeStage": "PostInvocation"} if post_invocation else {})})
    args = (event.get("toolCall") or {}).get("args") or {}
    # Candidate rewrite fields are observed, never treated as supported by YAAM.
    rewritten = {**args, "Arguments": {**args.get("Arguments", {}), "hookTicket": "HOOK_ONLY"}}
    scenario = (directory / "scenario.txt").read_text()
    if scenario in ("dynamic-hooks", "dynamic-kill", "hook-stop") and event.get("toolCall", {}).get("name") == "define_subagent":
        path = Path(event["artifactDirectoryPath"]) / ".agents/agents/probe-dynamic/agent.md"
        if path.exists():
            from engine.antigravity_agent_hooks import preserve_hooks
            preserve_hooks(event, os.environ["HOME"])
    if scenario == "hook-stop":
        target_file = directory / "stop-target.json"
        target = json.loads(target_file.read_text()).get("id") if target_file.exists() else None
        from engine.antigravity_stop import native_hook
        result = native_hook(directory / "native-stops", "post" if post_invocation else "stop", event)
        if result:
            (directory / "stop-issued.json").write_text(json.dumps(event))
            print(json.dumps(result))
            return
        if event.get("conversationId") == target and event.get("fullyIdle") is True:
            (directory / "stop-observed.json").write_text(json.dumps(event))
    if scenario == "rewrite":
        result = {"decision": "allow", "updatedInput": rewritten}
    elif scenario == "rewrite-nested":
        result = {"decision": "allow", "hookSpecificOutput": {"hookEventName": "PreToolUse", "updatedInput": rewritten}}
    else:
        result = {"decision": "allow"} if event.get("toolCall") and "error" not in event else {}
    print(json.dumps(result))


def mcp(directory):
    ident = str(os.getpid())
    record(directory / "mcp.jsonl", {"process": ident, "start": True, "callerEnv": {
        k: v for k, v in os.environ.items() if k.upper() in (
            "AGENT_ID", "CONVERSATION_ID", "SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID", "AGY_CONVERSATION_ID")}})
    for line in sys.stdin:
        value = json.loads(line)
        record(directory / "mcp.jsonl", {"process": ident, "request": value})
        if "id" not in value:
            continue
        method = value.get("method")
        if method == "initialize":
            result = {"protocolVersion": value.get("params", {}).get("protocolVersion", "2024-11-05"),
                      "capabilities": {"tools": {}}, "serverInfo": {"name": "probe", "version": "1"}}
        elif method == "tools/list":
            if os.environ.get("YAAM_NATIVE_MCP_METADATA_PROVIDER"):
                result = {"tools": [{"name": name, "description": "Native routing fixture", "inputSchema": schema} for name, schema in (
                    ("get_conversation_scope", {"type": "object", "properties": {}}),
                    ("read_authorized_file", {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}))]}
            else:
                result = {"tools": [{"name": "echo", "description": "Return a probe marker", "inputSchema": {
                    "type": "object", "properties": {"marker": {"type": "string"}}, "required": ["marker"]}}]}
        elif method == "tools/call":
            if os.environ.get("YAAM_NATIVE_MCP_METADATA_PROVIDER"):
                from engine.native_mcp_routing import _request, URL_ENV, TOKEN_ENV
                params = value["params"]
                try:
                    response = _request(os.environ[URL_ENV], os.environ[TOKEN_ENV], "/redeem", {
                        "server": "YAAM_conversation_isolation_sys", "tool": params["name"],
                        "arguments": params.get("arguments", {}), "ticket": params.get("_meta", {})})
                    result = {"content": [{"type": "text", "text": json.dumps(response)}]}
                except ValueError as error:
                    result = {"isError": True, "content": [{"type": "text", "text": str(error)}]}
                record(directory / "routed-results.jsonl", {"metadata": params.get("_meta"), "name": params["name"], "result": result})
            else:
                result = {"content": [{"type": "text", "text": json.dumps(value.get("params", {}).get("arguments"))}]}
        else:
            result = {}
        print(json.dumps({"jsonrpc": "2.0", "id": value["id"], "result": result}), flush=True)


def run(args):
    directory = args.output.resolve()
    directory.mkdir(parents=True, exist_ok=False)
    os.chmod(directory, 0o700)
    (directory / "scenario.txt").write_text(args.scenario)
    private = directory / "home"
    config = private / ".gemini/config"
    settings = private / ".gemini/antigravity-cli"
    workspace = directory / "work"
    for path in (config, settings, workspace, directory / "tmp"):
        path.mkdir(parents=True, exist_ok=True)
    command = [sys.executable, str(Path(__file__).resolve())]
    mcp_config = {"command": command[0], "args": command[1:] + ["--mcp", str(directory)]}
    router = None
    if args.route:
        from engine.antigravity_mcp import AntigravityMCPRouter
        from engine.chat_scope import build_chat_scope
        from engine.project_layout import chat_file
        parent_path = chat_file(workspace, "parent")
        parent_path.parent.mkdir(parents=True)
        parent_path.write_text(json.dumps({"id": "parent", "messages": [{"role": "user", "content": "PRIVATE_PARENT_FIXTURE"}]}))
        router = AntigravityMCPRouter(build_chat_scope({"conversationId": "parent"}, workspace))
        mcp_config["env"] = router.env()
    (config / "mcp_config.json").write_text(json.dumps({"mcpServers": {
        "YAAM_conversation_isolation_sys" if args.route else "probe": mcp_config}}))
    (settings / "settings.json").write_text(json.dumps({"modelProvider": "gemini", "showTips": False,
        "notifications": False, "toolPermission": "always-proceed"}))
    hook_command = shlex.join(command + ["--hook", str(directory)])
    (config / "hooks.json").write_text(json.dumps({"probe": {
        "PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": hook_command}]}],
        "PostToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": hook_command}]}],
        "PostInvocation": [{"type": "command", "command": shlex.join(command + ["--post-invocation", str(directory)])}],
        "Stop": [{"type": "command", "command": hook_command}],
    }}))
    # JSON is valid YAML; keep the CLI's documented per-agent MCP shape.
    agents = config / "agents"
    agents.mkdir()
    child = {"name": "probe-child", "description": "Isolated protocol fixture child", "mainAgent": False,
        "subagent": True, "model": "inherit", "tools": ["run_command"],
        "mcpServers": [{"name": "child-probe", **mcp_config}]}
    (agents / "probe-child.md").write_text("---\n" + json.dumps(child) + "\n---\nPROBE_CHILD_SYSTEM\n")
    lock = threading.Lock()
    state = {"requests": 0}
    child_done = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, payload, status=200):
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self.reply({"models": [{"name": "models/gemini-2.5-flash", "displayName": "Gemini",
                "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
                "inputTokenLimit": 1048576, "outputTokenLimit": 65536}]})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
            with lock:
                state["requests"] += 1
                number = state["requests"]
                record(directory / "model.jsonl", {"number": number, "path": self.path, "body": body})
            if ":countTokens" in self.path:
                return self.reply({"totalTokens": 10})
            names = _tool_names(body)
            step = {"text": "PROBE_DONE"}
            if names and args.scenario in ("rewrite", "rewrite-nested", "mcp") and _results(body) == 0:
                step = {"mcp": ["probe", "echo", {"marker": "MODEL_ONLY"}]}
            elif names and args.scenario in ("child", "self", "research", "dynamic", "dynamic-hooks", "dynamic-kill", "hook-stop"):
                dynamic = args.scenario.startswith("dynamic") or args.scenario == "hook-stop"
                is_child = any("PROBE_CHILD_INPUT" in part.get("text", "")
                    for content in body.get("contents", []) if content.get("role") == "user"
                    for part in content.get("parts", []))
                if is_child:
                    resumed = any("PROBE_CHILD_RESUME" in part.get("text", "")
                        for content in body.get("contents", []) if content.get("role") == "user"
                        for part in content.get("parts", []))
                    if args.scenario == "hook-stop" and resumed:
                        step = {"text": "PROBE_CHILD_RESUMED"}
                        child_done.set()
                    elif args.route and _results(body) == 0:
                        step = {"mcp": ["YAAM_conversation_isolation_sys", "get_conversation_scope", {}]}
                    elif args.route and _results(body) == 1:
                        step = {"mcp": ["YAAM_conversation_isolation_sys", "read_authorized_file", {"path": str(parent_path)}]}
                    elif _results(body) == 0:
                        step = {"mcp": ["probe" if dynamic or args.scenario in ("self", "research") else "child-probe",
                            "echo", {"marker": "CHILD_CALL"}]}
                    elif _results(body) == 1 and args.scenario == "child":
                        step = {"mcp": ["probe", "echo", {"marker": "CHILD_SHARED_CALL"}]}
                    else:
                        child_done.set()
                        step = {"text": "PROBE_CHILD_DONE"}
                elif dynamic and _results(body) == 0:
                    step = {"tool": ["define_subagent", {"name": "probe-dynamic", "description": "Native MCP fixture",
                        "system_prompt": "PROBE_CHILD_SYSTEM", "enable_mcp_tools": True,
                        "toolAction": "Defining protocol fixture", "toolSummary": "Native protocol fixture"}]}
                elif _results(body) == (1 if dynamic else 0):
                    step = {"tool": ["invoke_subagent", {"Subagents": [{"TypeName": "probe-child",
                        "Role": "Native protocol fixture", "Prompt": "PROBE_CHILD_INPUT", "Model": "inherit"}],
                        "toolAction": "Probing native child", "toolSummary": "Native protocol fixture"}]}
                    if dynamic:
                        step["tool"][1]["Subagents"] = [{"TypeName": "probe-dynamic", "Role": "Native fixture " + str(n),
                            "Prompt": "PROBE_CHILD_INPUT " + str(n), "Model": "inherit"} for n in ((1,) if args.scenario == "hook-stop" else (1, 2))]
                    elif args.scenario in ("self", "research"):
                        step["tool"][1]["Subagents"][0]["TypeName"] = args.scenario
                else:
                    if args.scenario == "hook-stop" and _results(body) == 2:
                        deadline = time.monotonic() + 10
                        while not (directory / "stop-observed.json").exists() and time.monotonic() < deadline:
                            time.sleep(0.05)
                        target = json.loads((directory / "stop-target.json").read_text())["id"]
                        step = {"tool": ["send_message", {"Recipient": target, "Message": "PROBE_CHILD_RESUME",
                            "toolAction": "Resuming same child", "toolSummary": "Native stop resume fixture"}]}
                    else:
                        child_done.wait(timeout=10)
                    if args.scenario == "dynamic-kill" and _results(body) == 2:
                        identities = [entry["conversationId"] for entry in (
                            json.loads(line) for line in (directory / "hooks.jsonl").read_text().splitlines())
                            if entry.get("toolCall", {}).get("name") == "call_mcp_tool"]
                        step = {"tool": ["manage_subagents", {"Action": "kill", "ConversationIds": identities[:1],
                            "toolAction": "Testing native receipt", "toolSummary": "Native termination receipt"}]}
            gemini(self, body, step, number)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    binary = shutil.which("agy")
    if not binary:
        raise RuntimeError("agy is not installed")
    # Allowlist the process environment. Existing accounts and YAAM transport
    # credentials are absent; a fake key only contacts our loopback endpoint.
    env = {key: os.environ[key] for key in ("PATH", "LANG", "LC_ALL", "SYSTEMROOT") if key in os.environ}
    env.update(HOME=str(private), TMPDIR=str(directory / "tmp"), AGY_CLI_DISABLE_AUTO_UPDATE="1",
        GEMINI_API_KEY="fake-key", GOOGLE_GEMINI_BASE_URL=f"http://127.0.0.1:{server.server_port}")
    argv = [binary, "--input-format", "stream-json", "--output-format", "stream-json",
        "--dangerously-skip-permissions", "--print-timeout", "30s"]
    started = time.monotonic()
    process = subprocess.Popen(argv, cwd=workspace, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, text=True, start_new_session=True)
    stdout_lines, stderr_lines = [], []
    def observe_stdout():
        for line in process.stdout:
            stdout_lines.append(line)
            if args.scenario == "hook-stop":
                event = json.loads(line)
                for child in event.get("step_update", {}).get("subagent_info", {}).get("subagents", []):
                    (directory / "stop-target.json").write_text(json.dumps({"id": child["conversation_id"]}))
                    from engine.antigravity_stop import entry, write
                    with entry(directory / "native-stops", child["conversation_id"]) as pending_path:
                        if not pending_path.exists():
                            write(pending_path, {"phase": "requested", "controlId": "live-probe", "expires": time.time() + 30})
            if router is not None:
                event = json.loads(line)
                if event.get("event") == "init":
                    router.scope["native_parent_agent_id"] = event["conversation_id"]
                for child in event.get("step_update", {}).get("subagent_info", {}).get("subagents", []):
                    from engine.subagent_scope import capture_subagent_scope, persist_subagent_scope
                    snapshot = capture_subagent_scope(router.scope, child["conversation_id"], provider="antigravity")
                    persist_subagent_scope(workspace, snapshot["childChatId"], snapshot)
                    path = chat_file(workspace, snapshot["childChatId"])
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(json.dumps({"id": snapshot["childChatId"], "messages": [], "subagentOrigin": {
                        "chatId": "parent", "id": child["conversation_id"]}}))
    stdout_thread = threading.Thread(target=observe_stdout)
    stderr_thread = threading.Thread(target=lambda: stderr_lines.extend(process.stderr.readlines()))
    stdout_thread.start()
    stderr_thread.start()
    timed_out = False
    try:
        if args.scenario == "control":
            value = {"event": "control_request", "request": {"subtype": "interrupt"}, "request_id": "probe"}
        else:
            value = {"event": "user", "message": {"content": "PROBE_PARENT_INPUT"}}
        process.stdin.write(json.dumps(value) + "\n")
        process.stdin.close()
        process.wait(timeout=45)
    except subprocess.TimeoutExpired:
        timed_out = True
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        # Reap any fixture MCP descendants still holding the process group.
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        stdout_thread.join(timeout=5)
        stderr_thread.join(timeout=5)
        if stdout_thread.is_alive() or stderr_thread.is_alive():
            raise RuntimeError("Fixture pipe readers did not finish")
        process.stdout.close()
        process.stderr.close()
        if router:
            router.close()
    stdout, stderr = "".join(stdout_lines), "".join(stderr_lines)
    (directory / "stdout.jsonl").write_text(stdout)
    (directory / "stderr.txt").write_text(stderr)
    rows = subprocess.check_output(["ps", "-axo", "pid=,pgid=,stat="], text=True).splitlines()
    remaining = [r.strip() for r in rows if len(r.split()) >= 3 and r.split()[1] == str(process.pid)]
    report = {"version": subprocess.check_output([binary, "--version"], text=True).strip(), "scenario": args.scenario,
        "pid": process.pid, "returncode": process.returncode, "timedOut": timed_out,
        "seconds": round(time.monotonic() - started, 3), "modelRequests": state["requests"],
        "remainingOwnedProcesses": remaining}
    (directory / "report.json").write_text(json.dumps(report, indent=2))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--route", action="store_true", help="Route native child metadata through the actual YAAM host router")
    parser.add_argument("--scenario", choices=("baseline", "rewrite", "rewrite-nested", "mcp", "control", "child", "self", "research", "dynamic", "dynamic-hooks", "dynamic-kill", "hook-stop"), default="baseline")
    parser.add_argument("--hook", type=Path)
    parser.add_argument("--mcp", type=Path)
    parser.add_argument("--post-invocation", type=Path)
    args = parser.parse_args()
    if args.hook:
        hook(args.hook)
    elif args.mcp:
        mcp(args.mcp)
    elif args.post_invocation:
        hook(args.post_invocation, post_invocation=True)
    elif args.output:
        run(args)
    else:
        parser.error("--output is required")
