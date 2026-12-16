const path = require("node:path");
const { createHash } = require("node:crypto");
const agents = require("../renderer/js/chat-subagents");
const CHAT_ID = /^[A-Za-z0-9_-]{1,80}$/;

const continuationId = (parentId, agentId) => `subchat-${createHash("sha256")
  .update(JSON.stringify([parentId, agentId])).digest("hex").slice(0, 40)}`;

function stableIds(item) {
  const ids = [...agents.idsOf(item)];
  return ids.some(id => !id.startsWith("/")) ? ids.filter(id => !id.startsWith("/")) : ids;
}

function continuationIds(parentId, item) {
  // Derive all candidates from known identities, never enumerate other chats.
  return [...new Set([...agents.idsOf(item)].map(id => continuationId(parentId, id)))];
}

async function realDirectory(fileSystem, directory) {
  let stat;
  try { stat = await fileSystem.lstat(directory); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Unsafe subagent data directory.");
  return true;
}

async function ownedDirectories(fileSystem, folder, ids) {
  const resolved = path.resolve(folder);
  if (path.basename(resolved) !== "chats") return [];
  const paths = [];
  for (const id of ids) {
    if (typeof id !== "string" || !CHAT_ID.test(id)) continue;
    const home = path.join(resolved, id);
    if (path.dirname(home) !== resolved) continue;
    if (!(await realDirectory(fileSystem, home))) continue;
    for (const name of ["output", "tmp"]) {
      if (await realDirectory(fileSystem, path.join(home, name))) paths.push(path.join(home, name));
    }
    paths.push(home);
  }
  return paths;
}

async function invalidateProviderSnapshots(fileSystem, folder, parentId, generation) {
  if (path.basename(path.resolve(folder)) !== "chats" || typeof parentId !== "string" || !CHAT_ID.test(parentId)) return;
  if (fileSystem === require("node:fs/promises")) {
    await require("./engine-service").call("records.invalidateSession", {directory: folder, id: parentId, generation});
    return;
  }
  let directory = path.resolve(folder);
  for (const part of [parentId, "tmp"]) {
    directory = path.join(directory, part);
    const stat = await fileSystem.lstat(directory).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) throw new Error("Unsafe provider cache directory.");
    if (!stat) await fileSystem.mkdir(directory);
  }
  const marker = path.join(directory, "provider-session-generation");
  const temporary = `${marker}.${generation}.tmp`;
  try {
    await fileSystem.writeFile(temporary, generation, { flag: "wx", mode: 0o600 });
    await fileSystem.rename(temporary, marker);
  } finally { await fileSystem.unlink(temporary).catch(() => {}); }
  for (const name of await fileSystem.readdir(directory)) {
    if (name === "provider-session.json") {
      await fileSystem.rm(path.join(directory, name), { recursive: true, force: true });
    }
  }
}

module.exports = { continuationId, continuationIds, stableIds, ownedDirectories, invalidateProviderSnapshots };
