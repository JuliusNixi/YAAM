"""Probe AGY compact with default permissions and no model/effort override.

Derived from the existing context probe; does not repeat clear/rewind.
"""
import argparse
import pty
import termios
import fcntl
import struct
import selectors
import time
import json
import os
from pathlib import Path
import queue
import shutil
import signal
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
from fake_model_server import gemini


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--command", default="/rewind")
    args = parser.parse_args()
    root = args.output.resolve()
    root.mkdir(parents=True, exist_ok=False)
    config = root / "profile/.gemini/antigravity-cli"
    config.mkdir(parents=True)
    (root / "work").mkdir()
    (root / "tmp").mkdir()
    (config / "settings.json").write_text(json.dumps({"modelProvider": "gemini", "showTips": False,
        "notifications": False, "toolPermission": "request-review"}))
    requests, events, received, errors = [], [], queue.Queue(), []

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
            self.reply({"models": [{"name": "models/gemini-2.5-flash", "displayName": "Gemini",
                "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
                "inputTokenLimit": 1048576, "outputTokenLimit": 65536}]})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
            if ":countTokens" in self.path:
                return self.reply({"totalTokens": 10})
            requests.append(body)
            gemini(self, body, {"text": "ACK"}, len(requests))

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG", "LC_ALL", "SYSTEMROOT")}
    # These are the child CLI's isolated configuration paths, not changes to
    # the calling shell or user's home directory.
    env.update(HOME=str(root / "profile"), TMPDIR=str(root / "tmp"), AGY_CLI_DISABLE_AUTO_UPDATE="1",
        GEMINI_API_KEY="loopback-fixture-only", GOOGLE_GEMINI_BASE_URL=f"http://127.0.0.1:{server.server_port}")
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 45, 130, 0, 0))
    env.update(TERM="xterm-256color", COLORTERM="truecolor")
    proc = subprocess.Popen([shutil.which("agy"), "--prompt-interactive", "OLD_MEMORY_SENTINEL"],
        cwd=root / "work", env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    selector = selectors.DefaultSelector()
    selector.register(master, selectors.EVENT_READ)
    raw = bytearray()
    def drain(duration):
        deadline = time.monotonic() + duration
        while time.monotonic() < deadline and proc.poll() is None:
            for key, _ in selector.select(timeout=min(.1, max(0, deadline-time.monotonic()))):
                try: data = os.read(master, 65536)
                except OSError: return
                raw.extend(data)
                if b"\x1b[6n" in data: os.write(master, b"\x1b[1;1R")
                if b"\x1b[c" in data: os.write(master, b"\x1b[?1;2c")
    failure, outcomes = None, []
    try:
        drain(4)
        (root / "initial-terminal.txt").write_bytes(raw)
        outcomes.append({"phase": "initial", "modelCalls": len(requests)})
        os.write(master, (args.command + "\r").encode())
        drain(2)
        (root / "command-terminal.txt").write_bytes(raw)
        outcomes.append({"phase": "command", "modelCalls": len(requests)})
        os.write(master, b"\x1b")
        drain(.3)
        os.write(master, b"\x03")
        drain(.3)
        if proc.poll() is None: os.write(master, b"\x03")
        drain(1)
    except Exception as error:
        failure = repr(error)
    finally:
        try: proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGTERM)
            try: proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=3)
        selector.close()
        os.close(master)
        server.shutdown(); server.server_close(); thread.join(timeout=2)
        (root / "terminal.txt").write_bytes(raw)
    report = {"scope": "Real installed AGY CLI, local scripted Gemini model, isolated synthetic profile",
        "pid": proc.pid, "exitCode": proc.returncode, "command": args.command, "outcomes": outcomes, "error": failure,
        "threadsClosed": not thread.is_alive(),
        "remainingProcessGroup": [r.strip() for r in subprocess.check_output(["ps", "-axo", "pid=,ppid=,pgid=,stat=,command="], text=True).splitlines() if len(r.split(None, 4)) == 5 and r.split(None, 4)[2] == str(proc.pid)],
        "events": events, "requests": requests, "stderr": "".join(errors)}
    (root / "report.json").write_text(json.dumps(report, indent=2))
    print(json.dumps({k: v for k, v in report.items() if k not in ("events", "requests", "stderr")}))
    return int(failure is not None or not report["threadsClosed"])


if __name__ == "__main__":
    raise SystemExit(main())
