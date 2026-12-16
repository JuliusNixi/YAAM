import atexit
import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

MAX_JOBS = 16
MAX_STREAM = 2 * 1024 * 1024
MAX_READ = 64 * 1024
MAX_ARGS = 256
MAX_WAIT_MS = 60_000

_LOCK = threading.Lock()
_JOBS = {}
_NEXT = 1


class _Job:
    def __init__(self, job_id, proc, argv, cwd):
        self.id = job_id
        self.proc = proc
        self.argv = argv
        self.cwd = cwd
        self.lock = threading.Lock()
        self.stdout = bytearray()
        self.stderr = bytearray()
        self.out_pos = 0
        self.err_pos = 0
        self.stdin_closed = False
        self.out_thread = None
        self.err_thread = None


def spawn_process(
    action=None,
    command=None,
    args=None,
    job_id=None,
    stdin=None,
    cwd=None,
    wait_ms=0,
    close_stdin=False,
):
    name = str(action or "").strip().lower().replace("-", "_")
    if name in ("spawn", "run", "open", "create"):
        name = "start"
    if name in ("poll", "status", "output"):
        name = "read"
    if name in ("stdin", "inject"):
        name = "write"
    if name in ("stop", "terminate", "signal"):
        name = "kill"
    if name in ("close", "eof"):
        name = "close_stdin"
    if not name:
        if command:
            name = "start"
        elif stdin is not None and job_id:
            name = "write"
        elif job_id:
            name = "read"
        else:
            name = "list"
    if name == "start":
        return _start(command, args, cwd, wait_ms)
    if name == "list":
        return _list()
    job = _get(job_id)
    if name == "write":
        _write(job, stdin, close_stdin)
        return _snapshot(job, wait_ms=0, consume=False)
    if name == "close_stdin":
        _close_stdin(job)
        return _snapshot(job, wait_ms=0, consume=False)
    if name == "read":
        return _snapshot(job, wait_ms=wait_ms, consume=True)
    if name == "wait":
        return _snapshot(job, wait_ms=wait_ms or MAX_WAIT_MS, consume=True, until_exit=True)
    if name == "kill":
        _kill(job)
        return _snapshot(job, wait_ms=200, consume=True)
    raise ValueError(
        "Unknown action. Use: start, read, write, wait, close_stdin, kill, list."
    )


def _argv(command, args):
    program = str(command or "").strip()
    if not program:
        raise ValueError("No command configured.")
    extra = []
    if args is None:
        extra = []
    elif isinstance(args, str):
        extra = [args]
    elif isinstance(args, (list, tuple)):
        extra = list(args)
    else:
        raise ValueError("args must be a list of strings.")
    if len(extra) > MAX_ARGS:
        raise ValueError(f"Too many arguments (max {MAX_ARGS}).")
    argv = [program]
    for item in extra:
        if item is None:
            continue
        text = item if isinstance(item, str) else str(item)
        argv.append(text)
    resolved = shutil.which(argv[0]) if os.path.sep not in argv[0] else argv[0]
    if resolved:
        argv[0] = resolved
    return argv


def _cwd(raw):
    text = str(raw or "").strip()
    path = Path(text).expanduser() if text else Path.cwd()
    if not path.is_absolute():
        path = Path.cwd() / path
    try:
        path = path.resolve()
    except OSError as error:
        raise OSError("Could not use the working directory.") from error
    if not path.is_dir():
        raise FileNotFoundError(f"Working directory not found: {path}")
    return path


def _start(command, args, cwd, wait_ms):
    argv = _argv(command, args)
    folder = _cwd(cwd)
    with _LOCK:
        live = [job for job in _JOBS.values() if job.proc.poll() is None]
        if len(live) >= MAX_JOBS:
            raise RuntimeError(f"Too many running processes (max {MAX_JOBS}).")
        global _NEXT
        job_id = f"p{_NEXT}"
        _NEXT += 1
    kwargs = {
        "stdin": subprocess.PIPE,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "cwd": str(folder),
        "bufsize": 0,
    }
    if os.name == "nt":
        kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True
    try:
        proc = subprocess.Popen(argv, **kwargs)
    except OSError as error:
        raise RuntimeError(f"Could not start the process: {error}") from error
    job = _Job(job_id, proc, argv, str(folder))
    job.out_thread = threading.Thread(
        target=_pump, args=(proc.stdout, job, "out"), daemon=True
    )
    job.err_thread = threading.Thread(
        target=_pump, args=(proc.stderr, job, "err"), daemon=True
    )
    job.out_thread.start()
    job.err_thread.start()
    with _LOCK:
        _JOBS[job_id] = job
    return _snapshot(job, wait_ms=wait_ms, consume=True)


