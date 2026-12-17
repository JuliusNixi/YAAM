const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createChatStorage: createStorage, MAX_TITLE_LENGTH, chatHasError } = require("../src/main/chat-storage");
const { IDENTIFIER_COLORS } = require("../src/shared/chat-identifier-colors");
const createChatStorage = (options = {}) => createStorage({ getIdentifierWords: () => ["pineapple", "dolphin", "turtle"],
  getIdentifierLists: () => ({ en: ["pineapple", "dolphin", "turtle"], it: ["ananas", "delfino", "tartaruga"] }), randomInt: () => 0, ...options });

const id = "chat-test-123";
const original = {
  id, identifier: { word: "pineapple", suffix: "1" }, identifierColor: "#aa6688", title: "First prompt", createdAt: "2026-09-01T10:00:00.000Z", updatedAt: "2026-09-02T11:00:00.000Z",
  provider: "openai", model: "example", effort: "high", kb: ["kb/notes.md"],
  messages: [
    { role: "user", content: "First prompt", attachments: [{ path: "/project/image.png", name: "image.png" }] },
    { role: "assistant", content: "Answer", answerText: "Answer", context: { used: 42 }, status: "complete" },
  ],
  compaction: { summary: "Previous context", through: 1, sourcePath: `YAAM-data/chats/${id}/${id}.json` },
  extraMetadata: { future: ["preserved", { count: 3 }] },
};
const renameFailure = { ok: false, errorKey: "Could not rename the chat." };
const saveFailure = { ok: false, errorKey: "Could not save the chat." };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-chat-storage-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "chats");
  await fs.mkdir(folder);
  const filename = path.join(folder, id, `${id}.json`);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, JSON.stringify(original, null, 2));
  return { root, folder, filename, read: async () => JSON.parse(await fs.readFile(filename, "utf8")) };
}

test("mail checkpoint IDs and final-only context survive a storage restart", async t => {
  const {folder,read}=await fixture(t);
  const payload={...original,messages:[original.messages[0],{...original.messages[1],contextAnswer:'Final only'}],
    compaction:{...original.compaction,correspondenceIds:['mail-old','mail-old',42,'invalid id']}};
  assert.equal((await createChatStorage().save(folder,payload)).ok,true);
  const saved=await read();
  assert.deepEqual(saved.compaction.correspondenceIds,['mail-old']);
  assert.equal(saved.messages[1].contextAnswer,'Final only');
  const legacy={...saved,compaction:{...saved.compaction}};delete legacy.compaction.correspondenceIds;
  assert.equal((await createChatStorage().save(folder,legacy)).ok,true);
  assert.deepEqual((await read()).compaction.correspondenceIds,['mail-old']);
});

test("chatHasError follows only the latest assistant status", () => {
  assert.equal(chatHasError({}), false);
  assert.equal(chatHasError({ messages: [{ role: "user", content: "Hi" }] }), false);
  assert.equal(chatHasError({ messages: [
    { role: "assistant", status: "error" },
    { role: "user", content: "Retry" },
    { role: "assistant", status: "complete" },
  ] }), false);
  assert.equal(chatHasError({ messages: [
    { role: "assistant", status: "complete" },
    { role: "user", content: "Retry" },
    { role: "assistant", status: "error" },
  ] }), true);
  assert.equal(chatHasError({ messages: [
    { role: "assistant", status: "error" },
    { role: "assistant", status: "cancelled" },
  ] }), false);
});

test("assistant attribution and visual chronology survive physical JSON saves and changed composer settings", async t => {
  const { folder, read } = await fixture(t);
  const messages = [original.messages[0], { ...original.messages[1], model: 'original-model', effort: 'ultra',
    timeline: [{ kind: 'provider_compaction', id: 'event', after: 4, offset: 6, at: '2026-10-06T20:00:00.000Z' }] }];
  assert.equal((await createChatStorage().save(folder, { ...original, messages })).ok, true);
  const before = await read();
  assert.equal((await createChatStorage().save(folder, { ...before, model: 'new-model', effort: 'low' })).ok, true);
  const disk = await read();
  assert.deepEqual(disk.messages, messages);
  assert.equal(disk.model, 'new-model');
  assert.equal(disk.effort, 'low');
  assert.equal(Object.hasOwn(disk.messages[0], 'model'), false);
});

test("native session references and distinct compaction outcomes survive saving and reopening", async t => {
  const { folder, read } = await fixture(t);
  const storage = createChatStorage();
  for (const provider of ["openai", "claude", "grok"]) {
    const providerSession = { provider, model: `${provider}-model`, sessionId: `session-${provider}`, ignored: "untrusted" };
    const native = { role: "assistant", kind: "provider_compact", content: "", answerText: "", status: "complete",
      context: { provider, model: providerSession.model, used: 10, total: 100, usedKnown: true,
        compactions: [{ id: "native-event", provider, status: "completed", trigger: "manual" }] } };
    const YAAMCompactions = [
      { id: "YAAM-ok", through: 2, timestamp: "2026-09-20T03:00:00.000Z", status: "completed",
        reduction: { beforeTokens: 1000, afterTokens: 300, estimated: true } },
      { id: "YAAM-failed", through: 3, timestamp: "2026-09-20T03:01:00.000Z", status: "failed", detail: "Offline" },
    ];
    const messages = [...original.messages, native];
    assert.equal((await storage.save(folder, { ...original, providerSession, messages, YAAMCompactions })).ok, true);
    const disk = await read();
    assert.deepEqual(disk.providerSession, { provider, model: providerSession.model, sessionId: providerSession.sessionId });
    assert.deepEqual(disk.YAAMCompactions, YAAMCompactions);
    assert.deepEqual(disk.messages, messages);
    assert.deepEqual(disk.compaction, original.compaction);
    await createChatStorage().rename(folder, id, "Compaction results");
    assert.deepEqual((await read()).providerSession, disk.providerSession);
  }
});

test("compaction references and subagent memory survive disk saves without embedding file data", async t => {
  const { folder, read } = await fixture(t);
  const storage = createChatStorage();
  const references = { attachments: [{name:"Fonti",path:"/project/fonti",kind:"folder"}],
    generatedFiles: [{name:"Relazione",path:"/project/outputs/relazione.pdf"}],
    chatTags: [{id:"chat-other-uuid",identifier:"Ricerca"}] };
  const payload = JSON.parse(JSON.stringify(original));
  payload.compaction.references = {...references, generatedFiles: [
    {...references.generatedFiles[0], data:"EXCLUDED_BINARY"},
    {path:"data:image/png;base64,AAAA",name:"Inline binary"},
  ]};
  payload.messages[1].subagents = [{id:"native-agent",aliases:["/root/ricerca"],title:"Ricercare le fonti",titleSource:"reported",
    status:"completed",taskSummary:"Controllare le fonti.",resultSummary:"Tre fonti controllate.",answerText:"Ricerca conclusa."},
    {id:"failed-agent",status:"failed",taskSummary:"Leggere il report.",failureReason:"FileNotFoundError: /project/report.pdf"},
    {id:"tool-only-agent",status:"completed",taskSummary:"Verificare il report.",activitySummary:"Observed read and validation operations.",answerText:""},
    {id:"thinking-only-agent",status:"completed",taskSummary:"Analizzare il problema.",activitySummary:"",answerText:""}];
  assert.equal((await storage.save(folder, payload)).ok, true);
  const disk = await read();
  assert.deepEqual(disk.compaction.references, references);
  assert.deepEqual(disk.messages[1].subagents, payload.messages[1].subagents);
  await createChatStorage().rename(folder, id, "Memoria conservata");
  assert.deepEqual((await read()).compaction.references, references);
  // Older controllers that save the same checkpoint cannot erase its path list.
  delete payload.compaction.references;
  assert.equal((await storage.save(folder, payload)).ok, true);
  assert.deepEqual((await read()).compaction.references, references);
  payload.compaction.summary = "Un checkpoint differente";
  assert.equal((await storage.save(folder, payload)).ok, true);
  assert.equal((await read()).compaction.references, undefined);
});

test("invalid native session paths and compaction outcomes are not persisted", async t => {
  const { folder, read } = await fixture(t);
  assert.equal((await createChatStorage().save(folder, { ...original,
    providerSession: { provider: "openai", model: "example", sessionId: "../foreign" },
    YAAMCompactions: [{ id: "bad", through: 99, timestamp: "today", status: "completed" }],
  })).ok, true);
  assert.equal((await read()).providerSession, undefined);
  assert.equal((await read()).YAAMCompactions, undefined);
});

