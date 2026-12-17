"""Chat-owned terminals in the PTY worker, independent of provider and page lifetimes."""
import os
import re
import secrets
import sqlite3
import time

from engine import terminal_launch
from engine.chat_terminal_history import CHUNK, History, TERMINAL_ID, history_path

FLUSH_SECONDS = 0.016
OUTPUT_BATCH = 128 * 1024
MAX_INPUT = 65536
MAX_PENDING = 1024 * 1024
MAX_ACTIVE = 64
STORAGE_ERRORS = (OSError, sqlite3.Error, ValueError)
_ALT_SCREEN = re.compile(r"\x1b(?:\[\?(?:47|1047|1049)([hl])|c)")


def shell_choices():
    choices = terminal_launch.interactive_catalog()
    ordered = sorted(choices["shells"], key=lambda row: row["id"] != choices["default"])
    return dict(default=choices["default"], shells=[dict(id=row["id"], name=row["name"]) for row in ordered])


def launch_plan(folder, shell, cols, rows, locale):
    choices = terminal_launch.interactive_catalog()
    if not choices["shells"]:
        raise ValueError("No shell was found.")
    if shell and not any(item["id"] == shell for item in choices["shells"]):
        raise ValueError("The selected shell was not found.")
    cwd = folder / "output"
    if cwd.resolve() != cwd:
        raise ValueError("Invalid terminal working directory.")
    cwd.mkdir(mode=0o700, exist_ok=True)
    plan = terminal_launch.prepare(str(folder), dict(shell=shell, cwd=str(cwd), cols=cols, rows=rows),
                                   catalogOverride=choices, locale=locale)
    if not plan["ok"] or plan["cwd"] != str(cwd):
        raise ValueError("The terminal could not be started.")
    # Shells are not engine clients. Never inherit provider launch paths, the
    # desktop's private bridges, or an instruction to run Electron as node.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("YAAM_", "ELECTRON_"))
           and k.upper() not in ("PYTHONPATH", "PYTHONUNBUFFERED", "PYTHONIOENCODING")}
    env.update(plan["env"])
    if os.name != "nt":
        env["SHELL"] = plan["shell"]["path"]
    return plan["shell"]["id"], dict(file=plan["shell"]["path"], args=plan["args"], env=env,
                                     cwd=plan["cwd"], cols=cols, rows=rows)


