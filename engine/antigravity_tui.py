"""One real native AGY TUI process, public keys, and native hook receipts.

No second CLI, private RPC endpoint or database writes are used. Native hook
receipts supply identities and tool results; terminal prose never does. The
terminal is used only for public input, review keys and the rewind selection.
"""
import codecs
import copy
import json
import os
from pathlib import Path
import queue
import re
import shlex
import signal
import struct
import subprocess
import sys
import threading
import time
import unicodedata

from engine import runtime
from engine.antigravity_login import SignInRequired
from engine.errors import EngineError
from engine.permission_rpc import JSONLineProcess
from engine.agy_parent_history import digest, prepare_history, read_native, HistoryUnavailable
from engine.agy_parent_hooks import user_text
from engine.agy_subagent_schema import definition_name, specifications


class Terminal:
    """Small bounded VT screen; escape sequences never become host actions."""
    MAX_ESCAPE = 256

    def __init__(self, height=60, width=160):
        self.height, self.width = height, width
        self.lines = [[" "] * width for _ in range(height)]
        self.row = self.col = 0
        self.cursor_visible = True
        self.pending = ""
        self._state = "text"
        self._string_escape = False

    def _csi(self, parameters, command):
        if parameters == "?25" and command in ("h", "l"):
            self.cursor_visible = command == "h"
            return
        # Private modes, intermediate bytes and malformed parameters are not
        # cursor commands. In particular, int("1?") must never kill the reader.
        if re.fullmatch(r"[0-9;]*", parameters) is None:
            return
        limit = max(self.height, self.width, 3) + 1
        values = []
        for parameter in parameters.split(";"):
            value = 0
            for char in parameter:
                value = min(limit, value * 10 + ord(char) - ord("0"))
            values.append(value)
        n = values[0] or 1
        if command == "A": self.row = max(0, self.row - n)
        elif command == "B": self.row = min(self.height - 1, self.row + n)
        elif command == "C": self.col = min(self.width - 1, self.col + n)
        elif command == "D": self.col = max(0, self.col - n)
        elif command in ("H", "f"):
            self.row = min(self.height - 1, max(0, n - 1))
            self.col = min(self.width - 1, max(0, (values[1] if len(values) > 1 else 1) - 1))
        elif command == "G": self.col = min(self.width - 1, n - 1)
        elif command == "d": self.row = min(self.height - 1, n - 1)
        elif command == "J":
            if values[0] in (2, 3): self.lines = [[" "] * self.width for _ in range(self.height)]
            elif values[0] == 0:
                self.lines[self.row][self.col:] = [" "] * (self.width - self.col)
                for row in range(self.row + 1, self.height): self.lines[row] = [" "] * self.width
            elif values[0] == 1:
                for row in range(self.row): self.lines[row] = [" "] * self.width
                self.lines[self.row][:self.col + 1] = [" "] * (self.col + 1)
        elif command == "K" and values[0] in (0, 1, 2):
            lo, hi = (0, self.width) if values[0] == 2 else ((0, self.col + 1) if values[0] == 1 else (self.col, self.width))
            self.lines[self.row][lo:hi] = [" "] * (hi - lo)
        elif command == "S":
            for _ in range(min(n, self.height)): self.lines.pop(0); self.lines.append([" "] * self.width)
        elif command == "X":
            hi = min(self.width, self.col + n)
            self.lines[self.row][self.col:hi] = [" "] * (hi - self.col)
        elif command == "P":
            count = min(n, self.width - self.col)
            del self.lines[self.row][self.col:self.col + count]
            self.lines[self.row].extend([" "] * count)
        elif command == "M":
            for _ in range(min(n, self.height - self.row)):
                self.lines.pop(self.row); self.lines.append([" "] * self.width)

    def feed(self, text):
        # Never retain an OSC/DCS payload. An overlong CSI is discarded up to
        # its final byte, including across reads, so its tail is not screen text.
        for char in text:
            if self._state in ("osc", "string"):
                if (char in ("\x18", "\x1a", "\x9c")
                        or self._state == "osc" and char == "\x07"
                        or self._string_escape and char == "\\"):
                    self._state = "text"
                self._string_escape = char == "\x1b"
                continue
            if char == "\x1b":
                self._state, self.pending = "escape", char
                continue
            if char in ("\x18", "\x1a"):
                self._state, self.pending = "text", ""
                continue
            if self._state == "escape":
                self.pending = ""
                if char == "[": self._state, self.pending = "csi", "\x1b["
                elif char in ("]", "P", "X", "^", "_"):
                    self._state = "osc" if char == "]" else "string"
                    self._string_escape = False
                elif " " <= char <= "/": self._state = "escape_intermediate"
                else:
                    if char == "M": self.row = max(0, self.row - 1)
                    self._state = "text"
                continue
            if self._state == "escape_intermediate":
                if not " " <= char <= "/": self._state = "text"
                continue
            if self._state in ("csi", "csi_discard"):
                if "@" <= char <= "~":
                    if self._state == "csi": self._csi(self.pending[2:], char)
                    self._state, self.pending = "text", ""
                elif " " <= char <= "?":
                    if self._state == "csi":
                        if len(self.pending) < self.MAX_ESCAPE: self.pending += char
                        else: self._state, self.pending = "csi_discard", ""
                elif ord(char) >= 128:
                    self._state, self.pending = "csi_discard", ""
                continue
            if char == "\x9b":
                self._state, self.pending = "csi", "\x1b["
                continue
            if char in ("\x90", "\x98", "\x9d", "\x9e", "\x9f"):
                self._state = "osc" if char == "\x9d" else "string"
                self._string_escape = False
                continue
            if char == "\r": self.col = 0
            elif char == "\n":
                self.row += 1
                if self.row >= self.height:
                    self.lines.pop(0); self.lines.append([" "] * self.width); self.row = self.height - 1
            elif char == "\b": self.col = max(0, self.col - 1)
            elif char == "\t": self.col = min(self.width - 1, ((self.col // 8) + 1) * 8)
            elif ord(char) >= 32 and not "\x7f" <= char <= "\x9f":
                if self.col >= self.width: self.col = 0; self.row = min(self.height - 1, self.row + 1)
                self.lines[self.row][self.col] = char
                self.col += 0 if unicodedata.combining(char) else (2 if unicodedata.east_asian_width(char) in ("W", "F") else 1)

    def text(self):
        return "\n".join("".join(row).rstrip() for row in self.lines)

    def at_composer_start(self):
        """AGY parks the cursor after '> ' even when it paints a hint there."""
        row = self.row
        if not self.cursor_visible or self.col != 2 or not 0 < row < self.height - 1:
            return False
        upper, field, lower = self.lines[row - 1:row + 2]
        return (field[:2] == [">", " "] and upper == lower
                and re.fullmatch(r"─{10,} *", "".join(upper)) is not None)


class AGYTUIProcess(JSONLineProcess):
    transport = "tui"

    def __init__(self, argv, cwd, timeout_ms=0, extra_env=None, on_interaction=None):
        super().__init__(argv, cwd, timeout_ms, extra_env)
        self.on_interaction = on_interaction
        self.terminal = Terminal()
        self._screen_lock = threading.Lock()
        self.master = None
        self.native_id = None
        self.retired_parent_ids = set()
        self.origins, self.latest, self.histories = {}, {}, {}
        self._positions, self._tools, self._spawns = {}, {}, {}
        self._post_tools = {}
        self._initial_invocations, self._invocation_epochs = {}, {}
        self._killed, self._emitted = {}, set()
        self._hook_offset = 0
        self._turn = None
        self._reset = None
        self._home = Path(self.extra_env["HOME"]).resolve()
        self._directory = self._home / "yaam-tui"
        self._mcp_baseline = {}
        self._mcp_schema_catalog = None
        self._review_wait_since = None
        self._reviewed_tools = set()

    def _install_hooks(self):
        self._directory.mkdir(mode=0o700, exist_ok=True)
        path = self._home / ".gemini/config/hooks.json"
        hooks = json.loads(path.read_text()) if path.exists() else {}
        command = [sys.executable, str(Path(__file__).with_name("agy_parent_hooks.py")), str(self._directory)]
        observer = {}
        for stage in ("PreInvocation", "PostInvocation", "Stop", "PreToolUse", "PostToolUse"):
            handler = {"type": "command", "command": shlex.join(command + [stage]), "timeout": 10}
            observer[stage] = [{"matcher": "*", "hooks": [handler]}] if stage.endswith("ToolUse") else [handler]
        hooks["YAAM-TUI-receipts"] = observer
        path.write_text(json.dumps(hooks))

    def __enter__(self):
        if os.name != "posix":
            raise EngineError("Antigravity native TUI context replacement currently requires a POSIX terminal.")
        import fcntl
        import pty
        import termios
        from engine.providers import cli_env
        from engine.chat_isolation import prepare_provider_launch
        self._install_hooks()
        env = {**cli_env(), **self.extra_env, "TERM": "xterm-256color", "COLORTERM": "truecolor"}
        env["EDITOR"] = shlex.join([sys.executable, str(Path(__file__).with_name("agy_parent_editor.py")), str(self._directory)])
        argv, env = prepare_provider_launch(self.argv, env)
        # A restarted CLI must publish its own schemas; cached files from a
        # previous process in this private profile are not readiness evidence.
        self._mcp_baseline = {path: self._schema_stamp(path) for path in self._system_mcp_schemas()}
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", self.terminal.height, self.terminal.width, 0, 0))
        try:
            self.proc = subprocess.Popen(argv, cwd=self.cwd, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        finally:
            os.close(slave)
        runtime.register_proc(self.proc)
        if self.timeout_ms: self._deadline = time.monotonic() + self.timeout_ms / 1000
        thread = threading.Thread(target=self._read_terminal, daemon=True)
        thread.start(); self._threads.append(thread)
        try:
            self._startup()
        except BaseException:
            self.__exit__(*sys.exc_info())
            raise
        return self

    def _read_terminal(self):
        import errno

        self._terminal_error = None
        try:
            decoder = codecs.getincrementaldecoder("utf-8")("replace")
            while True:
                try:
                    data = os.read(self.master, 65536)
                except EOFError:
                    break
                except OSError as error:
                    # Linux PTYs report slave closure as EIO, not an empty read.
                    if error.errno == errno.EIO: break
                    raise
                if not data: break
                if b"\x1b[6n" in data: self._keys("\x1b[1;1R")
                if b"\x1b[c" in data: self._keys("\x1b[?1;2c")
                with self._screen_lock: self.terminal.feed(decoder.decode(data))
            with self._screen_lock: self.terminal.feed(decoder.decode(b"", final=True))
        except Exception as error:
            self._terminal_error = error
        finally:
            self._eof = True

    def check(self):
        super().check()
        error = getattr(self, "_terminal_error", None)
        if error is not None:
            raise EngineError("Antigravity TUI terminal reader failed ({value1}).".format(value1=type(error).__name__)) from error
        if self._eof:
            raise EOFError("Antigravity TUI closed its terminal output.")

    def screen(self):
        with self._screen_lock: return self.terminal.text()

    def _keys(self, value):
        data = value.encode("utf-8")
        with self._write_lock:
            while data:
                written = os.write(self.master, data[:16384])
                data = data[written:]

    def _wait_screen(self, predicate, timeout=15):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            self.check()
            if self.proc.poll() is not None: raise EOFError("Antigravity TUI exited before completing its native operation.")
            screen = self.screen()
            if predicate(screen): return screen
            time.sleep(.04)
        raise EngineError("Antigravity TUI did not reach the expected native screen; no input was guessed.")

    def _startup(self):
        end = time.monotonic() + 30
        seen = set()
        while time.monotonic() < end:
            self.check()
            with self._screen_lock:
                screen = self.terminal.text()
                focused = self.terminal.at_composer_start()
            if (not focused and "You are currently not signed in." in screen
                    and re.search(r"(?m)^ *Select login method:\s*\n *> 1\. Google OAuth *$", screen)):
                raise SignInRequired('Run "agy" in a terminal to sign in to Google Antigravity.')
            # Older releases show a shortcuts footer or a bare prompt. Newer
            # releases paint changing hints in the focused field below notices.
            composer = "Antigravity CLI" in screen and (focused or re.search(r"(?m)^> *\n─{10,}", screen))
            shortcuts = re.search(r"(?m)^[ \t]*\? for shortcuts\b", screen)
            if (composer or shortcuts) and "Terms of Service & Data Use" not in screen:
                return
            theme = ("Choose your color scheme:" in screen or
                     all(label in screen for label in ("Welcome to Antigravity CLI!", "color scheme:", "solarized light",
                         "colorblind-friendly dark", "[Next]", "Navigate · enter Confirm")))
            if theme and "theme" not in seen and "Terms of Service & Data Use" not in screen:
                seen.add("theme"); self._keys("\r")
            elif "Terms of Service & Data Use" in screen and "privacy" not in seen:
                if not all(x in screen for x in ("Yes, I agree to help improve", "Interactions data", "choose to opt out later", "[Done]")):
                    raise EngineError("Antigravity requires an unfamiliar consent screen; the new native session was not started.")
                if "[x]" in screen: self._keys(" ")
                seen.add("privacy"); self._keys("\t\t\r")
            elif "Do you trust the contents of this project?" in screen and "trust" not in seen:
                if self.cwd not in screen:
                    raise EngineError("Antigravity requested trust for an unexpected workspace.")
                seen.add("trust"); self._keys("\r")
            elif self.proc.poll() is not None: raise EOFError("Antigravity exited during native TUI startup.")
            time.sleep(.05)
        raise EngineError("Antigravity TUI startup is waiting for an unsupported native screen.")

    def send_compact(self, identity):
        self.check()
        self._read_receipts()
        if (self.native_id != identity or self._reset or self._turn
                or self.latest.get(identity, {}).get("fullyIdle") is not True):
            raise ValueError("The Antigravity conversation is not idle for /compact.")
        self._submit("/compact", native_compact=True)

    def send(self, value):
        self.check()
        if value.get("event") != "user" or not isinstance(value.get("message", {}).get("content"), str):
            raise ValueError("The Antigravity TUI accepts native user turns, not headless control envelopes.")
        text = value["message"]["content"]
        if any(ord(char) < 32 and char not in "\n\t\r" for char in text):
            raise ValueError("The Antigravity TUI prompt contains terminal control characters.")
        self._submit(text)

    def _submit(self, text, *, native_compact=False):
        if self._turn is not None:
            raise ValueError("The Antigravity native parent still has an outstanding host turn.")
        self._wait_system_mcps()
        if self.latest.get(self.native_id, {}).get("fullyIdle"):
            # The Stop hook can arrive before the TUI accepts another paste.
            # Wait for the focused, empty composer before submitting this turn once.
            survey = re.compile(r"(?m)^ *How's the CLI experience so far\? Help us improve:\s*\n"
                                r" *\[1\] Good +\[2\] Fine +\[3\] Bad +\[0\] Skip\s*\Z")
            screen = self._wait_screen(lambda frame: self._composer_focused() or survey.search(frame))
            if survey.search(screen):
                self._keys("0")
                self._wait_screen(lambda _: self._composer_focused())
        from engine.antigravity_tool_schemas import prompt as schema_prompt
        manifest = schema_prompt(self._mcp_schema_catalog)
        if manifest and not native_compact and not (self._reset and self._reset["phase"] == "checkpoint"):
            text = manifest + "\n\n" + text
        self._turn = {"text": text, "inputObserved": False, "minimumStep": len(self.histories.get(self.native_id, []))}
        if native_compact:
            self._turn["compact"] = True
            self._keys("/compact\r")
        else:
            self._keys("\x1b[200~" + text + "\x1b[201~\r")

    def _composer_focused(self):
        with self._screen_lock:
            return self.terminal.at_composer_start()

    def _wait_system_mcps(self):
        """The input prompt appears before AGY finishes loading MCP servers.

        Observe its published tool schemas without sending /mcp: that command
        reloads connections, and can destroy working servers on a follow-up.
        Only schemas published by this process count; no fixed startup sleep.
        """
        schemas = self._system_mcp_schemas()
        end = time.monotonic() + 30
        missing = set(schemas.values())
        while missing and time.monotonic() < end:
            self.check()
            if self.proc.poll() is not None:
                raise EOFError("Antigravity exited while loading its MCP tools.")
            missing = set()
            for path, server in schemas.items():
                try:
                    stamp = self._schema_stamp(path)
                    schema = json.loads(path.read_text(encoding="utf-8"))
                    if (stamp is None or stamp == self._mcp_baseline.get(path)
                            or not isinstance(schema, dict) or schema.get("name") != path.stem
                            or not isinstance(schema.get("parameters"), dict)):
                        missing.add(server)
                except (OSError, ValueError):
                    missing.add(server)
            if missing:
                time.sleep(.04)
        if missing:
            raise EngineError("Antigravity did not load the required YAAM MCP servers: "
                              + ", ".join(sorted(missing)) + ". The message was not sent.")
        from engine.antigravity_tool_schemas import catalog
        from engine.chat_isolation import bind_native_tool_schemas
        current_catalog = catalog(schemas)
        if self._mcp_schema_catalog is not None and current_catalog != self._mcp_schema_catalog:
            raise EngineError("Antigravity system tool schemas changed during the native session; the message was not sent.")
        self._mcp_schema_catalog = current_catalog
        bind_native_tool_schemas(current_catalog)

    @staticmethod
    def _schema_stamp(path):
        try:
            stat = path.stat()
            return stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size
        except OSError:
            return None

    def _system_mcp_schemas(self):
        from engine.mcp_inject import SYSTEM_SERVERS
        required = json.loads(self.extra_env.get("YAAM_REQUIRED_MCP_TOOLS", "{}"))
        if not isinstance(required, dict):
            raise EngineError("Antigravity has an invalid MCP readiness manifest. The message was not sent.")
        path = self._home / ".gemini/config/mcp_config.json"
        if not path.exists():
            if required:
                raise EngineError("Antigravity is missing its required MCP configuration. The message was not sent.")
            return {}
        servers = json.loads(path.read_text(encoding="utf-8")).get("mcpServers", {})
        schemas = {}
        for server in SYSTEM_SERVERS:
            if server not in servers:
                if server in required:
                    raise EngineError("Antigravity is missing the required configuration for " + server + ". The message was not sent.")
                continue
            names = required.get(server)
            if not isinstance(names, list) or not names or any(
                    not isinstance(name, str) or re.fullmatch(r"[A-Za-z0-9_-]+", name) is None for name in names):
                raise EngineError("Antigravity has no readiness manifest for " + server + ". The message was not sent.")
            for name in names:
                schemas[self._home / ".gemini/antigravity-cli/mcp" / server / (name + ".json")] = server
        return schemas

    def _native_rows(self, receipt):
        identity = receipt["nativeId"]
        rows = receipt.get("rows")
        initial_missing = (receipt["stage"] == "PreInvocation" and identity not in self.histories
            and receipt["event"].get("initialNumSteps") == 0 and receipt["event"].get("invocationNum") == 0
            and receipt.get("historyErrorCode") == "missing")
        if receipt.get("historyError") and not initial_missing:
            self.latest[identity] = {"stage": "history-error", "sequence": receipt["sequence"]}
            raise EngineError("Antigravity native transcript observation failed: " + str(receipt["historyError"]))
        if initial_missing:
            rows = []
        elif not isinstance(rows, list) or not rows or any(not isinstance(row, dict) for row in rows):
            raise EngineError("Antigravity native transcript observation has an invalid shape.")
        self.histories[identity] = rows
        if receipt["stage"] == "PreInvocation":
            self._invocation_epochs[identity] = receipt["sequence"]
            initial_empty = (receipt["event"].get("initialNumSteps") == 0
                             and receipt["event"].get("invocationNum") == 0 and not rows)
            if initial_empty or len(rows) == 1 and rows[0].get("step_index") == 0:
                self._initial_invocations.setdefault(identity, {
                    "sequence": receipt["sequence"], "emptyBeforeFirstInvocation": initial_empty,
                    "firstRowSha256": digest(json.dumps(rows[0], sort_keys=True, ensure_ascii=False).encode()) if rows else None,
                })
        self.latest[identity] = {**receipt["event"], "stage": receipt["stage"], "nativeId": identity,
                                 "sequence": receipt["sequence"], "transcriptSha256": receipt.get("transcriptSha256")}
        if identity in self.retired_parent_ids: return
        checkpoint = self._reset and self._reset["phase"] == "checkpoint"
        if checkpoint:
            proof = receipt.get("checkpointAttestation")
            if (receipt["stage"] == "PreInvocation" and isinstance(proof, dict)
                    and proof.get("controlId") == self._reset["controlId"] and proof.get("token") == self._reset["token"]
                    and proof.get("oldParentId") == self._reset["oldParentId"] and identity != self._reset["oldParentId"]
                    and proof.get("newParentId") == identity and len(rows) == 1 and rows[0].get("step_index") == 0
                    and user_text(rows[0]) == self._reset["checkpoint"]
                    and proof.get("firstRowSha256") == digest(json.dumps(rows[0], sort_keys=True, ensure_ascii=False).encode())
                    and proof.get("inputSha256") == digest(self._reset["checkpoint"].encode())):
                self._reset["proof"] = {**proof, "sequence": receipt["sequence"]}
                self.native_id = identity
                self.retired_parent_ids.add(self._reset["oldParentId"])
                self._turn["inputObserved"] = True
                self._events.put({"event": "yaam_parent_context", "controlId": self._reset["controlId"],
                    "phase": "new_parent", "conversation_id": identity, "previousId": self._reset["oldParentId"]})
            if receipt["stage"] == "PreInvocation" and rows and rows[0].get("type") == "USER_INPUT" and not self._reset.get("proof"):
                self._reset["phase"] = "recovery"
                self._events.put({"event": "yaam_parent_context", "controlId": self._reset["controlId"],
                    "phase": "error", "changed": True, "recoveryRequired": True,
                    "detail": "Native rewind did not expose the exact checkpoint as its distinct first input; ordinary routing remains blocked."})
            if identity != self.native_id:
                return
        elif self._turn and rows:
            matching = [x for x in rows if x.get("step_index", -1) >= self._turn["minimumStep"] and user_text(x) == self._turn["text"]]
            if matching and (self.native_id is None or identity == self.native_id):
                if self.native_id is None:
                    self.native_id = identity
                    self._events.put({"event": "init", "conversation_id": identity})
                self._turn["inputObserved"] = True
        position = self._positions.get(identity, 0)
        for row in rows:
            index = row.get("step_index")
            # AGY skips PostToolUse when a pre-tool hook denies the call.
            # Its terminal error closes that exact step before a later retry.
            if (type(index) is int and (identity, index) in self._tools and row.get("type") == "GENERIC"
                    and row.get("status") == "ERROR" and isinstance(row.get("error"), str)
                    and row["error"].startswith("tool call denied by pre-tool hook:")):
                info = self._tools.pop((identity, index))
                self._reviewed_tools.discard((identity, index))
                self._events.put({"event": "step_update", "step_update": {"conversation_id": identity,
                    "step_index": index, "step_type": "tool", "state": "ERROR",
                    "tool_info": {**info, "error": row["error"]}}})
            if type(index) is not int or index < position or row.get("status") != "DONE": continue
            if (self._turn and self._turn.get("compact") and self._turn["inputObserved"]
                    and identity == self.native_id and index >= self._turn["minimumStep"]):
                compact_step = None
                if user_text(row) == "/compact" and row.get("source") == "USER_EXPLICIT":
                    compact_step = "user_input"
                elif row.get("type") == "CHECKPOINT" and row.get("source") == "SYSTEM":
                    compact_step = "checkpoint"
                if compact_step:
                    self._events.put({"event": "step_update", "step_update": {"conversation_id": identity,
                        "step_index": index, "step_type": compact_step, "state": "DONE",
                        "usage": {"output_tokens": row.get("output_tokens")}}})
            if row.get("type") == "PLANNER_RESPONSE":
                for key, kind in (("thinking", "thinking"), ("content", "agent_response")):
                    if isinstance(row.get(key), str) and row[key]:
                        self._events.put({"event": "step_update", "step_update": {"conversation_id": identity,
                            "step_index": index, "step_type": kind, "state": "DONE", "text_delta": row[key]}})
            position = index + 1
        self._positions[identity] = position
        self._flush_post_tools(identity)
        self._bind_spawns()

    def _bind_spawns(self):
        for (parent, index), item in tuple(self._spawns.items()):
            ids, specs = item["ids"], item["specs"]
            for identity in ids:
                if identity in self.origins: continue
                rows = self.histories.get(identity) or []
                if not rows and identity in self._initial_invocations:
                    # Native children may reach a hooked tool before the next
                    # observer runs. The spawn receipt and initial invocation
                    # already identify this private transcript; read its origin.
                    try:
                        _path, _raw, rows = read_native(self._home, identity)
                    except HistoryUnavailable:
                        continue
                if not rows: continue
                first = rows[0]
                content = first.get("content", "")
                matches = [spec for spec in specs if isinstance(spec, dict) and isinstance(spec.get("Prompt"), str)
                           and content.endswith("content=" + spec["Prompt"] + "\n</SYSTEM_MESSAGE>")]
                prefix = content.split(" content=", 1)[0]
                if len(matches) != 1 or f" sender={parent} " not in prefix + " ":
                    raise EngineError("Antigravity native child creation could not be correlated with its exact initial prompt.")
                spec = matches[0]
                initial = self._initial_invocations.get(identity)
                first_hash = digest(json.dumps(first, sort_keys=True, ensure_ascii=False).encode())
                if not initial or (not initial["emptyBeforeFirstInvocation"] and initial["firstRowSha256"] != first_hash):
                    raise EngineError("Antigravity child origin has no distinct initial native invocation receipt.")
                self.origins[identity] = {"nativeId": identity, "spawnObserved": True, "parentId": parent,
                    "sequence": initial["sequence"], "firstRowSha256": first_hash,
                    "specification": spec, "definition": getattr(self, "definitions", {}).get((parent, spec["TypeName"]))}
                self._events.put({"event": "step_update", "step_update": {"conversation_id": parent,
                    "step_index": index, "step_type": "tool", "state": "DONE", "tool_info": item["info"],
                    "subagent_info": {"subagents": [{"conversation_id": identity, "type_name": spec["TypeName"],
                        "role": spec.get("Role", ""), "initial_prompt": spec["Prompt"], "status": "running",
                        "log_uri": (self._home / ".gemini/antigravity-cli/brain" / identity / ".system_generated/logs/transcript.jsonl").as_uri()}]}}})

    def _flush_post_tools(self, identity):
        for (caller, index), receipt in tuple(self._post_tools.items()):
            if caller != identity:
                continue
            row = next((x for x in self.histories.get(identity, []) if x.get("step_index") == index), None)
            if row is None or row.get("status") not in ("DONE", "ERROR"):
                continue
            event = receipt["event"]
            call = event["toolCall"]
            name, arguments = call["name"], call["args"]
            output = row.get("content")
            if not isinstance(output, str):
                raise EngineError("The native tool result has an unsupported transcript representation.")
            output = re.sub(r"^(?:Created At: [^\n]+\nCompleted At: [^\n]+\n)+", "", output)
            info = {"name": name, "parameters": arguments, "output": output}
            if event.get("error") or row.get("error"):
                info["error"] = event.get("error") or row["error"]
            self._post_tools.pop((identity, index))
            if name == "define_subagent" and not event.get("error"):
                if not hasattr(self, "definitions"):
                    self.definitions = {}
                self.definitions[(identity, definition_name(arguments))] = arguments
            if name == "invoke_subagent" and not event.get("error"):
                ids = re.findall(r'"conversationId"\s*:\s*"([0-9a-f-]+)"', output)
                if ids:
                    self._spawns[(identity, index)] = {"ids": ids, "specs": specifications(arguments), "info": info}
                self._bind_spawns()
            elif name == "manage_subagents" and arguments.get("Action") == "kill":
                targets = arguments.get("ConversationIds", [])
                count = re.match(r"Successfully killed (\d+) subagent\(s\) and their descendants\.", output)
                if count and int(count[1]) == len(targets) and not event.get("error"):
                    for target in targets:
                        self._killed[target] = receipt["sequence"]
            self._events.put({"event": "step_update", "step_update": {"conversation_id": identity,
                "step_index": index, "step_type": "tool", "state": "ERROR" if info.get("error") else "DONE", "tool_info": info}})

    def _receipt(self, receipt):
        identity, stage, event = receipt["nativeId"], receipt["stage"], receipt["event"]
        self._native_rows(receipt)  # Invalidates a previous idle before any new invocation.
        if identity in self.retired_parent_ids: return
        if self._reset and self._reset.get("phase") == "recovery" and identity not in self.origins:
            return
        if self._reset and identity != self.native_id and identity not in self.origins:
            return  # An unverified new root must never become a logical child.
        if stage in ("PreToolUse", "PostToolUse"):
            call = event.get("toolCall") or {}
            index = event.get("stepIdx")
            name, arguments = call.get("name"), call.get("args")
            if isinstance(name, str) and isinstance(arguments, dict):
                if stage == "PostToolUse":
                    self._tools.pop((identity, index), None)
                    self._reviewed_tools.discard((identity, index))
                    self._post_tools[(identity, index)] = receipt
                    self._flush_post_tools(identity)
                else:
                    info = {"name": name, "parameters": arguments}
                    self._tools[(identity, index)] = info
                    self._events.put({"event": "step_update", "step_update": {"conversation_id": identity,
                        "step_index": index, "step_type": "tool", "state": "ACTIVE", "tool_info": info}})
        if stage == "Stop" and event.get("fullyIdle") is True:
            error = event.get("error") or ""
            key = (identity, event.get("executionNum"), self._invocation_epochs.get(identity))
            if (self._reset and self._reset["phase"] == "checkpoint"
                    and identity == self.native_id and identity != self._reset["oldParentId"]):
                proof = self._reset.get("proof") or {}
                rows = self.histories.get(identity) or []
                valid = (identity == proof.get("newParentId") and identity != self._reset["oldParentId"]
                    and receipt["sequence"] > proof.get("sequence", receipt["sequence"])
                    and rows and digest(json.dumps(rows[0], sort_keys=True, ensure_ascii=False).encode()) == proof.get("firstRowSha256")
                    and sum(r.get("type") == "USER_INPUT" for r in rows) == 1
                    and self._turn and self._turn["inputObserved"])
                if not valid:
                    error = "The native checkpoint lacks an exact, distinct first-input attestation before its terminal receipt."
                self._reset["phase"] = "recovery" if error else "prepared"
                self._events.put({"event": "yaam_parent_context", "controlId": self._reset["controlId"],
                    "phase": "checkpoint_ready" if not error else "error", "conversation_id": identity,
                    "previousId": self._reset["oldParentId"], "contextInputSha256": digest(self._reset["checkpoint"].encode()),
                    "changed": True, "recoveryRequired": bool(error), "detail": error})
                self._turn = None
            elif identity != self.native_id or self._turn and self._turn["inputObserved"]:
                if key not in self._emitted:
                    self._emitted.add(key)
                    compact = identity == self.native_id and self._turn and self._turn.get("compact")
                    self._events.put({"event": "result", "result": {"conversation_id": identity,
                        "status": "ERROR" if error else "SUCCESS", "error": error, "response": "", "fully_idle": event.get("fullyIdle"),
                        **({"compact_stop": event.get("lastUserInput") == "/compact"} if compact else {})}})
                if identity == self.native_id: self._turn = None

    def _read_receipts(self):
        path = self._directory / "receipts.jsonl"
        if not path.exists(): return
        with path.open("rb") as stream:
            stream.seek(self._hook_offset)
            data = stream.read(32 * 1024 * 1024)
        end = data.rfind(b"\n")
        if end < 0:
            if len(data) == 32 * 1024 * 1024: raise EngineError("Antigravity native hook receipt exceeds the supported bound.")
            return
        self._hook_offset += end + 1
        for raw in data[:end].splitlines():
            self._receipt(json.loads(raw))

    def _child_confirmation(self, screen, identity, info):
        origin = self.origins.get(identity) or {}
        if identity == self.native_id or origin.get("parentId") != self.native_id:
            return False
        kind = origin.get("specification", {}).get("TypeName")
        return bool(kind and any(re.search(r"(?m)^\s*┃ " + re.escape(kind + " needs approval for " + label) + r"\s*$", screen)
                    for label in self._child_permission_labels(info))
                    and re.search(r"(?m)^\s*┃ ctrl\+k approve · alt\+j manage\s*$", screen))

    @staticmethod
    def _child_permission_labels(info):
        args = info.get("parameters") or {}
        name = info.get("name") or ""
        if name == "call_mcp_tool":
            if args.get("ServerName") and args.get("ToolName"):
                return [str(args["ServerName"]) + "/" + str(args["ToolName"])]
            return []
        from engine.antigravity import _review_rule
        rule = _review_rule("", name, args)
        if not rule:
            return []
        # Native versions use either the permission rule or the tool's native
        # display name. The pending hook supplies the tool and full arguments.
        return [rule, name, "".join(part.title() for part in name.split("_"))]

    @staticmethod
    def _mcp_confirmation(screen, info):
        if info.get("name") != "call_mcp_tool":
            return False
        args = info.get("parameters") or {}
        label = str(args.get("ServerName", "")) + "/" + str(args.get("ToolName", ""))
        return (label in screen and "Allow calling this tool?" in screen
                and "> 1. Yes, allow tool call" in screen and "4. No, deny tool call" in screen)

    @staticmethod
    def _wrapped_text_matches(rendered, value):
        """Match the complete native text, allowing only terminal line wraps.

        AGY wraps at words (dropping the separating space) or inside long
        words. Keep spaces within each displayed line significant, including
        those inside shell quotes; collapsing all whitespace changes commands.
        """
        value = value.strip()
        lines = rendered.strip().splitlines()
        positions = {0}
        for index, line in enumerate(lines):
            positions = {pos + len(line) for pos in positions if value.startswith(line, pos)}
            if not positions:
                return False
            if index < len(lines) - 1:
                wrapped = set(positions)
                for pos in positions:
                    while pos < len(value) and value[pos] in " \t":
                        pos += 1
                        wrapped.add(pos)
                    if value[pos:pos + 2] == "\r\n":
                        wrapped.add(pos + 2)
                    elif value[pos:pos + 1] == "\n":
                        wrapped.add(pos + 1)
                positions = wrapped
        return bool(lines and value and len(value) in positions)

    @classmethod
    def _file_panel_target(cls, before, path):
        # The diff header carries the selected file. Ignore paths printed in
        # chat history or among the changed lines.
        dividers = list(re.finditer(r"(?m)^─{10,}[ \t]*$", before))
        if not dividers:
            return before.rstrip().split("\n")[-1] == path
        header = before[dividers[-1].end():].lstrip("\n")
        stats = re.search(r"(?m)[ \t]{2,}[+−-]\d+(?:[ \t]+[+−-]\d+)*[ \t]*$", header)
        return bool(stats and cls._wrapped_text_matches(header[:stats.start()], path))

    @classmethod
    def _read_panel_reason(cls, screen, info):
        field = {"read_file": "Path", "view_file": "AbsolutePath"}.get(info.get("name"))
        path = (info.get("parameters") or {}).get(field) if field else None
        if not isinstance(path, str) or not path or path != path.strip() or not path.isprintable():
            return None
        _, header, panel = ("\n" + screen).rpartition("\nFile access\n")
        if header:
            match = re.fullmatch(
                r"─{10,}\n\nRead: (.+?)\nReason: ([^\n]+)\n\nAllow access to this file\?\n"
                r"> 1\. Yes, allow access\n +2\. Yes, and always allow non-workspace access\n"
                r" +3\. No, deny access\n\n +↑/↓ Navigate(?:\nesc to cancel[^\n]*)?\s*",
                panel, re.DOTALL)
            if match and cls._wrapped_text_matches(match[1], path):
                return match[2]
        return None

    @classmethod
    def _root_confirmation(cls, screen, info):
        if cls._mcp_confirmation(screen, info):
            return 3
        if cls._read_panel_reason(screen, info):
            return 2
        args = info.get("parameters") or {}
        name = info.get("name")
        path = args.get("Path") if name in ("write_file", "edit_file") else args.get("TargetFile")
        if isinstance(path, str) and path and name in (
                "write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content"):
            questions = [("Accept this file edit?", "accept this change", "reject this change")]
            if name in ("write_to_file", "write_file"):
                questions.append(("Allow creation of this file?", "allow creation", "deny creation"))
            for question, approve, deny in questions:
                choices = (r"(?m)^" + re.escape(question) + r"\n> 1\. Yes, " + approve
                           + r"\n[ \t]*2\. No, " + deny
                           + r"\s+↑/↓ Navigate · (?:tab Amend · )?f full diff\s*\Z")
                match = re.search(choices, screen)
                if match and cls._file_panel_target(screen[:match.start()], path):
                    return 1
        if (info.get("name") == "run_command" and isinstance(args.get("CommandLine"), str)
                and "Requesting permission for:" in screen
                and re.search(r"(?m)^Run this command\?\s*$", screen)
                and re.search(r"(?m)^> 1\. Yes, run command\s*$", screen)
                and re.search(r"(?m)^\s*4\. No, cancel\s*$", screen)
                and "↑/↓ Navigate · tab Amend · ctrl+g edit/expand command" in screen):
            # Match only the command in the permission panel, not an earlier
            # tool summary or a prefix of a different command.
            heading = list(re.finditer(r"(?m)^Run this command\?[ \t]*$", screen))[-1]
            before = screen[:heading.start()]
            marker = list(re.finditer(r"(?m)^Requesting permission for:[ \t]*\n", before))
            if marker and cls._wrapped_text_matches(before[marker[-1].end():], args["CommandLine"]):
                return 3
        return None

    def _review(self):
        screen = self.screen()
        child_review = "needs approval for" in screen and "ctrl+k approve" in screen
        root_review = any(text in screen for text in ("Allow calling this tool?", "Allow creation of this file?", "Accept this file edit?", "Run this command?"))
        root_review = root_review or "Allow access to this file?\n> 1. Yes, allow access" in screen
        if not child_review and not root_review:
            self._review_wait_since = None
            return
        pending = list(self._tools.items())
        # The PTY and hook receipts arrive independently. A heading may be
        # visible before its choices or native tool receipt. Wait briefly for
        # the complete correlated panel; never send a key for an unknown one.
        error = None
        if len(pending) != 1:
            error = "Antigravity has ambiguous concurrent native permission requests; no approval key was sent."
        else:
            (identity, index), info = pending[0]
            if (identity, index) in self._reviewed_tools:
                return
            if root_review and (identity != self.native_id or self._root_confirmation(screen, info) is None):
                error = "Antigravity confirmation does not match the pending native parent tool."
        if error:
            if not root_review:
                raise EngineError(error)
            now = time.monotonic()
            if self._review_wait_since is None:
                self._review_wait_since = now
            elif now - self._review_wait_since >= 2:
                raise EngineError(error)
            return
        self._review_wait_since = None
        info = copy.deepcopy(info)
        if child_review and not self._child_confirmation(screen, identity, info):
            raise EngineError("Antigravity child approval is not correlated with a native child and its pending tool.")
        request = {"kind": "permission", "title": info["name"], "tool": info["name"],
                   "detail": json.dumps(info["parameters"], ensure_ascii=False, indent=2), "nativeAgentId": identity}
        # A selected file grants this read even when the CLI needs a one-call
        # confirmation solely because the original lives outside the workspace.
        from engine.antigravity import granted_read_path
        implicit_read = (root_review and self._read_panel_reason(screen, info) == "outside workspace"
                         and granted_read_path(info["name"], info["parameters"], sandboxed="--sandbox" in self.argv))
        reply = {"decision": "allow"} if implicit_read else self.interact(self.on_interaction, request)
        self._read_receipts()
        if (list(self._tools.items()) != [((identity, index), info)]
                or root_review and identity != self.native_id):
            raise EngineError("Antigravity native approval target changed while awaiting review.")
        if root_review:
            current_screen = self.screen()
            distance = self._root_confirmation(current_screen, info)
            if distance is None or implicit_read and (
                    self._read_panel_reason(current_screen, info) != "outside workspace"
                    or not granted_read_path(info["name"], info["parameters"], sandboxed="--sandbox" in self.argv)):
                raise EngineError("Antigravity native parent confirmation changed while awaiting review.")
            # Select only the one-call choices; never the persistent rules.
            self._keys("\r" if reply.get("decision") == "allow" else "\x1b[B" * distance + "\r")
            self._reviewed_tools.add((identity, index))
            self._wait_screen(lambda text: self._root_confirmation(text, info) is None, timeout=5)
            if reply.get("decision") != "allow":
                self._wait_screen(lambda text: "Interrupted · What should Antigravity CLI do instead?" in text
                    and bool(re.search(r"(?m)^>\s*\n─{10,}", text)), timeout=5)
                self._read_receipts()
                self._tools.pop((identity, index), None)
                self._reviewed_tools.discard((identity, index))
                if self._turn:
                    # This is the native TUI's explicit user-decline receipt,
                    # not a successful model terminal or a fullyIdle hook.
                    self._turn = None
                    self._events.put({"event": "result", "result": {"conversation_id": identity,
                        "status": "ERROR", "error": "The user declined this native tool call.",
                        "fully_idle": False, "native_tui_declined": True, "response": ""}})
        elif reply.get("decision") == "allow":
            if not self._child_confirmation(self.screen(), identity, info):
                raise EngineError("Antigravity child confirmation changed while awaiting review.")
            self._keys("\x0b")
            self._reviewed_tools.add((identity, index))
            self._wait_screen(lambda text: "ctrl+k approve" not in text, timeout=5)
        else:
            self._keys("\x1bj")
            def target(text):
                return (re.search(r"(?m)^\s*(?:[┃│]\s*)?ID: " + re.escape(identity) + r"\s*$", text)
                    and "⚠ Approval Required" in text
                    and any(label in text for label in self._child_permission_labels(info))
                    and "> 1. Yes, approve" in text and "2. No, deny" in text
                    and "↑/↓ navigate · / select · enter confirm · esc cancel" in text)
            self._wait_screen(target)
            self._read_receipts()
            if list(self._tools.items()) != [((identity, index), info)] or not target(self.screen()):
                raise EngineError("The native child denial target changed; no choice was sent.")
            self._keys("\x1b[B\r")
            # The detail view can retain the old approval heading after a
            # decline. The native terminal error at this exact tool index is
            # the authoritative rejection receipt, never an approval guess.
            def declined(_text):
                _path, _raw, rows = read_native(self._home, identity)
                return any(row.get("step_index") == index and row.get("type") == "GENERIC"
                    and row.get("status") == "ERROR" and "user denied permission" in row.get("error", "") for row in rows)
            self._wait_screen(declined)
            self._keys("\x1b")
            self._wait_screen(lambda text: f"ID: {identity}" not in text
                and bool(re.search(r"(?m)^>\s*\n─{10,}", text)))
            self._read_receipts()
            self._tools.pop((identity, index), None)
            self._events.put({"event": "result", "result": {"conversation_id": identity,
                "status": "ERROR", "error": ("The native child tool call requires authorization from its parent."
                    if reply.get("waitingForParent") else "The user declined this native child tool call."),
                "waiting_for_parent": bool(reply.get("waitingForParent")),
                "fully_idle": False, "native_tui_declined": True, "response": ""}})
            if self._turn and not reply.get("waitingForParent"):
                self._turn = None
                self._events.put({"event": "result", "result": {"conversation_id": self.native_id,
                    "status": "ERROR", "error": "The user declined a delegated native tool call.",
                    "fully_idle": False, "native_tui_declined": True, "response": ""}})

    def receive(self, timeout=.1):
        self.check()
        self._read_receipts()
        self._review()
        try: return self._events.get_nowait()
        except queue.Empty: pass
        if self.proc.poll() is not None:
            self._read_receipts()
            try: return self._events.get_nowait()
            except queue.Empty: raise EOFError("Antigravity TUI exited.")
        time.sleep(min(.1, max(0, timeout)))
        return None

    def poll(self):
        try:
            return self.receive(timeout=0)
        except EOFError:
            self._eof = True
            return None

    def prepare_child_history(self, identity, destination, logical_id, snapshot):
        self._read_receipts()
        return prepare_history(self._home, identity, self.origins.get(identity), self.latest.get(identity),
                               destination, logical_id, snapshot)

    def begin_reopened_checkpoint(self, control_id, checkpoint, previous_id):
        if self.native_id or self._turn or self._reset:
            raise ValueError("Recovery requires this ordinary new native session's unused first input.")
        import secrets
        self._reset = {"controlId": control_id, "token": secrets.token_hex(24), "phase": "checkpoint",
            "oldParentId": previous_id, "checkpoint": checkpoint}
        (self._directory / "checkpoint.json").write_text(json.dumps(self._reset))
        self.send({"event": "user", "message": {"content": checkpoint}})

    def begin_parent_reset(self, control_id, checkpoint, retired_ids):
        self._read_receipts()
        latest = self.latest.get(self.native_id, {})
        if self._turn or latest.get("stage") != "Stop" or latest.get("fullyIdle") is not True:
            raise ValueError("Wait for the latest native parent execution to be fully idle before rewind.")
        if any(identity not in self._killed for identity in retired_ids):
            raise ValueError("Every original native child requires a confirmed kill receipt before parent rewind.")
        original = self.native_id
        user_count = sum(row.get("type") == "USER_INPUT" for row in self.histories[original])
        if not user_count: raise ValueError("The native parent has no removable initial user turn.")
        if self._reset: raise ValueError("The previous native parent context transaction still requires commit or recovery.")
        import secrets
        self._reset = {"controlId": control_id, "token": secrets.token_hex(24), "phase": "rewinding", "oldParentId": original, "checkpoint": checkpoint}
        try:
            self._keys("/rewind\r")
            self._wait_screen(lambda text: "Rewind Conversation" in text and "(current)" in text)
            self._keys("\x1b[A" * user_count + "\r")
            self._wait_screen(lambda text: "Rewind Conversation" not in text and "Antigravity CLI" in text)
            # /rewind restores a potentially multiline prompt. Use the public
            # external editor to clear exactly that draft, with a host receipt.
            original_input = next(user_text(row) for row in self.histories[original] if row.get("type") == "USER_INPUT")
            (self._directory / "editor-receipt.json").unlink(missing_ok=True)
            (self._directory / "editor-job.json").write_text(json.dumps({"token": self._reset["token"],
                "expected": original_input, "replacement": ""}))
            self._keys("\x07")
            end = time.monotonic() + 10
            while not (self._directory / "editor-receipt.json").exists() and time.monotonic() < end:
                self.check()
                time.sleep(.02)
            receipt = json.loads((self._directory / "editor-receipt.json").read_text())
            if receipt != {"token": self._reset["token"], "ok": True}:
                raise EngineError("Antigravity's public editor did not verify its restored draft: " + str(receipt.get("error", "missing receipt")))
            self._wait_screen(lambda text: bool(re.search(r"(?m)^>\s*\n─{10,}", text)))
            self._reset["phase"] = "checkpoint"
            (self._directory / "checkpoint.json").write_text(json.dumps(self._reset))
            # A successful public rewind has no model call. The subsequent
            # exact first input is verified by the native PreInvocation hook.
            self._turn = None
            self.send({"event": "user", "message": {"content": checkpoint}})
            self._turn["minimumStep"] = 0
        except (ValueError, OSError, EOFError, EngineError) as error:
            self._events.put({"event": "yaam_parent_context", "controlId": control_id, "phase": "error",
                "previousId": original, "changed": True, "recoveryRequired": True, "detail": str(error)})

    def acknowledge_parent_checkpoint(self, control_id):
        if not self._reset or self._reset["controlId"] != control_id or self._turn or self._reset["phase"] != "prepared":
            raise ValueError("Unknown or incomplete native parent context checkpoint.")
        (self._directory / "checkpoint.json").unlink(missing_ok=True)
        self._reset["phase"] = "restoring"

    def validate_parent_release(self, control_id):
        if not self._reset or self._reset["controlId"] != control_id or self._turn or self._reset["phase"] != "restoring":
            raise ValueError("The native parent context transaction has not restored its children.")
    def release_parent_reset(self, control_id):
        self.validate_parent_release(control_id)
        self._reset = None

    def close_input(self):
        if self.proc and self.proc.poll() is None:
            try: self._keys("\x03\x03")
            except OSError: pass

    def __exit__(self, *_):
        if self.proc:
            self._remember_children()
            self.close_input()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            self._kill()
            try:
                self.proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                pass
            runtime.unregister_proc(self.proc)
        if self.master is not None:
            try: os.close(self.master)
            except OSError: pass
            self.master = None
        for thread in self._threads: thread.join(timeout=1)
