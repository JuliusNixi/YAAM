"""RDP transport imported exclusively inside one desktop session's worker."""
import asyncio
import functools
import hashlib
import hmac
import ssl
import struct

from aardwolf import connection as rdp
from aardwolf.commons.iosettings import RDPIOSettings
from aardwolf.commons.target import RDPTarget
from aardwolf.network.x224 import X224Network
from aardwolf.protocol.x224.constants import SUPP_PROTOCOLS
from asyauth.common.constants import asyauthSecret
from asyauth.common.credentials.ntlm import NTLMCredential


class VerifiedNegotiation(X224Network):
    """Bind the authenticated TLS upgrade to the exact socket used for NLA."""

    def __init__(self, connection, *, hostname, fingerprint=""):
        super().__init__(connection)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        tls.minimum_version = ssl.TLSVersion.TLSv1_2
        if fingerprint:
            # Explicit per-connection leaf pin supplied by the desktop user.
            # Verify it on this TLS stream before returning control to CredSSP.
            tls.check_hostname = False
            tls.verify_mode = ssl.CERT_NONE
        else:
            tls.load_default_certs()
        upgrade = connection.wrap_ssl

        async def authenticated_upgrade():
            await upgrade(ssl_ctx=tls, server_hostname=hostname)
            if fingerprint:
                der = connection.packetizer.get_peer_certificate()
                if not der or not hmac.compare_digest(hashlib.sha256(der).hexdigest(), fingerprint):
                    raise ssl.SSLCertVerificationError("RDP certificate fingerprint mismatch.")

        connection.wrap_ssl = authenticated_upgrade

    async def client_negotiate(self, *args, **kwargs):
        reply, error = await super().client_negotiate(*args, **kwargs)
        if error is None and getattr(reply.rdpNegData, "selectedProtocol", None) not in (
            SUPP_PROTOCOLS.HYBRID, SUPP_PROTOCOLS.HYBRID_EX,
        ):
            raise ConnectionError("The RDP server must support Network Level Authentication.")
        return reply, error


async def connect(config, frames):
    host = config["host"]
    settings = RDPIOSettings()
    settings.channels = []
    settings.vchannels = {}
    settings.clipboard_use_pyperclip = False
    settings.video_width, settings.video_height = frames.width, frames.height
    settings.video_bpp_max = 32
    settings.supported_protocols = SUPP_PROTOCOLS.HYBRID | SUPP_PROTOCOLS.HYBRID_EX
    creds = NTLMCredential(config.pop("password"), config["username"], config["domain"], asyauthSecret.PASSWORD)
    target = RDPTarget(hostname=host, port=config["port"], timeout=15)
    client = rdp.RDPConnection(target, creds, settings)
    client.ext_out_queue = frames
    # aardwolf 0.2.17 constructs X224Network internally and doesn't pass a
    # verifying TLS context. Each worker owns one connection and interpreter.
    rdp.X224Network = functools.partial(VerifiedNegotiation, hostname=host, fingerprint=config["fingerprint"])
    _, error = await asyncio.wait_for(client.connect(), timeout=30)
    if error:
        raise error
    return client


class InputPDU:
    """TS_INPUT_PDU_DATA with ordered 12-byte TS_INPUT_EVENT records."""

    def __init__(self, events):
        self.events = events

    def to_bytes(self):
        from aardwolf.protocol.pdu.input import INPUT_EVENT
        from aardwolf.protocol.pdu.input.keyboard import KBDFLAGS
        from aardwolf.protocol.pdu.input.mouse import PTRFLAGS

        data = bytearray(struct.pack("<HH", len(self.events), 0))
        buttons = {"hover": PTRFLAGS.MOVE, "left": PTRFLAGS.BUTTON1, "right": PTRFLAGS.BUTTON2}
        for kind, *values in self.events:
            if kind == "mouse":
                button, x, y, pressed = values
                flags = buttons[button] | (PTRFLAGS.DOWN if pressed else 0)
                record = (INPUT_EVENT.MOUSE, flags, x, y)
            else:
                code, pressed = values
                flags = 0 if pressed else KBDFLAGS.RELEASE
                if kind == "unicode":
                    record = (INPUT_EVENT.UNICODE, flags, code, 0)
                else:
                    if code > 0xFF:
                        flags |= KBDFLAGS.EXTENDED
                    record = (INPUT_EVENT.SCANCODE, flags, code & 0xFF, 0)
            tag, flags, first, second = record
            data.extend(struct.pack("<IHHHH", 0, tag.value, flags, first, second))
        return bytes(data)


async def send_input(client, events):
    # The pinned client exposes its negotiated global MCS channel only here.
    # Group multiple events in one write, including key-up and button-up.
    channel = client._RDPConnection__joined_channels["MCS"].channel_id
    header = rdp.TS_SHAREDATAHEADER()
    header.shareID = 0x103EA  # matches the share confirmed by this client
    header.streamID = rdp.STREAM_TYPE.MED
    header.pduType2 = rdp.PDUTYPE2.INPUT
    for offset in range(0, len(events), 128):
        _, error = await client.handle_out_data(InputPDU(events[offset:offset+128]), None, header, None, channel, False)
        if error:
            raise ConnectionError("The RDP server stopped accepting input.") from error
