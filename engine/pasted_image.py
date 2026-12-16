"""Commit and cancel clipboard PNG attachments in the originating project."""
import base64
import binascii
import os
from pathlib import Path
import re
import struct
import tempfile
import zlib

from engine.chat_media import LIMIT, name as image_name

FAIL = "Could not attach the pasted image."
LARGE = "The pasted image is too large."
IDENTITY = re.compile(r"[A-Za-z0-9_-]{1,80}")
MAX_PIXELS = 40_000_000


def target(directory, id):
    if not isinstance(directory, str) or not Path(directory).is_absolute() or not isinstance(id, str) or not IDENTITY.fullmatch(id):
        raise ValueError(FAIL)
    return Path(directory) / (id + ".png")


def valid_png(data):
    if len(data) < 45 or not data.startswith(b"\x89PNG\r\n\x1a\n"):
        return False
    pos, pixels = 8, False
    view = memoryview(data)
    while pos + 12 <= len(data):
        size = int.from_bytes(view[pos:pos+4], "big")
        end = pos + 8 + size
        if end + 4 > len(data):
            return False
        kind = data[pos+4:pos+8]
        if zlib.crc32(view[pos+4:end]) != int.from_bytes(view[end:end+4], "big"):
            return False
        if pos == 8:
            if kind != b"IHDR" or size != 13:
                return False
            width, height = struct.unpack_from(">II", data, pos+8)
            if not width or not height or width*height > MAX_PIXELS:
                return False
        elif kind == b"IHDR":
            return False
        if kind == b"IDAT":
            pixels |= size > 0
        if kind == b"IEND":
            return size == 0 and pixels and end+4 == len(data)
        pos = end + 4
    return False


def revision(info):
    return f"{info.st_dev}:{info.st_ino}:{info.st_mtime_ns}:{info.st_size}"


def store(directory, id, name, data):
    from engine.chat_archive_paths import is_project_store
    from engine import chat_catalog, chat_records
    folder = Path(directory)
    if folder.name == "media" and is_project_store(folder.parent.parent):
        try:
            if folder.resolve() != folder:
                raise ValueError(FAIL)
            transcript = chat_records.location(folder.parent.parent, folder.parent.name, creating=True)
            folder.parent.parent.parent.mkdir(parents=True, exist_ok=True)
            with chat_catalog.lifecycle_lock(folder.parent.parent, shared=True):
                if chat_catalog.deleted(transcript):
                    raise ValueError(FAIL)
                return _store(directory, id, name, data)
        except (ValueError, OSError):
            return dict(ok=False, errorKey=FAIL)
    return _store(directory, id, name, data)


def _store(directory, id, name, data):
    temporary = None
    try:
        file = target(directory, id)
        if isinstance(data, str):
            if len(data) > ((LIMIT+2)//3)*4:
                return dict(ok=False, errorKey=LARGE)
            data = base64.b64decode(data, validate=True)
        if not isinstance(data, bytes) or not isinstance(name, str) or len(name.encode("utf-16-le", "surrogatepass")) > 65536:
            return dict(ok=False, errorKey=FAIL)
        if len(data) > LIMIT:
            return dict(ok=False, errorKey=LARGE)
        if not valid_png(data):
            return dict(ok=False, errorKey=FAIL)
        label = image_name(name, "png")
        file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        # Publish the complete file under an exclusive name. If a volume lacks
        # hard links, an exclusive open still protects pre-existing attachments.
        with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as output:
            temporary = Path(output.name)
            output.write(data)
        try:
            os.link(temporary, file)
            stamp = revision(temporary.stat())
        except FileExistsError:
            raise
        except OSError:
            fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                with os.fdopen(fd, "wb") as stream:
                    stream.write(data)
                    stream.flush()
                    stamp = revision(os.fstat(stream.fileno()))
            except BaseException:
                file.unlink(missing_ok=True)
                raise
        return dict(ok=True, file=dict(name=label, path=str(file)), revision=stamp)
    except (OSError, ValueError, TypeError, binascii.Error):
        return dict(ok=False, errorKey=FAIL)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def discard(directory, id, expectedRevision):
    file = target(directory, id)
    try:
        if revision(file.lstat()) != expectedRevision or file.is_symlink():
            return dict(ok=False)
        file.unlink()
    except FileNotFoundError:
        pass
    return dict(ok=True)
