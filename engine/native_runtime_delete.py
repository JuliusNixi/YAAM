"""Selective physical erasure in YAAM-owned provider homes.

Dedicated child stores are unlinked. Shared JSONL is filtered only after its
writers have released it; known SQLite stores use transactions and checkpoint
their WAL. No provider process is stopped and no global provider home is read.
"""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import subprocess
import tempfile

from engine.native_archive_access import _runtime_path, _blocked
from engine.project_layout import chat_dir

# Schema/ownership keys observed in the native provider's private stores.
# Only these tables are changed; sibling rows and provider migrations remain.
DATABASES = {
    'conversation_summaries.db': {'conversation_summaries': ('conversation_id',)},
    "session_search.sqlite": {"session_docs": ("session_id",)},
    "state_5.sqlite": {"thread_dynamic_tools": ("thread_id",), "thread_artifacts": ("thread_id",),
        "thread_spawn_edges": ("parent_thread_id", "child_thread_id"), "threads": ("id",)},
    "thread_history_1.sqlite": {name: ("thread_id",) for name in
        ("thread_items", "thread_turns", "thread_realtime_items", "thread_history_projection_state")},
    "logs_2.sqlite": {"logs": ("thread_id",)},
    "goals_1.sqlite": {"thread_goal_continuation_deferrals": ("thread_id",), "thread_goals": ("thread_id",)},
    "queue_1.sqlite": {"queued_items": ("thread_id",), "queued_thread_revisions": ("thread_id",)},
    "memories_1.sqlite": {"stage1_outputs": ("thread_id",), "jobs": ("job_key",)},
}


RUNTIME_BUSY = "Native runtime is still active; shared cleanup resumes after release."


def cleanup_deferred(entry):
    # Receipts from older releases stored just the runtime diagnostic.
    return entry.get("deferred") in ("runtime", "writer") or entry.get("reason") == RUNTIME_BUSY


class NativeFileInUse(BlockingIOError):
    """A shared native file is still open for another process."""


def pending_file(owner, path, error):
    entry = {"path": str(path.relative_to(owner)), "reason": str(error)}
    if isinstance(error, NativeFileInUse):
        entry["deferred"] = "writer"
    return entry


def _regular(path):
    info = path.lstat()
    if path.resolve() != path or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("Native shared data must be a private regular file.")
    return info


def _home_parts(parts):
    from engine.file_access import RUNTIME_HOMES
    for index, part in enumerate(parts):
        if part.startswith(RUNTIME_HOMES):
            below = parts[index + 1:]
            if below and below[0] in ("codex", "grok", "claude", "qwen", "runtime"):
                below = below[1:]
            yield below


def _shared(parts):
    for below in _home_parts(parts):
        if below == ["logs", "unified.jsonl"]:
            return "jsonl"
        if below == ["sessions", "session_search.sqlite"]:
            return "sqlite"
        if len(below) == 1 and below[0] in DATABASES:
            return "sqlite"
        if below == ['.gemini', 'antigravity-cli', 'conversation_summaries.db']:
            return 'sqlite'
        if len(below) == 4 and below[:3] == ['.gemini', 'antigravity-cli', 'conversations'] and below[-1].endswith('.db'):
            return 'agy-history'
        if len(below) == 1 and below[0].endswith(".sqlite") or (
                len(below) == 2 and below[0] == "sessions" and below[1].startswith("session_search") and below[1].endswith(".sqlite")):
            return "unsupported"
    return None


def _targets(scope, identities):
    from engine.file_access import RUNTIME_HOMES, key
    from engine.native_parent_delete import layout
    identities = {key(value) for value in identities}
    owner = chat_dir(scope["root"], scope["chat_id"])
    for base in (owner, owner / "tmp"):
        if not base.exists():
            continue
        if base.resolve() != base:
            raise ValueError("Unsafe native runtime directory.")
        for home in base.iterdir():
            if not home.name.startswith(RUNTIME_HOMES):
                continue
            if not home.is_dir() and not home.is_symlink():
                continue
            if home.is_symlink():
                raise ValueError("Unsafe native provider home.")
            for directory, folders, files in os.walk(home, followlinks=False):
                for name in [*folders, *files]:
                    path = Path(directory) / name
                    location = _runtime_path(str(path), scope)
                    if location is None:
                        continue
                    kind = _shared(location[1])
                    if kind and not (kind == 'agy-history' and _blocked(location[1], identities)):
                        yield kind, path
                    elif _blocked(location[1], identities):
                        # Shared SQLite sidecars belong to SQLite's own
                        # checkpoint protocol, never to a filesystem unlink.
                        if any(name.startswith(database + "-") for database in DATABASES):
                            continue
                        if name in folders:
                            folders.remove(name)
                        yield "dedicated", path
                    elif name in files and layout(location[1]):
                        yield "parent", path
                folders[:] = [name for name in folders if not (Path(directory) / name).is_symlink()]


