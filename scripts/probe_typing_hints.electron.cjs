/* Opt-in paid test. Run with electron scripts/probe_typing_hints.electron.cjs
 * <claude|openai|antigravity|qwen> [report.json] [report|booking|editing|handoff] [model] [effort].
 * Isolated Electron profile and YAAM project. Only ancillary UI services are
 * stubbed. The real chat pane, IPC, engine, provider CLI and Tab path are used.
 */
const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { spawn, execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { registerTypingHintsIpc } = require("../src/main/typing-hints");
const { createChatRunner } = require("../src/main/chat-run");
const { listProviderModels } = require("../src/shared/connectors");
const { renderContent, stopContentRenderer } = require("../src/main/content-renderer");
const { suites, score, summarize } = require("./typing-hints-fixtures.cjs");
const [provider, destination, suiteId = "report", preferred, effort] = process.argv.slice(2);
const models = { claude: "sonnet", openai: "gpt-6-luna", antigravity: "gemini-4-hydrogen-low", qwen: "deepseek-v4-pro" };
if (!Object.hasOwn(models, provider) || !Object.hasOwn(suites, suiteId))
  throw new Error("Specify a supported provider and test suite explicitly.");
const config = { enabled: true, provider, model: preferred || models[provider],
  effort: effort || (provider === "qwen" ? "max" : "low"), timeoutMinutes: suiteId === "editing" ? 0.5 : 120 };
const scratch = fs.mkdtempSync(path.join(process.env.YAAM_TEST_TMPDIR || os.tmpdir(), "YAAM-writing-" + provider + "-"));
const output = destination || path.join(scratch, "results.json");
app.setPath("userData", path.join(scratch, "profile"));
app.setPath("sessionData", path.join(scratch, "session"));
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
// Wait for managed shutdown and the final report even on platforms that
// otherwise quit as soon as the hidden probe window closes.
app.on("window-all-closed", () => {});
const renderer = path.resolve(__dirname, "../src/renderer");
const project = path.join(scratch, "project");
const id = "chat-probe-" + suiteId;
const chatDir = path.join(project, "YAAM-data", "chats", id);
const suite = suites[suiteId];
const chat = { id, title: "Verifica", provider: "openai", model: "gpt-5.4", effort: "medium",
  messages: structuredClone(suite.messages), tasks: suite.tasks };
for (const name of ["tmp", "media", "output"]) fs.mkdirSync(path.join(chatDir, name), { recursive: true });
if (suite.attachment) {
  const file = path.join(project, suite.attachment);
  fs.writeFileSync(file, "# Riunione\n\nVerbale di prova.\n");
  chat.messages[0].attachments = [{ name: suite.attachment, path: file }];
}
const chatFile = path.join(chatDir, id + ".json");
fs.writeFileSync(chatFile, JSON.stringify(chat));
const settings = { theme: "light", typingHints: config, connectors: { openai: "connected", [provider]: "connected" } };
const report = { config, suiteId, startedAt: new Date().toISOString(), cases: [], engines: [] };
const children = [], owned = new Set();
let win, ipc;
const page = script => win.webContents.executeJavaScript(script, true);
const save = () => fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
async function until(fn, ms = 150000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await delay(50); }
  throw new Error("Probe timed out");
}
function capturePids() {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
    .trim().split("\n").map(line => line.trim().split(/\s+/).map(Number));
  for (const child of children) if (child.pid && child.exitCode == null && !child.signalCode) owned.add(child.pid);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const [pid, parent] of rows) if (owned.has(parent) && !owned.has(pid)) { owned.add(pid); expanded = true; }
  }
  return rows.filter(([pid]) => owned.has(pid)).map(([pid]) => pid);
}
function makeRunner() {
  const runner = createChatRunner({ spawn(bin, args, options) {
    assert.equal(options.cwd, project);
    const child = spawn(bin, args, options);
    children.push(child);
    report.engines.push(child.pid);
    return child;
  } });
  const run = runner.runChat;
  runner.runChat = async (payload, callback) => {
    assert.equal(payload.conversationId, id);
    assert.equal(payload.provider, config.provider);
    assert.equal(payload.model, config.model);
    assert.equal(payload.effort, config.effort === "default" ? "" : config.effort);
    const result = await run(payload, callback);
    if (!result.ok) {
      report.failure = String(result.detail || result.errorKey || result.stderr || "Native CLI unavailable").slice(0, 500);
      console.error(report.failure);
    }
    return result;
  };
  return runner;
}

