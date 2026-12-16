import os
import signal
import threading

_halt = threading.Event()
_cancel = threading.Event()
# Signal handlers can request a halt while the main thread registers a child.
_lock = threading.RLock()
_procs = set()
_workflow_windows = set()


def reset():
    _halt.clear()
    _cancel.clear()
    with _lock:
        _procs.clear()
        _workflow_windows.clear()


def is_halted():
    return _halt.is_set()


def is_cancelled():
    return _cancel.is_set() or _halt.is_set()


def request_cancel():
    _cancel.set()


def kill_process(proc):
    if proc is None:
        return
    if os.name == "posix":
        try:
            os.killpg(proc.pid, signal.SIGKILL)
            return
        except OSError:
            pass
    try:
        proc.kill()
    except OSError:
        pass


def request_halt():
    _halt.set()
    _cancel.set()
    with _lock:
        procs = list(_procs)
    for proc in procs:
        kill_process(proc)


def finish_workflow():
    """Stop other branches while keeping ready asynchronous Print windows."""
    with _lock:
        _halt.set()
        _cancel.set()
        procs = list(_procs - _workflow_windows)
    for proc in procs:
        kill_process(proc)


def preserve_on_workflow_stop(proc):
    """Only ready Print windows survive the normal Stop workflow node."""
    with _lock:
        if is_cancelled() or proc not in _procs:
            return False
        _workflow_windows.add(proc)
        return True


def register_proc(proc):
    if proc is None:
        return
    with _lock:
        _procs.add(proc)
    if _halt.is_set():
        kill_process(proc)


def unregister_proc(proc):
    with _lock:
        _procs.discard(proc)
        _workflow_windows.discard(proc)
