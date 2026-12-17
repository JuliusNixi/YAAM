const test = require("node:test");
const assert = require("node:assert/strict");
const { createUsageCache, TIMED_OUT } = require("../src/shared/usage-cache");

function clock() {
  let now = 1_000_000;
  const timers = new Set();
  return {
    now: () => now,
    setTimer(callback, ms) { const timer = { callback, due: now + ms }; timers.add(timer); return timer; },
    clearTimer(timer) { timers.delete(timer); },
    async advance(ms) {
      now += ms;
      for (const timer of [...timers]) if (timer.due <= now) { timers.delete(timer); timer.callback(); }
      await new Promise(resolve => setImmediate(resolve));
    },
    pending: () => timers.size,
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("concurrent requests for a provider share one CLI query, other providers run independently", async () => {
  const time = clock(), calls = [], answers = new Map();
  const cache = createUsageCache({ load: id => { calls.push(id); answers.set(id, deferred()); return answers.get(id).promise; }, ...time });
  const first = cache.get("claude"), forced = cache.get("claude", { force: true }), other = cache.get("openai");
  await tick();
  assert.deepEqual(calls, ["claude", "openai"]);
  assert.equal(cache.loading("claude"), true);
  answers.get("openai").resolve({ ok: true, bars: [{ kind: "weekly", percent: 2 }] });
  assert.equal((await other).bars[0].percent, 2, "a slow provider does not hold back the others");
  answers.get("claude").resolve({ ok: true, bars: [{ kind: "session", percent: 31 }], plan: { label: "Pro" }, secret: "dropped" });
  const [a, b] = await Promise.all([first, forced]);
  assert.equal(a, b);
  assert.deepEqual(a, { id: "claude", ok: true, bars: [{ kind: "session", percent: 31 }], plan: { label: "Pro" }, fetchedAt: time.now() });
  assert.equal(cache.loading("claude"), false);
  assert.equal(time.pending(), 0, "deadline timers are cleared");
});

test("a report is reused for a minute unless forced, and failures carry their reason", async () => {
  const time = clock();
  let answer = { ok: true, bars: [] }, count = 0;
  const cache = createUsageCache({ load: async () => { count++; if (answer instanceof Error) throw answer; return answer; }, ...time });
  await cache.get("qwen");
  await time.advance(59_000);
  await cache.get("qwen");
  assert.equal(count, 1);
  await cache.get("qwen", { force: true });
  assert.equal(count, 2);
  await time.advance(60_000);
  answer = new Error("Qwen did not export its token usage.");
  assert.deepEqual(await cache.get("qwen"), {
    id: "qwen", ok: false, errorKey: "Could not load usage.", detail: "Qwen did not export its token usage.", fetchedAt: time.now(),
  });
  assert.equal(count, 3);
  assert.equal(cache.peek("qwen").ok, false, "a failure replaces the previous success");
});

test("a CLI that never answers is reported at the deadline and the next request starts a new query", async () => {
  const time = clock(), calls = [];
  const cache = createUsageCache({ load: id => { calls.push(id); return new Promise(() => {}); }, deadlineMs: 45000, ...time });
  const waiting = cache.get("antigravity");
  await time.advance(44_999);
  assert.equal(cache.loading("antigravity"), true);
  await time.advance(1);
  assert.deepEqual(await waiting, { id: "antigravity", ok: false, errorKey: "Could not load usage.", detail: TIMED_OUT, fetchedAt: time.now() });
  assert.equal(cache.loading("antigravity"), false);
  cache.get("antigravity", { force: true });
  await tick();
  assert.deepEqual(calls, ["antigravity", "antigravity"]);
});

test("clearing a provider drops its report and ignores the answer of a query started before", async () => {
  const time = clock(), answers = [];
  const cache = createUsageCache({ load: () => { const d = deferred(); answers.push(d); return d.promise; }, ...time });
  const old = cache.get("openai");
  await tick();
  cache.clear("openai");
  answers[0].resolve({ ok: true, bars: [{ kind: "weekly", percent: 90 }], plan: { label: "Pro" } });
  await old;
  assert.equal(cache.peek("openai"), null, "the previous account's report must not reappear");
  const fresh = cache.get("openai");
  await tick();
  answers[1].resolve({ ok: true, bars: [], plan: { label: "Plus" } });
  assert.equal((await fresh).plan.label, "Plus");
  assert.equal(cache.peek("openai").plan.label, "Plus");
  cache.clear();
  assert.equal(cache.peek("openai"), null);
});

test("malformed loader answers become a provider error instead of breaking the page", async () => {
  const cache = createUsageCache({ load: async id => (id === "a" ? null : { ok: true, bars: "bad", stats: [], vars: [] }) });
  assert.equal((await cache.get("a")).errorKey, "Could not load usage.");
  const b = await cache.get("b");
  assert.deepEqual(b.bars, []);
  assert.equal(Object.hasOwn(b, "stats"), false);
  assert.equal(Object.hasOwn(b, "vars"), false);
});
