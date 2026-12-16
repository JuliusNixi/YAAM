"""Lifetime reader lease: shared native stores may be rewritten only offline."""
from contextlib import contextmanager
import os
import stat

from engine.project_layout import chat_dir


def lock_descriptor(descriptor, *, exclusive):
    """Wait for a shared reader lease or try a writer lease once."""
    if os.name != "nt":
        import fcntl
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB if exclusive else fcntl.LOCK_SH)
        return
    import ctypes
    from ctypes import wintypes
    import msvcrt

    class Overlapped(ctypes.Structure):
        _fields_ = [("internal", ctypes.c_size_t), ("internalHigh", ctypes.c_size_t),
                    ("offset", wintypes.DWORD), ("offsetHigh", wintypes.DWORD), ("event", wintypes.HANDLE)]

    lock = ctypes.WinDLL("kernel32", use_last_error=True).LockFileEx
    lock.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
                     ctypes.POINTER(Overlapped)]
    lock.restype = wintypes.BOOL
    # LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY for writers.
    if not lock(msvcrt.get_osfhandle(descriptor), 3 if exclusive else 0, 0, 1, 0, ctypes.byref(Overlapped())):
        error = ctypes.get_last_error()
        if exclusive and error == 33:  # ERROR_LOCK_VIOLATION
            raise BlockingIOError("Native runtime lease is in use.")
        raise ctypes.WinError(error)


@contextmanager
def lease(scope, *, exclusive=False):
    owner = chat_dir(scope['root'], scope.get('subagent_parent_chat_id') or scope['chat_id'])
    if not owner.is_dir():
        from engine.chat_catalog import deleted
        if deleted(owner / (owner.name + ".json")):
            raise ValueError("The conversation was deleted.")
        owner.mkdir(parents=True, exist_ok=True)
    if owner.resolve() != owner:
        raise ValueError('Unsafe native runtime lease directory.')
    # flock can lock the directory itself. The kernel releases the lease
    # even if the process is killed. No unlink/reopen race between readers.
    if os.name == "nt":
        from engine.chat_archive_paths import metadata_dir
        path = metadata_dir(owner.parent, create=True) / (owner.name + "-runtime.lock")
        if path.is_symlink():
            raise ValueError('Unsafe native runtime lease.')
        descriptor = os.open(path, os.O_CREAT | os.O_RDWR | os.O_TEMPORARY, 0o600)
    else:
        descriptor = os.open(owner, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(descriptor)
        if os.name == "nt" and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
            raise ValueError('Unsafe native runtime lease.')
        lock_descriptor(descriptor, exclusive=exclusive)
        yield
    finally:
        os.close(descriptor)
