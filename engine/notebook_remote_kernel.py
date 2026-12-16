"""Own one remote Jupyter session. JSON lines carry commands, replies and events.

Start with python -m engine.notebook_remote_kernel. Supply the configuration
on stdin so server tokens never become part of the process command line.
"""
import asyncio
import contextlib
import json
import os
import re
import signal
import struct
import sys
import threading
import uuid
from datetime import datetime, timezone
from urllib.parse import quote, urlencode, urlsplit, urlunsplit

from engine.notebook_remote import CONNECT, LIMIT, prepare, request
from engine.notebook_settings import PROTOCOL, normalize_server

CLOSED = "Notebook session closed"
DISCONNECTED = "The Jupyter connection closed. Run a cell to start a new kernel."
EXCESS = "Notebook output exceeded 16 MB. Execution was interrupted."
CLEANUP = "Could not shut down the Jupyter kernel. Check the server's running kernels."
KINDS = {"status", "execute_input", "execute_reply", "input_request", "stream", "display_data",
         "execute_result", "update_display_data", "clear_output", "error"}
OUTPUT = {"stream", "display_data", "execute_result", "update_display_data", "error"}


def emit(message):
    print(json.dumps(message, ensure_ascii=True, separators=(",", ":")), flush=True)


def decode(frame):
    if isinstance(frame, bytes):
        if len(frame) < 8:
            raise ValueError(PROTOCOL)
        count, start = struct.unpack_from(">II", frame)
        if not 1 <= count <= 1024 or not 4 * (1 + count) <= start <= len(frame):
            raise ValueError(PROTOCOL)
        end = struct.unpack_from(">I", frame, 8)[0] if count > 1 else len(frame)
        if not start <= end <= len(frame):
            raise ValueError(PROTOCOL)
        frame = frame[start:end]
    try:
        value = json.loads(frame)
        if isinstance(value, dict):
            return value
    except (TypeError, ValueError, UnicodeError):
        pass
    raise ValueError(PROTOCOL)


