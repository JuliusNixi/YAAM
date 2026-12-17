const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { createChatStorage } = require("../src/main/chat-storage");
const { seed, identity } = require("../src/renderer/js/chat-subagent-conversation");
const { chatFile } = require("../src/shared/project-layout");

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t, replaceNativeContext = async () => ({ ok: true, inactive: true })) {
  // No disk or provider process: every ungated operation resolves in the
  // microtask queue, so one event-loop turn deterministically exposes races.
  const folder = path.resolve("/memory-archive/chats");
  const agent = { id: "native-child", aliases: ["spawn-receipt"], title: "Esaminare dati", input: "Verifica",
    status: "completed", resolution: { source: "llm", summary: "Risultato verificato", resolvedAt: "2026-09-27T10:00:00Z" } };
  const parent = { id: "parent", identifier: { custom: "ArchiveRace" }, provider: "openai", model: "small",
    effort: "low", permissionMode: "ask", messages: [{ role: "user", content: "Controlla" },
      { role: "assistant", content: "Verificato", subagents: [agent] }] };
  const children = await Promise.all([agent.id, ...agent.aliases].map(async id =>
    seed(parent, { ...agent, id, aliases: [agent.id, ...agent.aliases].filter(value => value !== id) }, await identity(parent.id, id))));
  const files = new Map([parent, ...children].map(chat => [chatFile(folder, chat.id), JSON.stringify(chat)]));
  const directories = new Set();
  const addDirectory = directory => {
    for (let current = path.resolve(directory); !directories.has(current); current = path.dirname(current)) {
      directories.add(current);
    }
  };
  for (const filename of files.keys()) addDirectory(path.dirname(filename));
  const writeGates = new Map(), writeErrors = new Map(), operations = [], cleanup = [];
  const fileSystem = {
    mkdir: async directory => { addDirectory(directory); },
    // Native task sidecars are optional; a missing one must report ENOENT,
    // matching the production realpath check instead of breaking every save.
    realpath: async filename => {
      const canonical = path.resolve(filename);
      if (!files.has(canonical) && !directories.has(canonical)) {
        throw Object.assign(new Error("Missing file or directory"), { code: "ENOENT" });
      }
      return canonical;
    },
    lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
    readFile: async filename => {
      if (!files.has(filename)) throw Object.assign(new Error("Missing file"), { code: "ENOENT" });
      return files.get(filename);
    },
    writeFile: async (filename, value) => { files.set(filename, value); },
    rename: async (source, destination) => {
      const failure = writeErrors.get(destination);
      if (failure) { writeErrors.delete(destination); throw failure; }
      const gate = writeGates.get(destination);
      if (gate) {
        writeGates.delete(destination);
        gate.entered.resolve();
        await gate.release.promise;
      }
      files.set(destination, files.get(source));
      files.delete(source);
    },
    unlink: async filename => { files.delete(filename); },
    readdir: async () => [],
    rm: async filename => { files.delete(filename); },
  };
  const store = createChatStorage({ fileSystem, useWorker: false, replaceNativeContext });
  t.after(async () => {
    for (const release of cleanup) release();
    await Promise.allSettled(operations);
    await store.drain();
  });
  return { store, folder, parent, agent, children, cleanup,
    track: promise => { operations.push(promise); return promise; },
    load: chat => JSON.parse(files.get(chatFile(folder, chat.id))),
    failNextWrite(chat) {
      writeErrors.set(chatFile(folder, chat.id), Object.assign(new Error("ENOSPC: archive commit failed"), { code: "ENOSPC" }));
    },
    pauseNextWrite(chat) {
      const gate = { entered: deferred(), release: deferred() };
      writeGates.set(chatFile(folder, chat.id), gate);
      cleanup.push(gate.release.resolve);
      return gate;
    } };
}

test("archive waits for earlier saves of every child alias and freezes their latest history", { timeout: 5000 }, async t => {
  let archiveCalls = 0;
  const f = await fixture(t, async () => { archiveCalls++; return { ok: true, inactive: true }; });
  const gates = f.children.map(child => f.pauseNextWrite(child));
  const snapshots = f.children.map((child, index) => ({ ...child,
    messages: [...child.messages, { role: "user", content: `Pending input ${index}` }] }));
  const saves = snapshots.map(child => f.track(f.store.save(f.folder, child)));
  await Promise.all(gates.map(gate => gate.entered.promise));
  const archived = f.track(f.store.archiveSubagent(f.folder, f.parent.id, f.agent.id));
  await nextTurn();
  assert.equal(archiveCalls, 0, "native archive must wait for earlier child saves");
  gates[0].release.resolve();
  assert.equal((await saves[0]).ok, true);
  await nextTurn();
  assert.equal(archiveCalls, 0, "an alias continuation also owns a save queue");
  gates[1].release.resolve();
  assert.equal((await saves[1]).ok, true);
  assert.equal((await archived).ok, true);
  assert.equal(archiveCalls, 1);
  for (const [index, child] of f.children.entries()) {
    const saved = f.load(child);
    assert.equal(saved.subagentArchived, true);
    assert.equal(saved.subagentOrigin.archived, true);
    assert.deepEqual(saved.messages, snapshots[index].messages, "no accepted input is lost by archiving");
    assert.equal((await f.store.save(f.folder, child)).archived, true);
    assert.deepEqual(f.load(child), saved, "a later stale snapshot cannot unfreeze the archive");
  }
});

