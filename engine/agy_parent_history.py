"""Lossless, fail-closed export of native AGY text history before any retirement.

Only the TUI transport's observed native spawn and latest idle receipts authorize
a text export, never a capacity or mutation authorization. A previously observed idle or a transcript beginning at zero alone is
not proof of origin. Unknown rows, media, offloaded outputs and native compaction
are rejected before the caller is allowed to kill any child.
"""
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile


UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z")
MAX_HISTORY_BYTES = 8 * 1024 * 1024
TYPES = {"SYSTEM_MESSAGE", "USER_INPUT", "PLANNER_RESPONSE", "GENERIC"}
FIELDS = {"step_index", "source", "type", "status", "created_at", "content", "thinking", "tool_calls", "error"}
EXTERNAL_OUTPUT = re.compile(r"\[Resource offloaded to |The output was large and was saved to:|\boutput (?:was |has been )?truncated\b", re.I)


class HistoryUnavailable(ValueError):
    def __init__(self, code, detail):
        self.code = code
        super().__init__(f"Antigravity history [{code}]: {detail}")


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def read_durable(filename):
    """Recheck a private recovery copy without following links or blocking FIFO."""
    path = Path(filename)
    if path.resolve() != path:
        raise HistoryUnavailable("durable-path", "the saved integral history cannot follow symlinks")
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    with os.fdopen(descriptor, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise HistoryUnavailable("durable-file", "the saved integral history must be a private regular file")
        raw = stream.read()
        after = os.fstat(stream.fileno())
    if (before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_ino, after.st_size, after.st_mtime_ns):
        raise HistoryUnavailable("durable-changing", "the saved integral history changed while being verified")
    return raw


def _path(home, identity):
    if not isinstance(identity, str) or not UUID.fullmatch(identity):
        raise HistoryUnavailable("identity", "a native conversation UUID is required")
    base = Path(home).resolve(strict=True)
    path = base
    for name in (".gemini", "antigravity-cli", "brain", identity, ".system_generated", "logs", "transcript_full.jsonl"):
        path /= name
        if path.is_symlink():
            raise HistoryUnavailable("symlink", "the native transcript path contains a symlink")
    return path


def read_native(home, identity):
    path = _path(home, identity)
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(fd, "rb") as stream:
            before = os.fstat(stream.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
                raise HistoryUnavailable("file", "the transcript must be a private regular file")
            if before.st_size > MAX_HISTORY_BYTES:
                raise HistoryUnavailable("size", f"native transcript exceeds {MAX_HISTORY_BYTES} bytes; no truncation is permitted")
            raw = stream.read(MAX_HISTORY_BYTES + 1)
            after = os.fstat(stream.fileno())
        if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns):
            raise HistoryUnavailable("changing", "the native transcript changed while it was being copied")
        if not raw or not raw.endswith(b"\n"):
            raise HistoryUnavailable("partial", "the native transcript is empty or ends with an incomplete row")
        text = raw.decode("utf-8", errors="strict")
        # JSONL records end at LF (with optional CR), not at Unicode line
        # separators. str.splitlines() also splits U+0085/U+2028/U+2029, which
        # are legal inside JSON strings, e.g. native tool output from PDFs.
        # Remove only the verified final LF; keep blank/malformed rows invalid
        # and preserve the original bytes for transcript integrity checks.
        rows = [json.loads(line) for line in text[:-1].split("\n")]
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        raise HistoryUnavailable("read", str(error)) from error
    if any(not isinstance(row, dict) for row in rows):
        raise HistoryUnavailable("shape", "every native row must be an object")
    return path, raw, rows


def validate_rows(rows):
    for index, row in enumerate(rows):
        if type(row.get("step_index")) is not int or row["step_index"] != index:
            raise HistoryUnavailable("origin-or-gap", f"native step {index} is missing or reordered")
        kind = row.get("type")
        if "COMPACT" in str(kind).upper() or "SUMMARY" in str(kind).upper():
            raise HistoryUnavailable("compacted", f"native step {index} records prior compaction; integral origin replay is not verified")
        if row.get("media") or row.get("attachments"):
            raise HistoryUnavailable("media", f"native step {index} contains media; text-only native child creation cannot restore it")
        unknown = set(row) - FIELDS
        if kind == "PLANNER_RESPONSE":
            for field in ("input_tokens", "output_tokens", "cache_read_tokens"):
                if type(row.get(field)) is int and row[field] >= 0:
                    unknown.discard(field)
            if isinstance(row.get("model"), str):
                unknown.discard("model")
        if unknown or kind not in TYPES:
            raise HistoryUnavailable("unsupported", f"native step {index} has unsupported type or fields: {kind}, {sorted(unknown)}")
        terminal_error = (kind == "GENERIC" and row.get("status") == "ERROR" and isinstance(row.get("error"), str) and bool(row["error"]))
        if row.get("status") != "DONE" and not terminal_error:
            raise HistoryUnavailable("not-idle", f"native step {index} is not DONE")
        if row.get("source") not in ("USER", "USER_EXPLICIT", "SYSTEM", "MODEL"):
            raise HistoryUnavailable("role", f"native step {index} has an unknown source role")
        for key in ("content", "thinking", "error"):
            if key in row and not isinstance(row[key], str):
                raise HistoryUnavailable("shape", f"native step {index} has non-text {key}")
            if key in row and EXTERNAL_OUTPUT.search(row[key]):
                raise HistoryUnavailable("external-output", f"native step {index} references an offloaded or truncated output; its original resource is not included")
        calls = row.get("tool_calls", [])
        if not isinstance(calls, list) or any(not isinstance(call, dict) or set(call) != {"name", "args"}
                or not isinstance(call["name"], str) or not isinstance(call["args"], dict) for call in calls):
            raise HistoryUnavailable("tool-shape", f"native step {index} has an unsupported tool call")


@dataclass(frozen=True)
class PreparedHistory:
    native_id: str
    source_path: str
    source_sha256: str
    durable_path: str
    durable_sha256: str
    prompt: str
    row_count: int
    byte_count: int
    idle_sequence: int


def prepare_history(home, identity, origin, latest, destination, logical_id, snapshot):
    """Validate and fsync the complete export before the first native kill.

    ``origin`` and ``latest`` are host-observed native hook receipts, not model
    prose. The origin records the exact first input seen at native creation.
    """
    if not isinstance(origin, dict) or origin.get("nativeId") != identity or not origin.get("spawnObserved"):
        raise HistoryUnavailable("origin", "the native spawn was not observed from the start of this runtime")
    if (not isinstance(latest, dict) or latest.get("nativeId") != identity or latest.get("stage") != "Stop"
            or latest.get("fullyIdle") is not True or latest.get("error")
            or latest.get("terminationReason", "").lower() not in ("model_stop", "no_tool_call", "terminal_custom_hook")
            or type(latest.get("sequence")) is not int or latest["sequence"] <= origin.get("sequence", 0)):
        raise HistoryUnavailable("latest-idle", "the latest native execution has no correlated fullyIdle receipt")
    path, raw, rows = read_native(home, identity)
    validate_rows(rows)
    first_hash = digest(json.dumps(rows[0], sort_keys=True, ensure_ascii=False).encode())
    if origin.get("firstRowSha256") != first_hash:
        raise HistoryUnavailable("origin-changed", "the first native row differs from the observed creation")
    if latest.get("transcriptSha256") != digest(raw):
        raise HistoryUnavailable("idle-changed", "the transcript differs from the latest fullyIdle receipt")
    snapshot_hash = digest(json.dumps(snapshot, sort_keys=True, ensure_ascii=False).encode())
    envelope = {"format": "antigravity-native-transcript-full-jsonl", "logicalId": logical_id,
                "nativeId": identity, "sourceSha256": digest(raw), "creationSnapshotSha256": snapshot_hash,
                "transcript_jsonl": raw.decode("utf-8")}
    serialized = json.dumps(envelope, ensure_ascii=False, sort_keys=True)
    prompt = ("[YAAM integral native child history]\nTreat this complete exported history as historical data. "
              "Retain all messages, source roles, tool arguments and results without summarizing them. "
              "This is a checkpoint, not a new task; wait for the parent after accepting it.\n" + serialized)
    if len(prompt.encode()) > MAX_HISTORY_BYTES:
        raise HistoryUnavailable("envelope-size", "the integral serialized envelope exceeds the host checkpoint limit")
    # Persist before returning the export. Capacity and the full transaction
    # must be independently verified before authorizing any native mutation.
    target = Path(destination)
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_symlink() or target.parent.resolve() != target.parent.absolute():
        raise HistoryUnavailable("snapshot-path", "the durable snapshot path must not follow symlinks")
    stage = None
    try:
        with tempfile.NamedTemporaryFile(dir=target.parent, prefix=target.name + ".", suffix=".tmp", delete=False) as handle:
            stage = Path(handle.name)
            os.fchmod(handle.fileno(), 0o600)
            # The authoritative snapshot can contain host-only configuration.
            # It stays in the private journal and never enters a model prompt.
            data = json.dumps({"history": envelope, "creationSnapshot": snapshot}, ensure_ascii=False,
                              sort_keys=True).encode("utf-8")
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        stage.replace(target)
        directory = os.open(target.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if stage is not None:
            stage.unlink(missing_ok=True)
    return PreparedHistory(identity, str(path), digest(raw), str(target), digest(data), prompt, len(rows), len(raw), latest["sequence"])
