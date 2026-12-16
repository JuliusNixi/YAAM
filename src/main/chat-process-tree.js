const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { performance } = require("node:perf_hooks");

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const inventories = new WeakMap();

async function processTable(timeout = 1000) {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], { timeout });
  return stdout.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), group: Number(match[3]), state: match[4], started: match[5] }] : [];
  });
}

function sameProcess(entry, remembered) {
  return remembered != null && entry.started === remembered;
}

// Retain identities across failed Stop attempts. A detached MCP child can outlive
// its parent and be reparented to launchd before the user retries Stop.
function inventoryFor(child) {
  let inventory = inventories.get(child);
  if (!inventory) {
    inventory = { initialized: false, processes: new Map(), groups: new Map() };
    inventories.set(child, inventory);
  }
  return inventory;
}

function discover(table, child, inventory) {
  const rows = new Map(table.map((entry) => [entry.pid, entry]));
  const rootExited = child.exitCode != null || child.signalCode != null;
  if (!inventory.initialized) {
    const root = rows.get(child.pid);
    if (root && !rootExited) inventory.processes.set(root.pid, root.started);
    else if (!root) {
      // The engine can exit between Stop and the first ps snapshot. Its live
      // children/group members still provide ownership evidence; an unrelated
      // process reusing the root PID does not.
      for (const entry of table) {
        if (entry.parent === child.pid || entry.group === child.pid) {
          inventory.processes.set(entry.pid, entry.started);
          if (entry.group === child.pid) inventory.groups.set(child.pid, `departed-engine:${child.pid}`);
        }
      }
    }
    // A detached child already reparented before any observation has no
    // recoverable ancestry in ps; only observed identities can be followed safely.
    inventory.initialized = true;
  }
  const owned = new Set();
  for (const [pid, started] of inventory.processes) {
    const entry = rows.get(pid);
    if (entry && sameProcess(entry, started) && !(pid === child.pid && rootExited)) owned.add(pid);
  }
  // A recycled group leader must never make a foreign group part of this run.
  for (const [group, started] of inventory.groups) {
    const leader = rows.get(group);
    if (leader && !sameProcess(leader, started)) inventory.groups.delete(group);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of table) {
      if (owned.has(entry.pid)) {
        if (entry.group === entry.pid) inventory.groups.set(entry.group, entry.started);
        continue;
      }
      // A PID known under a different start time belongs to a different process.
      if (inventory.processes.has(entry.pid)) continue;
      const ownedGroup = inventory.groups.has(entry.group)
        && table.some((member) => member.group === entry.group && owned.has(member.pid));
      if (owned.has(entry.parent) || ownedGroup) {
        inventory.processes.set(entry.pid, entry.started);
        owned.add(entry.pid);
        changed = true;
      }
    }
  }
  return table.filter((entry) => owned.has(entry.pid) && !entry.state.startsWith("Z"));
}

/**
 * Stop only this engine and its observed descendants; never elevate privileges.
 * Optional deps make process races, EPERM and the time limit testable offline.
 * processTable(timeoutMs) returns {pid,parent,group,state,started} records.
 */
