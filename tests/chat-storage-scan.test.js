const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createChatStorage, mapConcurrent, SCAN_CONCURRENCY } = require("../src/main/chat-storage");
const { chatFile } = require("../src/shared/project-layout");

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("folder scans keep the input order with a bounded number of reads in flight", async () => {
  let active = 0, peak = 0;
  const items = Array.from({ length: 50 }, (_, index) => index);
  const results = await mapConcurrent(items, 4, async item => {
    active += 1; peak = Math.max(peak, active);
    await pause((item * 7) % 5);
    active -= 1;
    return item * 2;
  });
  assert.deepEqual(results, items.map(item => item * 2));
  assert.equal(peak, 4);
  assert.deepEqual(await mapConcurrent([], 4, async () => 1), []);
  assert.deepEqual(await mapConcurrent([1, 2], 16, async (item, index) => [item, index]), [[1, 0], [2, 1]]);
  assert.ok(SCAN_CONCURRENCY > 1);
});

test("the first failure rejects a scan and starts no further reads", async () => {
  const started = [];
  await assert.rejects(mapConcurrent(Array.from({ length: 40 }, (_, index) => index), 3, async item => {
    started.push(item);
    await pause(2);
    if (item === 4) throw Object.assign(new Error("Disk failure"), { code: "EIO" });
    return item;
  }), { code: "EIO" });
  await pause(30);
  // Item 4 and at most the two reads beside it can be in flight when it fails.
  assert.ok(started.length <= 7, `started ${started.length} reads`);
});

test("first-message allocation skips malformed files and leaves imported records untouched", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-storage-scan-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const words = ["pineapple", "dolphin", "turtle"];
  const lists = { en: words, it: ["ananas", "delfino", "tartaruga"] };
  const storage = createChatStorage({ getIdentifierWords: () => words, getIdentifierLists: () => lists, randomInt: () => 0 });
  const ids = Array.from({ length: 48 }, (_, index) => `chat-${String(index).padStart(2, "0")}`);
  // Written in reverse so that directory order differs from name order.
  for (const id of [...ids].reverse()) {
    await fs.mkdir(path.join(folder, id));
    await fs.writeFile(chatFile(folder, id), JSON.stringify({ id, title: id, provider: "openai", model: "fixture",
      permissionMode: "ask", messages: [{ role: "user", content: id }] }));
  }
  await fs.mkdir(path.join(folder, "broken"));
  await fs.writeFile(chatFile(folder, "broken"), "{broken");
  await fs.mkdir(path.join(folder, "draft-only"));
  await fs.writeFile(chatFile(folder, "draft-only"), JSON.stringify({ id: "draft-only", draftOnly: true, messages: [] }));

  const created = await storage.save(folder, {id: "chat-new", provider: "openai", messages: [{role: "user", content: "First"}]});
  assert.equal(created.ok, true);
  assert.equal(created.identifier.word, words[0]);
  for (const id of ids) assert.equal(JSON.parse(await fs.readFile(chatFile(folder, id))).identifier, undefined);
  assert.equal(await fs.readFile(chatFile(folder, "broken"), "utf8"), "{broken");
});
