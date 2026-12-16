(() => {
  // The chat's task list: kept by the model through YAAM_task_chat_sys, saved
  // in the chat JSON and shown above the message box. Shared by the renderer
  // and the main process so both accept exactly the same records. A task can
  // group others: a subtask carries the parentId of its group, and the list is
  // kept in outline order (a group followed by its subtasks). A task may be
  // suspended (set aside on the user's instruction) and may belong to one
  // subagent (agentId, agentTitle), shown as a robot with the subagent's name.
  const MAX_TASKS = 200;
  const MAX_TEXT = 500;
  const MAX_NESTING = 3;
  const MAX_AGENT_ID = 200;
  const MAX_AGENT_TITLE = 80;
  const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;
  const CONTROL = new RegExp("[\\x00-\\x1f\\x7f]");

  function timestamp(value) {
    return typeof value === "string" && value && value.length <= 64 && !CONTROL.test(value) ? value : "";
  }

  function validAgentId(value) {
    return typeof value === "string" && value.length > 0 && value.length <= MAX_AGENT_ID && value === value.trim() && !CONTROL.test(value);
  }

  function normalizeTask(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (typeof value.id !== "string" || !TASK_ID.test(value.id) || typeof value.text !== "string") return null;
    const text = value.text.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
    if (!text) return null;
    const task = { id: value.id, text, done: value.done === true };
    if (typeof value.parentId === "string" && value.parentId !== value.id && TASK_ID.test(value.parentId)) task.parentId = value.parentId;
    if (value.suspended === true && !task.done) task.suspended = true;
    if (validAgentId(value.agentId)) {
      task.agentId = value.agentId;
      const title = typeof value.agentTitle === "string" ? value.agentTitle.replace(/\s+/g, " ").trim().slice(0, MAX_AGENT_TITLE) : "";
      if (title) task.agentTitle = title;
    }
    for (const key of ["createdAt", "updatedAt", "completedAt", "suspendedAt", "assignedAt"]) {
      if ((key === "suspendedAt" && !task.suspended) || (key === "assignedAt" && !task.agentId)) continue;
      const stamp = timestamp(value[key]);
      if (stamp) task[key] = stamp;
    }
    return task;
  }

  // Parent links that point nowhere, close a cycle or nest too deep are
  // dropped: the task becomes top-level, exactly as in the engine.
  function resolveParents(tasks) {
    const byId = new Map(tasks.map(task => [task.id, task]));
    for (const task of tasks) if (task.parentId && !byId.has(task.parentId)) delete task.parentId;
    for (const task of tasks) {
      const seen = new Set([task.id]);
      let current = task;
      let hops = 0;
      while (current.parentId) {
        const parent = byId.get(current.parentId);
        hops += 1;
        if (seen.has(parent.id) || hops >= MAX_NESTING) { delete task.parentId; break; }
        seen.add(parent.id);
        current = parent;
      }
    }
    return tasks;
  }

  function childrenOf(tasks) {
    const children = new Map();
    for (const task of tasks) {
      const key = task.parentId || "";
      if (!children.has(key)) children.set(key, []);
      children.get(key).push(task);
    }
    return children;
  }

  // A group is never done while one of its subtasks is open, as in the engine.
  function consistentGroups(tasks) {
    const children = childrenOf(tasks);
    const openBelow = task => (children.get(task.id) || []).some(child => !child.done || openBelow(child));
    for (const task of tasks) {
      if (task.done && openBelow(task)) { task.done = false; delete task.completedAt; }
    }
    return tasks;
  }

  function outline(tasks) {
    const children = childrenOf(tasks);
    const ordered = [];
    const walk = (parent, depth) => {
      for (const task of children.get(parent) || []) {
        ordered.push(task);
        depths.set(task.id, depth);
        walk(task.id, depth + 1);
      }
    };
    const depths = new Map();
    walk("", 0);
    return { ordered, depths, children };
  }

  function normalize(value) {
    const tasks = [];
    const seen = new Set();
    for (const item of Array.isArray(value) ? value : []) {
      const task = normalizeTask(item);
      if (!task || seen.has(task.id)) continue;
      seen.add(task.id);
      tasks.push(task);
      if (tasks.length >= MAX_TASKS) break;
    }
    return outline(consistentGroups(resolveParents(tasks))).ordered;
  }

  function same(a, b) {
    const left = normalize(a), right = normalize(b);
    return left.length === right.length && left.every((task, index) => task.id === right[index].id
      && task.text === right[index].text && task.done === right[index].done && (task.parentId || "") === (right[index].parentId || "")
      && (task.suspended === true) === (right[index].suspended === true)
      && (task.agentId || "") === (right[index].agentId || "") && (task.agentTitle || "") === (right[index].agentTitle || ""));
  }

  // Suspended tasks and everything inside them: a suspended group sets its subtasks aside too.
  function suspendedIds(tasks) {
    const byId = new Map(tasks.map(task => [task.id, task]));
    const result = new Set();
    for (const task of tasks) {
      for (let current = task; current; current = current.parentId ? byId.get(current.parentId) : null) {
        if (current.suspended) { result.add(task.id); break; }
      }
    }
    return result;
  }

  // The completed tasks the user can empty: done, with every subtask removable as well.
  function removableCompleted(tasks, wanted = null) {
    const list = normalize(tasks);
    const children = childrenOf(list);
    const result = new Set();
    const visit = task => {
      const inner = (children.get(task.id) || []).map(visit).every(Boolean);
      const removable = inner && task.done && (!wanted || wanted.has(task.id));
      if (removable) result.add(task.id);
      return removable;
    };
    for (const task of children.get("") || []) visit(task);
    return result;
  }

  // The list after the user empties its completed tasks, and the IDs removed.
  function clearCompleted(tasks, wanted = null) {
    const list = normalize(tasks);
    const removed = removableCompleted(list, wanted);
    return { tasks: list.filter(task => !removed.has(task.id)), cleared: [...removed] };
  }

  const STATE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path class="chat-task-check" d="M8.4 12.3l2.4 2.4 4.8-5"/><path class="chat-task-pause" d="M10.2 9v6M13.8 9v6"/></svg>';
  const TIP_ID = "chat-task-agent-tip";

  // One floating tooltip for the robot icons: fixed in the viewport, so the
  // scrolling task panel never clips it.
  function tipElement(document) {
    let tip = document.getElementById(TIP_ID);
    if (!tip) {
      tip = document.createElement("div");
      tip.id = TIP_ID;
      tip.className = "chat-task-agent-tip";
      tip.setAttribute("role", "tooltip");
      tip.hidden = true;
      document.body.append(tip);
    }
    return tip;
  }

  function showAgentTip(icon) {
    const text = icon.dataset.agentTitle || "";
    const document = icon.ownerDocument;
    if (!text || !icon.isConnected || icon.hidden || !document?.body) return;
    const view = document.defaultView;
    const tip = tipElement(document);
    tip.textContent = text;
    tip.dataset.taskId = icon.closest(".chat-task")?.dataset.taskId || "";
    tip.hidden = false;
    const rect = icon.getBoundingClientRect();
    const box = tip.getBoundingClientRect();
    const margin = 6;
    let top = rect.top - box.height - margin;
    if (top < margin) top = rect.bottom + margin;
    const left = Math.max(margin, Math.min(rect.left + rect.width / 2 - box.width / 2, (view?.innerWidth || 0) - box.width - margin));
    tip.style.top = `${Math.round(top)}px`;
    tip.style.left = `${Math.round(left)}px`;
    icon.setAttribute("aria-describedby", TIP_ID);
  }

  function hideAgentTip(icon) {
    const document = icon?.ownerDocument;
    const tip = document?.getElementById(TIP_ID);
    if (tip && (!icon || tip.dataset.taskId === (icon.closest(".chat-task")?.dataset.taskId || ""))) tip.hidden = true;
    icon?.removeAttribute("aria-describedby");
  }

  function agentIcon(document) {
    const icon = document.createElement("span");
    icon.className = "chat-task-agent";
    icon.setAttribute("role", "img");
    icon.tabIndex = 0;
    // An empty title keeps the row's own tooltip (the task text) off the icon.
    icon.setAttribute("title", "");
    icon.hidden = true;
    // The robot (Icons8 "bot", as for the chat's subagents) is a masked glyph inside.
    const glyph = document.createElement("span");
    glyph.className = "chat-task-agent-icon";
    glyph.setAttribute("aria-hidden", "true");
    icon.append(glyph);
    icon.addEventListener("mouseenter", () => showAgentTip(icon));
    icon.addEventListener("focus", () => showAgentTip(icon));
    icon.addEventListener("mouseleave", () => hideAgentTip(icon));
    icon.addEventListener("blur", () => hideAgentTip(icon));
    return icon;
  }

  // Rows are reused across refreshes so a streaming update never resets the
  // user's scroll position or hover in the list. A group shows how many of
  // its direct subtasks are done; a subtask is indented under its group.
  // The container is the task panel: its rows go into its .chat-tasks-list
  // (the container itself when it has none) and its .chat-tasks-clear button
  // empties the completed tasks, enabled only while some are completed.
  function render(container, tasks, host = {}) {
    if (!container) return [];
    const t = host.t || (key => key);
    const items = normalize(tasks);
    const { depths, children } = outline(items);
    const aside = suspendedIds(items);
    const list = container.querySelector(":scope > .chat-tasks-list") || container;
    container.classList.toggle("hidden", items.length === 0);
    list.setAttribute("role", "list");
    list.setAttribute("aria-label", t("Tasks"));
    const document = container.ownerDocument;
    const existing = new Map([...list.children].filter(row => row.dataset.taskId).map(row => [row.dataset.taskId, row]));
    const rows = [];
    for (const task of items) {
      let row = existing.get(task.id);
      existing.delete(task.id);
      if (!row) {
        row = document.createElement("div");
        row.className = "chat-task";
        row.dataset.taskId = task.id;
        row.setAttribute("role", "listitem");
        const state = document.createElement("span");
        state.className = "chat-task-state";
        state.setAttribute("aria-hidden", "true");
        state.innerHTML = STATE_ICON;
        const text = document.createElement("span");
        text.className = "chat-task-text";
        const count = document.createElement("span");
        count.className = "chat-task-count";
        count.setAttribute("aria-hidden", "true");
        row.append(state, text, agentIcon(document), count);
      }
      const depth = depths.get(task.id) || 0;
      const subtasks = children.get(task.id) || [];
      const done = subtasks.filter(item => item.done).length;
      const suspended = aside.has(task.id);
      row.classList.toggle("is-done", task.done);
      row.classList.toggle("is-suspended", suspended);
      row.classList.toggle("is-group", subtasks.length > 0);
      row.classList.toggle("is-subtask", depth > 0);
      if (row.dataset.depth !== String(depth)) { row.dataset.depth = String(depth); row.style.setProperty("--chat-task-depth", String(depth)); }
      const text = row.querySelector(".chat-task-text");
      if (text.textContent !== task.text) text.textContent = task.text;
      const count = row.querySelector(".chat-task-count");
      const counter = subtasks.length ? `${done}/${subtasks.length}` : "";
      if (count.textContent !== counter) count.textContent = counter;
      // An assignment can outlive the child, e.g. after the archive is emptied.
      const icon = row.querySelector(".chat-task-agent");
      const agent = task.agentId ? host.agentTitle?.(task.agentId) || "" : "";
      row.classList.toggle("is-assigned", Boolean(agent));
      if (icon.hidden !== !agent) icon.hidden = !agent;
      if (!agent) hideAgentTip(icon);
      if ((icon.dataset.agentTitle || "") !== agent) icon.dataset.agentTitle = agent;
      const agentLabel = agent ? t("Assigned to subagent: {title}", { title: agent }) : "";
      if ((icon.getAttribute("aria-label") || "") !== agentLabel) {
        if (agentLabel) icon.setAttribute("aria-label", agentLabel); else icon.removeAttribute("aria-label");
      }
      const progress = subtasks.length ? ` · ${t("{done} of {total} subtasks completed", { done, total: subtasks.length })}` : "";
      const status = task.done ? "Task completed" : suspended ? "Task suspended" : "Task not completed";
      const label = `${t(status)}: ${task.text}${progress}${agent ? ` · ${agentLabel}` : ""}`;
      if (row.getAttribute("aria-label") !== label) row.setAttribute("aria-label", label);
      if (row.title !== task.text) row.title = task.text;
      rows.push(row);
    }
    for (const row of existing.values()) { hideAgentTip(row.querySelector(".chat-task-agent")); row.remove(); }
    for (const [index, row] of rows.entries()) {
      const current = list.children[index] || null;
      if (current !== row) list.insertBefore(row, current);
    }
    const clear = list === container ? null : container.querySelector(":scope > .chat-tasks-clear");
    if (clear) {
      const available = host.canClear !== false;
      const removable = available ? removableCompleted(items).size : 0;
      clear.hidden = !available;
      clear.disabled = removable === 0;
      const tip = t("Clear completed tasks");
      if (clear.getAttribute("aria-label") !== tip) clear.setAttribute("aria-label", tip);
      if (clear.getAttribute("data-tip") !== tip) clear.setAttribute("data-tip", tip);
      clear.dataset.count = String(removable);
    }
    return items;
  }

  const api = { MAX_TASKS, MAX_TEXT, MAX_NESTING, MAX_AGENT_ID, MAX_AGENT_TITLE, normalize, normalizeTask, outline, same,
    suspendedIds, removableCompleted, clearCompleted, render };
  if (typeof window === "object") window.YAAMChatTasks = api;
  if (typeof module === "object") module.exports = api;
})();
