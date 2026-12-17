/* Responsiveness benchmark of the real YAAM (hidden window, isolated HOME,
 * Electron profile and project; the user's data is never touched).
 *   electron tests/perf-microlag.electron.cjs
 * YAAM_PERF_PROFILE=large|small   synthetic project size (default large)
 * YAAM_PERF_REPORT=<file>         write the JSON report there
 * YAAM_PERF_CPU=<folder>          save renderer/main CPU profiles per scenario
 * YAAM_PERF_ONLY=a,b              run only these scenarios
 * Each scenario reports the renderer's long tasks (>50 ms), its largest gap
 * between animation frames, input event latency and the largest stall of the
 * main process event loop: the micro-lag felt by the user. */
const fs = require("node:fs");
const path = require("node:path");
const inspector = require("node:inspector");
const { performance: perf } = require("node:perf_hooks");
const { launch } = require("./code-editor-app.cjs");
const { writeProject } = require("./perf-microlag-fixture.cjs");

const profile = process.env.YAAM_PERF_PROFILE || "large";
const only = new Set(String(process.env.YAAM_PERF_ONLY || "").split(",").filter(Boolean));
const cpuFolder = process.env.YAAM_PERF_CPU || "";
let fixture;
const yaam = launch({ width: 1440, height: 900, connectors: { openai: "connected", claude: "connected", antigravity: "connected" },
  beforeMain({ project }) {
    // Measure the same UI with an offline catalog on every machine.
    const connectors = require("../src/shared/connectors");
    require("../src/main/engine").slashCommands = async provider => ({ ok: true, provider, commands: [], errors: [] });
    connectors.listProviderModels = async provider => {
      const ids = provider === "openai" ? ["gpt-5.4-mini", "fixture-openai"] : [provider + "-fixture", provider + "-other"];
      return {ok: true, models: ids.map(id => ({id, label: id, efforts: ["low", "high"]})),
        efforts: ["low", "high"], defaultModel: ids[0]};
    };
    fixture = writeProject(project, { profile });
  } });
const { page, until, wait } = yaam;

// Model runs are simulated in the main process: the benchmark measures YAAM,
// not a provider. The transcript streams like a real answer with tools.
const runner = require("../src/main/chat-run");
// streamPlan.tools: tool calls in the simulated turn (a long agent turn in
// type-while-streaming, a short one elsewhere).
const streamPlan = { tools: 6, lines: 30, long: false };
runner.runChat = (payload, onChunk) => new Promise(resolve => {
  const requestId = payload?.requestId;
  const parts = [];
  for (let i = 0; i < streamPlan.tools; i++) {
    parts.push(`<<<YAAM_TOOL:Bash>>>\n\`\`\`\nls -la src/${i}\n\`\`\`\n<<<END_YAAM_TOOL>>>\n\n\n`);
    parts.push(`<<<YAAM_TOOL:Result · Bash>>>\n\`\`\`\n${Array.from({ length: streamPlan.lines }, (_, k) => streamPlan.long ? `src/file_${i}_${k}.ml:${k}: let value_${k} = compute ${k} (* commento ${k} *)` : `file_${i}_${k}.ml`).join("\n")}\n\`\`\`\n<<<END_YAAM_TOOL>>>\n\n\n`);
  }
  const answer = "## Risposta\n\nEcco il risultato con `codice` e una lista:\n\n- uno\n- due\n\n```ocaml\nlet x = 42\n```\n";
  for (const word of answer.split(/(?<=\s)/)) parts.push(word);
  let stdout = "", index = 0;
  const timer = setInterval(() => {
    if (index >= parts.length) {
      clearInterval(timer);
      resolve({ ok: true, requestId, stdout, stderr: "", output: answer, code: 0 });
      return;
    }
    const text = parts[index++];
    stdout += text;
    onChunk?.({ requestId, stream: "stdout", text });
  }, 25);
});

// Main process: event-loop stalls with their size, sampled every 5 ms.
const mainStalls = { list: [], last: perf.now() };
setInterval(() => {
  const now = perf.now(), lag = now - mainStalls.last - 5;
  if (lag > 16) mainStalls.list.push(lag);
  mainStalls.last = now;
}, 5).unref();

