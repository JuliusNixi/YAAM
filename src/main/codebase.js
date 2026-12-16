const service = require("./engine-service");
const path = require("node:path");

// The watcher and editor state use these helpers for display paths. The
// filesystem boundary is checked independently by the engine on every call.
const HIDDEN_NAMES = new Set([".git", ".svn", ".hg", "CVS", ".DS_Store", "Thumbs.db"]);
function normalizeRel(rel) {
  if (rel == null || rel === "") return "";
  if (typeof rel !== "string" || rel.includes("\0")) return null;
  const parts = rel.split("/").filter(Boolean);
  return parts.some(part => part === "." || part === ".." || path.basename(part) !== part) ? null : parts.join("/");
}

// Reopening a large editor tab can reuse its immutable text. Python reopens the
// file for every request and checks its identity, timestamps and permissions.
let lastDocument;
let eviction;
async function readFile(root, rel) {
  const cached = lastDocument && lastDocument.root === root && lastDocument.rel === rel ? lastDocument : null;
  const result = await service.call("code.read", {root, rel, previousRevision: cached?.revision || ""});
  if (cached && result.unchanged) return {...cached.result};
  const {revision, ...document} = result;
  if (revision && document.content.length >= 512 * 1024 && document.content.length <= 8 * 1024 * 1024) {
    clearTimeout(eviction);
    lastDocument = {root, rel, revision, result: document};
    eviction = setTimeout(() => { lastDocument = undefined; }, 60_000);
    eviction.unref();
  }
  return {...document};
}

async function deleteEntry(root, rel, {trash, permanent = false} = {}) {
  const result = await service.call("code.delete", {root, rel, permanent: permanent || typeof trash !== "function"});
  if (!result.ok || !result.target) return result;
  try {
    await trash(result.target);
    return {ok: true, trashed: true};
  } catch {
    return {ok: false, errorKey: result.kind === "folder" ? "Could not delete the folder." : "Could not delete the file.", trashFailed: true};
  }
}

module.exports = {
  CODEBASE_FOLDER: "codebase", MAX_DIR_ENTRIES: 5000, MAX_FILE_BYTES: 50 * 1024 * 1024,
  normalizeRel, isHiddenRel: rel => String(rel || "").split(/[/\\]/).some(part => HIDDEN_NAMES.has(part)),
  listDir: (root, rel = "") => service.call("code.list", {root, rel}),
  createFile: (root, rel, name) => service.call("code.createFile", {root, rel, name: name ?? null}),
  createFolder: (root, rel, name) => service.call("code.createFolder", {root, rel, name: name ?? null}),
  renameEntry: (root, rel, name) => service.call("code.rename", {root, rel, name: name ?? null}),
  moveEntry: (root, rel, toDir) => service.call("code.move", {root, rel, toDir}),
  copyEntry: (root, rel, toDir) => service.call("code.copy", {root, rel, toDir}),
  importEntries: (root, sources, toDir) => service.call("code.import", {root, sources, toDir}),
  absolutePath: (root, rel) => service.call("code.absolute", {root, rel}),
  statEntry: (root, rel) => service.call("code.stat", {root, rel}),
  readFile,
  writeFile: (root, rel, content, {encoding, expectedVersion, overwrite} = {}) =>
    service.call("code.write", {root, rel, content: content ?? null, encoding, expectedVersion, overwrite}),
  deleteEntry,
};
