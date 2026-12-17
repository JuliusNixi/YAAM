const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { findRelease, releaseFiles, downloadRelease, UpdateError } = require("../src/main/app-releases");
const { names } = require("../packaging/checksums.cjs");
const { version, yaamReleaseChannel } = require("../package.json");
const label = yaamReleaseChannel ? `${version} (${yaamReleaseChannel})` : version;

const api = "https://api.github.com/repos/JuliusNixi/YAAM/releases?per_page=100&page=";
const content = Buffer.from("installer bytes");
const digest = value => createHash("sha256").update(value).digest("hex");
const tag = (tag_name, extra) => ({ tag_name, draft: false, prerelease: false, ...extra });
const issue = code => error => error instanceof UpdateError && error.message === code;

function fixture(next = "1.10.0") {
  const name = "YAAM-" + next + "-macOS-arm64.dmg";
  const sums = digest(content) + "  " + name + "\n";
  const asset = (filename, bytes) => ({
    name: filename, size: Buffer.byteLength(bytes), state: "uploaded", digest: "sha256:" + digest(bytes),
    browser_download_url: "https://github.com/JuliusNixi/YAAM/releases/download/v" + next + "/" + filename,
  });
  const assets = [asset(name, content), asset("SHA256SUMS", sums)];
  const release = { version: next, tag: "v" + next, assets };
  const fetch = async url => {
    if (url === api + 1) return Response.json([tag("v" + next, { assets })]);
    if (url === assets[1].browser_download_url) return new Response(sums);
    if (url === assets[0].browser_download_url) return new Response(content);
    throw Error("Unexpected request: " + url);
  };
  return { release, fetch, asset, name, sums };
}

test("release lookup compares versions numerically across pages, ignoring drafts, previews and malformed tags", async () => {
  const urls = [];
  const fetch = async (url, opts) => {
    urls.push(url);
    assert.equal(opts.credentials, "omit");
    assert.equal(opts.redirect, "manual");
    assert.equal(opts.headers.Authorization, undefined);
    if (url === api + 1) return Response.json([tag("v1.9.9"), tag("2.0.0-rc.1"), tag("1.11.0", { draft: true }),
      tag("v2.0.0", { prerelease: true }), tag("01.20.0"), tag("v99.0.0/../x"), tag("v2.0")],
    { headers: { Link: '<https://other.invalid/>; rel="next"' } });
    return Response.json([tag("1.10.0"), tag("v1.9.12"), tag("v0.12.0")]);
  };
  assert.equal((await findRelease("1.9.11", { fetch })).version, "1.10.0");
  assert.deepEqual(urls, [api + 1, api + 2]);
  assert.equal(await findRelease("1.10.0", { fetch }), null);
  assert.equal(await findRelease("2.0.0", { fetch }), null);
  assert.equal(await findRelease("0.0.1", { fetch: async () => Response.json([]) }), null);
  await assert.rejects(findRelease("unknown", { fetch }), issue("metadata"));
});

test("rate limits, unavailable GitHub, malformed data and API redirects are never reported as up to date", async () => {
  for (const [response, code] of [
    [new Response("", { status: 429 }), "rate-limit"],
    [new Response("", { status: 403, headers: { "X-RateLimit-Remaining": "0" } }), "rate-limit"],
    [new Response("", { status: 502 }), "network"], [Response.redirect("https://example.com/"), "network"],
    [new Response("invalid"), "metadata"], [Response.json({}), "metadata"], [Response.json([{}]), "metadata"],
  ]) await assert.rejects(findRelease("0.0.1", { fetch: async () => response }), issue(code));
});

test("each of the five platform/architecture pairs selects exactly the file produced by packaging", () => {
  const { release, asset } = fixture(version);
  release.assets = [release.assets[1], ...names.map(name => asset(name, content))];
  const actual = [["linux", "x64"], ["linux", "arm64"], ["win32", "x64"], ["darwin", "arm64"], ["darwin", "x64"]]
    .map(([platform, arch]) => releaseFiles(release, platform, arch).installer.name);
  assert.deepEqual(actual, names);
  for (const pair of [["win32", "arm64"], ["linux", "ia32"], ["other", "x64"]]) {
    assert.throws(() => releaseFiles(release, ...pair), issue("unsupported"));
  }
});

