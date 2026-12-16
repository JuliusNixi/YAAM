(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatHistoryCache = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const DEFAULT_MAX_ENTRIES = 12;
  const DEFAULT_MAX_BYTES = 48 * 1024 * 1024;
  const DEFAULT_TTL_MS = 15 * 60 * 1000;
  const DEFAULT_LOAD_TIMEOUT_MS = 30000;
  const failure = () => ({ ok: false, errorKey: "Could not load chats." });
  const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(id);
  const limit = (value, fallback) => Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;

  function signature(value) {
    // Catalog rows contain small JSON metadata, including translated labels
    // and the backend's file fingerprint. Property order is not a revision.
    const ordered = item => Array.isArray(item) ? item.map(ordered)
      : item && typeof item === "object"
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, ordered(item[key])])) : item;
    return JSON.stringify(ordered(value));
  }

  function create({ load, maxEntries = DEFAULT_MAX_ENTRIES, maxBytes = DEFAULT_MAX_BYTES,
    ttlMs = DEFAULT_TTL_MS, loadTimeoutMs = DEFAULT_LOAD_TIMEOUT_MS, now = Date.now } = {}) {
    if (typeof load !== "function") throw new TypeError("A chat loader is required.");
    maxEntries = limit(maxEntries, DEFAULT_MAX_ENTRIES);
    maxBytes = limit(maxBytes, DEFAULT_MAX_BYTES);
    ttlMs = limit(ttlMs, DEFAULT_TTL_MS);
    loadTimeoutMs = Math.max(1, limit(loadTimeoutMs, DEFAULT_LOAD_TIMEOUT_MS));
    let catalog = new Map();
    const entries = new Map();
    const pending = new Map();
    const generations = new Map();
    let bytes = 0;
    let epoch = 0;

    function remove(id) {
      const entry = entries.get(id);
      if (entry) { bytes -= entry.bytes; entries.delete(id); }
    }

    function invalidate(id) {
      remove(id);
      generations.set(id, (generations.get(id) || 0) + 1);
      pending.delete(id); // The old promise remains observable only by its callers.
    }

    function current(job) {
      return epoch === job.epoch && (generations.get(job.id) || 0) === job.generation &&
        catalog.get(job.id)?.signature === job.signature;
    }

    function fresh(id) {
      const entry = entries.get(id);
      if (!entry) return null;
      if (entry.expiresAt <= now() || entry.signature !== catalog.get(id)?.signature) {
        remove(id);
        return null;
      }
      return entry;
    }

    function prune() {
      for (const id of entries.keys()) fresh(id);
      while (entries.size > maxEntries || bytes > maxBytes) {
        // Preserve catalog priority even when later/older preloads finish first.
        let victim;
        let rank = -1;
        for (const id of entries.keys()) {
          const candidate = catalog.get(id)?.rank ?? Infinity;
          if (candidate >= rank) { victim = id; rank = candidate; }
        }
        remove(victim);
      }
    }

    function keep(job, result) {
      if (!current(job) || job.claimed || !maxEntries || !maxBytes || !ttlMs) return;
      const row = catalog.get(job.id);
      if (!row) return;
      // A missing load fingerprint means the file changed during the read.
      // Foreground callers may use that direct result, but it is not reusable.
      if (row.cacheVersion != null && row.cacheVersion !== result.cacheVersion) return;
      const listed = Number(result.partial ? result.cacheBytes : row.cacheBytes);
      let size;
      if (Number.isFinite(listed) && listed > 0) size = listed;
      else {
        try { size = JSON.stringify(result).length * 2; } catch { return; }
      }
      // The budget prefers the catalog's file size so keep() never stringifies a
      // large transcript on the idle path. Oversize chats still open on demand.
      if (size > maxBytes) return;
      remove(job.id);
      entries.set(job.id, { result, bytes: size, signature: job.signature, expiresAt: now() + ttlMs });
      bytes += size;
      prune();
    }

    function start(id, claimed) {
      const existing = pending.get(id);
      if (existing && current(existing)) {
        if (claimed) existing.claimed = true;
        return existing;
      }
      const job = { id, claimed, epoch, generation: generations.get(id) || 0, signature: catalog.get(id)?.signature };
      // A fulfilled outcome envelope keeps fire-and-forget preloads from
      // leaking rejections. Demand callers still receive the original error.
      // The timeout belongs to the shared read, including speculative reads.
      // Race before keep(): a late IPC response must never repopulate the cache
      // or replace a successful retry after the loading indicator has cleared.
      let timer;
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => resolve({ ...failure(), timedOut: true }), loadTimeoutMs);
      });
      const read = Promise.resolve().then(() => {
        job.prefetch = !job.claimed;
        return load(id, { prefetch: job.prefetch });
      });
      job.promise = Promise.race([read, deadline]).then(result => {
        const valid = result?.ok === true && result.chat && typeof result.chat === "object" &&
          !Array.isArray(result.chat) && result.chat.id === id && Array.isArray(result.chat.messages);
        const value = valid ? result : result?.ok === false ? result : failure();
        if (valid) keep(job, value);
        return { result: value };
      }, error => ({ error })).finally(() => {
        clearTimeout(timer);
        if (pending.get(id) === job) pending.delete(id);
      });
      pending.set(id, job);
      return job;
    }

    function setCatalog(items) {
      const next = new Map();
      for (const item of Array.isArray(items) ? items : []) {
        if (!validId(item?.id) || next.has(item.id)) continue;
        try { next.set(item.id, { signature: signature(item), cacheVersion: item.cacheVersion,
          cacheBytes: item.cacheBytes, rank: next.size }); }
        catch { /* Malformed metadata cannot make a speculative entry fresh. */ }
      }
      for (const id of new Set([...entries.keys(), ...pending.keys()])) {
        if (catalog.get(id)?.signature !== next.get(id)?.signature) invalidate(id);
      }
      catalog = next;
      prune();
    }

    function take(id) {
      const entry = fresh(id);
      if (!entry) return null;
      remove(id);
      return entry.result; // Ownership transfers to the caller, without a clone.
    }

    async function get(id) {
      if (!validId(id)) return failure();
      const started = epoch;
      const known = catalog.has(id);
      while (started === epoch && (!known || catalog.has(id))) {
        const cached = take(id);
        if (cached && !cached.partial) return cached;
        const job = start(id, true);
        const outcome = await job.promise;
        if (!current(job)) continue;
        if (outcome.error) throw outcome.error;
        // A demand that joined a speculative window must obtain the complete
        // authoritative transcript before handing it to editable controllers.
        if (outcome.result?.partial) {
          if (!job.prefetch) return failure();
          continue;
        }
        return outcome.result;
      }
      return failure();
    }

    async function prefetch(id) {
      if (!validId(id) || !catalog.has(id) || !maxEntries || !maxBytes || !ttlMs) return false;
      const fileBytes = catalog.get(id).cacheBytes;
      // Reject files that cannot fit the cache at all. Opening them still works.
      if (Number.isFinite(fileBytes) && fileBytes > maxBytes) return false;
      if (fresh(id)) return true;
      const job = start(id, false);
      await job.promise;
      return current(job) && Boolean(fresh(id));
    }

    function clear() {
      epoch += 1;
      entries.clear();
      pending.clear();
      generations.clear();
      catalog.clear();
      bytes = 0;
    }

    return { setCatalog, prefetch, get, take, invalidate, clear,
      has: id => Boolean(fresh(id)),
      // Read-only view of a cached (possibly partial) chat, for speculative
      // rendering; ownership stays with the cache.
      peek: id => fresh(id)?.result || null,
      stats: () => { prune(); return { entries: entries.size, bytes, inFlight: pending.size }; } };
  }

  return { create, DEFAULT_MAX_ENTRIES, DEFAULT_MAX_BYTES, DEFAULT_TTL_MS, DEFAULT_LOAD_TIMEOUT_MS };
});
