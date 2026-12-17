const test = require("node:test");
const assert = require("node:assert/strict");
const {
  USAGE_ARGS,
  BASIC_USAGE_ARGS,
  PLAN_ARGS,
  parseClaudeReset,
  parseClaudeUsageText,
  parseClaudePlan,
  readClaudeUsage,
} = require("../src/shared/claude-usage");

// Claude Code 2.1's print-mode /usage: a local command, no model turn.
const NOW = new Date(2026, 9, 6, 12, 10, 0);
const ZONE = "Europe/Rome";
const REPORT_TEXT = [
  "You are currently using your subscription to power your Claude Code usage",
  "",
  "Current session: 31% used · resets Oct 6 at 2:40pm (Europe/Rome)",
  "Current week (all models): 11% used · resets Oct 12 at 4am (Europe/Rome)",
].join("\n");
const local = (month, day, hour, minute = 0, year = 2026) => new Date(year, month, day, hour, minute).toISOString();

function report(result, extra = {}) {
  return JSON.stringify({
    type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0,
    result, local_command: "usage", session_id: "fixture", ...extra,
  });
}

function fakeCli(replies) {
  const calls = [];
  return {
    calls,
    capture: async (binary, args, options) => {
      calls.push({ binary, args: [...args], options });
      const reply = replies(args, calls.length);
      if (reply instanceof Error) throw reply;
      return { code: 0, signal: null, stdout: "", stderr: "", ...reply };
    },
  };
}

const AUTH = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "private@example.invalid", subscriptionType: "pro" });

function read(replies, extra = {}) {
  const cli = fakeCli(replies);
  const usage = readClaudeUsage({
    resolveBinary: async name => (assert.equal(name, "claude"), "/fixture/claude"),
    capture: cli.capture, env: { HOME: "/fixture" }, cwd: "/fixture", now: NOW, zone: ZONE, ...extra,
  });
  return usage.then(result => ({ result, calls: cli.calls }));
}

test("the CLI report becomes session and weekly limits with exact local reset times", () => {
  assert.deepEqual(parseClaudeUsageText(REPORT_TEXT, { now: NOW, zone: ZONE }), [
    { kind: "session", percent: 31, resetsAt: local(9, 6, 14, 40), resetsText: null },
    { kind: "weekly", percent: 11, resetsAt: local(9, 12, 4), resetsText: null },
  ]);
});

test("model-scoped weeks and spend limits keep their own labels; duplicates and prose are ignored", () => {
  const text = [
    "Current session: 0% used",
    "Current week (all models): 64% used · resets Oct 12 at 4am (Europe/Rome)",
    "Current week (Sonnet only): 77% used · resets Oct 12 at 4am (Europe/Rome)",
    "Current week (Fable): 20.5% used",
    "Current week (all models): 99% used",
    "Spend limit: $12.00 / $50.00 spent this month (24%) · resets Nov 1 at 12am (Europe/Rome)",
    "What's contributing to your limits usage?",
    "Current session usage is high",
  ].join("\n");
  assert.deepEqual(parseClaudeUsageText(text, { now: NOW, zone: ZONE }), [
    { kind: "session", percent: 0, resetsAt: null, resetsText: null },
    { kind: "weekly", percent: 64, resetsAt: local(9, 12, 4), resetsText: null },
    { kind: "weekly", scope: "Sonnet only", percent: 77, resetsAt: local(9, 12, 4), resetsText: null },
    { kind: "weekly", scope: "Fable", percent: 20.5, resetsAt: null, resetsText: null },
    { kind: "spend", percent: 24, resetsAt: local(10, 1, 0), resetsText: null },
  ]);
  assert.deepEqual(parseClaudeUsageText("Spend limit: 130% used · resets Oct 7 at 9:05am", { now: NOW, zone: ZONE }),
    [{ kind: "spend", percent: 100, resetsAt: local(9, 7, 9, 5), resetsText: null }]);
});

test("resets in another time zone or an unknown format stay as the CLI wrote them", () => {
  const [session] = parseClaudeUsageText("Current session: 5% used · resets Oct 6 at 2:40pm (America/New_York)", { now: NOW, zone: ZONE });
  assert.deepEqual(session, { kind: "session", percent: 5, resetsAt: null, resetsText: "Oct 6 at 2:40pm (America/New_York)" });
  const [week] = parseClaudeUsageText("Current week (all models): 5% used · resets soon", { now: NOW, zone: ZONE });
  assert.equal(week.resetsText, "soon");
});

