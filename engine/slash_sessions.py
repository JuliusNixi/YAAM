"""Read the exact retained native session without starting a new chat turn.

The renderer's public provider/model/session triple is only a comparison key.
The host resolves the directory from its own metadata and never discovers a
global/latest session or follows a directory supplied in the request.
"""
from contextlib import contextmanager, nullcontext, redirect_stdout
import io
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import uuid
import zlib

from engine.errors import EngineError
from engine.provider_sessions import load_provider_session, MISMATCH
from engine.chat_isolation import provider_session_environment


_VALUED_OPTIONS = {"--debug-file", "--leader-socket", "--output", "-o", "--limit", "-n"}


def _positionals(args):
    indices, index = [], 0
    while index < len(args):
        arg = args[index]
        if arg == "--":
            indices.extend(range(index + 1, len(args)))
            break
        if arg in _VALUED_OPTIONS:
            index += 2
            continue
        if not arg.startswith("-") or arg == "-":
            indices.append(index)
        index += 1
    return indices


def _uses_session(provider, invocation):
    name, args = invocation.get("name"), invocation.get("args") or []
    if any(arg in ("--help", "-h") for arg in args):
        return False
    if provider == "grok":
        return name in ("usage", "export", "trace") or (
            name == "sessions" and (not args or args[0] in ("list", "search")))
    if provider == "claude":
        return name in ("agents", "logs")
    return provider == "openai" and name == "agents"


def _public_session(provider, model, expected, *, strict=False):
    if not isinstance(expected, dict):
        return None
    try:
        return load_provider_session(provider, model, expected)
    except (EngineError, OSError):
        if strict:
            raise
        return None


def retained_provider_metadata(provider, model, expected):
    """Keep a valid reference even when command parsing/validation fails."""
    loaded = _public_session(provider, model, expected)
    return loaded[0] if loaded else None


def _source(name, args):
    return "/" + shlex.join([name, *args])


@contextmanager
def retained_slash_session(provider, model, invocation, expected):
    """Bind a validated snapshot only for read operations and retain metadata.

    The state is checked again on exit: deletion or replacement during a
    command must not republish the former session into the renderer.
    """
    invocation = {**invocation, "args": list(invocation.get("args") or [])}
    use_snapshot = _uses_session(provider, invocation)
    loaded = _public_session(provider, model, expected, strict=use_snapshot)
    state = {"provider": provider, "invocation": invocation,
             "source": invocation.get("raw") or _source(invocation["name"], invocation["args"]),
             "providerSession": loaded[0] if loaded else None, "usesSnapshot": False}
    binding = nullcontext()
    if loaded and use_snapshot:
        public, directory, env = loaded
        args = invocation["args"]
        if (provider == "grok" and invocation["name"] in ("usage", "export", "trace")) or (
                provider == "claude" and invocation["name"] == "logs"):
            positions = _positionals(args)
            if positions and args[positions[0]] != public["sessionId"]:
                raise EngineError(MISMATCH)
            if not positions:
                args.insert(0, public["sessionId"])
        state["source"] = _source(invocation["name"], args)
        state["usesSnapshot"] = True
        binding = provider_session_environment(env, directory)
    try:
        with binding:
            yield state
    finally:
        current = _public_session(provider, model, expected)
        state["providerSession"] = current[0] if current else None


def _result(output, code=0, stderr=""):
    return {"code": code, "stdout": output, "output": output, "stderr": stderr, "slash": True,
            **({"detail": stderr or output} if code else {})}


def _export(state, execute):
    from engine.slash_context import _inside_output, _scope, _write_output
    args = list(state["invocation"]["args"])
    positions = _positionals(args)
    # Native default is stdout. Clipboard and malformed invocations retain
    # their native semantics/validation rather than being silently rewritten.
    if len(positions) != 2 or any(arg in ("--clipboard", "-c") for arg in args):
        return execute(state["source"])
    scope, output_root = _scope()
    target = _inside_output(args[positions[1]], output_root)
    del args[positions[1]]
    # Ask the native CLI to serialize to stdout, then write through anchored
    # descriptors; never validate a filename and let the CLI reopen it later.
    with redirect_stdout(io.StringIO()):
        result = execute(_source("export", args))
    if result.get("code") != 0:
        return result
    if not _public_session(state["provider"], state["providerSession"]["model"], state["providerSession"]):
        raise EngineError(MISMATCH)
    content = result.get("stdout") or result.get("output") or ""
    if not isinstance(content, str) or not content:
        raise EngineError("The native provider returned an empty export.")
    _write_output(output_root, target, content, scope["root"])
    return _result("Exported conversation to: " + str(target))