test("saving does not promote the obsolete compaction key", async t => {
  const { folder, filename, read } = await fixture(t);
  const legacy = {
    id: "bdnf-ok", through: 1, timestamp: "2026-09-20T03:00:00.000Z", status: "completed",
    reduction: { beforeTokens: 800, afterTokens: 200, estimated: true },
  };
  const stored = JSON.parse(await fs.readFile(filename, "utf8"));
  delete stored.YAAMCompactions;
  stored.bdnfCompactions = [legacy];
  await fs.writeFile(filename, JSON.stringify(stored));
  const payload = JSON.parse(JSON.stringify(original));
  delete payload.YAAMCompactions;
  assert.equal((await createChatStorage().save(folder, payload)).ok, true);
  const disk = await read();
  assert.equal(disk.YAAMCompactions, undefined);
  assert.equal(disk.bdnfCompactions, undefined);
});

test("dismissed subagents persist through stale saves and storage reopening without deleting transcripts", async t => {
  const { folder, read } = await fixture(t);
  const storage = createChatStorage();
  const messages = [...original.messages, { role: "assistant", content: "Parent result", subagents: [
    { id: "spawn", aliases: ["child"], title: "Review parser", status: "completed", output: "Review result" },
    { id: "other", title: "Review UI", status: "running", output: "In progress" },
  ] }];
  const payload = { ...original, messages, dismissedSubagents: ["spawn", "child", "spawn", "", null, {}, "x".repeat(201)] };
  assert.equal((await storage.save(folder, payload)).ok, true);
  assert.deepEqual((await read()).dismissedSubagents, ["spawn", "child"]);
  assert.deepEqual((await read()).messages, messages);
  assert.equal((await storage.save(folder, { ...original, messages, dismissedSubagents: [] })).ok, true);
  assert.deepEqual((await read()).dismissedSubagents, ["spawn", "child"], "stale snapshots cannot restore dismissed entries");
  assert.equal((await createChatStorage().save(folder, { ...original, messages, dismissedSubagents: ["other"] })).ok, true);
  assert.deepEqual((await read()).dismissedSubagents, ["spawn", "child", "other"]);
  assert.deepEqual((await read()).messages, messages);
});

test("rename persists the trimmed title and changes no other chat data or filename", async t => {
  const { folder, read } = await fixture(t);
  const storage = createChatStorage();
  assert.deepEqual(await storage.rename(folder, id, "  Ricerca sulla memoria 🧠  "), { ok: true, id, title: "Ricerca sulla memoria 🧠", identifier: original.identifier, identifierColor: original.identifierColor });
  assert.deepEqual(await read(), { ...original, title: "Ricerca sulla memoria 🧠", titleEdited: true });
  assert.deepEqual(await fs.readdir(folder), [id]);
});

test("legacy permission selection persists per conversation and old chats default to ask", async t => {
  const { folder, read } = await fixture(t);
  const storage = createChatStorage();
  for (const [permissionMode, expected] of [[undefined, "ask"], ["auto", "auto"], ["ask", "ask"]]) {
    assert.equal((await storage.save(folder, { ...original, permissionMode })).ok, true);
    assert.equal((await read()).permissionMode, expected);
    await storage.rename(folder, id, "Renamed");
    assert.equal((await read()).permissionMode, expected);
  }
});

test("native provider permission selections persist verbatim through save, rename and storage restart", async t => {
  const { folder, read } = await fixture(t);
  const selections = [
    ["openai", "openai:on-request:workspace-write:auto_review"],
    ["openai", "openai:never:read-only:user"], ["openai", "openai:never:danger-full-access:auto_review"],
    ["claude", "claude:manual"], ["claude", "claude:acceptEdits"], ["claude", "claude:plan"],
    ["claude", "claude:auto"], ["claude", "claude:dontAsk"], ["claude", "claude:bypassPermissions"],
    ["grok", "grok:default:configured"], ["grok", "grok:acceptEdits:workspace"], ["grok", "grok:plan:read-only"],
    ["grok", "grok:auto:strict"], ["grok", "grok:dontAsk:devbox"], ["grok", "grok:bypassPermissions:off"],
    ...["openai", "claude", "grok"].flatMap(provider => [[provider, "ask"], [provider, "auto"]]),
  ];
  for (const [provider, permissionMode] of selections) {
    const payload = { ...original, provider, model: `${provider}-chosen`, permissionMode };
    const before = JSON.stringify(payload);
    assert.equal((await createChatStorage().save(folder, payload)).ok, true);
    const disk = await read();
    assert.equal(disk.permissionMode, permissionMode);
    assert.equal(disk.provider, provider);
    assert.equal(disk.model, payload.model);
    assert.deepEqual(disk.messages, original.messages);
    assert.deepEqual(disk.compaction, original.compaction);
    assert.equal((await createChatStorage().rename(folder, id, "Restored permissions")).ok, true);
    assert.equal((await read()).permissionMode, permissionMode);
    assert.equal(JSON.stringify(payload), before);
  }
});

test("invalid or foreign permission values fail full saves without changing JSON or creating a chat", async t => {
  const { folder, filename } = await fixture(t);
  const before = await fs.readFile(filename);
  const invalid = [
    ["openai", "invalid"], ["grok", "claude:auto"], ["claude", "grok:auto:configured"],
    ["openai", "openai:untrusted:read-only:user"], ["openai", "openai:on-request:off:user"],
    ["openai", "openai:on-request:workspace-write:guardian_subagent"],
    ["grok", "grok:auto"], ["grok", "grok:auto:invalid"], ["claude", "claude:auto:off"],
  ];
  const storage = createChatStorage();
  for (const [provider, permissionMode] of invalid) for (const targetId of [id, "new-invalid-chat"]) {
    assert.deepEqual(await storage.save(folder, { ...original, id: targetId, provider, permissionMode }),
      { ok: false, errorKey: "Unknown permission mode." });
    assert.deepEqual(await fs.readFile(filename), before);
    assert.deepEqual(await fs.readdir(folder), [id]);
  }
});

test("rename rejects empty, nonstring, multiline/control and overlong titles without writing", async t => {
  const { folder, filename } = await fixture(t);
  const before = await fs.readFile(filename);
  const storage = createChatStorage();
  for (const title of [undefined, null, 12, {}, [], "", "   ", "\tTitle", "Title\n", "T\0itle", "T\x7fitle", "T\x85itle", "T\u2028itle", "T\u2029itle", "x".repeat(MAX_TITLE_LENGTH + 1)]) {
    assert.deepEqual(await storage.rename(folder, id, title), { ok: false, errorKey: "Enter a chat title.", errorField: "title" });
    assert.deepEqual(await fs.readFile(filename), before);
  }
  assert.equal((await storage.rename(folder, id, "x".repeat(MAX_TITLE_LENGTH))).ok, true);
});

test("old and future save snapshots preserve a renamed title across a storage restart", async t => {
  const { folder, read } = await fixture(t);
  let storage = createChatStorage();
  assert.equal((await storage.save(folder, original)).title, "First prompt");
  assert.equal((await storage.rename(folder, id, "Custom title")).ok, true);
  storage = createChatStorage();
  for (const staleTitle of [{}, { title: "Outdated", titleEdited: false }, { title: "Other stale name", titleEdited: true }]) {
    const snapshot = { ...original, ...staleTitle, messages: [...original.messages, { role: "user", content: "Next prompt" }] };
    const before = JSON.stringify(snapshot);
    assert.deepEqual(await storage.save(folder, snapshot), { ok: true, id, title: "Custom title", identifier: original.identifier, identifierColor: original.identifierColor });
    const chat = await read();
    assert.equal(chat.titleEdited, true);
    assert.equal(chat.title, "Custom title");
    assert.deepEqual(chat.messages, snapshot.messages);
    assert.deepEqual(chat.kb, original.kb);
    assert.deepEqual(chat.compaction, original.compaction);
    assert.equal(JSON.stringify(snapshot), before);
  }
});

