const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { createArchiveSearch, registerArchiveSearchIpc } = require("../src/main/chat-subagent-search");
const { createFixture, until } = require("./subagent-archive-search-fixture.cjs");

async function fixture(t) {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-progressive-search-"));
  const f = createFixture(scratch);
  t.after(async () => { f.release(); await f.dispose(); await fs.rm(scratch, { recursive: true, force: true }); });
  return f;
}

test("real workers publish full-text matches before the gated scan finishes", { timeout: 10000 }, async t => {
  const f = await fixture(t), events = [];
  let finished = false;
  const pending = f.search(f.folder, "parent", "zaffiro", { requestId: "first",
    progress: event => events.push(event) }).then(result => { finished = true; return result; });
  await until(() => f.gated() && events.some(event => event.ids.includes("early")), "partial full-text result");
  assert.equal(finished, false);
  const partial = events.find(event => event.ids.includes("early"));
  assert.equal(partial.done, false);
  assert.equal(partial.requestId, "first");
  assert.ok(partial.scanned < partial.total);
  assert.equal(f.workers(), 2);
  f.release();
  const result = await pending;
  assert.equal(result.done, true);
  assert.deepEqual(result.ids.sort(), ["early", "slow"]);
  assert.equal(result.scanned, 4);
  assert.equal(result.total, 4);
  assert.equal(events.at(-1).done, true);
  assert.deepEqual((await f.search(f.folder, "parent", "ametista")).ids, ["alias"]);
  assert.equal(f.workers(), 2);
});

test("archive searches visible messages, literal user examples and historical native formats", async t => {
  const f = await fixture(t);
  f.release();
  for (const [query, ids] of [
    ["opale", ["early"]], ["tormalina", ["early"]], ["paraiba", ["early"]],
    ["interno-call", []], ["interno-arg", []], ["interno-sistema", []], ["interno-recipient", []],
    ["riflessione-privata", []], ["metadato-interno", []], ["risposta-pubblica", ["new"]],
    ["soloArchivio", []], ["argomento-archivio", []], ["risultato-archivio", []],
    ["blocco-archivio", []], ["legacy-archivio", []],
    ["testo-strutturato", ["early"]], ["esempio-letterale", ["early"]], ["risposta-nativa", ["slow"]],
  ]) {
    const result = await f.search(f.folder, "parent", query);
    assert.equal(result.ok, true, result.detail);
    assert.deepEqual(result.ids, ids, query);
  }
});

test("alias continuations retain their full native history and refresh after file changes", async t => {
  const {continuationId} = require("../src/main/chat-subagent-delete");
  const f = await fixture(t);
  f.release();
  const child = continuationId("parent", "old-alias");
  const native = {id: "alias", aliases: ["old-alias"], parentChatId: "parent",
    output: "x".repeat(260000) + " granato-storico"};
  f.write(child, native, "native.json");
  assert.deepEqual((await f.search(f.folder, "parent", "granato-storico")).ids, ["alias"]);
  f.write(child, {...native, output: "diaspro-nuovo"}, "native.json");
  assert.deepEqual((await f.search(f.folder, "parent", "granato-storico")).ids, []);
  assert.deepEqual((await f.search(f.folder, "parent", "diaspro-nuovo")).ids, ["alias"]);
  f.write(child, {...native, parentChatId: "altro"}, "native.json");
  const foreign = await f.search(f.folder, "parent", "granato-storico");
  assert.equal(foreign.ok, false);
  assert.deepEqual(foreign.ids, []);
});

test("a legacy parent-only archive retains searchable text past the chip preview limit", async t => {
  const f = await fixture(t);
  f.release();
  f.items[2].output = "x".repeat(205000) + " termine-storico";
  f.items[2].messages = [{ role: "assistant", content: "risposta-storica" }];
  f.write("parent", f.parent);
  for (const query of ["termine-storico", "risposta-storica"]) {
    assert.deepEqual((await f.search(f.folder, "parent", query)).ids, ["new"]);
  }
  f.write("child", { ...f.parent, id: "child", subagentOrigin: { chatId: "parent", id: "new" } });
  assert.equal((await f.search(f.folder, "child", "termine-storico")).ok, false);
});

test("project archives recover missing links without searching the parent's prose or generated seed appendix", async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-recovered-search-"));
  t.after(() => fs.rm(temp, {recursive: true, force: true}));
  const folder = path.join(temp, "YAAM-data", "chats"), parent = "parent", agent = "lost-link";
  const child = require("../src/main/chat-subagent-delete").continuationId(parent, agent);
  async function write(id, data) {
    await fs.mkdir(path.join(folder, id), {recursive: true});
    await fs.writeFile(path.join(folder, id, id + ".json"), JSON.stringify(data));
  }
  await write(parent, {id: parent, tasks: [{agentId: agent}], messageDeletionVersion: "removed",
    messages: [{role: "user", content: "prosa-solo-nel-padre"}]});
  await write(child, {id: child, subagentArchived: true,
    subagentOrigin: {id: agent, chatId: parent, status: "waiting", nativeStatus: "completed", archived: true},
    messages: [{role: "assistant", subagentSeed: "result", content: "acquamarina", answerText: "acquamarina\n\n[YAAM subagent context]\nmetadati-seed"},
      {role: "user", sender: "parent", content: "mandato successivo"}]});
  const client = createArchiveSearch();
  for (const [query, ids] of [["mandato successivo", [agent]], ["acquamarina", [agent]],
    ["prosa-solo-nel-padre", []], ["metadati-seed", []]]) {
    const result = await client.search(folder, parent, query);
    assert.equal(result.ok, true, result.detail);
    assert.deepEqual(result.ids, ids, query);
  }
});

