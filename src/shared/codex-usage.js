const { spawn, execFile } = require("node:child_process");
const path = require("node:path");
const { applicationVersion } = require("./app-version");

const FIVE_HOUR_MINUTES = 5 * 60;
const WEEK_MINUTES = 7 * 24 * 60;
const MAX_RESPONSE_BYTES = 1024 * 1024;

function record(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function codexPlan(value, source, cached = false) {
  if (typeof value !== "string") return null;
  const names = { free: "Free", go: "Go", plus: "Plus", pro: "Pro", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu", pro_lite: "Pro Lite" };
  const key = value.trim().toLowerCase();
  if (!Object.hasOwn(names, key)) return null;
  return { label: names[key], source, ...(cached ? { cached: true } : {}) };
}

function parseCodexPlan(result, accountResult) {
  const buckets = result?.rateLimitsByLimitId;
  const legacy = result?.rateLimits;
  let bucket;
  if (record(buckets) && Object.hasOwn(buckets, "codex")) bucket = buckets.codex;
  else if ((buckets == null || record(buckets)) && (legacy?.limitId === "codex" ||
      (legacy?.limitId == null && (!buckets || Object.keys(buckets).length === 0)))) bucket = legacy;
  const live = record(bucket) && (bucket.limitId == null || bucket.limitId === "codex")
    ? codexPlan(bucket.planType, "Codex account/rateLimits/read") : null;
  // account/read without token refresh reports the signed-in account's cached
  // metadata. Never infer a subscription from API-key authentication or quota.
  return live || (accountResult?.account?.type === "chatgpt"
    ? codexPlan(accountResult.account.planType, "Codex account/read", true) : null);
}

function codexBucket(result) {
  const buckets = result.rateLimitsByLimitId;
  if (buckets != null && !record(buckets)) throw new Error("Invalid Codex quota buckets.");
  let limits;
  if (buckets && Object.hasOwn(buckets, "codex")) {
    limits = buckets.codex;
  } else {
    const legacy = result.rateLimits;
    const anonymous = legacy?.limitId == null && (!buckets || Object.keys(buckets).length === 0);
    if (legacy?.limitId === "codex" || anonymous) limits = legacy;
  }
  if (!record(limits) || (limits.limitId != null && limits.limitId !== "codex")) {
    throw new Error("The Codex account quota is unavailable.");
  }
  return limits;
}

function windowBar(slot, group) {
  if (!record(slot)) return null;
  const { usedPercent, windowDurationMins: minutes, resetsAt } = slot;
  if (!Number.isSafeInteger(minutes) || minutes <= 0) return null;
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0) {
    throw new Error("Invalid Codex usage percentage.");
  }
  const kind = minutes === FIVE_HOUR_MINUTES ? "session" : minutes === WEEK_MINUTES ? "weekly" : "window";
  const reset = typeof resetsAt === "number" && Number.isSafeInteger(resetsAt) && resetsAt > 0
    ? new Date(resetsAt * 1000) : null;
  return {
    kind,
    ...(kind === "window" ? { windowMinutes: minutes } : {}),
    ...(group ? { group } : {}),
    percent: usedPercent,
    resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null,
    resetsText: null,
  };
}

function bucketBars(bucket, group) {
  const order = { session: 0, weekly: 2, window: 1 };
  return [bucket.primary, bucket.secondary].map(slot => windowBar(slot, group)).filter(Boolean)
    .sort((a, b) => order[a.kind] - order[b.kind] || (a.windowMinutes || 0) - (b.windowMinutes || 0));
}

function codexStats(bucket, result) {
  const stats = [];
  const credits = bucket.credits;
  if (record(credits)) {
    if (credits.unlimited === true) stats.push({ kind: "credits", unlimited: true });
    else {
      const balance = typeof credits.balance === "string" || typeof credits.balance === "number"
        ? Number(credits.balance) : NaN;
      if (Number.isFinite(balance) && balance >= 0) stats.push({ kind: "credits", value: balance });
    }
  }
  const resets = result.rateLimitResetCredits?.availableCount;
  if (Number.isSafeInteger(resets) && resets >= 0) stats.push({ kind: "resets", value: resets });
  return stats;
}

/**
 * Every usage window of the account's Codex quota, as the CLI's app-server
 * reports it (the 5-hour window exists only on some plans), plus model limits
 * the server names, purchased credits and available usage-limit resets.
 * https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt
 */
function parseCodexUsage(result) {
  if (!record(result)) throw new Error("Invalid Codex usage response.");
  const bucket = codexBucket(result);
  const bars = bucketBars(bucket);
  if (!bars.length) throw new Error("The Codex usage windows are unavailable.");
  const buckets = record(result.rateLimitsByLimitId) ? result.rateLimitsByLimitId : {};
  for (const [id, other] of Object.entries(buckets)) {
    const name = typeof other?.limitName === "string" ? other.limitName.trim() : "";
    if (id === "codex" || !record(other) || !name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) continue;
    try { bars.push(...bucketBars(other, name)); } catch { /* a malformed model limit never hides the account quota */ }
  }
  const stats = codexStats(bucket, result);
  return { ok: true, bars, ...(stats.length ? { stats } : {}) };
}

function startServer(binary, env, cwd) {
  const options = {
    env, cwd, windowsHide: true, detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "ignore"],
  };
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(binary)) {
    // npm installs a .cmd shim on Windows. Keep the command static and the
    // resolved path quoted; delayed expansion must not interpret path characters.
    return spawn(env.ComSpec || env.COMSPEC || "cmd.exe", ["/d", "/q", "/v:off", "/s", "/c",
      '""%YAAM_CODEX_USAGE_BINARY%" app-server --listen stdio://"'], {
      ...options, env: { ...env, YAAM_CODEX_USAGE_BINARY: binary }, windowsVerbatimArguments: true,
    });
  }
  return spawn(binary, ["app-server", "--listen", "stdio://"], options);
}

