const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { BUNDLED_PYTHON, ENGINE_CWD } = require("./paths");
const { terminateTree, observeTree } = require("./chat-process-tree");

const OWNER_ENV = "YAAM_PROCESS_OWNER";
const run = promisify(execFile);

// No polling during normal operation. An inherited, per-launch marker lets
// shutdown recover detached grandchildren even after their parent has exited.
// Ancestry also covers Electron helpers and programs that filter their env.
function createAppProcesses({ pid = process.pid, env = process.env,
  platform = process.platform, command = run, kill = process.kill.bind(process),
  token = randomUUID(), preservePids = () => [], python = BUNDLED_PYTHON } = {}) {
  env[OWNER_ENV] = token; // Always replace a marker inherited from another YAAM.
  const root = { pid, exitCode: null, signalCode: null };
  const inspectionTimeoutMs = platform === "win32" ? 3500 : 1000;

  async function table(timeout = 1000) {
    let rows;
    let inspectionPid;
    // Do not let the inventory commands themselves become owned children.
    const inspectionEnv = { ...env };
    delete inspectionEnv[OWNER_ENV];
    const options = { timeout, maxBuffer: 32 * 1024 * 1024, env: { ...inspectionEnv, LC_ALL: 'C' }, windowsHide: true };
    if (platform === "win32") {
      const script = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate | ConvertTo-Json -Compress";
      // Avoid PowerShell module discovery and a cold WMI query in the
      // installed app. Keep the existing fallback in a source checkout.
      const pending = python
        ? command(python, ["-I", "-B", path.join(ENGINE_CWD, "engine", "windows_processes.py")], options)
        : command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], options);
      inspectionPid = pending.child?.pid;
      const { stdout } = await pending;
      const parsed = JSON.parse(stdout);
      rows = (Array.isArray(parsed) ? parsed : [parsed]).map(entry => ({
        pid: Number(entry.ProcessId), parent: Number(entry.ParentProcessId), group: 0,
        state: "S", started: String(entry.CreationDate),
      }));
    } else {
      // procps rejects the mixed BSD and dashed -ax forms when eww is set.
      // Both variants select every process, including detached workers.
      const selection = platform === "linux" ? "-eo" : "-axo";
      const pending = command("ps", ["eww", selection, "pid=,ppid=,pgid=,stat=,lstart=,command="], options);
      inspectionPid = pending.child?.pid;
      const { stdout } = await pending;
      const marker = new RegExp(`(?:^|\\s)${OWNER_ENV}=${token}(?=\\s|$)`);
      rows = stdout.split(/\r?\n/).flatMap(line => {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s*(.*)$/.exec(line);
        if (!match) return [];
        return [{ pid: Number(match[1]), parent: marker.test(match[6]) ? pid : Number(match[2]),
          group: Number(match[3]), state: match[4], started: match[5] }];
      });
    }
    const inspection = new Set(inspectionPid ? [inspectionPid] : []);
    for (let changed = true; changed;) {
      changed = false;
      for (const entry of rows) if (inspection.has(entry.parent) && !inspection.has(entry.pid)) {
        inspection.add(entry.pid); changed = true;
      }
    }
    rows = rows.filter(entry => !inspection.has(entry.pid));
    // A missing root means inspection failed, not that shutdown succeeded.
    if (!rows.some(entry => entry.pid === pid)) throw new Error("The application is missing from the process inventory.");
    return rows;
  }

  return {
    token,
    capture: () => observeTree(root, () => table(inspectionTimeoutMs)),
    stop: () => terminateTree(root, 800, { preserveRoot: true, preservePids, platform, processTable: table,
      killWaitMs: 4000, inspectionTimeoutMs,
      kill: platform === "win32" ? async target => {
        await command("taskkill", ["/PID", String(target), "/T", "/F"], { timeout: 1000, windowsHide: true });
      } : kill,
    }),
  };
}

// Cleanup is best effort until the final, verified process sweep. A stuck
// provider or notebook must not prevent that sweep from running.
async function settleCleanup(jobs, timeoutMs = 7000) {
  let timer;
  try {
    return await Promise.race([
      Promise.allSettled(jobs.map(job => Promise.resolve().then(job))),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { createAppProcesses, settleCleanup, OWNER_ENV };