async function terminateTree(child, graceMs = 800, deps = {}) {
  if (child?.stopEngineStream) return child.stopEngineStream();
  if (!Number.isSafeInteger(child?.pid) || child.pid <= 1) return;
  const platform = deps.platform || process.platform;
  const now = deps.now || (() => performance.now());
  const delay = deps.delay || sleep;
  const kill = deps.kill || ((pid, signal) => process.kill(pid, signal));
  const inspectTable = deps.processTable || processTable;
  const runCommand = deps.execFile || execFileAsync;
  const requestedGrace = Number(graceMs);
  const requestedKillWait = Number(deps.killWaitMs ?? 1600);
  const grace = Number.isFinite(requestedGrace) ? Math.max(0, requestedGrace) : 800;
  const killWait = Number.isFinite(requestedKillWait) ? Math.max(1, requestedKillWait) : 1600;
  const startedAt = now();
  const termDeadline = startedAt + grace;
  const deadline = termDeadline + killWait;

  async function withinTimeout(work, timeout) {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(work),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("Process inspection timed out."), { code: "ETIMEDOUT" })), timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  if (platform === "win32" && !deps.preserveRoot) {
    try {
      const timeout = Math.ceil(grace + killWait);
      await withinTimeout(() => runCommand("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout }), timeout);
    } catch (error) {
      if (child.exitCode == null && child.signalCode == null) {
        throw new Error(`Could not stop chat process PID ${child.pid} (${error.code || "taskkill"}): ${error.message}`);
      }
    }
    return;
  }

  const inventory = inventoryFor(child);
  const failures = new Map();
  const signalled = new Set();
  let living = [];

  async function inspect() {
    try {
      const timeout = Math.max(1, Math.min(deps.inspectionTimeoutMs ?? 1000, Math.ceil(deadline - now())));
      const table = await withinTimeout(() => inspectTable(timeout), timeout);
      if (!Array.isArray(table) || table.some((entry) => !Number.isSafeInteger(entry.pid)
        || !Number.isSafeInteger(entry.parent) || !Number.isSafeInteger(entry.group)
        || typeof entry.started !== "string" || !entry.started || typeof entry.state !== "string")) {
        throw new Error("Invalid process inventory.");
      }
      const preserved = new Set(deps.preservePids?.() || []);
      if (deps.preserveRoot) preserved.add(child.pid);
      living = discover(table, child, inventory).filter(entry => !preserved.has(entry.pid));
      return living;
    } catch (cause) {
      const observed = living.length ? ` Last observed running PIDs: ${living.map((entry) => entry.pid).join(", ")}.` : "";
      const error = new Error(`Could not verify chat process termination (${cause.code || "inspection failed"}: ${cause.message}).${observed}`);
      error.code = "CHAT_PROCESS_INSPECTION_FAILED";
      error.cause = cause;
      throw error;
    }
  }

  async function signalTarget(target, identity, signal) {
    const key = `${signal}:${target}:${identity}`;
    if (signalled.has(key)) return;
    signalled.add(key);
    try {
      await kill(target, signal);
      failures.delete(target);
    } catch (error) {
      // A target disappearing between ps and kill is an ordinary exit race.
      if (error.code !== "ESRCH") failures.set(target, error);
    }
  }

  function timeoutError() {
    const survivors = living.map((entry) => {
      const failure = failures.get(entry.pid) || failures.get(-entry.group);
      return { pid: entry.pid, code: failure?.code || "still running" };
    });
    const error = new Error(`Could not stop chat processes within ${Math.ceil(grace + killWait)} ms: ${survivors.map((entry) => `PID ${entry.pid} (${entry.code})`).join(", ")}.`);
    error.code = "CHAT_STOP_TIMEOUT";
    error.survivors = survivors;
    return error;
  }

  await inspect();
  let signal = "SIGTERM";
  while (living.length) {
    // The app can share its launcher's group. Never signal groups when
    // preserving the root: that could also terminate the launcher or the app.
    const groups = new Set(deps.preserveRoot ? [] : living.map((entry) => entry.group));
    for (const group of groups) {
      if (!living.some((entry) => entry.group === group) || !inventory.groups.has(group)) continue;
      if (now() >= deadline) throw timeoutError();
      await signalTarget(-group, inventory.groups.get(group), signal);
      await inspect();
    }
    // Reinspect after each signal: another target may have exited along with
    // its parent, and the OS may already have reused its PID or process group.
    for (const candidate of [...living]) {
      const entry = living.find((value) => value.pid === candidate.pid && value.started === candidate.started);
      if (!entry) continue;
      if (now() >= deadline) throw timeoutError();
      await signalTarget(entry.pid, entry.started, signal);
      await inspect();
    }
    if (!living.length) break;
    if (now() >= deadline) throw timeoutError();
    if (signal === "SIGTERM" && now() >= termDeadline) {
      signal = "SIGKILL";
      continue;
    }
    const phaseDeadline = signal === "SIGTERM" ? termDeadline : deadline;
    await delay(Math.min(30, phaseDeadline - now()));
    await inspect();
    if (!living.length) break;
    if (now() >= deadline) throw timeoutError();
    if (now() >= termDeadline) signal = "SIGKILL";
  }
  // EPERM/ESRCH during a signal is not a Stop failure if verification proves the
  // complete owned tree has exited. Do not carry stale errors into the next run.
  inventories.delete(child);
}

// Observe before cooperative cleanup can orphan a detached descendant.
async function observeTree(child, inspectTable = processTable) {
  discover(await inspectTable(1000), child, inventoryFor(child));
}

module.exports = { terminateTree, observeTree };
