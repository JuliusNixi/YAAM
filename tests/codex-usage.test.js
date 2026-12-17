const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const { parseCodexUsage, parseCodexPlan, readCodexUsage } = require("../src/shared/codex-usage");

const reset = 1_789_600_000;
const resetIso = new Date(reset * 1000).toISOString();
const week = (usedPercent = 78, extra = {}) => ({ usedPercent, windowDurationMins: 10080, resetsAt: reset, ...extra });
const fiveHours = (usedPercent = 9, extra = {}) => ({ usedPercent, windowDurationMins: 300, resetsAt: reset, ...extra });
const snapshot = (usedPercent = 78, extra = {}) => ({
  limitId: "codex",
  primary: fiveHours(9),
  secondary: week(usedPercent),
  ...extra,
});
const result = (usedPercent = 78, extra = {}) => ({ rateLimitsByLimitId: { codex: snapshot(usedPercent) }, ...extra });
const sessionBar = (percent = 9, resetsAt = resetIso) => ({ kind: "session", percent, resetsAt, resetsText: null });
const weeklyBar = (percent = 78, resetsAt = resetIso) => ({ kind: "weekly", percent, resetsAt, resetsText: null });
const expected = (percent = 78, resetsAt = resetIso) => ({ ok: true, bars: [sessionBar(9), weeklyBar(percent, resetsAt)] });

test("OpenAI usage shows every window of the Codex bucket, not an unnamed bucket's values", () => {
  const data = {
    rateLimits: snapshot(9, { limitId: "codex_other" }),
    rateLimitsByLimitId: { codex_other: snapshot(55, { limitId: "codex_other" }), codex: snapshot(78) },
  };
  assert.deepEqual(parseCodexUsage(data), expected(78));
});

test("windows are identified by duration in either slot; a plan with only a weekly window shows only that", () => {
  assert.deepEqual(parseCodexUsage({ rateLimitsByLimitId: { codex: snapshot(78, { primary: week(78), secondary: fiveHours(9) }) } }), expected());
  // The Plus plan as the CLI reports it in 2026: one weekly window, no 5-hour window.
  assert.deepEqual(parseCodexUsage({ rateLimitsByLimitId: { codex: snapshot(2, { primary: week(2), secondary: null }) } }),
    { ok: true, bars: [weeklyBar(2)] });
  assert.deepEqual(parseCodexUsage({ rateLimitsByLimitId: { codex: snapshot(78, { primary: { usedPercent: 40, windowDurationMins: 1440 } }) } }),
    { ok: true, bars: [{ kind: "window", windowMinutes: 1440, percent: 40, resetsAt: null, resetsText: null }, weeklyBar(78)] });
});

test("named model limits are separate groups; credits and available resets are reported", () => {
  const data = {
    rateLimitsByLimitId: {
      codex: snapshot(78, { credits: { hasCredits: true, unlimited: false, balance: "62500" } }),
      spark: { limitId: "spark", limitName: "GPT-5.3-Codex-Spark", primary: week(12) },
      reserve: { limitId: "reserve", limitName: null, primary: week(99) },
      broken: { limitId: "broken", limitName: "Broken", primary: week(-5) },
    },
    rateLimitResetCredits: { availableCount: 2 },
  };
  assert.deepEqual(parseCodexUsage(data), {
    ok: true,
    bars: [sessionBar(9), weeklyBar(78), { ...weeklyBar(12), group: "GPT-5.3-Codex-Spark" }],
    stats: [{ kind: "credits", value: 62500 }, { kind: "resets", value: 2 }],
  });
  assert.deepEqual(parseCodexUsage({ rateLimitsByLimitId: { codex: snapshot(78, { credits: { unlimited: true } }) } }).stats,
    [{ kind: "credits", unlimited: true }]);
  for (const credits of [null, "100", { balance: "abc" }, { balance: -1 }]) {
    assert.equal(parseCodexUsage({ rateLimitsByLimitId: { codex: snapshot(78, { credits }) } }).stats, undefined);
  }
});