test("reset parsing covers years, ICU variants, noon/midnight and same-day times", () => {
  assert.equal(parseClaudeReset("Jan 2, 2027 at 12am (Europe/Rome)", NOW, ZONE), local(0, 2, 0, 0, 2027));
  assert.equal(parseClaudeReset("Oct 6, 12:15 PM", NOW, ZONE), local(9, 6, 12, 15));
  assert.equal(parseClaudeReset("October 9 at 11:59pm", NOW, ZONE), local(9, 9, 23, 59));
  assert.equal(parseClaudeReset("2:40pm (Europe/Rome)", NOW, ZONE), local(9, 6, 14, 40));
  assert.equal(parseClaudeReset("9am", NOW, ZONE), local(9, 7, 9), "a time already past today is tomorrow");
  for (const value of ["", "Foo 6 at 2pm", "Oct 32 at 2pm", "Oct 6 at 13pm", "Oct 6 at 2:61pm", "tomorrow", null]) {
    assert.equal(parseClaudeReset(value, NOW, ZONE), null, String(value));
  }
});

test("Claude plans come only from the logged-in account's known subscription type", () => {
  assert.deepEqual(parseClaudePlan(JSON.parse(AUTH)), { label: "Pro", source: "Claude Code auth status", cached: true });
  for (const value of [null, {}, { loggedIn: false, subscriptionType: "pro" }, { loggedIn: true, subscriptionType: "ultra" }, { loggedIn: true }]) {
    assert.equal(parseClaudePlan(value), null);
  }
});

test("usage runs the local /usage report in safe mode next to auth status, without leaking account data", async () => {
  const { result, calls } = await read(args => (args[0] === "-p" ? { stdout: report(REPORT_TEXT) } : { stdout: AUTH }));
  assert.deepEqual(result, {
    ok: true,
    bars: [
      { kind: "session", percent: 31, resetsAt: local(9, 6, 14, 40), resetsText: null },
      { kind: "weekly", percent: 11, resetsAt: local(9, 12, 4), resetsText: null },
    ],
    plan: { label: "Pro", source: "Claude Code auth status", cached: true },
  });
  assert.deepEqual(calls.map(call => call.args).toSorted(), [PLAN_ARGS, USAGE_ARGS].toSorted());
  assert.deepEqual(USAGE_ARGS, ["-p", "/usage", "--output-format", "json", "--safe-mode", "--no-session-persistence"]);
  for (const call of calls) {
    assert.equal(call.binary, "/fixture/claude");
    assert.equal(call.options.cwd, "/fixture");
    assert.equal(call.options.env.HOME, "/fixture");
    assert.ok(call.options.timeoutMs > 0 && call.options.timeoutMs <= 30000);
  }
  assert.ok(!JSON.stringify(result).includes("private@example.invalid"));
});

test("a CLI without safe mode retries the plain report once", async () => {
  const { result, calls } = await read(args => {
    if (args[0] !== "-p") return { stdout: AUTH };
    if (args.includes("--safe-mode")) return { code: 1, stderr: "error: unknown option '--safe-mode'" };
    return { stdout: report(REPORT_TEXT) };
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.filter(call => call.args[0] === "-p").map(call => call.args), [USAGE_ARGS, BASIC_USAGE_ARGS]);
});

test("a report that reached a model, an error result or unreadable output is never usage", async () => {
  for (const reply of [
    { stdout: report("Current session: 10% used", { local_command: undefined, num_turns: 1 }) },
    { stdout: report("Current session: 10% used", { local_command: "cost" }) },
    { stdout: report("Rate limited", { is_error: true }) },
    { code: 1, stdout: "", stderr: "Error: not logged in\nRun claude auth login" },
    new Error("The CLI did not answer in time."),
  ]) {
    const { result } = await read(args => (args[0] === "-p" ? reply : { stdout: AUTH }));
    assert.equal(result.ok, false);
    assert.deepEqual(result.bars, []);
    assert.equal(result.errorKey, "Could not load usage.");
    assert.ok(result.detail);
    assert.equal(result.plan.label, "Pro", "the plan survives a failed report");
  }
  const { result } = await read(args => (args[0] === "-p" ? { code: 1, stderr: "Error: not logged in" } : { code: 1, stdout: "" }));
  assert.equal(result.detail, "Error: not logged in");
  assert.equal(result.plan, undefined);
});

test("API-key accounts without plan limits are reported as unavailable, overage is a notice", async () => {
  const { result } = await read(args => (args[0] === "-p" ? { stdout: report("Total cost: $0.00\nTotal duration (API): 0s") } : { stdout: "{}" }));
  assert.deepEqual(result, { ok: false, bars: [], unavailable: true, errorKey: "Usage data is not available from this CLI." });
  const overage = await read(args => (args[0] === "-p"
    ? { stdout: report("You are currently using your overages to power your Claude Code usage. We will automatically switch you back\n\nCurrent session: 100% used") }
    : { stdout: AUTH }));
  assert.deepEqual(overage.result.notices, ["overage"]);
  assert.equal(overage.result.bars[0].percent, 100);
});

test("a missing claude command is reported with its name, without running anything", async () => {
  let ran = false;
  const result = await readClaudeUsage({ resolveBinary: async () => null, capture: async () => { ran = true; } });
  assert.deepEqual(result, {
    ok: false, bars: [],
    errorKey: 'The "{command}" command was not found. Install the {name} CLI and try again.',
    vars: { command: "claude", name: "Claude" },
  });
  assert.equal(ran, false);
});
