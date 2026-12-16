"""Attachment paths and image import/export for trusted application clients."""
import base64
import binascii
import os
import re
import stat
import time
import urllib.error
import urllib.parse
from pathlib import Path

LIMIT = 32 * 1024 * 1024
DATA = re.compile(r"data:image/(?:png|jpe?g|gif|webp|avif|bmp);base64,([a-z0-9+/]+={0,2})\Z", re.I | re.ASCII)
SUFFIX = re.compile(r"\.(?:png|jpe?g|gif|webp|avif|bmp)$", re.I | re.ASCII)


def attachments(paths, cwd=None):
    rows, seen = [], set()
    for raw in paths if isinstance(paths, list) else ():
        if not isinstance(raw, str) or not raw.strip():
            continue
        target = Path(os.path.abspath(os.path.join(cwd or "", raw)))
        if target in seen:
            continue
        try:
            mode = target.stat().st_mode
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                continue
            real = target.resolve(strict=True)
        except (OSError, ValueError, RuntimeError):
            continue
        seen.add(target)
        row = dict(path=str(target), name=target.name or str(target))
        if real != target:
            row["realPath"] = str(real)
        if stat.S_ISDIR(mode):
            row["kind"] = "folder"
        rows.append(row)
    return rows


def name(value, extension):
    if extension not in ("png", "jpg", "gif", "webp", "bmp", "avif"):
        raise ValueError("Unsupported image format")
    base = re.split(r"[/\\]", str(value or "image"))[-1]
    base = re.sub(r'[\x00-\x1f\x7f<>:"|?*]', "_", base)
    return (SUFFIX.sub("", base).strip(".").strip() or "image")[:100] + "." + extension


def extension(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data.startswith(b"BM"):
        return "bmp"
    if data[4:8] == b"ftyp" and any(brand in data[8:40] for brand in (b"avif", b"avis")):
        return "avif"
    raise ValueError("Unsupported image format")


def format_header(header):
    return extension(bytes.fromhex(header[:80]))


def url(source, base=None):
    if not isinstance(source, str) or not source or re.search(r"[\x00-\x20\x7f\\]", source):
        raise ValueError("Invalid image URL")
    target = urllib.parse.urljoin(base, source) if base else source
    parts = urllib.parse.urlsplit(target)
    if (not parts.hostname or parts.username or parts.password or parts.scheme not in ("http","https") or
            parts.scheme == "http" and parts.hostname not in ("localhost","127.0.0.1","::1")):
        raise ValueError("Unsupported image URL")
    # Validate the port before the network adapter sees the authority.
    _ = parts.port
    return parts.geturl()


def fetch(source):
    import urllib.request

    class ManualRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    target = url(source)
    end = time.monotonic()+30
    opener = urllib.request.build_opener(ManualRedirect())
    for hop in range(6):
        remaining = end - time.monotonic()
        if remaining <= 0:
            raise ValueError("Could not download image")
        try:
            response = opener.open(target, timeout=remaining)
        except urllib.error.HTTPError as error:
            with error:
                if error.code not in (301,302,303,307,308) or not error.headers.get("Location") or hop == 5:
                    raise ValueError("Could not download image") from error
                target = url(error.headers["Location"], target)
            continue
        with response:
            length = response.headers.get("Content-Length", "")
            if length.isdecimal() and int(length) > LIMIT:
                raise ValueError("Image is too large")
            data = bytearray()
            while chunk := response.read1(min(65536, LIMIT+1-len(data))):
                data.extend(chunk)
                if len(data) > LIMIT:
                    raise ValueError("Image is too large")
                if time.monotonic() >= end:
                    raise ValueError("Could not download image")
            return bytes(data)


def image(source):
    if not isinstance(source,str):
        raise ValueError("Invalid image")
    if source[:5].lower() == "data:":
        if len(source) > ((LIMIT+2)//3)*4 + 64:
            raise ValueError("Image is too large")
        match = DATA.fullmatch(source)
        if not match:
            raise ValueError("Invalid image data")
        encoded = match[1].rstrip("=")
        try:
            data = base64.b64decode(encoded + "="*(-len(encoded)%4), validate=True)
        except (ValueError,binascii.Error) as error:
            raise ValueError("Invalid image data") from error
        if base64.b64encode(data).decode("ascii").rstrip("=") != encoded:
            raise ValueError("Invalid image data")
    else:
        data = fetch(source)
    if not data or len(data) > LIMIT:
        raise ValueError("Invalid image size")
    return data, extension(data)


def read(source):
    data, ext = image(source)
    return dict(extension=ext, bytes=base64.b64encode(data).decode("ascii"))


METHODS = {"attachments.resolve": attachments, "media.name": name, "media.url": url, "media.read": read,
           "media.format": format_header}
