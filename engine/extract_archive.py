"""Extract a verified file on stdin into the new, private folder owned by Open."""

import ctypes as c
import gzip
import mmap
import os
from pathlib import Path
import re
import stat
import struct
import sys
import tarfile
import tempfile
import zlib


MAX_ENTRIES = 65535
MAX_BYTES = 2 * 1024**3
BLOCK = 64 * 1024


def destination(folder, name):
    name = name.replace("\\", "/")
    parts = [part for part in name.split("/") if part and part != "."]
    if "\0" in name or name.startswith("/") or re.match(r"^[A-Za-z]:", name) or ".." in parts:
        raise ValueError("Invalid archive path")
    if os.name == "nt" and any(
        re.search(r'[<>:"|?*\x00-\x1f]|[ .]$', part)
        or re.match(r"^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)", part, re.I)
        for part in parts
    ):
        raise ValueError("Invalid Windows filename")
    return folder.joinpath(*parts)


def reader(format_name):
    # Bind only the requested reader. No external filters or disk extractors.
    if os.name == "nt":
        # A distribution may ship upstream libarchive and its codecs beside this
        # worker, including for Windows versions whose system DLL lacks RAR5.
        shipped = Path(__file__).with_name("libarchive-13.dll")
        lib = c.CDLL(str(shipped)) if shipped.is_file() else c.CDLL("archiveint.dll", winmode=0x800)
    elif sys.platform == "darwin":
        lib = c.CDLL("/usr/lib/libarchive.2.dylib")
    else:
        lib = c.CDLL("libarchive.so.13")

    ptr = c.c_void_p

    def bind(name, result, *args):
        fn = getattr(lib, "archive_" + name)
        fn.argtypes = args
        fn.restype = result

    bind("read_new", ptr)
    bind("read_support_format_" + format_name, c.c_int, ptr)
    bind("read_open_memory", c.c_int, ptr, ptr, c.c_size_t)
    bind("read_next_header", c.c_int, ptr, c.POINTER(ptr))
    bind("entry_pathname_w", c.c_wchar_p, ptr)
    bind("entry_filetype", c.c_uint, ptr)
    bind("entry_hardlink", ptr, ptr)
    bind("entry_symlink", ptr, ptr)
    bind("entry_is_encrypted", c.c_int, ptr)
    bind("entry_size", c.c_int64, ptr)
    bind("read_data", c.c_ssize_t, ptr, ptr, c.c_size_t)
    bind("read_free", c.c_int, ptr)
    return lib


def rar4_checksums(mapped):
    # Some libarchive versions skip the final CRC comparison for stored RAR4
    # members. Read the expected CRC from each FILE_HEAD in physical order.
    if mapped[:7] != b"Rar!\x1a\x07\0":
        raise ValueError("Invalid RAR signature")
    offset = 7
    while offset < len(mapped):
        kind, flags, header_size = struct.unpack_from("<BHH", mapped, offset + 2)
        if header_size < 7 or offset + header_size > len(mapped):
            raise ValueError("Invalid RAR header")
        if kind == 0x7b:  # ENDARC_HEAD
            return
        if kind == 0x73 and flags & 0x81:
            raise ValueError("Multipart or encrypted RAR")
        data_size = 0
        if flags & 0x8000 or kind in (0x74, 0x7a):
            data_size, = struct.unpack_from("<I", mapped, offset + 7)
            if kind in (0x74, 0x7a) and flags & 0x100:
                high, = struct.unpack_from("<I", mapped, offset + 32)
                data_size += high << 32
        if offset + header_size + data_size > len(mapped):
            raise ValueError("Truncated RAR data")
        if kind == 0x74:  # FILE_HEAD
            if header_size < 32 or flags & 7:  # split before/after, encrypted
                raise ValueError("Unsupported RAR member")
            yield struct.unpack_from("<I", mapped, offset + 16)[0]
        offset += header_size + data_size


def check_rar5_header(mapped):
    # The first block after the signature starts with CRC32, then vints.
    # Do not let a decoder treat one complete-looking volume as a full archive.
    position = 12

    def vint():
        nonlocal position
        value = 0
        for shift in range(0, 64, 7):
            part = mapped[position]
            position += 1
            value |= (part & 0x7f) << shift
            if not part & 0x80:
                return value
        raise ValueError("Invalid RAR5 integer")

    vint()  # header size, validated by libarchive
    if vint() != 1:  # MAIN, never an encryption block
        raise ValueError("Encrypted or invalid RAR5")
    flags = vint()
    if flags & 1:
        vint()  # extra area size
    if flags & 2 or vint() & 3:
        raise ValueError("Multipart or invalid RAR5")


