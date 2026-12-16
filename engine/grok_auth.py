"""Grok credential upkeep for usage reads, connection checks and CLI launches.

The grok CLI signs in through OpenID Connect and keeps the session in
``~/.grok/auth.json``: an access token that lives six hours, next to a refresh
token. The CLI renews the pair only while it runs a turn, so a token read as it
is stored fails with ``HTTP 401`` a few idle hours after the last turn.

Renewing it here follows the CLI's own protocol, because the identity provider
rotates refresh tokens and revokes the successor when an old one is presented
again (grok-build: xai-grok-login/src/manager/lock.rs, refresh_chain.rs and
storage.rs):

* the advisory lock ``auth.json.lock`` next to the file is held for the whole
  exchange and never deleted; the holder stamps ``PID:UNIX_TS`` into it;
* the store is re-read under the lock, and a sibling's newer token is adopted
  instead of spending the refresh token a second time;
* a token is renewed five minutes before it expires, as the CLI does;
* the store is published through an owner-only temporary file and a rename.

CLI processes that YAAM starts in isolated homes receive ``GROK_AUTH_PATH``
(see :func:`credential_env`) so they read, lock and renew this same file
instead of a private copy whose renewals would vanish with the home.
"""

import base64
import contextlib
import json
import math
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

from engine.errors import EngineError

LOCK_FILE_NAME = "auth.json.lock"
EARLY_INVALIDATION = 300  # seconds before expiry at which the CLI renews
TOKEN_TTL = timedelta(days=30)  # the CLI's fallback for entries without expires_at
LOCK_TIMEOUT = 10.0  # AUTH_LOCK_TIMEOUT of the CLI
HTTP_TIMEOUT = 15
# The CLI's refresh_retry_policy: up to three attempts on transient failures,
# 200 ms to 2 s apart. A lost reply is recovered by presenting the refresh
# token again at once, while the identity provider still accepts it.
EXCHANGE_ATTEMPTS = 3
EXCHANGE_DELAYS = (0.2, 2.0)
PROXY_BASE = "https://cli-chat-proxy.grok.com/v1"
TOKEN_HEADER = "xai-grok-cli"
LOGIN_REQUIRED = 'Grok login has expired. Run "grok login" in a terminal and try again.'
UNAVAILABLE = "Could not load usage."
_TIER = re.compile(r"[^\W_][\w +()./-]{0,79}")
_NO_TIER = re.compile(r"(?i)unknown|unspecified|none|null")
_discovery = {}


class GrokAuthError(EngineError):
    """The stored session could not be used; ``login_required`` asks for grok login."""

    def __init__(self, message, *, login_required=False):
        super().__init__(message)
        self.login_required = login_required


class BillingError(Exception):
    def __init__(self, status):
        super().__init__(f"HTTP {status}")
        self.status = status


def grok_home():
    return Path(os.environ.get("GROK_HOME") or Path.home() / ".grok").expanduser()


def auth_path():
    """The credential file, honouring the CLI's own GROK_AUTH_PATH override."""
    override = os.environ.get("GROK_AUTH_PATH", "").strip()
    return Path(override).expanduser() if override else grok_home() / "auth.json"


def credential_env():
    """Environment for a CLI started in an isolated home: share the real credential."""
    return {"GROK_AUTH_PATH": str(auth_path())}


# ----------------------------------------------------------------- the store


def _read_store(path):
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    except OSError as error:
        raise GrokAuthError(f"Could not read {path.name}: {error}") from error
    if not text.strip():
        return {}
    try:
        store = json.loads(text)
    except ValueError as error:
        raise GrokAuthError(f"{path.name} is not valid JSON: {error}") from error
    if not isinstance(store, dict):
        raise GrokAuthError(f"{path.name} does not contain a credential store.")
    return store


