# Chat switching performance

Switching between chats used to freeze the UI on transcripts with a few very
large messages (a 22 MB chat with a single 1.9 MB, 526-block message took about
14 s to open and 2.5 s to return to). The work is on the render/switch path, not
on I/O. Four cooperating changes remove the freeze without changing behaviour.

## Rendered-output cache (memory + disk, in the project)

`engine.rendering` is a stateless JSON-lines process: the same payload always
produces the same HTML. `src/main/content-renderer.js` therefore caches rendered
results by a SHA-256 of the payload plus a fingerprint of the `engine/rendering`
sources (so a rendering change invalidates old entries). The cache has an
in-memory LRU shared across every chat pane and an on-disk tier under the
project's `YAAM-data/.render-cache`, wired from `main.js` when a project opens
and cleared when it closes. A message is rendered through Python once, ever;
returning to a chat, or reopening it in a later session, reuses the stored HTML.
The previous per-pane `WeakMap` was lost whenever a pane was evicted, so heavy
chats were re-rendered from scratch on every visit.

## Parallel render workers

The renderer used a single persistent Python worker with all requests
serialized. `content-renderer.js` now keeps a small pool (up to four) of the
identical stateless workers, so background prewarming and any concurrent
rendering run in parallel. A single sequential render still reuses one worker,
so the common case spawns no extra processes.

## Viewport-only hydration for heavy transcripts

`chat-thread-window.js` hydrated every message when a chat had 48 or fewer of
them. A chat can be small in count yet huge in bytes, so that built the whole
DOM on each open. `initialHydration` now takes a `heavy` flag: above 4 MB
(`HEAVY_THREAD_BYTES` in `chat.js`, measured with an early-stopping byte scan)
only a tight window around the reading position is hydrated, and the rest stay
as light deferred placeholders that hydrate on scroll through the existing
`IntersectionObserver`. The flag is applied both on first render (`renderThread`)
and when returning to a mounted pane (`hydrateReadingWindow`); the latter had
kept rebuilding every bubble on return.

## Wider, pinned-aware pane residency

`chat-workspace.js` kept only 4 parked panes within 32 MB, so a heavy chat (its
DOM alone exceeds that) was always evicted and rebuilt on return. The budget is
now 8 panes / 256 MB and pinned chats are retained first, so recently viewed and
pinned chats stay mounted and switching back to them is immediate.

## Result (22 MB chat, single 1.9 MB message)

| Switch | Before | After |
| --- | --- | --- |
| First open, empty cache | ~14.9 s | ~4.1 s |
| Return within a session | ~2.5 s | ~0.15 s |
| Reopen after restart (disk cache) | ~14.9 s | ~1.1 s |
| Light chat | ~0.08 s | ~0.08 s |

The remaining first-open cost is the one large in-view message plus the initial
transcript transfer; it is paid once and then served from the cache.
