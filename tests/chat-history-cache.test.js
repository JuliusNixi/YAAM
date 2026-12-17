const test = require("node:test");
const assert = require("node:assert/strict");
const { create, DEFAULT_MAX_ENTRIES, DEFAULT_MAX_BYTES, DEFAULT_TTL_MS } = require("../src/renderer/js/chat-history-cache");
const item = (id, changes = {}) => ({ id, updatedAt: "2026-09-16T10:00:00Z", title: id, ...changes });
const result = (id, content = "Fixture", changes = {}) => ({ ok: true,
  chat: { id, messages: [{ role: "assistant", content, status: "running" }] }, ...changes });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test("raw preloads deduplicate and transfer data without touching chat state", async () => {
  const pending = deferred();
  const raw = result("dolphin");
  raw.chat.composerState = { draft: { text: "Not sent" }, queue: { paused: true, pending: [{ id: "queued" }] } };
  const original = structuredClone(raw);
  let loads = 0;
  const cache = create({ load: () => { loads++; return pending.promise; } });
  cache.setCatalog([item("dolphin")]);
  const a = cache.prefetch("dolphin"), b = cache.prefetch("dolphin");
  assert.equal(cache.stats().inFlight, 1);
  pending.resolve(raw);
  assert.deepEqual(await Promise.all([a, b]), [true, true]);
  assert.equal(loads, 1);
  assert.equal(await cache.prefetch("dolphin"), true);
  assert.equal(loads, 1);
  assert.deepEqual(raw, original);
  assert.strictEqual(await cache.get("dolphin"), raw);
  assert.equal(cache.has("dolphin"), false);
  assert.equal(cache.stats().bytes, 0);
  raw.chat.messages[0].status = "cancelled";
  assert.equal(cache.take("dolphin"), null);
});

test("opening a pending preload shares its load and does not retain the consumed response", async () => {
  const wait = deferred();
  let loads = 0;
  const cache = create({ load: () => { loads++; return wait.promise; } });
  cache.setCatalog([item("chat")]);
  const prefetched = cache.prefetch("chat");
  const opened = cache.get("chat");
  const raw = result("chat");
  wait.resolve(raw);
  assert.strictEqual(await opened, raw);
  assert.equal(await prefetched, false);
  assert.equal(loads, 1);
  assert.deepEqual(cache.stats(), { entries: 0, bytes: 0, inFlight: 0 });
});

test("entry and byte limits favor recent catalog rows regardless of completion order", async () => {
  assert.equal(DEFAULT_MAX_ENTRIES, 12);
  assert.equal(DEFAULT_MAX_BYTES, 48 * 1024 * 1024);
  assert.equal(DEFAULT_TTL_MS, 15 * 60 * 1000);
  const waiting = new Map(["newest", "middle", "oldest"].map(id => [id, deferred()]));
  const cache = create({ load: id => waiting.get(id).promise, maxEntries: 2 });
  cache.setCatalog([...waiting.keys()].map(id => item(id)));
  const pending = [...waiting.keys()].map(id => cache.prefetch(id));
  for (const id of ["oldest", "newest", "middle"]) {
    waiting.get(id).resolve(result(id));
    await pending[[...waiting.keys()].indexOf(id)];
  }
  assert.equal(cache.has("newest"), true);
  assert.equal(cache.has("middle"), true);
  assert.equal(cache.has("oldest"), false);
  assert.equal(cache.stats().entries, 2);

  const response = id => result(id, "Unicode 🙂 è");
  const oneEntryBytes = JSON.stringify(response("a")).length * 2;
  const bounded = create({ load: response, maxBytes: oneEntryBytes });
  bounded.setCatalog([item("a"), item("b"), item("large")]);
  await bounded.prefetch("b");
  await bounded.prefetch("a");
  assert.equal(bounded.has("b"), false);
  assert.equal(bounded.has("a"), true);
  assert.equal(bounded.stats().bytes, oneEntryBytes);
  assert.equal(await bounded.prefetch("large"), false);
  assert.ok(bounded.stats().bytes <= oneEntryBytes);
  assert.equal((await bounded.get("large")).ok, true);
});

