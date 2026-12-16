from contextlib import contextmanager
import re
import errno
import json
import os
import time

from engine.project_layout import workflow_dir
from engine.storage_io import atomic_json, exclusive_lock


def _run_dir(project_root):
    workflow = workflow_dir(project_root)
    folder = workflow / "runs"
    if workflow.parent.is_symlink() or workflow.is_symlink() or folder.is_symlink():
        raise ValueError("Invalid workflow run path.")
    return folder


def _run_path(project_root, run_id):
    if not isinstance(run_id, str) or not re.fullmatch(r"[A-Za-z0-9]{1,50}", run_id):
        raise ValueError("Invalid workflow run ID.")
    folder = _run_dir(project_root)
    path = folder / f"{run_id}.json"
    if path.is_symlink():
        raise ValueError("Invalid workflow run path.")
    return path


@contextmanager
def state_lock(project_root):
    folder = _run_dir(project_root)
    folder.mkdir(parents=True, exist_ok=True)
    with exclusive_lock(folder.parent / ".runs.lock"):
        yield


def replace_state(project_root, run_id, state):
    atomic_json(_run_path(project_root, run_id), state)


def pid_alive(pid):
    if type(pid) is not int or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError as error:
        if error.errno in (errno.ESRCH,):
            return False
        if error.errno in (errno.EPERM,):
            return True
        return False
    return True


def read_state(project_root, run_id):
    path = _run_path(project_root, run_id)
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    return data


def write_state(project_root, run_id, **fields):
    with state_lock(project_root):
        current = read_state(project_root, run_id) or {"id": run_id}
        if current.get("status") == "stopped":
            return current
        previous_node = current.get("node")
        current.update(fields)
        current["id"] = run_id
        if "node" in fields and fields.get("node") != previous_node:
            current["node_since"] = time.time()
        replace_state(project_root, run_id, current)
        return current


def reconcile(project_root, run_id):
    state = read_state(project_root, run_id)
    if state is None:
        return {
            "ok": False,
            "status": "unknown",
            "node": None,
            "error": "Unknown run.",
        }
    status = state.get("status") or "unknown"
    if status in ("running", "scheduled") and not pid_alive(state.get("pid")):
        with state_lock(project_root):
            latest = read_state(project_root, run_id)
            if latest is None:
                return {"ok": False, "status": "unknown", "node": None, "error": "Unknown run."}
            state = latest
            if state.get("status") in ("running", "scheduled") and not pid_alive(state.get("pid")):
                state.update(status="error", error=state.get("error") or "Process ended unexpectedly.")
                replace_state(project_root, run_id, state)
            status = state.get("status") or "unknown"
    agents = state.get("agents")
    if not isinstance(agents, dict):
        agents = {}
    nodes = state.get("nodes")
    if not isinstance(nodes, list):
        nodes = []
    nodes = [name for name in nodes if isinstance(name, str)]
    since = state.get("node_since")
    if not isinstance(since, (int, float)) or since <= 0:
        try:
            since = _run_path(project_root, run_id).stat().st_mtime
        except OSError:
            since = 0
    return {
        "ok": True,
        "status": status,
        "node": state.get("node"),
        "nodes": nodes,
        "error": state.get("error"),
        "id": run_id,
        "color": state.get("color"),
        "node_since": since,
        "agents": agents,
        "start_at": state.get("start_at") if isinstance(state.get("start_at"), str) else None,
    }


def list_states(project_root):
    try:
        folder = _run_dir(project_root)
    except ValueError:
        return []
    if not folder.is_dir():
        return []
    items = []
    for path in sorted(folder.glob("*.json")):
        if path.name.endswith(".tmp"):
            continue
        try:
            result = reconcile(project_root, path.stem)
        except ValueError:
            continue
        if result["ok"]:
            items.append(result)
    return items
