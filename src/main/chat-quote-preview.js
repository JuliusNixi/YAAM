const fs = require('node:fs/promises');
const path = require('node:path');
const { chatFile } = require('../shared/project-layout');
const quotes = require('../renderer/js/chat-quotes');

function registerChatQuotePreview({ ipcMain, getFolder, fileSystem = fs }) {
  ipcMain.handle('chat:quote-preview', async (event, value) => {
    const ref = quotes.normalize(value), folder = getFolder();
    if (!folder || !ref || event.senderFrame !== event.sender.mainFrame || !event.senderFrame?.url.startsWith('file:'))
      return { ok: false };
    try {
      // Ancestors may be aliases (e.g. macOS /var); chat paths must not be.
      const root = await fileSystem.realpath(folder);
      const filename = chatFile(root, ref.chatId);
      if (await fileSystem.realpath(filename) !== path.resolve(filename)) return { ok: false };
      const chat = JSON.parse(await fileSystem.readFile(filename, 'utf8'));
      const text = quotes.resolve(ref, chat);
      return text === null ? { ok: false } : { ok: true, text };
    } catch { return { ok: false }; }
  });
}

module.exports = { registerChatQuotePreview };
