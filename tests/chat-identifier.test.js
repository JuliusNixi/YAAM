const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { allocateIdentifier, normalizeIdentifier, identifierKey, identifiersConflict, IDENTIFIERS_EXHAUSTED } = require("../src/main/chat-identifier");
const { createChatStorage } = require("../src/main/chat-storage");
const { IDENTIFIER_COLORS } = require("../src/shared/chat-identifier-colors");
const words = ["pineapple", "dolphin", "turtle"];
const lists = { en: words, it: ["ananas", "delfino", "tartaruga"] };
const storage = options => createChatStorage({ getIdentifierWords: () => words, getIdentifierLists: () => lists, randomInt: () => 0, ...options });
const chat = (id, extra = {}) => ({ id, title: "Original title", createdAt: "2026-09-01T10:00:00.000Z", updatedAt: "2026-09-02T10:00:00.000Z",
  messages: [{ role: "user", content: `Prompt for ${id}` }], provider: "grok", model: "model", effort: "high", ...extra });
const composer = () => ({ version: 1,
  draft: { text: "Draft only", quotes: [], attachments: [], kb: [], provider: "grok", model: "model", effort: "high", permissionMode: "ask" },
  queue: { paused: false, pending: [] } });
const draftChat = (id, extra = {}) => ({ id, title: "Draft", createdAt: "2026-09-01T10:00:00.000Z", updatedAt: "2026-09-02T10:00:00.000Z",
  messages: [], composerState: composer(), provider: "grok", model: "model", effort: "high", ...extra });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-chat-identifiers-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "chats"); await fs.mkdir(folder);
  const filename = id => path.join(folder, id, `${id}.json`);
  return { root, folder, filename, write: async (id, value) => {
    const file = filename(id);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(value, null, 2));
  }, read: async id => JSON.parse(await fs.readFile(filename(id), "utf8")) };
}

test("identifiers use canonical English words and arbitrary positive decimal string suffixes", () => {
  const huge = "9".repeat(1000);
  assert.deepEqual(normalizeIdentifier({ word: "pineapple", suffix: huge, ignored: true }), { word: "pineapple", suffix: huge });
  assert.equal(identifierKey({ word: "dolphin", suffix: "2" }), "2:dolphin");
  for (const value of [null, [], {}, { word: "Pineapple", suffix: "1" }, { word: "sea-lion", suffix: "1" },
    { word: "sea lion", suffix: "1" }, { word: "dolphin2", suffix: "1" }, { word: "anànas", suffix: "1" },
    ...[1, "", "0", "01", "-1", "1.0", "1e2", " 1", "1\n"].map(suffix => ({ word: "pineapple", suffix }))]) {
    assert.equal(normalizeIdentifier(value), null, JSON.stringify(value));
  }
});

test("allocation uses only free base words and rejects exhaustion without numeric fallbacks", () => {
  const reserved = [], bounds = [];
  for (let index = 0; index < 3; index++) reserved.push(allocateIdentifier(words, reserved, maximum => { bounds.push(maximum); return maximum - 1; }));
  assert.deepEqual(reserved, [{word: "turtle", suffix: "1"}, {word: "dolphin", suffix: "1"}, {word: "pineapple", suffix: "1"}]);
  assert.deepEqual(bounds, [3, 2, 1]);
  assert.throws(() => allocateIdentifier(words, reserved), {message: IDENTIFIERS_EXHAUSTED});
  reserved.splice(1, 1);
  assert.deepEqual(allocateIdentifier(words, reserved, () => 0), {word: "dolphin", suffix: "1"});
  assert.deepEqual(allocateIdentifier(["pineapple", "pineapple"], [], () => 0), {word: "pineapple", suffix: "1"});
  for (const invalid of [[], null, ["Pineapple"], ["two words"], [7]]) assert.throws(() => allocateIdentifier(invalid, []));
  assert.throws(() => allocateIdentifier(words, [], () => 3));
});

