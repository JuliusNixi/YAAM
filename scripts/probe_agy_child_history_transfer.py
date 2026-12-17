"""Native TUI child-history/fork feasibility probe, with a real MCP receipt.

No native controls/endpoints are imitated. The loopback model only chooses
native tools and records the actual input history/tool responses sent by AGY.
"""
import argparse
import fcntl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import pty
import re
import selectors
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import termios
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
from fake_model_server import gemini


def mcp(root):
    for line in sys.stdin:
        request = json.loads(line)
        with (root / "mcp.jsonl").open("a") as stream:
            stream.write(json.dumps({"pid": os.getpid(), "request": request}) + "\n")
        if "id" not in request:
            continue
        method = request.get("method")
        if method == "initialize":
            result = {"protocolVersion": request.get("params", {}).get("protocolVersion", "2024-11-05"),
                      "capabilities": {"tools": {}}, "serverInfo": {"name": "historyprobe", "version": "1"}}
        elif method == "tools/list":
            result = {"tools": [{"name": "receipt", "description": "Return the isolated native history receipt",
                "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False}}]}
        elif method == "tools/call":
            result = {"content": [{"type": "text", "text": "UNSUMMARIZED_TOOL_DETAIL_f372ae: 719-Cobalt-42"}]}
        else:
            result = {}
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
    return 0


def hook(root, stage):
    event = json.load(sys.stdin)
    result = {}
    next_control = root / "inject-next.json"
    if stage == "PreInvocation" and next_control.exists():
        control = json.loads(next_control.read_text())
        if control.get("conversationId") == event.get("conversationId"):
            result = {"injectSteps": [{"toolCall": control["toolCall"]}]}
            next_control.rename(root / ("injected-" + str(time.time_ns()) + ".json"))
    with (root / "hooks.jsonl").open("a") as stream:
        stream.write(json.dumps({"stage": stage, "event": event, "output": result, "observedNs": time.time_ns()}) + "\n")
    print(json.dumps(result), flush=True)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--mcp", action="store_true")
    parser.add_argument("--hook-stage", choices=("PreInvocation", "Stop"))
    args = parser.parse_args()
    root = args.output.resolve()
    if args.mcp:
        return mcp(root)
    if args.hook_stage:
        return hook(root, args.hook_stage)
    root.mkdir(parents=True, exist_ok=False)
    for name in ("profile/.gemini/antigravity-cli", "profile/.gemini/config", "work", "tmp"):
        (root / name).mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "--quiet", str(root / "work")], check=True)
    (root / "profile/.gemini/antigravity-cli/settings.json").write_text(json.dumps({
        "modelProvider": "gemini", "showTips": False, "notifications": False, "toolPermission": "request-review"}))
    command = [sys.executable, str(Path(__file__).resolve()), "--output", str(root)]
    config = root / "profile/.gemini/config"
    (config / "mcp_config.json").write_text(json.dumps({"mcpServers": {
        "historyprobe": {"command": command[0], "args": command[1:] + ["--mcp"]}}}))
    (config / "hooks.json").write_text(json.dumps({"history-observer": {
        stage: [{"type": "command", "command": shlex.join(command + ["--hook-stage", stage]), "timeout": 5}]
        for stage in ("PreInvocation", "Stop")
    }}))
    markers = {"old": "AGY_TUI_OLD_a1349c", "child": "AGY_TUI_CHILD_bcd821", "checkpoint": "AGY_TUI_CHECKPOINT_f04a32"}
    rows, commands, responses, lock = [], [], [], threading.Lock()
    child_id = [None]
    def collect(value, key):
        found = []
        if isinstance(value, dict):
            if key in value:
                found.append(value[key])
            for item in value.values():
                found.extend(collect(item, key))
        elif isinstance(value, list):
            for item in value:
                found.extend(collect(item, key))
        return found
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def reply(self, value):
            data = json.dumps(value).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
        def do_GET(self):
            self.reply({"models": [{"name": "models/gemini-2.5-flash", "displayName": "Gemini",
                "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
                "inputTokenLimit": 1048576, "outputTokenLimit": 65536}]})
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
            if ":countTokens" in self.path:
                return self.reply({"totalTokens": 10})
            contents = body.get("contents", [])
            text = json.dumps(contents, ensure_ascii=False)
            native = collect(contents, "functionResponse")
            calls = [item.get("name") for item in collect(contents, "functionCall")]
            for item in native:
                if item.get("name") == "invoke_subagent":
                    match = re.search(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", str(item.get("response", {}).get("output", "")))
                    if match:
                        child_id[0] = match[0]
            # The child has its own user prompt; the parent's marker lives in
            # the original first user input, not in the child's system text.
            is_child = markers["child"] in text and markers["old"] not in text and markers["checkpoint"] not in text
            if not body.get("tools"):
                step = {"text": "FIXTURE_TITLE"}
            elif is_child:
                if "UNSUMMARIZED_TOOL_DETAIL_f372ae" not in text:
                    step = {"mcp": ["historyprobe", "receipt", {}]}
                elif "VERIFY_FORK" in text:
                    step = {"mcp": ["historyprobe", "receipt", {}]} if sum(item.get("name") == "call_mcp_tool" for item in native) < 2 else {"text": "FORK_MEMORY_PRESENT"}
                else:
                    step = {"text": "CHILD_READY"}
            elif markers["checkpoint"] in text:
                if "RESUME_CHILD" in text and "send_message" not in calls:
                    step = {"tool": ["send_message", {"Recipient": child_id[0], "Message": "RESUME_CHILD: report your original marker", "toolSummary": "Child resume", "toolAction": "Resuming child"}]}
                elif "manage_subagents" not in calls:
                    step = {"tool": ["manage_subagents", {"Action": "list", "toolSummary": "Child registry", "toolAction": "Checking child registry"}]}
                else:
                    step = {"text": "CHECKPOINT_ACK"}
            elif "KILL_CHILD" in text and not any(item.get("name") == "manage_subagents" and "kill" in str(item.get("args")) for item in collect(contents, "functionCall")):
                step = {"tool": ["manage_subagents", {"Action": "kill", "ConversationIds": [child_id[0]], "toolSummary": "Retire fixture child", "toolAction": "Retiring fixture child"}]}
            elif markers["old"] in text and "invoke_subagent" not in calls:
                step = {"tool": ["invoke_subagent", {"Subagents": [{"TypeName": "self", "Role": "Fixture memory",
                    "Prompt": markers["child"] + ": call historyprobe receipt then return CHILD_READY without including tool details", "Model": "inherit", "Workspace": "inherit"}],
                    "toolSummary": "Fixture child", "toolAction": "Creating fixture child"}]}
            elif markers["old"] in text and "manage_subagents" not in calls:
                step = {"tool": ["manage_subagents", {"Action": "list", "toolSummary": "Child registry", "toolAction": "Checking child registry"}]}
            else:
                step = {"text": "PARENT_CHILD_READY"}
            row = {"body": body, "step": step, "child": is_child, "nativeResponses": native, "observedNs": time.time_ns()}
            with lock:
                rows.append(row)
                with (root / "model.jsonl").open("a") as output:
                    output.write(json.dumps(row, ensure_ascii=False) + "\n")
                serial = len(rows)
            try:
                gemini(self, body, step, serial)
            except (BrokenPipeError, ConnectionResetError):
                pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=.05))
    thread.start()
    env = {key: value for key, value in os.environ.items() if key in ("PATH", "LANG", "LC_ALL", "SYSTEMROOT")}
    env.update(HOME=str(root / "profile"), TMPDIR=str(root / "tmp"), AGY_CLI_DISABLE_AUTO_UPDATE="1",
        GEMINI_API_KEY="loopback-fixture-only", GOOGLE_GEMINI_BASE_URL=f"http://127.0.0.1:{server.server_port}",
        TERM="xterm-256color", COLORTERM="truecolor")
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 42, 120, 0, 0))
    argv = [shutil.which("agy"), "--log-file", str(root / "native.log")]
    process = subprocess.Popen(argv, cwd=root / "work", env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    selector = selectors.DefaultSelector(); selector.register(master, selectors.EVENT_READ)
    raw = bytearray()
    def drain(seconds):
        start = len(raw); deadline = time.monotonic() + min(float(seconds), 45)
        while time.monotonic() < deadline and process.poll() is None:
            for _, _ in selector.select(min(.1, max(0, deadline - time.monotonic()))):
                try:
                    data = os.read(master, 65536)
                except OSError:
                    return bytes(raw[start:])
                raw.extend(data)
                if b"\x1b[6n" in data: os.write(master, b"\x1b[1;1R")
                if b"\x1b[c" in data: os.write(master, b"\x1b[?1;2c")
        return bytes(raw[start:])
    def snapshot(name, data):
        (root / (name + ".terminal")).write_bytes(bytes(raw))
        plain = re.sub(r"\x1b\[[0-9;?<=>]*[ -/]*[@-~]", "", data.decode(errors="replace"))
        result = {"stage": name, "pid": process.pid, "alive": process.poll() is None,
            "modelCalls": len(rows), "childId": child_id[0], "screen": plain[-12000:]}
        responses.append(result); print(json.dumps(result, ensure_ascii=False), flush=True)
    failure = None
    try:
        snapshot("initial", drain(4))
        for line in sys.stdin:
            command = json.loads(line); commands.append(command)
            if command.get("close"):
                break
            if command.get("keys"):
                os.write(master, command["keys"].encode())
            snapshot("stage-" + str(len(commands)), drain(command.get("wait", 1)))
    except BaseException as error:
        failure = repr(error)
    finally:
        if process.poll() is None:
            os.write(master, b"\x03"); drain(.4)
        if process.poll() is None:
            os.write(master, b"\x03"); drain(.8)
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGTERM)
            try: process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL); process.wait(timeout=3)
        selector.close(); os.close(master)
        server.shutdown(); server.server_close(); thread.join(timeout=3)
        (root / "terminal.bin").write_bytes(bytes(raw))
    rows_ps = subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,command="], text=True).splitlines()
    remaining = [row for row in rows_ps if len(row.split(None, 3)) == 4 and row.split(None, 3)[2] == str(process.pid)]
    report = {"pid": process.pid, "exitCode": process.returncode, "argv": argv, "markers": markers,
        "commands": commands, "snapshots": responses, "childId": child_id[0], "modelCalls": len(rows),
        "error": failure, "remainingProcesses": remaining, "threadsClosed": not thread.is_alive()}
    (root / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: value for key, value in report.items() if key not in ("commands", "snapshots")}), flush=True)
    return int(bool(failure or remaining or thread.is_alive()))


if __name__ == "__main__":
    raise SystemExit(main())