test("TTL expires without timers and unchanged catalog metadata preserves cached and pending loads", async () => {
  let time = 0, loads = 0;
  const wait = deferred();
  const cache = create({ load: id => { loads++; return loads === 1 ? wait.promise : result(id); }, now: () => time });
  cache.setCatalog([item("chat", { identifier: { word: "dolphin", suffix: "1" }, identifierLabel: "delfino" })]);
  const prefetched = cache.prefetch("chat");
  cache.setCatalog([{ identifierLabel: "delfino", identifier: { suffix: "1", word: "dolphin" }, title: "chat",
    updatedAt: "2026-09-16T10:00:00Z", id: "chat" }]);
  wait.resolve(result("chat"));
  assert.equal(await prefetched, true);
  assert.equal(loads, 1);
  time = DEFAULT_TTL_MS - 1;
  assert.equal(cache.has("chat"), true);
  time++;
  assert.equal(cache.take("chat"), null);
  assert.equal(cache.stats().bytes, 0);
  await cache.get("chat");
  assert.equal(loads, 2);
});

test("title, identifier language and file revisions invalidate even when updatedAt stays unchanged", async () => {
  const cache = create({ load: id => result(id, "Fixture", { cacheVersion: "revision-a" }) });
  const first = item("chat", { identifierLabel: "delfino", cacheVersion: "revision-a" });
  cache.setCatalog([first]);
  for (const changed of [{ ...first, title: "New title" }, { ...first, identifierLabel: "dolphin" },
    { ...first, cacheVersion: "revision-b" }]) {
    cache.setCatalog([first]);
    assert.equal(await cache.prefetch("chat"), true);
    cache.setCatalog([changed]);
    assert.equal(cache.has("chat"), false);
  }
});

test("invalidation during a demand load rejects stale data and retries the current generation", async () => {
  const old = deferred(), fresh = result("chat", "Fresh");
  let loads = 0;
  const cache = create({ load: () => ++loads === 1 ? old.promise : fresh });
  cache.setCatalog([item("chat")]);
  const opening = cache.get("chat");
  await Promise.resolve();
  cache.invalidate("chat");
  old.resolve(result("chat", "Stale"));
  assert.strictEqual(await opening, fresh);
  assert.equal(loads, 2);
  assert.equal(cache.has("chat"), false);
});

test("catalog removal and clear prevent late preloads or rejected jobs from restoring stale entries", async () => {
  for (const clear of [false, true]) {
    const old = deferred();
    let loads = 0;
    const cache = create({ load: () => { loads++; return old.promise; } });
    cache.setCatalog([item("chat")]);
    const prefetch = cache.prefetch("chat"), opening = cache.get("chat");
    await Promise.resolve();
    if (clear) cache.clear(); else cache.setCatalog([]);
    old.resolve(result("chat"));
    assert.equal(await prefetch, false);
    assert.equal((await opening).ok, false);
    assert.equal(loads, 1);
    assert.deepEqual(cache.stats(), { entries: 0, bytes: 0, inFlight: 0 });
  }
  const old = deferred();
  const cache = create({ load: () => old.promise });
  cache.setCatalog([item("chat")]);
  const pending = cache.prefetch("chat");
  cache.clear();
  old.reject(new Error("Fixture old rejection"));
  assert.equal(await pending, false);
});

