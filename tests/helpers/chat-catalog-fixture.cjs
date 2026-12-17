// Exercise the production list handler against a temporary project, without
// starting Electron, providers, or the user's application.
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chatFile, isChatArchiveId } = require('../../src/shared/project-layout');
const { createChatStorage, mapConcurrent, SCAN_CONCURRENCY, chatFileVersion } = require('../../src/main/chat-storage');
const worker = require('../../src/main/chat-storage-worker');
const engineService = require('../../src/main/engine-service');
const { identifierLabels, foldIdentifierLabel } = require('../../src/main/chat-identifier');
const { getBundledIdentifierLists, formatChatIdentifier } = require('../../src/shared/chat-wordlists');
function catalog(folder, overrides = {}) {
  const source = fsSync.readFileSync(path.join(__dirname, '../../src/main/main.js'), 'utf8');
  const start = source.indexOf('const chatListMeta = new Map();');
  const end = source.indexOf('ipcMain.handle("chat:load"', start);
  if (start < 0 || end < 0) throw new Error('History handler not found');
  let list;
  vm.runInNewContext(source.slice(start, end), {
    fs, isChatArchiveId, chatFile, mapConcurrent, SCAN_CONCURRENCY, chatFileVersion,
    chatStorage: createChatStorage(), chatStorageWorker: worker,
    chatsDir: () => folder, chatWordlists: null, generalSettings: { language: 'en' },
    engineService, foldIdentifierLabel, identifierLabels, getBundledIdentifierLists, formatChatIdentifier,
    compareChatActivity: (a,b) => a.id.localeCompare(b.id),
    chatMailbox: { activity: async () => ({ ok: true, chats: [] }) },
    ipcMain: { handle(name, handler) { if (name === 'chat:list') list = handler; } },
    ...overrides,
  });
  return async () => structuredClone(await list());
}
async function writeChat(folder, id, extra = {}) {
  const filename = chatFile(folder, id);
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, JSON.stringify({ id, title: id, messages: [], ...extra }));
  return filename;
}
module.exports = { catalog, writeChat };
