const { cliDiagnostic, lastJsonObject } = require("./cli-capture");

// Claude Code's own plan-usage report. In print mode /usage is a local command:
// it reads the account's limits and never starts a model turn. Safe mode skips
// hooks, plugins and MCP servers; no session file is written.
const USAGE_ARGS = ["-p", "/usage", "--output-format", "json", "--safe-mode", "--no-session-persistence"];
// An older or newer CLI without those flags still has the report itself.
const BASIC_USAGE_ARGS = ["-p", "/usage", "--output-format", "json"];
const PLAN_ARGS = ["auth", "status", "--json"];
const REPORT_TIMEOUT_MS = 30000;
const PLAN_TIMEOUT_MS = 15000;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const LIMIT_LINE = /^Current (session|week \(([^)]+)\)):\s*(\d+(?:\.\d+)?)%\s*used(?:\s*[·•]\s*resets\s+(.+?))?\s*$/i;
const SPEND_LINE = /^Spend limit:\s*(?:.*?\((\d+(?:\.\d+)?)%\)|(\d+(?:\.\d+)?)%\s*used)(?:\s*[·•]\s*resets\s+(.+?))?\s*$/i;

function record(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function localTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { return ""; }
}

/**
 * The CLI prints resets in its local time: "Oct 6 at 2:40pm (Europe/Rome)",
 * "Oct 12, 2027 at 4am", or only "2:40pm" within a day. Convert it only when
 * that zone is this machine's, so the page can show it in the user's language.
 */
function parseClaudeReset(text, now = new Date(), zone = localTimeZone()) {
  const match = /^(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,\s*(\d{4}))?,?(?:\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?(?:\s*\(([^)]+)\))?$/i
    .exec(String(text || "").trim());
  if (!match) return null;
  const [, monthName, dayText, yearText, hourText, minuteText, half, cliZone] = match;
  if (cliZone && zone && cliZone !== zone) return null;
  const hour = Number(hourText) % 12 + (half.toLowerCase() === "p" ? 12 : 0);
  const minute = minuteText ? Number(minuteText) : 0;
  if (Number(hourText) < 1 || Number(hourText) > 12 || minute > 59) return null;
  let date;
  if (monthName) {
    const month = MONTHS[monthName.toLowerCase()];
    const day = Number(dayText);
    if (month === undefined) return null;
    // The CLI adds the year only when it differs from the current one.
    date = new Date(yearText ? Number(yearText) : now.getFullYear(), month, day, hour, minute, 0, 0);
    if (date.getMonth() !== month || date.getDate() !== day) return null;
  } else {
    date = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
    if (date.getTime() < now.getTime() - 60000) date.setDate(date.getDate() + 1);
  }
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function bar(kind, percent, resets, now, zone, extra = {}) {
  const value = Number(percent);
  if (!Number.isFinite(value) || value < 0) return null;
  const text = typeof resets === "string" && resets.trim() ? resets.trim() : null;
  const resetsAt = text ? parseClaudeReset(text, now, zone) : null;
  return { kind, ...extra, percent: Math.min(100, value), resetsAt, resetsText: resetsAt ? null : text };
}

/** Limits from the text of Claude Code's /usage report, in the CLI's order. */
function parseClaudeUsageText(text, { now = new Date(), zone = localTimeZone() } = {}) {
  const bars = [];
  const seen = new Set();
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    const limit = LIMIT_LINE.exec(line);
    if (limit) {
      const [, window, scopeText, percent, resets] = limit;
      const kind = /^session$/i.test(window) ? "session" : "weekly";
      const scope = kind === "weekly" && !/^all models$/i.test(scopeText.trim()) ? scopeText.trim() : "";
      const key = `${kind}:${scope.toLowerCase()}`;
      if (seen.has(key)) continue;
      const item = bar(kind, percent, resets, now, zone, scope ? { scope } : {});
      if (item) { seen.add(key); bars.push(item); }
      continue;
    }
    const spend = SPEND_LINE.exec(line);
    if (spend && !seen.has("spend")) {
      const item = bar("spend", spend[1] ?? spend[2], spend[3], now, zone);
      if (item) { seen.add("spend"); bars.push(item); }
    }
  }
  return bars;
}

