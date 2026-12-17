const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { createStartupStats, folderCreatedAt, postStartup } = require("../src/main/startup-stats");
const { defaultSettings, loadGeneralSettings, saveGeneralSettings, settingsPaths,
  validateGeneralSettings } = require("../src/shared/general-settings");

async function homeFor(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "yaam-startup-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

test("fresh and older profiles default to on, opt-out persists across restarts and upgrades", async t => {
  const home = await homeFor(t);
  const load = async version => (await loadGeneralSettings(home, new Set(["en"]), version)).data;
  const { file } = settingsPaths(home);
  assert.equal(defaultSettings("en").startupStats, true);
  assert.equal((await load("1.0.0")).startupStats, true);
  const { startupStats, ...legacy } = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(startupStats, true);
  assert.equal(validateGeneralSettings(legacy), true);
  await fs.writeFile(file, JSON.stringify({ ...legacy, custom: "preserve" }));
  const current = await load("1.0.0");
  assert.equal(current.startupStats, true);
  await saveGeneralSettings({ ...current, startupStats: false }, home);
  assert.equal((await load("1.0.1")).startupStats, false);
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).custom, "preserve");
  await saveGeneralSettings({ ...current, version: "1.0.1", startupStats: true }, home);
  assert.equal((await load("1.0.1")).startupStats, true);
  for (const invalid of ["false", 1, null, {}]) {
    const data = { ...current, startupStats: invalid };
    assert.equal(validateGeneralSettings(data), false);
    await fs.writeFile(file, JSON.stringify(data));
    assert.equal((await load("1.0.0")).startupStats, false);
  }
});

test("the native launch reports the real profile creation time only when available", async t => {
  const dir = settingsPaths(await homeFor(t)).dir;
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "private.txt"), "not included");
  const birth = process.platform === "linux"
    ? Number(require("node:child_process").execFileSync("/usr/bin/stat", ["--format=%W", "--", dir], { encoding: "utf8" }))
    : Math.floor((await fs.stat(dir)).birthtimeMs / 1000);
  const received = [];
  const stats = createStartupStats({ dir, send: async data => { received.push(data); return true; } });
  assert.equal(await stats.start(true), birth > 0 ? "sent" : "unavailable");
  assert.deepEqual(received.map(data => data.folder_created_at), birth > 0 ? [birth] : []);
});

test("one immutable snapshot per process, in Unix seconds, for just the three supported systems", async () => {
  // A new directory can have identical birth and change times. Simulating
  // Linux must never invoke GNU stat on a Windows or macOS host.
  const birth = 1700100000;
  const timeMs = birth * 1000 + 123;
  for (const [platform, name] of [["darwin", "macOS"], ["linux", "Linux"], ["win32", "Windows"]]) {
    const received = [];
    const confirmations = [];
    const readCreatedAt = (dir, os) => folderCreatedAt(dir, os,
      async () => ({ isDirectory: () => true, birthtimeMs: timeMs, ctimeMs: timeMs }),
      async path => { confirmations.push(path); return birth; });
    const stats = createStartupStats({ dir: "profile", platform, readCreatedAt,
      send: async data => { received.push(data); return true; } });
    const first = stats.start(true);
    assert.equal(first, stats.start(true));
    assert.equal(await first, "sent");
    const expected = { started_at: Math.floor(performance.timeOrigin / 1000), folder_created_at: birth, os: name };
    assert.deepEqual(received, [expected]);
    assert.ok(Object.isFrozen(received[0]));
    assert.deepEqual(await stats.details(), { data: expected, status: "sent" });
    assert.equal(await stats.start(false), "sent");
    assert.equal(received.length, 1);
    assert.deepEqual(confirmations, platform === "linux" ? ["profile"] : []);
  }
});

