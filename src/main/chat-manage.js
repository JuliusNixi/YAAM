const fs = require("node:fs/promises");
const foldersModel = require("../shared/chat-folders");
const { chatFile } = require("../shared/project-layout");
const service = require("./engine-service");

function fail(error) { return { ok: false, error }; }

function fold(value) {
  return String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

function publicChat(row) {
  return {
    id: row.id,
    title: row.title || "",
    identifier: row.identifier || "",
    avatar: row.avatar || row.avatarEmoji || "",
    pinned: row.pinned === true,
    folderId: row.folderId || "",
    provider: row.provider || "",
    model: row.model || "",
    effort: row.effort || "",
    createdAt: row.createdAt || "",
  };
}

function publicFolder(folder) {
  return {
    id: folder.id,
    name: folder.name || "",
    parentId: folder.parentId || "",
    avatar: folder.avatar || folder.avatarEmoji || "",
    pinned: folder.pinned === true,
    createdAt: folder.createdAt || "",
  };
}

const selectionError = (catalog, model, effort) => service.callSync("chat.selectionError", {catalog, model, effort});
const resolveChat = (rows, query) => service.callSync("chat.resolveTarget", {kind: "chat", rows, query});
const resolveFolder = (rows, query, clarified) => service.callSync("chat.resolveTarget", {kind: "folder", rows, query, clarified});

async function buildCatalog({ dir, readMetadata, listFolders, formatIdentifier }) {
  let names = [];
  try { names = await fs.readdir(dir); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const listed = await listFolders(dir);
  if (!listed?.ok) return fail(listed?.errorKey || "Could not load chats.");
  const placements = listed.placements || {};
  const chats = [];
  for (const name of names) {
    if (!foldersModel.isChatId(name)) continue;
    let meta;
    try { meta = await readMetadata(chatFile(dir, name)); }
    catch { continue; }
    if (!meta?.id) continue;
    chats.push(publicChat({
      ...meta,
      identifier: meta.identifier ? formatIdentifier(meta.identifier) : "",
      folderId: placements[meta.id] || "",
    }));
  }
  chats.sort((a, b) => fold(a.title).localeCompare(fold(b.title)) || a.id.localeCompare(b.id));
  return {
    ok: true,
    chats, placements,
    folders: (listed.folders || []).map(publicFolder).sort((a, b) => fold(a.name).localeCompare(fold(b.name)) || a.id.localeCompare(b.id)),
  };
}

async function executeChatAction(deps, action, fields = {}, actor = "", authorization = {}) {
  const directory = deps.dir;
  if (!directory || !foldersModel.isChatId(actor)) {
    return fail(!directory ? "Open a project before managing chats." : "The acting conversation is unavailable.");
  }
  const hooks = {
    async models({provider, id, hasModel}) {
      const locked = () => Boolean(id && deps.hasSession?.(id));
      if (locked()) return {locked: true};
      const connected = !deps.isConnected || deps.isConnected(provider);
      let catalog;
      if (hasModel && connected) {
        try { catalog = await deps.listModels(provider); } catch { /* The engine reports discovery failure. */ }
      }
      return {catalog, connected, locked: locked()};
    },
  };
  if (deps.flushChat) hooks.flush = ({id}) => deps.flushChat(id);
  if (deps.deleteChat || deps.stopConversation) hooks.beforeDelete = async ({id}) => {
    const deletion = await deps.deleteChat?.(id);
    if (deletion && (!deletion.ok || deletion.handled)) return deletion;
    return await deps.stopConversation?.(id) || {ok: true};
  };
  let ticket;
  if (!deps.engineStorage) {
    // Embedded clients may provide adapters for their own backing store.
    hooks.create = spec => deps.storage.createEmpty(directory, spec);
    hooks.remove = ({id}) => deps.storage.remove(directory, id);
    hooks.identifier = value => deps.formatIdentifier(value);
    hooks.change = ({id, action, value}) => {
      const method = {pin: "setPinned", appearance: "updateAppearance", selection: "setSelection"}[action];
      return deps.storage[method](directory, id, value);
    };
    hooks.folders = ({method, id, ids, kind, name, parentId, value}) => {
      const check = state => service.call("chat.manageCheck", {ticket, state});
      const args = {create: [name, parentId], rename: [id, name], setAvatar: [id, value],
        setPinned: [id, value], remove: [id, check], move: [kind, id, parentId, check], forgetChats: [ids]};
      return deps.folders[method](directory, ...args[method]);
    };
  }
  const catalog = action !== "create_chat" && deps.catalog ? await deps.catalog() : undefined;
  let step = await service.call("chat.manage", {directory, actor, action, fields, authorization, catalog,
    hooks: Object.keys(hooks), language: deps.language, lists: deps.lists});
  while (step.ticket) {
    ticket = step.ticket;
    let reply, error;
    try { reply = await hooks[step.operation](step.args); }
    catch (failure) { error = failure.message; }
    step = await service.call("chat.manageReply", {ticket, cursor: step.cursor, reply, error});
  }
  const outcome = step.outcome;
  if (outcome?.ok && outcome.change && deps.applyChange) {
    try { await deps.applyChange(outcome.change); } catch { /* The next history refresh reads the committed change. */ }
  }
  return outcome;
}

function sanitizeManageResult(value) {
  return service.repeatedSync("chat.publicResult", {value, includeChange: true});
}

module.exports = {
  buildCatalog, executeChatAction, publicChat, publicFolder, resolveChat, resolveFolder,
  selectionError, sanitizeManageResult,
};