test("saving middle, first and all message deletions preserves titles and remaining data", async t => {
  for (const customTitle of [false, true]) {
    const { folder, read } = await fixture(t);
    const storage = createChatStorage();
    const title = customTitle ? "Named conversation" : original.title;
    if (customTitle) assert.equal((await storage.rename(folder, id, title)).ok, true);
    const messages = [...original.messages,
      { role: "user", content: "Second prompt", attachments: [{ path: "/project/later.pdf", name: "later.pdf" }], kb: ["kb/later.md"] },
      { role: "assistant", content: "Second answer with `code`", answerText: "Second answer with `code`", status: "complete", context: { used: 78 } },
    ];
    await storage.save(folder, { ...original, messages });
    for (const operation of ["middle", "first", "all"]) {
      const snapshot = await read();
      const retained = operation === "middle" ? snapshot.messages.filter((_, index) => index !== 1)
        : operation === "first" ? snapshot.messages.slice(1) : [];
      snapshot.messages = retained;
      if (operation !== "middle") delete snapshot.compaction;
      snapshot.title = "Obsolete renderer title";
      snapshot.titleEdited = false;
      const before = JSON.stringify(snapshot);
      assert.deepEqual(await storage.save(folder, snapshot), { ok: true, id, title, identifier: original.identifier, identifierColor: original.identifierColor });
      const saved = await read();
      assert.deepEqual(saved.messages, retained);
      assert.equal(saved.id, id);
      assert.equal(saved.title, title);
      assert.equal(saved.titleEdited, customTitle ? true : undefined);
      assert.equal(saved.createdAt, original.createdAt);
      assert.equal(saved.provider, original.provider);
      assert.deepEqual(saved.kb, original.kb);
      if (operation === "middle") assert.deepEqual(saved.compaction, original.compaction);
      else assert.equal("compaction" in saved, false);
      assert.equal(JSON.stringify(snapshot), before);
      assert.deepEqual(await fs.readdir(folder), [id]);
    }
    // Reload the emptied chat as a later session does, then append a new turn.
    // Saving must never merge the deleted messages or compaction back from disk.
    const empty = await read();
    const nextMessages = [{ role: "user", content: "A fresh turn", attachments: [{ path: "/project/new.txt", name: "new.txt" }] }];
    assert.equal((await createChatStorage().save(folder, { ...empty, messages: nextMessages })).ok, true);
    const next = await read();
    assert.deepEqual(next.messages, nextMessages);
    assert.equal(next.title, title);
    assert.equal(next.titleEdited, customTitle ? true : undefined);
    assert.equal("compaction" in next, false);
  }
});

test("only new chats or invalid stored titles derive a title from current messages", async t => {
  const { folder, filename, read } = await fixture(t);
  const storage = createChatStorage();
  for (const title of [undefined, null, {}, "", "  ", "Control\nTitle", "x".repeat(MAX_TITLE_LENGTH + 1)]) {
    await fs.writeFile(filename, JSON.stringify({ ...original, title }));
    assert.equal((await storage.save(folder, { ...original, messages: [{ role: "user", content: "  Replacement\n  prompt  " }] })).title, "Replacement prompt");
    assert.equal((await read()).title, "Replacement prompt");
  }
  const newId = "new-conversation";
  const result = await storage.save(folder, { id: newId, title: "Untrusted payload title", messages: [{ role: "user", content: "New chat title" }] });
  assert.deepEqual(result, { ok: true, id: newId, title: "New chat title", identifier: { word: "dolphin", suffix: "1" }, identifierColor: IDENTIFIER_COLORS[0] });
  const saved = JSON.parse(await fs.readFile(path.join(folder, newId, `${newId}.json`), "utf8"));
  assert.equal(saved.title, "New chat title");
  assert.equal("titleEdited" in saved, false);
});

test("context invalidation round-trips without changing message usage and clears after fresh usage", async t => {
  const { folder, read } = await fixture(t);
  const storage = createChatStorage();
  assert.equal((await storage.save(folder, { ...original, contextInvalidated: true })).ok, true);
  let saved = await read();
  assert.equal(saved.contextInvalidated, true);
  assert.deepEqual(saved.messages, original.messages);
  assert.equal((await createChatStorage().save(folder, saved)).ok, true);
  assert.equal((await read()).contextInvalidated, true);
  for (const cleared of [false, undefined, "true", 1]) {
    assert.equal((await storage.save(folder, { ...saved, contextInvalidated: cleared })).ok, true);
    const next = await read();
    assert.equal("contextInvalidated" in next, false);
    assert.deepEqual(next.messages, original.messages);
  }
});

test("save/rename/save races commit in order and readers never see partial JSON", async t => {
  const { folder, filename, read } = await fixture(t);
  const entered = deferred(), release = deferred(); let commits = 0;
  const storage = createChatStorage({ fileSystem: { ...fs, rename: async (...args) => {
    commits++;
    if (commits === 1) { entered.resolve(); await release.promise; }
    return fs.rename(...args);
  } } });
  const saving = storage.save(folder, { ...original, messages: [{ role: "user", content: "Changed first prompt" }] });
  await entered.promise;
  const renaming = storage.rename(folder, id, "Named while saving");
  const latest = { ...original, title: "First prompt", messages: [...original.messages, { role: "user", content: "Third message" }] };
  const nextSave = storage.save(folder, latest);
  assert.deepEqual(await read(), original);
  assert.equal(commits, 1);
  assert.deepEqual(await fs.readdir(folder), [id]);
  release.resolve();
  assert.equal((await saving).title, original.title);
  assert.deepEqual(await renaming, { ok: true, id, title: "Named while saving", identifier: original.identifier, identifierColor: original.identifierColor });
  assert.equal((await nextSave).title, "Named while saving");
  assert.equal(commits, 3);
  assert.deepEqual((await read()).messages, latest.messages);
  assert.deepEqual(await fs.readdir(folder), [id]);
});

test("delete waits for in-flight save and rename, then a queued rename cannot recreate the chat", async t => {
  const { folder, filename } = await fixture(t);
  const entered = deferred(), release = deferred(); let commits = 0;
  const storage = createChatStorage({ fileSystem: { ...fs, rename: async (...args) => {
    if (++commits === 1) { entered.resolve(); await release.promise; }
    return fs.rename(...args);
  } } });
  const saving = storage.save(folder, original);
  await entered.promise;
  const renaming = storage.rename(folder, id, "Before delete");
  const deleting = storage.remove(folder, id);
  const lateRename = storage.rename(folder, id, "After delete");
  release.resolve();
  assert.equal((await saving).ok, true);
  assert.equal((await renaming).ok, true);
  assert.deepEqual(await deleting, { ok: true });
  assert.deepEqual(await lateRename, renameFailure);
  await assert.rejects(fs.stat(filename), { code: "ENOENT" });
  assert.deepEqual(await fs.readdir(folder), []);
});

test("missing, malformed and invalid-ID chats are not created or overwritten by rename", async t => {
  const { folder, filename } = await fixture(t);
  const storage = createChatStorage();
  for (const chatId of ["missing", "../escape", "/absolute", "", 7, {}, "a".repeat(81)]) {
    assert.deepEqual(await storage.rename(folder, chatId, "Title"), renameFailure);
  }
  assert.deepEqual(await storage.rename(null, id, "Title"), renameFailure);
  for (const contents of ["{malformed", "null", "[]"]) {
    await fs.writeFile(filename, contents);
    assert.deepEqual(await storage.rename(folder, id, "Title"), renameFailure);
    assert.deepEqual(await storage.save(folder, original), saveFailure);
    assert.equal(await fs.readFile(filename, "utf8"), contents);
  }
  assert.deepEqual(await fs.readdir(folder), [id]);
});

test("a failed atomic commit preserves the original and cleans up before the next mutation", async t => {
  const { folder, read } = await fixture(t);
  let fail = true;
  const storage = createChatStorage({ fileSystem: { ...fs, rename: async (...args) => {
    if (fail) throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
    return fs.rename(...args);
  } } });
  assert.deepEqual(await storage.rename(folder, id, "Failed title"), renameFailure);
  assert.deepEqual(await read(), original);
  assert.deepEqual(await fs.readdir(folder), [id]);
  fail = false;
  assert.equal((await storage.rename(folder, id, "Recovered title")).ok, true);
  assert.equal((await read()).title, "Recovered title");
});

