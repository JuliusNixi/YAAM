"""Authenticated duplex transport for the engine's existing stdio entry points."""
from contextlib import closing
import json
import os
from pathlib import Path
import select
import signal
import socket
import struct
import subprocess
import sys
import threading

from engine.paths import ENGINE_ROOT

PROTOCOL = "yaam-stdio-v1"
MODULES = {"snippet": "engine.snippet", "command": "engine", "node": "engine", "transcribe": "engine", "render": "engine.rendering",
           "archive": "engine.native_child_delete", "clock": "engine.chat_clock", "chat": "engine.chat", "terminal": "engine.pty_service",
           "jupyter": "engine.notebook_remote_kernel", "notebook": "engine.notebook_kernel"}
BRIDGES = {"YAAM_CHAT_TEMP_DIR", "YAAM_CHAT_MESSAGE_URL", "YAAM_CHAT_MESSAGE_TOKEN", "YAAM_CHAT_MESSAGE_TARGETS_FILE",
           "YAAM_CHAT_CHILD_MESSAGE_TOKEN", "YAAM_CHAT_MESSAGE_TARGETS", "YAAM_STUDY_DOCS_URL", "YAAM_STUDY_DOCS_TOKEN"}
HEADER = struct.Struct("!BI")
CHUNK = 64 * 1024


def session_arguments(service, args):
    if service == "command":
        from engine.cli import JSON_COMMANDS
        if len(args) == 1 and args[0] in JSON_COMMANDS:
            return args
    elif service == "node":
        if (len(args) in (5, 7) and args[0:2] == ["run", "--project"] and args[3] == "--node"
                and (len(args) == 5 or args[5] == "--timeout-ms" and args[6].isascii() and args[6].isdigit())):
            return args
    elif service == "transcribe" and not args:
        return ["transcribe-loop"]
    elif not args or service == "notebook" and (args == ["--list"] or len(args) == 2 and not args[0].startswith("-")):
        return args
    raise ValueError("Unknown engine method.")


