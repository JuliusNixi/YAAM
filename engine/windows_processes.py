"""One process snapshot for the installed Windows application's shutdown."""
import json

import psutil


def snapshot():
    # On Windows Process.ppid() may enumerate every process on every call.
    # Use psutil's single native snapshot when available, falling back to
    # the public API on versions that don't expose the fast path.
    get_parents = getattr(psutil, "_ppid_map", None)
    parents = get_parents() if get_parents else None
    attributes = ["pid", "create_time"] if parents is not None else ["pid", "create_time", "ppid"]
    for process in psutil.process_iter(attributes):
        info = process.info
        pid = info["pid"]
        parent = parents.get(pid) if parents is not None else info["ppid"]
        if parent is None or info["create_time"] is None:
            continue
        yield {"ProcessId": pid, "ParentProcessId": parent, "CreationDate": info["create_time"]}


if __name__ == "__main__":
    print(json.dumps(list(snapshot()), separators=(",", ":")))
