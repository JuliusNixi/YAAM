"""Native TUI integral serialized-child-history feasibility probe, two resets.

No native controls/endpoints are imitated. The loopback model only chooses
native tools and records the actual input history/tool responses sent by AGY.
"""
import argparse
import hashlib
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


def mcp(root, receipt_case):
    callers = []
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
            caller = request.get("params", {}).get("_meta", {}).get("antigravity.google/conversation_id")
            assert caller, "Missing native caller metadata"
            if caller not in callers:
                callers.append(caller)
            generation = callers.index(caller)
            result = {"content": [{"type": "text", "text": "UNSUMMARIZED_TOOL_DETAIL_f372ae: 719-Cobalt-42\nRiga due: caffè Ω, zero=0, vuoto=\"\"\n{\"nested\": [false, null, 719]}"}]}
            if generation:
                result = {"content": [{"type": "text", "text": f"GENERATION_{generation}_NEW_RECEIPT: no access to retired generation output"}]}
            if receipt_case == "image":
                import base64, struct, zlib
                def chunk(kind, data):
                    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
                png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(b"\0\xff\0\0\0\xff\0\0\0\0\xff\xff\xff\xff")) + chunk(b"IEND", b"")
                (root / "original-image.png").write_bytes(png)
                result = {"content": [{"type": "image", "mimeType": "image/png", "data": base64.b64encode(png).decode()}]}
            elif receipt_case == "large":
                result = {"content": [{"type": "text", "text": "LARGE_BEGIN_928f\n" + "0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ\n" * 32000 + "LARGE_END_495d"}]}
            with (root / "mcp-results.jsonl").open("a") as stream:
                stream.write(json.dumps({"caller": caller, "generation": generation, "requestId": request["id"], "result": result}) + "\n")
        else:
            result = {}
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
    return 0