test("queues are independent by chat file and captured project folder", async t => {
  const { root, folder, filename, read } = await fixture(t);
  const otherFolder = path.join(root, "second-project", "chats"); await fs.mkdir(otherFolder, { recursive: true });
  await fs.mkdir(path.join(otherFolder, id), { recursive: true });
  await fs.writeFile(path.join(otherFolder, id, `${id}.json`), JSON.stringify(original));
  await fs.mkdir(path.join(folder, "other"), { recursive: true });
  await fs.writeFile(path.join(folder, "other", "other.json"), JSON.stringify({ ...original, id: "other" }));
  const entered = deferred(), release = deferred();
  const storage = createChatStorage({ fileSystem: { ...fs, rename: async (temporary, target) => {
    if (target === filename) { entered.resolve(); await release.promise; }
    return fs.rename(temporary, target);
  } } });
  const blocked = storage.rename(folder, id, "First project"); await entered.promise;
  assert.equal((await storage.rename(otherFolder, id, "Second project")).ok, true);
  assert.equal((await storage.rename(folder, "other", "Other chat")).ok, true);
  assert.equal((await read()).title, original.title);
  release.resolve(); assert.equal((await blocked).ok, true);
  assert.equal(JSON.parse(await fs.readFile(path.join(otherFolder, id, `${id}.json`))).title, "Second project");
  assert.equal((await read()).title, "First project");
});

test("save preserves message text and validates the compaction", async t => {
  const { folder, read } = await fixture(t);
  const runtime = "/Users/example/.cache/codex-runtimes/default/dependencies/node/node_modules";
  const files = [`${runtime}/a/package.json`, `${runtime}/b/package.json`];
  const tool = `<<<YAAM_TOOL:Result · Shell>>>\n\`\`\`text\n${files.join("\n")}\n\`\`\`\n<<<END_YAAM_TOOL>>>`;
  const refs = files.map(file => `File: \`file://${file}\``).join("\n\n");
  const payload = { ...original, messages: [{ role: "user", content: "  Updated\n   prompt " }, { role: "assistant", content: `${tool}\n\n${refs}\n\nAnswer`, answerText: `${refs}\n\nAnswer` }],
    compaction: { summary: "Compact context", through: 1, sourcePath: "outside.json" } };
  const storage = createChatStorage();
  assert.equal((await storage.save(folder, payload)).title, original.title);
  let chat = await read();
  assert.deepEqual(chat.messages[1], payload.messages[1]);
  assert.deepEqual(chat.compaction, { summary: "Compact context", through: 1, sourcePath: `YAAM-data/chats/${id}/${id}.json` });
  await storage.save(folder, { ...payload, compaction: { summary: "Out of bounds", through: 3 } });
  chat = await read(); assert.equal("compaction" in chat, false);
});

test("estimated compaction savings survive reloads and later saves only for their original checkpoint", async t => {
  const { folder, read } = await fixture(t);
  let storage = createChatStorage();
  const reduction = { beforeTokens: 12500, afterTokens: 2300, estimated: true };
  const payload = { ...original, compaction: { ...original.compaction, sourcePath: "untrusted.json",
    reduction: { ...reduction, exact: true, futureMetadata: "ignored" } } };
  const before = JSON.stringify(payload);
  assert.equal((await storage.save(folder, payload)).ok, true);
  assert.deepEqual((await read()).compaction, { ...original.compaction, reduction });
  assert.equal(JSON.stringify(payload), before, "normalization does not alter the renderer snapshot");
  storage = createChatStorage();
  const loaded = await read();
  assert.equal((await storage.save(folder, { ...loaded, messages: [...loaded.messages, { role: "user", content: "Next prompt" }] })).ok, true);
  assert.deepEqual((await read()).compaction.reduction, reduction);
  // A delayed save lacking only the optional metadata must not erase feedback
  // from the same checkpoint; a genuinely new checkpoint gets its own numbers.
  assert.equal((await storage.save(folder, original)).ok, true);
  assert.deepEqual((await read()).compaction.reduction, reduction);
  assert.equal((await storage.rename(folder, id, "Renamed compacted chat")).ok, true);
  assert.equal((await storage.saveReadingPosition(folder, id, { version: 1, scrollTop: 0, atBottom: true })).ok, true);
  assert.deepEqual((await read()).compaction.reduction, reduction);
  assert.equal((await storage.save(folder, { ...original, compaction: { ...original.compaction, summary: "New checkpoint" } })).ok, true);
  assert.equal((await read()).compaction.reduction, undefined);
  assert.equal((await storage.save(folder, { ...original, compaction: { ...original.compaction, through: 3, reduction } })).ok, true);
  assert.equal((await read()).compaction, undefined, "invalid checkpoints cannot carry reduction metadata");
});

test("compaction savings accept only safe nonnegative estimates and never claim an increase as freed tokens", async t => {
  const { folder, read } = await fixture(t);
  const storage = createChatStorage();
  const valid = { beforeTokens: 100, afterTokens: 20, estimated: true };
  const invalid = [null, false, 10, [], {}, { ...valid, estimated: false }, { ...valid, estimated: "true" },
    { ...valid, beforeTokens: -1 }, { ...valid, beforeTokens: 1.5 }, { ...valid, beforeTokens: "100" },
    { ...valid, beforeTokens: NaN }, { ...valid, beforeTokens: Infinity }, { ...valid, beforeTokens: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, afterTokens: -1 }, { ...valid, afterTokens: 20.5 }, { ...valid, afterTokens: "20" },
    { ...valid, afterTokens: NaN }, { ...valid, afterTokens: Infinity }, { ...valid, afterTokens: 101 }];
  for (const reduction of invalid) {
    assert.equal((await storage.save(folder, { ...original, compaction: { ...original.compaction, reduction: valid } })).ok, true);
    assert.equal((await storage.save(folder, { ...original, compaction: { ...original.compaction, reduction } })).ok, true);
    assert.deepEqual((await read()).compaction, original.compaction, "invalid explicit metadata is omitted, preserving the valid legacy checkpoint");
  }
  for (const reduction of [{ beforeTokens: 0, afterTokens: 0, estimated: true },
    { beforeTokens: Number.MAX_SAFE_INTEGER, afterTokens: Number.MAX_SAFE_INTEGER, estimated: true }]) {
    assert.equal((await storage.save(folder, { ...original, compaction: { ...original.compaction, reduction } })).ok, true);
    assert.deepEqual((await read()).compaction.reduction, reduction);
  }
});

test("preload exposes renameChat with separate ID/title arguments", async () => {
  let api; const calls = [];
  vm.runInNewContext(await fs.readFile(path.join(__dirname, "../src/main/preload.js"), "utf8"), {
    process: { platform: process.platform },
    require(name) {
      assert.equal(name, "electron");
      return { contextBridge: { exposeInMainWorld(name, exposed) { assert.equal(name, "YAAM"); api = exposed; } },
        ipcRenderer: { on: () => {}, invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true, id, title: "New title" }); } } };
    },
  });
  assert.deepEqual(await api.renameChat(id, "New title"), { ok: true, id, title: "New title" });
  assert.deepEqual(calls, [["chat:rename", id, "New title"]]);
});

test("reading positions change only normalized view metadata and leave history order and content intact", async t => {
  const { folder, read } = await fixture(t);
  let commits = 0;
  const storage = createChatStorage({ now: () => assert.fail("scrolling must not update timestamps"),
    fileSystem: { ...fs, rename: async (...args) => { commits++; return fs.rename(...args); } } });
  const position = { version: 1, scrollTop: 432.5, atBottom: false,
    anchor: { index: 1, key: "assistant:message-fingerprint", offset: -17.25, discarded: "anchor metadata" },
    discarded: { message: "must not become chat metadata" } };
  const normalized = { version: 1, scrollTop: 432.5, atBottom: false,
    anchor: { index: 1, key: "assistant:message-fingerprint", offset: -17.25 } };
  const before = JSON.stringify(position);
  assert.deepEqual(await storage.saveReadingPosition(folder, id, position), { ok: true, id });
  assert.deepEqual(await read(), { ...original, readingPosition: normalized });
  assert.equal(JSON.stringify(position), before, "normalization does not mutate caller data");
  assert.deepEqual(await storage.saveReadingPosition(folder, id, position), { ok: true, id });
  assert.equal(commits, 1, "unchanged positions do not rewrite the JSON");
  const bottom = { version: 1, scrollTop: 2000, atBottom: true };
  assert.equal((await storage.saveReadingPosition(folder, id, bottom)).ok, true);
  assert.deepEqual(await read(), { ...original, readingPosition: bottom });
});

