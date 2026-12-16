"""The chat's file-access context: its scope, its provider runtimes, its launches.

The trusted host derives the scope of a chat (engine.chat_scope) and applies
the user's later decisions (engine.chat_access); prompts, tool results and
provider settings cannot widen it. Provider CLIs are not confined by YAAM:
they start with the permission mode the user selected, including their own
sandboxes, and a PreToolUse hook installed in each of them
(engine.file_access_hook) checks the files the model's tool calls name.

By default a chat reads its own folder, YAAM-data/chats/<chat-id>, and writes
in its output and tmp. The user widens that with attachments, typed
paths, + knowledge-base selections, @ chat tags and approved requests. The
same scope decides what YAAM's host tools (previews, read_authorized_file)
may read. Provider state stays private: every chat launch gets fresh CLI homes
with the user's login, never another conversation's history.
"""
from contextlib import contextmanager
from contextvars import ContextVar
import copy
import json
import os
from pathlib import Path
import shutil
import tempfile

from engine import git_config
from engine.errors import EngineError

_ACTIVE = ContextVar("YAAM_chat_isolation", default=None)
_STANDALONE = ContextVar("YAAM_standalone_provider_runtime", default=None)


@contextmanager
def standalone_provider_runtime():
    """Give workflow and legacy chat calls temporary CLI state without adding file grants."""
    if _ACTIVE.get() is not None or _STANDALONE.get() is not None:
        yield
        return
    state = {"scope": None, "env": None, "temp": None}
    token = _STANDALONE.set(state)
    try:
        yield
    finally:
        _STANDALONE.reset(token)
        if state["temp"] is not None:
            state["temp"].cleanup()


_CODEX_SAFE = ("auth.json", "config.toml", "models_cache.json", "version.json", "installation_id")
_CODEX_ASSETS = ("skills", "plugins", "packages", "rules", "vendor_imports")
# Stores that a broad folder grant never opens: only the host's exact grants do.
_STORES = ("kb", "codebase", "YAAM-data/chats", "YAAM-data/.attachments", "YAAM-data/.deleted-chats", "YAAM-data/.chat-metadata", "YAAM-data/media",
           "YAAM-data/.provider-launch", "chats", "outputs/chats", "output/chats", "tmp/chats",
           ".YAAM/media/chats", ".YAAM/media")


def _path(value):
    return Path(value).expanduser().resolve()


def _access_stamp(scope):
    from engine.chat_access import access_path
    try:
        access = access_path(scope["root"], scope["chat_id"])
        from engine.subagent_scope import snapshot_path
        snapshot = snapshot_path(scope["root"], scope["chat_id"])
        from engine.chat_rewind_permissions import permission_generation
        return (permission_generation(scope["root"], scope["chat_id"]),
                *(path.stat().st_mtime_ns if path.exists() else None for path in (access, snapshot)))
    except (OSError, KeyError, TypeError):
        return None


def current_scope():
    """The chat's scope, with the user's latest approvals and removals."""
    state = _ACTIVE.get()
    if not state:
        return None
    stamp = _access_stamp(state["scope"])
    if stamp != state.get("access_stamp"):
        from engine.chat_access import effective_scope
        state["scope"] = effective_scope(state["scope"])
        state["access_stamp"] = stamp
    return copy.deepcopy(state["scope"])


active_chat_scope = current_scope


def update_live_scope(scope):
    """A running chat's new scope: grants of follow-up messages, approvals and removals.

    The file-access hook of the running CLI reads the same scope file.
    """
    state = _ACTIVE.get()
    if scope is None and state is None:
        return
    if state is None or not scope or any(state["scope"].get(key) != scope.get(key) for key in ("root", "chat_id", "write_dirs")):
        raise EngineError("Cannot change a live conversation's identity or output directories.")
    from engine.chat_access import effective_scope
    if state["scope"].get("permission_generation", "") != scope.get("permission_generation", ""):
        raise EngineError("Start a fresh conversation scope after a permission rewind.")
    state["scope"] = effective_scope(_normalized(scope, state["private"]))
    state["access_stamp"] = _access_stamp(scope)
    if state.get("access_file") is not None:
        _write_scope_file(state["access_file"], _hook_scope(state))


