/* One lazy Python PTY worker per open project. It owns the shells and log.
 * Only cursors, status and a short model input preview are pushed. Each xterm and MCP reader
 * pulls bounded pages independently, so a hidden pane never stalls a job. */
const path = require("node:path");
const fs = require("node:fs/promises");
const { fileURLToPath } = require("node:url");
const { createInterface } = require("node:readline");
const { ENGINE_CWD } = require("./paths");
const { chatsDir, CHAT_ID } = require("../shared/project-layout");
const { cliEnv } = require("../shared/connectors");

const failure = (error = "The terminal is unavailable.") => ({ ok: false, error });
const fieldsFor = {
  list_terminals: ["title"], create_terminal: ["shell", "title", "entry"], restart_terminal: ["terminal_id", "shell"],
  rename_terminal: ["terminal_id", "title"],
  write_terminal: ["terminal_id", "text"], read_terminal: ["terminal_id", "after", "before"],
  close_terminal: ["terminal_id"], resize: ["terminal_id", "cols", "rows"], probe: ["terminal_id"], shells: [],
};

async function spawnWorker() {
  const launch = await require("./engine-service").streamLauncher("terminal", ["-u", "-m", "engine.pty_service"],
    require("./engine").resolvePythonAsync);
  if (!launch) throw new Error("Python 3 was not found.");
  return launch({ cwd: ENGINE_CWD, env: cliEnv({ engineRoot: ENGINE_CWD }), windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
}

function worker(child, changed, retired) {
  let idle, serial = 0, dead = false;
  const pending = new Map(), active = new Map();
  function arm() {
    clearTimeout(idle);
    if (!active.size && !pending.size && !dead) {
      idle = setTimeout(stop, 5000);
      idle.unref?.();
    }
  }
  function stop() {
    if (dead) return;
    dead = true;
    clearTimeout(idle);
    retired();
    for (const { resolve, timer } of pending.values()) { clearTimeout(timer); resolve(failure()); }
    pending.clear();
    for (const [terminalId, chatId] of active) changed({ chatId, terminalId, error: "The terminal is unavailable." });
    active.clear();
    if (child.stdin.writable) child.stdin.end();
  }
  child.once("error", stop);
  child.once("close", stop);
  child.stdin.on("error", stop);
  // readline forwards errors from the PTY pipe to its own emitter.
  createInterface({ input: child.stdout }).on("error", stop).on("line", line => {
    if (dead) return;
    let event;
    try { event = JSON.parse(line); } catch { stop(); return; }
    if (event.event === "changed") {
      if (event.terminal?.running || event.terminal?.stopping) active.set(event.terminalId, event.chatId);
      else if (event.terminal || event.error) active.delete(event.terminalId);
      changed(event);
      arm();
      return;
    }
    const job = pending.get(event.id);
    if (!job) return;
    pending.delete(event.id);
    clearTimeout(job.timer);
    job.resolve(event.event === "reply" ? { ok: true, ...event.result } : failure(event.detail));
    arm();
  });
  function call(message) {
    if (dead || !child.stdin.writable) return Promise.resolve(failure());
    clearTimeout(idle);
    const id = String(++serial);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve(failure("The terminal did not respond."));
        arm();
      }, 15000);
      pending.set(id, { resolve, timer });
      child.stdin.write(JSON.stringify({ op: "chat", id, ...message }) + "\n", error => { if (error) stop(); });
    });
  }
  return { call, stop, active };
}