test("missing, duplicate, foreign and unverifiable assets are rejected before download", () => {
  const { release } = fixture();
  const [installer, sums] = release.assets;
  const choose = (...assets) => releaseFiles({ ...release, assets }, "darwin", "arm64");
  assert.throws(() => choose(sums), issue("unavailable"));
  assert.throws(() => choose(installer), issue("integrity"));
  assert.throws(() => choose(installer, installer, sums), issue("integrity"));
  for (const fields of [{ state: "new" }, { size: 0 }, { size: 3 * 1024 ** 3 }, { digest: undefined }, { digest: [installer.digest] },
    { browser_download_url: "https://other.invalid/" }, { browser_download_url: installer.browser_download_url + "?foo" }]) {
    assert.throws(() => choose({ ...installer, ...fields }, sums), issue("integrity"));
  }
});

async function temporary(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yaam-tests-"));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  return dir;
}

test("a streamed CDN response must agree with the GitHub digest and SHA256SUMS", async t => {
  const dir = await temporary(t);
  const { release, fetch, name } = fixture();
  const files = releaseFiles(release, "darwin", "arm64");
  const values = [], cdn = "https://release-assets.githubusercontent.com/asset?temporary=1";
  const result = await downloadRelease(files, dir, { progress: n => values.push(n), fetch: async url => {
    if (url === files.installer.url) return Response.redirect(cdn);
    if (url === cdn) return new Response(new ReadableStream({ start(c) {
      c.enqueue(content.subarray(0, 5)); c.enqueue(content.subarray(5)); c.close();
    } }));
    return fetch(url);
  } });
  assert.equal(result, path.join(dir, name));
  assert.deepEqual(await fs.readFile(result), content);
  assert.deepEqual(values, [33, 100]);
  await assert.rejects(downloadRelease(files, dir, { fetch }), { code: "EEXIST" });
  assert.deepEqual(await fs.readFile(result), content);
});

test("block untrusted redirects and truncated, oversized or tampered installer data", async t => {
  const { release, fetch } = fixture();
  const files = releaseFiles(release, "darwin", "arm64");
  for (const response of [
    new Response(null, { status: 302 }),
    new Response(null, { status: 302, headers: { Location: "https://[invalid" } }),
    Response.redirect("https://release-assets.githubusercontent.com.evil.invalid/test"),
    Response.redirect("https://user@objects.githubusercontent.com/test"),
    Response.redirect("http://release-assets.githubusercontent.com/test"),
    new Response(content.subarray(1)), new Response(Buffer.concat([content, content])),
    new Response(Buffer.alloc(content.length)),
  ]) {
    const dir = await temporary(t);
    const check = url => url === files.installer.url ? response : fetch(url);
    await assert.rejects(downloadRelease(files, dir, { fetch: check }), issue("integrity"));
  }
});

test("a missing or conflicting SHA256SUMS entry stops before requesting the installer", async t => {
  const { release, name, sums, asset } = fixture();
  for (const text of [sums + sums, sums.replace(name, "another"), "1".repeat(64) + "  " + name + "\n"]) {
    release.assets[1] = asset("SHA256SUMS", text);
    const files = releaseFiles(release, "darwin", "arm64");
    const dir = await temporary(t);
    await assert.rejects(downloadRelease(files, dir, { fetch: async url => {
      assert.equal(url, files.sums.url);
      return new Response(text);
    } }), issue("integrity"));
    assert.deepEqual(await fs.readdir(dir), []);
  }
});

const { EventEmitter } = require("node:events");
const { pathToFileURL } = require("node:url");
const { registerAppUpdates, runUpdate } = require("../src/main/app-update");
const { rendererFile } = require("../src/main/paths");

function updateOptions(temp, extra) {
  return {
    current: "1.9.9", platform: "darwin", arch: "arm64", installed: true, signal: new AbortController().signal,
    temp, fetch: fixture().fetch, progress() {}, ...extra,
  };
}

