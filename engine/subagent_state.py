"""YAAM task state is distinct from a provider's execution state."""

WORKING = frozenset(("running", "working", "pending", "queued", "in_progress"))
ERROR = frozenset(("failed", "error", "errored", "crashed"))


def public_status(record):
    if record.get("permissionRequest") and not record.get("resolution"):
        return "waiting"
    from engine.subagent_memory import normalize_resolution
    raw = str(record.get("status") or "waiting").lower()
    if raw in ("completed", "complete") and normalize_resolution(record.get("resolution"), record):
        return "completed"
    native = str(record.get("nativeStatus") or raw).lower()
    if native in WORKING:
        return "running"
    if native in ERROR:
        return "failed"
    # A successful native return, a question, or an explicit stop still needs
    # the parent's decision. None can authorize archive by itself.
    return "waiting"


def normalize_state(record):
    return {**record, "nativeStatus": record.get("nativeStatus") or record.get("status") or "waiting",
            "status": public_status(record)}
