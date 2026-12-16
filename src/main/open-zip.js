const fs = require("node:fs/promises");
const {createWriteStream} = require("node:fs");
const path = require("node:path");
const {pipeline} = require("node:stream/promises");
const {crc32} = require("node:zlib");
const yauzl = require("yauzl");
const { openExtractedFolder } = require("./open-archive");

// Extraction runs only for an explicit Open. The caller owns the verified descriptor.
async function openZip(selected, parent, verifySource, openPath) {
  const zip = await yauzl.fromFdPromise(selected.file.fd, {autoClose:false, validateEntrySizes:true});
  if (zip.entryCount > 65535) throw new Error("Too many archive entries");
  return openExtractedFolder(selected, parent, verifySource, openPath, async folder => {
    let remaining = 2 * 1024 ** 3;
    for await (const entry of zip.eachEntry()) {
      // yauzl rejects absolute and parent-relative paths before yielding an entry.
      const name = entry.fileName;
      const type = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (name.includes("\0") || (type && type !== 0o100000 && type !== 0o040000) || entry.isEncrypted()) {
        throw new Error("Unsupported archive entry");
      }
      const parts = name.split("/").filter(part => part && part !== ".");
      if (process.platform === "win32" && parts.some(part =>
        /[<>:"|?*\x00-\x1f]|[ .]$/.test(part) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
        throw new Error("Invalid Windows filename");
      }
      const dest = path.join(folder, parts.join(path.sep));
      if (name.endsWith("/") || type === 0o040000 || (entry.externalFileAttributes & 0x10)) {
        await fs.mkdir(dest, {recursive:true, mode:0o700});
        continue;
      }
      remaining -= entry.uncompressedSize;
      if (remaining < 0) throw new Error("Archive exceeds extraction limit");
      await fs.mkdir(path.dirname(dest), {recursive:true, mode:0o700});
      const stream = await zip.openReadStreamPromise(entry);
      await pipeline(stream, async function* checkContents(source) {
        let crc = 0;
        for await (const chunk of source) {
          crc = crc32(chunk, crc);
          yield chunk;
        }
        if (crc !== entry.crc32) throw new Error("Archive checksum mismatch");
      }, createWriteStream(dest, {flags:"wx", mode:0o600}));
    }
  });
}

module.exports = {openZip};