test("simultaneous new chats stop at exhaustion across separate storage instances", {timeout: 10000}, async t => {
  const f = await fixture(t), first = storage(), second = storage();
  const results = await Promise.all(Array.from({length: 36}, (_, index) => (index % 2 ? first : second).save(f.folder, chat(`chat-${index}`))));
  const saved = results.filter(result => result.ok), refused = results.filter(result => !result.ok);
  assert.equal(saved.length, words.length);
  assert.equal(refused.length, 33);
  assert.equal(new Set(saved.map(result => identifierKey(result.identifier))).size, words.length);
  assert.ok(refused.every(result => result.errorKey === IDENTIFIERS_EXHAUSTED));
  for (const result of saved) assert.deepEqual((await f.read(result.id)).identifier, result.identifier);
  for (let index = 0; index < results.length; index++) if (!results[index].ok) await assert.rejects(fs.stat(f.filename(`chat-${index}`)), {code: "ENOENT"});
});

test("the allocation lock spans the write but does not block independent project folders", { timeout: 10000 }, async t => {
  const fixtureState = await fixture(t), entered = deferred(), release = deferred();
  const otherFolder = path.join(fixtureState.root, "other-project", "chats");
  await fs.mkdir(otherFolder, { recursive: true });
  let writes = 0;
  const store = storage({ fileSystem: { ...fs, rename: async (temporary, target) => {
    if (target === fixtureState.filename("first")) { writes++; entered.resolve(); await release.promise; }
    if (target === fixtureState.filename("second")) writes++;
    return fs.rename(temporary, target);
  } } });
  const first = store.save(fixtureState.folder, chat("first"));
  await entered.promise;
  const second = store.save(fixtureState.folder, chat("second"));
  const independent = await store.save(otherFolder, chat("other"));
  assert.deepEqual(independent.identifier, { word: "pineapple", suffix: "1" });
  assert.equal(writes, 1, "another chat cannot commit using an identifier not yet visible on disk");
  release.resolve();
  assert.deepEqual((await first).identifier, { word: "pineapple", suffix: "1" });
  assert.deepEqual((await second).identifier, { word: "dolphin", suffix: "1" });
});

test("deletion releases the exact identifier after exhaustion and storage restart", async t => {
  const f = await fixture(t);
  let store = storage({getIdentifierWords: () => words.slice(0, 2)});
  const first = await store.save(f.folder, chat("first"));
  const second = await store.save(f.folder, chat("second"));
  assert.equal((await store.save(f.folder, chat("third"))).errorKey, IDENTIFIERS_EXHAUSTED);
  store = storage({getIdentifierWords: () => words.slice(0, 2)});
  assert.equal((await store.save(f.folder, chat("fourth"))).errorKey, IDENTIFIERS_EXHAUSTED);
  assert.equal((await store.remove(f.folder, "second")).ok, true);
  assert.deepEqual((await store.save(f.folder, chat("reused"))).identifier, second.identifier);
  assert.deepEqual((await f.read("first")).identifier, first.identifier);
});

test("saved empty chats and drafts receive stable identifiers before their first message", async t => {
  const f = await fixture(t);
  let samples = 0;
  const store = storage({ randomInt: () => { samples++; return 0; } });
  assert.equal((await store.save(f.folder, draftChat("draft"))).ok, true);
  assert.equal((await f.read("draft")).draftOnly, true);
  const forged = { word: "forged", suffix: "1" };
  for (let pass = 0; pass < 2; pass++) {
    const empty = await store.save(f.folder, chat("empty", { messages: [], identifier: forged }));
    assert.deepEqual(empty.identifier, { word: "dolphin", suffix: "1" });
    assert.deepEqual((await f.read("empty")).identifier, empty.identifier);
  }
  assert.equal(samples, 4);
  assert.deepEqual((await f.read("draft")).identifier, {word:"pineapple", suffix:"1"});
  const storedDraft = await f.read("draft");
  const promoted = await store.save(f.folder, { ...storedDraft, messages: [{ role: "user", content: "First sent prompt" }], identifier: forged });
  assert.deepEqual(promoted.identifier, { word: "pineapple", suffix: "1" });
  assert.equal((await f.read("draft")).draftOnly, undefined);
  assert.equal(samples, 4, "promotion keeps both the identifier and its initial color");
  const emptyPromoted = await store.save(f.folder, chat("empty"));
  assert.deepEqual(emptyPromoted.identifier, { word: "dolphin", suffix: "1" });
});