def _private_paths(env=None):
    env = env or os.environ
    home = Path.home()
    paths = []
    for base in {home / ".claude", _path(env.get("CLAUDE_CONFIG_DIR") or home / ".claude")}:
        paths.extend(base / name for name in ("projects", "history.jsonl", "debug", "file-history",
                                              "session-env", "sessions", "tasks", "teams", "telemetry"))
    for base in {home / ".codex", _path(env.get("CODEX_HOME") or home / ".codex")}:
        paths.extend(base / name for name in ("sessions", "archived_sessions", "memories", "history.jsonl",
                                              "session_index.jsonl", "logs", "log", "sqlite", "attachments",
                                              "dictation-history", "transcription-history.jsonl",
                                              "realtime-voice-continuity.json", "generated_images", "visualizations"))
        # SQLite sidecars and future schema versions contain transcript state too.
        try:
            children = list(base.iterdir()) if base.is_dir() else []
        except OSError:
            children = []
        paths.extend(child for child in children if ".sqlite" in child.name)
    for base in {home / ".grok", _path(env.get("GROK_HOME") or home / ".grok")}:
        paths.extend(base / name for name in ("sessions", "debug", "logs", "memtrace", "last-copy.txt",
                                              "active_sessions.json", "campaigns_state.json", "upload_queue",
                                              "long-running-background-tasks"))
    for base in {home / ".qwen", _path(env.get("QWEN_HOME") or home / ".qwen")}:
        paths.extend(base / name for name in ("tmp", "projects", "sessions", "history", "history.jsonl",
                                              "memory", "memories", "debug", "logs", "todos"))
    gemini = home / ".gemini"
    for base, names in (
        (gemini / "antigravity-cli", ("conversations", "conversation_summaries.db", "knowledge",
                                      "implicit", "brain", "log", "cli.log", "cache")),
        (gemini / "antigravity", ("conversations", "knowledge", "implicit", "brain",
                                  "context_state", "html_artifacts")),
    ):
        paths.extend(base / name for name in names)
        paths.extend(base / ("conversation_summaries.db" + suffix) for suffix in ("-wal", "-shm"))
    return tuple(dict.fromkeys(_path(path) for path in paths))


def _within(path, root):
    return path == root or root in path.parents


def _launch_store(scope):
    from engine.project_layout import launch_store
    return launch_store(scope["root"])


def _own_chat_dirs(scope):
    """The chat's own folder: its transcript, output, tmp and media.

    Text-only runs such as compaction have no write grants and need no folder:
    their provider runtime is enough.
    """
    chat_id = str(scope.get("chat_id") or "")
    if not chat_id or not scope.get("write_dirs"):
        return ()
    from engine.project_layout import chat_dir
    folder = chat_dir(scope["root"], chat_id)
    return tuple(dict.fromkeys((folder.absolute(), _path(folder))))


def _attachment_directory_grants(scope):
    """Selected folders with the private stores carved out, without enumeration.

    Returns (folder, excluded stores, writable) for attached folders, typed
    folder paths and read-only home folders named in prose. A broad selection
    (for example ~/Desktop around the project, or the project itself) never
    exposes conversation namespaces, the KB or the codebase: those need the
    host's exact grants. A folder selected inside an authorized chat namespace
    or YAAM-data/.attachments grants its own subtree. Both names of a relocated
    store are excluded.
    """
    selections = ([(value, True) for value in scope.get("attachment_dirs") or ()]
                  + [(value, True) for value in scope.get("external_dirs") or ()]
                  + [(value, False) for value in scope.get("external_read_dirs") or ()])
    if not selections:
        return ()
    from engine.chat_scope import _reference_allowed
    root = _path(scope["root"])
    identities = set(scope.get("read_chat_ids", []))
    stores = tuple(root / name for name in _STORES)
    boundaries = tuple((store, target) for store in stores
                       for target in dict.fromkeys((store, _path(store))))
    grants = {}
    for value, writable in selections:
        directory = Path(value).expanduser().absolute()
        if (_path(directory) != directory
                or not _reference_allowed(directory, root, identities)):
            continue
        excluded = []
        valid = True
        for store, target in boundaries:
            if directory == store == target and store in (root / "kb", root / "codebase"):
                continue
            if _within(target, directory):
                excluded.append(target)
            elif _within(directory, target) and target != store:
                # A relocated store does not establish the identity of its
                # children. Only the host's existing exact grants can do that.
                valid = False
                break
        if valid:
            previous = grants.get(directory)
            grants[directory] = (tuple(dict.fromkeys(excluded)), writable or bool(previous and previous[1]))
    return tuple((directory, excluded, writable) for directory, (excluded, writable) in grants.items())