test("malformed or unbounded reading metadata is rejected without changing the chat", async t => {
  const { folder, filename } = await fixture(t);
  const before = await fs.readFile(filename);
  const storage = createChatStorage();
  const valid = { version: 1, scrollTop: 10, atBottom: false };
  const anchor = { index: 0, key: "message", offset: 0 };
  const invalid = [undefined, null, [], {}, 1, "position", { ...valid, version: 2 },
    ...[undefined, null, "10", -1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1].map(scrollTop => ({ ...valid, scrollTop })),
    ...[undefined, 1, "true", null].map(atBottom => ({ ...valid, atBottom })),
    ...[null, [], {}, { ...anchor, index: -1 }, { ...anchor, index: 1.5 }, { ...anchor, index: Number.MAX_SAFE_INTEGER + 1 },
      { ...anchor, key: 1 }, { ...anchor, key: "x".repeat(129) }, { ...anchor, offset: Infinity },
      { ...anchor, offset: NaN }, { ...anchor, offset: "2" }, { ...anchor, offset: -(Number.MAX_SAFE_INTEGER + 1) }]
      .map(anchor => ({ ...valid, anchor }))];
  for (const value of invalid) {
    assert.deepEqual(await storage.saveReadingPosition(folder, id, value), saveFailure);
    assert.deepEqual(await fs.readFile(filename), before);
  }
  for (const chatId of ["../escape", "/absolute", "", 7, {}, "a".repeat(81)]) {
    assert.deepEqual(await storage.saveReadingPosition(folder, chatId, valid), saveFailure);
  }
  assert.deepEqual(await storage.saveReadingPosition(null, id, valid), saveFailure);
  assert.deepEqual(await storage.saveReadingPosition(folder, "missing", valid), { ok: true, id: "missing", missing: true });
  assert.deepEqual(await fs.readdir(folder), [id]);
});

test("full conversation saves preserve the latest reading position despite stale or omitted snapshots", async t => {
  const { folder, filename, read } = await fixture(t);
  const initial = { version: 1, scrollTop: 125, atBottom: false };
  const latest = { version: 1, scrollTop: 820, atBottom: false, anchor: { index: 1, key: "reply", offset: -31 } };
  let storage = createChatStorage();
  assert.equal((await storage.save(folder, { ...original, readingPosition: initial })).ok, true);
  assert.deepEqual((await read()).readingPosition, initial, "a first save can seed view state");
  assert.equal((await storage.saveReadingPosition(folder, id, latest)).ok, true);
  storage = createChatStorage();
  for (const readingPosition of [undefined, initial, null, { version: 1, scrollTop: 99, atBottom: true }]) {
    const messages = [...original.messages, { role: "user", content: "New prompt" }];
    assert.equal((await storage.save(folder, { ...original, messages, readingPosition })).ok, true);
    const chat = await read();
    assert.deepEqual(chat.readingPosition, latest);
    assert.deepEqual(chat.messages, messages, "only view state has separate update ownership");
  }
  await fs.writeFile(filename, JSON.stringify({ ...original, readingPosition: { invalid: true } }));
  assert.equal((await storage.save(folder, { ...original, readingPosition: initial })).ok, true);
  assert.deepEqual((await read()).readingPosition, initial, "invalid legacy state can be replaced");
  const newId = "new-with-view-state";
  assert.equal((await storage.save(folder, { id: newId, messages: [], readingPosition: latest })).ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(folder, newId, `${newId}.json`), "utf8")).readingPosition, latest);
  const noPositionId = "new-with-invalid-view-state";
  assert.equal((await storage.save(folder, { id: noPositionId, messages: [], readingPosition: { invalid: true } })).ok, true);
  assert.equal("readingPosition" in JSON.parse(await fs.readFile(path.join(folder, noPositionId, `${noPositionId}.json`), "utf8")), false);
});

test("save/position/save/rename races preserve the newest view state and deletion defeats a late scroll write", async t => {
  const { folder, filename, read } = await fixture(t);
  const entered = deferred(), release = deferred(); let commits = 0;
  const storage = createChatStorage({ fileSystem: { ...fs, rename: async (...args) => {
    if (++commits === 1) { entered.resolve(); await release.promise; }
    return fs.rename(...args);
  } } });
  const oldPosition = { version: 1, scrollTop: 10, atBottom: true };
  const position = { version: 1, scrollTop: 420, atBottom: false, anchor: { index: 0, key: "prompt", offset: -8 } };
  const expected = structuredClone(position);
  const firstSave = storage.save(folder, { ...original, readingPosition: oldPosition });
  await entered.promise;
  const moving = storage.saveReadingPosition(folder, id, position);
  position.scrollTop = 999;
  position.anchor.key = "mutated after enqueue";
  const messages = [...original.messages, { role: "assistant", content: "Later answer" }];
  const staleSave = storage.save(folder, { ...original, messages, readingPosition: oldPosition });
  const renaming = storage.rename(folder, id, "Reading halfway through");
  assert.deepEqual(await read(), original, "readers still see complete committed JSON");
  release.resolve();
  for (const result of await Promise.all([firstSave, moving, staleSave, renaming])) assert.equal(result.ok, true);
  const chat = await read();
  assert.deepEqual(chat.readingPosition, expected, "position snapshots are captured when enqueued");
  assert.deepEqual(chat.messages, messages);
  assert.equal(chat.title, "Reading halfway through");
  const beforeDeletePosition = storage.saveReadingPosition(folder, id, { ...expected, scrollTop: 850 });
  const deletion = storage.remove(folder, id);
  const afterDeletePosition = storage.saveReadingPosition(folder, id, { ...expected, scrollTop: 1200 });
  assert.equal((await beforeDeletePosition).ok, true);
  assert.deepEqual(await deletion, { ok: true });
  assert.deepEqual(await afterDeletePosition, { ok: true, id, missing: true });
  await storage.drain();
  await assert.rejects(fs.stat(filename), { code: "ENOENT" });
  assert.deepEqual(await fs.readdir(folder), []);
});

test("reading positions remain independent across chat IDs and captured project folders", async t => {
  const { root, folder, filename, read } = await fixture(t);
  const otherFolder = path.join(root, "other-project", "chats");
  await fs.mkdir(otherFolder, { recursive: true });
  await fs.mkdir(path.join(otherFolder, id), { recursive: true });
  await fs.writeFile(path.join(otherFolder, id, `${id}.json`), JSON.stringify(original));
  await fs.mkdir(path.join(folder, "other"), { recursive: true });
  await fs.writeFile(path.join(folder, "other", "other.json"), JSON.stringify({ ...original, id: "other" }));
  const entered = deferred(), release = deferred();
  const storage = createChatStorage({ fileSystem: { ...fs, rename: async (temporary, target) => {
    if (target === filename) { entered.resolve(); await release.promise; }
    return fs.rename(temporary, target);
  } } });
  const position = { version: 1, scrollTop: 100, atBottom: false };
  const blocked = storage.saveReadingPosition(folder, id, position);
  await entered.promise;
  assert.equal((await storage.saveReadingPosition(otherFolder, id, { ...position, scrollTop: 200 })).ok, true);
  assert.equal((await storage.saveReadingPosition(folder, "other", { ...position, scrollTop: 300 })).ok, true);
  assert.equal((await read()).readingPosition, undefined);
  release.resolve();
  assert.equal((await blocked).ok, true);
  assert.equal((await read()).readingPosition.scrollTop, 100);
  assert.equal(JSON.parse(await fs.readFile(path.join(otherFolder, id, `${id}.json`))).readingPosition.scrollTop, 200);
  assert.equal(JSON.parse(await fs.readFile(path.join(folder, "other", "other.json"))).readingPosition.scrollTop, 300);
});

test("drain waits for writes appended during shutdown and recovers from failed view-state commits", async t => {
  const { folder, read } = await fixture(t);
  const enteredFirst = deferred(), releaseFirst = deferred(), enteredNext = deferred(), releaseNext = deferred();
  let commits = 0;
  const storage = createChatStorage({ fileSystem: { ...fs, rename: async (...args) => {
    const commit = ++commits;
    if (commit === 1) { enteredFirst.resolve(); await releaseFirst.promise; }
    if (commit === 2) { enteredNext.resolve(); await releaseNext.promise; }
    if (commit === 3) throw Object.assign(Error("Permission denied"), { code: "EACCES" });
    return fs.rename(...args);
  } } });
  const position = { version: 1, scrollTop: 100, atBottom: false };
  const first = storage.saveReadingPosition(folder, id, position);
  await enteredFirst.promise;
  let drained = false;
  const draining = storage.drain().then(() => { drained = true; });
  const next = storage.saveReadingPosition(folder, id, { ...position, scrollTop: 200 });
  releaseFirst.resolve();
  await enteredNext.promise;
  assert.equal(drained, false, "draining includes the newly queued position");
  releaseNext.resolve();
  await draining;
  assert.equal((await first).ok, true);
  assert.equal((await next).ok, true);
  assert.equal((await read()).readingPosition.scrollTop, 200);
  assert.deepEqual(await storage.saveReadingPosition(folder, id, { ...position, scrollTop: 300 }), saveFailure);
  await storage.drain();
  assert.equal((await read()).readingPosition.scrollTop, 200, "failed atomic writes keep the last valid position");
  assert.equal((await storage.saveReadingPosition(folder, id, { ...position, scrollTop: 400 })).ok, true);
  await storage.drain();
  assert.equal((await read()).readingPosition.scrollTop, 400);
  assert.deepEqual(await fs.readdir(folder), [id]);
});

