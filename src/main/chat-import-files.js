const fs = require("node:fs/promises");
const path = require("node:path");

async function importDroppedChatFiles(paths, { fileSystem = fs } = {}) {
  if (!Array.isArray(paths)) return [];
  if (fileSystem === fs) return require("./engine-service").call("attachments.resolve", {paths, cwd: process.cwd()});
  const files = [];
  const seen = new Set();
  for (const item of paths) {
    if (typeof item !== "string" || !item.trim()) continue;
    const resolved = path.resolve(item);
    if (seen.has(resolved)) continue;
    try {
      const status = await fileSystem.stat(resolved);
      if (!status.isFile() && !status.isDirectory()) continue;
      const realPath = await fileSystem.realpath(resolved);
      seen.add(resolved);
      files.push({ path: resolved, name: path.basename(resolved) || resolved,
        ...(realPath !== resolved ? { realPath } : {}),
        ...(status.isDirectory() ? { kind: "folder" } : {}) });
    } catch {
      continue;
    }
  }
  return files;
}

async function chooseChatFiles({ dialog, window, translate = key => key, platform = process.platform, directoryOnly = false }) {
  let selection = directoryOnly ? "openDirectory" : "openFile";
  // macOS supports a mixed picker; the other platforms require a choice.
  if (!directoryOnly && platform !== "darwin") {
    const choice = await dialog.showMessageBox(window, {
      type: "question", message: translate("Attach"),
      buttons: [translate("Files"), translate("Folder"), translate("Cancel")], cancelId: 2, defaultId: 0,
    });
    if (choice.response === 2) return [];
    selection = choice.response === 1 ? "openDirectory" : "openFile";
  }
  const result = await dialog.showOpenDialog(window, {
    title: translate("Attach"),
    properties: !directoryOnly && platform === "darwin"
      ? ["openFile", "openDirectory", "multiSelections"] : [selection, "multiSelections"],
  });
  if (result.canceled || !result.filePaths?.length) return [];
  return importDroppedChatFiles(result.filePaths);
}

module.exports = { importDroppedChatFiles, chooseChatFiles };
