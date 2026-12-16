"""Public $EDITOR adapter: replace only AGY's verified restored prompt draft."""
import json
import os
from pathlib import Path
import stat
import sys


def edit(directory, filename):
    root = Path(directory).resolve(strict=True)
    job = json.loads((root / 'editor-job.json').read_text())
    target = Path(filename).absolute()
    homes = [Path(os.environ[key]).resolve(strict=True) for key in ('HOME', 'TMPDIR') if os.environ.get(key)]
    if target.resolve(strict=True) != target or not any(target.is_relative_to(home) for home in homes):
        raise ValueError('The public editor file is outside the isolated native runtime.')
    fd = os.open(target, os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
    with os.fdopen(fd, 'r+b') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('The public editor draft must be a private regular file.')
        raw = stream.read(len(job['expected'].encode()) + 2)
        if raw not in (job['expected'].encode(), (job['expected'] + '\n').encode()):
            raise ValueError('The public editor draft differs from the original first native input.')
        stream.seek(0)
        stream.write(job['replacement'].encode())
        stream.truncate()
        stream.flush()
        os.fsync(stream.fileno())
    (root / 'editor-receipt.json').write_text(json.dumps({'token': job['token'], 'ok': True}))


if __name__ == '__main__':
    try:
        edit(sys.argv[1], sys.argv[2])
    except Exception as error:
        (Path(sys.argv[1]) / 'editor-receipt.json').write_text(json.dumps({'ok': False, 'error': str(error)}))
        sys.exit(1)