test("off means no startup metadata read or request, even after a preview and re-enabling", async () => {
  let reads = 0, posts = 0;
  const options = { dir: "/ignored", platform: "linux", startedAt: 1700000010,
    readCreatedAt: async () => { reads++; return 1700000000; }, send: async () => { posts++; return true; } };
  const stats = createStartupStats(options);
  assert.equal(await stats.start(false), "disabled");
  assert.equal(reads, 0);
  const expected = { data: { started_at: 1700000010, folder_created_at: 1700000000, os: "Linux" }, status: "disabled" };
  assert.deepEqual(await stats.details(), expected);
  assert.deepEqual(await stats.details(), expected);
  assert.equal(await stats.start(true), "disabled");
  assert.equal(reads, 1);
  assert.equal(posts, 0);
  assert.equal(await createStartupStats(options).start(true), "sent");
  assert.equal(posts, 1);
});

test("unavailable creation times never fall back to a changing ctime, mtime or the epoch", async () => {
  const stat = async () => ({ isDirectory: () => true, birthtimeMs: 1700100000123, ctimeMs: 1700100000123 });
  assert.equal(await folderCreatedAt("/profile", "linux", stat, async () => 0), null);
  assert.equal(await folderCreatedAt("/profile", "linux", stat, async () => 1700100000), 1700100000);
  assert.equal(await folderCreatedAt("/profile", "darwin", async () => ({ isDirectory: () => true, birthtimeMs: 0 })), null);
  assert.equal(await folderCreatedAt("/profile", "win32", async () => ({ isDirectory: () => false })), null);
  let posts = 0;
  for (const options of [{ readCreatedAt: async () => null }, { readCreatedAt: async () => { throw Error("offline"); } },
    { platform: "other", readCreatedAt: async () => 123 }]) {
    const stats = createStartupStats({ ...options, send: async () => { posts++; } });
    assert.equal(await stats.start(true), "unavailable");
  }
  assert.equal(posts, 0);
});

test("cancellation before the file read resolves prevents the first POST", async () => {
  let done, posts = 0;
  const stats = createStartupStats({ readCreatedAt: () => new Promise(resolve => { done = resolve; }),
    send: () => { posts++; } });
  const result = stats.start(true);
  stats.cancel();
  done(1700000010);
  assert.equal(await result, "disabled");
  assert.equal(posts, 0);
});

test("TLS is required, no redirect, credentials, extra fields or retries on failure", async () => {
  const payload = { started_at: 1700000011, folder_created_at: 1700000010, os: "Windows" };
  for (const code of [204, 301, 307, 400, 503, "offline"]) {
    const requests = [];
    const request = (url, options, response) => {
      const req = new EventEmitter();
      req.end = body => {
        requests.push({ url, options, body });
        if (code === "offline") req.emit("error", Error("offline"));
        else response({ statusCode: code, headers: { location: "https://example.org/" }, destroy() {} });
      };
      return req;
    };
    const stats = createStartupStats({ platform: "win32", startedAt: payload.started_at,
      readCreatedAt: async () => payload.folder_created_at,
      send: (data, signal) => postStartup({ ...data, extra: "private" }, signal, request) });
    const status = code === 204 ? "sent" : "unconfirmed";
    assert.equal(await stats.start(true), status);
    assert.equal(await stats.start(true), status);
    assert.equal((await stats.details()).status, status);
    assert.equal(requests.length, 1);
    const [{ url, options, body }] = requests;
    assert.equal(url, "https://stats.yaam.dev/v1/startup");
    assert.equal(options.method, "POST");
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.minVersion, "TLSv1.2");
    assert.deepEqual(options.headers, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    assert.deepEqual(JSON.parse(body), payload);
    assert.equal(options.signal.aborted, false);
    stats.cancel();
    assert.equal(options.signal.aborted, true);
  }
});

