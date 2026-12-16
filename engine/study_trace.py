"""Validate and decode laser-trace requests from the document window."""
import base64
import binascii
import hashlib
import hmac
import json
import re

from engine.project_layout import CHAT_ID

LIMIT = 12 * 1024 * 1024
BODY_LIMIT = ((LIMIT + 2) // 3) * 4 + 64 * 1024


def mime(header, size):
    if size > 3 and header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if size > 8 and header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    return ""


def positive(value, default):
    return value if type(value) is int and 0 < value < 2**53 else default


def clipped(value, units):
    return value.encode("utf-16-le", "surrogatepass")[:2*units].decode("utf-16-le", "surrogatepass")


def decode(secret, authorization, body):
    def fail(status, error):
        return dict(ok=False, status=status, error=error), b""
    if isinstance(body, bytes):
        if len(body) > BODY_LIMIT:
            return fail(413, "The picture of the trace is too large.")
        try:
            body = json.loads(body)
        except (ValueError, UnicodeError):
            body = None
    if not isinstance(body, dict):
        return fail(400, "Pass a valid study request.")
    identity = body.get("chatId")
    if (not isinstance(identity, str) or not CHAT_ID.fullmatch(identity) or not isinstance(secret, str)
            or not re.fullmatch(r"[0-9a-f]{64}", secret) or not isinstance(authorization, str)):
        return fail(403, "This study request is not authorized.")
    token = hmac.new(bytes.fromhex(secret), identity.encode("ascii"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(authorization.encode("utf-8", "replace"), ("Bearer " + token).encode("ascii")):
        return fail(403, "This study request is not authorized.")
    encoded = body.get("image")
    if not isinstance(encoded, str):
        return fail(400, "Pass the picture of the page as a JPEG or PNG.")
    if len(encoded) > BODY_LIMIT:
        return fail(413, "The picture of the trace is too large.")
    try:
        value = "".join(encoded.split()).rstrip("=")
        image = base64.b64decode(value + "=" * (-len(value) % 4), validate=True)
    except (ValueError, binascii.Error):
        image = b""
    kind = mime(image, len(image))
    if not kind:
        return fail(400, "Pass the picture of the page as a JPEG or PNG.")
    if len(image) > LIMIT:
        return fail(413, "The picture of the trace is too large.")
    page = positive(body.get("page"), 1)
    name, path = body.get("name"), body.get("path")
    request = dict(chatId=identity, page=page, pages=max(page, positive(body.get("pages"), page)), mime=kind,
                   name=clipped(re.sub(r"[\r\n\t]+", " ", name).strip(), 200) if isinstance(name, str) else "",
                   path=clipped(path, 4096) if isinstance(path, str) else "")
    return dict(ok=True, request=request), image


def trace(secret, authorization, body):
    result, data = decode(secret, authorization, body)
    if result["ok"]:
        result["bytes"] = base64.b64encode(data).decode("ascii")
    return result
