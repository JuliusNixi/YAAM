# Grok session renewal

The Grok CLI signs in through OpenID Connect and keeps the session in `~/.grok/auth.json`: an access token that lives six hours, next to a refresh token. The CLI renews the pair only while it runs a turn. YAAM used to read the stored access token as it was, so the **Usage** page showed `Could not load usage. HTTP 401` a few idle hours after the last Grok turn, and the connector check (`grok models` never renews the token) could report a valid login as expired.

`engine/grok_auth.py` now renews the session the way the CLI itself does, because the identity provider rotates refresh tokens and revokes the successor when an old one is presented again (see `xai-grok-login` in the public `grok-build` repository: `manager/lock.rs`, `manager/refresh_chain.rs`, `storage.rs`):

- The advisory lock `auth.json.lock` next to the file is held for the whole exchange and never deleted; the holder stamps `PID:UNIX_TS` into it, as the CLI does, so a CLI process waiting on the same lock sees a live holder.
- The store is re-read under the lock: a token renewed meanwhile by a sibling process (a terminal `grok`, a chat turn) is adopted instead of spending the refresh token a second time. A lock held for more than ten seconds is reported as a transient failure, never broken.
- A token is renewed five minutes before it expires, as the CLI does, and once more when the proxy rejects a token that did not look expired.
- The store is written through an owner-only temporary file and an atomic rename, pretty-printed like the CLI's own serialization, keeping every other field and the field order.
- A transient failure of the exchange (a timeout, a connection error, a 5xx or 429 reply) is retried up to three times, 200 ms to 2 s apart, as the CLI does: a reply lost on the way is recovered while the identity provider still accepts the token it has just rotated.
- `invalid_grant` or `invalid_client` from the identity provider means the session is dead: the Usage page shows *Grok login has expired. Run "grok login" in a terminal and try again.* Any other failure keeps the stored session and shows *Could not load usage.* with the detail.

The usage read itself moved to Python (`provider-usage` for `grok`, like Antigravity and Qwen): after the renewal it calls the CLI proxy's `billing?format=credits` endpoint with the same headers as the CLI and parses the credits configuration as before (weekly bar from `creditUsagePercent`, plan from `subscription_tier`). The connector check runs the same renewal before `grok models`.

CLI processes that YAAM starts in isolated homes (chat turns, compaction, typing hints) receive `GROK_AUTH_PATH`, the CLI's own override for the credential file, pointing at the shared `~/.grok/auth.json`. They read, lock and renew the real session instead of a private copy or symlink whose renewal would be lost with the home, leaving an already rotated refresh token behind. Tests: `tests/test_grok_auth.py` runs the module against a fake identity provider and proxy on the loopback interface, including a sibling process holding the lock.
