"""A chat's append-only terminal stream. No terminal bytes go into the chat JSON.

The PTY worker is the only writer. Cursors, not file or screen offsets, let
multiple readers catch up independently while a shell is producing output.
"""
import os
import re
import sqlite3
import stat
from datetime import datetime, timezone
from pathlib import Path

from engine.project_layout import CHAT_ID, TERMINAL_FILES, TERMINAL_HISTORY, chat_file

TERMINAL_ID = re.compile(r"term-[0-9a-f]{24}")
CHUNK = 8192
MAX_CURSOR = (1 << 53) - 1
_COLUMNS = "id,title,shell,cwd,createdAt,entry,cols,rows,last,exitCode,signal,screenAfter"
_KINDS = {"open", "restart", "resize", "user", "model", "output", "exit"}
_SCHEMA = """
CREATE TABLE IF NOT EXISTS terminals (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, shell TEXT NOT NULL, cwd TEXT NOT NULL,
    createdAt TEXT NOT NULL, entry TEXT NOT NULL, cols INTEGER NOT NULL, rows INTEGER NOT NULL,
    last INTEGER NOT NULL DEFAULT 0, exitCode INTEGER, signal INTEGER, screenAfter INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS events (
    terminal TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL,
    at TEXT NOT NULL, PRIMARY KEY (terminal, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS retired (
    terminal TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
    PRIMARY KEY (terminal, first)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS screens (
    terminal TEXT NOT NULL, closing INTEGER NOT NULL, opening INTEGER NOT NULL,
    PRIMARY KEY (terminal, closing)
) WITHOUT ROWID;
"""


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def history_path(root, chat_id):
    """Do not follow a moved conversation, redirected DB or SQLite sidecar."""
    if not isinstance(chat_id, str) or not CHAT_ID.fullmatch(chat_id):
        raise ValueError("Invalid conversation.")
    root = Path(root).resolve(strict=True)
    file = chat_file(root, chat_id)
    folder = file.parent
    if chat_id.startswith("subchat-") and not file.exists():
        file = folder / "subagent-scope.json"
    if folder.resolve(strict=True) != folder or not stat.S_ISREG(file.lstat().st_mode):
        raise ValueError("The conversation is unavailable.")
    for name in (*TERMINAL_FILES, TERMINAL_HISTORY + "-wal", TERMINAL_HISTORY + "-shm"):
        try:
            info = (folder / name).lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or name not in TERMINAL_FILES:
            raise ValueError("Invalid terminal history.")
    return folder / TERMINAL_HISTORY


def _connect(path, *, create=False):
    if create and not path.exists():
        try:
            os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        except FileExistsError:
            pass
    # A crash can leave a hot rollback journal. Even a read has to let
    # SQLite recover that transaction before the previous stream is visible.
    recovery = path.with_name(path.name + "-journal").exists()
    db = sqlite3.connect(path.as_uri() + ("?mode=rw" if create or recovery else "?mode=ro"), uri=True, timeout=1)
    db.row_factory = sqlite3.Row
    try:
        # A project may have been imported from elsewhere. Legitimate rows
        # are at most a UTF-8 chunk plus a few bytes of metadata.
        if hasattr(db, "setlimit"):
            db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 256 * 1024)
        db.execute("PRAGMA trusted_schema=OFF")
        if create:
            db.execute("PRAGMA journal_mode=DELETE")
            db.execute("PRAGMA synchronous=NORMAL")
            db.executescript(_SCHEMA)
        return db
    except Exception:
        db.close()
        raise


def inventory(scope):
    """Tiny hints for a new CLI or follow-up. A live PID is never assumed."""
    if not scope or not scope.get("root") or not scope.get("chat_id"):
        return []
    try:
        path = history_path(scope["root"], scope["chat_id"])
        if not path.exists():
            return []
        db = _connect(path)
        try:
            return [dict(id=row["id"], shell=row["shell"], cursor=row["last"])
                    for row in db.execute("SELECT id,shell,last FROM terminals WHERE last>0 ORDER BY rowid DESC LIMIT 16")
                    if TERMINAL_ID.fullmatch(row["id"]) and re.fullmatch(r"[a-z0-9_-]{1,32}", row["shell"])
                    and type(row["last"]) is int and 0 <= row["last"] <= MAX_CURSOR]
        finally:
            db.close()
    except (OSError, sqlite3.Error, TypeError, ValueError, RuntimeError):
        return []


