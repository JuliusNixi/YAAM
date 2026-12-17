const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createChatStorage } = require("../src/main/chat-storage");
const { createChatFolderStore } = require("../src/main/chat-folders");
const { chatFile, chatOutputDir, chatTmpDir } = require("../src/shared/project-layout");
const { buildCatalog, executeChatAction, sanitizeManageResult } = require("../src/main/chat-manage");

const WORDS = ["pineapple", "dolphin", "turtle"];
const LISTS = { en: WORDS, it: ["ananas", "delfino", "tartaruga"] };

function formatIdentifier(identifier) {
  if (!identifier) return "";
  if (typeof identifier === "string") return identifier;
  if (typeof identifier.custom === "string") return identifier.custom;
  return `${identifier.word || ""}${identifier.suffix && identifier.suffix !== "1" ? identifier.suffix : ""}`;
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-manage-chat-"));
  const dir = path.join(root, "YAAM-data", "chats");
  await fs.mkdir(dir, { recursive: true });
  const storage = createChatStorage({ useWorker: false, getIdentifierWords: () => WORDS, getIdentifierLists: () => LISTS, randomInt: () => 0 });
  const folders = createChatFolderStore();
  const stopped = [];
  const deps = {
    dir,
    storage,
    folders,
    formatIdentifier,
    isConnected: provider => provider === "openai",
    listModels: async provider => provider === "openai"
      ? { ok: true, models: [{ id: "gpt-test", efforts: ["low", "high"] }, { id: "gpt-plain", efforts: [] }] }
      : { ok: false, errorKey: "Could not load models." },
    stopConversation: async id => { stopped.push(id); return { ok: true }; },
    catalog: () => buildCatalog({
      dir,
      readMetadata: async filename => {
        const data = JSON.parse(await fs.readFile(filename, "utf8"));
        if (data.subagentOrigin) return null;
        return data;
      },
      listFolders: folder => folders.list(folder),
      formatIdentifier,
    }),
  };
  return {
    root, dir, deps, stopped,
    // Existing positive storage cases have an explicit, bridge-verified request.
    act: (action, fields, actor = "chat-actor", authorization = {}) => executeChatAction(deps, action, fields, actor,
      action === 'create_chat' ? { createChatAuthorized: true, userQuote: 'Crea una chat globale.', ...authorization } : authorization),
    read: async id => JSON.parse(await fs.readFile(chatFile(dir, id), "utf8")),
  };
}

test("settings cannot change while the CLI is idle or starts during model validation", async t => {
  const fx=await fixture();t.after(()=>fs.rm(fx.root,{recursive:true,force:true}));
  const created=await fx.act('create_chat',{title:'Sessione',provider:'openai',model:'gpt-test',effort:'high'});
  const selection={chat:created.result.id,provider:'openai',model:'gpt-test',effort:'low'};
  let live=true;
  fx.deps.hasSession=()=>live;
  assert.equal((await fx.act('set_chat_settings',selection)).ok,false);
  assert.equal((await fx.read(created.result.id)).effort,'high');
  live=false;
  const models=fx.deps.listModels;
  fx.deps.listModels=async provider=>{live=true;return models(provider);};
  assert.equal((await fx.act('set_chat_settings',selection)).ok,false);
  assert.equal((await fx.read(created.result.id)).effort,'high');
  fx.deps.listModels=models;live=false;
  assert.equal((await fx.act('set_chat_settings',selection)).ok,true);
  assert.equal((await fx.read(created.result.id)).effort,'low');
});