test("the authoritative map takes precedence over an older legacy value", () => {
  assert.deepEqual(parseCodexUsage(result(78, { rateLimits: snapshot(9) })), expected());
  for (const map of [{ codex: null }, { codex: {} }, []]) {
    assert.throws(() => parseCodexUsage({ rateLimitsByLimitId: map, rateLimits: snapshot(9) }));
  }
});

test("legacy responses are accepted only for Codex or an unnamed limit", () => {
  assert.deepEqual(parseCodexUsage({ rateLimits: snapshot() }), expected());
  const unnamed = snapshot();
  delete unnamed.limitId;
  assert.deepEqual(parseCodexUsage({ rateLimits: unnamed }), expected());
  assert.deepEqual(parseCodexUsage({ rateLimitsByLimitId: null, rateLimits: snapshot() }), expected());
  assert.deepEqual(parseCodexUsage({ rateLimitsByLimitId: {}, rateLimits: unnamed }), expected());
  assert.deepEqual(parseCodexUsage({
    rateLimitsByLimitId: { other: snapshot(9, { limitId: "other" }) }, rateLimits: snapshot(),
  }), expected());
  assert.throws(() => parseCodexUsage({ rateLimitsByLimitId: { other: snapshot(9) }, rateLimits: unnamed }));
  assert.throws(() => parseCodexUsage({ rateLimits: snapshot(9, { limitId: "codex_other" }) }));
});

test("usage preserves zero, fractional values and overage without converting remaining percent", () => {
  for (const percent of [0, 22, 78, 99.5, 100, 101]) {
    assert.deepEqual(parseCodexUsage(result(percent)), expected(percent));
  }
});

test("missing or invalid percentages and durations cannot become plausible usage", () => {
  for (const usedPercent of [undefined, null, "78", "", true, false, NaN, Infinity, -Infinity, -1]) {
    assert.throws(() => parseCodexUsage({
      rateLimitsByLimitId: { codex: snapshot(78, { secondary: week(78, { usedPercent }) }) },
    }), `invalid usedPercent: ${String(usedPercent)}`);
  }
  for (const windowDurationMins of [undefined, null, "10080", NaN, Infinity, 0, -10080, 10080.5]) {
    assert.deepEqual(parseCodexUsage({
      rateLimitsByLimitId: { codex: snapshot(78, { secondary: week(78, { windowDurationMins }) }) },
    }), { ok: true, bars: [sessionBar(9)] }, `an unknown window is skipped: ${String(windowDurationMins)}`);
    assert.throws(() => parseCodexUsage({
      rateLimitsByLimitId: { codex: { limitId: "codex", primary: null, secondary: week(78, { windowDurationMins }) } },
    }), /windows are unavailable/);
  }
  for (const data of [undefined, null, "78", [], {}, { rateLimits: null }]) {
    assert.throws(() => parseCodexUsage(data));
  }
});

test("optional reset metadata never invalidates a valid percentage", () => {
  for (const resetsAt of [undefined, null, "1789600000", NaN, Infinity, -1, 1e50]) {
    assert.deepEqual(parseCodexUsage({
      rateLimitsByLimitId: { codex: snapshot(78, { secondary: week(78, { resetsAt }) }) },
    }), expected(78, null));
  }
});

test("OpenAI plans use account fields only, and fresh quota metadata overrides the cached account", () => {
  const account = { account: { type: "chatgpt", planType: "pro", email: "private@example.invalid" } };
  assert.deepEqual(parseCodexPlan(null, account), { label: "Pro", source: "Codex account/read", cached: true });
  assert.deepEqual(parseCodexPlan({ rateLimits: { planType: "plus" } }, account), {
    label: "Plus", source: "Codex account/rateLimits/read",
  });
  for (const value of [null, "", "unknown", "api", "sk-secret", {}, "<script>"]) {
    assert.equal(parseCodexPlan(null, { account: { type: "chatgpt", planType: value } }), null);
  }
  assert.equal(parseCodexPlan(null, { account: { type: "apiKey", planType: "pro" } }), null);
  assert.equal(parseCodexPlan(result()), null, "quota alone cannot imply a paid plan");
  assert.equal(parseCodexPlan({ rateLimitsByLimitId: { model: { planType: "pro" } },
    rateLimits: { planType: "plus" } }), null, "an anonymous legacy bucket cannot override named model buckets");
  assert.equal(parseCodexPlan({ rateLimitsByLimitId: [], rateLimits: { planType: "plus" } }), null);
});

