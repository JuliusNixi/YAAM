const test = require("node:test");
const assert = require("node:assert/strict");
const { createChatReadCache, fileVersion } = require("../src/main/chat-storage-cache");

function fixture(options = {}) {
  const files = new Map(); let reads = 0;
  const set = (name, data, { size = 100, version = 1 } = {}) => files.set(name, { data, size, version });
  const fileSystem = {
    async stat(name) {
      const file = files.get(name);
      if (!file) throw Object.assign(new Error("Missing"), { code: "ENOENT" });
      return { isFile: () => true, dev: 1, ino: name, size: file.size, mtimeMs: file.version, ctimeMs: file.version };
    },
    async readFile(name) { reads++; return files.get(name).data; },
  };
  const cache = createChatReadCache({ fileSystem, ...options });
  return { cache, set, files, fileSystem, get reads() { return reads; } };
}

test("worker reads reuse parsed snapshots for metadata, prefetch and opening without changing raw messages", async () => {
  const f = fixture(); f.set("chat", JSON.stringify({ id: "chat", messages: [{ role: "user", content: "Hello" }] }));
  const raw = await f.cache.read("chat");
  assert.deepEqual(raw.messages, [{ role: "user", content: "Hello" }]);
  assert.equal(await f.cache.read("chat"), raw);
  assert.equal(f.reads, 1);
});

test("concurrent prefetches parse once and observe filesystem replacements and deletions", async () => {
  const f = fixture(); f.set("chat", '{"content":"old"}');
  const [a, b] = await Promise.all([f.cache.read("chat"), f.cache.read("chat")]);
  assert.equal(a, b); assert.equal(f.reads, 1);
  f.set("chat", '{"content":"new"}', { version: 2 });
  assert.equal((await f.cache.read("chat")).content, "new"); assert.equal(f.reads, 2);
  f.files.delete("chat");
  await assert.rejects(f.cache.read("chat"), { code: "ENOENT" });
  f.set("chat", '{"content":"restored"}', { version: 2 });
  assert.equal((await f.cache.read("chat")).content, "restored"); assert.equal(f.reads, 3);
});

test("changed-during-read snapshots are never associated with the newer file version", async () => {
  const f = fixture(); f.set("chat", '{"content":"old"}');
  const read = f.fileSystem.readFile;
  let change = true;
  f.fileSystem.readFile = async name => {
    const text = await read(name);
    if (change) { change = false; f.set(name, '{"content":"new"}', { version: 2 }); }
    return text;
  };
  assert.equal((await f.cache.read("chat")).content, "old");
  assert.equal((await f.cache.read("chat")).content, "new");
  assert.equal(f.reads, 2);
});

test("worker cache bounds entries and bytes and skips oversized snapshots", async () => {
  const f = fixture({ maxEntries: 2, maxBytes: 2500 });
  for (const name of ["a", "b", "c"]) f.set(name, JSON.stringify({ name }));
  await f.cache.read("a"); await f.cache.read("b"); await f.cache.read("a"); await f.cache.read("c");
  const before = f.reads;
  await f.cache.read("a"); assert.equal(f.reads, before);
  await f.cache.read("b"); assert.equal(f.reads, before + 1);
  f.set("huge", '{}', { size: 1300 });
  await f.cache.read("huge"); await f.cache.read("huge"); assert.equal(f.reads, before + 3);
  f.cache.invalidate("b"); await f.cache.read("b"); assert.equal(f.reads, before + 4);
});

test("malformed replacement rejects without falling back to older cached content", async () => {
  const f = fixture(); f.set("chat", '{}'); await f.cache.read("chat");
  f.set("chat", '{broken', { version: 2 });
  await assert.rejects(f.cache.read("chat"), SyntaxError);
  f.set("chat", '{"fixed":true}', { version: 2 });
  assert.equal((await f.cache.read("chat")).fixed, true);
});

test("versioned reads name the file version they parsed, and none when the file changed meanwhile", async () => {
  const f = fixture(); f.set("chat", '{"content":"old"}');
  const first = await f.cache.readVersion("chat");
  assert.equal(first.chat.content, "old");
  assert.equal(first.version, fileVersion(await f.fileSystem.stat("chat")));
  assert.deepEqual(await f.cache.readVersion("chat"), first); assert.equal(f.reads, 1);
  f.set("chat", '{"content":"middle"}', { version: 2 });
  const read = f.fileSystem.readFile;
  let change = true;
  f.fileSystem.readFile = async name => {
    const text = await read(name);
    if (change) { change = false; f.set(name, '{"content":"new"}', { version: 3 }); }
    return text;
  };
  const raced = await f.cache.readVersion("chat");
  assert.equal(raced.chat.content, "middle");
  assert.equal(raced.version, null, "bytes read across a replacement belong to no version");
  const next = await f.cache.readVersion("chat");
  assert.equal(next.chat.content, "new");
  assert.equal(next.version, fileVersion(await f.fileSystem.stat("chat")));
});

test("a reader that retains nothing still names stable versions, and only regular files have one", async () => {
  const f = fixture({ maxEntries: 0 }); f.set("chat", '{"a":1}');
  const a = await f.cache.readVersion("chat"), b = await f.cache.readVersion("chat");
  assert.ok(a.version); assert.equal(a.version, b.version); assert.equal(f.reads, 2);
  assert.equal(fileVersion({ isFile: () => false, dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 }), null);
  assert.equal(fileVersion(null), null);
  assert.equal(fileVersion({ isFile: () => true, dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 }), "1:2:3:4:5");
});
