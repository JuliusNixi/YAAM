/* Interactive terminals of the Code section: one engine pseudo-terminal
 * per session, owned by the project page that started it. The page draws the
 * sessions with xterm.js; this module only starts shells, relays their bytes
 * with flow control and knows the folder each shell is working in. */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { listShellsAsync, resolveCandidate } = require("../shared/shells");
const service = require("./engine-service");
const { SESSION_ID } = require("./terminal-state");
const cSettings = require("./code-c-settings");

const HIGH_WATER = 256 * 1024;   // output awaiting the page before the shell is paused
const LOW_WATER = 64 * 1024;     // ...and how little must remain before it resumes
const FLUSH_MS = 5;              // bursts of output travel to the page together
const KILL_WAIT_MS = 1500;       // a shell that ignores the hang-up is killed
const MAX_COLS = 1000;
const MAX_ROWS = 500;
const MAX_SESSIONS = 64;
const ERRORS = {
  unavailable: "Terminals are not available on this computer: the PTY module could not be loaded.",
  start: "The terminal could not be started.",
  shell: "No shell was found.",
};

function extraShells(platform, env) {
  const keys = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LOCALAPPDATA", "LocalAppData", "SystemRoot"];
  const locations = Object.fromEntries(keys.filter(key => env[key]).map(key => [key, env[key]]));
  return service.callSync("terminal.extraShells", {platform, env: locations});
}
function shellArguments(id, platform) { return service.callSync("terminal.arguments", {id, platform}); }

function clampSize(value, max, fallback) {
  return Number.isInteger(value) && value > 0 && value <= max ? value : fallback;
}

function newSessionId() {
  return `t${Date.now().toString(36)}${crypto.randomBytes(4).toString("hex")}`;
}