test("an empty chat is created with its title, model and identifier and without messages", async () => {
  const fx = await fixture();
  try {
    const outcome = await fx.act("create_chat", {
      title: "  Nota vuota  ", provider: "openai", model: "gpt-test", effort: "high", avatar: "🌲",
      messages: [{ role: "user", content: "SECRET_MESSAGE_BODY" }],
    });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.result.messageCount, 0);
    assert.equal(outcome.result.title, "Nota vuota");
    assert.equal(outcome.result.avatar, "🌲");
    assert.equal(outcome.result.identifier, "pineapple");
    assert.equal(outcome.result.provider, "openai");
    assert.equal(outcome.result.model, "gpt-test");
    assert.equal(outcome.result.effort, "high");
    assert.equal("identifierColor" in outcome.result, false);
    assert.equal(JSON.stringify(outcome.result).includes("SECRET_MESSAGE_BODY"), false);
    const saved = await fx.read(outcome.result.id);
    assert.deepEqual(saved.messages, []);
    assert.equal(saved.titleEdited, true);
    assert.equal(saved.draftOnly, undefined);
    assert.equal(saved.identifier.word, "pineapple");
    assert.match(saved.identifierColor, /^#[0-9a-f]{6}$/);
    assert.equal(saved.id, outcome.result.id);
    const output = await fs.stat(chatOutputDir(fx.dir, saved.id));
    const tmp = await fs.stat(chatTmpDir(fx.dir, saved.id));
    assert.equal(output.isDirectory() && tmp.isDirectory(), true);
  } finally { await fs.rm(fx.root, { recursive: true, force: true }); }
});

test("rename, settings and pin keep the transcript, id and color", async () => {
  const fx = await fixture();
  try {
    const created = await fx.act("create_chat", { title: "Prima", provider: "openai", model: "gpt-test", effort: "low" });
    const id = created.result.id;
    const original = await fx.read(id);
    original.messages = [{ role: "user", content: "SECRET_MESSAGE_BODY" }, { role: "assistant", content: "risposta" }];
    original.providerSession = { provider: "openai", model: "gpt-test", sessionId: "session-1" };
    await fs.writeFile(chatFile(fx.dir, id), JSON.stringify(original));
    const renamed = await fx.act("rename_chat", { chat: "pineapple", title: "Dopo", avatar: "⭐" });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.result.title, "Dopo");
    assert.equal(renamed.result.avatar, "⭐");
    assert.equal(JSON.stringify(renamed).includes("SECRET_MESSAGE_BODY"), false);
    const afterRename = await fx.read(id);
    assert.equal(afterRename.id, id);
    assert.equal(afterRename.identifierColor, original.identifierColor);
    assert.deepEqual(afterRename.identifier, original.identifier);
    assert.deepEqual(afterRename.messages, original.messages);
    const settings = await fx.act("set_chat_settings", { chat: id, provider: "openai", model: "gpt-plain", effort: "" });
    assert.equal(settings.ok, true);
    assert.equal(settings.result.model, "gpt-plain");
    assert.equal(settings.result.effort, "");
    const afterSettings = await fx.read(id);
    assert.deepEqual(afterSettings.messages, original.messages);
    assert.equal(afterSettings.identifierColor, original.identifierColor);
    assert.equal(afterSettings.providerSession, undefined);
    assert.equal(afterSettings.contextInvalidated, true);
    const pinned = await fx.act("set_chat_pinned", { chat: "Dopo", pinned: true });
    assert.equal(pinned.result.pinned, true);
    assert.equal((await fx.read(id)).pinned, true);
    assert.deepEqual((await fx.read(id)).messages, original.messages);
    const listed = await fx.act("list_chats");
    assert.equal(listed.result.chats.some(chat => chat.id === id && chat.pinned && chat.title === "Dopo"), true);
    assert.equal(JSON.stringify(listed).includes("SECRET_MESSAGE_BODY"), false);
    assert.equal(JSON.stringify(listed).includes(original.identifierColor), false);
  } finally { await fs.rm(fx.root, { recursive: true, force: true }); }
});

