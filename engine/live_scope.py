"""The host side of a chat's isolation MCP, over an authenticated loopback bridge.

The trusted host reads and publishes granted files with the chat's current
scope, including grants of follow-up messages, and shows the user the model's
access requests. No tool can edit the scope: only the user grants, with an
answer in the chat or, to change attached or typed files in place, with words
of their own messages the model quotes and the host finds.
"""
import base64
import copy
import hmac
import json
import os
import re
from pathlib import Path
import secrets
import stat
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit
from urllib.request import Request, ProxyHandler, HTTPRedirectHandler, build_opener

from engine.project_layout import is_finder_metadata

URL_ENV = "YAAM_LIVE_SCOPE_URL"
TOKEN_ENV = "YAAM_LIVE_SCOPE_TOKEN"
MAX_READ = 64 * 1024
_CURRENT = ContextVar("YAAM_live_scope_bridge", default=None)
# How a chat turn asks its user: engine.chat_interactions' request, or None.
_ASK = ContextVar("YAAM_access_requests", default=None)
# What the user wrote in the chat (engine.chat_scope.user_texts).
_USER_TEXTS = ContextVar("YAAM_user_texts", default=())
_TURN_TEXTS = ContextVar("YAAM_turn_texts", default=("", ""))
_USER_TEXT_TIMES = ContextVar("YAAM_user_text_times", default=None)
# Quote marks a model may put around the user's words.
_QUOTE_MARKS = "\"'`“”„«»‘’‚‹› "
ACCESS_TITLE = "File access request"
ACCESS_TEXT = {"read": "Read", "create": "Read and create files", "write": "Read, create and change in place",
               "delete": "Read, create, change in place, rename, move and delete"}


# The folders the sandbox selected for the CLI lets it read, when it restricts reads.
_READ_LIMIT = ContextVar("YAAM_native_read_limit", default=None)


@contextmanager
def access_requests(ask, user_texts=()):
    """Let the bridges opened in this block show the model's access requests to the user.

    *user_texts* are the user's own messages: words the model quotes from them
    can allow changing attached or typed files in place without asking again.
    """
    token = _ASK.set(ask)
    texts = _USER_TEXTS.set(tuple(user_texts or ()))
    current = _TURN_TEXTS.set((getattr(user_texts, 'previous', ''), getattr(user_texts, 'current', '')))
    times = _USER_TEXT_TIMES.set(dict(getattr(user_texts, 'timestamps', {})))
    try:
        yield
    finally:
        _USER_TEXT_TIMES.reset(times)
        _TURN_TEXTS.reset(current)
        _USER_TEXTS.reset(texts)
        _ASK.reset(token)


_SENTENCE_END = ".!?;:\n"
# What may open or close a quoted sentence: spaces, quote marks, brackets, list bullets.
_SENTENCE_EDGE = "[\\s\"'`“”„«»‘’‚‹›()\\[\\]*•\\-–—]*"


def said_by_user(quote, texts):
    """True when *quote* is one or more whole sentences of one of the user's messages.

    Case and spacing aside, word for word. A whole sentence keeps what changes
    its meaning ("do not ..."); a single word ("yes") says too little about
    what it allows. Otherwise the user decides with the card.
    """
    words = " ".join(str(quote).split()).strip(_QUOTE_MARKS + _SENTENCE_END).casefold()
    if len(words.split()) < 2:
        return False
    body = "\\s+".join(re.escape(word) for word in words.split())
    pattern = re.compile(f"(?:^|[{re.escape(_SENTENCE_END)}]){_SENTENCE_EDGE}{body}{_SENTENCE_EDGE}"
                         f"(?:$|[{re.escape(_SENTENCE_END)}])")
    return any(pattern.search(str(text).casefold()) for text in texts)


def declarable(scope, path):
    """A file the user attached or typed in this chat, or a path inside such a folder."""
    from engine.file_access import Policy, canonical, key
    policy = Policy(scope)
    target = canonical(path)
    return (key(target) in policy.selected_files or policy._folder(target, create=True)
            or key(target) in policy.knowledge_files or policy._tree(target, policy.knowledge))


def native_read_limit(provider, permission_mode, cwd):
    """The only folders a read-restricting sandbox selected for the CLI lets it read, or None.

    Grok's strict profile and Antigravity's explicit terminal sandbox read the
    workspace only: YAAM's host reads follow that choice too.
    """
    from engine.permission_modes import resolve_permission_mode
    try:
        selected = resolve_permission_mode(provider, permission_mode)
    except Exception:
        return None
    if (provider == "grok" and selected.get("sandbox") == "strict") or \
            (provider == "antigravity" and selected.get("sandbox") == "on"):
        return [str(Path(cwd).resolve())]
    return None


