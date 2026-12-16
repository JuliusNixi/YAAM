"""Cancellable JSON-lines transport for interactive provider CLI protocols.

Only protocol envelopes use these pipes. Permission replies are never inferred
from model prose, and the child runs in its own process group for Chat Stop.
"""

import json
import os
import queue
import signal
import subprocess
import threading
import time
from collections import deque

from engine import runtime
from engine.errors import EngineError


class ProcessInterrupted(Exception):
    """The parent cancelled the run or its configured deadline expired."""


class JSONLineProcess:
    def __init__(self, argv, cwd, timeout_ms=0, extra_env=None):
        self.argv = list(argv)
        self.cwd = str(cwd)
        self.timeout_ms = timeout_ms
        self.extra_env = extra_env or {}
        from engine.chat_isolation import current_scope
        self.permission_scope = current_scope()
        self.proc = None
        self.cancelled = False
        self.timed_out = False
        self.shutdown_forced = False
        self._deadline = None
        self._events = queue.Queue()
        self._stderr = deque(maxlen=2000)
        self._threads = []
        self._children = set()
        self._finished = False
        self._write_lock = threading.Lock()
        self._eof = False

    def __enter__(self):
        from engine.providers import cli_env

        self.check()
        env = cli_env()
        env.update(self.extra_env)
        from engine.chat_isolation import prepare_provider_launch
        argv, env = prepare_provider_launch(self.argv, env)
        kwargs = {"cwd": self.cwd, "env": env, "stdin": subprocess.PIPE,
                  "stdout": subprocess.PIPE, "stderr": subprocess.PIPE,
                  "text": True, "encoding": "utf-8", "errors": "replace",
                  "bufsize": 1}
        if os.name == "posix":
            kwargs["start_new_session"] = True
        elif os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        try:
            self.proc = subprocess.Popen(argv, **kwargs)
        except OSError as exc:
            raise EngineError("Cannot start provider CLI: {exc}".format(exc=exc)) from exc
        runtime.register_proc(self.proc)
        if self.timeout_ms and self.timeout_ms > 0:
            self._deadline = time.monotonic() + self.timeout_ms / 1000
        for stream, reader in ((self.proc.stdout, self._read_stdout),
                               (self.proc.stderr, self._read_stderr)):
            thread = threading.Thread(target=reader, args=(stream,), daemon=True)
            thread.start()
            self._threads.append(thread)
        return self

    def _read_stdout(self, stream):
        try:
            for line in stream:
                text = line.strip()
                if not text:
                    continue
                try:
                    value = json.loads(text)
                except (ValueError, TypeError):
                    self._stderr.append(line)
                    continue
                if isinstance(value, dict):
                    self._events.put(value)
        except (OSError, ValueError):
            pass
        finally:
            self._events.put(None)

    def _read_stderr(self, stream):
        try:
            for line in stream:
                self._stderr.append(line)
        except (OSError, ValueError):
            pass

    def check(self):
        if runtime.is_cancelled():
            self.cancelled = True
        if self._deadline and time.monotonic() >= self._deadline:
            self.timed_out = True
        if self.cancelled or self.timed_out:
            self._kill()
            raise ProcessInterrupted("Execution timed out." if self.timed_out else "Execution stopped.")

    def _remember_children(self):
        # After stdin/PTY closure a cooperative CLI may exit and orphan helpers
        # outside its process group. psutil identities include the start time.
        if self.proc and self.proc.poll() is None:
            import psutil
            try:
                self._children.update(psutil.Process(self.proc.pid).children(recursive=True))
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass

    def _kill(self):
        # ExitStack can retain a finished transport while a replacement CLI runs.
        # Never signal the old group again after it has been cleaned up and reaped.
        if self._finished:
            return
        self._remember_children()
        if self.proc and os.name == "nt" and self.proc.poll() is None:
            # Windows process groups do not have POSIX killpg semantics.
            # Include the native CLI's tools/MCP children in normal teardown.
            try:
                subprocess.run(["taskkill", "/PID", str(self.proc.pid), "/T", "/F"],
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=3,
                               creationflags=subprocess.CREATE_NO_WINDOW)
            except (OSError, subprocess.TimeoutExpired):
                pass
        runtime.kill_process(self.proc)
        if self._children:
            import psutil
            for child in self._children:
                try:
                    child.kill()
                except (psutil.NoSuchProcess, psutil.AccessDenied):
                    pass
            self._children.clear()

    def send(self, value):
        self.check()
        with self._write_lock:
            try:
                self.proc.stdin.write(json.dumps(value, ensure_ascii=False) + "\n")
                self.proc.stdin.flush()
            except (BrokenPipeError, OSError, ValueError) as exc:
                self.check()
                raise EOFError("Provider CLI closed its input.") from exc

    def receive(self, timeout=0.1):
        self.check()
        if self._eof:
            raise EOFError("Provider CLI closed its output.")
        try:
            event = self._events.get(timeout=min(max(timeout, 0), 0.1))
        except queue.Empty:
            self.check()
            return None
        if event is None:
            self._eof = True
            self.check()
            raise EOFError("Provider CLI closed its output.")
        return event

    def poll(self):
        """Return a queued event without waiting, or None if the queue is empty."""
        if self._eof:
            return None
        try:
            event = self._events.get_nowait()
        except queue.Empty:
            return None
        if event is None:
            self._eof = True
            return None
        return event

    def interact(self, callback, request):
        """Keep Stop/deadlines working while the GUI waits for a human answer."""
        from engine.child_permission_requests import deny_native_interaction
        denied = deny_native_interaction(request, scope=self.permission_scope,
            event={"agent_id": request["nativeAgentId"]} if request.get("nativeAgentId") else None,
            parent_native_id=getattr(self, "native_id", None))
        if denied:
            return denied
        if callback is None:
            return {"decision": "deny"}
        replies = queue.Queue(maxsize=1)

        def call():
            try:
                replies.put((True, callback(request)))
            except BaseException as exc:
                replies.put((False, exc))

        threading.Thread(target=call, daemon=True).start()
        while True:
            self.check()
            if self.proc.poll() is not None:
                # Stop can terminate the CLI between the check and poll().
                self.check()
                raise EOFError("Provider CLI exited while awaiting user input.")
            try:
                success, response = replies.get(timeout=0.1)
            except queue.Empty:
                continue
            self.check()
            if not success:
                raise response
            return response if isinstance(response, dict) else {"decision": "deny"}

    def stderr_text(self):
        return "".join(tuple(self._stderr))

    def close_input(self):
        with self._write_lock:
            if self.proc and self.proc.stdin and not self.proc.stdin.closed:
                try:
                    self.proc.stdin.close()
                except (OSError, ValueError):
                    pass

    def finish(self, grace_sec=1):
        self.shutdown_forced = False
        self._remember_children()
        self.close_input()
        if not self.proc:
            return -1
        until = time.monotonic() + max(grace_sec, 0)
        while self.proc.poll() is None and time.monotonic() < until:
            self.check()
            try:
                self.proc.wait(timeout=0.05)
            except subprocess.TimeoutExpired:
                pass
        forced = self.proc.poll() is None
        # Clean up the owned tree even on a successful EOF exit. Only forcing
        # a still-running leader can affect the provider's completion status.
        self._kill()
        try:
            code = self.proc.wait(timeout=2)
            self._finished = True
            runtime.unregister_proc(self.proc)
            self.shutdown_forced = forced and (os.name == "nt" or code == -signal.SIGKILL)
            return code
        except subprocess.TimeoutExpired:
            return -1

    def __exit__(self, exc_type, exc, tb):
        if not self.proc:
            return
        # ACP/app-server processes stay alive after a completed turn. Kill the
        # owned process group even if its leader has already exited so no tool
        # subprocess is left behind. Never touch a shared CLI leader process.
        self._kill()
        self.close_input()
        try:
            self.proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass
        for thread in self._threads:
            thread.join(timeout=0.2)
        for thread, stream in zip(self._threads, (self.proc.stdout, self.proc.stderr)):
            if thread.is_alive():
                # Avoid waiting on a buffered reader lock if a detached
                # subprocess still holds a pipe open after its CLI exits.
                continue
            try:
                stream.close()
            except (OSError, ValueError):
                pass
        runtime.unregister_proc(self.proc)
