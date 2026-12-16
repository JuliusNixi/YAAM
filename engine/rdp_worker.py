"""Single-session worker. Its only local control channel is an inherited pipe."""
import asyncio
from contextlib import suppress
import io
import json
import os
import socket
import ssl

from engine.rdp_input import input_events


class Frames:
    width, height = 1280, 800

    def __init__(self):
        self.number = 0
        self.cached = None

    async def put(self, update):
        # aardwolf has already composited this rectangle into its framebuffer.
        # Keeping the rectangles as well would accumulate unconsumed bitmaps.
        if update is not None:
            self.number += 1
            self.cached = None

    def screen(self, client, after):
        if self.number == after:
            return {"ok": True, "unchanged": True, "frame": self.number}
        if not self.number:
            return {"ok": False, "errorCode": "RDP_NO_FRAME", "error": "Waiting for the first desktop frame.", "frame": 0}
        if self.cached is None:
            image = client.get_desktop_buffer()
            if not hasattr(image, "save"):
                raise ValueError("Desktop frame unavailable.")
            stream = io.BytesIO()
            image.save(stream, "PNG", compress_level=1)
            self.cached = stream.getvalue()
        return {"ok": True, "width": self.width, "height": self.height, "frame": self.number,
                "mimeType": "image/png", "bytes": self.cached}


def connection_error(error):
    # Library exceptions can contain authentication structures and remote text.
    if isinstance(error, ImportError):
        return "RDP_DEPENDENCIES", "RDP dependencies unavailable. Install engine/requirements-rdp.txt in the engine interpreter."
    if isinstance(error, ssl.SSLCertVerificationError):
        return "RDP_CERTIFICATE", "RDP certificate verification failed. Verify the hostname and trusted issuer."
    if isinstance(error, socket.gaierror):
        return "RDP_HOSTNAME", "RDP hostname could not be resolved."
    if isinstance(error, TimeoutError):
        return "RDP_TIMEOUT", "RDP connection timed out."
    if isinstance(error, ConnectionRefusedError):
        return "RDP_REFUSED", "The remote host refused the RDP connection."
    return "RDP_CONNECT", "RDP connection failed. Check the address, TLS certificate, NLA and sign-in details."


async def serve(pipe):
    config = json.loads(pipe.recv_bytes(32768))
    frames = Frames()
    client, failure = None, None

    async def open_connection():
        nonlocal client, failure
        try:
            from engine.rdp_transport import connect
            client = await connect(config, frames)
        except Exception as error:
            failure = connection_error(error)
        finally:
            config.clear()

    opening = asyncio.create_task(open_connection())
    try:
        while True:
            try:
                message = await asyncio.to_thread(pipe.recv_bytes, 131072)
            except (EOFError, OSError):
                break
            call = json.loads(message)
            op = call["op"]
            if failure or client and client.disconnected_evt.is_set():
                code, detail = failure or ("RDP_CLOSED", "Remote desktop disconnected.")
                result = {"ok": op == "status", "state": "error", "errorCode": code, "error": detail}
            elif client is None:
                result = {"ok": op == "status", "state": "connecting"}
                if op != "status":
                    result["errorCode"] = "RDP_CONNECTING"
                    result["error"] = "The desktop is still connecting."
            elif op == "status":
                result = {"ok": True, "state": "connected", "width": frames.width, "height": frames.height}
            elif op == "screen":
                result = frames.screen(client, call.get("afterFrame"))
            elif op == "input":
                try:
                    events = input_events(call["actions"], frames.width, frames.height)
                    from engine.rdp_transport import send_input
                    await asyncio.wait_for(send_input(client, events), timeout=4)
                    result = {"ok": True, "sent": len(call["actions"])}
                except ValueError as error:
                    result = {"ok": False, "errorCode": "RDP_INPUT", "error": str(error)}
                except (TimeoutError, ConnectionError):
                    failure = ("RDP_CLOSED", "Remote input interrupted. Reconnect to start a new input sequence.")
                    result = {"ok": False, "state": "error", "errorCode": failure[0], "error": failure[1]}
            else:
                result = {"ok": False, "error": "Unknown RDP operation."}
            bitmap = result.pop("bytes", None)
            if bitmap is not None:
                result["frameBytes"] = len(bitmap)
            pipe.send_bytes(json.dumps(result, separators=(",", ":")).encode("ascii"))
            if bitmap is not None:
                pipe.send_bytes(bitmap)
            if result.get("state") == "error":
                break
    finally:
        opening.cancel()
        with suppress(asyncio.CancelledError):
            await opening
        if client and not client.disconnected_evt.is_set():
            with suppress(Exception):
                await asyncio.wait_for(client.terminate(), timeout=1)


def worker_main(pipe):
    # Only the parent may write to the engine's framed stdout. Protocol and
    # authentication libraries may log directly to stdout/stderr.
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    with pipe:
        try:
            asyncio.run(serve(pipe))
        except (EOFError, BrokenPipeError, ConnectionResetError):
            pass