def _record(row):
    """Validate persisted screen sizes before passing them to a PTY or xterm."""
    data = dict(row)
    if (not all(isinstance(data[key], str) for key in ("id", "title", "shell", "cwd", "createdAt", "entry"))
            or not TERMINAL_ID.fullmatch(data["id"]) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", data["shell"])
            or len(data["title"]) > 100 or len(data["entry"]) > 256 or len(data["createdAt"]) > 64
            or type(data["cols"]) is not int or not 2 <= data["cols"] <= 1000
            or type(data["rows"]) is not int or not 1 <= data["rows"] <= 500
            or type(data["last"]) is not int or not 1 <= data["last"] <= MAX_CURSOR
            or type(data["screenAfter"]) is not int or not 0 <= data["screenAfter"] < data["last"]
            or any(data[key] is not None and type(data[key]) is not int for key in ("exitCode", "signal"))):
        raise ValueError("Invalid terminal history.")
    return data


def checkpoint(home):
    """Only cursor and screen metadata enter a turn checkpoint, never bytes."""
    history = History(history_path(home.parent.parent.parent, home.name), writable=False)
    try:
        return {row["id"]: [row[k] for k in ("last", "shell", "cols", "rows", "exitCode", "signal", "screenAfter")]
                for row in history.list()}
    finally:
        history.close()


def rewind(home, positions, discarded_entries):
    """Hide the discarded branch without replaying, copying or erasing its output.

    The host closes this conversation's PTYs before committing the rewind.
    Cursors stay monotonic even if the same terminal is subsequently restarted.
    """
    history = History(history_path(home.parent.parent.parent, home.name))
    try:
        with history.db:
            for record in history.list():
                identity, end = record["id"], record["last"]
                if positions is None and record["entry"] not in discarded_entries:
                    continue  # Older transcript with no turn checkpoint.
                prior = (positions or {}).get(identity)
                if not prior:
                    history.db.execute("UPDATE terminals SET last=0 WHERE id=?", (identity,))
                elif prior[0] < end:
                    history.db.execute("INSERT OR REPLACE INTO retired VALUES(?,?,?)",
                                       (identity, prior[0] + 1, end))
                    history.db.execute("UPDATE terminals SET last=?,shell=?,cols=?,rows=?,exitCode=?,signal=?,screenAfter=? WHERE id=?",
                                       (*prior, identity))
    finally:
        history.close()


