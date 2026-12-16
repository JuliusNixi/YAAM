(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("../renderer/js/chat-subagents"));
  else root.YAAMChatStateSummary = factory(root.YAAMChatSubagents);
})(typeof globalThis !== "undefined" ? globalThis : this, function (agentArchive) {
  // The saved work of one chat, reduced to what the history shows: an unsent
  // draft, queued and scheduled messages, the task list's progress and the
  // subagents' progress. Only counts leave the chat: the
  // history never carries draft, queue, task or subagent text.
  const count = value => Array.isArray(value) ? value.length : 0;
  const filled = value => typeof value === "string" && value.trim().length > 0;

  // composerState: a normalized composer state (version 1) or null.
  // tasks: normalized task records. subagents: subagent archive items.
  function summarize({ composerState, tasks, subagents, kb } = {}) {
    const summary = {};
    const draft = composerState && typeof composerState === "object" ? composerState.draft : null;
    const attachments = count(draft?.attachments);
    if (filled(draft?.text) || (Array.isArray(draft?.quotes) && draft.quotes.some(filled))) summary.draft = true;
    if (attachments) summary.attachments = attachments;
    const knowledge = count(draft?.kb ?? kb);
    if (knowledge) summary.kb = knowledge;
    // A queued message being edited returns to the queue when the edit ends.
    const queued = count(composerState?.queue?.pending) + (composerState?.edit ? 1 : 0);
    if (queued) {
      summary.queued = queued;
      if (composerState.queue?.paused === true || composerState.queue?.held === true) summary.paused = true;
    }
    const scheduled = count(composerState?.scheduled);
    if (scheduled) summary.scheduled = scheduled;
    const list = Array.isArray(tasks) ? tasks.filter(task => task && typeof task === "object") : [];
    if (list.length) summary.tasks = { done: list.filter(task => task.done === true).length, total: list.length };
    const agents = { completed: 0, running: 0, waiting: 0, failed: 0, total: 0 };
    for (const item of Array.isArray(subagents) ? subagents : []) {
      if (!item) continue;
      agents.total++;
      if (item.status === "completed" || agentArchive.archivedCompleted(item)) agents.completed++;
      else if (!item.hidden && !item.archived && ["running", "waiting", "failed"].includes(item.status)) agents[item.status]++;
    }
    if (agents.total) summary.subagents = agents;
    return summary;
  }

  // The same summary for a chat that has no live controller in this window.
  // Nothing of it can be running: a crash or quit interrupted its subagents,
  // and a queue restored from disk always starts paused.
  function settled(value) {
    const summary = sanitize(value);
    if (summary.subagents?.running) {
      summary.subagents = { ...summary.subagents, failed: summary.subagents.failed + summary.subagents.running, running: 0 };
    }
    if (summary.queued) summary.paused = true;
    return summary;
  }

  // Accept only the shape summarize() produces, e.g. from a list over IPC.
  function sanitize(value) {
    const summary = {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return summary;
    const number = item => Number.isSafeInteger(item) && item > 0 ? item : 0;
    if (value.draft === true) summary.draft = true;
    if (number(value.attachments)) summary.attachments = number(value.attachments);
    if (number(value.kb)) summary.kb = number(value.kb);
    if (number(value.queued)) {
      summary.queued = number(value.queued);
      if (value.paused === true) summary.paused = true;
    }
    if (number(value.scheduled)) summary.scheduled = number(value.scheduled);
    const tasks = value.tasks;
    if (tasks && number(tasks.total)) {
      summary.tasks = { done: Math.min(number(tasks.done), number(tasks.total)), total: number(tasks.total) };
    }
    const agents = value.subagents;
    if (agents && typeof agents === "object") {
      const next = { completed: number(agents.completed), running: number(agents.running), waiting: number(agents.waiting), failed: number(agents.failed) };
      next.total = Math.max(number(agents.total), next.completed + next.running + next.waiting + next.failed);
      if (next.total) summary.subagents = next;
    }
    return summary;
  }

  const signature = value => JSON.stringify(sanitize(value));

  return { summarize, settled, sanitize, signature };
});