test("persisted identifiers ignore stale payloads and survive rename, composer, reading and message deletion saves", async t => {
  const f = await fixture(t);
  const store = storage();
  const saved = await store.save(f.folder, chat("named", { identifier: { word: "forged", suffix: "200" } }));
  const identifier = saved.identifier;
  const stale = await f.read("named");
  for (const value of [undefined, { word: "forged", suffix: "1" }, { word: "bad", suffix: "01" }]) {
    assert.deepEqual((await store.save(f.folder, { ...stale, identifier: value })).identifier, identifier);
  }
  await store.rename(f.folder, "named", "Renamed title");
  await store.saveComposerState(f.folder, "named", composer());
  await store.saveReadingPosition(f.folder, "named", { version: 1, scrollTop: 123, atBottom: false });
  await store.save(f.folder, { ...stale, messages: [], identifier: { word: "forged", suffix: "3" } });
  const final = await f.read("named");
  assert.deepEqual(final.identifier, identifier);
  assert.equal(final.title, "Renamed title");
  assert.deepEqual(final.composerState, composer());
  assert.deepEqual(final.readingPosition, { version: 1, scrollTop: 123, atBottom: false });
});

test("custom identifiers preserve case, enforce ASCII length and collide with every translated generated label", () => {
  for (const custom of ["A", "Delfino42", "123", "Z9".repeat(25)]) {
    assert.deepEqual(normalizeIdentifier({ custom, ignored: true }), { custom });
  }
  for (const custom of [undefined, null, 42, "", "a".repeat(51), " a", "a ", "a\n", "a-b", "a_b", "delfíno", "🐬"]) {
    assert.equal(normalizeIdentifier({ custom }), null, JSON.stringify(custom));
  }
  assert.equal(identifierKey({ custom: "Delfino42" }), identifierKey({ custom: "dELFINO42" }));
  const translated = { ...lists, it: ["ànanas", "delfino", "tartaruga"], fr: ["ananas", "dauphin", "tortue"] };
  for (const custom of ["PINEAPPLE2", "Ananas2"]) {
    assert.equal(identifiersConflict({ custom }, { word: "pineapple", suffix: "2" }, translated), true);
  }
  assert.equal(identifiersConflict({ custom: "Dauphin" }, { word: "dolphin", suffix: "1" }, translated), true);
  assert.equal(identifiersConflict({ custom: "Dauphin1" }, { word: "dolphin", suffix: "1" }, translated), false);
  assert.equal(identifiersConflict({ word: "salt", suffix: "1" }, { word: "sale", suffix: "1" }, {
    en: ["salt", "sale"], it: ["sale", "vendita"],
  }), false, "generated identifiers retain their canonical identity across languages");
  assert.throws(() => allocateIdentifier(["pineapple"], [{ custom: "ANANAS" }, { custom: "Ananas2" }], () => 0, translated), {message: IDENTIFIERS_EXHAUSTED});
});

test("rename updates title, manual identifier and color in one commit with field-specific validation", async t => {
  const f = await fixture(t), store = storage();
  await store.save(f.folder, chat("edited"));
  const before = await f.read("edited");
  const invalid = [
    ["", { identifier: "Valid", identifierColor: "#ffffff" }, "title", "Enter a chat title."],
    ...["", " ", "Delfino-42", "delfíno", "A".repeat(51), null, 10, "A\n"].map(identifier =>
      ["New title", { identifier, identifierColor: "#ffffff" }, "identifier", "Use 1–50 letters (A–Z) or numbers for the chat identifier."]),
    ...["red", "#fff", "#11223344", "#00GG00", " #112233", "#112233\n", undefined].map(identifierColor =>
      ["New title", { identifier: "Valid", identifierColor }, "identifierColor", "Choose a valid identifier color."]),
  ];
  for (const [title, changes, errorField, errorKey] of invalid) {
    assert.deepEqual(await store.rename(f.folder, "edited", title, changes), { ok: false, errorKey, errorField });
    assert.deepEqual(await f.read("edited"), before, "invalid fields must not partially change the title or color");
  }
  const result = await store.rename(f.folder, "edited", "  A manual title  ", { identifier: "Delfino42", identifierColor: "#Ab12Ef" });
  assert.deepEqual(result, { ok: true, id: "edited", title: "A manual title", titleEdited: true,
    identifier: { custom: "Delfino42" }, identifierColor: "#ab12ef" });
  assert.deepEqual(await f.read("edited"), { ...before, title: result.title, titleEdited: true,
    identifier: result.identifier, identifierColor: result.identifierColor });
  assert.equal((await store.rename(f.folder, "edited", result.title, { identifier: "Delfino42" })).ok, true,
    "the current chat must not conflict with itself");
});