def _writers_released(path):
    binary = shutil.which("lsof")
    if not binary:
        raise OSError("Could not verify native log writer release.")
    result = subprocess.run([binary, "-w", "-F", "p", "--", str(path)], capture_output=True, text=True, timeout=5)
    if result.returncode not in (0, 1):
        raise OSError("Could not verify native log writer release.")
    return result.returncode == 1 and not result.stdout.strip()


def _jsonl(path, identities, owner):
    _regular(path)
    raw = path.read_bytes()
    kept, changed = [], False
    for line in raw.splitlines(keepends=True):
        if not line.strip():
            kept.append(line)
            continue
        row = json.loads(line)
        if not isinstance(row, dict):
            raise ValueError("Unknown native diagnostic row format.")
        context = row.get("ctx") if isinstance(row.get("ctx"), dict) else {}
        selected = [row.get("sid"), context.get("subagent_id"), context.get("thread_id")]
        if any(isinstance(value, str) and value in identities for value in selected):
            changed = True
        else:
            kept.append(line)
    if not changed:
        return
    _rewrite(path, raw, b"".join(kept), owner)


def _rewrite(path, raw, output, owner):
    before = _regular(path)
    if not _writers_released(path):
        raise NativeFileInUse("Native diagnostic log still has an open writer; cleanup resumes after release.")
    current = _regular(path)
    if path.read_bytes() != raw or (before.st_ino, before.st_size, before.st_mtime_ns) != (current.st_ino, current.st_size, current.st_mtime_ns):
        raise BlockingIOError("Native diagnostic log changed; retry cleanup.")
    # Drafts are host metadata, outside model-readable runtime artifacts.
    from engine.chat_archive_paths import staging_dir
    descriptor, temporary = tempfile.mkstemp(prefix=".subagent-prune-", suffix=".tmp",
                                             dir=staging_dir(owner / "native-child-generations.json"))
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(output)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def _database_edit(path, identities, projections=None, receipts=None):
    before = _regular(path)
    for suffix in ("-wal", "-shm", "-journal"):
        if Path(str(path) + suffix).exists():
            _regular(Path(str(path) + suffix))
    connection = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=.2)
    try:
        # Opening is read-only until this check: never execute even a PRAGMA
        # against a file substituted between validation and sqlite3.connect.
        current = _regular(path)
        if (before.st_dev, before.st_ino) != (current.st_dev, current.st_ino):
            raise ValueError('Native database identity changed before cleanup.')
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA secure_delete=ON")
        schema = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        mapping = DATABASES[path.name]
        if not set(mapping).intersection(schema):
            raise ValueError("Unknown native database schema; selective cleanup was not applied.")
        connection.execute("BEGIN IMMEDIATE")
        for table, columns in mapping.items():
            if table not in schema:
                continue
            actual = {row[1] for row in connection.execute(f'PRAGMA table_info("{table}")')}
            if not set(columns) <= actual:
                raise ValueError("Native database ownership columns changed; cleanup must be retried with a compatible schema.")
            for offset in range(0, len(identities), 200):
                batch = sorted(identities)[offset:offset + 200]
                terms = " OR ".join(f'"{column}" IN ({",".join("?" for _ in batch)})' for column in columns)
                connection.execute(f'DELETE FROM "{table}" WHERE {terms}', batch * len(columns))
        for (database, identity), content in (projections or {}).items():
            if database == path and path.name == 'session_search.sqlite':
                from engine.native_parent_delete import digest
                connection.execute('UPDATE session_docs SET content=?,content_hash=? WHERE session_id=?',
                                   (content, digest(content), identity))
        if path.name == 'thread_history_1.sqlite':
            from engine.native_parent_delete import clean_codex_cache
            clean_codex_cache(connection, receipts or {}, identities)
        if path.name == "session_search.sqlite" and "session_docs_fts" in schema:
            connection.execute("INSERT INTO session_docs_fts(session_docs_fts) VALUES ('rebuild')")
        connection.commit()
        # SQL vacuum/checkpoint obey the provider's locks. A busy reader means
        # bytes can remain in WAL, so the host must retain its pending receipt.
        connection.execute("VACUUM")
        busy, *_ = connection.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        if busy:
            raise BlockingIOError("Native SQLite readers still retain old WAL pages; cleanup resumes after release.")
    finally:
        connection.close()


