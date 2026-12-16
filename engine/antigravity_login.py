"""Keep the Antigravity sign-in in the user's own store while ``agy`` runs in a private home.

YAAM starts every ``agy`` process with ``HOME`` set to a private folder that is
deleted when the process ends (see
:func:`engine.antigravity.isolated_environment`). The CLI keeps its login in
the macOS keychain, which that home shares through ``Library/Keychains``.

When a keychain operation fails or times out, the CLI falls back to a token
file under ``$HOME`` and clears the keychain entry, so that the two stores
cannot disagree (agy 1.5, ``codeassistclient.compositeTokenStorage``:
``fallbackSaveTokenToFile`` then ``removeKeyringQuietly``). A write fails,
for instance, when several CLIs renew the same expired token at once and
their ``security`` updates collide on the one keychain item. In a private
home that fallback was a logout: the renewed token went to a file that YAAM
deleted together with the home, after the keychain entry had been removed,
so YAAM and the terminal alike asked to sign in again.

Two measures prevent it:

* the private home's token files and keyring markers are links to the user's
  own files (:func:`share_login`). Whatever the CLI writes there lands where
  every CLI of the user, YAAM's and the terminal's, reads it; and a CLI whose
  keychain entry is missing finds the token in that file, as it does in the
  terminal. A token the CLI still writes as a new private file (after
  replacing a link) is saved there before the home is deleted
  (:func:`publish_login`), unless the user's file was removed meanwhile, as
  a sign-out does.
* CLI starts that may renew the token take turns (:func:`startup_turn`), so
  YAAM's own bursts of reports and chats do not race on the keychain.

The paths are the CLI's own, relative to ``$HOME``: ``NewCLITokenStorage``
keeps ``<data dir>/<product>-oauth-token`` and the marker
``<data dir>/cache/<product>-keyring-unavailable`` with the data dir
``.gemini/antigravity-cli`` and the product ``antigravity``; the language
server's storage (``NewFileTokenStorage`` and ``DefaultKeyringMarkerPath``)
uses ``.gemini/jetski-standalone-oauth-token`` and
``.gemini/cache/antigravity-keyring-unavailable``.
"""

from contextlib import contextmanager, suppress
import os
from pathlib import Path
import sys
import tempfile
import threading
import time

from engine.errors import EngineError


class SignInRequired(EngineError):
    """The CLI presented its login picker before accepting input."""


# Files holding the login itself: shared, and saved back if written privately.
TOKEN_FILES = (
    ".gemini/antigravity-cli/antigravity-oauth-token",
    ".gemini/jetski-standalone-oauth-token",
)
# "The keychain timed out recently, use the file": shared for reading only,
# since the CLI replaces a marker with a renamed temporary file.
KEYRING_MARKERS = (
    ".gemini/antigravity-cli/cache/antigravity-keyring-unavailable",
    ".gemini/cache/antigravity-keyring-unavailable",
)

# A CLI that starts after a quiet period may renew the expired access token
# (it lives one hour) and write it to the keychain within its first second.
# That start runs alone for up to STARTUP_HOLD seconds, or until its process
# ends; starts within STARTUP_WINDOW seconds of it find the token fresh and
# run side by side. Nobody waits longer than STARTUP_WAIT.
STARTUP_WINDOW = 120.0
STARTUP_HOLD = 5.0
STARTUP_WAIT = 15.0
STARTUP_LOCK = "Library/Caches/YAAM/antigravity-startup.lock"


def share_login(private, home=None):
    """Link the private home's login files to the user's; returns the linked relative paths.

    A link is made only where the user's folder already exists: YAAM never
    creates folders in the user's home for a CLI that never signed in there.
    The link may point to a file that does not exist yet; the CLI creates it
    there if it falls back to file storage.
    """
    private = Path(private)
    home = Path(home) if home is not None else Path.home()
    linked = []
    for relative in TOKEN_FILES + KEYRING_MARKERS:
        target = home / relative
        link = private / relative
        if not target.parent.is_dir() or os.path.lexists(link):
            continue
        try:
            link.parent.mkdir(parents=True, exist_ok=True)
            link.symlink_to(target)
        except OSError:
            # Without symbolic links (Windows without the privilege), start
            # from a private copy of the token; publish_login saves it back.
            if relative in TOKEN_FILES:
                with suppress(OSError):
                    if target.is_file():
                        _write_private(link, target.read_bytes())
            continue
        linked.append(relative)
    return linked


def login_snapshot(home=None):
    """The token files present in the user's home now, for :func:`publish_login`."""
    home = Path(home) if home is not None else Path.home()
    present = set()
    for relative in TOKEN_FILES:
        with suppress(OSError):
            if (home / relative).is_file():
                present.add(relative)
    return frozenset(present)