const RENDERER_PROBE = `(() => {
  if (window.__perf) return true;
  let tasks = [], events = [], gaps = [], last = performance.now();
  new PerformanceObserver(list => { for (const e of list.getEntries()) tasks.push(e.duration); }).observe({ type: "longtask" });
  new PerformanceObserver(list => { for (const e of list.getEntries()) events.push({ name: e.name, duration: e.duration,
    delay: e.processingStart - e.startTime, processing: e.processingEnd - e.processingStart }); })
    .observe({ type: "event", durationThreshold: 16 });
  const tick = time => { const gap = time - last; if (gap > 34) gaps.push(gap); last = time; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  const max = list => Math.round(Math.max(0, ...list));
  const sum = list => Math.round(list.reduce((a, b) => a + b, 0));
  window.__perf = {
    reset() { tasks = []; events = []; gaps = []; last = performance.now(); },
    collect() {
      const input = events.filter(e => ["keydown", "keypress", "input", "beforeinput", "keyup"].includes(e.name));
      return { longTasks: tasks.length, longTaskMs: sum(tasks), maxTaskMs: max(tasks), maxFrameGapMs: max(gaps), frameGaps: gaps.length,
        slowEvents: events.length, maxEventMs: max(events.map(e => e.duration)), maxInputProcessingMs: max(input.map(e => e.processing + e.delay)),
        slowInputs: input.length };
    },
  };
  return true;
})()`;

let session = null, debuggerAttached = false;
async function startCpu(name) {
  if (!cpuFolder) return;
  const dbg = yaam.win.webContents.debugger;
  if (!debuggerAttached) { dbg.attach("1.3"); debuggerAttached = true; await dbg.sendCommand("Profiler.enable"); }
  await dbg.sendCommand("Profiler.setSamplingInterval", { interval: 250 });
  await dbg.sendCommand("Profiler.start");
  if (!session) { session = new inspector.Session(); session.connect(); await new Promise(r => session.post("Profiler.enable", r)); }
  await new Promise(r => session.post("Profiler.setSamplingInterval", { interval: 250 }, r));
  await new Promise(r => session.post("Profiler.start", r));
}
async function stopCpu(name) {
  if (!cpuFolder) return;
  fs.mkdirSync(cpuFolder, { recursive: true });
  const { profile: rendererProfile } = await yaam.win.webContents.debugger.sendCommand("Profiler.stop");
  fs.writeFileSync(path.join(cpuFolder, `${name}.renderer.cpuprofile`), JSON.stringify(rendererProfile));
  const mainProfile = await new Promise((resolve, reject) => session.post("Profiler.stop", (error, value) => error ? reject(error) : resolve(value.profile)));
  fs.writeFileSync(path.join(cpuFolder, `${name}.main.cpuprofile`), JSON.stringify(mainProfile));
}

const results = [];
async function scenario(name, run) {
  if (only.size && !only.has(name)) return;
  await page("__perf.reset(); 0");
  mainStalls.list = []; mainStalls.last = perf.now();
  await startCpu(name);
  const begin = perf.now();
  let extra = {};
  try { extra = (await run()) || {}; }
  catch (error) { extra = { error: String(error.message || error) }; }
  const wallMs = Math.round(perf.now() - begin);
  await wait(250);
  await stopCpu(name);
  const renderer = await page("__perf.collect()");
  const stalls = mainStalls.list;
  const row = { name, wallMs, ...extra, ...renderer, mainMaxStallMs: Math.round(Math.max(0, ...stalls)), mainStallMs: Math.round(stalls.reduce((a, b) => a + b, 0)), mainStalls: stalls.length };
  results.push(row);
  console.log(`SCENARIO ${JSON.stringify(row)}`);
}

const largest = () => [...fixture.ids].sort((a, b) => b.bytes - a.bytes);
const isOpen = id => `(() => { const api = YAAMChat.active(); return api?.chat?.id === ${JSON.stringify(id)} && !document.getElementById('chat-model').disabled
  && document.querySelector('#chat-thread .chat-msg:not(.is-deferred)') !== null; })()`;