@contextmanager
def read_limit(roots):
    token = _READ_LIMIT.set(list(roots) if roots else None)
    try:
        yield
    finally:
        _READ_LIMIT.reset(token)


def live_scope_env():
    bridge = _CURRENT.get()
    return bridge.env() if bridge else {}


def management_context():
    """Capture trusted turn state for management HTTP threads and live follow-ups."""
    from engine.chat_isolation import current_scope
    from engine.chat_access import effective_scope
    bridge = _CURRENT.get()
    scope = copy.deepcopy(current_scope())
    texts = list(_USER_TEXTS.get() or ())
    turns = _TURN_TEXTS.get()

    def snapshot(include_turns=False):
        if bridge:
            with bridge.lock:
                result = (bridge.snapshot(), list(bridge.user_texts))
                return (*result, bridge.turn_texts) if include_turns else result
        result = (effective_scope(scope) if scope else {}, texts)
        return (*result, turns) if include_turns else result

    return snapshot


@contextmanager
def live_scope_bridge(scope):
    bridge = LiveScopeBridge(scope) if scope else None
    token = _CURRENT.set(bridge)
    try:
        yield bridge
    finally:
        _CURRENT.reset(token)
        if bridge:
            bridge.close()


class LiveScopeBridge:
    def __init__(self, scope, *, start_server=True):
        self.scope = copy.deepcopy(scope)
        self.ask = _ASK.get()
        self.user_texts = list(_USER_TEXTS.get() or ())
        self.turn_texts = _TURN_TEXTS.get()
        self.user_text_times = dict(_USER_TEXT_TIMES.get() or {})
        self.read_limit = _READ_LIMIT.get()
        self.lock = threading.RLock()
        self.token = secrets.token_hex(32)
        self.server = None
        self.before_grant = None
        if not start_server:
            return
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                if self.path not in ("/scope", "/read", "/quote", "/preview", "/request") or not hmac.compare_digest(
                        self.headers.get("Authorization", ""), "Bearer " + bridge.token):
                    self.send_error(403)
                    return
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                    if not 0 < size <= 3 * 1024 * 1024:
                        raise ValueError("Invalid live scope request size.")
                    request = json.loads(self.rfile.read(size))
                    if not isinstance(request, dict):
                        raise ValueError("Invalid live scope request.")
                    scope = bridge.snapshot()
                    if self.path == "/scope":
                        result = scope
                    elif self.path == "/request":
                        result = bridge.request_access(request)
                    elif self.path == "/quote":
                        from engine.chat_quotes import read_quote
                        result = read_quote(scope, **request)
                    else:
                        from engine.chat_isolation import chat_isolation
                        with chat_isolation(scope):
                            if self.path == "/read":
                                result = read_selected_path(scope, **request, readable_roots=bridge.read_limit)
                            else:
                                from engine.chat_preview_mcp import publish_file, publish_html
                                operation = request.get("operation")
                                if operation == "file":
                                    result = publish_file(Path(scope["root"]), request.get("path"), request.get("title"))
                                elif operation == "html":
                                    result = publish_html(Path(scope["root"]), request.get("html"), request.get("title"))
                                else:
                                    raise ValueError("Unknown preview operation.")
                    status = 200
                except Exception as error:
                    status, result = 400, {"error": str(error)}
                body = json.dumps(result, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=lambda: self.server.serve_forever(poll_interval=0.05), daemon=True)
        self.thread.start()

    def snapshot(self):
        """The chat's scope with the user's latest approvals and removals."""
        from engine.chat_access import effective_scope
        with self.lock:
            return effective_scope(copy.deepcopy(self.scope))

    def request_access(self, request):
        """Show the user one access request; record an approval for the whole chat.

        A write request quoting the user's own words that already allowed it,
        for files the user attached or typed, is granted without asking again.
        """
        from engine.chat_access import LEVELS, grant, load_created
        paths, level, reason = request.get("paths"), request.get("access", "read"), request.get("reason", "")
        quote = request.get("user_quote", "")
        if isinstance(paths, str):
            paths = [paths]
        if not isinstance(paths, list) or not paths or len(paths) > 50 or not all(isinstance(item, str) for item in paths):
            raise ValueError("Name one or more paths (at most 50).")
        if level not in LEVELS:
            raise ValueError("Use access read, create, write or delete.")
        if not isinstance(reason, str):
            reason = ""
        scope = self.snapshot()
        from engine.child_permission_requests import deny_child_request
        denied = deny_child_request(scope, {"tool": "request_file_access",
            "detail": "accesso {level} a {paths}".format(level=level, paths=", ".join(paths))})
        if denied:
            return {**denied, "paths": paths, "access": level}
        root = Path(scope["root"])
        from engine.file_access import Policy, within
        policy = Policy(scope, load_created(root, scope["chat_id"]))
        resolved = []
        for value in paths:
            target = Path(value).expanduser()
            original = target if target.is_absolute() else root / target
            target = original.resolve()
            if policy.project_store_alias(original, target):
                return {"granted": False, "paths": [value], "access": level,
                        "message": "Select the original path inside kb or codebase."}
            if str(target) not in resolved:
                resolved.append(str(target))
        reason = " ".join(reason.split())[:500]
        # The display/storage limit is not a limit on authorization evidence.
        # Truncating before verification used to turn long valid quotes into
        # fragments and show a redundant approval card.
        from engine.file_access_declarations import normalized
        quote = normalized(quote) if isinstance(quote, str) else ""
        with self.lock:
            texts = list(self.user_texts)
            text_times = dict(self.user_text_times)
            current = self.turn_texts[1]
        blocked = [path for path in resolved if not policy._store_selected(path)]
        if blocked:
            return {"granted": False, "paths": blocked, "access": level,
                    "message": "An explicit user selection is required. Cite or attach the KB/codebase path, select an item from the KB, "
                               "or grant access to the relevant chat with @name:read."}
        if level != "read":
            outside = [path for path in resolved if within(path, policy.archive) and not policy._own(path)]
            if outside:
                return {"granted": False, "paths": outside, "access": level,
                        "message": "Within the chat archive, create or move files only in this chat's tmp and output."}
        if level == "create" and any(not policy.is_external_folder(path) for path in resolved):
            raise ValueError("Use create for external folders.")
        allows = {"read": policy.can_read, "create": policy.can_create,
                  "write": policy.can_write, "delete": policy.can_delete}[level]
        pending = [path for path in resolved if not allows(path)]
        if not pending:
            return {"granted": True, "alreadyGranted": True, "paths": resolved, "access": level}
        from engine.file_access_declarations import covers_paths, find_write_declaration, explicit_write
        from engine.chat_access import load, timestamp
        revoked = load(root, scope['chat_id']).get('revokedWrites', [])
        declarations = {}
        for path in pending if level == 'write' else ():
            evidence = quote
            if (not evidence or not explicit_write(evidence) or not said_by_user(evidence, texts)
                    or not covers_paths(evidence, [path], scope, current)):
                evidence = find_write_declaration(texts, [path], scope, current)
            if not evidence or not declarable(scope, path):
                continue
            quoted_at = max((text_times.get(text, 0) for text in texts if said_by_user(evidence, [text])), default=0)
            revoked_quote = any(timestamp(item['revokedAt']) >= quoted_at
                                and (within(path, item['path']) or within(item['path'], path)) for item in revoked)
            if not revoked_quote and said_by_user(evidence, texts) and covers_paths(evidence, [path], scope, current):
                declarations.setdefault(evidence, []).append(path)
        if declarations:
            if self.before_grant:
                self.before_grant()
            for evidence, targets in declarations.items():
                grant(root, scope['chat_id'], targets, level, reason, declared=evidence,
                      expected_generation=scope.get("permission_generation", ""))
                pending = [path for path in pending if path not in targets]
            if not pending:
                return {"granted": True, "declared": True, "paths": resolved, "access": level}
        if self.ask is None:
            raise ValueError("The user cannot be asked from here.")
        answer = self.ask({
            "kind": "permission", "title": ACCESS_TITLE, "tool": "request_file_access",
            "detail": "\n".join([*pending, "", ACCESS_TEXT[level] + ".", *([reason] if reason else [])]),
            "access": {"paths": pending, "access": level, **({"reason": reason} if reason else {})},
        })
        if not isinstance(answer, dict) or answer.get("decision") != "allow":
            return {"granted": False, "paths": pending, "access": level}
        if self.before_grant:
            self.before_grant()
        grant(root, scope["chat_id"], pending, level, reason,
              expected_generation=scope.get("permission_generation", ""))
        return {"granted": True, "paths": resolved, "access": level}

    def update(self, scope, user_texts=()):
        if scope.get("root") != self.scope.get("root") or scope.get("chat_id") != self.scope.get("chat_id"):
            raise ValueError("Cannot change a live conversation's identity.")
        with self.lock:
            if self.scope.get("permission_generation", "") != scope.get("permission_generation", ""):
                raise ValueError("Start a fresh live bridge after a permission rewind.")
            self.scope = copy.deepcopy(scope)
            self.user_texts.extend(text for text in user_texts or () if text not in self.user_texts)
            self.turn_texts = (self.turn_texts[1], getattr(user_texts, 'current', ''))
            for text, when in getattr(user_texts, 'timestamps', {}).items():
                self.user_text_times[text] = max(self.user_text_times.get(text, 0), when)

    def env(self):
        return {URL_ENV: f"http://127.0.0.1:{self.server.server_port}", TOKEN_ENV: self.token}

    def close(self):
        if self.server is None:
            return
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=1)