test("no newer version and source checkouts stop without downloading or invoking quit", async t => {
  const temp = await temporary(t);
  const calls = [];
  const fetch = url => { calls.push(url); return fixture().fetch(url); };
  const options = updateOptions(temp, { fetch, preflight: () => calls.push("preflight"),
    prepare: () => calls.push("prepare"), quit: () => calls.push("quit") });
  assert.deepEqual(await runUpdate({ ...options, current: "1.10.0" }), { phase: "current" });
  assert.deepEqual(await runUpdate({ ...options, installed: false }), { phase: "source", version: "1.10.0" });
  assert.deepEqual(calls, [api + 1, api + 1]);
  assert.deepEqual(await fs.readdir(temp), []);
});

test("a read-only installation or a full volume stops before requesting any asset", async t => {
  for (const reason of ["location", "space", "unsupported"]) {
    const temp = await temporary(t), calls = [];
    const result = await runUpdate(updateOptions(temp, {
      fetch(url) { calls.push(url); return fixture().fetch(url); },
      preflight(options) {
        assert.deepEqual(options, { temp, size: content.length });
        throw new UpdateError(reason);
      },
    }));
    assert.deepEqual(result, { phase: "error", reason });
    assert.deepEqual(calls, [api + 1]);
    assert.deepEqual(await fs.readdir(temp), []);
  }
});

test("hand off only the verified file, once, after normal shutdown has finished", async t => {
  const temp = await temporary(t);
  let prepared;
  const order = [];
  const result = await runUpdate(updateOptions(temp, {
    progress: state => order.push(state.phase === "downloading" ? state.percent : state.phase),
    async prepare(plan) {
      prepared = plan;
      order.push("prepared");
      return { async launch() { order.push("launch"); }, async discard() { order.push("discard"); } };
    },
    async quit({ beforeExit }) { order.push("flush"); await beforeExit(); order.push("exit"); return true; },
  }));
  assert.deepEqual(result, { phase: "installing", version: "1.10.0" });
  assert.deepEqual(order, [0, 100, "preparing", "prepared", "installing", "flush", "launch", "exit"]);
  assert.equal(prepared.version, "1.10.0");
  assert.equal(prepared.hash, digest(content));
  assert.deepEqual(await fs.readFile(prepared.file), content);
  assert.equal(path.dirname(path.dirname(prepared.file)), temp);
});

test("a failed check, rejected installer or cancelled quit never hands off a file or leaves a download", async t => {
  for (const step of ["offline", "corrupt", "busy", "space", "cancel", "failed", "launch"]) {
    const temp = await temporary(t), flow = [], fixtureData = fixture();
    const result = await runUpdate(updateOptions(temp, {
      fetch(url) {
        if (step === "offline") throw Error("offline");
        if (step === "corrupt" && url.endsWith(".dmg")) return new Response(Buffer.alloc(content.length));
        return fixtureData.fetch(url);
      },
      async prepare() {
        flow.push("prepare");
        if (step === "busy") throw new UpdateError("busy");
        if (step === "space") throw Object.assign(Error(), { code: "ENOSPC" });
        return { async discard() { flow.push("discard"); },
          async launch() { flow.push("launch"); throw Error(); } };
      },
      async quit({ beforeExit }) {
        flow.push("quit");
        if (step === "launch") await beforeExit();
        if (step === "failed") return false;
      },
    }));
    if (step === "cancel") assert.deepEqual(result, { phase: "cancelled" });
    else assert.deepEqual(result, { phase: "error", reason: {
      offline: "network", corrupt: "integrity", busy: "busy", space: "space", failed: "install", launch: "install",
    }[step] });
    if (["offline", "corrupt"].includes(step)) assert.deepEqual(flow, []);
    if (["space", "busy"].includes(step)) assert.deepEqual(flow, ["prepare"]);
    if (["cancel", "failed"].includes(step)) assert.deepEqual(flow, ["prepare", "quit", "discard"]);
    if (step === "launch") assert.deepEqual(flow, ["prepare", "quit", "launch", "discard"]);
    assert.deepEqual(await fs.readdir(temp), []);
  }
});

