const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { setImmediate: nextTurn, setTimeout: delay } = require("node:timers/promises");

const src = path.resolve(__dirname, "../src");
const html = fs.readFileSync(path.join(src, "renderer/project.html"), "utf8");
const italian = require("./flat-translations.cjs").it;
const frame = { ok: true, width: 800, height: 600, frame: 12, mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ou0AAAAASUVORK5CYII=" };

function renderer(t, respond, listConnections = async () => ({ ok: true, connections: [] }),
  listChats = async () => ({ ok: true, chats: [{ id: "chat-b", title: "Second chat", identifierLabel: "blue", identifierColor: "#2f81bc" }] })) {
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  const dialog = document.querySelector("#chat-rdp");
  const picker = document.getElementById("connection-chat-dialog");
  const trigger = picker.querySelector("#connection-chat");
  const menu = picker.querySelector("[popover]");
  const options = picker.querySelector("#connection-chat-options");
  const search = menu.querySelector("input");
  // jsdom implements the open attribute, but has no top layer.
  menu.showPopover = () => {
    menu.dispatchEvent(Object.assign(new window.Event("beforetoggle"), { newState: "open" }));
    search.focus();
  };
  menu.hidePopover = () => {};
  trigger.addEventListener("click", () => menu.showPopover());
  for (const modal of [picker, dialog]) {
    modal.showModal = () => { modal.open = true; };
    modal.close = () => { modal.open = false; modal.dispatchEvent(new window.Event("close")); };
  }
  const form = dialog.querySelector("form");
  const screen = dialog.querySelector("img");
  const pane = document.querySelector("#chat-view .chat-pane");
  document.getElementById("chat-view").classList.remove("hidden");
  const button = document.getElementById("nav-connections");
  const list = document.getElementById("connections-list");
  let id = "chat-a", activity;
  const calls = [], focus = [];
  const blobs = new Map(), revoked = [];
  let nextBlob = 0;
  window.URL.createObjectURL = blob => {
    const url = "blob:https://fixture.invalid/" + ++nextBlob;
    blobs.set(url, blob);
    return url;
  };
  window.URL.revokeObjectURL = url => { revoked.push(url); blobs.delete(url); };
  window.t = key => italian[key];
  window.YAAM = {
    listChats,
    listRdpConnections: listConnections,
    async rdpRequest(chatId, params) {
      calls.push({ chatId, ...structuredClone(params) });
      return respond(params, chatId);
    },
    onRdpActivity(callback) { activity = callback; },
    setRdpFocus(chatId, focused) { focus.push({ chatId, focused }); },
  };
  window.YAAMChat = { active: () => ({ id, root: pane }), conversationTitle: id => "Title " + id };
  screen.setPointerCapture = () => {};
  screen.getBoundingClientRect = () => ({ left: 10, top: 20, width: 400, height: 300 });
  for (const file of ["shared/rdp-errors.js", "shared/chat-identifier-colors.js", "shared/chat-history-search.js", "renderer/js/chat-rdp.js", "renderer/js/connections.js"]) {
    window.eval(fs.readFileSync(path.join(src, file), "utf8"));
  }
  t.after(() => { window.dispatchEvent(new window.Event("pagehide")); window.close(); });
  function pointer(type, x, y, buttons) {
    screen.dispatchEvent(new window.PointerEvent(type, { bubbles: true, cancelable: true,
      isPrimary: true, pointerId: 1, clientX: x, clientY: y, buttons }));
  }
  function key(type, code) {
    screen.dispatchEvent(new window.KeyboardEvent(type, { code, bubbles: true, cancelable: true }));
  }
  function showConnections(show) {
    document.getElementById("chat-view").classList.toggle("hidden", show);
    document.getElementById("connections-view").classList.toggle("hidden", !show);
    window.YAAMConnections.setVisible(show);
  }
  async function choose() {
    showConnections(true);
    document.getElementById("connections-connect").click();
    await nextTurn();
  }
  async function selectChat(chatId) {
    trigger.click();
    [...options.children].find(option => option.value === chatId).click();
    picker.querySelector('[type="submit"]').click();
    await nextTurn();
  }
  async function open() {
    await choose();
    await selectChat("chat-a");
  }
  async function connect() {
    form.elements.host.value = "example.invalid";
    form.elements.username.value = "test-user";
    form.elements.password.value = "test-secret";
    form.elements.domain.value = "example";
    form.requestSubmit();
    await nextTurn();
  }
  return { window, form, screen, dialog, picker, trigger, menu, options, search, choose, selectChat, calls, button, list, showConnections, focus, open, connect, pointer, key, blobs, revoked,
    status: dialog.querySelector("[data-rdp-status]"), disconnect: dialog.querySelector("[data-rdp-disconnect]"),
    activity: (flag, fields = {}) => activity({ chatId: id, op: "input", active: flag, ...fields }),
    changeChat(next) { id = next; window.dispatchEvent(new window.Event("YAAM:active-chat-changed")); } };
}

test("open from Connections, clear private fields, draw frames and send scaled drag and keyboard releases", async t => {
  let connected = false;
  const ui = renderer(t, params => {
    if (params.op === "connect") connected = true;
    if (params.op === "disconnect") connected = false;
    if (params.op === "screen") return params.afterFrame === 12 ? { ok: true, unchanged: true, frame: 12 } : frame;
    return { ok: true, state: connected ? "connected" : "disconnected" };
  });
  await ui.open();
  assert.equal(ui.window.document.querySelector(".chat-composer-bar .chat-rdp-open"), null);
  assert.equal(ui.form.hidden, false);
  assert.equal(ui.form.getAttribute("autocomplete"), "off");
  await ui.connect();
  assert.equal(ui.form.elements.password.value, "");
  assert.equal(ui.form.elements.username.value, "");
  assert.equal(ui.form.elements.host.value, "");
  assert.deepEqual(ui.calls.find(call => call.op === "connect"), { chatId: "chat-a", op: "connect", host: "example.invalid",
    port: 3389, username: "test-user", password: "test-secret", domain: "example" });
  assert.equal(ui.calls.find(call => call.op === "screen").afterFrame, 0);
  assert.equal(ui.blobs.get(ui.screen.src).type, "image/png");
  assert.equal(ui.blobs.get(ui.screen.src).size, Buffer.byteLength(frame.data, "base64"));
  assert.equal(ui.screen.hidden, false);
  ui.pointer("pointerdown", 210, 170, 2);
  ui.pointer("pointermove", 500, 500, 2);
  ui.key("keydown", "ControlLeft");
  ui.key("keydown", "KeyA");
  ui.key("keyup", "KeyA");
  ui.key("keydown", "F8");
  assert.deepEqual(ui.calls.filter(call => call.op === "input").flatMap(call => call.actions), [
    { type: "button", button: "right", pressed: true, x: 400, y: 300 },
    { type: "move", x: 799, y: 599 },
    { type: "key", code: "ControlLeft", pressed: true },
    { type: "key", code: "KeyA", pressed: true },
    { type: "key", code: "KeyA", pressed: false },
    { type: "button", button: "right", pressed: false, x: 799, y: 599 },
    { type: "key", code: "ControlLeft", pressed: false },
  ]);
  assert.ok(ui.focus.some(value => value.focused));
  assert.equal(ui.focus.at(-1).focused, false);
  ui.activity(true);
  assert.equal(ui.dialog.querySelector("[data-rdp-activity]").hidden, false);
  assert.equal(ui.button.hasAttribute("data-active"), true);
  await delay(200);
  assert.equal(ui.calls.filter(call => call.op === "screen").at(-1).afterFrame, 12);
  ui.disconnect.click();
  await nextTurn();
  assert.equal(ui.form.hidden, false);
  assert.equal(ui.screen.hasAttribute("src"), false);
  assert.equal(ui.blobs.size, 0);
});

test("the chooser can connect a saved chat while another chat is active and connected", async t => {
  const ui = renderer(t, () => ({ ok: true, state: "disconnected" }), async () => ({
    ok: true, connections: [{ chatId: "chat-a", host: "first.invalid", port: 3389, state: "connected" }],
  }));
  await ui.choose();
  assert.equal(ui.picker.open, true);
  assert.equal(ui.dialog.open, false);
  assert.equal(ui.trigger.value, "");
  assert.equal(ui.picker.querySelector('[type="submit"]').disabled, true);
  assert.deepEqual([...ui.options.children].map(option => option.value), ["chat-a", "chat-b"]);
  assert.equal(ui.options.children[1].textContent, "Second chat (@blue)");
  const identifier = ui.options.children[1].querySelector("[style]");
  assert.equal(identifier.textContent, "@blue");
  assert.equal(identifier.style.color, "rgb(47, 129, 188)");
  ui.picker.querySelector("[data-connection-cancel]").click();
  assert.equal(ui.picker.open, false);
  assert.equal(ui.calls.length, 0);
  await ui.choose();
  await ui.selectChat("chat-b");
  assert.equal(ui.picker.open, false);
  assert.equal(ui.dialog.open, true);
  const owner = ui.dialog.querySelector("[data-rdp-chat]");
  assert.equal(owner.textContent, "Second chat (@blue)");
  assert.equal(owner.querySelector("[style]").style.color, identifier.style.color);
  await ui.connect();
  assert.equal(ui.calls.some(call => call.op === "connect"), true);
  assert.ok(ui.calls.every(call => call.chatId === "chat-b"));
  assert.equal(ui.window.YAAMChat.active().id, "chat-a");
});

test("the connection picker filters only the displayed identifier and passes the selected chat ID", async t => {
  const chats = [
    { id: "target", title: "Desktop test", identifierLabel: "BlueSky", identifierColor: "#2f81bc" },
    { id: "blue-internal", title: "Blue project", identifierLabel: "green" },
    { id: "legacy", title: "Blue archive" },
  ];
  const ui = renderer(t, () => ({ ok: true, state: "disconnected" }), undefined, async () => ({ ok: true, chats }));
  ui.changeChat(null);
  await ui.choose();
  ui.trigger.click();
  const filter = query => {
    ui.search.value = query;
    ui.search.dispatchEvent(new ui.window.Event("input"));
    return [...ui.options.children].filter(option => !option.hidden).map(option => option.value);
  };
  const key = (target, value) => target.dispatchEvent(new ui.window.KeyboardEvent("keydown", {
    key: value, bubbles: true, cancelable: true,
  }));
  assert.deepEqual(filter("Blu"), ["target"]);
  assert.deepEqual(filter(" @sKy "), ["target"]);
  assert.deepEqual(filter("project"), []);
  assert.equal(ui.menu.querySelector('[role="status"]').hidden, false);
  key(ui.search, "Enter");
  assert.equal(ui.picker.querySelector('[type="submit"]').disabled, true);
  assert.deepEqual(filter(""), chats.map(chat => chat.id));
  filter("@BLU");
  key(ui.search, "ArrowDown");
  assert.equal(ui.window.document.activeElement.value, "target");
  key(ui.window.document.activeElement, "ArrowUp");
  key(ui.search, "Enter");
  assert.equal(ui.trigger.value, "target");
  assert.equal(ui.trigger.querySelector("[style]").style.color, "rgb(47, 129, 188)");
  ui.trigger.click();
  assert.equal(ui.search.value, "");
  assert.equal(ui.options.querySelectorAll("button[hidden]").length, 0);
  ui.picker.querySelector('[type="submit"]').click();
  await nextTurn();
  assert.deepEqual(ui.calls, [{ chatId: "target", op: "status" }]);
});

test("the chooser works without an active chat and ignores an obsolete chat list", async t => {
  const stale = Promise.withResolvers();
  let reads = 0;
  const ui = renderer(t, () => ({ ok: true, state: "disconnected" }), undefined, () => {
    if (++reads === 1) return stale.promise;
    if (reads === 2) return { ok: true, chats: [] };
    if (reads === 3) throw new Error("catalog unavailable");
    return { ok: true, chats: [{ id: "chat-b", title: "Second chat" }] };
  });
  ui.changeChat(null);
  await ui.choose();
  ui.showConnections(false);
  assert.equal(ui.picker.open, false);
  await ui.choose();
  stale.resolve({ ok: true, chats: [{ id: "chat-old" }] });
  await nextTurn();
  assert.equal(ui.trigger.textContent, italian["No chats yet."]);
  assert.equal(ui.trigger.disabled, true);
  ui.picker.close();
  await ui.choose();
  assert.equal(ui.trigger.textContent, italian["Could not load chats."]);
  ui.picker.close();
  await ui.choose();
  await ui.selectChat("chat-b");
  assert.equal(ui.dialog.open, true);
  assert.equal(ui.dialog.querySelector("[data-rdp-chat]").textContent, "Second chat");
  assert.deepEqual(ui.calls, [{ chatId: "chat-b", op: "status" }]);
});

test("Connections opens another chat's listed session and discards late results from an earlier visit", async t => {
  const delayed = Promise.withResolvers();
  let visits = 0;
  const sessions = [{ chatId: "chat-a", host: "first.invalid", port: 3389, state: "connecting" },
    { chatId: "chat-b", host: "::1", port: 3390, state: "connected" }];
  const ui = renderer(t, params => params.op === "screen" ? frame : { ok: true, state: "connected" },
    () => ++visits === 1 ? delayed.promise : { ok: true, connections: sessions });
  ui.showConnections(true);
  ui.showConnections(false);
  ui.showConnections(true);
  await nextTurn();
  delayed.resolve({ ok: true, connections: [] });
  await nextTurn();
  assert.equal(ui.list.children.length, 2);
  const second = ui.list.lastElementChild;
  assert.equal(second.querySelector(".connection-endpoint").textContent, "[::1]:3390");
  assert.equal(second.querySelector(".connection-chat").textContent, "Title chat-b");
  assert.equal(second.querySelector(".connection-state").textContent, italian.Connected);
  assert.equal(ui.window.document.getElementById("connections-connect").hidden, false);
  second.querySelector("button").click();
  await nextTurn();
  assert.equal(ui.dialog.querySelector("[data-rdp-chat]").textContent, "Second chat (@blue)");
  assert.equal(ui.screen.hidden, false);
  assert.ok(ui.calls.length && ui.calls.every(call => call.chatId === "chat-b"));
  ui.showConnections(false);
  assert.equal(ui.dialog.open, false);
  assert.equal(ui.calls.some(call => call.op === "disconnect"), false);
});

test("a binary frame replaces the JSON frame and closing releases the last Blob URL", async t => {
  const { data, ...header } = frame;
  const bytes = Uint8Array.from(Buffer.from(data, "base64"));
  const updated = Promise.withResolvers();
  const ui = renderer(t, params => {
    if (params.op === "status") return { ok: true, state: "connected" };
    if (params.afterFrame === 0) return frame;
    updated.resolve();
    return { ...header, frame: 13, bytes };
  });
  await ui.open();
  const first = ui.screen.src;
  await updated.promise;
  await nextTurn();
  const second = ui.screen.src;
  assert.notEqual(first, second);
  assert.deepEqual(ui.revoked, [first]);
  assert.equal(ui.blobs.get(second).size, bytes.byteLength);
  ui.dialog.querySelector("[data-rdp-close]").click();
  assert.deepEqual(ui.revoked, [first, second]);
  assert.equal(ui.blobs.size, 0);
});

test("the optional certificate field accepts both SHA-256 formats and is cleared on submit", async t => {
  const ui = renderer(t, () => ({ ok: true, state: "disconnected" }));
  await ui.open();
  const field = ui.form.elements.certificateSha256;
  field.value = "12:34";
  assert.equal(field.checkValidity(), false);
  for (const pin of ["aB".repeat(32), Array(32).fill("Ab").join(":")]) {
    field.value = pin;
    assert.equal(field.checkValidity(), true);
    await ui.connect();
    assert.equal(ui.calls.filter(call => call.op === "connect").at(-1).certificateSha256, pin);
    assert.equal(field.value, "");
  }
});

test("wait for an initial frame and discard a delayed frame after switching chats", async t => {
  let screens = 0;
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const ui = renderer(t, params => {
    if (params.op === "status") return { ok: true, state: "connected" };
    assert.equal(params.afterFrame, 0);
    if (++screens === 1) return { ok: true, unchanged: true, frame: 0 };
    if (screens === 2) return { ok: false, errorCode: "RDP_NO_FRAME" };
    started.resolve();
    return pending.promise;
  });
  ui.window.YAAMChatRdp.openActive("chat-a");
  await nextTurn();
  assert.equal(ui.status.textContent, italian["Waiting for the first desktop frame."]);
  await started.promise;
  ui.changeChat("chat-b");
  pending.resolve(frame);
  await nextTurn();
  assert.equal(ui.dialog.open, false);
  assert.equal(ui.screen.hasAttribute("src"), false);
  assert.ok(ui.calls.every(call => call.chatId === "chat-a"));
});

test("cancel while connecting, ignore the late completion, then connect again", async t => {
  const connecting = Promise.withResolvers();
  let first = true;
  const ui = renderer(t, params => {
    if (params.op === "connect" && first) { first = false; return connecting.promise; }
    return { ok: true, state: "disconnected" };
  });
  await ui.open();
  await ui.connect();
  assert.equal(ui.disconnect.hidden, false);
  ui.disconnect.click();
  await nextTurn();
  assert.equal(ui.form.hidden, false);
  connecting.resolve({ ok: true, state: "connecting" });
  await nextTurn();
  assert.equal(ui.form.hidden, false);
  await ui.connect();
  assert.equal(ui.calls.filter(call => call.op === "connect").length, 2);
});

test("MCP opens only the current chat, preserves a pending form and resets it on remote disconnect", async t => {
  const pending = Promise.withResolvers();
  const ui = renderer(t, params => {
    if (params.op === "connect") return pending.promise;
    return { ok: true, state: "disconnected" };
  });
  const panel = ui.window.YAAMChatRdp;
  assert.equal(panel.openActive("chat-b").state, "chat_inactive");
  assert.equal(ui.dialog.open, false);
  assert.equal(panel.openActive("chat-a", true).state, "panel_open");
  await nextTurn();
  assert.equal(ui.form.querySelector("[data-rdp-invite]").hidden, false);
  ui.form.elements.host.value = "partially-entered.invalid";
  assert.equal(panel.openActive("chat-a").state, "panel_open");
  assert.equal(ui.form.elements.host.value, "partially-entered.invalid");
  assert.ok(ui.calls.every(call => call.op === "status"));
  await ui.connect();
  ui.activity(false, { op: "disconnect", state: "disconnected" });
  assert.equal(ui.form.hidden, false);
  pending.resolve({ ok: true, state: "connecting" });
  await nextTurn();
  assert.equal(ui.status.textContent, italian.Disconnected);
});

test("status errors remain translated and can be disconnected and retried", async t => {
  const codes = ["RDP_DEPENDENCIES", "RDP_TIMEOUT", "RDP_CERTIFICATE"];
  let attempt = 0, active = false;
  const ui = renderer(t, params => {
    if (params.op === "connect") { attempt++; active = true; return { ok: true, state: "connecting" }; }
    if (params.op === "disconnect") active = false;
    return active ? { ok: true, state: "error", errorCode: codes[attempt - 1],
      error: "private text" } : { ok: true, state: "disconnected" };
  });
  await ui.open();
  for (const code of codes) {
    await ui.connect();
    assert.equal(ui.status.textContent, italian[ui.window.YAAMRdpErrors[code]]);
    assert.equal(ui.disconnect.hidden, false);
    ui.disconnect.click();
    await nextTurn();
    assert.equal(ui.form.hidden, false);
  }
});

test("a model open reconnects a saved desktop once and draws it in the active chat", async t => {
  let connected = false;
  const ui = renderer(t, params => {
    if (params.op === "connectSaved") connected = true;
    if (params.op === "screen") return frame;
    return { ok: true, state: connected ? "connected" : "disconnected", saved: !connected };
  });
  ui.window.YAAMChatRdp.openActive("chat-a");
  await nextTurn();
  assert.equal(ui.dialog.querySelector("[data-rdp-forget]").hidden, false);
  assert.ok(ui.calls.every(call => call.op === "status"));
  const panel = ui.window.YAAMChatRdp;
  assert.equal(panel.openActive("chat-b", true).state, "chat_inactive");
  panel.openActive("chat-a", true);
  panel.openActive("chat-a", true);
  await nextTurn();
  assert.deepEqual(ui.calls.filter(call => call.op === "connectSaved"), [{ chatId: "chat-a", op: "connectSaved" }]);
  assert.equal(ui.screen.hidden, false);
  assert.equal(ui.dialog.open, true);
});

test("MCP login displays the active chat and lets a background chat open its desktop from Connections", async t => {
  const ui = renderer(t, params => params.op === "screen" ? frame : { ok: true, state: "connected" });
  const started = chatId => ui.activity(false, { op: "connect", state: "connecting", chatId });
  started("chat-b");
  assert.equal(ui.dialog.open, false);
  started("chat-a");
  await nextTurn();
  assert.equal(ui.dialog.open, true);
  assert.equal(ui.screen.hidden, false);
  assert.deepEqual(ui.calls.map(call => call.op), ["status", "screen"]);
  ui.dialog.querySelector("[data-rdp-close]").click();
  ui.showConnections(true);
  assert.equal(ui.window.YAAMChatRdp.openActive("chat-b", true).state, "panel_open");
  await nextTurn();
  assert.equal(ui.screen.hidden, false);
  assert.equal(ui.calls.at(-1).chatId, "chat-b");
  assert.equal(ui.window.YAAMChat.active().id, "chat-a");
});

test("a late catalog response cannot relabel a reopened remote desktop", async t => {
  const stale = Promise.withResolvers();
  let reads = 0;
  const ui = renderer(t, () => ({ ok: true, state: "disconnected" }), undefined, () => ++reads === 1
    ? stale.promise : { ok: true, chats: [{ id: "chat-b", title: "Target Chat", identifierLabel: "park", identifierColor: "#238e3e" }] });
  ui.window.YAAMChatRdp.openActive("chat-a", true);
  const owner = ui.dialog.querySelector("[data-rdp-chat]");
  assert.equal(owner.textContent, "Title chat-a");
  ui.dialog.querySelector("[data-rdp-close]").click();
  ui.showConnections(true);
  ui.window.YAAMChatRdp.openActive("chat-b", true);
  await nextTurn();
  stale.resolve({ ok: true, chats: [{ id: "chat-a", title: "Previous chat", identifierLabel: "blue" }] });
  await nextTurn();
  assert.equal(owner.textContent, "Target Chat (@park)");
  assert.equal(owner.querySelector("[style]").style.color, "rgb(35, 142, 62)");
});
