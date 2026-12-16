"""Trusted desktop RPC. Every (project, conversation) owns its own RDP worker."""
import atexit
import base64
import json
import multiprocessing
from pathlib import Path
import re
import threading

from engine.project_layout import CHAT_ID
from engine.rdp_worker import worker_main


def _connection(host="", port=3389, username="", password="", domain="", certificateSha256=""):
    fields = {"host": host, "username": username, "password": password, "domain": domain}
    for key, maximum in (("host", 253), ("username", 256), ("password", 2048), ("domain", 255)):
        value = fields[key]
        if not isinstance(value, str) or len(value) > maximum or "\0" in value:
            raise ValueError("Invalid RDP connection field: " + key)
        if key != "password" and any(ord(char) < 32 for char in value):
            raise ValueError("Invalid RDP connection field: " + key)
    if not host or any(c.isspace() or c in "/\\@?#" for c in host):
        raise ValueError("Enter a hostname or IP address.")
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("Enter an RDP port between 1 and 65535.")
    if not username or not password:
        raise ValueError("Enter the Windows username and password.")
    if not isinstance(certificateSha256, str):
        raise ValueError("Invalid certificate fingerprint.")
    fingerprint = certificateSha256.strip().replace(":", "").lower()
    if certificateSha256.strip() and not re.fullmatch(r"[0-9a-f]{64}", fingerprint):
        raise ValueError("Enter the 64 hexadecimal digits of the certificate's SHA-256 fingerprint.")
    if not domain and "\\" in username:
        fields["domain"], fields["username"] = username.split("\\", 1)
    return {**fields, "port": port, "fingerprint": fingerprint}


class Session:
    def __init__(self, config):
        # Spawn, even on Unix: no inherited chat threads, sockets or HTTP server.
        context = multiprocessing.get_context("spawn")
        self.pipe, child = context.Pipe()
        self.process = context.Process(target=worker_main, args=(child,), daemon=True, name="YAAM-RDP")
        self.lock = threading.Lock()
        self.failure = None
        try:
            self.process.start()
            self.pipe.send_bytes(json.dumps(config, ensure_ascii=False).encode("utf-8"))
        except BaseException:
            self.close()
            raise
        finally:
            child.close()

    def _stop(self):
        self.pipe.close()
        if self.process.pid is not None:
            self.process.join(0.3)
            if self.process.is_alive():
                self.process.terminate()
                self.process.join(1)
            if self.process.is_alive():
                self.process.kill()
                self.process.join()

    def close(self):
        with self.lock:
            self._stop()

    def call(self, op, fields):
        payload = json.dumps({"op": op, **fields}, ensure_ascii=False).encode("utf-8")
        if len(payload) > 131072:
            raise ValueError("RDP request is too large.")
        with self.lock:
            if not self.failure:
                try:
                    self.pipe.send_bytes(payload)
                    if not self.pipe.poll(8):
                        raise TimeoutError
                    result = json.loads(self.pipe.recv_bytes(32768))
                    if "frameBytes" in result:
                        size = result.pop("frameBytes")
                        if not 0 < size <= 8 * 1024 * 1024 or not self.pipe.poll(8):
                            raise ValueError("Invalid desktop frame.")
                        result["bytes"] = self.pipe.recv_bytes(size)
                        if len(result["bytes"]) != size:
                            raise ValueError("Incomplete desktop frame.")
                    if result.get("state") != "error":
                        return result
                    self.failure = {"errorCode": result["errorCode"], "error": result["error"]}
                except (OSError, EOFError, ValueError):
                    self.failure = {"errorCode": "RDP_CLOSED", "error": "The RDP worker stopped responding. Reconnect the desktop."}
                self._stop()
            return {"ok": op == "status", "state": "error", **self.failure}


_sessions = {}
_lock = threading.Lock()


def _request(root, chatId, op, **fields):
    if not isinstance(root, str) or not Path(root).is_absolute() or not isinstance(chatId, str) or not CHAT_ID.fullmatch(chatId):
        raise ValueError("RDP requires a project path and conversation identifier.")
    key = (str(Path(root).resolve()), chatId)
    with _lock:
        session = _sessions.get(key)
        if op == "connect":
            config = _connection(**fields)
            if session and not session.failure:
                return {"ok": False, "errorCode": "RDP_BUSY", "error": "Disconnect the current desktop before connecting again."}
            _sessions[key] = Session(config)
            return {"ok": True, "state": "connecting"}
        if op == "disconnect":
            if session:
                _sessions.pop(key)
        elif op not in ("input", "screen", "status"):
            raise ValueError("Unknown RDP operation.")
    if op == "disconnect":
        if session:
            session.close()
        return {"ok": True, "state": "disconnected"}
    if not session:
        if op == "status":
            return {"ok": True, "state": "disconnected"}
        return {"ok": False, "state": "disconnected", "errorCode": "RDP_DISCONNECTED", "error": "Open the remote desktop in this chat first."}
    if op == "input":
        fields = {"actions": fields.get("actions")}
    elif op == "screen":
        after = fields.get("afterFrame")
        if after is not None and (type(after) is not int or after < -1):
            raise ValueError("Invalid frame number.")
        fields = {"afterFrame": after}
    else:
        fields = {}
    return session.call(op, fields)


def request(root, chatId, op, **fields):
    result = _request(root, chatId, op, **fields)
    bitmap = result.pop("bytes", None)
    if bitmap is not None:
        result["data"] = base64.b64encode(bitmap).decode("ascii")
    return result


def screen_frame(root, chatId, op, **fields):
    if op != "screen":
        raise ValueError("Expected a screen request.")
    result = _request(root, chatId, op, **fields)
    bitmap = result.pop("bytes", b"")
    return result, bitmap


def close_all():
    with _lock:
        sessions = list(_sessions.values())
        _sessions.clear()
    for session in sessions:
        session.close()


atexit.register(close_all)