class History:
    def __init__(self, path, *, writable=True):
        self.db = _connect(path, create=writable)

    def close(self):
        self.db.close()

    def get(self, identity):
        row = self.db.execute(f"SELECT {_COLUMNS} FROM terminals WHERE id=? AND last>0", (identity,)).fetchone()
        if row is None:
            raise ValueError("Unknown terminal in this chat.")
        return _record(row)

    def list(self):
        return [_record(row) for row in self.db.execute(f"SELECT {_COLUMNS} FROM terminals WHERE last>0 ORDER BY rowid")]

    def start(self, identity, title, shell, cwd, entry, cols, rows, *, restart=False):
        at = now()
        with self.db:
            if restart:
                self.db.execute("UPDATE terminals SET shell=?,cwd=?,cols=?,rows=?,exitCode=NULL,signal=NULL,screenAfter=0 WHERE id=?",
                                (shell, cwd, cols, rows, identity))
            else:
                self.db.execute("INSERT INTO terminals(id,title,shell,cwd,createdAt,entry,cols,rows) VALUES(?,?,?,?,?,?,?,?)",
                                (identity, title, shell, cwd, at, entry, cols, rows))
            self._insert(identity, "restart" if restart else "open", shell, at)
        return self.get(identity)

    def _insert(self, identity, kind, value, at):
        # Split on Unicode code points so that even a large paste or output
        # burst can be paged without truncation or a malformed UTF-8 suffix.
        seq = self.db.execute("SELECT MAX(seq) FROM events WHERE terminal=?", (identity,)).fetchone()[0] or 0
        for offset in range(0, max(1, len(value)), CHUNK):
            seq += 1
            self.db.execute("INSERT INTO events VALUES(?,?,?,?,?)", (identity, seq, kind, value[offset:offset + CHUNK], at))
        self.db.execute("UPDATE terminals SET last=? WHERE id=?", (seq, identity))
        return seq

    def append(self, identity, kind, value="", *, size=None, exit_info=None, screen_after=None, screens=()):
        with self.db:
            if size:
                self.db.execute("UPDATE terminals SET cols=?,rows=? WHERE id=?", (*size, identity))
            if exit_info:
                self.db.execute("UPDATE terminals SET exitCode=?,signal=? WHERE id=?", (*exit_info, identity))
            if screen_after is not None:
                self.db.execute("UPDATE terminals SET screenAfter=? WHERE id=?", (screen_after, identity))
            if screens:
                self.db.executemany("INSERT INTO screens VALUES(?,?,?)",
                                    ((identity, closing, opening) for closing, opening in screens))
            return self._insert(identity, kind, value, now())

    def _rows(self, query, identity, last, bound, screen):
        # A completed alternate screen restores the normal buffer. Keep the
        # two switches and jump over its body when reconstructing a display.
        # In particular, never start replay halfway through a long TUI.
        jumps = {}
        if screen:
            for end, start in self.db.execute("""SELECT closing,opening FROM screens
                    WHERE terminal=? AND closing<? ORDER BY closing DESC LIMIT 256""", (identity, bound)):
                if type(start) is int and type(end) is int and 0 < start < end - 1:
                    jumps[end] = start
        remaining = 256
        while remaining:
            for row in self.db.execute(query + " LIMIT ?", (identity, last, bound, remaining)):
                remaining -= 1
                yield row
                # Backward display reads only need the current shell. Keep
                # the boundary itself so a mounted xterm can reset as well.
                # Transcript and MCP readers can still cross all restarts.
                if screen and row["kind"] == "restart":
                    return
                if row["seq"] in jumps:
                    bound = jumps[row["seq"]] + 1
                    break
            else:
                break

    def page(self, identity, *, after=None, before=None, limit=32768, screen=False):
        record = self.get(identity)
        if after is not None and before is not None:
            raise ValueError("Supply only one terminal cursor.")
        for cursor in (after, before):
            if cursor is not None and (type(cursor) is not int or not 0 <= cursor <= MAX_CURSOR):
                raise ValueError("Invalid terminal cursor.")
        # With no cursor the most recent screen is useful. A forward reader
        # can use after=0 to replay everything from the beginning.
        forward = after is not None
        bound = after if forward else (before if before is not None else record["last"] + 1)
        query = """SELECT seq,kind,data,at FROM events WHERE terminal=? AND seq<=?
                   AND NOT EXISTS (SELECT 1 FROM retired r WHERE r.terminal=events.terminal
                                   AND events.seq BETWEEN r.first AND r.last) AND seq """ + (
            "> ? ORDER BY seq" if forward else "< ? ORDER BY seq DESC")
        rows, total = [], 0
        for row in self._rows(query, identity, record["last"], bound, screen and not forward):
            if (type(row["seq"]) is not int or not 1 <= row["seq"] <= record["last"]
                    or row["kind"] not in _KINDS or not isinstance(row["at"], str) or len(row["at"]) > 64
                    or not isinstance(row["data"], str) or len(row["data"]) > CHUNK):
                raise ValueError("Invalid terminal history.")
            length = len(row["data"])
            if rows and total + length > limit:
                break
            total += length
            rows.append(dict(row))
        if not forward:
            rows.reverse()
        if not rows and forward and bound < record["last"]:
            raise ValueError("Invalid terminal history.")
        first = rows[0]["seq"] if rows else min(record["last"] + 1, bound + int(forward))
        last = rows[-1]["seq"] if rows else max(0, first - 1)
        return dict(events=rows, first=first, cursor=last, hasEarlier=first > 1, hasMore=last < record["last"])