def _attachment_directory_is_readable(target, scope):
    return any(_within(target, directory) and not any(_within(target, path) for path in excluded)
               for directory, excluded, _writable in _attachment_directory_grants(scope))


def _grant_files(scope):
    """Exact files the user attached or typed (readable and, unless read-only, writable).

    The host stored their resolved paths. A grant replaced by a symlink since
    then is void: it never follows the link to a new target.
    """
    files = []
    for value in list(scope.get("attachment_paths") or ()) + list(scope.get("external_files") or ()):
        try:
            path = Path(value).expanduser().absolute()
            if _path(path) != path:
                continue
        except (OSError, RuntimeError, ValueError):
            continue
        if path not in files:
            files.append(path)
    return files


def path_is_readable(path, scope=None):
    """What YAAM's host tools may read for the chat: previews, publications, read_authorized_file.

    Readable: the chat's own folder and what the user granted (attachments,
    typed paths, + selections, @ tagged chats, approved requests). A
    model-written path is not authorization.
    """
    if scope is None:
        scope = current_scope()
    if scope is None:
        return True
    try:
        target = _path(path)
        # Host reads and CLI hooks share the same ceilings, including private
        # stores inside an approved ancestor and private runtime credentials.
        from engine.file_access import Policy
        from engine.chat_access import load_created
        policy = Policy(scope, load_created(scope["root"], scope["chat_id"])) if scope.get("chat_id") else None
        if policy and (policy.project_store_alias(Path(path).expanduser().absolute(), target)
                       or not policy.can_read(str(target))):
            return False
        from engine.project_layout import chats_dir
        if _within(target, _path(chats_dir(scope["root"]).parent / ".chat-metadata")):
            return False
        from engine.file_access import native_generation_metadata
        from engine.native_archive_access import archived_native_path
        if native_generation_metadata(str(target), str(_path(scope["root"]))) or archived_native_path(str(target), scope):
            return False
        from engine.subagent_scope import forbidden_child_conversation_path
        if forbidden_child_conversation_path(scope, target):
            return False
        from engine.subagent_scope import SNAPSHOT_FILE, archived_child_folders
        from engine.file_access import key
        if ((key(target.name) == SNAPSHOT_FILE and key(target.parent.parent) == key(chats_dir(scope["root"])))
                or any(_within(target, folder) for folder in archived_child_folders(scope))):
            return False
        if _within(target, _path(_launch_store(scope))):
            # Launch snapshots are host metadata, never user attachments.
            return False
        state = _ACTIVE.get()
        private = state["private"] if state else _private_paths()
        if any(_within(target, root) for root in private):
            return False
        if target in {Path(value) for value in scope.get("read_paths", [])} or target in _grant_files(scope):
            return True
        trees = [*_own_chat_dirs(scope), *(Path(value) for value in scope.get("write_dirs", [])),
                 *(Path(value) for value in scope.get("knowledge_base_dirs", []))]
        if any(_within(target, tree) for tree in trees):
            return True
        # A parent owns its direct children's artifacts, including files which
        # appeared after the parent scope was captured. Provider state stays private.
        if policy and (str(target) in policy.child_transcripts or policy._created(str(target)) or
                       any(_within(target, Path(value)) for value in policy.child_artifacts)):
            return True
        if _attachment_directory_is_readable(target, scope):
            return True
        # Paths the user approved when the model asked (request_file_access).
        return any(_within(target, _path(item["path"])) for item in scope.get("approved", [])
                   if isinstance(item, dict) and isinstance(item.get("path"), str))
    except (OSError, ValueError, TypeError, KeyError, RuntimeError):
        return False