// This function runs in the isolated renderer, without access to the targets.
function installProbe(settings) {
  const api = window.YAAMRenderingFixture;
  const state = window.probeState = { starts: [], requests: [], responses: [], updates: [] };
  let enabled = false;
  window.enableHints = () => { enabled = true; };
  Object.assign(YAAM, {
    getSettingsSync: () => ({ ...settings, typingHints: { ...settings.typingHints, enabled } }),
    renderContent: api.renderContent,
    startTypingHints: async payload => {
      const row = { id: payload.conversationId, time: Date.now() };
      state.starts.push(row);
      row.result = await api.start(payload);
      return row.result;
    },
    requestTypingHint: async payload => {
      const row = { draft: payload.draft, caret: payload.caret, time: Date.now(), bytes: JSON.stringify(payload).length };
      state.requests.push(row);
      const result = await api.request(payload);
      state.responses.push({ time: Date.now(), result });
      return result;
    },
    stopTypingHints: api.stop,
    touchTypingHints: payload => { state.lastTyped = Date.now(); return api.activity(payload); },
    onTypingHint: fn => api.subscribe(update => {
      state.updates.push({ time: Date.now(), ...update });
      fn(update);
    }),
  });
  window.typePrefix = async (text, right) => {
    const input = document.getElementById("chat-input"), layer = document.getElementById("chat-typing-hints");
    input.focus();
    input.value = right;
    input.setSelectionRange(0, 0);
    state.visible = null;
    const observer = new MutationObserver(() => {
      if (!layer.hidden && input.value === text + right && !state.visible) state.visible = Date.now();
    });
    state.observer?.disconnect();
    state.observer = observer;
    observer.observe(layer, { attributes: true, childList: true, subtree: true });
    let lastInput;
    const markInput = () => { lastInput = Date.now(); };
    input.addEventListener("input", markInput, true);
    for (const char of text) {
      if (!document.execCommand(char === "\n" ? "insertLineBreak" : "insertText", false, char)) throw new Error("Keystroke failed");
      await new Promise(resolve => setTimeout(resolve, 12));
    }
    input.removeEventListener("input", markInput, true);
    if (input.value !== text + right) throw new Error("Unexpected draft " + input.value);
    return lastInput;
  };
  window.readHint = () => {
    const input = document.getElementById("chat-input"), layer = document.getElementById("chat-typing-hints");
    const steps = [], beforeTab = input.value, shown = !layer.hidden, visible = state.visible;
    const segments = [...layer.querySelectorAll(".chat-typing-hint-insert,.chat-typing-hint-remove,.chat-typing-hint-text")]
      .filter(el => el.textContent).map(el => ({ kind: el.className, text: el.textContent,
        color: getComputedStyle(el).color, decoration: getComputedStyle(el).textDecorationLine }));
    for (let k = 0; k < 6 && !layer.hidden; ++k) {
      const caret = input.selectionStart, event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
      input.dispatchEvent(event);
      if (!event.defaultPrevented) throw new Error("Displayed edit could not be accepted");
      steps.push({ value: input.value, caretBefore: caret, caretAfter: input.selectionStart });
    }
    return { beforeTab, shown, segments, steps, value: input.value, visible, request: state.requests.at(-1),
      response: state.responses.at(-1), sent: fixture.data.calls.length, errors: fixture.data.errors };
  };
}
async function main() {
  await app.whenReady();
  console.log("Probe results", output);
  const fixture = path.join(scratch, "fixture.html"), preload = path.join(scratch, "preload.cjs");
  const base = fs.readFileSync(path.resolve(__dirname, "../tests/chat-ui.electron.cjs"), "utf8");
  const mocks = base.slice(base.indexOf("function mocks() {"), base.indexOf("\nfunction page(script)"));
  const html = fs.readFileSync(path.join(renderer, "project.html"), "utf8")
    .replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, "")
    .replace("<head>", () => `<head><base href="${pathToFileURL(renderer + path.sep).href}"><script>${mocks};mocks();(${installProbe})(${JSON.stringify(settings).replaceAll("<", "\\u003c")});</script>`);
  fs.writeFileSync(fixture, html);
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require("electron");
    contextBridge.exposeInMainWorld("YAAMRenderingFixture",{
      renderContent: p => ipcRenderer.invoke("probe:async", p),
      renderContentSync: p => ipcRenderer.sendSync("probe:sync", p),
      start: p => ipcRenderer.invoke("typing-hints:start", p),
      request: p => ipcRenderer.invoke("typing-hints:request", p),
      stop: p => ipcRenderer.invoke("typing-hints:stop", p),
      activity: p => ipcRenderer.invoke("typing-hints:activity", p),
      subscribe: fn => {const listener = (_e,v) => fn(v); ipcRenderer.on("typing-hints:update", listener);
        return () => ipcRenderer.removeListener("typing-hints:update", listener);}
    });`);
  ipcMain.on("probe:sync", async (event, payload) => { event.returnValue = await renderContent(payload); });
  ipcMain.handle("probe:async", (_event, payload) => renderContent(payload));
  ipc = registerTypingHintsIpc({ ipcMain, projectPage: fixture, getProjectRoot: () => project,
    getSettings: () => settings, listProviderModels, createRunner: makeRunner });
  win = new BrowserWindow({ show: false, width: 1120, height: 780,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    (_details, respond) => respond({ cancel: true }));
  await win.loadFile(fixture);
  await page(`(async () => {
    document.getElementById("workflow-view").classList.add("hidden");
    for (const id of ["chat-view","chat-history","chat-history-divider"]) document.getElementById(id).classList.remove("hidden");
    fixture.data.chats["${id}"] = ${JSON.stringify(chat)};
    YAAMChat.show();
    const row = '[data-chat-id="${id}"] .chat-history-open';
    await fixture.until(() => document.querySelector(row));
    enableHints();
    fixture.click(row);
    await fixture.until(() => YAAMChat.active().chat.id === "${id}" && !document.getElementById("chat-model").disabled);
    document.getElementById("chat-input").focus();
  })()`);
  await until(() => page("Boolean(probeState.starts.at(-1)?.result)"));
  const starts = await page("probeState.starts");
  assert.equal(starts.length, 1, JSON.stringify(starts));
  assert.equal(starts[0].result.ok, true, "native setup");
  report.setupMs = Date.now() - starts[0].time;
  report.setupPids = capturePids();
  assert.ok(report.setupPids.length >= 2, "engine and native CLI running before first input");
  console.log(provider, "READY", report.setupMs, "ms");
  for (const [name, left, expected, right = ""] of suite.cases) {
    const draft = left + right;
    const index = report.cases.length;
    const start = await page(`typePrefix(${JSON.stringify(left)},${JSON.stringify(right)})`);
    await until(() => page(`probeState.responses.length > ${index}`), 180000);
    const { request, response, visible, sent, errors, ...state } = await page("readHint()");
    assert.equal(response.result.ok, true, "prediction failed");
    assert.equal(sent, 0);
    assert.deepEqual(errors, []);
    assert.equal(request.draft, draft);
    assert.equal(request.caret, left.length);
    assert.equal(state.beforeTab, draft);
    assert.equal(state.shown, state.steps.length > 0);
    const row = { name, draft, caret: request.caret, requestChars: request.bytes, expected,
      historyRecall: Boolean(suite.historyRecall?.includes(name)), ...state, ...score(draft, expected, state.steps),
      pauseMs: request.time - start, visibleMs: visible ? visible - request.time : null,
      elapsedMs: response.time - request.time, answer: response.result.text };
    report.cases.push(row);
    report.summary = summarize(report.cases);
    save();
    console.log(provider, name, row.before, "=>", row.after, JSON.stringify(row.value), row.elapsedMs + "ms");
    assert.ok(row.pauseMs >= 3950, "prediction too early");
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(chatFile)), chat);
  const alive = capturePids();
  report.sameNativeSession = children.length === 1 && report.setupPids.filter(pid => alive.includes(pid)).length >= 2;
  assert.ok(report.sameNativeSession);
  if (suiteId === "editing") {
    const timeoutMs = config.timeoutMinutes * 60000;
    await until(() => page("probeState.updates.some(x => x.sessionEnded)"), timeoutMs + 5000);
    report.idleMs = await page("probeState.updates.find(x => x.sessionEnded).time - probeState.lastTyped");
    assert.ok(report.idleMs >= timeoutMs - 20 && report.idleMs < timeoutMs + 1500);
    await until(() => capturePids().length === 0, 10000);
    report.idleStoppedAll = true;
  }
  console.log(JSON.stringify(report.summary));
}

async function close() {
  capturePids();
  if (win && !win.isDestroyed()) win.destroy();
  await ipc?.stopAll();
  await stopContentRenderer();
  const alive = () => [...owned].filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
  try { await until(() => !alive().length, 10000); }
  finally { report.survivingPids = alive(); }
  assert.deepEqual(report.survivingPids, []);
}

(async () => {
  let exit = 1;
  try {
    await main();
    const s = report.summary;
    exit = !s.worse && s.unchangedControls === s.controls && s.closer === s.intendedChanges &&
      report.cases.every(row => row.everyTabHelps) ? 0 : 2;
  } catch (error) {
    report.error = error.stack;
    console.error(error);
  } finally {
    try { await close(); } catch (error) { report.cleanupError = error.stack; console.error(error); exit = 1; }
    report.finishedAt = new Date().toISOString();
    save();
    app.exit(exit);
  }
})();