function waitForClose(closed, milliseconds) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, milliseconds);
    closed.then(() => { clearTimeout(timer); resolve(); });
  });
}

async function closeServer(child, closed, isClosed, env) {
  try { child.stdin.end(); } catch { /* already closed */ }
  await waitForClose(closed, 300);
  if (!isClosed() && child.exitCode == null && child.signalCode == null) {
    if (process.platform === "win32" && Number.isSafeInteger(child.pid) && child.pid > 1) {
      const taskkill = path.win32.join(env.SystemRoot || env.SYSTEMROOT || "C:\\Windows", "System32", "taskkill.exe");
      await new Promise(resolve => {
        execFile(taskkill, ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true, timeout: 2000 }, () => resolve());
      });
      if (child.exitCode == null && child.signalCode == null) {
        try { child.kill("SIGKILL"); } catch { /* verify below */ }
      }
    } else {
      try {
        // This child was spawned in its own process group. Include a CLI wrapper
        // if present, without touching any existing chat or workflow processes.
        if (Number.isSafeInteger(child.pid) && child.pid > 1) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch { /* exited or inaccessible */ }
      }
    }
    await waitForClose(closed, 300);
  }
  child.stdin.destroy();
  child.stdout.destroy();
  if (!isClosed() && child.exitCode == null && child.signalCode == null && child.pid) {
    throw new Error("Could not stop the Codex usage helper.");
  }
  child.unref();
}

async function readCodexUsage(binary, { env = process.env, cwd, timeoutMs = 15000 } = {}) {
  const child = startServer(binary, env, cwd);
  let isClosed = false;
  const closed = new Promise(resolve => child.once("close", () => { isClosed = true; resolve(); }));
  try {
    const result = await new Promise((resolve, reject) => {
      let buffer = "", receivedBytes = 0, initialized = false, done = false;
      let quotaResult, accountResult, quotaError, quotaDone = false, accountDone = false;
      const finish = (error, result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve(result);
      };
      const complete = () => finish(null, { quotaResult, accountResult, quotaError });
      const timer = setTimeout(() => {
        if (quotaDone || accountDone) {
          if (!quotaDone) quotaError = new Error("Codex usage request timed out.");
          complete();
        } else finish(new Error("Codex usage request timed out."));
      }, timeoutMs);
      const send = message => {
        try { child.stdin.write(JSON.stringify(message) + "\n"); }
        catch (error) { finish(error); }
      };
      child.on("error", error => finish(error));
      child.stdin.on("error", error => finish(error));
      child.stdout.on("error", error => finish(error));
      const ended = message => {
        if (quotaDone || accountDone) {
          if (!quotaDone) quotaError = new Error(message);
          complete();
        } else finish(new Error(message));
      };
      child.stdout.once("end", () => ended("Codex ended the usage response unexpectedly."));
      child.once("close", () => ended("Codex closed before returning account usage."));
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        if (done) return;
        receivedBytes += Buffer.byteLength(chunk);
        if (receivedBytes > MAX_RESPONSE_BYTES) {
          finish(new Error("Codex usage response is too large."));
          return;
        }
        buffer += chunk;
        let newline;
        while (!done && (newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let message;
          try { message = JSON.parse(line); }
          catch { finish(new Error("Invalid Codex usage protocol response.")); break; }
          if (!record(message)) continue;
          if (message.method) {
            // Notifications can describe another bucket and can be partial.
            // This client never starts threads, approves tools or provides auth.
            if (message.id != null) send({ id: message.id, error: { code: -32601, message: "Unsupported client request." } });
            continue;
          }
          if (initialized) {
            if (message.id === 2 && !quotaDone) {
              quotaDone = true;
              if (message.error || !record(message.result)) quotaError = new Error("Could not read Codex account usage.");
              else quotaResult = message.result;
            } else if (message.id === 3 && !accountDone) {
              accountDone = true;
              if (!message.error && record(message.result)) accountResult = message.result;
            } else continue;
            if (quotaDone && accountDone) complete();
          } else if (message.id !== 1) continue;
          else if (message.error) {
            finish(new Error(message.error.message || "Could not read Codex account usage."));
          } else if (!record(message.result)) {
            finish(new Error("Invalid Codex usage result."));
          } else if (!initialized) {
            initialized = true;
            send({ method: "initialized" });
            send({ id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
            send({ id: 3, method: "account/read", params: { refreshToken: false } });
          }
        }
      });
      send({ id: 1, method: "initialize", params: {
        clientInfo: { name: "YAAM", title: "YAAM", version: applicationVersion() },
      } });
    });
    const plan = parseCodexPlan(result.quotaResult, result.accountResult);
    try {
      if (result.quotaError) throw result.quotaError;
      const usage = parseCodexUsage(result.quotaResult);
      return { ...usage, ...(plan ? { plan } : {}) };
    } catch (error) {
      if (!plan) throw error;
      return { ok: false, bars: [], plan, errorKey: "Could not load usage." };
    }
  } finally {
    await closeServer(child, closed, () => isClosed, env);
  }
}

module.exports = { parseCodexUsage, parseCodexPlan, readCodexUsage };
