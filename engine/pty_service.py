"""Multiplex local pseudoterminals for one trusted client over JSON lines."""
import codecs
import contextlib
import json
import os
import selectors
import signal
import sys
import time

HIGH_WATER = 262144


def send(**event):
    sys.stdout.buffer.write(json.dumps(event, ensure_ascii=True, separators=(",", ":")).encode("ascii") + b"\n")
    sys.stdout.buffer.flush()


class Session:
    def __init__(self, identity, cmd):
        if os.name == "nt":
            from winpty import PtyProcess
        else:
            from ptyprocess import PtyProcess
        self.id = identity
        self.command = cmd
        self.build = cmd.get('build')
        self.compiling = bool(self.build)
        self.stopping = False
        self.consume = None
        self.jobs = set()
        self.console_drain_until = None
        self.proc = PtyProcess.spawn([cmd["file"], *cmd.get("args", [])], cwd=cmd.get("cwd"),
                                     env=cmd.get("env"), dimensions=(cmd.get("rows", 24), cmd.get("cols", 80)))
        self.fd = self.proc.fd
        if os.name != "nt":
            os.set_blocking(self.fd, False)
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.pending = bytearray()
        self.offset = self.outstanding = 0
        self.paused = self.eof = self.draining = False
        self.escalate = None

    def interest(self):
        read = not self.eof and (self.draining or not self.paused and self.outstanding < HIGH_WATER)
        return (selectors.EVENT_READ if read else 0) | (selectors.EVENT_WRITE if self.pending else 0)

    def watch(self, selector):
        events = self.interest()
        try:
            key = selector.get_key(self.fd)
        except KeyError:
            if events:
                selector.register(self.fd, events, self)
        else:
            if not events:
                selector.unregister(self.fd)
            elif key.events != events:
                selector.modify(self.fd, events, self)

    def output(self):
        try:
            if os.name == "nt":
                text = self.proc.read(32768)
            else:
                raw = os.read(self.fd, 32768)
                if not raw:
                    raise EOFError
                text = self.decoder.decode(raw)
        except BlockingIOError:
            return
        except (EOFError, OSError):
            self.eof = True
            text = self.decoder.decode(b"", final=True)
        if text:
            if self.consume is not None:
                if self.console_drain_until is not None:
                    self.console_drain_until = time.monotonic() + 0.5
                self.consume(text)
                return
            count = len(text)
            self.outstanding += count
            send(id=self.id, event="data", data=text, count=count)

    def write(self, value):
        if os.name == "nt":
            self.proc.write(value)
        else:
            self.pending.extend(value.encode("utf-8", "replace"))
            self.flush()

    def flush(self):
        if not self.pending:
            return
        try:
            self.offset += os.write(self.fd, self.pending[self.offset:self.offset + 65536])
        except BlockingIOError:
            return
        except OSError:
            self.pending.clear()
            self.offset = 0
            return
        if self.offset == len(self.pending):
            self.pending.clear()
            self.offset = 0

    def stop_jobs(self, force):
        # A shell can exit on SIGHUP before jobs in other process groups.
        # Retain identity-checked handles so escalation never targets a reused
        # PID. A POSIX daemon that detached from the terminal is independent.
        import psutil
        if self.proc.isalive():
            with contextlib.suppress(psutil.Error, OSError):
                for child in psutil.Process(self.proc.pid).children(recursive=True):
                    with contextlib.suppress(psutil.Error, OSError):
                        if os.name == "nt" or os.getsid(child.pid) == self.proc.pid:
                            self.jobs.add(child)
        for child in self.jobs:
            with contextlib.suppress(psutil.Error, OSError):
                if force or os.name == "nt":
                    child.kill()
                else:
                    child.send_signal(signal.SIGHUP)
        if force:
            self.jobs.clear()

    def kill(self, force=False):
        self.stopping = self.draining = True
        if self.consume is not None:
            self.stop_jobs(force)
        if not force:
            self.escalate = time.monotonic() + 1.5
        if not self.proc.isalive():
            return
        if os.name == "nt":
            self.proc.terminate(force=True)
        else:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(self.proc.pid, signal.SIGKILL if force else signal.SIGHUP)

    def close(self, selector):
        with contextlib.suppress(KeyError, OSError, ValueError):
            selector.unregister(self.fd)
        with contextlib.suppress(OSError, EOFError):
            if self.jobs or self.proc.isalive():
                self.kill(force=True)
            if self.consume is not None and not self.eof:
                # Project shutdown or chat deletion can race the last read.
                # Collect bytes already waiting in the PTY before closing it.
                import select
                with contextlib.suppress(OSError, ValueError):
                    deadline = time.monotonic() + 0.05
                    while not self.eof and time.monotonic() < deadline:
                        if not select.select([self.fd], [], [], 0.01 if os.name == "nt" else 0)[0]:
                            break
                        self.output()
            if os.name != "nt":
                self.proc.delayafterclose = 0
            self.proc.close()