function parseClaudePlan(data) {
  if (!record(data) || data.loggedIn !== true || typeof data.subscriptionType !== "string") return null;
  const names = { free: "Free", pro: "Pro", max: "Max", team: "Team", enterprise: "Enterprise" };
  const key = data.subscriptionType.trim().toLowerCase();
  if (!Object.hasOwn(names, key)) return null;
  // auth status exposes subscriptionType from Claude Code's account metadata;
  // it does not guarantee a fresh billing lookup. Keep that distinction visible.
  return { label: names[key], source: "Claude Code auth status", cached: true };
}

function unknownOption(run) {
  return run.code !== 0 && /unknown option|unrecognized option/i.test(`${run.stderr}\n${run.stdout}`);
}

async function readClaudeReport(binary, capture, options) {
  let run = await capture(binary, USAGE_ARGS, { ...options, timeoutMs: REPORT_TIMEOUT_MS });
  if (unknownOption(run)) run = await capture(binary, BASIC_USAGE_ARGS, { ...options, timeoutMs: REPORT_TIMEOUT_MS });
  const report = lastJsonObject(run.stdout);
  if (!record(report) || report.type !== "result") {
    throw new Error(cliDiagnostic(run) || "Claude Code did not return its usage report.");
  }
  if (report.is_error === true || typeof report.result !== "string") {
    throw new Error(String(report.result || cliDiagnostic(run) || "Claude Code could not read its usage report."));
  }
  // A report that reached a model is not account data (and must not be retried).
  if ((report.local_command !== undefined && report.local_command !== "usage") ||
      (report.local_command === undefined && Number(report.num_turns) > 0)) {
    throw new Error("Claude Code did not run its local /usage report.");
  }
  return report.result;
}

async function readClaudePlan(binary, capture, options) {
  try {
    const run = await capture(binary, PLAN_ARGS, { ...options, timeoutMs: PLAN_TIMEOUT_MS });
    return parseClaudePlan(lastJsonObject(run.stdout));
  } catch {
    return null;
  }
}

/**
 * Account limits exactly as the claude CLI reports them. No cached copy and no
 * direct API call: a stale ~/.claude.json snapshot is not current usage.
 */
async function readClaudeUsage({ resolveBinary, capture, env, cwd, now, zone } = {}) {
  const binary = await resolveBinary("claude");
  if (!binary) {
    return {
      ok: false, bars: [],
      errorKey: 'The "{command}" command was not found. Install the {name} CLI and try again.',
      vars: { command: "claude", name: "Claude" },
    };
  }
  const options = { env, cwd };
  const [report, planResult] = await Promise.allSettled([
    readClaudeReport(binary, capture, options),
    readClaudePlan(binary, capture, options),
  ]);
  const plan = planResult.status === "fulfilled" ? planResult.value : null;
  const withPlan = result => (plan ? { ...result, plan } : result);
  if (report.status === "rejected") {
    return withPlan({ ok: false, bars: [], errorKey: "Could not load usage.", detail: report.reason?.message || String(report.reason) });
  }
  const bars = parseClaudeUsageText(report.value, { now: now || new Date(), zone: zone ?? localTimeZone() });
  const overage = /\busing your overages?\b/i.test(report.value);
  if (!bars.length) {
    return withPlan({ ok: false, bars: [], unavailable: true, errorKey: "Usage data is not available from this CLI." });
  }
  return withPlan({ ok: true, bars, ...(overage ? { notices: ["overage"] } : {}) });
}

module.exports = {
  USAGE_ARGS,
  BASIC_USAGE_ARGS,
  PLAN_ARGS,
  parseClaudeReset,
  parseClaudeUsageText,
  parseClaudePlan,
  readClaudeUsage,
};