is_path_readable = path_is_readable


def _knowledge_grant_is_valid(lexical, root):
    return (root / "kb") in lexical.parents and _path(lexical) == lexical


def _normalize_external_grants(scope, root, private):
    """Keep typed paths the user may grant. A symlink cannot redirect a grant into a store.

    Paths under kb and codebase require a direct selection in the current chat.
    """
    from engine.chat_scope import _reference_allowed
    identities = set(scope.get("read_chat_ids", []))

    def allowed(resolved):
        if any(_within(resolved, path) for path in private) or _within(resolved, _path(_launch_store(scope))):
            return False
        return _reference_allowed(resolved, root, identities)

    files, directories = [], []
    for key, want_dir in (("external_files", False), ("external_dirs", True)):
        for item in scope.get(key, []):
            try:
                resolved = _path(item)
                if resolved != Path(item).expanduser().absolute():
                    continue
            except (OSError, RuntimeError, ValueError):
                continue
            if not allowed(resolved):
                continue
            if resolved.is_dir():
                if resolved not in directories:
                    directories.append(resolved)
            elif resolved.is_file() or (resolved.parent.is_dir() and not resolved.exists()):
                if not want_dir and resolved not in files:
                    files.append(resolved)
    scope["external_files"] = [str(path) for path in files]
    scope["external_dirs"] = [str(path) for path in directories]
    readable = []
    for item in scope.get("external_read_dirs", []):
        try:
            resolved = _path(item)
            if resolved != Path(item).expanduser().absolute():
                continue
        except (OSError, RuntimeError, ValueError):
            continue
        if resolved in directories or not allowed(resolved) or not resolved.is_dir():
            continue
        if resolved not in readable:
            readable.append(resolved)
    scope["external_read_dirs"] = [str(path) for path in readable]


def require_path_readable(path):
    if not path_is_readable(path):
        raise EngineError("This file is outside the current chat's authorized context.")


def _normalized(scope, private):
    """The derived grants of *scope*, checked and in their resolved form."""
    value = copy.deepcopy(scope.get("derived_scope") or scope) if isinstance(scope, dict) else None
    if not isinstance(value, dict) or not value.get("root") or not value.get("chat_id"):
        raise EngineError("The chat confidentiality scope is invalid.")
    value["root"] = str(_path(value["root"]))
    root = Path(value["root"])
    chat_id = str(value["chat_id"])
    if not chat_id or chat_id in (".", "..") or any(char in chat_id for char in ("/", "\\", "\x00")):
        raise EngineError("The chat confidentiality scope is invalid.")
    from engine.project_layout import chat_output_dir, chat_tmp_dir, media_dir
    allowed_dirs = {
        chat_output_dir(root, chat_id),
        chat_tmp_dir(root, chat_id),
        media_dir(root, chat_id),
    }
    # Do not turn a writable-directory symlink into authorization for its target.
    for item in value.get("write_dirs", []):
        lexical = Path(item).expanduser().absolute()
        if lexical not in allowed_dirs or _path(lexical) != lexical:
            raise EngineError("The chat output directory is outside its authorized context.")
    value["write_dirs"] = [str(_path(item)) for item in value.get("write_dirs", [])
                           if _path(item) != media_dir(root, chat_id)]
    # An exact read grant replaced by a symlink after the scope was built would
    # otherwise authorize the link's new target.
    from engine.file_access import _forms
    value["read_paths"] = list(dict.fromkeys(form for item in value.get("read_paths", []) for form in _forms(item)))
    for key in ("knowledge_base_paths", "knowledge_base_dirs"):
        normalized = []
        for item in value.get(key, []):
            lexical = Path(item).expanduser().absolute()
            if _within(lexical, root / "codebase"):
                # Older child snapshots can still contain code-tree picker selections.
                continue
            if not _knowledge_grant_is_valid(lexical, root):
                raise EngineError("The knowledge-base selection is outside its authorized context.")
            normalized.append(str(lexical))
        value[key] = normalized
    _normalize_external_grants(value, root, private)
    return value


