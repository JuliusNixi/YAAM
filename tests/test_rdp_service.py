import asyncio
import base64
import hashlib
import io
import json
from pathlib import Path
import socket
import ssl
import struct
import tempfile
import threading
import time
import unittest
from unittest.mock import AsyncMock, patch
from types import SimpleNamespace

from PIL import Image

from engine import rdp_service, rdp_worker, service
from engine.rdp_input import input_events


def simulated_desktop(pipe):
    """Exercise the real worker loop and RPC with a two-color desktop."""
    from engine import rdp_transport
    frame = Image.new("RGB", (1280, 800), "white")
    client = SimpleNamespace(disconnected_evt=asyncio.Event(), get_desktop_buffer=frame.copy,
                             terminate=AsyncMock())
    updates = None

    async def connect(config, frames):
        nonlocal updates
        updates = frames
        if config["username"] != "user" or config["domain"] != "TEST":
            raise ValueError("Invalid fixture identity")
        await frames.put(True)
        return client

    async def send_input(_, events):
        for kind, *values in events:
            if kind == "mouse":
                _, x, y, _ = values
                frame.putpixel((x, y), (0, 0, 0))
        await updates.put(True)

    with patch.object(rdp_transport, "connect", connect), patch.object(rdp_transport, "send_input", send_input):
        rdp_worker.worker_main(pipe)


class DesktopServiceTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(rdp_service.close_all)
        self.root = self.temp.name

    def rpc(self, op, *, chat="chat-a", **fields):
        return service.dispatch("rdp.request", {"root": self.root, "chatId": chat, "op": op, **fields})

    def wait_state(self, state):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            result = self.rpc("status")
            if result["state"] != "connecting":
                self.assertEqual(result["state"], state, result)
                return result
            time.sleep(0.02)
        self.fail("RDP worker failed to settle")

    def connect(self, **extra):
        return self.rpc("connect", host="127.0.0.1", username="TEST\\user", password="test-value", **extra)

    def test_desktop_and_model_share_only_the_selected_chat_and_project(self):
        with patch.object(rdp_service, "worker_main", simulated_desktop):
            self.assertEqual(self.connect()["state"], "connecting")
            self.assertFalse(self.connect()["ok"])
            self.wait_state("connected")
            first = self.rpc("screen")
            self.assertEqual((first["width"], first["height"]), (1280, 800))
            request = {"root": self.root, "chatId": "chat-a", "op": "screen"}
            header, bitmap = service.frame_result(10, "rdp.request", request, None, b"")
            self.assertEqual(header["bodyEncoding"], "bytes")
            self.assertEqual(bitmap, base64.b64decode(first["data"]))
            self.assertNotIn("data", header["result"])
            self.assertTrue(self.rpc("screen", afterFrame=first["frame"])["unchanged"])
            self.assertEqual(self.rpc("status", chat="chat-b")["state"], "disconnected")
            self.assertEqual(rdp_service.request(str(Path(self.root) / "other"), "chat-a", "status")["state"], "disconnected")
            click = {"type": "click", "button": "right", "x": 600, "y": 350}
            self.assertFalse(self.rpc("input", actions=[click, {"type": "keys", "keys": ["UNSUPPORTED"]}])["ok"])
            self.assertTrue(self.rpc("screen", afterFrame=first["frame"])["unchanged"])
            self.assertTrue(self.rpc("input", actions=[click, {"type": "keys", "keys": ["WIN", "E"]}])["ok"])
            second = self.rpc("screen", afterFrame=first["frame"])
            self.assertGreater(second["frame"], first["frame"])
            with Image.open(io.BytesIO(base64.b64decode(second["data"]))) as image:
                self.assertEqual(image.getpixel((600, 350)), (0, 0, 0))
            session = next(iter(rdp_service._sessions.values()))
            self.assertEqual(self.rpc("disconnect")["state"], "disconnected")
            self.assertFalse(session.process.is_alive())
            self.assertFalse(self.rpc("screen")["ok"])
            self.assertEqual(self.rpc("disconnect")["state"], "disconnected")

    def test_real_transport_local_connection_failure_and_retry(self):
        # A loopback peer closes after the initial negotiation, before TLS/login.
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            listener.settimeout(10)
            negotiation = []

            def close_peer():
                with listener.accept()[0] as peer:
                    peer.settimeout(5)
                    negotiation.append(peer.recv(512))

            for _ in range(2):
                thread = threading.Thread(target=close_peer, daemon=True)
                thread.start()
                self.assertTrue(self.connect(port=listener.getsockname()[1])["ok"])
                result = self.wait_state("error")
                thread.join(10)
                self.assertFalse(thread.is_alive())
                self.assertTrue(negotiation[-1].startswith(b"\x03\x00"))
                self.assertNotIn(b"test-value", negotiation[-1])
                self.assertNotIn("test-value", json.dumps(result))


