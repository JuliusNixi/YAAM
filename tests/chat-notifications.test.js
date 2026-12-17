const test = require("node:test");
const assert = require("node:assert/strict");
const { appleScriptString, createChatNotifier, isValidNotificationMode, launchArguments, notificationBody, notificationGroup, parseLaunchArguments, plainLine, toastXml } = require("../src/main/chat-notifications");

// A stand-in for Electron's Notification: records what would reach the OS and
// reports "show", or "failed" as macOS does for YAAM started from source.
function fakeNotification({ supported = true, fail = null } = {}) {
  const shown = [];
  class Notification {
    constructor(options) { this.options = options; this.handlers = {}; }
    static isSupported() { return supported; }
    on(event, handler) { this.handlers[event] = handler; }
    show() {
      shown.push(this);
      const failure = typeof fail === "function" ? fail(this.options) : fail;
      if (failure) this.handlers.failed?.({}, failure);
      else this.handlers.show?.();
    }
    click() { this.handlers.click?.(); }
    close(reason) { if (!reason) this.closed = true; this.handlers.close?.({ reason }); }
  }
  return { Notification, shown };
}

function notifier(overrides = {}) {
  const fake = fakeNotification(overrides);
  const calls = { opened: [], focused: 0, scripted: [], helper: [], removed: [] };
  let time = overrides.time ?? 1000;
  const api = createChatNotifier({
    Notification: fake.Notification,
    t: key => `${key}!`,
    getMode: () => overrides.mode ?? "always",
    isForeground: async () => overrides.foreground ?? false,
    openChat: (id, options) => calls.opened.push([id, options.kind]),
    focusWindow: () => { calls.focused += 1; },
    projectKey: () => overrides.project ?? "p1",
    platform: overrides.platform ?? "linux",
    windowsAppId: "YAAM-test",
    clearWindows: async scope => { calls.removed.push(scope); return { ok: true }; },
    osascript: async (title, body) => { if (overrides.scriptFails) throw new Error("osascript missing"); calls.scripted.push({ title, body }); },
    macHelper: overrides.helper === null ? null : {
      available: () => overrides.helperAvailable ?? true,
      show: async payload => { calls.helper.push(payload); return overrides.helperResult ?? { ok: true }; },
      removeChat: async (conversationId, project) => { calls.removed.push({ conversationId, project }); return { ok: true }; },
    },
    showTimeoutMs: 20,
    now: () => time,
  });
  return { api, fake, calls, advance: ms => { time += ms; } };
}

test("a finished response becomes a native notification: the chat title and the start of its last message as plain text", async () => {
  const { api, fake, calls } = notifier();
  const result = await api.notify({ conversationId: "chat-1", title: "  Piano di lavoro ", body: "# Fatto\n\nEcco il **riepilogo** di `npm test`:\n\n- uno\n- [due](https://x.y)\t\ttre" });
  assert.deepEqual(result, { shown: true, via: "native", title: "Piano di lavoro", body: "Fatto Ecco il riepilogo di npm test: uno due tre" });
  assert.equal(fake.shown.length, 1);
  assert.match(fake.shown[0].options.id, /^yaam-[0-9a-f]{8}-[0-9a-z]+-1$/);
  assert.deepEqual({ ...fake.shown[0].options, id: "" }, { id: "", title: "Piano di lavoro", body: "Fatto Ecco il riepilogo di npm test: uno due tre", silent: false });
  fake.shown[0].click();
  assert.deepEqual(calls.opened, [["chat-1", "response"]]);
  assert.equal(calls.focused, 1);
});

