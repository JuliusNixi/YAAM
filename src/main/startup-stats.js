const fs = require("node:fs/promises");
const { performance } = require("node:perf_hooks");

const ENDPOINT = "https://stats.yaam.dev/v1/startup";
const OS = new Map([["win32", "Windows"], ["linux", "Linux"], ["darwin", "macOS"]]);

// Node can substitute ctime for an unavailable birth time. On Linux, only
// consult coreutils when the two are indistinguishable or birthtime is zero.
// Never substitute a modification time or invent an installation date.
async function linuxBirthTime(dir) {
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  const { stdout } = await promisify(execFile)("/usr/bin/stat", ["--dereference", "--format=%W", "--", dir], {
    timeout: 1500, maxBuffer: 128, env: { LC_ALL: "C" },
  });
  return Number(stdout.trim());
}

async function folderCreatedAt(dir, platform, stat = fs.stat, confirm = linuxBirthTime) {
  const info = await stat(dir);
  if (!info.isDirectory()) return null;
  const seconds = platform === "linux" && (!info.birthtimeMs || info.birthtimeMs === info.ctimeMs)
    ? await confirm(dir) : Math.floor(info.birthtimeMs / 1000);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

// Use a one-shot Node request, independent of browser sessions, cookies,
// user agents and redirects. A deadline also bounds DNS and the TLS handshake.
function postStartup({ started_at, folder_created_at, os }, signal, request = require("node:https").request) {
  const body = JSON.stringify({ started_at, folder_created_at, os });
  return new Promise((resolve, reject) => {
    const req = request(ENDPOINT, {
      method: "POST", agent: false, minVersion: "TLSv1.2", rejectUnauthorized: true,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    }, response => {
      resolve(response.statusCode === 204);
      response.destroy();
    });
    req.once("error", reject);
    req.end(body);
  });
}

// One instance belongs to the main process. Windows, projects and renderers
// may come and go without triggering another attempt.
function createStartupStats({ dir, platform = process.platform, startedAt = Math.floor(performance.timeOrigin / 1000),
  readCreatedAt = folderCreatedAt, send = postStartup }) {
  const controller = new AbortController();
  let snapshot, attempt;
  function data() {
    return snapshot ??= (async () => {
      let created = null;
      try { created = await readCreatedAt(dir, platform); } catch { /* Missing metadata stays local. */ }
      return Object.freeze({ started_at: startedAt, folder_created_at: created, os: OS.get(platform) ?? null });
    })();
  }
  async function report(enabled) {
    if (enabled !== true) return "disabled";
    const values = await data();
    if (!values.os || !values.folder_created_at) return "unavailable";
    if (controller.signal.aborted) return "disabled";
    try {
      if (await send(values, controller.signal)) return "sent";
    } catch { /* Offline, timeout or TLS failure. No logging, queue or retry. */ }
    return "unconfirmed";
  }
  return {
    start(enabled) { return attempt ??= report(enabled); },
    cancel() { controller.abort(); },
    async details() {
      // Previewing a disabled launch only reads local metadata.
      return { data: await data(), status: (await attempt) ?? "disabled" };
    },
  };
}

module.exports = { createStartupStats, folderCreatedAt, postStartup };
