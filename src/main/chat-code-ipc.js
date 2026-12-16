const path = require("node:path");
const { fileURLToPath } = require("node:url");

// Only the app's project page may launch commands. Preview frames/documents
// must never gain this capability, even if they can display code or links.
function registerChatCodeIpc({ ipcMain, runner, projectPage }) {
  const trusted = (event) => {
    try {
      return event.senderFrame === event.sender.mainFrame &&
        path.resolve(fileURLToPath(event.senderFrame.url)) === path.resolve(projectPage);
    } catch { return false; }
  };
  ipcMain.handle("chat:code-capabilities", (event) => trusted(event)
    ? runner.capabilities() : { ok: false, languages: [] });
  ipcMain.handle("chat:code-run", (event, payload) => {
    if (!trusted(event)) return { ok: false, errorKey: "Could not run the code." };
    const sender = event.sender;
    return runner.run(sender.id, payload, (chunk) => {
      if (!sender.isDestroyed()) sender.send("chat:code-chunk", chunk);
    });
  });
  ipcMain.handle("chat:code-stop", (event, requestId) => trusted(event)
    ? runner.stop(event.sender.id, requestId)
    : { ok: false, errorKey: "Could not stop the code." });
}

module.exports = { registerChatCodeIpc };