test("explicit tests use native delivery on every platform even with automatic notifications disabled or focused", async () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    for (const mode of ["always", "background", "never"]) {
      const { api, fake, calls } = notifier({ platform, mode, foreground: true });
      const result = await api.notifyTest();
      assert.equal(result.shown, true);
      assert.equal(result.via, "native");
      assert.equal(result.title, "YAAM test notification!");
      assert.equal(result.body, "This is a YAAM test notification.!");
      assert.equal(fake.shown.length, 1);
      fake.shown[0].click();
      assert.equal(calls.focused, 1);
      assert.deepEqual(calls.opened, [], "a test has no chat to open");
      if (mode !== "always") assert.equal((await api.notify({ title: "Chat" })).shown, false);
    }
  }
});

test("explicit tests preserve macOS helper permission denial and pending authorization", async () => {
  for (const helperResult of [{ ok: false, reason: "denied" }, { ok: true, pending: true }]) {
    const { api, calls } = notifier({ platform: "darwin", supported: false, mode: "never", helperResult });
    const result = await api.notifyTest();
    assert.equal(result.via, "helper");
    assert.equal(result.shown, helperResult.ok);
    assert.equal(result.reason, helperResult.reason);
    assert.equal(result.pending, helperResult.pending);
    assert.equal(calls.helper.length, 1);
    assert.equal(calls.helper[0].conversationId, "");
    assert.deepEqual(calls.scripted, [], "a denied test must not bypass OS permission");
  }
});

test("a request that waits for the person notifies with its summary as written, never read as Markdown", async () => {
  const { api, fake, calls } = notifier();
  const result = await api.notify({ kind: "interaction", conversationId: "chat-2", title: "Rifattorizzazione", body: "Approvazione richiesta: Bash — rm -rf build/__pycache__ *.o" });
  assert.equal(result.body, "Approvazione richiesta: Bash — rm -rf build/__pycache__ *.o");
  fake.shown[0].click();
  assert.deepEqual(calls.opened, [["chat-2", "interaction"]]);
  assert.equal((await api.notify({ kind: "interaction", conversationId: "chat-2", title: "t", body: "" })).body, "Your input is needed!");
  assert.equal((await api.notify({ kind: "strange", conversationId: "chat-2", title: "t", body: "" })).body, "Response ready!");
});

test("texts are bounded and fall back to the app name and a localized default", async () => {
  const { api, fake } = notifier();
  const result = await api.notify({ conversationId: "chat-1", title: "x".repeat(300), body: "y".repeat(500) });
  assert.equal(result.title.length, 80);
  assert.ok(result.title.endsWith("…"));
  assert.equal(result.body.length, 200);
  assert.deepEqual(await api.notify({ conversationId: "chat-2", title: String.fromCharCode(0, 7), body: "   " }), { shown: true, via: "native", title: "YAAM", body: "Response ready!" });
  assert.equal(fake.shown.length, 2);
  assert.equal(plainLine(`a${String.fromCharCode(0x2028)}b\r\nc`, 10), "a b c");
  assert.equal(notificationBody("response", "```js\nconst a = 1;\n```\nfine"), "const a = 1; fine");
  assert.equal(notificationBody("interaction", "**non** Markdown"), "**non** Markdown");
});

test("the preference decides: always, only while YAAM is in the background, or never", async () => {
  // Always: even with YAAM in the foreground.
  assert.equal((await notifier({ mode: "always", foreground: true }).api.notify({ title: "t", body: "b" })).shown, true);
  assert.deepEqual(await notifier({ mode: "background", foreground: true }).api.notify({ title: "t", body: "b" }), { shown: false, reason: "focused" });
  // Background: not focused, minimized or on another virtual desktop (isForeground false).
  assert.equal((await notifier({ mode: "background", foreground: false }).api.notify({ title: "t", body: "b" })).shown, true);
  assert.deepEqual(await notifier({ mode: "never" }).api.notify({ title: "t", body: "b" }), { shown: false, reason: "never" });
  assert.deepEqual(await notifier({ mode: "sometimes" }).api.notify({ title: "t", body: "b" }), { shown: false, reason: "invalid-mode" });
  assert.deepEqual([...["always", "background", "never", "sometimes", "", undefined]].map(isValidNotificationMode), [true, true, true, false, false, false]);
  // The reporting window's own state wins over the default one; a failing check counts as background.
  const { api } = notifier({ mode: "background", foreground: false });
  assert.deepEqual(await api.notify({ title: "t", body: "b" }, { isForeground: async () => true }), { shown: false, reason: "focused" });
  assert.equal((await api.notify({ title: "t", body: "b" }, { isForeground: async () => { throw new Error("gone"); } })).shown, true);
});

