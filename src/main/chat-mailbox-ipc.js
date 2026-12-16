const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { CHAT_ID } = require("./chat-storage");

function registerChatMailboxIpc({ ipcMain, mailbox, ready, getFolder, projectPage, canStart = () => true, watchOwner }) {
  const trusted = event => {
    try { return event.senderFrame === event.sender.mainFrame &&
      path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(projectPage); }
    catch { return false; }
  };
  ipcMain.handle("chat:messages", async (event, chatId) => {
    const folder = getFolder();
    if (!trusted(event) || !folder || (chatId !== undefined && !CHAT_ID.test(chatId))) {
      return { ok: false, errorKey: "Could not load chat messages." };
    }
    const recovered = await ready(folder);
    return recovered.ok ? mailbox.list(folder, chatId) : recovered;
  });
  ipcMain.handle("chat:claim-message", async (event, id, targetId, requestId) => {
    const folder = getFolder();
    if (!trusted(event) || !folder || !canStart() || !CHAT_ID.test(String(targetId || ""))) {
      return { ok: false, errorKey: "Could not receive the chat message." };
    }
    const stillCurrent = watchOwner?.(event.sender) || (() => true);
    const recovered = await ready(folder);
    if (!stillCurrent() || !canStart()) return { ok: false, errorKey: "Could not receive the chat message." };
    return recovered.ok ? mailbox.claim(folder, { id, targetId, requestId, ownerId: event.sender.id }) : recovered;
  });
  ipcMain.handle("chat:settle-message", async (event, id, targetId, requestId, status, replyContent) => {
    const folder = getFolder();
    if (!trusted(event) || !folder || !CHAT_ID.test(String(targetId || ""))) {
      return { ok: false, errorKey: "Could not update the chat message." };
    }
    const recovered = await ready(folder);
    return recovered.ok ? mailbox.settle(folder, { id, targetId, requestId, status, replyContent }) : recovered;
  });
}

module.exports = { registerChatMailboxIpc };
