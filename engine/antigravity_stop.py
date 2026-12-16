"""Cooperative, resumable AGY Stop at the native PostInvocation boundary.

An active model/tool call finishes before this boundary. Success requires the
native Stop hook to report TERMINAL_CUSTOM_HOOK and fullyIdle, not a file write
or the PostInvocation request alone. The same native child can then receive
send_message. No signal, replacement CLI, or permanent kill is used.
"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from engine.native_subagent_control import NativeSubagentControl

_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
# The host UI waits 30 seconds. Leave time for polling and IPC delivery so
# its caller receives our explicit outcome before its own deadline.
STOP_TIMEOUT_SECONDS = 25


@contextmanager
def entry(directory, identity):
    if not isinstance(identity, str) or not _ID.fullmatch(identity):
        raise ValueError("Invalid native Antigravity conversation ID.")
    directory = Path(directory)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / (identity + ".lock")).open("a") as handle:
        import fcntl
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield directory / (identity + ".json")
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def read(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


def write(path, value):
    stage = path.with_suffix(".tmp-" + str(os.getpid()))
    stage.write_text(json.dumps(value))
    stage.replace(path)


def native_hook(directory, phase, event):
    identity = event.get("conversationId")
    if not isinstance(identity, str) or not _ID.fullmatch(identity):
        return {}
    with entry(directory, identity) as path:
        pending = read(path)
        if not pending:
            return {}
        if phase == "post" and pending.get("phase") == "requested" and pending.get("expires", 0) > time.time():
            write(path, {**pending, "phase": "emitted", "invocationNum": event.get("invocationNum")})
            return {"terminationBehavior": "terminate"}
        if (phase == "stop" and pending.get("phase") == "emitted" and event.get("fullyIdle") is True
                and not event.get("error") and str(event.get("terminationReason", "")).lower() == "terminal_custom_hook"):
            write(path, {**pending, "phase": "acknowledged", "receipt": event})
    return {}


class AntigravityStopControl(NativeSubagentControl):
    def __init__(self, process, state, session, directory):
        super().__init__("antigravity", process, state, session)
        self.stop_directory = Path(directory)
        self.stop_pending = {}

    def dispatch(self, item):
        if item.get("action") != "stop":
            return super().dispatch(item)
        try:
            child = self._child(str(item.get("agentId") or ""))
            from engine.native_child_replacement import active_native_id
            native_id = active_native_id(child, "antigravity")
            item = {**item, "nativeAgentId": native_id}
            if child.status in ("waiting", "completed"):
                self._reply(item, {"ok": True, "accepted": True, "native": True, "alreadyStopped": True})
                return
            if native_id in self.stop_pending:
                raise ValueError("A native Stop is already waiting for this child to finish its current invocation.")
            with entry(self.stop_directory, native_id) as path:
                write(path, {"controlId": item.get("controlId"), "phase": "requested", "expires": time.time() + STOP_TIMEOUT_SECONDS})
            self.stop_pending[native_id] = (item, time.monotonic())
        except (ValueError, OSError) as error:
            self._reply(item, {"ok": False, "accepted": False, "error": str(error)})

    def pump(self):
        if getattr(getattr(self, "context", None), "targets", None):
            return
        super().pump()
        for identity, (item, started) in tuple(self.stop_pending.items()):
            try:
                self._child(identity)
                with entry(self.stop_directory, identity) as path:
                    pending = read(path)
                    if pending.get("controlId") != item.get("controlId"):
                        raise ValueError("The native Antigravity Stop request changed.")
                    if pending.get("phase") == "acknowledged":
                        path.unlink()
                        self.stop_pending.pop(identity)
                        self._accepted(item, cooperative=True, boundary="postInvocation")
                    elif time.monotonic() - started >= STOP_TIMEOUT_SECONDS:
                        path.unlink(missing_ok=True)
                        self.stop_pending.pop(identity)
                        self._reply(item, {"ok": False, "accepted": False,
                            "deliveryUncertain": pending.get("phase") == "emitted",
                            "error": "Antigravity did not reach an acknowledged idle invocation boundary before the Stop timeout."})
            except (ValueError, OSError) as error:
                self.stop_pending.pop(identity, None)
                with entry(self.stop_directory, identity) as path:
                    path.unlink(missing_ok=True)
                self._reply(item, {"ok": False, "accepted": False, "error": str(error)})

    def close(self):
        for identity, (item, _) in tuple(self.stop_pending.items()):
            with entry(self.stop_directory, identity) as path:
                path.unlink(missing_ok=True)
            self._reply(item, {"ok": False, "accepted": False,
                "error": "The provider closed before acknowledging the cooperative Stop."})
        self.stop_pending.clear()
        super().close()


def bind(state, process, session, directory):
    from engine.native_subagent_control import bind_native_controls
    from engine.native_context_control import NativeContextControl
    # Preserve the common bridge and provider-identity setup; the initial
    # generic controller has no requests yet and owns no external resources.
    bind_native_controls(state, process, "antigravity", session)
    controller = AntigravityStopControl(process, state, session, directory)
    controller.context = NativeContextControl(controller)
    state["native_subagent_control"] = controller
    return controller


if __name__ == "__main__":
    print(json.dumps(native_hook(sys.argv[1], sys.argv[2], json.load(sys.stdin))))