test("notifications accumulate: each has its own id, stays referenced and opens its own chat, once", async () => {
  const { api, fake, calls, advance } = notifier();
  await api.notify({ conversationId: "chat-a", title: "A", body: "uno" });
  await api.notify({ conversationId: "chat-b", title: "B", body: "due" });
  await api.notify({ kind: "interaction", conversationId: "chat-c", title: "C", body: "tre" });
  assert.equal(new Set(fake.shown.map(item => item.options.id)).size, 3);
  assert.equal(api.retained, 3, "the objects stay referenced until clicked");
  fake.shown[1].click();
  fake.shown[1].click();
  fake.shown[0].click();
  assert.deepEqual(calls.opened, [["chat-b", "response"], ["chat-a", "response"]]);
  assert.equal(calls.focused, 2);
  assert.equal(api.retained, 1);
  // Dismissed by the person: released. Timed out (Windows keeps it in the Action Center): kept.
  fake.shown[2].close("timedOut");
  assert.equal(api.retained, 1);
  fake.shown[2].close("userCanceled");
  assert.equal(api.retained, 0);
  advance(10000);
  // A click that arrives after the release still opens nothing twice and focuses.
  fake.shown[2].click();
  assert.equal(calls.focused, 3);
});

test("the context of the reporting window receives the click; an invalid chat id opens nothing", async () => {
  const { api, fake, calls } = notifier();
  const window = { focused: 0, opened: [] };
  await api.notify({ conversationId: "chat-x", title: "t", body: "b" }, { focusWindow: () => { window.focused += 1; }, openChat: (id, options) => window.opened.push([id, options.kind]) });
  fake.shown[0].click();
  assert.deepEqual(window, { focused: 1, opened: [["chat-x", "response"]] });
  assert.deepEqual(calls.opened, []);
  await api.notify({ conversationId: "../etc/passwd", title: "t", body: "b" });
  fake.shown[1].click();
  assert.deepEqual(calls.opened, [], "an invalid id opens nothing");
  assert.equal(calls.focused, 1, "the window is still brought to the front");
});

test("a platform that never reports the notification as shown still counts it as delivered", async () => {
  const fake = fakeNotification();
  fake.Notification.prototype.show = function () { fake.shown.push(this); };
  const api = createChatNotifier({ Notification: fake.Notification, getMode: () => "always", platform: "linux", showTimeoutMs: 10 });
  assert.deepEqual(await api.notify({ title: "t", body: "b" }), { shown: true, via: "native", title: "t", body: "b" });
});

test("an operating system without notifications and a failing show are handled quietly", async () => {
  assert.deepEqual(await notifier({ supported: false }).api.notify({ title: "t", body: "b" }), { shown: false, reason: "unsupported" });
  const broken = createChatNotifier({ Notification: class { constructor() { throw new Error("no daemon"); } }, getMode: () => "always", platform: "linux" });
  assert.deepEqual(await broken.notify({ title: "t", body: "b" }), { shown: false, reason: "failed", detail: "no daemon" });
  const failing = notifier({ fail: new Error("refused") });
  assert.deepEqual(await failing.api.notify({ title: "t", body: "b" }), { shown: false, reason: "failed", detail: "refused" });
  assert.equal(failing.api.retained, 0);
  const none = createChatNotifier({ Notification: null, getMode: () => "always", platform: "linux" });
  assert.deepEqual(await none.notify({ title: "t", body: "b" }), { shown: false, reason: "unsupported" });
});

