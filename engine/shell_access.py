"""The files a shell command names, for the file-access hook.

This reads a command the way a shell would, without running it: sequences,
pipes, subshells, command and process substitution, redirections, quoting,
variables it can resolve, ~, globs, here-documents, `cd`, and `sh -c` or
`eval` strings. It then applies what common programs do with their arguments
(cat reads, rm deletes, mv moves, cp copies, > writes...). Any other program's
path arguments count as reads, and the code given inline to an interpreter
(python -c, node -e...) is searched for paths.

It is a best effort, not a sandbox: a path computed at run time or read by a
script is not seen here. The rules the model receives forbid those as well.
"""
import glob
import os
import re
from urllib.parse import unquote

# An operation: (kind, path) or (kind, source, target). Kinds: read, write,
# create, modify, delete, move, copy, cd. The hook also requests read_tree for
# operations which can read directory contents, preserving plain listings.

_OPERATORS = ("&&", "||", ";;", "|&", ";", "&", "|", "(", ")", "\n")
_REDIRECT = re.compile(r"(\d*)(>>|>\||>&|&>>|&>|<<<|<<-|<<|<>|<&|>|<)")
_ASSIGNMENT = re.compile(r"[A-Za-z_][A-Za-z0-9_]*=")
_EMBEDDED_PATH = re.compile(r"(?<![\w.:/$\\-])(?:~(?=/)|/)[\w.@%+=,~-]+(?:/[\w.@%+=,~-]*)*")
_LITERAL = re.compile(r"""(['"`])((?:(?!\1)[^\\\n]|\\.)*)\1""")
_URL = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")
_REMOTE = re.compile(r"^[\w.-]+@[\w.-]+:|^[\w-]+(?:\.[\w-]+)+:[^/]")
_GLOB = re.compile(r"(?<!\\)[*?\[]")
# Match filesystem calls at token boundaries, skipping comments and quoted
# source text. Only literal operands have a known path before JS executes.
_JS_CALL = re.compile(r"""//[^\n]*|/\*[\s\S]*?\*/|""" + _LITERAL.pattern +
                      r"""|\b(?:fs(?:\.promises)?|fsp|Deno)\.(?P<method>\w+)\s*\(\s*""")
_JS_PATH = re.compile(r"""(['"])([^\\\r\n]*?)\1""")
_JS_OPERATIONS = {"writeFile": "write", "appendFile": "write", "writeTextFile": "write",
                  "truncate": "write", "chmod": "write", "mkdir": "create", "unlink": "delete",
                  "remove": "delete", "rm": "delete", "rmdir": "delete", "rename": "move",
                  "copyFile": "copy", "readFile": "read", "readTextFile": "read", "readdir": "read"}

SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"}
INTERPRETERS = {"python", "python2", "python3", "node", "nodejs", "deno", "bun", "ruby", "perl", "php", "lua",
                "luajit", "rscript", "julia", "osascript", "swift", "tclsh", "wish", "pwsh", "powershell", "irb"}
INLINE_FLAGS = {"-c", "-e", "-E", "--eval", "--exec", "-p", "--print", "-r", "--run", "-l", "-n", "-x"}
WRAPPERS = {"command", "builtin", "exec", "nohup", "time", "nice", "sudo", "doas", "env", "timeout", "gtimeout",
            "stdbuf", "caffeinate", "unbuffer", "arch", "watch", "chronic", "ionice", "taskpolicy", "script",
            "noglob", "then", "do", "else", "elif", "!", "{", "}", "if", "while", "until"}
# Long options whose value some programs open for writing. Some programs take
# a format there instead (aws --output json): a value that does not name a
# file is left alone.
OUTPUT_OPTIONS = {"--output", "--out", "--outfile", "--output-file", "--out-file", "--out-dir", "--outdir",
                  "--output-dir", "--output-directory", "--target-dir", "--dest", "--destination", "--log-file",
                  "--logfile", "--save-to"}
# Programs whose -o names what they write. Elsewhere -o is a setting (ps -o
# pid, ssh -o Option=value, mount -o ro), treated like the long options above.
O_WRITES = {"sort", "gsort", "cc", "gcc", "g++", "c++", "clang", "clang++", "cpp", "ld", "as", "swiftc", "rustc",
            "go", "zig", "nvcc", "gfortran", "tcc", "ghc", "ocamlc", "ocamlopt", "emcc", "em++", "llc", "lipo",
            "strip", "pandoc", "plutil", "base64", "iconv", "less", "tree", "sips", "dot", "mmdc", "rsvg-convert",
            "cwebp", "dwebp", "gs", "enscript", "a2ps", "asciidoctor", "yt-dlp", "youtube-dl", "aria2c", "http",
            "https", "xh", "bison", "flex", "yacc", "protoc", "uglifyjs", "terser", "qlmanage"}
# Programs whose -o is a switch: the next word is one of their operands.
O_SWITCHES = {"ls", "od", "hexdump", "strings", "grep", "egrep", "fgrep", "rg", "ag", "ack", "vim", "vi", "nvim",
              "view", "lsof", "zip", "cpio", "eza", "exa", "uniq"}
# A bare name with an extension (report.pdf), which a setting (json, pid,comm) lacks.
_FILE_NAME = re.compile(r"[\w@%+~-][\w.@%+~-]*\.[A-Za-z][A-Za-z0-9]{0,9}")
_FILE_URL = re.compile(r"file://(?:localhost)?(/[^\s'\"`)<>]*)", re.I)
TEXT_ONLY = {"echo", "printf", "true", "false", ":", "test", "[", "[[", "exit", "return", "export", "unset",
             "set", "shift", "read", "sleep", "wait", "kill", "pkill", "killall", "type", "which", "whereis",
             "hash", "alias", "unalias", "declare", "local", "typeset", "readonly", "let", "trap", "ulimit",
             "umask", "date", "whoami", "id", "hostname", "uname", "sw_vers", "say", "clear", "history",
             "seq", "expr", "bc", "yes", "basename", "dirname", "tput", "stty", "jobs", "fg", "bg", "disown"}