def _pump(stream, job, which):
    try:
        while True:
            chunk = stream.read(4096)
            if not chunk:
                break
            with job.lock:
                buf = job.stdout if which == "out" else job.stderr
                buf.extend(chunk)
                if len(buf) > MAX_STREAM:
                    drop = len(buf) - MAX_STREAM
                    del buf[:drop]
                    if which == "out":
                        job.out_pos = max(0, job.out_pos - drop)
                    else:
                        job.err_pos = max(0, job.err_pos - drop)
    except OSError:
        pass
    finally:
        try:
            stream.close()
        except OSError:
            pass


def _get(job_id):
    key = str(job_id or "").strip()
    if not key:
        raise ValueError("No process id configured.")
    with _LOCK:
        job = _JOBS.get(key)
    if job is None:
        raise KeyError(f"Unknown process id: {key}")
    return job


def _write(job, stdin, close_stdin):
    if stdin is None and not close_stdin:
        raise ValueError("No stdin data configured.")
    data = b""
    if stdin is not None:
        data = stdin.encode("utf-8") if isinstance(stdin, str) else bytes(stdin)
    with job.lock:
        pipe = job.proc.stdin
        if pipe is None or job.stdin_closed:
            raise RuntimeError("Process stdin is closed.")
        if data:
            try:
                pipe.write(data)
                pipe.flush()
            except BrokenPipeError as error:
                job.stdin_closed = True
                raise RuntimeError("Process stdin is closed.") from error
        if close_stdin:
            try:
                pipe.close()
            except OSError:
                pass
            job.stdin_closed = True


def _close_stdin(job):
    _write(job, None, True)


def _kill(job):
    proc = job.proc
    if proc.poll() is not None:
        return
    try:
        proc.terminate()
    except OSError:
        pass
    try:
        proc.wait(timeout=1.5)
    except Exception:
        try:
            proc.kill()
        except OSError:
            pass


def _decode(data):
    return bytes(data).decode("utf-8", "replace")


def _take(job, consume, limit=MAX_READ):
    with job.lock:
        out = bytes(job.stdout[job.out_pos :])
        err = bytes(job.stderr[job.err_pos :])
        if len(out) > limit:
            out = out[:limit]
        if len(err) > limit:
            err = err[:limit]
        if consume:
            job.out_pos += len(out)
            job.err_pos += len(err)
        return out, err


def _wait(job, wait_ms, until_exit=False):
    try:
        ms = int(wait_ms or 0)
    except (TypeError, ValueError):
        ms = 0
    if ms < 0:
        ms = 0
    if ms > MAX_WAIT_MS:
        ms = MAX_WAIT_MS
    if ms <= 0:
        return
    deadline = time.monotonic() + (ms / 1000)
    start_out, start_err = 0, 0
    with job.lock:
        start_out = len(job.stdout)
        start_err = len(job.stderr)
    while time.monotonic() < deadline:
        if job.proc.poll() is not None:
            if job.out_thread:
                job.out_thread.join(timeout=0.4)
            if job.err_thread:
                job.err_thread.join(timeout=0.4)
            return
        if not until_exit:
            with job.lock:
                if len(job.stdout) > start_out or len(job.stderr) > start_err:
                    return
        time.sleep(0.04)


def _status(job):
    code = job.proc.poll()
    return {
        "id": job.id,
        "pid": job.proc.pid,
        "running": code is None,
        "exit_code": code,
        "argv": job.argv,
        "cwd": job.cwd,
        "stdin_open": not job.stdin_closed and job.proc.stdin is not None,
    }


def _snapshot(job, wait_ms=0, consume=True, until_exit=False):
    _wait(job, wait_ms, until_exit=until_exit)
    out, err = _take(job, consume)
    payload = _status(job)
    payload["stdout"] = _decode(out)
    payload["stderr"] = _decode(err)
    return payload


def _list():
    with _LOCK:
        jobs = list(_JOBS.values())
    return {"processes": [_status(job) for job in jobs]}


def _cleanup():
    with _LOCK:
        jobs = list(_JOBS.values())
    for job in jobs:
        try:
            _kill(job)
        except Exception:
            pass


atexit.register(_cleanup)