test("preload sends reading position separately from chat content", async () => {
  let api; const calls = [];
  vm.runInNewContext(await fs.readFile(path.join(__dirname, "../src/main/preload.js"), "utf8"), {
    process: { platform: process.platform },
    require(name) {
      assert.equal(name, "electron");
      return { contextBridge: { exposeInMainWorld(name, exposed) { assert.equal(name, "YAAM"); api = exposed; } },
        ipcRenderer: { on: () => {}, invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true, id }); } } };
    },
  });
  const position = { version: 1, scrollTop: 150, atBottom: false };
  assert.deepEqual(await api.saveChatReadingPosition(id, position), { ok: true, id });
  assert.deepEqual(calls, [["chat:save-reading-position", id, position]]);
});

test("quit/project flushing awaits all live renderer panes before draining storage", async () => {
  const main = await fs.readFile(path.join(__dirname, "../src/main/main.js"), "utf8");
  const source = main.slice(main.indexOf("async function flushChatPendingState("), main.indexOf("// Close the open project and return to the home page"));
  assert.match(source, /^async function flushChatPendingState/);
  const release = deferred();
  const steps = [];
  const context = vm.createContext({
    BrowserWindow: { getAllWindows: () => [
      { isDestroyed: () => false, webContents: { isDestroyed: () => false, async executeJavaScript(script) {
        assert.equal(script, "window.YAAMChat?.flushPendingState ? window.YAAMChat.flushPendingState({closing:false}) : window.YAAMChat?.flushReadingPositions?.()");
        steps.push("capture"); await release.promise; steps.push("saved");
      } } },
      { isDestroyed: () => true },
      { isDestroyed: () => false, webContents: { isDestroyed: () => false, isCrashed: () => true, executeJavaScript: async () => { throw Error("Renderer gone"); } } },
    ] },
    chatStorage: { drain: async () => steps.push("drain") },
    chatMailbox: { drain: async () => steps.push("mail-drain") },
  });
  vm.runInContext(source, context);
  const flushing = context.flushChatPendingState();
  assert.deepEqual(steps, ["capture"]);
  release.resolve();
  await flushing;
  assert.deepEqual(steps, ["capture", "saved", "drain", "mail-drain"]);
});

const composerSelection = { provider: "claude", model: "claude-test", effort: "high", permissionMode: "ask" };
const composerDraft = (text = "") => ({ text, quotes: [], attachments: [], kb: [], ...composerSelection });
const composerEntry = (entryId = "queued-1") => ({ id: entryId, text: "Queued question", attachments: [], kb: [], ...composerSelection });
const composer = (text = "Unsent draft") => ({ version: 1, draft: composerDraft(text), queue: { paused: false, pending: [] } });

test("native permissions survive draft-only creation, queued edit recovery and a stale transcript save", async t => {
  const { folder } = await fixture(t);
  const draftId = "native-permission-draft";
  const read = async () => JSON.parse(await fs.readFile(path.join(folder, draftId, `${draftId}.json`), "utf8"));
  const state = composer("An unsent plan");
  Object.assign(state.draft, { provider: "grok", permissionMode: "grok:auto:strict" });
  state.draft.quotes = ["Quoted source"];
  state.queue.pending = [
    { ...composerEntry("queued-claude"), provider: "claude", permissionMode: "claude:auto" },
    { ...composerEntry("queued-openai"), provider: "openai", permissionMode: "openai:on-request:workspace-write:auto_review" },
  ];
  state.edit = { entry: { ...composerEntry("editing-grok"), provider: "grok", permissionMode: "grok:plan:read-only" }, index: 1,
    draft: { ...composerDraft("Before editing"), provider: "claude", permissionMode: "claude:bypassPermissions" } };
  assert.equal((await createChatStorage().save(folder, {
    id: draftId, messages: [], composerState: state, provider: "grok", model: state.draft.model,
    effort: state.draft.effort, permissionMode: "grok:auto:strict",
  })).ok, true);
  const seeded = await read();
  assert.equal(seeded.provider, "grok");
  assert.equal(seeded.permissionMode, "grok:auto:strict");
  assert.deepEqual(seeded.messages, []);
  assert.deepEqual(seeded.composerState, state);
  const restored = JSON.parse(JSON.stringify(seeded.composerState));
  const firstMessage = { role: "user", content: "Submitted prompt", permissionMode: restored.draft.permissionMode };
  const stale = composer("Outdated editor");
  const storage = createChatStorage();
  assert.equal((await storage.save(folder, { ...seeded, messages: [firstMessage], composerState: stale })).ok, true);
  const promoted = await read();
  assert.equal(promoted.draftOnly, undefined);
  assert.equal(promoted.permissionMode, "grok:auto:strict");
  assert.deepEqual(promoted.composerState, state, "a full transcript snapshot cannot replace newer queued selections");
  assert.deepEqual(promoted.messages, [firstMessage], "pending prompts remain outside the conversation context");
  restored.draft.permissionMode = "grok:bypassPermissions:configured";
  restored.queue.pending[1].permissionMode = "openai:never:danger-full-access:user";
  restored.edit.entry.permissionMode = "grok:acceptEdits:workspace";
  assert.equal((await storage.saveComposerState(folder, draftId, restored)).ok, true);
  const newest = await read();
  assert.deepEqual(newest.composerState, restored);
  assert.deepEqual(newest.messages, promoted.messages);
  assert.equal(newest.updatedAt, promoted.updatedAt);
  assert.equal(newest.permissionMode, promoted.permissionMode, "an unsent selection never changes the last sent selection");
  const savedBytes = await fs.readFile(path.join(folder, draftId, `${draftId}.json`));
  for (const slot of [value => value.draft, value => value.queue.pending[0], value => value.edit.entry, value => value.edit.draft]) {
    const invalid = JSON.parse(JSON.stringify(restored));
    Object.assign(slot(invalid), { provider: "claude", permissionMode: "grok:auto:strict" });
    assert.deepEqual(await storage.saveComposerState(folder, draftId, invalid), saveFailure);
    assert.deepEqual(await fs.readFile(path.join(folder, draftId, `${draftId}.json`)), savedBytes);
  }
});

test("dedicated composer saves and clears preserve all conversation contents, metadata and history dates", async t => {
  const { folder, read } = await fixture(t);
  const storage = createChatStorage({ now: () => assert.fail("draft updates must not change history timestamps") });
  const state = composer();
  state.queue.pending.push(composerEntry());
  state.edit = { entry: composerEntry("edited-entry"), index: 0, draft: composerDraft("Draft before editing") };
  assert.deepEqual(await storage.saveComposerState(folder, id, state), { ok: true, id, title: original.title });
  assert.deepEqual(await read(), { ...original, composerState: state });
  const cleared = composer("");
  assert.equal((await storage.saveComposerState(folder, id, cleared)).ok, true);
  assert.deepEqual(await read(), { ...original, composerState: cleared }, "clear remains explicit so a stale save cannot restore content");
});

test("full saves retain the newest persisted composer state, including explicit clear and renamed draft titles", async t => {
  const { folder, read } = await fixture(t);
  const old = composer("Old draft");
  let storage = createChatStorage();
  assert.equal((await storage.save(folder, { ...original, composerState: old })).ok, true);
  const latest = composer("Latest draft");
  latest.queue.pending.push(composerEntry());
  assert.equal((await storage.saveComposerState(folder, id, latest)).ok, true);
  storage = createChatStorage();
  for (const stale of [undefined, old, { bad: true }]) {
    assert.equal((await storage.save(folder, { ...original, composerState: stale })).ok, true);
    assert.deepEqual((await read()).composerState, latest);
  }
  const empty = composer("");
  assert.equal((await storage.saveComposerState(folder, id, empty)).ok, true);
  assert.equal((await storage.save(folder, { ...original, composerState: latest })).ok, true);
  assert.deepEqual((await read()).composerState, empty);
});

