"""Loopback Jupyter channels fixture for the Electron adapter's wire tests."""
import asyncio
import json
import struct
import sys
import tornado.web
import tornado.websocket
from tornado.netutil import bind_sockets
from tornado.httpserver import HTTPServer


def report(**data):
    print(json.dumps(data), flush=True)


async def main():
    channel = None
    class Channels(tornado.websocket.WebSocketHandler):
        def check_origin(self, origin):
            return True

        def open(self):
            nonlocal channel
            channel = self
            report(open=self.request.uri)

        def on_message(self, message):
            msg = json.loads(message)
            report(sent=msg)
            if msg["header"]["msg_type"] == "kernel_info_request":
                self.write_message(dict(header={"msg_type": "kernel_info_reply"}, parent_header=msg["header"], content={}))

    sockets = bind_sockets(0, "127.0.0.1")
    server = HTTPServer(tornado.web.Application([(r"/.*", Channels)], websocket_max_message_size=32 * 1024 * 1024))
    server.add_sockets(sockets)
    report(port=sockets[0].getsockname()[1])
    try:
        while line := await asyncio.to_thread(sys.stdin.buffer.readline):
            cmd = json.loads(line)
            if cmd.get("close"):
                channel.close()
            else:
                msg = json.dumps(cmd["message"])
                if cmd.get("binary"):
                    raw = msg.encode()
                    await channel.write_message(struct.pack(">III", 2, 12, 12 + len(raw)) + raw + b"!", binary=True)
                else:
                    await channel.write_message(msg)
    finally:
        server.stop()
        if channel:
            channel.close()


if __name__ == "__main__":
    asyncio.run(main())