def _select(store):
    """The (scope, entry) pair the CLI would use: an OIDC session first."""
    usable = [(scope, entry) for scope, entry in store.items()
              if isinstance(entry, dict) and isinstance(entry.get("key"), str) and entry["key"]
              and str(entry.get("auth_mode", "")).lower().replace("_", "") != "weblogin"]
    for scope, entry in usable:
        if str(entry.get("auth_mode", "")).lower() == "oidc":
            return scope, entry
    return usable[0] if usable else (None, None)


def _write_store(path, store):
    """Publish like the CLI: owner-only temporary file, fsync, atomic rename."""
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{int(time.time() * 1000)}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            os.chmod(tmp, 0o600)
            handle.write(json.dumps(store, indent=2, ensure_ascii=False))
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except OSError as error:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise GrokAuthError(f"Could not write {path.name}: {error}") from error
    with contextlib.suppress(OSError):
        os.chmod(path, 0o600)


# ------------------------------------------------------------------ the lock


def _try_lock(fd):
    if sys.platform == "win32":  # pragma: no cover - exercised on Windows only
        import msvcrt
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def _unlock(fd):
    if sys.platform == "win32":  # pragma: no cover - exercised on Windows only
        import msvcrt
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    else:
        import fcntl
        fcntl.flock(fd, fcntl.LOCK_UN)


@contextlib.contextmanager
def _locked(path, timeout):
    """Hold the CLI's advisory lock; yields False when a sibling kept it too long."""
    lock_path = path.with_name(LOCK_FILE_NAME)
    try:
        fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    except OSError as error:
        raise GrokAuthError(f"Could not open {lock_path.name}: {error}") from error
    held = False
    deadline = time.monotonic() + timeout
    try:
        while True:
            try:
                _try_lock(fd)
                held = True
                break
            except OSError:
                if time.monotonic() >= deadline:
                    break
                time.sleep(0.05)
        if held:
            with contextlib.suppress(OSError):
                os.ftruncate(fd, 0)
                os.lseek(fd, 0, os.SEEK_SET)
                os.write(fd, f"{os.getpid()}:{int(time.time())}".encode("ascii"))
                os.fsync(fd)
        yield held
    finally:
        if held:
            with contextlib.suppress(OSError):
                _unlock(fd)
        os.close(fd)


# ----------------------------------------------------------------- the token


def _now():
    return datetime.now(timezone.utc)


def _format_time(value):
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _parse_time(text):
    if not isinstance(text, str) or not text.strip():
        return None
    value = text.strip()
    if value.endswith(("Z", "z")):
        value = f"{value[:-1]}+00:00"
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _jwt_claims(token):
    parts = token.split(".") if isinstance(token, str) else []
    if len(parts) < 2:
        return {}
    payload = parts[1] + "=" * (-len(parts[1]) % 4)
    try:
        claims = json.loads(base64.urlsafe_b64decode(payload.encode("ascii")))
    except (ValueError, UnicodeDecodeError):
        return {}
    return claims if isinstance(claims, dict) else {}


def expires_at(entry):
    """When the access token stops being accepted, as the CLI computes it."""
    stored = _parse_time(entry.get("expires_at"))
    if stored is not None:
        return stored
    exp = _jwt_claims(entry.get("key")).get("exp")
    if isinstance(exp, (int, float)) and not isinstance(exp, bool) and math.isfinite(exp):
        return datetime.fromtimestamp(exp, timezone.utc)
    created = _parse_time(entry.get("create_time"))
    return created + TOKEN_TTL if created is not None else None


def is_expiring(entry, buffer=EARLY_INVALIDATION):
    """True when the CLI would renew this token now (expired, or expiring within the buffer)."""
    limit = expires_at(entry)
    return limit is not None and _now() >= limit - timedelta(seconds=buffer)