test("turning sharing off cancels an in-flight request without scheduling another", async () => {
  let calls = 0, began;
  const pending = new Promise(resolve => { began = resolve; });
  const stats = createStartupStats({
    readCreatedAt: async () => 1700000010,
    send: (data, signal) => postStartup(data, signal, (_url, options) => {
      const req = new EventEmitter();
      req.end = () => {
        calls++;
        options.signal.addEventListener("abort", () => req.emit("error", options.signal.reason), { once: true });
        began();
      };
      return req;
    }),
  });
  const result = stats.start(true);
  await pending;
  stats.cancel();
  assert.equal(await result, "unconfirmed");
  assert.equal((await stats.details()).status, "unconfirmed");
  assert.equal(await stats.start(true), "unconfirmed");
  assert.equal(calls, 1);
});

test("Advanced previews only this launch, switches language and restores a failed save", async t => {
  const { JSDOM } = require("jsdom");
  const read = file => fs.readFile(path.join(__dirname, "../src/renderer", file), "utf8");
  const dom = new JSDOM(await read("settings.html"), { runScripts: "outside-only" });
  const { window } = dom, { document } = window;
  t.after(() => window.close());
  const catalogs = require("../src/i18n/default-translations.json");
  let language = "en", status = "sent", fail = false, previews = 0;
  const writes = [];
  window.YAAM = {
    getSettingsSync: () => ({ startupStats: true }),
    getI18nSync: () => ({ language, translations: Object.assign({}, ...Object.values(catalogs[language])) }),
    getStartupStatsInfo: async () => {
      previews++;
      return { data: { started_at: 1700000011, folder_created_at: 1700000010, os: "Windows" }, status };
    },
    setStartupStats: async enabled => {
      writes.push(enabled);
      if (fail) throw Error("Read-only profile");
      return true;
    },
  };
  const el = id => document.getElementById("startup-stats-" + id);
  const dialog = el("dialog"), info = el("info"), toggle = el("enabled");
  dialog.showModal ??= () => { dialog.open = true; };
  dialog.close ??= () => { dialog.open = false; };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  for (const script of ["js/i18n-ui.js", "js/settings.js"]) window.eval(await read(script));
  const translate = () => window.dispatchEvent(new window.Event("YAAM:language-changed"));
  translate();
  document.querySelector('[data-section="advanced"]').click();
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.labels[0].textContent, "Share startup statistics");
  assert.match(el("description").textContent, /No personal details/);
  assert.equal(info.title, "View startup data");
  assert.equal(info.getAttribute("aria-controls"), dialog.id);
  assert.equal(previews, 0);
  info.click();
  await settle();
  assert.ok(dialog.open);
  assert.deepEqual([...dialog.querySelectorAll("dd")].map(node => node.textContent),
    ["1700000011", "1700000010", "Windows"]);
  assert.match(el("scope").textContent, /stats\.yaam\.dev over HTTPS/);
  assert.match(el("result").textContent, /confirmed receipt/);
  language = "it";
  translate();
  assert.equal(el("title").textContent, "Dati di avvio");
  assert.equal(info.getAttribute("aria-label"), "Mostra i dati di avvio");
  assert.match(el("result").textContent, /confermato la ricezione/);
  dialog.close();
  for (const [phase, pattern] of [["disabled", /disattivata/], ["unavailable", /Nessun invio/],
    ["unconfirmed", /non riproverà/]]) {
    status = phase;
    info.click();
    await settle();
    assert.match(el("result").textContent, pattern);
    dialog.close();
  }
  assert.equal(previews, 4);
  assert.deepEqual(writes, []);
  toggle.click();
  assert.equal(toggle.disabled, true);
  await settle();
  assert.ok(!toggle.checked && !toggle.disabled);
  assert.match(el("feedback").textContent, /prossimo avvio/);
  fail = true;
  toggle.click();
  await settle();
  assert.deepEqual(writes, [false, true]);
  assert.ok(!toggle.checked && !toggle.disabled);
  assert.match(el("feedback").textContent, /Impossibile salvare/);
  assert.equal(previews, 4);
});
