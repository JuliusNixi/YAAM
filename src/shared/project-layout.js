const path = require("path");

// Project data lives in one folder. Each chat is its own directory:
// YAAM-data/chats/<id>/<id>.json, plus output/, tmp/ and media/ beside that file.
// The project does not use a .YAAM directory; that name is the user-home settings.
const DATA_DIR_NAME = "YAAM-data";
const CHATS_DIR_NAME = "chats";
const CHAT_OUTPUT_DIR_NAME = "output";
const CHAT_TMP_DIR_NAME = "tmp";
const CHAT_MEDIA_DIR_NAME = "media";
const CHAT_ID = /^[A-Za-z0-9_-]{1,80}$/;

function dataDir(projectRoot) {
  return path.join(projectRoot, DATA_DIR_NAME);
}

function chatsDir(projectRoot) {
  return path.join(dataDir(projectRoot), CHATS_DIR_NAME);
}

function isChatArchiveId(chatsFolder, id) {
  return typeof id === "string" && CHAT_ID.test(id)
    && (!projectRootFromChats(chatsFolder) || /^(?:chat|subchat)-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(id));
}

function chatDirectory(chatsFolder, id) {
  return path.join(chatsFolder, id);
}

function chatFile(chatsFolder, id) {
  return path.join(chatsFolder, id, `${id}.json`);
}

function chatOutputDir(chatsFolder, id) {
  return path.join(chatDirectory(chatsFolder, id), CHAT_OUTPUT_DIR_NAME);
}

function chatTmpDir(chatsFolder, id) {
  return path.join(chatDirectory(chatsFolder, id), CHAT_TMP_DIR_NAME);
}

function chatMetadataDir(chatsFolder) {
  return projectRootFromChats(chatsFolder) ? path.join(path.dirname(chatsFolder), ".chat-metadata") : chatsFolder;
}

function attachmentsDir(chatsFolder) {
  return path.join(projectRootFromChats(chatsFolder) ? path.dirname(chatsFolder) : chatsFolder, ".attachments");
}

function projectRootFromChats(chatsFolder) {
  const resolved = path.resolve(chatsFolder);
  if (path.basename(resolved) !== CHATS_DIR_NAME) return null;
  const data = path.dirname(resolved);
  if (path.basename(data) !== DATA_DIR_NAME) return null;
  return path.dirname(data);
}

function mediaDir(projectRoot, id) {
  return path.join(chatDirectory(chatsDir(projectRoot), id), CHAT_MEDIA_DIR_NAME);
}

function unscopedMediaDir(projectRoot) {
  return path.join(dataDir(projectRoot), CHAT_MEDIA_DIR_NAME);
}

module.exports = {
  DATA_DIR_NAME,
  CHATS_DIR_NAME,
  CHAT_OUTPUT_DIR_NAME,
  CHAT_TMP_DIR_NAME,
  CHAT_MEDIA_DIR_NAME,
  CHAT_ID,
  dataDir,
  chatsDir,
  isChatArchiveId,
  chatDirectory,
  chatFile,
  chatOutputDir,
  chatTmpDir,
  chatMetadataDir,
  attachmentsDir,
  projectRootFromChats,
  mediaDir,
  unscopedMediaDir,
};
