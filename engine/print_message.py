"""Print windows: blocking MCP/default and workflow-only asynchronous startup."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time

from engine import runtime
from engine.paths import ENGINE_ROOT, engine_python

_ASYNC_STARTUP_TIMEOUT = 20.0
_STATUS_LIMIT = 16384


def _cancelled():
    return {"ok": True, "acknowledged": False, "cancelled": True}


def print_message_dialog(message, project_root=None):
    if not isinstance(message, str):
        return {"ok": False, "acknowledged": False, "error": "The message must be text."}
    if runtime.is_cancelled():
        return _cancelled()
    process = None
    try:
        # Keep the caller's process group: stopping the provider also closes
        # Print windows opened by its MCP server. Never detach the GUI.
        process = subprocess.Popen(
            [engine_python(), "-m", "engine.print_dialog"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", cwd=str(ENGINE_ROOT),
        )
        runtime.register_proc(process)
        from engine.transcript import parse_payload
        parsed = parse_payload({"text": message})
        payload = json.dumps({"message": message, "chunks": parsed["chunks"],
                              "project_root": str(project_root or os.environ.get("YAAM_CHAT_PROJECT_ROOT") or Path.cwd())})
        while True:
            if runtime.is_cancelled():
                runtime.kill_process(process)
                process.communicate()
                return _cancelled()
            try:
                stdout, stderr = process.communicate(input=payload, timeout=0.1)
                break
            except subprocess.TimeoutExpired:
                # communicate retains pending input across retries, including
                # large messages that do not fit in the OS pipe buffer.
                payload = None
        if runtime.is_cancelled():
            return _cancelled()
        lines = (stdout or "").strip().splitlines()
        try:
            result = json.loads(lines[-1]) if lines else None
        except (ValueError, TypeError):
            result = None
        if isinstance(result, dict) and result.get("ok") is True and isinstance(result.get("acknowledged"), bool) and process.returncode == 0:
            return {"ok": True, "acknowledged": True} if result["acknowledged"] else _cancelled()
        error = result.get("error") if isinstance(result, dict) else None
        return {"ok": False, "acknowledged": False,
                "error": error if isinstance(error, str) and error else (stderr or "").strip() or "The message window returned invalid data."}
    except (OSError, ValueError) as error:
        return {"ok": False, "acknowledged": False, "error": "Could not open the message window: " + str(error)}
    finally:
        if process is not None:
            try:
                if process.poll() is None:
                    runtime.kill_process(process)
                    process.communicate()
            except (OSError, ValueError):
                pass
            finally:
                runtime.unregister_proc(process)


def _reap_window(process):
    try:
        process.wait()
    finally:
        runtime.unregister_proc(process)


def print_message_dialog_async(message, project_root=None):
    """Return only once the GUI is usable, without waiting for OK or close.

    The child never inherits a CLI pipe. A private, bounded file handshake
    replaces stdio, and a daemon reaper keeps embedded callers free of zombies
    without keeping a command-line interpreter alive after its workflow ends.
    """
    if not isinstance(message, str):
        return {"ok": False, "acknowledged": False, "error": "The message must be text."}
    if runtime.is_cancelled():
        return _cancelled()
    process = None
    launched = False
    try:
        with tempfile.TemporaryDirectory(prefix="YAAM-print-") as folder:
            session = Path(folder)
            payload = session / "payload.json"
            with payload.open("x", encoding="utf-8") as handle:
                payload.chmod(0o600)
                from engine.transcript import parse_payload
                parsed = parse_payload({"text": message})
                json.dump({"message": message, "chunks": parsed["chunks"],
                           "project_root": str(project_root or os.environ.get("YAAM_CHAT_PROJECT_ROOT") or Path.cwd())}, handle)
            process = subprocess.Popen(
                [engine_python(), "-m", "engine.print_dialog", "--async-session", str(session)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                close_fds=True, cwd=str(ENGINE_ROOT),
            )
            runtime.register_proc(process)
            deadline = time.monotonic() + _ASYNC_STARTUP_TIMEOUT
            status_path = session / "status.json"
            while True:
                if runtime.is_cancelled():
                    return _cancelled()
                try:
                    with status_path.open("r", encoding="utf-8") as handle:
                        status_text = handle.read(_STATUS_LIMIT + 1)
                except FileNotFoundError:
                    status_text = None
                if status_text is not None:
                    try:
                        status = json.loads(status_text) if len(status_text) <= _STATUS_LIMIT else None
                    except ValueError:
                        status = None
                    if isinstance(status, dict) and status.get("ok") is True and status.get("ready") is True:
                        if not runtime.preserve_on_workflow_stop(process):
                            return _cancelled()
                        # No stdout/stderr readers, executor pools or non-daemon
                        # workers may keep the caller alive while this GUI waits.
                        reaper = threading.Thread(target=_reap_window, args=(process,),
                                                  name="YAAM-print-reaper", daemon=True)
                        reaper.start()
                        launched = True
                        return {"ok": True, "acknowledged": False, "launched": True}
                    error = status.get("error") if isinstance(status, dict) else None
                    return {"ok": False, "acknowledged": False,
                            "error": error if isinstance(error, str) and error else "The message window returned invalid data."}
                if process.poll() is not None:
                    return {"ok": False, "acknowledged": False,
                            "error": "The message window closed before it was ready."}
                if time.monotonic() >= deadline:
                    return {"ok": False, "acknowledged": False,
                            "error": "The message window did not become ready in time."}
                time.sleep(0.025)
    except (OSError, ValueError, RuntimeError) as error:
        return {"ok": False, "acknowledged": False,
                "error": "Could not open the message window: " + str(error)}
    finally:
        if process is not None and not launched:
            try:
                runtime.kill_process(process)
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                threading.Thread(target=_reap_window, args=(process,),
                                 name="YAAM-print-reaper", daemon=True).start()
            except (OSError, ValueError):
                pass
            finally:
                runtime.unregister_proc(process)
