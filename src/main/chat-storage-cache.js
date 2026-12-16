const fs = require("node:fs/promises");

// The identity of one version of a file; an atomic replacement changes it.
const fileVersion = stat => stat?.isFile?.()
  ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":") : null;

// This cache lives only in the storage worker. IPC returns independent clones;
// cached transcript objects must never be handed to a mutating storage method.
function createChatReadCache({ fileSystem = fs, maxEntries = 12, maxBytes = 64 * 1024 * 1024 } = {}) {
  const entries = new Map();
  const loading = new Map();
  let retainedBytes = 0;
  const version = fileVersion;
  function invalidate(filename) {
    const current = entries.get(filename);
    if (current) retainedBytes -= current.bytes;
    entries.delete(filename);
  }
  async function load(filename) {
    let stat;
    try { stat = await fileSystem.stat(filename); }
    catch (error) { invalidate(filename); throw error; }
    const stamp = version(stat);
    let entry = entries.get(filename);
    if (!stamp || entry?.version !== stamp) {
      invalidate(filename);
      const key = `${filename}\0${stamp}`;
      let pending = loading.get(key);
      if (!pending) {
        pending = (async () => {
          const chat = JSON.parse(await fileSystem.readFile(filename, "utf8"));
          // UTF-16 strings plus object overhead: budget at least twice the
          // source size, rather than treating file bytes as actual heap size.
          const result = { chat, version: stamp, bytes: Math.max(1024, stat.size * 2) };
          const after = await fileSystem.stat(filename);
          // Only an unchanged file identity proves these bytes are that version.
          result.stable = Boolean(stamp) && version(after) === stamp;
          if (result.stable && result.bytes <= maxBytes && maxEntries > 0) {
            invalidate(filename);
            entries.set(filename, result); retainedBytes += result.bytes;
            while (entries.size > maxEntries || retainedBytes > maxBytes) invalidate(entries.keys().next().value);
          }
          return result;
        })();
        loading.set(key, pending);
        pending.then(() => { if (loading.get(key) === pending) loading.delete(key); },
          () => { if (loading.get(key) === pending) loading.delete(key); });
      }
      entry = await pending;
    } else {
      entries.delete(filename); entries.set(filename, entry);
    }
    return entry;
  }
  async function read(filename) {
    return (await load(filename)).chat;
  }
  // The raw snapshot with the file version it belongs to; null when the file
  // changed during the read, so a caller never caches it under either version.
  async function readVersion(filename) {
    const entry = await load(filename);
    return { chat: entry.chat, version: entry.stable ? entry.version : null };
  }
  return { read, readVersion, invalidate };
}

module.exports = { createChatReadCache, fileVersion };
