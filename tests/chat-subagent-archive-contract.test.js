const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createChatStorage } = require("../src/main/chat-storage");
const { seed, identity } = require("../src/renderer/js/chat-subagent-conversation");
const { search } = require("../src/main/chat-subagent-search");
const { chatFile } = require("../src/shared/project-layout");

test("archive requires parent resolution, freezes history, indexes every message and erases only archived data", async t => {
  const root = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-archive-contract-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "YAAM-data", "chats"), store = createChatStorage({ useWorker: true });
  const finished = { id: "resolved-child", title: "Esaminare configurazione", input: "Verifica", status: "completed",
    resolution: { source: "llm", summary: "Controllato il risultato", resolvedAt: "2026-09-27T10:00:00Z" } };
  const pending = { id: "native-finished", title: "Verificare log", status: "completed", output: "Da esaminare" };
  const active = { id: "not-archived", title: "Verificare residui", status: "completed", resolution: finished.resolution };
  const parent = { id: "chat-parent", provider: "openai", model: "small", effort: "low", permissionMode: "ask",
    messages: [{ role: "user", content: "Controlla" }, { role: "assistant", subagents: [finished, pending, active] }],
    compaction: { summary: "Old archive secret", through: 1 } };
  await store.save(folder, parent);
  const child = seed(parent, finished, await identity(parent.id, finished.id));
  child.messages.push({ role: "user", content: "An extra input: zaffiro-unico", sender: "user" },
    { role: "assistant", content: "A response: smeraldo-unico" });
  child.subagentScope = { provider: "openai", model: "small", effort: "low" };
  await store.save(folder, child);
  const live = seed(parent, active, await identity(parent.id, active.id));
  await store.save(folder, live);
  assert.equal((await store.archiveSubagent(folder, parent.id, pending.id)).ok, false);
  const archived = await store.archiveSubagent(folder, parent.id, finished.id);
  assert.equal(archived.ok, true);
  const initial = await fs.readFile(chatFile(folder, child.id), "utf8");
  child.messages.push({ role: "user", content: "Forbidden modification" });
  assert.equal((await store.save(folder, child)).archived, true);
  assert.equal((await store.saveComposerState(folder, child.id, { version: 1, draft: {
    text: "Forbidden draft", provider: "openai", model: "small", effort: "low", permissionMode: "ask",
    quotes: [], attachments: [], kb: [],
  }, queue: { paused: false, pending: [] } })).archived, true);
  assert.equal(await fs.readFile(chatFile(folder, child.id), "utf8"), initial);
  const matches = await Promise.all(["zaffiro-unico", "smeraldo-unico", "configurazione"].map(query => search(folder, parent.id, query)));
  assert.ok(matches.every(result => result.ok && result.ids.join() === finished.id));
  assert.deepEqual((await search(folder, parent.id, "residui")).ids, []);
  assert.deepEqual((await search(folder, parent.id, "")).ids, [finished.id]);
  await store.save(folder, parent); // stale renderer snapshot cannot restore compacted secrets
  const reloaded = JSON.parse(await fs.readFile(chatFile(folder, parent.id), "utf8"));
  assert.equal(reloaded.compaction, undefined);
  assert.ok(reloaded.dismissedSubagents.includes(finished.id));
  assert.equal(JSON.parse(initial).subagentScope.model, "small");
  const deleted = await store.deleteCompletedSubagents(folder, parent.id, [finished.id, active.id]);
  assert.equal(deleted.ok, true);
  await assert.rejects(fs.stat(path.join(folder, child.id)), { code: "ENOENT" });
  assert.ok(await fs.stat(chatFile(folder, live.id)));
});

test("a completed managed task with a paused parent message cannot be archived", async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-managed-archive-"));
  t.after(() => fs.rm(folder, {recursive:true,force:true}));
  const store = createChatStorage({useWorker:false});
  const item = {id:"managed-" + "a".repeat(32), type:"managed", title:"Controllare il testo", status:"completed",
    resolution:{source:"llm",summary:"Verificato il risultato",resolvedAt:"2026-09-27T10:00:00Z"}};
  const parent = {id:"parent",provider:"openai",permissionMode:"ask",messages:[{role:"assistant",subagents:[item]}]};
  await store.save(folder,parent);
  const child = seed(parent,item,await identity(parent.id,item.id));
  await store.save(folder,child);
  const filename = path.join(folder, parent.id, "subagent-index.json");
  const state = {record:{...item,continuationId:child.id,nativeStatus:"completed"},active:null,
    paused:true,pending:[{id:"p1",sender:"parent",content:"Incarico in attesa"}]};
  const index = {version:1, agents:{[item.id]:child.id}, managed:{[item.id]:state}};
  await fs.writeFile(filename,JSON.stringify(index));
  assert.equal((await store.archiveSubagent(folder,parent.id,item.id)).ok,false);
  assert.equal(JSON.parse(await fs.readFile(filename,"utf8")).managed[item.id].pending.length,1);
  state.pending = [];
  await fs.writeFile(filename,JSON.stringify(index));
  assert.equal((await store.archiveSubagent(folder,parent.id,item.id)).ok,true);
});

