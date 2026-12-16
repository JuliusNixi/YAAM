const {CHAT_ID} = require("../shared/project-layout");
const {createSearchClient} = require("./chat-history-search-worker");
const ERROR_KEY = "Could not search the subagent archive.";

function createArchiveSearch({call} = {}) {
  const client = createSearchClient({threads: 2}, call);
  return {...client, search(folder, parentId, query, options = {}) {
    if (typeof parentId !== "string" || !CHAT_ID.test(parentId)) {
      client.cancel();
      return Promise.resolve({ok: false, requestId: options.requestId, parentId, done: true, errorKey: ERROR_KEY});
    }
    return client.search(folder, query, {...options, parentId, ignoreCase: true});
  }};
}

// Standalone calls are independent. Each IPC sender owns one cancellable client.
function search(...args) { return createArchiveSearch().search(...args); }

function registerArchiveSearchIpc({ ipcMain, getFolder, createSearch = createArchiveSearch }) {
  const clients = new Map();
  const allowed = event => !event.sender.isDestroyed() && event.senderFrame === event.sender.mainFrame && event.senderFrame?.url.startsWith("file:");
  ipcMain.handle("chat:search-subagent-archive", (event, parentId, query, requestId) => {
    if (!allowed(event) || typeof requestId !== "string" || !requestId || requestId.length > 100) return { ok: false, requestId, done: true, errorKey: ERROR_KEY };
    const sender = event.sender, folder = getFolder();
    let service = clients.get(sender);
    if (!service) {
      service = createSearch(); clients.set(sender, service);
      sender.once("destroyed", () => { service.dispose(); clients.delete(sender); });
      sender.on("did-start-navigation", (_event, _url, _inPlace, mainFrame) => { if (mainFrame) service.cancel(); });
    }
    return service.search(folder, parentId, query, { requestId, progress: result => {
      if (!sender.isDestroyed() && folder === getFolder()) sender.send("chat:subagent-archive-search-progress", result);
      else service.cancel();
    } });
  });
  ipcMain.on("chat:cancel-subagent-archive-search", event => { if (allowed(event)) clients.get(event.sender)?.cancel(); });
  return async () => {
    for (const service of clients.values()) service.dispose();
    clients.clear();
  };
}
module.exports = {search, createArchiveSearch, registerArchiveSearchIpc};
