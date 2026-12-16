/* Client of YAAM's notification helper for macOS (scripts/macos-notifier.m,
 * built into node_modules/.yaam by scripts/macos-app-name.js).
 *
 * macOS refuses Notification Center notifications to YAAM started from
 * source, because npm starts Electron directly instead of through
 * LaunchServices. The helper is a small application that LaunchServices
 * starts (`open -g`), so macOS lets the person allow "YAAM" notifications.
 * It serves a Unix socket in the per-user temporary folder; this client
 * sends it the notifications to show and receives the clicks, one JSON
 * object per line. The helper also answers, without a connection, whether a
 * window is on screen (not minimized and on the Space being shown).
 */
const childProcess = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const BUNDLE_NAME = "YAAM Notifications.app";
const EXECUTABLE = "YAAMNotifications";
// A running legacy helper must not silently ignore chat dismissal requests.
const SOCKET_NAME = "YAAM-notifications-v3.sock";
const READY_TIMEOUT_MS = 3000;
const LINE_LIMIT = 1024 * 1024;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// The built helper: next to a packaged app's resources, or in node_modules/.yaam.
function helperBundle({ root = path.resolve(__dirname, "..", ".."), resourcesPath = process.resourcesPath } = {}) {
  const candidates = [resourcesPath && path.join(resourcesPath, BUNDLE_NAME), path.join(root, "node_modules", ".yaam", BUNDLE_NAME)];
  return candidates.find(candidate => candidate && fs.existsSync(path.join(candidate, "Contents", "MacOS", EXECUTABLE))) || "";
}

// The helper computes the same path when macOS starts it for a click.
function helperSocketPath() {
  let folder = "";
  try {
    folder = childProcess.execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8", timeout: 2000 }).trim();
  } catch {
    folder = "";
  }
  return path.join(folder || os.tmpdir(), SOCKET_NAME);
}

// The .app bundle of this process, so the helper can activate it.
function appBundlePath(executable = process.execPath) {
  const index = String(executable).lastIndexOf(".app/");
  return index > 0 ? executable.slice(0, index + 4) : "";
}

function launchWithLaunchServices(bundle) {
  return new Promise(resolve => {
    const env = { ...process.env };
    // Shared service: its lifetime is governed by client connections, never
    // by the ownership marker of whichever YAAM happened to launch it first.
    delete env.YAAM_PROCESS_OWNER;
    childProcess.execFile("/usr/bin/open", ["-n", "-g", "-a", bundle, "--args", "--launch-owner", String(process.pid)],
      { timeout: 10000, env }, error => resolve(!error));
  });
}