test("child saved selection remains inherited despite stale composer values", async t => {
  const folder = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-inherited-selection-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const store = createChatStorage({ useWorker: false });
  const parent = { id: "chat-parent", provider: "openai", model: "small", effort: "low", permissionMode: "ask", messages: [] };
  const item = { id: "child", title: "Esamina file", status: "waiting" };
  await store.save(folder, parent);
  const child = seed(parent, item, await identity(parent.id, item.id));
  await store.save(folder, child);
  assert.equal((await store.setSelection(folder, child.id, { provider: "claude", model: "other", effort: "high" })).ok, false);
  await store.save(folder, { ...child, provider: "claude", model: "other", effort: "high", permissionMode: "ask" });
  const saved = JSON.parse(await fs.readFile(chatFile(folder, child.id), "utf8"));
  assert.deepEqual([saved.provider, saved.model, saved.effort], ["openai", "small", "low"]);
});

test("child compaction captures native progress on the host and cannot advance through stale renderer saves", async t => {
  const folder = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-child-compaction-cursor-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const store = createChatStorage({ useWorker: false });
  const parent = { id: "chat-parent", provider: "openai", permissionMode: "ask", messages: [] };
  await store.save(folder, parent);
  const child = seed(parent, { id: "child", title: "Controllare dati", input: "Controlla", output: "Primo 🧪", status: "waiting" }, await identity(parent.id, "child"));
  child.messages[0].queueEntryId = "initial";
  await store.save(folder, child);
  const nativeFile = path.join(folder, child.id, "native.json");
  await fs.writeFile(nativeFile, JSON.stringify({ output: "Primo 🧪", messages: [{ id: "initial", content: "Primo" }] }));
  child.compaction = { summary: "Primo riassunto", through: 2, nativeCursor: { outputChars: 999, inputIds: ["forged"] } };
  assert.equal((await store.save(folder, child)).ok, true);
  const load = async () => JSON.parse(await fs.readFile(chatFile(folder, child.id), "utf8"));
  assert.deepEqual((await load()).compaction.nativeCursor, { outputChars: 7, inputIds: ["initial"] });
  await fs.writeFile(nativeFile, JSON.stringify({ output: "Primo 🧪\nSecondo", messages: [{ id: "initial" }, { id: "later" }] }));
  assert.equal((await store.save(folder, child)).ok, true);
  assert.deepEqual((await load()).compaction.nativeCursor, { outputChars: 7, inputIds: ["initial"] });
  child.compaction.summary = "Secondo riassunto";
  assert.equal((await store.save(folder, child)).ok, true);
  assert.deepEqual((await load()).compaction.nativeCursor, { outputChars: 7, inputIds: ["initial"] });
  child.messages.push({ role: "user", queueEntryId: "later", content: "Ancora" },
    { role: "assistant", content: "Primo 🧪\nSecondo", status: "complete", nativeReply: true });
  child.compaction.through = 4;
  assert.equal((await store.save(folder, child)).ok, true);
  assert.deepEqual((await load()).compaction.nativeCursor, { outputChars: 15, inputIds: ["initial", "later"] });
  child.compaction.through = 999;
  assert.equal((await store.save(folder, child)).ok, true);
  assert.equal((await load()).compaction, undefined);
});

test("legacy user-archived native successes remain readable and deletable without invented parent verification", async t => {
  const root = await fs.mkdtemp(path.join(process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir(), "YAAM-legacy-archive-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "YAAM-data", "chats"), store = createChatStorage({ useWorker: false });
  const legacy = { id: "legacy-native", title: "Esaminare documento", status: "completed", output: "Risultato storico zaffiro" };
  const running = { id: "running", title: "Verifica attiva", status: "running", nativeStatus: "running" };
  const parent = { id: "chat-parent", provider: "openai", permissionMode: "ask", messages: [{ role: "assistant", subagents: [legacy, running] }],
    dismissedSubagents: [legacy.id, running.id] };
  await store.save(folder, parent);
  const agents = require("../src/renderer/js/chat-subagents");
  const archived = agents.archive(parent.messages, [], parent.dismissedSubagents);
  assert.deepEqual(archived.filter(agents.archivedCompleted).map(item => item.id), [legacy.id]);
  assert.equal(archived[0].resolution, undefined);
  assert.equal((await store.archiveSubagent(folder, parent.id, legacy.id)).ok, false, "new archival remains strict");
  const child = seed(parent, { ...legacy, hidden: true }, await identity(parent.id, legacy.id));
  await store.save(folder, child);
  assert.equal(JSON.parse(await fs.readFile(chatFile(folder, child.id), "utf8")).subagentArchived, true);
  assert.deepEqual((await search(folder, parent.id, "zaffiro")).ids, [legacy.id]);
  const result = await store.deleteCompletedSubagents(folder, parent.id, [legacy.id, running.id]);
  assert.equal(result.ok, true);
  await assert.rejects(fs.stat(path.join(folder, child.id)), { code: "ENOENT" });
  const saved = JSON.parse(await fs.readFile(chatFile(folder, parent.id), "utf8"));
  assert.deepEqual(agents.archive(saved.messages).map(item => item.id), [running.id]);
});
