/* Checks the chat notifications against the real notification system of
 * macOS, in a separate YAAM instance: its own HOME, project, chats and
 * window, so the YAAM you work in is not touched. It shows real
 * notifications, shows, minimizes and hides its window, and clicks the
 * notifications through YAAM's notification helper (the same path as a
 * click of the person). The first run makes macOS ask whether "YAAM" may
 * send notifications: answer Allow.
 *
 * Run: node scripts/macos-app-name.js && node_modules/.bin/electron scripts/notifications-live-check.cjs
 * YAAM_LIVE_CHECK_WAIT_MS: how long to wait for the answer to macOS (default 120000).
 * YAAM_LIVE_CHECK_SPACES=1: instead, the check with virtual desktops, guided
 * by the test window: move to another desktop, then click the notification.
 * Run it from a copy of Electron.app while another YAAM runs from this one
 * (the helper activates YAAM through LaunchServices only when it is the one
 * process of its bundle). YAAM_LIVE_CHECK_HELPER_LOG: the file of a helper
 * started with --log, printed at the end.
 */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("../tests/code-editor-app.cjs");
const { createMacNotifierClient, helperBundle, helperSocketPath } = require("../src/main/macos-notifier");

const CHATS = { response: "chat-live-response", request: "chat-live-request", other: "chat-live-other" };
const failures = [];
const skipped = [];
const shownIds = [];

function seed(project) {
  const folder = path.join(project, "YAAM-data", "chats");
  const titles = { [CHATS.response]: "Prova notifiche – risposta", [CHATS.request]: "Prova notifiche – richiesta", [CHATS.other]: "Prova notifiche – altra chat" };
  for (const [index, [id, title]] of Object.entries(titles).entries()) {
    fs.mkdirSync(path.join(folder, id), { recursive: true });
    fs.writeFileSync(path.join(folder, id, `${id}.json`), JSON.stringify({ id, title, provider: "openai", model: "gpt-fixture", effort: "medium",
      permissionMode: "ask", kb: [], createdAt: "2026-01-01T00:00:00.000Z", lastMessageAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      messages: [{ role: "user", content: `Domanda ${index}` }, { role: "assistant", content: `Risposta ${index}`, status: "complete" }] }));
  }
}

// The clicks that reach this YAAM process, with the time they arrived.
const notifier = require("../src/main/macos-notifier");
const clicks = [];
const createClient = notifier.createMacNotifierClient;
notifier.createMacNotifierClient = options => createClient({ ...options, onClick: message => { clicks.push({ at: Date.now(), message }); options.onClick(message); } });

const harness = launch({ liveNotifications: true, language: "it", beforeMain: ({ project }) => seed(project) });
const { page, until, wait } = harness;
const projectKey = crypto.createHash("sha256").update(path.resolve(harness.project)).digest("hex").slice(0, 16);

async function check(name, run) {
  try {
    const note = await run();
    if (note && note.skip) { skipped.push(name); process.stdout.write(`SKIP ${name}: ${note.skip}\n`); }
    else process.stdout.write(`PASS ${name}${note ? ` (${note})` : ""}\n`);
  } catch (error) {
    failures.push(name);
    process.stdout.write(`FAIL ${name}: ${error.stack}\n`);
  }
}

async function notify(kind, payload) {
  const result = await page(`window.YAAM.${kind === "interaction" ? "notifyInteraction" : "notifyResponse"}(${JSON.stringify(payload)})`);
  return result;
}