def publish_login(private, home=None, existed=()):
    """Save tokens the CLI wrote as private files into the user's files; returns the relative paths saved.

    Links are left alone: what the CLI wrote through them is already in the
    user's file. A private file is saved when the user's file is missing, or
    older and different. A user's file that was there when the home was made
    (*existed*, from :func:`login_snapshot`) and is gone now was removed on
    purpose, by a sign-out or by a CLI that moved the login back to the
    keychain: it is not brought back. Nothing in the user's home is ever
    deleted.
    """
    private = Path(private)
    home = Path(home) if home is not None else Path.home()
    published = []
    for relative in TOKEN_FILES:
        source = private / relative
        try:
            if source.is_symlink() or not source.is_file():
                continue
            data = source.read_bytes()
            modified = source.stat().st_mtime_ns
        except OSError:
            continue
        if not data.strip():
            continue
        target = home / relative
        try:
            if target.is_symlink():
                target = target.resolve()
            if target.is_file():
                if target.read_bytes() == data or target.stat().st_mtime_ns > modified:
                    continue
            elif relative in existed:
                continue
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            _replace(target, data)
        except OSError:
            continue
        published.append(relative)
    return published


def _write_private(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(data)


def _replace(target, data):
    """Write *data* to *target* through an owner-only temporary file and a rename."""
    descriptor, temporary = tempfile.mkstemp(prefix="." + target.name + ".", dir=target.parent)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, target)
    except BaseException:
        with suppress(OSError):
            os.unlink(temporary)
        raise


class _NoTurn:
    """A start that does not need to wait for others."""

    def watch(self, process):
        pass


class _Turn:
    """Exclusive start: held until the watched process ends or the hold expires."""

    def __init__(self, descriptor, hold):
        self._descriptor = descriptor
        self._deadline = time.monotonic() + hold
        self._process = None
        self._done = threading.Event()
        self._closing = threading.Lock()
        threading.Thread(target=self._hold, name="agy-startup-turn", daemon=True).start()

    def watch(self, process):
        """Keep the turn after the block until *process* ends (at most until the hold expires)."""
        self._process = process

    @property
    def watching(self):
        return self._process is not None

    def _hold(self):
        while not self._done.wait(0.05):
            if time.monotonic() >= self._deadline or _ended(self._process):
                break
        self.release()

    def release(self):
        with self._closing:
            descriptor, self._descriptor = self._descriptor, None
        self._done.set()
        if descriptor is not None:
            _unlock(descriptor)


def _ended(process):
    if process is None:
        return False
    try:
        return process.poll() is not None
    except Exception:  # noqa: BLE001 - a process we cannot query no longer needs the turn
        return True


def _unlock(descriptor):
    import fcntl
    with suppress(OSError):
        fcntl.flock(descriptor, fcntl.LOCK_UN)
    with suppress(OSError):
        os.close(descriptor)


def _take_turn(home=None):
    """A _Turn when this start must run alone, or None when it may start at once."""
    if sys.platform != "darwin":
        return None  # only the macOS keychain is shared with the private homes
    home = Path(home) if home is not None else Path.home()
    if not (home / "Library/Keychains").is_dir():
        return None
    import fcntl
    path = home / STARTUP_LOCK
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        descriptor = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    except OSError:
        return None
    deadline = time.monotonic() + STARTUP_WAIT
    while True:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError:
            if time.monotonic() >= deadline:
                # Never keep a chat or a report waiting on a stuck start.
                with suppress(OSError):
                    os.close(descriptor)
                return None
            time.sleep(0.05)
    try:
        now = time.time()
        # A stamp up to a second ahead is a start just made (or a small clock
        # step); one further ahead is from a clock set back: take the turn.
        if -1.0 <= now - _last_start(descriptor) < STARTUP_WINDOW:
            _unlock(descriptor)
            return None
        os.ftruncate(descriptor, 0)
        os.pwrite(descriptor, f"{os.getpid()}:{now:.6f}".encode("ascii"), 0)
    except OSError:
        _unlock(descriptor)
        return None
    return _Turn(descriptor, STARTUP_HOLD)


def _last_start(descriptor):
    try:
        text = os.pread(descriptor, 64, 0).decode("ascii", "replace")
        return float(text.rsplit(":", 1)[-1])
    except (OSError, ValueError):
        return 0.0


@contextmanager
def startup_turn(home=None):
    """Start an ``agy`` process in turn with the others that may renew the login.

    Wrap the launch. The turn ends with the block, unless the block hands the
    started process to ``turn.watch(process)``: then it lasts until that
    process ends. Either way it ends after ``STARTUP_HOLD`` seconds at most.
    """
    turn = _take_turn(home)
    if turn is None:
        yield _NoTurn()
        return
    try:
        yield turn
    finally:
        if not turn.watching:
            turn.release()
