"""Retain only the latest native session created inside this chat's boundary.

Normal messages still start fresh provider sessions. A native /compact command
may reopen that exact last session, never a CLI's global or most recent history.
"""
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

from engine.errors import EngineError

MISSING = "No native provider session is available for this chat."
MISMATCH = "The native provider session does not match this chat or model."
_ENV = {"openai": "CODEX_HOME", "claude": "CLAUDE_CONFIG_DIR", "grok": "GROK_HOME"}
GENERATION_ENV = "YAAM_PROVIDER_SESSION_GENERATION"


def session_generation(parent):
    """Read only this chat's cache generation, never its provider transcript."""
    path = Path(parent) / "provider-session-generation"
    if path.is_symlink():
        raise EngineError(MISMATCH)
    try:
        with path.open("r", encoding="utf-8") as source:
            value = source.read(201).strip()
    except FileNotFoundError:
        return ""
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", value):
        raise EngineError(MISMATCH)
    return value


def invalidate(directory, id, generation):
    from engine.chat_records import location
    parent = location(directory, id).parent
    if parent.parent.name != "chats":
        return
    if not isinstance(generation, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", generation):
        raise ValueError("Unsafe provider cache directory.")
    scratch = parent / "tmp"
    if scratch.is_symlink():
        raise ValueError("Unsafe provider cache directory.")
    scratch.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="ascii", dir=scratch, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            handle.write(generation)
            handle.close()
            temporary.replace(scratch / "provider-session-generation")
        finally:
            temporary.unlink(missing_ok=True)
    metadata = scratch / "provider-session.json"
    if not metadata.is_symlink() and metadata.is_dir():
        shutil.rmtree(metadata)
    else:
        metadata.unlink(missing_ok=True)


def _parent():
    from engine.chat_isolation import current_scope
    scope = current_scope()
    if scope is None:
        return None, None
    from engine.project_layout import chat_tmp_dir
    parent = chat_tmp_dir(scope["root"], scope["chat_id"])
    if parent.resolve() != parent:
        raise EngineError(MISMATCH)
    return parent, scope


def _saved_directory(parent, name):
    if not isinstance(name, str) or not re.fullmatch(r"native-provider-[A-Za-z0-9_-]+", name):
        raise EngineError(MISMATCH)
    path = parent / name
    if path.resolve() != path or not path.is_dir():
        raise EngineError(MISSING)
    return path


def save_provider_session(provider, model, session_id, extra_env=None):
    """Snapshot the just-finished isolated home before its per-turn cleanup."""
    from engine.chat_isolation import provider_runtime_env
    parent, scope = _parent()
    if parent is None or provider not in _ENV or not session_id:
        return None
    if not isinstance(session_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", session_id):
        return None
    env = provider_runtime_env(extra_env)
    generation = env.get(GENERATION_ENV, "")
    # An archive deletion invalidates any older live provider home too. Its
    # eventual completion must not repopulate the removed native cache.
    if session_generation(parent) != generation:
        return None
    source = Path(env[_ENV[provider]]).resolve()
    # A retained home must originate from this chat, never the global CLI store.
    if parent not in source.parents or not source.is_dir():
        raise EngineError(MISMATCH)
    parent.mkdir(parents=True, exist_ok=True)
    destination = Path(tempfile.mkdtemp(prefix="native-provider-", dir=parent))
    metadata_path = parent / "provider-session.json"
    previous = None
    try:
        if metadata_path.is_file() and not metadata_path.is_symlink():
            try:
                previous = json.loads(metadata_path.read_text(encoding="utf-8")).get("directory")
            except (ValueError, OSError, AttributeError):
                pass
        shutil.copytree(source, destination, dirs_exist_ok=True, symlinks=True,
                        # A saved session never keeps a copy of the login.
                        ignore=shutil.ignore_patterns(".credentials.json"))
        # MCP endpoints are per-turn processes. Reopening a session for a
        # provider command must not reconnect dead YAAM capability endpoints.
        if provider == "grok":
            config = destination / "config.toml"
            if config.is_file() and not config.is_symlink():
                text = config.read_text(encoding="utf-8")
                text = re.sub(r"\n# --- YAAM MCP ---\n.*?# --- END YAAM MCP ---\n", "\n", text, flags=re.S)
                config.write_text(text, encoding="utf-8")
        public = {"provider": provider, "model": str(model or ""), "sessionId": session_id}
        record = {**public, "chatId": scope["chat_id"], "root": scope["root"],
                  "directory": destination.name, "generation": generation}
        handle, name = tempfile.mkstemp(prefix="provider-session-", suffix=".json", dir=parent)
        try:
            with os.fdopen(handle, "w", encoding="utf-8") as output:
                json.dump(record, output)
            if session_generation(parent) != generation:
                shutil.rmtree(destination, ignore_errors=True)
                return None
            os.replace(name, metadata_path)
        finally:
            Path(name).unlink(missing_ok=True)
    except BaseException:
        shutil.rmtree(destination, ignore_errors=True)
        raise
    # Deletion can interleave with the atomic metadata replacement. Check
    # again after publication and discard only this attempt's own snapshot.
    if session_generation(parent) != generation:
        try:
            record = json.loads(metadata_path.read_text(encoding="utf-8"))
            if isinstance(record, dict) and record.get("directory") == destination.name:
                metadata_path.unlink(missing_ok=True)
        except (OSError, ValueError):
            pass
        shutil.rmtree(destination, ignore_errors=True)
        return None
    if previous and previous != destination.name:
        try:
            shutil.rmtree(_saved_directory(parent, previous))
        except (EngineError, OSError):
            pass
    return public


def load_provider_session(provider, model, expected):
    """Validate exact metadata before allowing any native resume operation."""
    parent, scope = _parent()
    if parent is None or not isinstance(expected, dict):
        raise EngineError(MISSING)
    path = parent / "provider-session.json"
    if not path.is_file() or path.is_symlink():
        raise EngineError(MISSING)
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise EngineError(MISSING) from exc
    wanted = {"provider": provider, "model": str(model or ""), "sessionId": expected.get("sessionId")}
    if (not isinstance(record, dict) or provider not in _ENV or not wanted["sessionId"]
            or any(record.get(key) != value or expected.get(key) != value for key, value in wanted.items())
            or record.get("root") != scope["root"] or record.get("chatId") != scope["chat_id"]
            or record.get("generation", "") != session_generation(parent)):
        raise EngineError(MISMATCH)
    directory = _saved_directory(parent, record.get("directory"))
    from engine.chat_isolation import claude_secure_store
    # The user's own login store, never a copy (engine.chat_isolation.claude_secure_store).
    env = {_ENV[provider]: str(directory), "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
           "CLAUDE_SECURESTORAGE_CONFIG_DIR": claude_secure_store()}
    if provider == "grok":
        # A resumed session renews the shared credential too, never its saved copy.
        from engine.grok_auth import credential_env
        env.update(credential_env())
    return wanted, directory, env


def invalidate_provider_session():
    """A new ordinary request makes every older UI session reference stale."""
    parent, _ = _parent()
    if parent is None:
        return
    path = parent / "provider-session.json"
    previous = None
    if path.is_file() and not path.is_symlink():
        try:
            previous = json.loads(path.read_text(encoding="utf-8")).get("directory")
        except (OSError, ValueError, AttributeError):
            pass
    path.unlink(missing_ok=True)
    if previous:
        try:
            shutil.rmtree(_saved_directory(parent, previous))
        except (EngineError, OSError):
            pass


def try_save_provider_session(provider, model, session_id, extra_env=None):
    """Retention failure must not discard an otherwise valid model answer."""
    try:
        return save_provider_session(provider, model, session_id, extra_env)
    except (EngineError, OSError):
        return None