@contextmanager
def chat_isolation(scope):
    if scope is None:
        yield
        return
    private = _private_paths()
    value = _normalized(scope, private)
    from engine.chat_access import effective_scope
    value = effective_scope(value)
    from engine.native_runtime_delete import cleanup_deferred, retry as retry_native_deletion
    pending = retry_native_deletion(value, skip_active=True)
    if any(not cleanup_deferred(entry) for entry in pending):
        raise EngineError('Native archive deletion is incomplete; retry after the previous runtime releases its files.')
    state = {"scope": value, "private": private, "temp": None, "env": None,
             "launch_temp": None, "launch_read_paths": [], "access_file": None,
             "access_stamp": _access_stamp(value)}
    token = _ACTIVE.set(state)
    from engine.native_runtime_lease import lease as native_runtime_lease
    try:
        with native_runtime_lease(value):
            from engine.chat_scope import validate_live_history
            validate_live_history(value)
            for directory in value["write_dirs"]:
                Path(directory).mkdir(parents=True, exist_ok=True)
            if value["write_dirs"]:
                from engine.project_layout import media_dir
                cache = media_dir(value["root"], value["chat_id"])
                if cache.resolve() != cache:
                    raise EngineError("Unsafe chat media directory.")
                cache.mkdir(exist_ok=True)
            yield
    finally:
        _ACTIVE.reset(token)
        try:
            if state["temp"] is not None:
                state["temp"].cleanup()
        finally:
            if state["launch_temp"] is not None:
                state["launch_temp"].cleanup()
            # Provider processes have released their files and per-turn homes
            # are gone. Finish deferred selective cleanup in retained homes.
            retry_native_deletion(value, skip_active=True)


def provider_launch_file(content, suffix, *, readable=False):
    """Keep launch payloads out of argv/env and outside the chat's folders.

    The parent directory is the project's launch store, which the model may
    neither read nor write. Each launch keeps its own snapshot until the owning
    isolation context closes, including concurrent/live provider runs.
    """
    state = _ACTIVE.get()
    if state is None:
        raise EngineError("Provider launch files require a chat confidentiality scope.")
    if state["launch_temp"] is None:
        parent = _launch_store(state["scope"])
        parent.mkdir(parents=True, exist_ok=True)
        from engine.project_layout import launch_prefix
        state["launch_temp"] = tempfile.TemporaryDirectory(prefix=launch_prefix(state["scope"]["chat_id"]), dir=parent)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", suffix=suffix,
                                     dir=state["launch_temp"].name, delete=False) as handle:
        handle.write(content)
        path = Path(handle.name).resolve()
    if readable:
        state["launch_read_paths"].append(str(path))
    return path


def _write_scope_file(path, scope):
    partial = Path(str(path) + ".partial")
    partial.write_text(json.dumps(scope, ensure_ascii=False), encoding="utf-8")
    os.chmod(partial, 0o600)
    partial.replace(path)


def access_scope_file():
    """The launch file with the chat's scope that the file-access hook reads, kept current."""
    state = _ACTIVE.get()
    if state is None:
        return None
    if state.get("access_file") is None:
        state["access_file"] = provider_launch_file(json.dumps(_hook_scope(state), ensure_ascii=False), ".json",
                                                    readable=True)
        os.chmod(state["access_file"], 0o600)
    return state["access_file"]


def _hook_scope(state):
    value = copy.deepcopy(state["scope"])
    if state.get("native_tool_schema_reads"):
        value["native_tool_schema_reads"] = copy.deepcopy(state["native_tool_schema_reads"])
    if state.get("mcp_routing"):
        value["native_mcp_routing"] = copy.deepcopy(state["mcp_routing"])
    if state.get("native_parent_agent_id"):
        value["native_parent_agent_id"] = state["native_parent_agent_id"]
    return value


def bind_native_tool_schemas(schemas):
    """Publish infrastructure reads only from the host's native MCP readiness."""
    state = _ACTIVE.get()
    if state is None:
        return
    state["native_tool_schema_reads"] = copy.deepcopy(schemas)
    if state.get("access_file"):
        _write_scope_file(state["access_file"], _hook_scope(state))