def _trace_target(args, output_root, identity):
    from engine.slash_context import _inside_output
    forwarded, destination, index = [], None, 0
    while index < len(args):
        arg = args[index]
        if arg in ("--output", "-o"):
            if index + 1 >= len(args):
                raise EngineError("Missing required arguments: --output.")
            if destination is not None:
                raise EngineError("The trace output path was specified more than once.")
            destination = args[index + 1]
            index += 2
            continue
        if arg.startswith("--output="):
            if destination is not None:
                raise EngineError("The trace output path was specified more than once.")
            destination = arg.split("=", 1)[1]
            index += 1
            continue
        forwarded.append(arg)
        index += 1
    target = _inside_output(destination, output_root) if destination else (
        output_root / ("grok-trace-" + identity + "-" + uuid.uuid4().hex + ".tar.gz"))
    if "--local" not in forwarded:
        forwarded.append("--local")
    if "--json" not in forwarded:
        forwarded.append("--json")
    forwarded.extend(["--output", "/dev/stdout"])
    return target, forwarded


def _capture_trace(argv, cwd, timeout_ms, scope):
    """Return an anonymous file containing native gzip stdout and metadata.

    Passing an already open descriptor as stdout avoids a mutable destination
    path. Runtime registration keeps Stop and process-group cleanup identical
    to the ordinary text runner.
    """
    from engine.chat_isolation import prepare_provider_launch
    from engine.providers import cli_env
    from engine import runtime
    from engine.slash_context import _directory_fd
    with _directory_fd(Path(scope["root"]), Path(scope["temp_dir"]), create=True) as directory:
        name = "native-trace-" + uuid.uuid4().hex
        fd = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                     0o600, dir_fd=directory)
        os.unlink(name, dir_fd=directory)
    stream = os.fdopen(fd, "w+b")
    proc = None
    try:
        if runtime.is_halted():
            return stream, -signal.SIGTERM, ""
        argv, env = prepare_provider_launch(argv, cli_env())
        proc = subprocess.Popen(argv, cwd=str(cwd), env=env, stdin=subprocess.DEVNULL,
                                stdout=stream, stderr=subprocess.PIPE,
                                **({"start_new_session": True} if os.name == "posix" else {}))
        runtime.register_proc(proc)
        try:
            _, stderr = proc.communicate(timeout=max(1, timeout_ms or 30000) / 1000)
        except subprocess.TimeoutExpired as exc:
            runtime.kill_process(proc)
            proc.communicate()
            raise EngineError("Execution timed out.") from exc
        stream.seek(0)
        return stream, proc.returncode, (stderr or b"").decode("utf-8", errors="replace")
    except BaseException:
        stream.close()
        raise
    finally:
        if proc is not None:
            runtime.unregister_proc(proc)


def _trace_size(stream, identity):
    decoder = zlib.decompressobj(31)
    consumed, suffix = 0, b""
    while not decoder.eof:
        block = stream.read(65536)
        if not block:
            raise EngineError("The native trace archive is incomplete.")
        consumed += len(block)
        pending = block
        while pending and not decoder.eof:
            decoder.decompress(pending, 1024 * 1024)
            pending = decoder.unconsumed_tail
        if decoder.eof:
            suffix = decoder.unused_data
            consumed -= len(suffix)
    suffix += stream.read(16385)
    if len(suffix) > 16384:
        raise EngineError("The native trace response is invalid.")
    metadata = json.loads(suffix.decode("utf-8").strip())
    if not isinstance(metadata, dict) or metadata.get("status") != "exported" or metadata.get("session_id") != identity:
        raise EngineError("The native trace response does not match this session.")
    stream.seek(0)
    return consumed


def _trace(state, cwd, timeout_ms):
    from engine.slash_context import _directory_fd, _scope
    from engine.providers import resolve_binary
    scope, output_root = _scope()
    identity = state["providerSession"]["sessionId"]
    target, args = _trace_target(list(state["invocation"]["args"]), output_root, identity)
    binary = resolve_binary("grok")
    if not binary:
        raise EngineError("The grok CLI was not found.")
    stream, code, stderr = _capture_trace([binary, "trace", *args], cwd, timeout_ms, scope)
    with stream:
        if code != 0:
            return _result("", code, stderr)
        try:
            size = _trace_size(stream, identity)
        except (zlib.error, UnicodeError, ValueError) as exc:
            raise EngineError("The native trace archive is invalid.") from exc
        if not _public_session(state["provider"], state["providerSession"]["model"], state["providerSession"]):
            raise EngineError(MISMATCH)
        with _directory_fd(Path(scope["root"]), output_root, create=True) as root_fd:
            with _directory_fd(output_root, target.parent, create=True, root_fd=root_fd) as directory:
                fd = os.open(target.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                             0o600, dir_fd=directory)
                try:
                    with os.fdopen(fd, "wb") as output:
                        while size:
                            block = stream.read(min(size, 65536))
                            if not block:
                                raise EngineError("The native trace archive is incomplete.")
                            output.write(block)
                            size -= len(block)
                except BaseException:
                    os.unlink(target.name, dir_fd=directory)
                    raise
    return _result("Exported trace locally to: " + str(target))


def execute_retained_slash(state, execute, cwd, timeout_ms=30000):
    """Run the ordinary dispatcher, intercepting only native file exports."""
    if state.get("usesSnapshot") and state.get("provider") == "grok":
        name = state["invocation"]["name"]
        if name == "export":
            return _export(state, execute)
        if name == "trace":
            return _trace(state, cwd, timeout_ms)
    return execute(state["source"])
