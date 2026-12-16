(() => {
  const BATCH_CHARS = 256 * 1024, MAX_HIGHLIGHTS = 512;

  function lastAtOrBefore(length, value, key) {
    let lo = 0, hi = length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (key(mid) <= value) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  function resultSet(rows) {
    const groups = [], positions = new Map();
    let length = 0;
    for (const row of rows) {
      if (!row?.root.isConnected) continue;
      const first = length;
      for (let i = 0; i < row.runs.length; i++) {
        const { count, postings } = row.hits[i];
        if (!count) continue;
        groups.push({ first: length, row, run: row.runs[i], count, postings });
        length += count;
      }
      if (length > first) positions.set(row.anchor, { first, count: length - first });
    }

    function at(index) {
      if (index < 0 || index >= length) return;
      const group = groups[lastAtOrBefore(groups.length, index, i => groups[i].first)];
      const { first, row, run, postings } = group;
      const ordinal = index - first;
      const p = 4 * lastAtOrBefore(postings.length / 4, ordinal, i => postings[4 * i]);
      const start = postings[p + 1] + (ordinal - postings[p]) * postings[p + 3], end = start + postings[p + 2];
      const match = { root: row.anchor, ordinal: index - positions.get(row.anchor).first };
      if (!run.segments || !row.root.isConnected) return match;
      const segments = run.segments;
      const a = segments[lastAtOrBefore(segments.length, start, i => segments[i].start)];
      const b = segments[lastAtOrBefore(segments.length, end - 1, i => segments[i].start)];
      if (a && b && start < a.end && end <= b.end && a.node.isConnected && b.node.isConnected &&
          a.from + start - a.start <= a.node.length && b.from + end - b.start <= b.node.length) {
        match.range = new StaticRange({ startContainer: a.node, startOffset: a.from + start - a.start,
          endContainer: b.node, endOffset: b.from + end - b.start });
      }
      return match;
    }
    return {
      length, at,
      indexOf(old) {
        const position = positions.get(old?.root);
        return position ? position.first + Math.min(old.ordinal, position.count - 1) : -1;
      },
      *painted(selected) {
        let remaining = MAX_HIGHLIGHTS, selectedPainted = false;
        for (const group of groups) {
          if (!group.run.segments || !group.row.root.isConnected) continue;
          const limit = Math.min(remaining, group.count);
          const ordinal = selected - group.first;
          const start = ordinal >= 0 && ordinal < group.count
            ? Math.max(0, Math.min(ordinal - Math.floor(limit / 2), group.count - limit)) : 0;
          for (let i = start; i < start + limit; i++) {
            const match = at(group.first + i);
            if (match?.range) {
              selectedPainted ||= group.first + i === selected;
              yield match;
            }
          }
          remaining -= group.count;
          if (remaining <= 0) break;
        }
        const current = at(selected);
        if (!selectedPainted && current?.range) yield current;
      },
    };
  }

  function create(thread, readRuns, deferredContent, activity) {
    let cache = new WeakMap(), job;
    const workers = [];
    function stop() {
      job?.abort(); job = null;
      for (const worker of workers) worker.terminate();
      workers.length = 0;
    }
    function ask(worker, data, signal) {
      return new Promise((resolve, reject) => {
        const cancel = () => reject(new DOMException("Search cancelled", "AbortError"));
        signal.addEventListener("abort", cancel, { once: true });
        worker.onmessage = event => { signal.removeEventListener("abort", cancel); resolve(event.data); };
        worker.onerror = event => { signal.removeEventListener("abort", cancel); reject(new Error(event.message)); };
        worker.postMessage(data);
      });
    }
    async function project(root, anchor, signal) {
      const virtual = anchor.classList.contains("is-deferred");
      const content = virtual ? await deferredContent(anchor) : root;
      signal.throwIfAborted();
      if (typeof content === "string") return [{ text: content }];
      const runs = await readRuns(content, signal);
      return virtual ? runs.map(({ text }) => ({ text })) : runs;
    }
    async function scan(query, ignoreCase) {
      if (job) stop();
      job = new AbortController();
      const { signal } = job;
      const roots = thread.querySelectorAll(".chat-bubble, .chat-error, .chat-correspondence-content");
      const rows = new Array(roots.length);
      let cursor = 0;
      async function lane(id) {
        while (cursor < roots.length) {
          const batch = [];
          let chars = 0, until = performance.now() + 6;
          while (cursor < roots.length && batch.length < 48 && chars < BATCH_CHARS) {
            signal.throwIfAborted();
            const index = cursor++, root = roots[index];
            if (root.closest(activity)) continue;
            const anchor = root.closest(".chat-msg") || root;
            let row = cache.get(root);
            if (!row?.runs) {
              row = { root, anchor };
              cache.set(root, row);
              row.runs = await project(root, anchor, signal);
            }
            rows[index] = row;
            if (row.query !== query || row.ignoreCase !== ignoreCase) {
              batch.push(row);
              for (const run of row.runs) chars += run.text.length;
            }
            if (performance.now() >= until) {
              await scheduler.yield(); until = performance.now() + 6;
            }
          }
          if (!batch.length) continue;
          signal.throwIfAborted();
          const worker = workers[id] ||= new Worker(new URL("js/chat-message-search-worker.js", document.baseURI));
          const results = await ask(worker, { query, ignoreCase, documents: batch.map(row => row.runs.map(run => run.text)) }, signal);
          for (let i = 0; i < batch.length; i++) Object.assign(batch[i], { hits: results[i], query, ignoreCase });
        }
      }
      try {
        await Promise.all(Array.from({ length: roots.length >= 48 && navigator.hardwareConcurrency > 1 ? 2 : 1 }, (_, id) => lane(id)));
        signal.throwIfAborted();
        job = null;
        return resultSet(rows);
      } catch (error) {
        if (!signal.aborted) stop();
        throw error;
      }
    }
    return {
      scan,
      invalidate(node) {
        const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        const root = element?.closest(".chat-bubble, .chat-error, .chat-correspondence-content");
        if (root) cache.delete(root);
      },
      cancel() {
        if (job) stop();
      },
      close() { stop(); cache = new WeakMap(); },
    };
  }
  window.YAAMChatMessageSearch = { create };
})();
