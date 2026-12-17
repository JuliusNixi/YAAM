/* Real YAAM startup, settings IPC, persistence and connector lights, offline.
 * Run: electron tests/connectors.electron.cjs [mixed|valid|none]
 * Uses an independent profile/home, synthetic settings and stubbed providers.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow, dialog, session } = require("electron");
const mode = process.argv[2] || "mixed";
assert.ok(["mixed", "valid", "none"].includes(mode));
const scratch = fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), "YAAM-connectors-"));
const testHome = path.join(scratch, "home");
fs.mkdirSync(testHome);
// All application settings and translation bootstrap writes stay in this home.
os.homedir = () => testHome;
app.setPath("home", testHome);
app.setPath("userData", path.join(scratch, "profile"));
app.setPath("sessionData", path.join(scratch, "session"));
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
process.env.YAAM_NOTIFICATIONS_HELPER = "off";
const providers = require("../src/shared/provider-catalog").ids;
const settings = require("../src/shared/general-settings");
const connectors = require("../src/shared/connectors");
const internet = require("../src/main/internet");
const createMonitor = internet.createInternetMonitor;
internet.createInternetMonitor = options => createMonitor({ ...options,
  net: { isOnline: () => true, fetch: async () => ({ status: 204 }) } });
// Resolve a unique Grok executable with the production finder so a real
// installation on the test host cannot affect removal or reinstallation.
const checkInstallation = connectors.checkCliInstallation;
const fixtureCommand = "yaam-grok-" + path.basename(scratch).toLowerCase();
const fixtureBinary = path.join(testHome, ".local", "bin", fixtureCommand + (process.platform === "win32" ? ".exe" : ""));
fs.mkdirSync(path.dirname(fixtureBinary), { recursive: true });
function installFixture() { fs.writeFileSync(fixtureBinary, "", { mode: 0o755 }); }
if (mode !== "mixed") installFixture();
connectors.checkCliInstallation = async (command, name) => {
  if (command !== "grok") return { ok: true };
  const result = await checkInstallation(fixtureCommand, name);
  if (!result.ok) result.vars.command = command;
  return result;
};
const initial = settings.defaultSettings("en");
initial.connectors = Object.fromEntries(providers.map(id => [id, mode === "none" ? "unknown" : "connected"]));
if (mode === "valid") initial.connectors.qwen = "not connected";
const settingsFile = settings.settingsPaths(testHome).file;
fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
fs.writeFileSync(settingsFile, JSON.stringify(initial));
const disk = () => JSON.parse(fs.readFileSync(settingsFile, "utf8"));
const calls = [], notices = [], rendererErrors = [];
const replies = Object.fromEntries(providers.map(id => [id, { ok: true }]));
if (mode === "mixed") Object.assign(replies, {
  claude: { ok: false, errorKey: 'The "{command}" command was not found. Install the {name} CLI and try again.', vars: { command: "claude", name: "Claude" } },
  qwen: new Error("Synthetic connection failure"),
  antigravity: undefined,
});
let releaseStartup;
const startupGate = new Promise(resolve => { releaseStartup = resolve; });
let starting = true, completedProbes = 0;
let failSave = false;
const save = settings.saveGeneralSettings;
settings.saveGeneralSettings = async (...args) => {
  if (failSave) throw new Error("Synthetic settings write failure");
  return save(...args);
};
for (const [id, method] of Object.entries({ openai: "connectOpenAI", claude: "connectClaude", grok: "connectGrok", qwen: "connectQwen", antigravity: "connectAntigravity" })) {
  connectors[method] = async () => {
    calls.push(id);
    if (starting) await startupGate;
    const result = replies[id];
    completedProbes++;
    if (result instanceof Error) throw result;
    return result;
  };
}
dialog.showMessageBox = async (...args) => {
  const options = args.at(-1);
  notices.push({ ...options, saved: disk().connectors });
  return { response: 0 };
};
// Fail immediately if the test ever reaches a real provider entry point.
const engine = require("../src/main/engine");
for (const name of ["providerStatus", "providerCatalog", "providerUsage"]) {
  engine[name] = () => { throw new Error("Unexpected live provider access: " + name); };
}
let win, finished = false, total = 0;
const page = code => win.webContents.executeJavaScript(code, true);
async function until(check, label) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("Timed out: " + label);
}
function passed(name) { total++; console.log("PASS " + name); }
function finish(error) {
  if (finished) return;
  finished = true;
  clearTimeout(watchdog);
  const report = { mode, ok: !error, passed: total, calls, notices: notices.map(({ type, message }) => ({ type, message })), scratch };
  if (error) report.error = error.stack || String(error);
  fs.writeFileSync(path.join(scratch, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  for (const window of BrowserWindow.getAllWindows()) window.destroy();
  app.exit(error ? 1 : 0);
}
const watchdog = setTimeout(() => finish(new Error("Connector harness timed out")), 45000);

async function lights() {
  return page(`Object.fromEntries([...document.querySelectorAll('.connector-light[data-provider]')].map(el => [el.dataset.provider, {
    status: el.dataset.status, color: getComputedStyle(el).backgroundColor,
    label: el.getAttribute('aria-label'), tip: el.closest('.tooltip').getAttribute('data-tip')
  }]))`);
}
async function clickConnect(id) {
  const before = notices.length;
  await page(`document.querySelector('[data-connect="${id}"]').click()`);
  await until(async () => notices.length > before && await page(`!document.querySelector('[data-connect="${id}"]').disabled`), "Connect " + id);
}
function assertLight(light, status) {
  assert.equal(light.status, status);
  assert.equal(light.color, status === "connected" ? "rgb(34, 197, 94)" : "rgb(239, 68, 68)");
  assert.equal(light.label, status === "connected" ? "Connected" : "Not Connected");
  assert.equal(light.tip, light.label);
}
async function drive() {
  await win.loadFile(path.resolve(__dirname, "../src/renderer/settings.html"));
  await page("document.querySelector('[data-section=\"llm-connectors\"]').click()");
  const expectedCalls = providers.filter(id => initial.connectors[id] === "connected" && !(mode === "mixed" && id === "grok"));
  await until(() => calls.length === expectedCalls.length, "startup probe dispatch");
  assert.deepEqual([...calls].sort(), [...expectedCalls].sort());
  if (mode === "mixed") {
    assertLight((await lights()).grok, "not connected");
    assert.equal(disk().connectors.grok, "not connected");
    passed("missing Grok is red and persisted before other startup login checks finish");
  }
  passed("startup probes login only for connected providers with an installed CLI");
  releaseStartup();
  await until(() => completedProbes === expectedCalls.length, "startup probe completion");
  const expected = { ...initial.connectors };
  if (mode === "mixed") {
    for (const id of ["claude", "grok", "qwen", "antigravity"]) expected[id] = "not connected";
    await until(() => notices.some(row => row.type === "warning"), "startup warning");
    const warning = notices.find(row => row.type === "warning");
    assert.match(warning.message, /Some providers are no longer connected/);
    for (const name of ["Claude", "Grok", "Qwen", "Google Antigravity"]) assert.ok(warning.detail.includes(name));
    assert.deepEqual(warning.saved, expected, "state persisted before warning");
  }
  await until(async () => JSON.stringify((await page("YAAM.getSettingsSync()")).connectors) === JSON.stringify(expected), "startup settings");
  assert.deepEqual(disk().connectors, expected);
  if (mode !== "mixed") assert.equal(notices.length, 0, "no warning without a failure");
  const startupLights = await lights();
  for (const id of providers) {
    if (expected[id] !== "unknown") assertLight(startupLights[id], expected[id]);
  }
  passed("startup persists results, warns on failures and refreshes settings lights");
  starting = false;

  if (mode === "valid") {
    await page(`document.querySelector('[data-section="general"]').click()`);
    fs.unlinkSync(fixtureBinary);
    await page(`document.querySelector('[data-section="llm-connectors"]').click()`);
    await until(async () => (await lights()).grok.status === "not connected", "uninstalled Grok");
    assert.equal(disk().connectors.grok, "not connected");
    const warning = notices.at(-1);
    assert.match(warning.detail, /"grok" command was not found/);
    assert.equal(warning.saved.openai, "connected");
    installFixture();
    await page("YAAM.getSettings({ checkInstallations: true })");
    assertLight((await lights()).grok, "not connected");
    passed("opening Connectors after uninstall disconnects Grok until a new explicit connection");
    await clickConnect("grok");
    assertLight((await lights()).grok, "connected");
    fs.unlinkSync(fixtureBinary);
    await page("window.dispatchEvent(new Event('focus'))");
    await until(async () => (await lights()).grok.status === "not connected", "focus after uninstall");
    assert.equal(disk().connectors.grok, "not connected");
    installFixture();
    passed("returning to the open Connectors panel detects removal after a successful reconnection");
  } else if (mode === "mixed") installFixture();

  for (const id of providers) {
    replies[id] = { ok: true };
    await clickConnect(id);
    assertLight((await lights())[id], "connected");
    assert.equal(disk().connectors[id], "connected");
    assert.equal(notices.at(-1).type, "info");
    assert.equal(notices.at(-1).saved[id], "connected", "success dialog follows persistence");
    passed(id + ": Connect persists success and turns the light green");
    replies[id] = new Error("Synthetic CLI error for " + id);
    await clickConnect(id);
    assertLight((await lights())[id], "not connected");
    assert.equal(disk().connectors[id], "not connected");
    assert.equal(notices.at(-1).type, "error");
    assert.match(notices.at(-1).detail, /Synthetic CLI error/);
    passed(id + ": a thrown probe disconnects, persists, warns and turns the light red");
  }
  replies.openai = { ok: "true" };
  await clickConnect("openai");
  assertLight((await lights()).openai, "not connected");
  passed("a malformed success cannot connect");
  failSave = true;
  replies.openai = { ok: true };
  await clickConnect("openai");
  assertLight((await lights()).openai, "not connected");
  assert.match(notices.at(-1).detail, /settings write failure/);
  assert.equal(notices.at(-1).type, "error");
  failSave = false;
  passed("a failed save reports an error instead of claiming connection success");
  assert.deepEqual(rendererErrors, []);
  assert.deepEqual(disk().recentProjects, []);
  assert.equal(settings.settingsPaths().file, settingsFile);
  passed("isolated application settings and renderer stay healthy");
  finish();
}

app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_request, done) => done({ cancel: true }));
});
app.on("browser-window-created", (_event, window) => {
  if (win) return;
  win = window;
  win.hide();
  win.webContents.on("render-process-gone", (_event, detail) => finish(new Error(JSON.stringify(detail))));
  win.webContents.on("console-message", details => {
    if (details.level === "error") rendererErrors.push(details.message);
  });
  win.webContents.once("did-finish-load", () => drive().catch(finish));
});
require("../src/main/main");