test("simultaneous manual identifiers are unique case-insensitively across storage instances", { timeout: 5000 }, async t => {
  const f = await fixture(t), first = storage(), second = storage();
  await first.save(f.folder, chat("first"));
  await second.save(f.folder, chat("second"));
  const originals = new Map(await Promise.all(["first", "second"].map(async id => [id, await f.read(id)])));
  const results = await Promise.all([
    first.rename(f.folder, "first", "First renamed", { identifier: "Study42", identifierColor: "#000000" }),
    second.rename(f.folder, "second", "Second renamed", { identifier: "sTUDY42", identifierColor: "#ffffff" }),
  ]);
  assert.equal(results.filter(result => result.ok).length, 1);
  const failed = results.findIndex(result => !result.ok);
  assert.deepEqual(results[failed], { ok: false, errorKey: "This chat identifier is already in use.", errorField: "identifier" });
  const failedId = failed ? "second" : "first";
  assert.deepEqual(await f.read(failedId), originals.get(failedId), "a losing rename changes none of its three fields");
});

test("manual name reservations cover their atomic commit before a competing automatic allocation", { timeout: 5000 }, async t => {
  const f = await fixture(t), entered = deferred(), release = deferred();
  t.after(() => release.resolve());
  await storage({ getIdentifierWords: () => ["dolphin"] }).save(f.folder, chat("manual"));
  let competingCommit = false;
  const first = storage({ fileSystem: { ...fs, rename: async (temporary, target) => {
    if (target === f.filename("manual")) { entered.resolve(); await release.promise; }
    return fs.rename(temporary, target);
  } } });
  const second = storage({ getIdentifierWords: () => ["pineapple"], fileSystem: { ...fs, rename: async (temporary, target) => {
    if (target === f.filename("automatic")) competingCommit = true;
    return fs.rename(temporary, target);
  } } });
  const manual = first.rename(f.folder, "manual", "Manual name", { identifier: "ANANAS" });
  await entered.promise;
  const automatic = second.save(f.folder, chat("automatic"));
  const otherFolder = path.join(f.root, "independent");
  assert.equal((await second.save(otherFolder, chat("other-project"))).ok, true);
  assert.equal(competingCommit, false, "automatic allocation waits until the new manual name is visible on disk");
  release.resolve();
  assert.equal((await manual).ok, true);
  assert.equal((await automatic).errorKey, IDENTIFIERS_EXHAUSTED);
});

test("manual names reserve generated labels in English and all loaded languages, including accents", async t => {
  const f = await fixture(t), translated = { ...lists, it: ["ànanas", "delfino", "tartaruga"], fr: ["ananas", "dauphin", "tortue"] };
  const store = storage({ getIdentifierLists: () => translated });
  const pineapple = await store.save(f.folder, chat("pineapple"));
  const dolphin = await store.save(f.folder, chat("dolphin"));
  for (const identifier of ["PINEAPPLE", "Ananas"]) {
    assert.deepEqual(await store.rename(f.folder, "dolphin", "Forbidden title", { identifier }),
      { ok: false, errorKey: "This chat identifier is already in use.", errorField: "identifier" });
  }
  for (const identifier of ["DOLPHIN", "Delfino", "Dauphin"]) {
    assert.equal((await store.rename(f.folder, "pineapple", "Forbidden title", { identifier })).ok, false);
  }
  assert.deepEqual((await f.read("pineapple")).identifier, pineapple.identifier);
  assert.deepEqual((await f.read("dolphin")).identifier, dolphin.identifier);
  const renamed = await store.rename(f.folder, "pineapple", "Personal name", { identifier: "Ananas" });
  assert.equal(renamed.ok, true, "replacing this chat's own generated alias is allowed");
  assert.equal(renamed.identifierColor, pineapple.identifierColor);
  const onlyPineapple = storage({ getIdentifierWords: () => ["pineapple"], getIdentifierLists: () => translated });
  assert.equal((await onlyPineapple.save(f.folder, chat("next"))).errorKey, IDENTIFIERS_EXHAUSTED);
  await store.remove(f.folder, "pineapple");
  assert.deepEqual((await onlyPineapple.save(f.folder, chat("reused"))).identifier, { word: "pineapple", suffix: "1" });
});

