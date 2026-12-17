const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { registerChatRdp } = require("../src/main/chat-rdp");
const { setManageChatHandler, replyManageChat } = require("../src/main/chat-manage-dispatch");

const login = { op: "connect", host: "desktop.invalid", port: 3389,
  username: "fixture-user", password: "fixture-password", domain: "fixture-domain" };
const frame = { ok: true, width: 800, height: 600, mimeType: "image/png", data: "cG5n", frame: 7 };
const errors = require("../src/shared/rdp-errors");
function setup(respond = params => params.op === "screen" ? frame : { ok: true, state: "connected" }, openPanel, profiles) {
  const ipc = new EventEmitter();
  const calls = [], activity = [], focus = [];
  const page = path.resolve(__dirname, "../src/renderer/project.html");
  const owner = Object.assign(new EventEmitter(), {
    mainFrame: { url: pathToFileURL(page).href }, isDestroyed: () => false,
    send: (channel, data) => activity.push({ channel, ...data }),
    setIgnoreMenuShortcuts: value => focus.push(value),
  });
  const event = { sender: owner, senderFrame: owner.mainFrame };
  let root = process.env.YAAM_TEST_PROJECT || path.join(tmpdir(), "rdp-project"), leases = 0;
  ipc.handle = (name, handler) => { ipc[name] = handler; };
  const adapter = registerChatRdp({ ipcMain: ipc, projectPage: page, getRoot: () => root, openPanel, profiles,
    getProjectOwner: () => owner,
    validChat: id => /^[a-z0-9-]+$/.test(id),
    engine: {
      retain() { leases++; return () => { leases--; }; },
      async call(method, params) {
        assert.equal(method, "rdp.request");
        calls.push(params);
        return respond(params);
      },
    },
  });
  const manual = (fields, id = "chat-a", source = event) => ipc["chat:rdp"](source, id, fields);
  const identity = { actor_chat_id: "chat-a", actor_project_root: root };
  const managed = fields => adapter.managed({ ...identity, ...fields }, root);
  return { adapter, calls, owner, identity, manual, managed, root, ipc, event, activity, focus,
    setRoot(value) { root = value; }, get leases() { return leases; } };
}

test("manual session, verified manage_chat transport, scoped operations and private replies", async () => {
  const host = setup(params => {
    if (params.op === "screen") return { ...frame, password: login.password };
    return { ok: true, state: "connected", username: login.username };
  });
  assert.deepEqual(await host.manual(login), { ok: true, state: "connected" });
  assert.deepEqual(host.calls[0], { ...login, root: host.root, chatId: "chat-a" });
  assert.equal(host.leases, 1);
  setManageChatHandler((action, fields, root) => {
    assert.equal(action, "__rdp_client");
    return host.adapter.managed(fields, root);
  });
  const response = await new Promise(resolve => {
    const child = { stdin: { write(line) { resolve(JSON.parse(line)); } } };
    assert.equal(replyManageChat(child, { type: "manage_chat", action: "__rdp_client",
      manageId: "a".repeat(32), fields: { ...host.identity, op: "screen", afterFrame: 6 } }, host.root), true);
  });
  assert.deepEqual(response.result, frame);
  assert.deepEqual(host.calls.at(-1), { op: "screen", afterFrame: 6, root: host.root, chatId: "chat-a" });
  assert.deepEqual(host.activity, [true, false].map(active => ({
    channel: "chat:rdp-activity", chatId: "chat-a", op: "screen", active,
  })));
  const actions = [{ type: "move", x: 0, y: 20 }, { type: "click", x: 3, y: 6, button: "right" },
    { type: "keys", keys: ["CTRL", "A"] }, { type: "text", text: "hello" }];
  assert.equal((await host.managed({ op: "input", actions })).ok, true);
  assert.deepEqual(host.calls.at(-1).actions, actions);
  assert.equal((await host.managed({ op: "status" })).state, "connected");

  const count = host.calls.length;
  for (const fields of [login, { op: "disconnect", chatId: "chat-b" }, { op: "status", root: host.root }, { op: "input", actions, chatId: "chat-b" },
    { op: "status", nested: {} }, { op: "status", actor_project_root: "/elsewhere" }, { op: "status", actor_project_root: 42 },
    { op: "screen", actor_chat_id: "../chat-a" }, { op: "input", actions: [{ type: "key", pressed: true, code: "KeyA" }] }]) {
    assert.equal((await host.managed(fields)).ok, false);
  }
  assert.equal((await host.adapter.managed({ ...host.identity, op: "screen" }, "/elsewhere")).ok, false);
  assert.equal((await host.managed({ op: "screen", actor_chat_id: "chat-b" })).ok, false);
  assert.deepEqual(await host.managed({ op: "status", actor_chat_id: "chat-b" }), { ok: true, state: "disconnected" });
  assert.equal((await host.manual(login, "chat-b", { ...host.event, senderFrame: { url: host.owner.mainFrame.url } })).ok, false);
  assert.equal(host.calls.length, count);
  host.ipc.emit("chat:rdp-focus", host.event, "chat-a", true);
  assert.equal((await host.manual({ op: "disconnect" })).ok, true);
  assert.deepEqual(host.focus, [true, false]);
  assert.equal(host.leases, 0);
});