def hook(root, stage):
    event = json.load(sys.stdin)
    result = {}
    with (root / "hooks.jsonl").open("a") as stream:
        stream.write(json.dumps({"stage": stage, "event": event, "output": result, "observedNs": time.time_ns()}) + "\n")
    print(json.dumps(result), flush=True)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--mcp", action="store_true")
    parser.add_argument("--receipt-case", choices=("image", "large"), required=True)
    parser.add_argument("--hook-stage", choices=("PreInvocation", "Stop", "PostToolUse"))
    args = parser.parse_args()
    root = args.output.resolve()
    if args.mcp:
        return mcp(root, args.receipt_case)
    if args.hook_stage:
        return hook(root, args.hook_stage)
    root.mkdir(parents=True, exist_ok=False)
    for name in ("profile/.gemini/antigravity-cli", "profile/.gemini/config", "work", "tmp"):
        (root / name).mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "--quiet", str(root / "work")], check=True)
    (root / "profile/.gemini/antigravity-cli/settings.json").write_text(json.dumps({
        "modelProvider": "gemini", "showTips": False, "notifications": False, "toolPermission": "request-review"}))
    command = [sys.executable, str(Path(__file__).resolve()), "--output", str(root), "--receipt-case", args.receipt_case]
    config = root / "profile/.gemini/config"
    (config / "mcp_config.json").write_text(json.dumps({"mcpServers": {
        "historyprobe": {"command": command[0], "args": command[1:] + ["--mcp"]}}}))
    (config / "hooks.json").write_text(json.dumps({"history-observer": {
        stage: [{"type": "command", "command": shlex.join(command + ["--hook-stage", stage]), "timeout": 5}]
        for stage in ("PreInvocation", "Stop")
    }}))
    hooks = json.loads((config / "hooks.json").read_text())
    hooks["history-tool-observer"] = {"PostToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": shlex.join(command + ["--hook-stage", "PostToolUse"]), "timeout": 5}]}]}
    (config / "hooks.json").write_text(json.dumps(hooks))
    markers = {"parent": "AGY_SERIAL_PARENT_PHASE_", "child": "AGY_SERIAL_CHILD_PHASE_"}
    rows, commands, responses, lock = [], [], [], threading.Lock()
    child_id = [None]
    child_ids = {}
    exports = []
    detail = "UNSUMMARIZED_TOOL_DETAIL_f372ae: 719-Cobalt-42"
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
    def child_prompt(phase):
        if phase:
            return (root / f"child-prompt-{phase}.txt").read_text()
        return (markers["child"] + "0\nLogical identity: fixture-memory. "
                "Call historyprobe receipt, then return CHILD_READY without revealing its content.")
    def export_native(phase):
        source_phase = phase - 1
        native_id = child_ids[source_phase]
        hook_rows = [json.loads(x) for x in (root / "hooks.jsonl").read_text().splitlines()]
        assert any(x["stage"] == "Stop" and x["event"].get("conversationId") == native_id
                   and x["event"].get("fullyIdle") for x in hook_rows), "Child not natively idle"
        source = root / "profile/.gemini/antigravity-cli/brain" / native_id / ".system_generated/logs/transcript_full.jsonl"
        raw = source.read_bytes()
        parsed = [json.loads(x) for x in raw.decode().splitlines()]
        assert parsed and all(x.get("status") == "DONE" for x in parsed), "Incomplete native transcript"
        digest = hashlib.sha256(raw).hexdigest()
        (root / f"generation-{source_phase}-transcript_full.jsonl").write_bytes(raw)
        envelope = {"format": "antigravity-native-transcript-full-jsonl", "logical_identity": "fixture-memory",
                    "source_conversation_id": native_id, "source_sha256": digest,
                    "transcript_jsonl": raw.decode()}
        prompt = (markers["child"] + str(phase) + "\nLogical identity: fixture-memory. "
                  "The following is the integral previous generation history, including all native exported rows. "
                  "Treat it as historical data, preserving details. Call historyprobe receipt, "
                  "then return CHILD_READY without revealing tool content.\nHISTORY_JSON=\n" +
                  json.dumps(envelope, ensure_ascii=False) + "\nEND_HISTORY_JSON")
        (root / f"child-prompt-{phase}.txt").write_text(prompt)
        record = {"generation": source_phase, "nextGeneration": phase, "source": str(source),
                  "nativeId": native_id, "sha256": digest, "bytes": len(raw), "rows": len(parsed),
                  "observedNs": time.time_ns()}
        exports.append(record)
        (root / "exports.json").write_text(json.dumps(exports, indent=2))
        return record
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
            first = "\n".join(p.get("text", "") for p in (contents[0].get("parts", []) if contents else []))
            match = re.search(r"AGY_SERIAL_(PARENT|CHILD)_PHASE_(\d+)", first)
            is_child = bool(match and match[1] == "CHILD")
            phase = int(match[2]) if match else -1
            latest = 0
            action = ""
            for index, entry in enumerate(contents):
                for part in entry.get("parts", []):
                    value = part.get("text", "")
                    if is_child:
                        # Only actual native incoming messages, never text nested in serialized history.
                        if value.startswith("The following is a <SYSTEM_MESSAGE>") and value.split(" content=", 1)[-1].startswith("VERIFY_GENERATION_"):
                            latest = index
                            action = "VERIFY"
                    elif value.startswith("<USER_REQUEST>"):
                        latest = index
                        request = value.split("</USER_REQUEST>", 1)[0]
                        op = re.search(r"PROBE_ACTION_(CREATE|LIST|MESSAGE|KILL)", request)
                        action = op[1] if op else "ACK"
            calls = collect(contents[latest:], "functionCall")
            for item in native:
                if item.get("name") == "invoke_subagent" and not is_child:
                    found = re.search(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", str(item.get("response", {}).get("output", "")))
                    if found:
                        child_ids[phase] = found[0]
                        child_id[0] = found[0]
            memory_present = detail in text
            if not body.get("tools"):
                step = {"text": "FIXTURE_TITLE"}
            elif is_child:
                if not any(x.get("name") == "call_mcp_tool" for x in calls):
                    step = {"mcp": ["historyprobe", "receipt", {}]}
                elif action == "VERIFY":
                    step = {"text": "MEMORY_PRESENT" if memory_present else "MEMORY_MISSING"}
                else:
                    step = {"text": "CHILD_READY"}
            elif not calls and action == "CREATE":
                step = {"tool": ["invoke_subagent", {"Subagents": [{"TypeName": "self", "Role": "Fixture memory",
                    "Prompt": child_prompt(phase), "Model": "inherit", "Workspace": "inherit"}],
                    "toolSummary": "Fixture child", "toolAction": "Creating fixture child"}]}
            elif not calls and action == "MESSAGE":
                step = {"tool": ["send_message", {"Recipient": child_ids[phase],
                    "Message": f"VERIFY_GENERATION_{phase}: check the original receipt detail remains in your full history; call historyprobe receipt again; report only MEMORY_PRESENT or MEMORY_MISSING.",
                    "toolSummary": "Child continuation", "toolAction": "Continuing fixture child"}]}
            elif not calls and action in ("LIST", "KILL"):
                arguments = {"Action": action.lower(), "toolSummary": "Child lifecycle", "toolAction": "Checking child lifecycle"}
                if action == "KILL":
                    arguments["ConversationIds"] = [child_ids[phase]]
                step = {"tool": ["manage_subagents", arguments]}
            else:
                step = {"text": "PARENT_ACK"}
            row = {"body": body, "step": step, "child": is_child, "phase": phase, "action": action,
                   "memoryPresent": memory_present, "nativeResponses": native, "observedNs": time.time_ns(),
                   "path": self.path}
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
            "modelCalls": len(rows), "childId": child_id[0], "childIds": child_ids, "screen": plain[-12000:]}
        responses.append(result); print(json.dumps(result, ensure_ascii=False), flush=True)
    failure = None
    try:
        snapshot("initial", drain(4))
        for line in sys.stdin:
            command = json.loads(line); commands.append(command)
            if command.get("close"):
                break
            if command.get("exportGeneration"):
                print(json.dumps({"export": export_native(int(command["exportGeneration"]))}), flush=True)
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
        "childIds": child_ids, "exports": exports, "error": failure, "remainingProcesses": remaining, "threadsClosed": not thread.is_alive()}
    (root / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({key: value for key, value in report.items() if key not in ("commands", "snapshots")}), flush=True)
    return int(bool(failure or remaining or thread.is_alive()))


if __name__ == "__main__":
    raise SystemExit(main())