def _post_form(url, fields, timeout=HTTP_TIMEOUT):
    data = urllib.parse.urlencode(fields).encode("ascii")
    request = urllib.request.Request(url, data=data, method="POST", headers={
        "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def _get_json(url, headers, timeout=HTTP_TIMEOUT):
    request = urllib.request.Request(url, headers={"Accept": "application/json", **headers})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def _token_endpoint(issuer):
    if issuer not in _discovery:
        document = _get_json(f"{issuer.rstrip('/')}/.well-known/openid-configuration", {}, 10)
        endpoint = document.get("token_endpoint") if isinstance(document, dict) else None
        if not isinstance(endpoint, str) or not endpoint:
            raise GrokAuthError("The Grok identity provider published no token endpoint.")
        _discovery[issuer] = endpoint
    return _discovery[issuer]


def _exchange_once(endpoint, fields):
    """One POST to the token endpoint, classified like the CLI's refresh_tokens_once."""
    try:
        return _post_form(endpoint, fields)
    except urllib.error.HTTPError as error:
        with error:
            body = error.read().decode("utf-8", "replace") if error.fp else ""
        try:
            code = json.loads(body).get("error")
        except (ValueError, AttributeError):
            code = None
        if code in ("invalid_grant", "invalid_client"):
            raise GrokAuthError(LOGIN_REQUIRED, login_required=True) from None
        raise GrokAuthError(f"Token refresh failed: HTTP {error.code}") from None
    except (urllib.error.URLError, OSError, ValueError) as error:
        raise GrokAuthError(f"Token refresh failed: {error}") from error


def _exchange(entry):
    """Spend the refresh token; the CLI's refresh_tokens request with its retries."""
    refresh_token, issuer, client_id = entry.get("refresh_token"), entry.get("oidc_issuer"), entry.get("oidc_client_id")
    if not all(isinstance(value, str) and value for value in (refresh_token, issuer, client_id)):
        raise GrokAuthError(LOGIN_REQUIRED, login_required=True)
    fields = [("grant_type", "refresh_token"), ("refresh_token", refresh_token), ("client_id", client_id)]
    for name in ("principal_type", "principal_id"):
        if isinstance(entry.get(name), str) and entry[name]:
            fields.append((name, entry[name]))
    endpoint = _token_endpoint(issuer)
    delay = EXCHANGE_DELAYS[0]
    for attempt in range(1, EXCHANGE_ATTEMPTS + 1):
        try:
            tokens = _exchange_once(endpoint, fields)
            break
        except GrokAuthError as error:
            if error.login_required or attempt == EXCHANGE_ATTEMPTS:
                raise
            time.sleep(delay)
            delay = min(delay * 2, EXCHANGE_DELAYS[1])
    access = tokens.get("access_token") if isinstance(tokens, dict) else None
    if not isinstance(access, str) or not access or any(character.isspace() for character in access):
        raise GrokAuthError("The Grok identity provider returned no access token.")
    return tokens


def _renewed(entry, tokens):
    now = _now()
    renewed = dict(entry)
    renewed["key"] = tokens["access_token"]
    if isinstance(tokens.get("refresh_token"), str) and tokens["refresh_token"]:
        renewed["refresh_token"] = tokens["refresh_token"]
    lifetime = tokens.get("expires_in")
    if isinstance(lifetime, (int, float)) and not isinstance(lifetime, bool) and math.isfinite(lifetime) and lifetime > 0:
        renewed["expires_at"] = _format_time(now + timedelta(seconds=lifetime))
    else:
        renewed.pop("expires_at", None)
        exp = expires_at({"key": renewed["key"]})
        if exp is not None:
            renewed["expires_at"] = _format_time(exp)
    renewed["create_time"] = _format_time(now)
    return renewed


def fresh_credential(*, force=False, timeout=None):
    """The stored session with a usable access token, renewed when needed.

    ``force`` renews even a token that does not look expired, after the server
    rejected it; a token rotated meanwhile by a sibling process is adopted.
    """
    path = auth_path()
    scope, entry = _select(_read_store(path))
    if entry is None:
        raise GrokAuthError(LOGIN_REQUIRED, login_required=True)
    if not force and not is_expiring(entry):
        return entry
    with _locked(path, LOCK_TIMEOUT if timeout is None else timeout) as held:
        scope, current = _select(_read_store(path))
        if current is None:
            raise GrokAuthError(LOGIN_REQUIRED, login_required=True)
        if current.get("key") != entry.get("key") and not is_expiring(current, 0):
            return current  # a sibling renewed it: never spend the refresh token twice
        if not held:
            raise GrokAuthError("Another process is renewing the Grok login. Try again in a moment.")
        if not force and not is_expiring(current):
            return current
        renewed = _renewed(current, _exchange(current))
        store = _read_store(path)
        store[scope] = renewed
        _write_store(path, store)
        return renewed


# --------------------------------------------------------------------- usage


def _billing(entry):
    base = (os.environ.get("GROK_CLI_CHAT_PROXY_BASE_URL", "").strip() or PROXY_BASE).rstrip("/")
    headers = {"Authorization": f"Bearer {entry['key']}", "X-XAI-Token-Auth": TOKEN_HEADER}
    if isinstance(entry.get("user_id"), str) and entry["user_id"]:
        headers["x-userid"] = entry["user_id"]
    try:
        return _get_json(f"{base}/billing?format=credits", headers)
    except urllib.error.HTTPError as error:
        error.close()
        raise BillingError(error.code) from None


def parse_billing(data):
    """Bars and plan from the CLI proxy's credits configuration (billing.rs)."""
    payload = data if isinstance(data, dict) else {}
    tier = payload.get("subscription_tier")
    tier = tier.strip() if isinstance(tier, str) else ""
    plan = {"label": tier, "source": "Grok billing"} if tier and _TIER.fullmatch(tier) and not _NO_TIER.fullmatch(tier) else None
    config = payload.get("config") if isinstance(payload.get("config"), dict) else {}
    percent = config.get("creditUsagePercent")
    if isinstance(percent, bool) or not isinstance(percent, (int, float)) or not math.isfinite(percent) or percent < 0:
        return {"ok": False, "bars": [], **({"plan": plan} if plan else {}), "errorKey": UNAVAILABLE}
    period = config.get("currentPeriod") if isinstance(config.get("currentPeriod"), dict) else {}
    resets = period.get("end") or config.get("billingPeriodEnd") or None
    bar = {"kind": "weekly", "percent": min(100, max(0, percent)), "resetsAt": resets, "resetsText": None}
    return {"ok": True, "bars": [bar], **({"plan": plan} if plan else {})}


def _failure(error):
    if isinstance(error, GrokAuthError) and error.login_required:
        return {"ok": False, "bars": [], "errorKey": LOGIN_REQUIRED}
    return {"ok": False, "bars": [], "errorKey": UNAVAILABLE, "detail": str(error)}


def usage():
    """Account usage from the CLI proxy, renewing the session first when it expired."""
    try:
        entry = fresh_credential()
        try:
            data = _billing(entry)
        except BillingError as error:
            if error.status != 401:
                raise
            # Rejected although it did not look expired: renew once, then give up.
            data = _billing(fresh_credential(force=True))
    except BillingError as error:
        if error.status == 401:
            return {"ok": False, "bars": [], "errorKey": LOGIN_REQUIRED}
        return _failure(error)
    except (GrokAuthError, urllib.error.URLError, OSError, ValueError) as error:
        return _failure(error)
    return parse_billing(data)


def connection_status():
    """Whether the CLI is installed and the stored session can be used."""
    from engine.providers import resolve_binary
    if not resolve_binary("grok"):
        return {"ok": False, "installed": False, "connected": False,
                "errorKey": 'The "{command}" command was not found. Install the {name} CLI and try again.',
                "vars": {"command": "grok", "name": "Grok"}}
    try:
        fresh_credential()
    except (GrokAuthError, OSError) as error:
        return {"ok": False, "connected": False, "installed": True, "error": str(error)}
    return {"ok": True, "connected": True, "installed": True}