test("aborting a partial download or leaving during staging discards all temporary work", async t => {
  for (const during of ["download", "staging"]) {
    const temp = await temporary(t), ctl = new AbortController(), { fetch } = fixture();
    let staged = false, discarded = false, quit = false;
    const result = await runUpdate(updateOptions(temp, {
      signal: ctl.signal,
      fetch(url) {
        if (during !== "download" || !url.endsWith(".dmg")) return fetch(url);
        return new Response(new ReadableStream({ start(c) {
          c.enqueue(content.subarray(0, 3));
          ctl.signal.addEventListener("abort", () => c.error(ctl.signal.reason));
        } }));
      },
      progress(state) { if (during === "download" && state.percent > 0) ctl.abort(); },
      async prepare() {
        staged = true; ctl.abort();
        return { async discard() { discarded = true; } };
      },
      async quit() { quit = true; },
    }));
    assert.deepEqual(result, { phase: "cancelled" });
    assert.equal(staged, during === "staging");
    assert.equal(discarded, staged);
    assert.equal(quit, false);
    assert.deepEqual(await fs.readdir(temp), []);
  }
});

test("only the top-level local settings page may start an update, and navigation cancels it", async t => {
  const handlers = {}, ipcMain = new EventEmitter(), webContents = new EventEmitter();
  ipcMain.handle = (id, fn) => { handlers[id] = fn; };
  const mainFrame = { url: pathToFileURL(rendererFile("settings.html")).href };
  Object.assign(webContents, { isDestroyed: () => false, mainFrame });
  const event = { senderFrame: mainFrame, sender: webContents };
  let requests = 0;
  t.mock.method(globalThis, "fetch", (_url, { signal }) => new Promise((_resolve, reject) => {
    requests++;
    signal.addEventListener("abort", () => reject(signal.reason));
  }));
  const updater = registerAppUpdates({ app: { isPackaged: false }, ipcMain, mainWindow: () => ({ webContents }),
    canUpdate: () => true, requestQuit: () => assert.fail() });
  const check = handlers["settings:check-updates"];
  assert.deepEqual(handlers["settings:update-info"](event), { version, label, installed: false });
  assert.equal(handlers["settings:update-info"]({ ...event, senderFrame: {} }), null);
  assert.equal((await check({ ...event, senderFrame: { ...mainFrame } })).phase, "error");
  assert.equal((await check({ ...event, sender: {} })).phase, "error");
  const original = mainFrame.url;
  for (const url of [pathToFileURL(rendererFile("project.html")).href, "https://example.org/settings.html", "file:///fake/settings.html"]) {
    mainFrame.url = url;
    assert.equal((await check(event)).phase, "error");
  }
  mainFrame.url = original;
  assert.equal(requests, 0);
  for (const op of ["navigate", "cancel", "destroyed", "quit"]) {
    const pending = check(event);
    assert.equal(updater.busy, true);
    assert.equal((await check(event)).reason, "busy");
    if (op === "navigate") webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    if (op === "cancel") ipcMain.emit("settings:cancel-update", event);
    if (op === "destroyed") webContents.emit("destroyed");
    if (op === "quit") await updater.stop();
    assert.deepEqual(await pending, { phase: "cancelled" });
    assert.equal(updater.busy, false);
    assert.equal(webContents.listenerCount("did-start-navigation"), 0);
    assert.equal(webContents.listenerCount("destroyed"), 0);
  }
  assert.equal(requests, 4);
});

