const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const source = fs.readFileSync(require.resolve("../src/renderer/js/chat-composer-persistence.js"), "utf8");
const tick = () => new Promise(resolve => setImmediate(resolve));
const clone = value => JSON.parse(JSON.stringify(value));

function setup(save = async () => ({ ok: true }), canDiscardDraft) {
  const chat = { id: "composer-test", messages: [] };
  const state = { version: 1, draft: { text: "", quotes: [], attachments: [], kb: [],
    provider: "grok", model: "grok-test", effort: "high", permissionMode: "ask" },
  queue: { paused: true, pending: [] } };
  const timers = new Map(), calls = [], errors = [], saved = [];
  let nextTimer = 0, enabled = true, seed = { createdAt: "2026-09-15T10:00:00Z" };
  const window = { YAAM: { async saveChatComposerState(id, value, creation) {
    calls.push({ id, state: clone(value), seed: creation });
    return save(id, value, creation);
  } } };
  vm.runInNewContext(source, { window,
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  const persistence = window.YAAMChatComposerPersistence.create({
    getChat: () => chat, getSnapshot: () => clone(state), getSeed: () => seed,
    canSave: () => enabled, canDiscardDraft, onError: key => errors.push(key), onSaved: result => saved.push(result),
  });
  return { persistence, chat, state, timers, calls, errors, saved,
    disable: () => { enabled = false; }, clearSeed: () => { seed = undefined; } };
}

test("composer autosave coalesces typing and captures the last keystroke before a close flush", async () => {
  const h = setup();
  h.state.draft.text = "First"; h.persistence.changed();
  h.state.draft.text = "First\nUltimo carattere 🙂"; h.persistence.changed();
  await h.persistence.settle();
  assert.equal(h.timers.size, 0);
  assert.equal(h.calls.length, 1);
  assert.equal(h.chat.composerState.draft.text, h.state.draft.text);
  await h.persistence.flush();
  assert.equal(h.timers.size, 0);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].state.draft.text, h.state.draft.text);
  await h.persistence.flush();
  assert.equal(h.calls.length, 1, "an unchanged successful state is not rewritten");
});

test("an in-flight autosave cannot overwrite a newer draft or resurrect a cleared queue", async () => {
  let release;
  const firstWrite = new Promise(resolve => { release = resolve; });
  let count = 0;
  const h = setup(async () => { if (++count === 1) await firstWrite; return { ok: true }; });
  h.state.draft.text = "Old draft";
  h.state.queue.pending = [{ id: "pending-one", text: "Waiting" }];
  const first = h.persistence.flush(); await tick();
  h.state.draft.text = "New draft";
  const second = h.persistence.flush();
  h.state.draft.text = ""; h.state.queue.pending = [];
  const last = h.persistence.flush(); await tick();
  assert.equal(h.calls.length, 1, "writes must be serialized");
  assert.equal(h.calls[0].state.draft.text, "Old draft");
  release(); await Promise.all([first, second, last]);
  assert.deepEqual(h.calls.map(call => call.state.draft.text), ["Old draft", "New draft", ""]);
  assert.deepEqual(h.calls.at(-1).state.queue.pending, []);
  assert.equal(h.chat.composerState.draft.text, "");
});

test("clearing during creation and retyping during discard preserve the latest draft", async () => {
  const pending = [];
  const h = setup(() => new Promise(resolve => pending.push(resolve)),
    () => h.saved.at(-1)?.created && !h.state.draft.text.trim());
  h.state.draft.text = "Again";
  h.persistence.changed();
  await tick();
  h.state.draft.text = "";
  h.persistence.changed();
  assert.equal(h.calls.length, 1);
  pending.shift()({ ok: true, created: true });
  await tick();
  assert.equal(h.calls[1].seed.discardIfEmpty, true);
  assert.equal(h.calls[1].state.draft.text, "");
  h.state.draft.text = "Again";
  h.persistence.changed();
  const closing = h.persistence.destroy();
  assert.equal(h.calls.length, 2);
  pending.shift()({ ok: true, discarded: true });
  await tick();
  assert.equal(h.calls[2].seed?.discardIfEmpty, undefined);
  assert.equal(h.calls[2].state.draft.text, "Again");
  pending.shift()({ ok: true, created: true });
  await closing;
  assert.equal(h.calls.length, 3);
  assert.equal(h.chat.composerState.draft.text, "Again");
});

test("failed saves reject shutdown, report once and retry identical state without further typing", async () => {
  let fail = true;
  const h = setup(async () => fail ? { ok: false } : { ok: true });
  h.state.draft.text = "Do not lose me";
  await assert.rejects(h.persistence.flush(), /Could not save the chat draft/);
  await assert.rejects(h.persistence.flush(), /Could not save the chat draft/);
  assert.deepEqual(h.errors, ["Could not save the chat draft."]);
  fail = false; await h.persistence.flush();
  assert.equal(h.calls.length, 3);
  assert.equal(h.saved.length, 1);
  fail = true; h.state.draft.text += " edited";
  await assert.rejects(h.persistence.flush(), /Could not save the chat draft/);
  assert.equal(h.errors.length, 2, "a failure after recovery is reported again");
});

test("missing new chats are retried after transcript creation and late writes respect deletion", async () => {
  let exists = false;
  const h = setup(async () => exists ? { ok: true } : { ok: true, missing: true });
  await h.persistence.flush();
  assert.ok(h.calls[0].seed);
  exists = true; h.clearSeed(); await h.persistence.flush();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].seed, undefined);
  h.state.draft.text = "Deleted chat";
  const pending = h.persistence.flush(); h.disable(); await pending;
  assert.equal(h.calls.length, 2, "deletion suppresses snapshots waiting to write");
});

test("controller disposal flushes its last draft and clears delayed autosaves", async () => {
  const h = setup();
  h.state.draft.text = "Hidden pane draft"; h.persistence.changed();
  await h.persistence.destroy();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].state.draft.text, "Hidden pane draft");
  assert.equal(h.timers.size, 0);
  h.state.draft.text = "After disposal"; h.persistence.changed(); await h.persistence.flush();
  assert.equal(h.calls.length, 1);
});
