"""Offline SQLite erasure on a private FD snapshot, with recoverable publication."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat

from engine.project_layout import chat_scratch


def fingerprint(info):
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]


def read_private(path):
    descriptor = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('Native SQLite data must be a private regular file.')
        with os.fdopen(os.dup(descriptor), 'rb') as stream:
            data = stream.read()
        current = path.lstat()
        if path.resolve() != path or fingerprint(info) != fingerprint(current):
            raise BlockingIOError('Native SQLite source changed during snapshot.')
        return data, fingerprint(info)
    finally:
        os.close(descriptor)


def sync_folder(folder):
    descriptor = os.open(folder, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def erase(path, identities, projections, owner, edit):
    from engine.native_runtime_delete import NativeFileInUse, _writers_released
    tag = hashlib.sha256(str(path.relative_to(owner)).encode()).hexdigest()[:32]
    stage = chat_scratch(owner) / ('.subagent-sqlite-' + tag + '.tmp')
    if stage.exists() and (stage.resolve() != stage or not stage.is_dir()):
        raise ValueError('Unsafe SQLite deletion recovery directory.')
    receipt = stage / 'receipt.json'
    files = [path, *(Path(str(path) + suffix) for suffix in ('-wal', '-shm', '-journal'))]
    if any(item.exists() and not _writers_released(item) for item in files):
        if receipt.exists():
            # WAL removal may already have started. Finish publication before
            # allowing another provider to open this database.
            raise BlockingIOError('Native SQLite recovery is waiting for open handles.')
        raise NativeFileInUse('Native SQLite still has open handles; cleanup resumes after release.')
    if not receipt.exists():
        if stage.exists():
            shutil.rmtree(stage)
        stage.mkdir(mode=0o700)
        try:
            observed = {}
            for source in files:
                if not source.exists():
                    continue
                data, identity = read_private(source)
                observed[source.name] = identity
                # SQLite recreates SHM from its WAL. Never copy shared locks.
                if not source.name.endswith('-shm'):
                    target = stage / source.name
                    with target.open('xb') as stream:
                        stream.write(data)
                        stream.flush()
                        os.fsync(stream.fileno())
            private = stage / path.name
            mapped = {(private, identity): content for (database, identity), content in (projections or {}).items() if database == path}
            edit(private, identities, mapped)
            content = private.read_bytes()
            proposal = {'source': str(path.relative_to(owner)), 'files': observed,
                        'cleanedHash': hashlib.sha256(content).hexdigest()}
            with receipt.open('x') as stream:
                json.dump(proposal, stream)
                stream.flush()
                os.fsync(stream.fileno())
            sync_folder(stage)
            sync_folder(stage.parent)
        except BaseException:
            if not receipt.exists():
                shutil.rmtree(stage)
            raise
    proposal = json.loads(read_private(receipt)[0])
    if proposal.get('source') != str(path.relative_to(owner)):
        raise ValueError('SQLite deletion recovery source changed.')
    # Source files are never opened by SQLite: even an ABA path substitution
    # during connect can affect only our host-private staging copy.
    main, main_id = read_private(path)
    already_published = hashlib.sha256(main).hexdigest() == proposal['cleanedHash']
    if not already_published and main_id != proposal['files'].get(path.name):
        raise BlockingIOError('Native SQLite source changed before publication.')
    for sidecar in files[1:]:
        if sidecar.exists():
            _, identity = read_private(sidecar)
            if identity != proposal['files'].get(sidecar.name):
                raise BlockingIOError('Native SQLite sidecar changed before publication.')
    # Receipt + cleaned database are durable BEFORE removing the original WAL.
    # A crash here is completed by the next retry before a provider may start.
    for sidecar in files[1:]:
        sidecar.unlink(missing_ok=True)
    if not already_published:
        private = stage / path.name
        if hashlib.sha256(read_private(private)[0]).hexdigest() != proposal['cleanedHash']:
            raise ValueError('SQLite deletion recovery snapshot changed.')
        os.replace(private, path)
    sync_folder(path.parent)
    shutil.rmtree(stage)
    sync_folder(stage.parent)