class Streams:
    def __init__(self):
        self.slots = threading.BoundedSemaphore(32)
        self.lock = threading.Condition()
        self.sessions = {}
        self.closed = False

    def close(self):
        with self.lock:
            self.closed = True
            sessions = tuple(self.sessions.items())
        for connection, _ in sessions:
            try:
                connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        # An input relay may be in a pipe write to a busy child rather than a
        # socket read. Stopping that child also wakes the pipe writer.
        for _, stop_session in sessions:
            stop_session()
        # Upgraded handlers own child interpreters. Wait for their cleanup
        # before the HTTP server lets its daemon threads exit.
        with self.lock:
            self.lock.wait_for(lambda: not self.sessions, timeout=8)

    def handle(self, request):
        if request.headers.get("Upgrade", "").lower() != PROTOCOL or request.headers.get_content_type() != "application/json":
            request.send_error(400)
            return
        try:
            length = int(request.headers.get("Content-Length", ""))
            if not 0 < length <= 256 * 1024:
                raise ValueError
            body = request.rfile.read(length)
            if len(body) != length:
                raise ValueError
            spec = json.loads(body)
            if not isinstance(spec, dict):
                raise ValueError
            service = spec["service"]
            module = MODULES[service]
            args = spec.get("args", [])
            if not isinstance(args, list) or not all(isinstance(a, str) and "\x00" not in a for a in args):
                raise ValueError
            args = session_arguments(service, args)
            cwd = Path(spec.get("cwd") or ENGINE_ROOT).resolve(strict=True)
            if not cwd.is_dir():
                raise ValueError
            bridge = spec.get("bridge") or {}
            if not isinstance(bridge, dict) or any(k not in BRIDGES or not isinstance(v, str) for k, v in bridge.items()):
                raise ValueError
            env = {k: v for k, v in os.environ.items() if k not in BRIDGES and k not in ("YAAM_ENGINE_TOKEN", "YAAM_ENGINE_URL")}
            env.update(PYTHONPATH=str(ENGINE_ROOT), PYTHONUNBUFFERED="1", PYTHONIOENCODING="utf-8")
            if service == "chat":
                env.update(bridge)
            elif service == "transcribe":
                env["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"
        except (ValueError, TypeError, KeyError, OSError):
            request.send_error(400)
            return
        if not self.slots.acquire(blocking=False):
            request.send_error(503)
            return
        proc = None
        stop_lock = threading.Lock()

        def stop_session():
            with stop_lock:
                if proc is not None:
                    stop(proc)

        try:
            with self.lock:
                if self.closed:
                    request.send_error(503)
                    return
                self.sessions[request.connection] = stop_session
            # Import the installed engine before changing to the project's cwd.
            # A project may itself contain a package named "engine".
            launch = ("import os,runpy,sys; root,project,module=sys.argv[1:4]; "
                      "sys.path.insert(0,root); os.chdir(project); sys.argv=[module,*sys.argv[4:]]; "
                      "runpy.run_module(module,run_name='__main__',alter_sys=True)")
            proc = subprocess.Popen([sys.executable, "-u", "-c", launch, str(ENGINE_ROOT), str(cwd), module, *args],
                cwd=ENGINE_ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                start_new_session=os.name == "posix", bufsize=0)
            with self.lock:
                if self.closed:
                    return
            request.send_response(101)
            request.send_header("Connection", "Upgrade")
            request.send_header("Upgrade", PROTOCOL)
            request.end_headers()
            request.close_connection = True
            request.connection.settimeout(None)
            relay(proc, request, stop_session)
        except (BrokenPipeError, ConnectionError):
            pass
        finally:
            try:
                if proc is not None:
                    try:
                        stop_session()
                    finally:
                        for pipe in (proc.stdin, proc.stdout, proc.stderr):
                            pipe.close()
            finally:
                with self.lock:
                    self.sessions.pop(request.connection, None)
                    self.slots.release()
                    self.lock.notify_all()


def stop(proc):
    if proc.poll() is not None:
        return
    import psutil
    try:
        root = psutil.Process(proc.pid)
        descendants = root.children(recursive=True)
    except psutil.NoSuchProcess:
        descendants = []
    try:
        proc.terminate()
    except ProcessLookupError:
        pass
    try:
        proc.wait(timeout=1)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
    for child in reversed(descendants):
        try:
            child.kill()
        except psutil.NoSuchProcess:
            pass


def wait_for_stdin(fd, sock):
    """While the child pipe is full, also wake on a peer closing the stream."""
    if hasattr(select, "kqueue"):
        events = [select.kevent(fd, filter=select.KQ_FILTER_WRITE),
                  select.kevent(sock.fileno(), filter=select.KQ_FILTER_READ,
                                flags=select.KQ_EV_ADD | select.KQ_EV_CLEAR)]
        with closing(select.kqueue()) as queue:
            while True:
                ready = queue.control(events, 2, None)
                events = []
                if any(e.ident == sock.fileno() and e.flags & select.KQ_EV_EOF for e in ready):
                    return False
                if any(e.ident == fd for e in ready):
                    return True
    poller = select.poll()
    poller.register(fd, select.POLLOUT)
    poller.register(sock, select.POLLRDHUP)
    return all(source != sock.fileno() for source, _ in poller.poll())


def relay(proc, request, stop_session):
    sock = request.connection
    sending = threading.Lock()
    def send(kind, data):
        with sending:
            sock.sendall(HEADER.pack(kind, len(data)) + data)

    def disconnect():
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def output(kind, source):
        try:
            while data := source.read(CHUNK):
                send(kind, data)
        except OSError:
            disconnect()

    def input_stream():
        try:
            fd = proc.stdin.fileno()
            if hasattr(select, "kqueue") or hasattr(select, "POLLRDHUP"):
                os.set_blocking(fd, False)
            while True:
                header = request.rfile.read(HEADER.size)
                if len(header) != HEADER.size:
                    break
                kind, size = HEADER.unpack(header)
                if kind == 1 and 0 < size <= CHUNK:
                    data = request.rfile.read(size)
                    if len(data) != size or proc.stdin.closed:
                        break
                    view = memoryview(data)
                    while view:
                        try:
                            view = view[os.write(fd, view):]
                        except BlockingIOError:
                            if not wait_for_stdin(fd, sock):
                                raise ConnectionResetError
                elif kind == 2 and not size:
                    proc.stdin.close()
                else:
                    break
        except (OSError, ValueError):
            pass
        finally:
            stop_session()

    readers = [threading.Thread(target=output, args=(kind, pipe), daemon=True)
               for kind, pipe in ((1, proc.stdout), (2, proc.stderr))]
    upstream = threading.Thread(target=input_stream, daemon=True)
    for thread in (*readers, upstream):
        thread.start()
    code = proc.wait()
    for thread in readers:
        thread.join()
    status = dict(code=code if code >= 0 else None, signal=signal.Signals(-code).name if code < 0 else None)
    try:
        send(3, json.dumps(status, separators=(",", ":")).encode())
    finally:
        disconnect()
        upstream.join()
