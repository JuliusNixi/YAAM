"""Launch, inspect and stop local workflow runs without a graphical session."""
import os
import re
import shutil
import subprocess
import sys
import threading
from pathlib import Path

from engine import runs
from engine.errors import EngineError
from engine.project_service import open_project
from engine.refs import format_ref_error
from engine.schema import RUN_COLOR
from engine.schedule import INVALID_START_AT, parse_start_at


def normalize_start(value=None):
    if value is None or value == "":
        return ""
    if not isinstance(value, str):
        return None
    value = value.strip()
    if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)", value):
        return None
    try:
        parse_start_at(value)
    except EngineError:
        return None
    return value


def workflow_args(root, id, color=None, startAt=None):
    args = ["-m", "engine", "run", "--project", root, "--run-id", id]
    if color:
        args.extend(["--color", color])
    if startAt:
        args.extend(["--start-at", startAt])
    return args


def start(root, id, color=None, startAt=None):
    when = normalize_start(startAt)
    if when is None:
        return {"ok": False, "errorKey": INVALID_START_AT}
    project = str(Path(root).resolve())
    try:
        runs._run_path(project, id)
    except ValueError as error:
        return {"ok": False, "errorKey": str(error)}
    if not isinstance(color, str) or not RUN_COLOR.fullmatch(color):
        color = None
    result = open_project(project)
    if not result["ok"]:
        return {"ok": False, "errorKey": "Could not start the execution engine.",
                "detail": "\n".join(format_ref_error(error) for error in result["errors"])}
    options = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
    with runs.state_lock(project):
        previous = runs.read_state(project, id) or {}
        if previous.get("status") in ("running", "scheduled") and runs.pid_alive(previous.get("pid")):
            return {"ok": False, "errorKey": "Could not start the execution engine."}
        child = subprocess.Popen([sys.executable, *workflow_args(project, id, color, when)],
                                 cwd=Path(__file__).resolve().parents[1], stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options)
        try:
            runs.replace_state(project, id, {"id": id, "pid": child.pid, "status": "scheduled" if when else "running",
                                             "color": color, "start_at": when or None})
        except BaseException:
            child.kill()
            child.wait()
            raise
    threading.Thread(target=child.wait, daemon=True).start()
    return {"ok": True, "pid": child.pid}


def _stop_process(root, id, pid):
    import psutil
    try:
        process = psutil.Process(pid)
        args = process.cmdline()
        # A stale record may refer to a PID since assigned to another app.
        if args[1:4] != ["-m", "engine", "run"] or "--project" not in args or "--run-id" not in args:
            return
        if args[args.index("--run-id") + 1] != id or Path(args[args.index("--project") + 1]).resolve() != Path(root).resolve():
            return
        children = process.children(recursive=True)
        targets = [process, *reversed(children)]
        for child in targets:
            try:
                child.terminate()
            except psutil.NoSuchProcess:
                pass
        _, survivors = psutil.wait_procs(targets, timeout=0.4)
        for child in survivors:
            try:
                child.kill()
            except psutil.NoSuchProcess:
                pass
    except (psutil.NoSuchProcess, IndexError):
        pass


def stop(root, id):
    with runs.state_lock(root):
        data = runs.read_state(root, id)
        if not data:
            return {"ok": False}
        if data.get("status") in ("scheduled", "running") and runs.pid_alive(data.get("pid")):
            _stop_process(root, id, data["pid"])
        runs.replace_state(root, id, {**data, "status": "stopped", "error": "Stopped."})
    return {"ok": True}


def clear(root):
    folder = runs._run_dir(root)
    if not folder.is_dir():
        return {"ok": True, "removed": 0}
    keep, removed = set(), 0
    with runs.state_lock(root):
        for file in folder.iterdir():
            if file.suffix not in (".json", ".tmp") or file.is_dir():
                continue
            if file.suffix == ".json" and not file.is_symlink():
                try:
                    state = runs.read_state(root, file.stem) or {}
                except ValueError:
                    state = {}
                if state.get("status") in ("running", "scheduled") and runs.pid_alive(state.get("pid")):
                    keep.add(file.stem)
                    continue
            try:
                file.unlink()
                removed += 1
            except OSError:
                pass
        for entry in folder.iterdir():
            if entry.is_dir() and not entry.is_symlink() and entry.name not in keep:
                try:
                    shutil.rmtree(entry)
                    removed += 1
                except OSError:
                    pass
    return {"ok": True, "removed": removed}


METHODS = {
    "runs.list": lambda root: {"ok": True, "runs": runs.list_states(root)},
    "runs.status": lambda root, id: runs.reconcile(root, id),
    "runs.start": start, "runs.stop": stop, "runs.clear": clear,
    "runs.normalizeStart": normalize_start, "runs.arguments": workflow_args,
}