LISTERS = {"ls", "tree", "du", "exa", "eza", "lsd", "dir", "vdir"}
DELETERS = {"rm", "rmdir", "unlink", "trash", "shred", "srm", "rimraf"}
CREATORS = {"touch", "mkdir", "mkfifo", "mknod"}
MODIFIERS = {"chmod", "chown", "chgrp", "chflags", "truncate", "setfacl", "setfile", "xattr", "touch"}
# The first operand is a pattern or a program, not a file.
PATTERN_FIRST = {"grep", "egrep", "fgrep", "rg", "ag", "ack", "sed", "gsed", "awk", "gawk", "mawk", "nawk",
                 "jq", "yq", "gojq", "perl"}
RECURSIVE_DEFAULT = {"rg", "ag", "ack", "fd", "fdfind"}
# rsync options followed by a value: a pattern, a setting, or the file it names.
RSYNC_VALUES = {"--exclude", "--include", "--filter", "-f", "-e", "--rsh", "--chmod", "--chown", "--port",
                "--max-size", "--min-size", "--timeout", "--bwlimit", "--out-format", "--info", "--debug", "--iconv",
                "--suffix", "--block-size", "-B", "--modify-window", "--max-delete", "--usermap", "--groupmap",
                "--skip-compress", "--compress-level", "--compress-choice", "--checksum-choice", "--address",
                "--sockopts", "--outbuf", "--stop-after", "--stop-at", "-M", "--remote-option", "--max-alloc",
                "--zc", "--zl"}
RSYNC_FILES = {"--exclude-from": "read", "--include-from": "read", "--files-from": "read",
               "--password-file": "read", "--log-file": "write", "--backup-dir": "write", "--temp-dir": "write",
               "-T": "write", "--partial-dir": "write", "--compare-dest": "read", "--copy-dest": "read",
               "--link-dest": "read"}


class Word:
    __slots__ = ("text", "unknown", "glob", "quoted")

    def __init__(self, text="", unknown=False, glob_=False, quoted=False):
        self.text, self.unknown, self.glob, self.quoted = text, unknown, glob_, quoted

    def __repr__(self):
        return f"Word({self.text!r}{', unknown' if self.unknown else ''}{', glob' if self.glob else ''})"


class Command:
    def __init__(self):
        self.words, self.redirects, self.heredocs = [], [], []
        self.piped_input = False


class Parser:
    """A small POSIX shell reader: commands, their words, redirections and nested code."""

    def __init__(self, text, env, home, depth=0):
        self.text, self.env, self.home, self.depth = text, env, home, depth
        self.i = 0
        self.nested = []  # command strings found in substitutions

    # -- words

    def _variable(self):
        """Read a $ expansion at self.i (after '$'); returns (value or None, handled)."""
        text = self.text
        if self.i < len(text) and text[self.i] == "(":
            if text.startswith("((", self.i):
                end = self._matching(self.i + 1, "(", ")")
                self.i = min(len(text), end + 2)
                return None
            end = self._matching(self.i, "(", ")")
            self.nested.append(text[self.i + 1:end])
            self.i = end + 1
            return None
        if self.i < len(text) and text[self.i] == "{":
            end = self._matching(self.i, "{", "}")
            inner = text[self.i + 1:end]
            self.i = end + 1
            match = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-=])(.*))?", inner, re.S)
            if not match:
                return None
            value = self.env.get(match.group(1))
            if value is None and match.group(2):
                default = match.group(3)
                return None if "$" in default or "`" in default else default
            return value
        match = re.match(r"[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-]", text[self.i:])
        if not match:
            return "$"
        self.i += match.end()
        return self.env.get(match.group(0)) if match.group(0)[0].isalpha() or match.group(0)[0] == "_" else None

    def _matching(self, start, opening, closing):
        """Index of the bracket closing the one at *start*, skipping quotes."""
        depth, i, text = 0, start, self.text
        while i < len(text):
            char = text[i]
            if char == "\\":
                i += 2
                continue
            if char == "'" and opening != "{":
                close = text.find("'", i + 1)
                i = len(text) if close < 0 else close + 1
                continue
            if char == '"':
                j = i + 1
                while j < len(text) and text[j] != '"':
                    j += 2 if text[j] == "\\" else 1
                i = j + 1
                continue
            if char == opening:
                depth += 1
            elif char == closing:
                depth -= 1
                if depth == 0:
                    return i
            i += 1
        return len(text)

    def word(self):
        """Read one word at self.i; returns a Word, or None at an operator or the end."""
        text, parts = self.text, []
        unknown = glob_ = quoted = False
        start = self.i
        while self.i < len(text):
            char = text[self.i]
            if char in " \t":
                break
            if char in ";&|()<>\n":
                if char in "<>" and text.startswith("(", self.i + 1):
                    # Process substitution: its command runs, its value is a pipe.
                    end = self._matching(self.i + 1, "(", ")")
                    self.nested.append(text[self.i + 2:end])
                    self.i = end + 1
                    unknown = True
                    continue
                break
            if char == "\\":
                if self.i + 1 < len(text) and text[self.i + 1] == "\n":
                    self.i += 2
                    continue
                parts.append(text[self.i + 1:self.i + 2])
                self.i += 2
                continue
            if char == "'":
                close = text.find("'", self.i + 1)
                close = len(text) if close < 0 else close
                parts.append(text[self.i + 1:close])
                self.i = close + 1
                quoted = True
                continue
            if char == "$" and text.startswith("$'", self.i):
                close = self.i + 2
                while close < len(text) and text[close] != "'":
                    close += 2 if text[close] == "\\" else 1
                try:
                    parts.append(text[self.i + 2:close].encode("latin-1", "backslashreplace").decode("unicode_escape"))
                except (UnicodeDecodeError, UnicodeEncodeError):
                    parts.append(text[self.i + 2:close])
                self.i = close + 1
                quoted = True
                continue
            if char == '"':
                self.i += 1
                quoted = True
                while self.i < len(text) and text[self.i] != '"':
                    inner = text[self.i]
                    if inner == "\\" and self.i + 1 < len(text) and text[self.i + 1] in '$`"\\\n':
                        parts.append(text[self.i + 1] if text[self.i + 1] != "\n" else "")
                        self.i += 2
                    elif inner == "$":
                        self.i += 1
                        value = self._variable()
                        if value is None:
                            unknown = True
                        else:
                            parts.append(value)
                    elif inner == "`":
                        close = text.find("`", self.i + 1)
                        close = len(text) if close < 0 else close
                        self.nested.append(text[self.i + 1:close])
                        self.i = close + 1
                        unknown = True
                    else:
                        parts.append(inner)
                        self.i += 1
                self.i += 1
                continue
            if char == "`":
                close = text.find("`", self.i + 1)
                close = len(text) if close < 0 else close
                self.nested.append(text[self.i + 1:close])
                self.i = close + 1
                unknown = True
                continue
            if char == "$":
                self.i += 1
                value = self._variable()
                if value is None:
                    unknown = True
                else:
                    parts.append(value)
                continue
            if char in "*?[":
                glob_ = True
            if char == "~" and self.i == start:
                match = re.match(r"~([A-Za-z0-9_.-]*)(?=/|$|[\s;&|()<>])", text[self.i:])
                if match:
                    parts.append(self.home if not match.group(1) else os.path.expanduser("~" + match.group(1)))
                    self.i += match.end()
                    continue
            parts.append(char)
            self.i += 1
        if self.i == start:
            return None
        return Word("".join(parts), unknown, glob_, quoted)

    # -- commands

    def commands(self):
        """Yield (Command, separator) pairs; '(' and ')' come as markers."""
        text = self.text
        current = Command()
        pending_heredocs = []
        while self.i < len(text):
            char = text[self.i]
            if char in " \t":
                self.i += 1
                continue
            if char == "#" and (self.i == 0 or text[self.i - 1] in " \t\n;&|()"):
                newline = text.find("\n", self.i)
                self.i = len(text) if newline < 0 else newline
                continue
            if char == "\n" and pending_heredocs:
                self.i += 1
                for delimiter, strip, command in pending_heredocs:
                    body = []
                    while self.i < len(text):
                        newline = text.find("\n", self.i)
                        line = text[self.i:] if newline < 0 else text[self.i:newline]
                        self.i = len(text) if newline < 0 else newline + 1
                        if (line.lstrip("\t") if strip else line) == delimiter:
                            break
                        body.append(line)
                    command.heredocs.append("\n".join(body))
                pending_heredocs = []
                yield current, "\n"
                current = Command()
                continue
            match = None if text.startswith(("<(", ">("), self.i) else _REDIRECT.match(text, self.i)
            if match:
                operator = match.group(2)
                self.i = match.end()
                while self.i < len(text) and text[self.i] in " \t":
                    self.i += 1
                if operator in ("<<", "<<-"):
                    target = self.word() or Word("")
                    pending_heredocs.append((target.text, operator == "<<-", current))
                    continue
                target = self.word()
                if target is not None:
                    current.redirects.append((operator, target))
                continue
            for operator in _OPERATORS:
                if text.startswith(operator, self.i):
                    self.i += len(operator)
                    if current.words or current.redirects or current.heredocs:
                        yield current, operator
                        current = Command()
                    if operator in "()":
                        # Subshell bounds: a cd inside ends with them.
                        yield None, operator
                    break
            else:
                word = self.word()
                if word is None:
                    self.i += 1
                    continue
                current.words.append(word)
        if current.words or current.redirects:
            yield current, ""


