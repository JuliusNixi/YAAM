(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatQueue = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  function command(operation, params) {
    if (typeof module === "object" && module.exports) {
      return require("../../main/engine-service").repeatedSync("queue." + operation, params);
    }
    const bridge = window.YAAM;
    const receipt = bridge.queueCommand ? bridge.queueCommand(operation, params)
      : bridge.renderContentSync({op: "queueCommand", operation, params});
    if (!receipt || receipt.error) throw new Error(receipt?.error || "Execution engine closed.");
    return receipt.value;
  }

  // The view keeps entry objects, provider callbacks and outstanding promises.
  // Only IDs and available controls are sent to the portable queue engine.
  const capabilities = new Map();
  const slashCommand = /^\s*\/[A-Za-z][A-Za-z0-9_:-]*(?:\s|$)/;
  const commandEntry = entry => Boolean(entry.kind) || (!entry.transfer && slashCommand.test(entry.promptText ?? entry.text ?? ""));
  function createQueue({run, abort, followup, canDispatch = () => true, externallyRunning = () => false, allowActiveInput = () => true, isLinkedReply = () => false, complete = () => {}, change = () => {}, error = () => {}}) {
    let pending = [], paused = false, held = false, editing = null;
    let active = null, delivering = null, scheduled = false, sequence = 0;
    // Providers accept one steer at a time. Keep later clicks in insertion
    // order, tied to this turn only. Pending rows remain durable until accepted.
    const waiting = new Map();
    const state = () => ({active, pending: pending.slice(), paused, held, editing,
      delivering: delivering?.id || null, waiting: [...waiting.keys()]});
    const notify = () => change(state());

    function cancelWaiting(ids = waiting.keys()) {
      for (const id of ids) {
        waiting.get(id)?.resolve(false);
        waiting.delete(id);
      }
    }

    function transition(action, params = {}, replacement) {
      const entries = new Map(pending.map(entry => [entry.id, entry]));
      if (replacement) entries.set(replacement.id, replacement);
      const result = command("transition", {action, ...params, state: {
        pending: pending.map(entry => entry.id), active: active?.entry.id, paused, held, editing,
        delivering: delivering?.id, waiting: [...waiting.keys()], stopping: active?.stopping === true, attempted: active?.attemptedReplies || [],
      }});
      if (result.ok) {
        pending = result.state.pending.map(id => entries.get(id));
        ({paused, held, editing} = result.state);
        if (active) active.attemptedReplies = result.state.attempted;
      }
      return result;
    }

    function canFollowup(entry, task) {
      if (task.finishing) return false;
      const compatible = ["provider", "model", "effort", "permissionMode"].every(key => entry[key] === task.entry[key]);
      const params = {available: typeof followup === "function" && compatible && allowActiveInput(entry), command: commandEntry(entry),
        activeCommand: commandEntry(task.entry), mail: Boolean(entry.transfer || task.entry.transfer),
        linked: Boolean((entry.transfer || task.entry.transfer) && isLinkedReply(entry, task))};
      const key = Object.values(params).join();
      if (!capabilities.has(key)) capabilities.set(key, command("followup", params));
      return capabilities.get(key);
    }

    function schedule() {
      if (scheduled || !pending.length) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        // A temporary outage must not consume entries or change a user's pause.
        if (!pending.length || active?.finishing || (!active && (externallyRunning() || !canDispatch(pending[0])))) return;
        const entries = pending;
        const linked = active ? entries.filter(item => item.transfer?.replyTo && canDispatch(item) && isLinkedReply(item, active)).map(item => item.id) : [];
        const next = transition("auto", {linked});
        if (next.effect === "run") void start(entries.find(entry => entry.id === next.id));
        if (next.effect === "force") void queue.force(next.id).catch(error);
      });
    }

    async function start(entry) {
      const task = {entry, requestId: entry.id + "-" + (++sequence), stopping: false, stopReason: "", abortPromise: null, attemptedReplies: []};
      active = task;
      notify();
      let result;
      try { result = await run(entry, task.requestId); }
      catch (failure) { result = {ok: false, detail: failure?.message || String(failure)}; }
      task.finishing = true;
      if (waiting.size) { cancelWaiting(); notify(); }
      try {
        if (result?.deliveryUncertain) transition("pause");
        if (task.stopReason) result = {...result, cancelled: true, stopReason: task.stopReason};
        await complete(entry, result || {ok:false}, task.requestId);
      } catch (failure) { error(failure); }
      finally {
        if (active === task) active = null;
        notify();
        schedule();
      }
    }

    function update(action, params, replacement, reschedule = true) {
      const result = transition(action, params, replacement);
      if (action === "pause" || action === "hold" || action === "stop") cancelWaiting();
      if (action === "removeMany") cancelWaiting(params.ids);
      if (result.notify) notify();
      if (reschedule && result.ok) schedule();
      return result;
    }
    function take(id) {
      const entries = pending;
      const result = update("take", {id});
      return result.ok ? {entry: entries[result.index], index: result.index} : null;
    }

    const queue = {
      state, schedule, canFollowup, take,
      startScheduled(entry) {
        if (active || delivering || externallyRunning() || !canDispatch(entry)) return false;
        void start(entry);
        return true;
      },
      enqueue(entry, index = pending.length) { update("enqueue", {id: entry?.id, index}, entry); },
      beginEdit(id) {
        const result = update("beginEdit", {id}, undefined, false);
        return result.ok ? {entry: pending[result.index], index: result.index} : null;
      },
      finishEdit(entry) { return update("finishEdit", {id:entry?.id}, entry).ok; },
      remove(id) { return Boolean(take(id)); },
      move(id, index) { return update("move", {id, index}).ok; },
      pause() { if (pending.length) update("pause", {}, undefined, false); else notify(); },
      resume() { if (pending.length) update("resume"); else notify(); },
      hold() { if (pending.length) update("hold", {}, undefined, false); else notify(); },
      release() { if (pending.length) update("release"); else notify(); },
      async stop({hold = true} = {}) {
        const task = active;
        update("stop", {hold}, undefined, false);
        if (!task) return;
        if (task.abortPromise) return task.abortPromise;
        task.stopping = true;
        task.stopReason = "stopped";
        notify();
        task.abortPromise = Promise.resolve().then(() => abort(task.requestId));
        try { await task.abortPromise; }
        catch (failure) {
          transition("pause");
          if (active === task) {
            Object.assign(task, {stopping:false, stopReason:"", abortPromise:null});
            notify();
          }
          throw failure;
        }
      },
      async force(id) {
        const entry = pending.find(item => item.id === id);
        if (!entry || !canDispatch(entry)) return false;
        const task = active;
        const result = transition("force", {id, allowed: Boolean(entry && task && canFollowup(entry, task))});
        if (!result.ok) return false;
        if (result.effect === "run") { void start(entry); return true; }
        if (result.effect === "wait") {
          const ready = await new Promise(resolve => {
            waiting.set(id, {entry, resolve});
            notify();
          });
          if (!ready) return false;
        } else {
          delivering = entry;
          notify();
        }
        let accepted = false;
        try {
          await Promise.resolve();
          if (active !== task || task.stopping || !pending.includes(entry) ||
              !canDispatch(entry) || !canFollowup(entry, task)) return false;
          let receipt;
          try { receipt = await followup(entry, entry.id + "-" + (++sequence), task.requestId); }
          catch (failure) { if (task.stopping) return false; throw failure; }
          if (!receipt?.ok || receipt.accepted !== true) {
            if (receipt?.deliveryUncertain) transition("pause");
            else if (task.stopping || receipt?.turnEnded) return false;
            throw new Error(receipt?.detail || receipt?.errorKey || "Could not send the follow-up.");
          }
          transition("accepted", {id});
          accepted = true;
          return true;
        } finally {
          // Hand off before notifying the view or scheduling ordinary FIFO.
          const next = accepted && active === task && !task.stopping && !task.finishing && waiting.values().next().value;
          if (next) {
            waiting.delete(next.entry.id);
            delivering = next.entry;
            next.resolve(true);
          } else {
            delivering = null;
            cancelWaiting();
          }
          notify();
          schedule();
        }
      },
      removeConversation(conversation) {
        const ids = pending.filter(entry => entry.conversation === conversation).map(entry => entry.id);
        if (ids.length) update("removeMany", {ids});
        else { notify(); schedule(); }
      },
    };
    return queue;
  }
  return {createQueue, command};
});