class RemoteKernel:
    def __init__(self, config):
        self.config = normalize_server(config)
        self.session = str(uuid.uuid4())
        self.id = self.server_session = self.active = self.input = None
        self.cookies = {}
        self.requests = {}
        self.socket = None
        self.reader = None
        self.stopped = asyncio.Event()
        self.bytes = 0

    async def rest(self, route, method="GET", body=None):
        result = await asyncio.to_thread(request, self.config, route, method, body, self.cookies)
        self.cookies = result["cookies"]
        return result

    def check(self):
        if self.stopped.is_set():
            raise ValueError(CLOSED)

    async def start(self, name):
        from tornado.httpclient import HTTPRequest
        from tornado.websocket import websocket_connect
        if not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9._-]{1,128}", name):
            raise ValueError(PROTOCOL)
        self.cookies = await asyncio.to_thread(prepare, self.config)
        self.check()
        folder = self.config["remotePath"]
        if folder:
            info = await self.rest("api/contents/" + quote(folder, safe="/") + "?content=0")
            if info.get("errorKey"):
                raise ValueError(info["errorKey"])
            if not isinstance(info["data"], dict) or info["data"].get("type") != "directory":
                raise ValueError("The working folder does not exist on the Jupyter server.")
        self.check()
        created = await self.rest("api/sessions", "POST", dict(path=(folder + "/" if folder else "") + "YAAM-" + self.session + ".ipynb",
                                                               name="YAAM", type="notebook", kernel={"name": name}))
        model = created["data"] if "data" in created else {}
        if not isinstance(model, dict) or not re.fullmatch(r"[\w-]{1,128}", model.get("id") or "", re.ASCII):
            raise ValueError(created.get("errorKey", PROTOCOL))
        self.server_session = model["id"]
        kernel = model.get("kernel")
        if not isinstance(kernel, dict) or not re.fullmatch(r"[\w-]{1,128}", kernel.get("id") or "", re.ASCII):
            raise ValueError(PROTOCOL)
        self.id = kernel["id"]
        self.check()
        base = urlsplit(self.config["serverUrl"])
        query = {"session_id": self.session}
        if self.config["token"]:
            query["token"] = self.config["token"]
        url = urlunsplit(("wss" if base.scheme == "https" else "ws", base.netloc,
                          base.path + "api/kernels/" + self.id + "/channels", urlencode(query), ""))
        headers = {"Cookie": "; ".join(k + "=" + v for k, v in self.cookies.items())} if self.cookies else {}
        try:
            self.socket = await websocket_connect(HTTPRequest(url, headers=headers, connect_timeout=10, request_timeout=30,
                                                               follow_redirects=False), max_message_size=2 * LIMIT)
        except Exception:
            raise ValueError(CONNECT) from None
        self.check()
        info_id = await self.send("kernel_info_request", {})
        async def handshake():
            while True:
                frame = await self.socket.read_message()
                if frame is None:
                    raise ValueError(CONNECT)
                msg = decode(frame)
                if msg.get("parent_header", {}).get("msg_id") == info_id and msg.get("header", {}).get("msg_type") == "kernel_info_reply":
                    return
        try:
            await asyncio.wait_for(handshake(), timeout=30)
        except TimeoutError:
            raise ValueError(CONNECT) from None
        self.check()
        self.reader = asyncio.create_task(self.listen())

    async def send(self, kind, content, channel="shell", parent=None, identity=None):
        identity = identity or str(uuid.uuid4())
        header = dict(msg_id=identity, username="YAAM", session=self.session, msg_type=kind, version="5.3",
                      date=datetime.now(timezone.utc).isoformat())
        await self.socket.write_message(json.dumps(dict(header=header, parent_header=parent or {}, metadata={},
                                                        content=content, channel=channel, buffers=[])))
        return identity

    async def listen(self):
        try:
            while not self.stopped.is_set():
                frame = await self.socket.read_message()
                if frame is None:
                    raise ValueError(DISCONNECTED)
                msg = decode(frame)
                run = self.requests.get((msg.get("parent_header") or {}).get("msg_id"))
                kind = (msg.get("header") or {}).get("msg_type") or msg.get("msg_type")
                content = msg.get("content")
                if not run or kind not in KINDS or not isinstance(content, dict):
                    continue
                if kind == "input_request":
                    self.input = (run, msg["header"])
                if kind == "status" and content.get("execution_state") == "idle" and self.active == run:
                    self.input = self.active = None
                if kind in OUTPUT:
                    self.bytes += len(json.dumps(content, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
                    if self.bytes > LIMIT:
                        emit(dict(type="output_limit", run=run))
                        raise ValueError(EXCESS)
                emit(dict(type="message", run=run, kind=kind, content=content))
        except Exception as error:
            if not self.stopped.is_set():
                key = str(error) if isinstance(error, ValueError) and str(error) in (DISCONNECTED, PROTOCOL, EXCESS) else DISCONNECTED
                emit(dict(type="fatal", errorKey=key))
                self.stop()

    async def command(self, command):
        self.check()
        op, run = command.get("op"), command.get("run")
        if op == "execute":
            code = command.get("code")
            if self.active or not isinstance(run, str) or not re.fullmatch(r"[\w-]{1,128}", run, re.ASCII) or not isinstance(code, str) or len(code) > 2 * 1024 * 1024:
                raise ValueError("The notebook kernel is busy.")
            msg = str(uuid.uuid4())
            self.requests[msg] = self.active = run
            self.bytes, self.input = 0, None
            if len(self.requests) > 256:
                del self.requests[next(iter(self.requests))]
            await self.send("execute_request", dict(code=code, silent=False, store_history=True, user_expressions={},
                                                    allow_stdin=True, stop_on_error=True), identity=msg)
        elif op == "input" and self.input and self.input[0] == run and isinstance(command.get("value"), str):
            await self.send("input_reply", {"value": command["value"]}, "stdin", self.input[1])
            self.input = None
        elif op == "interrupt":
            self.input = None
            reply = await self.rest("api/kernels/" + self.id + "/interrupt", "POST", {})
            if reply.get("errorKey"):
                raise ValueError(reply["errorKey"])
        else:
            raise ValueError(PROTOCOL)

    def stop(self):
        self.stopped.set()
        if self.socket:
            self.socket.close()

    async def close(self):
        self.stop()
        if self.reader:
            await self.reader
        if self.server_session:
            result = await self.rest("api/sessions/" + self.server_session, "DELETE")
            if result.get("status") == 404 and self.id:
                await self.rest("api/kernels/" + self.id, "DELETE")


async def serve():
    source = os.fdopen(os.dup(sys.stdin.fileno()), "rb")
    first = json.loads(source.readline())
    kernel = RemoteKernel(first["config"])
    loop = asyncio.get_running_loop()
    commands = asyncio.Queue()

    def read_input():
        try:
            for line in source:
                value = json.loads(line)
                if value.get("op") == "shutdown":
                    break
                loop.call_soon_threadsafe(commands.put_nowait, value)
        finally:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(kernel.stop)
                loop.call_soon_threadsafe(commands.put_nowait, None)

    threading.Thread(target=read_input, daemon=True).start()
    for signum in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(signum, kernel.stop)
    try:
        await kernel.start(first["kernel"])
        emit(dict(type="ready", kernel=first["kernel"]))
        async def consume():
            while not kernel.stopped.is_set():
                cmd = await commands.get()
                if cmd is None:
                    break
                try:
                    await kernel.command(cmd)
                    emit(dict(reply=cmd["request"], ok=True))
                except Exception as error:
                    emit(dict(reply=cmd["request"], error=str(error) if isinstance(error, ValueError) else CONNECT))
        consumer = asyncio.create_task(consume())
        await kernel.stopped.wait()
        consumer.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await consumer
    except Exception as error:
        known = (CONNECT, CLOSED, DISCONNECTED, PROTOCOL, "The working folder does not exist on the Jupyter server.",
                 "Jupyter refused access. Check the server token.", "The Jupyter kernel or server endpoint was not found.")
        emit(dict(type="fatal", errorKey=str(error) if str(error) in known else CONNECT))
    finally:
        try:
            await kernel.close()
        except Exception:
            emit(dict(type="cleanup_error", errorKey=CLEANUP))


if __name__ == "__main__":
    asyncio.run(serve())