test("color-only and title-only renames preserve generated identifiers and deliberate colors survive stale snapshots", async t => {
  const f = await fixture(t), store = storage();
  const first = await store.save(f.folder, chat("named"));
  assert.equal(first.identifierColor, IDENTIFIER_COLORS[0]);
  const stale = await f.read("named");
  const colored = await store.rename(f.folder, "named", "Color updated", { identifierColor: "#000000" });
  assert.deepEqual(colored.identifier, first.identifier);
  assert.equal(colored.identifierColor, "#000000", "user-selected colors are not restricted to the automatic palette");
  const renamed = await store.rename(f.folder, "named", "Personal identifier", { identifier: "MyChat" });
  assert.equal(renamed.identifierColor, "#000000");
  await store.rename(f.folder, "named", "Only title");
  await store.saveComposerState(f.folder, "named", composer());
  await store.saveReadingPosition(f.folder, "named", { version: 1, scrollTop: 50, atBottom: false });
  const restarted = storage();
  const saved = await restarted.save(f.folder, { ...stale, identifier: { custom: "Forged" }, identifierColor: "#ffffff", messages: [] });
  assert.deepEqual(saved.identifier, { custom: "MyChat" });
  assert.equal(saved.identifierColor, "#000000");
  const final = await f.read("named");
  assert.equal(final.title, "Only title");
  assert.deepEqual(final.composerState, composer());
  assert.deepEqual(final.readingPosition, { version: 1, scrollTop: 50, atBottom: false });
});

test("failed combined renames preserve all fields and release identifier reservations for retry", async t => {
  const f = await fixture(t);
  await storage().save(f.folder, chat("first"));
  await storage().save(f.folder, chat("second"));
  const original = await f.read("first");
  let fail = true;
  const store = storage({ fileSystem: { ...fs, rename: async (...args) => {
    if (fail) throw Object.assign(Error("Read-only chat"), { code: "EACCES" });
    return fs.rename(...args);
  } } });
  assert.deepEqual(await store.rename(f.folder, "first", "Changed", { identifier: "Retry42", identifierColor: "#123456" }),
    { ok: false, errorKey: "Could not rename the chat." });
  assert.deepEqual(await f.read("first"), original);
  assert.deepEqual((await fs.readdir(f.folder)).sort(), ["first", "second"]);
  fail = false;
  assert.equal((await store.rename(f.folder, "second", "Takes free name", { identifier: "Retry42" })).ok, true);
  assert.equal((await store.rename(f.folder, "first", "Cannot take name", { identifier: "retry42" })).ok, false);
  await store.drain();
});

test("an explicit manual identifier and color replace the draft defaults and survive promotion", async t => {
  const f = await fixture(t), store = storage();
  await store.save(f.folder, draftChat("draft"));
  const draft = await f.read("draft");
  assert.deepEqual(draft.identifier, {word:"pineapple", suffix:"1"});
  assert.ok(IDENTIFIER_COLORS.includes(draft.identifierColor));
  const edited = await store.rename(f.folder, "draft", "Draft title", { identifier: "Future42", identifierColor: "#fedcba" });
  assert.equal(edited.ok, true);
  const promoted = await store.save(f.folder, { ...draft, messages: [{ role: "user", content: "Now send the prompt" }] });
  assert.deepEqual(promoted.identifier, { custom: "Future42" });
  assert.equal(promoted.identifierColor, "#fedcba");
  assert.equal(promoted.title, "Draft title");
  assert.equal((await f.read("draft")).draftOnly, undefined);
});