// This executable only exchanges synthetic JSON-RPC on stdio. It never opens a
// provider connection, runs a model, or accesses the user's Codex configuration.
const fakeCliSource = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const folder = process.env.YAAM_FAKE_CODEX_FOLDER;
const mode = process.env.YAAM_FAKE_CODEX_MODE;
const response = JSON.parse(process.env.YAAM_FAKE_CODEX_RESULT);
const log = (entry) => fs.appendFileSync(path.join(folder, "events.jsonl"), JSON.stringify(entry) + "\n");
fs.writeFileSync(path.join(folder, "pid"), String(process.pid));
log({ argv: process.argv.slice(2), cwd: process.cwd(), marker: process.env.YAAM_FAKE_CODEX_MARKER });
const send = (entry) => process.stdout.write(JSON.stringify(entry) + "\n");
let initialized = false;
let initReplied = false;
setInterval(() => {}, 1000);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  log(request);
  if (request.method === "initialize") {
    if (mode === "eof") { process.exit(0); return; }
    setTimeout(() => {
      if (mode === "init-error") {
        send({ id: request.id, error: { code: -32603, message: "synthetic initialization failure" } });
        return;
      }
      send({ method: "account/rateLimits/updated", params: { rateLimits: response } });
      send({ id: 9876, result: response });
      initReplied = true;
      if (mode === "stdin-closed") { process.stdin.pause(); fs.closeSync(0); }
      send({ id: request.id, result: { userAgent: "fake-codex" } });
    }, 20);
    return;
  }
  if (request.method === "initialized") {
    if (!initReplied) { log({ failure: "initialized before initialize response" }); process.exit(7); }
    initialized = true;
    return;
  }
  if (request.method === "account/read") {
    setTimeout(() => send({ id: request.id, result: process.env.YAAM_FAKE_CODEX_ACCOUNT
      ? JSON.parse(process.env.YAAM_FAKE_CODEX_ACCOUNT) : { account: null } }), 20);
    return;
  }
  if (request.method !== "account/rateLimits/read" || !initialized || !initReplied) {
    log({ failure: "unexpected request or invalid initialization order" });
    process.exit(7);
    return;
  }
  if (mode === "query-error") {
    send({ id: request.id, error: { code: -32000, message: "synthetic rate-limit failure" } });
    return;
  }
  if (mode === "query-eof") { process.exit(0); return; }
  if (mode === "stdout-end") { process.stdout.end(); return; }
  if (mode === "malformed") { process.stdout.write("{broken json\n"); return; }
  send({ id: 5678, result: { rateLimitsByLimitId: { codex: { secondary: { usedPercent: 9, windowDurationMins: 10080 } } } } });
  send({ method: "account/rateLimits/updated", params: { rateLimits: { secondary: { usedPercent: 9, windowDurationMins: 10080 } } } });
  const encoded = JSON.stringify({ id: request.id, result: response }) + "\n";
  process.stdout.write(encoded.slice(0, 7));
  setTimeout(() => process.stdout.write(encoded.slice(7, 31)), 5);
  setTimeout(() => process.stdout.write(encoded.slice(31)), 10);
});
`;

async function processStopped(pid) {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === "ESRCH") return true; throw error; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

async function withFakeCli(mode, run, data = result()) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-codex-usage-"));
  const binary = path.join(folder, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex");
  const script = path.join(folder, "fake-codex.cjs");
  let confirmedStopped = false;
  try {
    if (process.platform === "win32") {
      await fs.writeFile(script, fakeCliSource);
      await fs.writeFile(binary, '@echo off\r\n"%YAAM_FAKE_CODEX_NODE%" "%YAAM_FAKE_CODEX_SCRIPT%" %*\r\n');
    } else {
      await fs.writeFile(binary, `#!${process.execPath}\n${fakeCliSource}`, { mode: 0o700 });
    }
    const env = {
      ...process.env,
      CODEX_HOME: folder,
      YAAM_FAKE_CODEX_FOLDER: folder,
      YAAM_FAKE_CODEX_MODE: mode,
      YAAM_FAKE_CODEX_RESULT: JSON.stringify(data),
      YAAM_FAKE_CODEX_MARKER: "isolated-test",
      YAAM_FAKE_CODEX_NODE: process.execPath,
      YAAM_FAKE_CODEX_SCRIPT: script,
    };
    // Real subprocess checks allow a cold Node startup under parallel suites.
    // Timeout branches use the controlled clock below instead of racing startup.
    await run({ binary, options: { env, cwd: folder, timeoutMs: 5000 }, folder });
    const pid = Number(await fs.readFile(path.join(folder, "pid"), "utf8"));
    confirmedStopped = await processStopped(pid);
    assert.ok(confirmedStopped, "the app-server subprocess must be stopped after success or failure");
  } finally {
    if (!confirmedStopped) {
      try {
        const pid = Number(await fs.readFile(path.join(folder, "pid"), "utf8"));
        try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    await fs.rm(folder, { recursive: true, force: true });
  }
}

async function timeoutUsageFixture() {
  const source = await fs.readFile(path.join(__dirname, "../src/shared/codex-usage.js"), "utf8");
  const module = { exports: {} }, requests = [], timers = new Map();
  let now = 0;
  const child = Object.assign(new EventEmitter(), {
    exitCode: null, signalCode: null, stdout: new PassThrough(), unreferenced: false,
  });
  child.stdin = new Writable({
    write(chunk, _encoding, done) { requests.push(JSON.parse(chunk.toString())); done(); },
    final(done) {
      done();
      queueMicrotask(() => {
        child.exitCode = 0;
        child.stdout.end();
        child.emit("close", 0, null);
      });
    },
  });
  child.unref = () => { child.unreferenced = true; };
  vm.runInNewContext(source, {
    module, Buffer,
    process: { platform: "linux", env: {} },
    setTimeout(callback, milliseconds) {
      const token = {};
      timers.set(token, { callback, due: now + milliseconds });
      return token;
    },
    clearTimeout: token => timers.delete(token),
    require(name) {
      if (name === "./app-version") return require("../src/shared/app-version");
      if (name === "node:path") return path;
      assert.equal(name, "node:child_process");
      return { spawn: () => child };
    },
  }, { filename: "codex-usage-timeout.js" });
  return {
    child, requests,
    read: () => module.exports.readCodexUsage("/fixture/codex", { timeoutMs: 1000 }),
    reply(id, result) {
      assert.ok(requests.some(request => request.id === id), `request ${id} must precede its response`);
      child.stdout.write(JSON.stringify({ id, result }) + "\n");
    },
    async advance(milliseconds) {
      now += milliseconds;
      for (const [token, timer] of timers) {
        if (timer.due <= now) {
          timers.delete(token);
          timer.callback();
        }
      }
      // Drain protocol and cleanup continuations without any elapsed-time delay.
      await new Promise(resolve => setImmediate(resolve));
    },
    assertStopped() {
      assert.equal(child.exitCode, 0);
      assert.equal(child.stdin.destroyed, true);
      assert.equal(child.stdout.destroyed, true);
      assert.equal(child.unreferenced, true);
      assert.equal(timers.size, 0, "request and cleanup timers must be cleared");
    },
  };
}

test("the CLI reader completes initialization before reading, correlates IDs and handles fragmented lines", async () => {
  await withFakeCli("success", async ({ binary, options, folder }) => {
    assert.deepEqual(await readCodexUsage(binary, options), expected());
    const events = (await fs.readFile(path.join(folder, "events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(events[0], {
      argv: ["app-server", "--listen", "stdio://"], cwd: await fs.realpath(folder), marker: "isolated-test",
    });
    const requests = events.slice(1);
    assert.deepEqual(requests.map(entry => entry.method), ["initialize", "initialized", "account/rateLimits/read", "account/read"]);
    assert.equal(requests[0].id, 1);
    assert.equal(requests[1].id, undefined);
    assert.equal(requests[2].id, 2);
    assert.deepEqual(requests[2].params, { excludeResetCreditDetails: true });
    assert.deepEqual(requests[3].params, { refreshToken: false });
  });
});

test("each usage read fetches the current snapshot instead of retaining the preceding value", async () => {
  for (const percent of [9, 78]) {
    await withFakeCli("success", async ({ binary, options }) => {
      assert.deepEqual(await readCodexUsage(binary, options), expected(percent));
    }, result(percent));
  }
});

test("a current OpenAI plan survives missing or failed weekly quota", async () => {
  await withFakeCli("success", async ({ binary, options }) => {
    assert.deepEqual(await readCodexUsage(binary, options), {
      ok: false, bars: [], plan: { label: "Plus", source: "Codex account/rateLimits/read" },
      errorKey: "Could not load usage.",
    });
  }, { rateLimits: { limitId: "codex", planType: "plus" } });
  await withFakeCli("query-error", async ({ binary, options }) => {
    options.env.YAAM_FAKE_CODEX_ACCOUNT = JSON.stringify({ account: { type: "chatgpt", planType: "pro" } });
    const usage = await readCodexUsage(binary, options);
    assert.equal(usage.ok, false);
    assert.deepEqual(usage.bars, []);
    assert.equal(usage.plan.label, "Pro");
    assert.equal(usage.plan.cached, true);
  });
});

test("a weekly quota timeout preserves the account plan even after late initialization", async () => {
  const fixture = await timeoutUsageFixture();
  const reading = fixture.read().then(value => ({ value }), error => ({ error }));
  await fixture.advance(900);
  assert.deepEqual(fixture.requests.map(request => request.method), ["initialize"]);
  fixture.reply(1, { userAgent: "fixture" });
  fixture.reply(3, { account: { type: "chatgpt", planType: "pro" } });
  await fixture.advance(99);
  assert.equal(fixture.child.exitCode, null, "the quota request must wait until its deadline");
  await fixture.advance(1);
  const outcome = await reading;
  assert.equal(outcome.error, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(outcome.value)), {
    ok: false, bars: [], plan: { label: "Pro", source: "Codex account/read", cached: true },
    errorKey: "Could not load usage.",
  });
  fixture.assertStopped();
});

test("quota remains available when the optional account lookup times out", async () => {
  const fixture = await timeoutUsageFixture();
  const reading = fixture.read().then(value => ({ value }), error => ({ error }));
  fixture.reply(1, { userAgent: "fixture" });
  fixture.reply(2, result());
  await fixture.advance(999);
  assert.equal(fixture.child.exitCode, null);
  await fixture.advance(1);
  const outcome = await reading;
  assert.equal(outcome.error, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(outcome.value)), expected());
  fixture.assertStopped();
});