test("Windows: the toast carries its chat in the launch arguments; a toast of an earlier session opens its chat", async () => {
  const { api, fake, calls } = notifier({ platform: "win32" });
  const result = await api.notify({ conversationId: "chat-w", title: "Titolo <&>", body: "Corpo \"citato\"" });
  assert.equal(result.shown, true);
  const { id, toastXml: xml } = fake.shown[0].options;
  assert.ok(id.length <= 64, "a toast tag has at most 64 characters");
  assert.equal(xml, toastXml({ title: "Titolo <&>", body: "Corpo \"citato\"", launch: `type=click&tag=${id}&yaam=1&chat=chat-w&project=p1&kind=response` }));
  assert.match(xml, /<text>Titolo &lt;&amp;&gt;<\/text><text>Corpo &quot;citato&quot;<\/text>/);
  assert.match(xml, /launch="type=click&amp;tag=/);
  // The same click through the process and through the activator counts once.
  fake.shown[0].click();
  assert.equal(api.handleActivation({ type: "click", arguments: launchArguments({ id, conversationId: "chat-w", project: "p1", kind: "response" }) }), false);
  assert.deepEqual(calls.opened, [["chat-w", "response"]]);
  // After a restart: no object, the arguments suffice. Another project's chat only focuses.
  assert.equal(api.handleActivation({ arguments: "type=click&tag=yaam-old-1&yaam=1&chat=chat-old&project=p1&kind=interaction" }), true);
  assert.equal(api.handleActivation({ arguments: "type=click&tag=yaam-old-2&yaam=1&chat=chat-other&project=p2" }), true);
  assert.equal(api.handleActivation({ arguments: "" }), false, "an activation without YAAM's data only focuses");
  assert.deepEqual(calls.opened, [["chat-w", "response"], ["chat-old", "interaction"]]);
  assert.equal(calls.focused, 4);
  assert.deepEqual(parseLaunchArguments("a=1&b=&=x&c=3"), { a: "1", b: "", c: "3" });
});

test("Windows: a toast the system refuses with the launch arguments is shown again without them", async () => {
  const { api, fake } = notifier({ platform: "win32", fail: options => options.toastXml ? new Error("XML") : null });
  const result = await api.notify({ conversationId: "chat-w", title: "t", body: "b" });
  assert.deepEqual(result, { shown: true, via: "native", title: "t", body: "b" });
  assert.equal(fake.shown.length, 2);
  assert.equal(fake.shown[1].options.toastXml, undefined);
});

test("macOS: a refusal of YAAM started from source switches to the notification helper for the rest of the session", async () => {
  const { api, fake, calls } = notifier({ platform: "darwin", fail: new Error("UNErrorDomain 1") });
  const first = await api.notify({ conversationId: "chat-1", title: "Chat", body: "**Fatto**" });
  assert.deepEqual(first, { shown: true, via: "helper", title: "Chat", body: "Fatto" });
  assert.equal(api.macNativeRefused, true);
  await api.notify({ kind: "interaction", conversationId: "chat-1", title: "Chat", body: "Serve una risposta" });
  assert.equal(fake.shown.length, 1, "the native path is not tried again");
  assert.deepEqual(calls.helper.map(({ id, ...rest }) => rest), [
    { title: "Chat", body: "Fatto", project: "p1", conversationId: "chat-1", kind: "response", thread: notificationGroup("p1", "chat-1"), sound: true },
    { title: "Chat", body: "Serve una risposta", project: "p1", conversationId: "chat-1", kind: "interaction", thread: notificationGroup("p1", "chat-1"), sound: true },
  ]);
  // The helper reports the click; the entry of the notification knows its chat.
  assert.equal(api.helperClick({ id: calls.helper[1].id, conversationId: "ignored" }), true);
  assert.deepEqual(calls.opened, [["chat-1", "interaction"]]);
  // A notification of an earlier session: the helper's data, checked against the project.
  api.helperClick({ id: "yaam-old-1", conversationId: "chat-9", project: "p1", kind: "response" });
  api.helperClick({ id: "yaam-old-2", conversationId: "chat-8", project: "other" });
  assert.deepEqual(calls.opened, [["chat-1", "interaction"], ["chat-9", "response"]]);
  assert.equal(calls.focused, 3);
  assert.deepEqual(calls.scripted, []);
});

test("macOS: while the system asks, the notification is pending; a refusal in System Settings is respected", async () => {
  assert.deepEqual(await notifier({ platform: "darwin", supported: false, helperResult: { ok: true, pending: true } }).api.notify({ title: "t", body: "b" }),
    { shown: true, via: "helper", title: "t", body: "b", pending: true });
  const denied = notifier({ platform: "darwin", supported: false, helperResult: { ok: false, reason: "denied" } });
  assert.deepEqual(await denied.api.notify({ title: "t", body: "b" }), { shown: false, reason: "denied", via: "helper" });
  assert.deepEqual(denied.calls.scripted, [], "no other way around the person's choice");
});

test("macOS: without the helper the scripting API shows the texts (no click); a failing osascript is reported", async () => {
  const missing = notifier({ platform: "darwin", fail: new Error("no"), helperAvailable: false });
  assert.deepEqual(await missing.api.notify({ conversationId: "chat-1", title: "Chat", body: "Fatto" }), { shown: true, via: "osascript", title: "Chat", body: "Fatto" });
  assert.deepEqual(missing.calls.scripted, [{ title: "Chat", body: "Fatto" }]);
  assert.equal(missing.api.retained, 0);
  const broken = notifier({ platform: "darwin", fail: new Error("no"), helperResult: { ok: false, reason: "unavailable" } });
  assert.equal((await broken.api.notify({ title: "t", body: "b" })).via, "osascript");
  const noHelper = notifier({ platform: "darwin", supported: false, helper: null });
  assert.equal((await noHelper.api.notify({ title: "t", body: "b" })).via, "osascript");
  const result = await notifier({ platform: "darwin", fail: new Error("no"), helperAvailable: false, scriptFails: true }).api.notify({ title: "t", body: "b" });
  assert.deepEqual(result, { shown: false, reason: "failed", detail: "osascript missing" });
  // Other systems never use the helper or the scripting API.
  const linux = notifier({ platform: "linux", fail: new Error("no") });
  assert.equal((await linux.api.notify({ title: "t", body: "b" })).reason, "failed");
  assert.deepEqual(linux.calls.helper, []);
  assert.equal(appleScriptString('Titolo "quoted" \\ fine'), '"Titolo \\"quoted\\" \\\\ fine"');
});

for (const platform of ["win32", "linux", "darwin"]) {
  test(`${platform}: clicking Y removes X and Y of its chat, preserving other chats; direct opening does the same even in Never mode`, async () => {
    const { api, fake } = notifier({ platform });
    for (const conversationId of ["chat-a", "chat-b", "chat-a"]) await api.notify({ conversationId, title: conversationId, body: "ok" });
    fake.shown[0].close("timedOut");
    fake.shown[2].click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fake.shown.map(item => !!item.closed), [true, false, true]);
    assert.equal(api.retained, 1);
    await api.clearChat("chat-b");
    assert.ok(fake.shown[1].closed);
    assert.equal(api.retained, 0);
    const disabled = notifier({ platform, mode: "never" });
    assert.equal((await disabled.api.clearChat("chat-a")).ok, true);
    assert.equal((await api.clearChat("../other")).ok, false);
  });
}