test("Connections lists only live desktops owned by this project window and exposes just display fields", async () => {
  const states = { "chat-a": "connected", "chat-b": "connecting", "chat-c": "error" };
  const host = setup(params => ({ ok: true, state: params.op === "status" ? states[params.chatId] : "connecting" }));
  const list = (event = host.event) => host.ipc["chat:rdp-list"](event);
  for (const id of Object.keys(states)) await host.manual(login, id);
  const row = chatId => ({ chatId, host: login.host, port: login.port, state: states[chatId] });
  assert.deepEqual((await list()).connections, [row("chat-a"), row("chat-b")]);
  assert.equal((await host.managed({ op: "list" })).ok, false);
  assert.equal((await list({ ...host.event, senderFrame: {} })).ok, false);
  assert.deepEqual((await list({ ...host.event, sender: { ...host.owner } })).connections, []);
  await host.manual({ op: "disconnect" }, "chat-a");
  states["chat-b"] = "connected";
  assert.deepEqual((await list()).connections, [row("chat-b")]);
  host.setRoot(host.root + "-next");
  assert.deepEqual((await list()).connections, []);
  await host.adapter.close();
});

test("MCP open needs an acknowledgement from the active chat and never carries connection fields", async () => {
  let ack = { ok: true, skipped: true };
  const invites = [];
  const host = setup(undefined, async id => { invites.push(id); return ack; });
  assert.equal((await host.managed({ op: "open" })).state, "page_unavailable");
  ack = { ok: false, state: "chat_inactive" };
  assert.equal((await host.managed({ op: "open" })).state, "chat_inactive");
  ack = { ok: true, state: "panel_open", password: login.password };
  assert.deepEqual(await host.managed({ op: "open" }), { ok: true, state: "panel_open" });
  for (const extra of [{ host: "test.invalid" }, { password: "test" }, { certificateSha256: "ab".repeat(32) }, { chatId: "chat-b" }]) {
    assert.equal((await host.managed({ op: "open", ...extra })).ok, false);
  }
  assert.deepEqual(invites, ["chat-a", "chat-a", "chat-a"]);
  assert.equal(host.calls.length, 0);
  assert.equal(host.leases, 0);
});

test("manual connect accepts both fingerprint formats and screen or input cannot override it", async () => {
  const hex = "AB".repeat(32);
  const host = setup(() => ({ ok: true, state: "connected", certificateSha256: hex }));
  for (const pin of [hex, Array(32).fill("aB").join(":"), ""]) {
    assert.deepEqual(await host.manual({ ...login, certificateSha256: pin }), { ok: true, state: "connected" });
    assert.equal(host.calls.at(-1).certificateSha256, pin || undefined);
    assert.equal((await host.managed({ op: "status", certificateSha256: pin })).ok, false);
    assert.equal((await host.managed({ op: "input", actions: [{ type: "click", x: 0, y: 0, certificateSha256: pin }] })).ok, false);
    assert.equal((await host.managed({ op: "status" })).certificateSha256, undefined);
    await host.manual({ op: "disconnect" });
  }
  const count = host.calls.length;
  assert.equal((await host.manual({ ...login, certificateSha256: "12:34" })).ok, false);
  assert.equal(host.calls.length, count);
});

test("MCP connects its own background chat and shares its session with Connections", async () => {
  const profiles = { has: () => true, forget: () => assert.fail("a saved profile must survive a one-time login") };
  const host = setup(params => params.op === "screen" ? frame :
    { ok: true, state: params.op === "connect" ? "connecting" : "connected" },
    () => assert.fail("login must not depend on the active panel"), profiles);
  const params = { ...login, op: "connect_desktop", certificateSha256: "ab".repeat(32) };
  for (const extra of [{ chatId: "chat-b" }, { remember: true }, { actor_project_root: "/another-project" }]) {
    assert.equal((await host.managed({ ...params, ...extra })).ok, false);
  }
  assert.equal(host.calls.length, 0);
  const connecting = host.managed(params);
  assert.equal((await host.managed(params)).errorCode, "RDP_BUSY");
  assert.deepEqual(await connecting, { ok: true, state: "connecting" });
  assert.deepEqual(host.calls[0], { ...params, op: "connect", root: host.root, chatId: "chat-a" });
  assert.deepEqual(host.activity.at(-1), { channel: "chat:rdp-activity", chatId: "chat-a", op: "connect", active: false, state: "connecting" });
  const list = () => host.ipc["chat:rdp-list"](host.event);
  assert.deepEqual((await list()).connections, [{ chatId: "chat-a", host: login.host, port: login.port, state: "connected" }]);
  assert.deepEqual(await host.managed({ op: "screen" }), frame);
  const click = { op: "input", actions: [{ type: "click", x: 25, y: 30 }] };
  assert.equal((await host.managed({ ...click, actor_chat_id: "chat-b" })).ok, false);
  assert.equal((await host.managed(click)).ok, true);
  assert.deepEqual(host.calls.at(-1), { ...click, chatId: "chat-a", root: host.root });
  await host.managed({ op: "disconnect" });
  assert.deepEqual((await list()).connections, []);
  assert.equal(host.leases, 0);
});