test("composer writes create draft-only chats from unsent content and ignore untrusted seed fields", async t => {
  const { folder } = await fixture(t);
  const storage = createChatStorage({ now: () => "2026-09-16T08:00:00.000Z" });
  const empty = composer("");
  empty.queue.pending = [];
  assert.deepEqual(await storage.saveComposerState(folder, "empty-draft", empty, { createdAt: "2026-09-15T09:00:00.000Z" }),
    { ok: true, id: "empty-draft", missing: true });
  await assert.rejects(fs.stat(path.join(folder, "empty-draft")), { code: "ENOENT" });
  for (const renamed of [false, true]) {
    const draftId = renamed ? "renamed-draft" : "new-draft";
    const state = composer("Draft title that will change");
    state.queue.pending.push(composerEntry());
    const seed = { createdAt: "2026-09-15T09:00:00.000Z", title: "Untrusted title", messages: [{ role: "user", content: "Never imported" }] };
    assert.deepEqual(await storage.saveComposerState(folder, draftId, state, seed),
      { ok: true, id: draftId, created: true, title: "Draft title that will change" });
    const read = async () => JSON.parse(await fs.readFile(path.join(folder, draftId, `${draftId}.json`), "utf8"));
    let chat = await read();
    assert.equal(chat.draftOnly, true);
    assert.equal(chat.title, "Draft title that will change");
    assert.deepEqual(chat.messages, []);
    assert.deepEqual(chat.composerState, state);
    assert.equal(chat.createdAt, seed.createdAt);
    assert.equal(chat.updatedAt, "2026-09-16T08:00:00.000Z");
    assert.ok(chat.identifier.word);
    assert.equal(chat.provider, state.draft.provider);
    const later = composer("Updated unsent prompt");
    later.queue.pending = state.queue.pending;
    assert.equal((await storage.saveComposerState(folder, draftId, later)).ok, true);
    chat = await read();
    assert.equal(chat.title, "Updated unsent prompt");
    assert.equal(chat.updatedAt, "2026-09-16T08:00:00.000Z", "draft edits do not bump history dates");
    assert.deepEqual(chat.composerState.draft.text, "Updated unsent prompt");
    const messages = [{ role: "user", content: "Actual submitted prompt", queueEntryId: "queued-first" }];
    assert.equal((await storage.save(folder, {
      id: draftId, createdAt: seed.createdAt, messages, composerState: later,
    })).ok, true);
    chat = await read();
    assert.equal("draftOnly" in chat, false);
    assert.equal(chat.title, "Actual submitted prompt");
    assert.deepEqual(chat.messages, messages);
    if (renamed) {
      assert.equal((await storage.rename(folder, draftId, "User-selected title")).ok, true);
      assert.equal((await storage.save(folder, { ...chat, messages: [...messages, { role: "assistant", content: "Later" }] })).ok, true);
      chat = await read();
      assert.equal(chat.title, "User-selected title");
    }
  }
});

test("only a confirmed empty draft is discarded and the same pane can save again", async t => {
  const { folder } = await fixture(t);
  for (const [draftId, storage] of [["draft-worker", createStorage()], ["draft-adapter", createChatStorage({ fileSystem: { ...fs } })]]) {
    const file = path.join(folder, draftId, draftId + ".json");
    const save = state => storage.saveComposerState(folder, draftId, state, { discardIfEmpty: true });
    const read = async () => JSON.parse(await fs.readFile(file, "utf8"));
    const text = composer("New chat");
    assert.equal((await storage.saveComposerState(folder, draftId, text)).created, true);
    // The title of an attachment-only draft can itself be "New chat".
    for (const item of [
      text,
      { ...composer(""), draft: { ...composerDraft(), attachments: [{ name: "notes", path: "/notes" }] } },
      { ...composer(""), draft: { ...composerDraft(), quotes: ["Quoted text"] } },
      { ...composer(""), draft: { ...composerDraft(), kb: [{ kind: "file", name: "notes" }] } },
      { ...composer(""), queue: { paused: true, pending: [composerEntry()] } },
      { ...composer(""), edit: { entry: composerEntry(), index: 0, draft: composerDraft("Earlier") } },
      { ...composer(""), scheduled: [{ ...composerEntry(), sendAt: "2030-01-01T10:00:00.000Z" }] },
    ]) {
      assert.equal((await save(item)).ok, true);
      assert.deepEqual((await read()).composerState, item);
    }
    const blank = composer(" \n\t");
    assert.deepEqual(await save(blank), { ok: true, id: draftId, discarded: true });
    await assert.rejects(fs.stat(path.dirname(file)), { code: "ENOENT" });
    assert.deepEqual(await save(blank), { ok: true, id: draftId, missing: true });
    assert.equal((await storage.saveComposerState(folder, draftId, text)).created, true);
    const promoted = storage.save(folder, { id: draftId, messages: [{ role: "user", content: "Sent" }] });
    const cleared = save(blank);
    assert.equal((await promoted).ok, true);
    assert.equal((await cleared).discarded, undefined);
    assert.equal((await read()).messages[0].content, "Sent");
  }
});

test("clearing a draft preserves intentional chats and other work even if the caller requests a discard", async t => {
  const { folder } = await fixture(t);
  const storage = createStorage();
  const draftId = "chat-protected";
  const file = path.join(folder, draftId, draftId + ".json");
  await storage.saveComposerState(folder, draftId, composer());
  const saved = JSON.parse(await fs.readFile(file, "utf8"));
  const blank = composer("");
  for (const fields of [
    { draftOnly: false }, { titleEdited: true }, { pinned: true }, { avatarEmoji: "🐬" },
    { identifier: { custom: "Personal" } }, { identifier: "legacy" }, { composerState: blank },
    { messages: [{ role: "assistant", content: "Reply" }] },
    { correspondence: [{ id: "mail" }] }, { tasks: [{ id: "one", text: "Pending" }] },
    { subagentOrigin: { chatId: "parent", id: "child" } }, { futureData: ["keep"] },
  ]) {
    await fs.writeFile(file, JSON.stringify({ ...saved, ...fields }));
    const result = await storage.saveComposerState(folder, draftId, blank, { discardIfEmpty: true });
    assert.ok(result.ok && !result.discarded, JSON.stringify(fields));
    const retained = JSON.parse(await fs.readFile(file, "utf8"));
    assert.deepEqual(retained.composerState, blank);
    for (const [key, value] of Object.entries(fields)) assert.deepEqual(retained[key], value);
  }
});

test("a draft with separate history or an unreadable folder index remains accessible", async t => {
  const { folder } = await fixture(t);
  const index = path.join(folder, require("../src/shared/chat-folders").FILE_NAME);
  for (const [id, storage] of [["chat-worker", createStorage()], ["chat-adapter", createChatStorage({ fileSystem: { ...fs } })]]) {
    const file = path.join(folder, id, id + ".json");
    const history = path.join(folder, id, "chat-terminals.sqlite3");
    const clear = () => storage.saveComposerState(folder, id, composer(""), { discardIfEmpty: true });
    await storage.saveComposerState(folder, id, composer());
    await fs.writeFile(index, "{");
    assert.ok((await clear()).ok);
    assert.equal(JSON.parse(await fs.readFile(file)).composerState.draft.text, "");
    await fs.unlink(index);
    await storage.saveComposerState(folder, id, composer());
    await fs.writeFile(history, "keep");
    assert.ok((await clear()).ok);
    assert.equal(JSON.parse(await fs.readFile(file)).composerState.draft.text, "");
    assert.equal(await fs.readFile(history, "utf8"), "keep");
  }
});