test("folders move chats and a deleted folder lets them out without deleting them", async () => {
  const fx = await fixture();
  try {
    const created = await fx.act("create_chat", { title: "Dentro", provider: "openai", model: "gpt-test", effort: "high" });
    const folder = await fx.act("create_chat_folder", { name: "Archivio", avatar: "📁" });
    assert.equal(folder.result.name, "Archivio");
    assert.equal(folder.result.avatar, "📁");
    const nested = await fx.act("create_chat_folder", { name: "Anno", parent: "Archivio" });
    const moved = await fx.act("move_chat_item", { kind: "chat", item: created.result.id, parent: nested.result.id });
    assert.equal(moved.result.folderId, nested.result.id);
    const renamed = await fx.act("rename_chat_folder", { folder: "Anno", name: "2026" });
    assert.equal(renamed.result.name, "2026");
    const removed = await fx.act("delete_chat_folder", { folder: nested.result.id }, "chat-actor", { userQuote: "Elimina la cartella 2026." });
    assert.equal(removed.result.deleted, true);
    const listed = await fx.act("list_chats");
    const chat = listed.result.chats.find(item => item.id === created.result.id);
    assert.equal(chat.folderId, folder.result.id);
    assert.equal(await fs.stat(chatFile(fx.dir, created.result.id)).then(() => true), true);
    const lifted = await fx.act("move_chat_item", { kind: "Chat", item: "Dentro", parent: "" });
    assert.equal(lifted.result.folderId, "");
    assert.equal((await fx.act("list_chats")).result.chats.find(item => item.id === created.result.id).folderId, "");
  } finally { await fs.rm(fx.root, { recursive: true, force: true }); }
});

test("deletion refuses the acting chat and removes another chat's files", async () => {
  const fx = await fixture();
  try {
    const actor = await fx.act("create_chat", { title: "Attore", provider: "openai", model: "gpt-test", effort: "low" }, "ignored");
    const other = await fx.act("create_chat", { title: "Altro", provider: "openai", model: "gpt-test", effort: "low" });
    const refused = await fx.act("delete_chat", { chat: actor.result.id }, actor.result.id);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /itself/);
    assert.equal(await fs.stat(chatFile(fx.dir, actor.result.id)).then(() => true), true);
    assert.equal((await fx.act("delete_chat", { chat: "dolphin" }, actor.result.id)).ok, false);
    const removed = await fx.act("delete_chat", { chat: "dolphin" }, actor.result.id,
      { chatIds: [other.result.id], userQuote: 'Elimina @dolphin.' });
    assert.equal(removed.ok, true);
    assert.deepEqual(fx.stopped, [other.result.id]);
    await assert.rejects(() => fs.stat(chatFile(fx.dir, other.result.id)));
  } finally { await fs.rm(fx.root, { recursive: true, force: true }); }
});

test("unknown models, ambiguous titles and a second identifier color are rejected", async () => {
  const fx = await fixture();
  try {
    const first = await fx.act("create_chat", { title: "Stesso", provider: "openai", model: "gpt-test", effort: "low" });
    const second = await fx.act("create_chat", { title: "Stesso", provider: "openai", model: "gpt-test", effort: "high" });
    assert.equal(first.result.id === second.result.id, false);
    const ambiguous = await fx.act("rename_chat", { chat: "Stesso", title: "Altro" });
    assert.equal(ambiguous.ok, false);
    assert.match(ambiguous.error, /title/);
    const badModel = await fx.act("set_chat_settings", { chat: first.result.id, provider: "openai", model: "missing", effort: "low" });
    assert.equal(badModel.ok, false);
    const badEffort = await fx.act("set_chat_settings", { chat: first.result.id, provider: "openai", model: "gpt-test", effort: "max" });
    assert.equal(badEffort.ok, false);
    const disconnected = await fx.act("create_chat", { title: "No", provider: "claude", model: "x", effort: "low" });
    assert.equal(disconnected.ok, false);
    const emoji = await fx.act("rename_chat", { chat: first.result.id, title: "Ok", avatar: "not an emoji" });
    assert.equal(emoji.ok, false);
    const leaked = sanitizeManageResult({ ok: true, id: "chat-1", messages: [{ content: "SECRET_MESSAGE_BODY" }], identifierColor: "#112233" });
    assert.equal(JSON.stringify(leaked).includes("SECRET_MESSAGE_BODY"), false);
    assert.equal("identifierColor" in leaked, false);
  } finally { await fs.rm(fx.root, { recursive: true, force: true }); }
});
