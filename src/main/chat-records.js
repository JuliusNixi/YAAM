// Staging keeps large JSON encoding on the storage thread. Python publishes
// only complete snapshots whose original file identity still matches.
const fs = require("node:fs/promises");
const path = require("node:path");
const engine = require("./engine-service");
const {chatMetadataDir, projectRootFromChats} = require("../shared/project-layout");
const {randomUUID} = require("node:crypto");

function recordLocation(filename) {
  const directory = path.dirname(filename), id = path.basename(directory);
  return /^[A-Za-z0-9_-]{1,80}$/.test(id) && path.basename(filename) === id + ".json"
    ? {directory: path.dirname(directory), id} : null;
}
async function revision(filename) {
  try {
    const st = await fs.lstat(filename, {bigint: true});
    if (!st.isFile()) throw new Error("Invalid chat");
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

async function write(filename, chat, expectedRevision, fileSystem = fs, identifierPolicy) {
  const stage = "." + path.basename(filename) + "." + randomUUID() + ".tmp";
  const location = recordLocation(filename);
  let directory = path.dirname(filename);
  if (location && projectRootFromChats(location.directory)) {
    directory = chatMetadataDir(location.directory);
    await fileSystem.mkdir(directory, {recursive: true, mode: 0o700});
    if (!(await fileSystem.lstat(directory)).isDirectory()) throw new Error("Invalid chat metadata directory");
  }
  const temporary = path.join(directory, stage);
  const record = fileSystem === fs && location;
  try {
    await fileSystem.writeFile(temporary, JSON.stringify(chat, null, 2), {encoding: "utf8", flag: "wx", mode: 0o600});
    if (!record) { await fileSystem.rename(temporary, filename); return; }
    const result = await engine.call("records.commit", {...record, stage, expectedRevision, identifierPolicy});
    if (!result.ok) {
      const error = new Error(result.errorKey);
      if (result.conflict) error.code = "CHAT_REVISION_CONFLICT";
      if (result.deleted) error.code = "CHAT_DELETED";
      if (result.identifierConflict) error.code = "IDENTIFIER_CONFLICT";
      throw error;
    }
    return result.revision;
  } finally { await fileSystem.unlink(temporary).catch(() => {}); }
}

module.exports = {recordLocation, revision, write, change: (directory, id, action, value) =>
  engine.call("records.change", {directory, id, action, value}),
  fields: (id, action, value, current) => engine.call("records.fields", {id, action, value, current})};