test("Advanced shows the running version, announces the result, and translates progress and errors", async t => {
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM(await fs.readFile(rendererFile("settings.html"), "utf8"), { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { window } = dom, { document } = window;
  let language = "en", notify, calls = 0, finish;
  const catalogs = require("../src/i18n/default-translations.json");
  window.YAAM = {
    getUpdateInfo: async () => ({ version, label, installed: false }),
    getI18nSync: () => ({ language, translations: Object.assign({}, ...Object.values(catalogs[language])) }),
    onUpdateProgress: handler => { notify = handler; },
    checkForUpdates: () => { calls++; return new Promise(resolve => { finish = resolve; }); },
    cancelUpdate: () => finish({ phase: "cancelled" }),
  };
  for (const script of ["js/i18n-ui.js", "js/settings.js"]) window.eval(await fs.readFile(rendererFile(script), "utf8"));
  const text = id => document.getElementById(id).textContent;
  const check = document.getElementById("check-updates");
  const cancel = document.getElementById("cancel-update");
  const progress = document.getElementById("update-progress");
  const status = document.getElementById("update-status");
  const reset = document.getElementById("reset-settings");
  const settle = () => new Promise(resolve => setImmediate(resolve));
  window.dispatchEvent(new window.Event("YAAM:language-changed"));
  document.querySelector('[data-section="advanced"]').click();
  await settle();
  assert.equal(text("app-version"), "v. " + label);
  assert.equal(status.textContent, "Running from source. YAAM only checks for updates.");
  assert.equal(check.textContent, "Check for updates");
  assert.equal(status.getAttribute("role"), "status");
  assert.equal(check.parentElement.parentElement.previousElementSibling.querySelector("#app-version")?.id, "app-version");
  assert.equal(check.parentElement.parentElement.nextElementSibling.querySelector("button")?.id, "show-credits");
  assert.equal(calls, 0);
  check.click(); check.click();
  assert.equal(calls, 1);
  assert.ok(check.disabled && reset.disabled);
  finish({ phase: "current" });
  await settle();
  assert.equal(status.textContent, "No updates available.");
  assert.ok(!check.disabled && !reset.disabled);
  language = "it";
  window.dispatchEvent(new window.Event("YAAM:language-changed"));
  assert.equal(status.textContent, "Nessun aggiornamento disponibile.");
  assert.equal(check.textContent, "Cerca aggiornamenti");
  check.click();
  notify({ phase: "downloading", version: "2.3.5", percent: 42 });
  assert.equal(progress.value, 42);
  assert.equal(status.textContent, "Download di YAAM 2.3.5… 42%");
  assert.ok(!cancel.classList.contains("hidden"));
  cancel.click();
  await settle();
  assert.equal(status.textContent, "Aggiornamento annullato.");
  assert.ok(progress.classList.contains("hidden"));
  check.click();
  finish({ phase: "error", reason: "network" });
  await settle();
  assert.match(status.textContent, /connessione/);
  assert.ok(!check.disabled);
});

test("the detached helper must signal readiness before receiving the install command", async t => {
  const { launchHelper } = require("../src/main/update-installer");
  const { setTimeout: delay } = require("node:timers/promises");
  const cwd = await temporary(t);
  const run = script => launchHelper(process.execPath, ["-e", script], { cwd });
  await assert.rejects(run("process.exit(1)"), issue("install"));
  await assert.rejects(run("console.log('unavailable')"), issue("install"));
  await assert.rejects(launchHelper(path.join(cwd, "missing"), [], { cwd }), issue("install"));
  await run(`
    let data = "";
    process.stdin.on("data", chunk => { data += chunk; });
    process.stdin.on("end", () => { require("node:fs").writeFileSync("command", data); });
    process.stdout.write("rea");
    setImmediate(() => console.log("dy"));
  `);
  const read = () => fs.readFile(path.join(cwd, "command"), "utf8").catch(() => "");
  for (let i = 0; i < 100 && !await read(); i++) await delay(20);
  assert.equal(await read(), "install\n");
});

// Exercise the real PowerShell program with inert files. Both OS entry
// points are intercepted, so this test never starts Setup or requests UAC.
const powershell = process.platform === "win32"
  ? path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe")
  : process.env.YAAM_TEST_POWERSHELL;
test("Windows elevates only verified Setup, respects cancellation and restarts the same profile", {
  skip: !powershell,
}, async t => {
  const { spawnSync } = require("node:child_process");
  const { WINDOWS_INSTALL } = require("../src/main/update-installer");
  const folder = path.join(await temporary(t), "Program Files & YAAM's [test]");
  const profile = path.join(folder, "user profile");
  const exe = path.join(folder, "application.fixture");
  const manifest = path.join(folder, "resources/app/package.json");
  await fs.mkdir(path.dirname(manifest), { recursive: true });
  await fs.writeFile(manifest, JSON.stringify({ name: "YAAM", version: "1.10.0", yaamBundledRuntime: true }));
  const harness = String.raw`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
function Get-FileHash { throw 'Unavailable in this session' }
function Get-Process {
  [CmdletBinding()]
  param($Id, $Name)
  if ($Id) {
    $stub = [PSCustomObject]@{}
    $stub | Add-Member ScriptMethod WaitForExit { $env:QA_CASE -ne 'timeout' }
    return $stub
  }
  if ($env:QA_CASE -eq 'busy') { [PSCustomObject]@{Path=$exe} }
}
function Start-Process {
  param($FilePath, [string[]]$ArgumentList, $Verb, [switch]$Wait, [switch]$PassThru, $WorkingDirectory)
  $row = @{ path=$FilePath; flags=$ArgumentList; verb=$Verb; wait=$Wait.IsPresent; pass=$PassThru.IsPresent;
            dir=$WorkingDirectory; failure=$env:YAAM_UPDATE_FAILURE }
  if ($row.failure -and $Error.Count) {
    $row.detail = $Error[0].Exception.Message + ' ' + $Error[0].InvocationInfo.PositionMessage
  }
  if ($Verb -and $env:OS -eq 'Windows_NT') {
    try {
      $writer = [IO.File]::Open($FilePath, 'Open', 'Write', 'ReadWrite')
      $writer.Dispose()
      $row.locked = $false
    } catch { $row.locked = ($_.Exception.GetBaseException().HResult -band 65535) -eq 32 }
  }
  [Console]::WriteLine(($row | ConvertTo-Json -Compress))
  if ($Verb -and $env:QA_CASE -eq 'denied') {
    throw [InvalidOperationException]::new('Fixture', [ComponentModel.Win32Exception]::new(1223))
  }
  if ($PassThru) { return @{ ExitCode=0 } }
}
`;
  for (const [mode, reason] of [["ok", null], ["denied", "cancelled"], ["busy", "busy"],
    ["integrity", "install"], ["timeout", null]]) {
    const dir = await temporary(t), file = path.join(dir, "setup.fixture");
    await fs.writeFile(file, content);
    const result = spawnSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", harness + WINDOWS_INSTALL], {
      // This bounds the entire cold PowerShell process, including module
      // loading and both mocked launches. The helper has its own ready deadline.
      encoding: "utf8", windowsHide: true, input: "install\n", timeout: 30000,
      env: { ...process.env, QA_CASE: mode, YAAM_INSTALL_PID: "1", YAAM_INSTALL_FILE: file, YAAM_INSTALL_EXE: exe,
        YAAM_INSTALL_HASH: mode === "integrity" ? "a".repeat(64) : digest(content),
        YAAM_INSTALL_VERSION: "1.10.0", YAAM_INSTALL_PROFILE: profile },
    });
    assert.equal(result.status, mode === "timeout" ? 1 : 0, mode + ": " + (result.error || result.stderr));
    const [ready, ...rows] = result.stdout.trim().split(/\r?\n/);
    assert.equal(ready, "ready");
    assert.equal(await fs.stat(dir).then(() => true, () => false), false);
    if (mode === "timeout") { assert.deepEqual(rows, []); continue; }
    const calls = rows.map(row => JSON.parse(row));
    if (mode === "ok" || mode === "denied") {
      const setup = calls.shift();
      assert.equal(setup.path, file, mode + ": " + (setup.detail || "expected Setup first"));
      assert.equal(setup.verb, "RunAs");
      if (process.platform === "win32") assert.equal(setup.locked, true);
      assert.ok(setup.wait && setup.pass);
      assert.deepEqual(setup.flags, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/NOCLOSEAPPLICATIONS",
        "/NORESTARTAPPLICATIONS", '/DIR="' + folder + '"']);
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, exe);
    assert.equal(calls[0].dir, folder);
    assert.ok(!calls[0].verb);
    assert.deepEqual(calls[0].flags, ['--user-data-dir="' + profile + '"']);
    assert.equal(calls[0].failure, reason, mode + ": " + (calls[0].detail || "restart status"));
  }
});