def bind_native_parent_identity(identity):
    """Bind the parent's native init identity once, never from tool arguments."""
    state = _ACTIVE.get()
    if state is None:
        return
    if not isinstance(identity, str) or not identity or len(identity) > 200:
        raise EngineError("The provider did not supply a valid native parent identity.")
    previous = state.get("native_parent_agent_id")
    if previous and previous != identity:
        raise EngineError("A provider launch cannot change its native parent identity.")
    state["native_parent_agent_id"] = identity
    if state.get("access_file"):
        _write_scope_file(state["access_file"], _hook_scope(state))


def replace_native_parent_identity(expected, identity):
    """Advance a binding only after a trusted native context-reset receipt.

    This is a host controller operation; tool arguments and normal stream
    events must continue using the one-time binding above.
    """
    state = _ACTIVE.get()
    if state is None:
        return
    if not expected or state.get("native_parent_agent_id") != expected:
        raise EngineError("The native parent identity changed during the context operation.")
    if not isinstance(identity, str) or not identity or len(identity) > 200 or identity == expected:
        raise EngineError("The provider did not supply a new native parent identity.")
    state["native_parent_agent_id"] = identity
    if state.get("access_file"):
        _write_scope_file(state["access_file"], _hook_scope(state))


@contextmanager
def hook_mcp_routing(config):
    """Private hook metadata; never export the minting key to an MCP process."""
    state = _ACTIVE.get()
    if state is None:
        raise EngineError("Native MCP routing requires a conversation scope.")
    previous = state.get("mcp_routing")
    state["mcp_routing"] = copy.deepcopy(config)
    if state.get("access_file"):
        _write_scope_file(state["access_file"], _hook_scope(state))
    try:
        yield
    finally:
        state["mcp_routing"] = previous
        if state.get("access_file"):
            _write_scope_file(state["access_file"], _hook_scope(state))


def _claude_code_tmpdir(state):
    """A folder of the chat's runtime instead of the shared /tmp/claude-<uid> root."""
    return _runtime_tmpdir(state, "claude-tmp")


def _runtime_tmpdir(state, name):
    """A private folder of the launch runtime.

    A caller-supplied path is ignored so a launch cannot point a CLI at /tmp.
    """
    runtime = state.get("session_directory") or (None if state.get("temp") is None else state["temp"].name)
    if not runtime:
        return None
    base = _path(runtime)
    path = base / name
    if path.is_symlink():
        return None
    try:
        path.mkdir(mode=0o700, exist_ok=True)
        if path.is_symlink() or not path.is_dir():
            return None
        os.chmod(path, 0o700)
        resolved = path.resolve()
    except OSError:
        return None
    if not _within(resolved, base):
        return None
    return str(resolved)


def _chat_tmpdir(state):
    """Where scripts' temporary files go: the chat's tmp, or the launch runtime.

    The model's working files belong in the chat's tmp folder: TMPDIR and
    zsh's TMPPREFIX point there. Text-only compaction has no chat folders:
    its runtime is used.
    """
    scope = state["scope"]
    from engine.project_layout import chat_tmp_dir
    if scope is None:
        return str(Path(state["temp"].name).resolve())
    folder = _path(chat_tmp_dir(scope["root"], scope["chat_id"]))
    if str(folder) in scope.get("write_dirs", []):
        return str(folder)
    runtime = state.get("session_directory") or (None if state.get("temp") is None else state["temp"].name)
    return str(_path(runtime)) if runtime else None


def _with_claude_tmpdir(state, env):
    directory = _claude_code_tmpdir(state)
    if directory:
        env["CLAUDE_CODE_TMPDIR"] = directory
    else:
        env.pop("CLAUDE_CODE_TMPDIR", None)
    temporary = _chat_tmpdir(state)
    if temporary:
        # zsh ignores TMPDIR: its heredocs use TMPPREFIX, by default /tmp/zsh.
        env["TMPDIR"], env["TMPPREFIX"] = temporary, os.path.join(temporary, "zsh")
    return env