class Live:
    def __init__(self, path, chat_id, history, record, session, send):
        self.path, self.chat_id, self.history = path, chat_id, history
        self.record, self.session, self.send = record, session, send
        self.buffer = []
        self.length = 0
        self.deadline = None
        self.escape = ("", 0)
        self.opening = 0
        self.input_version = secrets.token_hex(16)
        self.model_prefix = ""
        self.error = False
        session.consume = self.output

    def notify(self, **fields):
        self.send(event="changed", chatId=self.chat_id, terminalId=self.record["id"],
                  cursor=self.record["last"], **fields)

    def append(self, kind, value="", **fields):
        self.record["last"] = self.history.append(self.record["id"], kind, value, **fields)

    def output(self, text):
        if self.error:
            return
        self.buffer.append(text)
        self.length += len(text)
        if self.deadline is None:
            self.deadline = time.monotonic() + FLUSH_SECONDS
        if self.length >= OUTPUT_BATCH:
            self.flush()

    def screen_change(self, text):
        # A TUI may draw a header just once, then update a single line for
        # many megabytes. Bookmark the switch to its alternate buffer. An
        # escape can straddle two flushes, even with input events in between.
        prefix, earlier = self.escape
        if not prefix and "\x1b" not in text:
            return None, ()
        combined = prefix + text
        current = self.record["screenAfter"]
        screens = []
        def before(offset):
            return earlier if offset < len(prefix) else self.record["last"] + (offset - len(prefix)) // CHUNK
        for match in _ALT_SCREEN.finditer(combined):
            if match[1] == "h":
                if not current:
                    current = before(match.start())
                    self.opening = before(match.end() - 1) + 1
            elif current:
                # Retain every chunk touched by either escape, including
                # sequences split across writes. Only the interior is skipped.
                closing = before(match.start()) + 1
                if self.opening and closing > self.opening + 1:
                    screens.append((closing, self.opening))
                current = self.opening = 0
        start = combined.rfind("\x1b")
        tail = combined[start:] if len(combined) - start < 8 else ""
        self.escape = (tail, before(start)) if re.fullmatch(r"\x1b(?:\[\??\d{0,4})?", tail) else ("", 0)
        return (current if current != self.record["screenAfter"] else None), screens

    def flush(self):
        if not self.buffer:
            return
        value = "".join(self.buffer)
        self.buffer.clear()
        self.length = 0
        self.deadline = None
        try:
            screen, screens = self.screen_change(value)
            self.append("output", value, screen_after=screen, screens=screens)
            if screen is not None:
                self.record["screenAfter"] = screen
            self.notify()
        except STORAGE_ERRORS:
            # Never keep running a shell that is silently losing its history.
            self.error = True
            self.notify(error="Could not save terminal history.")
            self.session.kill(force=True)

    def probe(self):
        cwd = terminal_launch.current_directory(self.session.proc.pid)
        if not cwd:
            raise ValueError("The working directory of the terminal is unavailable.")
        return dict(cwd=cwd, version=self.input_version, prefix=self.model_prefix)

    def write(self, data, model, proof, cwd):
        if not isinstance(data, str) or not data or len(data.encode("utf-8")) > MAX_INPUT:
            raise ValueError("Invalid terminal input.")
        if len(self.session.pending) + len(data.encode("utf-8")) > MAX_PENDING:
            raise ValueError("The terminal is still receiving input.")
        if model:
            probe = self.probe()
            if proof != probe["version"] or cwd != probe["cwd"]:
                raise ValueError("The terminal changed during approval. Read it again before writing.")
        self.flush()
        if self.error:
            raise ValueError("Could not save terminal history.")
        self.input_version = secrets.token_hex(16)
        # Keep visible model input separate from the PTY echo, including
        # keystrokes sent to programs with local echo disabled. Never log the
        # user's raw keystrokes: only the PTY may echo them (password prompts).
        preview = None
        if model:
            self.append("model", data)
            line = self.model_prefix + data
            preview = line if len(line) <= 400 else line[:399] + "…"
            self.model_prefix = line.replace("\r", "\n").replace("\x03", "\n").split("\n")[-1][-MAX_INPUT:]
        elif "\r" in data or "\n" in data or data == "\x03":
            self.append("user", "interrupt" if data == "\x03" else "")
            self.model_prefix = ""
        self.session.write(data)
        if model:
            self.notify(modelInput=preview)
        elif "\r" in data or "\n" in data or data == "\x03":
            self.notify()
        return dict(cursor=self.record["last"])