test("failed, malformed and revision-mismatched responses never become reusable cache entries", async () => {
  const values = [undefined, { ok: true, chat: null }, { ok: true, chat: { id: "other", messages: [] } },
    { ok: true, chat: { id: "chat", messages: {} } }, { ok: false, errorKey: "Fixture unavailable" },
    result("chat", "Old version", { cacheVersion: "old" }), result("chat", "Changed during load")];
  for (const value of values) {
    const cache = create({ load: () => value });
    cache.setCatalog([item("chat", { cacheVersion: "current" })]);
    assert.equal(await cache.prefetch("chat"), false);
    assert.equal(cache.has("chat"), false);
    assert.equal(cache.stats().bytes, 0);
  }
  let calls = 0;
  const expected = new Error("Fixture read failed");
  const cache = create({ load: () => { calls++; throw expected; } });
  cache.setCatalog([item("chat")]);
  assert.equal(await cache.prefetch("chat"), false);
  await assert.rejects(cache.get("chat"), error => error === expected);
  assert.equal(calls, 2);
  assert.equal(cache.stats().inFlight, 0);
});

test("oversized files skip speculative IPC while foreground opening remains available", async () => {
  let loads = 0;
  const raw = result("large");
  const cache = create({ load: () => { loads++; return raw; } });
  cache.setCatalog([item("large", { cacheBytes: DEFAULT_MAX_BYTES + 1 })]);
  assert.equal(await cache.prefetch("large"), false);
  assert.equal(await cache.prefetch("large"), false);
  assert.equal(loads, 0);
  assert.deepEqual(cache.stats(), { entries: 0, bytes: 0, inFlight: 0 });
  assert.strictEqual(await cache.get("large"), raw);
  assert.equal(loads, 1);
  assert.equal(cache.has("large"), false);
});

test("prefetched message windows never reach an editable controller as complete history", async () => {
  const calls = [];
  const full = result("large", "Full transcript");
  const cache = create({ load: (id, options) => {
    calls.push(options);
    return options.prefetch ? { ...result(id, "Last page"), partial: true, cacheBytes: 400,
      messageWindow: { start: 9976, total: 10000 } } : full;
  } });
  cache.setCatalog([item("large", { cacheBytes: 10000000 })]);
  assert.equal(await cache.prefetch("large"), true);
  assert.equal(cache.stats().bytes, 400);
  assert.strictEqual(await cache.get("large"), full);
  assert.deepEqual(calls, [{ prefetch: true }, { prefetch: false }]);
});

test("a stuck history load times out and a retry ignores the late response", async () => {
  for (const speculative of [false, true]) {
    const stalled = deferred();
    let calls = 0;
    const fresh = result("chat", "Fresh after retry");
    const cache = create({ load: () => ++calls === 1 ? stalled.promise : fresh, loadTimeoutMs: 20 });
    cache.setCatalog([item("chat")]);
    const preload = speculative ? cache.prefetch("chat") : null;
    const opened = await cache.get("chat");
    assert.equal(opened.ok, false);
    assert.equal(opened.timedOut, true);
    if (preload) assert.equal(await preload, false);
    assert.equal(cache.stats().inFlight, 0);
    assert.equal(await cache.prefetch("chat"), true);
    stalled.resolve(result("chat", "Stale late response"));
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(await cache.get("chat"), fresh);
    assert.equal(calls, 2);
  }
});

test("a late rejection after a timeout is handled and opening another chat still works", async () => {
  const stalled = deferred();
  const cache = create({ load: id => id === "stuck" ? stalled.promise : result(id), loadTimeoutMs: 20 });
  cache.setCatalog([item("stuck"), item("other")]);
  assert.equal(await cache.prefetch("stuck"), false);
  stalled.reject(new Error("Late IPC failure"));
  assert.equal((await cache.get("other")).ok, true);
  assert.equal(cache.stats().inFlight, 0);
});

test("a loader returning partial history for foreground reads cannot loop forever", async () => {
  let calls = 0;
  const cache = create({ load: id => { calls++; return { ...result(id), partial: true }; } });
  cache.setCatalog([item("chat")]);
  assert.equal((await cache.get("chat")).ok, false);
  assert.equal(calls, 1);
});
