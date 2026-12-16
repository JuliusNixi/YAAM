const os = require("node:os");
const {createSearchClient} = require("./chat-history-search-worker");

function createHistorySearch({threads = (os.availableParallelism?.() || os.cpus().length) - 1, idleMs = 60000} = {}) {
  const client = createSearchClient({threads: Math.max(1, Math.min(8, threads)), idleMs});
  let sequence = 0;
  return {...client, search(folder, query, options) {
    return client.search(folder, query, {requestId: String(++sequence), ...options});
  }};
}

function registerHistorySearchIpc({ ipcMain, getFolder, getLanguage }) {
  const clients = new Map();
  const allowed = event => event.senderFrame === event.sender.mainFrame && event.senderFrame?.url.startsWith("file:");
  ipcMain.handle("chat:history-search-source", async (event, parentId, target) => {
    if (!allowed(event)) return { ok: false };
    const folder = getFolder();
    try {
      const result = await require("./chat-storage-worker").request("historySearchSource", {folder, parentId, target});
      return folder === getFolder() ? result : { ok: false };
    } catch { return { ok: false, errorKey: "Could not load chats." }; }
  });
  ipcMain.handle("chat:search-history", (event, payload) => {
    if (!allowed(event) || typeof payload?.requestId !== "string" || payload.requestId.length > 100) return { ok: false };
    const sender = event.sender, folder = getFolder();
    let service = clients.get(sender);
    if (!service) {
      service = createHistorySearch(); clients.set(sender, service);
      sender.once("destroyed", () => { service.dispose(); clients.delete(sender); });
      sender.on("did-start-navigation", (_event, _url, _inPlace, mainFrame) => { if (mainFrame) service.cancel(); });
    }
    return service.search(folder, payload.query, { requestId: payload.requestId, ignoreCase: payload.ignoreCase === true, language: getLanguage(), chatIds: payload.chatIds, runningIds: payload.runningIds, childSources: payload.childSources, progress: result => {
      if (!sender.isDestroyed() && folder === getFolder()) sender.send("chat:history-search-progress", result);
      else service.cancel();
    } });
  });
  ipcMain.on("chat:cancel-history-search", event => { if (allowed(event)) clients.get(event.sender)?.cancel(); });
  return () => { for (const service of clients.values()) service.dispose(); clients.clear(); };
}
module.exports = { createHistorySearch, registerHistorySearchIpc };