def _with_codex_command_tmpdir(state, argv, env):
    """Give Codex's commands the chat's TMPDIR, and Codex a folder of its own.

    Codex creates no helper commands (apply_patch...) when CODEX_HOME is
    inside TMPDIR, as it is inside the chat's tmp folder. The shell
    environment policy restores the chat's values for the commands; Codex
    applies it only when it follows the subcommand.
    """
    if len(argv) < 2 or Path(str(argv[0])).name != "codex" or argv[1] not in ("exec", "e", "app-server"):
        return argv
    temporary, home = env.get("TMPDIR"), env.get("CODEX_HOME")
    if not temporary or not home or not _within(_path(home), _path(temporary)):
        return argv
    own = _runtime_tmpdir(state, "codex-tmp")
    if not own:
        return argv
    flags = []
    for name in ("TMPDIR", "TMPPREFIX"):
        if env.get(name):
            flags.extend(["-c", f"shell_environment_policy.set.{name}={json.dumps(env[name])}"])
    env["TMPDIR"] = own
    return [argv[0], argv[1], *flags, *argv[2:]]


def _private_copy(source, destination):
    shutil.copyfile(source, destination)
    os.chmod(destination, 0o600)


def provider_runtime_env(extra_env=None):
    """Use fresh Codex state and disable Claude's automatic shared memory."""
    env = dict(extra_env or {})
    state = _ACTIVE.get() or _STANDALONE.get()
    if state is None:
        return env
    if state.get("session_env") is not None:
        env.update(state["session_env"])
        return _with_claude_tmpdir(state, env)
    if state["env"] is None:
        scope = state["scope"]
        from engine.project_layout import chat_tmp_dir
        from engine.provider_sessions import GENERATION_ENV, session_generation
        parent = os.environ.get("YAAM_CHAT_TEMP_DIR")
        generation = ""
        if scope:
            parent = _path(chat_tmp_dir(scope["root"], scope["chat_id"]))
            parent.mkdir(parents=True, exist_ok=True)
            generation = scope.get("provider_session_generation", session_generation(parent))
        state["temp"] = tempfile.TemporaryDirectory(prefix="provider-", dir=parent)
        runtime = Path(state["temp"].name)
        # Copies stay private, also in the sessions saved from here.
        codex = runtime / "codex"
        codex.mkdir(mode=0o700)
        source = _path(env.get("CODEX_HOME") or os.environ.get("CODEX_HOME") or Path.home() / ".codex")
        for name in _CODEX_SAFE:
            path = source / name
            if not path.is_file():
                continue
            if name == "auth.json":
                # The user's own login, never a copy: Codex re-reads it before a
                # renewal and writes the renewal through this link. A renewal
                # replaces the single-use refresh token, so a copy renewed here,
                # or renewed elsewhere, leaves one of the two unable to renew.
                (codex / name).symlink_to(path.resolve())
                continue
            if name == "config.toml":
                # The user's own MCP servers do not enter a chat; YAAM adds its
                # system servers and the knowledge-base selections at launch.
                from engine.mcp_inject import without_mcp_servers
                try:
                    (codex / name).write_text(without_mcp_servers(path.read_text(encoding="utf-8")), encoding="utf-8")
                    os.chmod(codex / name, 0o600)
                    continue
                except (OSError, UnicodeDecodeError):
                    pass
            _private_copy(path, codex / name)
        for name in _CODEX_ASSETS:
            path = source / name
            if path.exists():
                (codex / name).symlink_to(path, target_is_directory=path.is_dir())
        grok = runtime / "grok"
        grok.mkdir(mode=0o700)
        grok_source = _path(os.environ.get("GROK_HOME") or Path.home() / ".grok")
        for name in ("auth.json", "config.toml", "models_cache.json", "settings_cache.json", "version.json"):
            path = grok_source / name
            if path.is_file():
                _private_copy(path, grok / name)
        for name in ("bin", "bundled", "docs", "hooks", "installed-plugins", "marketplace-cache", "sandbox.toml",
                     "skills", "vendor"):
            path = grok_source / name
            if path.exists():
                (grok / name).symlink_to(path, target_is_directory=path.is_dir())
        state["grok_home"] = str(grok)
        claude = runtime / "claude"
        claude.mkdir(mode=0o700)
        claude_source = _path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
        # Never the login itself: Claude reads it from the user's store (below).
        path = claude_source / "settings.json"
        if path.is_file():
            _private_copy(path, claude / "settings.json")
        for name in ("skills", "commands", "plugins", "agents"):
            path = claude_source / name
            if path.exists():
                (claude / name).symlink_to(path, target_is_directory=path.is_dir())
        state["env"] = {"CODEX_HOME": str(codex), "CODEX_SQLITE_HOME": str(codex),
                        "CLAUDE_CONFIG_DIR": str(claude), "GROK_MEMORY": "0",
                        **{f"GROK_{vendor}_SESSIONS_ENABLED": "0" for vendor in ("CODEX", "CLAUDE", "CURSOR")},
                        GENERATION_ENV: generation,
                        "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
                        "CLAUDE_SECURESTORAGE_CONFIG_DIR": claude_secure_store()}
    env.update(state["env"])
    # llm_mcp may supply a fresh home containing this turn's MCP configuration.
    # Preserve that home; a global inherited home must never be reused.
    if not env.get("GROK_HOME") or env.get("GROK_HOME") == os.environ.get("GROK_HOME"):
        env["GROK_HOME"] = state["grok_home"]
    if "GROK_AUTH_PATH" not in env:
        # The copied auth.json is read-only material: renewals go to the shared file.
        from engine.grok_auth import credential_env
        env.update(credential_env())
    return _with_claude_tmpdir(state, env)


