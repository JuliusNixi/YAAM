"""Deferred workflow starts driven by the system clock.

A full workflow run may carry a start time. The engine process is spawned
immediately, records the run as ``scheduled`` and sleeps until the wall clock
reaches that moment; only then does the ordinary execution begin. The clock is
re-read on every step, so suspended machines and clock adjustments are
honored, and a Stop request recorded in the run state ends the wait.
"""
import re
import time
from datetime import datetime, timedelta, timezone

from engine.errors import EngineError

# The designer validates the chosen time against its own clock a moment before
# the engine process starts. A time that slipped into the past by no more than
# this many seconds while the process was spawning starts immediately instead
# of failing; anything older is rejected as a past start time.
START_AT_GRACE_SECONDS = 5.0

# How often the wait loop re-reads the clock and the run state.
WAIT_STEP_SECONDS = 1.0

INVALID_START_AT = "Choose a valid start time."
PAST_START_AT = "The start time is in the past."

_ISO = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6})\d*)?)?"
    r"\s*(Z|z|[+-]\d{2}:?\d{2})?$"
)


def parse_start_at(value):
    """Return an aware UTC ``datetime`` for an ISO 8601 start time.

    ``None`` means "start now" and is returned unchanged. Accepted forms are
    ``2026-09-22T15:00:00Z``, explicit offsets such as ``+02:00``, optional
    fractional seconds and naive values, which are read as local system time.
    Anything else raises ``EngineError``.
    """
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise EngineError(INVALID_START_AT)
    match = _ISO.match(value.strip())
    if not match:
        raise EngineError(INVALID_START_AT)
    year, month, day, hour, minute = (int(match.group(index)) for index in range(1, 6))
    second = int(match.group(6) or 0)
    micro = int((match.group(7) or "0").ljust(6, "0"))
    zone = match.group(8)
    try:
        if not zone:
            local = datetime(year, month, day, hour, minute, second, micro)
            return local.astimezone(timezone.utc)
        if zone in ("Z", "z"):
            tz = timezone.utc
        else:
            digits = zone[1:].replace(":", "")
            offset = timedelta(hours=int(digits[:2]), minutes=int(digits[2:]))
            if offset > timedelta(hours=23, minutes=59):
                raise ValueError("utc offset out of range")
            tz = timezone(offset if zone[0] == "+" else -offset)
        return datetime(year, month, day, hour, minute, second, micro, tzinfo=tz).astimezone(
            timezone.utc
        )
    except (ValueError, OverflowError, OSError) as error:
        raise EngineError(INVALID_START_AT) from error


def format_start_at(moment):
    """Canonical UTC form stored in run records: ``YYYY-MM-DDTHH:MM:SSZ``."""
    return (
        moment.astimezone(timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )


def is_past(moment, now=time.time, grace=START_AT_GRACE_SECONDS):
    """True when ``moment`` lies more than ``grace`` seconds before ``now()``."""
    return moment.timestamp() < now() - grace


def seconds_until(moment, now=time.time):
    return moment.timestamp() - now()


def wait_until(moment, should_stop=None, now=time.time, sleep=time.sleep, step=WAIT_STEP_SECONDS):
    """Block until the system clock reaches ``moment``.

    Returns ``True`` once the time has arrived and ``False`` as soon as
    ``should_stop()`` reports that the run was cancelled while waiting.
    """
    while True:
        remaining = seconds_until(moment, now)
        if remaining <= 0:
            return True
        if should_stop is not None and should_stop():
            return False
        sleep(min(remaining, step))