function createTerminals({ getProjectRoot, loadPty, platform = process.platform, env = process.env,
  homeDir = os.homedir(), findShells = listShellsAsync, resolve = resolveCandidate, fileSystem = fs, run = execFile,
  locale = () => "", setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const sessions = new Map();
  const opening = new Set();
  const ownerGenerations = new Map();
  let generation = 0;
  let ptyModule = null;

  function pty() {
    if (ptyModule) return ptyModule;
    if (loadPty) { ptyModule = loadPty(); return ptyModule; }
    ptyModule = require("./pty-client");
    return ptyModule;
  }

  const customCatalog = findShells !== listShellsAsync || resolve !== resolveCandidate;
  function shells() {
    if (!customCatalog) return service.call("terminal.shells");
    function merge(base) {
      const additional = extraShells(platform, env).map(([id, name, candidates]) =>
        ({id, name, path: candidates.map(candidate => resolve(candidate)).find(Boolean) || null}));
      return service.callSync("terminal.shells", {base, additional, platform, preferredShell: env.SHELL || ""});
    }
    const base = findShells();
    return base?.then ? base.then(merge) : merge(base);
  }

  // Relative inside the project, so the memory survives moving the project.
  function describeFolder(project, absolute) {
    if (!absolute) return "";
    const relative = path.relative(project, absolute);
    if (relative === "") return ".";
    if (relative.startsWith("..") || path.isAbsolute(relative)) return absolute;
    return relative.split(path.sep).join("/");
  }

  function owned(owner, id) {
    const session = sessions.get(id);
    return session && session.owner === owner ? session : null;
  }

  function flush(session) {
    if (session.flushTimer) { clearTimer(session.flushTimer); session.flushTimer = null; }
    if (!session.pending.length) return;
    const text = session.pending.join("");
    session.pending = [];
    session.unacked += text.length;
    session.sink.data(session.id, text);
    if (!session.paused && session.unacked > HIGH_WATER) {
      session.paused = true;
      try { session.child.pause(); } catch { /* already gone */ }
    }
  }

  function queue(session, text) {
    session.pending.push(text);
    if (!session.flushTimer) session.flushTimer = setTimer(() => flush(session), FLUSH_MS);
  }

  function finish(session, exitCode, signal) {
    if (session.exited) return;
    session.exited = true;
    flush(session);
    if (session.killTimer) clearTimer(session.killTimer);
    sessions.delete(session.id);
    void cSettings.cleanup(session.build);
    session.sink.exit(session.id, { exitCode: exitCode ?? null, signal: signal ?? null });
  }

  async function create(owner, options = {}, sink) {
    const project = getProjectRoot();
    const startedGeneration = generation, ownerGeneration = ownerGenerations.get(owner);
    if (!project || !sink) return { ok: false, errorKey: ERRORS.start };
    if (sessions.size + opening.size >= MAX_SESSIONS) return { ok: false, errorKey: ERRORS.start };
    let module;
    try { module = pty(); }
    catch (error) { return { ok: false, errorKey: ERRORS.unavailable, detail: error?.message || "" }; }
    let plan;
    try {
      const language = locale();
      let localeInstalled;
      if (fileSystem !== fs && language && platform === "darwin") {
        try { localeInstalled = fileSystem.statSync(path.join("/usr/share/locale", language.replace("-", "_") + ".UTF-8")).isDirectory(); }
        catch { localeInstalled = false; }
      }
      const needsShell = !["pythonFile", "cFile", "nodeFile"].some(key => Object.hasOwn(options, key));
      const catalogOverride = customCatalog && needsShell ? await shells() : undefined;
      plan = await service.call("terminal.prepare", {project, options, platform, home: homeDir, catalogOverride,
        locale: language, localeInstalled, languageSet: Boolean(env.LANG || env.LC_ALL || env.LC_CTYPE)});
    } catch (error) { return {ok: false, errorKey: ERRORS.start, detail: error.message}; }
    if (!plan.ok) return plan;
    const {build, shell, cwd, cols, rows} = plan;
    const environment = {...env, ...plan.env};
    for (const key of plan.unset) delete environment[key];
    if (getProjectRoot() !== project || generation !== startedGeneration || ownerGenerations.get(owner) !== ownerGeneration) {
      await cSettings.cleanup(build);
      return { ok: false, errorKey: ERRORS.start };
    }
    if (sessions.size + opening.size >= MAX_SESSIONS) {
      await cSettings.cleanup(build);
      return {ok: false, errorKey: ERRORS.start};
    }
    const id = typeof options.id === "string" && SESSION_ID.test(options.id) && !sessions.has(options.id) && !opening.has(options.id) ? options.id : newSessionId();
    opening.add(id);
    let child;
    try {
      child = await module.spawn(shell.path, plan.args, { name: "xterm-256color", cols, rows, cwd, env: environment, useConpty: true,
        ...(build && module.managesBuild ? {build} : {}) });
    } catch (error) {
      await cSettings.cleanup(build);
      return { ok: false, errorKey: ERRORS.start, detail: error?.message || "" };
    } finally { opening.delete(id); }
    if (getProjectRoot() !== project || generation !== startedGeneration || ownerGenerations.get(owner) !== ownerGeneration) {
      child.kill();
      await cSettings.cleanup(build);
      return {ok: false, errorKey: ERRORS.start};
    }
    const session = { id, owner, child, pid: child.pid, shell, cwd, cols, rows, sink, pending: [], flushTimer: null,
      unacked: 0, paused: false, exited: false, killTimer: null, cwdProbe: null, lastCwd: cwd,
      build: module.managesBuild ? null : build, compiling: Boolean(build) && !module.managesBuild, stopping: false };
    sessions.set(id, session);
    function connect(process) {
      process.onData((text) => { if (!session.exited) queue(session, text); });
      process.onExit(async ({ exitCode, signal }) => {
        if (session.exited || session.child !== process) return;
        if (session.compiling && exitCode === 0 && !signal && !session.stopping && getProjectRoot() === project) {
          session.compiling = false;
          flush(session);
          try {
            let replacement = module.spawn(build.program, [], { name: "xterm-256color", cols: session.cols, rows: session.rows, cwd, env: environment, useConpty: true });
            if (replacement?.then) replacement = await replacement;
            if (session.stopping || getProjectRoot() !== project) {
              replacement.kill();
              finish(session, null, null);
              return;
            }
            session.child = replacement;
            session.pid = session.child.pid;
            session.cwdProbe = null;
            connect(session.child);
            session.paused = session.unacked > HIGH_WATER;
            if (session.paused) session.child.pause();
            return;
          } catch (error) {
            queue(session, `\r\n${error.message}\r\n`);
            finish(session, 1, null);
            return;
          }
        }
        finish(session, exitCode, signal);
      });
    }
    connect(child);
    return { ok: true, id, pid: child.pid, shell: { id: shell.id, name: shell.name }, cwd, cols, rows, ...(!plan.persistent ? { persistent: false } : {}) };
  }

  function write(owner, id, data) {
    const session = owned(owner, id);
    if (!session || typeof data !== "string" || !data) return false;
    if (session.compiling && data.includes("\x03")) session.stopping = true;
    try { session.child.write(data); } catch { return false; }
    return true;
  }

  function resize(owner, id, cols, rows) {
    const session = owned(owner, id);
    if (!session) return false;
    const width = clampSize(cols, MAX_COLS, session.cols), height = clampSize(rows, MAX_ROWS, session.rows);
    if (width === session.cols && height === session.rows) return true;
    session.cols = width;
    session.rows = height;
    try { session.child.resize(width, height); } catch { return false; }
    return true;
  }

  function ack(owner, id, count) {
    const session = owned(owner, id);
    if (!session || !Number.isFinite(count) || count <= 0) return;
    session.unacked = Math.max(0, session.unacked - count);
    if (session.paused && session.unacked <= LOW_WATER) {
      session.paused = false;
      try { session.child.resume(); } catch { /* already gone */ }
    }
  }

  // Hang up first, as closing a terminal window does; a shell that survives
  // the hang-up is killed shortly after. Windows knows no signals.
  function terminate(session) {
    if (session.exited || session.killTimer) return;
    session.stopping = true;
    if (session.paused) { session.paused = false; try { session.child.resume(); } catch { /* ignore */ } }
    try { session.child.kill(); } catch { /* already gone */ }
    session.killTimer = setTimer(() => {
      session.killTimer = null;
      if (session.exited || platform === "win32") return;
      try { session.child.kill("SIGKILL"); } catch { /* already gone */ }
    }, KILL_WAIT_MS);
    session.killTimer.unref?.();
  }

  function kill(owner, id) {
    const session = owned(owner, id);
    if (!session) return { ok: false };
    terminate(session);
    return { ok: true };
  }

  function closeAll(owner) {
    if (owner === undefined) { generation++; ownerGenerations.clear(); }
    else ownerGenerations.set(owner, (ownerGenerations.get(owner) || 0) + 1);
    let count = 0;
    for (const session of [...sessions.values()]) {
      if (owner !== undefined && session.owner !== owner) continue;
      terminate(session);
      count += 1;
    }
    return count;
  }

  function probeCwd(session) {
    const pid = session.child.pid;
    if (run === execFile && fileSystem === fs) return service.call("terminal.cwd", {pid});
    if (platform === "linux") return fileSystem.promises.readlink(`/proc/${pid}/cwd`);
    if (platform === "darwin") {
      return new Promise((resolve, reject) => {
        run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { timeout: 2000 }, (error, stdout) => {
          const line = String(stdout || "").split(/\r?\n/).find((item) => item.startsWith("n/"));
          if (line) resolve(line.slice(1));
          else reject(error || new Error("no cwd"));
        });
      });
    }
    return Promise.reject(new Error("unsupported"));
  }

  // The folder the shell is in right now: Linux and macOS ask the system,
  // elsewhere the last known folder is kept. One question at a time per shell.
  async function currentCwd(owner, id) {
    const session = owned(owner, id);
    if (!session) return null;
    if (session.cwdProbe) return session.cwdProbe;
    session.cwdProbe = probeCwd(session).then((dir) => {
      if (typeof dir === "string" && dir && path.isAbsolute(dir)) session.lastCwd = dir;
      return session.lastCwd;
    }, () => session.lastCwd).finally(() => { session.cwdProbe = null; });
    return session.cwdProbe;
  }

  function list(owner) {
    return [...sessions.values()].filter((session) => owner === undefined || session.owner === owner)
      .map((session) => ({ id: session.id, pid: session.child.pid, shell: session.shell.id, cwd: session.cwd, cols: session.cols, rows: session.rows }));
  }

  return { shells, create, write, resize, ack, kill, closeAll, currentCwd, describeFolder, list, ERRORS };
}

module.exports = { createTerminals, extraShells, shellArguments, ERRORS, HIGH_WATER, LOW_WATER };