test("dismissal preserves the same chat ID in another project, and retains more than 200 notifications for closing", async () => {
  const fake = fakeNotification();
  let project = "p1";
  const api = createChatNotifier({ Notification: fake.Notification, platform: "linux", getMode: () => "always", projectKey: () => project });
  for (let i = 0; i < 205; i++) await api.notify({ conversationId: "chat-a", body: "old" });
  project = "p2";
  await api.notify({ conversationId: "chat-a", body: "other project" });
  await api.clearChat("chat-a", "p1");
  assert.ok(fake.shown.slice(0, 205).every(item => item.closed));
  assert.equal(fake.shown.at(-1).closed, undefined);
  assert.equal(api.retained, 1);
});

test("an opening clears a notification in flight and preserves the response requested after it", async () => {
  const fake = fakeNotification();
  let finish;
  fake.Notification.prototype.show = function () { fake.shown.push(this); finish = () => this.handlers.show(); };
  const api = createChatNotifier({ Notification: fake.Notification, platform: "linux", getMode: () => "always", showTimeoutMs: 2000 });
  const old = api.notify({ conversationId: "chat-a", body: "old" });
  await new Promise(resolve => setImmediate(resolve));
  const clearing = api.clearChat("chat-a");
  const next = api.notify({ conversationId: "chat-a", body: "new" });
  finish();
  await old;
  await clearing;
  await new Promise(resolve => setImmediate(resolve));
  finish();
  await next;
  assert.deepEqual(fake.shown.map(item => !!item.closed), [true, false]);
});