test("identifier and color edits keep a draft title automatic unless the title was explicitly renamed", async t => {
  const f = await fixture(t), store = storage({getIdentifierWords: () => require("../src/shared/chat-wordlists").getBundledEnglishWords()});
  const cases = [
    { id: "color", changes: { identifierColor: "#123456" } },
    { id: "identifier", changes: { identifier: "FuturePrompt" } },
    { id: "both", changes: { identifier: "BothFields", identifierColor: "#654321" } },
    { id: "explicit-false", titleEdited: false, changes: { identifierColor: "#abcdef" } },
    { id: "already-renamed", titleEdited: true, changes: { identifierColor: "#fedcba" } },
    { id: "new-title", title: "Deliberate title", changes: { identifierColor: "#112233" } },
    { id: "legacy-title-only" },
  ];
  for (const entry of cases) {
    await store.save(f.folder, draftChat(entry.id));
    const stale = await f.read(entry.id);
    if (Object.hasOwn(entry, "titleEdited")) {
      stale.titleEdited = entry.titleEdited;
      await f.write(entry.id, stale);
    }
    const title = entry.title || stale.title;
    const renamed = await store.rename(f.folder, entry.id, title, entry.changes);
    assert.equal(renamed.ok, true);
    const edited = await f.read(entry.id);
    const explicitRename = entry.changes === undefined || title !== stale.title;
    assert.equal(edited.titleEdited, explicitRename ? true : stale.titleEdited, entry.id);
    assert.equal(renamed.titleEdited, entry.changes === undefined ? undefined : edited.titleEdited === true,
      "structured edits return the persisted title status while legacy responses stay unchanged");
    const promoted = await store.save(f.folder, { ...stale, messages: [{ role: "user", content: "The actual first prompt" }],
      identifier: { custom: "StaleIdentifier" }, identifierColor: "#000000" });
    assert.equal(promoted.title, edited.titleEdited === true ? title : "The actual first prompt", entry.id);
    if (edited.identifier) assert.deepEqual(promoted.identifier, edited.identifier, entry.id);
    if (edited.identifierColor) assert.equal(promoted.identifierColor, edited.identifierColor, entry.id);
    assert.equal((await f.read(entry.id)).draftOnly, undefined, entry.id);
  }
});

test("imported chats retain the earliest duplicate, repair missing identifiers and preserve transcripts on repeat", async t => {
  const f = await fixture(t);
  const rows = [
    chat("one", {createdAt: "2020-01-01", identifier: {custom: "First42"}, identifierColor: "#123456"}),
    chat("two", {createdAt: "2020-01-02", identifier: {custom: "first42"}}),
    chat("three", {createdAt: "2020-01-03"}),
  ];
  for (const row of rows) await f.write(row.id, row);
  const repair = () => require("../src/main/engine-service").call("records.repairIdentities",
    {directory: f.folder, ids: rows.map(row => row.id), lists});
  const first = await repair();
  assert.equal(first.ok, true);
  assert.deepEqual(first.identities.one, {identifier: {custom: "First42"}, identifierColor: "#123456"});
  assert.equal(new Set(Object.values(first.identities).map(value => identifierKey(value.identifier))).size, rows.length);
  assert.deepEqual(await repair(), first);
  for (const row of rows) {
    assert.match(first.identities[row.id].identifierColor, /^#[a-f0-9]{6}$/);
    assert.deepEqual(await f.read(row.id), {...row, ...first.identities[row.id]});
  }
});

test("production worker and embedded creation refuse a full pool and reuse a deleted tag", async t => {
  for (const adapter of [{}, {randomInt: () => 0}]) {
    const f = await fixture(t);
    const options = {getIdentifierWords: () => ["dolphin"], getIdentifierLists: () => lists, ...adapter};
    const store = createChatStorage(options);
    const spec = {title: "Named chat", provider: "openai", model: "sample", effort: ""};
    const created = await store.createEmpty(f.folder, spec);
    assert.equal(created.ok, true);
    const before = (await fs.readdir(f.folder)).sort();
    const denied = await store.createEmpty(f.folder, spec);
    assert.equal(denied.errorKey, IDENTIFIERS_EXHAUSTED);
    assert.deepEqual((await fs.readdir(f.folder)).sort(), before, "no partially created conversation");
    const firstSend = await store.save(f.folder, chat("blocked"));
    assert.equal(firstSend.errorKey, IDENTIFIERS_EXHAUSTED);
    await assert.rejects(fs.stat(f.filename("blocked")), {code: "ENOENT"});
    assert.equal((await store.remove(f.folder, created.id)).ok, true);
    const restarted = createChatStorage(options);
    const replacement = await restarted.createEmpty(f.folder, spec);
    assert.equal(replacement.ok, true);
    assert.deepEqual(replacement.identifier, created.identifier);
    assert.notEqual(replacement.id, created.id, "reusing the label must never reuse the deleted UUID");
  }
});
