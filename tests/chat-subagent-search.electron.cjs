/* Isolated real dialog, production preload/IPC and worker scans. The gate is
 * injected only into the fixture engine's file lookup; no provider or user data. */
const { app, BrowserWindow, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { registerArchiveSearchIpc } = require("../src/main/chat-subagent-search");
const { createFixture, until } = require("./subagent-archive-search-fixture.cjs");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "YAAM-pbis-electron-"));
app.setPath("userData", path.join(scratch, "profile"));
app.setPath("sessionData", path.join(scratch, "session"));
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.on("window-all-closed", () => {});
const f = createFixture(scratch);
const renderer = path.resolve(__dirname, "../src/renderer");
let win, closeSearch, checks = 0;
const page = async script => {
  try { return await win.webContents.executeJavaScript(script, true); }
  catch (error) { throw new Error("Page failed: " + script + "\n" + error.message); }
};
const rows = () => page("fixture.rows()");
const snapshot = () => page("fixture.snapshot()");
async function visiblePartial() {
  await until(() => f.gated(), "worker blocked in a real native read");
  await page("fixture.until(() => fixture.rows().includes('early'))");
}
function setup(items) {
  window.fixture = {
    items: YAAMChatSubagents.archive([{ role: "assistant", subagents: items }], [], items.slice(0, 4).map(item => item.id)),
    calls: [], responses: [], progress: [], errors: [], opened: [],
    until: async predicate => {
      const end = Date.now() + 5000;
      while (!predicate()) {
        if (Date.now() > end) throw new Error("Renderer condition timed out");
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    },
    rows: () => [...document.querySelectorAll(".chat-subagent-archive-row")].filter(row => row.checkVisibility())
      .map(row => row.querySelector(".chat-subagent-archive-id").textContent),
    snapshot: () => ({
      rows: fixture.rows(),
      busy: document.querySelector(".chat-subagent-archive-list").getAttribute("aria-busy"),
      spinner: document.querySelector(".chat-subagent-archive-search-spinner").checkVisibility(),
      status: document.querySelector(".chat-subagent-archive-search-status").textContent,
      empty: document.querySelector(".chat-subagent-archive-list > p")?.textContent || "",
      query: document.querySelector(".chat-subagent-archive-search").value,
    }),
    query: value => {
      const input = document.querySelector(".chat-subagent-archive-search");
      input.value = value; input.dispatchEvent(new Event("input", { bubbles: true }));
    },
    finished: () => fixture.until(() => document.querySelector(".chat-subagent-archive-list").getAttribute("aria-busy") === "false"),
  };
  window.addEventListener("error", event => fixture.errors.push(event.message));
  window.addEventListener("unhandledrejection", event => fixture.errors.push(String(event.reason)));
  fixture.archive = YAAMSubagentConversation.createArchive({
    root: document.getElementById("root"), button: document.getElementById("open"),
    items: () => fixture.items, open: item => fixture.opened.push(item.id),
    searchArchive: async (query, requestId) => {
      fixture.calls.push({ query, requestId });
      const result = await YAAM.searchSubagentArchive("parent", query, requestId);
      fixture.responses.push(result); return result;
    },
    onSearchProgress: callback => YAAM.onSubagentArchiveSearchProgress(result => {
      fixture.progress.push(result); callback(result);
    }),
    cancelSearch: () => YAAM.cancelSubagentArchiveSearch(),
    t: key => ({ "Loading...": "Caricamento...", "No subagents found.": "Nessun subagente trovato.",
      "Could not search the subagent archive.": "Impossibile cercare nell’archivio dei subagenti." })[key] || key,
  });
  document.getElementById("open").click();
}
async function load(theme) {
  const html = `<!doctype html><html data-theme="${theme}"><head>
<base href="${pathToFileURL(renderer + path.sep).href}"><link rel="stylesheet" href="styles.css">
</head><body><main id="root"><button id="open">Archivio</button></main>
<script src="../shared/provider-catalog.js"></script><script src="js/chat-context.js"></script>
<script src="../shared/chat-history-search.js"></script><script src="js/chat-subagents.js"></script><script src="js/chat-subagent-conversation.js"></script>
<script>(${setup})(${JSON.stringify(f.items)});</script></body></html>`;
  const filename = path.join(scratch, "fixture.html");
  fs.writeFileSync(filename, html);
  await win.loadFile(filename);
  await page("fixture.until(() => document.querySelector('.chat-subagent-archive[open]'))");
}
async function main() {
  await app.whenReady();
  closeSearch = registerArchiveSearchIpc({ ipcMain, getFolder: () => f.folder, createSearch: f.service });
  win = new BrowserWindow({ width: 850, height: 700, show: false, webPreferences: {
    preload: path.resolve(__dirname, "../src/main/preload.js"), contextIsolation: true, sandbox: true, backgroundThrottling: false,
  } });
  win.webContents.on("console-message", (_event, ...args) => {
    const details = args[0];
    if (details?.level === "error" || args[0] === 3) process.stderr.write("Renderer: " + (details?.message || args[1]) + "\n");
  });
  const network = [];
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    (details, callback) => { network.push(details.url); callback({ cancel: true }); });
  for (const theme of ["light", "dark"]) {
    await load(theme);
    assert.deepEqual(await rows(), ["early", "slow", "new", "alias"]); checks++;
    f.release();
    for (const query of ["opale", "tormalina", "paraiba"]) {
      await page("fixture.query(" + JSON.stringify(query) + "); fixture.finished()");
      assert.deepEqual(await rows(), ["early"], query); checks++;
    }
    for (const query of ["riflessione-privata", "argomento-archivio", "risultato-archivio"]) {
      await page(`fixture.progress.length = 0; fixture.query(${JSON.stringify(query)})`);
      assert.deepEqual(await rows(), [], "no activity in the local preview");
      await page("fixture.finished()");
      assert.deepEqual(await rows(), [], query);
      assert.equal(await page("fixture.progress.every(event => !event.ids?.length)"), true);
      checks++;
    }
    await page("fixture.calls.length = fixture.responses.length = fixture.progress.length = 0");
    f.reset();
    const immediate = await page("fixture.query('zaffiro'); fixture.snapshot()");
    assert.equal(immediate.spinner, true); assert.equal(immediate.busy, "true"); assert.equal(immediate.empty, ""); checks++;
    await visiblePartial();
    await page("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const partial = await snapshot();
    assert.deepEqual(partial.rows, ["early"]);
    assert.equal(partial.spinner, true); assert.equal(partial.busy, "true");
    assert.equal(await page("fixture.responses.length"), 0, "result visible before the invoke completes");
    assert.ok(await page("fixture.progress.some(event => event.ids.includes('early') && !event.done && event.scanned < event.total)"));
    assert.equal(await page("getComputedStyle(document.querySelector('.chat-subagent-archive-search-spinner')).animationName"), "chat-thinking-spin");
    checks++;
    if (process.env.YAAM_CHAT_UI_ARTIFACT_DIR) {
      fs.mkdirSync(process.env.YAAM_CHAT_UI_ARTIFACT_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.YAAM_CHAT_UI_ARTIFACT_DIR, "archive-partial-" + theme + ".png"), (await win.webContents.capturePage()).toPNG());
    }
    f.release();
    await page("fixture.finished()");
    const final = await snapshot();
    assert.deepEqual(final.rows, ["early", "slow"]); assert.equal(final.spinner, false); assert.equal(final.busy, "false"); checks++;

    f.reset();
    await page("fixture.query('zaffiro')");
    await visiblePartial();
    const obsoleteId = await page("fixture.calls.at(-1).requestId");
    await page("fixture.query('nuova')");
    win.webContents.send("chat:subagent-archive-search-progress", { requestId: obsoleteId, ok: true, ids: ["early", "slow"], done: true });
    win.webContents.send("chat:subagent-archive-search-progress", { requestId: obsoleteId, ok: false, done: true });
    await page("new Promise(resolve => setTimeout(resolve, 25))");
    const replacement = await snapshot();
    assert.deepEqual(replacement.rows, ["new"]); assert.equal(replacement.spinner, true);
    assert.equal(replacement.status, "Caricamento..."); checks++;
    f.release();
    await page("fixture.finished()");
    assert.deepEqual(await rows(), ["new"]); assert.equal((await snapshot()).spinner, false); checks++;

    f.reset();
    await page("fixture.query('zaffiro')");
    await visiblePartial();
    fs.writeFileSync(f.slowFile, "{invalid");
    f.release();
    await page("fixture.finished()");
    const failed = await snapshot();
    assert.deepEqual(failed.rows, ["early"]); assert.equal(failed.spinner, false);
    assert.equal(failed.status, "Impossibile cercare nell’archivio dei subagenti."); checks++;
    fs.writeFileSync(f.slowFile, JSON.stringify({ output: "zaffiro" }));

    f.reset();
    await page("fixture.query('zaffiro')");
    await visiblePartial();
    const closingId = await page("fixture.calls.at(-1).requestId");
    await page("document.querySelector('.chat-subagent-archive .chat-provider-close').click(); fixture.until(() => !document.querySelector('dialog').open)");
    win.webContents.send("chat:subagent-archive-search-progress", { requestId: closingId, ok: true, ids: ["slow"], done: true });
    await page("fixture.until(() => fixture.responses.some(result => result.requestId === " + JSON.stringify(closingId) + " && result.cancelled))");
    f.release();
    assert.equal((await snapshot()).busy, "false");
    await page("document.getElementById('open').click()");
    assert.deepEqual(await rows(), ["early", "slow", "new", "alias"]);
    assert.equal((await snapshot()).query, ""); assert.equal((await snapshot()).spinner, false); checks++;

    const calls = await page("fixture.calls.length");
    await page("fixture.query('zaffiro'); document.querySelector('.chat-provider-close').click(); new Promise(resolve => setTimeout(resolve, 160))");
    assert.equal(await page("fixture.calls.length"), calls, "closing during debounce prevents the scan"); checks++;
    await page("document.getElementById('open').click(); fixture.query('inesistente'); fixture.finished()");
    assert.equal((await snapshot()).empty, "Nessun subagente trovato."); checks++;
    await page("fixture.query(''); fixture.archive.refresh()");
    assert.deepEqual(await rows(), ["early", "slow", "new", "alias"]); assert.equal((await snapshot()).spinner, false); checks++;

    // requestClose follows the native cancel event used by Escape, including
    // in a hidden BrowserWindow where synthesized keys need window focus.
    await page("fixture.query('zaffiro'); document.querySelector('dialog').requestClose()");
    await page("fixture.until(() => !document.querySelector('dialog').open)");
    assert.equal((await snapshot()).busy, "false"); checks++;
    f.reset();
    await page("document.getElementById('open').click(); fixture.query('zaffiro')");
    await visiblePartial();
    const destroyId = await page("fixture.calls.at(-1).requestId");
    const progressCount = await page("fixture.progress.length");
    await page("fixture.archive.destroy()");
    await page("fixture.until(() => fixture.responses.some(result => result.requestId === " + JSON.stringify(destroyId) + " && result.cancelled))");
    f.release();
    win.webContents.send("chat:subagent-archive-search-progress", { requestId: destroyId, ok: false, done: true });
    assert.equal(await page("document.querySelector('dialog') === null"), true);
    assert.equal(await page("fixture.progress.length"), progressCount, "destroy unsubscribes the real preload listener");
    assert.deepEqual(await page("fixture.errors"), []); checks++;
    process.stdout.write("PASS " + theme + ": partial row before completion, continuous spinner, stale query/error, close/reopen, debounce, native cancel, clear, destroy\n");
  }
  assert.equal(f.workers(), 2); checks++;
  assert.deepEqual(network, []); checks++;
  process.stdout.write("RESULT " + checks + "/" + checks + " checks passed; real preload, IPC and bounded workers; isolated profile/data\n");
}
async function finish(code) {
  f.release();
  if (win && !win.isDestroyed()) win.destroy();
  await closeSearch?.(); await f.dispose();
  await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  app.exit(code);
}
main().then(() => finish(0)).catch(error => { process.stderr.write(error.stack + "\n"); return finish(1); });
