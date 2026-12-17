/* Real main, preload, chat and settings. Only the network and native CLI
 * boundaries are simulated. No live credentials, providers or projects. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow, dialog, session } = require("electron");
const scratch = fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), "YAAM-internet-"));
const home = path.join(scratch, "home"), project = path.join(scratch, "project");
fs.mkdirSync(home);
os.homedir = () => home;
process.env.HOME = home;
process.env.YAAM_NOTIFICATIONS_HELPER = "off";
app.setPath("home", home);
app.setPath("userData", path.join(scratch, "profile"));
app.setPath("sessionData", path.join(scratch, "session"));
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");

const providers = require("../src/shared/provider-catalog");
const settings = require("../src/shared/general-settings");
const connectors = require("../src/shared/connectors");
const network = require("../src/main/internet");
const { PRELOAD, rendererFile } = require("../src/main/paths");
const engine = require("../src/main/engine");
const runner = require("../src/main/chat-run");
const initial = settings.defaultSettings("it");
initial.connectors = Object.fromEntries(providers.ids.map(id => [id, "connected"]));
const file = settings.settingsPaths(home).file;
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(initial));
const disk = () => JSON.parse(fs.readFileSync(file, "utf8")).connectors;
require("../src/main/engine-service").callSync("project.create", { root: project, version: require("../package.json").version });

let link = false, reachable = false, monitor;
const checks = [], notices = [], probes = [], catalogs = [], runs = [], unexpected = [];
const createMonitor = network.createInternetMonitor;
network.createInternetMonitor = options => monitor = createMonitor({ ...options, net: {
  isOnline: () => link,
  fetch: async url => {
    checks.push(url);
    if (!reachable) throw Error("offline fixture");
    return { status: 204 };
  },
} });
const loginError = { ok: false, errorKey: '{name} is installed but you are not logged in. Run "{hint}" in a terminal and try again.',
  vars: { name: "Google Antigravity", hint: "agy" } };
const logins = {}, models = {}, missing = {};
connectors.checkCliInstallation = async command => missing[command] || { ok: true };
const usage = connectors.listProviderUsage;
connectors.listProviderUsage = (saved, query) => {
  if (query?.snapshot) return usage(saved, query);
  unexpected.push("usage started a CLI");
  return { ok: true, providers: [] };
};
for (const [id, method] of Object.entries({ openai: "connectOpenAI", claude: "connectClaude", antigravity: "connectAntigravity",
  qwen: "connectQwen", grok: "connectGrok" })) {
  connectors[method] = async () => { probes.push(id); return logins[id] || { ok: true }; };
}
engine.providerCatalog = async id => {
  catalogs.push(id);
  return models[id] || { ok: true, defaultModel: id + "-one", models: [{ id: id + "-one", efforts: ["low", "high"] }] };
};
runner.runChat = async payload => {
  runs.push(payload.provider);
  return { ok: false, errorKey: "Execution failed.", detail: "CLI login diagnostic", stderr: "sign in again" };
};
for (const method of ["followupChat", "controlSubagent"]) runner[method] = async () => { unexpected.push(method); return { ok: false }; };
dialog.showMessageBox = async (...args) => { notices.push(args.at(-1)); return { response: 0 }; };

let win, preferences, done = false;
const page = code => win.webContents.executeJavaScript(code, true);
const config = code => preferences.webContents.executeJavaScript(code, true);
const field = id => 'document.getElementById(' + JSON.stringify("chat-" + id) + ')';
const has = id => 'document.querySelector(\'.chat-provider-option[data-provider="' + id + '"]\')';
const light = id => config('document.querySelector(\'.connector-light[data-provider="' + id + '"]\').dataset.status');
const online = () => page('!YAAM.isOffline() && !document.getElementById("chat-input").disabled && document.getElementById("chat-offline").hidden');
async function until(check, label) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error("Timed out: " + label);
}
function finish(error) {
  if (done) return;
  done = true;
  clearTimeout(watchdog);
  monitor?.stop();
  if (error) console.error(error, { probes, catalogs, notices, unexpected });
  for (const window of BrowserWindow.getAllWindows()) window.destroy();
  app.exit(error ? 1 : 0);
}
const watchdog = setTimeout(() => finish(Error("Internet harness deadline")), 60000);

async function drive() {
  await page('document.getElementById("nav-chat").click()');
  await until(() => page('Boolean(YAAMChat.active() && document.getElementById("chat-input")?.disabled)'), "offline chat");
  preferences = new BrowserWindow({ show: false, webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false } });
  await preferences.loadFile(rendererFile("settings.html"));
  await config('document.querySelector(\'[data-section="llm-connectors"]\').click()');
  const warning = await page(`(() => {
    const alert = document.getElementById('chat-offline'), box = document.querySelector('.chat-composer-box');
    const a = alert.getBoundingClientRect(), b = box.getBoundingClientRect();
    return { text: alert.textContent.trim(), role: alert.role, visible: a.height > 0 && a.bottom <= b.top &&
      Math.abs(a.left-b.left)<1 && Math.abs(a.right-b.right)<1, oldPanel: !!document.querySelector('#chat-catalog-error') };
  })()`);
  assert.deepEqual(warning, { text: "Nessuna connessione Internet.", role: "alert", visible: true, oldPanel: false });
  assert.deepEqual(catalogs, []);
  assert.deepEqual(probes, []);
  assert.deepEqual(notices, []);
  assert.deepEqual(disk(), initial.connectors);
  console.log("PASS offline startup preserves all connectors and displays the localized alert above the composer");

  const blocked = await page(`(async () => {
    const payload = { provider:'openai', requestId:'offline', conversationId:'fixture' };
    return await Promise.all([YAAM.runChat(payload), YAAM.followupChat(payload),
      YAAM.controlSubagent({ ...payload, agentId:'child', action:'message', content:'offline' })]);
  })()`);
  assert.ok(blocked.every(item => !item.ok && item.errorKey === "No Internet connection."));
  assert.deepEqual(runs, []);
  const report = await page('YAAM.getUsage({provider:"openai",force:true})');
  assert.deepEqual(report.providers.map(item => [item.id, item.offline]), [["openai", true]]);
  const refused = await config('YAAM.connectProvider("antigravity")');
  assert.equal(refused.status, "connected");
  assert.equal(notices.pop().message, "Nessuna connessione Internet.");
  assert.deepEqual(probes, []);
  console.log("PASS offline IPC guards reject starts, steering and child messages without changing a green light");

  link = true;
  await page('window.dispatchEvent(new Event("online"))');
  await until(() => checks.length >= 2, "both reachability checks");
  assert.equal(await online(), false);
  reachable = true;
  await until(online, "recovery without a second online event");
  await until(() => page(`${field("model")}.value === 'openai-one'`), "automatic catalog");
  assert.deepEqual(probes.slice().sort(), providers.ids.slice().sort());
  assert.deepEqual(notices, []);
  console.log("PASS a link without Internet stays blocked and recovers automatically once routing works");

  await page(`${field("input")}.value = 'Bozza da conservare'; ${field("input")}.dispatchEvent(new Event("input", {bubbles:true}));`);
  await until(() => page(`!${field("send")}.disabled`), "send enabled");
  await page(`${field("provider-button")}.click()`);
  for (const id of providers.ids) {
    await page(`${has(id)}.click()`);
    await until(() => page(`${field("model")}.value === '${id}-one'`), id + " ready");
    link = reachable = false;
    await page('window.dispatchEvent(new Event("offline"))');
    await until(() => config("YAAM.isOffline()"), "settings received loss");
    const result = await page(`(() => {
      const input = document.getElementById('chat-input');
      input.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true,cancelable:true}));
      document.getElementById('chat-send').click();
      return input.disabled && document.getElementById('chat-send').disabled &&
        document.getElementById('chat-schedule-button').disabled && !document.getElementById('chat-offline').hidden &&
        input.value === 'Bozza da conservare' && document.querySelectorAll('.chat-provider-option').length === 5;
    })()`);
    assert.ok(result, id);
    assert.deepEqual(disk(), initial.connectors);
    assert.equal(await light(id), "connected");
    link = reachable = true;
    await page('window.dispatchEvent(new Event("online"))');
    await until(online, id + " restored");
    assert.ok(await page(`!${field("send")}.disabled && ${field("model")}.value === '${id}-one'`));
  }
  assert.deepEqual(runs, []);
  assert.deepEqual(notices, []);
  assert.equal(probes.length, providers.ids.length, "ordinary Wi-Fi changes must not restart all CLIs");
  console.log("PASS offline/online for every provider preserves selection and draft, blocking Enter, click and scheduling");

  link = false;
  const noEvent = await page('YAAM.runChat({provider:"qwen",conversationId:"fixture",requestId:"early"})');
  assert.equal(noEvent.errorKey, "No Internet connection.");
  await until(() => page(`${field("input")}.disabled`), "link lost before Chromium event");
  assert.deepEqual(runs, []);
  link = true;
  await monitor.check();
  await until(online, "recovery after missing offline event");
  console.log("PASS a user send racing the browser's offline event never reaches a CLI");

  let finishLogin;
  const checked = probes.length;
  logins.qwen = new Promise(resolve => { finishLogin = resolve; });
  const reconnect = config('YAAM.connectProvider("qwen")');
  await until(() => probes.length > checked, "login in progress");
  link = false;
  await page('window.dispatchEvent(new Event("offline"))');
  await until(() => monitor.offline, "network lost during login");
  link = true;
  await monitor.check();
  await until(online, "network restored before login result");
  delete logins.qwen;
  finishLogin(loginError);
  assert.equal((await reconnect).status, "connected");
  assert.deepEqual(disk(), initial.connectors);
  assert.deepEqual(notices, []);
  console.log("PASS a manual connection interrupted by a Wi-Fi change ignores stale login diagnostics");

  reachable = false;
  models.antigravity = loginError;
  await page(`${has("antigravity")}.click()`);
  await until(() => page("YAAM.isOffline()"), "false Antigravity logout");
  assert.equal(await light("antigravity"), "connected");
  assert.deepEqual(disk(), initial.connectors);
  assert.deepEqual(notices, []);
  delete models.antigravity;
  reachable = true;
  await monitor.check();
  await until(() => page(`!${field("send")}.disabled && ${field("model")}.value === 'antigravity-one'`), "Antigravity restored");
  console.log("PASS a misleading agy login error on an unreachable network does not disconnect Antigravity");

  let release;
  const earlier = catalogs.length;
  models.antigravity = new Promise(resolve => { release = resolve; });
  const delayed = page('YAAM.listProviderModels("antigravity")');
  await until(() => catalogs.length > earlier, "catalog in flight");
  link = false;
  await page('window.dispatchEvent(new Event("offline"))');
  await until(() => monitor.offline, "network lost during catalog");
  link = true;
  delete models.antigravity;
  await monitor.check();
  await until(online, "network restored before catalog");
  release(loginError);
  assert.equal((await delayed).offline, true);
  assert.deepEqual(disk(), initial.connectors);
  assert.deepEqual(notices, []);
  console.log("PASS a stale negative catalog from the previous network cannot invalidate a recovered account");

  reachable = false;
  const failed = await page('YAAM.runChat({provider:"openai",conversationId:"fixture",requestId:"routing-lost"})');
  assert.equal(failed.offline, true);
  assert.equal(failed.errorKey, "No Internet connection.");
  assert.equal(failed.detail + failed.stderr, "");
  assert.ok(await page(`YAAM.isOffline() && ${field("input")}.disabled && !${field("offline")}.hidden`));
  assert.deepEqual(disk(), initial.connectors);
  assert.deepEqual(notices, []);
  reachable = true;
  await monitor.check();
  await until(online, "network restored after failure");
  console.log("PASS a run detects lost routing even when local CLI authentication would have succeeded");

  models.antigravity = loginError;
  await page('Promise.all([YAAM.listProviderModels("antigravity"), YAAM.listProviderModels("antigravity")])');
  await until(async () => await light("antigravity") === "not connected" && await page(`!${has("antigravity")}`), "real logout");
  assert.equal(notices.length, 1);
  assert.match(notices[0].message, /Google Antigravity/);
  assert.match(notices[0].detail, /agy/);
  assert.deepEqual(disk(), { ...initial.connectors, antigravity: "not connected" });
  assert.equal(await config(`getComputedStyle(document.querySelector('.connector-light[data-provider="antigravity"]')).backgroundColor`), "rgb(239, 68, 68)");
  assert.ok(await page(`${field("send")}.disabled && ${field("input")}.value === 'Bozza da conservare' &&
    !${field("model")}.value && !document.querySelector('.chat-provider-option.is-current') &&
    document.querySelectorAll('.chat-provider-option').length === 4 && !document.querySelector('#chat-catalog-error')`));
  const draft = await page(`(async () => {
    const input = document.getElementById("chat-input");
    input.value += "!"; input.dispatchEvent(new Event("input", { bubbles:true }));
    await YAAMChat.flushPendingState();
    const saved = await YAAM.loadChat(YAAMChat.active().id);
    return saved.chat?.composerState?.draft;
  })()`);
  assert.equal(draft.text, "Bozza da conservare!");
  assert.equal(draft.provider, "antigravity");
  assert.equal(draft.model, "antigravity-one");
  delete models.antigravity;
  await config('YAAM.connectProvider("antigravity")');
  await until(() => page(`!${field("send")}.disabled && ${field("model")}.value === 'antigravity-one'`), "explicit reconnect");
  assert.deepEqual(disk(), initial.connectors);
  console.log("PASS genuine logout warns once, persists red, removes the option in place and supports manual reconnection");

  const before = probes.length;
  await page('YAAM.runChat({provider:"claude",conversationId:"fixture",requestId:"ordinary-failure"})');
  await until(() => probes.length > before, "native recheck");
  assert.deepEqual(disk(), initial.connectors);
  logins.claude = { ok:false, errorKey:'The "{command}" command was not found. Install the {name} CLI and try again.',
    vars:{ command:"claude", name:"Claude" } };
  await page('YAAM.runChat({provider:"claude",conversationId:"fixture",requestId:"removed-cli"})');
  await until(async () => await light("claude") === "not connected" && await page(`!${has("claude")}`), "CLI removal after send");
  assert.deepEqual(disk(), { ...initial.connectors, claude: "not connected" });
  assert.equal((await page('YAAM.runChat({provider:"claude"})')).errorKey, "That provider is not connected.");
  assert.deepEqual(runs, ["openai", "claude", "claude"]);
  console.log("PASS ordinary run failure keeps valid credentials, a missing CLI disconnects only the affected provider");

  missing.grok = { ok:false, errorKey:'The "{command}" command was not found. Install the {name} CLI and try again.',
    vars:{ command:"grok", name:"Grok" } };
  await page(`if (${field("provider-button")}.ariaExpanded === "true") ${field("provider-button")}.click();
    ${field("provider-button")}.click()`);
  await until(async () => await light("grok") === "not connected" && await page(`!${has("grok")}`), "selector detects missing CLI");
  assert.deepEqual(disk(), { ...initial.connectors, claude: "not connected", grok: "not connected" });
  assert.equal(notices.filter(item => item.type === "warning").length, 3);
  assert.equal(notices.filter(item => item.type === "info").length, 1);
  assert.deepEqual(unexpected, []);
  console.log("PASS opening the selector checks for recently removed CLIs and updates other windows");

  for (const [id, catalog] of [["openai", "not a catalog"], ["qwen", [null]]]) {
    models[id] = { ok: true, models: catalog, detail: "private diagnostic" };
    const invalid = await page(`YAAM.listProviderModels("${id}")`);
    assert.equal(invalid.disconnected, true);
    await until(async () => await light(id) === "not connected" && await page(`!${has(id)}`), "invalid catalog");
    assert.doesNotMatch(JSON.stringify([invalid, notices]), /private diagnostic/);
  }
  assert.equal(notices.filter(item => item.type === "warning").length, 5);
  assert.deepEqual(unexpected, []);
  console.log("PASS a malformed catalog is rejected without leaking its private diagnostics into the UI");
  finish();
}

app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest(
  { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
  (request, reply) => { unexpected.push(request.url); reply({ cancel: true }); }));
app.on("browser-window-created", (_event, window) => {
  window.hide();
  window.webContents.setBackgroundThrottling(false);
  window.webContents.on("render-process-gone", (_event, detail) => finish(Error(JSON.stringify(detail))));
  window.webContents.on("console-message", details => { if (details.level === "error") unexpected.push(details.message); });
  if (win) return;
  win = window;
  win.webContents.on("did-finish-load", () => {
    const url = win.webContents.getURL();
    if (url.endsWith("/index.html")) page(`YAAM.openRecentProject(${JSON.stringify(project)}).then(result => {
      if (!result.ok) throw Error("Isolated project did not open"); location.href = "project.html";
    })`).catch(finish);
    else if (url.endsWith("/project.html")) drive().catch(finish);
  });
});
require("../src/main/main");