def sweep(scope, journal, *, skip_active=False):
    """Run under the parent's host lock; retain only data-free retry metadata."""
    identities = {value for value in journal.get("deletedNativeIds", [])
                  if isinstance(value, str) and value and "/" not in value}
    if not identities:
        return []
    from engine.native_runtime_lease import lease
    from engine.native_child_offline import NativeRuntimeActive, _runtime_stopped
    with ExitStack() as stack:
        try:
            _runtime_stopped(journal)
            stack.enter_context(lease(scope, exclusive=True))
            offline = True
        except (NativeRuntimeActive, BlockingIOError):
            if skip_active:
                # A nested tool or another session is borrowing the same runtime.
                # Its final lease holder will retry against the released stores.
                return journal.get("nativeDeletionPending", [])
            offline = False
        return _sweep_targets(scope, journal, identities, offline)


def _sweep_targets(scope, journal, identities, offline):
    owner = chat_dir(scope["root"], scope["chat_id"])
    targets = list(_targets(scope, identities))
    pending = []
    previous = {entry["path"]: entry for entry in journal.get("nativeDeletionPending", [])}
    projections = {}
    agy_failed = False
    if offline:
        from engine.native_parent_delete import reconcile
        extra, projections = reconcile(scope, journal, targets, identities)
        pending.extend(extra)
        # Correlate mixed AGY records before deleting the native child-origin
        # files which authenticate their spawnStepIndex/specification.
        from engine.native_agy_delete import reconcile_database
        for kind, path in sorted(targets, key=lambda item: str(item[1])):
            if kind != 'agy-history':
                continue
            try:
                reconcile_database(path, scope, journal, identities)
            except FileNotFoundError:
                continue
            except (OSError, ValueError, sqlite3.Error, subprocess.TimeoutExpired) as error:
                agy_failed = True
                pending.append(pending_file(owner, path, error))
                break
    for kind, path in targets:
        try:
            if kind == "dedicated":
                if agy_failed and path.parent.name == 'subagents' and path.parent.parent.name == '.system_generated':
                    continue  # preserve the retry's native origin authority
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path)
                else:
                    path.unlink(missing_ok=True)
            elif not offline:
                relative = str(path.relative_to(owner))
                old = previous.get(relative)
                if old and not cleanup_deferred(old):
                    pending.append(old)  # Keep the original recovery requirement.
                else:
                    pending.append({"path": relative, "reason": RUNTIME_BUSY, "deferred": "runtime"})
            elif kind == 'parent':
                continue
            elif kind == 'agy-history':
                continue  # processed before origin files above
            elif kind == "jsonl":
                _jsonl(path, identities, owner)
            elif kind == "sqlite":
                from engine.native_sqlite_delete import erase
                erase(path, identities, projections, owner, lambda target, ids, values:
                      _database_edit(target, ids, values, journal.get('nativeDeletionReferences')))
            else:
                raise ValueError("Unknown native database layout; physical cleanup requires a compatible schema.")
        except FileNotFoundError:
            continue
        except (OSError, ValueError, sqlite3.Error, subprocess.TimeoutExpired) as error:
            pending.append(pending_file(owner, path, error))
    if pending:
        journal["nativeDeletionPending"] = pending
    else:
        journal.pop("nativeDeletionPending", None)
    return pending


def retry(scope, *, skip_active=False):
    """Reconcile durable erasures at provider launch/release, never stop a CLI."""
    from engine import native_child_generations as generations
    scope = generations.parent_scope(scope)
    if not scope:
        return []
    from engine.chat_access import _locked
    from engine.subagent_store import atomic_json
    if not generations.load(scope).get("deletedNativeIds"):
        return []
    with _locked(scope["root"], scope["chat_id"]):
        journal = generations.load(scope)
        if not journal.get("deletedNativeIds"):
            return []
        if journal.get("parentReset") or any(entry["phase"] in generations.PENDING for entry in journal["children"].values()):
            return journal.get("nativeDeletionPending", [])
        previous = journal.get("nativeDeletionPending", [])
        pending = sweep(scope, journal, skip_active=skip_active)
        if pending != previous:
            atomic_json(generations.path(scope), journal)
        return pending