function registerChatTerminals({ ipcMain, projectPage, getRoot, pages, locale = () => "", translate = key => key, spawn = spawnWorker }) {
  let current;
  const waiting = new Map(), cursors = new Map();
  let painting;

  function trusted(event) {
    try {
      return event.senderFrame === event.sender.mainFrame && !event.sender.isDestroyed() &&
        path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(projectPage) && pages().includes(event.sender);
    } catch { return false; }
  }
  function publish(root, event, targets) {
    if (getRoot() !== root) return;
    for (const page of targets || pages()) {
      try {
        if (!page.isDestroyed()) page.send("chat:terminal-changed", event);
      } catch { /* The new page will load its own saved state. */ }
    }
  }
  function flush() {
    painting = null;
    const targets = pages();
    for (const { root, event } of cursors.values()) publish(root, event, targets);
    cursors.clear();
  }
  function notify(root, { chatId, terminalId, cursor, terminal, error, modelInput }) {
    const key = JSON.stringify([root, chatId, terminalId]);
    for (const changed of waiting.get(key) || []) changed(cursor, terminal, error);
    if (getRoot() !== root) return;
    const event = { chatId, terminalId, cursor, terminal, error, modelInput };
    // Status and typing should be immediate. During a flood even hidden
    // panes only need one notification per frame, never a copy of the text.
    if (terminal || error || modelInput) {
      cursors.delete(key);
      publish(root, event);
    } else {
      cursors.set(key, { root, event });
      if (!painting) { painting = setTimeout(flush, 16); painting.unref?.(); }
    }
  }
  function connect(root) {
    if (current?.root === root) return current.ready;
    const state = { root };
    current = state;
    const retired = () => { if (current === state) current = null; };
    state.ready = spawn().then(child => {
      const service = worker(child, event => notify(root, event), retired);
      state.service = service;
      if (current !== state) service.stop();
      return service;
    }).catch(error => { retired(); throw error; });
    return state.ready;
  }
  async function readOrWait(service, command, delay) {
    const { root, chatId, fields } = command;
    const key = JSON.stringify([root, chatId, fields.terminal_id]);
    let wake, timer;
    const change = new Promise(resolve => { wake = resolve; });
    // A name change updates the card without adding any terminal output.
    const changed = (cursor, terminal, error) => {
      if (error || (terminal && !terminal.running) || cursor > fields.after) wake();
    };
    if (!waiting.has(key)) waiting.set(key, new Set());
    const listeners = waiting.get(key);
    listeners.add(changed);
    try {
      const page = await service.call(command);
      if (!page.ok || page.events.length || !page.terminal.running) return page;
      timer = setTimeout(wake, delay);
      await change;
      if (getRoot() !== root) return failure();
      return service.call(command);
    } finally {
      clearTimeout(timer);
      listeners.delete(changed);
      if (!listeners.size) waiting.delete(key);
    }
  }
  async function request(root, chatId, action, input, model) {
    if (!root || root !== getRoot() || typeof chatId !== "string" || !CHAT_ID.test(chatId) ||
        typeof action !== "string" || !Object.hasOwn(fieldsFor, action) || !input || typeof input !== "object" ||
        Array.isArray(input) || (model ? action === "resize" || action === "rename_terminal" : action === "probe")) return failure();
    const allowed = [...fieldsFor[action]];
    if (model && action === "write_terminal") allowed.push("version", "cwd");
    if (action === "read_terminal") allowed.push(...(model ? ["wait_ms"] : ["transcript", "screen"]));
    if (Object.keys(input).some(key => !allowed.includes(key))) return failure();
    const { wait_ms: delay, ...fields } = input;
    if (fields.terminal_id !== undefined && (typeof fields.terminal_id !== "string" || !/^term-[a-f0-9]{24}$/.test(fields.terminal_id))) return failure();
    if (action === "rename_terminal" && (!fields.terminal_id || typeof fields.title !== "string")) return failure();
    if (action === "write_terminal" && (typeof fields.text !== "string" || !fields.text || Buffer.byteLength(fields.text) > 65536)) return failure();
    if (action === "create_terminal" && fields.title == null) fields.prefix = translate("Terminal");
    if (action === "create_terminal" || action === "restart_terminal") fields.locale = locale();
    try {
      // Chats without terminals incur no worker, database or history scan.
      if (!model && action === "list_terminals") {
        try { await fs.lstat(path.join(chatsDir(root), chatId, "chat-terminals.sqlite3")); }
        catch (error) { if (error.code === "ENOENT") return { ok: true, terminals: [] }; throw error; }
      }
      if (root !== getRoot()) return failure();
      const service = await connect(root);
      if (root !== getRoot() || service !== current?.service) return failure();
      const command = { root, chatId, action, model, fields };
      const result = action === "read_terminal" && Number.isSafeInteger(fields.after) && Number.isInteger(delay) && delay > 0
        ? await readOrWait(service, command, Math.min(10000, delay)) : await service.call(command);
      if (model && action === "list_terminals" && result.ok) {
        const choices = await service.call({ action: "shells" });
        if (!choices.ok) return choices;
        Object.assign(result, choices);
      }
      return root === getRoot() ? result : failure();
    } catch { return failure(); }
  }

  ipcMain.handle("chat:terminal", (event, chatId, op, fields = {}) =>
    trusted(event) ? request(getRoot(), chatId, op, fields, false) : failure());

  function managed(message, runnerRoot) {
    const root = getRoot();
    if (!root || typeof runnerRoot !== "string" || !runnerRoot || typeof message?.actor_project_root !== "string" ||
        !message.actor_project_root || path.resolve(runnerRoot) !== path.resolve(root) ||
        path.resolve(message.actor_project_root) !== path.resolve(root)) return failure();
    return request(root, message.actor_chat_id, message.op, message.fields, true);
  }
  async function close(root, chatIds) {
    const state = current;
    if (!state || root && state.root !== root) return;
    if (!chatIds) {
      current = null;
      clearTimeout(painting);
      painting = null;
      cursors.clear();
    }
    const service = await state.ready.catch(() => null);
    if (!service) return;
    const result = await service.call({ action: "release", chatIds });
    if (!chatIds || !result.ok) service.stop();
  }
  return { managed, close, conversations: () => [...new Set(current?.service?.active.values() || [])] };
}

module.exports = { registerChatTerminals };
