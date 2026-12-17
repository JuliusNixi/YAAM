/* Dedicated Electron instance: typing must stay responsive while translation IPC is slow. */
const { app, BrowserWindow, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { renderContent, stopContentRenderer } = require("../src/main/content-renderer");

const root = process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir();
fs.mkdirSync(root, { recursive: true });
const scratch = fs.mkdtempSync(path.join(root, "YAAM-typing-latency-"));
app.setPath("userData", path.join(scratch, "profile"));
app.setPath("sessionData", path.join(scratch, "session"));
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
const rendererRoot = path.resolve(__dirname, "../src/renderer");
const base = fs.readFileSync(path.join(__dirname, "chat-ui.electron.cjs"), "utf8");
const mocks = base.slice(base.indexOf("function mocks() {"), base.indexOf("\nfunction page(script)"));
const failures = [];
let win;
const page = (script) => win.webContents.executeJavaScript(script, true);

function busyI18n(delayMs) {
  let calls = 0;
  ipcMain.on("i18n:get-sync", (event) => {
    calls += 1;
    const end = Date.now() + delayMs;
    while (Date.now() < end) {}
    event.returnValue = { language: "it", languages: [], translations: { Send: "Invia" } };
  });
  return () => calls;
}

async function test(name, run) {
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}

async function main() {
  await app.whenReady();
  const calls = busyI18n(12);
  // The cache window uses the production preload, which also asks whether
  // YAAM is offline. Keep the fixture local and independent of the network.
  ipcMain.handle("internet:status", () => false);
  const preload = path.join(scratch, "rendering.cjs");
  fs.writeFileSync(preload, "const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('YAAMRenderingFixture',{renderContentSync:payload=>ipcRenderer.sendSync('typing:render',payload),renderContent:payload=>ipcRenderer.invoke('typing:render-async',payload)});");
  ipcMain.on("typing:render", async (event, payload) => { event.returnValue = await renderContent(payload); });
  ipcMain.handle("typing:render-async", (_event, payload) => renderContent(payload));
  // A sleeping display can throttle the hidden window even before the
  // first keystroke. Exercise the same assertions on an offscreen surface
  // when measuring without a display clock.
  const offscreen = process.env.YAAM_LATENCY_OFFSCREEN === "1";
  win = new BrowserWindow({
    show: false, width: 1120, height: 780,
    webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, offscreen },
  });
  if (offscreen) win.webContents.setFrameRate(60);
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_detail, callback) => callback({ cancel: true }));
  let html = fs.readFileSync(path.join(rendererRoot, "project.html"), "utf8").replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, "");
  html = html.replace("<head>", `<head><base href="${pathToFileURL(rendererRoot + path.sep).href}"><script>${mocks};mocks();</script>`);
  const fixturePath = path.join(scratch, "fixture.html");
  fs.writeFileSync(fixturePath, html);
  await win.loadFile(fixturePath);
  await page(`(()=>{document.getElementById('workflow-view').classList.add('hidden');for(const id of ['chat-view','chat-history','chat-history-divider'])document.getElementById(id).classList.remove('hidden');})()`);

  const cacheWin = new BrowserWindow({
    show: false, width: 400, height: 300,
    webPreferences: {
      preload: path.join(__dirname, "../src/main/preload.js"),
      contextIsolation: true, sandbox: true, backgroundThrottling: false,
    },
  });
  await cacheWin.loadURL("data:text/html;charset=utf-8," + encodeURIComponent("<!doctype html><title>cache</title>"));
  await test("translation lookup crosses to the main process once", async () => {
    const before = calls();
    const result = await cacheWin.webContents.executeJavaScript(`(async () => {
      const first = YAAM.getI18nSync();
      const second = YAAM.getI18nSync();
      const third = YAAM.getI18nSync();
      return { label: third.translations.Send };
    })()`, true);
    assert.equal(result.label, "Invia");
    assert.equal(calls() - before, 1);
  });
  cacheWin.destroy();

  await test("typing does not wait on translation or reflow the field on every character", async () => {
    const result = await page(`(async () => {
      const id = "typing-latency";
      fixture.data.chats[id] = { id, title: id, provider: "openai", model: "gpt-5.4", effort: "medium", kb: [], messages: [
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: "Earlier answer", answerText: "Earlier answer", status: "complete" },
      ] };
      YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="' + id + '"] .chat-history-open'));
      fixture.click('[data-chat-id="' + id + '"] .chat-history-open');
      await fixture.until(() => YAAMChat.active().chat.id === id && !document.getElementById("chat-model").disabled);
      await new Promise(resolve => setTimeout(resolve, 300));
      const input = document.getElementById("chat-input");
      input.focus();
      const idleFrames = [];
      for (let n = 0; n < 6; n++) {
        const time = performance.now();
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (n) idleFrames.push(performance.now() - time);
      }
      const original = YAAM.getI18nSync;
      let calls = 0;
      YAAM.getI18nSync = () => { calls += 1; const end = performance.now() + 15; while (performance.now() < end) {} return original(); };
      const samples = [];
      for (const ch of "Digitazione fluida") {
        const before = calls;
        const started = performance.now();
        document.execCommand("insertText", false, ch);
        const inputMs = performance.now() - started;
        await new Promise(resolve => requestAnimationFrame(resolve));
        samples.push({ ms: performance.now() - started, inputMs, calls: calls - before, height: input.offsetHeight });
      }
      const oneLine = input.offsetHeight;
      const legacy = (() => { const previous = input.style.height; input.style.height = "auto"; const height = input.scrollHeight; input.style.height = previous; return height; })();
      const readingBefore = fixture.data.readingPositionCalls.length;
      for (const ch of " ancora") document.execCommand("insertText", false, ch);
      await new Promise(resolve => requestAnimationFrame(resolve));
      await new Promise(resolve => setTimeout(resolve, 250));
      const readingDelta = fixture.data.readingPositionCalls.length - readingBefore;
      document.execCommand("insertText", false, "\\n\\n\\nseconda riga");
      await new Promise(resolve => requestAnimationFrame(resolve));
      const grown = input.offsetHeight;
      YAAM.getI18nSync = original;
      input.blur();
      return { samples, idleFrames, oneLine, legacy, grown, readingDelta, errors: fixture.data.errors };
    })()`);
    assert.deepEqual(result.errors, []);
    assert.ok(result.samples.length > 4, JSON.stringify(result.samples));
    const later = result.samples.slice(1);
    console.log("METRIC latency", JSON.stringify({ offscreen, idleFrames: result.idleFrames,
      firstInputMs: result.samples[0].inputMs, maxInputMs: Math.max(...later.map(s => s.inputMs)),
      maxFrameMs: Math.max(...later.map(s => s.ms)), translationCalls: later.reduce((n, s) => n + s.calls, 0) }));
    assert.ok(later.every(sample => sample.calls === 0), JSON.stringify(result.samples));
    assert.ok(later.every(sample => sample.ms < 40), JSON.stringify(result.samples));
    assert.ok(later.every(sample => sample.height === result.oneLine), JSON.stringify(result.samples));
    assert.ok(Math.abs(parseFloat(result.samples.at(-1).height) - result.legacy) <= 4, JSON.stringify(result));
    assert.ok(result.grown > result.oneLine + 8, JSON.stringify(result));
    assert.equal(result.readingDelta, 0);
  });

  await stopContentRenderer();
  win.destroy();
  app.exit(failures.length ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(error.stack + "\n");
  try { stopContentRenderer(); } catch { /* already stopped */ }
  app.exit(1);
});