test("framed PNG and legacy JSON both produce exact-size IPC bytes and canonical MCP base64", async () => {
  const { data, ...header } = frame;
  const fixture = Buffer.from(data, "base64");
  const pooled = Buffer.concat([Buffer.from("prefix"), fixture, Buffer.from("suffix")]).subarray(6, 6 + fixture.length);
  for (const result of [frame, { ...header, bytes: pooled }]) {
    const host = setup(params => params.op === "screen" ? result : { ok: true });
    await host.manual(login);
    const ui = await host.manual({ op: "screen", afterFrame: 0 });
    assert.deepEqual(ui, { ...header, bytes: Uint8Array.from(fixture) });
    assert.equal(ui.bytes.buffer.byteLength, fixture.length);
    assert.deepEqual(await host.managed({ op: "screen" }), frame);
    await host.adapter.close();
  }
});

test("only a successful authorized login can be resumed after restart in the same project and chat", async t => {
  const fs = require("node:fs");
  const directory = fs.mkdtempSync(path.join(tmpdir(), "rdp-profile-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value),
    decryptString: value => value.toString() };
  const profiles = () => require("../src/main/rdp-profile").rdpProfiles(directory, storage);
  const first = setup(params => ({ ok: true, state: params.op === "connect" ? "connecting" : "connected" }), null, profiles());
  const params = { ...login, certificateSha256: "aB".repeat(32) };
  await first.manual({ ...params, remember: true });
  assert.deepEqual(fs.readdirSync(directory), []);
  await first.manual({ op: "status" });
  await first.adapter.close();
  const next = setup(undefined, null, profiles());
  assert.deepEqual(await next.manual({ op: "status" }), { ok: true, state: "disconnected", saved: true });
  for (const op of ["connectSaved", "forgetProfile"]) assert.equal((await next.managed({ op })).ok, false);
  assert.equal((await next.manual({ op: "connectSaved" }, "chat-b")).ok, false);
  next.setRoot(next.root + "-other");
  assert.equal((await next.manual({ op: "connectSaved" })).ok, false);
  next.setRoot(next.root);
  assert.equal((await next.manual({ op: "connectSaved", host: "elsewhere.invalid" })).ok, false);
  assert.equal(next.calls.length, 0);
  assert.deepEqual(await next.manual({ op: "connectSaved" }), { ok: true, state: "connected" });
  assert.deepEqual(next.calls[0], { ...params, root: next.root, chatId: "chat-a" });
  await next.manual({ op: "disconnect" });
  await next.manual({ op: "forgetProfile" });
  assert.equal((await next.manual({ op: "connectSaved" })).ok, false);
  storage.getSelectedStorageBackend = () => "basic_text";
  assert.equal((await next.manual({ ...login, remember: true })).errorCode, "RDP_PROFILE");
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("MCP disconnect reaches only the actor's session and signals its renderer", async () => {
  const host = setup(() => ({ ok: true }));
  await host.manual(login);
  await host.manual(login, "chat-b");
  const ack = await host.managed({ op: "disconnect" });
  assert.equal(ack.ok, true);
  assert.equal(host.calls.at(-1).chatId, "chat-a");
  assert.deepEqual(host.activity.at(-1), { channel: "chat:rdp-activity", chatId: "chat-a", op: "disconnect", active: false, state: "disconnected" });
  assert.equal(host.leases, 1);
  assert.equal((await host.managed({ op: "screen" })).ok, false);
  await host.adapter.close();
});

test("a failed profile write releases the session and reports the storage error to the caller", async () => {
  const profiles = { has: () => false, prepare: () => () => { throw Error("storage unavailable"); } };
  const host = setup(params => ({ ok: true, state: params.op === "connect" ? "connecting" : "connected" }), null, profiles);
  await host.manual({ ...login, remember: true });
  assert.deepEqual(await host.managed({ op: "status" }), { ok: false, errorCode: "RDP_PROFILE", error: errors.RDP_PROFILE });
  assert.equal(host.leases, 0);
  assert.equal((await host.managed({ op: "status" })).state, "disconnected");
});

test("MCP can diagnose a failed input from the panel and an automatically released login", async () => {
  const host = setup(params => params.op === "input"
    ? { ok: false, errorCode: "RDP_INPUT", error: login.password }
    : { ok: true, state: "connected" });
  await host.manual(login);
  await host.manual({ op: "input", actions: [{ type: "click", x: 9999, y: 5 }] });
  const status = await host.managed({ op: "status" });
  assert.equal(status.state, "connected");
  assert.deepEqual(status.lastError, { operation: "input", errorCode: "RDP_INPUT", error: errors.RDP_INPUT });
  assert.equal((await host.managed({ op: "status", actor_chat_id: "chat-b" })).lastError, undefined);
  await host.managed({ op: "disconnect" });
  assert.equal((await host.managed({ op: "status" })).lastError, undefined);

  const offline = setup(params => params.op === "connect"
    ? { ok: false, errorCode: "RDP_REFUSED", error: login.password } : { ok: true });
  await offline.managed({ ...login, op: "connect_desktop" });
  assert.deepEqual(await offline.managed({ op: "status" }), {
    ok: true, state: "disconnected", lastError: { operation: "connect", errorCode: "RDP_REFUSED", error: errors.RDP_REFUSED },
  });
  await offline.adapter.close(offline.root);
  assert.equal((await offline.managed({ op: "status" })).lastError, undefined);
});

test("a project transition drains an in-flight connection before disconnect and releases every lease", async () => {
  const started = Promise.withResolvers(), connection = Promise.withResolvers();
  const host = setup(params => {
    if (params.op === "connect" && params.chatId === "chat-a") { started.resolve(); return connection.promise; }
    return { ok: true };
  });
  await host.manual(login, "chat-b");
  const pending = host.manual(login);
  await started.promise;
  host.setRoot(null);
  const closing = host.adapter.close(host.root);
  assert.equal((await host.managed({ op: "input", actions: [{ type: "text", text: "test" }] })).ok, false);
  connection.resolve({ ok: true });
  assert.equal((await pending).ok, false);
  assert.equal(await closing, true);
  assert.deepEqual(host.calls.filter(op => op.chatId === "chat-a").map(op => op.op), ["connect", "disconnect"]);
  assert.equal(host.leases, 0);
});

test("a failed disconnect revokes model access, permits retry, and hides transport error text", async () => {
  let failOnce = true;
  const host = setup(params => {
    if (params.op === "disconnect" && failOnce) { failOnce = false; throw Error(login.password); }
    return { ok: true };
  });
  await host.manual(login);
  const reply = await host.manual({ op: "disconnect" });
  assert.equal(reply.ok, false);
  assert.equal(JSON.stringify(reply).includes(login.password), false);
  assert.deepEqual((await host.managed({ op: "status" })).lastError,
    { operation: "disconnect", errorCode: "RDP_ENGINE", error: errors.RDP_ENGINE });
  assert.equal((await host.managed({ op: "screen" })).ok, false);
  assert.equal(await host.adapter.close(), true);
  assert.equal(host.leases, 0);
});

test("only known error codes cross the boundary on status and failed operations", async () => {
  let errorCode;
  const host = setup(params => {
    if (params.op === "connect" || params.op === "disconnect") return { ok: true };
    return { ok: params.op === "status", state: "error", errorCode, error: login.password };
  });
  await host.manual(login);
  for (errorCode of Object.keys(errors)) {
    const expected = { errorCode, error: errors[errorCode] };
    assert.deepEqual(await host.managed({ op: "status" }), { ...expected, ok: true, state: "error",
      lastError: { operation: "status", ...expected } });
    assert.deepEqual(await host.managed({ op: "screen" }), { ...expected, ok: false });
  }
  errorCode = "constructor";
  assert.deepEqual(await host.managed({ op: "screen" }), { ok: false, errorCode: "RDP_REQUEST", error: errors.RDP_REQUEST });
  assert.equal(await host.adapter.close(), true);
});

test("renderer destruction drops in-flight screenshots and disconnects its desktop", async () => {
  const started = Promise.withResolvers(), screen = Promise.withResolvers();
  const host = setup(params => {
    if (params.op === "screen") { started.resolve(); return screen.promise; }
    return { ok: true };
  });
  await host.manual(login);
  const reply = host.managed({ op: "screen" });
  await started.promise;
  host.owner.emit("destroyed");
  screen.resolve(frame);
  assert.deepEqual(await reply, { ok: false, errorCode: "RDP_CLOSED", error: errors.RDP_CLOSED });
  assert.equal(await host.adapter.close(), true);
  assert.equal(host.leases, 0);
});
