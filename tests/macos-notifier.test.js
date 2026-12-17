const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { appBundlePath, createMacNotifierClient } = require("../src/main/macos-notifier");

// An in-memory helper: one JSON object per line in each direction, like the
// Unix socket of scripts/macos-notifier.m.
function fakeHelper({ running = false, status = "authorized", answer } = {}) {
  const helper = { running, status, received: [], connections: [], launches: 0 };
  helper.connect = () => {
    const connection = new EventEmitter();
    connection.destroyed = false;
    connection.setEncoding = () => {};
    connection.write = line => {
      for (const text of String(line).split("\n").filter(Boolean)) {
        const message = JSON.parse(text);
        helper.received.push(message);
        const reply = answer?.(message, helper) ?? (message.type === "hello" ? { type: "ready", status: helper.status, version: "1" }
          : message.type === "show" ? { type: "result", seq: message.seq, ok: true, status: helper.status }
          : message.type === "status" ? { type: "result", seq: message.seq, ok: true, status: helper.status } : null);
        if (reply) setImmediate(() => connection.emit("data", `${JSON.stringify(reply)}\n`));
      }
      return true;
    };
    connection.destroy = () => { if (connection.destroyed) return; connection.destroyed = true; setImmediate(() => connection.emit("close")); };
    connection.end = connection.destroy;
    setImmediate(() => {
      if (!helper.running) connection.emit("error", Object.assign(new Error("no helper"), { code: "ENOENT" }));
      else { helper.connections.push(connection); connection.emit("connect"); }
    });
    return connection;
  };
  helper.send = message => helper.connections.at(-1).emit("data", `${JSON.stringify(message)}\n`);
  return helper;
}

function client(helper, overrides = {}) {
  const events = { clicks: [], statuses: [] };
  let project = overrides.project ?? "p1";
  const api = createMacNotifierClient({
    bundle: "/Apps/YAAM Notifications.app",
    socketPath: "/tmp/YAAM-notifications.sock",
    clientId: "client-1",
    pid: 4242,
    appBundle: "/Apps/Electron.app",
    getProject: () => project,
    onClick: message => events.clicks.push(message),
    onStatus: status => events.statuses.push(status),
    launch: async bundle => { helper.launches += 1; helper.launchedBundle = bundle; helper.running = true; },
    createConnection: () => helper.connect(),
    execFile: overrides.execFile,
    connectTimeoutMs: 500,
    requestTimeoutMs: overrides.requestTimeoutMs ?? 300,
  });
  return { api, events, setProject: value => { project = value; } };
}

test("the first notification starts the helper through LaunchServices, greets it and shows through it", async () => {
  const helper = fakeHelper();
  const { api, events } = client(helper);
  const result = await api.show({ id: "yaam-1", title: "Chat", body: "Fatto", conversationId: "chat-1", kind: "response", thread: "chat-1" });
  assert.deepEqual(result, { type: "result", seq: 1, ok: true, status: "authorized" });
  assert.equal(helper.launches, 1);
  assert.equal(helper.launchedBundle, "/Apps/YAAM Notifications.app");
  assert.deepEqual(helper.received[0], { type: "hello", client: "client-1", pid: 4242, project: "p1", bundle: "/Apps/Electron.app" });
  assert.deepEqual(helper.received[1], { type: "show", id: "yaam-1", title: "Chat", body: "Fatto", project: "p1", conversationId: "chat-1", kind: "response", thread: "chat-1", sound: true, seq: 1 });
  assert.deepEqual(events.statuses, ["authorized"]);
  assert.equal(api.connected, true);
  // Connected: the next one goes straight through, without starting the helper again.
  await api.show({ id: "yaam-2", title: "Chat", body: "Ancora" });
  assert.equal(helper.launches, 1);
});