test("an attachment-only first message writes the chat with a title and identifier", async t => {
  const { folder } = await fixture(t);
  const storage = createChatStorage();
  const imageId = "image-only-chat";
  const attachment = { path: path.join(folder, ".attachments", "fixture.png"), name: "Screenshot.png" };
  const state = composer("");
  state.queue.pending = [{ ...composerEntry("image-only-entry"), text: "", attachments: [attachment] }];
  assert.deepEqual(await storage.saveComposerState(folder, imageId, state, {}),
    { ok: true, id: imageId, created: true, title: "New chat" });
  const drafted = JSON.parse(await fs.readFile(path.join(folder, imageId, `${imageId}.json`), "utf8"));
  assert.equal(drafted.draftOnly, true);
  assert.equal(drafted.title, "New chat");
  assert.deepEqual(drafted.messages, []);
  const message = { role: "user", content: "", queueEntryId: "image-only-entry", attachments: [attachment] };
  const saved = await storage.save(folder, { id: imageId, messages: [message], composerState: state });
  assert.equal(saved.ok, true);
  const chat = JSON.parse(await fs.readFile(path.join(folder, imageId, `${imageId}.json`), "utf8"));
  assert.equal(chat.title, "New chat");
  assert.equal(chat.draftOnly, undefined);
  assert.equal(typeof chat.identifier.word, "string");
  assert.equal(chat.identifier.suffix, "1");
  assert.deepEqual(chat.messages, [message]);
  assert.deepEqual(chat.composerState, { ...state, queue: { paused: false, pending: [] } });
});

test("empty composers do not create chats; unsent content does, and metadata errors leave existing JSON unchanged", async t => {
  const { folder, filename } = await fixture(t);
  const storage = createStorage();
  const before = await fs.readFile(filename);
  assert.deepEqual(await storage.saveComposerState(folder, "empty", composer("  "), {}), { ok: true, id: "empty", missing: true });
  await assert.rejects(fs.stat(path.join(folder, "empty")), { code: "ENOENT" });
  const queued = composer();
  queued.queue.pending.push(composerEntry());
  for (const [draftId, state, seed, title] of [
    ["without-seed", composer(), undefined, "Unsent draft"], ["wrong-seed", composer(), { id: "another" }, "Unsent draft"],
    ["typed", composer("Already typed"), {}, "Already typed"], ["queued", queued, {}, "Unsent draft"],
  ]) {
    assert.deepEqual(await storage.saveComposerState(folder, draftId, state, seed), { ok: true, id: draftId, created: true, title });
    const chat = JSON.parse(await fs.readFile(path.join(folder, draftId, `${draftId}.json`), "utf8"));
    assert.equal(chat.draftOnly, true);
    assert.deepEqual(chat.messages, []);
    assert.equal(chat.title, title);
  }
  for (const state of [null, {}, { ...composer(), queue: { paused: true, pending: [null] } }]) {
    assert.deepEqual(await storage.saveComposerState(folder, id, state), saveFailure);
    assert.deepEqual(await fs.readFile(filename), before);
  }
  for (const badId of ["../escape", "", {}, 10]) assert.deepEqual(await storage.saveComposerState(folder, badId, composer(), {}), saveFailure);
  assert.deepEqual(await storage.saveComposerState(null, id, composer(), {}), saveFailure);
  const names = new Set(await fs.readdir(folder));
  assert.equal(names.has(id), true);
  assert.equal(names.has("empty"), false);
  for (const contents of ["{malformed", "null", "[]"]) {
    await fs.writeFile(filename, contents);
    assert.deepEqual(await storage.saveComposerState(folder, id, composer(), {}), saveFailure);
    assert.equal(await fs.readFile(filename, "utf8"), contents);
  }
});

test("composer/full-save/rename races snapshot unsent data once and serialize without losing messages or edits", async t => {
  const { folder, filename, read } = await fixture(t);
  const entered = deferred(), release = deferred(); let commits = 0;
  const storage = createChatStorage({ fileSystem: { ...fs, rename: async (...args) => {
    if (++commits === 1) { entered.resolve(); await release.promise; }
    return fs.rename(...args);
  } } });
  const first = storage.save(folder, original);
  await entered.promise;
  const state = composer("Latest unsent draft");
  state.edit = { entry: composerEntry("editing"), index: 0, draft: composerDraft("Previous draft") };
  const expected = structuredClone(state);
  const savingComposer = storage.saveComposerState(folder, id, state);
  state.draft.text = "Mutated after enqueue";
  state.edit.entry.text = "Mutated after enqueue";
  const messages = [...original.messages, { role: "assistant", content: "Streaming completion" }];
  const stale = storage.save(folder, { ...original, messages, composerState: composer("Stale") });
  const rename = storage.rename(folder, id, "Renamed during streaming");
  assert.deepEqual(await read(), original);
  release.resolve();
  for (const result of await Promise.all([first, savingComposer, stale, rename])) assert.equal(result.ok, true);
  const chat = await read();
  assert.deepEqual(chat.composerState, expected);
  assert.deepEqual(chat.messages, messages);
  assert.equal(chat.title, "Renamed during streaming");
  assert.deepEqual(await fs.readdir(folder), [id]);
});

test("deletion tombstones prevent delayed composer seeds and transcript saves from reviving a chat", async t => {
  const { folder, filename } = await fixture(t);
  const storage = createChatStorage();
  const saving = storage.saveComposerState(folder, id, composer());
  const removing = storage.remove(folder, id);
  const lateDraft = storage.saveComposerState(folder, id, composer("Late draft"), { id });
  const lateFull = storage.save(folder, original);
  assert.equal((await saving).ok, true);
  assert.deepEqual(await removing, { ok: true });
  assert.deepEqual(await lateDraft, { ok: true, id, deleted: true });
  assert.deepEqual(await lateFull, { ok: true, id, deleted: true });
  await storage.drain();
  await assert.rejects(fs.stat(filename), { code: "ENOENT" });
  assert.deepEqual(await fs.readdir(folder), []);
  const unsaved = "deleted-before-first-draft-save";
  assert.deepEqual(await storage.remove(folder, unsaved), { ok: true });
  assert.deepEqual(await storage.saveComposerState(folder, unsaved, composer(), {}), { ok: true, id: unsaved, deleted: true });
  assert.deepEqual(await fs.readdir(folder), []);
});

test("composer writes remain atomic on failure and a failed deletion does not tombstone the conversation", async t => {
  const { folder, filename, read } = await fixture(t);
  let failWrite = true, failDelete = true;
  const storage = createChatStorage({ fileSystem: { ...fs,
    rename: async (...args) => { if (failWrite) throw Object.assign(Error("Read-only disk"), { code: "EACCES" }); return fs.rename(...args); },
    rm: async (target, options) => { if (target === path.dirname(filename) && failDelete) throw Object.assign(Error("Cannot delete"), { code: "EACCES" }); return fs.rm(target, options); },
  } });
  assert.deepEqual(await storage.saveComposerState(folder, id, composer()), saveFailure);
  assert.deepEqual(await read(), original);
  assert.deepEqual(await fs.readdir(folder), [id]);
  assert.equal((await storage.remove(folder, id)).ok, false);
  failWrite = false;
  assert.equal((await storage.saveComposerState(folder, id, composer())).ok, true);
  assert.deepEqual((await read()).composerState, composer());
  failDelete = false;
  assert.equal((await storage.remove(folder, id)).ok, true);
});

test("preload forwards composer state and optional draft seed separately from transcript saves", async () => {
  let api; const calls = [];
  vm.runInNewContext(await fs.readFile(path.join(__dirname, "../src/main/preload.js"), "utf8"), {
    process: { platform: process.platform },
    require() { return { contextBridge: { exposeInMainWorld(_name, exposed) { api = exposed; } },
      ipcRenderer: { on: () => {}, invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true, id }); } } }; },
  });
  const state = composer(), seed = { createdAt: original.createdAt };
  assert.deepEqual(await api.saveChatComposerState(id, state, seed), { ok: true, id });
  assert.deepEqual(calls, [["chat:save-composer-state", id, state, seed]]);
});

test('deleted mention snapshots survive storage restart and stale message saves without granting contacts', async t => {
  const { folder, read } = await fixture(t);
  const live = structuredClone(original);
  live.messages[0].chatMentionRefs = [{ id: 'old-lock', identifierLabel: 'serratura', aliases: ['lock'], color: '#123456' }];
  assert.equal((await createChatStorage().save(folder, live)).ok, true);
  const sealed = structuredClone(live);
  sealed.messages[0].chatMentionRefs[0].deleted = true;
  assert.equal((await createChatStorage().save(folder, sealed)).ok, true);
  for (const stale of [live, original]) {
    assert.equal((await createChatStorage().save(folder, stale)).ok, true);
    const disk = await read();
    assert.deepEqual(disk.messages[0].chatMentionRefs, sealed.messages[0].chatMentionRefs);
    assert.equal(disk.messages[0].chatTargets, undefined);
  }
});