test("new queries cancel old progress and rapid replacements keep the two-worker bound", { timeout: 10000 }, async t => {
  const f = await fixture(t), service = f.service(), events = [];
  const old = service.search(f.folder, "parent", "zaffiro", { requestId: "old", progress: event => events.push(event) });
  await until(() => f.gated() && events.some(event => event.ids.includes("early")));
  const count = events.length;
  const replaced = [];
  for (let index = 0; index < 12; index++) replaced.push(service.search(f.folder, "parent", "nuova", { requestId: "new-" + index }));
  assert.equal((await old).cancelled, true);
  f.release();
  const results = await Promise.all(replaced);
  assert.ok(results.slice(0, -1).every(result => result.cancelled));
  assert.deepEqual(results.at(-1).ids, ["new"]);
  assert.equal(events.length, count, "cancelled query must never publish again");
  assert.equal(f.workers(), 2);
});

test("explicit cancellation settles a blocked search and the pool remains usable", { timeout: 10000 }, async t => {
  const f = await fixture(t), service = f.service(), events = [];
  const pending = service.search(f.folder, "parent", "zaffiro", { progress: event => events.push(event) });
  await until(() => f.gated());
  service.cancel();
  assert.equal((await pending).cancelled, true);
  const count = events.length;
  f.release();
  assert.deepEqual((await service.search(f.folder, "parent", "nuova")).ids, ["new"]);
  assert.equal(events.length, count);
});

test("errors preserve partial ids, settle all workers and allow a retry", { timeout: 10000 }, async t => {
  const f = await fixture(t), events = [];
  const pending = f.search(f.folder, "parent", "zaffiro", { progress: event => events.push(event) });
  await until(() => f.gated() && events.some(event => event.ids.includes("early")));
  await fs.writeFile(f.slowFile, "{invalid");
  f.release();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.done, true);
  assert.deepEqual(result.ids, ["early"]);
  assert.equal(events.at(-1).ok, false);
  await fs.writeFile(f.slowFile, JSON.stringify({ output: "zaffiro" }));
  assert.deepEqual((await f.search(f.folder, "parent", "zaffiro")).ids.sort(), ["early", "slow"]);
});

test("invalid requests and unavailable parents return terminal errors", async t => {
  const f = await fixture(t);
  for (const [folder, id, query] of [[f.folder, "../escape", "x"], [f.folder, "parent", "x".repeat(1001)], [null, "parent", "x"]]) {
    const result = await f.search(folder, id, query);
    assert.equal(result.ok, false); assert.equal(result.done, true);
  }
  assert.equal(f.workers(), 0);
  const missing = await f.search(f.folder, "missing", "x");
  assert.equal(missing.ok, false); assert.equal(missing.done, true);
});

test("service failures settle the active request and allow a fresh search", async t => {
  const f = await fixture(t);
  f.release();
  let fail = true;
  const client = createArchiveSearch({call(method, params) {
    if (fail) { fail = false; throw new Error("Engine connection lost"); }
    return f.call(method, params);
  }});
  const first = await client.search(f.folder, "parent", "nuova");
  assert.equal(first.ok, false);
  assert.equal(first.errorKey, "Could not search the subagent archive.");
  assert.deepEqual((await client.search(f.folder, "parent", "nuova")).ids, ["new"]);
});

test("IPC guards frames, cancels navigation and destruction, and blocks progress after folder changes", async t => {
  const handlers = new Map(), ipcMain = new EventEmitter();
  ipcMain.handle = (name, handler) => handlers.set(name, handler);
  const sender = new EventEmitter(), frame = { url: "file:///fixture.html" }, sent = [];
  sender.mainFrame = frame; sender.isDestroyed = () => false; sender.send = (...args) => sent.push(args);
  const event = { sender, senderFrame: frame };
  let folder = "/synthetic/chats", options, cancels = 0, disposes = 0;
  const close = registerArchiveSearchIpc({ ipcMain, getFolder: () => folder, createSearch: () => ({
    search: async (_folder, _id, _query, opts) => { options = opts; return { ok: true }; },
    cancel: () => cancels++, dispose: () => disposes++,
  }) });
  t.after(close);
  const handler = handlers.get("chat:search-subagent-archive");
  assert.equal((await handler({ ...event, senderFrame: { url: frame.url } }, "parent", "x", "id")).ok, false);
  assert.equal((await handler(event, "parent", "x", undefined)).ok, false);
  await handler(event, "parent", "x", "id");
  options.progress({ requestId: "id", ids: ["early"] });
  assert.equal(sent.length, 1);
  folder = "/different/chats";
  options.progress({ requestId: "id", ids: ["slow"] });
  assert.equal(sent.length, 1); assert.equal(cancels, 1);
  sender.emit("did-start-navigation", {}, "", false, true);
  ipcMain.emit("chat:cancel-subagent-archive-search", event);
  assert.equal(cancels, 3);
  sender.emit("destroyed"); assert.equal(disposes, 1);
});
