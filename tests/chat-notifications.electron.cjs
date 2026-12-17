/* End-to-end test of the chat notifications in the real application: real
 * main process, preload and IPC inside an isolated HOME (see
 * code-editor-app.cjs). Electron's Notification is replaced by a recorder, so
 * nothing reaches the desktop; the window stays hidden and unfocused.
 * Run: node_modules/.bin/electron tests/chat-notifications.electron.cjs
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { launch } = require("./code-editor-app.cjs");

const app = launch({ files: { "notes.txt": "ciao\n" } });
const { page, until, native } = app;
const failures = [];
let win;

async function test(name, run) {
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${error.stack}\n`); }
}

const settingsFile = () => JSON.parse(fs.readFileSync(path.join(app.home, ".YAAM", "YAAM-general-settings.json"), "utf8"));
const shown = () => native.notifications.map(item => { const { id, groupId, ...options } = item.options; return options; });
const report = payload => page(`window.YAAM.notifyResponse(${JSON.stringify(payload)})`);
const request = payload => page(`window.YAAM.notifyInteraction(${JSON.stringify(payload)})`);

async function main() {
  win = await app.start();

  await test("by default a finished response becomes one native notification with the chat title and a plain one-line body", async () => {
    assert.equal(await page("window.YAAM.getSettingsSync().notifications"), "always");
    assert.equal(settingsFile().notifications, undefined, "reading the legacy preference does not rewrite it");
    const result = await report({ conversationId: "chat-abc", title: "  Chat di prova ", body: "Ecco  la\n**risposta**\tcompleta." });
    assert.deepEqual(result, { shown: true, via: "native", title: "Chat di prova", body: "Ecco la risposta completa." });
    assert.deepEqual(shown(), [{ title: "Chat di prova", body: "Ecco la risposta completa.", silent: false }]);
    assert.match(native.notifications[0].options.id, /^yaam-[0-9a-f]{8}-[0-9a-z]+-[0-9a-z]+$/);
  });

  await test("a request waiting for the person notifies too, with its summary kept as written", async () => {
    const result = await request({ conversationId: "chat-req", title: "Chat con richiesta", body: "Approvazione richiesta: Bash — rm -rf build/__pycache__" });
    assert.deepEqual(result, { shown: true, via: "native", title: "Chat con richiesta", body: "Approvazione richiesta: Bash — rm -rf build/__pycache__" });
    assert.equal((await request({ conversationId: "chat-req", title: "t", body: "" })).body, "Your input is needed");
  });

  await test("the clear-chat IPC removes only the selected chat's notifications and preserves exact error text", async () => {
    const first = native.notifications.length;
    await report({ conversationId: "chat-clear", title: "A", body: "old" });
    await request({ conversationId: "chat-keep", title: "B", body: "keep" });
    const body = "EACCES <workspace>: build/__cache__/*.o";
    assert.equal((await report({ conversationId: "chat-clear", title: "A", body, isError: true })).body, body);
    const result = await page(`window.YAAM.clearChatNotifications("chat-clear")`);
    assert.equal(result.ok, true);
    assert.deepEqual(native.notifications.slice(first).map(item => !!item.closed), [true, false, true]);
    assert.equal((await page(`window.YAAM.clearChatNotifications("../other")`)).ok, false);
  });

  await test("the preference is saved to the general settings and applied at once: background shows while hidden and unfocused, never shows nothing", async () => {
    const before = native.notifications.length;
    let settings = await page(`window.YAAM.setNotifications("background")`);
    assert.equal(settings.notifications, "background");
    assert.equal(settingsFile().notifications, "background");
    assert.equal(win.isFocused(), false, "a hidden window is not focused");
    assert.equal(win.isVisible(), false);
    assert.equal((await report({ conversationId: "chat-abc", title: "Sfondo", body: "b" })).shown, true);
    assert.equal((await request({ conversationId: "chat-abc", title: "Sfondo", body: "richiesta" })).shown, true);
    settings = await page(`window.YAAM.setNotifications("never")`);
    assert.equal(settingsFile().notifications, "never");
    assert.deepEqual(await report({ conversationId: "chat-abc", title: "Mai", body: "b" }), { shown: false, reason: "never" });
    assert.deepEqual(await request({ conversationId: "chat-abc", title: "Mai", body: "b" }), { shown: false, reason: "never" });
    assert.equal(native.notifications.length, before + 2);
    await assert.rejects(page(`window.YAAM.setNotifications("loud")`), /Invalid notification setting/);
    assert.equal(settingsFile().notifications, "never", "an invalid value changes nothing");
    await page(`window.YAAM.setNotifications("always")`);
    assert.equal(await page("window.YAAM.getSettingsSync().notifications"), "always");
    assert.equal(settingsFile().notifications, "always");
  });

  await test("notifications of several chats accumulate and each click brings the window back and opens its own chat in the Chat section", async () => {
    await page(`(() => {
      window.__opened = [];
      window.YAAMChat.openChat = async id => { window.__opened.push(id); };
      document.getElementById("nav-code").click();
    })()`);
    assert.equal(await page(`document.getElementById("nav-chat").classList.contains("menu-active")`), false);
    const first = native.notifications.length;
    await report({ conversationId: "chat-one", title: "Prima", body: "Fatto." });
    await request({ conversationId: "chat-two", title: "Seconda", body: "Serve un'approvazione." });
    await report({ conversationId: "chat-three", title: "Terza", body: "Anche qui." });
    const [one, two, three] = native.notifications.slice(first);
    assert.equal(new Set([one, two, three].map(item => item.options.id)).size, 3, "each notification keeps its own identifier");
    two.click();
    await until(() => page(`window.__opened.length === 1`), "the chat to be opened");
    one.click();
    three.click();
    three.click();
    await until(() => page(`window.__opened.length === 3`), "the other chats to be opened");
    await app.wait(150);
    assert.deepEqual(await page(`window.__opened`), ["chat-two", "chat-one", "chat-three"], "a repeated click counts once");
    assert.equal(await page(`document.getElementById("nav-chat").classList.contains("menu-active")`), true, "the Chat section is shown");
    // Unsafe ids never reach the renderer.
    await report({ conversationId: "../evil", title: "x", body: "y" });
    native.notifications.at(-1).click();
    await app.wait(150);
    assert.equal((await page(`window.__opened`)).length, 3);
  });

  await test("a click on a request's notification scrolls the chat's pending requests into view", async () => {
    const payloads = [];
    const original = win.webContents.send.bind(win.webContents);
    win.webContents.send = (channel, ...args) => { if (channel === "chat:open") payloads.push(args[0]); return original(channel, ...args); };
    await request({ conversationId: "chat-four", title: "Quarta", body: "Domanda" });
    native.notifications.at(-1).click();
    await report({ conversationId: "chat-five", title: "Quinta", body: "Risposta" });
    native.notifications.at(-1).click();
    win.webContents.send = original;
    assert.deepEqual(payloads, [{ conversationId: "chat-four", reveal: "requests" }, { conversationId: "chat-five" }]);
  });

  await test("texts are bounded and empty bodies get a localized default", async () => {
    const result = await report({ conversationId: "chat-abc", title: "t".repeat(200), body: "" });
    assert.equal(result.title.length, 80);
    assert.equal(result.body, "Response ready");
    await page(`window.YAAM.setLanguage("it")`);
    assert.equal((await report({ conversationId: "chat-abc", title: "Italiano", body: "   " })).body, "Risposta pronta");
    assert.equal((await request({ conversationId: "chat-abc", title: "Italiano", body: "" })).body, "È necessaria una tua risposta");
    await page(`window.YAAM.setLanguage("en")`);
    // A system without notifications is covered by the unit tests: on macOS the
    // helper or the scripting fallback would reach the real desktop from here.
  });

  await test("the notification status is empty without the macOS helper, and Settings keeps its warning hidden", async () => {
    assert.equal(await page(`window.YAAM.getNotificationStatus()`), "");
  });

  await test("no script errors were reported", async () => {
    assert.deepEqual(native.consoleErrors, []);
  });

  await test("the test notification crosses the real preload and IPC, bypasses the saved mode and is localized", async () => {
    assert.equal(await page(`window.YAAM.platform`), process.platform);
    await page(`window.YAAM.setLanguage("it")`);
    for (const mode of ["never", "background"]) {
      await page(`window.YAAM.setNotifications(${JSON.stringify(mode)})`);
      const before = native.notifications.length;
      const result = await page(`window.YAAM.sendTestNotification()`);
      assert.equal(result.shown, true);
      assert.equal(result.title, "Notifica di test YAAM");
      assert.equal(result.body, "Questa è una notifica di test di YAAM.");
      assert.equal(native.notifications.length, before + 1);
      assert.equal(settingsFile().notifications, mode);
    }
    assert.equal(await page(`window.YAAM.openNotificationSettings()`), false, "unknown permission must not open system settings");
  });
}

main().catch(error => { failures.push("harness"); process.stderr.write(`${error.stack}\n`); }).finally(() => {
  process.stdout.write(`${failures.length ? `FAILED ${failures.length}` : "ALL PASSED"}\n`);
  app.cleanup();
  app.app.exit(failures.length ? 1 : 0);
});