def extract_members(source, folder, format_name):
    lib = reader(format_name)
    entry = c.c_void_p()
    buf = c.create_string_buffer(BLOCK)
    remaining = MAX_BYTES
    # A private mapping provides seekable input for solid 7z archives, including on
    # Windows where the Python and libarchive runtimes can have different fd tables.
    with mmap.mmap(source.fileno(), 0, access=mmap.ACCESS_COPY) as mapped:
        if format_name == "rar5":
            check_rar5_header(mapped)
        checksums = rar4_checksums(mapped) if format_name == "rar" else None
        archive = lib.archive_read_new()
        if not archive:
            raise MemoryError("Could not allocate archive reader")
        try:
            support = getattr(lib, "archive_read_support_format_" + format_name)
            address = c.addressof(c.c_char.from_buffer(mapped))
            if support(archive) != 0 or lib.archive_read_open_memory(archive, address, len(mapped)) != 0:
                raise ValueError("Invalid archive")
            for index in range(MAX_ENTRIES + 1):
                result = lib.archive_read_next_header(archive, c.byref(entry))
                if result == 1:  # ARCHIVE_EOF
                    if checksums is not None and next(checksums, None) is not None:
                        raise ValueError("Incomplete RAR archive")
                    return
                if result != 0 or index == MAX_ENTRIES:
                    raise ValueError("Invalid or oversized archive")
                name = lib.archive_entry_pathname_w(entry)
                mode = stat.S_IFMT(lib.archive_entry_filetype(entry))
                size = lib.archive_entry_size(entry)
                if (not name or mode not in (stat.S_IFDIR, stat.S_IFREG)
                        or lib.archive_entry_hardlink(entry) or lib.archive_entry_symlink(entry)
                        or lib.archive_entry_is_encrypted(entry) or not 0 <= size <= remaining):
                    raise ValueError("Unsupported archive member")
                target = destination(folder, name)
                expected_crc = next(checksums) if checksums is not None else None
                if mode == stat.S_IFDIR:
                    if size:
                        raise ValueError("Invalid directory size")
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                remaining -= size
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open("xb") as output:
                    written = 0
                    crc = 0
                    while True:
                        count = lib.archive_read_data(archive, buf, BLOCK)
                        if count < 0 or written + count > size:
                            raise ValueError("Invalid archive data")
                        if count == 0:
                            break
                        chunk = buf[:count]
                        output.write(chunk)
                        if expected_crc is not None:
                            crc = zlib.crc32(chunk, crc)
                        written += count
                    if written != size:
                        raise ValueError("Truncated archive member")
                    if expected_crc is not None and crc != expected_crc:
                        raise ValueError("Archive checksum mismatch")
        finally:
            lib.archive_read_free(archive)


def copy_limited(source, output, limit):
    total = 0
    while chunk := source.read(BLOCK):
        total += len(chunk)
        if total > limit:
            raise ValueError("Archive exceeds extraction limit")
        output.write(chunk)
    return total


class TarHeader(tarfile.TarInfo):
    @classmethod
    def frombuf(cls, buf, encoding, errors):
        header = super().frombuf(buf, encoding, errors)
        if header.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE):
            # tarfile consumes extension records internally before yielding a member.
            if (header.type not in (tarfile.XHDTYPE, tarfile.XGLTYPE, tarfile.GNUTYPE_LONGNAME,
                                    tarfile.SOLARIS_XHDTYPE) or not 0 <= header.size <= 1024**2):
                raise ValueError("Unsupported TAR header")
        return header


def extract_tar(source, folder):
    remaining = MAX_BYTES
    with tarfile.open(fileobj=source, mode="r:", tarinfo=TarHeader) as archive:
        for index, member in enumerate(archive):
            # tarfile caches past headers for lookup by name. This reader only
            # uses the current TarInfo and never resolves archive links.
            archive.members.clear()
            if index >= MAX_ENTRIES or not 0 <= member.size <= remaining or member.sparse is not None:
                raise ValueError("Invalid or oversized TAR member")
            target = destination(folder, member.name)
            if member.isdir() and not member.size:
                target.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                remaining -= member.size
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as data, target.open("xb") as output:
                    if copy_limited(data, output, member.size) != member.size:
                        raise ValueError("Truncated TAR member")
            else:
                raise ValueError("Unsupported TAR entry")
        # tarfile may silently stop at a bad header following an otherwise valid
        # member. Require an end marker before publishing anything.
        source.seek(archive.offset)
        if source.read(512) != bytes(512):
            raise ValueError("Missing TAR end marker")


def gunzip(source, output):
    if source.peek(2)[:2] != b"\x1f\x8b":
        raise ValueError("Invalid gzip signature")
    with gzip.GzipFile(fileobj=source, mode="rb") as stream:
        copy_limited(stream, output, MAX_BYTES)


def extract(source, folder, name):
    suffix = Path(name).suffix.lower()
    if name.lower().endswith((".tar.gz", ".tgz")):
        # Consume all gzip members and verify their trailers before opening the tar.
        with tempfile.TemporaryFile(dir=folder) as tar:
            gunzip(source, tar)
            tar.seek(0)
            extract_tar(tar, folder)
    elif suffix == ".gz":
        with destination(folder, name[:-3]).open("xb") as output:
            gunzip(source, output)
    elif suffix == ".tar":
        extract_tar(source, folder)
    elif suffix in (".rar", ".7z"):
        format_name = suffix[1:]
        if suffix == ".7z":
            format_name = "7zip"
        elif suffix == ".rar" and source.peek(8)[:8] == b"Rar!\x1a\x07\x01\x00":
            format_name = "rar5"
        extract_members(source, folder, format_name)
    else:
        raise ValueError("Unsupported archive")


if __name__ == "__main__":
    os.umask(0o077)
    extract(sys.stdin.buffer, Path(sys.argv[1]), sys.argv[2])