test("clearing a queued notification prevents delivery; removal failure does not block future notifications", async () => {
  const fake = fakeNotification();
  const api = createChatNotifier({ Notification: fake.Notification, platform: "win32", getMode: () => "always", windowsAppId: "app", clearWindows: async () => { throw Error("unavailable"); } });
  const sending = api.notify({ conversationId: "chat-a", body: "old" });
  const clearing = api.clearChat("chat-a");
  assert.deepEqual(await sending, { shown: false, reason: "chat-opened" });
  assert.equal((await clearing).ok, false);
  assert.equal((await api.notify({ conversationId: "chat-a", body: "next" })).shown, true);
  assert.equal(fake.shown.length, 1);
});

test("macOS native history, helper history and Windows history are cleared with the correct project/chat scope", async () => {
  const groups = [];
  const fake = fakeNotification();
  fake.Notification.removeGroup = group => groups.push(group);
  const api = createChatNotifier({ Notification: fake.Notification, platform: "darwin", projectKey: () => "p1", getMode: () => "always" });
  await api.clearChat("chat-a");
  assert.deepEqual(groups, [notificationGroup("p1", "chat-a")]);
  assert.notEqual(groups[0], notificationGroup("p2", "chat-a"));
  const mac = notifier({ platform: "darwin", supported: false });
  await mac.api.notify({ conversationId: "chat-a", body: "old" });
  mac.api.helperClick({ id: mac.calls.helper[0].id });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(mac.calls.removed, [{ conversationId: "chat-a", project: "p1" }]);
  const win = notifier({ platform: "win32" });
  win.api.handleActivation({ arguments: "type=click&tag=old&yaam=1&chat=chat-a&project=p1" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(win.calls.removed, [{ appId: "YAAM-test", conversationId: "chat-a", project: "p1", groupId: groups[0] }]);
});

test("specific errors remain plain text, including paths, wildcards and angle brackets", async () => {
  const { api } = notifier();
  const body = 'EACCES <workspace>: build/__cache__/*.o';
  assert.equal((await api.notify({ conversationId: "chat-a", body, isError: true })).body, body);
});

test("a helper notification cancelled during authorization never falls back to an uncancellable scripted notification", async () => {
  const fake = fakeNotification({ supported: false });
  let scripted = false;
  const api = createChatNotifier({ Notification: fake.Notification, platform: "darwin", getMode: () => "always",
    macHelper: { available: () => true, show: async () => ({ ok: false, reason: "chat-opened" }) },
    osascript: async () => { scripted = true; },
  });
  assert.deepEqual(await api.notify({ conversationId: "chat-a", body: "old" }), { shown: false, reason: "chat-opened" });
  assert.equal(scripted, false);
});