// With the person (YAAM_LIVE_CHECK_SPACES=1 runs this part alone): YAAM may
// stay the active application when the person moves to an empty virtual
// desktop, so only the window server tells that its window is not shown.
// The test window shows the instructions.
async function checkVirtualDesktops(win, probe) {
  const say = text => page(`(() => {
    let note = document.getElementById("live-check-note");
    if (!note) {
      note = document.createElement("div");
      note.id = "live-check-note";
      note.style.cssText = "position:fixed;left:24px;right:24px;bottom:24px;z-index:99999;padding:18px 22px;border-radius:12px;background:#1d4ed8;color:#fff;font:600 18px/1.45 system-ui;box-shadow:0 8px 30px rgba(0,0,0,.35)";
      document.body.append(note);
    }
    note.textContent = ${JSON.stringify(text)};
  })()`);
  const windowId = /^window:(\d+):/.exec(win.getMediaSourceId())?.[1];
  const onScreen = async () => (await probe.windowState(windowId))?.onScreen;
  // A window brought to the Space being shown, instead of a switch of Space.
  const moved = [];
  const setVisibleOnAllWorkspaces = win.setVisibleOnAllWorkspaces.bind(win);
  win.setVisibleOnAllWorkspaces = (visible, ...rest) => { moved.push({ at: Date.now(), visible }); return setVisibleOnAllWorkspaces(visible, ...rest); };
  const bundle = notifier.appBundlePath();
  // Other main processes of the same bundle (their executable, not their arguments).
  const others = require("node:child_process").execFileSync("/bin/ps", ["-axo", "pid=,comm="], { encoding: "utf8" }).split("\n")
    .map(line => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(Boolean)
    .filter(([, pid, executable]) => bundle && Number(pid) !== process.pid && executable.startsWith(`${bundle}/Contents/MacOS/`));
  if (others.length) process.stdout.write(`NOTE another YAAM runs from ${bundle}: the helper will not use LaunchServices; run this check from a copy of Electron.app\n`);
  await check("C/E with virtual desktops: on another desktop YAAM is in the background; the click switches back to its desktop and opens the chat", async () => {
    await page(`window.YAAM.setNotifications("background")`);
    await page(`window.YAAMChat.openChat(${JSON.stringify(CHATS.other)})`);
    win.show();
    win.focus();
    await say("Prova notifiche YAAM 1/2: passa ora a un ALTRO desktop virtuale (Ctrl+freccia o gesto con tre dita) e resta lì.");
    process.stdout.write("WAIT switch to another virtual desktop\n");
    await until(async () => (await onScreen()) === false, "the switch to another virtual desktop", 180000);
    const focusedElsewhere = win.isFocused();
    await wait(1200);
    const before = clicks.length;
    const result = await notify("interaction", { conversationId: CHATS.request, title: "Prova notifiche – desktop virtuale",
      body: "Clicca questa notifica e poi non toccare nulla: YAAM deve riportarti da solo al suo desktop." });
    assert.equal(result.shown, true, `with YAAM on another desktop, "only in the background" must notify: ${JSON.stringify(result)}`);
    await say("Prova notifiche YAAM 2/2: clicca la notifica «Prova notifiche – desktop virtuale», poi non toccare nulla per qualche secondo.");
    process.stdout.write("WAIT click the notification\n");
    await until(() => clicks.length > before, "the click on the notification", 180000);
    const clickedAt = clicks.at(-1).at;
    let shownAt = 0;
    while (Date.now() - clickedAt < 4000) {
      if ((await onScreen()) === true) { shownAt = Date.now(); break; }
      await wait(100);
    }
    await until(() => page(`window.YAAMChat.active()?.chat?.id === ${JSON.stringify(CHATS.request)}`), "the chat of the notification to open", 5000);
    const switched = shownAt && !moved.some(entry => entry.visible && entry.at <= shownAt);
    await say(switched ? "Prova notifiche YAAM: riuscita. Questa finestra si chiude tra pochi secondi."
      : "Prova notifiche YAAM: il desktop non è cambiato da solo. Questa finestra si chiude tra pochi secondi.");
    await wait(3000);
    const report = `window on screen ${shownAt ? `${shownAt - clickedAt} ms` : "never"} after the click; moved to the current desktop: ${moved.length > 0}; focus kept on the other desktop: ${focusedElsewhere}; focused now: ${win.isFocused()}`;
    assert.ok(switched, `macOS did not switch back to the desktop of YAAM (${report})`);
    return report;
  });
}

async function main() {
  if (process.platform !== "darwin") {
    process.stdout.write("SKIP: this check drives the notification system of macOS; Windows and Linux are covered by tests/chat-notifications.test.js.\n");
    return;
  }
  const win = await harness.start();
  const probe = createMacNotifierClient({ bundle: helperBundle(), socketPath: helperSocketPath(), clientId: `live-check-${process.pid}`, getProject: () => projectKey });
  assert.ok(probe.available(), "the helper is built: run node scripts/macos-app-name.js");
  await page(`window.YAAM.setNotifications("always")`);
  await page(`document.getElementById("nav-chat").click()`);
  if (process.env.YAAM_LIVE_CHECK_SPACES === "1") {
    await checkVirtualDesktops(win, probe);
    return;
  }

  await check("A/B: a finished response is a notification of the system with the chat title and the start of its last message", async () => {
    const result = await notify("response", { conversationId: CHATS.response, title: "Prova notifiche – risposta", body: "**Fatto**: ho aggiornato `main.js` e tutti i test passano." });
    assert.equal(result.shown, true, JSON.stringify(result));
    assert.equal(result.via, "helper", "YAAM started from source notifies through its helper");
    assert.equal(result.body, "Fatto: ho aggiornato main.js e tutti i test passano.");
    if (result.pending) {
      const limit = Number(process.env.YAAM_LIVE_CHECK_WAIT_MS || 120000);
      process.stdout.write(`WAIT macOS is asking whether "YAAM" may send notifications: choose Allow (waiting up to ${Math.round(limit / 1000)} s)\n`);
      await until(async () => !["notDetermined", "unknown", ""].includes(await page("window.YAAM.getNotificationStatus()")), "the answer to macOS", limit).catch(() => {});
    }
    const status = await page("window.YAAM.getNotificationStatus()");
    assert.ok(["authorized", "provisional"].includes(status), `macOS does not let YAAM notify (status: ${status}): allow YAAM in System Settings › Notifications`);
    return `status ${status}`;
  });

  await check("G: a request waiting for the person is a notification with a summary", async () => {
    const result = await notify("interaction", { conversationId: CHATS.request, title: "Prova notifiche – richiesta", body: "Approvazione richiesta: Bash — Esegui i test · npm test" });
    assert.equal(result.shown, true, JSON.stringify(result));
    assert.equal(result.body, "Approvazione richiesta: Bash — Esegui i test · npm test");
  });

  await check("F: the notifications of several chats accumulate in Notification Center", async () => {
    await notify("response", { conversationId: CHATS.other, title: "Prova notifiche – altra chat", body: "Un'altra chat ha risposto." });
    await wait(800);
    const items = await probe.delivered();
    assert.ok(items, "the helper lists its notifications");
    for (const item of items) shownIds.push(item.id);
    const chats = new Set(items.map(item => item.conversationId));
    for (const id of Object.values(CHATS)) assert.ok(chats.has(id), `${id} is in Notification Center: ${JSON.stringify(items)}`);
    return `${items.length} notifications`;
  });

  await check("D: minimized, YAAM is in the background: 'Only when YAAM is in the background' notifies", async () => {
    await page(`window.YAAM.setNotifications("background")`);
    win.minimize();
    await until(() => win.isMinimized(), "the window to minimize", 5000);
    await wait(600);
    const result = await notify("response", { conversationId: CHATS.response, title: "Prova notifiche – risposta", body: "Notifica con YAAM minimizzato." });
    assert.equal(result.shown, true, JSON.stringify(result));
  });

  await check("C: a window that no screen shows (minimized here, like one on another Space) is off screen for the window server", async () => {
    const windowId = /^window:(\d+):/.exec(win.getMediaSourceId())?.[1];
    const state = await probe.windowState(windowId);
    // A minimized window is not even listed; one on another Space is listed off screen.
    assert.equal(state?.onScreen, false, JSON.stringify(state));
  });

  await check("E: a click restores the minimized window, brings YAAM forward and opens the chat with its pending requests", async () => {
    await page(`window.YAAMChat.openChat(${JSON.stringify(CHATS.other)})`);
    const items = await probe.delivered();
    const request = items?.find(item => item.conversationId === CHATS.request);
    assert.ok(request, "the request's notification is delivered");
    const clicked = await probe.testClick(request.id);
    assert.equal(clicked.ok, true, JSON.stringify(clicked));
    await until(() => !win.isMinimized() && win.isVisible(), "the window to come back", 8000);
    await until(() => page(`window.YAAMChat.active()?.chat?.id === ${JSON.stringify(CHATS.request)}`), "the chat of the notification to open", 8000);
    assert.equal(await page(`document.getElementById("nav-chat").classList.contains("menu-active")`), true);
    await wait(600);
    return `focused: ${win.isFocused()}`;
  });

  await check("C/D: with the window focused and on screen, 'Only when YAAM is in the background' stays quiet; 'Always' still notifies", async () => {
    if (!win.isFocused()) {
      win.focus();
      await wait(800);
    }
    if (!win.isFocused()) return { skip: "macOS did not give the focus to the test window (another application kept it)" };
    const quiet = await notify("response", { conversationId: CHATS.response, title: "Prova notifiche – risposta", body: "Non dovrebbe comparire." });
    assert.deepEqual(quiet, { shown: false, reason: "focused" });
    await page(`window.YAAM.setNotifications("always")`);
    const loud = await notify("response", { conversationId: CHATS.response, title: "Prova notifiche – risposta", body: "Sempre: compare anche con YAAM in primo piano." });
    assert.equal(loud.shown, true, JSON.stringify(loud));
  });

  await check("D: hidden, YAAM is in the background again", async () => {
    await page(`window.YAAM.setNotifications("background")`);
    win.hide();
    await wait(600);
    const result = await notify("response", { conversationId: CHATS.response, title: "Prova notifiche – risposta", body: "Notifica con la finestra nascosta." });
    assert.equal(result.shown, true, JSON.stringify(result));
    win.show();
  });

  await page(`window.YAAM.setNotifications("always")`);
  await check("H: clicking Y removes X/Y of that chat from Notification Center and preserves the other chat", async () => {
    await page(`window.YAAMChat.openChat(${JSON.stringify(CHATS.other)})`);
    await notify("response", { conversationId: CHATS.other, title: "Altra chat", body: "Da conservare" });
    await notify("response", { conversationId: CHATS.response, title: "Chat A", body: "X precedente" });
    await notify("response", { conversationId: CHATS.response, title: "Chat A", body: "Y recente" });
    await until(async () => (await probe.delivered())?.some(item => item.body === "Y recente"), "Y delivered");
    const before = await probe.delivered();
    const target = before.find(item => item.body === "Y recente");
    const other = before.find(item => item.body === "Da conservare");
    assert.ok(other);
    await page(`document.getElementById("nav-code").click()`);
    assert.equal((await probe.testClick(target.id)).ok, true);
    await until(() => page(`window.YAAMChat.active()?.chat?.id === ${JSON.stringify(CHATS.response)}`), "clicked chat opened");
    await until(async () => !(await probe.delivered())?.some(item => item.conversationId === CHATS.response), "X and Y removed from OS");
    assert.ok((await probe.delivered()).some(item => item.id === other.id), "the chat briefly displayed while switching sections must keep its notifications");
  });

  await check("I: direct opening clears accumulated and earlier-client notifications, preserving another project and later responses", async () => {
    const earlier = createMacNotifierClient({ bundle: helperBundle(), socketPath: helperSocketPath(), clientId: `earlier-${process.pid}`, getProject: () => projectKey });
    const foreign = createMacNotifierClient({ bundle: helperBundle(), socketPath: helperSocketPath(), clientId: `foreign-${process.pid}`, getProject: () => `${projectKey}-other` });
    try {
      await earlier.show({ id: `legacy-${process.pid}`, conversationId: CHATS.response, title: "Sessione precedente", body: "Legacy", thread: CHATS.response });
      await foreign.show({ id: `foreign-${process.pid}`, conversationId: CHATS.response, title: "Altro progetto", body: "Da conservare", thread: CHATS.response });
      await earlier.close();
      await notify("response", { conversationId: CHATS.response, title: "Chat A", body: "Da leggere" });
      await until(async () => (await probe.delivered())?.some(item => item.id === `legacy-${process.pid}`), "legacy notification delivered");
      await page(`window.YAAM.setNotifications("never")`);
      await page(`window.YAAMChat.openChat(${JSON.stringify(CHATS.response)})`);
      await until(async () => !(await probe.delivered())?.some(item => item.conversationId === CHATS.response), "direct opening clears even in Never mode");
      assert.ok((await foreign.delivered()).some(item => item.id === `foreign-${process.pid}`), "same chat ID in another project is preserved");
      assert.ok((await probe.delivered()).some(item => item.conversationId === CHATS.other), "other chat is preserved");
      await page(`window.YAAM.setNotifications("always")`);
      await notify("response", { conversationId: CHATS.response, title: "Chat A", body: "Risposta successiva" });
      await until(async () => (await probe.delivered())?.some(item => item.body === "Risposta successiva"), "later response survives");
    } finally {
      await earlier.close();
      await foreign.removeChat(CHATS.response);
      await foreign.close();
    }
  });

  await check("L: the specific error reaches Notification Center without stripping diagnostic syntax", async () => {
    const body = "EACCES <workspace>: build/__cache__/*.o";
    const result = await notify("response", { conversationId: CHATS.response, title: "Errore specifico", body, isError: true });
    assert.equal(result.body, body);
    await until(async () => (await probe.delivered())?.some(item => item.body === body), "specific error delivered");
  });
  await probe.close();
}

main().catch(error => { failures.push("harness"); process.stderr.write(`${error.stack}\n`); }).finally(async () => {
  // The helper's own account of the clicks, when it was started with --log.
  const log = process.env.YAAM_LIVE_CHECK_HELPER_LOG;
  if (log && fs.existsSync(log)) process.stdout.write(`HELPER LOG\n${fs.readFileSync(log, "utf8")}`);
  try {
    const probe = createMacNotifierClient({ bundle: helperBundle(), socketPath: helperSocketPath(), clientId: `live-check-cleanup-${process.pid}`, getProject: () => projectKey });
    const items = process.platform === "darwin" ? await probe.delivered() : null;
    if (items?.length) probe.remove(items.map(item => item.id));
    await wait(300);
    probe.close();
  } catch { /* nothing to withdraw */ }
  process.stdout.write(`${failures.length ? `FAILED ${failures.length}` : "ALL PASSED"}${skipped.length ? ` (skipped ${skipped.length})` : ""}\n`);
  harness.cleanup();
  harness.app.exit(failures.length ? 1 : 0);
});