class TransportTest(unittest.TestCase):
    def test_explicit_certificate_pin_is_checked_on_the_negotiated_socket(self):
        from engine.rdp_transport import VerifiedNegotiation
        peer = b"fixture certificate"
        for matches in (True, False):
            conn = SimpleNamespace(wrap_ssl=AsyncMock(), packetizer=SimpleNamespace(get_peer_certificate=lambda: peer))
            pin = hashlib.sha256(peer).hexdigest() if matches else "0" * 64
            VerifiedNegotiation(conn, hostname="desktop.invalid", fingerprint=pin)
            if matches:
                asyncio.run(conn.wrap_ssl())
            else:
                with self.assertRaises(ssl.SSLCertVerificationError):
                    asyncio.run(conn.wrap_ssl())
        with self.assertRaises(ValueError):
            rdp_service._connection(host="desk", username="user", password="dummy", certificateSha256="::")

    def test_input_wire_contains_right_click_modifier_releases_and_unicode(self):
        from engine.rdp_transport import InputPDU
        actions = [{"type": "click", "button": "right", "x": 9, "y": 4},
                   {"type": "keys", "keys": ["CTRL", "ALT", "DELETE"]},
                   {"type": "text", "text": "è🙂"}]
        wire = InputPDU(input_events(actions, 10, 5)).to_bytes()
        self.assertEqual(struct.unpack_from("<HH", wire), (15, 0))
        records = list(struct.iter_unpack("<IHHHH", wire[4:]))
        self.assertEqual(records[:3], [(0, 0x8001, 0x0800, 9, 4), (0, 0x8001, 0xA000, 9, 4), (0, 0x8001, 0x2000, 9, 4)])
        self.assertEqual([(r[2], r[3]) for r in records[3:9]],
                         [(0, 29), (0, 56), (0x100, 83), (0x8100, 83), (0x8000, 56), (0x8000, 29)])
        self.assertEqual([r[3] for r in records[9::2]], [0xE8, 0xD83D, 0xDE42])

    def test_tls_upgrade_validates_hostname_and_refuses_legacy_security(self):
        from engine.rdp_transport import VerifiedNegotiation, X224Network
        upgrade = AsyncMock()
        conn = SimpleNamespace(wrap_ssl=upgrade)
        negotiation = VerifiedNegotiation(conn, hostname="desktop.invalid")
        asyncio.run(conn.wrap_ssl())
        tls = upgrade.await_args.kwargs["ssl_ctx"]
        self.assertTrue(tls.check_hostname)
        self.assertEqual(tls.verify_mode, ssl.CERT_REQUIRED)
        self.assertEqual(upgrade.await_args.kwargs["server_hostname"], "desktop.invalid")
        with patch.object(X224Network, "client_negotiate", AsyncMock(return_value=(SimpleNamespace(rdpNegData=None), None))):
            with self.assertRaises(ConnectionError):
                asyncio.run(negotiation.client_negotiate())


if __name__ == "__main__":
    unittest.main()
