const fs = require("node:fs");
const path = require("node:path");
const service = require("./engine-service");
const { chatsDir, CHAT_ID } = require("../shared/project-layout");

function readPrivate(filename, optional = false) {
  let descriptor;
  try {
    if (fs.realpathSync(path.dirname(filename)) !== path.dirname(filename)) throw new Error("Checkpoint storage cannot follow symlinks.");
    descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Checkpoint storage must be a private regular file.");
    return JSON.parse(fs.readFileSync(descriptor, "utf8"));
  } catch (error) {
    if (optional && error.code === "ENOENT") return null;
    throw error;
  } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

function pending(projectRoot, parentId) {
  if (!CHAT_ID.test(parentId || "")) return [];
  const folder = path.join(chatsDir(projectRoot), parentId);
  // No journal is the common path for a normal turn. Check the file identity
  // before asking the engine for a verified maintenance checkpoint.
  try {
    if (fs.realpathSync(folder) !== folder) throw new Error("Checkpoint storage cannot follow symlinks.");
    fs.lstatSync(path.join(folder, "native-child-generations.json"));
  } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return service.repeatedSync("native.pending", {root: projectRoot, parentId});
}

const maintenancePayload = (payload, root, items) => service.repeatedSync("native.maintenance", {payload, root, items});

function createOfflineCheckpoints({ invoke } = {}) {
  const command = invoke || (payload => service.call("native.checkpoint", payload)
    .catch(error => ({ok: false, detail: error.message})));
  return { pending, maintenancePayload,
    prepare: (root, payload) => command({ action: "prepare", root, chat: payload.checkpointChat, context: payload.context, reason: payload.reason }),
    finish: (root, payload, committed) => command({ action: "finish", root, parentId: payload.conversationId,
      agentId: payload.agentId, token: payload.contextToken, committed }) };
}

module.exports = { createOfflineCheckpoints, pending, maintenancePayload, readPrivate };