def release_build(build):
    if isinstance(build, dict) and build.get("directory") and build.get("ticket"):
        from engine.workspace_settings import release
        with contextlib.suppress(OSError, ValueError):
            release(build["directory"], build["ticket"])


def serve():
    sessions = {}
    chats = None
    selector = selectors.DefaultSelector()
    buffer = bytearray()
    stopping = False
    if os.name == "nt":
        import socket
        import threading
        source, wake = socket.socketpair()

        def read_stdin():
            try:
                while part := os.read(0, 65536):
                    wake.sendall(part)
            finally:
                wake.close()
        threading.Thread(target=read_stdin, daemon=True).start()
        read = lambda: source.recv(65536)
    else:
        source = sys.stdin.fileno()
        read = lambda: os.read(source, 65536)
    selector.register(source, selectors.EVENT_READ, None)

    def notify(**event):
        nonlocal stopping
        # A disappearing reader must not interrupt a history transaction
        # or prevent the remaining shells from recording their final output.
        if not stopping:
            try:
                send(**event)
            except ConnectionError:
                stopping = True

    def command(cmd):
        nonlocal chats
        identity = cmd.get("id")
        op = cmd.get("op")
        if op == "chat":
            if chats is None:
                from engine.chat_terminal_service import ChatTerminals
                chats = ChatTerminals(sessions, selector, Session, notify)
            result = chats.request(cmd)
            notify(id=identity, event="reply", result=result, active=len(chats.live))
            return
        session = sessions.get(identity)
        if op in ("open", "openProject"):
            if not isinstance(identity, str) or not identity or session or len(sessions) >= 64:
                raise ValueError("The terminal could not be started.")
            info = {}
            if op == "openProject":
                from engine.terminal_launch import prepare
                plan = prepare(cmd.get("project"), cmd.get("options"), locale=cmd.get("locale", ""))
                if not plan["ok"]:
                    raise ValueError(plan["errorKey"])
                env = {**os.environ, **plan["env"]}
                for key in plan["unset"]:
                    env.pop(key, None)
                cmd = dict(file=plan["shell"]["path"], args=plan["args"], cwd=plan["cwd"], env=env,
                           cols=plan["cols"], rows=plan["rows"], build=plan["build"])
                info = {key: plan[key] for key in ("cwd", "cols", "rows", "shell", "persistent")}
            try:
                session = Session(identity, cmd)
            except Exception:
                release_build(cmd.get("build"))
                raise
            sessions[identity] = session
            send(id=identity, event="open", pid=session.proc.pid, **info)
        elif not session:
            return
        elif op == "write":
            session.write(cmd["data"])
        elif op == "resize":
            session.proc.setwinsize(cmd["rows"], cmd["cols"])
            session.command.update(rows=cmd["rows"], cols=cmd["cols"])
        elif op == "pause":
            session.paused = True
        elif op == "resume":
            session.paused = False
        elif op == "ack":
            session.outstanding = max(0, session.outstanding - max(0, int(cmd["count"])))
        elif op == "kill":
            session.kill(force=cmd.get("force") is True)
        session.watch(selector)

    def interrupted(*_):
        raise SystemExit
    signal.signal(signal.SIGTERM, interrupted)
    try:
        while not stopping:
            # POSIX readiness includes EOF. Poll only for shutdown deadlines,
            # EOF without process exit, or Windows' delayed console teardown.
            deadlines = [s.escalate for s in sessions.values() if s.escalate is not None]
            if chats:
                deadlines.extend(chats.deadlines())
            periodic = any(s.eof or s.paused or s.outstanding >= HIGH_WATER for s in sessions.values()) or os.name == "nt" and bool(sessions)
            timeout = 0.1 if periodic else None
            if deadlines:
                timeout = max(0, min(min(deadlines) - time.monotonic(), timeout if periodic else 1.5))
            for key, flags in selector.select(timeout):
                session = key.data
                if session:
                    # A release handled earlier in this same readiness batch
                    # may have closed (and even reused) the descriptor.
                    if sessions.get(session.id) is not session:
                        continue
                    if flags & selectors.EVENT_READ:
                        session.output()
                    if flags & selectors.EVENT_WRITE:
                        session.flush()
                    session.watch(selector)
                    continue
                data = read()
                if not data:
                    stopping = True
                    break
                buffer.extend(data)
                while not stopping and (end := buffer.find(b"\n")) >= 0:
                    line = bytes(buffer[:end])
                    del buffer[:end + 1]
                    cmd = {}
                    try:
                        cmd = json.loads(line)
                        command(cmd)
                    except Exception as error:
                        notify(id=cmd.get("id") if isinstance(cmd, dict) else None, event="error", detail=str(error),
                               **({"active": len(chats.live)} if chats else {}))
            if chats:
                chats.flush_due()
            for identity, session in list(sessions.items()):
                if session.escalate is not None and time.monotonic() >= session.escalate:
                    session.kill(force=True)
                    session.escalate = None
                if not session.eof and os.name != "nt":
                    if (session.paused or session.outstanding >= HIGH_WATER) and not session.proc.isalive():
                        session.draining = True
                        session.watch(selector)
                    continue
                if not session.proc.isalive():
                    # The ConPTY socket reader can still have the last writes
                    # in transit after the shell has returned its exit code.
                    if os.name == "nt" and session.consume is not None and not session.eof:
                        if session.console_drain_until is None:
                            session.console_drain_until = time.monotonic() + 0.5
                        if time.monotonic() < session.console_drain_until:
                            continue
                    code, sig = session.proc.exitstatus, getattr(session.proc, "signalstatus", None)
                    run_binary = session.compiling and code == 0 and not sig and not session.stopping
                    session.close(selector)
                    if run_binary:
                        try:
                            updated = {**session.command, "file": session.build["program"], "args": []}
                            child = Session(identity, updated)
                            child.compiling = False
                            child.outstanding, child.paused = session.outstanding, session.paused
                            sessions[identity] = child
                            child.watch(selector)
                            send(id=identity, event="process", pid=child.proc.pid)
                            continue
                        except Exception as error:
                            output = "\r\n" + str(error) + "\r\n"
                            send(id=identity, event="data", data=output, count=len(output))
                            code, sig = 1, None
                    release_build(session.build)
                    del sessions[identity]
                    if chats and identity in chats.live:
                        chats.ended(identity, code, sig)
                        continue
                    send(id=identity, event="exit", exitCode=code, signal=sig)
    finally:
        stopping = True
        if chats:
            chats.release()
        for session in sessions.values():
            session.close(selector)
            release_build(session.build)
        selector.close()
        if os.name == "nt":
            source.close()


if __name__ == "__main__":
    serve()