test("clicks and authorization changes reach the callbacks; a new project greets the helper again", async () => {
  const helper = fakeHelper({ running: true, status: "notDetermined" });
  const { api, events, setProject } = client(helper);
  assert.equal(await api.reconnect(), true);
  assert.equal(helper.launches, 0, "joining never starts the helper");
  helper.send({ type: "authorization", status: "authorized" });
  helper.send({ type: "click", id: "yaam-9", conversationId: "chat-9", project: "p1", kind: "interaction" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.statuses, ["notDetermined", "authorized"]);
  assert.deepEqual(events.clicks, [{ type: "click", id: "yaam-9", conversationId: "chat-9", project: "p1", kind: "interaction" }]);
  setProject("p2");
  await api.show({ id: "yaam-3", title: "t", body: "b" });
  assert.deepEqual(helper.received.filter(message => message.type === "hello").map(message => message.project), ["p1", "p2"]);
});

test("the helper's answers: pending while macOS asks, denied, and a timeout", async () => {
  const helper = fakeHelper({ running: true, answer: (message, state) => {
    if (message.type !== "show") return null;
    if (message.id === "ask") return { type: "result", seq: message.seq, ok: true, pending: true, status: "notDetermined" };
    if (message.id === "deny") return { type: "result", seq: message.seq, ok: false, reason: "denied", status: "denied" };
    return undefined === state ? null : { type: "ignored" };
  } });
  const { api, events } = client(helper, { requestTimeoutMs: 50 });
  assert.equal((await api.show({ id: "ask", title: "t", body: "b" })).pending, true);
  assert.equal((await api.show({ id: "deny", title: "t", body: "b" })).reason, "denied");
  assert.deepEqual(await api.show({ id: "silent", title: "t", body: "b" }), { seq: 3, ok: false, reason: "timeout" });
  assert.deepEqual(events.statuses, ["authorized", "notDetermined", "denied"]);
  assert.equal(await api.requestStatus(), "authorized");
});

test("without the built helper, or when it cannot start, nothing is shown and the caller falls back", async () => {
  const helper = fakeHelper();
  const missing = createMacNotifierClient({ bundle: "", socketPath: "/tmp/x.sock" });
  assert.equal(missing.available(), false);
  assert.deepEqual(await missing.show({ id: "a" }), { ok: false, reason: "unavailable" });
  const { api } = client(helper);
  helper.connect = () => { const connection = new EventEmitter(); connection.destroy = () => {}; setImmediate(() => connection.emit("error", new Error("refused"))); return connection; };
  assert.deepEqual(await api.show({ id: "a", title: "t", body: "b" }), { ok: false, reason: "unavailable" });
  assert.equal(await api.reconnect(), false);
});

test("a helper that goes away settles the waiting requests; the client reconnects when it is back", async () => {
  const helper = fakeHelper({ running: true, answer: message => (message.type === "show" && message.id === "hang" ? { type: "none" } : undefined) });
  const { api } = client(helper, { requestTimeoutMs: 2000 });
  await api.show({ id: "ok", title: "t", body: "b" });
  const waiting = api.show({ id: "hang", title: "t", body: "b" });
  await new Promise(resolve => setImmediate(resolve));
  helper.connections.at(-1).destroy();
  assert.deepEqual(await waiting, { seq: 2, ok: false, reason: "closed" });
  assert.equal(api.connected, false);
  await new Promise(resolve => setTimeout(resolve, 1150));
  assert.equal(api.connected, true, "joined again after a notification was shown");
  assert.equal(helper.connections.length, 2);
});

test("the window state comes from the helper's command line; anything unexpected is unknown", async () => {
  const calls = [];
  const outputs = { 11: '{"exists":true,"onScreen":false}\n', 12: '{"exists":true,"onScreen":true}', 13: "not json" };
  const { api } = client(fakeHelper(), { execFile: (file, args, _options, done) => { calls.push([file, ...args]); setImmediate(() => done(null, outputs[args[1]] || "")); } });
  assert.deepEqual(await api.windowState("11"), { exists: true, onScreen: false });
  assert.deepEqual(await api.windowState(12), { exists: true, onScreen: true });
  assert.equal(await api.windowState(13), null);
  assert.equal(await api.windowState("x"), null);
  assert.equal(await api.windowState(-1), null);
  assert.deepEqual(calls[0], ["/Apps/YAAM Notifications.app/Contents/MacOS/YAAMNotifications", "--window-state", "11"]);
  const failing = client(fakeHelper(), { execFile: (_file, _args, _options, done) => setImmediate(() => done(new Error("gone"))) });
  assert.equal(await failing.api.windowState(5), null);
});

test("the application bundle of the running executable", () => {
  assert.equal(appBundlePath("/x/node_modules/electron/dist/Electron.app/Contents/MacOS/ElectronBin"), "/x/node_modules/electron/dist/Electron.app");
  assert.equal(appBundlePath("/usr/bin/node"), "");
});

test("checking permissions starts the helper without showing a notification or asking for permission", async () => {
  const helper = fakeHelper({ status: "denied" });
  const { api } = client(helper);
  assert.equal(await api.requestStatus(), "denied");
  assert.equal(helper.launches, 1);
  assert.deepEqual(helper.received.map(message => message.type), ["hello", "status"]);
  helper.status = "authorized";
  assert.equal(await api.requestStatus(), "authorized", "permission changes are read from the OS");
  assert.equal(helper.launches, 1);
  api.close();
});

test("a failed status request returns unknown instead of a cached permission denial", async () => {
  let respond = true;
  const helper = fakeHelper({ running: true, status: "denied", answer: message =>
    message.type === "status" && !respond ? { type: "ignored" } : null });
  const { api, events } = client(helper, { requestTimeoutMs: 20 });
  assert.equal(await api.requestStatus(), "denied");
  respond = false;
  assert.equal(await api.requestStatus(), "unknown");
  assert.deepEqual(events.statuses, ["denied", "unknown"]);
  api.close();
});

test("closing releases the helper and never reconnects after a notification", async () => {
  const helper = fakeHelper({ running: true });
  const { api } = client(helper);
  await api.show({ id: 'quit', title: 't', body: 'b' });
  api.close();
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(helper.received.at(-1).type, 'bye');
  assert.equal(await api.reconnect(), false);
  assert.equal(helper.connections.length, 1);
  assert.equal(api.connected, false);
  assert.equal((await api.show({ id: 'late' })).ok, false);
});

test("closing during connection prevents a late hello or helper launch", async () => {
  const helper = fakeHelper({ running: true });
  const { api } = client(helper);
  const opening = api.reconnect();
  api.close();
  assert.equal(await opening, false);
  assert.equal(helper.received.length, 0);
  assert.equal(helper.launches, 0);
});

test("chat removal waits for the helper and uses the project captured before a project switch", async () => {
  const helper = fakeHelper({ answer: message => message.type === "remove-chat" ? { type: "result", seq: message.seq, ok: true } : null });
  const { api, setProject } = client(helper);
  const clearing = api.removeChat("chat-a");
  setProject("p2");
  assert.equal((await clearing).ok, true);
  assert.deepEqual(helper.received.find(message => message.type === "remove-chat"), { type: "remove-chat", conversationId: "chat-a", project: "p1", seq: 1 });
  await api.show({ id: "old-project", project: "p1", conversationId: "chat-a" });
  assert.equal(helper.received.at(-1).project, "p1");
  await api.close();
});