def _is_pathlike(text):
    if not text or _URL.match(text) or _REMOTE.match(text) or "\n" in text:
        return False
    return text.startswith(("/", "~", "./", "../")) or text in (".", "..") or "/" in text


def _file_url(text):
    """The path a file:// URL names (curl, open and many other programs read it), or ''."""
    match = _FILE_URL.fullmatch(text) if text[:5].lower() == "file:" else None
    return unquote(match.group(1)) if match else ""


class Analyzer:
    def __init__(self, cwd, env=None, home=None, *, recursive_reads=False):
        self.env = dict(os.environ if env is None else env)
        self.home = home or self.env.get("HOME") or os.path.expanduser("~")
        self.cwd = cwd or os.getcwd()
        self.operations = []
        self.recursive_reads = recursive_reads

    def path(self, text, cwd=None):
        text = os.path.expanduser(text) if text.startswith("~") else text
        return os.path.normpath(text if os.path.isabs(text) else os.path.join(cwd or self.cwd, text))

    def add(self, kind, *paths, cwd=None):
        self.operations.append((kind, *(self.path(path, cwd) for path in paths)))

    # -- words to paths

    def _expanded(self, word, cwd):
        """Paths a word names now; globs expand to their current matches."""
        if not word.glob or word.quoted and not _GLOB.search(word.text):
            return [word.text]
        pattern = self.path(word.text, cwd)
        matches = sorted(glob.glob(pattern))[:500]
        return matches or [word.text]

    def _glob_root(self, text):
        """The folder a glob lists: what comes before its first wildcard."""
        match = _GLOB.search(text)
        head = text[:match.start()] if match else text
        return head.rsplit("/", 1)[0] or "/" if "/" in head else "."

    def reads(self, words, cwd, *, recursive=False):
        """Operands a program reads.

        An absolute, ~ or ./ path always counts, and so does a file:// URL.
        Another name counts when it exists: a pattern, a setting or an
        argument such as origin/main is not a file, and reading a file that
        does not exist reads nothing.
        """
        kind = "read_tree" if recursive and self.recursive_reads else "read"
        for word in words:
            text = word.text
            if word.unknown or not text:
                continue
            location = _file_url(text)
            if location:
                self.add(kind, location, cwd=cwd)
                continue
            if _URL.match(text) or _REMOTE.match(text):
                continue
            if word.glob and _GLOB.search(text):
                self.add("read_tree" if self.recursive_reads else kind, self._glob_root(text), cwd=cwd)
                continue
            explicit = text.startswith(("/", "~", "./", "../")) or text in (".", "..")
            if explicit and ":" in text and not os.path.lexists(self.path(text, cwd)):
                # host:container pairs (docker -v /src:/app:ro) name the host path first.
                text = text.split(":", 1)[0]
            if explicit or os.path.lexists(self.path(text, cwd)):
                self.add(kind, text, cwd=cwd)

    def names_file(self, text, cwd):
        """A value that names a file: a path, a name with an extension, or an existing name."""
        return _is_pathlike(text) or bool(_FILE_NAME.fullmatch(text)) or os.path.lexists(self.path(text, cwd))

    def option_values(self, words, cwd, program=""):
        """--opt=value and output options: the values that name files."""
        rest, skip = [], False
        for index, word in enumerate(words):
            if skip:
                skip = False
                continue
            text = word.text
            if text.startswith("-") and "=" in text:
                name, value = text.split("=", 1)
                if value.startswith("@"):
                    value = value[1:]
                if _file_url(value):
                    self.add("read", _file_url(value), cwd=cwd)
                elif _is_pathlike(value):
                    self.add("write" if name in OUTPUT_OPTIONS else "read", value, cwd=cwd)
                continue
            if (text in OUTPUT_OPTIONS or text == "-o" and program not in O_SWITCHES) and index + 1 < len(words):
                value = words[index + 1]
                if (value.text and value.text != "-" and not value.unknown and not _URL.match(value.text)
                        and (program in O_WRITES or self.names_file(value.text, cwd))):
                    self.add("write", value.text, cwd=cwd)
                skip = True
                continue
            if text.startswith("@") and _is_pathlike(text[1:]):
                self.add("read", text[1:], cwd=cwd)
                continue
            rest.append(word)
        return rest

    def scan_code(self, code, cwd, language=""):
        """Paths written literally in inline code (python -c, node -e...).

        A quoted literal that starts with / or ~/ is taken whole, spaces
        included; elsewhere a path ends at the first space.
        """
        code = code or ""
        if language == "python":
            self.python_file_calls(code, cwd)
        elif language in ("node", "nodejs", "js", "javascript", "js_repl", "deno", "bun"):
            self.javascript_file_calls(code, cwd)
        kind = "read_tree" if self.recursive_reads else "read"
        for match in _FILE_URL.finditer(code):
            self.add(kind, unquote(match.group(1)), cwd=cwd)
        literals = []
        for match in _LITERAL.finditer(code):
            value = match.group(2)
            if value.startswith(("/", "~/")) and "\n" not in value and not _URL.match(value):
                literals.append((match.start(2), match.end(2)))
                self.add(kind, value, cwd=cwd)
        for match in _EMBEDDED_PATH.finditer(code):
            if any(start <= match.start() < end for start, end in literals):
                continue
            value = match.group(0)
            before = code[max(0, match.start() - 3):match.start()]
            if len(value) > 1 and not before.endswith(":/") and not before.endswith("://"):
                self.add(kind, value, cwd=cwd)

    def javascript_file_calls(self, code, cwd):
        for token in _JS_CALL.finditer(code):
            operation = _JS_OPERATIONS.get((token["method"] or "").removesuffix("Sync"))
            if not operation:
                continue
            source = _JS_PATH.match(code, token.end())
            if not source or not code[source.end():].lstrip().startswith((",", ")")):
                continue
            if operation in ("move", "copy"):
                tail = code[source.end():].lstrip()
                target = _JS_PATH.match(tail[1:].lstrip()) if tail.startswith(",") else None
                if target:
                    self.add(operation, source[2], target[2], cwd=cwd)
            else:
                self.add(operation, source[2], cwd=cwd)

    def python_file_calls(self, code, cwd):
        """Classify direct Python file operations without running or importing the script."""
        import ast
        try:
            tree = ast.parse(code)
        except (ValueError, SyntaxError, RecursionError):
            return

        def literal(node):
            return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None

        def name(node):
            if isinstance(node, ast.Name):
                return node.id
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                return node.value.id + "." + node.attr
            return ""

        def pathname(node):
            if isinstance(node, ast.Call) and name(node.func) in ("Path", "pathlib.Path") and node.args:
                parts = [literal(part) for part in node.args]
                return os.path.join(*parts) if all(parts) else None
            return literal(node)

        for call in ast.walk(tree):
            if not isinstance(call, ast.Call):
                continue
            func = call.func
            receiver = pathname(func.value) if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Call) else None
            if receiver is not None:
                method = func.attr
                path = receiver
                args = call.args
            elif name(func):
                method = name(func)
                path = pathname(call.args[0]) if call.args else None
                args = call.args[1:]
            else:
                continue
            if not path:
                continue
            if method in ("open", "io.open", "builtins.open"):
                mode_node = next((kw.value for kw in call.keywords if kw.arg == "mode"), args[0] if args else None)
                mode = literal(mode_node) if mode_node else "r"
                self.add("read" if mode in ("r", "rt", "rb", "br", "tr") else "write", path, cwd=cwd)
            elif method in ("read_bytes", "read_text", "iterdir", "os.listdir", "os.scandir"):
                self.add("read", path, cwd=cwd)
            elif method in ("write_bytes", "write_text", "touch", "chmod", "os.chmod", "os.truncate"):
                self.add("write", path, cwd=cwd)
            elif method in ("unlink", "rmdir", "os.unlink", "os.remove", "os.rmdir", "shutil.rmtree"):
                self.add("delete", path, cwd=cwd)
            elif method in ("mkdir", "os.mkdir", "os.makedirs"):
                self.add("create", path, cwd=cwd)
            elif method in ("rename", "replace", "os.rename", "os.replace", "shutil.move") and args:
                target = pathname(args[0])
                if target:
                    if method == "shutil.move" and os.path.isdir(self.path(target, cwd)):
                        target = os.path.join(target, os.path.basename(path))
                    self.add("move", path, target, cwd=cwd)

    # -- the analysis

    def run(self, text, depth=0):
        if depth > 6 or not text:
            return
        parser = Parser(text, self.env, self.home)
        stack, cwd = [], self.cwd
        piped = False
        for command, operator in parser.commands():
            if command is None:
                if operator == "(":
                    stack.append(cwd)
                elif operator == ")" and stack:
                    cwd = stack.pop()
                continue
            command.piped_input = piped
            cwd = self.command(command, cwd, depth)
            piped = operator in ("|", "|&")
        saved = self.cwd
        for nested in parser.nested:
            self.cwd = cwd
            self.run(nested, depth + 1)
        self.cwd = saved

    def command(self, command, cwd, depth):
        words = list(command.words)
        assignments = {}
        while words and _ASSIGNMENT.match(words[0].text):
            word = words.pop(0)
            name, value = word.text.split("=", 1)
            if value.startswith("~/") or value == "~":
                value = self.home + value[1:]
            if not word.unknown:
                assignments[name] = value
            else:
                self.env.pop(name, None)
        for operator, target in command.redirects:
            self.redirect(operator, target, cwd)
        if not words:
            self.env.update(assignments)
            return cwd
        words = self.unwrap(words)
        if not words:
            return cwd
        program = os.path.basename(words[0].text).lower()
        args = words[1:]
        handler = getattr(self, "p_" + re.sub(r"\W", "_", program), None)
        if program in SHELLS:
            return self.shell(args, command, cwd, depth)
        if handler is not None:
            result = handler(args, cwd, command, depth)
            return result if isinstance(result, str) else cwd
        base = re.sub(r"[\d.]+$", "", program)
        if program in INTERPRETERS or base in INTERPRETERS:
            self.interpreter(args, cwd, command, base)
            return cwd
        if program in TEXT_ONLY:
            return cwd
        if program in DELETERS:
            self.operands("delete", args, cwd)
        elif program in LISTERS:
            rest = self.option_values(args, cwd, program)
            operands = [word for word in rest if not word.text.startswith("-") or word.text == "-"]
            recursive = program in ("tree", "du") or any(word.text in ("--recursive", "--tree")
                or re.fullmatch(r"-[a-zA-Z]*R[a-zA-Z]*", word.text) for word in args)
            if operands:
                self.reads(operands, cwd, recursive=recursive)
            else:
                self.add("read_tree" if recursive and self.recursive_reads else "read", ".", cwd=cwd)
        elif program in CREATORS and program != "touch":
            self.operands("create" if program == "mkdir" else "write", args, cwd)
        elif program in MODIFIERS:
            operands = self.plain(args)
            operation = "write"
            if program in ("chmod", "chown", "chgrp", "chflags", "setfacl") and operands:
                operands = operands[1:]
                if self.recursive_reads and any(word.text == "--recursive" or
                        re.fullmatch(r"-[A-Za-z]*R[A-Za-z]*", word.text) for word in args):
                    operation = "modify_tree"
            self.operands(operation, operands, cwd, plain=True)
        elif program in PATTERN_FIRST:
            self.pattern_program(program, args, cwd, command.piped_input)
        else:
            rest = self.option_values(args, cwd, program)
            self.reads([word for word in rest if not word.text.startswith("-")], cwd)
        return cwd

    def unwrap(self, words):
        """Skip wrappers such as sudo, env, nohup and timeout to the real program."""
        while words:
            name = os.path.basename(words[0].text).lower()
            if name not in WRAPPERS:
                return words
            words = words[1:]
            if name in ("env",):
                while words and (words[0].text.startswith("-") or _ASSIGNMENT.match(words[0].text)):
                    if words[0].text in ("-u", "-C", "-S", "-P") and len(words) > 1:
                        words = words[1:]
                    words = words[1:]
            elif name in ("sudo", "doas", "nice", "stdbuf", "caffeinate", "ionice", "taskpolicy", "arch", "watch"):
                while words and words[0].text.startswith("-"):
                    takes_value = words[0].text in ("-u", "-g", "-n", "-c", "-p", "-o", "-e", "-i", "-C", "-D", "-h",
                                                    "-U", "-r", "-t", "-w")
                    words = words[1 + (1 if takes_value and len(words) > 1 else 0):]
            elif name in ("timeout", "gtimeout"):
                while words and words[0].text.startswith("-"):
                    words = words[1:]
                words = words[1:]
            elif name == "script":
                words = words[2:] if len(words) > 1 else []
        return words

    @staticmethod
    def plain(args):
        """Operands after options; '--' ends the options."""
        result, ended = [], False
        for word in args:
            if not ended and word.text == "--":
                ended = True
                continue
            if not ended and word.text.startswith("-") and word.text != "-":
                continue
            result.append(word)
        return result

    def operands(self, kind, args, cwd, *, plain=False):
        for word in args if plain else self.plain(args):
            if word.unknown or not word.text:
                continue
            for value in self._expanded(word, cwd):
                self.add(kind, value, cwd=cwd)

    def redirect(self, operator, target, cwd):
        text = target.text
        if operator in ("<<<",) or (operator in (">&", "<&") and re.fullmatch(r"\d+|-", text)) or not text:
            return
        if target.unknown:
            return
        if operator in ("<", "<&"):
            self.add("read", text, cwd=cwd)
        else:
            self.add("write", text, cwd=cwd)

    def shell(self, args, command, cwd, depth):
        index = 0
        while index < len(args):
            text = args[index].text
            if text == "-c" or (text.startswith("-") and not text.startswith("--") and "c" in text[1:]):
                if index + 1 < len(args):
                    saved = self.cwd
                    self.cwd = cwd
                    self.run(args[index + 1].text, depth + 1)
                    self.cwd = saved
                    # The script's positional parameters ($0, $1...) name what it works on.
                    self.reads([word for word in args[index + 2:] if not word.text.startswith("-")], cwd)
                return cwd
            if text.startswith("-"):
                index += 1
                continue
            self.add("read", text, cwd=cwd)
            return cwd
        for body in command.heredocs:
            saved = self.cwd
            self.cwd = cwd
            self.run(body, depth + 1)
            self.cwd = saved
        return cwd

    def interpreter(self, args, cwd, command, language):
        index = 0
        while index < len(args):
            text = args[index].text
            if text in INLINE_FLAGS or re.fullmatch(r"-[A-Za-z]*[ce]", text) and not text.startswith("--"):
                if index + 1 < len(args):
                    self.scan_code(args[index + 1].text, cwd, language)
                rest = args[index + 2:]
                break
            if text == "-m":
                rest = args[index + 2:]
                break
            if text in ("-W", "-X", "--require", "-r", "--loader", "--import", "-I"):
                index += 2
                continue
            if text.startswith("-") and text != "-":
                index += 1
                continue
            if text != "-" and not args[index].unknown:
                self.add("read", text, cwd=cwd)
            rest = args[index + 1:]
            break
        else:
            rest = []
        rest = self.option_values(rest, cwd)
        self.reads([word for word in rest if not word.text.startswith("-")], cwd)
        for body in command.heredocs:
            self.scan_code(body, cwd, language)

    def pattern_program(self, program, args, cwd, piped_input=False):
        rest, explicit_pattern, index = [], False, 0
        inplace = False
        while index < len(args):
            text = args[index].text
            if text in ("-e", "--regexp", "-f", "--file") or (program in ("awk", "gawk", "mawk", "nawk") and text == "-f"):
                if text in ("-f", "--file") and index + 1 < len(args):
                    self.add("read", args[index + 1].text, cwd=cwd)
                explicit_pattern = True
                index += 2
                continue
            if program in ("sed", "gsed", "perl") and (text == "-i" or text.startswith("-i") or text.startswith("--in-place")
                                                         or re.fullmatch(r"-[a-zA-Z]*i[a-zA-Z]*", text)):
                inplace = True
                if program == "sed" and text == "-i" and index + 1 < len(args) and args[index + 1].text in ("", ".bak", ".orig"):
                    index += 1
                index += 1
                continue
            if program == "perl" and text in ("-e", "-E"):
                explicit_pattern = True
                index += 2
                continue
            rest.append(args[index])
            index += 1
        rest = self.option_values(rest, cwd, program)
        operands = [word for word in rest if not word.text.startswith("-") or word.text == "-"]
        list_files = program == "rg" and any(word.text == "--files" for word in args)
        if not explicit_pattern and operands and not list_files:
            operands = operands[1:]
        if inplace:
            for word in operands:
                for value in self._expanded(word, cwd):
                    self.add("modify", value, cwd=cwd)
            return
        recursive = program in RECURSIVE_DEFAULT or any(word.text in ("-r", "-R", "--recursive") or
                    re.fullmatch(r"-[a-zA-Z]*[rR][a-zA-Z]*", word.text) for word in args)
        if operands:
            self.reads(operands, cwd, recursive=recursive)
        elif recursive and not (program == "rg" and piped_input and not list_files):
            self.add("read_tree" if self.recursive_reads else "read", ".", cwd=cwd)

    # -- programs with their own argument rules (p_<name>)

    def p_cd(self, args, cwd, command, depth):
        operands = [word for word in args if not word.text.startswith("-") or word.text == "-"]
        if not operands:
            target = self.home
        elif operands[0].text == "-" or (operands[0].unknown and not operands[0].text):
            return cwd
        else:
            target = operands[0].text
        self.add("cd", target, cwd=cwd)
        return self.path(target, cwd)

    p_pushd = p_cd

    def p_eval(self, args, cwd, command, depth):
        saved = self.cwd
        self.cwd = cwd
        self.run(" ".join(word.text for word in args), depth + 1)
        self.cwd = saved

    def p_sandbox_exec(self, args, cwd, command, depth):
        # A program launched inside the native sandbox is executed, not read
        # as an operand of sandbox-exec. Its own file operands still count.
        index = 0
        while index < len(args) and args[index].text.startswith("-"):
            option = args[index].text
            if option == "--":
                index += 1
                break
            if option == "-f" and index + 1 < len(args):
                self.add("read", args[index + 1].text, cwd=cwd)
            index += 2 if option in ("-p", "-f", "-D") else 1
        inner = Command()
        inner.words = args[index:]
        if inner.words:
            self.command(inner, cwd, depth)

    def p_source(self, args, cwd, command, depth):
        if args:
            self.add("read", args[0].text, cwd=cwd)

    p__ = p_source  # "."

    def p_xargs(self, args, cwd, command, depth):
        index = 0
        while index < len(args) and args[index].text.startswith("-"):
            takes = args[index].text in ("-I", "-L", "-n", "-P", "-s", "-E", "-d", "-a")
            if args[index].text == "-a" and index + 1 < len(args):
                self.add("read", args[index + 1].text, cwd=cwd)
            index += 2 if takes else 1
        inner = Command()
        inner.words = args[index:]
        if inner.words:
            self.command(inner, cwd, depth)

    def _move_like(self, kind, args, cwd):
        target, rest, index = None, [], 0
        while index < len(args):
            text = args[index].text
            if text in ("-t", "--target-directory") and index + 1 < len(args):
                target = args[index + 1]
                index += 2
                continue
            if text.startswith("--target-directory="):
                target = args[index]
                target = type(target)(text.split("=", 1)[1])
                index += 1
                continue
            rest.append(args[index])
            index += 1
        operands = self.plain(rest)
        if target is None:
            if len(operands) < 2:
                return
            target = operands[-1]
            operands = operands[:-1]
        folder = self.path(target.text, cwd)
        many = len(operands) > 1 or any(word.glob for word in operands)
        for word in operands:
            for source in self._expanded(word, cwd):
                source_path = self.path(source, cwd)
                if os.path.isdir(folder) or many or target.text.endswith("/"):
                    destination = os.path.join(folder, os.path.basename(source_path.rstrip("/")))
                else:
                    destination = folder
                self.operations.append((kind, source_path, destination))

    def p_mv(self, args, cwd, command, depth):
        self._move_like("move", args, cwd)

    def p_cp(self, args, cwd, command, depth):
        self._move_like("copy", args, cwd)

    p_ditto = p_cp
    p_gcp = p_cp

    def p_rsync(self, args, cwd, command, depth):
        rest, index = [], 0
        while index < len(args):
            text = args[index].text
            if (text in RSYNC_VALUES or text in RSYNC_FILES) and index + 1 < len(args):
                if text in RSYNC_FILES:
                    self.add(RSYNC_FILES[text], args[index + 1].text, cwd=cwd)
                index += 2
                continue
            name = text.split("=", 1)[0]
            if name in RSYNC_FILES and "=" in text:
                self.add(RSYNC_FILES[name], text.split("=", 1)[1], cwd=cwd)
            rest.append(args[index])
            index += 1
        operands = [word for word in self.plain(rest) if not _REMOTE.match(word.text)]
        if len(operands) >= 2:
            for word in operands[:-1]:
                self.add("read", word.text, cwd=cwd)
            self.add("write", operands[-1].text, cwd=cwd)

    def p_install(self, args, cwd, command, depth):
        self._move_like("copy", [word for word in args if word.text not in ("-d",)], cwd)

    def p_ln(self, args, cwd, command, depth):
        operands = self.plain(args)
        if not operands:
            return
        texts = [word.text for word in args]
        short = [text[1:] for text in texts if text.startswith("-") and not text.startswith("--")]
        symbolic = any("s" in flags for flags in short) or "--symbolic" in texts
        # -n (-h on macOS) replaces a link to a folder instead of adding to that folder.
        replace = any("n" in flags or "h" in flags for flags in short) or "--no-dereference" in texts
        sources = operands[:-1] if len(operands) > 1 else operands
        destination = self.path(operands[-1].text, cwd) if len(operands) > 1 else cwd
        into = (len(operands) == 1 or len(sources) > 1 or operands[-1].text.endswith("/")
                or os.path.isdir(destination) and not (replace and os.path.islink(destination)))
        for word in sources:
            link = os.path.join(destination, os.path.basename(word.text.rstrip("/"))) if into else destination
            # A hard link opens the source's content under a new name, and a
            # symbolic link opens its target, relative to the link's folder,
            # to whoever reads the link.
            self.add("read", word.text, cwd=os.path.dirname(link) if symbolic else cwd)
            self.add("write", link)

    def p_touch(self, args, cwd, command, depth):
        rest, index = [], 0
        while index < len(args):
            if args[index].text in ("-r", "-t", "-d", "-A") and index + 1 < len(args):
                if args[index].text == "-r":
                    self.add("read", args[index + 1].text, cwd=cwd)
                index += 2
                continue
            rest.append(args[index])
            index += 1
        self.operands("write", rest, cwd)

    def p_tee(self, args, cwd, command, depth):
        self.operands("write", args, cwd)

    def p_mktemp(self, args, cwd, command, depth):
        index = 0
        while index < len(args):
            text = args[index].text
            if text in ("-p", "--tmpdir") and index + 1 < len(args):
                self.add("write", os.path.join(args[index + 1].text, "mktemp.XXXXXX"), cwd=cwd)
                return
            if text.startswith("--tmpdir="):
                self.add("write", os.path.join(text.split("=", 1)[1], "mktemp.XXXXXX"), cwd=cwd)
                return
            if not text.startswith("-") and "/" in text:
                self.add("write", text, cwd=cwd)
            index += 1

    def p_dd(self, args, cwd, command, depth):
        for word in args:
            if word.text.startswith("if="):
                self.add("read", word.text[3:], cwd=cwd)
            elif word.text.startswith("of="):
                self.add("write", word.text[3:], cwd=cwd)

    def p_find(self, args, cwd, command, depth):
        roots, index = [], 0
        while index < len(args) and not args[index].text.startswith(("-", "(", "!")) :
            roots.append(args[index].text)
            index += 1
        roots = roots or ["."]
        for root in roots:
            self.add("read", root, cwd=cwd)
        expression = args[index:]
        position = 0
        while position < len(expression):
            text = expression[position].text
            if text == "-delete":
                for root in roots:
                    self.add("delete", root, cwd=cwd)
            elif text in ("-exec", "-execdir", "-ok", "-okdir"):
                if self.recursive_reads:
                    for root in roots:
                        self.add("read_tree", root, cwd=cwd)
                end = position + 1
                while end < len(expression) and expression[end].text not in (";", "+", "\\;"):
                    end += 1
                inner = Command()
                for root in roots:
                    inner.words = [Word(self.path(root, cwd)) if word.text == "{}" else word
                                   for word in expression[position + 1:end]]
                    if inner.words:
                        self.command(inner, cwd, depth)
                position = end
            elif text in ("-fprint", "-fprint0", "-fprintf", "-fls") and position + 1 < len(expression):
                self.add("write", expression[position + 1].text, cwd=cwd)
            elif text in ("-newer", "-anewer", "-cnewer", "-samefile") and position + 1 < len(expression):
                self.add("read", expression[position + 1].text, cwd=cwd)
            position += 1

    p_gfind = p_find

    def p_fd(self, args, cwd, command, depth):
        operands = [word for word in self.option_values(args, cwd, "fd") if not word.text.startswith("-")]
        self.add("read", operands[1].text if len(operands) > 1 else ".", cwd=cwd)

    p_fdfind = p_fd

    def p_curl(self, args, cwd, command, depth):
        index = 0
        while index < len(args):
            text = args[index].text
            value = args[index + 1].text if index + 1 < len(args) else ""
            if text in ("-o", "--output") and value:
                if value != "-":
                    self.add("write", value, cwd=cwd)
                index += 2
                continue
            if text in ("-T", "--upload-file", "-K", "--config", "--cacert", "--cert", "--key", "-b",
                        "--cookie") and value and value != "-":
                if text not in ("-b", "--cookie") or "/" in value:
                    self.add("read", value, cwd=cwd)
                index += 2
                continue
            if text in ("-c", "--cookie-jar", "-D", "--dump-header", "--trace", "--trace-ascii") and value:
                if value != "-":
                    self.add("write", value, cwd=cwd)
                index += 2
                continue
            if text in ("-d", "--data", "--data-binary", "--data-urlencode", "-F", "--form") and value:
                reference = value.split("=", 1)[-1] if text in ("-F", "--form", "--data-urlencode") else value
                if reference.startswith(("@", "<")):
                    self.add("read", reference[1:].split(";", 1)[0], cwd=cwd)
                index += 2
                continue
            if text.startswith("--output="):
                self.add("write", text.split("=", 1)[1], cwd=cwd)
            elif _file_url(text):
                self.add("read", _file_url(text), cwd=cwd)
            index += 1

    def p_wget(self, args, cwd, command, depth):
        index = 0
        while index < len(args):
            text = args[index].text
            if text in ("-O", "--output-document", "-o", "--output-file", "-a", "--append-output") and index + 1 < len(args):
                if args[index + 1].text != "-":
                    self.add("write", args[index + 1].text, cwd=cwd)
                index += 2
                continue
            if text in ("-P", "--directory-prefix") and index + 1 < len(args):
                self.add("write", os.path.join(args[index + 1].text, "download"), cwd=cwd)
                index += 2
                continue
            if text in ("-i", "--input-file") and index + 1 < len(args):
                self.add("read", args[index + 1].text, cwd=cwd)
                index += 2
                continue
            index += 1

    def p_tar(self, args, cwd, command, depth):
        mode, archive, directory, members, index = "", None, None, [], 0
        first = True
        while index < len(args):
            text = args[index].text
            if first and not text.startswith("-") and re.fullmatch(r"[A-Za-z]+", text):
                text = "-" + text
            first = False
            if text in ("-C", "--directory") and index + 1 < len(args):
                directory = args[index + 1].text
                index += 2
                continue
            if text.startswith("--directory="):
                directory = text.split("=", 1)[1]
            elif text.startswith("--file="):
                archive = text.split("=", 1)[1]
            elif text in ("-f", "--file") and index + 1 < len(args):
                archive = args[index + 1].text
                index += 2
                continue
            elif text.startswith("-") and not text.startswith("--"):
                letters = text[1:]
                mode += "".join(letter for letter in letters if letter in "xcrtuA")
                if "f" in letters and letters.endswith("f") and index + 1 < len(args):
                    archive = args[index + 1].text
                    index += 2
                    continue
            elif not text.startswith("-"):
                members.append(args[index])
            index += 1
        where = directory or "."
        if "x" in mode:
            if archive and archive != "-":
                self.add("read", archive, cwd=cwd)
            self.add("write", os.path.join(where, "extracted"), cwd=cwd)
        elif "c" in mode or "r" in mode or "u" in mode:
            if archive and archive != "-":
                self.add("write", archive, cwd=cwd)
            base = self.path(where, cwd)
            for word in members:
                self.add("read_tree" if self.recursive_reads else "read", word.text, cwd=base)
        elif archive and archive != "-":
            self.add("read", archive, cwd=cwd)

    def p_unzip(self, args, cwd, command, depth):
        operands, directory, index = [], None, 0
        while index < len(args):
            text = args[index].text
            if text == "-d" and index + 1 < len(args):
                directory = args[index + 1].text
                index += 2
                continue
            if not text.startswith("-"):
                operands.append(text)
            index += 1
        if operands:
            self.add("read", operands[0], cwd=cwd)
            if "-l" not in [word.text for word in args] and "-p" not in [word.text for word in args]:
                self.add("write", os.path.join(directory or ".", "extracted"), cwd=cwd)

    def p_zip(self, args, cwd, command, depth):
        operands = [word.text for word in args if not word.text.startswith("-")]
        if operands:
            self.add("write", operands[0], cwd=cwd)
            for value in operands[1:]:
                self.add("read_tree" if self.recursive_reads else "read", value, cwd=cwd)

    def p_open(self, args, cwd, command, depth):
        index = 0
        while index < len(args):
            text = args[index].text
            if text in ("-a", "-b", "--env", "--stdin", "--stdout", "--stderr") and index + 1 < len(args):
                if text in ("--stdout", "--stderr"):
                    self.add("write", args[index + 1].text, cwd=cwd)
                elif text == "--stdin":
                    self.add("read", args[index + 1].text, cwd=cwd)
                index += 2
                continue
            if text == "--args":
                break
            if _file_url(text):
                self.add("read", _file_url(text), cwd=cwd)
            elif not text.startswith("-") and not _URL.match(text):
                self.add("read", text, cwd=cwd)
            index += 1

    def p_git(self, args, cwd, command, depth):
        index, workdir = 0, cwd
        while index < len(args) and args[index].text.startswith("-"):
            text = args[index].text
            if text == "-C" and index + 1 < len(args):
                workdir = self.path(args[index + 1].text, workdir)
                self.add("read", workdir)
                index += 2
                continue
            if text in ("-c", "--git-dir", "--work-tree", "--namespace", "--exec-path") and index + 1 < len(args):
                if text in ("--git-dir", "--work-tree"):
                    self.add("read", args[index + 1].text, cwd=workdir)
                index += 2
                continue
            index += 1
        if index >= len(args):
            return
        sub, rest = args[index].text, args[index + 1:]
        operands = self.plain(rest)
        after_dashes = []
        if any(word.text == "--" for word in rest):
            after_dashes = rest[[word.text for word in rest].index("--") + 1:]
        if sub == "clone":
            values = [word.text for word in rest if not word.text.startswith("-")]
            if len(values) >= 2:
                self.add("write", values[1], cwd=workdir)
            elif values:
                self.add("write", os.path.basename(values[0].rstrip("/")).removesuffix(".git") or "repo", cwd=workdir)
        elif sub == "mv":
            self._move_like("move", rest, workdir)
        elif sub == "rm":
            if "--cached" not in [word.text for word in rest]:
                self.operands("delete", rest, workdir)
        elif sub == "clean":
            if any(re.fullmatch(r"-[a-zA-Z]*[fn][a-zA-Z]*", word.text) for word in rest) and "-n" not in [word.text for word in rest]:
                targets = [word.text for word in operands] or ["."]
                for value in targets:
                    self.add("delete", value, cwd=workdir)
        elif sub in ("checkout", "restore"):
            paths = after_dashes or ([word for word in operands if os.path.lexists(self.path(word.text, workdir))]
                                     if sub == "restore" or len(operands) > 1 else [])
            for word in paths:
                for value in self._expanded(word, workdir):
                    self.add("modify", value, cwd=workdir)
        elif sub == "reset" and "--hard" in [word.text for word in rest]:
            self.add("modify", ".", cwd=workdir)
        elif sub == "apply" or sub == "am":
            for word in operands:
                self.add("read", word.text, cwd=workdir)
            if "--check" not in [word.text for word in rest] and "--stat" not in [word.text for word in rest]:
                self.add("modify", ".", cwd=workdir)
        elif sub in ("diff", "log", "show", "blame", "annotate", "grep", "ls-files", "status", "add", "stage",
                     "commit", "hash-object", "check-ignore", "difftool", "cat-file"):
            words = after_dashes or [word for word in operands if word.text.startswith(("/", "~", "./", "../"))
                                     or os.path.lexists(self.path(word.text, workdir))]
            if sub == "commit":
                words = after_dashes
            for word in words:
                if word.glob and _GLOB.search(word.text):
                    self.add("read", self._glob_root(word.text), cwd=workdir)
                else:
                    self.add("read", word.text, cwd=workdir)
            for word in rest:
                if word.text.startswith(("-F", "--file")) and "=" in word.text:
                    self.add("read", word.text.split("=", 1)[1], cwd=workdir)
        return None

    def p_make(self, args, cwd, command, depth):
        index = 0
        while index < len(args):
            text = args[index].text
            if text in ("-C", "--directory", "-f", "--file", "--makefile") and index + 1 < len(args):
                self.add("read", args[index + 1].text, cwd=cwd)
                index += 2
                continue
            index += 1

    p_gmake = p_make

    def p_sqlite3(self, args, cwd, command, depth):
        operands = [word for word in args if not word.text.startswith("-")]
        if operands:
            self.add("read", operands[0].text, cwd=cwd)

    def p_diff(self, args, cwd, command, depth):
        self.reads(self.plain(args), cwd)

    p_cmp = p_diff
    p_comm = p_diff


def analyze(command, cwd, env=None, home=None, *, recursive_reads=False):
    """The file operations a shell *command* names, run from *cwd*."""
    analyzer = Analyzer(cwd, env, home, recursive_reads=recursive_reads)
    analyzer.run(command if isinstance(command, str) else "")
    return analyzer.operations


def code_paths(code, cwd, env=None, home=None, *, recursive_reads=False, language=""):
    """Paths written literally in a piece of code."""
    analyzer = Analyzer(cwd, env, home, recursive_reads=recursive_reads)
    analyzer.scan_code(code, cwd, language)
    return analyzer.operations
