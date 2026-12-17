const test = require("node:test");
const assert = require("node:assert/strict");
const { createInternetMonitor } = require("../src/main/internet");

const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, { link = true, active = true } = {}) {
  const changes = [], requests = [];
  const state = { link, active, changes, requests, fetch: async () => ({ status: 204 }) };
  const monitor = createInternetMonitor({
    net: {
      isOnline: () => state.link,
      fetch: (url, options) => { requests.push({ url, options }); return state.fetch(url, options); },
    },
    changed: offline => changes.push(offline), active: () => state.active,
  });
  t.after(() => monitor.stop());
  return Object.assign(state, { monitor });
}

test("offline startup needs no request, and link up waits for a successful Internet check", async t => {
  const f = fixture(t, { link: false });
  assert.equal(f.monitor.offline, true);
  assert.equal(await f.monitor.check(), false);
  assert.equal(f.requests.length, 0);
  f.link = true;
  f.fetch = async () => { throw Error("unreachable"); };
  f.monitor.linkChanged(true);
  await tick();
  assert.equal(f.monitor.offline, true);
  assert.deepEqual(f.changes, []);
  f.fetch = async () => ({ status: 204 });
  assert.equal(await f.monitor.check(), true);
  assert.deepEqual(f.changes, [false]);
});

test("delivery detects a link loss before the renderer event without sending any HTTP request", async t => {
  const f = fixture(t);
  for (let i = 0; i < 100; ++i) assert.equal(f.monitor.canRequest(), true);
  f.link = false;
  assert.equal(f.monitor.canRequest(), false);
  assert.deepEqual(f.changes, [true]);
  f.link = true;
  assert.equal(f.monitor.canRequest(), false, "an interface alone cannot unblock delivery");
  assert.equal(f.requests.length, 0);
  await f.monitor.check();
  assert.equal(f.monitor.canRequest(), true);
  assert.deepEqual(f.changes, [true, false]);
});

test("concurrent providers share one anonymous check and a blocked origin has an independent fallback", async t => {
  const f = fixture(t);
  f.fetch = async () => {
    if (f.requests.length === 1) throw Error("blocked");
    return { status: 403 };
  };
  const checks = Array.from({ length: 5 }, () => f.monitor.check());
  assert.ok(checks.every(check => check === checks[0]));
  assert.ok((await Promise.all(checks)).every(Boolean));
  assert.deepEqual(f.changes, []);
  assert.equal(new Set(f.requests.map(({ url }) => new URL(url).hostname)).size, 2);
  for (const { url, options } of f.requests) {
    assert.equal(new URL(url).protocol, "https:");
    assert.equal(options.method, "HEAD");
    assert.equal(options.cache, "no-store");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "manual");
    assert.equal(options.body, undefined);
  }
});

test("a stale success cannot reverse link loss or a subsequent failure", async t => {
  const f = fixture(t);
  let release;
  f.fetch = () => new Promise(resolve => { release = resolve; });
  const old = f.monitor.check();
  f.monitor.linkChanged(false);
  assert.equal(f.requests[0].options.signal.aborted, true);
  f.fetch = async () => ({ status: 302 });
  assert.equal(await f.monitor.check(), false);
  release({ status: 200 });
  assert.equal(await old, false);
  assert.equal(f.monitor.offline, true);
  assert.deepEqual(f.changes, [true]);
  assert.equal(f.monitor.revision, 1);
  f.fetch = async () => ({ status: 204 });
  await f.monitor.check();
  assert.equal(f.monitor.revision, 2);
  assert.deepEqual(f.changes, [true, false]);
});

test("an idle project makes no requests, a lost route recovers without a browser event, shutdown clears timers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t, { active: false });
  t.mock.timers.tick(60000);
  assert.equal(f.requests.length, 0);
  f.active = true;
  f.fetch = async () => { throw Error("DNS unavailable"); };
  t.mock.timers.tick(60000);
  await tick();
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.changes, [true]);
  f.fetch = async () => ({ status: 200 });
  t.mock.timers.tick(3000);
  await tick();
  assert.deepEqual(f.changes, [true, false]);
  f.monitor.stop();
  t.mock.timers.tick(120000);
  assert.equal(f.requests.length, 3);
});

test("link restoration restarts fast retries after a prolonged outage even if the first request fails", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t, { link: false });
  for (const delay of [3000, 6000, 12000, 15000]) t.mock.timers.tick(delay);
  assert.equal(f.requests.length, 0);
  f.link = true;
  f.fetch = async () => { throw Error("not routed yet"); };
  f.monitor.linkChanged(true);
  await tick();
  assert.equal(f.requests.length, 2);
  f.fetch = async () => ({ status: 204 });
  t.mock.timers.tick(3000);
  await tick();
  assert.deepEqual(f.changes, [false]);
});

test("both slow destinations have a deadline and neither can hold a provider check open", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  f.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(Error("timeout")), { once: true });
  });
  const check = f.monitor.check();
  for (let n = 1; n <= 2; n++) {
    assert.equal(f.requests.length, n);
    t.mock.timers.tick(2500);
    await tick();
  }
  assert.equal(await check, false);
  assert.deepEqual(f.changes, [true]);
});
