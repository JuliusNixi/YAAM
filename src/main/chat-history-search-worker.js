// The Python service owns the index, scan threads and result ordering. This
// client binds the active ticket and its progress events to one window.
const engine = require("./engine-service");

function createSearchClient(options, call = engine.call) {
  let active;
  const release = ticket => { if (ticket) void call("history.cancel", {ticket}).catch(() => {}); };

  function cancel() {
    const job = active;
    if (!job) return;
    active = undefined;
    clearTimeout(job.timer);
    release(job.ticket);
    job.resolve({...job.identity, ok: true, cancelled: true, done: true});
  }

  function search(folder, query, {requestId, language = "en", ignoreCase = false, parentId, chatIds, runningIds, childSources, progress} = {}) {
    cancel();
    return new Promise(resolve => {
      const identity = parentId === undefined ? {requestId} : {requestId, parentId};
      const job = active = {resolve, identity, ticket: null, timer: null};
      let published = -1, scanned = -1;
      const read = async first => {
        try {
          if (active !== job) return;
          const reply = first
            ? await call("history.start", {folder, query, language, ignoreCase, parentId, chatIds, runningIds, childSources, ...options})
            : await call("history.status", {ticket: job.ticket});
          const {ticket, ...state} = reply;
          if (active !== job) { if (first) release(ticket); return; }
          if (ticket) job.ticket = ticket;
          const result = {...state, ...identity};
          if (state.done) {
            active = undefined;
            resolve(result);
          }
          if (state.done || state.ids?.length !== published || (parentId === undefined && scanned !== state.scanned)) {
            scanned = state.scanned;
            published = state.ids?.length;
            progress?.(result);
          }
          if (!state.done && active === job) job.timer = setTimeout(() => read(false), first ? 8 : 50);
        } catch (error) {
          if (active !== job) return;
          active = undefined;
          release(job.ticket);
          const result = {ok: false, ...identity, done: true, errorKey: parentId === undefined ? "Could not search chat history." : "Could not search the subagent archive.", detail: error.message};
          resolve(result);
          progress?.(result);
        }
      };
      queueMicrotask(() => read(true));
    });
  }
  return {search, cancel, dispose: cancel, threads: options.threads};
}
module.exports = {createSearchClient};
