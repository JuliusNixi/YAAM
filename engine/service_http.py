"""Standalone trusted-client endpoint. Bind only to the local loopback interface."""
import argparse
import json
import os
import re
import secrets
import signal
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from engine.session_stream import Streams
from engine.service import _invalid_constant, encode, frame_request, frame_result, respond


class EngineServer(ThreadingHTTPServer):
    allow_reuse_address = False

    def __init__(self, port, token):
        self.streams = Streams()
        self.rpc_condition = threading.Condition()
        self.closing = False
        self.active_rpc = 0
        self.authorization = ("Bearer " + token).encode("ascii")
        super().__init__(("127.0.0.1", port), Request)

    def server_close(self):
        with self.rpc_condition:
            self.closing = True
        super().server_close()
        self.streams.close()
        with self.rpc_condition:
            self.rpc_condition.wait_for(lambda: self.active_rpc == 0)

    @contextmanager
    def rpc(self):
        with self.rpc_condition:
            admitted = not self.closing
            if admitted:
                self.active_rpc += 1
        try:
            yield admitted
        finally:
            if admitted:
                with self.rpc_condition:
                    self.active_rpc -= 1
                    self.rpc_condition.notify_all()


class Request(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def setup(self):
        super().setup()
        self.connection.settimeout(30)

    def log_message(self, *_args):
        pass

    def handle(self):
        try:
            super().handle()
        except ConnectionError:
            # The peer can leave a keep-alive connection or a committed RPC.
            self.close_connection = True

    def do_POST(self):
        if self.path not in ("/rpc", "/session"):
            self.send_error(404)
            return
        supplied = self.headers.get("Authorization", "").encode("latin1")
        if not secrets.compare_digest(self.server.authorization, supplied) or self.headers.get("Origin"):
            self.send_error(403)
            return
        if self.path == "/session":
            self.server.streams.handle(self)
            return
        media_type = self.headers.get_content_type()
        framed = media_type == "application/x-yaam-frame"
        if not framed and media_type != "application/json":
            self.send_error(415)
            return
        try:
            size = int(self.headers.get("Content-Length", ""))
        except ValueError:
            self.send_error(411)
            return
        if not 0 < size <= (193 if framed else 64) * 1024 * 1024:
            self.send_error(413)
            return
        if framed:
            line = self.rfile.readline(size)
            try:
                request = json.loads(line, parse_constant=_invalid_constant)
                identity, method, params, encoding, count = frame_request(request)
                if not line.endswith(b"\n") or len(line) + count != size:
                    raise ValueError
            except (ValueError, TypeError, KeyError, UnicodeError):
                self.send_error(400)
                return
            size = count
        data = self.rfile.read(size)
        if len(data) != size:
            self.send_error(400)
            return
        with self.server.rpc() as admitted:
            if not admitted:
                self.send_error(503)
                return
            if framed:
                self.framed_reply(media_type, identity, method, params, encoding, data)
            else:
                self.reply(media_type, b"", respond(data).encode("ascii"))

    def framed_reply(self, media_type, identity, method, params, encoding, data):
        try:
            header, body = frame_result(identity, method, params, encoding, data)
        except Exception as error:
            header, body = {"id": identity, "error": str(error) or type(error).__name__}, b""
        self.reply(media_type, encode(header).encode("ascii") + b"\n", body)

    def reply(self, media_type, prefix, body):
        self.send_response(200)
        self.send_header("Content-Type", media_type)
        self.send_header("Content-Length", str(len(prefix) + len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if prefix:
            self.wfile.write(prefix)
        if body:
            self.wfile.write(body)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    # Remove the daemon credential before launching any workflow children.
    token = os.environ.pop("YAAM_ENGINE_TOKEN", None)
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,}", token or ""):
        parser.error("YAAM_ENGINE_TOKEN must contain at least 32 ASCII letters, digits, hyphens or underscores.")
    def terminate(*_):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, terminate)
    with EngineServer(args.port, token) as server:
        print(json.dumps({"url": f"http://127.0.0.1:{server.server_port}/rpc"}), flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