async function openFromHistory(id) {
  const selector = JSON.stringify(`[data-chat-id="${id}"] .chat-history-open`);
  await until(() => page(`Boolean(document.querySelector(${selector}))`), `history row ${id}`);
  const begin = perf.now();
  await page(`document.querySelector(${selector}).click(); 0`);
  await until(() => page(isOpen(id)), `open ${id}`, 60000);
  return Math.round(perf.now() - begin);
}
async function typeText(text, gap = 30) {
  for (const char of text) {
    yaam.win.webContents.sendInputEvent({ type: "keyDown", keyCode: char });
    yaam.win.webContents.sendInputEvent({ type: "char", keyCode: char });
    yaam.win.webContents.sendInputEvent({ type: "keyUp", keyCode: char });
    await wait(gap);
  }
}

const watchdog = setTimeout(() => { console.error("perf benchmark exceeded 15 minutes"); yaam.app.exit(2); }, 15 * 60 * 1000);
(async () => {
  try {
    await yaam.start();
    yaam.win.webContents.focus();
    await page(RENDERER_PROBE);
    const ranked = largest();
    const huge = ranked[0].id, huge2 = ranked[1].id, medium = ranked.find(item => item.messages > 50 && item.messages < 250).id;
    const smallA = fixture.ids.find(item => item.messages < 30).id, smallB = fixture.ids.filter(item => item.messages < 30)[3].id;

    await scenario("open-chat-section", async () => {
      await page(`document.getElementById('nav-chat').click(); 0`);
      await until(() => page(`document.querySelectorAll('#chat-history-list .chat-history-item').length >= ${Math.min(100, fixture.ids.length)}`), "history", 60000);
      return { rows: await page(`document.querySelectorAll('#chat-history-list .chat-history-item').length`) };
    });
    await wait(1500); // the history preloads the most recent chats when idle
    await scenario("open-huge-chat", async () => ({ openMs: await openFromHistory(huge) }));
    await scenario("open-medium-chat", async () => ({ openMs: await openFromHistory(medium) }));
    await scenario("open-small-chat", async () => ({ openMs: await openFromHistory(smallA) }));
    await scenario("open-second-huge-chat", async () => ({ openMs: await openFromHistory(huge2) }));
    await scenario("switch-chats", async () => {
      const times = [];
      for (let round = 0; round < 3; round++) for (const id of [huge, medium, smallB, huge2]) times.push(await openFromHistory(id));
      return { switchMaxMs: Math.max(...times), switchAvgMs: Math.round(times.reduce((a, b) => a + b, 0) / times.length) };
    });
    await scenario("new-chat", async () => {
      const times = [];
      for (let i = 0; i < 3; i++) {
        await openFromHistory(i % 2 ? medium : huge);
        const before = await page(`YAAMChat.active().chat?.id || ''`);
        const begin = perf.now();
        await page(`document.getElementById('chat-new').click(); 0`);
        await until(() => page(`(YAAMChat.active().chat?.id || '') !== ${JSON.stringify(before)} && document.activeElement?.id === 'chat-input'`), "new chat");
        times.push(Math.round(perf.now() - begin));
      }
      return { newChatMaxMs: Math.max(...times) };
    });
    await openFromHistory(huge);
    await scenario("change-settings", async () => {
      const times = [];
      for (const provider of ["claude", "openai", "antigravity", "openai"]) {
        const begin = perf.now();
        await page(`(() => { const b = document.getElementById('chat-provider-button'); if (document.getElementById('chat-provider-menu').classList.contains('hidden')) b.click();
          document.querySelector('#chat-provider-list [data-provider="${provider}"]')?.click(); return 0; })()`);
        await wait(120);
        await page(`(() => { const s = document.getElementById('chat-model'); if (s.options.length > 1) { s.selectedIndex = (s.selectedIndex + 1) % s.options.length; s.dispatchEvent(new Event('change', { bubbles: true })); }
          const e = document.getElementById('chat-effort'); if (Number(e.max) > 0) { e.value = String((Number(e.value) + 1) % (Number(e.max) + 1)); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); } return 0; })()`);
        times.push(Math.round(perf.now() - begin));
        await wait(200);
      }
      await page(`document.getElementById('chat-provider-close')?.click(); 0`);
      return { settingsMaxMs: Math.max(...times) };
    });
    await scenario("type-in-chat", async () => {
      await page(`document.getElementById('chat-input').focus(); 0`);
      const begin = perf.now();
      await typeText("Questo è un messaggio di prova scritto lentamente per misurare la latenza di input della chat.");
      const typed = await page(`document.getElementById('chat-input').value.length`);
      return { typed, typeMs: Math.round(perf.now() - begin) };
    });
    await scenario("send-message", async () => {
      const before = await page(`YAAMChat.active().chat.messages.length`);
      const begin = perf.now();
      await page(`document.getElementById('chat-send').click(); 0`);
      await until(() => page(`(() => { const m = YAAMChat.active().chat.messages; return m.length >= ${before + 2} && m.at(-1).status === 'complete'; })()`), "answer", 60000);
      return { sendToAnswerMs: Math.round(perf.now() - begin) };
    });
    // An agent streams a long turn (hundreds of tool calls) in the open chat
    // while the user types the next message: the typing must stay fluid.
    await scenario("type-while-streaming", async () => {
      Object.assign(streamPlan, { tools: 220, lines: 40, long: true });
      try {
        const before = await page(`YAAMChat.active().chat.messages.length`);
        await page(`(() => { const i = document.getElementById('chat-input'); i.focus(); i.value = 'Avvia un turno lungo'; i.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'o' })); return 0; })()`);
        await until(() => page(`!document.getElementById('chat-send').disabled`), "send enabled", 20000);
        await page(`document.getElementById('chat-send').click(); 0`);
        await until(() => page(`(() => { const m = YAAMChat.active().chat.messages; return m.length >= ${before + 2} && (m.at(-1).content || '').length > 250000; })()`), "long stream", 60000);
        await page(`__perf.reset(); document.getElementById('chat-input').focus(); 0`);
        const begin = perf.now();
        await typeText("Scrivo mentre l'agente risponde: la digitazione deve restare fluida.", 30);
        const typeMs = Math.round(perf.now() - begin);
        const typing = await page("__perf.collect()");
        await until(() => page(`(() => { const m = YAAMChat.active().chat.messages; return m.length >= ${before + 2} && m.at(-1).status === 'complete'; })()`), "long answer", 120000);
        await page(`(() => { const i = document.getElementById('chat-input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); return 0; })()`);
        return { typeMs, typingMaxInputMs: typing.maxInputProcessingMs, typingMaxEventMs: typing.maxEventMs, typingLongTasks: typing.longTasks, typingMaxTaskMs: typing.maxTaskMs, typingFrameGapMs: typing.maxFrameGapMs };
      } finally { Object.assign(streamPlan, { tools: 6, lines: 30, long: false }); }
    });
    // The first visit to the Code section restores the notebook the last
    // session left open, at its reading position: done when the cells shown
    // have their editors.
    await scenario("first-code-visit", async () => {
      const begin = perf.now();
      await page(`document.getElementById('nav-code').click(); 0`);
      await until(() => page(`(() => { if (document.getElementById('code-view').classList.contains('hidden')) return false;
        const scroll = document.querySelector('.code-notebook .notebook-cells'); if (!scroll || !scroll.clientHeight) return false;
        const box = scroll.getBoundingClientRect();
        const shown = [...scroll.querySelectorAll('.notebook-cell')].filter(cell => { const r = cell.getBoundingClientRect(); return r.bottom > box.top && r.top < box.bottom; });
        return shown.length > 0 && shown.some(cell => cell.querySelector('.monaco-editor')); })()`), "restored notebook", 60000);
      const visitMs = Math.round(perf.now() - begin);
      const scrollTop = await page(`document.querySelector('.code-notebook .notebook-cells').scrollTop`);
      await page(`document.getElementById('nav-chat').click(); 0`);
      await until(() => page(`!document.getElementById('chat-view').classList.contains('hidden')`), "chat view");
      return { visitMs, scrollTop };
    });
    await scenario("chat-code-switch", async () => {
      const times = [];
      for (let i = 0; i < 4; i++) {
        let begin = perf.now();
        await page(`document.getElementById('nav-code').click(); 0`);
        await until(() => page(`!document.getElementById('code-view').classList.contains('hidden')`), "code view");
        await page(`new Promise(r => requestAnimationFrame(() => r(0)))`);
        times.push(Math.round(perf.now() - begin));
        begin = perf.now();
        await page(`document.getElementById('nav-chat').click(); 0`);
        await until(() => page(`!document.getElementById('chat-view').classList.contains('hidden')`), "chat view");
        await page(`new Promise(r => requestAnimationFrame(() => r(0)))`);
        times.push(Math.round(perf.now() - begin));
      }
      return { navMaxMs: Math.max(...times) };
    });
    await page(`document.getElementById('nav-code').click(); 0`);
    await until(() => page(`!document.getElementById('code-view').classList.contains('hidden')`), "code view");
    await wait(500);
    await scenario("open-notebook", async () => {
      const begin = perf.now();
      await page(`YAAMCode.open(${JSON.stringify(fixture.notebooks[0])}, { focus: true }).then(() => 0)`);
      await until(() => page(`document.querySelectorAll('.notebook-cell').length > 0 && document.querySelector('.notebook-cell .monaco-editor') !== null`), "notebook", 60000);
      return { cells: await page(`document.querySelectorAll('.notebook-cell').length`), openMs: Math.round(perf.now() - begin) };
    });
    await scenario("type-in-notebook", async () => {
      await page(`(() => { const cell = [...document.querySelectorAll('.notebook-cell')].find(c => c.dataset.cellType === 'code');
        cell.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); const host = cell.querySelector('.notebook-cell-editor'); host.focus();
        const editor = monaco.editor.getEditors().find(e => host.contains(e.getDomNode())); editor.focus();
        editor.setPosition({ lineNumber: editor.getModel().getLineCount(), column: editor.getModel().getLineMaxColumn(editor.getModel().getLineCount()) }); return 0; })()`);
      const begin = perf.now();
      await typeText("\nlet prova_latenza = List.init 10 (fun i -> i * i)", 30);
      return { typeMs: Math.round(perf.now() - begin) };
    });
    await scenario("code-chat-switch-notebook", async () => {
      const times = [];
      for (let i = 0; i < 4; i++) {
        let begin = perf.now();
        await page(`document.getElementById('nav-chat').click(); 0`);
        await until(() => page(`!document.getElementById('chat-view').classList.contains('hidden')`), "chat view");
        await page(`new Promise(r => requestAnimationFrame(() => r(0)))`);
        times.push(Math.round(perf.now() - begin));
        begin = perf.now();
        await page(`document.getElementById('nav-code').click(); 0`);
        await until(() => page(`!document.getElementById('code-view').classList.contains('hidden')`), "code view");
        await page(`new Promise(r => requestAnimationFrame(() => r(0)))`);
        times.push(Math.round(perf.now() - begin));
      }
      return { navMaxMs: Math.max(...times) };
    });
    await scenario("open-ml-file", async () => {
      const begin = perf.now();
      await page(`YAAMCode.open('ocaml/lib.ml', { focus: true }).then(() => 0)`);
      await until(() => page(`monaco.editor.getEditors().some(e => e.getModel()?.uri.path.endsWith('lib.ml') || e.getModel()?.getLineCount() > 2000)`), "ml file", 30000).catch(() => {});
      return { openMs: Math.round(perf.now() - begin) };
    });
    await scenario("type-in-code-file", async () => {
      const begin = perf.now();
      await typeText("let latenza_editor = 1 + 2", 30);
      return { typeMs: Math.round(perf.now() - begin) };
    });
  } catch (error) {
    console.error(error.stack || error);
    process.exitCode = 1;
  } finally {
    clearTimeout(watchdog);
    const report = { profile, chats: fixture?.ids.length, chatBytes: fixture?.ids.reduce((a, b) => a + b.bytes, 0), results };
    if (process.env.YAAM_PERF_REPORT) fs.writeFileSync(process.env.YAAM_PERF_REPORT, JSON.stringify(report, null, 2));
    console.log(`REPORT ${JSON.stringify(report)}`);
    if (!process.env.YAAM_PERF_KEEP) yaam.cleanup();
    yaam.app.exit(process.exitCode || 0);
  }
})();