class ChatTerminals:
    """All operations, including PTY readiness, are ordered on the selector thread."""
    def __init__(self, sessions, selector, spawn, send):
        self.sessions, self.selector, self.spawn, self.send = sessions, selector, spawn, send
        self.live = {}

    def deadlines(self):
        return [s.deadline for s in self.live.values() if s.deadline is not None]

    def flush_due(self):
        now = time.monotonic()
        for item in self.live.values():
            if item.deadline is not None and item.deadline <= now:
                item.flush()

    def describe(self, path, record):
        current = self.live.get(record["id"])
        active = current is not None and current.path == path
        return {**record, "running": active and not current.session.stopping,
                "stopping": active and current.session.stopping}

    def start(self, path, chat_id, history, op, fields):
        if len(self.sessions) >= MAX_ACTIVE:
            raise ValueError("Too many active terminals.")
        identity = fields.get("terminal_id") if op == "restart_terminal" else "term-" + secrets.token_hex(12)
        if identity in self.sessions:
            raise ValueError("This terminal is already running.")
        previous = history.get(identity) if op == "restart_terminal" else {}
        cols, rows = previous.get("cols", 88), previous.get("rows", 18)
        # Reject a conflicting name before launching even the shell's startup scripts.
        title = previous["title"] if previous else history.new_title(fields.get("title"), fields.get("prefix", "Terminal"))
        entry = fields.get("entry") or ""
        if not isinstance(entry, str) or len(entry) > 256:
            raise ValueError("Invalid terminal message.")
        shell, command = launch_plan(path.parent, fields.get("shell") or previous.get("shell"),
                                     cols, rows, fields.get("locale") or "")
        session = self.spawn(identity, command)
        try:
            session.watch(self.selector)
            record = history.start(identity, title, shell, command["cwd"], entry, cols, rows,
                                   restart=bool(previous))
            item = Live(path, chat_id, history, record, session, self.send)
        except Exception:
            session.close(self.selector)
            raise
        self.sessions[identity] = session
        self.live[identity] = item
        result = self.describe(path, record)
        item.notify(terminal=result)
        return dict(terminal=result, cursor=record["last"])

    def ended(self, identity, code, signal):
        item = self.live.pop(identity)
        try:
            item.flush()
            item.append("exit", exit_info=(code, signal))
            item.record.update(exitCode=code, signal=signal)
            item.notify(terminal=self.describe(item.path, item.record), active=len(self.live))
        except STORAGE_ERRORS:
            item.notify(error="Could not save terminal history.")
        finally:
            item.session.consume = None
            item.history.close()

    def release(self, chat_ids=None):
        for identity, item in list(self.live.items()):
            if chat_ids is not None and item.chat_id not in chat_ids:
                continue
            self.sessions.pop(identity, None)
            item.session.close(self.selector)
            self.ended(identity, None, None)

    def request(self, cmd):
        action = cmd["action"]
        if action == "release":
            self.release(cmd.get("chatIds"))
            return {}
        if action == "shells":
            return shell_choices()
        chat_id, fields = cmd["chatId"], cmd["fields"]
        path = history_path(cmd["root"], chat_id)
        identity = fields.get("terminal_id", "")
        if action not in ("create_terminal", "list_terminals") and (
                not isinstance(identity, str) or not TERMINAL_ID.fullmatch(identity)):
            raise ValueError("Invalid terminal ID.")
        item = self.live.get(identity)
        if item and item.path != path:
            raise ValueError("Unknown terminal in this chat.")
        if action == "list_terminals" and not path.exists():
            return dict(terminals=[])
        if action != "create_terminal" and not path.exists():
            raise ValueError("Unknown terminal in this chat.")
        if action in ("create_terminal", "restart_terminal", "list_terminals", "read_terminal", "rename_terminal"):
            if action == "rename_terminal" and cmd.get("model"):
                raise ValueError("Unknown terminal operation.")
            if item:
                item.flush()
            writable = action in ("create_terminal", "restart_terminal", "rename_terminal")
            history = item.history if item else History(path, writable=writable)
            try:
                if action == "list_terminals":
                    return dict(terminals=[self.describe(path, row) for row in history.list(fields.get("title"))])
                if action == "rename_terminal":
                    record = history.rename(identity, fields.get("title"))
                    if item:
                        item.record["title"] = record["title"]
                    result = self.describe(path, record)
                    self.send(event="changed", chatId=chat_id, terminalId=identity, cursor=record["last"], terminal=result)
                    return dict(terminal=result)
                if action == "read_terminal":
                    page = history.page(identity, after=fields.get("after"), before=fields.get("before"),
                                        screen=not cmd.get("model") and fields.get("screen") is True,
                                        limit=32768 if cmd.get("model") else 128 * 1024)
                    if not cmd.get("model") and fields.get("transcript") is True:
                        from engine.chat_terminal_mcp import transcript
                        page["events"] = transcript(page["events"])
                    return dict(terminal=self.describe(path, history.get(identity)), **page)
                result = self.start(path, chat_id, history, action, fields)
                history = None  # The live session now owns the DB handle.
                return result
            finally:
                if history and not item:
                    history.close()
        if not item or item.session.stopping or not item.session.proc.isalive():
            raise ValueError("This terminal is stopped. Restart it before sending input.")
        session = item.session
        if action == "probe":
            return item.probe()
        if action == "write_terminal":
            result = item.write(fields.get("text"), cmd.get("model"), fields.get("version"), fields.get("cwd"))
            session.watch(self.selector)
            return result
        if action == "resize":
            cols, rows = fields.get("cols"), fields.get("rows")
            if type(cols) is not int or type(rows) is not int or not (2 <= cols <= 1000 and 1 <= rows <= 500):
                raise ValueError("Invalid terminal size.")
            if (cols, rows) != (item.record["cols"], item.record["rows"]):
                item.flush()
                session.proc.setwinsize(rows, cols)
                item.record.update(cols=cols, rows=rows)
                item.append("resize", f"{cols}x{rows}", size=(cols, rows))
                item.notify()
            return {}
        if action == "close_terminal":
            item.flush()
            session.kill()
            session.watch(self.selector)
            result = self.describe(path, item.record)
            item.notify(terminal=result)
            return dict(terminal=result)
        raise ValueError("Unknown terminal operation.")
