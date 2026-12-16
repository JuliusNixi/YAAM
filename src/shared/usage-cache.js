// Per-provider usage reports for the Usage page, shared by every window.
// One CLI query per provider at a time: a request made while one is running
// joins it. Results stay fresh for maxAgeMs, and every query has a deadline,
// so a CLI that never answers cannot keep the page loading.

const DEFAULT_MAX_AGE_MS = 60000;
const DEFAULT_DEADLINE_MS = 45000;
const TIMED_OUT = "The CLI did not answer in time.";

function record(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function normalize(id, result) {
  if (!record(result)) return { id, ok: false, errorKey: "Could not load usage." };
  return {
    id,
    ok: result.ok !== false,
    bars: Array.isArray(result.bars) ? result.bars : [],
    ...(Array.isArray(result.stats) && result.stats.length ? { stats: result.stats } : {}),
    ...(record(result.plan) ? { plan: result.plan } : {}),
    ...(typeof result.errorKey === "string" && result.errorKey ? { errorKey: result.errorKey } : {}),
    ...(record(result.vars) ? { vars: result.vars } : {}),
    ...(typeof result.detail === "string" && result.detail ? { detail: result.detail } : {}),
    ...(Array.isArray(result.notices) && result.notices.length ? { notices: result.notices } : {}),
    ...(result.unavailable ? { unavailable: true } : {}),
  };
}

function failure(id, error) {
  return { id, ok: false, errorKey: "Could not load usage.", detail: error?.message || String(error) };
}

function createUsageCache({
  load, now = () => Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS, deadlineMs = DEFAULT_DEADLINE_MS,
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  const entries = new Map();
  const running = new Map();
  const generations = new Map();

  function withDeadline(work) {
    let timer;
    const deadline = new Promise((_resolve, reject) => {
      timer = setTimer(() => reject(new Error(TIMED_OUT)), deadlineMs);
      timer?.unref?.();
    });
    return Promise.race([work, deadline]).finally(() => clearTimer(timer));
  }

  function refresh(id) {
    const current = running.get(id);
    if (current) return current;
    const generation = generations.get(id) || 0;
    const query = withDeadline(Promise.resolve().then(() => load(id)))
      .then(result => normalize(id, result), error => failure(id, error))
      .then(result => {
        const entry = { ...result, fetchedAt: now() };
        // A report started before the account changed must not reappear.
        if ((generations.get(id) || 0) === generation) entries.set(id, entry);
        return entry;
      })
      .finally(() => { if (running.get(id) === query) running.delete(id); });
    running.set(id, query);
    return query;
  }

  return {
    get(id, { force = false } = {}) {
      const entry = entries.get(id);
      if (!force && entry && now() - entry.fetchedAt < maxAgeMs) return Promise.resolve(entry);
      return refresh(id);
    },
    peek(id) {
      return entries.get(id) || null;
    },
    loading(id) {
      return running.has(id);
    },
    clear(id) {
      const ids = id === undefined ? new Set([...entries.keys(), ...running.keys(), ...generations.keys()]) : [id];
      for (const key of ids) {
        generations.set(key, (generations.get(key) || 0) + 1);
        entries.delete(key);
        running.delete(key);
      }
    },
    maxAgeMs,
  };
}

module.exports = { createUsageCache, DEFAULT_MAX_AGE_MS, DEFAULT_DEADLINE_MS, TIMED_OUT };