test("initialization failure stops the helper without sending the usage request", async () => {
  await withFakeCli("init-error", async ({ binary, options, folder }) => {
    await assert.rejects(readCodexUsage(binary, options));
    const events = (await fs.readFile(path.join(folder, "events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(events.slice(1).map(entry => entry.method), ["initialize"]);
  });
});

test("query errors, malformed data and early EOF fail explicitly and stop the helper", async () => {
  for (const mode of ["query-error", "malformed", "eof", "query-eof"]) {
    await withFakeCli(mode, async ({ binary, options }) => {
      await assert.rejects(readCodexUsage(binary, options));
    });
  }
  await withFakeCli("success", async ({ binary, options }) => {
    await assert.rejects(readCodexUsage(binary, options));
  }, { rateLimitsByLimitId: { other: snapshot(9) } });
});

test("both initialization and usage-query silence are bounded by the request timeout", async () => {
  for (const initialized of [false, true]) {
    const fixture = await timeoutUsageFixture();
    const rejection = assert.rejects(fixture.read(), /Codex usage request timed out\./);
    if (initialized) fixture.reply(1, { userAgent: "fixture" });
    await fixture.advance(999);
    assert.equal(fixture.child.exitCode, null, "silence must be tolerated until the request deadline");
    await fixture.advance(1);
    await rejection;
    assert.deepEqual(fixture.requests.map(request => request.method), initialized
      ? ["initialize", "initialized", "account/rateLimits/read", "account/read"] : ["initialize"]);
    fixture.assertStopped();
  }
});

test("a closed app-server input pipe rejects promptly and stops the helper", async () => {
  await withFakeCli("stdin-closed", async ({ binary, options }) => {
    await assert.rejects(readCodexUsage(binary, options), (error) => {
      assert.match(error.message, /pipe|stdin|stream|EPIPE/i);
      return true;
    });
  });
});

test("stdout ending while the helper stays alive fails without waiting for the request timeout", async () => {
  await withFakeCli("stdout-end", async ({ binary, options }) => {
    await assert.rejects(readCodexUsage(binary, options), /ended.*unexpectedly/i);
  });
});

test("an unavailable Codex executable rejects instead of returning invented usage", async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-codex-missing-"));
  try {
    await assert.rejects(readCodexUsage(path.join(folder, "missing-codex"), { timeoutMs: 250 }));
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test("the connector fetches fresh OpenAI quota, exposes failures and never falls back to session files", async () => {
  const source = await fs.readFile(path.join(__dirname, "../src/shared/connectors.js"), "utf8");
  const binary = process.platform === "win32" ? "C:\\fixture\\codex.cmd" : "/fixture/codex";
  const home = process.platform === "win32" ? "C:\\fixture" : "/fixture";
  const queries = [], lookups = [], fileCalls = [];
  let next = expected(9);
  const module = { exports: {} };
  const forbiddenFiles = new Proxy({}, { get: (_, method) => async () => {
    fileCalls.push(method);
    throw new Error(`Unexpected usage filesystem access: ${String(method)}`);
  } });
  vm.runInNewContext(source, {
    module,
    process: { platform: process.platform, env: { PATH: "/fixture/bin" } },
    require: name => {
      if (name === "./claude-usage") return { readClaudeUsage: async () => {
        throw new Error("Unexpected Claude usage");
      } };
      if (name === "./codex-usage") return { readCodexUsage: async (...args) => {
        queries.push(args);
        if (next instanceof Error) throw next;
        return next;
      } };
      if (name === "fs/promises") return forbiddenFiles;
      if (name === "os") return { homedir: () => home };
      if (name === "child_process") return { execFile: (command, args, options, callback) => {
        lookups.push({ command, args: [...args] });
        assert.equal(command, process.platform === "win32" ? "where" : "/usr/bin/which");
        assert.deepEqual([...args], ["codex"]);
        callback(null, { stdout: `${binary}\n`, stderr: "" });
      } };
      if (name === "https") return { request: () => { throw new Error("Unexpected provider network access"); } };
      if (name === "./cli-capture" || name === "./usage-cache") return require(`../src/shared/${name.slice(2)}`);
      assert.ok(["path", "util"].includes(name), `Unexpected dependency: ${name}`);
      return require(name);
    },
  }, { filename: "connectors.js" });
  const usage = async connectors => {
    const result = JSON.parse(JSON.stringify(await module.exports.listProviderUsage(connectors)));
    for (const provider of result.providers) {
      assert.equal(typeof provider.fetchedAt, "number");
      delete provider.fetchedAt;
    }
    return result;
  };

  assert.deepEqual(await usage({ openai: "connected" }), {
    ok: true, providers: [{ id: "openai", ok: true, bars: expected(9).bars }],
  });
  next = expected(78);
  assert.deepEqual(await usage({ openai: "connected" }), {
    ok: true, providers: [{ id: "openai", ok: true, bars: expected(78).bars }],
  });
  next = new Error("synthetic account usage unavailable");
  const failed = await usage({ openai: "connected" });
  assert.equal(failed.providers.length, 1);
  assert.equal(failed.providers[0].id, "openai");
  assert.equal(failed.providers[0].ok, false);
  assert.equal(failed.providers[0].bars, undefined, "failed refreshes must not reuse previous quota bars");
  assert.equal(failed.providers[0].detail, next.message);
  assert.deepEqual(await usage({ openai: "disconnected" }), { ok: true, providers: [] });
  assert.deepEqual(await usage({}), { ok: true, providers: [] });
  assert.equal(queries.length, 3);
  assert.equal(lookups.length, 3);
  for (const [resolved, options] of queries) {
    assert.equal(resolved, binary);
    assert.equal(options.cwd, home);
    assert.equal(options.env.HOME, home);
  }
  assert.deepEqual(fileCalls, [], "neither JSONL histories nor cached filesystem quota are read");
});

async function windowsUsageFixture({ cleanup = "success", silence = false } = {}) {
  const source = await fs.readFile(path.join(__dirname, "../src/shared/codex-usage.js"), "utf8");
  const calls = [], requests = [];
  const module = { exports: {} };
  let child;
  vm.runInNewContext(source, {
    module, Buffer, clearTimeout,
    setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds === 300 ? 5 : milliseconds),
    process: { platform: "win32", env: {}, kill() { throw new Error("Windows must not use POSIX process groups"); } },
    require(name) {
      if (name === "./app-version") return require("../src/shared/app-version");
      if (name === "node:path") return path;
      assert.equal(name, "node:child_process");
      return {
        spawn(binary, args, options) {
          calls.push({ binary, args: [...args], options });
          child = Object.assign(new EventEmitter(), {
            pid: 34567, exitCode: null, signalCode: null, kills: [], unreferenced: false, stdout: new PassThrough(),
          });
          child.kill = signal => {
            child.kills.push(signal);
            if (cleanup === "stuck") throw Object.assign(new Error("fixture EPERM"), { code: "EPERM" });
            child.signalCode = signal;
            queueMicrotask(() => child.emit("close", null, signal));
          };
          child.unref = () => { child.unreferenced = true; };
          child.stdin = new Writable({ write(chunk, _encoding, done) {
            const request = JSON.parse(chunk.toString());
            requests.push(request);
            done();
            if (silence) return;
            const response = request.method === "initialize" ? { id: request.id, result: { userAgent: "fixture" } }
              : request.method === "account/rateLimits/read" ? { id: request.id, result: result() }
              : request.method === "account/read" ? { id: request.id, result: { account: null } } : null;
            if (response) queueMicrotask(() => child.stdout.write(JSON.stringify(response) + "\n"));
          } });
          return child;
        },
        execFile(binary, args, options, callback) {
          calls.push({ binary, args: [...args], options });
          queueMicrotask(() => {
            if (cleanup === "success") {
              child.exitCode = 1;
              child.emit("close", 1, null);
              callback(null);
            } else callback(Object.assign(new Error("fixture taskkill failure"), { code: "ENOENT" }));
          });
        },
      };
    },
  }, { filename: "codex-usage-windows.js" });
  return { calls, requests, child: () => child,
    read(binary = "C:\\Users\\A & B (x)! 100%\\npm\\codex.cmd") {
      return module.exports.readCodexUsage(binary, { timeoutMs: 40, cwd: "C:\\fixture",
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe", SystemRoot: "D:\\Windows Fixture" } });
    } };
}

test("Windows npm shims use a static quoted command, while native executables launch directly", async () => {
  for (const extension of ["cmd", "bat", "exe", "com"]) {
    const fixture = await windowsUsageFixture();
    const binary = `C:\\Users\\A & B (x)! 100%\\npm\\codex.${extension}`;
    assert.deepEqual([...(await fixture.read(binary)).bars].map(bar => bar.percent), [9, 78]);
    const launch = fixture.calls[0];
    if (["cmd", "bat"].includes(extension)) {
      assert.equal(launch.binary, "C:\\Windows\\System32\\cmd.exe");
      assert.deepEqual(launch.args, ["/d", "/q", "/v:off", "/s", "/c",
        '""%YAAM_CODEX_USAGE_BINARY%" app-server --listen stdio://"']);
      assert.equal(launch.options.env.YAAM_CODEX_USAGE_BINARY, binary);
      assert.equal(launch.options.windowsVerbatimArguments, true);
    } else {
      assert.equal(launch.binary, binary);
      assert.deepEqual(launch.args, ["app-server", "--listen", "stdio://"]);
      assert.equal(launch.options.windowsVerbatimArguments, undefined);
    }
    assert.equal(launch.options.detached, false);
    assert.equal(launch.options.windowsHide, true);
    assert.equal(fixture.calls[1].binary, "D:\\Windows Fixture\\System32\\taskkill.exe");
    assert.deepEqual(fixture.calls[1].args, ["/PID", "34567", "/T", "/F"]);
    assert.deepEqual(fixture.requests.map(item => item.method), ["initialize", "initialized", "account/rateLimits/read", "account/read"]);
    assert.equal(fixture.child().unreferenced, true);
    assert.deepEqual(fixture.child().kills, []);
  }
});

test("a failed Windows taskkill falls back to killing the helper and preserves a valid snapshot", async () => {
  const fixture = await windowsUsageFixture({ cleanup: "fallback" });
  assert.equal((await fixture.read()).ok, true);
  assert.deepEqual(fixture.child().kills, ["SIGKILL"]);
  assert.equal(fixture.child().signalCode, "SIGKILL");
  assert.equal(fixture.child().unreferenced, true);
});

test("an unkillable Windows helper rejects instead of claiming success and abandoning a live process", async () => {
  const fixture = await windowsUsageFixture({ cleanup: "stuck" });
  await assert.rejects(fixture.read(), /Could not stop the Codex usage helper/);
  assert.deepEqual(fixture.child().kills, ["SIGKILL"]);
  assert.equal(fixture.child().exitCode, null);
  assert.equal(fixture.child().signalCode, null);
  assert.equal(fixture.child().unreferenced, false);
});

test("Windows request timeouts also complete fallback cleanup", async () => {
  const fixture = await windowsUsageFixture({ cleanup: "fallback", silence: true });
  await assert.rejects(fixture.read(), /timed out/);
  assert.deepEqual(fixture.child().kills, ["SIGKILL"]);
  assert.equal(fixture.child().unreferenced, true);
  assert.deepEqual(fixture.requests.map(item => item.method), ["initialize"]);
});

test("Windows OpenAI usage skips extensionless npm shims and prefers native executables without changing default resolution", async () => {
  const source = await fs.readFile(path.join(__dirname, "../src/shared/connectors.js"), "utf8");
  const folder = "C:\\Users\\Fixture\\AppData\\Roaming\\npm\\";
  for (const [candidates, selected] of [
    [["codex", "codex.cmd"], "codex.cmd"],
    [["codex", "codex.cmd", "codex.exe"], "codex.exe"],
    [["codex", "codex.bat", "codex.com"], "codex.com"],
  ]) {
    let binary;
    const module = { exports: {} };
    vm.runInNewContext(source, { module, process: { platform: "win32", env: {} }, require(name) {
      if (name === "./claude-usage") return { readClaudeUsage: async () => {
        throw new Error("Unexpected Claude usage");
      } };
      if (name === "./codex-usage") return { readCodexUsage: async value => { binary = value; return expected(); } };
      if (name === "child_process") return { execFile: (_command, _args, _options, callback) =>
        callback(null, { stdout: candidates.map(name => folder + name).join("\r\n"), stderr: "" }) };
      if (name === "os") return { homedir: () => "C:\\Users\\Fixture" };
      if (name === "path") return path.win32;
      if (name === "fs/promises") return { access: async () => { throw new Error("Unexpected fallback filesystem probe"); } };
      if (name === "./cli-capture" || name === "./usage-cache") return require(`../src/shared/${name.slice(2)}`);
      return require(name);
    } });
    assert.equal(await module.exports.resolveBinary("codex"), folder + "codex", "legacy callers keep their previous resolution");
    assert.equal(await module.exports.resolveBinary("codex", { executableOnly: true }), folder + selected);
    assert.equal((await module.exports.listProviderUsage({ openai: "connected" })).providers[0].ok, true);
    assert.equal(binary, folder + selected, "the actual usage call opts into executable-only resolution");
  }
});