def read_selected_path(scope, path, offset=0, limit=MAX_READ, readable_roots=None):
    """Bounded original-path reads; never copy attachments into the project.

    *readable_roots* are the only folders the sandbox selected for the CLI
    reads (native_read_limit), when it reads less than the chat's grants.
    """
    from engine.chat_isolation import _within, path_is_readable

    def readable(candidate):
        if readable_roots is not None and not any(_within(Path(candidate), Path(root)) for root in readable_roots):
            return False
        return path_is_readable(candidate, scope)
    if not isinstance(path, str) or not path:
        raise ValueError("Use an authorized file or folder path.")
    if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= MAX_READ:
        raise ValueError("Use a non-negative offset and a limit from 1 to 65536.")
    target = Path(path).expanduser()
    if not target.is_absolute():
        target = Path(scope["root"]) / target
    # This chat's folder and the user's attachments, typed paths, + selections,
    # @ tagged chats and approved requests.
    if not path_is_readable(target, scope):
        raise ValueError("This file is outside the current chat's authorized context.")
    target = target.resolve()
    if not readable(target):
        raise ValueError("The permission mode selected for this chat does not allow reading this path.")
    if target.is_dir():
        entries = []
        # Directory selection is required; an exact file grant never authorizes
        # listing its parent. scandir avoids eagerly materializing huge folders.
        with os.scandir(target) as iterator:
            for index, entry in enumerate(e for e in iterator if not is_finder_metadata(e)):
                if index < offset:
                    continue
                if index - offset >= min(limit, 200):
                    return {"path": str(target), "kind": "folder", "entries": entries, "nextOffset": index}
                if readable(entry.path):
                    entries.append({"name": entry.name, "kind": "folder" if entry.is_dir() else "file"})
        return {"path": str(target), "kind": "folder", "entries": entries, "nextOffset": None}
    descriptor = os.open(target, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(descriptor, "rb") as source:
        opened = os.fstat(source.fileno())
        if not stat.S_ISREG(opened.st_mode):
            raise ValueError("Only regular files and selected folders can be read.")
        current = target.stat(follow_symlinks=False)
        if target.resolve() != target or (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino):
            raise ValueError("The file changed while opening it. Try again.")
        source.seek(offset)
        data = source.read(limit)
        size = opened.st_size
    result = {"path": str(target), "offset": offset, "size": size,
              "nextOffset": offset + len(data) if offset + len(data) < size else None}
    try:
        result.update(encoding="utf-8", text=data.decode("utf-8"))
    except UnicodeDecodeError:
        result.update(encoding="base64", data=base64.b64encode(data).decode("ascii"))
    return result


def request_live_scope(route="/scope", payload=None):
    from urllib.error import HTTPError
    url, token = os.environ.get(URL_ENV, ""), os.environ.get(TOKEN_ENV, "")
    parsed = urlsplit(url)
    if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port or parsed.path
            or parsed.query or parsed.fragment or parsed.username or len(token) != 64):
        raise ValueError("The live conversation scope is unavailable.")
    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    opener = build_opener(ProxyHandler({}), NoRedirect())
    request = Request(url + route, data=json.dumps(payload or {}, ensure_ascii=False).encode("utf-8"), method="POST",
                      headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        with opener.open(request, timeout=30) as response:
            # The authenticated host may own a large exact-path snapshot. It
            # must arrive intact, just like the initial file-backed snapshot;
            # truncating this JSON would break otherwise healthy long chats.
            # File and preview responses retain their existing bounded reads.
            body = response.read() if route == "/scope" else response.read(3 * 1024 * 1024)
            return json.loads(body.decode("utf-8"))
    except HTTPError as error:
        try:
            detail = json.loads(error.read(4096)).get("error", str(error))
        finally:
            error.close()
        raise ValueError(detail) from error