function createMacNotifierClient({
  bundle = "",
  socketPath = "",
  clientId = "",
  pid = process.pid,
  appBundle = appBundlePath(),
  getProject = () => "",
  onClick = () => {},
  onStatus = () => {},
  launch = launchWithLaunchServices,
  createConnection = target => net.createConnection(target),
  execFile = childProcess.execFile,
  connectTimeoutMs = 6000,
  requestTimeoutMs = 5000,
} = {}) {
  let socket = null;
  let connecting = null;
  let helloProject = null;
  let status = "unknown";
  let seq = 0;
  let shown = 0;
  let reconnects = 0;
  let closed = false;
  let closePromise = null;
  let reconnectTimer = null;
  const connections = new Set();
  const waiting = new Map();
  const executable = bundle ? path.join(bundle, "Contents", "MacOS", EXECUTABLE) : "";

  const available = () => Boolean(bundle && socketPath);

  function settle(message) {
    const entry = waiting.get(message.seq);
    if (!entry) return;
    waiting.delete(message.seq);
    clearTimeout(entry.timer);
    entry.resolve(message);
  }

  function setStatus(value) {
    if (typeof value !== "string" || !value || value === status) return;
    status = value;
    try { onStatus(status); } catch { /* a closed window cannot be told */ }
  }

  function receive(line, ready) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== "object") return;
    if (message.type === "ready") {
      setStatus(message.status);
      ready(message);
    } else if (message.type === "result") {
      if (message.status) setStatus(message.status);
      settle(message);
    } else if (message.type === "authorization") {
      setStatus(message.status);
    } else if (message.type === "click") {
      try { onClick(message); } catch { /* the click must not break the connection */ }
    }
  }

  function write(message) {
    if (!socket || socket.destroyed) return false;
    try {
      socket.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function tryConnect() {
    return new Promise(resolve => {
      let connection;
      try { connection = createConnection(socketPath); } catch { resolve(null); return; }
      connections.add(connection);
      connection.once("close", () => { connections.delete(connection); resolve(null); });
      const fail = () => { connection.destroy(); resolve(null); };
      connection.once("error", fail);
      connection.once("connect", () => {
        connection.removeListener("error", fail);
        resolve(connection);
      });
    });
  }

  function hello() {
    helloProject = getProject() || "";
    return write({ type: "hello", client: clientId, pid, project: helloProject, bundle: appBundle });
  }

  // Connects, starting the helper first when `launchIfNeeded`; resolves true
  // once the helper greeted this client.
  function open({ launchIfNeeded = true } = {}) {
    if (closed || !available()) return Promise.resolve(false);
    if (socket && !socket.destroyed) return Promise.resolve(true);
    if (connecting) return connecting;
    connecting = (async () => {
      let connection = await tryConnect();
      if (!connection && launchIfNeeded && !closed) {
        await launch(bundle);
        const deadline = Date.now() + connectTimeoutMs;
        while (!connection && !closed && Date.now() < deadline) {
          await delay(100);
          connection = await tryConnect();
        }
      }
      if (!connection || closed) { connection?.destroy(); return false; }
      let buffer = "";
      let ready;
      const greeted = new Promise(resolve => { ready = resolve; });
      connection.setEncoding("utf8");
      connection.on("data", data => {
        buffer += data;
        let newline;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          receive(line, ready);
        }
        if (buffer.length > LINE_LIMIT) connection.destroy();
      });
      connection.on("error", () => {});
      connection.on("close", () => {
        ready(null);
        if (socket === connection) socket = null;
        for (const message of [...waiting.keys()]) settle({ seq: message, ok: false, reason: "closed" });
        // Keep receiving the clicks of notifications already shown: a helper
        // that went away is started again by macOS for a click.
        if (!closed && shown > 0 && reconnects < 3) {
          reconnects += 1;
          reconnectTimer = setTimeout(() => { void open({ launchIfNeeded: false }); }, 1000 * reconnects);
        }
      });
      socket = connection;
      hello();
      let timer;
      const answer = await Promise.race([greeted, new Promise(resolve => { timer = setTimeout(resolve, READY_TIMEOUT_MS, null); })]);
      clearTimeout(timer);
      if (!answer) {
        connection.destroy();
        return false;
      }
      reconnects = 0;
      return true;
    })().finally(() => { connecting = null; });
    return connecting;
  }

  function request(message) {
    return new Promise(resolve => {
      const id = ++seq;
      const timer = setTimeout(() => settle({ seq: id, ok: false, reason: "timeout" }), requestTimeoutMs);
      waiting.set(id, { resolve, timer });
      if (!write({ ...message, seq: id })) settle({ seq: id, ok: false, reason: "closed" });
    });
  }

  async function show({ id, title, body, project = getProject() || "", conversationId = "", kind = "response", thread = "", sound = true } = {}) {
    if (!(await open({ launchIfNeeded: true }))) return { ok: false, reason: "unavailable" };
    if ((getProject() || "") !== helloProject) hello();
    const result = await request({ type: "show", id, title, body, project, conversationId, kind, thread, sound });
    if (result.ok) shown += 1;
    return result;
  }

  // Whether the window with this CGWindowID is on screen: false when it is
  // minimized or on another Space. null when the helper cannot tell.
  function windowState(windowId) {
    const number = Number(windowId);
    if (!executable || !Number.isSafeInteger(number) || number <= 0) return Promise.resolve(null);
    return new Promise(resolve => {
      execFile(executable, ["--window-state", String(number)], { timeout: 2000 }, (error, stdout) => {
        if (error) { resolve(null); return; }
        try {
          const state = JSON.parse(String(stdout).trim());
          resolve(state && typeof state.onScreen === "boolean" ? { exists: state.exists === true, onScreen: state.onScreen } : null);
        } catch {
          resolve(null);
        }
      });
    });
  }

  async function requestStatus() {
    // Reading permission does not ask for it: the helper only prompts on show.
    // Start it when needed so Settings works before the first notification.
    if (!(await open({ launchIfNeeded: true }))) {
      setStatus("unknown");
      return status;
    }
    const result = await request({ type: "status" });
    setStatus(result.ok && result.status ? result.status : "unknown");
    return status;
  }

  return {
    available,
    show,
    windowState,
    requestStatus,
    // Joins a helper that is already running (it may hold clicks of an
    // earlier session); never starts it.
    reconnect: () => open({ launchIfNeeded: false }),
    remove(ids) { if (Array.isArray(ids) && ids.length) write({ type: "remove", ids }); },
    async removeChat(conversationId, project = getProject() || "") {
      if (!(await open({ launchIfNeeded: true }))) return { ok: false, reason: "unavailable" };
      return request({ type: "remove-chat", conversationId, project });
    },
    // For checks against the real system (scripts/notifications-live-check.cjs):
    // the project's notifications in Notification Center, and a simulated click.
    async delivered() {
      if (!(await open({ launchIfNeeded: false }))) return null;
      const result = await request({ type: "delivered" });
      return result.ok && Array.isArray(result.items) ? result.items : null;
    },
    testClick: id => request({ type: "test-click", id }),
    close() {
      if (closePromise) return closePromise;
      closed = true;
      clearTimeout(reconnectTimer);
      closePromise = Promise.all([...connections].map(connection => new Promise(resolve => {
        if (connection.destroyed) { resolve(); return; }
        const timer = setTimeout(() => { connection.destroy(); resolve(); }, 1000);
        connection.once("close", () => { clearTimeout(timer); resolve(); });
      })));
      // The helper drops this lease and exits when its last client leaves.
      // It is shared: never kill it by name or terminate another YAAM's lease.
      if (socket && !socket.destroyed) {
        write({ type: "bye" });
        socket.end();
      }
      for (const connection of connections) if (connection !== socket) connection.destroy();
      socket = null;
      for (const seq of [...waiting.keys()]) settle({ seq, ok: false, reason: "closed" });
      return closePromise;
    },
    get status() { return status; },
    get connected() { return Boolean(socket && !socket.destroyed); },
  };
}

module.exports = { BUNDLE_NAME, EXECUTABLE, SOCKET_NAME, appBundlePath, createMacNotifierClient, helperBundle, helperSocketPath };
