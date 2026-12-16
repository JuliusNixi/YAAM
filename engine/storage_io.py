"""Atomic JSON snapshots and interprocess locks used by local engine clients."""
import errno
import json
import os
import stat
import tempfile
import threading
import unicodedata
import weakref
from collections import deque
from contextlib import contextmanager
from pathlib import Path


_directory_locks = weakref.WeakValueDictionary()
_registry_lock = threading.Lock()


class _DirectoryAccess:
    def __init__(self):
        self.condition = threading.Condition()
        self.waiters = deque()
        self.readers = 0
        self.writing = False

    @contextmanager
    def hold(self, write):
        waiter = object()
        with self.condition:
            self.waiters.append(waiter)
            try:
                self.condition.wait_for(lambda: self.waiters[0] is waiter and not self.writing
                                        and (not write or not self.readers))
                if write:
                    self.writing = True
                else:
                    self.readers += 1
            finally:
                self.waiters.remove(waiter)
                self.condition.notify_all()
        try:
            yield
        finally:
            with self.condition:
                if write:
                    self.writing = False
                else:
                    self.readers -= 1
                self.condition.notify_all()


def directory_lock(path, *, write=True):
    """Coordinate daemon requests while a directory tree is being changed."""
    directory = Path(path).absolute()
    # An existing directory can have several case or Unicode spellings. A
    # creator also needs a key before its directory has an inode.
    try:
        directory = directory.resolve()
        info = directory.stat()
        key = (info.st_dev, info.st_ino)
    except (OSError, RuntimeError, ValueError):
        key = None
    spelling = unicodedata.normalize("NFC", str(directory).casefold())
    with _registry_lock:
        lock = _directory_locks.get(key) or _directory_locks.get(spelling)
        if lock is None:
            lock = _DirectoryAccess()
        _directory_locks[key or spelling] = lock
        return lock.hold(write)


def exclusive_lock(path):
    return file_lock(path, shared=False)


@contextmanager
def file_lock(path, *, shared):
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    if Path(path).is_symlink():
        raise ValueError("Invalid lock file.")
    fd = os.open(path, flags, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Invalid lock file.")
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(fd, msvcrt.LK_RLCK if shared else msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(fd, fcntl.LOCK_SH if shared else fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def atomic_json(path, value, *, ensure_ascii=True, replace=True, indent=2):
    from engine.chat_archive_paths import staging_dir
    path = Path(path)
    temporary = None
    directory = staging_dir(path)
    # A crashed writer can leave any per-chat sidecar here. Keep its owner in the name.
    prefix = "." + (path.parent.name + ".json" if directory != path.parent else path.name)
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", errors="backslashreplace", prefix=prefix,
                                         dir=directory, delete=False) as stream:
            temporary = Path(stream.name)
            json.dump(value, stream, ensure_ascii=ensure_ascii, indent=indent, allow_nan=False)
            stream.write("\n")
        if replace:
            temporary.replace(path)
        else:
            try:
                os.link(temporary, path)
            except OSError as error:
                if error.errno not in (errno.ENOTSUP, errno.EPERM, errno.ENOSYS):
                    raise
                # Some removable volumes lack hard links. Exclusive creation
                # still preserves a file saved concurrently by another client.
                payload = temporary.read_bytes()
                with path.open("xb") as target:
                    created = os.fstat(target.fileno())
                    try:
                        target.write(payload)
                        target.flush()
                    except OSError:
                        target.close()
                        if path.exists() and os.path.samestat(created, path.lstat()):
                            path.unlink()
                        raise
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