def claude_secure_store(env=None):
    """The folder after which Claude names the user's login store, "" for the default ~/.claude.

    Claude keeps its login in the Keychain (a .credentials.json file on other
    systems) under a name derived from this folder. Every Claude process must
    share the user's own store: a renewal replaces the single-use refresh token,
    so a chat renewing from a private copy, or a copy renewed by another
    process, can no longer renew. A folder inside a YAAM chat's runtime (YAAM
    running inside a chat) is never the user's store.
    """
    env = os.environ if env is None else env
    for name in ("CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CONFIG_DIR"):
        value = env.get(name)
        if value is None:
            continue
        folder = Path(value)
        if value and folder.name == "claude" and folder.parent.name.startswith("provider-"):
            return ""
        return value
    return ""


def provider_runtime_directory():
    """Return the host-owned writable runtime of the current provider launch.

    Text-only compaction has no conversation write grants. Provider-specific
    configuration must therefore live under this existing sandbox exception,
    not in a sibling temporary directory. Never derive this grant from a CLI
    environment variable or a caller-supplied filesystem path.
    """
    state = _ACTIVE.get() or _STANDALONE.get()
    if state is None:
        return None
    provider_runtime_env()
    directory = state.get("session_directory")
    return Path(directory or state["temp"].name)


@contextmanager
def provider_session_environment(env, directory):
    """Bind a host-validated saved home for a native command only."""
    state = _ACTIVE.get()
    if state is None:
        raise EngineError("No native provider session is available for this chat.")
    previous = state.get("session_env"), state.get("session_directory")
    state["session_env"], state["session_directory"] = dict(env), str(directory)
    try:
        yield
    finally:
        state["session_env"], state["session_directory"] = previous


def _with_user_git_config(env):
    """A provider with a private HOME (Antigravity) still runs git with the user's configuration."""
    home = env.get("HOME")
    if not home or env.get("GIT_CONFIG_GLOBAL"):
        return env
    try:
        if _path(home) == _path(Path.home()):
            return env
    except (OSError, RuntimeError, ValueError):
        return env
    config = git_config.global_config()
    if config is not None:
        env["GIT_CONFIG_GLOBAL"] = str(config)
    return env


def isolation_state():
    """The current chat's isolation state, for host threads serving its CLI."""
    return _ACTIVE.get()


def prepare_provider_launch(argv, env):
    """A chat launch's environment: private CLI homes, the chat's TMPDIR, the user's git identity.

    The command itself is unchanged: the CLI starts with the permission mode
    the user selected and its own sandbox, if that mode has one.
    """
    state = _ACTIVE.get() or _STANDALONE.get()
    if state is None:
        return list(argv), dict(env)
    result_env = _with_user_git_config(provider_runtime_env(env))
    argv = _with_codex_command_tmpdir(state, list(argv), result_env)
    return argv, result_env