test("child saves arriving during native archive ACK wait and cannot alter the archive", { timeout: 5000 }, async t => {
  const entered = deferred(), release = deferred();
  const f = await fixture(t, async () => {
    entered.resolve();
    await release.promise;
    return { ok: true, contextReplaced: true, release: async () => ({ ok: true, released: true }) };
  });
  f.cleanup.push(release.resolve);
  const archived = f.track(f.store.archiveSubagent(f.folder, f.parent.id, f.agent.id));
  await entered.promise;
  let settled = 0;
  const saves = f.children.map(child => f.track(f.store.save(f.folder, { ...child,
    messages: [...child.messages, { role: "user", content: "Late input" }] }).then(result => { settled++; return result; })));
  await nextTurn();
  assert.equal(settled, 0, "child saves must remain behind the archive's queue reservation");
  release.resolve();
  assert.equal((await archived).ok, true);
  for (const [index, result] of (await Promise.all(saves)).entries()) {
    assert.equal(result.archived, true);
    assert.deepEqual(f.load(f.children[index]).messages, f.children[index].messages);
    assert.equal(f.load(f.children[index]).subagentArchived, true);
  }
});

test("an earlier child checkpoint can commit and release before the archive acquires native context", { timeout: 5000 }, async t => {
  const entered = deferred(), release = deferred(), order = [];
  const f = await fixture(t, async (_folder, _chat, reason) => {
    order.push(reason);
    if (reason === "compaction") { entered.resolve(); await release.promise; }
    return { ok: true, contextReplaced: true, release: async () => {
      order.push(`${reason}:released`);
      return { ok: true, released: true };
    } };
  });
  f.cleanup.push(release.resolve);
  const child = { ...f.children[0], compaction: { summary: "Saved child summary", through: 1 } };
  const saved = f.track(f.store.save(f.folder, child));
  await entered.promise;
  const archived = f.track(f.store.archiveSubagent(f.folder, f.parent.id, f.agent.id));
  await nextTurn();
  assert.deepEqual(order, ["compaction"]);
  release.resolve();
  assert.equal((await saved).ok, true);
  assert.equal((await archived).ok, true);
  assert.deepEqual(order, ["compaction", "compaction:released", "archive", "archive:released"]);
  assert.equal(f.load(child).compaction.summary, "Saved child summary");
  assert.equal(f.load(child).subagentArchived, true);
  assert.deepEqual(f.load(child).messages, child.messages);
});

test("a failed parent commit leaves every child unarchived and preserves its history", async t => {
  const commits = [];
  const f = await fixture(t, async () => ({ ok: true, contextReplaced: true,
    release: async committed => { commits.push(committed); return { ok: true }; } }));
  f.failNextWrite(f.parent);
  const result = await f.store.archiveSubagent(f.folder, f.parent.id, f.agent.id);
  assert.equal(result.ok, false);
  assert.equal(result.saved, undefined);
  assert.match(result.detail, /ENOSPC/);
  assert.deepEqual(commits, [false]);
  assert.deepEqual(f.load(f.parent), f.parent);
  for (const child of f.children) assert.deepEqual(f.load(child), child);
  assert.equal((await f.store.archiveSubagent(f.folder, f.parent.id, f.agent.id)).ok, true, "failed commit releases every queue for retry");
  for (const child of f.children) {
    assert.equal(f.load(child).subagentArchived, true);
    assert.deepEqual(f.load(child).messages, child.messages);
  }
});

test("a child flag write failure reports the durable parent archive and retries without losing history", async t => {
  const commits = [];
  const f = await fixture(t, async () => ({ ok: true, contextReplaced: true,
    release: async committed => { commits.push(committed); return { ok: true }; } }));
  f.failNextWrite(f.children[0]);
  const result = await f.store.archiveSubagent(f.folder, f.parent.id, f.agent.id);
  assert.equal(result.ok, false);
  assert.equal(result.saved, true);
  assert.match(result.detail, /ENOSPC/);
  assert.deepEqual(commits, [true]);
  assert.ok(result.dismissedSubagents.includes(f.agent.id));
  assert.equal(f.load(f.parent).subagentDeletionVersion, result.generation);
  for (const child of f.children) {
    assert.deepEqual(f.load(child).messages, child.messages);
    const stale = { ...child, messages: [...child.messages, { role: "user", content: "Late input" }] };
    assert.equal((await f.store.save(f.folder, stale)).archived, true, "the durable parent already freezes all child saves");
  }
  assert.equal((await f.store.archiveSubagent(f.folder, f.parent.id, f.agent.id)).ok, true);
  for (const child of f.children) {
    assert.equal(f.load(child).subagentArchived, true);
    assert.deepEqual(f.load(child).messages, child.messages);
  }
});
